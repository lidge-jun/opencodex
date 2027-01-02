// Reads existing quota signals and falls back to local proxy or disk snapshots.
import { readFileSync } from "node:fs";
import { signalWithTimeout } from "../lib/abort";
import type { OcxConfig } from "../types";
import { resolveComboTargetProvider } from "../combos/target-provider";
import { jevQuotaSignalForTarget, JEV_QUOTA_SIGNAL_MAX_AGE_MS } from "../combos/jev-quota";
import { CODEX_EXHAUSTED_USAGE_PERCENT } from "../codex/quota-types";
import { getConfigDir } from "../config/paths";
import { readRuntimePort } from "../config/process-state";
import { runningProxyUpdateHeaders } from "../oauth/login-cli";
import { isSelectableCodexPoolAccount, MAIN_CODEX_ACCOUNT_ID } from "../codex/account-id";
import type { QuotaPool, QuotaPoolWindow } from "../quota-pool/contract";
import { quotaPoolAccountRef, readQuotaPoolIdentity } from "../quota-pool/identity";
import { comboDestinationQuotaExhausted } from "../router";
import { isAgyComboTarget } from "../server/responses/compaction-selector";
import { providerCodexAccountMode } from "../providers/registry";
import { isCodexAccountPlanExcluded } from "../codex/routing/selection";
import { configuredCodexMainDuplicate } from "../codex/collision-identity";
import { DEFAULT_GPT_QUOTA_EXHAUSTED_PERCENT } from "./config";
import { readCodexDiskQuotaSnapshot, readProviderDiskQuotaSnapshot } from "./gpt-quota-cache";
import type { OcxTaskDelegationGptTarget } from "./types";

const PROXY_QUOTA_TIMEOUT_MS = 800;

