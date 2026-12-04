import { ToolEnvelopeEchoFilter, stripToolEnvelopeEcho } from "../lib/tool-envelope-echo-filter";
import { responsesCompletionError } from "../lib/errors";
import { isTranslatorBudgetExceededError, type TranslatorBudget } from "../lib/translator-budget";
import { replaceSseDataPayload, sseDataPayload, type SseBlockRewrite } from "./sse-payload-rewrite";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function outputText(value: unknown, replacement?: (index: number, content: number, text: string) => string): void {
  if (!record(value) || !Array.isArray(value.output)) return;
  value.output.forEach((item: unknown, index: number) => {
    if (!record(item) || !Array.isArray(item.content)) return;
    item.content.forEach((part: unknown, content: number) => {
      if (record(part) && part.type === "output_text" && typeof part.text === "string") {
        part.text = replacement?.(index, content, part.text) ?? stripToolEnvelopeEcho(part.text);
      }
    });
  });
}

/**
 * The echo only appears when the model has seen a replayed tool envelope: a tool call or tool output
 * in this request's input, or a stored conversation continued through previous_response_id (its history
 * lives upstream and may hold tool results). A first turn with neither is never filtered, so a
 * legitimate answer that starts a line with "[Tool Result]" reaches the client intact.
 */
export function responsesRequestMayReplayToolOutput(rawBody: unknown): boolean {
  if (!record(rawBody)) return false;
  if (typeof rawBody.previous_response_id === "string" && rawBody.previous_response_id !== "") return true;
  if (!Array.isArray(rawBody.input)) return false;
  // A tool call counts too: xAI's paired tool-result repair answers a dangling call with a synthetic
  // output on the outbound request, so the model sees a tool result the caller never sent.
  return rawBody.input.some(item => record(item) && typeof item.type === "string" && /_call(_output)?$/.test(item.type));
}

/** Completed non-streaming Responses bodies use the same line-aware marker rule. */
export function stripGrokUpstreamEnvelopeEchoFromResponsesJson(json: string): string {
  try {
    const value = JSON.parse(json) as unknown;
    outputText(value);
    return JSON.stringify(value);
  } catch (error) {
    // Returning the original JSON after a filter refusal would publish the held envelope.
    if (isTranslatorBudgetExceededError(error)) throw error;
    return json;
  }
}

type TextState = {
  filter: ToolEnvelopeEchoFilter;
  delivered: string;
  /** Raw upstream text already accepted for this output part, before echo stripping. */
  seen: string;
  textBytes: number;
  flushTemplate: string;
  templateBytes: number;
};

export type GrokUpstreamEnvelopeEchoOptions = {
  /**
   * Collapse repeated or cumulative `output_text.delta` snapshots to their unseen suffix.
   * Opt-in only for xAI's Grok CLI OAuth proxy (`cli-chat-proxy.grok.com`); public xAI
   * API hosts emit standard incremental deltas where repeated tokens must be preserved.
   */
  collapseCumulativeDeltas?: boolean;
};

