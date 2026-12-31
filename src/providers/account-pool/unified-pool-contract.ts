// Unified multi-account pool contract across Codex, Anthropic OAuth, Generic OAuth, API-key pools, and
// Mistral Vibe ACP profiles.
import { createHash } from "node:crypto";
import type { CacheAffinityMode, OcxConfig, OcxProviderConfig } from "../../types";
import { getRoutingCached } from "../../codex/model-cache";
import {
  getEffectiveActiveCodexAccountId,
  listLiveCodexAccountIds,
} from "../../codex/routing";
import { runPassiveReadSync } from "../../lib/passive-read";
import { anthropicModelQuotaFor } from "../../oauth/anthropic-model-quota";
import { resolveAnthropicModelRouteForInstance } from "../../oauth/anthropic-model-routes";
import { anthropicRatePolicyFor } from "../../oauth/anthropic-rate-limit-policy";
import { anthropicRoutingFor } from "../../oauth/anthropic-routing";
import { isAnthropicPoolCredentialUsable } from "../../oauth/anthropic-routing-health";
import { isGenericFailoverProvider } from "../../oauth/generic-account-failover";
import { genericAccountEffectiveCooldownSnapshot } from "../../oauth/generic-account-health-store";
import { isPoolKernelActive } from "../../oauth/pool-kernel";
import { getAccountSet } from "../../oauth/store";
import type { RouteHealthEvidence } from "../../routing/trace";
import { configuredAnthropicInstance, isAnthropicOAuthInstance, type AnthropicInstanceId } from "../anthropic-instance";
import { getKeyCooldownUntil } from "../api-key-cooldowns";
import { apiKeyPoolEntryId, isKeyAuthProvider } from "../api-keys";
import { resolveModelAlias } from "../default-aliases";
import { getProviderRegistryEntry } from "../registry";
import { registryModelIdKeys } from "../registry/model-ids";
import { decodeRoutedModelId } from "../slug-codec";
import { providerMatchesRegistryTransportWithStaticGuards } from "../static-model-discovery";
import { codexAccountCircuitState, deriveAccountCircuitState, type PoolCircuitState } from "./circuit-state";
import { getRequestLogEntries } from "../../server/request-log";
import {
  deriveServerMuseLimitObservationsByAccount,
  MUSE_PROVIDER_ID,
} from "../quota-unified/muse-observation";
import { getVibeProfileCooldownUntil, listEligibleVibePoolProfiles } from "../../adapters/vibe-acp/pool";

export { isPoolKernelActive, deriveAccountCircuitState };
export type { PoolCircuitState };

const API_KEY_POOL_STRATEGIES = ["round-robin", "fill-first", "quota"] as const;
type ApiKeyPoolStrategy = typeof API_KEY_POOL_STRATEGIES[number];

export type ApiKeyCacheAffinityMode = CacheAffinityMode;

export type UnifiedPoolKind = "codex" | "anthropic" | "generic" | "api-key" | "vibe-acp";

export function parseApiKeyPoolStrategy(value: unknown): ApiKeyPoolStrategy | null {
  return value === "round-robin" || value === "fill-first" || value === "quota" ? value : null;
}

export function parseApiKeyCacheAffinity(value: unknown): ApiKeyCacheAffinityMode | null {
  return value === "auto" || value === "session" || value === "turn" || value === "off" ? value : null;
}

// Single-account ACP, subscription-CLI, and keyless free adapters that carry `authKind: "key"` +
// `keyOptional: true` in the registry only so they are not classified as local servers.
const NON_KEY_POOL_ADAPTERS = new Set([
  "agy-acp",
  "codex-app-server",
  "cursor-acp",
  "grok-acp",
  "vibe-acp",
  "claude-cli",
  "step-cli",
  "mimo-free",
]);

const NON_KEY_POOL_PROVIDER_IDS = new Set([
  "openai",
  "antigravity-acp",
  "agy-acp",
  "codex-app-server",
  "cursor-acp",
  "grok-acp",
  "mistral-vibe-acp",
  "vibe-acp",
  "claude-cli",
  "step-cli",
  "mimo-free",
  "ollama",
  "vllm",
  "lm-studio",
  "omlx",
  "rapid-mlx",
]);

function isLoopbackBaseUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return host === "localhost"
      || host.endsWith(".localhost")
      || host === "::1"
      || host === "0.0.0.0"
      || host === "::"
      || /^127(?:\.\d{1,3}){3}$/.test(host);
  } catch {
    return false;
  }
}

export function isApiKeyPoolProvider(name: string, provider: OcxProviderConfig | undefined): boolean {
  if (!provider || provider.disabled === true) return false;
  const normalizedName = name.trim().toLowerCase();
  if (NON_KEY_POOL_PROVIDER_IDS.has(normalizedName)) return false;
  if (typeof provider.adapter === "string" && NON_KEY_POOL_ADAPTERS.has(provider.adapter)) return false;
  if (provider.authMode === "local") return false;
  if (!isKeyAuthProvider(provider)) return false;
  if (isLoopbackBaseUrl(provider.baseUrl)) return false;
  if (provider.keyOptional === true && apiKeyIdsForProvider(provider).length === 0) return false;
  return true;
}

/** Roll up per-account circuit states into one provider-level circuit state. */
export function aggregateProviderCircuitState(states: readonly PoolCircuitState[]): PoolCircuitState {
  if (states.length === 0) return "closed";
  let openCount = 0;
  let halfOpenCount = 0;
  for (const state of states) {
    if (state === "open") openCount += 1;
    else if (state === "half-open") halfOpenCount += 1;
  }
  if (openCount === states.length) return "open";
  if (openCount > 0 || halfOpenCount > 0) return "half-open";
  return "closed";
}

function apiKeyIdsForProvider(provider: OcxProviderConfig | undefined): string[] {
  if (!provider) return [];
  if (provider.apiKeyPool && provider.apiKeyPool.length > 0) {
    return provider.apiKeyPool.filter(entry => !entry.disabled).map(entry => entry.id);
  }
  return provider.apiKey ? [apiKeyPoolEntryId(provider.apiKey)] : [];
}

/** One snapshot supplies both the inline OAuth health and the eligible pool's circuit map. */
export function genericPoolSnapshot(
  config: OcxConfig, provider: string, now: number, set: ReturnType<typeof getAccountSet>,
) {
  // Muse's roster needs the retained 429 even when the row is outside the eligible pool.
  const cooldowns = genericPoolCooldowns(config, provider, now, set, provider === MUSE_PROVIDER_ID);
  const accountCircuitStates: Record<string, PoolCircuitState> = {};
  for (const { id, paused, needsReauth } of set?.accounts ?? []) {
    if (paused || needsReauth) continue;
    const snap = cooldowns.get(id);
    accountCircuitStates[id] = deriveAccountCircuitState({
      cooldownUntilMs: snap?.scope === "account" ? snap.cooldownUntil : null,
      softAvoidUntilMs: snap?.scope === "family" ? snap.cooldownUntil : null,
      now,
    });
  }
  const circuitState = aggregateProviderCircuitState(Object.values(accountCircuitStates));
  return { cooldowns, circuits: { circuitState, accountCircuitStates } };
}

function genericPoolCooldowns(
  config: Partial<OcxConfig>, provider: string, now: number, set: ReturnType<typeof getAccountSet>,
  includeUnavailable = false,
) {
  const observed = provider === MUSE_PROVIDER_ID
    ? deriveServerMuseLimitObservationsByAccount(config, getRequestLogEntries(), now, set, { includeUnavailable })
    : undefined;
  const cooldowns = new Map<string, ReturnType<typeof genericAccountEffectiveCooldownSnapshot>>();
  for (const account of set?.accounts ?? []) {
    if (!includeUnavailable && (account.paused || account.needsReauth)) continue;
    cooldowns.set(account.id, genericAccountEffectiveCooldownSnapshot(provider, account.id, now, observed?.get(account.id)?.resetAt));
  }
  return cooldowns;
}

