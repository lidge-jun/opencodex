import type { OAuthController, OAuthCredentials } from "./types";

export const OPENDESIGN_CONTROL_API_URL = "https://amr-api.open-design.ai";

const DEVICE_AUTHORIZATION_PATH = "/api/v1/cli/device-authorizations";
const REQUEST_TIMEOUT_MS = 20_000;
const DEFAULT_FLOW_TTL_MS = 15 * 60_000;
const MAX_FLOW_TTL_MS = 30 * 60_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const MIN_POLL_INTERVAL_MS = 1_000;
const MAX_POLL_INTERVAL_MS = 60_000;
const SLOW_DOWN_INCREMENT_MS = 5_000;
const CONTROL_KEY_SHAPE = /^vela_ctrl_[A-Za-z0-9_-]{16,}$/;
const ID_SHAPE = /^[A-Za-z0-9_-]{8,128}$/;
const USER_CODE_SHAPE = /^\d{6}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;

type OpenDesignDeviceErrorKind =
  | "device-authorization"
  | "device-token"
  | "device-denied"
  | "device-expired"
  | "device-invalid"
  | "cancelled";

class OpenDesignDeviceLoginError extends Error {
  readonly kind: OpenDesignDeviceErrorKind;
  readonly status?: number;
  constructor(kind: OpenDesignDeviceErrorKind, message: string, extra: { status?: number } = {}) {
    super(message);
    this.name = "OpenDesignDeviceLoginError";
    this.kind = kind;
    if (extra.status !== undefined) this.status = extra.status;
  }
}

export interface OpenDesignDeviceDeps {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

interface OpenDesignDeviceAuthorization {
  deviceAuthorizationId: string;
  userCode: string;
  verificationUrl: string;
  intervalMs: number;
  expiresAtMs: number;
}

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function authorize(request: Request, url: string): void {
  const origin = new URL(request.url).origin;
  if (origin !== OPENDESIGN_CONTROL_API_URL) {
    throw new OpenDesignDeviceLoginError("device-authorization", "Open Design control API origin is not allowlisted");
  }
  if (url.includes("..")) {
    throw new OpenDesignDeviceLoginError("device-authorization", "Open Design device path is invalid");
  }
}

function normalizeIntervalMs(raw: unknown): number {
  const seconds = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_POLL_INTERVAL_MS;
  return Math.min(MAX_POLL_INTERVAL_MS, Math.max(MIN_POLL_INTERVAL_MS, Math.round(seconds * 1000)));
}

function normalizeTtlMs(raw: unknown): number {
  const seconds = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_FLOW_TTL_MS;
  return Math.min(MAX_FLOW_TTL_MS, Math.round(seconds * 1000));
}

function retryAfterMs(header: string | null, now: number): number | undefined {
  const raw = text(header ?? undefined);
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(MAX_POLL_INTERVAL_MS, Math.round(seconds * 1000));
  }
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) return undefined;
  return Math.min(MAX_POLL_INTERVAL_MS, Math.max(0, at - now));
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw cancelled();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(cancelled());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function cancelled(): OpenDesignDeviceLoginError {
  return new OpenDesignDeviceLoginError("cancelled", "Open Design login cancelled");
}

function requestSignal(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function readJson(response: Response, signal: AbortSignal, kind: OpenDesignDeviceErrorKind): Promise<Record<string, unknown> | undefined> {
  const declared = response.headers.get("content-length");
  if (declared && /^\d+$/.test(declared) && Number(declared) > 65_536) {
    void response.body?.cancel().catch(() => undefined);
    throw new OpenDesignDeviceLoginError(kind, "Open Design response exceeded the size limit", { status: response.status });
  }
  const body = await response.arrayBuffer();
  signal.throwIfAborted();
  try {
    return record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)));
  } catch {
    return undefined;
  }
}

function deviceUrl(...path: (string | number)[]): string {
  const url = `${OPENDESIGN_CONTROL_API_URL}${DEVICE_AUTHORIZATION_PATH}`;
  return path.length ? `${url}/${path.join("/")}` : url;
}

async function requestOpenDesignDeviceAuthorization(
  deps: OpenDesignDeviceDeps = {},
  signal?: AbortSignal,
): Promise<OpenDesignDeviceAuthorization> {
  const now = deps.now ?? Date.now;
  const request = requestSignal(signal);
  const url = deviceUrl();
  const response = await (deps.fetchImpl ?? fetch)(url, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({}),
    redirect: "error",
    signal: request,
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new OpenDesignDeviceLoginError(
      "device-authorization",
      `Open Design device authorization request failed: HTTP ${response.status}`,
      { status: response.status },
    );
  }
  const payload = await readJson(response, request, "device-authorization");
  const deviceAuthorizationId = text(payload?.deviceAuthorizationId) ?? text(payload?.id);
  const userCode = text(payload?.userCode) ?? text(payload?.user_code);
  const verificationUrl = text(payload?.verificationUrl) ?? text(payload?.verification_url) ?? text(payload?.approvalUrl);
  if (!deviceAuthorizationId || !ID_SHAPE.test(deviceAuthorizationId) || !userCode || !USER_CODE_SHAPE.test(userCode)) {
    throw new OpenDesignDeviceLoginError(
      "device-authorization",
      "Open Design device authorization response is missing the device id or user code",
      { status: response.status },
    );
  }
  if (verificationUrl && (verificationUrl.length > 2048 || CONTROL.test(verificationUrl))) {
    throw new OpenDesignDeviceLoginError("device-authorization", "Open Design device authorization returned an invalid verification URL");
  }
  return {
    deviceAuthorizationId,
    userCode,
    verificationUrl: verificationUrl ?? `${OPENDESIGN_CONTROL_API_URL}/login`,
    intervalMs: normalizeIntervalMs(payload?.intervalMs ?? payload?.interval),
    expiresAtMs: now() + normalizeTtlMs(payload?.expiresIn ?? payload?.expires_in),
  };
}

