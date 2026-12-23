export const HOST_PERMISSIONS = [
  "artifact.create",
  "artifact.materialize",
  "workspace.tempFile",
  "network.internal",
  "host.exec",
] as const;

export type PluginSource = "bundled" | "marketplace";
export type HostPermission = typeof HOST_PERMISSIONS[number];
export type OperationProviderType = "core" | "plugin";
export type OperationRiskLevel = "low" | "medium" | "high" | "sensitive";
export type OperationArtifactPolicy = "none" | "allowed" | "required";
export type OperationInvocationSource =
  | "cli"
  | "dashboard"
  | "main_runner"
  | "task_runner"
  | "service_api";

export interface OperationDefinition {
  readonly id: string;
  readonly pluginId?: string;
  readonly providerType?: OperationProviderType;
  readonly title: string;
  readonly description?: string;
  readonly inputSchema: unknown;
  readonly outputSchema?: unknown;
  readonly riskLevel: OperationRiskLevel;
  readonly timeoutMs?: number;
  readonly artifactPolicy: OperationArtifactPolicy;
  readonly defaultDecision?: "allow" | "deny";
}

export interface CommandContribution {
  readonly path: readonly string[];
  readonly operationId?: string;
  readonly namespace?: string;
  readonly argsSchema?: unknown;
  readonly help?: string;
}

export interface RunnerToolContribution {
  readonly name: string;
  readonly operationId: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly outputSchema?: unknown;
}

export interface SkillContribution {
  readonly id: string;
  readonly title?: string;
  readonly description?: string;
  readonly path?: string;
}

export interface ContainerCommandContribution {
  readonly binary: string;
  readonly commandPath: readonly string[];
  readonly shimScript: string;
  /** Package directory copied to $HOME/.luna-resources/commands/.runtime/<binary>. */
  readonly runtimeDirectory?: string;
}

export interface DefaultPermissionRule {
  /** Exact operation ID or trailing prefix.* within a namespace declared by this plugin's operations. */
  readonly pattern: string;
  readonly effect: "allow" | "deny";
}

export interface PluginManifest {
  /** Explicit opt-in after auditing Agent-scoped configuration, credentials and host access. */
  readonly agentScopeVersion?: 2;
  readonly id: string;
  readonly displayName: string;
  readonly version: string;
  readonly source: PluginSource;
  readonly lunaApiVersion?: string;
  readonly runtime?: {
    readonly entrypoint: string;
  };
  readonly configSchema?: unknown;
  readonly requestedHostPermissions: readonly HostPermission[];
  readonly operations: readonly OperationDefinition[];
  readonly operationNamespaces?: readonly { readonly namespace: string; readonly mode: "dynamic" }[];
  /** Explicit operation defaults override these rules; matching deny overrides allow. */
  readonly defaultPermissionRules?: readonly DefaultPermissionRule[];
  readonly commands?: readonly CommandContribution[];
  readonly tools?: readonly RunnerToolContribution[];
  readonly skills?: readonly SkillContribution[];
  readonly allowedExecutables?: readonly string[];
  readonly allowedEnvKeys?: readonly string[];
  readonly containerCommands?: readonly ContainerCommandContribution[];
  /** Model adapters executed by the Worker, never by the Service operation runtime. */
  readonly workerModelProviders?: readonly WorkerModelProviderContribution[];
  /** CLI credential providers executed in per-owner isolated adapter subprocesses on Service. */
  readonly cliCredentialProviders?: readonly CliCredentialProviderContribution[];
}

export const CLI_SECRETS_CONTAINER_DIR = "/run/secrets/luna-cli";

export type CliCredentialAuthMode = "oauth_redirect" | "device_flow";

export interface CliCredentialProviderContribution {
  readonly id: string;
  readonly displayName: string;
  readonly description?: string;
  readonly entrypoint: string;
  readonly authMode: CliCredentialAuthMode;
  readonly callbackPath?: string;
  readonly refreshLeadSeconds?: number;
  /** Non-sensitive static env vars exposed in containers (e.g. BYTECLOUD_USER_JWT_DIR). */
  readonly containerStaticEnv?: Readonly<Record<string, string>>;
  /** Optional channel type (e.g. "feishu") whose Shadow-bound credentials may be passed to resolveShadowMaterial. */
  readonly shadowChannelType?: string;
  /** Optional platform OAuth provider ID (e.g. "feishu") whose configured app credentials may be passed to the adapter. */
  readonly platformAuthProvider?: string;
}

