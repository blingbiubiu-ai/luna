import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, lte } from "drizzle-orm";

import type { CliCredentialMaterial } from "@luna/plugin-contracts";
import type { DrizzleDB } from "@/data";
import { cliCredentialAccounts } from "@/data/schema";
import { AgentSecretCipher, type EncryptedSecret } from "@/agent-config/secret-cipher";
import { resolveDataFilePath } from "@/shared/config/paths";

export type CliCredentialAccountStatus = "active" | "expired" | "signed_out";

export interface CliCredentialAccountRecord {
  readonly id: string;
  readonly agentId: string;
  readonly pluginId: string;
  readonly providerId: string;
  readonly status: CliCredentialAccountStatus;
  readonly accountLabel: string | null;
  readonly refreshState: unknown;
  readonly material: CliCredentialMaterial | null;
  readonly materialExpiresAt: number | null;
  readonly lastRefreshedAt: number | null;
  readonly lastError: string | null;
  readonly alertedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface CliCredentialAccountSummary {
  readonly id: string;
  readonly agentId: string;
  readonly pluginId: string;
  readonly providerId: string;
  readonly status: CliCredentialAccountStatus;
  readonly accountLabel: string | null;
  readonly materialExpiresAt: number | null;
  readonly lastRefreshedAt: number | null;
  readonly lastError: string | null;
  readonly updatedAt: number;
}

export function cliCredentialSecretCipher(): AgentSecretCipher {
  const configured = AgentSecretCipher.tryFromEnvironment();
  if (configured) return configured;
  const path = resolveDataFilePath("cli-credentials.key");
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(path, randomBytes(32).toString("base64"), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return AgentSecretCipher.fromEnvironment({ LUNA_AGENT_CONFIG_MASTER_KEY_FILE: path });
}

export class CliCredentialStore {
  constructor(
    private readonly db: DrizzleDB,
    private readonly cipher: AgentSecretCipher = cliCredentialSecretCipher(),
  ) {}

  private binding(agentId: string, pluginId: string, providerId: string, key: string) {
    return {
      profileId: `${agentId}:${pluginId}:${providerId}`,
      revisionId: "cli-cred-v2",
      key,
    };
  }

  private encryptJson(agentId: string, pluginId: string, providerId: string, key: string, value: unknown): string {
    const encrypted = this.cipher.encrypt({
      ...this.binding(agentId, pluginId, providerId, key),
      plaintext: JSON.stringify(value),
    });
    return JSON.stringify(encrypted);
  }

  private decryptJson<T>(agentId: string, pluginId: string, providerId: string, key: string, ciphertext: string | null): T | null {
    if (!ciphertext) return null;
    try {
      const parsed = JSON.parse(ciphertext) as EncryptedSecret;
      const plaintext = this.cipher.decrypt({
        ...this.binding(agentId, pluginId, providerId, key),
        ...parsed,
      });
      return JSON.parse(plaintext) as T;
    } catch {
      return null;
    }
  }

  private toRecord(row: typeof cliCredentialAccounts.$inferSelect): CliCredentialAccountRecord {
    return {
      id: row.id,
      agentId: row.agentId,
      pluginId: row.pluginId,
      providerId: row.providerId,
      status: row.status as CliCredentialAccountStatus,
      accountLabel: row.accountLabel,
      refreshState: this.decryptJson(row.agentId, row.pluginId, row.providerId, "refresh_state", row.refreshStateCiphertext),
      material: this.decryptJson<CliCredentialMaterial>(row.agentId, row.pluginId, row.providerId, "material", row.materialCiphertext),
      materialExpiresAt: row.materialExpiresAt,
      lastRefreshedAt: row.lastRefreshedAt,
      lastError: row.lastError,
      alertedAt: row.alertedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private toSummary(row: typeof cliCredentialAccounts.$inferSelect): CliCredentialAccountSummary {
    return {
      id: row.id,
      agentId: row.agentId,
      pluginId: row.pluginId,
      providerId: row.providerId,
      status: row.status as CliCredentialAccountStatus,
      accountLabel: row.accountLabel,
      materialExpiresAt: row.materialExpiresAt,
      lastRefreshedAt: row.lastRefreshedAt,
      lastError: row.lastError,
      updatedAt: row.updatedAt,
    };
  }

  get(agentId: string, pluginId: string, providerId: string): CliCredentialAccountRecord | undefined {
    const row = this.db
      .select()
      .from(cliCredentialAccounts)
      .where(
        and(
          eq(cliCredentialAccounts.agentId, agentId),
          eq(cliCredentialAccounts.pluginId, pluginId),
          eq(cliCredentialAccounts.providerId, providerId),
        ),
      )
      .get();
    return row ? this.toRecord(row) : undefined;
  }

  listByAgent(agentId: string): CliCredentialAccountSummary[] {
    return this.db
      .select()
      .from(cliCredentialAccounts)
      .where(eq(cliCredentialAccounts.agentId, agentId))
      .all()
      .map((row) => this.toSummary(row));
  }

  listActiveByAgent(agentId: string): CliCredentialAccountRecord[] {
    return this.db
      .select()
      .from(cliCredentialAccounts)
      .where(and(eq(cliCredentialAccounts.agentId, agentId), eq(cliCredentialAccounts.status, "active")))
      .all()
      .map((row) => this.toRecord(row));
  }

  listExpiringActive(cutoffMs: number): CliCredentialAccountRecord[] {
    return this.db
      .select()
      .from(cliCredentialAccounts)
      .where(
        and(
          eq(cliCredentialAccounts.status, "active"),
          lte(cliCredentialAccounts.materialExpiresAt, cutoffMs),
        ),
      )
      .all()
      .map((row) => this.toRecord(row));
  }

  upsertActive(input: {
    readonly agentId: string;
    readonly pluginId: string;
    readonly providerId: string;
    readonly accountLabel: string;
    readonly refreshState: unknown;
    readonly material: CliCredentialMaterial;
    readonly now?: number;
  }): CliCredentialAccountRecord {
    const now = input.now ?? Date.now();
    const existing = this.get(input.agentId, input.pluginId, input.providerId);
    const id = existing?.id ?? randomUUID();
    const refreshStateCiphertext = this.encryptJson(
      input.agentId,
      input.pluginId,
      input.providerId,
      "refresh_state",
      input.refreshState,
    );
    const materialCiphertext = this.encryptJson(
      input.agentId,
      input.pluginId,
      input.providerId,
      "material",
      input.material,
    );
    if (existing) {
      this.db
        .update(cliCredentialAccounts)
        .set({
          status: "active",
          accountLabel: input.accountLabel,
          refreshStateCiphertext,
          materialCiphertext,
          materialExpiresAt: input.material.expiresAt,
          lastRefreshedAt: now,
          lastError: null,
          alertedAt: null,
          updatedAt: now,
        })
        .where(eq(cliCredentialAccounts.id, id))
        .run();
    } else {
      this.db
        .insert(cliCredentialAccounts)
        .values({
          id,
          agentId: input.agentId,
          pluginId: input.pluginId,
          providerId: input.providerId,
          status: "active",
          accountLabel: input.accountLabel,
          refreshStateCiphertext,
          materialCiphertext,
          materialExpiresAt: input.material.expiresAt,
          lastRefreshedAt: now,
          lastError: null,
          alertedAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }
    return this.get(input.agentId, input.pluginId, input.providerId)!;
  }

  markExpired(agentId: string, pluginId: string, providerId: string, reason: string, alertedAt?: number): void {
    const now = Date.now();
    this.db
      .update(cliCredentialAccounts)
      .set({
        status: "expired",
        lastError: reason.slice(0, 1000),
        ...(alertedAt !== undefined ? { alertedAt } : {}),
        updatedAt: now,
      })
      .where(
        and(
          eq(cliCredentialAccounts.agentId, agentId),
          eq(cliCredentialAccounts.pluginId, pluginId),
          eq(cliCredentialAccounts.providerId, providerId),
        ),
      )
      .run();
  }

  recordRefreshError(agentId: string, pluginId: string, providerId: string, error: string): void {
    this.db
      .update(cliCredentialAccounts)
      .set({
        lastError: error.slice(0, 1000),
        updatedAt: Date.now(),
      })
      .where(
        and(
          eq(cliCredentialAccounts.agentId, agentId),
          eq(cliCredentialAccounts.pluginId, pluginId),
          eq(cliCredentialAccounts.providerId, providerId),
        ),
      )
      .run();
  }

  markSignedOut(agentId: string, pluginId: string, providerId: string): void {
    const now = Date.now();
    this.db
      .update(cliCredentialAccounts)
      .set({
        status: "signed_out",
        refreshStateCiphertext: null,
        materialCiphertext: null,
        materialExpiresAt: null,
        lastError: null,
        alertedAt: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(cliCredentialAccounts.agentId, agentId),
          eq(cliCredentialAccounts.pluginId, pluginId),
          eq(cliCredentialAccounts.providerId, providerId),
        ),
      )
      .run();
  }
}
