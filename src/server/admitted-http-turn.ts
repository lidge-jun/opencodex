import type { AdmissionLease } from "../lib/admission";
import { normalizeMessagesProxyRefusal } from "../lib/messages-error-body";
import { withCors, type RequestPolicyView } from "./auth-cors";
import { requestContainerCapacityResponse, runAdmittedBodyWork } from "./inbound-body-admission";
import { bindRequestContainerOwner, RequestContainerCapacityError } from "./request-container-budget";
import { tryAdmitTurn, type ActiveTurnLease } from "./lifecycle";
import { addFinalRequestLog } from "./request-log";
import { handledRequestBytes, requestBodyFactsHolder } from "./request-body-facts";
import { noteSettledRequestBytes } from "./memory-watchdog";
import { sessionLaneIdFromRequest } from "./request-log-conversation";
import { admitHttpWorkflowTurn, workflowDecisionRefusalResponse, type WorkflowRefusalLog } from "./workflow-refusal";

export interface AdmittedHttpTurnOptions {
  existingJobRead?: boolean;
  /** Only for completed provider work with a separate reservation covering buffered delivery. */
  releaseAdmissionOnResponse?: boolean;
  mapRefusal?: (response: Response) => Response;
  onAdmissionError?: (error: unknown) => Response;
}

export async function runAdmittedBodyRead(
  req: Request,
  policy: RequestPolicyView,
  configuredLimit: number | undefined,
  work: () => Promise<Response>,
  mapRefusal: (response: Response) => Response,
  onAdmissionError: (error: unknown) => Response,
): Promise<Response> {
  let charge: AdmissionLease | undefined;
  bindRequestContainerOwner(req, { attach: lease => { charge = lease; } });
  try {
    return await runAdmittedBodyWork(req, policy, configuredLimit, work, undefined, mapRefusal, onAdmissionError);
  } catch (error) {
    if (error instanceof RequestContainerCapacityError) return requestContainerCapacityResponse(error, req, policy, undefined, mapRefusal);
    throw error;
  } finally {
    charge?.release();
  }
}

export function createAdmittedHttpTurn(
  configuredLimit: () => number | undefined,
  serverBusyResponse: (req: Request, resource: string, policy: RequestPolicyView) => Response,
) {
  return async function runAdmittedHttpTurn(
    req: Request,
    policy: RequestPolicyView,
    work: (lease: ActiveTurnLease) => Promise<Response>,
    refusalLog?: WorkflowRefusalLog,
    options?: AdmittedHttpTurnOptions,
  ): Promise<Response> {
    const map = (response: Response) => options?.mapRefusal ? options.mapRefusal(response) : response;
    if (refusalLog) refusalLog.logCtx.requestBodyHolder ??= requestBodyFactsHolder(req);
    const lease = tryAdmitTurn(sessionLaneIdFromRequest(req.headers), req.signal);
    if (!lease) {
      const response = serverBusyResponse(req, "active turns", policy);
      return options?.mapRefusal ? withCors(map(response), req, policy) : response;
    }
    let workflow: ReturnType<typeof admitHttpWorkflowTurn>;
    const existingJobRead = req.method === "GET" && options?.existingJobRead;
    try { workflow = existingJobRead ? undefined : admitHttpWorkflowTurn(req.headers); }
    catch (error) { lease.release(); throw error; }
    if (workflow && !workflow.admitted) {
      lease.release();
      return withCors(await normalizeMessagesProxyRefusal(req, map(workflowDecisionRefusalResponse(workflow, undefined, refusalLog))), req, policy);
    }
    if (workflow?.admitted) lease.attach(workflow.lease);
    bindRequestContainerOwner(req, lease);
    // The lease ends with the turn, streamed or not. The holder is captured, never the Request and its body.
    const bodyHolder = requestBodyFactsHolder(req);
    lease.attach({ release: () => noteSettledRequestBytes(handledRequestBytes(bodyHolder)) });
    let accepted = false;
    try {
      const response = await runAdmittedBodyWork(req, policy, configuredLimit(), () => { accepted = true; return work(lease); }, refusalLog,
        options?.mapRefusal, options?.onAdmissionError ? error => {
          if (!req.signal.aborted || error !== req.signal.reason) throw error;
          lease.release();
          if (refusalLog) {
            addFinalRequestLog(refusalLog.requestId, refusalLog.start, refusalLog.logCtx, 499, { closeReason: "client_cancel" });
            refusalLog.onLogged?.();
          }
          return withCors(map(options.onAdmissionError!(error)), req, policy);
        } : undefined);
      if (!lease.isTransferred()) lease.release();
      else if (options?.releaseAdmissionOnResponse) {
        // Keep the controller registered for client cancellation and shutdown.
        lease.releaseCapacity();
        if (workflow?.admitted) workflow.lease.release();
      }
      return response;
    } catch (error) {
      lease.release();
      if (error instanceof RequestContainerCapacityError) {
        accepted = false;
        return requestContainerCapacityResponse(error, req, policy, refusalLog, options?.mapRefusal);
      }
      throw error;
    } finally {
      if (!accepted && workflow?.admitted) workflow.lease.forgetChild();
    }
  };
}
