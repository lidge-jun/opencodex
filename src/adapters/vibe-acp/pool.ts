/** Mistral Vibe profile observations and same-turn recovery guards.
 * The shared provider selector owns eligibility and strategy decisions. */
import { getConfigDir } from "../../config/paths";
import type { OcxParsedRequest } from "../../types";
import { readVibeAcpSettings, type VibeAcpSettings } from "./settings";
import { vibeProfileRoot, vibeProfileStore } from "./profiles";
import { DEFAULT_QUOTA_COOLDOWN_MS, SIGN_IN_VERDICT_TTL_MS, type PoolAccount } from "../../providers/account-pool/selector";
import type { QuotaStatus } from "../../providers/quota-unified/types";

export const DEFAULT_VIBE_MAX_FAILOVERS = 1;
const MIN_VIBE_429_COOLDOWN_MS = 60_000;
const MAX_VIBE_429_COOLDOWN_MS = 24 * 60 * 60_000;

/**
 * True when the parsed request is delivering a tool result in an active tool-call loop
 * (i.e., the trailing non-developer turn message is a `toolResult` after an assistant tool call).
 */
export function hasPendingToolResultWait(parsed: Pick<OcxParsedRequest, "context">): boolean {
  const messages = parsed.context?.messages;
  if (!Array.isArray(messages) || messages.length === 0) return false;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const role = messages[i]?.role;
    if (role === "developer") continue;
    return role === "toolResult";
  }
  return false;
}

/**
 * Strict D12 zero-output same-turn 429 failover predicate.
 * Never switches mid-stream (once any text/thinking/tool event has been emitted) or during
 * a tool-result continuation or after a permission exchange on the current attempt.
 */
export function isVibeD12FailoverAllowed(state: {
  emittedOutput: boolean;
  hasPendingToolResult: boolean;
  sawPermissionRequest: boolean;
  sawToolActivity?: boolean;
}): boolean {
  return !state.emittedOutput
    && !state.hasPendingToolResult
    && !state.sawPermissionRequest
    && state.sawToolActivity !== true;
}

// ---------------------------------------------------------------------------
// Process-local runtime health, cooldown, sticky & round-robin cursor state
// ---------------------------------------------------------------------------

export interface VibeProfileRuntimeState {
  status?: QuotaStatus;
  cooldownUntilMs?: number;
  observedAt?: number;
  lastSuccessAt?: number;
  remainingFraction?: number;
  resetAtMs?: number;
}

interface ConfigPoolRuntime {
  profiles: Map<string, VibeProfileRuntimeState>;
  manualSelection: number;
  stickyAccountId?: string;
  lastAccountId?: string;
}

const runtimeByConfigDir = new Map<string, ConfigPoolRuntime>();

function getRuntime(configDir = getConfigDir()): ConfigPoolRuntime {
  let state = runtimeByConfigDir.get(configDir);
  if (!state) {
    state = { profiles: new Map(), manualSelection: 0 };
    runtimeByConfigDir.set(configDir, state);
  }
  return state;
}

export function resetVibePoolRuntimeState(configDir?: string): void {
  if (configDir) runtimeByConfigDir.delete(configDir);
  else runtimeByConfigDir.clear();
}

export function getVibeProfileRuntimeState(
  profileName: string,
  configDir = getConfigDir(),
): VibeProfileRuntimeState | undefined {
  return runtimeByConfigDir.get(configDir)?.profiles.get(profileName);
}

export function getVibePoolCursors(configDir = getConfigDir()): {
  manualSelection: number;
  stickyAccountId?: string;
  lastAccountId?: string;
} {
  const rt = runtimeByConfigDir.get(configDir);
  return {
    manualSelection: rt?.manualSelection ?? 0,
    ...(rt?.stickyAccountId ? { stickyAccountId: rt.stickyAccountId } : {}),
    ...(rt?.lastAccountId ? { lastAccountId: rt.lastAccountId } : {}),
  };
}

/** A manual selection supersedes every turn already in flight. Only dispatch advances
 * automatic cursors, since concurrent attempts can complete in either order. */
export function noteVibePoolSelection(
  profileName: string,
  configDir = getConfigDir(),
  atTurnStart?: number,
): void {
  const rt = getRuntime(configDir);
  if (atTurnStart === undefined) rt.manualSelection++;
  else if (atTurnStart !== rt.manualSelection) return;
  rt.stickyAccountId = profileName;
  rt.lastAccountId = profileName;
}

export function recordVibeProfile429(
  profileName: string,
  options: { now?: number; cooldownMs?: number; resetAtMs?: number; configDir?: string } = {},
): number {
  const now = options.now ?? Date.now();
  const rawCooldownMs = options.resetAtMs !== undefined
    ? options.resetAtMs - now
    : (options.cooldownMs ?? DEFAULT_QUOTA_COOLDOWN_MS);
  const clampedMs = Math.max(MIN_VIBE_429_COOLDOWN_MS, Math.min(MAX_VIBE_429_COOLDOWN_MS, rawCooldownMs));
  const cooldownUntilMs = now + clampedMs;
  const rt = getRuntime(options.configDir);
  const current = rt.profiles.get(profileName) ?? {};
  const nextUntil = Math.max(current.cooldownUntilMs ?? 0, cooldownUntilMs);
  rt.profiles.set(profileName, {
    ...current,
    status: "ok",
    cooldownUntilMs: nextUntil,
    observedAt: now,
    remainingFraction: 0,
    resetAtMs: nextUntil,
  });
  return nextUntil;
}

