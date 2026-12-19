/**
 * Use policy for the Mistral Vibe ACP provider: local, interactive, user-directed turns only.
 *
 * The signals are the Codex labels the Antigravity ACP policy already reads (a subagent or spawned
 * thread, Codex's memory pipeline or automatic compaction, a combo member or a combo's decision
 * call, a route chosen by subagent fallback, a caller the listener classified as remote); this
 * module reuses that detection and answers with Vibe's own codes and wording. The pipeline adds one
 * signal of its own: a route a routing profile selected, which is automated routing too.
 */
import { AGY_ACP_LOCAL_ONLY, localInteractiveAcpRefusal, type AgyAcpPolicySignals } from "../agy-acp/policy";

export const VIBE_ACP_INTERACTIVE_ONLY = "vibe_acp_interactive_only";
export const VIBE_ACP_LOCAL_ONLY = "vibe_acp_local_only";

const INTERACTIVE_MESSAGE = "OpenCodex reserves the Mistral Vibe (ACP) provider for interactive, user-directed turns. It refuses subagent, memory, automatic compaction, and combo or fallback requests. Use the Mistral API provider for automated requests.";
const LOCAL_MESSAGE = "The Mistral Vibe (ACP) provider requires a local connection to the proxy host. Hub links and connections classified as remote are refused.";

export interface VibeAcpPolicyRefusal {
  status: 403;
  errorType: "permission_error";
  code: typeof VIBE_ACP_INTERACTIVE_ONLY | typeof VIBE_ACP_LOCAL_ONLY;
  message: string;
}

export interface VibeAcpPolicySignals extends AgyAcpPolicySignals {
  /** A routing profile selected this route, initially or as a fallback candidate. */
  policyRoute?: boolean;
}

export function vibeAcpPolicyRefusal(signals: VibeAcpPolicySignals): VibeAcpPolicyRefusal | undefined {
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
