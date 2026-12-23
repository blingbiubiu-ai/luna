import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import { and, eq } from "drizzle-orm";

import type {
  CliCredentialMaterial,
  CliCredentialProviderContribution,
  CliCredentialSecretFile,
  CliCredentialShadowChannel,
} from "@luna/plugin-contracts";
import type { DrizzleDB } from "@/data";
import { agentShadows, channelConfigs, lunaAgents, shadowBotBindings } from "@/data/schema";
import { AgentError } from "@/agents/agent-store";
import { channelSecretCipher } from "@/channels/config-store";
import { FeishuAuthConfigStore } from "@/server/auth/feishu-oauth";
import type { PluginRegistry } from "@/plugins/registry";
import { createLogger } from "@/shared";
import { invokeCliCredentialAdapter, wipeAgentAdapterHome } from "./runner";
import { CliCredentialStore, type CliCredentialAccountRecord, type CliCredentialAccountSummary } from "./store";
import {
  buildGitSshMaterial,
  extractGitSshPublicMetadata,
  generateGitSshKeyPair,
  GIT_SSH_COMMAND_VALUE,
  GIT_SSH_DESCRIPTION,
  GIT_SSH_DISPLAY_NAME,
  GIT_SSH_PLUGIN_DISPLAY_NAME,
  GIT_SSH_PLUGIN_ID,
  GIT_SSH_PROVIDER_ID,
  importGitSshPrivateKey,
  type GitSshPublicMetadata,
} from "./git-ssh";

const logger = createLogger("cli-credentials");

const DEFAULT_REFRESH_LEAD_SEC = 600;
const AUTH_FLOW_TTL_MS = 10 * 60_000;
const SCHEDULER_INTERVAL_MS = 60_000;
const RELATIVE_SECRET_PATH_PATTERN = /^[a-z0-9][a-z0-9/_-]*\.[a-z0-9]+$/;

export type CliCredentialAuthMode = "oauth_redirect" | "device_flow" | "ssh_key";

export interface RegisteredCliCredentialProvider {
  readonly pluginId: string;
  readonly pluginDisplayName: string;
  readonly provider: Omit<CliCredentialProviderContribution, "authMode"> & { readonly authMode: CliCredentialAuthMode };
  readonly entrypoint: string;
  readonly config: unknown;
  readonly allowedEnvKeys: readonly string[];
  readonly builtin?: boolean;
}

export interface ShadowCliSecretBundle {
  readonly files: readonly CliCredentialSecretFile[];
  readonly env: Readonly<Record<string, string>>;
}

export interface CliCredentialRuntimeBridge {
  placedShadows(): readonly { readonly agentId: string; readonly shadowId: string }[];
  syncShadowCliSecrets(
    scope: { readonly agentId: string; readonly shadowId: string },
    bundle: ShadowCliSecretBundle,
    workerId?: string,
  ): Promise<void>;
  clearShadowCliSecrets(
    scope: { readonly agentId: string; readonly shadowId: string },
    workerId?: string,
  ): Promise<void>;
}

interface PendingAuthFlow {
  readonly flowId: string;
  readonly agentId: string;
  readonly pluginId: string;
  readonly providerId: string;
  readonly displayName: string;
  readonly callbackPath?: string;
  readonly callbackToken?: string;
  readonly notifyScope?: { readonly agentId: string; readonly shadowId: string };
  readonly state: unknown;
  readonly authorizationUrl: string;
  readonly userCode?: string;
  readonly expiresAt: number;
}

export class CliCredentialService {
  private readonly store: CliCredentialStore;
  private readonly flows = new Map<string, PendingAuthFlow>();
  private readonly autoPollTimers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly refreshLocks = new Map<string, Promise<CliCredentialAccountRecord | null>>();
  private schedulerTimer?: ReturnType<typeof setInterval>;
  private runtimeBridge?: CliCredentialRuntimeBridge;
  private expiryNotifier?: (input: {
    readonly agentId: string;
    readonly pluginId: string;
    readonly providerId: string;
    readonly displayName: string;
    readonly reason: string;
  }) => Promise<void>;
  private completionNotifier?: (input: {
    readonly agentId: string;
    readonly pluginId: string;
    readonly providerId: string;
    readonly displayName: string;
    readonly accountLabel: string;
    readonly notifyScope?: { readonly agentId: string; readonly shadowId: string };
  }) => Promise<void>;

