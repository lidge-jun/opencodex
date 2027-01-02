/** Account-scoped Kiro management model evidence; never required for a request. */
import { join } from "node:path";
import { getConfigDir } from "../config/config-dir";
import { atomicWriteFileNoFollow } from "../config/atomic-write";
import { readBoundedRegularFileSync } from "../lib/bounded-file-read";
import type { ProviderAccount } from "../oauth/types";
import { getAccountSet } from "../oauth/store";
import type { OcxProviderConfig } from "../types";
import { providerOutboundPost, providerRedirectError, type ProviderOutboundDependencies } from "../lib/provider-outbound";
import { kiroEvidenceIdentity } from "./kiro-account-state-disk";
import { normalizeKiroModelId, KIRO_MODEL_CONTEXT_WINDOWS } from "./kiro-models";
import { kiroManagementHost, kiroUsageContextForAccount } from "./kiro-usage";
import { isValidModelDiscoveryModelId, MODEL_DISCOVERY_MAX_MODELS } from "./model-discovery-limits";
import { asRecord, QUOTA_JSON_READ_FAILURE, readQuotaJson, REQUEST_TIMEOUT_MS } from "./quota-wire";
import { readCacheStoreJson, writeCacheStoreJson } from "../state/db/dao/cache-phase";

const TARGET = "KiroControlPlaneBearerService.ListAvailableModels";
export const KIRO_MODEL_CATALOG_TTL_MS = 60 * 60_000;
export const KIRO_LIVE_REFRESH_MS = 30 * 60_000;
const LAST_GOOD_MS = 24 * 60 * 60_000;
const FAILURE_RETRY_MS = 60_000;

export interface KiroAccountModel { modelId: string; contextWindow?: number }
interface Row { identity: string; models: KiroAccountModel[]; observedAt: number; nextRefreshAt: number; failed?: boolean }
interface Flight { identity: string; promise: Promise<void> }
const rows = new Map<string, Row>();
const flights = new Map<string, Flight>();
/** Retry time after a failed discovery for an account that has no last good row to carry it. */
const failedUntil = new Map<string, { identity: string; at: number }>();

export function kiroModelDiscoveryEnabled(): boolean {
  return process.env.OPENCODEX_KIRO_MODEL_DISCOVERY !== "0";
}

function liveAccount(accountId: string): ProviderAccount | undefined {
  return getAccountSet("kiro")?.accounts.find(account => account.id === accountId
    && account.needsReauth !== true && account.paused !== true);
}

function currentIdentity(accountId: string): string | undefined {
  const account = liveAccount(accountId);
  return account ? kiroEvidenceIdentity(account) : undefined;
}

function validRow(account: ProviderAccount): Row | undefined {
  const live = liveAccount(account.id);
  if (!live || kiroEvidenceIdentity(live) !== kiroEvidenceIdentity(account)) return undefined;
  const row = rows.get(account.id);
  if (!row || row.identity !== kiroEvidenceIdentity(live)) return undefined;
  if (Date.now() - row.observedAt >= LAST_GOOD_MS) return undefined;
  return row;
}

/** Synchronous cache read; no token refresh and no network. */
export function readKiroAccountModels(account: ProviderAccount): KiroAccountModel[] | undefined {
  return validRow(account)?.models;
}

function parseModels(value: unknown): KiroAccountModel[] | undefined {
  const payload = asRecord(value);
  if (!payload || payload.nextToken || !Array.isArray(payload.models) || payload.models.length === 0
    || payload.models.length > MODEL_DISCOVERY_MAX_MODELS) return undefined;
  const seen = new Set<string>();
  const models: KiroAccountModel[] = [];
  for (const value of payload.models) {
    const item = asRecord(value);
    if (!item || !isValidModelDiscoveryModelId(item.modelId) || seen.has(item.modelId)) continue;
    seen.add(item.modelId);
    const limits = asRecord(item.tokenLimits);
    const limit = limits?.maxInputTokens;
    models.push({ modelId: item.modelId,
      ...(typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0
        ? { contextWindow: limit } : {}) });
  }
  return models.length ? models : undefined;
}

