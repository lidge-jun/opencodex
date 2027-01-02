import type { TranslatorBudget } from "../lib/translator-budget";
import {
  admitParsedJsonRequestBody, attachParsedRequestBody, markInternalRequestBody, readJsonRequestBody, takeParsedRequestBody,
} from "./request-decompress";

/**
 * A request this process sends to itself. `readIngressJsonBody` takes `body` as is, so the caller must hand over
 * containers nobody else mutates (`detachJson` copies them and shares the strings). Serializing it instead
 * keeps the text and a second parsed copy for the whole turn.
 */
export function createInternalJsonRequest(
  url: string | URL,
  init: { method?: string; headers: Headers; signal?: AbortSignal },
  body: unknown,
): Request {
  const request = markInternalRequestBody(new Request(url, { method: "POST", ...init }));
  attachParsedRequestBody(request, body);
  return request;
}

/** The body of a client request, or of a request made by `createInternalJsonRequest`. An internal body can be read once. */
export async function readIngressJsonBody(req: Request, budget: TranslatorBudget | undefined, maxBytes: number): Promise<unknown> {
  const internal = takeParsedRequestBody(req);
  return internal ? admitParsedJsonRequestBody(internal.body, maxBytes, budget) : readJsonRequestBody(req, budget, maxBytes);
}
