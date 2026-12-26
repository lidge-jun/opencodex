import { parseResetCooldownMs } from "../codex/routing";
import type { OcxComboTarget } from "../types";
import { targetKey } from "./types";
import { PersistedCooldownMap } from "./cooldown-store";
import {
  MAX_COOLDOWN_MS,
  parseRetryAfterMs,
} from "./retry-after-delay";
import { registerOptionalShutdownHook } from "../lib/optional-shutdown-hooks";
import { generationAlreadyReconciled, generationWriterIsStale } from "../lib/generation-fence";
export { isOpenRouterWeightExceedsBudget, isStructuredExhaustionIdentity } from "./budget-exhaustion";
import {
  captureConfigGeneration,
  sweepExpiredOnWrite,
  type GenerationContext,
} from "../lib/state-store-sweeper";
import { isDefiniteContextOverflow } from "../lib/context-overflow-verdict";
// The verdict lives in a dependency-free leaf so the presentation classifier can share it.
export { isDefiniteContextOverflow };
export { parseRetryAfterMs };
import {
  isAccountWindowExhausted,
  isTransientRequestRateLimit,
  normalizedFailureCode,
  PROVIDER_SCOPED_FAILURE_CODES,
} from "./failure-verdict";
export {
  isTransientRequestRateLimit,
  envelopeErrorRecord,
  http400ErrorRecord,
  envelopeRecordCode,
  rootCodeStatesVerdict,
  upstreamEnvelopeRootCode,
  isMalformedResponseFormatRecord,
  isMalformedResponseFormatRequest,
  isOpenRouterOpaque400Record,
  isOpenRouterOpaque400Envelope,
  isOpenRouterOpaque400EnvelopeRoot,
  isConfirmedComboExhaustion,
  isUnofferedToolCallRefusal,
  isProviderModerationRefusal,
  comboFailureCooldownScope,
  isProviderIntakeRefusalBody,
  hasConflictingCodexModelRefusalEnvelopes,
  codexAccountModelRefusalPayload,
  codexAccountModelRefusalHardStopCode,
  codexAccountModelRefusal,
  comboFailureDecision,
} from "./failure-verdict";
export type {
  CodexAccountModelRefusal,
  ComboFailureCooldownScope,
  ComboFailureDecision,
} from "./failure-verdict";


interface TargetCooldown {
  cooldownUntil: number;
  revision: number;
  status?: number;
  quotaExhausted?: true;
  exhaustionOnly?: true;
  /** Process-local credential binding. Cooldown files carry the advisory marker only. */
  quotaBinding?: string;
}

const DEFAULT_COOLDOWN_MS = 60_000;
/** Short cooldown for request-rate 429s (for example provider code 1302) that omit Retry-After. */
export const COMBO_REQUEST_RATE_COOLDOWN_MS = 5_000;

/** Map<`${comboId}\0${provider/model}`, TargetCooldown> */
// Never reset: an in-flight reservation may still refer to an entry cleared from the map.
let nextCooldownRevision = 0;
// Disk-backed (combo-cooldowns.json): a restart keeps every live, reset-aware cooldown.
const targetCooldowns = new PersistedCooldownMap<TargetCooldown>(() => ++nextCooldownRevision);
registerOptionalShutdownHook("combo-target-cooldowns", () => targetCooldowns.flushForShutdown());
let lastReconciledGeneration = 0;
let liveComboTargets = new Set<string>();

function cooldownMapKey(
  comboId: string,
  target: Pick<OcxComboTarget, "provider" | "model">,
): string {
  return `${comboId}\0${targetKey(target)}`;
}

export function isComboTargetInCooldown(
  comboId: string,
  target: Pick<OcxComboTarget, "provider" | "model">,
  now = Date.now(),
): boolean {
  const key = cooldownMapKey(comboId, target);
  const entry = targetCooldowns.get(key);
  if (!entry) return false;
  if (entry.cooldownUntil <= now) {
    targetCooldowns.dropLocal(key);
    return false;
  }
  return true;
}

