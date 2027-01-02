import type { StatusPillTone } from "../../../components/shared/StatusPill";
import type { HubItemKind, HubReconcileAction, HubTargetState } from "../../../hub-api";

export const HUB_TARGET_STATE_ORDER: readonly HubTargetState[] = [
  "applied",
  "absent",
  "drifted",
  "foreign",
  "shadowed",
  "recovering",
  "unsupported",
];

export const HUB_TARGET_STATE_TONE: Record<HubTargetState, StatusPillTone> = {
  absent: "muted",
  applied: "ok",
  drifted: "warn",
  foreign: "err",
  shadowed: "warn",
  recovering: "info",
  unsupported: "err-outline",
};

export const HUB_RECONCILE_ACTION_TONE: Record<HubReconcileAction, StatusPillTone> = {
  create: "ok",
  update: "info",
  remove: "warn",
  recover: "warn",
  preserve: "warn",
  blocked: "err",
  noop: "muted",
};

export const HUB_KINDS: readonly HubItemKind[] = ["mcp", "skill", "prompt"];

export function isHubItemKind(value: string): value is HubItemKind {
  return value === "mcp" || value === "skill" || value === "prompt";
}

export function planRequiresAttention(action: HubReconcileAction, state: HubTargetState): boolean {
  return action === "preserve"
    || action === "blocked"
    || action === "recover"
    || state === "foreign"
    || state === "drifted"
    || state === "shadowed"
    || state === "recovering";
}

export function planHasExecutableChange(actions: readonly HubReconcileAction[]): boolean {
  return actions.some(action => action === "create" || action === "update" || action === "remove");
}

export function formatDiffValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function focusableElementsIn(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  const selector = [
    "button:not([disabled])",
    "a[href]",
    "input:not([disabled])",
    "textarea:not([disabled])",
    "select:not([disabled])",
    '[tabindex]:not([tabindex="-1"])',
  ].join(",");
  return [...container.querySelectorAll<HTMLElement>(selector)].filter(
    el => !el.hasAttribute("hidden") && el.tabIndex >= 0,
  );
}

export function trapDialogTabKey(event: { key: string; shiftKey: boolean; preventDefault: () => void }, container: HTMLElement | null): void {
  if (event.key !== "Tab") return;
  const focusables = focusableElementsIn(container);
  if (focusables.length === 0) {
    event.preventDefault();
    return;
  }
  const first = focusables[0]!;
  const last = focusables[focusables.length - 1]!;
  const active = document.activeElement as HTMLElement | null;
  if (event.shiftKey) {
    if (!active || active === first || !container?.contains(active)) {
      event.preventDefault();
      last.focus();
    }
    return;
  }
  if (!active || active === last || !container?.contains(active)) {
    event.preventDefault();
    first.focus();
  }
}
