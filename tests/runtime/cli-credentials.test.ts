import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

import { Database as SQLiteDatabase } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";

import type { PluginManifest } from "@luna/plugin-contracts";
import * as schema from "@/data/schema";
import { AgentSecretCipher } from "@/agent-config/secret-cipher";
import { PluginRegistry } from "@/plugins/registry";
import {
  CliCredentialService,
  CliCredentialStore,
  GIT_SSH_COMMAND_VALUE,
  GIT_SSH_PLUGIN_ID,
  GIT_SSH_PRIVATE_KEY_RELATIVE_PATH,
  GIT_SSH_PROVIDER_ID,
  GIT_SSH_PUBLIC_KEY_RELATIVE_PATH,
  selectAgentNotificationShadow,
  type ShadowCliSecretBundle,
} from "@/cli-credentials";
import { WorkerCliSecrets } from "../../apps/worker/src/cli-secrets";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Container CLI credentials (Agent-scoped Core + Worker)", () => {
  test("WorkerCliSecrets atomically writes, prunes stale files, rejects traversal, and clears on logout", () => {
    const dir = mkdtempSync(join(tmpdir(), "luna-worker-cli-secrets-"));
    tempDirs.push(dir);
    const secrets = new WorkerCliSecrets(dir, "worker-test", process.getuid?.() ?? 1000, process.getgid?.() ?? 1000, join(dir, "shm"));
    const scope = { agentId: "agent-1", shadowId: "shadow-1" };

    secrets.sync(scope, {
      files: [
        { relativePath: "bytecloud/cn.jwt", content: "jwt-v1" },
        { relativePath: "lark.json", content: '{"user":{"userAccessToken":"u1"}}' },
      ],
    });
    expect(readFileSync(join(secrets.shadowDir(scope), "bytecloud/cn.jwt"), "utf8")).toBe("jwt-v1");
    expect(readFileSync(join(secrets.shadowDir(scope), "lark.json"), "utf8")).toContain("u1");

    // Rotate cn.jwt and drop lark.json -> stale lark.json should be pruned.
    secrets.sync(scope, {
      files: [{ relativePath: "bytecloud/cn.jwt", content: "jwt-v2" }],
    });
    expect(readFileSync(join(secrets.shadowDir(scope), "bytecloud/cn.jwt"), "utf8")).toBe("jwt-v2");
    expect(existsSync(join(secrets.shadowDir(scope), "lark.json"))).toBe(false);

    // Reject path traversal.
    expect(() =>
      secrets.sync(scope, { files: [{ relativePath: "../escape.jwt", content: "bad" }] }),
    ).toThrow();

    // Clear removes files while keeping bind-mounted directory intact.
    secrets.clear(scope);
    expect(existsSync(secrets.shadowDir(scope))).toBe(true);
    expect(existsSync(join(secrets.shadowDir(scope), "bytecloud/cn.jwt"))).toBe(false);
  });

  test("CliCredentialService scopes credentials per Agent, isolates across Agents, shares across Shadows of same Agent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "luna-cli-cred-svc-"));
    tempDirs.push(dir);
    const sqlite = new SQLiteDatabase(":memory:");
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: join(import.meta.dir, "../../src/data/drizzle") });
    const now = Date.now();
    sqlite.exec(`PRAGMA foreign_keys = OFF;`);
    sqlite.exec(`INSERT INTO luna_agents (id, owner_account_id, name, default_shadow_id, status, created_at, updated_at) VALUES ('agent-1', 'owner-1', 'Agent One', 'shadow-1a', 'active', ${now}, ${now});`);
    sqlite.exec(`INSERT INTO luna_agents (id, owner_account_id, name, default_shadow_id, status, created_at, updated_at) VALUES ('agent-2', 'owner-1', 'Agent Two', 'shadow-2', 'active', ${now}, ${now});`);
    const cipher = AgentSecretCipher.fromEnvironment({
      LUNA_AGENT_CONFIG_MASTER_KEY: randomBytes(32).toString("base64"),
    });
    const store = new CliCredentialStore(db, cipher);

    const adapterPath = join(dir, "mock-adapter.js");
    writeFileSync(
      adapterPath,
      `
      export function createCliCredentialAdapter() {
        return {
          async beginAuth() {
            return {
              flowId: "f1",
              authorizationUrl: "https://sso.example.com/device",
              userCode: "ABCD-1234",
              expiresAt: Date.now() + 600000,
              state: { token: "tok1" },
            };
          },
          async pollAuth() {
            return {
              status: "completed",
              accountLabel: "alice@example.com",
              refreshState: { version: 1 },
              material: {
                files: [{ relativePath: "bytecloud/cn.jwt", content: "jwt-initial" }],
                expiresAt: Date.now() + 3600000,
              },
            };
          },
          async refresh({ refreshState }) {
            const next = (refreshState?.version ?? 1) + 1;
            return {
              status: "ok",
              refreshState: { version: next },
              material: {
                files: [{ relativePath: "bytecloud/cn.jwt", content: "jwt-v" + next }],
                expiresAt: Date.now() + 7200000,
              },
            };
          },
        };
      }
      `,
    );

    const registry = new PluginRegistry();
    const manifest: PluginManifest = {
      id: "mock-plugin",
      displayName: "Mock Plugin",
      version: "1.0.0",
      source: "marketplace",
      agentScopeVersion: 2,
      runtime: { entrypoint: "plugin.js" },
      requestedHostPermissions: [],
      operations: [],
      cliCredentialProviders: [
        {
          id: "bytecloud-jwt",
          displayName: "ByteCloud",
          entrypoint: "mock-adapter.js",
          authMode: "device_flow",
          refreshLeadSeconds: 600,
          containerStaticEnv: { BYTECLOUD_USER_JWT_DIR: "/run/secrets/luna-cli/bytecloud" },
        },
      ],
    };
    registry.registerPlugin(
      manifest,
      () => ({ invoke: async () => ({ status: "success", summary: {}, artifacts: [] }) }),
      {},
      undefined,
      { path: dir, sha256: "deadbeef" },
    );

    const syncedScopes: Array<{ agentId: string; shadowId: string; bundle: ShadowCliSecretBundle }> = [];
    let clearCount = 0;
    const service = new CliCredentialService(db, registry, { store, baseHome: dir });
    service.attachRuntime({
      placedShadows: () => [
        { agentId: "agent-1", shadowId: "shadow-1a" },
        { agentId: "agent-1", shadowId: "shadow-1b" },
        { agentId: "agent-2", shadowId: "shadow-2" },
      ],
      syncShadowCliSecrets: async (scope, bundle) => { syncedScopes.push({ ...scope, bundle }); },
      clearShadowCliSecrets: async () => { clearCount++; },
    });

    expect(service.containerStaticEnv()).toEqual({
      BYTECLOUD_USER_JWT_DIR: "/run/secrets/luna-cli/bytecloud",
      GIT_SSH_COMMAND: GIT_SSH_COMMAND_VALUE,
    });

    const started = await service.startAuth("agent-1", "mock-plugin", "bytecloud-jwt", "http://127.0.0.1:8090");
    expect(started.userCode).toBe("ABCD-1234");

    const polled = await service.pollAuth("agent-1", started.flowId);
    expect(polled.status).toBe("completed");

    const accounts1 = service.listAccounts("agent-1");
    expect(accounts1[0]?.account?.status).toBe("active");
    expect(accounts1[0]?.account?.accountLabel).toBe("alice@example.com");

    // Agent 2 has ZERO credentials from Agent 1 (strict per-Agent isolation).
    expect(service.listAccounts("agent-2")[0]?.account).toBeNull();
    const bundle2 = await service.resolveShadowBundle({ agentId: "agent-2", shadowId: "shadow-2" });
    expect(bundle2.files).toEqual([]);

    // Force refresh increments refreshState version and syncs BOTH Shadows of agent-1 (never agent-2).
    const refreshed = await service.refreshAccount("agent-1", "mock-plugin", "bytecloud-jwt", { force: true });
    expect(refreshed?.material?.files[0]?.content).toBe("jwt-v2");
    expect(syncedScopes.some((s) => s.agentId === "agent-1" && s.shadowId === "shadow-1a")).toBe(true);
    expect(syncedScopes.some((s) => s.agentId === "agent-1" && s.shadowId === "shadow-1b")).toBe(true);
    expect(syncedScopes.some((s) => s.agentId === "agent-2")).toBe(false);

    await service.logout("agent-1", "mock-plugin", "bytecloud-jwt");
    expect(service.listAccounts("agent-1")[0]?.account?.status).toBe("signed_out");
    expect(clearCount).toBe(2); // Both Shadows of agent-1 cleared.
    sqlite.close();
  });

  test("selectAgentNotificationShadow selects best active Shadow within the exact Agent only", () => {
    const sqlite = new SQLiteDatabase(":memory:");
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: join(import.meta.dir, "../../src/data/drizzle") });
    const now = Date.now();
    sqlite.exec(`PRAGMA foreign_keys = OFF;`);
    sqlite.exec(`INSERT INTO luna_agents (id, owner_account_id, name, default_shadow_id, status, created_at, updated_at) VALUES ('a-1', 'u1', 'Agent 1', 's-dash', 'active', ${now}, ${now});`);
    sqlite.exec(`INSERT INTO users (id, agent_id, kind, display_name, created_at, updated_at) VALUES ('ru1', 'a-1', 'bot', 'Bot1', ${now}, ${now});`);
    sqlite.exec(`INSERT INTO agent_shadows (id, agent_id, name, reply_user_id, status, created_at, updated_at) VALUES ('s-dash', 'a-1', 'Default', 'ru1', 'active', ${now}, ${now});`);

    // Without any Feishu bot bound on a-1, falls back to its Dashboard Shadow.
    expect(selectAgentNotificationShadow(db, "a-1")).toEqual({ agentId: "a-1", shadowId: "s-dash" });

    // Bind a Feishu bot on a second Shadow of the SAME Agent -> Feishu Shadow takes priority.
    sqlite.exec(`INSERT INTO users (id, agent_id, kind, display_name, created_at, updated_at) VALUES ('ru2', 'a-1', 'bot', 'Bot2', ${now + 1}, ${now + 1});`);
    sqlite.exec(`INSERT INTO agent_shadows (id, agent_id, name, reply_user_id, status, created_at, updated_at) VALUES ('s-fs', 'a-1', 'Bot', 'ru2', 'active', ${now + 1}, ${now + 1});`);
    sqlite.exec(`INSERT INTO channel_configs (id, agent_id, type, name, app_id, secret, chat_id, enabled, updated_at) VALUES ('ch1', 'a-1', 'feishu', 'Bot', 'cli_1', '{}', '', 1, ${now});`);
    sqlite.exec(`INSERT INTO shadow_bot_bindings (id, agent_id, shadow_id, channel_config_id, revision, status, created_at) VALUES ('b1', 'a-1', 's-fs', 'ch1', 1, 'active', ${now});`);
    expect(selectAgentNotificationShadow(db, "a-1")).toEqual({ agentId: "a-1", shadowId: "s-fs" });

    // Explicit preferredScope on the same Agent overrides default ranking.
    expect(selectAgentNotificationShadow(db, "a-1", { agentId: "a-1", shadowId: "s-dash" })).toEqual({
      agentId: "a-1",
      shadowId: "s-dash",
    });
    sqlite.close();
  });

  test("built-in git-ssh provider generates/imports SSH keys per Agent, injects read-only key material + GIT_SSH_COMMAND, and clears on logout", async () => {
    const sqlite = new SQLiteDatabase(":memory:");
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: join(import.meta.dir, "../../src/data/drizzle") });
    const now = Date.now();
    sqlite.exec(`PRAGMA foreign_keys = OFF;`);
    sqlite.exec(`INSERT INTO luna_agents (id, owner_account_id, name, default_shadow_id, status, created_at, updated_at) VALUES ('agent-ssh', 'owner-ssh', 'SSH Agent', 'shadow-ssh', 'active', ${now}, ${now});`);
    const cipher = AgentSecretCipher.fromEnvironment({
      LUNA_AGENT_CONFIG_MASTER_KEY: randomBytes(32).toString("base64"),
    });
    const store = new CliCredentialStore(db, cipher);
    const registry = new PluginRegistry();
    const service = new CliCredentialService(db, registry, { store });

    const synced: ShadowCliSecretBundle[] = [];
    let clearCount = 0;
    service.attachRuntime({
      placedShadows: () => [{ agentId: "agent-ssh", shadowId: "shadow-ssh" }],
      syncShadowCliSecrets: async (_scope, bundle) => { synced.push(bundle); },
      clearShadowCliSecrets: async () => { clearCount++; },
    });

    // Built-in git-ssh provider is listed even with zero plugins installed.
    const initial = service.listAccounts("agent-ssh");
    const sshItem = initial.find((p) => p.pluginId === GIT_SSH_PLUGIN_ID && p.providerId === GIT_SSH_PROVIDER_ID);
    expect(sshItem).toBeDefined();
    expect(sshItem?.authMode).toBe("ssh_key");
    expect(sshItem?.account).toBeNull();

    // Generate platform-managed ed25519 keypair.
    const generated = await service.generateGitSshKey("agent-ssh", "work-key");
    expect(generated.sshPublic.publicKey.startsWith("ssh-ed25519 ")).toBe(true);
    expect(generated.sshPublic.fingerprint.startsWith("SHA256:")).toBe(true);
    expect(generated.sshPublic.source).toBe("generated");
    expect(synced.length).toBe(1);

    const bundle = await service.resolveShadowBundle({ agentId: "agent-ssh", shadowId: "shadow-ssh" });
    const privFile = bundle.files.find((f) => f.relativePath === GIT_SSH_PRIVATE_KEY_RELATIVE_PATH);
    const pubFile = bundle.files.find((f) => f.relativePath === GIT_SSH_PUBLIC_KEY_RELATIVE_PATH);
    expect(privFile?.content).toContain("BEGIN OPENSSH PRIVATE KEY");
    expect(pubFile?.content.trim()).toBe(generated.sshPublic.publicKey);
    expect(bundle.env.GIT_SSH_COMMAND).toBe(GIT_SSH_COMMAND_VALUE);

    // Re-importing the generated private key works and preserves fingerprint.
    const imported = await service.importGitSshKey("agent-ssh", privFile!.content, "reimported");
    expect(imported.sshPublic.fingerprint).toBe(generated.sshPublic.fingerprint);
    expect(imported.sshPublic.source).toBe("imported");

    // Invalid private key is rejected.
    await expect(service.importGitSshKey("agent-ssh", "not-a-valid-key")).rejects.toThrow();

    // Logout clears container files.
    await service.logout("agent-ssh", GIT_SSH_PLUGIN_ID, GIT_SSH_PROVIDER_ID);
    expect(clearCount).toBe(1);
    const afterLogout = service.listAccounts("agent-ssh").find((p) => p.providerId === GIT_SSH_PROVIDER_ID);
    expect(afterLogout?.account?.status).toBe("signed_out");
    expect(afterLogout?.sshPublic).toBeNull();
    sqlite.close();
  });
});