/** The live cooldown expiry for one target, or undefined once it is absent or elapsed. */
export function comboTargetCooldownExpiry(
  comboId: string,
  target: Pick<OcxComboTarget, "provider" | "model">,
  now = Date.now(),
): number | undefined {
  const key = cooldownMapKey(comboId, target);
  const entry = targetCooldowns.get(key);
  if (!entry) return undefined;
  if (entry.cooldownUntil <= now) {
    targetCooldowns.dropLocal(key);
    return undefined;
  }
  return entry.cooldownUntil;
}

/** HTTP status recorded with the target's live cooldown, when the cooling failure had one. */
export function comboTargetCooldownStatus(
  comboId: string,
  target: Pick<OcxComboTarget, "provider" | "model">,
  now = Date.now(),
): number | undefined {
  return isComboTargetInCooldown(comboId, target, now)
    ? targetCooldowns.get(cooldownMapKey(comboId, target))?.status : undefined;
}

export function strictComboTargetCooldown(
  comboId: string,
  target: Pick<OcxComboTarget, "provider" | "model">,
  activeBinding: string | undefined,
  now: number,
): "quota exhausted" | "cooldown" | undefined {
  if (!isComboTargetInCooldown(comboId, target, now)) return undefined;
  const entry = targetCooldowns.get(cooldownMapKey(comboId, target))!;
  if (!entry.quotaExhausted) return "cooldown";
  if (activeBinding && entry.quotaBinding === activeBinding) return "quota exhausted";
  // A replaced key or a cooldown loaded from disk has to be checked afresh.
  return undefined;
}

export function comboTargetCooldownIsExhaustionOnly(comboId: string, target: Pick<OcxComboTarget, "provider" | "model">, now = Date.now()): boolean {
  const entry = isComboTargetInCooldown(comboId, target, now) ? targetCooldowns.get(cooldownMapKey(comboId, target)) : undefined;
  return entry?.exhaustionOnly === true;
}

/** Identity of the current live write, independent of its possibly repeated expiry. */
export function comboTargetCooldownRevision(
  comboId: string,
  target: Pick<OcxComboTarget, "provider" | "model">,
  now = Date.now(),
): number | undefined {
  return isComboTargetInCooldown(comboId, target, now)
    ? targetCooldowns.get(cooldownMapKey(comboId, target))?.revision : undefined;
}

/** Lift only the reserved write; a replacement with even the same expiry survives. */
export function clearComboTargetCooldownIfUnchanged(
  comboId: string,
  target: Pick<OcxComboTarget, "provider" | "model">,
  expectedRevision: number,
): void {
  const key = cooldownMapKey(comboId, target);
  if (targetCooldowns.get(key)?.revision === expectedRevision) targetCooldowns.dropLocal(key);
}

export function remainingComboCooldownMs(comboId: string, now = Date.now()): number | undefined {
  const prefix = `${comboId}\0`;
  let soonest: number | undefined;
  for (const [key, cooldown] of targetCooldowns) {
    if (!key.startsWith(prefix)) continue;
    const remaining = cooldown.cooldownUntil - now;
    if (remaining <= 0) {
      targetCooldowns.dropLocal(key);
      continue;
    }
    if (soonest === undefined || remaining < soonest) soonest = remaining;
  }
  return soonest;
}

/** Snapshot active quota cooldowns without inspecting request eligibility or changing state. */
export function snapshotComboQuotaCooldowns<T extends Pick<OcxComboTarget, "provider" | "model">>(
  comboId: string,
  targets: Iterable<T>,
  now = Date.now(),
): Array<{ target: T; cooldownUntil: number }> {
  const snapshot: Array<{ target: T; cooldownUntil: number }> = [];
  for (const target of targets) {
    const key = cooldownMapKey(comboId, target);
    const cooldown = targetCooldowns.get(key);
    if (!cooldown || cooldown.cooldownUntil <= now) continue;
    if (cooldown.status !== 429 && cooldown.status !== 402) continue;
    snapshot.push({ target, cooldownUntil: cooldown.cooldownUntil });
  }
  return snapshot;
}

export function comboCooldownRetryAfterSeconds(comboId: string, now = Date.now()): string | undefined {
  const remainingMs = remainingComboCooldownMs(comboId, now);
  if (remainingMs === undefined) return undefined;
  return String(Math.max(1, Math.ceil(remainingMs / 1000)));
}