export interface CliCredentialSecretFile {
  /** Relative path under /run/secrets/luna-cli (e.g. "bytecloud/cn.jwt" or "lark.json"). */
  readonly relativePath: string;
  readonly content: string;
}

export interface CliCredentialMaterial {
  readonly files: readonly CliCredentialSecretFile[];
  readonly expiresAt: number;
}

export interface CliCredentialShadowChannel {
  readonly type: string;
  readonly appId: string;
  readonly appSecret: string;
}

export interface CliCredentialAdapter {
  beginAuth(input: {
    readonly callbackUrl?: string;
    readonly config?: unknown;
    readonly secrets?: Readonly<Record<string, string>>;
  }): Promise<{
    readonly flowId: string;
    readonly authorizationUrl: string;
    readonly userCode?: string;
    readonly expiresAt: number;
    readonly state: unknown;
  }>;
  completeCallback?(input: {
    readonly state: unknown;
    readonly params: Readonly<Record<string, string>>;
    readonly config?: unknown;
    readonly secrets?: Readonly<Record<string, string>>;
  }): Promise<{
    readonly accountLabel: string;
    readonly refreshState: unknown;
    readonly material: CliCredentialMaterial;
  }>;
  pollAuth?(input: {
    readonly state: unknown;
    readonly config?: unknown;
    readonly secrets?: Readonly<Record<string, string>>;
  }): Promise<
    | { readonly status: "pending" }
    | {
        readonly status: "completed";
        readonly accountLabel: string;
        readonly refreshState: unknown;
        readonly material: CliCredentialMaterial;
      }
    | { readonly status: "expired" | "failed"; readonly error: string }
  >;
  refresh(input: {
    readonly refreshState: unknown;
    readonly config?: unknown;
    readonly secrets?: Readonly<Record<string, string>>;
    readonly signal: AbortSignal;
  }): Promise<
    | {
        readonly status: "ok";
        readonly refreshState: unknown;
        readonly material: CliCredentialMaterial;
      }
    | {
        readonly status: "reauth_required";
        readonly reason: string;
      }
  >;
  resolveShadowMaterial?(input: {
    readonly baseMaterial?: CliCredentialMaterial;
    readonly shadowChannel?: CliCredentialShadowChannel;
    readonly config?: unknown;
    readonly secrets?: Readonly<Record<string, string>>;
    readonly signal: AbortSignal;
  }): Promise<CliCredentialMaterial | undefined>;
  revoke?(input: { readonly refreshState: unknown }): Promise<void>;
}

export type WorkerModelProtocol = "responses" | "anthropic";

export interface WorkerModelProviderContribution {
  readonly login?:{readonly type:"oauth";readonly label:string;readonly callbackPath?:string};
  readonly id: string;
  readonly displayName: string;
  readonly entrypoint: string;
  readonly protocols: readonly WorkerModelProtocol[];
}

export interface WorkerModel {
  readonly id: string;
  readonly name: string;
  readonly contextWindow?: number | undefined;
  readonly capabilities?: Readonly<{ tools?: boolean | undefined; reasoning?: boolean | undefined }> | undefined;
}

/** An isolated Worker child receives credentials only for its selected Agent account. */
export interface WorkerModelAdapter {
  readonly login?: {
    start(callbackUrl:string):Promise<{id:string;authorizationUrl:string}>;
    callback(id:string,params:Record<string,string>):Promise<unknown>;
    poll(id:string):unknown;
    cancel(id:string):unknown;
  };
  validateCredential(credential: unknown, signal: AbortSignal): Promise<{
    credential: unknown; name: string; expiresAt: number | null; models: readonly WorkerModel[];
  }>;
  models(credential: unknown, signal: AbortSignal): Promise<readonly WorkerModel[]>;
  respond?(credential: unknown, request: Request, context: {
    sessionId: string; signal: AbortSignal;
  }): Promise<Response>;
  messages?(credential: unknown, request: Request, context: {
    sessionId: string; signal: AbortSignal;
  }): Promise<Response>;
}

