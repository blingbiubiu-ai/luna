import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";

import {
  buildActionCardElements,
  renderSettledActionCard,
  shouldStackActionCardButtons,
} from "../../extensions/channels/feishu/messaging/message-channel";
import type { ReplyChannel } from "../../src/channels/outbound";
import type { SettledActionCard } from "../../src/channels/types";
import { DataConnection } from "../../src/data";
import * as schema from "../../src/data/schema";
import { CorrelatedRequestService } from "../../src/messaging/correlated-request-service";
import { setLunaHome } from "../../src/shared";
import { fixtureNamedSession } from "../helpers/platform-fixtures";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createDbFixture() {
  const dir = mkdtempSync(join(tmpdir(), "luna-action-card-test-"));
  tempDirs.push(dir);
  setLunaHome(dir);
  const db = new DataConnection(schema);
  const scope = fixtureNamedSession(db.db, "sess-main", "alice");
  db.db
    .update(schema.users)
    .set({ displayName: "Alice" })
    .where(eq(schema.users.id, "user:alice"))
    .run();
  return { db, scope, sessionId: "sess-main" };
}

describe("Feishu interactive action card layout", () => {
  test("keeps short 2–3 option cards compact and single-row", async () => {
    expect(shouldStackActionCardButtons(["同意", "拒绝"])).toBe(false);
    expect(shouldStackActionCardButtons(["同意跟进", "暂不发送"])).toBe(false);
    expect(shouldStackActionCardButtons(["方案 A", "方案 B", "方案 C"])).toBe(false);

    const card = await renderSettledActionCard({
      title: "已确认",
      bodyMarkdown: "是否批准发布？",
      options: ["同意", "拒绝"],
      selectedOption: "同意",
      actorLabel: "Alice",
      isNegative: false,
    });
    expect(card.config?.width_mode).toBe("compact");
    const colSets = card.body.elements.filter(el => el.tag === "column_set");
    expect(colSets).toHaveLength(1);
    expect(card.body.elements.filter(el => el.tag === "button")).toHaveLength(0);
  });

  test("stacks wide or 4+ option buttons vertically at full width with default card width", async () => {
    const fiveLongOptions = [
      "A 根因修复(推荐)",
      "B AOP兜底止血",
      "C A+B 都做",
      "D 只出报告不改码",
      "E 链接发错,改看悟空SJ",
    ];
    expect(shouldStackActionCardButtons(fiveLongOptions)).toBe(true);
    expect(shouldStackActionCardButtons(["A", "B", "C", "D"])).toBe(true);
    expect(
      shouldStackActionCardButtons(["确认继续执行并合入", "取消并回滚改动"]),
    ).toBe(true);

    const stackedElements = buildActionCardElements(
      fiveLongOptions.map(opt => ({
        tag: "button" as const,
        text: { tag: "plain_text" as const, content: opt },
        type: "default" as const,
      })),
      true,
    );
    expect(stackedElements).toHaveLength(5);
    for (const el of stackedElements) {
      expect(el.tag).toBe("button");
      if (el.tag === "button") {
        expect(el.width).toBe("fill");
      }
    }

    const settledCard = await renderSettledActionCard({
      title: "已确认",
      bodyMarkdown: "下一步怎么走？",
      options: fiveLongOptions,
      selectedOption: undefined,
      statusText: "已由 Alice 通过对话回复：先按方案 A 修复并补单测",
      isNegative: false,
    });
    expect(settledCard.config?.width_mode).toBe("default");
    expect(settledCard.body.elements.filter(el => el.tag === "column_set")).toHaveLength(0);
    const buttons = settledCard.body.elements.filter(el => el.tag === "button");
    expect(buttons).toHaveLength(5);
    for (const btn of buttons) {
      if (btn.tag === "button") {
        expect(btn.disabled).toBe(true);
        expect(btn.width).toBe("fill");
      }
    }
    const footer = settledCard.body.elements.at(-1);
    expect(footer?.tag).toBe("div");
    if (footer?.tag === "div") {
      expect(footer.text?.content).toBe("已由 Alice 通过对话回复：先按方案 A 修复并补单测");
    }
  });
});

