import { currentTurnReplayState } from "../lib/turn-replay-gate";
import { recordUpstreamReplayVerdict } from "../lib/turn-replay-receipt";
import { anthropicCacheWrite1hTokens } from "../adapters/anthropic/cache-retention";
import { sseFieldValue } from "../lib/sse-decoder";
import { httpStatusFromTerminalError } from "../lib/errors";
import { isRec, type Rec } from "../claude/inbound-records";
import type { RequestLogContext } from "./request-log";
import { recordGenerationEvent } from "./request-log-generation-window";

export function anthropicUsageToOcx(usage: Rec | undefined): { inputTokens: number; outputTokens: number; cachedInputTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number; cacheCreation1hInputTokens?: number } | undefined {
  if (!usage) return undefined;
  const num = (v: unknown) => typeof v === "number" ? v : 0;
  const hasCache = usage.cache_read_input_tokens !== undefined || usage.cache_creation_input_tokens !== undefined;
  const read = num(usage.cache_read_input_tokens);
  const write = num(usage.cache_creation_input_tokens);
  const write1h = anthropicCacheWrite1hTokens(usage, write);
  // Anthropic input_tokens excludes cache read/write; normalize to the canonical
  // inclusive convention (types/request.ts OcxUsage). cached = READS only.
  return {
    inputTokens: num(usage.input_tokens) + read + write,
    outputTokens: num(usage.output_tokens),
    ...(hasCache ? {
      cachedInputTokens: read,
      cacheReadInputTokens: read,
      cacheCreationInputTokens: write,
      ...(write1h !== undefined ? { cacheCreation1hInputTokens: write1h } : {}),
    } : {}),
  };
}

function isHarmlessSseTail(tail: string): boolean {
  const lines = tail.split("\n").filter(line => line.trim() !== "");
  let event: string | null = null;
  const data: string[] = [];
  for (const line of lines) {
    if (line.startsWith(":")) continue;
    const eventValue = sseFieldValue(line, "event");
    if (eventValue !== null) { event = eventValue; continue; }
    const dataValue = sseFieldValue(line, "data");
    if (dataValue !== null) { data.push(dataValue); continue; }
    return false;
  }
  if (data.length === 0) return event === null || event === "ping";
  try {
    const payload: unknown = JSON.parse(data.join("\n"));
    return isRec(payload) && payload.type === "ping" && (event === null || event === "ping");
  } catch {
    return false;
  }
}

