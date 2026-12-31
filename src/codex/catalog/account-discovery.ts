import { createHash } from "node:crypto";
import {
  getFreshCached,
  getStaleCached,
  isModelsFetchCoolingDown,
  markModelsFetchFailure,
  markProviderDiscoveryFailed,
  markProviderDiscoveryOk,
} from "../model-cache";
import type { OcxProviderConfig } from "../../types";
import { keepReasoningLevels } from "../../reasoning-effort";
import { getProviderRegistryEntry } from "../../providers/registry";
import { filterCursorConfiguredModelsByLiveDiscovery } from "../../adapters/cursor/discovery";
import { fetchCursorUsableModels } from "../../adapters/cursor/live-models";
import {
  cursorLiveRosterScope,
  recordLiveCursorClaudeModels,
  recordLiveCursorMaxModeModels,
} from "../../adapters/cursor/catalog";
import {
  discoverQoderModels,
  fetchQoderModels,
  markQoderDiscoveryCommitted,
  qoderDiscoveryJoinable,
  uncommittedQoderDiscovery,
} from "../../adapters/qoder/live-models";
import { resolveQoderProfile } from "../../adapters/qoder/profiles";
import { CODEBUDDY_PROFILES, type CodeBuddyProfile } from "../../adapters/codebuddy/profiles";
import { fetchCodeBuddyModels } from "../../adapters/codebuddy/live-models";
import { resolveProfileByBaseUrl } from "../../adapters/coding-agent/profile";
import { fetchDevinUsableModels } from "../../adapters/devin/live-models";
import { resolveDevinApiBaseUrl } from "../../oauth/devin/api-base";
import { resolveZedModels } from "../../providers/zed";
import type { CatalogModel } from "./parsing";
import type { ModelsAuthResolution } from "./gather-capture";
import { applyConfigHintsToCachedModels } from "./model-hints";
import type { DiscoverySession, ProviderModelsResult } from "./discovery-session";

type QoderDiscoveryResult = Awaited<ReturnType<typeof fetchQoderModels>>;

function accountRoster(session: DiscoverySession, authority: string) {
  const { name, prov, captured, configured, ttlMs, observed, withConfiguredRetention, publishCache,
    isCurrentCacheGeneration, supersededSuccess } = session;
  const { metadataConfigDir, metadataModelIdCaseFold, effectiveAlias } = captured;
  const project = (rows: CatalogModel[]) => {
    if (prov.adapter === "devin") {
      return applyConfigHintsToCachedModels(name, prov, rows, undefined, undefined, undefined, metadataConfigDir, false);
    }
    if (prov.adapter === "cursor") {
      return applyConfigHintsToCachedModels(name, prov, rows, undefined, metadataModelIdCaseFold, effectiveAlias, metadataConfigDir, false);
    }
    return session.applyHints(rows);
  };
  const fresh = () => {
    const rows = getFreshCached(name, ttlMs, Date.now(), authority);
    return rows && observed(withConfiguredRetention(project(rows)), "authoritative");
  };
  const stale = () => getStaleCached(name, authority);
  const cooling = () => isModelsFetchCoolingDown(name, undefined, undefined, authority);
  const degraded = (rows: CatalogModel[] | null = stale()) =>
    observed(withConfiguredRetention(rows ? project(rows) : configured), "degraded");
  const publish = (models: CatalogModel[], count: number, onAccepted?: () => void) => {
    const forCache = withConfiguredRetention(models, { retainComboTargets: false });
    if (!isCurrentCacheGeneration()) return observed(withConfiguredRetention(configured), "degraded", false);
    if (!publishCache(forCache, authority)) return supersededSuccess(withConfiguredRetention(forCache));
    onAccepted?.();
    markProviderDiscoveryOk(name, count);
    return observed(withConfiguredRetention(forCache, { warnDrops: prov.adapter !== "devin" }), "authoritative");
  };
  return { fresh, stale, cooling, degraded, publish };
}

export async function discoverCodeBuddy(session: DiscoverySession, apiKey?: string): Promise<ProviderModelsResult> {
  const { name, prov, configured, observed, claimPublication, hints } = session;
  if (!apiKey) return observed(configured, "degraded");
  const resolvedProfile = resolveProfileByBaseUrl(CODEBUDDY_PROFILES, prov.baseUrl);
  if (!resolvedProfile) return observed(configured, "degraded");
  const profile = resolvedProfile as CodeBuddyProfile;
  const authorityIdentity = createHash("sha256").update(apiKey).digest("hex");
  const roster = accountRoster(session, authorityIdentity);
  const fresh = roster.fresh();
  if (fresh) return fresh;
  const stale = roster.stale();
  if (roster.cooling() && stale) return roster.degraded(stale);
  const live = await fetchCodeBuddyModels(profile, apiKey);
  if (live.ok) {
    return roster.publish(live.models.map(id => ({ id, provider: name, ...hints(id) })), live.models.length);
  }
  if (claimPublication()) {
    markModelsFetchFailure(name, undefined, authorityIdentity);
    markProviderDiscoveryFailed(name, { reason: "provider" });
    console.warn(`[opencodex] CodeBuddy model discovery failed [${live.error}]${live.status === undefined ? "" : ` status=${live.status}`}; using stale/static catalog degradation.`);
  }
  return roster.degraded();
}

