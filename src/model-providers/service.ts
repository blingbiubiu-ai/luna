import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ModelAccountSummary, ModelProviderReference, type WorkerModelRelease } from "@luna/runner-protocol";
import { AgentError } from "@/agents/agent-store";
import type { DrizzleDB } from "@/data";
import { AccountPluginStore, accountPluginWrite } from "@/plugins/account-plugin-store";
import type { PluginRegistry } from "@/plugins/registry";
import { config } from "@/shared/config";
import { containerModelBaseUrl, MODEL_GATEWAY_ROUTE_PREFIX, modelGatewayClient, type ModelGatewayClient } from "./gateway-client";

interface LoginFlow { actor: string; pluginId: string; providerId: string; configRevision: string; callbackPath: string; expiresAt: number }

/** The environment a Codex Runner needs to call a gateway model with a per-Job key. */
export function gatewayModelEnv(baseUrl: string, apiKey: string): Record<string, string> {
  return { CODEX_PROVIDER_MODE: "gateway", OPENAI_BASE_URL: baseUrl, OPENAI_API_KEY: apiKey, CODEX_WEB_SEARCH_MODE: "disabled" };
}

/**
 * Dashboard-facing management of plugin model providers. Logins and credentials belong to the
 * signed-in account and live in the model gateway; Service holds no provider credentials.
 */
