import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DataConnection } from "@/data";
import * as schema from "@/data/schema";
import { setLunaHome } from "@/shared";
import { AgentStore } from "@/agents/agent-store";
import { LineageMemoryStore, setAccountPublishLineage } from "@/agents/lineage-memory-store";
import { extractInviteToken, RegistrationInviteStore } from "@/identity/registration-invite-store";

let home: string;
let conn: DataConnection<typeof schema>;
let regInvites: RegistrationInviteStore;
let agents: AgentStore;
let lineages: LineageMemoryStore;

function createAccount(id: string, displayName: string) {
  const now = Date.now();
  conn.db
    .insert(schema.accounts)
    .values({ id, displayName, avatarUrl: null, status: "active", createdAt: now, updatedAt: now })
    .run();
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "luna-reg-invite-"));
  setLunaHome(home);
  conn = new DataConnection(schema);
  regInvites = new RegistrationInviteStore(conn.db);
  agents = new AgentStore(conn.db);
  lineages = new LineageMemoryStore(conn.db);
  createAccount("acc_admin", "Admin");
});

afterEach(() => {
  conn.close();
  rmSync(home, { recursive: true, force: true });
});

test("extractInviteToken handles bare tokens, full URLs, and /invite/:token next paths", () => {
  expect(extractInviteToken("reg_abc123")).toBe("reg_abc123");
  expect(extractInviteToken("https://luna.example.com/login?invite=reg_xyz")).toBe("reg_xyz");
  expect(extractInviteToken("http://10.37.108.127:8090/invite/linv_hello")).toBe("linv_hello");
  expect(extractInviteToken(null, "/invite/linv_from_next")).toBe("linv_from_next");
  expect(extractInviteToken("", "/")).toBeNull();
});

test("RegistrationInviteStore validates, consumes maxUses, revokes, deletes, and accepts active lineage invites", () => {
  // Missing token -> invite_required
  expect(regInvites.verifyAndConsumeForRegistration(null, "/")).toEqual({
    ok: false,
    errorCode: "invite_required",
  });

  // Bogus token -> invite_invalid (both preview and consume)
  expect(regInvites.preview("reg_does_not_exist", "/")).toEqual({
    ok: false,
    errorCode: "invite_invalid",
  });
  expect(regInvites.verifyAndConsumeForRegistration("reg_does_not_exist", "/")).toEqual({
    ok: false,
    errorCode: "invite_invalid",
  });

  // Create invite with maxUses = 1
  const { invite, token } = regInvites.create("acc_admin", { label: "一次性邀请", maxUses: 1 });
  expect(token.startsWith("reg_")).toBe(true);
  expect(regInvites.list().length).toBe(1);

  // Preview succeeds without incrementing usedCount
  expect(regInvites.preview(token, "/")).toEqual({ ok: true, kind: "registration", token });
  expect(regInvites.list()[0]!.usedCount).toBe(0);

  // First use succeeds and increments usedCount
  const first = regInvites.verifyAndConsumeForRegistration(token, "/");
  expect(first).toEqual({ ok: true, kind: "registration", token });
  expect(regInvites.list()[0]!.usedCount).toBe(1);

  // Second use fails (maxUses reached)
  expect(regInvites.verifyAndConsumeForRegistration(token, "/")).toEqual({
    ok: false,
    errorCode: "invite_invalid",
  });

  // Revoke & delete
  const { invite: inv2, token: token2 } = regInvites.create("acc_admin", { label: "待吊销" });
  regInvites.revoke(inv2.id);
  expect(regInvites.verifyAndConsumeForRegistration(token2, "/")).toEqual({
    ok: false,
    errorCode: "invite_invalid",
  });
  regInvites.delete(inv2.id);
  expect(regInvites.list().some((r) => r.id === inv2.id)).toBe(false);

  // Active shared-memory lineage invite (linv_...) also passes registration check without consuming usedCount
  setAccountPublishLineage(conn.db, "acc_admin", true);
  const master = agents.create("acc_admin", { name: "Master" }, "k-reg-m");
  lineages.upsertForAgent("acc_admin", master.id, { name: "团队共享记忆" });
  const { invite: linInvite, token: linToken } = lineages.createInvite("acc_admin", master.id, { label: "新人" });

  const viaNext = regInvites.verifyAndConsumeForRegistration(null, `/invite/${linToken}`);
  expect(viaNext).toEqual({ ok: true, kind: "lineage", token: linToken });
  expect(lineages.listInvites(linInvite.lineageId)[0]!.usedCount).toBe(0);

  // Revoked lineage invite is rejected
  lineages.revokeInvite("acc_admin", master.id, linInvite.id);
  expect(regInvites.verifyAndConsumeForRegistration(null, `/invite/${linToken}`)).toEqual({
    ok: false,
    errorCode: "invite_invalid",
  });
});