/** Read live per-account and provider-aggregate circuit states across every pool kind. */
export function collectProviderCircuitStates(
  config: OcxConfig,
  provider: string,
  kind: UnifiedPoolKind,
  now = Date.now(),
  vibe?: { profileRoot: string; configDir: string },
): { circuitState: PoolCircuitState; accountCircuitStates: Record<string, PoolCircuitState> } {
  const accountCircuitStates: Record<string, PoolCircuitState> = {};

  if (kind === "codex") {
    const ids = new Set(listLiveCodexAccountIds(config));
    const activeId = getEffectiveActiveCodexAccountId(config);
    if (activeId) ids.add(activeId);
    for (const id of ids) {
      accountCircuitStates[id] = codexAccountCircuitState(id, now);
    }
    return {
      circuitState: aggregateProviderCircuitState(Object.values(accountCircuitStates)),
      accountCircuitStates,
    };
  }

  if (kind === "anthropic") {
    if (isAnthropicOAuthInstance(provider)) {
      const routing = anthropicRoutingFor(provider as AnthropicInstanceId);
      const set = runPassiveReadSync(() => getAccountSet(provider));
      for (const account of set?.accounts ?? []) {
        if (account.paused === true || account.needsReauth === true) continue;
        const snap = routing.getAnthropicAccountHealthSnapshot(account.id, now);
        accountCircuitStates[account.id] = deriveAccountCircuitState({
          cooldownUntilMs: snap?.cooldownUntil ?? null,
          now,
        });
      }
    }
    return {
      circuitState: aggregateProviderCircuitState(Object.values(accountCircuitStates)),
      accountCircuitStates,
    };
  }

  if (kind === "vibe-acp") {
    const { usableProfiles } = listEligibleVibePoolProfiles({ ...vibe, now });
    for (const profileName of usableProfiles) {
      accountCircuitStates[profileName] = deriveAccountCircuitState({
        cooldownUntilMs: getVibeProfileCooldownUntil(profileName, now, vibe?.configDir),
        now,
      });
    }
    return {
      circuitState: aggregateProviderCircuitState(Object.values(accountCircuitStates)),
      accountCircuitStates,
    };
  }

  if (kind === "generic") {
    return runPassiveReadSync(() => genericPoolSnapshot(config, provider, now, getAccountSet(provider)).circuits);
  }

  const row = config.providers?.[provider];
  for (const keyId of apiKeyIdsForProvider(row)) {
    accountCircuitStates[keyId] = deriveAccountCircuitState({
      cooldownUntilMs: getKeyCooldownUntil(provider, keyId, now),
      now,
    });
  }
  return {
    circuitState: aggregateProviderCircuitState(Object.values(accountCircuitStates)),
    accountCircuitStates,
  };
}

function knownAnthropicModelIds(
  config: OcxConfig,
  provider: AnthropicInstanceId,
  row: OcxProviderConfig,
  set: NonNullable<ReturnType<typeof getAccountSet>>,
  now: number,
): string[] {
  const ids = new Set<string>(row.models ?? []);
  if (row.defaultModel) ids.add(row.defaultModel);
  const registry = providerMatchesRegistryTransportWithStaticGuards(provider, row)
    ? getProviderRegistryEntry(provider)
    : undefined;
  for (const id of registry?.models ?? []) ids.add(id);
  for (const id of registry ? registryModelIdKeys(registry) : []) ids.add(id);
  const cached = getRoutingCached(provider, () => {
    const active = set.accounts.find(account => account.id === set.activeAccountId);
    if (!active || active.needsReauth || !Number.isFinite(active.credential.expires)
      || active.credential.expires <= now || !active.credential.access) return undefined;
    return createHash("sha256").update(active.credential.access).digest("hex");
  });
  for (const entry of cached ?? []) ids.add(entry.id);
  for (const custom of config.customModels ?? []) {
    if (custom.provider === provider && custom.modelId) ids.add(custom.modelId);
  }
  return [...ids];
}

function resolveAnthropicPoolModel(
  config: OcxConfig,
  provider: AnthropicInstanceId,
  model: string,
  set: NonNullable<ReturnType<typeof getAccountSet>>,
  now: number,
): string {
  const row = config.providers?.[provider];
  if (!row) return model;
  const known = knownAnthropicModelIds(config, provider, row, set, now);
  const qualified = `${provider}/${model}`;
  if (known.includes(qualified)) return qualified;
  const decoded = decodeRoutedModelId(model, known);
  return known.includes(decoded)
    ? decoded
    : resolveModelAlias(config, row, known, model, provider) ?? decoded;
}

