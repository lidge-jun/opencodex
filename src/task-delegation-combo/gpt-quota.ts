/**
 * Read-only GPT quota headroom checks for task-delegation combos.
 * Reuses OpenCodex's existing loaded quota signals and routing exhaustion checks
 * without touching turn-level combo selection state. For standalone MCP processes
 * where in-memory quota sinks are empty, passively reads the local proxy's
 * `/api/quota-pool` endpoint or the on-disk quota caches.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { OcxConfig } from "../types";
import { resolveComboTargetProvider } from "../combos/target-provider";
import { jevQuotaSignalForTarget, JEV_QUOTA_SIGNAL_MAX_AGE_MS } from "../combos/jev-quota";
import { getConfigDir } from "../config/paths";
import { readRuntimePort } from "../config/process-state";
import { runningProxyUpdateHeaders } from "../oauth/login-cli";
import { isSelectableCodexPoolAccount, MAIN_CODEX_ACCOUNT_ID } from "../codex/account-id";
import { CODEX_EXHAUSTED_USAGE_PERCENT, isTerminalShortWindow, resetAtToMs, type StoredAccountQuota } from "../codex/quota-types";
import type { ProviderQuota } from "../providers/quota-types";
import type { QuotaPool, QuotaPoolWindow } from "../quota-pool/contract";
import { comboDestinationQuotaExhausted } from "../router";
import { isAgyProviderTarget } from "../server/responses/gpt-compaction-routing";
import { DEFAULT_GPT_QUOTA_EXHAUSTED_PERCENT } from "./config";
import type { OcxTaskDelegationComboConfig, OcxTaskDelegationGptTarget } from "./types";

const PROXY_QUOTA_TIMEOUT_MS = 800;
const DISK_QUOTA_MAX_AGE_MS = 6 * 60 * 60_000;
const CODEX_QUOTA_CACHE_FILE = "codex-quota-cache.json";
const PROVIDER_QUOTA_CACHE_FILE = "provider-account-quota-cache.json";

export interface ExternalGptQuotaEntry {
  usedPercent?: number;
  exhausted: boolean;
  source: "proxy_api" | "disk_cache";
}

export type ExternalGptQuotaSnapshot = Record<string, ExternalGptQuotaEntry>;

export interface GptTargetQuotaEvaluation {
  target: OcxTaskDelegationGptTarget;
  available: boolean;
  reason: "ok" | "provider_unavailable" | "quota_exhausted" | "quota_threshold_reached";
  tier?: string;
  usedPercent?: number;
}

export interface GptTargetQuotaDeps {
  isDestinationQuotaExhausted?: (config: OcxConfig, target: { provider: string; model: string }, now: number) => boolean;
  readQuotaSignal?: (
    config: OcxConfig,
    provider: string,
    model: string,
    now: number,
    fixedCodexAccountId?: string,
  ) => {
    tier: string;
    usedPercent?: number;
  };
  externalSnapshot?: ExternalGptQuotaSnapshot;
  fetchProxyQuotaPool?: () => Promise<QuotaPool | null>;
  readDiskFile?: (path: string) => string | null;
}

function defaultReadDiskFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function parseWindowWorst(
  windows: readonly QuotaPoolWindow[] | undefined,
  now: number,
): { usedPercent?: number; exhausted: boolean } {
  let worstPercent: number | undefined;
  let exhausted = false;
  for (const w of windows ?? []) {
    if (!w || typeof w !== "object") continue;
    const observedMs = Date.parse(w.observedAt);
    if (!Number.isFinite(observedMs) || observedMs > now || now - observedMs > JEV_QUOTA_SIGNAL_MAX_AGE_MS) continue;
    if (w.resetsAt !== undefined) {
      const resetMs = Date.parse(w.resetsAt);
      if (Number.isFinite(resetMs) && resetMs <= now) continue;
    }
    if (w.exhausted === true) exhausted = true;
    if (typeof w.usedPercent === "number" && Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100) {
      if (worstPercent === undefined || w.usedPercent > worstPercent) worstPercent = w.usedPercent;
    }
  }
  return { ...(worstPercent !== undefined ? { usedPercent: worstPercent } : {}), exhausted };
}

function snapshotFromQuotaPool(pool: QuotaPool, now: number): ExternalGptQuotaSnapshot {
  const out: ExternalGptQuotaSnapshot = {};
  if (!pool || !Array.isArray(pool.providers)) return out;
  for (const prov of pool.providers) {
    if (!prov || typeof prov.provider !== "string") continue;
    const activeAccounts = Array.isArray(prov.accounts)
      ? prov.accounts.filter(acc => acc && acc.state !== "paused")
      : [];
    if (activeAccounts.length > 0) {
      let bestPercent: number | undefined;
      let allKnown = true;
      let allExhausted = true;
      for (const acc of activeAccounts) {
        const w = parseWindowWorst(acc.windows, now);
        const accExhausted = acc.state === "exhausted" || w.exhausted;
        if (!accExhausted) allExhausted = false;
        if (!accExhausted && w.usedPercent === undefined) allKnown = false;
        if (!accExhausted && w.usedPercent !== undefined) {
          if (bestPercent === undefined || w.usedPercent < bestPercent) bestPercent = w.usedPercent;
        }
      }
      out[prov.provider] = {
        ...(allKnown && bestPercent !== undefined ? { usedPercent: bestPercent } : {}),
        exhausted: allKnown && allExhausted,
        source: "proxy_api",
      };
      continue;
    }
    const pooled = parseWindowWorst(prov.pooled?.windows, now);
    if (pooled.exhausted || pooled.usedPercent !== undefined) {
      out[prov.provider] = {
        ...(pooled.usedPercent !== undefined ? { usedPercent: pooled.usedPercent } : {}),
        exhausted: pooled.exhausted,
        source: "proxy_api",
      };
    }
  }
  return out;
}

function activeCodexQuotaPercent(quota: StoredAccountQuota, now: number): number | undefined {
  if (!quota || typeof quota.updatedAt !== "number" || !Number.isFinite(quota.updatedAt)) return undefined;
  if (quota.updatedAt > now || now - quota.updatedAt > DISK_QUOTA_MAX_AGE_MS) return undefined;
  const candidates: Array<[unknown, unknown]> = [
    [
      typeof quota.shortPercent === "number"
        && quota.shortPercent >= CODEX_EXHAUSTED_USAGE_PERCENT
        && !isTerminalShortWindow(quota, now)
        ? undefined
        : quota.shortPercent,
      quota.shortResetAt,
    ],
    [quota.weeklyPercent, quota.weeklyResetAt],
    [quota.monthlyPercent, quota.monthlyResetAt],
  ];
  let worst: number | undefined;
  for (const [percentRaw, resetRaw] of candidates) {
    if (typeof percentRaw !== "number" || !Number.isFinite(percentRaw) || percentRaw < 0 || percentRaw > 100) continue;
    if (resetRaw !== undefined && resetRaw !== null) {
      const resetMs = resetAtToMs(resetRaw as number);
      if (resetMs !== undefined && Number.isFinite(resetMs) && resetMs <= now) continue;
    }
    if (worst === undefined || percentRaw > worst) worst = percentRaw;
  }
  return worst;
}

function readCodexDiskQuotaSnapshot(
  config: OcxConfig,
  configDir: string,
  now: number,
  readDiskFile: (path: string) => string | null,
): ExternalGptQuotaSnapshot {
  const out: ExternalGptQuotaSnapshot = {};
  const raw = readDiskFile(join(configDir, CODEX_QUOTA_CACHE_FILE));
  if (!raw) return out;
  let parsed: { version?: unknown; quotas?: Record<string, StoredAccountQuota>; mainPolicyQuota?: { quota?: StoredAccountQuota } };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return out;
  }
  if (!parsed || parsed.version !== 1) return out;
  const paused = new Set(config.pausedCodexAccountIds ?? []);
  const selectableIds = new Set((config.codexAccounts ?? []).filter(isSelectableCodexPoolAccount).map(a => a.id));
  const samples: number[] = [];

  if (parsed.quotas && typeof parsed.quotas === "object") {
    for (const [id, quota] of Object.entries(parsed.quotas)) {
      if (paused.has(id)) continue;
      if (id !== MAIN_CODEX_ACCOUNT_ID && selectableIds.size > 0 && !selectableIds.has(id)) continue;
      const pct = activeCodexQuotaPercent(quota, now);
      if (pct !== undefined) {
        samples.push(pct);
        out[`codexAccount:${id}`] = {
          usedPercent: pct,
          exhausted: pct >= CODEX_EXHAUSTED_USAGE_PERCENT,
          source: "disk_cache",
        };
      }
    }
  }
  if (!paused.has(MAIN_CODEX_ACCOUNT_ID) && parsed.mainPolicyQuota?.quota && samples.length === 0) {
    const pct = activeCodexQuotaPercent(parsed.mainPolicyQuota.quota, now);
    if (pct !== undefined) {
      samples.push(pct);
      out[`codexAccount:${MAIN_CODEX_ACCOUNT_ID}`] = {
        usedPercent: pct,
        exhausted: pct >= CODEX_EXHAUSTED_USAGE_PERCENT,
        source: "disk_cache",
      };
    }
  }
  if (samples.length === 0 || [...selectableIds].some(id => !paused.has(id) && !out[`codexAccount:${id}`])) return out;
  const best = Math.min(...samples);
  out.openai = {
    usedPercent: best,
    exhausted: samples.every(p => p >= CODEX_EXHAUSTED_USAGE_PERCENT),
    source: "disk_cache",
  };
  return out;
}

function readProviderDiskQuotaSnapshot(
  configDir: string,
  now: number,
  readDiskFile: (path: string) => string | null,
): ExternalGptQuotaSnapshot {
  const out: ExternalGptQuotaSnapshot = {};
  const raw = readDiskFile(join(configDir, PROVIDER_QUOTA_CACHE_FILE));
  if (!raw) return out;
  let parsed: { version?: unknown; rows?: Record<string, ProviderQuota> };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return out;
  }
  if (!parsed || parsed.version !== 1 || !parsed.rows || typeof parsed.rows !== "object") return out;

  const perProvider = new Map<string, number[]>();
  for (const [key, quota] of Object.entries(parsed.rows)) {
    const sep = key.indexOf("\0");
    if (sep <= 0) continue;
    const provider = key.slice(0, sep);
    if (!quota || typeof quota.updatedAt !== "number" || !Number.isFinite(quota.updatedAt)) continue;
    if (quota.updatedAt > now || now - quota.updatedAt > DISK_QUOTA_MAX_AGE_MS) continue;
    let worst: number | undefined;
    const pairs: Array<[unknown, unknown]> = [
      [quota.fiveHourPercent, quota.fiveHourResetAt],
      [quota.weeklyPercent, quota.weeklyResetAt],
      [quota.monthlyPercent, quota.monthlyResetAt],
    ];
    for (const [pct, resetAt] of pairs) {
      if (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0 || pct > 100) continue;
      if (typeof resetAt === "number" && Number.isFinite(resetAt) && resetAt <= now) continue;
      if (worst === undefined || pct > worst) worst = pct;
    }
    if (worst !== undefined) {
      const list = perProvider.get(provider) ?? [];
      list.push(worst);
      perProvider.set(provider, list);
    }
  }
  for (const [provider, samples] of perProvider) {
    out[provider] = {
      usedPercent: Math.min(...samples),
      exhausted: samples.every(p => p >= CODEX_EXHAUSTED_USAGE_PERCENT),
      source: "disk_cache",
    };
  }
  return out;
}

async function defaultFetchProxyQuotaPool(signal?: AbortSignal): Promise<QuotaPool | null> {
  const runtime = readRuntimePort();
  if (!runtime || !Number.isInteger(runtime.port) || runtime.port <= 0 || runtime.port > 65_535) return null;
  const timeoutSignal = AbortSignal.timeout(PROXY_QUOTA_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  try {
    const res = await fetch(`http://127.0.0.1:${runtime.port}/api/quota-pool`, {
      method: "GET",
      headers: runningProxyUpdateHeaders(),
      signal: combined,
    });
    if (!res.ok) return null;
    const json = await res.json() as QuotaPool;
    return json && typeof json === "object" && Array.isArray(json.providers) ? json : null;
  } catch {
    return null;
  }
}

/**
 * Passively load a GPT quota snapshot from the running local proxy (`/api/quota-pool`)
 * with on-disk cache fallback (`codex-quota-cache.json` and `provider-account-quota-cache.json`).
 * Never throws and never probes upstream vendors.
 */
