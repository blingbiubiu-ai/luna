import { createHash, randomBytes, randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";

import type { DrizzleDB } from "@/data";
import { agentLineages, lineageInvites, registrationInvites } from "@/data/schema";
import { AgentError } from "@/agents/agent-store";

export type RegistrationInviteRecord = typeof registrationInvites.$inferSelect;

function hashToken(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

/**
 * Extracts a bare invite token (`reg_...` or `linv_...`) from an explicit invite
 * query/input value (which may be a full URL or bare token) or from a `/invite/:token`
 * post-login redirect path.
 */
export function extractInviteToken(
  rawInvite: string | null | undefined,
  safeNext?: string | null,
): string | null {
  const trimmed = rawInvite?.trim() ?? "";
  if (trimmed.length > 0) {
    try {
      const parsed = new URL(trimmed);
      const fromQuery = parsed.searchParams.get("invite")?.trim();
      if (fromQuery) return fromQuery;
      const pathMatch = parsed.pathname.match(/^\/invite\/([^/?#]+)/);
      if (pathMatch?.[1]) return decodeURIComponent(pathMatch[1]);
    } catch {
      const pathMatch = trimmed.match(/\/invite\/([^/?#\s]+)/);
      if (pathMatch?.[1]) return decodeURIComponent(pathMatch[1]);
      const queryMatch = trimmed.match(/[?&]invite=([^&#\s]+)/);
      if (queryMatch?.[1]) return decodeURIComponent(queryMatch[1]);
    }
    return trimmed;
  }

  if (safeNext) {
    const nextMatch = safeNext.match(/^\/invite\/([^/?#]+)/);
    if (nextMatch?.[1]) return decodeURIComponent(nextMatch[1]);
  }
  return null;
}

export type RegistrationInviteVerification =
  | { readonly ok: true; readonly kind: "registration" | "lineage"; readonly token: string }
  | { readonly ok: false; readonly errorCode: "invite_required" | "invite_invalid" };

export class RegistrationInviteStore {
  constructor(private readonly db: DrizzleDB) {}

  create(
    actorAccountId: string,
    input: {
      readonly label?: string | undefined;
      readonly maxUses?: number | null | undefined;
      readonly expiresAt?: number | null | undefined;
    } = {},
    now = Date.now(),
  ): { readonly invite: RegistrationInviteRecord; readonly token: string } {
    const rawToken = `reg_${randomBytes(18).toString("base64url")}`;
    const invite: RegistrationInviteRecord = {
      id: `rinv_${randomUUID()}`,
      tokenHash: hashToken(rawToken),
      token: rawToken,
      label: input.label?.trim() ?? "",
      maxUses: input.maxUses ?? null,
      usedCount: 0,
      expiresAt: input.expiresAt ?? null,
      status: "active",
      createdByAccountId: actorAccountId,
      createdAt: now,
    };
    this.db.insert(registrationInvites).values(invite).run();
    return { invite, token: rawToken };
  }

  list(): RegistrationInviteRecord[] {
    return this.db
      .select()
      .from(registrationInvites)
      .orderBy(desc(registrationInvites.createdAt))
      .all();
  }

  revoke(inviteId: string): RegistrationInviteRecord {
    const existing = this.db
      .select()
      .from(registrationInvites)
      .where(eq(registrationInvites.id, inviteId))
      .get();
    if (!existing) throw new AgentError("invite_not_found", 404);
    this.db
      .update(registrationInvites)
      .set({ status: "revoked" })
      .where(eq(registrationInvites.id, inviteId))
      .run();
    return { ...existing, status: "revoked" };
  }

  delete(inviteId: string): void {
    const existing = this.db
      .select()
      .from(registrationInvites)
      .where(eq(registrationInvites.id, inviteId))
      .get();
    if (!existing) throw new AgentError("invite_not_found", 404);
    this.db.delete(registrationInvites).where(eq(registrationInvites.id, inviteId)).run();
  }

  /** Read-only check of an explicit invite code/link (does not increment usedCount). */
  preview(
    rawInvite: string | null | undefined,
    safeNext?: string | null,
    now = Date.now(),
  ): RegistrationInviteVerification {
    const token = extractInviteToken(rawInvite, safeNext);
    if (!token) {
      return { ok: false, errorCode: "invite_required" };
    }
    if (token.startsWith("reg_")) {
      const row = this.db
        .select()
        .from(registrationInvites)
        .where(eq(registrationInvites.tokenHash, hashToken(token)))
        .get();
      if (!row || row.status !== "active") return { ok: false, errorCode: "invite_invalid" };
      if (row.expiresAt !== null && row.expiresAt <= now) return { ok: false, errorCode: "invite_invalid" };
      if (row.maxUses !== null && row.usedCount >= row.maxUses) return { ok: false, errorCode: "invite_invalid" };
      return { ok: true, kind: "registration", token };
    }
    if (token.startsWith("linv_")) {
      const row = this.db
        .select()
        .from(lineageInvites)
        .where(eq(lineageInvites.tokenHash, hashToken(token)))
        .get();
      if (!row || row.status !== "active") return { ok: false, errorCode: "invite_invalid" };
      if (row.expiresAt !== null && row.expiresAt <= now) return { ok: false, errorCode: "invite_invalid" };
      if (row.maxUses !== null && row.usedCount >= row.maxUses) return { ok: false, errorCode: "invite_invalid" };
      const lineage = this.db
        .select()
        .from(agentLineages)
        .where(eq(agentLineages.id, row.lineageId))
        .get();
      if (!lineage || lineage.status !== "active") return { ok: false, errorCode: "invite_invalid" };
      return { ok: true, kind: "lineage", token };
    }
    return { ok: false, errorCode: "invite_invalid" };
  }

  /**
   * Validates an invite credential for a brand-new user registration.
   * Accepts both platform registration invites (`reg_...`, incrementing usedCount atomically)
   * and active shared-memory lineage invites (`linv_...`, whose usedCount is incremented on accept).
   */
  verifyAndConsumeForRegistration(
    rawInvite: string | null | undefined,
    safeNext?: string | null,
    now = Date.now(),
  ): RegistrationInviteVerification {
    const token = extractInviteToken(rawInvite, safeNext);
    if (!token) {
      return { ok: false, errorCode: "invite_required" };
    }

    if (token.startsWith("reg_")) {
      return this.db.transaction((tx) => {
        const row = tx
          .select()
          .from(registrationInvites)
          .where(eq(registrationInvites.tokenHash, hashToken(token)))
          .get();
        if (!row || row.status !== "active") {
          return { ok: false, errorCode: "invite_invalid" } as const;
        }
        if (row.expiresAt !== null && row.expiresAt <= now) {
          return { ok: false, errorCode: "invite_invalid" } as const;
        }
        if (row.maxUses !== null && row.usedCount >= row.maxUses) {
          return { ok: false, errorCode: "invite_invalid" } as const;
        }
        tx.update(registrationInvites)
          .set({ usedCount: row.usedCount + 1 })
          .where(eq(registrationInvites.id, row.id))
          .run();
        return { ok: true, kind: "registration", token } as const;
      });
    }

    if (token.startsWith("linv_")) {
      const row = this.db
        .select()
        .from(lineageInvites)
        .where(eq(lineageInvites.tokenHash, hashToken(token)))
        .get();
      if (!row || row.status !== "active") {
        return { ok: false, errorCode: "invite_invalid" };
      }
      if (row.expiresAt !== null && row.expiresAt <= now) {
        return { ok: false, errorCode: "invite_invalid" };
      }
      if (row.maxUses !== null && row.usedCount >= row.maxUses) {
        return { ok: false, errorCode: "invite_invalid" };
      }
      const lineage = this.db
        .select()
        .from(agentLineages)
        .where(eq(agentLineages.id, row.lineageId))
        .get();
      if (!lineage || lineage.status !== "active") {
        return { ok: false, errorCode: "invite_invalid" };
      }
      return { ok: true, kind: "lineage", token };
    }

    return { ok: false, errorCode: "invite_invalid" };
  }
}
