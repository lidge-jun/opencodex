import { StatusPill, type StatusPillTone } from "../../components/shared/StatusPill";
import { useT, type TKey } from "../../i18n/shared";
import type { IntegrationState } from "./integration-api";

/**
 * `unknown` is not a server state: it is what the overview renders while a
 * source has not settled or its request failed. Without it an in-flight or
 * broken read paints as "not applied", which is the one thing the badge must
 * never claim on someone else's behalf.
 */
export type VisualIntegrationState = "not-installed" | "unknown" | IntegrationState;

const LABEL_KEYS: Record<VisualIntegrationState, TKey> = {
  "not-installed": "integrations.state.notInstalled",
  unknown: "integrations.state.unknown",
  absent: "integrations.state.absent",
  current: "integrations.state.current",
  stale: "integrations.state.stale",
  conflict: "integrations.state.conflict",
  unsafe: "integrations.state.unsafe",
};

const TONES: Record<VisualIntegrationState, StatusPillTone> = {
  "not-installed": "muted",
  unknown: "muted",
  absent: "muted",
  current: "ok",
  stale: "warn",
  conflict: "err",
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
  state: IntegrationState | VisualIntegrationState;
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
  // A caller that already resolved the visual state passes it through; the
  // file-client pages still hand over the raw server state plus `installed`.
  const visual: VisualIntegrationState = state === "unknown" || state === "not-installed"
    ? state
    : installed ? state : "not-installed";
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
