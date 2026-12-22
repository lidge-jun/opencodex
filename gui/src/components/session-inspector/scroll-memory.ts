import type { CapturedTurn, PromptBlock } from "./api";

export interface ScrollSnapshot {
  scrollTop: number;
  anchorId: string | null;
  anchorOffsetTop: number;
}

export interface SavedSessionViewState extends ScrollSnapshot {
  selectedTurnId: string | null;
  followLatestTurn: boolean;
  collapsedBlocks: string[];
  updatedAt: number;
}

export type TurnSwitchScrollAction =
  | { kind: "preserve"; anchorId: string | null; anchorOffsetTop: number; scrollTop: number }
  | { kind: "jump-to-change"; blockId: string; blockIndex: number };

const VIEW_STATE_STORAGE_KEY = "ocx.sessionInspector.viewState.v1";
const RAIL_COLLAPSED_STORAGE_KEY = "ocx.sessionInspector.sessionsRailCollapsed.v1";
const MAX_SAVED_SESSIONS = 60;

const memoryStore = new Map<string, SavedSessionViewState>();
let hydratedFromStorage = false;

function hydrateIfNeeded(): void {
  if (hydratedFromStorage || typeof window === "undefined") return;
  hydratedFromStorage = true;
  try {
    const raw = window.localStorage.getItem(VIEW_STATE_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, SavedSessionViewState>;
    if (!parsed || typeof parsed !== "object") return;
    for (const [id, entry] of Object.entries(parsed)) {
      if (entry && typeof entry === "object" && typeof entry.scrollTop === "number") {
        memoryStore.set(id, {
          selectedTurnId: typeof entry.selectedTurnId === "string" ? entry.selectedTurnId : null,
          followLatestTurn: typeof entry.followLatestTurn === "boolean" ? entry.followLatestTurn : true,
          scrollTop: Number.isFinite(entry.scrollTop) ? Math.max(0, entry.scrollTop) : 0,
          anchorId: typeof entry.anchorId === "string" ? entry.anchorId : null,
          anchorOffsetTop: typeof entry.anchorOffsetTop === "number" && Number.isFinite(entry.anchorOffsetTop) ? entry.anchorOffsetTop : 0,
          collapsedBlocks: Array.isArray(entry.collapsedBlocks) ? entry.collapsedBlocks.filter((x): x is string => typeof x === "string") : [],
          updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : Date.now(),
        });
      }
    }
  } catch { /* ignore invalid localStorage */ }
}

function persistAll(): void {
  if (typeof window === "undefined") return;
  try {
    const entries = [...memoryStore.entries()]
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, MAX_SAVED_SESSIONS);
    memoryStore.clear();
    const obj: Record<string, SavedSessionViewState> = {};
    for (const [id, state] of entries) {
      memoryStore.set(id, state);
      obj[id] = state;
    }
    window.localStorage.setItem(VIEW_STATE_STORAGE_KEY, JSON.stringify(obj));
  } catch { /* ignore quota/private-mode errors */ }
}

export function loadSessionViewState(sessionId: string): SavedSessionViewState | null {
  hydrateIfNeeded();
  return memoryStore.get(sessionId) ?? null;
}

export function saveSessionViewState(sessionId: string, state: Omit<SavedSessionViewState, "updatedAt">): void {
  hydrateIfNeeded();
  memoryStore.set(sessionId, { ...state, updatedAt: Date.now() });
  persistAll();
}

export function deleteSessionViewState(sessionId: string): void {
  hydrateIfNeeded();
  if (memoryStore.delete(sessionId)) persistAll();
}

export function clearSessionViewStates(): void {
  memoryStore.clear();
  hydratedFromStorage = true;
  persistAll();
}

export function resetSessionViewMemoryForTests(): void {
  memoryStore.clear();
  hydratedFromStorage = false;
}