export async function loadExternalGptQuotaSnapshot(
  config: OcxConfig,
  options: { configDir?: string; now?: number; signal?: AbortSignal } = {},
  deps: GptTargetQuotaDeps = {},
): Promise<ExternalGptQuotaSnapshot | null> {
  const now = options.now ?? Date.now();
  const configDir = options.configDir ?? getConfigDir();
  const merged: ExternalGptQuotaSnapshot = {};

  const canUseDefaultProxy = !deps.fetchProxyQuotaPool
    && configDir === getConfigDir()
    && !deps.readQuotaSignal
    && !deps.isDestinationQuotaExhausted;
  if (deps.fetchProxyQuotaPool || canUseDefaultProxy) {
    try {
      const pool = deps.fetchProxyQuotaPool
        ? await deps.fetchProxyQuotaPool()
        : await defaultFetchProxyQuotaPool(options.signal);
      if (pool) {
        Object.assign(merged, snapshotFromQuotaPool(pool, now));
      }
    } catch { /* passive read; fall back to disk caches */ }
  }

  const readDiskFile = deps.readDiskFile ?? defaultReadDiskFile;
  const providerDisk = readProviderDiskQuotaSnapshot(configDir, now, readDiskFile);
  for (const [provider, entry] of Object.entries(providerDisk)) {
    if (!Object.hasOwn(merged, provider)) merged[provider] = entry;
  }

  const codexDisk = readCodexDiskQuotaSnapshot(config, configDir, now, readDiskFile);
  for (const [key, entry] of Object.entries(codexDisk)) {
    if (!Object.hasOwn(merged, key)) merged[key] = entry;
  }

  return Object.keys(merged).length > 0 ? merged : null;
}

