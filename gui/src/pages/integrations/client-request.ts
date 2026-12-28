import type { ClientRequest } from "../../../../src/integrations/client-contract";

/**
 * Send one request of the shared client contract.
 *
 * CSRF is not set here on purpose: api.ts attaches the header to every method that is not GET or HEAD, so a
 * second copy would only be able to disagree.
 */
export function sendClientRequest(apiBase: string, { method, path, body }: ClientRequest, signal?: AbortSignal): Promise<Response> {
  if (method === "GET") return fetch(apiBase + path, { signal });
  return fetch(apiBase + path, {
    method, signal,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
}
