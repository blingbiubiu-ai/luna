import { parseLlmJson } from "@luna/runner-protocol/llm-json";
import { replySchema, type ReplyDocument } from "@luna/runner-protocol/reply";
import type { CliResult, Env } from "@luna/cli-support/types";
import { hasFlag, readOption } from "@luna/cli-support/options";
import {
  assertNoLegacyRequestId,
  deriveCommandIdempotencyKey,
  submitAndWaitCommand,
} from "@luna/cli-support/service-client";

const LEGACY_TARGET_FLAGS = [
  "--chat-id",
  "--feishu-user-id",
  "--id-type",
  "--channel-id",
  "--session-id",
  "--user-id",
] as const;

const JSON_REPLY_EXAMPLE =
  '{"type":"luna.reply","version":1,"presentation":"message","replyTo":"<optional-message-id>","content":[{"type":"mention","userId":"<luna-user-id>"},{"type":"text","text":"..."}]}';

const SAY_USAGE = [
  "Usage:",
  "  luna say --purpose answer|progress (--text <text> | --stdin) [--json] [--repeat]",
  "  luna say --to <address> (--text <text> | --stdin) [--json] [--purpose progress|answer|notification] [--repeat]",
  "  luna say --to <address> --via-main (--text <text> | --stdin) [--task-id <id>] [--context-ref <artifact-id>...] [--repeat]",
  "Addresses: current (default; requires explicit --purpose), owner, main (Task Runner), task:<id>, user:<id>, session:<id>, group:<id>",
  "Options:",
  "  --json  Parse input as a full luna.reply v1 JSON object:",
  '          {"type":"luna.reply","version":1,"presentation":"text"|"message"|"card","title":"..."?,"template":"markdown"|"result"?,"replyTo":"<message-id>"?,"content":[block,...]}',
  '          Blocks: {"type":"text","text":"..."}, {"type":"mention","userId":"<luna-user-id>"},',
  '                  {"type":"image","artifactRef":"artifact:<id>","alt":"..."?}, {"type":"file","artifactRef":"artifact:<id>","name":"..."?}',
  `          Example: ${JSON_REPLY_EXAMPLE}`,
].join("\n");

function parseMessageJson(text: string): ReplyDocument {
  const input: unknown = parseLlmJson(text);
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(
      `Invalid --json payload: expected a luna.reply v1 JSON object (arrays are not supported). Example: ${JSON_REPLY_EXAMPLE}`,
    );
  }
  const record = input as Record<string, unknown>;
  if (record.type !== "luna.reply") {
    throw new Error(
      `Invalid --json payload: missing "type":"luna.reply" (pass a full luna.reply v1 object). Example: ${JSON_REPLY_EXAMPLE}`,
    );
  }
  const parsed = replySchema.safeParse(record);
  if (!parsed.success) {
    const issue = parsed.error.issues
      .map(i => `${i.path.join(".") || "root"}: ${i.message}`)
      .join("; ");
    throw new Error(
      `Invalid --json luna.reply payload (${issue}). Example: ${JSON_REPLY_EXAMPLE}`,
    );
  }
  return parsed.data;
}

function currentDeliveryNote(
  purpose: "progress" | "answer" | "notification",
): string {
  if (purpose === "answer") {
    return "Sent as the turn answer. Final terminal output will be suppressed for this turn.";
  }
  const label = purpose === "progress" ? "interim progress" : "notification";
  return `Sent as ${label}. If terminalOutputMode is reply_current_session, your final output will still be sent to this chat (output LUNA_NOTHING_TO_SEND to stay silent); if ignored, terminal output is not sent.`;
}

function attachCurrentDeliveryNote(
  result: CliResult,
  purpose: "progress" | "answer" | "notification",
): CliResult {
  if (result.status !== "ok" || !result.output) return result;
  try {
    const parsed: unknown = JSON.parse(result.output);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return result;
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record.note === "string") return result;
    return {
      ...result,
      output: JSON.stringify({
        ...record,
        note: currentDeliveryNote(purpose),
      }),
    };
  } catch {
    return result;
  }
}