/** Record a combo target cooldown, preferring bounded upstream retry evidence. */
export function coolComboTarget(
  comboId: string,
  target: Pick<OcxComboTarget, "provider" | "model">,
  options?: {
    retryAfter?: string | null;
    resetAt?: unknown | unknown[];
    now?: number;
    cooldownMs?: number;
    writerGeneration?: number;
    status?: number;
    code?: string | null;
    message?: string;
    quotaBinding?: string;
    exhaustionOnly?: boolean;
  },
): boolean {
  const now = options?.now ?? Date.now();
  const writerGeneration = options?.writerGeneration ?? captureConfigGeneration();
  const ownerKey = `${comboId}::${targetKey(target)}`;
  if (generationWriterIsStale(writerGeneration, lastReconciledGeneration, () => liveComboTargets.has(ownerKey))) return false;
  // A server-provided Retry-After is authoritative, including an immediate `0` directive.
  // A quota reset is the next-most-specific signal (#3256); configured and default cooldowns
  // are only fallbacks when upstream supplied neither usable value.
  const serverDelayMs = parseRetryAfterMs(options?.retryAfter, now, {
    preserveImmediate: true,
    preserveServerDelay: true,
  });
  const cooldownMs = serverDelayMs
    ?? parseResetCooldownMs(options?.resetAt, now)
    ?? options?.cooldownMs
    // A spent account window or an unpaid/rejected credential does not turn over in a minute,
    // so the 60s default would re-offer a target that cannot succeed. Only the duration
    // changes; the scope and hop decisions are untouched.
    ?? (isAccountWindowExhausted(options?.message ?? "", options?.code, options?.status)
      || PROVIDER_SCOPED_FAILURE_CODES.has(normalizedFailureCode(options?.code))
      ? MAX_COOLDOWN_MS
      : isTransientRequestRateLimit({
        status: options?.status,
        code: options?.code,
        message: options?.message,
      }) ? COMBO_REQUEST_RATE_COOLDOWN_MS : DEFAULT_COOLDOWN_MS);
  targetCooldowns.set(cooldownMapKey(comboId, target), {
    revision: ++nextCooldownRevision,
    // Local fallbacks are capped at ten minutes; explicit server delays at one day.
    cooldownUntil: now + (serverDelayMs ?? Math.min(Math.max(cooldownMs, 1), MAX_COOLDOWN_MS)),
    status: options?.status,
    ...(options?.quotaBinding ? { quotaExhausted: true, quotaBinding: options.quotaBinding } : {}),
    ...(options?.exhaustionOnly ? { quotaExhausted: true, exhaustionOnly: true } : {}),
  });
  sweepExpiredOnWrite(now);
  return true;
}

/**
 * failureDetail codes that cool a combo target after a COMMITTED terminal.
 * Pre-commit failures already cool through the hop path; these are the
 * post-commit `incomplete` terminals that path never sees, so without this
 * the next request picks the same target and burns the same budget again.
 */
export type CommittedIncompleteReason = "max_output_tokens" | "upstream_stall_timeout";

const COMMITTED_TERMINAL_COOLDOWN_MS: Readonly<Record<CommittedIncompleteReason, number>> = {
  // The target cannot emit more than its output ceiling; a request that
  // exhausted it will exhaust it again, so this uses the local cooldown cap.
  max_output_tokens: MAX_COOLDOWN_MS,
  // Upstream went silent mid-stream after committing output — a health
  // signal, but transient, so the standard short cooldown applies.
  upstream_stall_timeout: DEFAULT_COOLDOWN_MS,
};

export interface CommittedTerminalServingAttempt {
  provider: string;
  model: string;
  status: number;
  locallyAnswered?: boolean;
}

export interface CommittedTerminalCooldownFacts {
  comboId?: string;
  quotaOnlyFallback?: boolean;
  terminalStatus?: string;
  terminalReason?: CommittedIncompleteReason;
  servingAttempt?: CommittedTerminalServingAttempt;
  httpStatus?: number;
  target?: Pick<OcxComboTarget, "provider" | "model">;
  writerGeneration?: number;
  outputTokens?: number;
  outputCeiling?: number | null;
  isPaused?: boolean;
}

/**
 * Record a bounded cooldown when a combo child commits output and then ends
 * `incomplete` for a target-capacity or upstream-silence reason. The response
 * is already delivered — this only shapes the NEXT pick, so the caller's
 * effort and context configuration stay untouched.
 */
