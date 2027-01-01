import type { OcxConfig } from "../types";
import type { RequestLogContext } from "./request-log";

export interface TitleAttempt {
  desktop: boolean;
  model: string;
  source?: unknown;
  parent?: string;
}

type Listener = (status: number, attempt: TitleAttempt) => void;
export const titleListeners = new WeakMap<OcxConfig, Listener>();
const attempts = new WeakMap<RequestLogContext, { listener: Listener; attempt: TitleAttempt }>();

// Keep transient identifiers out of the usage ledger and never record prompt content.
export function observeTitleAttempt(config: OcxConfig, ctx: RequestLogContext, model: string,
  metadata: Record<string, unknown> | null | undefined, headers: Headers) {
  const listener = titleListeners.get(config);
  if (!listener || attempts.has(ctx) || metadata === null) return;
  const header = headers.get("x-codex-parent-thread-id");
  const parent = metadata?.parent_thread_id ?? header ?? undefined;
  if (parent !== undefined && (typeof parent !== "string" || (header && header !== parent))) return;
  attempts.set(ctx, { listener, attempt: { desktop: ctx.client === "codex_desktop", model, source: metadata?.thread_source, parent } });
}

export function finishTitleAttempt(ctx: RequestLogContext, status: number) {
  const pending = attempts.get(ctx);
  if (!pending) return;
  attempts.delete(ctx);
  pending.listener(status, pending.attempt);
}
