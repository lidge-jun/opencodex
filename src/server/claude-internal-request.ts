import { detachJson } from "../lib/detached-json";
import { jsonUtf8BytesWithoutStringValues } from "../lib/json-byte-size";
import type { TranslatorBudget } from "../lib/translator-budget";
import { attachParsedRequestBody } from "./request-decompress";

/**
 * Build the Responses request a translated Messages turn is served through. The body travels as
 * parsed data bound to this one Request: serializing it only for the same process to parse it back
 * held the JSON string, its UTF-8 bytes and a second copy of every string at once. The body is
 * detached because the pipeline edits it, while Messages still reads its own body and the caller's.
 *
 * The caller has charged the whole body once. This step used to reserve three times its serialized
 * size, for a JSON string at two bytes per character and its UTF-8 bytes, and then keep one more
 * charge. It still does for everything except the contents of string values, which are shared here
 * and not copied. No body is therefore charged more than before. The charge counts serialized size
 * and does not bound the memory that objects and arrays take.
 */
export function createTranslatedMessagesRequest(
  headers: Headers,
  body: Record<string, unknown>,
  budget: TranslatorBudget,
): Request {
  const copiedBytes = jsonUtf8BytesWithoutStringValues(body);
  const reservation = budget.reserveTransient(3 * copiedBytes, { kind: "request_copies" });
  const request = new Request("http://localhost/v1/responses", { method: "POST", headers });
  try {
    attachParsedRequestBody(request, detachJson(body));
  } finally {
    reservation.release();
  }
  budget.chargeRetained(copiedBytes, { kind: "request_copies" });
  return request;
}
