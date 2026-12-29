/**
 * Open Design Cloud account quota probe: one control key, many workspaces; each workspace's billing
 * preflight contributes `customWindows` to one account report. Protocol: nexu-io/open-design@84b2d94
 * daemon (`vela-billing.ts`, `vela-wallet.ts`); no published reference, so reports keep
 * `reverseEngineered: true`. `resetMode` stays `anchored_recurring`: resetsAt passes through untouched.
 */
import type { ProviderQuota, ProviderQuotaWindow } from "../quota-types";
import { TERMINAL_QUOTA_FAILURE, type ProviderQuotaProbeResult } from "./report-cache";
import { OPENDESIGN_CONTROL_API_URL, listOpenDesignWorkspaces, type OpenDesignDeviceDeps } from "../../oauth/opendesign";

/** The control key is a `vela_ctrl_…` secret; only its shape is asserted, never its value. */
const CONTROL_KEY_SHAPE = /^vela_ctrl_[A-Za-z0-9_-]{16,}$/;

const REQUEST_TIMEOUT_MS = 8_000;
const MAX_WORKSPACES = 25;
const MAX_WINDOWS_PER_WORKSPACE = 4;
/** Billing preflight reads are advisory budget snapshots, never spend authority. */
const WINDOW_LABELS: Record<number, string> = {
  18_000: "5-hour",
  604_800: "weekly",
};

interface OpenDesignBillingWindow {
  policyId?: unknown;
  durationSeconds?: unknown;
  resetMode?: unknown;
  usedCredits?: unknown;
  limitCredits?: unknown;
  remainingCredits?: unknown;
  windowStart?: unknown;
  resetsAt?: unknown;
}

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Credits arrive as digit strings ("1234"); the daemon asserts the same regex. */
function credits(value: unknown): number | undefined {
  const raw = text(value);
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function epochMs(value: unknown): number | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function percent(used: number, limit: number): number {
  if (limit <= 0) return 0;
  return Math.round((used / limit) * 100);
}

type WorkspacePreflightResult =
  | { kind: "windows"; customWindows: ProviderQuotaWindow[] }
  | { kind: "credential-failure" }
  | { kind: "no-evidence" };

/**
 * One workspace's billing preflight. A 401 here is credential-level (the control key expired or
 * was revoked) and propagates as terminal; a 403 `workspace_forbidden` is workspace-scoped — seen
 * when a profile user id is used as a workspace id — and skips only that workspace. Anything else
 * (5xx, transport, malformed) is "no evidence" for this workspace.
 */
async function fetchWorkspacePreflight(
  controlKey: string,
  workspaceId: string,
  deps: OpenDesignDeviceDeps,
  signal: AbortSignal,
): Promise<WorkspacePreflightResult> {
  const url = `${OPENDESIGN_CONTROL_API_URL}/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/preflight`;
  let response: Response;
  try {
    response = await (deps.fetchImpl ?? fetch)(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${controlKey}`,
        "x-vela-workspace-id": workspaceId,
      },
      redirect: "error",
      signal,
    });
  } catch {
    return { kind: "no-evidence" };
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    if (response.status === 401) return { kind: "credential-failure" };
    return { kind: "no-evidence" };
  }
  let payload: Record<string, unknown> | null;
  try {
    payload = record(JSON.parse(await response.text()));
  } catch {
    return { kind: "no-evidence" };
  }
  if (!payload) return { kind: "no-evidence" };
  // The daemon validates against the response's wrapper; the raw route returns the
  // preflight object itself (contracts WorkspaceBillingPreflightResponse unwraps it).
  const preflight = record(payload.preflight) ?? payload;
  const plan = record(preflight.codingPlan);
  const rawWindows = Array.isArray(plan?.windows) ? plan.windows : [];
  const windows: ProviderQuota["customWindows"] = [];
  for (const raw of rawWindows.slice(0, MAX_WINDOWS_PER_WORKSPACE)) {
    const window = record(raw) as unknown as OpenDesignBillingWindow | null;
    if (!window) continue;
    const durationSeconds = typeof window.durationSeconds === "number" ? window.durationSeconds : undefined;
    if (!Number.isSafeInteger(durationSeconds) || !durationSeconds || durationSeconds <= 0) continue;
    const used = credits(window.usedCredits);
    const limit = credits(window.limitCredits);
    if (used === undefined || limit === undefined || limit <= 0) continue;
    const label = WINDOW_LABELS[durationSeconds] ?? `${Math.round(durationSeconds / 3600)}h`;
    windows.push({
      label: `${label} · ${workspaceId}`,
      percent: percent(used, limit),
      ...(epochMs(window.resetsAt) ? { resetAt: epochMs(window.resetsAt) } : {}),
    });
  }
  return { kind: "windows", customWindows: windows };
}

/**
 * Fetch the account's quota: every workspace, every coding-plan window, ONE report.
 * The provider quota cache holds one row per provider (`byProvider`, `quotaCache.set`), so a
 * second `opendesign` report would overwrite the first and routing would rank on whichever
 * workspace landed last; windows therefore ride as `customWindows` labeled per workspace.
 */
export async function fetchOpenDesignAccountQuota(
  provider: string,
  controlKey: string,
  deps: OpenDesignDeviceDeps = {},
): Promise<ProviderQuotaProbeResult> {
  if (!CONTROL_KEY_SHAPE.test(controlKey)) return null;
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let workspaces: Awaited<ReturnType<typeof listOpenDesignWorkspaces>>;
  try {
    workspaces = await listOpenDesignWorkspaces(controlKey, deps, signal);
  } catch (error) {
    // `listOpenDesignWorkspaces` throws OpenDesignDeviceLoginError with a status; 401/403
    // is the credential, every other failure is no evidence.
    if (error && typeof error === "object" && "status" in error
      && ((error as { status?: unknown }).status === 401 || (error as { status?: unknown }).status === 403)) {
      return TERMINAL_QUOTA_FAILURE;
    }
    return null;
  }
  if (!workspaces.length) return null;
  const customWindows: ProviderQuotaWindow[] = [];
  for (const workspace of workspaces.slice(0, MAX_WORKSPACES)) {
    const result = await fetchWorkspacePreflight(controlKey, workspace.workspaceId, deps, signal);
    if (result.kind === "credential-failure") return TERMINAL_QUOTA_FAILURE;
    if (result.kind === "windows" && result.customWindows.length) customWindows.push(...result.customWindows);
  }
  if (!customWindows.length) return null;
  const updatedAt = Date.now();
  return {
    provider,
    label: "Open Design",
    source: "Open Design coding plan",
    updatedAt,
    reverseEngineered: true,
    quota: { updatedAt, customWindows },
  };
}