export function createMessagesSseInspection(logCtx: RequestLogContext) {
  // This relay is the first reader of a native Messages upstream body (it keeps exact read
  // pacing, so the generic body tap stays off): it records each event's replay verdict on the
  // turn before any frame is sanitized for the client (src/lib/turn-replay-gate.ts).
  const turnReplay = currentTurnReplayState();
  const decoder = new TextDecoder();
  let frameParts: string[] = [];
  let pendingParts: string[] = [];
  let pendingChars = 0;
  let heldCr = false;
  let heldLf = false;
  const appendPart = (part: string) => {
    if (!part) return;
    pendingParts.push(part);
    pendingChars += part.length;
    // Coalesce tiny transport fragments: a one-byte feed must not retain one array
    // entry per byte for the entire event. Each character is joined at most twice.
    if (pendingChars >= 4096) {
      frameParts.push(pendingParts.join(""));
      pendingParts = [];
      pendingChars = 0;
    }
  };
  const takeFrame = () => {
    if (pendingParts.length) frameParts.push(pendingParts.join(""));
    const frame = frameParts.join("");
    frameParts = [];
    pendingParts = [];
    pendingChars = 0;
    return frame;
  };
  let usageAcc: Rec = {};
  // message_stop or an upstream error event: the turn's own terminal already went through.
  let terminalSeen = false;
  let errorSeen = false;
  // stop_reason of the latest message event the client received as a complete SSE event. Any
  // later message event (resumed content) clears it; pings and comments do not.
  let lastDeliveredStop: string | null = null;
  // A frame is evidence of an event only when its payload type and its event name agree (or the
  // event line is absent): clients and the non-stream fold dispatch on the event name.
  const named = (event: string | null, data: Rec, type: string) => data.type === type && (event === null || event === type);
  const inspectFrame = (frame: string, delivered = true) => {
    const lines = frame.split("\n");
    // SSE dispatches on the last event field of a frame.
    const eventLine = lines.map(l => sseFieldValue(l, "event")).findLast((v): v is string => v !== null);
    const event = eventLine === undefined ? null : eventLine;
    const dataLine = lines
      .map(l => sseFieldValue(l, "data"))
      .filter((v): v is string => v !== null)
      .join("\n");
    if (!dataLine) return;
    let data: unknown;
    try { data = JSON.parse(dataLine); } catch { data = null; }
    recordUpstreamReplayVerdict(data, turnReplay);
    if (errorSeen && !(isRec(data) && named(event, data, "ping"))) logCtx.streamErrorFollowed = true;
    if (!isRec(data)) {
      // A malformed event after a stop reason means the turn kept going and was cut.
      if (delivered) lastDeliveredStop = null;
      return;
    }
    recordGenerationEvent(logCtx, data.type);
    if (data.type === "message_start" && isRec(data.message) && isRec(data.message.usage)) {
      usageAcc = { ...usageAcc, ...data.message.usage };
    } else if (data.type === "message_delta" && isRec(data.usage)) {
      usageAcc = { ...usageAcc, ...data.usage };
    }
    if (named(event, data, "message_stop") || named(event, data, "error")) {
      terminalSeen = true;
      if (data.type === "error") {
        errorSeen = true;
        const error = isRec(data.error) ? data.error : {};
        logCtx.streamErrorStatus = httpStatusFromTerminalError({ type: typeof error.type === "string" ? error.type : undefined,
          code: typeof error.code === "string" ? error.code : undefined, message: typeof error.message === "string" ? error.message : undefined });
      }
    } else if (delivered && !named(event, data, "ping")) {
      const delta = isRec(data.delta) ? data.delta : undefined;
      lastDeliveredStop = named(event, data, "message_delta") && typeof delta?.stop_reason === "string"
        ? delta.stop_reason
        : null;
    }
  };
  const inspect = (chunk: Uint8Array) => {
    // Normalize and scan only new text. Keep an unfinished frame in fragments so a long
    // SSE event arriving in small chunks is never flattened or rescanned on each read.
    let text = (heldCr ? "\r" : "") + decoder.decode(chunk, { stream: true });
    heldCr = text.endsWith("\r");
    text = (heldCr ? text.slice(0, -1) : text).replace(/\r\n?/g, "\n");
    let start = 0;
    if (text && heldLf) {
      heldLf = false;
      if (text[0] === "\n") {
        inspectFrame(takeFrame());
        start = 1;
      } else appendPart("\n");
    }
    let sep: number;
    while ((sep = text.indexOf("\n\n", start)) !== -1) {
      appendPart(text.slice(start, sep));
      inspectFrame(takeFrame());
      start = sep + 2;
    }
    if (start < text.length) {
      heldLf = text.endsWith("\n");
      const end = text.length - (heldLf ? 1 : 0);
      appendPart(text.slice(start, end));
    }
    // The relay may reframe this read: a combo child judges a retryable error by what followed it here.
    if (errorSeen && !logCtx.streamErrorFollowed
      && (frameParts.length > 0 || !isHarmlessSseTail(pendingParts.join("")))) logCtx.streamErrorFollowed = true;
  };
  // Inspect an unterminated final event before classifying EOF. Restore its delimiter only for a terminal.
  const flushTail = (): { terminalInTail: boolean; tailClean: boolean } => {
    // Rebuild the unscanned text in wire order (fragments, held LF, held CR). At EOF a held CR is
    // a line ending, so it can complete a frame the client already has.
    const rest = (takeFrame() + (heldLf ? "\n" : "") + (heldCr ? "\r" : "") + decoder.decode()).replace(/\r\n?/g, "\n");
    heldCr = false;
    heldLf = false;
    let start = 0;
    let sep: number;
    while ((sep = rest.indexOf("\n\n", start)) !== -1) {
      inspectFrame(rest.slice(start, sep));
      start = sep + 2;
    }
    const tail = rest.slice(start);
    const terminalBefore = terminalSeen;
    if (tail) inspectFrame(tail, false);
    return {
      terminalInTail: terminalSeen && !terminalBefore,
      tailClean: isHarmlessSseTail(tail),
    };
  };
  return {
    inspect, flushTail,
    get terminalSeen() { return terminalSeen; },
    get lastDeliveredStop() { return lastDeliveredStop; },
    recordUsage() {
      logCtx.usage = anthropicUsageToOcx(Object.keys(usageAcc).length > 0 ? usageAcc : undefined);
    },
  };
}
