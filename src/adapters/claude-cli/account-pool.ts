/**
 * Multi-account pool selection & strict D12 zero-output same-turn failover for `Claude Code (SDK)`.
 *
 * Strategies:
 * - `"sticky-cache"` (default): prefers the last healthy profile (or currently selected profile)
 *   to keep Anthropic's prompt cache warm; rotates only when unavailable/exhausted/cooled.
 * - `"round-robin"`: cycles fairly across healthy profiles across turns.
 * - `"least-used"`: picks the healthy profile with lowest max applicable quota utilization
 *   (ranking measured profiles ahead of unmeasured profiles).
 * - `"pinned"`: restricts strictly to the selected profile; never rotates or fails over.
 *
 * Strict D12 Same-Turn Failover Invariants:
 * - Failover is ONLY eligible on quota refusal (429 / rate_limit_exceeded / claude_subscription_cooldown)
 *   or auth refusal (401 / claude_cli_not_logged_in) when ZERO output (`text_delta`, `thinking_delta`,
 *   `tool_call_start`, `tool_call_delta`, `tool_call_end`, or buffered structured text) has been emitted
 *   on the current HTTP request AND the request is not aborted AND `error.code !== SEND_BUDGET_EXHAUSTED_CODE`.
 * - NEVER switches mid-stream or while waiting for / returning tool results (pinned for both
 *   persistent sessions AND stateless tool-call turns via bounded tool-call ownership memory).
 * - Model-scoped quota exhaustion cools only that model family on the account, never poisoning
 *   other model families (e.g. Opus full leaves Sonnet available).
 */
import type { AdapterEvent, OcxParsedRequest } from "../../types";
import { SEND_BUDGET_EXHAUSTED_CODE } from "../../lib/errors";
import {
  claudeProfileUsageStatePath,
  peekClaudeProfileUsageObservation,
  readClaudeProfileUsageSnapshots,
  saveClaudeProfileUsageSnapshot,
} from "../../providers/claude-cli-usage-state";
import type { ProviderQuota } from "../../providers/quota-types";
import {
  DEFAULT_CLAUDE_CLI_PROFILE_NAME,
  listClaudeCliProfiles,
  readClaudeCliSettings,
  type ClaudeCliAccountProfile,
  type ClaudeCliPoolStrategy,
  type ClaudeCliProfileStoreOptions,
} from "./account-profiles";

const FALLBACK_QUOTA_COOLDOWN_MS = 60_000;
const FALLBACK_AUTH_COOLDOWN_MS = 30_000;
const TOOL_CALL_OWNER_TTL_MS = 30 * 60_000;
const MAX_TOOL_CALL_OWNERS = 1_024;

export interface ClaudeProfileRuntimeHealth {
  cooldownUntil?: number;
  authUnavailableUntil?: number;
  modelCooldowns?: Record<string, number>;
  consecutiveFailures: number;
  lastUsedAt?: number;
  lastErrorKind?: "quota" | "auth";
}

interface PoolRuntimeState {
  stickyProfile?: string;
  roundRobinCursor: number;
  health: Map<string, ClaudeProfileRuntimeHealth>;
  /** Bounded TTL map pinning stateless `toolCallId -> profileName` for D12 tool-result turns. */
  toolCallOwners: Map<string, { profileName: string; expiresAt: number }>;
}

const runtimeState: PoolRuntimeState = {
  roundRobinCursor: 0,
  health: new Map(),
  toolCallOwners: new Map(),
};

export type ClaudeFailoverErrorKind = "quota" | "auth";

export function claudeModelFamily(modelId: string | undefined): string | undefined {
  if (!modelId) return undefined;
  return /opus|sonnet|fable|haiku/i.exec(modelId)?.[0]?.toLowerCase();
}

/**
 * Whether an adapter event represents client-visible or billed model output (checked BEFORE
 * `structuredEmit` buffering so buffered text still locks out failover).
 */
export function isClaudeClientVisibleOutput(event: AdapterEvent): boolean {
  return event.type === "text_delta"
    || event.type === "thinking_delta"
    || event.type === "tool_call_start"
    || event.type === "tool_call_delta"
    || event.type === "tool_call_end";
}

/**
 * Classify whether a terminal adapter error is eligible for D12 zero-output same-turn failover.
 * Never classifies local `send_budget_exhausted` as a provider quota failure.
 */
