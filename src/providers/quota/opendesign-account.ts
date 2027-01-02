import type { ProviderQuota, ProviderQuotaWindow } from "../quota-types";
import { TERMINAL_QUOTA_FAILURE, type ProviderQuotaProbeResult } from "./report-cache";
import { OPENDESIGN_CONTROL_API_URL, listOpenDesignWorkspaces, type OpenDesignDeviceDeps } from "../../oauth/opendesign";

const CONTROL_KEY_SHAPE = /^vela_ctrl_[A-Za-z0-9_-]{16,}$/;

const REQUEST_TIMEOUT_MS = 8_000;
const MAX_WORKSPACES = 25;
const MAX_WINDOWS_PER_WORKSPACE = 4;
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
