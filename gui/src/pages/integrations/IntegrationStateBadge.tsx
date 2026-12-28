import { StatusPill, type StatusPillTone } from "../../components/shared/StatusPill";
import { useT, type TKey } from "../../i18n/shared";
import type { UnifiedIntegrationState } from "../../../../src/integrations/unified-state";
import type { IntegrationState } from "./integration-api";

/**
 * `unknown` remains a loading/read-failure visual only. Settled integration
 * responses use the shared six-state server contract below.
 */
export type VisualIntegrationState = "not-installed" | "unknown" | IntegrationState | UnifiedIntegrationState;

const LABEL_KEYS: Record<VisualIntegrationState, TKey> = {
  "not-installed": "integrations.state.notInstalled",
  unknown: "integrations.state.unknown",
  off: "integrations.state.off",
  on: "integrations.state.on",
  modified: "integrations.state.modified",
  conflict: "integrations.state.conflict",
  recovering: "integrations.state.recovering",
  unavailable: "integrations.state.unavailable",
  absent: "integrations.state.absent",
  current: "integrations.state.current",
  stale: "integrations.state.stale",
  unsafe: "integrations.state.unsafe",
};

const TONES: Record<VisualIntegrationState, StatusPillTone> = {
  "not-installed": "muted",
  unknown: "muted",
  off: "muted",
  on: "ok",
  modified: "warn",
  conflict: "err",
  recovering: "warn",
  unavailable: "err-outline",
  absent: "muted",
  current: "ok",
  stale: "warn",
  unsafe: "err-outline",
};

export default function IntegrationStateBadge({
  state,
  installed,
  id,
  onActivate,
  activateLabel,
  clientLabel,
  busy,
}: {
  state: VisualIntegrationState;
  installed: boolean;
  id?: string;
  /**
   * Turns the pill into a button. Only a caller that has a safe action for this exact
   * state passes it (the overview offers a one-click re-apply for "Update needed").
   */
  onActivate?: () => void;
  /** Tooltip naming what the click does; the visible text stays the state itself. */
  activateLabel?: string;
  /** Client display name for disambiguating interactive pills across overview cards. */
  clientLabel?: string;
  busy?: boolean;
}) {
  const t = useT();
  // Settled server states are authoritative, including `unavailable` for a
  // missing client. Older callers can still pass the legacy safety state while
  // a response is being upgraded, so retain its established visual fallback.
  const visual: VisualIntegrationState = state === "unavailable" && !installed
    ? "not-installed"
    : state === "absent" || state === "current" || state === "stale" || state === "conflict" || state === "unsafe"
    ? installed ? state : "not-installed"
    : state;
  const text = t(LABEL_KEYS[visual]);
  const ariaLabel = onActivate && (activateLabel || clientLabel)
    ? [clientLabel, text, activateLabel].filter(Boolean).join(" — ")
    : undefined;

  return (
    <StatusPill
      surface="legacy"
      tone={TONES[visual]}
      id={id}
      dataState={visual}
      onActivate={onActivate}
      title={onActivate ? activateLabel : undefined}
      ariaLabel={ariaLabel}
      busy={busy}
    >
      {text}
    </StatusPill>
  );
}
