export const HUB_IMPORT_HANDOFF_EVENT = "opencodex:hub-import";

declare global {
  interface Window {
    __OPENCODEX_PENDING_HUB_IMPORT__?: string;
  }
}

export function consumePendingHubImport(win: Window = window): string | null {
  const raw = win.__OPENCODEX_PENDING_HUB_IMPORT__;
  if (typeof raw !== "string") return null;
  delete win.__OPENCODEX_PENDING_HUB_IMPORT__;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function subscribeHubImportHandoff(
  onLink: (link: string) => void,
  win: Window = window,
): () => void {
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<{ link?: unknown } | string | null>).detail;
    const raw = typeof detail === "string" ? detail : detail && typeof detail.link === "string" ? detail.link : null;
    if (!raw) return;
    const trimmed = raw.trim();
    if (trimmed.length > 0) onLink(trimmed);
  };
  win.addEventListener(HUB_IMPORT_HANDOFF_EVENT, handler);
  return () => win.removeEventListener(HUB_IMPORT_HANDOFF_EVENT, handler);
}
