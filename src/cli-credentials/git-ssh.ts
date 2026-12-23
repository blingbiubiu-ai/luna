import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CLI_SECRETS_CONTAINER_DIR, type CliCredentialMaterial } from "@luna/plugin-contracts";
import { AgentError } from "@/agents/agent-store";

export const GIT_SSH_PLUGIN_ID = "luna-core";
export const GIT_SSH_PLUGIN_DISPLAY_NAME = "Luna 内置";
export const GIT_SSH_PROVIDER_ID = "git-ssh";
export const GIT_SSH_DISPLAY_NAME = "Git SSH Key";
export const GIT_SSH_DESCRIPTION =
  "为容器只读注入独立 Git SSH 私钥，支持容器内免配置 git clone / fetch / push。推荐由平台生成独立密钥对并将公钥添加到 Codebase / GitHub。";

export const GIT_SSH_PRIVATE_KEY_RELATIVE_PATH = "ssh/id_ed25519.key";
export const GIT_SSH_PUBLIC_KEY_RELATIVE_PATH = "ssh/id_ed25519.pub";
export const GIT_SSH_COMMAND_VALUE = `sh -c 'if [ -r "${CLI_SECRETS_CONTAINER_DIR}/${GIT_SSH_PRIVATE_KEY_RELATIVE_PATH}" ]; then exec ssh -i "${CLI_SECRETS_CONTAINER_DIR}/${GIT_SSH_PRIVATE_KEY_RELATIVE_PATH}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new "$@"; else exec ssh "$@"; fi' --`;

const STATIC_KEY_TTL_MS = 50 * 365 * 24 * 60 * 60 * 1000;
const MAX_SSH_PRIVATE_KEY_BYTES = 16 * 1024;

export interface GitSshKeyPair {
  readonly privateKey: string;
  readonly publicKey: string;
  readonly fingerprint: string;
  readonly source: "generated" | "imported";
}

export interface GitSshPublicMetadata {
  readonly publicKey: string;
  readonly fingerprint: string;
  readonly source: "generated" | "imported";
}

function sanitizeComment(raw?: string): string {
  const cleaned = (raw ?? "luna-container")
    .trim()
    .replace(/[^A-Za-z0-9._@+-]/g, "-")
    .slice(0, 64);
  return cleaned || "luna-container";
}

function parseFingerprint(sshKeygenOutput: string): string {
  const match = sshKeygenOutput.match(/SHA256:[A-Za-z0-9+/=]+/);
  return match ? match[0] : sshKeygenOutput.trim().split(/\s+/)[1] ?? "unknown";
}

function normalizePrivateKey(raw: string): string {
  const trimmed = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (!trimmed) {
    throw new AgentError("invalid_ssh_private_key", 422);
  }
  if (Buffer.byteLength(trimmed, "utf8") > MAX_SSH_PRIVATE_KEY_BYTES) {
    throw new AgentError("invalid_ssh_private_key_too_large", 422);
  }
  if (!trimmed.startsWith("-----BEGIN ") || !trimmed.includes("PRIVATE KEY-----")) {
    throw new AgentError("invalid_ssh_private_key_format", 422);
  }
  return `${trimmed}\n`;
}

export function generateGitSshKeyPair(comment?: string): GitSshKeyPair {
  const dir = mkdtempSync(join(tmpdir(), "luna-ssh-gen-"));
  const keyPath = join(dir, "id_ed25519");
  try {
    execFileSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-C", sanitizeComment(comment), "-f", keyPath, "-q"], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000,
    });
    const privateKey = readFileSync(keyPath, "utf8");
    const publicKey = readFileSync(`${keyPath}.pub`, "utf8").trim();
    const fpOut = execFileSync("ssh-keygen", ["-lf", `${keyPath}.pub`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
    });
    return {
      privateKey,
      publicKey,
      fingerprint: parseFingerprint(fpOut),
      source: "generated",
    };
  } catch (error) {
    if (error instanceof AgentError) throw error;
    throw new AgentError("ssh_keygen_failed", 500);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function importGitSshPrivateKey(rawPrivateKey: string): GitSshKeyPair {
  const privateKey = normalizePrivateKey(rawPrivateKey);
  const dir = mkdtempSync(join(tmpdir(), "luna-ssh-imp-"));
  const keyPath = join(dir, "id_imported");
  const pubPath = join(dir, "id_imported.pub");
  try {
    writeFileSync(keyPath, privateKey, { mode: 0o600 });
    const publicKey = execFileSync("ssh-keygen", ["-y", "-P", "", "-f", keyPath], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
    }).trim();
    if (!publicKey) {
      throw new AgentError("invalid_ssh_private_key", 422);
    }
    writeFileSync(pubPath, `${publicKey}\n`, { mode: 0o600 });
    const fpOut = execFileSync("ssh-keygen", ["-lf", pubPath], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
    });
    return {
      privateKey,
      publicKey,
      fingerprint: parseFingerprint(fpOut),
      source: "imported",
    };
  } catch (error) {
    if (error instanceof AgentError) throw error;
    throw new AgentError("invalid_ssh_private_key_or_passphrase", 422);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function buildGitSshMaterial(pair: GitSshKeyPair, now = Date.now()): CliCredentialMaterial {
  return {
    expiresAt: now + STATIC_KEY_TTL_MS,
    files: [
      { relativePath: GIT_SSH_PRIVATE_KEY_RELATIVE_PATH, content: pair.privateKey },
      { relativePath: GIT_SSH_PUBLIC_KEY_RELATIVE_PATH, content: `${pair.publicKey}\n` },
    ],
  };
}

export function extractGitSshPublicMetadata(refreshState: unknown): GitSshPublicMetadata | null {
  if (!refreshState || typeof refreshState !== "object") return null;
  const obj = refreshState as Record<string, unknown>;
  if (typeof obj.publicKey !== "string" || typeof obj.fingerprint !== "string") return null;
  const source = obj.source === "imported" ? "imported" : "generated";
  return {
    publicKey: obj.publicKey,
    fingerprint: obj.fingerprint,
    source,
  };
}
