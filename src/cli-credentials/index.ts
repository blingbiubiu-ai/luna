export {
  CliCredentialService,
  type CliCredentialAuthMode,
  type CliCredentialRuntimeBridge,
  type RegisteredCliCredentialProvider,
  type ShadowCliSecretBundle,
} from "./service";
export {
  CliCredentialStore,
  cliCredentialSecretCipher,
  type CliCredentialAccountRecord,
  type CliCredentialAccountStatus,
  type CliCredentialAccountSummary,
} from "./store";
export { invokeCliCredentialAdapter, resolveAgentAdapterHome, wipeAgentAdapterHome } from "./runner";
export {
  notifyAgentCliCredential,
  selectAgentNotificationShadow,
  type NotifyAgentCliCredentialInput,
} from "./agent-notifier";
export {
  GIT_SSH_COMMAND_VALUE,
  GIT_SSH_PLUGIN_ID,
  GIT_SSH_PRIVATE_KEY_RELATIVE_PATH,
  GIT_SSH_PROVIDER_ID,
  GIT_SSH_PUBLIC_KEY_RELATIVE_PATH,
  type GitSshPublicMetadata,
} from "./git-ssh";