export class ModelProviderService {
  private readonly plugins: AccountPluginStore;
  private logins = new Map<string, LoginFlow>();
  constructor(private db: DrizzleDB, private registry: PluginRegistry, private gateway: ModelGatewayClient = modelGatewayClient()) {
    this.plugins = new AccountPluginStore(db, registry);
  }
  callbackPaths(): string[] {
    return [...new Set(["/api/model-providers/login/callback", ...this.registry.listPlugins().flatMap(plugin =>
      (plugin.manifest.workerModelProviders ?? []).flatMap(provider => provider.login?.callbackPath ? [provider.login.callbackPath] : []))])];
  }
  providers(actor: string) {
    const enabled = new Map(this.plugins.list(actor).map(p => [p.id, p.enabled]));
    return this.registry.listPlugins().flatMap(plugin => (plugin.manifest.workerModelProviders ?? []).map(provider => ({
      pluginId: plugin.manifest.id, providerId: provider.id, name: provider.displayName,
      enabled: enabled.get(plugin.manifest.id) ?? false,
      loginLabel: provider.login?.label ?? null, protocols: provider.protocols,
    })));
  }
  /** Gateway reachability for the Dashboard; a stopped gateway is reported rather than thrown. */
  async status(): Promise<{ available: boolean }> {
    try { await this.gateway.call("GET", "/v1/health", undefined, AbortSignal.timeout(3000)); return { available: true }; }
    catch { return { available: false }; }
  }
  private context(actor: string, pluginId: string, providerId: string) {
    const current = this.plugins.get(actor, pluginId);
    const plugin = this.registry.getPlugin(pluginId);
    const provider = plugin?.manifest.workerModelProviders?.find(p => p.id === providerId);
    if (!plugin || !provider || !plugin.installedRelease) throw new AgentError("model_provider_not_installed", 409);
    if (!current.enabled || !current.revision) throw new AgentError("agent_plugin_disabled", 403);
    return { plugin, provider, configRevision: current.revision };
  }
  /** The gateway validates and caches each immutable release before loading it. */
  private async install(context: ReturnType<ModelProviderService["context"]>): Promise<void> {
    const release = context.plugin.installedRelease!;
    const checksums = readFileSync(join(release.path, "checksums.json"), "utf8");
    const files = (JSON.parse(checksums) as { files: { path: string }[] }).files.map(file => ({
      path: file.path, content: readFileSync(join(release.path, file.path)).toString("base64"),
    }));
    const body: WorkerModelRelease = { pluginId: context.plugin.manifest.id, providerId: context.provider.id,
      releaseSha256: release.sha256, entrypoint: context.provider.entrypoint, checksums, files };
    await this.gateway.call("POST", "/v1/install", body, AbortSignal.timeout(30000));
  }
  async account(actor: string, pluginId: string, providerId: string) {
    this.context(actor, pluginId, providerId);
    const result = await this.gateway.call("POST", "/v1/account", { ownerId: actor, pluginId, providerId });
    return result ? ModelAccountSummary.parse(result) : null;
  }
  async importAccount(actor: string, input: { pluginId: string; providerId: string; requestId: string; expectedRevision: string | null; credential: unknown }) {
    const context = this.context(actor, input.pluginId, input.providerId);
    await this.install(context);
    const summary = ModelAccountSummary.parse(await this.gateway.call("POST", "/v1/import", {
      ownerId: actor, pluginId: input.pluginId, providerId: input.providerId, requestId: input.requestId,
      expectedRevision: input.expectedRevision, credential: input.credential, releaseSha256: context.plugin.installedRelease!.sha256,
    }, AbortSignal.timeout(35000)));
    if (this.context(actor, input.pluginId, input.providerId).configRevision !== context.configRevision) {
      await this.gateway.call("POST", "/v1/disable", { ownerId: actor, pluginId: input.pluginId }).catch(() => {});
      throw new AgentError("plugin_config_conflict", 409);
    }
    this.requireOwnSummary(actor, summary, input.pluginId, input.providerId, context.plugin.installedRelease!.sha256);
    return summary;
  }
  private requireOwnSummary(actor: string, summary: ModelAccountSummary, pluginId: string, providerId: string, releaseSha256?: string): void {
    if (summary.ownerId !== actor || summary.pluginId !== pluginId || summary.providerId !== providerId
      || (releaseSha256 !== undefined && summary.releaseSha256 !== releaseSha256)) throw new AgentError("model_account_scope_mismatch", 403);
  }
  /** A reference is usable only for its owner's enabled plugin, current release and listed model. */
  async validateReference(actor: string, raw: unknown, model: string): Promise<ModelProviderReference> {
    const reference = ModelProviderReference.parse(raw);
    const context = this.context(actor, reference.pluginId, reference.providerId);
    if (reference.releaseSha256 !== context.plugin.installedRelease!.sha256) throw new AgentError("model_release_changed", 409);
    await this.gateway.call("POST", "/v1/check", { ownerId: actor, reference, model });
    return reference;
  }
  async refresh(actor: string, reference: ModelProviderReference) {
    this.context(actor, reference.pluginId, reference.providerId);
    return this.gateway.call("POST", "/v1/refresh", { ownerId: actor, reference }, AbortSignal.timeout(35000));
  }
  async startLogin(actor: string, input: { pluginId: string; providerId: string; expectedRevision: string | null }, origin: string) {
    const provider = this.registry.getPlugin(input.pluginId)?.manifest.workerModelProviders?.find(p => p.id === input.providerId);
    if (!provider?.login) throw new AgentError("model_login_unsupported", 409);
    const current = this.plugins.get(actor, input.pluginId);
    if (!current.enabled) this.plugins.put(actor, input.pluginId, accountPluginWrite.parse({ expectedRevision: current.revision, enabled: true, config: current.config, secrets: {} }));
    const context = this.context(actor, input.pluginId, input.providerId); await this.install(context);
    for (const [id, record] of this.logins) { if (record.expiresAt < Date.now()) this.logins.delete(id); }
    if (this.logins.size >= 128) throw new AgentError("model_login_busy", 409);
    const callbackPath = provider.login.callbackPath ?? "/api/model-providers/login/callback";
    const parsedOrigin = new URL(origin);
    const isLoopback = ["127.0.0.1", "localhost"].includes(parsedOrigin.hostname);
    const callbackOrigin = isLoopback ? parsedOrigin.origin : "http://127.0.0.1:51121";
    const flowId = randomUUID(); const callback = new URL(callbackPath, callbackOrigin);
    if (isLoopback) callback.searchParams.set("flowId", flowId);
    this.logins.set(flowId, { actor, pluginId: input.pluginId, providerId: input.providerId, configRevision: context.configRevision, callbackPath, expiresAt: Date.now() + 600000 });
    try {
      const started = await this.gateway.call<Record<string, unknown>>("POST", "/v1/login/start", { ownerId: actor, pluginId: input.pluginId, providerId: input.providerId,
        expectedRevision: input.expectedRevision, flowId, callbackUrl: callback.href, releaseSha256: context.plugin.installedRelease!.sha256 }, AbortSignal.timeout(30000));
      return { ...started, manualCallbackRecommended: !isLoopback };
    } catch (error) { this.logins.delete(flowId); throw error; }
  }
  private loginContext(actor: string, flowId: string) {
    const flow = this.logins.get(flowId); if (!flow || flow.actor !== actor || flow.expiresAt < Date.now()) throw new AgentError("model_login_inactive", 409);
    const context = this.context(actor, flow.pluginId, flow.providerId);
    if (context.configRevision !== flow.configRevision) throw new AgentError("plugin_config_conflict", 409);
    return flow;
  }
  async loginCallback(actor: string, flowId: string, params: Record<string, string>, callbackPath: string) {
    const flow = this.logins.get(flowId); if (!flow) throw new AgentError("model_login_inactive", 409);
    if (flow.callbackPath !== callbackPath) throw new AgentError("model_login_callback_mismatch", 409);
    this.loginContext(actor, flowId);
    await this.gateway.call("POST", "/v1/login/callback", { ownerId: actor, flowId, params }, AbortSignal.timeout(10000));
    this.loginContext(actor, flowId); return { pluginId: flow.pluginId, providerId: flow.providerId };
  }
  async submitCallbackUrl(actor: string, flowId: string, rawCallbackUrl: string) {
    const flow = this.loginContext(actor, flowId);
    let url: URL;
    try { url = new URL(rawCallbackUrl.trim()); } catch { throw new AgentError("model_callback_invalid", 400); }
    if (!["http:", "https:"].includes(url.protocol) || url.search.length > 65536) throw new AgentError("model_callback_invalid", 400);
    if (url.pathname !== flow.callbackPath) throw new AgentError("model_login_callback_mismatch", 409);
    const flowIds = url.searchParams.getAll("flowId");
    if (flowIds.length > 1 || (flowIds.length === 1 && flowIds[0] !== flowId)) throw new AgentError("model_login_callback_mismatch", 409);
    const params: Record<string, string> = {};
    for (const [key, value] of url.searchParams) {
      if (key === "flowId") continue;
      if (Object.hasOwn(params, key)) throw new AgentError("model_callback_invalid", 400);
      params[key] = value;
    }
    await this.loginCallback(actor, flowId, params, url.pathname);
    return { accepted: true };
  }
  async pollLogin(actor: string, flowId: string) {
    const flow = this.loginContext(actor, flowId);
    const result = await this.gateway.call<{ state: string; account?: unknown }>("POST", "/v1/login/poll", { ownerId: actor, flowId }, AbortSignal.timeout(35000));
    try { this.loginContext(actor, flowId); } catch (error) { await this.gateway.call("POST", "/v1/disable", { ownerId: actor, pluginId: flow.pluginId }).catch(() => {}); throw error; }
    if (result.state === "ready") {
      const account = ModelAccountSummary.parse(result.account);
      this.requireOwnSummary(actor, account, flow.pluginId, flow.providerId);
      return { state: "ready", account };
    }
    return { state: "pending" };
  }
  async cancelLogin(actor: string, flowId: string) {
    this.loginContext(actor, flowId); this.logins.delete(flowId);
    await this.gateway.call("POST", "/v1/login/cancel", { ownerId: actor, flowId });
    return { cancelled: true };
  }
  /** Protocol facts for clients; keys are always issued per Job, so no reusable credential is shown. */
  async info(actor: string, reference: ModelProviderReference) {
    this.context(actor, reference.pluginId, reference.providerId);
    await this.gateway.call("POST", "/v1/summary", { ownerId: actor, reference });
    return { protocol: "OpenAI Responses", baseUrl: `${config.modelGateway.modelUrl.replace(/\/$/, "")}${MODEL_GATEWAY_ROUTE_PREFIX}`,
      responsesPath: "/responses", modelsPath: "/models", authentication: "execution-scoped" };
  }
  /** Runs `test` with a short-lived key that is revoked when it returns. */
  async test<T>(actor: string, reference: ModelProviderReference, model: string, test: (env: Record<string, string>) => Promise<T>): Promise<T> {
    await this.validateReference(actor, reference, model);
    const grantId = randomUUID();
    const issued = await this.gateway.call<{ apiKey: string }>("POST", "/v1/grants", {
      grantId, ownerId: actor, reference, model, sessionId: `validation:${grantId}`, expiresAt: Date.now() + 90_000,
    });
    try { return await test(gatewayModelEnv(containerModelBaseUrl({ env: {}, local: true }), issued.apiKey)); }
    finally { await this.gateway.call("POST", "/v1/grants/revoke", { grantId }).catch(() => {}); }
  }
  async disable(actor: string, pluginId: string): Promise<void> {
    await this.gateway.call("POST", "/v1/disable", { ownerId: actor, pluginId }, AbortSignal.timeout(3000)).catch(() => {});
  }
}
