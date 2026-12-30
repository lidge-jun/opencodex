import type { OcxParsedRequest } from "../../types";
import { acpMaxParkMs } from "../acp-core/parked-turn";

/** AGY cancels the prompt before handoff. Bound the retained child, not the resumable session. */
export function agyLiveTimeout(toolWait: boolean, raw = process.env.OPENCODEX_AGY_TOOL_WAIT_MS): number {
  if (!toolWait) return 15 * 60 * 1000;
  const limit = acpMaxParkMs();
  return raw && /^[1-9]\d*$/.test(raw) && Number(raw) <= limit ? Number(raw) : limit;
}

/** Clients replay cumulative history. An incomplete batch must leave the session claimable. */
export function toolContinuation(parsed: OcxParsedRequest, ids: readonly string[]): OcxParsedRequest | undefined {
  const { messages } = parsed.context;
  const at = messages.findLastIndex(m => m.role === "assistant");
  const assistant = messages[at];
  if (assistant?.role !== "assistant" || typeof assistant.content === "string") return;
  const expected = new Set(ids);
  const calls = assistant.content.flatMap(p => p.type === "toolCall" ? [p.id] : []);
  if (calls.length !== ids.length || new Set(calls).size !== ids.length || calls.some(id => !expected.has(id))) return;
  const unique = messages.slice(0, at + 1);
  const seen = new Map<string, string>();
  for (const message of messages.slice(at + 1)) {
    if (message.role === "toolResult") {
      const id = message.toolCallId;
      if (!expected.has(id)) return;
      const value = JSON.stringify([message.isError, message.content]);
      if (seen.has(id)) {
        if (seen.get(id) !== value) return;
        continue;
      }
      seen.set(id, value);
    }
    unique.push(message);
  }
  if (seen.size !== expected.size) return;
  return { ...parsed, context: { ...parsed.context, messages: unique } };
}
