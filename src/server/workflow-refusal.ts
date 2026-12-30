import { carryProxyError, isProxyError, markProxyError } from "../lib/client-error-body";
import { sharedPoolContinuityDenial } from "../lib/spend-reservation-ledger";
import { markLocalRefusalNonReplayable } from "../lib/upstream-retry";
/** The one place that knows how this proxy refuses a turn on its own workflow budget. */
import { formatErrorResponse } from "../bridge";
import {
  addFinalRequestLog,
  markLocalRequestLogRefusal,
  type RequestLogContext,
} from "./request-log";
import {
  WORKFLOW_LOCAL_REFUSAL_HEADER,
  admitWorkflowTurn,
  workflowSendCeilingReached,
  workflowDenialSummary,
  recordWorkflowRefusalEvent,
  type WorkflowDenial,
  type WorkflowDecision,
  type WorkflowLane,
  type WorkflowSpendDenialDetail,
} from "../lib/workflow-budget";
import { currentWorkflowBudgetPolicy } from "../lib/workflow-budget-config";
import { SEND_BUDGET_EXHAUSTED_CODE } from "../lib/errors";

/** What a caller needs to hand over for the refusal to become a row on `/api/logs`. */
export interface WorkflowRefusalLog {
  readonly requestId: string;
  readonly start: number;
  readonly logCtx: RequestLogContext;
  /** Receiving HTTP route's notification after this refusal's final-log call. */
  readonly onLogged?: () => void;
}

export function workflowRefusalResponse(
  reason: WorkflowDenial,
  logCtx?: RequestLogContext,
  refusalLog?: WorkflowRefusalLog,
  rootId?: string,
  spend?: WorkflowSpendDenialDetail,
): Response {
  // The denial detail, when the caller has it, is what turns "a token ceiling refused this"
  // into "the account ceiling of 100,000 is spent". It reaches the message, the event ring and
  // the log row through this one function, so the three cannot drift into saying different
  // things about the same refusal -- which is what put this module here in the first place.
  const summary = workflowDenialSummary(reason, spend);
  // Only a caller that decided the refusal ITSELF passes a root id. admitWorkflowTurn already
  // records its own denials, so passing one there would double-count them.
  if (rootId) recordWorkflowRefusalEvent(rootId, reason, Date.now(), spend);
  const recordOn = logCtx ?? refusalLog?.logCtx;
  const sentPreviously = (recordOn?.activeAttempt?.sendCount ?? 0) > 0
    || recordOn?.attempts?.some(attempt => attempt.sendCount > 0) === true;
  const message = sentPreviously ? summary.message
    .replace("refused the request locally", "refused an additional send locally")
    .replace("no provider was contacted", "no additional provider request was sent")
    .replace("No provider was contacted", "No additional provider request was sent") : summary.message;
  if (recordOn) {
    markLocalRequestLogRefusal(recordOn, summary.code);
    // A locally assigned code wins in addFinalRequestLog, so this is what names the ceiling in
    // the logs column rather than the generic rate-limit classification a 429 would get.
    recordOn.errorCode = summary.code;
  }
  if (refusalLog) {
    addFinalRequestLog(refusalLog.requestId, refusalLog.start, refusalLog.logCtx, 429, {
      closeReason: "terminal",
    });
    refusalLog.onLogged?.();
  }
  const refusal = formatErrorResponse(
    429,
    reason === "workflow-sends-exhausted" ? "workflow_budget_exhausted" : "queue_capacity_exceeded",
    message,
  );
  refusal.headers.set(WORKFLOW_LOCAL_REFUSAL_HEADER, summary.code);
  // Without this a browser dashboard cannot read the header at all: the data plane never sets
  // Access-Control-Expose-Headers, so a cross-origin reader sees only the CORS-safelisted ones.
  refusal.headers.set("Access-Control-Expose-Headers", WORKFLOW_LOCAL_REFUSAL_HEADER);
  // No Combo target has an allowance after a root send denial; do not classify it as quota.
  if (reason === "workflow-sends-exhausted") markLocalRefusalNonReplayable(refusal);
  return markProxyError(refusal, reason === "workflow-spend-exhausted" && spend && Object.hasOwn({ root: 1, identity: 1, pool: 1 }, spend.scope) ? (spend.includesUnboundPoolHistory ? "workflow_unbound" : "workflow") : undefined);
}

