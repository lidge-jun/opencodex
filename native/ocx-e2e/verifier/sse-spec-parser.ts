import type {
  ExtractedFunctionCall,
  SseEvent,
  SseParseResult,
  TerminalEventRecord,
  TerminalTuple,
  UsageTokens,
} from "./types";

const TERMINAL_EVENT_TYPES = new Set([
  "response.completed",
  "response.failed",
  "response.incomplete",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function extractTerminalTuple(event: SseEvent): TerminalTuple | null {
  const effectiveType = event.effectiveType;
  if (!TERMINAL_EVENT_TYPES.has(effectiveType)) {
    return null;
  }
  const payload = event.json;
  if (!payload) {
    return {
      type: effectiveType,
      responseStatus: null,
      errorCode: null,
      incompleteReason: null,
    };
  }
  const response = isRecord(payload.response) ? payload.response : null;
  const responseStatus = response ? asStringOrNull(response.status) : asStringOrNull(payload.status);
  const topError = isRecord(payload.error) ? payload.error : null;
  const respError = response && isRecord(response.error) ? response.error : null;
  const errorCode =
    (topError ? asStringOrNull(topError.code) : null) ??
    (respError ? asStringOrNull(respError.code) : null) ??
    asStringOrNull(payload.code);
  const respIncomplete =
    response && isRecord(response.incomplete_details) ? response.incomplete_details : null;
  const topIncomplete = isRecord(payload.incomplete_details) ? payload.incomplete_details : null;
  const incompleteReason =
    (respIncomplete ? asStringOrNull(respIncomplete.reason) : null) ??
    (topIncomplete ? asStringOrNull(topIncomplete.reason) : null);

  return {
    type: effectiveType,
    responseStatus,
    errorCode,
    incompleteReason,
  };
}

function extractUsageFromRecord(record: Record<string, unknown>): UsageTokens | null {
  const candidate = isRecord(record.usage)
    ? record.usage
    : isRecord(record.response) && isRecord(record.response.usage)
      ? record.response.usage
      : null;
  if (!candidate) return null;
  const input = asFiniteNumber(candidate.input_tokens);
  const output = asFiniteNumber(candidate.output_tokens);
  const total = asFiniteNumber(candidate.total_tokens);
  if (input === null || output === null || total === null) return null;
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: total,
  };
}

export interface SseSpecParser {
  /** Feed raw UTF-8 bytes incrementally (handles split UTF-8 and split CRLF across chunks). */
  push(chunk: Uint8Array): SseEvent[];
  /** Finalize at EOF (MUST be called after stream ends; never stops early on terminal events). */
  finish(): SseParseResult;
}

/**
 * Full WHATWG Server-Sent Events (EventSource) spec parser.
 *
 * - Strips a single leading U+FEFF BOM at stream start.
 * - Handles LF, bare CR, CRLF, and CRLF split across chunk boundaries.
 * - Handles colonless fields (`field` -> name=line, value="").
 * - Removes at most one leading U+0020 space after the first colon (`data:{"type":...}` works).
 * - Never stops at the first terminal event; reads through EOF and collects all terminal events.
 */
export function createSseSpecParser(): SseSpecParser {
  // Preserve BOM bytes in TextDecoder so consumeDecodedText strips AT MOST ONE leading U+FEFF.
  const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
  let seenFirstChar = false;
  let pendingCr = false;
  let lineBuffer = "";
  let rawByteLength = 0;

  let dataLines: string[] = [];
  let eventType = "";
  let explicitEvent = false;
  let lastEventId: string | null = null;
  let currentRetry: number | null = null;
  let hasFieldInCurrentBlock = false;

  const events: SseEvent[] = [];
  const terminalEvents: TerminalEventRecord[] = [];
  const textDeltas: string[] = [];
  const fnCallOrder: string[] = [];
  const fnCallMap = new Map<
    string,
    { id: string | null; callId: string | null; name: string | null; argChunks: string[]; finalArgs: string | null }
  >();
  let latestUsage: UsageTokens | null = null;
  let hasMalformedJson = false;
  let hadReplacementChar = false;

  function ensureFnCall(key: string) {
    let entry = fnCallMap.get(key);
    if (!entry) {
      entry = { id: null, callId: null, name: null, argChunks: [], finalArgs: null };
      fnCallMap.set(key, entry);
      fnCallOrder.push(key);
    }
    return entry;
  }

  function recordEventSemantics(ev: SseEvent): void {
    if (ev.data.includes("\uFFFD")) {
      hadReplacementChar = true;
    }
    const tuple = extractTerminalTuple(ev);
    if (tuple) {
      terminalEvents.push({ index: ev.index, tuple, event: ev });
    }
    const payload = ev.json;
    if (!payload) return;

    const usage = extractUsageFromRecord(payload);
    if (usage) {
      latestUsage = usage;
    }

    const evType = ev.effectiveType;
    if (evType === "response.output_text.delta" && typeof payload.delta === "string") {
      textDeltas.push(payload.delta);
    }

    if (
      (evType === "response.output_item.added" || evType === "response.output_item.done") &&
      isRecord(payload.item) &&
      payload.item.type === "function_call"
    ) {
      const item = payload.item;
      const key =
        asStringOrNull(item.id) ??
        asStringOrNull(item.call_id) ??
        `idx:${typeof payload.output_index === "number" ? payload.output_index : fnCallOrder.length}`;
      const entry = ensureFnCall(key);
      if (typeof item.id === "string") entry.id = item.id;
      if (typeof item.call_id === "string") entry.callId = item.call_id;
      if (typeof item.name === "string") entry.name = item.name;
      if (typeof item.arguments === "string" && (evType === "response.output_item.done" || item.arguments.length > 0)) {
        entry.finalArgs = item.arguments;
      }
    }

    if (evType === "response.function_call_arguments.delta" && typeof payload.delta === "string") {
      const key =
        asStringOrNull(payload.item_id) ??
        asStringOrNull(payload.call_id) ??
        (fnCallOrder.length > 0 ? fnCallOrder[fnCallOrder.length - 1]! : "idx:0");
      const entry = ensureFnCall(key);
      entry.argChunks.push(payload.delta);
    }

    if (evType === "response.function_call_arguments.done" && typeof payload.arguments === "string") {
      const key =
        asStringOrNull(payload.item_id) ??
        asStringOrNull(payload.call_id) ??
        (fnCallOrder.length > 0 ? fnCallOrder[fnCallOrder.length - 1]! : "idx:0");
      const entry = ensureFnCall(key);
      entry.finalArgs = payload.arguments;
    }

    if (evType === "response.completed" && isRecord(payload.response) && Array.isArray(payload.response.output)) {
      for (const rawItem of payload.response.output) {
        if (!isRecord(rawItem) || rawItem.type !== "function_call") continue;
        const key = asStringOrNull(rawItem.id) ?? asStringOrNull(rawItem.call_id) ?? `out:${fnCallOrder.length}`;
        const entry = ensureFnCall(key);
        if (typeof rawItem.id === "string") entry.id = rawItem.id;
        if (typeof rawItem.call_id === "string") entry.callId = rawItem.call_id;
        if (typeof rawItem.name === "string") entry.name = rawItem.name;
        if (typeof rawItem.arguments === "string") entry.finalArgs = rawItem.arguments;
      }
    }
  }

  function dispatchEvent(out: SseEvent[]): void {
    const hadData = dataLines.length > 0;
    if (!hadData) {
      eventType = "";
      explicitEvent = false;
      currentRetry = null;
      hasFieldInCurrentBlock = false;
      return;
    }

    const data = dataLines.join("\n");
    const effectiveEvent = explicitEvent && eventType.length > 0 ? eventType : "message";

    let json: Record<string, unknown> | null = null;
    let jsonError: string | null = null;
    const trimmed = data.trim();
    if (trimmed.length > 0 && trimmed !== "[DONE]") {
      try {
        const parsed: unknown = JSON.parse(data);
        if (isRecord(parsed)) {
          json = parsed;
        } else {
          jsonError = "JSON payload is not an object";
          hasMalformedJson = true;
        }
      } catch (err) {
        jsonError = err instanceof Error ? err.message : String(err);
        hasMalformedJson = true;
      }
    }

    const effectiveType =
      json && typeof json.type === "string" && json.type.length > 0
        ? json.type
        : trimmed === "[DONE]"
          ? "[DONE]"
          : effectiveEvent;

    const ev: SseEvent = {
      index: events.length,
      event: effectiveEvent,
      explicitEvent,
      data,
      id: lastEventId,
      retry: currentRetry,
      json,
      jsonError,
      effectiveType,
    };

    events.push(ev);
    out.push(ev);
    recordEventSemantics(ev);

    dataLines = [];
    eventType = "";
    explicitEvent = false;
    currentRetry = null;
    hasFieldInCurrentBlock = false;
  }

  function processLine(line: string, out: SseEvent[]): void {
    if (line.length === 0) {
      dispatchEvent(out);
      return;
    }
    if (line.startsWith(":")) {
      // Comment line per WHATWG spec.
      return;
    }
    const colonIdx = line.indexOf(":");
    let field: string;
    let value: string;
    if (colonIdx === -1) {
      // Colonless field: entire line is field name, value is empty string.
      field = line;
      value = "";
    } else {
      field = line.slice(0, colonIdx);
      value = line.slice(colonIdx + 1);
      // Remove at most ONE leading U+0020 SPACE (not tabs, not multiple spaces).
      if (value.startsWith(" ")) {
        value = value.slice(1);
      }
    }

    hasFieldInCurrentBlock = true;
    if (field === "event") {
      eventType = value;
      explicitEvent = true;
    } else if (field === "data") {
      dataLines.push(value);
    } else if (field === "id") {
      if (!value.includes("\0")) {
        lastEventId = value;
      }
    } else if (field === "retry") {
      if (/^[0-9]+$/.test(value)) {
        currentRetry = Number.parseInt(value, 10);
      }
    }
    // Unknown fields are ignored per WHATWG spec.
  }

  function consumeDecodedText(text: string, out: SseEvent[]): void {
    if (text.length === 0) return;
    let i = 0;
    if (!seenFirstChar) {
      seenFirstChar = true;
      if (text.charCodeAt(0) === 0xfeff) {
        i = 1;
      }
    }
    if (text.includes("\uFFFD")) {
      hadReplacementChar = true;
    }
    for (; i < text.length; i++) {
      const ch = text[i]!;
      if (pendingCr) {
        pendingCr = false;
        if (ch === "\n") {
          // Complete split CRLF; the CR already terminated the previous line.
          continue;
        }
      }
      if (ch === "\r") {
        processLine(lineBuffer, out);
        lineBuffer = "";
        pendingCr = true;
      } else if (ch === "\n") {
        processLine(lineBuffer, out);
        lineBuffer = "";
      } else {
        lineBuffer += ch;
      }
    }
  }

  return {
    push(chunk: Uint8Array): SseEvent[] {
      rawByteLength += chunk.byteLength;
      const out: SseEvent[] = [];
      const text = decoder.decode(chunk, { stream: true });
      consumeDecodedText(text, out);
      return out;
    },

    finish(): SseParseResult {
      const out: SseEvent[] = [];
      const tail = decoder.decode();
      consumeDecodedText(tail, out);

      // Per WHATWG SSE spec, an event is only dispatched on a blank line;
      // any remaining buffered field or non-empty line without a trailing blank line
      // is an unterminated/truncated frame (do NOT silently dispatch it as complete).
      const trailingParts = dataLines.map((d) => `data: ${d}`);
      if (lineBuffer.length > 0) {
        trailingParts.push(lineBuffer);
      }
      const trailingBuffer = trailingParts.join("\n");
      const hasTrailingTruncatedFrame =
        lineBuffer.length > 0 || dataLines.length > 0 || hasFieldInCurrentBlock;

      const functionCalls: ExtractedFunctionCall[] = fnCallOrder.map((key) => {
        const entry = fnCallMap.get(key)!;
        const deltaArgs = entry.argChunks.length > 0 ? entry.argChunks.join("") : null;
        const args = entry.finalArgs ?? deltaArgs ?? "";
        return {
          id: entry.id,
          callId: entry.callId,
          name: entry.name,
          arguments: args,
          deltaArguments: deltaArgs,
          finalArguments: entry.finalArgs,
        };
      });

      const terminalCount = terminalEvents.length;
      const terminalTuple =
        terminalCount === 1 ? terminalEvents[0]!.tuple : terminalCount > 1 ? terminalEvents[0]!.tuple : null;

      return {
        events,
        eventTypes: events.map((ev) => ev.effectiveType),
        terminalEvents,
        terminalCount,
        terminalTuple,
        hasMalformedJson,
        hasTrailingTruncatedFrame,
        trailingBuffer,
        rawByteLength,
        textDeltas,
        textConcat: textDeltas.join(""),
        functionCalls,
        usage: latestUsage,
        hadReplacementChar,
      };
    },
  };
}

export function parseSseBytes(bytes: Uint8Array): SseParseResult {
  const parser = createSseSpecParser();
  parser.push(bytes);
  return parser.finish();
}

export function parseSseText(text: string): SseParseResult {
  return parseSseBytes(new TextEncoder().encode(text));
}
