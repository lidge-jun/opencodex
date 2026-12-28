/**
 * Billing/credits quota probe and clean error classification (`needs_login`, `not_eligible`,
 * `quota_exhausted`, `unavailable`, `error`) for `Grok Build (ACP)` (`grok-acp`).
 *
 * Aligns with OpenCodex's provider-neutral unified quota schema (`ok`, `needs_login`,
 * `not_eligible`, `unavailable`, `error`) and never surfaces raw CLI stdout/stderr or credentials
 * in user-facing error details.
 */
import { getConfigDir } from "../../config/paths";
import { markDisplayOnlyQuota, type ProviderQuota, type ProviderQuotaWindow } from "../../providers/quota-types";
import type { OcxProviderConfig } from "../../types";
import { ACP_AUTH_REQUIRED } from "../acp-core/framing";
import {
  AcpCleanupError,
  createPrivateTurnWorkspace,
  runBoundedCliCommand,
  type AcpChildProcess,
  type AcpSpawnFn,
  type AcpTurnWorkspace,
  type BoundedCliResult,
} from "../acp-core/process";
import {
  GROK_ACP_INSTALL_HINT,
  ensureGrokExitHook,
  grokProcessRegistry,
  probeGrokVersion,
  readGrokExecutable,
  resolveGrokBinary,
} from "./binary";
import { grokAcpNetworkEnv, grokAcpProbeEnv } from "./env";
import { GROK_ACP_DISPLAY_NAME, GROK_ACP_PROVIDER_ID } from "./metadata";
import { grokProfileStore, launchForGrokProfile } from "./profiles";
import { disabledFeatures } from "../../features/kill-switches";
import { disabledProviderMessage } from "../../features/provider-kill-switch";

export type GrokAcpQuotaStatus = "ok" | "needs_login" | "not_eligible" | "unavailable" | "error";

export type GrokAcpQuotaSource = "grok_usage_json" | "grok_billing_credits";

export interface GrokAcpQuotaBucket {
  id: string;
  window: "five_hour" | "weekly" | "monthly" | "other";
  /** 0 (exhausted) to 1 (untouched). */
  remainingFraction: number;
  resetAtMs?: number;
}

export interface GrokAcpQuotaGroup {
  family: "grok" | "other";
  name: string;
  buckets: GrokAcpQuotaBucket[];
}

export interface UnifiedGrokAcpQuota {
  provider: typeof GROK_ACP_PROVIDER_ID;
  profile: string;
  status: GrokAcpQuotaStatus;
  source?: GrokAcpQuotaSource;
  checkedAtMs: number;
  groups: GrokAcpQuotaGroup[];
  /** Display-only projection compatible with OpenCodex's shared `ProviderQuota` shape. */
  quota?: ProviderQuota;
  /** Fixed proxy-owned diagnostic text; never contains raw CLI output or secrets. */
  detail?: string;
}

export type GrokAcpErrorKind = "not_eligible" | "needs_login" | "quota_exhausted" | "protocol";

const NOT_ELIGIBLE_MARKERS = [
  "eligibility check failed",
  "not eligible",
  "ineligible",
  "plan does not include",
  "subscription required",
  "upgrade your plan",
  "access not enabled",
  "waitlist",
  "privacy-mode:legacy",
  "legacy (no storage)",
  "account is not permitted",
  "not available on your plan",
] as const;

const NEEDS_LOGIN_MARKERS = [
  "please sign in",
  "sign in required",
  "login required",
  "not logged in",
  "not signed in",
  "logged out",
  "authentication required",
  "authentication failed",
  "unauthenticated",
  "unauthorized",
  "invalid token",
  "token expired",
  "session expired",
  "run grok login",
  "run `grok login`",
  "no credentials found",
] as const;

const QUOTA_EXHAUSTED_MARKERS = [
  "quota exceeded",
  "usage limit",
  "rate limit",
  "too many requests",
  "insufficient credits",
  "out of credits",
  "credit limit",
  "budget exhausted",
  "budget exceeded",
  "payment required",
] as const;