export async function discoverZed(session: DiscoverySession, auth: ModelsAuthResolution): Promise<ProviderModelsResult> {
  const { name, prov, configured, observed, claimPublication, hints } = session;
  const { apiKey } = auth;
  if (!apiKey || !auth.oauthAccountId || !auth.oauthProviderUserId) return observed(configured, "degraded");
  // Zed's roster and short-lived inference token are both account-scoped. Keep the
  // catalog cache bound to the same pair so a multi-account switch cannot reuse a stale
  // roster even when the provider destination is unchanged.
  const authorityIdentity = createHash("sha256")
    .update(JSON.stringify([auth.oauthAccountId, apiKey])).digest("hex");
  const roster = accountRoster(session, authorityIdentity);
  const fresh = roster.fresh();
  if (fresh) return fresh;
  const stale = roster.stale();
  if (roster.cooling() && stale) return roster.degraded(stale);
  const zedFetch = (prov as OcxProviderConfig & { fetch?: typeof globalThis.fetch }).fetch;
  try {
    const live = await resolveZedModels(
      // Zed signs with its own user id; the slot id only keys the catalog cache above.
      { userId: auth.oauthProviderUserId, accessToken: apiKey },
      { signal: AbortSignal.timeout(8_000), ...(zedFetch ? { fetchFn: zedFetch } : {}) },
    );
    const discovered = live.models.map(model => {
      const reasoningEfforts = keepReasoningLevels(model.supportedEffortLevels);
      return {
        id: model.id,
        provider: name,
        ...(model.contextLength ? { contextWindow: model.contextLength } : {}),
        ...(model.maxOutputTokens ? { maxOutputTokens: model.maxOutputTokens } : {}),
        ...(model.supportsImages ? { inputModalities: ["text", "image"] } : {}),
        ...(reasoningEfforts?.length ? { reasoningEfforts } : {}),
        ...hints(model.id),
      } as CatalogModel;
    });
    return roster.publish(discovered, live.models.length);
  } catch {
    if (claimPublication()) {
      markModelsFetchFailure(name, undefined, authorityIdentity);
      markProviderDiscoveryFailed(name, { reason: "provider" });
    }
    return roster.degraded(stale);
  }
}

export async function discoverQoder(session: DiscoverySession, apiKey?: string): Promise<ProviderModelsResult> {
  const { name, prov, configured, observed, claimPublication, cacheGeneration, hints } = session;
  if (!apiKey) return observed(configured, "degraded");
  const profile = resolveQoderProfile(prov.baseUrl);
  if (!profile) return observed(configured, "degraded");
  // Qoder's model list is entitlement-specific. Bind cache reads/writes to an irreversible PAT
  // fingerprint so an account switch cannot observe another account's roster, even if a caller
  // bypasses the normal config mutation path that clears provider caches.
  const authorityIdentity = createHash("sha256").update(apiKey).digest("hex");
  const discoveryScope = `${name}\0${cacheGeneration}`;
  // A finished run no gather has stored yet (the dashboard test stopped waiting for it) outranks
  // a fresh cached roster; the cached roster stays as the fallback until this one is stored.
  const unstored = uncommittedQoderDiscovery(profile, apiKey, discoveryScope);
  const roster = accountRoster(session, authorityIdentity);
  const fresh = unstored ? null : roster.fresh();
  if (fresh) return fresh;
  const scopedStale = roster.stale();
  // A run another caller started (the dashboard test) is joined even inside the failure
  // cooldown: its late success is what the catalog re-sync after it is waiting for.
  if (!unstored && isModelsFetchCoolingDown(name) && scopedStale && !qoderDiscoveryJoinable(profile, apiKey, discoveryScope)) {
    return roster.degraded(scopedStale);
  }
  // Background discovery: waits for the full CLI bound, shared with any concurrent caller.
  const live: QoderDiscoveryResult = unstored ?? await discoverQoderModels(profile, apiKey, discoveryScope);
  if (live.ok) {
    return roster.publish(live.models.map(id => ({ id, provider: name, ...hints(id) })), live.models.length,
      () => markQoderDiscoveryCommitted(profile, apiKey, discoveryScope));
  }
  if (claimPublication()) {
    markModelsFetchFailure(name);
    markProviderDiscoveryFailed(name, { reason: "provider" });
    console.warn(`[opencodex] Qoder model discovery for "${name}" failed [${live.error}]${live.detail ? `: ${live.detail}` : ""}; using stale/static catalog degradation.`);
  }
  return roster.degraded();
}

