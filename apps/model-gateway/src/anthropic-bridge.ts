import { randomUUID } from "node:crypto";

type JsonRecord = Record<string, unknown>;

interface ResponsesUsage {
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: {
    cached_tokens?: number;
    cache_write_tokens?: number;
    cache_creation_tokens?: number;
  };
}

export interface AnthropicUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

/**
 * Convert OpenAI Responses usage into Anthropic Messages usage.
 * OpenAI Responses `input_tokens` already includes cached tokens, whereas Anthropic
 * `input_tokens` counts only uncached input tokens.
 */
export function responsesUsageToAnthropicUsage(usage: ResponsesUsage | undefined | null): AnthropicUsage {
  const totalInput = typeof usage?.input_tokens === "number" && Number.isFinite(usage.input_tokens) ? usage.input_tokens : 0;
  const cached = typeof usage?.input_tokens_details?.cached_tokens === "number" && Number.isFinite(usage.input_tokens_details.cached_tokens)
    ? usage.input_tokens_details.cached_tokens : 0;
  const rawWrite = usage?.input_tokens_details?.cache_write_tokens ?? usage?.input_tokens_details?.cache_creation_tokens;
  const cacheWrite = typeof rawWrite === "number" && Number.isFinite(rawWrite) ? rawWrite : 0;
  const output = typeof usage?.output_tokens === "number" && Number.isFinite(usage.output_tokens) ? usage.output_tokens : 0;
  return {
    input_tokens: Math.max(0, totalInput - cached - cacheWrite),
    output_tokens: Math.max(0, output),
    ...(cached > 0 ? { cache_read_input_tokens: cached } : {}),
    ...(cacheWrite > 0 ? { cache_creation_input_tokens: cacheWrite } : {}),
  };
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is JsonRecord => !!block && typeof block === "object" && (block as JsonRecord).type === "text" && typeof (block as JsonRecord).text === "string")
    .map((block) => String(block.text))
    .join("\n\n");
}

function serializeToolResultContent(content: unknown, isError: boolean): string | JsonRecord[] {
  if (Array.isArray(content)) {
    const hasImage = content.some((b) => !!b && typeof b === "object" && (b as JsonRecord).type === "image");
    if (hasImage) {
      const parts: JsonRecord[] = [];
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as JsonRecord;
        if (b.type === "text" && typeof b.text === "string") {
          parts.push({ type: "input_text", text: b.text });
        } else if (b.type === "image" && b.source && typeof b.source === "object") {
          const source = b.source as JsonRecord;
          if (source.type === "base64" && typeof source.data === "string") {
            const mediaType = typeof source.media_type === "string" && source.media_type ? source.media_type : "image/png";
            parts.push({ type: "input_image", image_url: `data:${mediaType};base64,${source.data}` });
          } else if (source.type === "url" && typeof source.url === "string") {
            parts.push({ type: "input_image", image_url: source.url });
          }
        }
      }
      if (isError && parts.length > 0 && parts[0]?.type === "input_text" && typeof parts[0].text === "string" && !parts[0].text.startsWith("Error:")) {
        parts[0] = { type: "input_text", text: `Error: ${parts[0].text}` };
      }
      if (parts.length > 0) return parts;
    }
  }
  let text: string;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as JsonRecord;
      if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
      else parts.push(JSON.stringify(b));
    }
    text = parts.join("\n");
  } else if (content == null) {
    text = "";
  } else {
    text = JSON.stringify(content);
  }
  if (isError && text && !text.startsWith("Error:") && !text.startsWith("error:")) {
    return `Error: ${text}`;
  }
  return text;
}