export function loadSessionsRailCollapsed(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(RAIL_COLLAPSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function saveSessionsRailCollapsed(collapsed: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(RAIL_COLLAPSED_STORAGE_KEY, collapsed ? "1" : "0");
  } catch { /* ignore */ }
}

/** Capture the user's current scroll position relative to the top visible anchor inside the prompt pane. */
export function captureScrollAnchor(container: HTMLElement | null): ScrollSnapshot {
  if (!container) return { scrollTop: 0, anchorId: null, anchorOffsetTop: 0 };
  const scrollTop = Math.max(0, container.scrollTop);
  const containerRect = container.getBoundingClientRect();
  const anchors = container.querySelectorAll<HTMLElement>("[data-si-anchor]");
  let chosen: HTMLElement | null = null;
  for (const el of anchors) {
    const rect = el.getBoundingClientRect();
    if (rect.bottom > containerRect.top + 8) {
      chosen = el;
      break;
    }
  }
  if (!chosen) return { scrollTop, anchorId: null, anchorOffsetTop: 0 };
  const rect = chosen.getBoundingClientRect();
  return {
    scrollTop,
    anchorId: chosen.dataset.siAnchor ?? null,
    anchorOffsetTop: Math.round(containerRect.top - rect.top),
  };
}

/** Map an anchor ID (`blk-4`, `blk-4-h-1`, `resp-0`, `si-response-section`) to its prompt block index. */
export function blockIndexFromAnchorId(anchorId: string | null, inputBlockCount: number): number | null {
  if (!anchorId) return null;
  const blk = /^blk-(\d+)(?:-|$)/.exec(anchorId);
  if (blk) return Number.parseInt(blk[1]!, 10);
  if (anchorId === "si-response-section" || anchorId.startsWith("resp-")) {
    return inputBlockCount;
  }
  return null;
}

function isSubstantialBlockChange(prev: PromptBlock, next: PromptBlock): boolean {
  if (prev.kind !== next.kind) return true;
  if (prev.contentHash === next.contentHash) return false;
  if (prev.kind === "tool-definitions") return true;

  const a = prev.text ?? "";
  const b = next.text ?? "";
  const maxLen = Math.max(a.length, b.length, 1);
  if (Math.abs(a.length - b.length) >= 24) return true;

  // Measure shared prefix + suffix to ignore tiny single-line timestamp/counter tweaks
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a.charCodeAt(prefix) === b.charCodeAt(prefix)) prefix++;
  let suffix = 0;
  while (
    suffix < minLen - prefix
    && a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)
  ) {
    suffix++;
  }
  const changedChars = maxLen - (prefix + suffix);
  return changedChars >= 24 || changedChars / maxLen >= 0.08;
}

/**
 * Decide whether switching from `prevTurn` to `nextTurn` should keep the current reading position
 * or jump upward to a significant context change that occurred before the user's scroll position.
 */
export function decideTurnSwitchScroll(
  prevTurn: CapturedTurn | null,
  nextTurn: CapturedTurn,
  snapshot: ScrollSnapshot,
): TurnSwitchScrollAction {
  const preserve: TurnSwitchScrollAction = {
    kind: "preserve",
    anchorId: snapshot.anchorId,
    anchorOffsetTop: snapshot.anchorOffsetTop,
    scrollTop: snapshot.scrollTop,
  };

  if (!prevTurn || nextTurn.blocks.length === 0) return preserve;

  const currentIdx = blockIndexFromAnchorId(snapshot.anchorId, prevTurn.blocks.length);
  if (currentIdx === null || currentIdx <= 0) {
    // User is at the very top of the document; nothing precedes their scroll position.
    return preserve;
  }

  // Scan blocks strictly before the current reading position (and detect compaction/truncation above it)
  const limit = Math.min(currentIdx, prevTurn.blocks.length);
  for (let i = 0; i < limit; i++) {
    const prevBlock = prevTurn.blocks[i]!;
    const nextBlock = nextTurn.blocks[i];
    if (!nextBlock) {
      // Prompt became shorter than the user's reading position (e.g. compaction/rewind)
      const targetIdx = Math.max(0, nextTurn.blocks.length - 1);
      return { kind: "jump-to-change", blockId: nextTurn.blocks[targetIdx]!.id, blockIndex: targetIdx };
    }
    if (isSubstantialBlockChange(prevBlock, nextBlock)) {
      return { kind: "jump-to-change", blockId: nextBlock.id, blockIndex: i };
    }
  }

  return preserve;
}

/** Apply a scroll action (`preserve` or `jump-to-change`) to the prompt container once DOM has updated. */
export function applyScrollAction(container: HTMLElement | null, action: TurnSwitchScrollAction): void {
  if (!container) return;

  const findAnchor = (id: string): HTMLElement | null => {
    try {
      return container.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
    } catch {
      return document.getElementById(id);
    }
  };

  if (action.kind === "jump-to-change") {
    const el = findAnchor(action.blockId);
    if (el) {
      const containerRect = container.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      container.scrollTop = Math.max(0, elRect.top - containerRect.top + container.scrollTop - 12);
    }
    return;
  }

  if (action.anchorId) {
    const el = findAnchor(action.anchorId);
    if (el) {
      const containerRect = container.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      const targetTop = elRect.top - containerRect.top + container.scrollTop + action.anchorOffsetTop;
      container.scrollTop = Math.max(0, targetTop);
      return;
    }
  }

  const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
  container.scrollTop = Math.min(Math.max(0, action.scrollTop), maxScroll);
}
