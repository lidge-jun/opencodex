import { StatusPill } from "../../../components/shared/StatusPill";
import type { HubReconcileAction, HubTargetState } from "../../../hub-api";
import { useT, type TKey } from "../../../i18n/translation-context";
import { HUB_RECONCILE_ACTION_TONE, HUB_TARGET_STATE_TONE } from "./hub-target-state";

const STATE_LABEL_KEYS: Record<HubTargetState, TKey> = {
  absent: "clientHubPlan.stateAbsent",
  applied: "clientHubPlan.stateApplied",
  drifted: "clientHubPlan.stateDrifted",
  foreign: "clientHubPlan.stateForeign",
  shadowed: "clientHubPlan.stateShadowed",
  recovering: "clientHubPlan.stateRecovering",
  unsupported: "clientHubPlan.stateUnsupported",
};

const STATE_DESC_KEYS: Record<HubTargetState, TKey> = {
  absent: "clientHubPlan.stateDescAbsent",
  applied: "clientHubPlan.stateDescApplied",
  drifted: "clientHubPlan.stateDescDrifted",
  foreign: "clientHubPlan.stateDescForeign",
  shadowed: "clientHubPlan.stateDescShadowed",
  recovering: "clientHubPlan.stateDescRecovering",
  unsupported: "clientHubPlan.stateDescUnsupported",
};

const ACTION_LABEL_KEYS: Record<HubReconcileAction, TKey> = {
  create: "clientHubPlan.actionCreate",
  update: "clientHubPlan.actionUpdate",
  remove: "clientHubPlan.actionRemove",
  recover: "clientHubPlan.actionRecover",
  preserve: "clientHubPlan.actionPreserve",
  blocked: "clientHubPlan.actionBlocked",
  noop: "clientHubPlan.actionNoop",
};

export function HubTargetStateBadge({ state }: { readonly state: HubTargetState }) {
  const t = useT();
  return (
    <StatusPill
      surface="v2"
      tone={HUB_TARGET_STATE_TONE[state]}
      dataAttrs={{ "data-hub-target-state": state }}
      title={t(STATE_DESC_KEYS[state])}
    >
      {t(STATE_LABEL_KEYS[state])}
    </StatusPill>
  );
}

export function HubPlanActionBadge({ action }: { readonly action: HubReconcileAction }) {
  const t = useT();
  return (
    <StatusPill
      surface="v2"
      tone={HUB_RECONCILE_ACTION_TONE[action]}
      dataAttrs={{ "data-hub-plan-action": action }}
    >
      {t(ACTION_LABEL_KEYS[action])}
    </StatusPill>
  );
}
