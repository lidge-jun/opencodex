import { sseFieldValue } from "../../lib/sse-decoder";
import { collectMessagesFailure, type MessagesFailureVerdictSink } from "../../claude/failure-verdict";
import type { TranslatorBudget } from "../../lib/translator-budget";
import { anthropicUsage } from "../../claude/outbound-wire";

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function uuid(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

export async function collectAnthropicMessage(
  stream: ReadableStream<Uint8Array>,
  model: string,
  translatorBudget: TranslatorBudget,
  failureVerdictSink?: MessagesFailureVerdictSink,
): Promise<Rec> {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  let buffer = "";
  const content: Rec[] = [];
  let openBlock: Rec | null = null;
  let toolJson = "";
  let stopReason: string | null = "end_turn";
  let usage: Rec = anthropicUsage(undefined);
  let error: Rec | null = null;
  const replaceRetained = (previous: string, next: string, kind: "live_transient" | "retained_collectors") => {
    const reservation = translatorBudget.reserveTransient(Buffer.byteLength(next), { kind });
    reservation.commitRetained();
    translatorBudget.releaseRetained(Buffer.byteLength(previous), { kind });
    return next;
  };

  const closeBlock = () => {
    if (!openBlock) return;
    // server_tool_use streams its query via input_json_delta exactly like tool_use (audit F3).
    if (openBlock.type === "tool_use" || openBlock.type === "server_tool_use") {
      try { openBlock.input = toolJson.length > 0 ? JSON.parse(toolJson) : {}; } catch { openBlock.input = {}; }
    }
    translatorBudget.chargeRetained(Buffer.byteLength(JSON.stringify(openBlock)), { kind: "retained_collectors" });
    content.push(openBlock);
    openBlock = null;
    toolJson = "";
  };

  const handle = (name: string, data: Rec) => {
    switch (name) {
      case "content_block_start":
        closeBlock();
        if (isRec(data.content_block)) openBlock = { ...data.content_block };
        break;
      case "content_block_delta": {
        const delta = isRec(data.delta) ? data.delta : {};
        if (!openBlock) break;
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          const previous = typeof openBlock.text === "string" ? openBlock.text : "";
          openBlock.text = replaceRetained(previous, previous + delta.text, "retained_collectors");
        } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          const previous = typeof openBlock.thinking === "string" ? openBlock.thinking : "";
          openBlock.thinking = replaceRetained(previous, previous + delta.thinking, "retained_collectors");
        } else if (delta.type === "signature_delta" && typeof delta.signature === "string") {
          openBlock.signature = delta.signature;
        } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          toolJson = replaceRetained(toolJson, toolJson + delta.partial_json, "retained_collectors");
        }
        break;
      }
      case "content_block_stop":
        closeBlock();
        break;
      case "message_delta": {
        const delta = isRec(data.delta) ? data.delta : {};
        if (typeof delta.stop_reason === "string") stopReason = delta.stop_reason;
        if (isRec(data.usage)) usage = data.usage;
        break;
      }
      case "error":
        collectMessagesFailure(failureVerdictSink, data);
        error = data;
        break;
      default:
        break;
    }
  };

  const drainFrames = () => {
    let sep: number;
    while ((sep = buffer.indexOf("\n\n")) !== -1) {
        const rawFrame = buffer.slice(0, sep);
        buffer = replaceRetained(buffer, buffer.slice(sep + 2), "live_transient");
        // Event name and data as SSE dispatches them: the last event field, untrimmed, and the
        // data fields joined by newlines.
        let eventName = "";
        const dataLines: string[] = [];
        for (const line of rawFrame.split("\n")) {
          const eventValue = sseFieldValue(line, "event");
          if (eventValue !== null) { eventName = eventValue; continue; }
          const dataValue = sseFieldValue(line, "data");
          if (dataValue !== null) dataLines.push(dataValue);
        }
        const dataLine = dataLines.join("\n");
        if (eventName === "error" && failureVerdictSink) failureVerdictSink.collectedErrorEvent = true;
        if (!dataLine) continue;
        let data: unknown;
        try { data = JSON.parse(dataLine); } catch { continue; }
        if (!isRec(data)) continue;
        // A data-only frame is named by its payload type, the same rule the stream tap applies.
        const name = eventName || (typeof data.type === "string" ? data.type : "");
        if (name) handle(name, data);
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // Frame on LF only after normalizing CRLF/CR line endings, holding a trailing CR until the
      // next chunk shows whether its LF follows, so a CRLF stream folds like an LF one.
      const incoming = buffer + decoder.decode(value, { stream: true });
      const heldCr = incoming.endsWith("\r");
      const normalized = (heldCr ? incoming.slice(0, -1) : incoming).replace(/\r\n?/g, "\n") + (heldCr ? "\r" : "");
      buffer = replaceRetained(buffer, normalized, "live_transient");
      drainFrames();
    }
    // At EOF a held CR is a line ending: it can complete the final frame.
    if (buffer.endsWith("\r")) {
      buffer = replaceRetained(buffer, buffer.slice(0, -1) + "\n", "live_transient");
      drainFrames();
    }
  } finally {
    reader.releaseLock();
  }
  // Error is authoritative. In particular, do not allocate another copy of an
  // unfinished thinking block after the translator reported closure overflow.
  if (error) return error;
  closeBlock();
  return {
    id: `msg_${uuid()}`,
    type: "message",
    role: "assistant",
    content,
    model,
    stop_reason: stopReason,
    stop_sequence: null,
    usage,
  };
}
