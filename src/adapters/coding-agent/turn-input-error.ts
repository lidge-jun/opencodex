import type { AdapterEvent } from "../../types";
import { markProxyError } from "../../lib/client-error-body";

/** The request itself cannot be framed for the CLI, so sending it again cannot succeed. */
export class CodingAgentInputError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "CodingAgentInputError";
  }
}

export function invalidTurnInput(message: string, code: string): Extract<AdapterEvent, { type: "error" }> {
  return markProxyError({
    type: "error" as const, message, status: 400, errorType: "invalid_request_error", code, retryable: false,
  });
}
