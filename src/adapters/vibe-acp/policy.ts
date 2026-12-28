/**
 * Use policy for the Mistral Vibe (ACP) provider — D7 Default-Open Delegation + Opt-Out.
 *
 * By default, Vibe (ACP) allows local, subagent, combo, Hub, Child, and routed turns while
 * keeping local built-in tool/shell lockdown enforced inside every ACP session.
 *
 * Opt-out restriction is controlled by the 3-state env `OCX_VIBE_ACP_DELEGATION` and persisted
 * `restrictToLocalInteractive` setting:
 * - `OCX_VIBE_ACP_DELEGATION=0` -> restrict to local interactive turns only (overrides config).
 * - `OCX_VIBE_ACP_DELEGATION=1` -> allow delegation (overrides config).
 * - unset -> defer to persisted `restrictToLocalInteractive` (default `false` = open).
 */
import { AGY_ACP_LOCAL_ONLY, localInteractiveAcpRefusal, type AgyAcpPolicySignals } from "../agy-acp/policy";
import { resolveVibeAcpDelegation } from "./settings";

export const VIBE_ACP_INTERACTIVE_ONLY = "vibe_acp_interactive_only";
export const VIBE_ACP_LOCAL_ONLY = "vibe_acp_local_only";

const INTERACTIVE_MESSAGE = "OpenCodex is configured to restrict the Mistral Vibe (ACP) provider to interactive, user-directed turns. Disable restrictToLocalInteractive or unset OCX_VIBE_ACP_DELEGATION=0 to allow delegated turns, or use the Mistral API provider.";
const LOCAL_MESSAGE = "OpenCodex is configured to restrict the Mistral Vibe (ACP) provider to local connections on the proxy host. Disable restrictToLocalInteractive or unset OCX_VIBE_ACP_DELEGATION=0 to allow remote/Hub turns.";

export interface VibeAcpPolicyRefusal {
  status: 403;
  errorType: "permission_error";
  code: typeof VIBE_ACP_INTERACTIVE_ONLY | typeof VIBE_ACP_LOCAL_ONLY;
  message: string;
}

export interface VibeAcpPolicySignals extends AgyAcpPolicySignals {
  /** A routing profile selected this route, initially or as a fallback candidate. */
  policyRoute?: boolean;
  /** Explicit test/caller override for `restrictToLocalInteractive` when env is unset. */
  restrictToLocalInteractive?: boolean;
  /** Explicit environment override for 3-state `OCX_VIBE_ACP_DELEGATION` resolution. */
  env?: NodeJS.ProcessEnv;
  /** Explicit config directory override for persisted Vibe settings lookup. */
  configDir?: string;
}

export function vibeAcpPolicyRefusal(signals: VibeAcpPolicySignals): VibeAcpPolicyRefusal | undefined {
  const delegation = resolveVibeAcpDelegation({
    env: signals.env,
    configDir: signals.configDir,
    restrictToLocalInteractive: signals.restrictToLocalInteractive,
  });
  if (!delegation.restricted) return undefined;

  const refusal = localInteractiveAcpRefusal(signals);
  if (!refusal) {
    return signals.policyRoute
      ? { status: 403, errorType: "permission_error", code: VIBE_ACP_INTERACTIVE_ONLY, message: INTERACTIVE_MESSAGE }
      : undefined;
  }
  return refusal.code === AGY_ACP_LOCAL_ONLY
    ? { status: 403, errorType: "permission_error", code: VIBE_ACP_LOCAL_ONLY, message: LOCAL_MESSAGE }
    : { status: 403, errorType: "permission_error", code: VIBE_ACP_INTERACTIVE_ONLY, message: INTERACTIVE_MESSAGE };
}