/** Keep xAI text deltas, done events, terminal snapshots and replay state in agreement. */
export function createGrokUpstreamEnvelopeEchoBlockRewrite(
  budget: TranslatorBudget,
  onCompletedResponse?: (response: Record<string, unknown>) => void,
  options?: GrokUpstreamEnvelopeEchoOptions,
): SseBlockRewrite {
  const collapseCumulativeDeltas = options?.collapseCumulativeDeltas === true;
  const states = new Map<string, TextState>();
  const scope = { kind: "retained_collectors" } as const;
  let retainedBytes = 0;
  const adjustRetainedBytes = (delta: number) => {
    if (delta > 0) budget.chargeRetained(delta, scope);
    if (delta < 0) budget.releaseRetained(-delta, scope);
    retainedBytes += delta;
  };
  const dispose = () => {
    states.clear();
    adjustRetainedBytes(-retainedBytes);
  };
  let errorCompletionSeen = false;
  const key = (output: unknown, content: unknown): string =>
    `${typeof output === "number" ? output : 0}:${typeof content === "number" ? content : 0}`;
  const flush = (state: TextState): string[] => {
    const suffix = state.filter.finish();
    const template = state.flushTemplate;
    state.flushTemplate = "";
    adjustRetainedBytes(-state.templateBytes);
    state.templateBytes = 0;
    if (!suffix) return [];
    state.delivered += suffix;
    const event = JSON.parse(sseDataPayload(template)!);
    return [replaceSseDataPayload(template, JSON.stringify({ ...event, delta: suffix }))];
  };
  const rewrite: SseBlockRewrite = (block) => {
    const payload = sseDataPayload(block);
    if (payload === null) return [block];
    if (payload === "[DONE]") return [...[...states.values()].flatMap(flush), block];
    let event: unknown;
    try { event = JSON.parse(payload); } catch { return [block]; }
    if (!record(event) || typeof event.type !== "string") return [block];
    errorCompletionSeen ||= responsesCompletionError(event) != null;
    if (event.type === "response.output_text.delta" && typeof event.delta === "string") {
      const id = key(event.output_index, event.content_index);
      let state = states.get(id);
      if (!state) {
        adjustRetainedBytes(Buffer.byteLength(id));
        state = { filter: new ToolEnvelopeEchoFilter(), delivered: "", seen: "", textBytes: 0, flushTemplate: "", templateBytes: 0 };
        states.set(id, state);
      }
      if (state.filter.matched) return [];
      const snapshot = collapseCumulativeDeltas && event.delta.startsWith(state.seen);
      const novel = snapshot ? event.delta.slice(state.seen.length) : event.delta;
      if (collapseCumulativeDeltas && novel.length === 0) return [];
      // Input lives in the filter or delivered text. Only cumulative streams also need a raw cursor.
      const bytes = Buffer.byteLength(novel) * (collapseCumulativeDeltas ? 2 : 1);
      adjustRetainedBytes(bytes);
      state.textBytes += bytes;
      const delta = state.filter.feed(novel);
      state.delivered += delta;
      if (state.filter.matched) {
        state.seen = "";
        const deliveredBytes = Buffer.byteLength(state.delivered);
        adjustRetainedBytes(deliveredBytes - state.textBytes);
        state.textBytes = deliveredBytes;
      } else if (collapseCumulativeDeltas) {
        // Keep the newest full snapshot directly so its suffix cannot pin older snapshots.
        state.seen = snapshot ? event.delta : state.seen + novel;
      }
      // Only an unfinished line needs the frame again. Its text is already held by the filter.
      const template = state.filter.hasPendingText ? replaceSseDataPayload(block, JSON.stringify({ ...event, delta: "" })) : "";
      const templateBytes = Buffer.byteLength(template);
      adjustRetainedBytes(templateBytes - state.templateBytes);
      state.flushTemplate = template;
      state.templateBytes = templateBytes;
      if (!delta) return [];
      return [replaceSseDataPayload(block, JSON.stringify({ ...event, delta }))];
    }
    if (event.type === "response.output_text.done") {
      const state = states.get(key(event.output_index, event.content_index));
      if (!state) {
        if (typeof event.text !== "string") return [block];
        event.text = stripToolEnvelopeEcho(event.text);
        return [replaceSseDataPayload(block, JSON.stringify(event))];
      }
      const pending = flush(state);
      event.text = state.delivered;
      return [...pending, replaceSseDataPayload(block, JSON.stringify(event))];
    }
    if (event.type === "response.output_item.done" && record(event.item)) {
      const index = typeof event.output_index === "number" ? event.output_index : 0;
      const pending: string[] = [];
      if (Array.isArray(event.item.content)) {
        event.item.content.forEach((part: unknown, content: number) => {
          if (!record(part) || part.type !== "output_text" || typeof part.text !== "string") return;
          const state = states.get(key(index, content));
          if (state) { pending.push(...flush(state)); part.text = state.delivered; }
          else part.text = stripToolEnvelopeEcho(part.text);
        });
      }
      return [...pending, replaceSseDataPayload(block, JSON.stringify(event))];
    }
    if (event.type === "response.completed" && record(event.response)) {
      const pending = [...states.values()].flatMap(flush);
      outputText(event.response, (index, content, text) =>
        states.get(key(index, content))?.delivered ?? stripToolEnvelopeEcho(text));
      if (!errorCompletionSeen) onCompletedResponse?.(event.response);
      return [...pending, replaceSseDataPayload(block, JSON.stringify(event))];
    }
    return [block];
  };
  return Object.assign(rewrite, { dispose });
}
