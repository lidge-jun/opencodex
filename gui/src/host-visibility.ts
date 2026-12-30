// Combines document.visibilityState with desktop host-visibility events (Windows WebView2 stays "visible" while hidden in tray).

declare global {
  interface Window {
    __OPENCODEX_HOST_VISIBLE__?: boolean;
  }
}

/** True when the dashboard is hidden — by the browser tab or by the desktop host. */
export function hostDocumentHidden(): boolean {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return true;
  return typeof window !== "undefined" && window.__OPENCODEX_HOST_VISIBLE__ === false;
}

/** Mirror the combined hidden predicate onto `<html>` so CSS freezes animations while hidden (#9596). */
function syncHostVisibilityAttribute(): boolean {
  const hidden = hostDocumentHidden();
  if (typeof document !== "undefined") {
    document.documentElement?.toggleAttribute("data-host-hidden", hidden);
  }
  return hidden;
}

export function installHostVisibilityAttribute(): () => void {
  syncHostVisibilityAttribute();
  const unsubscribe = onHostVisibilityChange(() => {
    syncHostVisibilityAttribute();
  });
  return () => {
    unsubscribe();
    if (typeof document !== "undefined") {
      document.documentElement?.removeAttribute("data-host-hidden");
    }
  };
}

export function onHostVisibilityChange(callback: () => void): () => void {
  let last = hostDocumentHidden();

  const notify = () => {
    const next = hostDocumentHidden();
    if (next === last) return;
    last = next;
    callback();
  };

  const onHostEvent = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail;
    // The flag must land before the reading below, or the event would evaluate against
    // the previous state and the transition would be deduped away.
    if (typeof window !== "undefined" && typeof detail === "boolean") {
      window.__OPENCODEX_HOST_VISIBLE__ = detail;
    }
    notify();
  };

  if (typeof document !== "undefined") document.addEventListener("visibilitychange", notify);
  if (typeof window !== "undefined") window.addEventListener("opencodex:host-visibility", onHostEvent);

  return () => {
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", notify);
    if (typeof window !== "undefined") window.removeEventListener("opencodex:host-visibility", onHostEvent);
  };
}