export function classifyClaudeFailoverError(
  event: Extract<AdapterEvent, { type: "error" }>,
): ClaudeFailoverErrorKind | null {
  if (event.code === SEND_BUDGET_EXHAUSTED_CODE) return null;
  if (
    event.status === 429
    || event.errorType === "rate_limit_error"
    || event.code === "rate_limit_exceeded"
    || event.code === "claude_subscription_cooldown"
  ) {
    return "quota";
  }
  if (
    event.status === 401
    || event.code === "claude_cli_not_logged_in"
    || /not logged in|please run \/login|failed to authenticate|claude\.ai login expired/i.test(event.message)
  ) {
    return "auth";
  }
  return null;
}

/**
 * Detect whether the incoming request is returning tool results after the last assistant message,
 * including Messages requests that carry a trailing user text block after `tool_result` blocks.
 * Per D12, tool-result continuations MUST NOT switch accounts mid-tool-loop.
 */
export function isClaudeToolResultContinuation(parsed: OcxParsedRequest): boolean {
  const messages = parsed.context.messages;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role === "assistant") return false;
    if (msg.role === "toolResult") return true;
  }
  return false;
}

/** Extract all `toolResult` call IDs after the last assistant message (including when followed by user text). */
export function extractTrailingToolResultCallIds(parsed: OcxParsedRequest): string[] {
  const ids: string[] = [];
  const messages = parsed.context.messages;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role === "assistant") break;
    if (msg.role === "toolResult" && typeof msg.toolCallId === "string" && msg.toolCallId.trim().length > 0) {
      ids.push(msg.toolCallId.trim());
    }
  }
  return ids;
}

/** Record which profile emitted a tool call so the subsequent tool-result turn stays pinned (D12). */
export function rememberClaudeToolCallProfile(
  toolCallId: string,
  profileName: string,
  now = Date.now(),
): void {
  const key = toolCallId.trim();
  if (!key) return;
  for (const [id, entry] of runtimeState.toolCallOwners) {
    if (entry.expiresAt <= now) runtimeState.toolCallOwners.delete(id);
  }
  while (runtimeState.toolCallOwners.size >= MAX_TOOL_CALL_OWNERS) {
    const oldest = runtimeState.toolCallOwners.keys().next().value;
    if (oldest === undefined) break;
    runtimeState.toolCallOwners.delete(oldest);
  }
  runtimeState.toolCallOwners.set(key, { profileName, expiresAt: now + TOOL_CALL_OWNER_TTL_MS });
}