// Only persist the validated public model fields, never a raw reply, profile or credential.
function evidencePath(identity: string): string {
  return join(getConfigDir(), `kiro-models-${identity}.json`);
}

function restoreEvidence(account: ProviderAccount): void {
  if (validRow(account)) return;
  const identity = kiroEvidenceIdentity(account);
  const configDir = getConfigDir();
  try {
    const data = asRecord(
      readCacheStoreJson<unknown>({
        store: "kiro-model-catalog",
        docKey: identity,
        configDir,
        includeExpired: true,
        readLegacy: () => {
          try {
            return asRecord(JSON.parse(readBoundedRegularFileSync(evidencePath(identity), 512 * 1024).toString("utf8"))) ?? null;
          } catch {
            return null;
          }
        },
      }),
    );
    const at = data?.observedAt;
    if (typeof at !== "number" || !Number.isSafeInteger(at) || at > Date.now() || Date.now() - at >= LAST_GOOD_MS) return;
    const models = parseModels(data);
    if (models && currentIdentity(account.id) === identity) {
      // A disk hit is a fallback only. Always probe on the first live gather after restart.
      rows.set(account.id, { identity, models, observedAt: at, nextRefreshAt: 0 });
    }
  } catch { /* No usable snapshot. */ }
}

/** Opt-in live discovery shares the serving path's per-account flights and identity fences. */
export async function refreshKiroRoster(provider: OcxProviderConfig, force = false,
  dependencies: ProviderOutboundDependencies = {}): Promise<number> {
  if (provider.disabled || provider.liveModels !== true || provider.adapter !== "kiro"
    || provider.authMode !== "oauth" || !kiroModelDiscoveryEnabled()) return 0;
  const pending = (getAccountSet("kiro")?.accounts ?? []).filter(a => !a.paused && !a.needsReauth);
  const fresh = new Set<string>();
  // Bound simultaneous token and management requests even for large account pools.
  async function worker(): Promise<void> {
    for (let account = pending.shift(); account; account = pending.shift()) {
      restoreEvidence(account);
      refreshKiroAccountModelsDetached(account, provider, dependencies, force);
      await flights.get(account.id)?.promise;
      const row = validRow(account);
      if (row && !row.failed && row.nextRefreshAt > Date.now()) {
        for (const model of row.models) fresh.add(model.modelId);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, pending.length) }, worker));
  return fresh.size;
}