/** Preserve only a locally constructed workflow refusal across response projections. */
export function carryWorkflowRefusal(source: Response, target: Response): Response {
  const code = isProxyError(source) ? source.headers.get(WORKFLOW_LOCAL_REFUSAL_HEADER) : null;
  if (!code) return target;
  target.headers.set(WORKFLOW_LOCAL_REFUSAL_HEADER, code);
  const exposed = target.headers.get("Access-Control-Expose-Headers");
  if (!exposed?.split(",").some(name => name.trim().toLowerCase() === WORKFLOW_LOCAL_REFUSAL_HEADER)) {
    target.headers.set("Access-Control-Expose-Headers", exposed ? `${exposed}, ${WORKFLOW_LOCAL_REFUSAL_HEADER}` : WORKFLOW_LOCAL_REFUSAL_HEADER);
  }
  return carryProxyError(source, target);
}

/** Distinguish an exhausted live root from the request's independent send allowance. */
export function workflowSendCeilingRefusalResponse(
  logCtx: RequestLogContext,
  rootId?: string,
  recordedOn: Pick<RequestLogContext, "localTerminalReason"> = logCtx,
): Response | undefined {
  if (!workflowSendCeilingReached(rootId, currentWorkflowBudgetPolicy())) return undefined;
  // Observer-backed admission already records its denial; legacy budgets need the event here.
  return workflowRefusalResponse("workflow-sends-exhausted", logCtx, undefined,
    recordedOn.localTerminalReason === "workflow_sends_exhausted" ? undefined : rootId);
}

export function unboundPoolSpendRefusalMessage(
  logCtx: Pick<RequestLogContext, "spendRefusalDetail">,
): string | undefined {
  const detail = logCtx.spendRefusalDetail;
  if (!detail?.includesUnboundPoolHistory) return undefined;
  return workflowDenialSummary("workflow-spend-exhausted", detail).message;
}

/** HTTP form for pre-commit send-budget catches; the tracker already recorded the event. */
export function unboundPoolSpendRefusalResponse(logCtx: RequestLogContext): Response | undefined {
  const detail = logCtx.spendRefusalDetail;
  if (!detail?.includesUnboundPoolHistory) return undefined;
  return workflowRefusalResponse("workflow-spend-exhausted", logCtx, undefined, undefined, detail);
}

/** Preserve affinity when the proxy, rather than the serving credential, refuses a send. */
export function adapterSendBudgetRefusal(logCtx: RequestLogContext, rootId: string | undefined, message: string): Response {
  logCtx.terminalSource = "synthetic";
  return unboundPoolSpendRefusalResponse(logCtx) ?? workflowSendCeilingRefusalResponse(logCtx, rootId)
    ?? markProxyError(formatErrorResponse(429, SEND_BUDGET_EXHAUSTED_CODE, message));
}

export function poolContinuityRefusalReason(): WorkflowDenial | undefined {
  const denial = sharedPoolContinuityDenial();
  if (!denial) return undefined;
  return denial.reason === "pool-history-unresolved" ? "workflow-pool-history-unresolved" : "workflow-spend-undurable";
}

export function admitHttpWorkflowTurn(headers: Headers): WorkflowDecision | undefined {
  const rootId = headers.get("x-codex-parent-thread-id")?.trim() || undefined;
  const continuityRefusal = poolContinuityRefusalReason();
  if (continuityRefusal) {
    recordWorkflowRefusalEvent(rootId, continuityRefusal);
    return { admitted: false, reason: continuityRefusal, rootId: rootId ?? "" };
  }
  const threadId = headers.get("thread-id")?.trim() || undefined;
  const lane: WorkflowLane = rootId !== undefined && threadId !== undefined && threadId !== rootId
    ? "worker"
    : "interactive";
  return admitWorkflowTurn(rootId, lane, currentWorkflowBudgetPolicy(), threadId);
}

/** The refusal for a decision {@link admitHttpWorkflowTurn} declined. */
export function workflowDecisionRefusalResponse(
  decision: Extract<WorkflowDecision, { admitted: false }>,
  logCtx?: RequestLogContext,
  refusalLog?: WorkflowRefusalLog,
): Response {
  const spend = decision.spendScope !== undefined && decision.spendLimit !== undefined
    ? {
      scope: decision.spendScope,
      limit: decision.spendLimit,
      ...(decision.spendProjected !== undefined ? { projected: decision.spendProjected } : {}),
      ...(decision.spendIncludesUnboundPoolHistory ? { includesUnboundPoolHistory: true } : {}),
    }
    : undefined;
  return workflowRefusalResponse(decision.reason, logCtx, refusalLog, undefined, spend);
}
