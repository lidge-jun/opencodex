import { addFinalRequestLog, type RequestLogContext, type RequestLogEntry } from "../request-log";

export interface FinalRequestLogIds {
  requestId: string;
  start: number;
}

export type FinalRequestLogMeta = Pick<RequestLogEntry, "terminalStatus" | "closeReason">;

export interface FinalRequestLog {
  finish(status: number, meta?: FinalRequestLogMeta): void;
  /** True once `finish` has run, whether or not a row was written. */
  finished(): boolean;
}

export function createFinalRequestLog(
  logIds: FinalRequestLogIds | undefined,
  logCtx: RequestLogContext,
): FinalRequestLog {
  let done = false;
  return {
    finish: (status, meta) => {
      if (done) return;
      done = true;
      if (logIds) addFinalRequestLog(logIds.requestId, logIds.start, logCtx, status, meta);
    },
    finished: () => done,
  };
}
