/**
 * The one way from the Google Colab MCP process to OpenCodex: requests to the management routes of
 * the running proxy on this computer. The process holds no Google credential, and no error it
 * passes on names an address, a port or a path.
 */
import type { RuntimeApiDeps } from "../cli/runtime-api";
import type { FileGrant } from "./local-files";
import { agentEnableUrl } from "./mcp-results";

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
  /** A one-use Colab file continuation. Local management transport only. */
  continuation?: string | null;
  /** A completed download's origin. Never put it in a URL or tool result. */
  publication?: string;
  /** The caller stops waiting. What OpenCodex started goes on. */
  signal?: AbortSignal;
  timeoutMs: number;
  /** A verification stream renews its deadline on progress. Other requests keep a fixed deadline. */
  readDeadline?: AbortSignal;
}

export type SendToColab = (path: string, request: ColabRequest) => Promise<Response>;

/** Sending code again would run it twice. */
export const MAY_RUN = "What was started may be running: look in colab_status before you send it again.";

/** Requests without a wait of their own. The status asks Google and can take a while. */
export const SHORT_REQUEST_MS = 50_000;

interface DownloadOrigin { receipt: string; client: string }

/** Check with the local proxy. A transfer can outlive both a tool call and an earlier grant. */
export async function checkFileAccess(send: SendToColab, signal: AbortSignal, publish: boolean | DownloadOrigin = false): Promise<string | undefined> {
  signal.throwIfAborted();
  const origin = typeof publish === "object" ? publish : undefined;
  const path = "/api/colab?accessOnly=1" + (publish ? "&publish=1" : "") + (origin ? `&client=${encodeURIComponent(origin.client)}` : "");
  const response = await send(path, { method: "GET", signal, timeoutMs: SHORT_REQUEST_MS, publication: origin?.receipt });
  // Older proxies return a complete status here. Never assume a missing decision means yes.
  const status = await response.json().catch(() => null) as { agentAccess?: boolean; signIn?: { state?: string }; revision?: unknown; bound?: unknown } | null;
  if (status?.agentAccess === false) throw new ColabToolError("agent_access_off", "The user has turned off Google Colab for agents.");
  if (status?.agentAccess !== true || (status.signIn !== undefined && status.signIn?.state !== "signed_in")) {
    throw new ColabToolError("access_unverified", "OpenCodex could not confirm file access. Check colab_status before trying again.");
  }
  signal.throwIfAborted();
  if (!publish) return;
  if (status.bound !== !!origin || typeof status.revision !== "string" || !/^[a-f0-9]{64}$/.test(status.revision)) {
    throw new ColabToolError("access_unverified", "The proxy did not confirm the download settings. The user can update OpenCodex and restart the proxy and MCP client.");
  }
  return status.revision;
}

/** Pin settings across every attempt to save one staged file. Only the proxy checks the original sign-in. */
export async function prepareFilePublication(send: SendToColab, signal: AbortSignal, origin: DownloadOrigin): Promise<() => Promise<FileGrant>> {
  const { withConfigMutationLockSync } = await import("../config/mutation-lock");
  const { withCredentialPublicationFence } = await import("../local-credentials/publication-fence");
  const { colabPolicySnapshot } = await import("./file-policy");
  const { getConfigDir } = await import("../config/config-dir");
  const dir = getConfigDir();
  const settings = colabPolicySnapshot(dir)?.settings;
  let refreshed = false;
  const unconfirmed = () => new ColabToolError("access_unverified", "OpenCodex could not confirm permission to save this download. Check colab_status.");
  return async () => {
    const revision = await checkFileAccess(send, signal, origin);
    if (!settings || !revision) throw unconfirmed();
    return <T>(issue: () => Promise<T>): Promise<T> | "refresh" => {
      let submitted: Promise<T> | undefined;
      let credentialsChanged = false;
      try {
        // Match the login writer's lock order. Release both locks before awaiting the operation.
        withConfigMutationLockSync(() => withCredentialPublicationFence(dir, () => {
          const current = colabPolicySnapshot(dir);
          if (signal.aborted || current?.settings !== settings) return;
          if (current.revision !== revision) { credentialsChanged = true; return; }
          submitted = issue();
        }, 0), dir);
      } catch {
        if (!submitted) throw unconfirmed();
      }
      // A change of selection also replaces auth.json. Recheck the same receipt once, only
      // before submission. A pause followed by a resume has changed the pinned settings.
      if (submitted) return submitted;
      if (credentialsChanged && !refreshed) {
        refreshed = true;
        return "refresh";
      }
      throw unconfirmed();
    };
  };
}

async function refusalOf(response: Response): Promise<ColabToolError> {
  const body = await response.json().catch(() => null) as { error?: unknown; code?: unknown; enableUrl?: unknown } | null;
  if (typeof body?.code === "string" && typeof body.error === "string") {
    return new ColabToolError(body.code, body.error, agentEnableUrl(body.enableUrl));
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
  const { findLiveProxy, isConnectionRefused, SERVICE_STOP_LIVENESS } = await import("../server/proxy-liveness");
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
  return async (path, { method, json, bytes, continuation, publication, signal, timeoutMs, readDeadline }) => {
    const headers = runningProxyUpdateHeaders();
    if (continuation) headers.set("x-ocx-colab-next", continuation);
    if (publication) headers.set("x-ocx-colab-publish", publication);
    if (bytes) headers.set("content-type", "application/octet-stream");
    const deadline = readDeadline ?? AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await (deps.fetchImpl ?? fetch)(`${baseUrl}${path}`, {
        method, headers, redirect: "error", signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        ...(bytes ? { body: bytes } : json === undefined ? {} : { body: JSON.stringify(json) }),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (deadline.aborted) throw new ColabToolError("no_answer", `OpenCodex did not answer in time.${method === "POST" ? ` ${MAY_RUN}` : ""}`);
      // A refused connection carried nothing. Any other one can have broken after the request arrived.
      if (method === "POST" && !isConnectionRefused(error)) {
        throw new ColabToolError("no_answer", `The connection to OpenCodex broke before the answer. ${MAY_RUN}`);
      }
      throw new ColabToolError("proxy_unreachable", "OpenCodex could not be reached. The user can check it with: ocx status");
    }
    if (!response.ok) throw await refusalOf(response);
    return response;
  };
}