export async function runSayCli(
  argv: readonly string[],
  env: Env,
): Promise<CliResult> {
  if (argv[0] === "help" || hasFlag(argv, "--help") || hasFlag(argv, "-h")) {
    return { status: "ok", output: SAY_USAGE };
  }
  try {
    assertNoLegacyRequestId(argv);
    const legacy = LEGACY_TARGET_FLAGS.find(flag => argv.includes(flag));
    if (legacy) {
      return {
        status: "error",
        code: "legacy_target_removed",
        message: `${legacy} is removed in Protocol v2; pass a unified address via --to (current, owner, main, task:<id>, user:<id>, session:<id>, group:<id>)`,
      };
    }
    if (argv.includes("--mention") || argv.includes("--mention-bot")) {
      return {
        status: "error",
        code: "invalid_say_command",
        message: "Use --json with a mention block containing a Luna user ID",
      };
    }
    const inlineText = readOption(argv, "--text");
    const stdin = hasFlag(argv, "--stdin");
    if (stdin && inlineText !== undefined) {
      return {
        status: "error",
        code: "invalid_say_command",
        message: "Choose --text or --stdin, not both",
      };
    }
    const text = stdin ? await Bun.stdin.text() : inlineText;
    if (!text || !text.trim()) {
      return {
        status: "error",
        code: "invalid_say_command",
        message: SAY_USAGE,
      };
    }
    const viaMain = hasFlag(argv, "--via-main");
    const defaultTo = env.LUNA_RUNNER_KIND === "task" ? "main" : "current";
    const to = readOption(argv, "--to")?.trim() || defaultTo;
    if (viaMain && to === "current") {
      return {
        status: "error",
        code: "invalid_say_command",
        message: "--via-main requires a non-current target address via --to",
      };
    }
    const rawTaskId = readOption(argv, "--task-id")?.trim();
    if (rawTaskId && !viaMain) {
      return {
        status: "error",
        code: "invalid_say_command",
        message: "--task-id is only supported with --via-main",
      };
    }
    const relatedTaskId = rawTaskId
      ? rawTaskId.startsWith("task:")
        ? rawTaskId.slice("task:".length)
        : rawTaskId
      : undefined;
    const contextRefs = argv.flatMap((arg, idx) =>
      arg === "--context-ref" &&
      argv[idx + 1] &&
      !argv[idx + 1]!.startsWith("--")
        ? [
            argv[idx + 1]!.startsWith("artifact:")
              ? argv[idx + 1]!.slice("artifact:".length)
              : argv[idx + 1]!,
          ]
        : [],
    );
    const rawPurpose = readOption(argv, "--purpose")?.trim();
    if (to === "current" && !rawPurpose) {
      return {
        status: "error",
        code: "invalid_say_command",
        message:
          "--purpose is required when sending to current session: pass --purpose answer (replaces final turn output) or --purpose progress (interim update; final output will still be sent unless LUNA_NOTHING_TO_SEND)",
      };
    }
    const purpose = rawPurpose || "notification";
    if (!["progress", "answer", "notification"].includes(purpose)) {
      return {
        status: "error",
        code: "invalid_say_command",
        message: SAY_USAGE,
      };
    }
    const reply = hasFlag(argv, "--json") ? parseMessageJson(text) : undefined;
    const body = {
      to,
      ...(viaMain ? { viaMain: true } : {}),
      ...(relatedTaskId ? { relatedTaskId } : {}),
      ...(contextRefs.length > 0 ? { contextRefs } : {}),
      ...(reply ? { reply } : { content: [{ type: "text", text }] }),
      purpose,
    };
    const key = deriveCommandIdempotencyKey(env, "say", body, {
      repeat: hasFlag(argv, "--repeat"),
    });
    const isAsyncInvoke = viaMain || to === "main" || to.startsWith("task:");
    const result = await submitAndWaitCommand(
      env,
      {
        method: "POST",
        path: "/api/runner/messages",
        idempotencyKey: key,
        body,
      },
      isAsyncInvoke ? { wait: false } : undefined,
    );
    if (to === "current" && !viaMain) {
      return attachCurrentDeliveryNote(
        result,
        purpose as "progress" | "answer" | "notification",
      );
    }
    return result;
  } catch (error) {
    return {
      status: "error",
      code: "say_command_failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