/** Evaluate whether one GPT target currently has quota headroom for a new delegated task. */
export function evaluateGptTargetQuota(
  config: OcxConfig,
  target: OcxTaskDelegationGptTarget,
  now = Date.now(),
  exhaustedPercent = DEFAULT_GPT_QUOTA_EXHAUSTED_PERCENT,
  deps: GptTargetQuotaDeps = {},
): GptTargetQuotaEvaluation {
  if (isAgyProviderTarget(config, target.provider)) {
    return { target, available: false, reason: "provider_unavailable" };
  }
  const resolved = resolveComboTargetProvider(config, target);
  if (!resolved.provider || resolved.provider.disabled === true) {
    return { target, available: false, reason: "provider_unavailable" };
  }

  const checkExhausted = deps.isDestinationQuotaExhausted ?? comboDestinationQuotaExhausted;
  if (checkExhausted(config, { provider: target.provider, model: target.model }, now)) {
    return { target, available: false, reason: "quota_exhausted" };
  }

  const readSignal = deps.readQuotaSignal
    ?? ((cfg, prov, model, ts, fixedCodexAccountId) =>
      jevQuotaSignalForTarget(cfg, prov, model, ts, undefined, fixedCodexAccountId));
  const signal = readSignal(config, resolved.providerName, target.model, now, resolved.codexAccountId);
  if (signal.usedPercent !== undefined) {
    if (signal.usedPercent >= exhaustedPercent) {
      return {
        target,
        available: false,
        reason: "quota_threshold_reached",
        tier: signal.tier,
        usedPercent: signal.usedPercent,
      };
    }
  } else if (signal.tier === "nearly_exhausted") {
    return {
      target,
      available: false,
      reason: "quota_exhausted",
      tier: signal.tier,
    };
  }

  if (signal.tier === "unknown" && deps.externalSnapshot) {
    const providerExt = deps.externalSnapshot[target.provider] ?? deps.externalSnapshot[resolved.providerName];
    const ext = resolved.codexAccountId
      ? (deps.externalSnapshot[`codexAccount:${resolved.codexAccountId}`]
        // Disk aggregates can omit accounts without a fresh sample.
        ?? (providerExt?.source === "proxy_api" && providerExt.exhausted ? providerExt : undefined))
      : providerExt;
    if (ext) {
      if (ext.exhausted) {
        return {
          target,
          available: false,
          reason: "quota_exhausted",
          tier: "nearly_exhausted",
          ...(ext.usedPercent !== undefined ? { usedPercent: ext.usedPercent } : {}),
        };
      }
      if (ext.usedPercent !== undefined && ext.usedPercent >= exhaustedPercent) {
        return {
          target,
          available: false,
          reason: "quota_threshold_reached",
          tier: "nearly_exhausted",
          usedPercent: ext.usedPercent,
        };
      }
      return {
        target,
        available: true,
        reason: "ok",
        tier: ext.source,
        ...(ext.usedPercent !== undefined ? { usedPercent: ext.usedPercent } : {}),
      };
    }
  }

  return {
    target,
    available: true,
    reason: "ok",
    tier: signal.tier,
    ...(signal.usedPercent !== undefined ? { usedPercent: signal.usedPercent } : {}),
  };
}