async function pollOpenDesignDeviceAuthorization(
  authorization: OpenDesignDeviceAuthorization,
  deps: OpenDesignDeviceDeps = {},
  signal?: AbortSignal,
): Promise<string> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  let intervalMs = authorization.intervalMs;
  while (true) {
    if (signal?.aborted) throw cancelled();
    const request = requestSignal(signal);
    const url = deviceUrl(authorization.deviceAuthorizationId);
    const response = await (deps.fetchImpl ?? fetch)(url, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({}),
      redirect: "error",
      signal: request,
    });
    const payload = await readJson(response, request, "device-token");
    if (response.ok) {
      const controlKey = text(payload?.controlKey) ?? text(payload?.control_key);
      if (controlKey && CONTROL_KEY_SHAPE.test(controlKey)) return controlKey;
      const status = text(payload?.status)?.toLowerCase();
      if (status === "denied" || status === "rejected" || text(payload?.error)?.toLowerCase() === "access_denied") {
        throw new OpenDesignDeviceLoginError("device-denied", "Open Design login was denied", { status: response.status });
      }
    } else {
      const code = text(payload?.error)?.toLowerCase() ?? text(payload?.code)?.toLowerCase();
      if (code === "access_denied" || code === "authorization_denied" || response.status === 403) {
        throw new OpenDesignDeviceLoginError("device-denied", "Open Design login was denied", { status: response.status });
      }
      if (code === "expired_token" || code === "authorization_expired") {
        throw new OpenDesignDeviceLoginError("device-expired", "Open Design device code expired; start the login again", { status: response.status });
      }
      if (response.status === 429 || code === "slow_down") {
        const advised = retryAfterMs(response.headers.get("retry-after"), now());
        intervalMs = Math.min(MAX_POLL_INTERVAL_MS, Math.max(advised ?? 0, intervalMs + SLOW_DOWN_INCREMENT_MS));
      } else if (response.status >= 500 || response.status === 408) {
      } else if (code !== "authorization_pending" && code !== "pending") {
        throw new OpenDesignDeviceLoginError(
          "device-token",
          `Open Design device token poll failed: HTTP ${response.status}`,
          { status: response.status },
        );
      }
    }
    const remaining = authorization.expiresAtMs - now();
    if (remaining <= 0) {
      throw new OpenDesignDeviceLoginError("device-expired", "Open Design device authorization expired before approval");
    }
    await sleep(Math.min(intervalMs, remaining), signal);
  }
}

export async function loginOpenDesign(ctrl: OAuthController = {}, deps: OpenDesignDeviceDeps = {}): Promise<OAuthCredentials> {
  const authorization = await requestOpenDesignDeviceAuthorization(deps, ctrl.signal);
  ctrl.onAuth?.({
    url: authorization.verificationUrl,
    instructions: `Enter code: ${authorization.userCode}`,
    deviceCode: authorization.userCode,
  });
  ctrl.onProgress?.("Waiting for approval in your browser...");
  const controlKey = await pollOpenDesignDeviceAuthorization(authorization, deps, ctrl.signal);
  ctrl.onProgress?.("Approved. Verifying the control key...");
  const identity = await readOpenDesignAccountIdentity(controlKey, deps, ctrl.signal);
  return {
    access: controlKey,
    refresh: controlKey,
    expires: Number.MAX_SAFE_INTEGER,
    source: "oauth",
    ...(identity.accountId ? { accountId: identity.accountId } : identity.email ? { email: identity.email } : {}),
  };
}

async function readOpenDesignAccountIdentity(
  controlKey: string,
  deps: OpenDesignDeviceDeps = {},
  signal?: AbortSignal,
): Promise<{ accountId?: string; email?: string }> {
  const workspaces = await listOpenDesignWorkspaces(controlKey, deps, signal);
  for (const workspace of workspaces) {
    if (workspace.workspaceMemberId && ID_SHAPE.test(workspace.workspaceMemberId)) {
      return { accountId: workspace.workspaceMemberId };
    }
  }
  return {};
}

interface OpenDesignWorkspaceSummary {
  workspaceId: string;
  workspaceName: string;
  workspaceMemberId: string;
}

export async function listOpenDesignWorkspaces(
  controlKey: string,
  deps: OpenDesignDeviceDeps = {},
  signal?: AbortSignal,
): Promise<OpenDesignWorkspaceSummary[]> {
  const now = deps.now ?? Date.now;
  const request = requestSignal(signal);
  const url = `${OPENDESIGN_CONTROL_API_URL}/api/v1/workspaces`;
  const response = await (deps.fetchImpl ?? fetch)(url, {
    method: "GET",
    headers: { Accept: "application/json", Authorization: `Bearer ${controlKey}` },
    redirect: "error",
    signal: request,
  });
  void now;
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new OpenDesignDeviceLoginError(
      "device-authorization",
      `Open Design workspace list failed: HTTP ${response.status}`,
      { status: response.status },
    );
  }
  const payload = await readJson(response, request, "device-authorization");
  const items = Array.isArray(payload?.items) ? payload.items : [];
  const out: OpenDesignWorkspaceSummary[] = [];
  for (const raw of items) {
    const row = record(raw);
    if (!row) continue;
    const workspaceId = text(row.workspaceId);
    const workspaceName = text(row.workspaceName);
    const workspaceMemberId = text(row.workspaceMemberId);
    if (!workspaceId || !workspaceName || !workspaceMemberId) continue;
    out.push({ workspaceId, workspaceName, workspaceMemberId });
  }
  return out;
}