export function recordVibeProfileAuthRequired(
  profileName: string,
  options: { now?: number; configDir?: string } = {},
): void {
  const now = options.now ?? Date.now();
  const rt = getRuntime(options.configDir);
  const current = rt.profiles.get(profileName) ?? {};
  rt.profiles.set(profileName, {
    ...current,
    status: "needs_login",
    observedAt: now,
  });
}

export function recordVibeProfileSuccess(
  profileName: string,
  options: { now?: number; configDir?: string } = {},
): void {
  const now = options.now ?? Date.now();
  const rt = getRuntime(options.configDir);
  const current = rt.profiles.get(profileName) ?? {};
  rt.profiles.set(profileName, {
    ...current,
    status: "ok",
    cooldownUntilMs: undefined,
    remainingFraction: current.remainingFraction === 0 ? undefined : current.remainingFraction,
    resetAtMs: current.remainingFraction === 0 ? undefined : current.resetAtMs,
    observedAt: now,
    lastSuccessAt: now,
  });
}

export function clearVibeProfileCooldown(
  profileName: string,
  configDir = getConfigDir(),
): boolean {
  const rt = runtimeByConfigDir.get(configDir);
  const current = rt?.profiles.get(profileName);
  if (!current) return false;
  const hadHold = current.cooldownUntilMs !== undefined
    || current.status === "needs_login"
    || current.remainingFraction === 0;
  if (!hadHold) return false;
  rt!.profiles.set(profileName, {
    ...current,
    status: "ok",
    cooldownUntilMs: undefined,
    remainingFraction: undefined,
    resetAtMs: undefined,
  });
  return true;
}

export function forgetVibeProfileRuntimeState(
  profileName: string,
  configDir = getConfigDir(),
): void {
  const rt = runtimeByConfigDir.get(configDir);
  if (!rt) return;
  rt.profiles.delete(profileName);
  if (rt.stickyAccountId === profileName) delete rt.stickyAccountId;
  if (rt.lastAccountId === profileName) delete rt.lastAccountId;
}

export function getVibeProfileCooldownUntil(
  profileName: string,
  now = Date.now(),
  configDir = getConfigDir(),
): number | null {
  const until = runtimeByConfigDir.get(configDir)?.profiles.get(profileName)?.cooldownUntilMs;
  return typeof until === "number" && Number.isFinite(until) && until > now ? until : null;
}

/**
 * Canonical `needs_login` check shared by pool selection, unified quota, circuit-breaker health,
 * and management routes. Automatically expires after `SIGN_IN_VERDICT_TTL_MS` (5 minutes).
 */
export function isVibeProfileNeedsLogin(
  profileName: string,
  now = Date.now(),
  configDir = getConfigDir(),
): boolean {
  const state = runtimeByConfigDir.get(configDir)?.profiles.get(profileName);
  if (!state || state.status !== "needs_login") return false;
  if (state.observedAt !== undefined && now - state.observedAt >= SIGN_IN_VERDICT_TTL_MS) {
    return false;
  }
  return true;
}

/** Resolve an implicit pin to the saved profile, just as the adapter does. */
export function vibeSelectedProfile(configDir: string, settings: VibeAcpSettings): string {
  if (settings.poolStrategy === "pinned" && settings.pinnedProfile) return settings.pinnedProfile;
  try {
    return vibeProfileStore.selectedName(configDir);
  } catch {
    return "default";
  }
}

/**
 * Canonical pool-eligibility resolver shared by the adapter, circuit-breaker contract, and
 * management API:
 * - `poolProfiles`: `"default"` plus signed-in named profiles only (never unsigned-in profiles).
 * - `usableProfiles`: contributors to routing health, narrowed to the pin when one is active.
 */
export function listEligibleVibePoolProfiles(options: {
  profileRoot?: string;
  configDir?: string;
  now?: number;
} = {}): { poolProfiles: string[]; usableProfiles: string[] } {
  const root = options.profileRoot ?? vibeProfileRoot();
  const configDir = options.configDir ?? getConfigDir();
  const now = options.now ?? Date.now();
  let signedInNamed: string[] = [];
  try {
    signedInNamed = vibeProfileStore.listSignedInProfiles(root);
  } catch {
    signedInNamed = [];
  }
  const poolProfiles = ["default", ...signedInNamed];
  const settings = readVibeAcpSettings(configDir);
  const candidates = settings.poolStrategy === "pinned" ? [vibeSelectedProfile(configDir, settings)] : poolProfiles;
  const usableProfiles = candidates.filter(name => !isVibeProfileNeedsLogin(name, now, configDir));
  return { poolProfiles, usableProfiles };
}

/**
 * Build `PoolAccount[]` for the given profile list using live runtime state.
 * Expired `needs_login` marks (`now - observedAt >= SIGN_IN_VERDICT_TTL_MS`) clear automatically
 * so a profile the user signed back into can recover without a proxy restart.
 */
export function buildVibePoolAccounts(
  profileNames: readonly string[],
  configDir = getConfigDir(),
  now = Date.now(),
): PoolAccount[] {
  const rt = runtimeByConfigDir.get(configDir);
  return [...profileNames].sort().map(id => {
    const state = rt?.profiles.get(id);
    return {
      id,
      ...(isVibeProfileNeedsLogin(id, now, configDir) ? { blocked: "needs_login" as const } : {}),
      ...(state?.remainingFraction !== undefined ? { remainingFraction: state.remainingFraction } : {}),
      ...(state?.resetAtMs !== undefined ? { resetAt: state.resetAtMs } : {}),
      ...(state?.cooldownUntilMs !== undefined ? { cooldownUntil: state.cooldownUntilMs } : {}),
    };
  });
}
