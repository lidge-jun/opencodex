import { formatErrorResponse } from "../bridge/errors";
import type { ProviderCapabilityError } from "../providers/registry";

// Only responses created here may bypass the generic upstream error formatter.
const refusals = new WeakSet<Response>();
export function isProviderCapabilityRefusal(response: Response): boolean {
  return refusals.has(response);
}

/** A local engine mismatch is terminal, including inside a combo attempt. */
export function providerCapabilityRefusal(error: ProviderCapabilityError): Response {
  const response = formatErrorResponse(400, "invalid_request_error", error.message, {
    code: error.code, classified: true, explicitVeto: true,
  });
  refusals.add(response);
  return response;
}
