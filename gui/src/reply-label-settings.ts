import { useEffect, useRef } from "react";
import { isReplyLabelLocale, type ReplyLabelLocale } from "../../src/combos/reply-label";
import { isApiTargetCaptureCurrent, targetFetch, type ApiTargetCapture } from "./api";
import { useI18n, type Locale } from "./i18n/shared";
import { useRenderTargetCapture } from "./use-render-target-capture";

export type LabelState = { enabled: false; locale: ReplyLabelLocale | null } | { enabled: true; locale: ReplyLabelLocale };
type Change = { locale: ReplyLabelLocale; enabled?: boolean; expectedEnabled?: boolean };
type Listener = (hub: string, state: LabelState | null) => void;
const listeners = new Set<Listener>();
const pending = new Map<string, Promise<void>>();

/** Another hub can take over the same API base, so the base alone never names one. */
export const replyLabelHub = (target: ApiTargetCapture) => JSON.stringify([target.targetKey, target.apiBase]);

export function observeReplyLabels(listener: Listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// The sidebar picker and the switch share one queue per hub. An older
// response cannot overwrite a more recent choice or update a different hub.
// The target is captured when the user acts: once the dashboard moves to
// another hub, whatever is still queued sends nothing and reports nothing.
export function updateReplyLabels(target: ApiTargetCapture, change?: Change): Promise<void> {
  // A refused request must not take the place of a current one in the queue.
  if (!isApiTargetCaptureCurrent(target)) return Promise.resolve();
  const hub = replyLabelHub(target);
  const task = (pending.get(hub) ?? Promise.resolve()).then(async () => {
    let state: LabelState | null = null;
    try {
      const response = await targetFetch(target, target.apiBase + "/api/combo-reply-labels", {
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
    if (pending.get(hub) === task) {
      pending.delete(hub);
      if (isApiTargetCaptureCurrent(target)) for (const listener of listeners) listener(hub, state);
    }
  });
  pending.set(hub, task);
  return task;
}

/**
 * The dashboard language picker. Only a successful, explicit selection may change the hub
 * preference: initial English, asynchronous catalog loading and stale tabs must not write it.
 */
export function useReplyLabelLanguage(target: ApiTargetCapture, ready: boolean) {
  const { locale, setLocale } = useI18n();
  const choice = useRef<{ target: ApiTargetCapture; locale: Locale } | null>(null);
  useEffect(() => {
    const picked = choice.current;
    if (picked?.locale !== locale) return;
    choice.current = null;
    void updateReplyLabels(picked.target, { locale });
  }, [locale]);
  return (next: Locale) => {
    choice.current = null;
    if (ready) {
      if (next === locale) void updateReplyLabels(target, { locale });
      else choice.current = { target, locale: next };
    }
    setLocale(next);
  };
}

type HubState = { settled: boolean; targetError: unknown; connected: boolean; sessionReady: boolean };

/**
 * The sidebar picker's handler. Call it from App: the picker can close or move before
 * the catalog loads, and the pending choice must outlive it.
 */
export function useSidebarLanguage(apiBase: string, targetKey: string, hub: HubState) {
  const ready = hub.settled && !hub.targetError && (!hub.connected || hub.sessionReady);
  return useReplyLabelLanguage(useRenderTargetCapture(apiBase, targetKey), ready);
}