export async function discoverDevin(session: DiscoverySession, auth: ModelsAuthResolution): Promise<ProviderModelsResult> {
  const { name, prov, configured, observed, claimPublication, hints } = session;
  const { apiKey } = auth;
  if (!apiKey) return observed(configured, "degraded");
  // Both the credential and its validated tenant destination own this roster.
  // The registered Devin route ignores a saved baseUrl override; discovery must
  // use that same fixed destination when the stored tenant URL is invalid.
  const configuredBase = name === "devin" ? getProviderRegistryEntry(name)?.baseUrl ?? prov.baseUrl : prov.baseUrl;
  const destination = resolveDevinApiBaseUrl(auth.oauthApiBaseUrl ?? configuredBase);
  const authorityIdentity = createHash("sha256")
    .update(JSON.stringify([apiKey, destination])).digest("hex");
  const roster = accountRoster(session, authorityIdentity);
  const fresh = roster.fresh();
  if (fresh) return fresh;
  if (roster.cooling()) return roster.degraded();
  // The OAuth snapshot owns both values: never combine one account's durable
  // key with the registry's default host or another account's tenant host.
  const liveResult = await fetchDevinUsableModels({
    apiKey,
    baseUrl: destination,
  });
  if (liveResult.ok) {
    const result = liveResult.models.map((id) => {
      const liveWindow = liveResult.contextWindows[id];
      return {
        id,
        provider: name,
        ...(liveWindow ? { contextWindow: liveWindow } : {}),
        // Use the effort variants available to this account.
        ...(liveResult.efforts[id]?.length ? { reasoningEfforts: liveResult.efforts[id] } : {}),
        // The family's effective enabled default, matching an unset effort at request time.
        ...(liveResult.defaultEfforts[id] ? { defaultReasoningEffort: liveResult.defaultEfforts[id] } : {}),
        // Exact declarations take precedence over the live modality vote.
        ...(liveResult.inputModalities[id]?.length ? { inputModalities: liveResult.inputModalities[id] } : {}),
        ...hints(id),
      } as CatalogModel;
    });
    return roster.publish(result, liveResult.models.length);
  }
  if (claimPublication()) {
    markModelsFetchFailure(name, undefined, authorityIdentity);
    markProviderDiscoveryFailed(name, { reason: liveResult.error === "auth" ? "provider" : "invalid_response" });
  }
  return roster.degraded();
}

export async function discoverCursor(session: DiscoverySession, apiKey?: string): Promise<ProviderModelsResult> {
  const { name, prov, configured, observed, claimPublication } = session;
  if (!apiKey) return observed(configured, "degraded");
  // The credential scopes both plan entitlements and the cooldown after a failed RPC.
  const authorityIdentity = createHash("sha256").update(apiKey).digest("hex");
  const roster = accountRoster(session, authorityIdentity);
  const fresh = roster.fresh();
  if (fresh) return fresh;
  if (roster.cooling()) return roster.degraded();
  const cursorFetch = (prov as OcxProviderConfig & { fetch?: typeof globalThis.fetch }).fetch;
  const liveResult = await fetchCursorUsableModels({
    apiKey,
    baseUrl: prov.baseUrl,
    upstreamHttpVersion: prov.upstreamHttpVersion,
    ...(cursorFetch ? { fetch: cursorFetch } : {}),
  });
  if (liveResult.ok) {
    const available = filterCursorConfiguredModelsByLiveDiscovery(
      configured,
      liveResult.models,
      liveResult.maxModeModels ?? [],
    );
    const result = available.length > 0 ? available : configured;
    return roster.publish(result, liveResult.models.length, () => {
      // Publish roster-derived state only for a discovery the cache accepted: a stale
      // in-flight capture (generation revoked by a credential/config change) must not
      // overwrite the spelling or Max-Mode evidence of the newer one.
      const liveRosterScope = { provider: name, key: cursorLiveRosterScope(prov.baseUrl, apiKey) };
      recordLiveCursorClaudeModels(liveResult.models, liveRosterScope);
      recordLiveCursorMaxModeModels(liveResult.maxModeModels ?? [], liveRosterScope);
    });
  }
  if (claimPublication()) {
    markModelsFetchFailure(name, undefined, authorityIdentity);
    markProviderDiscoveryFailed(name, { reason: "provider" });
    console.warn(
      `[opencodex] Cursor model discovery for "${name}" failed [${liveResult.error}]${liveResult.detail ? `: ${liveResult.detail}` : ""}; using stale/static catalog degradation.`,
    );
  }
  return roster.degraded();
}
