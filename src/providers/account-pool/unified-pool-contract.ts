/**
 * Unified multi-account pool contract across Codex, Anthropic OAuth, Generic OAuth,
 * and API-key pools.
 *
 * Each provider keeps its own distinct identity, storage, and provider-specific hooks
 * (SIWC no-rotation, Anthropic digest affinity / reset-grant ledger / anthropic2 ban,
 * Codex direct/hard-lock/credits, inbound ocx_data_* key budgets). This module exposes
 * shared circuit-breaker state derivation, API-key pool strategy/affinity validation,
 * and cross-provider live cooldown evidence for routing health.
 */
import type { CacheAffinityMode, OcxConfig, OcxProviderConfig } from "../../types";
import {
  getCodexAccountCooldownUntil,
  getCodexAccountSoftAvoidUntil,
  getEffectiveActiveCodexAccountId,
  listLiveCodexAccountIds,
} from "../../codex/routing";
import { runPassiveReadSync } from "../../lib/passive-read";
import { deriveAccountCircuitStateWithBrain, isOcxWasmBrainEnabled } from "../../lib/ocx-core-brain";
import { anthropicRoutingFor } from "../../oauth/anthropic-routing";
import { isGenericFailoverProvider } from "../../oauth/generic-account-failover";
import { genericAccountEffectiveCooldownSnapshot } from "../../oauth/generic-account-health-store";
import { isPoolKernelActive } from "../../oauth/pool-kernel";
import { getAccountSet } from "../../oauth/store";
import type { RouteHealthEvidence } from "../../routing/trace";
import { configuredAnthropicInstance, isAnthropicOAuthInstance, type AnthropicInstanceId } from "../anthropic-instance";
import { getKeyCooldownUntil } from "../api-key-cooldowns";
import { apiKeyPoolEntryId, isKeyAuthProvider } from "../api-keys";
import { getRequestLogEntries } from "../../server/request-log";
import {
  deriveServerMuseLimitObservationsByAccount,
  MUSE_PROVIDER_ID,
} from "../quota-unified/muse-observation";
import { getVibeProfileCooldownUntil, listEligibleVibePoolProfiles } from "../../adapters/vibe-acp/pool";

export { isPoolKernelActive };

export type PoolCircuitState = "closed" | "open" | "half-open";

export const API_KEY_POOL_STRATEGIES = ["round-robin", "fill-first", "quota"] as const;
export type ApiKeyPoolStrategy = typeof API_KEY_POOL_STRATEGIES[number];

export const API_KEY_CACHE_AFFINITY_MODES = ["auto", "session", "turn", "off"] as const;
export type ApiKeyCacheAffinityMode = CacheAffinityMode;

export type UnifiedPoolKind = "codex" | "anthropic" | "generic" | "api-key" | "vibe-acp";

export function parseApiKeyPoolStrategy(value: unknown): ApiKeyPoolStrategy | null {
  return value === "round-robin" || value === "fill-first" || value === "quota" ? value : null;
}

export function parseApiKeyCacheAffinity(value: unknown): ApiKeyCacheAffinityMode | null {
  return value === "auto" || value === "session" || value === "turn" || value === "off" ? value : null;
}

/**
 * Single-account ACP, subscription-CLI, and keyless free adapters that carry `authKind: "key"`
 * + `keyOptional: true` in the registry only so they are not classified as local servers.
 * They own their own external sign-in (or no key at all) and must never be treated as
 * multi-API-key pools or live key-pool cooldown targets.
 */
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

/**
 * Derive circuit-breaker state for a single account or API key entry.
 *
 * - `open`: live hard cooldown active (`cooldownUntilMs > now`).
 * - `half-open`: live soft-avoid / degraded recovery hold (`softAvoidUntilMs > now`).
 * - `closed`: no active cooldown hold.
 */
export function deriveAccountCircuitState(input: {
  cooldownUntilMs?: number | null;
  softAvoidUntilMs?: number | null;
  now?: number;
}): PoolCircuitState {
  if (isOcxWasmBrainEnabled()) {
    return deriveAccountCircuitStateWithBrain(input);
  }
  const now = input.now ?? Date.now();
  if (typeof input.cooldownUntilMs === "number" && Number.isFinite(input.cooldownUntilMs) && input.cooldownUntilMs > now) {
    return "open";
  }
  if (typeof input.softAvoidUntilMs === "number" && Number.isFinite(input.softAvoidUntilMs) && input.softAvoidUntilMs > now) {
    return "half-open";
  }
  return "closed";
}

/**
 * Roll up per-account circuit states into one provider-level circuit state.
 *
 * - All accounts open -> `open`
 * - Mix of open/half-open and closed, or any half-open -> `half-open`
 * - Empty or all closed -> `closed`
 */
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

