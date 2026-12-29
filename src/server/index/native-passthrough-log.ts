import { addFinalRequestLog, type RequestLogContext, type RequestLogEntry } from "../request-log";

/** Native passthrough can end by terminal frame, cancel or send failure. Only the first one writes the log. */
export function onceFinalRequestLog(
  requestId: string,
  start: number,
  logCtx: RequestLogContext,
  addLog?: (entry: RequestLogEntry) => void,
): (status: number, meta: Pick<RequestLogEntry, "terminalStatus" | "closeReason">) => void {
  let logged = false;
  return (status, meta) => {
    if (logged) return;
    logged = true;
    addFinalRequestLog(requestId, start, logCtx, status, meta, addLog);
  };
}
