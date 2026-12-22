import { detachJson } from "../lib/detached-json";
import type { TranslatorBudget } from "../lib/translator-budget";
import { attachParsedRequestBody } from "./request-decompress";

/**
 * Build the Responses request a translated Messages turn is served through. The body travels as
 * parsed data bound to this one Request: serializing it only for the same process to parse it back
 * held the JSON string, its UTF-8 bytes and a second copy of every string at once. The body is
 * detached because the pipeline edits it, while Messages still reads its own body and the caller's.
 */
export function createTranslatedMessagesRequest(
  headers: Headers,
  body: Record<string, unknown>,
  budget: TranslatorBudget,
): Request {
  const detached = detachJson(body, bytes => budget.chargeRetained(bytes, { kind: "request_copies" }));
  const request = new Request("http://localhost/v1/responses", { method: "POST", headers });
  attachParsedRequestBody(request, detached);
  return request;
}
