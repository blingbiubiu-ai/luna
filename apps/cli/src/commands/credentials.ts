import type { CliResult, Env } from "@luna/cli-support/types";
import { readOption } from "@luna/cli-support/options";
import { callUnifiedService } from "@luna/cli-support/service-client";

/**
 * `luna credentials status` — list platform-managed CLI credential statuses for this Agent's owner.
 * `luna credentials auth <providerId> [--plugin <pluginId>]` — generate a fresh short-lived authorization URL
 * for the owner (starts background polling for device flows and notifies the chat upon completion).
 */
export async function runCredentialsCli(argv: readonly string[], env: Env): Promise<CliResult> {
  const sub = argv[0];
  if (sub === "status") {
    return callUnifiedService(env, { method: "GET", path: "/api/runner/credentials/status" });
  }
  if (sub === "auth") {
    const providerId = argv[1];
    if (!providerId || providerId.startsWith("-")) {
      return {
        status: "error",
        code: "invalid_credentials_command",
        message: "Usage: luna credentials auth <providerId> [--plugin <pluginId>]",
      };
    }
    const pluginId = readOption(argv.slice(2), "--plugin");
    return callUnifiedService(env, {
      method: "POST",
      path: "/api/runner/credentials/auth/start",
      body: { providerId, ...(pluginId ? { pluginId } : {}) },
    });
  }
  return {
    status: "error",
    code: "invalid_credentials_command",
    message: "Usage: luna credentials <status|auth <providerId> [--plugin <pluginId>]>",
  };
}
