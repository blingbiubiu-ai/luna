import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ModelAccountSummary, ModelProviderReference, type WorkerModelRelease } from "@luna/runner-protocol";
import { AgentError } from "@/agents/agent-store";
import type { DrizzleDB } from "@/data";
import type { PluginRegistry } from "@/plugins/registry";
import { config } from "@/shared/config";
import { containerModelBaseUrl, MODEL_GATEWAY_ROUTE_PREFIX, modelGatewayClient, type ModelGatewayClient } from "./gateway-client";

/** `actor` is the login owner (an account id or `team:<id>`); `accountId` is who started the login. */
interface LoginFlow { actor: string; accountId: string; pluginId: string; providerId: string; releaseSha256: string; callbackPath: string; expiresAt: number }

/** The environment a Codex or Claude Code Runner needs to call a gateway model with a per-Job key. */
export function gatewayModelEnv(baseUrl: string, apiKey: string, agentType: "codex" | "claude" = "codex"): Record<string, string> {
  if (agentType === "claude") {
    return {
      ANTHROPIC_BASE_URL: baseUrl.replace(/\/v1\/?$/, ""),
      ANTHROPIC_AUTH_TOKEN: apiKey,
    };
  }
  return { CODEX_PROVIDER_MODE: "gateway", OPENAI_BASE_URL: baseUrl, OPENAI_API_KEY: apiKey, CODEX_WEB_SEARCH_MODE: "disabled" };
}

/**
 * Dashboard-facing management of model providers contributed by platform plugins. A provider is
 * usable as soon as the platform has its plugin loaded; signing in is the owner's choice to use it.
 * Logins and credentials belong to an owner and live in the model gateway; Service holds none.
 */
