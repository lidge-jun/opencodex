/**
 * Official 0-turn quota probing and `rate_limit_event` observation for `Claude Code (SDK)`.
 *
 * Responsibilities:
 * - Parse Claude Code `rate_limit_event` frames (5h/7d windows, model-scoped windows, extra usage
 *   credits, reset epochs, rejection status) into the unified `ProviderQuota` shape.
 * - Parse 0-turn `claude auth status` / `get_usage` / status JSON or text output into normalized
 *   quota + `needs_login | not_eligible | quota_exhausted | ok | unavailable` + account identity
 *   (`email`, `organizationName`, `subscriptionTier`, `accountUuid`).
 * - Execute 0-turn per-profile quota & identity probes without ever sending a model turn or falling
 *   back from a named profile to the host's default macOS Keychain entry.
 */
import { execFile as nodeExecFile } from "node:child_process";
import { promisify } from "node:util";
import { isTestHomeGuardArmed } from "../../lib/test-home-guard";
import { detectClaudeCodeTokenAsync } from "../../oauth/local-token-detect";
import { readClaudeCliUsageQuota } from "../../providers/claude-cli-usage";
import {
  activeModelRefusals,
  claudeProfileUsageStatePath,
  claudeUsageStatePath,
  loadClaudeUsageSnapshot,
  readClaudeProfileUsageSnapshots,
  saveClaudeProfileUsageSnapshot,
  saveClaudeUsageSnapshot,
  type ClaudeProfileQuotaStatus,
} from "../../providers/claude-cli-usage-state";
import type { ProviderQuota, ProviderQuotaWindow } from "../../providers/quota-types";
import { baseScopedEnv } from "../coding-agent/turn";
import {
  DEFAULT_CLAUDE_CLI_PROFILE_NAME,
  readClaudeProfileLocalIdentity,
  readDefaultClaudeAccountUuid,
  readNamedProfileCredentialsAsync,
  recordClaudeCliProfileIdentity,
  type ClaudeCliAccountProfile,
  type ClaudeCliProfileIdentity,
} from "./account-profiles";
import { clearClaudeProfileHealth } from "./account-pool";
import { computeCanonicalClaudeIdentityKey, isClaudeAccountKey, isClaudeProfileCurrent } from "./profile-identity";
import { acquireClaudeProfileLease } from "./profile-leases";

export { computeCanonicalClaudeIdentityKey } from "./profile-identity";

const execFileAsync = promisify(nodeExecFile);
const STATUS_PROBE_TIMEOUT_MS = 8_000;

export type ClaudeQuotaProbeStatus = ClaudeProfileQuotaStatus;

export interface ClaudeRateLimitObservation {
  quota: Partial<ProviderQuota>;
  rejected: boolean;
  resetAt?: number;
  status: "ok" | "quota_exhausted";
  /** `"model"` when the event targets a model-scoped bucket (e.g. `seven_day_opus`), never account-wide. */
  scope: "account" | "model";
  modelFamily?: string;
}

export interface ClaudeParsedUsageOutput {
  status: ClaudeQuotaProbeStatus;
  quota?: ProviderQuota;
  identity?: ClaudeCliProfileIdentity;
  resetAt?: number;
  detail?: string;
}

export interface ClaudeProfileProbeResult {
  profileName: string;
  identityKey?: string;
  status: ClaudeQuotaProbeStatus;
  quota?: ProviderQuota;
  identity: ClaudeCliProfileIdentity;
  checkedAt: number;
  resetAt?: number;
  detail?: string;
}

