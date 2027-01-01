import type { OcxConfig } from "../types";
import type { RequestLogContext } from "./request-log";

export type TitleCandidate = { threadId: string; turnId: string; excerpt: string };
type Listener = (candidate: TitleCandidate) => void;
export const titleListeners = new WeakMap<OcxConfig, Listener>();
const attempts = new WeakMap<RequestLogContext, { listener: Listener; candidate: TitleCandidate }>();
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

export function observeTitleAttempt(config: OcxConfig, ctx: RequestLogContext, body: unknown,
  metadata: Record<string, unknown> | null | undefined, headers: Headers) {
  const listener = titleListeners.get(config);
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

export function finishTitleAttempt(ctx: RequestLogContext, status: number) {
  const pending = attempts.get(ctx);
  if (!pending) return;
  attempts.delete(ctx);
  if (status === 200) pending.listener(pending.candidate);
}
