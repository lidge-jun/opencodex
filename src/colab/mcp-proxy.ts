/**
 * The one way from the Google Colab MCP process to OpenCodex: requests to the management routes of
 * the running proxy on this computer. The process holds no Google credential, and no error it
 * passes on names an address, a port or a path.
 */
import type { RuntimeApiDeps } from "../cli/runtime-api";

/** Text for the agent, and through it for the user. */
export class ColabToolError extends Error {
  constructor(readonly code: string, message: string, readonly enableUrl?: string) {
    super(message);
    this.name = "ColabToolError";
  }
}

export interface ColabProxyDeps extends RuntimeApiDeps {
  /** Work that has to be done once before the proxy is looked for. */
  prepareRuntime?: () => Promise<void>;
}

export interface ColabRequest {
  method: "GET" | "POST" | "PUT" | "DELETE";
  json?: unknown;
  bytes?: Uint8Array<ArrayBuffer>;
  /** The caller stops waiting. What OpenCodex started goes on. */
  signal?: AbortSignal;
  timeoutMs: number;
}

export type SendToColab = (path: string, request: ColabRequest) => Promise<Response>;

/** Requests without a wait of their own. The status asks Google and can take a while. */
export const SHORT_REQUEST_MS = 50_000;

const ENABLE_LINK = "https://console.cloud.google.com/";

async function refusalOf(response: Response): Promise<ColabToolError> {
  const body = await response.json().catch(() => null) as { error?: unknown; code?: unknown; enableUrl?: unknown } | null;
  if (typeof body?.code === "string" && typeof body.error === "string") {
    const enableUrl = typeof body.enableUrl === "string" && body.enableUrl.startsWith(ENABLE_LINK) ? body.enableUrl : undefined;
    return new ColabToolError(body.code, body.error, enableUrl);
  }
  if (response.status === 404) return new ColabToolError("proxy_too_old", "The running OpenCodex does not know this Colab request. The user can restart it with: ocx restart");
  if (response.status === 401 || response.status === 403) return new ColabToolError("proxy_refused", "OpenCodex refused this request. The user can restart it with: ocx restart");
  return new ColabToolError("proxy_failed", `OpenCodex could not handle the request (status ${response.status}).`);
}

/** Find the running proxy once and return the function that sends to it. */
export async function openColabProxy(deps: ColabProxyDeps): Promise<SendToColab> {
  await deps.prepareRuntime?.();
  const { runtimeBaseUrl, RuntimeApiError } = await import("../cli/runtime-api");
  const { runningProxyUpdateHeaders } = await import("../oauth/login-cli");
  const { findLiveProxy, SERVICE_STOP_LIVENESS } = await import("../server/proxy-liveness");
  let baseUrl: string;
  try {
    // A proxy that is busy for a moment misses the usual single short look, and an agent would then tell the user to start it.
    baseUrl = await runtimeBaseUrl({ findLiveProxy: io => findLiveProxy({ ...SERVICE_STOP_LIVENESS, ...io }), ...deps });
  } catch (error) {
    if (!(error instanceof RuntimeApiError)) throw error;
    throw error.code === "proxy_not_running"
      ? new ColabToolError("proxy_not_running", "OpenCodex is not running on this computer. The user can start it with: ocx start")
      : new ColabToolError("proxy_elsewhere", "This computer uses the OpenCodex of another computer. The Colab tools work only on the computer where OpenCodex itself runs.");
  }
  return async (path, { method, json, bytes, signal, timeoutMs }) => {
    const headers = runningProxyUpdateHeaders();
    if (bytes) headers.set("content-type", "application/octet-stream");
    const deadline = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await (deps.fetchImpl ?? fetch)(`${baseUrl}${path}`, {
        method, headers, redirect: "error", signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        ...(bytes ? { body: bytes } : json === undefined ? {} : { body: JSON.stringify(json) }),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (deadline.aborted) throw new ColabToolError("no_answer", "OpenCodex did not answer in time. What was started may still be running: see colab_status.");
      throw new ColabToolError("proxy_unreachable", "OpenCodex could not be reached. The user can check it with: ocx status");
    }
    if (!response.ok) throw await refusalOf(response);
    return response;
  };
}