export interface ClaudeProfileProbeDeps {
  now?: () => number;
  configDir?: string;
  statePath?: string;
  profileStatePath?: string;
  /** Override 0-turn CLI binary lookup (`claude`). */
  binary?: string | null;
  /** Override 0-turn `claude auth status` / usage command execution. */
  execStatus?: (binary: string, args: string[], env: Record<string, string>) => Promise<{ stdout: string; stderr: string; exitCode: number }>;
  /** Override official usage endpoint read (same reader used by usage-admission). */
  probeUsageEndpoint?: (accessToken: string) => Promise<ProviderQuota | null>;
  /** Override local default-profile token lookup (for tests without Keychain). */
  detectDefaultToken?: () => Promise<{ access: string; refresh?: string } | null>;
  /** Override named-profile macOS Keychain lookup (for tests). */
  readNamedKeychainService?: (serviceName: string) => Promise<string | null>;
  /** Override home directory when reading default `~/.claude.json` (for tests). */
  defaultHomeDir?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const n = Number(value.trim());
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function normalizePercent(raw: unknown, allowUnitRatio = false): number | undefined {
  const n = toFiniteNumber(raw);
  if (n === undefined || n < 0) return undefined;
  // `rate_limit_event` reports 0..1 ratios (e.g. 0.42 or 1.0); usage/status outputs report 0..100 percents.
  const pct = allowUnitRatio && n > 0 && n <= 1 ? n * 100 : n;
  return Math.max(0, Math.min(100, Math.round(pct * 10) / 10));
}

function normalizeResetMs(raw: unknown): number | undefined {
  const n = toFiniteNumber(raw);
  if (n !== undefined && n > 0) {
    return n > 1e12 ? Math.round(n) : Math.round(n * 1000);
  }
  const str = asNonEmptyString(raw);
  if (str) {
    const parsed = Date.parse(str);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function parseExtraUsageState(
  raw: Record<string, unknown> | undefined,
  overageStatus?: string,
): "enabled" | "disabled" | "exhausted" | undefined {
  const lowerOverage = overageStatus?.toLowerCase();
  if (lowerOverage === "rejected" || lowerOverage === "exhausted") return "exhausted";
  if (lowerOverage === "disabled") return "disabled";
  if (raw) {
    if (raw.is_enabled === false || raw.enabled === false) return "disabled";
    const monthlyLimit = toFiniteNumber(raw.monthly_limit ?? raw.monthlyLimit ?? raw.limit);
    const usedCredits = toFiniteNumber(raw.used_credits ?? raw.usedCredits ?? raw.used);
    const utilization = normalizePercent(raw.utilization);
    if (
      (monthlyLimit !== undefined && monthlyLimit <= 0)
      || (monthlyLimit !== undefined && monthlyLimit > 0 && usedCredits !== undefined && (usedCredits / monthlyLimit) * 100 >= 100)
      || (utilization !== undefined && utilization >= 100)
    ) {
      return "exhausted";
    }
    if (raw.is_enabled === true || raw.enabled === true) return "enabled";
  }
  if (lowerOverage === "allowed" || lowerOverage === "allowed_warning") return "enabled";
  return undefined;
}

function extractWindow(obj: unknown, allowUnitRatio: boolean): { percent?: number; resetAt?: number } | undefined {
  const rec = asRecord(obj);
  if (!rec) return undefined;
  const percent = normalizePercent(rec.utilization ?? rec.percent ?? rec.used_percent ?? rec.usedPercent, allowUnitRatio);
  const resetAt = normalizeResetMs(rec.resets_at ?? rec.resetsAt ?? rec.reset_at ?? rec.resetAt);
  if (percent === undefined && resetAt === undefined) return undefined;
  return { ...(percent !== undefined ? { percent } : {}), ...(resetAt !== undefined ? { resetAt } : {}) };
}

function modelFamilyFromRateLimitType(rateLimitType: string | undefined): { family: string; label: string } | undefined {
  if (!rateLimitType) return undefined;
  const lower = rateLimitType.toLowerCase();
  if (lower === "seven_day_overage_included" || lower.includes("fable")) return { family: "fable", label: "Fable" };
  if (lower.includes("opus")) return { family: "opus", label: "Opus" };
  if (lower.includes("sonnet")) return { family: "sonnet", label: "Sonnet" };
  if (lower.includes("haiku")) return { family: "haiku", label: "Haiku" };
  return undefined;
}

function parseWindowsIntoQuota(
  container: Record<string, unknown>,
  now: number,
  allowUnitRatio = false,
): Partial<ProviderQuota> {
  const quota: Partial<ProviderQuota> = { updatedAt: now };
  const customWindows: ProviderQuotaWindow[] = [];

  const fiveHour = extractWindow(container.five_hour ?? container.fiveHour, allowUnitRatio);
  if (fiveHour) {
    if (fiveHour.percent !== undefined) quota.fiveHourPercent = fiveHour.percent;
    if (fiveHour.resetAt !== undefined) quota.fiveHourResetAt = fiveHour.resetAt;
  }

  const sevenDay = extractWindow(container.seven_day ?? container.sevenDay ?? container.weekly, allowUnitRatio);
  if (sevenDay) {
    if (sevenDay.percent !== undefined) quota.weeklyPercent = sevenDay.percent;
    if (sevenDay.resetAt !== undefined) quota.weeklyResetAt = sevenDay.resetAt;
  }

  const rateLimitType = asNonEmptyString(container.rateLimitType ?? container.rate_limit_type)?.toLowerCase();
  const directPercent = normalizePercent(container.utilization ?? container.percent, allowUnitRatio);
  const directReset = normalizeResetMs(container.resetsAt ?? container.resets_at);
  if (rateLimitType && (directPercent !== undefined || directReset !== undefined)) {
    const modelTarget = modelFamilyFromRateLimitType(rateLimitType);
    if (modelTarget) {
      if (directPercent !== undefined) {
        customWindows.push({
          label: modelTarget.label,
          scope: "model",
          percent: directPercent,
          ...(directReset ? { resetAt: directReset } : {}),
        });
      }
    } else if (rateLimitType === "five_hour" || rateLimitType === "5h") {
      if (directPercent !== undefined) quota.fiveHourPercent = directPercent;
      if (directReset !== undefined) quota.fiveHourResetAt = directReset;
    } else if (rateLimitType === "seven_day" || rateLimitType === "7d" || rateLimitType === "weekly") {
      if (directPercent !== undefined) quota.weeklyPercent = directPercent;
      if (directReset !== undefined) quota.weeklyResetAt = directReset;
    }
  }

  const modelKeys: Array<[string, string]> = [
    ["seven_day_overage_included", "Fable"],
    ["seven_day_opus", "Opus"],
    ["seven_day_sonnet", "Sonnet"],
    ["seven_day_fable", "Fable"],
    ["seven_day_haiku", "Haiku"],
  ];
  for (const [key, label] of modelKeys) {
    const win = extractWindow(container[key], allowUnitRatio);
    if (win?.percent !== undefined) {
      customWindows.push({ label, scope: "model", percent: win.percent, ...(win.resetAt ? { resetAt: win.resetAt } : {}) });
    }
  }

  if (Array.isArray(container.windows)) {
    for (const entry of container.windows) {
      const rec = asRecord(entry);
      if (!rec) continue;
      const label = asNonEmptyString(rec.label ?? rec.name ?? rec.type);
      const win = extractWindow(rec, allowUnitRatio);
      if (!label || win?.percent === undefined) continue;
      const lower = label.toLowerCase();
      if (lower === "5h" || lower === "five_hour" || lower.includes("5-hour") || lower.includes("5 hour")) {
        quota.fiveHourPercent = win.percent;
        if (win.resetAt) quota.fiveHourResetAt = win.resetAt;
      } else if (lower === "7d" || lower === "seven_day" || lower === "weekly" || lower.includes("7-day") || lower.includes("7 day")) {
        quota.weeklyPercent = win.percent;
        if (win.resetAt) quota.weeklyResetAt = win.resetAt;
      } else {
        customWindows.push({
          label,
          scope: rec.scope === "model" ? "model" : undefined,
          percent: win.percent,
          ...(win.resetAt ? { resetAt: win.resetAt } : {}),
        });
      }
    }
  }

  if (customWindows.length > 0) quota.customWindows = customWindows;

  const extra = parseExtraUsageState(
    asRecord(container.extra_usage ?? container.extraUsage),
    asNonEmptyString(container.overageStatus ?? container.overage_status),
  );
  if (extra) quota.claudeExtraUsage = extra;

  return quota;
}

/**
 * Parse a Claude Code `rate_limit_event` frame into unified `ProviderQuota` fields + rejection state.
 * Only `status === "rejected"` marks the turn/account rejected — `status: "allowed"` with
 * `overageStatus: "rejected"` simply means paid overage is off on a healthy account.
 * Model-scoped buckets (`seven_day_opus`, `seven_day_sonnet`, etc.) populate `customWindows`
 * and `scope: "model"` without ever setting account-wide `weeklyPercent = 100`.
 */
export function parseClaudeRateLimitEvent(
  message: Record<string, unknown>,
  now = Date.now(),
): ClaudeRateLimitObservation | null {
  const info = asRecord(message.rate_limit_info) ?? (message.type === "rate_limit_event" ? message : undefined);
  if (!info) return null;
  const statusStr = asNonEmptyString(info.status)?.toLowerCase();
  const rejected = statusStr === "rejected";
  const primaryReset = normalizeResetMs(info.resetsAt ?? info.resets_at);
  const overageReset = normalizeResetMs(info.overageResetsAt ?? info.overage_resets_at);
  const resetAt = rejected
    ? (primaryReset !== undefined && overageReset !== undefined
        ? Math.min(primaryReset, overageReset)
        : (primaryReset ?? overageReset))
    : primaryReset;
  const quota = parseWindowsIntoQuota(info, now, true);

  const rlType = asNonEmptyString(info.rateLimitType ?? info.rate_limit_type)?.toLowerCase();
  const modelTarget = modelFamilyFromRateLimitType(rlType);

  // If rejected with no explicit utilization on the window, reflect 100% on the exact bucket only.
  if (rejected) {
    if (modelTarget) {
      const existing = quota.customWindows ?? [];
      const hasModel = existing.some(w => w.scope === "model" && w.label.toLowerCase() === modelTarget.family);
      if (!hasModel) {
        quota.customWindows = [
          ...existing,
          { label: modelTarget.label, scope: "model", percent: 100, ...(resetAt ? { resetAt } : {}) },
        ];
      } else {
        quota.customWindows = existing.map(w => (
          w.scope === "model" && w.label.toLowerCase() === modelTarget.family
            ? { ...w, percent: Math.max(w.percent, 100), ...(resetAt ? { resetAt: w.resetAt ?? resetAt } : {}) }
            : w
        ));
      }
    } else if (rlType === "five_hour" || rlType === "5h") {
      if (quota.fiveHourPercent === undefined) {
        quota.fiveHourPercent = 100;
        if (resetAt) quota.fiveHourResetAt = resetAt;
      }
    } else if (rlType === "seven_day" || rlType === "7d" || rlType === "weekly") {
      if (quota.weeklyPercent === undefined) {
        quota.weeklyPercent = 100;
        if (resetAt) quota.weeklyResetAt = resetAt;
      }
    }
  }

  const hasAnySignal = rejected
    || quota.fiveHourPercent !== undefined
    || quota.weeklyPercent !== undefined
    || (quota.customWindows?.length ?? 0) > 0
    || quota.claudeExtraUsage !== undefined;
  if (!hasAnySignal) return null;

  const accountPlanExhausted = (quota.fiveHourPercent ?? 0) >= 100 || (quota.weeklyPercent ?? 0) >= 100;
  // A rejection belongs to the bucket it names. Its reset says nothing about another window that
  // happens to be full in the same event, and that window blocks through its own measurement.
  const scope: "account" | "model" = modelTarget && (rejected || !accountPlanExhausted) ? "model" : "account";
  const status: "ok" | "quota_exhausted" = accountPlanExhausted || (rejected && scope === "account")
    ? "quota_exhausted"
    : "ok";

  return {
    quota,
    rejected,
    ...(resetAt !== undefined ? { resetAt } : {}),
    status,
    scope,
    ...(scope === "model" && modelTarget ? { modelFamily: modelTarget.family } : {}),
  };
}

function mergeQuotaFields(base: ProviderQuota | undefined, delta: Partial<ProviderQuota>, now: number): ProviderQuota {
  const merged: ProviderQuota = {
    ...(base ?? {}),
    ...delta,
    updatedAt: delta.updatedAt ?? now,
  };
  if (base?.customWindows && delta.customWindows) {
    const byLabel = new Map<string, ProviderQuotaWindow>();
    for (const w of base.customWindows) byLabel.set(w.label.toLowerCase(), w);
    for (const w of delta.customWindows) byLabel.set(w.label.toLowerCase(), w);
    merged.customWindows = [...byLabel.values()];
  }
  return merged;
}

/**
 * Parse 0-turn `claude auth status` / `get_usage` JSON or text output into unified quota,
 * status (`ok | needs_login | not_eligible | quota_exhausted | unavailable`), and identity.
 */
export function parseClaudeUsageStatusOutput(raw: string, now = Date.now()): ClaudeParsedUsageOutput {
  const trimmed = raw.trim();
  if (!trimmed) return { status: "unavailable", detail: "Empty status output." };

  let parsedJson: Record<string, unknown> | undefined;
  try {
    const json: unknown = JSON.parse(trimmed);
    parsedJson = asRecord(json);
  } catch { /* Fall through to text parser. */ }

  if (parsedJson) {
    const identity: ClaudeCliProfileIdentity = {};
    const accountRec = asRecord(parsedJson.account ?? parsedJson.oauthAccount) ?? parsedJson;
    const email = asNonEmptyString(accountRec.email ?? accountRec.emailAddress ?? parsedJson.email);
    const org = asNonEmptyString(accountRec.orgName ?? accountRec.organizationName ?? parsedJson.orgName ?? parsedJson.organizationName);
    const tier = asNonEmptyString(
      accountRec.subscriptionType ?? accountRec.subscriptionTier ?? accountRec.plan ?? accountRec.rateLimitTier
      ?? parsedJson.subscriptionType ?? parsedJson.plan ?? parsedJson.billingType,
    );
    const accountUuid = asNonEmptyString(accountRec.accountUuid ?? accountRec.uuid ?? parsedJson.accountUuid);
    if (email) identity.email = email;
    if (org) identity.organizationName = org;
    if (tier) identity.subscriptionTier = tier;
    if (accountUuid) identity.accountUuid = accountUuid;

    if (parsedJson.loggedIn === false || parsedJson.authenticated === false) {
      return {
        status: "needs_login",
        ...(Object.keys(identity).length > 0 ? { identity } : {}),
        detail: asNonEmptyString(parsedJson.message ?? parsedJson.error) ?? "Claude Code is not logged in.",
      };
    }

    const errText = asNonEmptyString(parsedJson.error ?? parsedJson.message ?? parsedJson.reason) ?? "";
    if (/not eligible|does not have access|subscription required|plan does not include|organization.*disabled/i.test(errText)) {
      return {
        status: "not_eligible",
        ...(Object.keys(identity).length > 0 ? { identity } : {}),
        detail: errText,
      };
    }

    const usageRoot = asRecord(parsedJson.usage ?? parsedJson.rate_limits ?? parsedJson.quota) ?? parsedJson;
    const partial = parseWindowsIntoQuota(usageRoot, now);
    const hasQuota = partial.fiveHourPercent !== undefined
      || partial.weeklyPercent !== undefined
      || (partial.customWindows?.length ?? 0) > 0
      || partial.claudeExtraUsage !== undefined;
    const quota = hasQuota ? ({ ...partial, updatedAt: now } as ProviderQuota) : undefined;
    const resetAt = quota?.fiveHourResetAt ?? quota?.weeklyResetAt;
    const exhausted = Boolean(
      quota
      && quota.claudeExtraUsage !== "enabled"
      && ((quota.fiveHourPercent ?? 0) >= 100 || (quota.weeklyPercent ?? 0) >= 100),
    ) || /usage limit|rate limit|quota exhausted|out of usage/i.test(errText);

    return {
      status: exhausted ? "quota_exhausted" : "ok",
      ...(quota ? { quota } : {}),
      ...(Object.keys(identity).length > 0 ? { identity } : {}),
      ...(resetAt ? { resetAt } : {}),
    };
  }

  // Structured text fallback (e.g. human-readable `claude auth status` output).
  if (/not logged in|please run \/login|login expired|no credentials|unauthenticated/i.test(trimmed)) {
    return { status: "needs_login", detail: trimmed.slice(0, 200) };
  }
  if (/not eligible|subscription required|does not have access|plan does not include/i.test(trimmed)) {
    return { status: "not_eligible", detail: trimmed.slice(0, 200) };
  }
  const identity: ClaudeCliProfileIdentity = {};
  const emailMatch = /\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/.exec(trimmed);
  if (emailMatch?.[1]) identity.email = emailMatch[1];
  const orgMatch = /(?:organization|org)\s*:\s*([^\n\r]+)/i.exec(trimmed);
  if (orgMatch?.[1]?.trim()) identity.organizationName = orgMatch[1].trim().slice(0, 120);
  const planMatch = /(?:subscription|plan|tier)\s*:\s*([^\n\r]+)/i.exec(trimmed);
  if (planMatch?.[1]?.trim()) identity.subscriptionTier = planMatch[1].trim().slice(0, 64);

  const partial: Partial<ProviderQuota> = { updatedAt: now };
  const fiveHourMatch = /(?:5\s*-?\s*hour|5h|session)[^0-9\n]{0,24}(\d{1,3}(?:\.\d+)?)\s*%/i.exec(trimmed);
  if (fiveHourMatch?.[1]) partial.fiveHourPercent = normalizePercent(fiveHourMatch[1]);
  const weeklyMatch = /(?:7\s*-?\s*day|7d|weekly)[^0-9\n]{0,24}(\d{1,3}(?:\.\d+)?)\s*%/i.exec(trimmed);
  if (weeklyMatch?.[1]) partial.weeklyPercent = normalizePercent(weeklyMatch[1]);
  const hasQuota = partial.fiveHourPercent !== undefined || partial.weeklyPercent !== undefined;
  const quota = hasQuota ? ({ ...partial, updatedAt: now } as ProviderQuota) : undefined;
  const exhausted = Boolean(
    (quota?.fiveHourPercent ?? 0) >= 100
    || (quota?.weeklyPercent ?? 0) >= 100
    || /hit.*limit|reached.*limit|usage limit|out of (?:extra usage|usage credits)/i.test(trimmed),
  );
  if (hasQuota || Object.keys(identity).length > 0 || /logged in|authenticated/i.test(trimmed)) {
    return {
      status: exhausted ? "quota_exhausted" : "ok",
      ...(quota ? { quota } : {}),
      ...(Object.keys(identity).length > 0 ? { identity } : {}),
    };
  }
  return { status: "unavailable", detail: trimmed.slice(0, 200) };
}

function buildStatusProbeEnv(profile: ClaudeCliAccountProfile): Record<string, string> {
  const env: Record<string, string> = {
    ...baseScopedEnv(),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
    CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    CLAUDE_CODE_ENTRYPOINT: "opencodex",
  };
  if (process.env.USER) env.USER = process.env.USER;
  if (!profile.isDefault && profile.configDir) {
    env.CLAUDE_CONFIG_DIR = profile.configDir;
  } else if (profile.isDefault && process.env.CLAUDE_CONFIG_DIR?.trim()) {
    env.CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR.trim();
  }
  return env;
}

async function defaultExecStatus(
  binary: string,
  args: string[],
  env: Record<string, string>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync(binary, args, {
      env,
      timeout: STATUS_PROBE_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    });
    return { stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: unknown; stderr?: unknown; code?: unknown };
    return {
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr: typeof e.stderr === "string" ? e.stderr : "",
      exitCode: typeof e.code === "number" ? e.code : 1,
    };
  }
}

function isQuotaExhausted(quota: ProviderQuota | undefined, now: number): { exhausted: boolean; resetAt?: number } {
  if (!quota || quota.claudeExtraUsage === "enabled") return { exhausted: false };
  const windows = [
    { percent: quota.fiveHourPercent, resetAt: quota.fiveHourResetAt },
    { percent: quota.weeklyPercent, resetAt: quota.weeklyResetAt },
  ].filter(w => typeof w.percent === "number" && w.percent >= 100 && (w.resetAt === undefined || w.resetAt > now));
  if (windows.length === 0) return { exhausted: false };
  const resets = windows.map(w => w.resetAt).filter((r): r is number => typeof r === "number" && Number.isFinite(r));
  return { exhausted: true, ...(resets.length > 0 ? { resetAt: Math.max(...resets) } : {}) };
}

/**
 * Record an in-band `rate_limit_event` observation for a specific profile synchronously into its
 * per-profile quota snapshot (merging with any existing windows and preserving active refusals).
 *
 * Writes to the default `claude-usage-admission.json` ONLY when `canonicalIdentityKey` is a real
 * 64-hex hashed account key (never a synthetic `"profile:default"` string that would clobber the
 * signed-in identity record) and `statePath` is consistent with the caller's isolation scope.
 */
export function recordClaudeProfileRateLimitObservation(
  profileName: string,
  canonicalIdentityKey: string | undefined,
  observation: ClaudeRateLimitObservation,
  options: { statePath?: string; profileStatePath?: string; now?: number } = {},
): void {
  const now = options.now ?? Date.now();
  const profilePath = claudeProfileUsageStatePath(options.profileStatePath);
  const existing = readClaudeProfileUsageSnapshots(profilePath, profileName)[0];
  // Nothing ties a reading of an unknown account to the known one already on record.
  if (!canonicalIdentityKey && existing && isClaudeAccountKey(existing.identity)) return;
  const resolvedIdentity = canonicalIdentityKey ?? existing?.identity ?? `profile:${profileName}`;
  const sameAccount = existing !== undefined && existing.identity === resolvedIdentity;
  if (existing && !sameAccount) {
    clearClaudeProfileHealth(profileName);
  }
  const mergedQuota = mergeQuotaFields(sameAccount ? existing.quota : undefined, observation.quota, now);
  const existingRefusal = sameAccount && existing.refusalUntil && existing.refusalUntil > now
    ? existing.refusalUntil
    : undefined;
  // Model-scoped exhaustion (e.g. Opus only) never sets an account-wide refusalUntil.
  const isModelScoped = observation.scope === "model";
  const newRefusal = !isModelScoped && observation.rejected && observation.resetAt && observation.resetAt > now
    ? observation.resetAt
    : undefined;
  const refusalUntil = existingRefusal !== undefined && newRefusal !== undefined
    ? Math.max(existingRefusal, newRefusal)
    : (newRefusal ?? existingRefusal);
  const status: ClaudeProfileQuotaStatus = observation.status === "quota_exhausted" || refusalUntil !== undefined
    ? "quota_exhausted"
    : "ok";

  const newModelRefusal = observation.modelFamily && observation.rejected && observation.resetAt
    ? { modelRefusals: { [observation.modelFamily]: observation.resetAt } }
    : undefined;
  const modelRefusals = activeModelRefusals([sameAccount ? existing : undefined, newModelRefusal], now);

  saveClaudeProfileUsageSnapshot(profilePath, profileName, {
    identity: resolvedIdentity,
    checkedAt: now,
    quota: mergedQuota,
    status,
    ...(refusalUntil !== undefined ? { refusalUntil } : {}),
    ...modelRefusals,
  });

  const canWriteDefaultFile = profileName === DEFAULT_CLAUDE_CLI_PROFILE_NAME
    && typeof canonicalIdentityKey === "string"
    && isClaudeAccountKey(canonicalIdentityKey)
    && (options.profileStatePath === undefined || options.statePath !== undefined);
  if (canWriteDefaultFile) {
    saveClaudeUsageSnapshot(claudeUsageStatePath(options.statePath), {
      identity: canonicalIdentityKey,
      checkedAt: now,
      quota: mergedQuota,
      ...(refusalUntil !== undefined ? { refusalUntil } : {}),
      ...modelRefusals,
    });
  }
}

/** Key of the account signed in to this profile now, from the same local sources a probe starts from. */
async function readSignedInKey(profile: ClaudeCliAccountProfile, deps: ClaudeProfileProbeDeps): Promise<string | undefined> {
  if (profile.isDefault) {
    const accountUuid = readDefaultClaudeAccountUuid({
      configDir: deps.defaultHomeDir ? undefined : profile.configDir,
      homeDir: deps.defaultHomeDir,
    });
    if (accountUuid) return computeCanonicalClaudeIdentityKey(accountUuid);
    const cred = await (deps.detectDefaultToken ?? detectClaudeCodeTokenAsync)().catch(() => null);
    return computeCanonicalClaudeIdentityKey(undefined, cred?.access ? cred.refresh : undefined);
  }
  if (!profile.configDir) return undefined;
  const { accountUuid } = readClaudeProfileLocalIdentity(profile.configDir);
  if (accountUuid) return computeCanonicalClaudeIdentityKey(accountUuid);
  const cred = await readNamedProfileCredentialsAsync(profile.configDir, {
    readKeychainService: deps.readNamedKeychainService,
  });
  return computeCanonicalClaudeIdentityKey(undefined, cred?.credentials.refresh);
}

/** A result that belongs to no current account. Nothing is saved from it. */
function discardedProbe(profile: ClaudeCliAccountProfile, checkedAt: number, detail: string): ClaudeProfileProbeResult {
  return { profileName: profile.name, status: "unavailable", identity: {}, checkedAt, detail };
}

/**
 * Official 0-turn quota & identity probe for one `Claude Code (SDK)` profile.
 * Never sends a model prompt/turn, and never falls back to default macOS Keychain for named profiles.
 * Saves nothing when the profile was replaced or signed in to another account in the meantime.
 */
export async function probeClaudeProfileQuota(
  profile: ClaudeCliAccountProfile,
  deps: ClaudeProfileProbeDeps = {},
): Promise<ClaudeProfileProbeResult> {
  const now = (deps.now ?? Date.now)();
  const hasInjectedDeps = Boolean(deps.execStatus || deps.probeUsageEndpoint || deps.detectDefaultToken);

  if (isTestHomeGuardArmed() && !hasInjectedDeps && profile.isDefault) {
    return {
      profileName: profile.name,
      status: "unavailable",
      identity: profile.identity,
      checkedAt: now,
      detail: "Skipped real OS credential probe under test home guard.",
    };
  }

  using lease = acquireClaudeProfileLease(profile);
  if (!lease) return discardedProbe(profile, now, "The profile was removed or replaced.");
  const startingKey = await readSignedInKey(profile, deps);

  let identity: ClaudeCliProfileIdentity = { ...profile.identity };
  let liveAccountUuid: string | undefined;
  if (!profile.isDefault && profile.configDir) {
    const local = readClaudeProfileLocalIdentity(profile.configDir);
    liveAccountUuid = local.accountUuid;
    identity = {
      email: local.email ?? identity.email,
      organizationName: local.organizationName ?? identity.organizationName,
      subscriptionTier: local.subscriptionTier ?? identity.subscriptionTier,
      accountUuid: local.accountUuid ?? identity.accountUuid,
    };
  }

  // Step 1: Strictly isolated credential read (named profiles NEVER fall back to default Keychain).
  let accessToken: string | undefined;
  let refreshSeed: string | undefined;
  if (profile.isDefault) {
    const cred = await (deps.detectDefaultToken ?? detectClaudeCodeTokenAsync)().catch(() => null);
    if (cred?.access) {
      accessToken = cred.access;
      refreshSeed = cred.refresh;
    }
    // Use the exact same default `~/.claude.json` / `CLAUDE_CONFIG_DIR/.claude.json` resolver
    // as `usage-admission.ts` so both paths always produce the identical canonical identity key.
    // Live `.claude.json` accountUuid always takes precedence over cached profile metadata.
    const defaultUuid = readDefaultClaudeAccountUuid({
      configDir: deps.defaultHomeDir ? undefined : profile.configDir,
      homeDir: deps.defaultHomeDir,
    });
    if (defaultUuid) {
      liveAccountUuid = defaultUuid;
      identity.accountUuid = defaultUuid;
    }
    const defaultDir = profile.configDir || process.env.CLAUDE_CONFIG_DIR?.trim();
    if (defaultDir && !isTestHomeGuardArmed()) {
      const local = readClaudeProfileLocalIdentity(defaultDir);
      if (local.accountUuid && !liveAccountUuid) liveAccountUuid = local.accountUuid;
      identity = {
        email: local.email ?? identity.email,
        organizationName: local.organizationName ?? identity.organizationName,
        subscriptionTier: local.subscriptionTier ?? identity.subscriptionTier,
        accountUuid: local.accountUuid ?? identity.accountUuid,
      };
    }
  } else if (profile.configDir) {
    const credRead = await readNamedProfileCredentialsAsync(profile.configDir, {
      readKeychainService: deps.readNamedKeychainService,
    });
    if (credRead) {
      accessToken = credRead.credentials.access;
      refreshSeed = credRead.credentials.refresh;
      if (credRead.subscriptionTier && !identity.subscriptionTier) {
        identity.subscriptionTier = credRead.subscriptionTier;
      }
    }
  }

  // Step 2: Optional 0-turn `claude auth status` probe for authoritative login & email/org/tier.
  let cliStatus: ClaudeParsedUsageOutput | undefined;
  const binary = deps.binary !== undefined ? deps.binary : "claude";
  if (binary && (deps.execStatus || !isTestHomeGuardArmed())) {
    const runStatus = deps.execStatus ?? defaultExecStatus;
    const env = buildStatusProbeEnv(profile);
    const out = await runStatus(binary, ["auth", "status"], env).catch(() => null);
    if (out) {
      const combined = out.stdout.trim() || out.stderr.trim();
      if (combined) {
        cliStatus = parseClaudeUsageStatusOutput(combined, now);
        if (cliStatus.identity) {
          identity = {
            email: cliStatus.identity.email ?? identity.email,
            organizationName: cliStatus.identity.organizationName ?? identity.organizationName,
            subscriptionTier: cliStatus.identity.subscriptionTier ?? identity.subscriptionTier,
            accountUuid: cliStatus.identity.accountUuid ?? identity.accountUuid,
          };
        }
      }
    }
  }

  // Step 3: Official 0-turn usage endpoint read when we have an isolated token.
  let quota: ProviderQuota | undefined = cliStatus?.quota;
  if (accessToken && cliStatus?.status !== "needs_login" && cliStatus?.status !== "not_eligible") {
    try {
      const endpointQuota = await (deps.probeUsageEndpoint ?? readClaudeCliUsageQuota)(accessToken);
      if (endpointQuota) {
        quota = mergeQuotaFields(quota, endpointQuota, now);
      }
    } catch { /* Unavailable endpoint preserves any CLI status reading. */ }
  }

  // Build canonical identity key strictly from live data (live .claude.json / auth status UUID,
  // else live refresh token), never falling back to stale saved settings metadata.
  // The CLI's own answer comes last, because admission and the pool key the account without it.
  const canonicalIdentityKey = computeCanonicalClaudeIdentityKey(liveAccountUuid, refreshSeed)
    ?? computeCanonicalClaudeIdentityKey(cliStatus?.identity?.accountUuid);
  const identityKey = canonicalIdentityKey ?? computeCanonicalClaudeIdentityKey(`profile:${profile.name}`)!;

  // Nothing awaits between these checks and the writes below.
  if (await readSignedInKey(profile, deps) !== startingKey) {
    return discardedProbe(profile, now, "The signed-in account changed during the check. Refresh again.");
  }
  if (!isClaudeProfileCurrent(profile)) {
    return discardedProbe(profile, now, "The profile was removed or replaced.");
  }

  // Persist extracted identity (never secrets) so displayLabel shows email/org/tier immediately.
  if (identity.email || identity.organizationName || identity.subscriptionTier || identity.accountUuid) {
    try {
      recordClaudeCliProfileIdentity(profile.name, identity, deps.configDir, now);
    } catch { /* best-effort identity persistence */ }
  }

  let status: ClaudeQuotaProbeStatus;
  let resetAt: number | undefined = cliStatus?.resetAt;
  let detail: string | undefined = cliStatus?.detail;

  if (cliStatus?.status === "not_eligible") {
    status = "not_eligible";
  } else if (cliStatus?.status === "needs_login" || (!accessToken && cliStatus?.status !== "ok" && !quota)) {
    status = "needs_login";
    detail = detail ?? "Claude Code profile is not signed in.";
  } else {
    const ex = isQuotaExhausted(quota, now);
    if (ex.exhausted || cliStatus?.status === "quota_exhausted") {
      status = "quota_exhausted";
      resetAt = ex.resetAt ?? resetAt;
    } else if (quota || cliStatus?.status === "ok" || accessToken) {
      status = "ok";
    } else {
      status = "unavailable";
    }
  }

  // Merge existing refusal cooldown ONLY when the probed account matches the previous identity.
  // A login switch to a different account clears any prior account's refusal & in-memory cooldown!
  const profilePath = claudeProfileUsageStatePath(deps.profileStatePath);
  const existing = readClaudeProfileUsageSnapshots(profilePath, profile.name)[0];
  const sameAccount = existing !== undefined && existing.identity === identityKey;
  if (existing && !sameAccount) {
    clearClaudeProfileHealth(profile.name);
  }
  // Only a limit the CLI reported is a refusal. Measured exhaustion is judged from the saved windows, so
  // paid extra usage or a top-up can open the account again.
  const refusalUntil = sameAccount && existing.refusalUntil && existing.refusalUntil > now
    ? existing.refusalUntil
    : undefined;

  saveClaudeProfileUsageSnapshot(profilePath, profile.name, {
    identity: identityKey,
    checkedAt: now,
    status,
    ...(quota ? { quota } : {}),
    ...(refusalUntil !== undefined ? { refusalUntil } : {}),
    ...activeModelRefusals([sameAccount ? existing : undefined], now),
    ...(detail ? { detail } : {}),
  });

  const canWriteDefaultFile = profile.isDefault
    && Boolean(quota)
    && Boolean(canonicalIdentityKey)
    && (deps.profileStatePath === undefined || deps.statePath !== undefined);
  if (canWriteDefaultFile && quota && canonicalIdentityKey) {
    // Also preserve an active refusal from the default admission file ONLY when the identity matches.
    const defaultPath = claudeUsageStatePath(deps.statePath);
    const defaultExisting = loadClaudeUsageSnapshot(defaultPath);
    const sameDefault = defaultExisting?.identity === canonicalIdentityKey ? defaultExisting : undefined;
    const sameDefaultRefusal = sameDefault?.refusalUntil && sameDefault.refusalUntil > now
      ? sameDefault.refusalUntil
      : undefined;
    const defaultRefusal = sameDefaultRefusal !== undefined && refusalUntil !== undefined
      ? Math.max(sameDefaultRefusal, refusalUntil)
      : (sameDefaultRefusal ?? refusalUntil);
    saveClaudeUsageSnapshot(defaultPath, {
      identity: canonicalIdentityKey,
      checkedAt: now,
      quota,
      ...(defaultRefusal !== undefined ? { refusalUntil: defaultRefusal } : {}),
      ...activeModelRefusals([sameDefault, sameAccount ? existing : undefined], now),
    });
  }

  return {
    profileName: profile.name,
    identityKey,
    status,
    ...(quota ? { quota } : {}),
    identity,
    checkedAt: now,
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(detail ? { detail } : {}),
  };
}