const PROXY_AUTH_407_RE = /\b(?:proxy authentication|http(?:\/[\d.]+)?\s+407|status(?:\s+code)?\s*[:=]?\s*407)\b/i;
const HTTP_401_RE = /\b(?:http(?:\/[\d.]+)?\s+401|status(?:\s+code)?\s*[:=]?\s*401)\b/i;
const HTTP_402_429_RE = /\b(?:http(?:\/[\d.]+)?\s+(?:402|429)|status(?:\s+code)?\s*[:=]?\s*(?:402|429))\b/i;

export const GROK_NEEDS_LOGIN_MESSAGE =
  "Grok Build (ACP) requires sign-in. Run `grok login` (with `GROK_HOME` set for a named profile) and try again.";

export const GROK_NOT_ELIGIBLE_MESSAGE =
  "This Grok Build account is not eligible for Grok Build (ACP). Verify your subscription plan and privacy settings.";

export const GROK_QUOTA_EXHAUSTED_MESSAGE =
  "Grok Build (ACP) credits or usage limit reached. Wait for reset or switch to another profile.";

function flattenDetailRaw(input: { code?: unknown; message?: unknown; data?: unknown; stdout?: string; stderr?: string }): string {
  const parts: string[] = [];
  if (typeof input.message === "string") parts.push(input.message);
  if (input.data !== undefined) {
    try {
      parts.push(JSON.stringify(input.data).slice(0, 4096));
    } catch {
      /* ignore unserializable data */
    }
  }
  if (typeof input.stderr === "string") parts.push(input.stderr.slice(0, 8192));
  if (typeof input.stdout === "string") parts.push(input.stdout.slice(0, 8192));
  return parts.join("\n").toLowerCase();
}