interface ExternalGptQuotaEntry {
  scoped?: Record<string, { usedPercent?: number; exhausted: boolean }>;
  accounts?: Array<{ usedPercent?: number; exhausted: boolean; scoped?: Record<string, { usedPercent?: number; exhausted: boolean }> }>;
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
  fetchProxyQuotaPool?: (signal: AbortSignal) => Promise<QuotaPool | null>;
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
  scope?: string,
): { usedPercent?: number; exhausted: boolean } {
  let worstPercent: number | undefined;
  let exhausted = false;
  for (const w of windows ?? []) {
    if (!w || typeof w !== "object" || w.scopeModel !== scope) continue;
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

function configuredQuotaAccountRefs(pool: QuotaPool, config: OcxConfig, identity: ReturnType<typeof readQuotaPoolIdentity>): { configuredAccountRefs: Map<string, string>; mainAccountRef: string | undefined } {
  const configuredAccountRefs = new Map<string, string>();
  let mainAccountRef: string | undefined;
  if (identity && pool.producer?.homeId === identity.homeId) {
    mainAccountRef = quotaPoolAccountRef(identity, "openai", MAIN_CODEX_ACCOUNT_ID);
    configuredAccountRefs.set(mainAccountRef, MAIN_CODEX_ACCOUNT_ID);
    for (const account of config.codexAccounts ?? []) {
      if (!isSelectableCodexPoolAccount(account)) continue;
      configuredAccountRefs.set(quotaPoolAccountRef(identity, "openai", account.id), account.id);
    }
    for (const configuredId of Object.values(config.codexAccountNamespaces ?? {})) {
      const accountId = configuredId === "@main" ? MAIN_CODEX_ACCOUNT_ID : configuredId;
      configuredAccountRefs.set(quotaPoolAccountRef(identity, "openai", accountId), accountId);
    }
  }
  return { configuredAccountRefs, mainAccountRef };
}

function accountQuota(acc: QuotaPool["providers"][number]["accounts"][number], now: number) {
  const w = parseWindowWorst(acc.windows, now);
  const exhausted = w.exhausted || (acc.provider === "openai" && acc.state === "exhausted"
    && (!acc.windows?.length || (w.usedPercent ?? 0) >= CODEX_EXHAUSTED_USAGE_PERCENT));
  return { ...w, exhausted };
}

function scopedQuota(windows: readonly QuotaPoolWindow[] | undefined, now: number) {
  return Object.fromEntries([...new Set((windows ?? []).flatMap(w => w?.scopeModel ? [w.scopeModel] : []))]
    .map(scope => [scope, parseWindowWorst(windows, now, scope)] as const)
    .filter(([, value]) => value.exhausted || value.usedPercent !== undefined));
}

function applyAccountQuota(out: ExternalGptQuotaSnapshot, prov: QuotaPool["providers"][number], aggregateAccounts: QuotaPool["providers"][number]["accounts"], now: number, scopedFields: { scoped?: NonNullable<ExternalGptQuotaSnapshot[string]["scoped"]> }): void {
      let bestPercent: number | undefined;
      let allKnown = aggregateAccounts.length > 0;
      let allExhausted = true;
      for (const acc of aggregateAccounts) {
        const w = accountQuota(acc, now);
        if (!w.exhausted) allExhausted = false;
        if (!w.exhausted && w.usedPercent === undefined) allKnown = false;
        if (!w.exhausted && w.usedPercent !== undefined) {
          if (bestPercent === undefined || w.usedPercent < bestPercent) bestPercent = w.usedPercent;
        }
      }
      const accounts = aggregateAccounts.map(acc => ({ ...accountQuota(acc, now), scoped: scopedQuota(acc.windows, now) }));
      if (allKnown || scopedFields.scoped || accounts.some(account => Object.keys(account.scoped).length)) {
        out[prov.provider] = {
          ...scopedFields,
          accounts,
          ...(allKnown && bestPercent !== undefined ? { usedPercent: bestPercent } : {}),
          exhausted: allExhausted,
          source: "proxy_api",
        };
      }
}

function snapshotFromQuotaPool(
  pool: QuotaPool,
  now: number,
  config: OcxConfig,
  identity: ReturnType<typeof readQuotaPoolIdentity>,
): ExternalGptQuotaSnapshot {
  const out: ExternalGptQuotaSnapshot = {};
  if (!pool || !Array.isArray(pool.providers)) return out;
  const { configuredAccountRefs, mainAccountRef } = configuredQuotaAccountRefs(pool, config, identity);
  for (const prov of pool.providers) {
    if (!prov || typeof prov.provider !== "string") continue;
    const poolOnlyOpenai = prov.provider === "openai" && config.codexPool?.poolOnly === true;
    if (poolOnlyOpenai && !mainAccountRef) continue;
    const activeAccounts = Array.isArray(prov.accounts)
      ? prov.accounts.filter(acc => acc && acc.state !== "paused" && acc.state !== "reauth")
      : [];
    const provider = config.providers[prov.provider];
    const usesAccounts = prov.provider === "openai" || provider?.adapter === "claude-cli" || provider?.authMode === "oauth";
    const windows = prov.pooled?.windows ?? [];
    const scoped = scopedQuota(windows, now);
    const scopedFields = Object.keys(scoped).length ? { scoped } : {};
    if (usesAccounts && activeAccounts.length > 0) {
      const aggregateAccounts = prov.provider === "openai"
        ? activeAccounts.filter(acc => {
          if (acc.provider !== "openai") return false;
          const accountId = configuredAccountRefs.get(acc.accountRef);
          if (poolOnlyOpenai && acc.accountRef === mainAccountRef) return false;
          if (accountId && accountId !== MAIN_CODEX_ACCOUNT_ID
            && (isCodexAccountPlanExcluded(config, accountId) || configuredCodexMainDuplicate(config, accountId))) return false;
          return true;
        })
        : activeAccounts;
      if (prov.provider === "openai") {
        for (const acc of activeAccounts) {
          const accountId = acc.provider === "openai" ? configuredAccountRefs.get(acc.accountRef) : undefined;
          const w = accountQuota(acc, now);
          const scoped = scopedQuota(acc.windows, now);
          if (accountId && (w.exhausted || w.usedPercent !== undefined || Object.keys(scoped).length)) {
            out[`codexAccount:${accountId}`] = {
              ...(w.usedPercent !== undefined ? { usedPercent: w.usedPercent } : {}),
              ...(Object.keys(scoped).length ? { scoped } : {}),
              exhausted: w.exhausted,
              source: "proxy_api",
            };
          }
        }
      }
      applyAccountQuota(out, prov, aggregateAccounts, now, scopedFields);
      continue;
    }
    if (poolOnlyOpenai) continue;
    const pooled = parseWindowWorst(prov.pooled?.windows, now);
    if (pooled.exhausted || pooled.usedPercent !== undefined || scopedFields.scoped) {
      out[prov.provider] = {
        ...scopedFields,
        ...(pooled.usedPercent !== undefined ? { usedPercent: pooled.usedPercent } : {}),
        exhausted: pooled.exhausted,
        source: "proxy_api",
      };
    }
  }
  return out;
}

async function defaultFetchProxyQuotaPool(signal: AbortSignal): Promise<QuotaPool | null> {
  const runtime = readRuntimePort();
  if (!runtime || !Number.isInteger(runtime.port) || runtime.port <= 0 || runtime.port > 65_535) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${runtime.port}/api/quota-pool`, {
      method: "GET",
      headers: runningProxyUpdateHeaders(),
      signal,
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
  options: { configDir?: string; now?: number; signal?: AbortSignal; timeoutMs?: number } = {},
  deps: GptTargetQuotaDeps = {},
): Promise<ExternalGptQuotaSnapshot | null> {
  const now = options.now ?? Date.now();
  const configDir = options.configDir ?? getConfigDir();
  const merged: ExternalGptQuotaSnapshot = {};

  const canUseDefaultProxy = !deps.fetchProxyQuotaPool
    && configDir === getConfigDir()
    && !deps.readQuotaSignal
    && !deps.isDestinationQuotaExhausted;
  const budget = Math.min(PROXY_QUOTA_TIMEOUT_MS, options.timeoutMs ?? PROXY_QUOTA_TIMEOUT_MS);
  if ((deps.fetchProxyQuotaPool || canUseDefaultProxy) && !options.signal?.aborted && budget > 0) {
    const { signal, cleanup } = signalWithTimeout(budget, options.signal);
    try {
      const stopped = new Promise<null>(resolve => signal.addEventListener("abort", () => resolve(null), { once: true }));
      const pool = await Promise.race([(deps.fetchProxyQuotaPool ?? defaultFetchProxyQuotaPool)(signal), stopped]);
      if (pool) {
        Object.assign(merged, snapshotFromQuotaPool(pool, now, config, readQuotaPoolIdentity(configDir)));
      }
    } catch { /* passive read; fall back to disk caches */ }
    finally { cleanup(); }
  }

  const readDiskFile = deps.readDiskFile ?? defaultReadDiskFile;
  const providerDisk = readProviderDiskQuotaSnapshot(config, configDir, now, readDiskFile);
  const codexDisk = readCodexDiskQuotaSnapshot(config, configDir, now, readDiskFile);
  for (const [key, entry] of Object.entries({ ...codexDisk, ...providerDisk })) {
    const proxy = merged[key];
    if (!proxy) merged[key] = entry;
    else if (proxy.usedPercent === undefined && !proxy.exhausted) merged[key] = { ...entry, scoped: proxy.scoped, accounts: proxy.accounts };
  }

  return Object.keys(merged).length > 0 ? merged : null;
}

/** Evaluate whether one GPT target currently has quota headroom for a new delegated task. */
export function externalQuotaForDestination(
  snapshot: ExternalGptQuotaSnapshot,
  providerName: string,
  provider: OcxConfig["providers"][string],
  accountId?: string,
  requestedProvider = providerName,
  model?: string,
) {
  const fixedAccount = accountId ?? (providerName === "openai" && providerCodexAccountMode(providerName, provider) === "direct" ? MAIN_CODEX_ACCOUNT_ID : undefined);
  const entry = fixedAccount ? snapshot[`codexAccount:${fixedAccount}`] : snapshot[requestedProvider] ?? snapshot[providerName];
  if (!entry || !model) return entry;
  const parts = model.toLowerCase().split(/[^a-z0-9]+/);
  const scopeNames = [model, ...parts.map(part => `family:${part}`)];
  if (entry.accounts?.some(account => scopeNames.some(name => account.scoped?.[name]))) {
    const accounts = entry.accounts.map(account => scopeNames.reduce((result, name) => {
      const scope = account.scoped?.[name];
      return scope ? { ...result, exhausted: result.exhausted || scope.exhausted,
        usedPercent: scope.usedPercent === undefined ? result.usedPercent : Math.max(result.usedPercent ?? 0, scope.usedPercent) } : result;
    }, scopeNames.some(name => account.scoped?.[name]) ? account : { ...account, usedPercent: undefined }));
    const available = accounts.filter(account => !account.exhausted);
    const known = available.every(account => account.usedPercent !== undefined);
    return { ...entry, exhausted: available.length === 0,
      usedPercent: known && available.length ? Math.min(...available.map(account => account.usedPercent!)) : undefined };
  }
  const scopes = scopeNames.map(name => entry.scoped?.[name]).filter(scope => scope !== undefined);
  return scopes.reduce<typeof entry>((result, scope) => ({
    ...result,
    exhausted: result.exhausted || scope.exhausted,
    usedPercent: scope.usedPercent === undefined ? result.usedPercent : Math.max(result.usedPercent ?? 0, scope.usedPercent),
  }), entry);
}

export function evaluateGptTargetQuota(
  config: OcxConfig,
  target: OcxTaskDelegationGptTarget,
  now = Date.now(),
  exhaustedPercent = DEFAULT_GPT_QUOTA_EXHAUSTED_PERCENT,
  deps: GptTargetQuotaDeps = {},
): GptTargetQuotaEvaluation {
  if (isAgyComboTarget(config, target)) {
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
    const ext = externalQuotaForDestination(deps.externalSnapshot, resolved.providerName,
      resolved.provider, resolved.codexAccountId, target.provider, target.model);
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