export function coolComboTargetForCommittedTerminal(facts: CommittedTerminalCooldownFacts): void {
  if (!facts.comboId || facts.quotaOnlyFallback || facts.terminalStatus !== "incomplete") return;
  const cooldownMs = facts.terminalReason === undefined
    ? undefined
    : COMMITTED_TERMINAL_COOLDOWN_MS[facts.terminalReason];
  if (cooldownMs === undefined) return;
  if (facts.terminalReason === "max_output_tokens") {
    // Reaching the caller's own allowance (routine for Claude Code) or an Anthropic pause_turn
    // must not cool a healthy target. Cool only when the turn was unpaused, the target's own
    // ceiling is known, and the output actually reached that ceiling.
    if (facts.isPaused === true) return;
    if (facts.outputCeiling == null || (facts.outputTokens ?? 0) < facts.outputCeiling) return;
  }
  const attempt = facts.servingAttempt;
  // The incomplete terminal is itself proof the target ran: a late stall surfaces to
  // the client as a 5xx attempt status, so gating on status < 400 would silence exactly
  // the case this cooldown exists for.
  if (!attempt || attempt.locallyAnswered === true) return;
  // Combo selection evaluates cooldowns against pick.target (which preserves any alias selector
  // the combo named); fall back to the routed physical attempt only when facts omits the target.
  const target = facts.target ?? { provider: attempt.provider, model: attempt.model };
  // A shorter committed-terminal cooldown must not shorten a longer live one — a
  // server Retry-After or reset already recorded for this target stays authoritative.
  const existing = targetCooldowns.get(cooldownMapKey(facts.comboId, target));
  if (existing && existing.cooldownUntil > Date.now() + cooldownMs) return;
  coolComboTarget(facts.comboId, target, {
    cooldownMs,
    status: facts.httpStatus,
    writerGeneration: facts.writerGeneration,
  });
}

export function earliestComboCooldown(
  comboId: string,
  targets: Iterable<Pick<OcxComboTarget, "provider" | "model">>,
  now = Date.now(),
): { expiry: number; target: Pick<OcxComboTarget, "provider" | "model"> } | undefined {
  let earliest: { expiry: number; target: Pick<OcxComboTarget, "provider" | "model"> } | undefined;
  for (const target of targets) {
    const key = cooldownMapKey(comboId, target);
    const entry = targetCooldowns.get(key);
    if (!entry || entry.cooldownUntil <= now) continue;
    if (earliest === undefined || entry.cooldownUntil < earliest.expiry) {
      earliest = { expiry: entry.cooldownUntil, target };
    }
  }
  return earliest;
}

/** Public convenience wrapper returning only the earliest cooldown expiry. */
export function earliestComboCooldownExpiry(
  comboId: string,
  targets: Iterable<Pick<OcxComboTarget, "provider" | "model">>,
  now = Date.now(),
): number | undefined {
  return earliestComboCooldown(comboId, targets, now)?.expiry;
}

export function reconcileComboTargetCooldowns(context: GenerationContext): number {
  if (generationAlreadyReconciled(context.generation, lastReconciledGeneration)) return 0;
  liveComboTargets = new Set(context.comboTargets);
  lastReconciledGeneration = context.generation;
  return 0;
}

export function sweepExpiredComboTargetCooldowns(now = Date.now()): number {
  let removed = 0;
  for (const [key, cooldown] of targetCooldowns) {
    if (cooldown.cooldownUntil > now) continue;
    targetCooldowns.dropLocal(key);
    removed += 1;
  }
  return removed;
}

/** Clear all cooldowns, one combo, or only the supplied target keys within that combo. */
export function clearComboTargetCooldowns(comboId?: string, targetKeys?: Iterable<string>): void {
  if (comboId === undefined) {
    targetCooldowns.clearAllPersisted();
    liveComboTargets.clear();
    lastReconciledGeneration = 0;
    return;
  }
  const prefix = `${comboId}\0`;
  if (targetKeys !== undefined) {
    targetCooldowns.clearPersisted([...targetKeys].map(key => `${prefix}${key}`));
    return;
  }
  targetCooldowns.clearPrefixPersisted(prefix);
}