export class ModelProviderService {
  private logins = new Map<string, LoginFlow>();
  constructor(_db: DrizzleDB, private registry: PluginRegistry, private gateway: ModelGatewayClient = modelGatewayClient()) {}
  callbackPaths(): string[] {
    return [...new Set(["/api/model-providers/login/callback", ...this.registry.listPlugins().flatMap(plugin =>
      (plugin.manifest.workerModelProviders ?? []).flatMap(provider => provider.login?.callbackPath ? [provider.login.callbackPath] : []))])];
  }
  providers() {
    return this.registry.listPlugins().flatMap(plugin => (plugin.manifest.workerModelProviders ?? []).map(provider => ({
      pluginId: plugin.manifest.id, providerId: provider.id, name: provider.displayName,
      enabled: Boolean(plugin.installedRelease),
      loginLabel: provider.login?.label ?? null, protocols: provider.protocols,
    })));
  }
  /** Gateway reachability for the Dashboard; a stopped gateway is reported rather than thrown. */
  async status(): Promise<{ available: boolean }> {
    try { await this.gateway.call("GET", "/v1/health", undefined, AbortSignal.timeout(3000)); return { available: true }; }
    catch { return { available: false }; }
  }
  /** The provider of a plugin the platform has loaded; there is no per-owner activation. */
  private context(_actor: string, pluginId: string, providerId: string) {
    const plugin = this.registry.getPlugin(pluginId);
    const provider = plugin?.manifest.workerModelProviders?.find(p => p.id === providerId);
    if (!plugin || !provider || !plugin.installedRelease) throw new AgentError("model_provider_not_installed", 409);
    return { plugin, provider, releaseSha256: plugin.installedRelease.sha256 };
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
    this.requireOwnSummary(actor, summary, input.pluginId, input.providerId, context.plugin.installedRelease!.sha256);
    return summary;
  }
  private requireOwnSummary(actor: string, summary: ModelAccountSummary, pluginId: string, providerId: string, releaseSha256?: string): void {
    if (summary.ownerId !== actor || summary.pluginId !== pluginId || summary.providerId !== providerId
      || (releaseSha256 !== undefined && summary.releaseSha256 !== releaseSha256)) throw new AgentError("model_account_scope_mismatch", 403);
  }
  /** A reference is usable for its owner's enabled provider and listed model, including across release upgrades. */
  async validateReference(actor: string, raw: unknown, model: string): Promise<ModelProviderReference> {
    const reference = ModelProviderReference.parse(raw);
    this.context(actor, reference.pluginId, reference.providerId);
    await this.gateway.call("POST", "/v1/check", { ownerId: actor, reference, model });
    return reference;
  }
  async refresh(actor: string, reference: ModelProviderReference) {
    this.context(actor, reference.pluginId, reference.providerId);
    return this.gateway.call("POST", "/v1/refresh", { ownerId: actor, reference }, AbortSignal.timeout(35000));
  }
  /** Starts a browser login for an owner; `accountId` is the signed-in account that continues it. */
  async startLogin(actor: string, input: { pluginId: string; providerId: string; expectedRevision: string | null }, origin: string, accountId: string = actor) {
    const provider = this.registry.getPlugin(input.pluginId)?.manifest.workerModelProviders?.find(p => p.id === input.providerId);
    if (!provider?.login) throw new AgentError("model_login_unsupported", 409);
    const context = this.context(actor, input.pluginId, input.providerId); await this.install(context);
    for (const [id, record] of this.logins) { if (record.expiresAt < Date.now()) this.logins.delete(id); }
    if (this.logins.size >= 128) throw new AgentError("model_login_busy", 409);
    const callbackPath = provider.login.callbackPath ?? "/api/model-providers/login/callback";
    const parsedOrigin = new URL(origin);
    const isLoopback = ["127.0.0.1", "localhost"].includes(parsedOrigin.hostname);
    const callbackOrigin = isLoopback ? parsedOrigin.origin : "http://127.0.0.1:51121";
    const flowId = randomUUID(); const callback = new URL(callbackPath, callbackOrigin);
    if (isLoopback) callback.searchParams.set("flowId", flowId);
    this.logins.set(flowId, { actor, accountId, pluginId: input.pluginId, providerId: input.providerId, releaseSha256: context.releaseSha256, callbackPath, expiresAt: Date.now() + 600000 });
    try {
      const started = await this.gateway.call<Record<string, unknown>>("POST", "/v1/login/start", { ownerId: actor, pluginId: input.pluginId, providerId: input.providerId,
        expectedRevision: input.expectedRevision, flowId, callbackUrl: callback.href, releaseSha256: context.plugin.installedRelease!.sha256 }, AbortSignal.timeout(30000));
      return { ...started, manualCallbackRecommended: !isLoopback };
    } catch (error) { this.logins.delete(flowId); throw error; }
  }
  /** The flow, continued only by the account that started it. */
  private loginContext(accountId: string, flowId: string) {
    const flow = this.logins.get(flowId); if (!flow || flow.accountId !== accountId || flow.expiresAt < Date.now()) throw new AgentError("model_login_inactive", 409);
    // The platform replaced or removed the plugin while this login was in progress.
    if (this.context(flow.actor, flow.pluginId, flow.providerId).releaseSha256 !== flow.releaseSha256) throw new AgentError("model_release_changed", 409);
    return flow;
  }
  async loginCallback(accountId: string, flowId: string, params: Record<string, string>, callbackPath: string) {
    const flow = this.logins.get(flowId); if (!flow) throw new AgentError("model_login_inactive", 409);
    if (flow.callbackPath !== callbackPath) throw new AgentError("model_login_callback_mismatch", 409);
    this.loginContext(accountId, flowId);
    await this.gateway.call("POST", "/v1/login/callback", { ownerId: flow.actor, flowId, params }, AbortSignal.timeout(10000));
    this.loginContext(accountId, flowId); return { pluginId: flow.pluginId, providerId: flow.providerId, owner: flow.actor };
  }
  async submitCallbackUrl(accountId: string, flowId: string, rawCallbackUrl: string) {
    const flow = this.loginContext(accountId, flowId);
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
    await this.loginCallback(accountId, flowId, params, url.pathname);
    return { accepted: true };
  }
  async pollLogin(accountId: string, flowId: string) {
    const flow = this.loginContext(accountId, flowId);
    const result = await this.gateway.call<{ state: string; account?: unknown }>("POST", "/v1/login/poll", { ownerId: flow.actor, flowId }, AbortSignal.timeout(35000));
    try { this.loginContext(accountId, flowId); } catch (error) { await this.gateway.call("POST", "/v1/disable", { ownerId: flow.actor, pluginId: flow.pluginId }).catch(() => {}); throw error; }
    if (result.state === "ready") {
      const account = ModelAccountSummary.parse(result.account);
      this.requireOwnSummary(flow.actor, account, flow.pluginId, flow.providerId);
      return { state: "ready", account };
    }
    return { state: "pending" };
  }
  async cancelLogin(accountId: string, flowId: string) {
    const flow = this.loginContext(accountId, flowId); this.logins.delete(flowId);
    await this.gateway.call("POST", "/v1/login/cancel", { ownerId: flow.actor, flowId });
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
  async test<T>(
    actor: string,
    reference: ModelProviderReference,
    model: string,
    test: (env: Record<string, string>) => Promise<T>,
    agentType: "codex" | "claude" = "codex",
  ): Promise<T> {
    await this.validateReference(actor, reference, model);
    const grantId = randomUUID();
    const issued = await this.gateway.call<{ apiKey: string }>("POST", "/v1/grants", {
      grantId, ownerId: actor, reference, model, sessionId: `validation:${grantId}`, expiresAt: Date.now() + 90_000,
    });
    try { return await test(gatewayModelEnv(containerModelBaseUrl({ env: {}, local: true }), issued.apiKey, agentType)); }
    finally { await this.gateway.call("POST", "/v1/grants/revoke", { grantId }).catch(() => {}); }
  }
  /** Signs the owner out of a provider: its login stops working and keys issued from it are revoked. */
  async logout(actor: string, pluginId: string, providerId: string): Promise<{ loggedOut: true }> {
    this.context(actor, pluginId, providerId);
    await this.gateway.call("POST", "/v1/disable", { ownerId: actor, pluginId }, AbortSignal.timeout(5000));
    return { loggedOut: true };
  }
  /**
   * Reconciles loaded model provider plugins with the gateway at Service start: installs every
   * loaded provider release so existing logins immediately run the newest version, and disables
   * plugins the platform no longer provides.
   */
  async reconcilePlugins(): Promise<{ disabled: string[] }> {
    for (const plugin of this.registry.listPlugins()) {
      if (!plugin.installedRelease || !plugin.manifest.workerModelProviders?.length) continue;
      for (const provider of plugin.manifest.workerModelProviders) {
        await this.install(this.context("", plugin.manifest.id, provider.id));
      }
    }
    const { pluginIds } = await this.gateway.call<{ pluginIds: string[] }>("GET", "/v1/plugins", undefined, AbortSignal.timeout(5000));
    const provided = new Set(this.registry.listPlugins().filter(plugin => plugin.installedRelease && plugin.manifest.workerModelProviders?.length).map(plugin => plugin.manifest.id));
    const disabled = pluginIds.filter(id => !provided.has(id));
    for (const pluginId of disabled) await this.gateway.call("POST", "/v1/disable-plugin", { pluginId }, AbortSignal.timeout(5000));
    return { disabled };
  }
}
