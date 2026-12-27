/**
 * Unified quota backend projection (`GET /api/unified-quotas`, schema `ocx.unified-quotas/1`).
 *
 * Projects all existing quota stores without mutating or growing `src/providers/quota.ts`:
 * - Codex OAuth (`listCodexAuthAccountsSnapshot` / `codex-quota-cache.json`)
 * - Provider reports (`heldProviderQuotaReports` + `refreshHeldClaudeCliReports`, or active
 *   `fetchProviderQuotaReports` only when explicitly requested via `refresh: true`)
 * - Per-account OAuth caches (`accountQuotaCache`, Claude CLI usage admission state)
 * - Passive API-key limits (`listPassiveKeyLimits`)
 * - Server-side Meta Muse 429 limit observation (`deriveServerMuseLimitObservation`)
 * - OpenAI API prepaid balance state (`projectOpenAiPrepaidBalance`), for `openai-apikey` only
 *
 * Core product invariant: every configured provider stays a separate provider entry keyed by
 * its own configured `provider` id (e.g. `claude-cli` != `anthropic`, `codex-app-server` !=
 * `openai`, `agy-acp` != `google-antigravity`). Never merges separate providers.
 */
import type { OcxConfig, OcxProviderConfig } from "../../types";
import type {
  AccountQuotaMode,
  KiroCreditPools,
  ProviderQuota,
  ProviderQuotaCreditsUsd,
  ProviderQuotaWindow,
  ProviderRoutingQuota,
  QuotaFailureCode,
  QuotaUnknownReason,
} from "../quota-types";
import { parseQuotaFailureCode } from "../quota-types";
import type { WorkBuddyCreditBalance } from "../workbuddy-credit-balance";
import type { CodexCapacityAggregation } from "../codex-capacity";
import type { StoredAccountQuota } from "../../codex/quota-types";
import { validResetAtToMs } from "../../codex/quota-types";
import { effectiveCodexAuthAccountId, listCodexAuthAccountsSnapshot } from "../../codex/auth-api";
import { oauthAccountLogLabel } from "../../codex/account-label";
import { accountNeedsReauthForStatus, getAccountSet } from "../../oauth/store";
import { isGenericFailoverProvider } from "../../oauth/generic-account-failover";
import { isPassiveRead, runPassiveRead } from "../../lib/passive-read";
import { OPENAI_CODEX_PROVIDER_ID } from "../openai-tiers-destination";
import { getProviderRegistryEntry } from "../registry";
import {
  hasCodexPoolProvider,
  heldProviderQuotaReports,
  type ProviderQuotaReport,
} from "../quota/report-cache";
import {
  accountCacheKey,
  accountQuotaCache,
  getCachedProviderAccountQuota,
  hasPassiveAccountQuota,
  providerOAuthAccountQuotaMode,
  supportsPerAccountQuota,
} from "../quota/account-cache";
import { refreshHeldClaudeCliReports } from "../quota/vendor-probes-oauth";
import { listNamedClaudeProfileReadings } from "../quota/claude-cli";
import { activeModelRefusals, claudeSignedInIdentity, peekClaudeUsageObservation, type ClaudeUsageObservation } from "../claude-cli-usage-state";
import {
  collectProviderCircuitStates,
  isApiKeyPoolProvider,
  type PoolCircuitState,
  type UnifiedPoolKind,
} from "../account-pool/unified-pool-contract";
import { isAnthropicOAuthInstance } from "../anthropic-instance";
import { listPassiveKeyLimits } from "../passive-key-observation";
import type { PassiveKeyLimitReading } from "../quota/passive-key-limits";
import { providerRoutingQuota } from "../../server/management/provider-routing-quota";
import { getRequestLogEntries, type RequestLogEntry } from "../../server/request-log";
import {
  deriveServerMuseLimitObservation,
  MUSE_OBSERVATION_SOURCE,
  MUSE_PROVIDER_ID,
} from "./muse-observation";
import type { OpenAiPrepaidBalance } from "./openai-prepaid-balance";
import { projectOpenAiPrepaidBalance } from "./openai-prepaid-projection";

export const UNIFIED_QUOTA_SCHEMA = "ocx.unified-quotas/1" as const;

export type UnifiedQuotaWindowKind =
  | "five_hour"
  | "weekly"
  | "monthly"
  | "credits"
  | "model_family"
  | "custom";

export type AntigravityModelFamilyId = "gemini" | "claude_gpt" | "other";