function extractStructuredHttpStatus(data: unknown, depth = 0): number | undefined {
  if (depth > 3 || !data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const rec = data as Record<string, unknown>;
  for (const key of ["status", "http_status", "httpStatus", "statusCode", "status_code"]) {
    const val = rec[key];
    if (typeof val === "number" && Number.isInteger(val) && val >= 100 && val <= 599) return val;
    if (typeof val === "string" && /^\d{3}$/.test(val.trim())) {
      const n = Number(val.trim());
      if (n >= 100 && n <= 599) return n;
    }
  }
  for (const nestedKey of ["error", "response", "cause"]) {
    const nested = extractStructuredHttpStatus(rec[nestedKey], depth + 1);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

/**
 * Classify a Grok Build CLI or ACP JSON-RPC error into a clean error kind.
 *
 * Precedence:
 * 1. HTTP 407 / proxy authentication errors stay `protocol` (never misclassified as account auth,
 *    even when wrapped in ACP `-32000` or structured `data.status`).
 * 2. `not_eligible` is checked BEFORE `needs_login` (eligibility denials often mention signing into
 *    another account).
 * 3. `needs_login` matches ACP `-32000`, HTTP 401 (`code`, structured `data`, or HTTP text), or login markers.
 * 4. `quota_exhausted` matches HTTP 402/429 (`code`, structured `data`, or HTTP text) or quota markers.
 * 5. Everything else falls through to `protocol`.
 */
export function classifyGrokAcpError(
  input: { code?: unknown; message?: unknown; data?: unknown; stdout?: string; stderr?: string } | undefined,
): GrokAcpErrorKind {
  if (!input) return "protocol";
  const raw = flattenDetailRaw(input);
  const dataStatus = extractStructuredHttpStatus(input.data);
  if (dataStatus === 407 || PROXY_AUTH_407_RE.test(raw)) {
    return "protocol";
  }
  const text = raw.replaceAll("proxy authentication", "");
  if (NOT_ELIGIBLE_MARKERS.some(marker => text.includes(marker))) {
    return "not_eligible";
  }
  if (input.code === ACP_AUTH_REQUIRED || input.code === 401 || dataStatus === 401) {
    return "needs_login";
  }
  if (NEEDS_LOGIN_MARKERS.some(marker => text.includes(marker)) || HTTP_401_RE.test(text)) {
    return "needs_login";
  }
  if (
    input.code === 429
    || input.code === 402
    || dataStatus === 429
    || dataStatus === 402
    || QUOTA_EXHAUSTED_MARKERS.some(marker => text.includes(marker))
    || HTTP_402_429_RE.test(text)
  ) {
    return "quota_exhausted";
  }
  return "protocol";
}

/** Classify a failed CLI usage command into `needs_login`, `not_eligible`, or `error`. */
export function classifyGrokUsageFailure(stdout: string, stderr: string): Extract<GrokAcpQuotaStatus, "needs_login" | "not_eligible" | "error"> {
  const kind = classifyGrokAcpError({ stdout, stderr });
  if (kind === "not_eligible") return "not_eligible";
  if (kind === "needs_login") return "needs_login";
  return "error";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function clampPercent(value: unknown): number | undefined {
  const num = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(num)) return undefined;
  return Math.max(0, Math.min(100, num));
}

function parseResetAtMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    // Handle both epoch seconds and epoch milliseconds.
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value.trim());
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

function parseCents(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  const obj = asRecord(value);
  if (obj && obj.val !== undefined) return parseCents(obj.val);
  return undefined;
}

export interface ParsedGrokUsage {
  groups: GrokAcpQuotaGroup[];
  quota: ProviderQuota;
}

/**
 * Parse `grok usage --json` or `cli-chat-proxy.grok.com/v1/billing?format=credits` JSON output.
 *
 * Rejects any response indicating a model turn (`num_turns > 0`). Supports:
 * 1. Weekly credits envelope (`{ config: { creditUsagePercent?, currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end } } }`)
 * 2. Monthly dollar pool envelope (`{ config: { monthlyLimit, used, billingPeriodEnd } }`)
 * 3. Structured `groups[].buckets[]` usage output (with `remaining_fraction` or `remainingFraction`)
 */
export function parseGrokUsageOutput(rawInput: string | unknown, nowMs = Date.now()): ParsedGrokUsage | null {
  let rootValue: unknown = rawInput;
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (!trimmed) return null;
    try {
      rootValue = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  const root = asRecord(rootValue);
  if (!root) return null;

  // Guard: never accept output from a model turn as usage telemetry.
  if (typeof root.num_turns === "number" && root.num_turns > 0) return null;
  if (typeof root.numTurns === "number" && root.numTurns > 0) return null;

  // Shape 1 & 2: Grok billing envelope (`config.currentPeriod` weekly credits or `monthlyLimit`/`used`).
  const billingConfig = asRecord(root.config) ?? asRecord(asRecord(root.billing)?.config);
  if (billingConfig) {
    const period = asRecord(billingConfig.currentPeriod);
    if (period?.type === "USAGE_PERIOD_TYPE_WEEKLY") {
      // Proto3 default: omitted creditUsagePercent means 0% used.
      const usedPercent = billingConfig.creditUsagePercent === undefined
        ? 0
        : clampPercent(billingConfig.creditUsagePercent);
      if (usedPercent === undefined) return null;
      const resetAtMs = parseResetAtMs(period.end);
      const remainingFraction = Math.max(0, Math.min(1, 1 - usedPercent / 100));
      const groups: GrokAcpQuotaGroup[] = [
        {
          family: "grok",
          name: "Grok Build Credits",
          buckets: [
            {
              id: "grok-weekly-credits",
              window: "weekly",
              remainingFraction,
              ...(resetAtMs !== undefined ? { resetAtMs } : {}),
            },
          ],
        },
      ];
      const quota = markDisplayOnlyQuota({
        weeklyPercent: usedPercent,
        ...(resetAtMs !== undefined ? { weeklyResetAt: resetAtMs } : {}),
        updatedAt: nowMs,
      });
      return { groups, quota };
    }

    const limitCents = parseCents(billingConfig.monthlyLimit);
    const usedCents = parseCents(billingConfig.used);
    if (limitCents !== undefined && usedCents !== undefined && limitCents > 0) {
      const usedPercent = clampPercent((usedCents / limitCents) * 100);
      if (usedPercent === undefined) return null;
      const resetAtMs = parseResetAtMs(billingConfig.billingPeriodEnd);
      const remainingFraction = Math.max(0, Math.min(1, 1 - usedPercent / 100));
      const groups: GrokAcpQuotaGroup[] = [
        {
          family: "grok",
          name: "Grok Monthly Allowance",
          buckets: [
            {
              id: "grok-monthly-billing",
              window: "monthly",
              remainingFraction,
              ...(resetAtMs !== undefined ? { resetAtMs } : {}),
            },
          ],
        },
      ];
      const quota = markDisplayOnlyQuota({
        monthlyPercent: usedPercent,
        ...(resetAtMs !== undefined ? { monthlyResetAt: resetAtMs } : {}),
        creditsUsd: {
          used: usedCents / 100,
          limit: limitCents / 100,
          remaining: Math.max(0, (limitCents - usedCents) / 100),
          percent: usedPercent,
        },
        updatedAt: nowMs,
      });
      return { groups, quota };
    }
  }

  // Shape 3: Unified `groups[].buckets[]` (either top-level or under `command.data`).
  const rawGroups = Array.isArray(root.groups)
    ? root.groups
    : Array.isArray(asRecord(asRecord(root.command)?.data)?.groups)
      ? (asRecord(asRecord(root.command)?.data)?.groups as unknown[])
      : undefined;

  if (!rawGroups) return null;

  const groups: GrokAcpQuotaGroup[] = [];
  const customWindows: ProviderQuotaWindow[] = [];
  for (const item of rawGroups) {
    const g = asRecord(item);
    if (!g || !Array.isArray(g.buckets)) continue;
    const name = typeof g.name === "string" && g.name.trim() ? g.name.trim().slice(0, 100) : "Grok";
    const buckets: GrokAcpQuotaBucket[] = [];
    const seen = new Set<string>();
    for (const rawBucket of g.buckets) {
      const b = asRecord(rawBucket);
      if (!b) continue;
      const rawRemaining = typeof b.remainingFraction === "number"
        ? b.remainingFraction
        : typeof b.remaining_fraction === "number"
          ? b.remaining_fraction
          : undefined;
      if (rawRemaining === undefined || !Number.isFinite(rawRemaining)) continue;
      const rawWindow = typeof b.window === "string" ? b.window.trim().toLowerCase() : "other";
      const window: GrokAcpQuotaBucket["window"] =
        rawWindow === "5h" || rawWindow === "five_hour" ? "five_hour"
          : rawWindow === "weekly" ? "weekly"
            : rawWindow === "monthly" ? "monthly"
              : "other";
      const id = typeof b.id === "string" && b.id.trim() ? b.id.trim().slice(0, 100) : `${name}-${window}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const remainingFraction = Math.max(0, Math.min(1, rawRemaining));
      const resetAtMs = parseResetAtMs(b.resetAtMs ?? b.reset_time ?? b.resetAt);
      buckets.push({ id, window, remainingFraction, ...(resetAtMs !== undefined ? { resetAtMs } : {}) });
      customWindows.push({
        label: window === "weekly" ? `${name} (Weekly)` : window === "monthly" ? `${name} (Monthly)` : name,
        percent: (1 - remainingFraction) * 100,
        ...(resetAtMs !== undefined ? { resetAt: resetAtMs } : {}),
      });
    }
    if (buckets.length > 0) {
      groups.push({
        family: /grok/i.test(name) ? "grok" : "other",
        name,
        buckets,
      });
    }
  }
  if (groups.length === 0) return null;
  const quota = markDisplayOnlyQuota({ customWindows, updatedAt: nowMs });
  return { groups, quota };
}

export interface GrokQuotaProbeDeps {
  binary?: string;
  profileName?: string;
  profileRoot?: string;
  configDir?: string;
  provider?: Pick<OcxProviderConfig, "proxy" | "noProxy">;
  hostEnv?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  budgetMs?: number;
  createWorkspace?: () => Promise<AcpTurnWorkspace>;
  spawn?: AcpSpawnFn;
  reap?: (child: AcpChildProcess) => Promise<void>;
  runCli?: (
    binary: string,
    args: string[],
    options: { cwd: string; env: Record<string, string>; timeoutMs: number; signal?: AbortSignal },
  ) => Promise<BoundedCliResult>;
}

const DEFAULT_QUOTA_BUDGET_MS = 20_000;

/**
 * Run a bounded, profile-isolated `grok usage --json` quota probe.
 * Returns a structured `UnifiedGrokAcpQuota` with clean `ok` / `needs_login` / `not_eligible` /
 * `unavailable` / `error` status and never leaks raw CLI output into `detail`.
 */
/** True when JSON output proves the CLI executed a model turn (`num_turns > 0`). */
export function isModelTurnUsageOutput(rawInput: string | unknown): boolean {
  let rootValue: unknown = rawInput;
  if (typeof rawInput === "string") {
    const trimmed = rawInput.trim();
    if (!trimmed) return false;
    try {
      rootValue = JSON.parse(trimmed);
    } catch {
      return false;
    }
  }
  const root = asRecord(rootValue);
  if (!root) return false;
  return (typeof root.num_turns === "number" && root.num_turns > 0)
    || (typeof root.numTurns === "number" && root.numTurns > 0);
}

export async function probeGrokAcpQuota(deps: GrokQuotaProbeDeps = {}): Promise<UnifiedGrokAcpQuota> {
  const started = Date.now();
  const budgetMs = deps.budgetMs ?? DEFAULT_QUOTA_BUDGET_MS;
  const configDir = deps.configDir ?? getConfigDir();

  let profileName = deps.profileName;
  if (profileName === undefined) {
    try {
      profileName = grokProfileStore.selectedName(configDir);
    } catch {
      return {
        provider: GROK_ACP_PROVIDER_ID,
        profile: "default",
        status: "error",
        checkedAtMs: Date.now(),
        groups: [],
        detail: "Grok Build (ACP) profile selection file is unreadable.",
      };
    }
  }

  const makeFailure = (
    status: Exclude<GrokAcpQuotaStatus, "ok">,
    detail: string,
    source?: GrokAcpQuotaSource,
  ): UnifiedGrokAcpQuota => ({
    provider: GROK_ACP_PROVIDER_ID,
    profile: profileName,
    status,
    ...(source ? { source } : {}),
    checkedAtMs: Date.now(),
    groups: [],
    detail,
  });

  // A poller can outlive the request that started it, so this asks for the switches as they are now.
  if (disabledFeatures().has("grok-acp")) return makeFailure("unavailable", disabledProviderMessage(GROK_ACP_PROVIDER_ID));

  const binary = deps.binary ?? resolveGrokBinary(deps.hostEnv);
  const executable = binary ? readGrokExecutable(binary) : undefined;
  if (!executable) {
    return makeFailure("unavailable", GROK_ACP_INSTALL_HINT);
  }

  let profileDir: string | undefined;
  if (profileName !== "default") {
    try {
      const launch = launchForGrokProfile(profileName, {
        root: deps.profileRoot,
        requireSignedIn: false,
      });
      profileDir = launch.profileDir;
    } catch {
      return makeFailure("needs_login", GROK_NEEDS_LOGIN_MESSAGE);
    }
  }

  let workspace: AcpTurnWorkspace | undefined;
  let retainWorkspace = false;
  const runCli = deps.runCli ?? ((bin, args, opts) => {
    ensureGrokExitHook();
    return runBoundedCliCommand(bin, args, {
      label: GROK_ACP_DISPLAY_NAME,
      cwd: opts.cwd,
      env: opts.env,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      spawn: deps.spawn,
      reap: deps.reap,
      registry: deps.spawn ? undefined : grokProcessRegistry,
    });
  });

  try {
    workspace = await (deps.createWorkspace ?? (() => createPrivateTurnWorkspace({
      home: configDir,
      prefix: "ocx-grok-acp-",
      label: GROK_ACP_DISPLAY_NAME,
    })))();

    const offlineEnv = grokAcpProbeEnv(workspace, { hostEnv: deps.hostEnv, profileDir });
    const version = await probeGrokVersion(executable.path, async path => {
      const rem = Math.max(1, Math.min(5_000, budgetMs - (Date.now() - started)));
      const res = await runCli(path, ["--version"], {
        cwd: workspace!.dir,
        env: offlineEnv,
        timeoutMs: rem,
        signal: deps.signal,
      });
      return res.ok ? res.stdout : undefined;
    });
    if (!version.ok) {
      return makeFailure("unavailable", version.message);
    }

    const remaining = budgetMs - (Date.now() - started);
    if (remaining <= 0 || deps.signal?.aborted) {
      return makeFailure("unavailable", "Grok Build (ACP) usage probe timed out.");
    }

    const networkEnv = grokAcpNetworkEnv(workspace, deps.provider, {
      hostEnv: deps.hostEnv,
      profileDir,
    });
    const res = await runCli(executable.path, ["usage", "--json"], {
      cwd: workspace.dir,
      env: networkEnv,
      timeoutMs: remaining,
      signal: deps.signal,
    });
    if (res.spawnFailed || res.timedOut || res.aborted) {
      return makeFailure("unavailable", "Grok Build (ACP) usage probe could not complete.");
    }
    // Check model-turn sentinel BEFORE `!res.ok` so an exit-1 model turn never misclassifies model text.
    if (isModelTurnUsageOutput(res.stdout)) {
      return makeFailure(
        "error",
        "Grok Build (ACP) usage probe ran a model turn instead of returning usage.",
        "grok_usage_json",
      );
    }
    if (!res.ok) {
      const status = classifyGrokUsageFailure(res.stdout, res.stderr);
      const detail = status === "needs_login"
        ? GROK_NEEDS_LOGIN_MESSAGE
        : status === "not_eligible"
          ? GROK_NOT_ELIGIBLE_MESSAGE
          : "Grok Build (ACP) usage probe failed.";
      return makeFailure(status, detail, "grok_usage_json");
    }

    const parsed = parseGrokUsageOutput(res.stdout);
    if (!parsed) {
      const status = classifyGrokUsageFailure(res.stdout, res.stderr);
      const detail = status === "needs_login"
        ? GROK_NEEDS_LOGIN_MESSAGE
        : status === "not_eligible"
          ? GROK_NOT_ELIGIBLE_MESSAGE
          : "Grok Build (ACP) returned an unreadable usage payload.";
      return makeFailure(status, detail, "grok_usage_json");
    }

    return {
      provider: GROK_ACP_PROVIDER_ID,
      profile: profileName,
      status: "ok",
      source: "grok_usage_json",
      checkedAtMs: Date.now(),
      groups: parsed.groups,
      quota: parsed.quota,
    };
  } catch (error) {
    if (error instanceof AcpCleanupError) {
      retainWorkspace = true;
      return makeFailure("error", "Grok Build (ACP) could not confirm probe cleanup.");
    }
    return makeFailure("error", "Grok Build (ACP) usage probe failed.");
  } finally {
    if (workspace && !retainWorkspace) {
      await workspace.remove().catch(() => {});
    }
  }
}