function mapReasoningEffort(body: JsonRecord): string | undefined {
  const explicit = typeof body.reasoning_effort === "string"
    ? body.reasoning_effort
    : typeof (body.output_config as JsonRecord | undefined)?.effort === "string"
      ? String((body.output_config as JsonRecord).effort)
      : typeof (body.reasoning as JsonRecord | undefined)?.effort === "string"
        ? String((body.reasoning as JsonRecord).effort)
        : undefined;
  if (explicit && ["low", "medium", "high", "xhigh"].includes(explicit)) return explicit;
  const thinking = body.thinking as JsonRecord | undefined;
  if (!thinking || typeof thinking !== "object") return undefined;
  if (thinking.type === "disabled") return undefined;
  const budget = typeof thinking.budget_tokens === "number" ? thinking.budget_tokens : 0;
  if (budget >= 16000) return "high";
  if (budget >= 4000) return "medium";
  if (thinking.type === "enabled" || thinking.type === "adaptive") return "medium";
  return undefined;
}

/**
 * Deterministically translate an Anthropic Messages API request into an OpenAI Responses API
 * request so upstream prompt-cache prefixes remain stable across turns.
 */
export function anthropicRequestToResponses(body: JsonRecord, model: string): JsonRecord {
  const instructions = extractText(body.system);
  const input: JsonRecord[] = [];
  const messages = Array.isArray(body.messages) ? body.messages : [];

  for (const rawMsg of messages) {
    if (!rawMsg || typeof rawMsg !== "object") continue;
    const msg = rawMsg as JsonRecord;
    const role = msg.role === "assistant" ? "assistant" : "user";
    const content = msg.content;

    if (typeof content === "string") {
      input.push({
        type: "message",
        role,
        content: [{ type: role === "assistant" ? "output_text" : "input_text", text: content }],
      });
      continue;
    }

    if (!Array.isArray(content)) continue;

    if (role === "user") {
      let pendingParts: JsonRecord[] = [];
      const flushUser = () => {
        if (!pendingParts.length) return;
        input.push({ type: "message", role: "user", content: pendingParts });
        pendingParts = [];
      };
      for (const rawBlock of content) {
        if (!rawBlock || typeof rawBlock !== "object") continue;
        const block = rawBlock as JsonRecord;
        if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
          flushUser();
          input.push({
            type: "function_call_output",
            call_id: block.tool_use_id,
            output: serializeToolResultContent(block.content, block.is_error === true),
          });
        } else if (block.type === "text" && typeof block.text === "string") {
          pendingParts.push({ type: "input_text", text: block.text });
        } else if (block.type === "image" && block.source && typeof block.source === "object") {
          const source = block.source as JsonRecord;
          if (source.type === "base64" && typeof source.data === "string") {
            const mediaType = typeof source.media_type === "string" && source.media_type ? source.media_type : "image/png";
            pendingParts.push({ type: "input_image", image_url: `data:${mediaType};base64,${source.data}` });
          } else if (source.type === "url" && typeof source.url === "string") {
            pendingParts.push({ type: "input_image", image_url: source.url });
          }
        }
      }
      flushUser();
    } else {
      let pendingText: JsonRecord[] = [];
      const flushAssistant = () => {
        if (!pendingText.length) return;
        input.push({ type: "message", role: "assistant", content: pendingText });
        pendingText = [];
      };
      for (const rawBlock of content) {
        if (!rawBlock || typeof rawBlock !== "object") continue;
        const block = rawBlock as JsonRecord;
        if (block.type === "thinking") {
          flushAssistant();
          const thought = typeof block.thinking === "string" ? block.thinking : "";
          const summary = thought ? [{ type: "summary_text", text: thought }] : [];
          // Include reasoning_text alongside summary so DeepSeek/Doubao thinking models
          // accept multi-turn tool replays without rejecting missing reasoning_text.
          const reasoningContent = thought ? [{ type: "reasoning_text", text: thought }] : [];
          input.push({
            type: "reasoning",
            summary,
            ...(reasoningContent.length ? { content: reasoningContent } : {}),
            ...(typeof block.signature === "string" && block.signature ? { encrypted_content: block.signature } : {}),
          });
        } else if (block.type === "redacted_thinking") {
          flushAssistant();
          input.push({
            type: "reasoning",
            summary: [],
            ...(typeof block.data === "string" && block.data ? { encrypted_content: block.data } : {}),
          });
        } else if (block.type === "text" && typeof block.text === "string") {
          pendingText.push({ type: "output_text", text: block.text });
        } else if (block.type === "tool_use" && typeof block.name === "string") {
          flushAssistant();
          const callId = typeof block.id === "string" && block.id ? block.id : `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
          const args = typeof block.input === "string" ? block.input : JSON.stringify(block.input ?? {});
          input.push({ type: "function_call", call_id: callId, name: block.name, arguments: args });
        }
      }
      flushAssistant();
    }
  }

  const out: JsonRecord = {
    model,
    input,
    stream: body.stream === true,
  };
  if (instructions) out.instructions = instructions;
  if (typeof body.max_tokens === "number" && Number.isFinite(body.max_tokens) && body.max_tokens > 0) {
    out.max_output_tokens = Math.floor(body.max_tokens);
  }
  if (typeof body.temperature === "number" && Number.isFinite(body.temperature)) {
    out.temperature = body.temperature;
  }
  if (typeof body.top_p === "number" && Number.isFinite(body.top_p)) {
    out.top_p = body.top_p;
  }

  const effort = mapReasoningEffort(body);
  if (effort) out.reasoning = { effort };

  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const tools: JsonRecord[] = [];
    for (const rawTool of body.tools) {
      if (!rawTool || typeof rawTool !== "object") continue;
      const tool = rawTool as JsonRecord;
      if (typeof tool.name !== "string" || !tool.name) continue;
      if (!tool.input_schema || typeof tool.input_schema !== "object") continue;
      tools.push({
        type: "function",
        name: tool.name,
        ...(typeof tool.description === "string" ? { description: tool.description } : {}),
        parameters: tool.input_schema,
      });
    }
    if (tools.length > 0) out.tools = tools;
  }

  if (body.tool_choice && typeof body.tool_choice === "object") {
    const choice = body.tool_choice as JsonRecord;
    if (choice.type === "auto") out.tool_choice = "auto";
    else if (choice.type === "any") out.tool_choice = "required";
    else if (choice.type === "none") out.tool_choice = "none";
    else if (choice.type === "tool" && typeof choice.name === "string" && choice.name) {
      out.tool_choice = { type: "function", name: choice.name };
    }
  }

  return out;
}

function mapStopReason(response: JsonRecord | undefined, hasToolUse: boolean): string {
  if (hasToolUse) return "tool_use";
  const incomplete = (response?.incomplete_details as JsonRecord | undefined)?.reason;
  if (incomplete === "max_output_tokens") return "max_tokens";
  return "end_turn";
}

function parseJsonArgs(raw: unknown): unknown {
  if (typeof raw !== "string") return raw && typeof raw === "object" ? raw : {};
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** Convert a non-streaming OpenAI Responses JSON payload into an Anthropic Message object. */
export function responsesJsonToAnthropicMessage(payload: JsonRecord, fallbackModel: string): JsonRecord {
  const output = Array.isArray(payload.output) ? payload.output : [];
  const content: JsonRecord[] = [];
  let hasToolUse = false;

  for (const rawItem of output) {
    if (!rawItem || typeof rawItem !== "object") continue;
    const item = rawItem as JsonRecord;
    if (item.type === "reasoning") {
      const fromContent = Array.isArray(item.content)
        ? item.content.map((c) => (c && typeof c === "object" && (c as JsonRecord).type === "reasoning_text" && typeof (c as JsonRecord).text === "string" ? String((c as JsonRecord).text) : "")).filter(Boolean).join("\n")
        : "";
      const fromSummary = Array.isArray(item.summary)
        ? item.summary.map((s) => (s && typeof s === "object" && typeof (s as JsonRecord).text === "string" ? String((s as JsonRecord).text) : "")).filter(Boolean).join("\n")
        : "";
      const thought = fromContent || fromSummary;
      const sig = typeof item.encrypted_content === "string" ? item.encrypted_content : "";
      if (thought || sig) {
        content.push({ type: "thinking", thinking: thought, signature: sig });
      }
    } else if (item.type === "message" && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (!part || typeof part !== "object") continue;
        const p = part as JsonRecord;
        if ((p.type === "output_text" || p.type === "text") && typeof p.text === "string") {
          content.push({ type: "text", text: p.text });
        }
      }
    } else if (item.type === "function_call" && typeof item.name === "string") {
      hasToolUse = true;
      const id = typeof item.call_id === "string" && item.call_id ? item.call_id : typeof item.id === "string" && item.id ? item.id : `toolu_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
      content.push({ type: "tool_use", id, name: item.name, input: parseJsonArgs(item.arguments) });
    }
  }

  return {
    id: typeof payload.id === "string" && payload.id ? payload.id : `msg_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
    type: "message",
    role: "assistant",
    model: typeof payload.model === "string" && payload.model ? payload.model : fallbackModel,
    content,
    stop_reason: mapStopReason(payload, hasToolUse),
    stop_sequence: null,
    usage: responsesUsageToAnthropicUsage(payload.usage as ResponsesUsage | undefined),
  };
}

function encodeSse(event: string, data: unknown): Uint8Array {
  return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * Stream-translate an OpenAI Responses SSE body into an Anthropic Messages SSE stream.
 */
export function streamResponsesToAnthropicSse(
  source: ReadableStream<Uint8Array>,
  model: string,
  options: { isLive?: () => boolean; onFinish: () => void; onAbort: () => void },
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let started = false;
  let finished = false;
  let nextIndex = 0;
  let openBlock: { index: number; kind: "text" | "thinking" | "tool_use"; itemId?: string; sentArgs?: boolean } | null = null;
  let hasToolUse = false;
  let messageId = `msg_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  let responseModel = model;
  let finalUsage: AnthropicUsage = { input_tokens: 0, output_tokens: 0 };

  const emitStart = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (started) return;
    started = true;
    controller.enqueue(encodeSse("message_start", {
      type: "message_start",
      message: {
        id: messageId,
        type: "message",
        role: "assistant",
        model: responseModel,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    }));
  };

  const closeBlock = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (!openBlock) return;
    // Anthropic clients expect at least one input_json_delta before stopping a tool_use block,
    // even for zero-argument tools (matches Magpie's anthropicEncoder.close).
    if (openBlock.kind === "tool_use" && !openBlock.sentArgs) {
      controller.enqueue(encodeSse("content_block_delta", {
        type: "content_block_delta",
        index: openBlock.index,
        delta: { type: "input_json_delta", partial_json: "{}" },
      }));
      openBlock.sentArgs = true;
    }
    controller.enqueue(encodeSse("content_block_stop", { type: "content_block_stop", index: openBlock.index }));
    openBlock = null;
  };

  const ensureTextBlock = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    emitStart(controller);
    if (openBlock?.kind === "text") return openBlock;
    closeBlock(controller);
    const index = nextIndex++;
    const next: { index: number; kind: "text" | "thinking" | "tool_use"; itemId?: string; sentArgs?: boolean } = { index, kind: "text" };
    openBlock = next;
    controller.enqueue(encodeSse("content_block_start", {
      type: "content_block_start",
      index,
      content_block: { type: "text", text: "" },
    }));
    return next;
  };

  const ensureThinkingBlock = (controller: ReadableStreamDefaultController<Uint8Array>, itemId?: string) => {
    emitStart(controller);
    if (openBlock?.kind === "thinking" && (!itemId || openBlock.itemId === itemId)) return openBlock;
    closeBlock(controller);
    const index = nextIndex++;
    const next: { index: number; kind: "text" | "thinking" | "tool_use"; itemId?: string; sentArgs?: boolean } = {
      index,
      kind: "thinking",
      ...(itemId !== undefined ? { itemId } : {}),
    };
    openBlock = next;
    controller.enqueue(encodeSse("content_block_start", {
      type: "content_block_start",
      index,
      // Include empty signature on start as Anthropic's own stream does (strict clients require it).
      content_block: { type: "thinking", thinking: "", signature: "" },
    }));
    return next;
  };

  const handleEvent = (rawEvent: JsonRecord, controller: ReadableStreamDefaultController<Uint8Array>) => {
    const type = typeof rawEvent.type === "string" ? rawEvent.type : "";

    if (type === "response.created" || type === "response.in_progress") {
      const resp = rawEvent.response as JsonRecord | undefined;
      if (typeof resp?.id === "string" && resp.id) messageId = resp.id;
      if (typeof resp?.model === "string" && resp.model) responseModel = resp.model;
      emitStart(controller);
      return;
    }

    if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") {
      const delta = typeof rawEvent.delta === "string" ? rawEvent.delta : "";
      if (!delta) return;
      const block = ensureThinkingBlock(controller, typeof rawEvent.item_id === "string" ? rawEvent.item_id : undefined);
      controller.enqueue(encodeSse("content_block_delta", {
        type: "content_block_delta",
        index: block.index,
        delta: { type: "thinking_delta", thinking: delta },
      }));
      return;
    }

    if (type === "response.output_text.delta") {
      const delta = typeof rawEvent.delta === "string" ? rawEvent.delta : "";
      if (!delta) return;
      const block = ensureTextBlock(controller);
      block.sentArgs = true;
      controller.enqueue(encodeSse("content_block_delta", {
        type: "content_block_delta",
        index: block.index,
        delta: { type: "text_delta", text: delta },
      }));
      return;
    }

    if (type === "response.output_text.done") {
      const text = typeof rawEvent.text === "string" ? rawEvent.text : "";
      if (text && (openBlock?.kind !== "text" || !openBlock.sentArgs)) {
        const block = ensureTextBlock(controller);
        block.sentArgs = true;
        controller.enqueue(encodeSse("content_block_delta", {
          type: "content_block_delta",
          index: block.index,
          delta: { type: "text_delta", text },
        }));
      }
      if (openBlock?.kind === "text") closeBlock(controller);
      return;
    }

    if (type === "response.function_call_arguments.done") {
      const args = typeof rawEvent.arguments === "string" ? rawEvent.arguments : "";
      if (openBlock?.kind === "tool_use" && !openBlock.sentArgs && args) {
        openBlock.sentArgs = true;
        controller.enqueue(encodeSse("content_block_delta", {
          type: "content_block_delta",
          index: openBlock.index,
          delta: { type: "input_json_delta", partial_json: args },
        }));
      }
      return;
    }

    if (type === "response.output_item.added") {
      const item = rawEvent.item as JsonRecord | undefined;
      if (item?.type === "function_call" && typeof item.name === "string") {
        emitStart(controller);
        closeBlock(controller);
        hasToolUse = true;
        const index = nextIndex++;
        const callId = typeof item.call_id === "string" && item.call_id ? item.call_id : typeof item.id === "string" && item.id ? item.id : `toolu_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
        openBlock = { index, kind: "tool_use", itemId: typeof item.id === "string" ? item.id : callId, sentArgs: false };
        controller.enqueue(encodeSse("content_block_start", {
          type: "content_block_start",
          index,
          content_block: { type: "tool_use", id: callId, name: item.name, input: {} },
        }));
      }
      return;
    }

    if (type === "response.function_call_arguments.delta") {
      const delta = typeof rawEvent.delta === "string" ? rawEvent.delta : "";
      if (!delta || openBlock?.kind !== "tool_use") return;
      openBlock.sentArgs = true;
      controller.enqueue(encodeSse("content_block_delta", {
        type: "content_block_delta",
        index: openBlock.index,
        delta: { type: "input_json_delta", partial_json: delta },
      }));
      return;
    }

    if (type === "response.output_item.done") {
      const item = rawEvent.item as JsonRecord | undefined;
      if (item?.type === "reasoning") {
        const sig = typeof item.encrypted_content === "string" ? item.encrypted_content : "";
        if (sig) {
          const block = ensureThinkingBlock(controller, typeof item.id === "string" ? item.id : undefined);
          controller.enqueue(encodeSse("content_block_delta", {
            type: "content_block_delta",
            index: block.index,
            delta: { type: "signature_delta", signature: sig },
          }));
        }
        if (openBlock?.kind === "thinking") closeBlock(controller);
      } else if (item?.type === "function_call") {
        if (openBlock?.kind === "tool_use") {
          if (!openBlock.sentArgs && typeof item.arguments === "string" && item.arguments) {
            controller.enqueue(encodeSse("content_block_delta", {
              type: "content_block_delta",
              index: openBlock.index,
              delta: { type: "input_json_delta", partial_json: item.arguments },
            }));
          }
          closeBlock(controller);
        }
      } else if (item?.type === "message" && openBlock?.kind === "text") {
        closeBlock(controller);
      }
      return;
    }

    if (type === "response.completed" || type === "response.incomplete") {
      const resp = rawEvent.response as JsonRecord | undefined;
      if (resp?.usage) finalUsage = responsesUsageToAnthropicUsage(resp.usage as ResponsesUsage);
      emitStart(controller);
      closeBlock(controller);
      controller.enqueue(encodeSse("message_delta", {
        type: "message_delta",
        delta: { stop_reason: mapStopReason(resp, hasToolUse), stop_sequence: null },
        usage: finalUsage,
      }));
      controller.enqueue(encodeSse("message_stop", { type: "message_stop" }));
      finished = true;
      return;
    }

    if (type === "response.failed" || type === "error") {
      const err = (rawEvent.error ?? (rawEvent.response as JsonRecord | undefined)?.error) as JsonRecord | undefined;
      controller.enqueue(encodeSse("error", {
        type: "error",
        error: {
          type: typeof err?.type === "string" ? err.type : "api_error",
          message: typeof err?.message === "string" ? err.message : "Upstream model error",
        },
      }));
      finished = true;
    }
  };

  const processBuffer = (controller: ReadableStreamDefaultController<Uint8Array>, flush = false) => {
    const normalized = buffer.replace(/\r\n/g, "\n");
    const chunks = normalized.split("\n\n");
    buffer = flush ? "" : chunks.pop() ?? "";
    for (const chunk of chunks) {
      if (!chunk.trim()) continue;
      const dataLines = chunk
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart());
      if (!dataLines.length) continue;
      const raw = dataLines.join("\n").trim();
      if (!raw || raw === "[DONE]") continue;
      try {
        handleEvent(JSON.parse(raw) as JsonRecord, controller);
      } catch {
        // Ignore malformed SSE frames.
      }
    }
  };

  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      try {
        if (options.isLive && !options.isLive()) {
          options.onAbort();
          throw new Error("execution inactive");
        }
        const next = await reader.read();
        if (next.done) {
          buffer += decoder.decode();
          processBuffer(controller, true);
          if (!finished) {
            emitStart(controller);
            closeBlock(controller);
            controller.enqueue(encodeSse("message_delta", {
              type: "message_delta",
              delta: { stop_reason: mapStopReason(undefined, hasToolUse), stop_sequence: null },
              usage: finalUsage,
            }));
            controller.enqueue(encodeSse("message_stop", { type: "message_stop" }));
          }
          options.onFinish();
          controller.close();
          return;
        }
        buffer += decoder.decode(next.value, { stream: true });
        processBuffer(controller, false);
      } catch {
        options.onFinish();
        options.onAbort();
        controller.error(new Error("model_stream_interrupted"));
      }
    },
    cancel: async () => {
      options.onFinish();
      options.onAbort();
      await reader.cancel().catch(() => {});
    },
  });
}

/** Approximate token count for `/v1/messages/count_tokens` without an extra upstream round-trip. */
export function estimateAnthropicInputTokens(body: JsonRecord): number {
  const payload = JSON.stringify({
    system: body.system ?? "",
    messages: body.messages ?? [],
    tools: body.tools ?? [],
  });
  return Math.max(1, Math.ceil(payload.length / 4));
}

export function anthropicErrorResponse(status: number, code: string, message = code): Response {
  const type = status === 401
    ? "authentication_error"
    : status === 403
      ? "permission_error"
      : status === 404
        ? "not_found_error"
        : status === 429
          ? "rate_limit_error"
          : status >= 400 && status < 500
            ? "invalid_request_error"
            : "api_error";
  return Response.json({ type: "error", error: { type, message } }, { status });
}