export interface UnifiedQuotaWindow {
  id: string;
  kind: UnifiedQuotaWindowKind;
  label: string;
  displayLabel?: string;
  usedPercent?: number;
  remainingPercent?: number;
  resetAt?: number;
  scope?: "model";
  modelId?: string;
  weeklyAllowancePercent?: number;
  notInEffect?: boolean;
  unknownBudget?: boolean;
  rejected?: boolean;
  group?: AntigravityModelFamilyId;
  creditPair?: { used: number; limit: number };
}

export interface UnifiedAntigravityGroup {
  id: AntigravityModelFamilyId;
  label: string;
  windows: UnifiedQuotaWindow[];
}

export interface UnifiedProviderExtensions {
  antigravityGroups?: UnifiedAntigravityGroup[];
  claudeExtraUsage?: "enabled" | "disabled" | "exhausted";
  codexWindows?: {
    fiveHour?: UnifiedQuotaWindow;
    weekly?: UnifiedQuotaWindow;
  };
  /** Present for `openai-apikey` only; an unavailable balance carries a reason and no amount. */
  openaiPrepaidBalance?: OpenAiPrepaidBalance;
  grokCredits?: ProviderQuotaCreditsUsd;
  museMsp?: {
    observedAt: number;
    resetAt: number;
    source: string;
  };
}

export interface UnifiedAccountQuota {
  accountId: string;
  label: string;
  plan?: string;
  active: boolean;
  paused: boolean;
  needsReauth: boolean;
  quotaMode: AccountQuotaMode;
  quotaUnavailable?: boolean;
  quotaFailure?: QuotaFailureCode;
  quotaUnknownReason?: QuotaUnknownReason;
  quotaReadAt?: number;
  updatedAt?: number;
  /** Live cooldown state of this account. Absent when the pool tracks none for it. */
  circuitState?: PoolCircuitState;
  windows: UnifiedQuotaWindow[];
}

export interface UnifiedPassiveKeyLimit {
  provider: string;
  keyId: string;
  model: string;
  windows: PassiveKeyLimitReading[];
}

export interface UnifiedProviderQuota {
  provider: string;
  label: string;
  adapter: string;
  authMode?: OcxProviderConfig["authMode"];
  source?: string;
  observed: boolean;
  updatedAt?: number;
  windows: UnifiedQuotaWindow[];
  accounts: UnifiedAccountQuota[];
  passiveKeyLimits: UnifiedPassiveKeyLimit[];
  /** Combined cooldown state of the provider's accounts or keys. Absent when it has no pool. */
  circuitState?: PoolCircuitState;
  routingQuota?: ProviderRoutingQuota;
  aggregation?: CodexCapacityAggregation;
  creditsUsd?: ProviderQuotaCreditsUsd;
  workbuddyCredits?: WorkBuddyCreditBalance;
  claudeExtraUsage?: "enabled" | "disabled" | "exhausted";
  extensions?: UnifiedProviderExtensions;
}

export interface UnifiedQuotaSnapshot {
  schema: typeof UNIFIED_QUOTA_SCHEMA;
  generatedAt: number;
  providers: UnifiedProviderQuota[];
  passiveKeyLimits: UnifiedPassiveKeyLimit[];
}