  constructor(
    private readonly db: DrizzleDB,
    private readonly registry: PluginRegistry,
    private readonly options?: {
      readonly store?: CliCredentialStore;
      readonly baseHome?: string;
    },
  ) {
    this.store = options?.store ?? new CliCredentialStore(db);
  }

  attachRuntime(bridge: CliCredentialRuntimeBridge): void {
    this.runtimeBridge = bridge;
  }

  setExpiryNotifier(
    notifier: (input: {
      readonly agentId: string;
      readonly pluginId: string;
      readonly providerId: string;
      readonly displayName: string;
      readonly reason: string;
    }) => Promise<void>,
  ): void {
    this.expiryNotifier = notifier;
  }

  setCompletionNotifier(
    notifier: (input: {
      readonly agentId: string;
      readonly pluginId: string;
      readonly providerId: string;
      readonly displayName: string;
      readonly accountLabel: string;
      readonly notifyScope?: { readonly agentId: string; readonly shadowId: string };
    }) => Promise<void>,
  ): void {
    this.completionNotifier = notifier;
  }

  listProviders(): RegisteredCliCredentialProvider[] {
    const results: RegisteredCliCredentialProvider[] = [];
    for (const plugin of this.registry.listPlugins()) {
      const baseDir = plugin.installedRelease?.path;
      for (const provider of plugin.manifest.cliCredentialProviders ?? []) {
        const entrypoint = baseDir ? resolve(baseDir, provider.entrypoint) : resolve(provider.entrypoint);
        results.push({
          pluginId: plugin.manifest.id,
          pluginDisplayName: plugin.manifest.displayName,
          provider,
          entrypoint,
          config: plugin.config,
          allowedEnvKeys: plugin.manifest.allowedEnvKeys ?? [],
        });
      }
    }
    results.push({
      pluginId: GIT_SSH_PLUGIN_ID,
      pluginDisplayName: GIT_SSH_PLUGIN_DISPLAY_NAME,
      provider: {
        id: GIT_SSH_PROVIDER_ID,
        displayName: GIT_SSH_DISPLAY_NAME,
        description: GIT_SSH_DESCRIPTION,
        authMode: "ssh_key",
        entrypoint: "",
        containerStaticEnv: {
          GIT_SSH_COMMAND: GIT_SSH_COMMAND_VALUE,
        },
      },
      entrypoint: "",
      config: {},
      allowedEnvKeys: [],
      builtin: true,
    });
    return results;
  }

  callbackPaths(): string[] {
    const paths = new Set<string>(["/api/cli-credentials/oauth/callback"]);
    for (const item of this.listProviders()) {
      if (item.provider.callbackPath) paths.add(item.provider.callbackPath);
    }
    return [...paths];
  }

  containerStaticEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const item of this.listProviders()) {
      for (const [k, v] of Object.entries(item.provider.containerStaticEnv ?? {})) {
        env[k] = v;
      }
    }
    return env;
  }

  private requireProvider(pluginId: string, providerId: string): RegisteredCliCredentialProvider {
    const found = this.listProviders().find(
      (item) => item.pluginId === pluginId && item.provider.id === providerId,
    );
    if (!found) throw new AgentError("cli_credential_provider_not_found", 404);
    return found;
  }

  listAccounts(agentId: string): Array<{
    readonly pluginId: string;
    readonly pluginDisplayName: string;
    readonly providerId: string;
    readonly displayName: string;
    readonly description?: string;
    readonly authMode: CliCredentialAuthMode;
    readonly account: CliCredentialAccountSummary | null;
    readonly sshPublic?: GitSshPublicMetadata | null;
  }> {
    const accounts = new Map(
      this.store.listByAgent(agentId).map((acct) => [`${acct.pluginId}:${acct.providerId}`, acct]),
    );
    return this.listProviders().map((item) => {
      const summary = accounts.get(`${item.pluginId}:${item.provider.id}`) ?? null;
      let sshPublic: GitSshPublicMetadata | null | undefined;
      if (item.provider.authMode === "ssh_key") {
        if (summary && summary.status === "active") {
          const full = this.store.get(agentId, item.pluginId, item.provider.id);
          sshPublic = extractGitSshPublicMetadata(full?.refreshState);
        } else {
          sshPublic = null;
        }
      }
      return {
        pluginId: item.pluginId,
        pluginDisplayName: item.pluginDisplayName,
        providerId: item.provider.id,
        displayName: item.provider.displayName,
        ...(item.provider.description ? { description: item.provider.description } : {}),
        authMode: item.provider.authMode,
        account: summary,
        ...(sshPublic !== undefined ? { sshPublic } : {}),
      };
    });
  }

  async generateGitSshKey(agentId: string, label?: string): Promise<{
    readonly account: CliCredentialAccountSummary;
    readonly sshPublic: GitSshPublicMetadata;
  }> {
    const comment = label?.trim() || `luna-${agentId.slice(0, 8)}`;
    const pair = generateGitSshKeyPair(comment);
    const material = buildGitSshMaterial(pair);
    validateMaterial(material);
    const accountLabel = label?.trim() ? `${label.trim()} (${pair.fingerprint})` : pair.fingerprint;
    const saved = this.store.upsertActive({
      agentId,
      pluginId: GIT_SSH_PLUGIN_ID,
      providerId: GIT_SSH_PROVIDER_ID,
      accountLabel,
      refreshState: {
        publicKey: pair.publicKey,
        fingerprint: pair.fingerprint,
        source: pair.source,
      },
      material,
    });
    await this.syncAgentShadows(agentId);
    return {
      account: toSummary(saved),
      sshPublic: {
        publicKey: pair.publicKey,
        fingerprint: pair.fingerprint,
        source: pair.source,
      },
    };
  }

  async importGitSshKey(agentId: string, privateKey: string, label?: string): Promise<{
    readonly account: CliCredentialAccountSummary;
    readonly sshPublic: GitSshPublicMetadata;
  }> {
    const pair = importGitSshPrivateKey(privateKey);
    const material = buildGitSshMaterial(pair);
    validateMaterial(material);
    const accountLabel = label?.trim() ? `${label.trim()} (${pair.fingerprint})` : pair.fingerprint;
    const saved = this.store.upsertActive({
      agentId,
      pluginId: GIT_SSH_PLUGIN_ID,
      providerId: GIT_SSH_PROVIDER_ID,
      accountLabel,
      refreshState: {
        publicKey: pair.publicKey,
        fingerprint: pair.fingerprint,
        source: pair.source,
      },
      material,
    });
    await this.syncAgentShadows(agentId);
    return {
      account: toSummary(saved),
      sshPublic: {
        publicKey: pair.publicKey,
        fingerprint: pair.fingerprint,
        source: pair.source,
      },
    };
  }

  async startAuth(
    agentId: string,
    pluginId: string,
    providerId: string,
    origin: string,
    options?: {
      readonly autoPoll?: boolean;
      readonly notifyScope?: { readonly agentId: string; readonly shadowId: string };
    },
  ) {
    this.pruneExpiredFlows();
    const entry = this.requireProvider(pluginId, providerId);
    if (entry.provider.authMode === "ssh_key") {
      throw new AgentError("cli_credential_ssh_key_dashboard_only", 400);
    }
    const flowId = randomUUID();
    const callbackPath = entry.provider.callbackPath ?? "/api/cli-credentials/oauth/callback";
    const callbackToken = entry.provider.authMode === "oauth_redirect" ? randomBytes(16).toString("hex") : undefined;
    const effectiveOrigin = this.resolvePublicOrigin(origin);
    const callbackUrl =
      entry.provider.authMode === "oauth_redirect"
        ? `${effectiveOrigin}${callbackPath}?flowId=${encodeURIComponent(flowId)}&flowToken=${encodeURIComponent(callbackToken!)}`
        : undefined;

    const began = await invokeCliCredentialAdapter<{
      flowId?: string;
      authorizationUrl: string;
      userCode?: string;
      expiresAt: number;
      state: unknown;
    }>({
      agentId,
      pluginId,
      providerId,
      entrypoint: entry.entrypoint,
      method: "beginAuth",
      input: callbackUrl ? { callbackUrl } : {},
      config: entry.config,
      secrets: this.resolveProviderSecrets(entry),
      allowedEnvKeys: entry.allowedEnvKeys,
      baseHome: this.options?.baseHome,
    });

    const expiresAt = Math.min(began.expiresAt || Date.now() + AUTH_FLOW_TTL_MS, Date.now() + AUTH_FLOW_TTL_MS);
    const flow: PendingAuthFlow = {
      flowId,
      agentId,
      pluginId,
      providerId,
      displayName: entry.provider.displayName,
      ...(callbackUrl && callbackToken ? { callbackPath, callbackToken } : {}),
      ...(options?.notifyScope ? { notifyScope: options.notifyScope } : {}),
      state: began.state,
      authorizationUrl: began.authorizationUrl,
      ...(began.userCode ? { userCode: began.userCode } : {}),
      expiresAt,
    };
    this.flows.set(flowId, flow);
    if (options?.autoPoll && entry.provider.authMode === "device_flow") {
      this.startAutoPoll(flowId, agentId);
    }
    return {
      flowId,
      agentId,
      pluginId,
      providerId,
      displayName: entry.provider.displayName,
      authMode: entry.provider.authMode,
      authorizationUrl: flow.authorizationUrl,
      ...(flow.userCode ? { userCode: flow.userCode } : {}),
      expiresAt: flow.expiresAt,
    };
  }

  private resolvePublicOrigin(requestOrigin: string): string {
    const clean = requestOrigin.replace(/\/+$/, "");
    if (!/host\.docker\.internal/i.test(clean)) return clean;
    const configured = new FeishuAuthConfigStore({ db: this.db }).resolveActiveCredentials()?.publicBaseUrl?.trim();
    if (configured) return configured.replace(/\/+$/, "");
    return clean.replace(/host\.docker\.internal/i, "127.0.0.1");
  }

  private startAutoPoll(flowId: string, agentId: string): void {
    this.stopAutoPoll(flowId);
    let inFlight = false;
    const timer = setInterval(() => {
      if (inFlight) return;
      if (!this.flows.has(flowId)) {
        this.stopAutoPoll(flowId);
        return;
      }
      inFlight = true;
      void this.pollAuth(agentId, flowId)
        .then((res) => {
          if (res.status !== "pending") this.stopAutoPoll(flowId);
        })
        .catch(() => {
          if (!this.flows.has(flowId)) this.stopAutoPoll(flowId);
        })
        .finally(() => {
          inFlight = false;
        });
    }, 4000);
    timer.unref?.();
    this.autoPollTimers.set(flowId, timer);
  }

  private stopAutoPoll(flowId: string): void {
    const timer = this.autoPollTimers.get(flowId);
    if (timer) {
      clearInterval(timer);
      this.autoPollTimers.delete(flowId);
    }
  }

  async pollAuth(agentId: string, flowId: string) {
    this.pruneExpiredFlows();
    const flow = this.flows.get(flowId);
    if (!flow || flow.agentId !== agentId) throw new AgentError("cli_credential_flow_not_found", 404);
    const entry = this.requireProvider(flow.pluginId, flow.providerId);

    const polled = await invokeCliCredentialAdapter<
      | { status: "pending" }
      | { status: "completed"; accountLabel: string; refreshState: unknown; material: CliCredentialMaterial }
      | { status: "expired" | "failed"; error: string }
    >({
      agentId,
      pluginId: flow.pluginId,
      providerId: flow.providerId,
      entrypoint: entry.entrypoint,
      method: "pollAuth",
      input: { state: flow.state },
      config: entry.config,
      secrets: this.resolveProviderSecrets(entry),
      allowedEnvKeys: entry.allowedEnvKeys,
      baseHome: this.options?.baseHome,
    });

    if (polled.status === "pending") {
      return { status: "pending" as const };
    }
    this.flows.delete(flowId);
    this.stopAutoPoll(flowId);
    if (polled.status !== "completed") {
      return { status: polled.status, error: polled.error };
    }

    validateMaterial(polled.material);
    const saved = this.store.upsertActive({
      agentId,
      pluginId: flow.pluginId,
      providerId: flow.providerId,
      accountLabel: polled.accountLabel,
      refreshState: polled.refreshState,
      material: polled.material,
    });
    void this.syncAgentShadows(agentId).catch((error) => {
      logger.warn({ agentId, error: String(error) }, "Failed to sync CLI credentials to Shadows after auth");
    });
    if (flow.notifyScope && this.completionNotifier) {
      void this.completionNotifier({
        agentId,
        pluginId: flow.pluginId,
        providerId: flow.providerId,
        displayName: flow.displayName,
        accountLabel: polled.accountLabel,
        notifyScope: flow.notifyScope,
      }).catch((err) => logger.warn({ agentId, error: String(err) }, "Failed to send CLI credential completion notice"));
    }
    return { status: "completed" as const, account: toSummary(saved) };
  }

  getFlowAgentId(flowId: string): string | undefined {
    this.pruneExpiredFlows();
    return this.flows.get(flowId)?.agentId;
  }

  async completeCallback(
    flowId: string,
    params: Record<string, string>,
    path: string,
    flowToken?: string,
    authorizedBySession = false,
  ) {
    this.pruneExpiredFlows();
    const flow = this.flows.get(flowId);
    if (!flow) throw new AgentError("cli_credential_flow_not_found", 404);
    const tokenValid =
      Boolean(flow.callbackToken && flowToken) &&
      flow.callbackToken!.length === flowToken!.length &&
      timingSafeEqual(Buffer.from(flow.callbackToken!), Buffer.from(flowToken!));
    if (!authorizedBySession && !tokenValid) throw new AgentError("cli_credential_auth_required", 401);
    if (flow.callbackPath && flow.callbackPath !== path) throw new AgentError("cli_credential_callback_mismatch", 400);
    const entry = this.requireProvider(flow.pluginId, flow.providerId);
    this.flows.delete(flowId);

    const completed = await invokeCliCredentialAdapter<{
      accountLabel: string;
      refreshState: unknown;
      material: CliCredentialMaterial;
    }>({
      agentId: flow.agentId,
      pluginId: flow.pluginId,
      providerId: flow.providerId,
      entrypoint: entry.entrypoint,
      method: "completeCallback",
      input: { state: flow.state, params },
      config: entry.config,
      secrets: this.resolveProviderSecrets(entry),
      allowedEnvKeys: entry.allowedEnvKeys,
      baseHome: this.options?.baseHome,
    });

    validateMaterial(completed.material);
    const saved = this.store.upsertActive({
      agentId: flow.agentId,
      pluginId: flow.pluginId,
      providerId: flow.providerId,
      accountLabel: completed.accountLabel,
      refreshState: completed.refreshState,
      material: completed.material,
    });
    void this.syncAgentShadows(flow.agentId).catch((error) => {
      logger.warn({ agentId: flow.agentId, error: String(error) }, "Failed to sync CLI credentials to Shadows after OAuth callback");
    });
    if (flow.notifyScope && this.completionNotifier) {
      void this.completionNotifier({
        agentId: flow.agentId,
        pluginId: flow.pluginId,
        providerId: flow.providerId,
        displayName: flow.displayName,
        accountLabel: completed.accountLabel,
        notifyScope: flow.notifyScope,
      }).catch((err) => logger.warn({ agentId: flow.agentId, error: String(err) }, "Failed to send CLI credential completion notice"));
    }
    return {
      agentId: flow.agentId,
      pluginId: flow.pluginId,
      providerId: flow.providerId,
      displayName: flow.displayName,
      account: toSummary(saved),
      fromChat: Boolean(flow.notifyScope),
    };
  }

  cancelAuth(agentId: string, flowId: string): { cancelled: boolean } {
    const flow = this.flows.get(flowId);
    if (!flow || flow.agentId !== agentId) return { cancelled: false };
    this.flows.delete(flowId);
    this.stopAutoPoll(flowId);
    return { cancelled: true };
  }

  async refreshAccount(
    agentId: string,
    pluginId: string,
    providerId: string,
    options?: { readonly force?: boolean; readonly syncShadows?: boolean },
  ): Promise<CliCredentialAccountRecord | null> {
    const lockKey = `${agentId}:${pluginId}:${providerId}`;
    const existing = this.refreshLocks.get(lockKey);
    if (existing) return existing;

    const promise = this.doRefreshAccount(agentId, pluginId, providerId, options).finally(() => {
      if (this.refreshLocks.get(lockKey) === promise) {
        this.refreshLocks.delete(lockKey);
      }
    });
    this.refreshLocks.set(lockKey, promise);
    return promise;
  }

  private async doRefreshAccount(
    agentId: string,
    pluginId: string,
    providerId: string,
    options?: { readonly force?: boolean; readonly syncShadows?: boolean },
  ): Promise<CliCredentialAccountRecord | null> {
    const entry = this.requireProvider(pluginId, providerId);
    const record = this.store.get(agentId, pluginId, providerId);
    if (!record || record.status !== "active") return null;
    if (entry.provider.authMode === "ssh_key" || entry.builtin) {
      return record;
    }

    const leadMs = (entry.provider.refreshLeadSeconds ?? DEFAULT_REFRESH_LEAD_SEC) * 1000;
    if (!options?.force && record.material && record.materialExpiresAt && record.materialExpiresAt - Date.now() > leadMs) {
      return record;
    }

    try {
      const refreshed = await invokeCliCredentialAdapter<
        | { status: "ok"; refreshState: unknown; material: CliCredentialMaterial }
        | { status: "reauth_required"; reason: string }
      >({
        agentId,
        pluginId,
        providerId,
        entrypoint: entry.entrypoint,
        method: "refresh",
        input: { refreshState: record.refreshState },
        config: entry.config,
        secrets: this.resolveProviderSecrets(entry),
        allowedEnvKeys: entry.allowedEnvKeys,
        baseHome: this.options?.baseHome,
      });

      if (refreshed.status === "reauth_required") {
        const shouldAlert = record.alertedAt === null;
        this.store.markExpired(agentId, pluginId, providerId, refreshed.reason, shouldAlert ? Date.now() : undefined);
        if (shouldAlert && this.expiryNotifier) {
          void this.expiryNotifier({
            agentId,
            pluginId,
            providerId,
            displayName: entry.provider.displayName,
            reason: refreshed.reason,
          }).catch((err) => logger.warn({ agentId, pluginId, providerId, error: String(err) }, "Failed to send CLI credential expiry alert"));
        }
        return null;
      }

      validateMaterial(refreshed.material);
      // Persist rotated refreshState atomically BEFORE pushing to Workers.
      const saved = this.store.upsertActive({
        agentId,
        pluginId,
        providerId,
        accountLabel: record.accountLabel ?? agentId,
        refreshState: refreshed.refreshState,
        material: refreshed.material,
      });
      if (options?.syncShadows !== false) {
        await this.syncAgentShadows(agentId);
      }
      return saved;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.store.recordRefreshError(agentId, pluginId, providerId, message);
      logger.warn({ agentId, pluginId, providerId, error: message }, "CLI credential refresh failed");
      return record;
    }
  }

  async logout(agentId: string, pluginId: string, providerId: string): Promise<{ status: "signed_out" }> {
    const record = this.store.get(agentId, pluginId, providerId);
    const entry = this.listProviders().find((item) => item.pluginId === pluginId && item.provider.id === providerId);
    if (record && entry && !entry.builtin) {
      try {
        await invokeCliCredentialAdapter({
          agentId,
          pluginId,
          providerId,
          entrypoint: entry.entrypoint,
          method: "revoke",
          input: { refreshState: record.refreshState },
          config: entry.config,
          secrets: this.resolveProviderSecrets(entry),
          allowedEnvKeys: entry.allowedEnvKeys,
          timeoutMs: 15_000,
          baseHome: this.options?.baseHome,
        });
      } catch {
        // Best effort revoke; always clear local state and Worker files.
      }
    }
    this.store.markSignedOut(agentId, pluginId, providerId);
    wipeAgentAdapterHome(agentId, pluginId, providerId, this.options?.baseHome);
    await this.syncAgentShadows(agentId);
    return { status: "signed_out" };
  }

  async resolveShadowBundle(scope: { readonly agentId: string; readonly shadowId: string }): Promise<ShadowCliSecretBundle> {
    const agent = this.db.select().from(lunaAgents).where(eq(lunaAgents.id, scope.agentId)).get();
    if (!agent) return { files: [], env: {} };
    const providers = this.listProviders();
    const files = new Map<string, string>();
    const env: Record<string, string> = {};

    for (const entry of providers) {
      let account = this.store.get(scope.agentId, entry.pluginId, entry.provider.id);
      if (account?.status === "active") {
        const leadMs = (entry.provider.refreshLeadSeconds ?? DEFAULT_REFRESH_LEAD_SEC) * 1000;
        if (!account.material || !account.materialExpiresAt || account.materialExpiresAt - Date.now() <= leadMs) {
          account = (await this.refreshAccount(scope.agentId, entry.pluginId, entry.provider.id, { syncShadows: false })) ?? undefined;
        }
      }

      let material: CliCredentialMaterial | undefined =
        account?.status === "active" && account.material && account.materialExpiresAt && account.materialExpiresAt > Date.now()
          ? account.material
          : undefined;

      if (entry.provider.shadowChannelType) {
        const shadowChannel = this.resolveShadowChannel(scope, entry.provider.shadowChannelType);
        if (shadowChannel || material) {
          try {
            const merged = await invokeCliCredentialAdapter<CliCredentialMaterial | undefined>({
              agentId: scope.agentId,
              pluginId: entry.pluginId,
              providerId: entry.provider.id,
              entrypoint: entry.entrypoint,
              method: "resolveShadowMaterial",
              input: {
                ...(material ? { baseMaterial: material } : {}),
                ...(shadowChannel ? { shadowChannel } : {}),
              },
              config: entry.config,
              secrets: this.resolveProviderSecrets(entry),
              allowedEnvKeys: entry.allowedEnvKeys,
              timeoutMs: 20_000,
              baseHome: this.options?.baseHome,
            });
            if (merged) {
              validateMaterial(merged);
              material = merged;
            }
          } catch (error) {
            logger.warn(
              { agentId: scope.agentId, shadowId: scope.shadowId, providerId: entry.provider.id, error: String(error) },
              "resolveShadowMaterial failed; falling back to base material",
            );
          }
        }
      }

      if (material) {
        for (const file of material.files) {
          files.set(file.relativePath, file.content);
        }
        for (const [k, v] of Object.entries(entry.provider.containerStaticEnv ?? {})) {
          env[k] = v;
        }
      }
    }

    return {
      files: [...files.entries()].map(([relativePath, content]) => ({ relativePath, content })),
      env,
    };
  }

  async syncShadow(scope: { readonly agentId: string; readonly shadowId: string }, workerId?: string): Promise<void> {
    if (!this.runtimeBridge) return;
    const bundle = await this.resolveShadowBundle(scope);
    if (bundle.files.length === 0) {
      await this.runtimeBridge.clearShadowCliSecrets(scope, workerId);
      return;
    }
    await this.runtimeBridge.syncShadowCliSecrets(scope, bundle, workerId);
  }

  async syncAgentShadows(agentId: string): Promise<void> {
    if (!this.runtimeBridge) return;
    for (const scope of this.runtimeBridge.placedShadows()) {
      if (scope.agentId !== agentId) continue;
      try {
        await this.syncShadow(scope);
      } catch (error) {
        logger.warn({ scope, error: String(error) }, "Failed to push CLI secrets to Shadow");
      }
    }
  }

  startScheduler(): void {
    if (this.schedulerTimer) return;
    this.schedulerTimer = setInterval(() => {
      void this.runScheduledTick().catch((error) => {
        logger.warn({ error: String(error) }, "CLI credential refresh scheduler tick failed");
      });
    }, SCHEDULER_INTERVAL_MS);
    this.schedulerTimer.unref?.();
  }

  stopScheduler(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = undefined;
    }
    for (const flowId of [...this.autoPollTimers.keys()]) {
      this.stopAutoPoll(flowId);
    }
  }

  async runScheduledTick(): Promise<void> {
    const providers = this.listProviders();
    if (providers.length === 0) return;
    const maxLeadMs = Math.max(
      DEFAULT_REFRESH_LEAD_SEC,
      ...providers.map((p) => p.provider.refreshLeadSeconds ?? DEFAULT_REFRESH_LEAD_SEC),
    ) * 1000;
    const expiring = this.store.listExpiringActive(Date.now() + maxLeadMs);
    for (const account of expiring) {
      await this.refreshAccount(account.agentId, account.pluginId, account.providerId);
    }
  }

  private resolveProviderSecrets(entry: RegisteredCliCredentialProvider): Record<string, string> {
    if (entry.provider.platformAuthProvider === "feishu") {
      const creds = new FeishuAuthConfigStore({ db: this.db }).resolveActiveCredentials();
      if (creds) {
        return {
          platformAuthAppId: creds.appId,
          platformAuthAppSecret: creds.appSecret,
          platformAuthHost: creds.feishuHost,
          ...(creds.publicBaseUrl ? { platformAuthPublicBaseUrl: creds.publicBaseUrl } : {}),
        };
      }
    }
    return {};
  }

  private resolveShadowChannel(
    scope: { readonly agentId: string; readonly shadowId: string },
    channelType: string,
  ): CliCredentialShadowChannel | undefined {
    const row = this.db
      .select({ channel: channelConfigs })
      .from(channelConfigs)
      .innerJoin(
        shadowBotBindings,
        and(
          eq(shadowBotBindings.channelConfigId, channelConfigs.id),
          eq(shadowBotBindings.shadowId, scope.shadowId),
          eq(shadowBotBindings.status, "active"),
        ),
      )
      .innerJoin(
        agentShadows,
        and(eq(agentShadows.id, shadowBotBindings.shadowId), eq(agentShadows.status, "active")),
      )
      .where(
        and(
          eq(channelConfigs.agentId, scope.agentId),
          eq(channelConfigs.type, channelType),
          eq(channelConfigs.enabled, true),
        ),
      )
      .get();

    if (!row?.channel.secret) return undefined;
    try {
      const cipher = channelSecretCipher();
      const appSecret = cipher.decrypt({
        profileId: row.channel.id,
        revisionId: "channel-v1",
        key: "app_secret",
        ...row.channel.secret,
      });
      return { type: row.channel.type, appId: row.channel.appId, appSecret };
    } catch {
      return undefined;
    }
  }

  private pruneExpiredFlows(): void {
    const now = Date.now();
    for (const [id, flow] of this.flows) {
      if (flow.expiresAt <= now) {
        this.flows.delete(id);
        this.stopAutoPoll(id);
      }
    }
  }
}

function validateMaterial(material: CliCredentialMaterial): void {
  if (!material || !Array.isArray(material.files) || typeof material.expiresAt !== "number") {
    throw new AgentError("cli_credential_material_invalid", 422);
  }
  for (const file of material.files) {
    if (
      typeof file.relativePath !== "string" ||
      !RELATIVE_SECRET_PATH_PATTERN.test(file.relativePath) ||
      file.relativePath.includes("..") ||
      typeof file.content !== "string" ||
      file.content.length > 128 * 1024
    ) {
      throw new AgentError("cli_credential_file_invalid", 422);
    }
  }
}

function toSummary(record: CliCredentialAccountRecord): CliCredentialAccountSummary {
  return {
    id: record.id,
    agentId: record.agentId,
    pluginId: record.pluginId,
    providerId: record.providerId,
    status: record.status,
    accountLabel: record.accountLabel,
    materialExpiresAt: record.materialExpiresAt,
    lastRefreshedAt: record.lastRefreshedAt,
    lastError: record.lastError,
    updatedAt: record.updatedAt,
  };
}