export interface PluginInvocationIdentity {
  readonly pluginId: string;
  readonly operationId: string;
  readonly invocationId: string;
  readonly subject: {
    readonly userId?: string;
    readonly source: string;
  };
  readonly messageId?: string;
}

export interface PluginArtifactRow {
  readonly id: string;
  readonly name: string;
  readonly mime_type: string | null;
  readonly size_bytes: number | null;
  readonly [key: string]: unknown;
}

export interface PluginRegisterLocalFileInput {
  readonly scopeType: string;
  readonly scopeId: string;
  readonly kind: string;
  readonly name: string;
  readonly mimeType?: string;
  readonly path: string;
  readonly retentionPolicy?: string;
  readonly retentionExpiresAt?: number;
}

export interface PluginRegisterContentInput {
  readonly scopeType: string;
  readonly scopeId: string;
  readonly kind: string;
  readonly name: string;
  readonly mimeType?: string;
  readonly content: Uint8Array;
  readonly retentionPolicy?: string;
  readonly retentionExpiresAt?: number;
}

export interface PluginRuntimeContext {
  readonly scope?:Readonly<{agentId:string;shadowId:string}>;
  readonly secrets?: {get(key:string):string|undefined};
  readonly invocation: PluginInvocationIdentity;
  readonly config: unknown;
  readonly logger: {
    info(input: Record<string, unknown>, message: string): void;
    warn(input: Record<string, unknown>, message: string): void;
    error(input: Record<string, unknown>, message: string): void;
  };
  readonly workspace: {
    tempDir(input: { readonly prefix: string }): string;
    tempFile(input: { readonly prefix: string; readonly suffix?: string }): string;
  };
  readonly artifacts: {
    registerContent(input: PluginRegisterContentInput): PluginArtifactRow;
    registerLocalFile(input: PluginRegisterLocalFileInput): PluginArtifactRow;
    materializeLocalFile(input: { readonly ref: string }): {
      readonly artifactId: string;
      readonly path: string;
      readonly name: string;
      readonly mimeType: string | null;
      readonly sizeBytes: number | null;
    };
  };
  readonly host: {
    exec(input: {
      readonly cmd: string;
      readonly args: readonly string[];
      readonly stdin?: string;
      readonly env?: Record<string, string>;
    }): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
  };
}

export interface OperationInvocationInput {
  readonly operationId: string;
  readonly input: unknown;
  readonly source: OperationInvocationSource;
  readonly subjectId?: string;
  readonly runtimeContext?: PluginRuntimeContext;
}

export interface OperationInvocationResult {
  readonly status: "success" | "error";
  readonly summary: unknown;
  readonly output?: unknown;
  readonly artifacts: readonly unknown[];
}

export interface PluginRuntime {
  invoke(input: OperationInvocationInput): Promise<OperationInvocationResult>;
}

export interface PluginRuntimeFactoryContext {
  readonly manifest: PluginManifest;
  readonly config: unknown;
}

export type PluginRuntimeFactory = (
  context: PluginRuntimeFactoryContext,
) => PluginRuntime;

export interface PluginCommandInputParseRequest {
  readonly command: CommandContribution;
  readonly args: readonly string[];
  readonly env: Record<string, string | undefined>;
  readonly stdin?: string;
}

export interface PluginCommandInputParseResult {
  readonly input: Record<string, unknown>;
  readonly operationId?: string;
}

export type PluginCommandInputParser = (
  request: PluginCommandInputParseRequest,
) => PluginCommandInputParseResult;

export interface BundledPluginDefinition {
  readonly manifest: PluginManifest;
  readonly createRuntime: PluginRuntimeFactory;
  readonly parseCommandInput?: PluginCommandInputParser;
}

export function isHostPermission(value: unknown): value is HostPermission {
  return typeof value === "string" &&
    (HOST_PERMISSIONS as readonly string[]).includes(value);
}

export class PluginCommandInputError extends Error {
  readonly code = "plugin_command_input_invalid";
  constructor(message: string) {
    super(message);
    this.name = "PluginCommandInputError";
  }
}
