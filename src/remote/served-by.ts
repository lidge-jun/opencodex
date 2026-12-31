import { readQuotaPoolIdentity } from "../quota-pool/identity";

export const SERVED_BY_HEADER = "x-opencodex-served-by";

export const SERVED_BY_HEADER_EMITTED: boolean = true;

const INSTANCE_ID = /^home_[0-9a-f]{32}$/;

/** This Home's opaque instance id, or undefined while the install identity is unavailable. */
export function homeInstanceId(): string | undefined {
  let homeId: unknown;
  try { homeId = readQuotaPoolIdentity()?.homeId; } catch { return undefined; }
  return typeof homeId === "string" && INSTANCE_ID.test(homeId) ? homeId : undefined;
}

/** Stamp {@link SERVED_BY_HEADER} with this Home's instance id; leaves the response alone without one. */
export function withServedBy(response: Response, instanceId = homeInstanceId()): Response {
  if (!instanceId) return response;
  try {
    response.headers.set(SERVED_BY_HEADER, instanceId);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.set(SERVED_BY_HEADER, instanceId);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
}

export function stampServedBy(method: string, pathname: string, response: Response): Response {
  if (!response || method !== "GET" || pathname !== "/v1/models") return response;
  return withServedBy(response);
}
