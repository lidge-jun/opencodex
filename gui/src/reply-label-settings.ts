import { isReplyLabelLocale, type ReplyLabelLocale } from "../../src/combos/reply-label";

export type LabelState = { enabled: false; locale: ReplyLabelLocale | null } | { enabled: true; locale: ReplyLabelLocale };
type Change = { locale: ReplyLabelLocale; enabled?: boolean; expectedEnabled?: boolean };
type Listener = (base: string, state: LabelState | null) => void;
const listeners = new Set<Listener>();
const pending = new Map<string, Promise<void>>();

export function observeReplyLabels(listener: Listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// The sidebar picker and the switch share one queue per target. An older
// response cannot overwrite a more recent choice or update a different hub.
export function updateReplyLabels(base: string, change?: Change): Promise<void> {
  const task = (pending.get(base) ?? Promise.resolve()).then(async () => {
    let state: LabelState | null = null;
    try {
      const response = await fetch(base + "/api/combo-reply-labels", {
        cache: "no-store",
        signal: AbortSignal.timeout(10000),
        ...(change && {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(change),
        }),
      });
      // A stale toggle returns the new authoritative state. Never replay it.
      if (response.ok || response.status === 409) {
        const body = await response.json();
        if (typeof body?.enabled === "boolean"
          && (isReplyLabelLocale(body.locale) || (!body.enabled && body.locale === null))) state = body;
      }
    } catch { /* Reconcile on the next explicit read. */ }
    if (pending.get(base) === task) {
      pending.delete(base);
      for (const listener of listeners) listener(base, state);
    }
  });
  pending.set(base, task);
  return task;
}