/** Start an identity-fenced refresh without adding its latency to the serving request. */
export function refreshKiroAccountModelsDetached(
  account: ProviderAccount,
  providerConfig: OcxProviderConfig,
  dependencies: ProviderOutboundDependencies = {},
  force = false,
): void {
  if (!kiroModelDiscoveryEnabled() || account.needsReauth === true || account.paused === true) return;
  const identity = kiroEvidenceIdentity(account);
  if (currentIdentity(account.id) !== identity) return;
  const old = validRow(account);
  if (!force && old && Date.now() < old.nextRefreshAt) return;
  const failed = failedUntil.get(account.id);
  if (!force && !old && failed?.identity === identity && Date.now() < failed.at) return;
  if (flights.get(account.id)?.identity === identity) return;

  const flight = (async (): Promise<void> => {
    let fresh: KiroAccountModel[] | undefined;
    try {
      const ctx = await kiroUsageContextForAccount(account.id);
      if (currentIdentity(account.id) !== identity || !ctx.profileArn) return;
      const url = new URL(kiroManagementHost(ctx));
      url.searchParams.set("origin", "AI_EDITOR");
      url.searchParams.set("profileArn", ctx.profileArn);
      const response = await providerOutboundPost("kiro", providerConfig, url.toString(), {
        headers: {
          authorization: `Bearer ${ctx.access}`,
          "content-type": "application/x-amz-json-1.0",
          accept: "application/json",
          "x-amz-target": TARGET,
          "x-amzn-codewhisperer-optout": "true",
        },
        body: JSON.stringify({ origin: "AI_EDITOR", profileArn: ctx.profileArn }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }, dependencies);
      if (response.ok && !await providerRedirectError(response, url.toString())) {
        const body = await readQuotaJson(response);
        if (body !== QUOTA_JSON_READ_FAILURE) fresh = parseModels(body);
      }
    } catch {
      // Management discovery is advisory. Keep the last good row on every failure.
    }
    if (currentIdentity(account.id) !== identity) return;
    const now = Date.now();
    if (fresh) {
      rows.set(account.id, { identity, models: fresh, observedAt: now,
        nextRefreshAt: now + (providerConfig.liveModels ? KIRO_LIVE_REFRESH_MS : KIRO_MODEL_CATALOG_TTL_MS) });
      if (providerConfig.liveModels === true) {
        const payload = {
          observedAt: now,
          models: fresh.map(({ modelId, contextWindow }) => ({ modelId, tokenLimits: { maxInputTokens: contextWindow } })),
        };
        writeCacheStoreJson({
          store: "kiro-model-catalog",
          docKey: identity,
          configDir: getConfigDir(),
          value: payload,
          expiresAtMs: now + LAST_GOOD_MS,
          updatedAtMs: now,
          writeLegacy: () => {
            try {
              atomicWriteFileNoFollow(evidencePath(identity), JSON.stringify(payload));
            } catch { /* Read-only homes still have the in-memory cache. */ }
          },
        });
      }
      failedUntil.delete(account.id);
    } else if (old) rows.set(account.id, { ...old, failed: true, nextRefreshAt: now + FAILURE_RETRY_MS });
    // Without a last good row the failure still has to back off, or every serving request
    // after a restart would start another discovery while the endpoint is failing.
    else failedUntil.set(account.id, { identity, at: now + FAILURE_RETRY_MS });
  })();
  flights.set(account.id, { identity, promise: flight });
  void flight.catch(() => {}).finally(() => {
    if (flights.get(account.id)?.promise === flight) flights.delete(account.id);
  });
}

export function kiroAccountSupportsModel(accountId: string, model: string): boolean | undefined {
  const account = liveAccount(accountId);
  const models = account ? readKiroAccountModels(account) : undefined;
  if (!models) return undefined;
  const normalized = normalizeKiroModelId(model);
  return models.some(row => row.modelId === model || row.modelId === normalized);
}

/** Include the static floor while any live account has no observed limit. */
export function kiroObservedContextWindow(model: string): number | undefined {
  const normalized = normalizeKiroModelId(model);
  if (normalized === "auto") return undefined;
  const accounts = getAccountSet("kiro")?.accounts.filter(account => account.needsReauth !== true && account.paused !== true) ?? [];
  const limits: number[] = [];
  let unknown = accounts.length === 0;
  for (const account of accounts) {
    const hit = readKiroAccountModels(account)?.find(row => row.modelId === model || row.modelId === normalized);
    if (hit?.contextWindow === undefined) unknown = true;
    else limits.push(hit.contextWindow);
  }
  const staticWindow = KIRO_MODEL_CONTEXT_WINDOWS[normalized];
  if (unknown && staticWindow !== undefined) limits.push(staticWindow);
  return limits.length ? Math.min(...limits) : undefined;
}

export function clearKiroAccountModels(accountId?: string): void {
  if (accountId) { rows.delete(accountId); flights.delete(accountId); failedUntil.delete(accountId); }
  else { rows.clear(); flights.clear(); failedUntil.clear(); }
}

/** Deterministic test seam; production requests never call this. */
export function awaitKiroModelRefreshForTests(accountId: string): Promise<void> {
  return flights.get(accountId)?.promise ?? Promise.resolve();
}