describe("CorrelatedRequestService settled card sync", () => {
  test("patches delivered Feishu card when answered via text conversation, cancelled, or clicked while stale", async () => {
    const { db, scope, sessionId } = createDbFixture();
    try {
      const patched: Array<{ messageId: string; card: SettledActionCard }> = [];
      const fakeChannel: ReplyChannel = {
        async send() {
          throw new Error("not used");
        },
        async patchActionCard(messageId, card) {
          patched.push({ messageId, card });
        },
      };
      const session = db.db
        .select({ channelId: schema.sessions.channel_id })
        .from(schema.sessions)
        .where(eq(schema.sessions.id, sessionId))
        .get()!;
      const reqSvc = new CorrelatedRequestService(
        db.db,
        id => (id === session.channelId ? fakeChannel : undefined),
      );

      const req = reqSvc.createRequest({
        actor: {
          agentId: scope.agentId,
          shadowId: scope.shadowId,
          userId: "user:alice",
          sourceSessionId: sessionId,
          currentSessionId: sessionId,
          originId: "turn-1",
        },
        key: "card-text-settle",
        toAddress: "current",
        goal: "下一步怎么走？",
        options: ["A 根因修复(推荐)", "B AOP兜底止血", "C A+B 都做", "D 只出报告不改码"],
      });

      // Simulate SessionReplyDispatcher having delivered the card to Feishu with om_card_1.
      const dispatchId = "session-reply:dispatch-1";
      const now = Date.now();
      db.db
        .update(schema.sessionCommands)
        .set({ status: "sent", providerMessageId: dispatchId })
        .where(eq(schema.sessionCommands.id, req.outboundCommandId!))
        .run();
      db.db
        .insert(schema.sessionReplyDispatches)
        .values({
          id: dispatchId,
          sessionId,
          idempotencyKey: req.outboundCommandId!,
          signature: "sig-1",
          createdAt: now,
        })
        .run();
      db.db
        .insert(schema.sessionChannelDeliveries)
        .values({
          id: "deliv-1",
          dispatchId,
          bindingId: `binding:${sessionId}:${session.channelId}`,
          channelId: session.channelId,
          inbound: {
            id: "in-1",
            channel: { type: "feishu", id: session.channelId },
            surface: { externalId: "oc_group_1", kind: "group" },
            sender: { externalId: "luna", kind: "bot" },
            text: "",
            mentions: [],
            addressing: { addressedToBot: false, reason: "silent_group" },
          },
          operation: {
            replyMode: "channel_message",
            content: "下一步怎么走？",
          },
          status: "sent",
          receipt: {
            id: "om_card_1",
            channelId: session.channelId,
            replyMode: "channel_message",
            content: "下一步怎么走？",
          },
          updatedAt: now,
        })
        .run();

      // Settle via text conversation (`luna ask reply --done --text ...`).
      reqSvc.updateRequest({
        requestId: req.id,
        action: "done",
        summary: "按方案 A 修复，但先补复现单测",
        resolvedByUserId: "user:alice",
        expectedTargetSessionId: sessionId,
        source: "runner",
      });

      await Promise.resolve();
      expect(patched).toHaveLength(1);
      expect(patched[0]!.messageId).toBe("om_card_1");
      expect(patched[0]!.card).toMatchObject({
        title: "已确认",
        isNegative: false,
        selectedOption: undefined,
        statusText: "已由 Alice 通过对话回复：按方案 A 修复，但先补复现单测",
      });

      // Clicking the stale card afterward also returns settledCard to sync UI.
      const staleClick = await reqSvc.handleCardAction({
        channel: { id: session.channelId, type: "feishu" },
        providerMessageId: "om_card_1",
        actionValue: { requestId: req.id, option: "A 根因修复(推荐)" },
        operatorIdentity: { externalId: "ou_alice", kind: "user", displayName: "Alice" },
      });
      expect(staleClick?.toast?.type).toBe("info");
      expect(staleClick?.settledCard?.title).toBe("已确认");
      expect(staleClick?.settledCard?.statusText).toBe(
        "已由 Alice 通过对话回复：按方案 A 修复，但先补复现单测",
      );

      // Cancel path also patches delivered card.
      const req2 = reqSvc.createRequest({
        actor: {
          agentId: scope.agentId,
          shadowId: scope.shadowId,
          userId: "user:alice",
          sourceSessionId: sessionId,
          currentSessionId: sessionId,
          originId: "turn-2",
        },
        key: "card-cancel",
        toAddress: "current",
        goal: "是否继续发布？",
        options: ["同意", "拒绝"],
      });
      db.db
        .update(schema.sessionCommands)
        .set({ status: "sent", providerMessageId: "om_card_2" })
        .where(eq(schema.sessionCommands.id, req2.outboundCommandId!))
        .run();

      reqSvc.cancelRequest({
        requestId: req2.id,
        shadowId: scope.shadowId,
        actorUserId: "user:alice",
      });
      await Promise.resolve();
      expect(patched).toHaveLength(2);
      expect(patched[1]!.messageId).toBe("om_card_2");
      expect(patched[1]!.card).toMatchObject({
        title: "已取消",
        isNegative: true,
        statusText: "该确认请求已取消",
      });
    } finally {
      db.close();
    }
  });
});
