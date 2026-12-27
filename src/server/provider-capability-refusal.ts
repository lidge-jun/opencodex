import { formatErrorResponse } from "../bridge/errors";
import type { ProviderCapabilityError } from "../providers/registry";

/** A local engine mismatch is terminal, including inside a combo attempt. */
export function providerCapabilityRefusal(error: ProviderCapabilityError): Response {
  return formatErrorResponse(400, "invalid_request_error", error.message, {
    code: error.code, classified: true, explicitVeto: true,
  });
}