export interface PickGptTargetsResult {
  candidates: OcxTaskDelegationGptTarget[];
  evaluations: GptTargetQuotaEvaluation[];
}

/** Return ALL GPT targets in priority order that currently have quota headroom. */
export function pickAvailableGptTargets(
  config: OcxConfig,
  combo: OcxTaskDelegationComboConfig,
  now = Date.now(),
  deps: GptTargetQuotaDeps = {},
): PickGptTargetsResult {
  const threshold = combo.gptQuotaExhaustedPercent ?? DEFAULT_GPT_QUOTA_EXHAUSTED_PERCENT;
  const evaluations: GptTargetQuotaEvaluation[] = [];
  const candidates: OcxTaskDelegationGptTarget[] = [];
  for (const target of combo.gptTargets) {
    const evalResult = evaluateGptTargetQuota(config, target, now, threshold, deps);
    evaluations.push(evalResult);
    if (evalResult.available) {
      candidates.push(target);
    }
  }
  return { candidates, evaluations };
}

export interface PickGptTargetResult {
  selected: OcxTaskDelegationGptTarget | null;
  evaluations: GptTargetQuotaEvaluation[];
}

/** Pick the first GPT target in priority order that has quota headroom. */
export function pickAvailableGptTarget(
  config: OcxConfig,
  combo: OcxTaskDelegationComboConfig,
  now = Date.now(),
  deps: GptTargetQuotaDeps = {},
): PickGptTargetResult {
  const result = pickAvailableGptTargets(config, combo, now, deps);
  return { selected: result.candidates[0] ?? null, evaluations: result.evaluations };
}