function anthropicPoolHealthEvidence(
  config: OcxConfig, provider: AnthropicInstanceId, now: number, model?: string,
): Pick<RouteHealthEvidence, "cooldownUntilMs" | "softAvoidUntilMs"> | undefined {
  const set = getAccountSet(provider);
  if (!set?.accounts.length) return undefined;
  const resolvedModel = model ? resolveAnthropicPoolModel(config, provider, model, set, now) : undefined;
  const route = resolvedModel ? resolveAnthropicModelRouteForInstance(provider, config, resolvedModel) : undefined;
  if (route?.error) return undefined;
  const decision = route?.decision;
  const routing = anthropicRoutingFor(provider);
  const rate = anthropicRatePolicyFor(provider);
  const quota = anthropicModelQuotaFor(provider);
  let until = 0;
  let soft = false;
  for (const account of set.accounts) {
    if (account.paused || account.needsReauth) continue;
    if (decision && !decision.fallback && !decision.accounts.includes(account.id)) continue;
    if (!isAnthropicPoolCredentialUsable(provider, account.credential, now, () => account.id === set.activeAccountId)) continue;
    const cooldown = routing.getAnthropicAccountHealthSnapshot(account.id, now)?.cooldownUntil;
    if (cooldown !== undefined && cooldown > now) {
      until = Math.max(until, cooldown);
      continue;
    }
    const pause = rate.anthropicRatePauseUntil(account.id, now);
    const family = resolvedModel ? quota.anthropicFamilyRetryAt(account.id, resolvedModel, now) : undefined;
    if (!pause && !family) return undefined;
    soft = true;
    until = Math.max(until, pause ?? 0, family ?? 0);
  }
  if (!until) return undefined;
  return soft ? { softAvoidUntilMs: until } : { cooldownUntilMs: until };
}

/** Live cooldown evidence for non-Codex providers consumed by `src/routing/health.ts`. */
export function nonCodexLivePoolHealthEvidence(
  config: Partial<OcxConfig> | undefined,
  provider: string,
  now = Date.now(),
  model?: string,
): Pick<RouteHealthEvidence, "cooldownUntilMs" | "softAvoidUntilMs"> | undefined {
  const row = config?.providers?.[provider];
  if (!row || row.disabled === true) return undefined;

  // Anthropic OAuth instances (primary and Pool 2)
  if (isAnthropicOAuthInstance(provider) && row.authMode === "oauth") {
    if (provider === "anthropic2" && !configuredAnthropicInstance(config as OcxConfig, provider)) return undefined;
    return runPassiveReadSync(() => anthropicPoolHealthEvidence(config as OcxConfig, provider, now, model));
  }

  // Mistral Vibe (ACP) multi-profile pool cooldowns
  if (row.adapter === "vibe-acp") {
    const { usableProfiles } = listEligibleVibePoolProfiles({ now });
    if (usableProfiles.length === 0) return undefined;
    const cooldowns: number[] = [];
    for (const name of usableProfiles) {
      const until = getVibeProfileCooldownUntil(name, now);
      if (until !== null && until > now) cooldowns.push(until);
    }
    if (cooldowns.length === usableProfiles.length) return { cooldownUntilMs: Math.max(...cooldowns) };
    return undefined;
  }

  // Generic OAuth pools
  if (isGenericFailoverProvider(provider, row)) {
    return runPassiveReadSync(() => {
      const cooldowns = genericPoolCooldowns(config, provider, now, getAccountSet(provider));
      if (!cooldowns.size) return undefined;
      let until = 0;
      let family = false;
      for (const snap of cooldowns.values()) {
        if (!snap || snap.cooldownUntil <= now) return undefined;
        until = Math.max(until, snap.cooldownUntil);
        if (snap.scope === "family") family = true;
      }
      return family ? { softAvoidUntilMs: until } : { cooldownUntilMs: until };
    });
  }

  // API-key pools (single key or multi-key)
  if (isApiKeyPoolProvider(provider, row)) {
    const keyIds = apiKeyIdsForProvider(row);
    if (keyIds.length === 0) return undefined;
    const cooldowns: number[] = [];
    for (const keyId of keyIds) {
      const until = getKeyCooldownUntil(provider, keyId, now);
      if (until !== null && until > now) cooldowns.push(until);
    }
    if (cooldowns.length === keyIds.length) return { cooldownUntilMs: Math.max(...cooldowns) };
    return undefined;
  }

  return undefined;
}
