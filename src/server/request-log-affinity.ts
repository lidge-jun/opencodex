import type { CodexAuthContext } from "../codex/auth-context";
import type { RequestLogContext } from "./request-log";

export function noteCodexSelectionAffinity(logCtx: RequestLogContext, authCtx: CodexAuthContext): void {
  const decision = authCtx.affinityDecision;
  if (!decision) return;
  logCtx.affinity = decision.move;
  logCtx.affinityReason = decision.reason;
}
