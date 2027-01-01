import { isDeepStrictEqual } from "node:util";
import type { OcxConfig } from "../types";
import type { RequestLogContext } from "./request-log";

export type TitleCandidate = { threadId: string; turnId: string; excerpt: string };
type Listener = (candidate: TitleCandidate) => void;
export const titleListeners = new WeakMap<OcxConfig, Listener>();
const attempts = new WeakMap<RequestLogContext, { listener: Listener; candidate: TitleCandidate }>();
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

function matchingDesktopMetadata(body: unknown, headers: Headers) {
  const raw = headers.get("x-codex-turn-metadata");
  const frame = (body as { client_metadata?: Record<string, unknown> })?.client_metadata?.["x-codex-turn-metadata"];
  if (!raw || typeof frame !== "string") return null;
  try {
    const a = JSON.parse(raw), b = JSON.parse(frame);
    if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) || Array.isArray(b)) return null;
    // Desktop attaches per-send tracing fields after copying the turn identity.
    for (const key of ["sampling_request_id", "predecessor_response_ids"]) {
      delete a[key];
      delete b[key];
    }
    return isDeepStrictEqual(a, b) ? a as Record<string, unknown> : null;
  } catch { return null; }
}

export function observeTitleAttempt(config: OcxConfig, ctx: RequestLogContext, body: unknown,
  metadata: Record<string, unknown> | null | undefined, headers: Headers) {
  const listener = titleListeners.get(config);
  if (listener && ctx.client === "codex_desktop" && metadata === null) metadata = matchingDesktopMetadata(body, headers);
  if (!listener || ctx.client !== "codex_desktop" || metadata?.request_kind !== "turn"
    || (metadata.thread_source !== undefined && metadata.thread_source !== "user")
    || metadata.parent_thread_id || metadata.subagent_kind || headers.has("x-openai-subagent")
    || headers.has("x-codex-parent-thread-id")) return;
  const { thread_id: threadId, turn_id: turnId } = metadata;
  if (typeof threadId !== "string" || !uuid.test(threadId) || typeof turnId !== "string" || !uuid.test(turnId)
    || (headers.has("thread-id") && headers.get("thread-id") !== threadId)) return;
  const input = (body as { input?: unknown })?.input;
  if (!Array.isArray(input) || input.some(item => item?.role === "assistant")) return;
  const last = input.at(-1);
  const text = last?.content?.[0];
  if (last?.role !== "user" || text?.type !== "input_text" || typeof text.text !== "string") return;
  const excerpt = text.text.trim().slice(0, 160);
  if (excerpt) attempts.set(ctx, { listener, candidate: { threadId, turnId, excerpt } });
}

export function finishTitleAttempt(ctx: RequestLogContext, status: number, terminal?: RequestLogContext["observedTerminalStatus"]) {
  const pending = attempts.get(ctx);
  if (!pending) return;
  attempts.delete(ctx);
  if (status !== 200 || (terminal && terminal !== "completed")
    || (ctx.observedTerminalStatus && ctx.observedTerminalStatus !== "completed")) return;
  pending.listener(pending.candidate);
}