/**
 * Read live per-account and provider-aggregate circuit states across every pool kind.
 * Uses passive store reads so management GETs never rewrite credentials or permissions.
 */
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
      accountCircuitStates[id] = deriveAccountCircuitState({
        cooldownUntilMs: getCodexAccountCooldownUntil(id, now),
        softAvoidUntilMs: getCodexAccountSoftAvoidUntil(id, now),
        now,
      });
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
    runPassiveReadSync(() => {
      const set = getAccountSet(provider);
      const logs = provider === MUSE_PROVIDER_ID ? getRequestLogEntries() : undefined;
      const museObs = provider === MUSE_PROVIDER_ID
        ? deriveServerMuseLimitObservationsByAccount(config, logs!, now, set)
        : undefined;
      for (const account of set?.accounts ?? []) {
        if (account.paused === true || account.needsReauth === true) continue;
        const snap = genericAccountEffectiveCooldownSnapshot(provider, account.id, now);
        const obs = museObs?.get(account.id);
        const observedCooldown = obs && obs.resetAt > now ? obs.resetAt : null;
        const accountCooldown = snap?.scope === "account"
          ? Math.max(snap.cooldownUntil, observedCooldown ?? 0)
          : observedCooldown;
        accountCircuitStates[account.id] = deriveAccountCircuitState({
          cooldownUntilMs: accountCooldown,
          softAvoidUntilMs: snap?.scope === "family" ? snap.cooldownUntil : null,
          now,
        });
      }
    });
    return {
      circuitState: aggregateProviderCircuitState(Object.values(accountCircuitStates)),
      accountCircuitStates,
    };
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

/**
 * Live cooldown evidence for non-Codex providers consumed by `src/routing/health.ts`.
 *
 * Mirrors Codex pool semantics conservatively:
 * - A provider target is hard-cooled (`cooldownUntilMs`) only when every usable
 *   (non-paused, non-reauth / enabled) account or API key currently has an active
 *   account-wide cooldown.
 * - For Generic OAuth providers with family-scoped holds (e.g. Antigravity), when
 *   every usable account carries an active hold and at least one is family-scoped,
 *   the target degrades to `softAvoidUntilMs` so policy scoring penalizes it without
 *   blocking healthy sibling families.
 */
export function nonCodexLivePoolHealthEvidence(
  config: Partial<OcxConfig> | undefined,
  provider: string,
  now = Date.now(),
): Pick<RouteHealthEvidence, "cooldownUntilMs" | "softAvoidUntilMs"> | undefined {
  const row = config?.providers?.[provider];
  if (!row || row.disabled === true) return undefined;

  // Anthropic OAuth instances (primary and Pool 2)
  if (isAnthropicOAuthInstance(provider) && row.authMode === "oauth") {
    if (provider === "anthropic2" && !configuredAnthropicInstance(config as OcxConfig, provider)) return undefined;
    return runPassiveReadSync(() => {
      const set = getAccountSet(provider);
      if (!set || set.accounts.length === 0) return undefined;
      const routing = anthropicRoutingFor(provider as AnthropicInstanceId);
      const usable = set.accounts.filter(account => account.paused !== true && account.needsReauth !== true);
      if (usable.length === 0) return undefined;
      const cooldowns: number[] = [];
      for (const account of usable) {
        const until = routing.getAnthropicAccountHealthSnapshot(account.id, now)?.cooldownUntil;
        if (typeof until === "number" && until > now) cooldowns.push(until);
      }
      if (cooldowns.length === usable.length) return { cooldownUntilMs: Math.max(...cooldowns) };
      return undefined;
    });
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
      const set = getAccountSet(provider);
      if (!set || set.accounts.length === 0) return undefined;
      const usable = set.accounts.filter(account => account.paused !== true && account.needsReauth !== true);
      if (usable.length === 0) return undefined;
      const logs = provider === MUSE_PROVIDER_ID ? getRequestLogEntries() : undefined;
      const museObs = provider === MUSE_PROVIDER_ID
        ? deriveServerMuseLimitObservationsByAccount(config, logs!, now, set)
        : undefined;
      const accountCooldowns: number[] = [];
      const familyCooldowns: number[] = [];
      for (const account of usable) {
        const snap = genericAccountEffectiveCooldownSnapshot(provider, account.id, now);
        const obs = museObs?.get(account.id);
        const observedReset = obs && obs.resetAt > now ? obs.resetAt : undefined;
        const hasLiveSnap = Boolean(snap && snap.cooldownUntil > now);
        if (hasLiveSnap && snap!.scope === "account") {
          accountCooldowns.push(Math.max(snap!.cooldownUntil, observedReset ?? 0));
        } else if (observedReset !== undefined && observedReset > now) {
          accountCooldowns.push(observedReset);
        } else if (hasLiveSnap && snap!.scope === "family") {
          familyCooldowns.push(snap!.cooldownUntil);
        }
      }
      if (accountCooldowns.length === usable.length) return { cooldownUntilMs: Math.max(...accountCooldowns) };
      if (accountCooldowns.length + familyCooldowns.length === usable.length && familyCooldowns.length > 0) {
        return { softAvoidUntilMs: Math.max(...accountCooldowns, ...familyCooldowns) };
      }
      return undefined;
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
