import { classifyRequestOutcome, type RequestOutcomeFacts } from "../../../src/usage/request-outcome";

/** The slice of a log row Home reads: when it ran, and the facts its outcome is classified from. */
export interface HomeLogRow extends RequestOutcomeFacts {
  timestamp: number;
}

export function recentFailures<R extends HomeLogRow>(rows: readonly R[], since: number): R[] {
  return rows.filter(row => row.timestamp >= since && classifyRequestOutcome(row) === "failed");
}