/** Look up the profile that emitted any of the given trailing tool-call IDs. */
export function lookupClaudeToolCallProfile(
  toolCallIds: readonly string[],
  now = Date.now(),
): string | undefined {
  for (const rawId of toolCallIds) {
    const entry = runtimeState.toolCallOwners.get(rawId.trim());
    if (!entry) continue;
    if (entry.expiresAt <= now) {
      runtimeState.toolCallOwners.delete(rawId.trim());
      continue;
    }
    return entry.profileName;
  }
  return undefined;
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Max applicable quota utilization for `least-used` ordering.
 * Returns `undefined` when no applicable window has been measured (ranked AFTER known profiles).
 */
function maxApplicableQuotaUtilization(
  quota: ProviderQuota | undefined,
  modelId: string,
): number | undefined {
  if (!quota) return undefined;
  const family = claudeModelFamily(modelId);
  const values: number[] = [];
  if (finite(quota.fiveHourPercent)) values.push(quota.fiveHourPercent);
  if (finite(quota.weeklyPercent)) values.push(quota.weeklyPercent);
  for (const w of quota.customWindows ?? []) {
    if (w.scope !== "model" || !family || w.label.toLowerCase() === family) {
      if (finite(w.percent)) values.push(w.percent);
    }
  }
  return values.length > 0 ? Math.max(...values) : undefined;
}

/**
 * Compute active persisted cooldown for a profile and optional model.
 * Only windows that are actually full (`>= 100%`) contribute their reset time — an unexhausted
 * weekly window (e.g. 30%) NEVER extends a 5-hour cooldown! Model-scoped windows apply only to
 * their matching model family.
 */
function persistedProfileCooldownUntil(
  profileName: string,
  now: number,
  profileStatePath?: string,
  modelId?: string,
): number | undefined {
  const obs = peekClaudeProfileUsageObservation(profileName, { statePath: profileStatePath });
  if (!obs) return undefined;
  let until: number | undefined;
  if (finite(obs.refusalUntil) && obs.refusalUntil > now) {
    until = obs.refusalUntil;
  }
  const quota = obs.quota;
  if (quota && quota.claudeExtraUsage !== "enabled") {
    const family = claudeModelFamily(modelId);
    const fullWindows: Array<{ resetAt?: number }> = [];
    if (finite(quota.fiveHourPercent) && quota.fiveHourPercent >= 100
      && (!finite(quota.fiveHourResetAt) || quota.fiveHourResetAt > now)) {
      fullWindows.push({ resetAt: quota.fiveHourResetAt });
    }
    if (finite(quota.weeklyPercent) && quota.weeklyPercent >= 100
      && (!finite(quota.weeklyResetAt) || quota.weeklyResetAt > now)) {
      fullWindows.push({ resetAt: quota.weeklyResetAt });
    }
    for (const w of quota.customWindows ?? []) {
      const inScope = w.scope !== "model" || (family !== undefined && w.label.toLowerCase() === family);
      if (inScope && finite(w.percent) && w.percent >= 100 && (!finite(w.resetAt) || w.resetAt > now)) {
        fullWindows.push({ resetAt: w.resetAt });
      }
    }
    if (fullWindows.length > 0) {
      const resets = fullWindows.map(w => w.resetAt).filter((r): r is number => finite(r) && r > now);
      const windowUntil = resets.length === fullWindows.length
        ? Math.max(...resets)
        : Math.max(obs.checkedAt + FALLBACK_QUOTA_COOLDOWN_MS, ...resets);
      if (windowUntil > now) {
        until = until !== undefined ? Math.max(until, windowUntil) : windowUntil;
      }
    }
  }
  return until;
}

/** Read current runtime + persisted cooldown health for one profile. */
export function getClaudeProfileRuntimeHealth(
  profileName: string,
  now = Date.now(),
  profileStatePath?: string,
  modelId?: string,
): ClaudeProfileRuntimeHealth {
  const mem = runtimeState.health.get(profileName);
  const persistedCooldown = persistedProfileCooldownUntil(profileName, now, profileStatePath, modelId);
  const memCooldown = mem?.cooldownUntil && mem.cooldownUntil > now ? mem.cooldownUntil : undefined;
  const family = claudeModelFamily(modelId);
  const familyCooldown = family && mem?.modelCooldowns?.[family] && mem.modelCooldowns[family]! > now
    ? mem.modelCooldowns[family]
    : undefined;
  const activeCooldowns = [memCooldown, persistedCooldown, familyCooldown]
    .filter((v): v is number => v !== undefined && v > now);
  const cooldownUntil = activeCooldowns.length > 0 ? Math.max(...activeCooldowns) : undefined;
  const authUnavailableUntil = mem?.authUnavailableUntil && mem.authUnavailableUntil > now
    ? mem.authUnavailableUntil
    : undefined;
  const activeModelCooldowns: Record<string, number> = {};
  if (mem?.modelCooldowns) {
    for (const [fam, exp] of Object.entries(mem.modelCooldowns)) {
      if (exp > now) activeModelCooldowns[fam] = exp;
    }
  }
  return {
    ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
    ...(authUnavailableUntil !== undefined ? { authUnavailableUntil } : {}),
    ...(Object.keys(activeModelCooldowns).length > 0 ? { modelCooldowns: activeModelCooldowns } : {}),
    consecutiveFailures: mem?.consecutiveFailures ?? 0,
    ...(mem?.lastUsedAt !== undefined ? { lastUsedAt: mem.lastUsedAt } : {}),
    ...(mem?.lastErrorKind ? { lastErrorKind: mem.lastErrorKind } : {}),
  };
}

export function isClaudeProfileCooledDown(
  profileName: string,
  now = Date.now(),
  profileStatePath?: string,
  modelId?: string,
): boolean {
  const health = getClaudeProfileRuntimeHealth(profileName, now, profileStatePath, modelId);
  return (health.cooldownUntil !== undefined && health.cooldownUntil > now)
    || (health.authUnavailableUntil !== undefined && health.authUnavailableUntil > now);
}

/**
 * Synchronously mark a profile cooled down (for 429 quota) or auth-unavailable (for 401 login),
 * guaranteeing the next failover selection cannot loop back onto the same profile.
 *
 * When `modelFamily` is supplied (model-scoped exhaustion like Opus-only full), cools ONLY that
 * model family on the profile and does NOT poison other model families or account-wide `refusalUntil`.
 */
export function recordClaudeProfileFailure(
  profileName: string,
  kind: ClaudeFailoverErrorKind,
  options: {
    now?: number;
    resetAt?: number;
    identityKey?: string;
    profileStatePath?: string;
    modelFamily?: string;
  } = {},
): void {
  const now = options.now ?? Date.now();
  const prev = runtimeState.health.get(profileName) ?? { consecutiveFailures: 0 };
  if (kind === "quota") {
    const until = finite(options.resetAt) && options.resetAt > now
      ? options.resetAt
      : now + FALLBACK_QUOTA_COOLDOWN_MS;
    if (options.modelFamily) {
      const fam = options.modelFamily.toLowerCase();
      const prevModels = prev.modelCooldowns ?? {};
      runtimeState.health.set(profileName, {
        ...prev,
        modelCooldowns: {
          ...prevModels,
          [fam]: Math.max(until, prevModels[fam] ?? 0),
        },
        consecutiveFailures: prev.consecutiveFailures + 1,
        lastErrorKind: "quota",
      });
      return;
    }
    runtimeState.health.set(profileName, {
      ...prev,
      cooldownUntil: Math.max(until, prev.cooldownUntil ?? 0),
      consecutiveFailures: prev.consecutiveFailures + 1,
      lastErrorKind: "quota",
    });
    const path = claudeProfileUsageStatePath(options.profileStatePath);
    const existing = readClaudeProfileUsageSnapshots(path, profileName)[0];
    saveClaudeProfileUsageSnapshot(path, profileName, {
      identity: options.identityKey ?? existing?.identity ?? `profile:${profileName}`,
      checkedAt: now,
      status: "quota_exhausted",
      ...(existing?.quota ? { quota: existing.quota } : {}),
      refusalUntil: Math.max(until, existing?.refusalUntil ?? 0),
    });
    return;
  }

  // Auth refusal (401): mark short auth-unavailable window without fabricating a 429 usage cooldown.
  const until = now + FALLBACK_AUTH_COOLDOWN_MS;
  runtimeState.health.set(profileName, {
    ...prev,
    authUnavailableUntil: Math.max(until, prev.authUnavailableUntil ?? 0),
    consecutiveFailures: prev.consecutiveFailures + 1,
    lastErrorKind: "auth",
  });
}

/** Clear cooldown state for a profile (e.g. after explicit quota refresh or profile removal). */
export function clearClaudeProfileHealth(profileName: string): void {
  runtimeState.health.delete(profileName);
  if (runtimeState.stickyProfile === profileName) {
    runtimeState.stickyProfile = undefined;
  }
  for (const [callId, entry] of runtimeState.toolCallOwners) {
    if (entry.profileName === profileName) runtimeState.toolCallOwners.delete(callId);
  }
}

/** Record a clean turn completion so `sticky-cache` keeps prompt cache warm on this profile. */
export function noteClaudeProfileTurnSucceeded(profileName: string, now = Date.now()): void {
  runtimeState.stickyProfile = profileName;
  const prev = runtimeState.health.get(profileName);
  runtimeState.health.set(profileName, {
    consecutiveFailures: 0,
    lastUsedAt: now,
    ...(prev?.cooldownUntil && prev.cooldownUntil > now ? { cooldownUntil: prev.cooldownUntil } : {}),
    ...(prev?.modelCooldowns ? { modelCooldowns: prev.modelCooldowns } : {}),
  });
}

export interface SelectClaudeCandidatesOptions extends ClaudeCliProfileStoreOptions {
  modelId?: string;
  now?: number;
  profileStatePath?: string;
  /** Override settings strategy (primarily for tests). */
  strategy?: ClaudeCliPoolStrategy;
  /** Override selected profile (primarily for tests). */
  selectedProfile?: string;
  /** Pin strictly to this profile when continuing an existing session's tool-result turn. */
  pinnedSessionProfile?: string;
  /** Override available profiles list (primarily for tests). */
  profiles?: readonly ClaudeCliAccountProfile[];
  /** Advance round-robin cursor when true (default true on actual turn selection, false on preflight). */
  advanceCursor?: boolean;
}

export interface ClaudeCandidateSelection {
  strategy: ClaudeCliPoolStrategy;
  /** Ordered eligible candidates to attempt (at most one under `"pinned"` or tool-result pin). */
  candidates: ClaudeCliAccountProfile[];
  /** True when failover across multiple candidates is permitted for this turn. */
  canFailover: boolean;
  /** True when every configured profile is currently on cooldown/auth-unavailable. */
  allCooledDown: boolean;
}

/**
 * Select ordered `Claude Code (SDK)` candidate profiles for a turn according to the configured
 * pool strategy (`sticky-cache` | `round-robin` | `least-used` | `pinned`) and D12 session pin.
 */
export function selectClaudeCliCandidateProfiles(
  options: SelectClaudeCandidatesOptions = {},
): ClaudeCandidateSelection {
  const now = options.now ?? Date.now();
  const settings = readClaudeCliSettings(options.configDir);
  const strategy = options.strategy ?? settings.strategy;
  const modelId = options.modelId ?? "";
  const allProfiles = [...(options.profiles ?? listClaudeCliProfiles(options))];
  if (allProfiles.length === 0) {
    return { strategy, candidates: [], canFailover: false, allCooledDown: false };
  }

  const byName = new Map(allProfiles.map(p => [p.name, p]));
  const selectedName = options.selectedProfile ?? settings.selected;
  const selected = byName.get(selectedName)
    ?? byName.get(DEFAULT_CLAUDE_CLI_PROFILE_NAME)
    ?? allProfiles[0]!;

  // D12 tool-result continuation pin: never switch away from the session/tool-call owning profile.
  if (options.pinnedSessionProfile) {
    const pinned = byName.get(options.pinnedSessionProfile);
    if (pinned) {
      return {
        strategy,
        candidates: [pinned],
        canFailover: false,
        allCooledDown: isClaudeProfileCooledDown(pinned.name, now, options.profileStatePath, modelId),
      };
    }
  }

  // Pinned strategy: strictly serve only the operator-selected profile.
  if (strategy === "pinned" || allProfiles.length === 1) {
    return {
      strategy,
      candidates: [selected],
      canFailover: false,
      allCooledDown: isClaudeProfileCooledDown(selected.name, now, options.profileStatePath, modelId),
    };
  }

  const healthy = allProfiles.filter(p => !isClaudeProfileCooledDown(p.name, now, options.profileStatePath, modelId));
  const cooled = allProfiles.filter(p => isClaudeProfileCooledDown(p.name, now, options.profileStatePath, modelId));
  const pool = healthy.length > 0 ? healthy : allProfiles;

  let ordered: ClaudeCliAccountProfile[];
  if (strategy === "sticky-cache") {
    const preferredName = runtimeState.stickyProfile && byName.has(runtimeState.stickyProfile)
      && !isClaudeProfileCooledDown(runtimeState.stickyProfile, now, options.profileStatePath, modelId)
      ? runtimeState.stickyProfile
      : selected.name;
    const primary = pool.find(p => p.name === preferredName);
    ordered = primary
      ? [primary, ...pool.filter(p => p.name !== primary.name)]
      : [...pool];
  } else if (strategy === "round-robin") {
    const start = runtimeState.roundRobinCursor % pool.length;
    ordered = [...pool.slice(start), ...pool.slice(0, start)];
    if (options.advanceCursor !== false) {
      runtimeState.roundRobinCursor = (start + 1) % pool.length;
    }
  } else {
    // "least-used": lowest max applicable quota utilization first; unknown ranked AFTER known.
    ordered = [...pool].sort((a, b) => {
      const qa = peekClaudeProfileUsageObservation(a.name, { statePath: options.profileStatePath })?.quota;
      const qb = peekClaudeProfileUsageObservation(b.name, { statePath: options.profileStatePath })?.quota;
      const ua = maxApplicableQuotaUtilization(qa, modelId);
      const ub = maxApplicableQuotaUtilization(qb, modelId);
      const rankA = ua ?? Number.POSITIVE_INFINITY;
      const rankB = ub ?? Number.POSITIVE_INFINITY;
      if (rankA !== rankB) return rankA - rankB;
      if (a.name === selected.name) return -1;
      if (b.name === selected.name) return 1;
      return a.name.localeCompare(b.name);
    });
  }

  // If every profile is cooled down, order by earliest recovery time so admission reports accurately.
  if (healthy.length === 0 && cooled.length > 0) {
    ordered = [...cooled].sort((a, b) => {
      const ha = getClaudeProfileRuntimeHealth(a.name, now, options.profileStatePath, modelId);
      const hb = getClaudeProfileRuntimeHealth(b.name, now, options.profileStatePath, modelId);
      const ta = ha.cooldownUntil ?? ha.authUnavailableUntil ?? Number.MAX_SAFE_INTEGER;
      const tb = hb.cooldownUntil ?? hb.authUnavailableUntil ?? Number.MAX_SAFE_INTEGER;
      return ta - tb;
    });
  }

  return {
    strategy,
    candidates: ordered,
    canFailover: healthy.length > 1,
    allCooledDown: healthy.length === 0,
  };
}

/** Reset in-memory pool cursor, sticky selection, tool-call pins, and cooldowns (tests only). */
export function resetClaudeAccountPoolStateForTests(): void {
  runtimeState.stickyProfile = undefined;
  runtimeState.roundRobinCursor = 0;
  runtimeState.health.clear();
  runtimeState.toolCallOwners.clear();
}