export interface UnifiedQuotaProjectionOptions {
  /** Narrow output to one configured provider id. */
  provider?: string;
  /** Explicitly trigger upstream refresh (ignored inside passive reads). */
  refresh?: boolean;
  /** Test seam for deterministic timestamps. */
  now?: () => number;
  /** Test seam for retained request logs used by server-side Muse observation. */
  requestLogs?: readonly RequestLogEntry[];
  /** Test seam for Codex snapshot loading. */
  codexSnapshot?: typeof listCodexAuthAccountsSnapshot;
  /** Test seam for Claude CLI admission file. */
  claudeUsageStatePath?: string;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

function remainingFromUsed(usedPercent: number): number {
  return Math.max(0, Math.min(100, Math.round((100 - clampPercent(usedPercent)) * 100) / 100));
}

function classifyAntigravityFamily(label: string, modelId?: string): AntigravityModelFamilyId {
  const haystack = `${label} ${modelId ?? ""}`;
  if (/\bgem(?:ini)?\b/i.test(haystack) || /^gem\b/i.test(label.trim())) return "gemini";
  if (/\bcla(?:ude)?\b|\bgpt\b|\bopus\b|\bsonnet\b|\b3p\b/i.test(haystack)) return "claude_gpt";
  return "other";
}

function isAntigravityProvider(provider: string, cfg: OcxProviderConfig): boolean {
  return provider === "google-antigravity"
    || cfg.adapter === "google-antigravity"
    || cfg.adapter === "agy-acp";
}

/** Normalize a `ProviderQuota` into unified display windows without mutating the source object. */
export function normalizeProviderQuotaWindows(
  quota: ProviderQuota,
  options: { antigravity?: boolean } = {},
): UnifiedQuotaWindow[] {
  const out: UnifiedQuotaWindow[] = [];
  const kiroPools: KiroCreditPools | undefined = quota.kiroCreditPools;

  if (finite(quota.fiveHourPercent)) {
    const usedPercent = clampPercent(quota.fiveHourPercent);
    const resetAt = validResetAtToMs(quota.fiveHourResetAt);
    out.push({
      id: "five_hour",
      kind: "five_hour",
      label: "5h",
      usedPercent,
      remainingPercent: remainingFromUsed(usedPercent),
      ...(resetAt !== undefined ? { resetAt } : {}),
    });
  }

  if (finite(quota.weeklyPercent)) {
    const usedPercent = clampPercent(quota.weeklyPercent);
    const resetAt = validResetAtToMs(quota.weeklyResetAt);
    out.push({
      id: "weekly",
      kind: "weekly",
      label: "Weekly",
      usedPercent,
      remainingPercent: remainingFromUsed(usedPercent),
      ...(resetAt !== undefined ? { resetAt } : {}),
    });
  }

  if (finite(quota.monthlyPercent)) {
    const usedPercent = clampPercent(quota.monthlyPercent);
    const resetAt = validResetAtToMs(quota.monthlyResetAt);
    out.push({
      id: "monthly",
      kind: "monthly",
      label: "Monthly",
      usedPercent,
      remainingPercent: remainingFromUsed(usedPercent),
      ...(resetAt !== undefined ? { resetAt } : {}),
      ...(kiroPools?.total ? { creditPair: kiroPools.total } : {}),
    });
  }

  const pushCustom = (window: ProviderQuotaWindow, notInEffect: boolean) => {
    if (typeof window?.label !== "string" || !window.label.trim()) return;
    if (notInEffect && window.label === "5h" && finite(quota.fiveHourPercent)) return;
    const usedPercent = finite(window.percent) ? clampPercent(window.percent) : undefined;
    const resetAt = validResetAtToMs(window.resetAt);
    const group = options.antigravity ? classifyAntigravityFamily(window.label, window.modelId) : undefined;
    const kind: UnifiedQuotaWindowKind = window.label === "5h"
      ? "five_hour"
      : window.scope === "model" || options.antigravity
        ? "model_family"
        : "custom";
    const creditPair = window.label === "Bonus credits"
      ? kiroPools?.bonus
      : window.label === "Free trial"
        ? kiroPools?.trial
        : undefined;
    out.push({
      id: `${notInEffect ? "display:" : ""}${window.modelId ? `${window.modelId}:` : ""}${window.label}`,
      kind,
      label: window.label,
      ...(typeof window.displayLabel === "string" && window.displayLabel.trim()
        ? { displayLabel: window.displayLabel }
        : {}),
      ...(usedPercent !== undefined
        ? { usedPercent, remainingPercent: remainingFromUsed(usedPercent) }
        : {}),
      ...(resetAt !== undefined ? { resetAt } : {}),
      ...(window.scope === "model" ? { scope: "model" } : {}),
      ...(window.modelId !== undefined ? { modelId: window.modelId } : {}),
      ...(finite(window.weeklyAllowancePercent) ? { weeklyAllowancePercent: window.weeklyAllowancePercent } : {}),
      ...(notInEffect ? { notInEffect: true } : {}),
      ...(window.rejected === true ? { rejected: true } : {}),
      ...(group ? { group } : {}),
      ...(creditPair ? { creditPair } : {}),
    });
  };

  for (const window of quota.customWindows ?? []) pushCustom(window, false);
  for (const window of quota.displayWindows ?? []) pushCustom(window, true);

  for (const unknown of quota.unknownBudgetWindows ?? []) {
    if (typeof unknown?.label !== "string" || !unknown.label.trim()) continue;
    const resetAt = validResetAtToMs(unknown.resetAt);
    out.push({
      id: `unknown:${unknown.label}`,
      kind: "custom",
      label: unknown.label,
      unknownBudget: true,
      ...(resetAt !== undefined ? { resetAt } : {}),
    });
  }

  if (quota.creditsUsd && quota.creditsUsd.unlimited !== true && finite(quota.creditsUsd.percent)) {
    const hasSubCredits = out.some(
      row => row.modelId === undefined && row.label.trim().toLowerCase() === "total subscription credits",
    );
    if (!hasSubCredits) {
      const usedPercent = clampPercent(quota.creditsUsd.percent);
      const resetAt = validResetAtToMs(quota.creditsUsd.expiresAt);
      out.push({
        id: "credits:usd",
        kind: "credits",
        label: "Credits",
        usedPercent,
        remainingPercent: remainingFromUsed(usedPercent),
        ...(resetAt !== undefined ? { resetAt } : {}),
      });
    }
  }

  return deduplicateWindowIds(out);
}

/** Normalize a Codex `StoredAccountQuota` into unified display windows. */
export function normalizeCodexAccountQuotaWindows(quota: StoredAccountQuota): UnifiedQuotaWindow[] {
  const out: UnifiedQuotaWindow[] = [];
  if (finite(quota.shortPercent)) {
    const usedPercent = clampPercent(quota.shortPercent);
    const resetAt = validResetAtToMs(quota.shortResetAt);
    out.push({
      id: "five_hour",
      kind: "five_hour",
      label: "5h",
      usedPercent,
      remainingPercent: remainingFromUsed(usedPercent),
      ...(resetAt !== undefined ? { resetAt } : {}),
    });
  }
  if (finite(quota.weeklyPercent)) {
    const usedPercent = clampPercent(quota.weeklyPercent);
    const resetAt = validResetAtToMs(quota.weeklyResetAt);
    out.push({
      id: "weekly",
      kind: "weekly",
      label: "Weekly",
      usedPercent,
      remainingPercent: remainingFromUsed(usedPercent),
      ...(resetAt !== undefined ? { resetAt } : {}),
    });
  }
  if (finite(quota.monthlyPercent)) {
    const usedPercent = clampPercent(quota.monthlyPercent);
    const resetAt = validResetAtToMs(quota.monthlyResetAt);
    out.push({
      id: "monthly",
      kind: "monthly",
      label: "Monthly",
      usedPercent,
      remainingPercent: remainingFromUsed(usedPercent),
      ...(resetAt !== undefined ? { resetAt } : {}),
    });
  }
  for (const custom of quota.customWindows ?? []) {
    if (typeof custom?.label !== "string" || !custom.label.trim() || !finite(custom.percent)) continue;
    const usedPercent = clampPercent(custom.percent);
    const resetAt = validResetAtToMs(custom.resetAt);
    out.push({
      id: `custom:${custom.label}`,
      kind: "custom",
      label: custom.label,
      usedPercent,
      remainingPercent: remainingFromUsed(usedPercent),
      ...(resetAt !== undefined ? { resetAt } : {}),
    });
  }
  return deduplicateWindowIds(out);
}

function deduplicateWindowIds(windows: UnifiedQuotaWindow[]): UnifiedQuotaWindow[] {
  const seen = new Map<string, number>();
  return windows.map(window => {
    const count = seen.get(window.id) ?? 0;
    seen.set(window.id, count + 1);
    return count === 0 ? window : { ...window, id: `${window.id}#${count}` };
  });
}

function buildProviderExtensions(
  provider: string,
  cfg: OcxProviderConfig,
  windows: readonly UnifiedQuotaWindow[],
  report: ProviderQuotaReport | undefined,
  openaiPrepaidBalance: OpenAiPrepaidBalance | undefined,
): UnifiedProviderExtensions | undefined {
  const extensions: UnifiedProviderExtensions = {};
  let hasAny = false;

  if (isAntigravityProvider(provider, cfg)) {
    const grouped = new Map<AntigravityModelFamilyId, UnifiedQuotaWindow[]>();
    for (const window of windows) {
      if (window.modelId !== undefined) continue;
      const family = window.group ?? classifyAntigravityFamily(window.label, window.modelId);
      const bucket = grouped.get(family);
      if (bucket) bucket.push(window);
      else grouped.set(family, [window]);
    }
    const order: Array<[AntigravityModelFamilyId, string]> = [
      ["gemini", "Gemini"],
      ["claude_gpt", "Claude / GPT"],
      ["other", "Other"],
    ];
    const groups: UnifiedAntigravityGroup[] = [];
    for (const [id, label] of order) {
      const familyWindows = grouped.get(id);
      if (familyWindows && familyWindows.length > 0) groups.push({ id, label, windows: familyWindows });
    }
    if (groups.length > 0) {
      extensions.antigravityGroups = groups;
      hasAny = true;
    }
  }

  if (report?.quota.claudeExtraUsage) {
    extensions.claudeExtraUsage = report.quota.claudeExtraUsage;
    hasAny = true;
  }

  if (provider === OPENAI_CODEX_PROVIDER_ID) {
    const fiveHour = windows.find(window => window.kind === "five_hour");
    const weekly = windows.find(window => window.kind === "weekly");
    if (fiveHour || weekly) {
      extensions.codexWindows = {
        ...(fiveHour ? { fiveHour } : {}),
        ...(weekly ? { weekly } : {}),
      };
      hasAny = true;
    }
  }

  if (openaiPrepaidBalance) {
    extensions.openaiPrepaidBalance = openaiPrepaidBalance;
    hasAny = true;
  }

  if (provider === "xai" && report?.quota.creditsUsd) {
    extensions.grokCredits = report.quota.creditsUsd;
    hasAny = true;
  }

  if (provider === MUSE_PROVIDER_ID && report) {
    const firstReset = windows.find(window => finite(window.resetAt))?.resetAt;
    if (firstReset !== undefined) {
      extensions.museMsp = {
        observedAt: report.updatedAt,
        resetAt: firstReset,
        source: report.source ?? MUSE_OBSERVATION_SOURCE,
      };
      hasAny = true;
    }
  }

  return hasAny ? extensions : undefined;
}

/** Which pool holds the cooldowns of a provider. The sign-in mode decides, since one name can use either. */
function circuitPoolKind(provider: string, cfg: OcxProviderConfig, codexPool: boolean): UnifiedPoolKind | null {
  if (provider === OPENAI_CODEX_PROVIDER_ID) return codexPool ? "codex" : null;
  if (isAnthropicOAuthInstance(provider) && cfg.authMode === "oauth") return "anthropic";
  if (isGenericFailoverProvider(provider, cfg)) return "generic";
  return isApiKeyPoolProvider(provider, cfg) ? "api-key" : null;
}

function projectOAuthAccounts(
  provider: string,
  cfg: OcxProviderConfig,
  now: number,
): UnifiedAccountQuota[] {
  const set = getAccountSet(provider);
  if (!set) return [];
  const mode = providerOAuthAccountQuotaMode(provider);
  const antigravity = isAntigravityProvider(provider, cfg);
  return set.accounts.map(row => {
    const quota = getCachedProviderAccountQuota(provider, row.id);
    const entry = accountQuotaCache.get(accountCacheKey(provider, row.id));
    const failure = entry?.quotaFailure && entry.quotaFailureIsCurrent?.() === true
      ? parseQuotaFailureCode(entry.quotaFailure)
      : undefined;
    const windows = quota ? normalizeProviderQuotaWindows(quota, { antigravity }) : [];
    const displayLabel = row.alias?.trim() || oauthAccountLogLabel(row.id, provider);
    return {
      accountId: row.id,
      label: displayLabel,
      active: set.activeAccountId === row.id,
      paused: row.paused === true,
      needsReauth: accountNeedsReauthForStatus(provider, row, now),
      quotaMode: mode,
      ...(entry?.unavailable ? { quotaUnavailable: true } : {}),
      ...(failure ? { quotaFailure: failure } : {}),
      ...(finite(entry?.ts) ? { quotaReadAt: entry.ts } : {}),
      ...(quota && finite(quota.updatedAt) ? { updatedAt: quota.updatedAt } : {}),
      windows,
    };
  });
}

function projectClaudeCliAccount(
  account: { accountId: string; label: string; active: boolean },
  observation: ClaudeUsageObservation,
  now: number,
): UnifiedAccountQuota {
  const windows = observation.quota ? normalizeProviderQuotaWindows(observation.quota) : [];
  if (finite(observation.refusalUntil) && observation.refusalUntil > now) {
    windows.push({
      id: "claude-cli:refusal",
      kind: "custom",
      label: "Claude CLI limit",
      usedPercent: 100,
      remainingPercent: 0,
      resetAt: observation.refusalUntil,
      rejected: true,
    });
  }
  for (const [family, resetAt] of Object.entries(activeModelRefusals([observation], now).modelRefusals ?? {})) {
    windows.push({
      id: `claude-cli:refusal:${family}`,
      kind: "custom",
      label: `Claude CLI ${family.charAt(0).toUpperCase()}${family.slice(1)} limit`,
      scope: "model",
      usedPercent: 100,
      remainingPercent: 0,
      resetAt,
      rejected: true,
    });
  }
  return {
    ...account,
    paused: false,
    needsReauth: false,
    quotaMode: "passive",
    ...(finite(observation.checkedAt) ? { updatedAt: observation.checkedAt } : {}),
    windows,
  };
}

/** The default sign-in, then every named profile, each once it has a reading for its current account. */
async function projectClaudeCliAccounts(
  provider: string,
  options: UnifiedQuotaProjectionOptions,
  now: number,
): Promise<UnifiedAccountQuota[]> {
  // The selected profile may have no reading yet, so the selection is not taken from the rows.
  const { selected, readings } = await listNamedClaudeProfileReadings();
  const rows = readings.map(profile => projectClaudeCliAccount({
    accountId: `claude-cli:profile:${profile.name}`,
    label: profile.label ?? profile.name,
    active: profile.name === selected,
  }, profile.observation, now));
  const signedIn = claudeSignedInIdentity();
  const observation = signedIn && peekClaudeUsageObservation({
    ...(options.claudeUsageStatePath ? { statePath: options.claudeUsageStatePath } : {}),
    identity: signedIn,
  });
  if (!observation) return rows;
  // Never emit raw `observation.identity` (which can be SHA-256 of a refresh token):
  // project an opaque provider-scoped short label instead.
  const accountId = `claude-cli:${oauthAccountLogLabel(observation.identity, provider)}`;
  return [projectClaudeCliAccount({ accountId, label: provider, active: selected === "default" }, observation, now), ...rows];
}

async function assembleUnifiedQuotas(
  config: OcxConfig,
  options: UnifiedQuotaProjectionOptions,
  withholdOrganization: boolean,
): Promise<UnifiedQuotaSnapshot> {
  const now = (options.now ?? Date.now)();
  const passive = isPassiveRead() || options.refresh !== true;
  const providerFilter = options.provider?.trim();

  let reports: ProviderQuotaReport[];
  if (passive) {
    const held = heldProviderQuotaReports(config);
    reports = refreshHeldClaudeCliReports(config, held.reports);
  } else {
    const { fetchProviderQuotaReports } = await import("../quota");
    reports = (await fetchProviderQuotaReports(config, true)).reports;
  }

  const reportByProvider = new Map<string, ProviderQuotaReport>();
  for (const report of reports) {
    reportByProvider.set(report.provider, report);
  }

  // Server-side Meta Muse 429 observation: only fills in when no native Muse report exists.
  if (!reportByProvider.has(MUSE_PROVIDER_ID)) {
    const muse = deriveServerMuseLimitObservation(
      config,
      options.requestLogs ?? getRequestLogEntries(),
      now,
    );
    if (muse) reportByProvider.set(MUSE_PROVIDER_ID, muse.report);
  }

  const codexPool = hasCodexPoolProvider(config);
  const codexAccountsSnapshot = codexPool && (!providerFilter || providerFilter === OPENAI_CODEX_PROVIDER_ID)
    ? (await (options.codexSnapshot ?? listCodexAuthAccountsSnapshot)(config, !passive)).accounts
    : [];

  const allPassiveLimits = listPassiveKeyLimits(config);
  const passiveByProvider = new Map<string, UnifiedPassiveKeyLimit[]>();
  for (const row of allPassiveLimits) {
    const bucket = passiveByProvider.get(row.provider);
    if (bucket) bucket.push(row);
    else passiveByProvider.set(row.provider, [row]);
  }

  const configuredNames = Object.keys(config.providers)
    .filter(name => {
      const cfg = config.providers[name];
      if (!cfg || cfg.disabled === true) return false;
      if (providerFilter && name !== providerFilter) return false;
      return true;
    })
    .sort();

  const providers: UnifiedProviderQuota[] = [];
  const prepaidBalance = projectOpenAiPrepaidBalance(config, reports, { withholdOrganization });

  for (const name of configuredNames) {
    const cfg = config.providers[name]!;
    const report = reportByProvider.get(name);
    const passiveRows = passiveByProvider.get(name) ?? [];
    const openaiPrepaidBalance = prepaidBalance?.provider === name ? prepaidBalance : undefined;
    let accounts: UnifiedAccountQuota[] = [];

    if (codexPool && name === OPENAI_CODEX_PROVIDER_ID) {
      const activeCodexId = effectiveCodexAuthAccountId(config);
      accounts = codexAccountsSnapshot.map(dto => ({
        accountId: dto.id,
        label: dto.alias?.trim() || dto.logLabel || dto.id,
        ...(typeof dto.plan === "string" && dto.plan.trim() ? { plan: dto.plan.trim() } : {}),
        active: activeCodexId ? dto.id === activeCodexId : dto.isMain === true,
        paused: dto.paused === true,
        needsReauth: dto.needsReauth === true,
        quotaMode: "probe" as const,
        ...(dto.quota && finite(dto.quota.updatedAt) ? { updatedAt: dto.quota.updatedAt } : {}),
        windows: dto.quota ? normalizeCodexAccountQuotaWindows(dto.quota as StoredAccountQuota) : [],
      }));
    } else if (cfg.adapter === "claude-cli") {
      accounts = await projectClaudeCliAccounts(name, options, now);
    } else if (supportsPerAccountQuota(name) || hasPassiveAccountQuota(name)) {
      accounts = projectOAuthAccounts(name, cfg, now);
    }

    if (!report && accounts.length === 0 && passiveRows.length === 0 && !openaiPrepaidBalance) continue;

    const windows = report
      ? normalizeProviderQuotaWindows(report.quota, { antigravity: isAntigravityProvider(name, cfg) })
      : [];
    const routingQuota = providerRoutingQuota(config, name, now);
    const poolKind = circuitPoolKind(name, cfg, codexPool);
    const circuits = poolKind ? collectProviderCircuitStates(config, name, poolKind, now) : undefined;
    const accountCircuits = circuits?.accountCircuitStates ?? {};
    accounts = accounts.map(account => Object.hasOwn(accountCircuits, account.accountId)
      ? { ...account, circuitState: accountCircuits[account.accountId]! }
      : account);
    const extensions = buildProviderExtensions(name, cfg, windows, report, openaiPrepaidBalance);

    providers.push({
      provider: name,
      label: report?.label?.trim() || (openaiPrepaidBalance && getProviderRegistryEntry(name)?.label) || name,
      adapter: cfg.adapter,
      ...(cfg.authMode ? { authMode: cfg.authMode } : {}),
      ...(report?.source ? { source: report.source } : {}),
      observed: report?.observed === true,
      ...(report && finite(report.updatedAt) ? { updatedAt: report.updatedAt } : {}),
      windows,
      accounts,
      passiveKeyLimits: passiveRows,
      ...(circuits && Object.keys(accountCircuits).length > 0 ? { circuitState: circuits.circuitState } : {}),
      routingQuota,
      ...(report?.aggregation ? { aggregation: report.aggregation } : {}),
      ...(report?.quota.creditsUsd ? { creditsUsd: report.quota.creditsUsd } : {}),
      ...(report?.quota.workbuddyCredits ? { workbuddyCredits: report.quota.workbuddyCredits } : {}),
      ...(report?.quota.claudeExtraUsage ? { claudeExtraUsage: report.quota.claudeExtraUsage } : {}),
      ...(extensions ? { extensions } : {}),
    });
  }

  return {
    schema: UNIFIED_QUOTA_SCHEMA,
    generatedAt: now,
    providers,
    passiveKeyLimits: providerFilter
      ? allPassiveLimits.filter(row => row.provider === providerFilter)
      : allPassiveLimits,
  };
}

/**
 * Project all quota stores into one `UnifiedQuotaSnapshot`.
 * Runs passively by default unless `options.refresh === true` (and caller is not already inside
 * a passive read boundary such as a Remote Link relay).
 */
export function projectUnifiedQuotas(
  config: OcxConfig,
  options: UnifiedQuotaProjectionOptions = {},
): Promise<UnifiedQuotaSnapshot> {
  // Read before entering the passive scope below: only a relayed caller is already passive here.
  const relayed = isPassiveRead();
  if (options.refresh === true && !relayed) {
    return assembleUnifiedQuotas(config, options, false);
  }
  return runPassiveRead(() => assembleUnifiedQuotas(config, { ...options, refresh: false }, relayed));
}
