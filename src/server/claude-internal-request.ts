import { detachJson } from "../lib/detached-json";
import { jsonUtf8BytesWithoutStringValues } from "../lib/json-byte-size";
import type { TranslatorBudget } from "../lib/translator-budget";
import { createInternalJsonRequest } from "./internal-json-request";

export function createTranslatedMessagesRequest(
  headers: Headers,
  body: Record<string, unknown>,
  budget: TranslatorBudget,
): Request {
  const copiedBytes = jsonUtf8BytesWithoutStringValues(body);
  const reservation = budget.reserveTransient(3 * copiedBytes, { kind: "request_copies" });
  let request: Request;
  try {
    request = createInternalJsonRequest("http://localhost/v1/responses", { headers }, detachJson(body));
  } finally {
    reservation.release();
  }
  budget.chargeRetained(copiedBytes, { kind: "request_copies" });
  return request;
}
