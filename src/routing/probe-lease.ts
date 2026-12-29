/** Half-open recovery for a held account, and the pool-wide retry/probe budget that sits above it. */

/** How long a granted probe may be in flight before its lease is forfeit. */
export const TRANSIENT_PROBE_LEASE_MS = 30_000;
/** Minimum spacing between probes of the same held account. */
export const TRANSIENT_PROBE_INTERVAL_MS = 15_000;

/** Grace kept on top of an entry's pacing and lease deadlines before it may be forgotten. */
const PROBE_STATE_RETENTION_MS = 60_000;
/** Hard ceiling on remembered accounts. */
export const MAX_TRANSIENT_PROBE_STATES = 1_024;
/** Below this the map is too small to be worth scanning on a grant. */
const PROBE_STATE_SWEEP_THRESHOLD = 64;
/** Eviction target once the ceiling is reached. */
const PROBE_STATE_EVICTION_LOW_WATER = Math.floor(MAX_TRANSIENT_PROBE_STATES * 0.9);

export interface TransientProbeLease {
  readonly accountId: string;
  readonly leaseId: string;
  /** Epoch the lease was issued under; a settle must match the CURRENT epoch. */
  readonly generation: number;
  readonly expiresAt: number;
}

export type TransientProbeOutcome = "recovered" | "failed";

/** What a settle did to the lease. */
export type TransientProbeSettle = "applied" | "stale" | "expired";

interface AccountProbeState {
  /** Bumped on every lease grant and every external invalidation. */
  generation: number;
  leaseId?: string;
  leaseExpiresAt?: number;
  lastProbeAt?: number;
  /** Moment this account's pacing interval lapses, recorded at grant time from the interval that grant actually used. */
  pacedUntil?: number;
  lastOutcome?: TransientProbeOutcome;
}

const probeStates = new Map<string, AccountProbeState>();
let probeLeaseSeq = 0;

function probeStateFor(accountId: string): AccountProbeState {
  let state = probeStates.get(accountId);
  if (!state) {
    state = { generation: 0 };
    probeStates.set(accountId, state);
  }
  return state;
}

function liveLease(state: AccountProbeState, now: number): boolean {
  return state.leaseId !== undefined && state.leaseExpiresAt !== undefined && state.leaseExpiresAt > now;
}

// Moment an entry stops carrying anything a future decision can read: its pacing interval and any
// unsettled lease deadline, plus the grace above.
function probeStateRetiresAt(state: AccountProbeState): number {
  return Math.max(state.pacedUntil ?? 0, state.leaseExpiresAt ?? 0) + PROBE_STATE_RETENTION_MS;
}

/** Bound the remembered accounts. */
function sweepProbeStates(now: number): void {
  if (probeStates.size <= PROBE_STATE_SWEEP_THRESHOLD) return;
  for (const [accountId, state] of probeStates) {
    if (liveLease(state, now)) continue;
    if (now >= probeStateRetiresAt(state)) probeStates.delete(accountId);
  }
  if (probeStates.size <= MAX_TRANSIENT_PROBE_STATES) return;
  // Still over the ceiling with nothing retired: churn is faster than the retention window.
  // Evict in retirement order so the entries closest to meaningless go first, and never one
  // holding a live lease.
  const evictable = Array.from(probeStates)
    .filter(([, state]) => !liveLease(state, now))
    .sort((a, b) => probeStateRetiresAt(a[1]) - probeStateRetiresAt(b[1]));
  let excess = probeStates.size - PROBE_STATE_EVICTION_LOW_WATER;
  for (const [accountId] of evictable) {
    if (excess <= 0) break;
    probeStates.delete(accountId);
    excess -= 1;
  }
}

/**
 * Grant the single in-flight probe for a held account, or null when another probe is already out or
 * the pacing interval has not elapsed.
 */
export function tryAcquireTransientProbe(
  accountId: string,
  now = Date.now(),
  options?: { leaseMs?: number; minIntervalMs?: number },
): TransientProbeLease | null {
  const state = probeStateFor(accountId);
  if (liveLease(state, now)) return null;
  const interval = options?.minIntervalMs ?? TRANSIENT_PROBE_INTERVAL_MS;
  if (state.lastProbeAt !== undefined && now - state.lastProbeAt < interval) return null;
  const leaseMs = options?.leaseMs ?? TRANSIENT_PROBE_LEASE_MS;
  const leaseId = `tprobe-${(probeLeaseSeq += 1).toString(36)}`;
  const expiresAt = now + Math.max(1, leaseMs);
  state.generation += 1;
  state.leaseId = leaseId;
  state.leaseExpiresAt = expiresAt;
  state.lastProbeAt = now;
  state.pacedUntil = now + Math.max(0, interval);
  // After the grant, not before it: the entry this call just wrote holds a live lease and is
  // therefore the one entry the sweep may never touch, so the ceiling is a real ceiling
  // rather than "the ceiling plus whatever was inserted after the scan".
  sweepProbeStates(now);
  return {
    accountId,
    leaseId,
    generation: state.generation,
    expiresAt,
  };
}

/** Side-effect-free mirror of {@link tryAcquireTransientProbe} eligibility. */
export function canAcquireTransientProbe(
  accountId: string,
  now = Date.now(),
  options?: { minIntervalMs?: number },
): boolean {
  const state = probeStates.get(accountId);
  if (!state) return true;
  if (liveLease(state, now)) return false;
  const interval = options?.minIntervalMs ?? TRANSIENT_PROBE_INTERVAL_MS;
  return state.lastProbeAt === undefined || now - state.lastProbeAt >= interval;
}

/** Report a probe's outcome. */
export function settleTransientProbe(
  lease: TransientProbeLease,
  outcome: TransientProbeOutcome,
  now = Date.now(),
): TransientProbeSettle {
  const state = probeStates.get(lease.accountId);
  if (!state || state.leaseId !== lease.leaseId || state.generation !== lease.generation) {
    return "stale";
  }
  // `>=`, matching liveLease: at exactly the deadline the lease is already gone, so applying
  // the outcome there would let a probe act on a lease the grant path would refuse to
  // recognise -- two answers to the same instant.
  if (now >= lease.expiresAt) return "expired";
  state.leaseId = undefined;
  state.leaseExpiresAt = undefined;
  state.lastOutcome = outcome;
  return "applied";
}

/** Hand a lease back with no outcome -- the probe never reached upstream, so there is nothing to record. */
export function releaseTransientProbe(lease: TransientProbeLease): void {
  const state = probeStates.get(lease.accountId);
  if (!state || state.leaseId !== lease.leaseId || state.generation !== lease.generation) return;
  state.leaseId = undefined;
  state.leaseExpiresAt = undefined;
}

/** Fence the epoch against newer authoritative state. */
export function invalidateTransientProbe(accountId: string): void {
  const state = probeStates.get(accountId);
  if (!state) return;
  state.generation += 1;
  state.leaseId = undefined;
  state.leaseExpiresAt = undefined;
}

export interface TransientProbeDiagnostics {
  readonly held: boolean;
  readonly generation: number;
  readonly leaseId?: string;
  readonly leaseExpiresAt?: number;
  readonly lastProbeAt?: number;
  readonly lastOutcome?: TransientProbeOutcome;
}

/** Current lease state for one account, for diagnostics. Never mutates. */
export function transientProbeDiagnostics(accountId: string, now = Date.now()): TransientProbeDiagnostics {
  const state = probeStates.get(accountId);
  if (!state) return { held: false, generation: 0 };
  return {
    held: liveLease(state, now),
    generation: state.generation,
    ...(state.leaseId !== undefined ? { leaseId: state.leaseId, leaseExpiresAt: state.leaseExpiresAt } : {}),
    ...(state.lastProbeAt !== undefined ? { lastProbeAt: state.lastProbeAt } : {}),
    ...(state.lastOutcome !== undefined ? { lastOutcome: state.lastOutcome } : {}),
  };
}

/** Test seam: lease state is module-global and must not leak between cases. */
export function clearTransientProbeLeasesForTests(): void {
  probeStates.clear();
}

/** How many accounts currently carry probe state. */
export function transientProbeStateCount(): number {
  return probeStates.size;
}

/** What a request may do while its bound account is held. */
export type HeldAccountDispatch =
  | { kind: "probe"; lease: TransientProbeLease }
  | { kind: "detour"; accountId: string }
  | { kind: "withheld"; boundAccountId: string; detourAccountId?: string; retryAt: number };

/** Decide what a request bound to a held account may do this turn. */
export function resolveHeldAccountDispatch(input: {
  boundAccountId: string;
  detourAccountId?: string;
  now?: number;
  leaseMs?: number;
  minProbeIntervalMs?: number;
  backpressure?: PoolBackpressureLimiter;
}): HeldAccountDispatch {
  const now = input.now ?? Date.now();
  const limiter = input.backpressure ?? sharedPoolBackpressure();
  // The lease check runs before the budget charge: a probe another holder already has out is
  // not a dispatch, and charging the pool for it would shrink the recovery budget by phantom
  // sends. Between the check and the grant there is no await, so eligibility cannot change.
  if (
    canAcquireTransientProbe(input.boundAccountId, now, {
      ...(input.minProbeIntervalMs !== undefined ? { minIntervalMs: input.minProbeIntervalMs } : {}),
    })
    && limiter.tryPermitProbeDispatch(now)
  ) {
    const lease = tryAcquireTransientProbe(input.boundAccountId, now, {
      ...(input.leaseMs !== undefined ? { leaseMs: input.leaseMs } : {}),
      ...(input.minProbeIntervalMs !== undefined ? { minIntervalMs: input.minProbeIntervalMs } : {}),
    });
    if (lease) return { kind: "probe", lease };
  }
  if (input.detourAccountId !== undefined && input.detourAccountId !== input.boundAccountId) {
    return { kind: "detour", accountId: input.detourAccountId };
  }
  return {
    kind: "withheld",
    boundAccountId: input.boundAccountId,
    ...(input.detourAccountId !== undefined ? { detourAccountId: input.detourAccountId } : {}),
    // Both bounds, not just the probe pacing.
    retryAt: Math.max(
      nextProbeAt(input.boundAccountId, now, input.minProbeIntervalMs),
      limiter.nextRecoveryAt(now),
    ),
  };
}

/** Earliest moment a probe of this account could next be granted. */
function nextProbeAt(accountId: string, now: number, minIntervalMs?: number): number {
  const state = probeStates.get(accountId);
  if (!state) return now;
  const interval = minIntervalMs ?? TRANSIENT_PROBE_INTERVAL_MS;
  const paced = state.lastProbeAt !== undefined ? state.lastProbeAt + interval : now;
  const leased = liveLease(state, now) ? state.leaseExpiresAt! : now;
  return Math.max(paced, leased);
}

/* Pool-wide recovery backpressure                                     */

export interface PoolBackpressurePolicy {
  /** Sliding window the ratio is measured over. */
  readonly windowMs: number;
  /** Recovery dispatches (retries + probes) admitted per observed initial send. */
  readonly maxRetryRatio: number;
  /**
   * Floor under the ratio so a quiet pool can still recover: with almost no traffic a strict ratio
   * admits nothing, which would wedge every held account behind a probe that can never run.
   */
  readonly minRecoveryAllowance: number;
}

export const DEFAULT_POOL_BACKPRESSURE_POLICY: PoolBackpressurePolicy = {
  windowMs: 10_000,
  maxRetryRatio: 0.2,
  minRecoveryAllowance: 3,
};

export interface PoolBackpressureState {
  readonly windowMs: number;
  readonly initialSends: number;
  readonly recoveryDispatches: number;
  /** Dispatches admitted under the current window's allowance. */
  readonly allowance: number;
  /** Lifetime refusals, including windows already rotated out. */
  readonly refusedTotal: number;
  readonly ratioLimit: number;
}

export interface PoolBackpressureLimiter {
  /** A new request's FIRST send. Always recorded, never refused. */
  recordInitialSend(now?: number): void;
  /** Admit one retry dispatch, or refuse when the window's ratio is spent. */
  tryPermitRetryDispatch(now?: number): boolean;
  /** Admit one probe dispatch under the same shared recovery budget. */
  tryPermitProbeDispatch(now?: number): boolean;
  /** Earliest moment this limiter could admit another recovery dispatch. */
  nextRecoveryAt(now?: number): number;
  state(now?: number): PoolBackpressureState;
}

const BACKPRESSURE_BUCKETS = 10;

/** Ratio limiter over a bucketed sliding window. */
export function createPoolBackpressureLimiter(
  policy: PoolBackpressurePolicy = DEFAULT_POOL_BACKPRESSURE_POLICY,
): PoolBackpressureLimiter {
  const bucketMs = Math.max(1, Math.floor(policy.windowMs / BACKPRESSURE_BUCKETS));
  const buckets: Array<{ start: number; initials: number; recoveries: number }> = [];
  let refusedTotal = 0;

  function bucketFor(now: number): { start: number; initials: number; recoveries: number } {
    const start = Math.floor(now / bucketMs) * bucketMs;
    const last = buckets[buckets.length - 1];
    if (last && last.start === start) return last;
    while (buckets.length > 0 && buckets[0]!.start <= start - policy.windowMs) buckets.shift();
    const bucket = { start, initials: 0, recoveries: 0 };
    buckets.push(bucket);
    return bucket;
  }

  function totals(now: number): { initials: number; recoveries: number } {
    let initials = 0;
    let recoveries = 0;
    for (const bucket of buckets) {
      if (bucket.start <= now - policy.windowMs) continue;
      initials += bucket.initials;
      recoveries += bucket.recoveries;
    }
    return { initials, recoveries };
  }

  function allowanceFor(initials: number): number {
    return Math.max(policy.minRecoveryAllowance, Math.floor(initials * policy.maxRetryRatio));
  }

  function tryPermit(now: number): boolean {
    const bucket = bucketFor(now);
    const { initials, recoveries } = totals(now);
    if (recoveries + 1 > allowanceFor(initials)) {
      refusedTotal += 1;
      return false;
    }
    bucket.recoveries += 1;
    return true;
  }

  function nextRecoveryAt(now: number): number {
    const { initials, recoveries } = totals(now);
    if (recoveries + 1 <= allowanceFor(initials)) return now;
    // The window has to move before another recovery fits. The earliest that can happen is the
    // moment the oldest bucket still inside it leaves, and every such bucket started after
    // `now - windowMs`, so the answer is always strictly in the future.
    for (const bucket of buckets) {
      if (bucket.start <= now - policy.windowMs) continue;
      return bucket.start + policy.windowMs;
    }
    return now + policy.windowMs;
  }

  return {
    recordInitialSend(now = Date.now()): void {
      bucketFor(now).initials += 1;
    },
    tryPermitRetryDispatch(now = Date.now()): boolean {
      return tryPermit(now);
    },
    tryPermitProbeDispatch(now = Date.now()): boolean {
      return tryPermit(now);
    },
    nextRecoveryAt(now = Date.now()): number {
      return nextRecoveryAt(now);
    },
    state(now = Date.now()): PoolBackpressureState {
      const { initials, recoveries } = totals(now);
      return {
        windowMs: policy.windowMs,
        initialSends: initials,
        recoveryDispatches: recoveries,
        allowance: allowanceFor(initials),
        refusedTotal,
        ratioLimit: policy.maxRetryRatio,
      };
    },
  };
}

let sharedLimiter: PoolBackpressureLimiter | undefined;

/** The process-wide limiter every recovery dispatch shares. */
export function sharedPoolBackpressure(): PoolBackpressureLimiter {
  sharedLimiter ??= createPoolBackpressureLimiter();
  return sharedLimiter;
}

/** Point the shared limiter at a different policy. */
export function configureSharedPoolBackpressure(policy: PoolBackpressurePolicy): void {
  sharedLimiter = createPoolBackpressureLimiter(policy);
}

export function resetSharedPoolBackpressureForTests(): void {
  sharedLimiter = undefined;
}

/** Forget every account's probe pacing AND the shared recovery window. */
export function clearPoolRecoveryState(): void {
  probeStates.clear();
  sharedLimiter = undefined;
  clearDestinationBurstStates();
}

/** What one physical send IS, as far as the recovery window is concerned. */
export type PoolRecoveryDispatchClass = "initial" | "retry" | "probe";

export interface PoolRecoveryDispatchDecision {
  readonly admitted: boolean;
  /** Earliest moment another recovery dispatch could be admitted. */
  readonly retryAt: number;
}

/** Admit one physical send against the process-wide recovery window. */
export function classifyPoolRecoveryDispatch(
  dispatchClass: PoolRecoveryDispatchClass,
  now = Date.now(),
  limiter: PoolBackpressureLimiter = sharedPoolBackpressure(),
): PoolRecoveryDispatchDecision {
  if (dispatchClass === "initial") {
    limiter.recordInitialSend(now);
    return { admitted: true, retryAt: now };
  }
  if (dispatchClass === "probe") return { admitted: true, retryAt: now };
  return limiter.tryPermitRetryDispatch(now)
    ? { admitted: true, retryAt: now }
    : { admitted: false, retryAt: limiter.nextRecoveryAt(now) };
}

/* Per-destination burst allowance for confirmed quota account moves   */

/** Separate allowance of unanswered quota-failover moves per destination account. */
export const CODEX_BURST_MOVE_MAX_UNANSWERED = 3;

const CODEX_BURST_MOVE_FAILURE_COOLDOWN_MS = DEFAULT_POOL_BACKPRESSURE_POLICY.windowMs;

export type BurstMoveOutcome = "healthy" | "failed" | "neutral";

export interface BurstMoveLease {
  readonly destinationAccountId: string;
  /** Settle once when the destination answers (or before sending on abort/budget refusal). */
  settle(outcome: BurstMoveOutcome): void;
}

export type BurstMoveAdmission =
  | { readonly admitted: true; readonly lease: BurstMoveLease }
  | { readonly admitted: false; readonly reason: "destination-failed" | "aborted" | "deadline" | "backpressure" };

interface BurstMoveWaiter {
  resolve: (result: BurstMoveAdmission) => void;
  cleanup: () => void;
}

interface DestinationBurstState {
  inFlight: number;
  failedUntil: number;
  waiters: BurstMoveWaiter[];
}

const destinationBurstStates = new Map<string, DestinationBurstState>();

function pruneDestinationBurstState(destinationAccountId: string, state: DestinationBurstState, now: number): void {
  if (
    destinationBurstStates.get(destinationAccountId) === state
    && state.inFlight === 0
    && state.waiters.length === 0
    && state.failedUntil <= now
  ) {
    destinationBurstStates.delete(destinationAccountId);
  }
}

function createBurstMoveLease(
  destinationAccountId: string,
  state: DestinationBurstState,
  countedInFlight: boolean,
): BurstMoveLease {
  let settled = false;
  return {
    destinationAccountId,
    settle(outcome: BurstMoveOutcome): void {
      if (settled) return;
      settled = true;
      const now = Date.now();
      if (countedInFlight) state.inFlight = Math.max(0, state.inFlight - 1);
      if (outcome === "failed") {
        state.failedUntil = now + CODEX_BURST_MOVE_FAILURE_COOLDOWN_MS;
        const waiting = state.waiters.splice(0, state.waiters.length);
        for (const waiter of waiting) {
          waiter.cleanup();
          waiter.resolve({ admitted: false, reason: "destination-failed" });
        }
      } else if (outcome === "healthy") {
        state.failedUntil = 0;
        while (state.waiters.length > 0 && state.inFlight < CODEX_BURST_MOVE_MAX_UNANSWERED) {
          const next = state.waiters.shift()!;
          next.cleanup();
          state.inFlight += 1;
          next.resolve({ admitted: true, lease: createBurstMoveLease(destinationAccountId, state, true) });
        }
      } else if (state.failedUntil <= now) {
        while (state.waiters.length > 0 && state.inFlight < CODEX_BURST_MOVE_MAX_UNANSWERED) {
          const next = state.waiters.shift()!;
          next.cleanup();
          state.inFlight += 1;
          next.resolve({ admitted: true, lease: createBurstMoveLease(destinationAccountId, state, true) });
        }
      }
      pruneDestinationBurstState(destinationAccountId, state, now);
    },
  };
}

function clearDestinationBurstStates(): void {
  for (const state of destinationBurstStates.values()) {
    const waiting = state.waiters.splice(0, state.waiters.length);
    for (const waiter of waiting) {
      waiter.cleanup();
      waiter.resolve({ admitted: false, reason: "aborted" });
    }
  }
  destinationBurstStates.clear();
}

/**
 * Admit a confirmed quota-failover account move under the per-destination burst allowance (at most
 * {@link CODEX_BURST_MOVE_MAX_UNANSWERED} unanswered moves per destination account; later requests
 * wait for an answer).
 */
export function acquirePoolAccountMoveBurstSlot(
  destinationAccountId: string,
  options: {
    signal?: AbortSignal;
    deadlineAt?: number;
    now?: number;
    limiter?: PoolBackpressureLimiter;
  } = {},
): Promise<BurstMoveAdmission> {
  const now = options.now ?? Date.now();
  if (options.signal?.aborted) return Promise.resolve({ admitted: false, reason: "aborted" });
  if (options.deadlineAt !== undefined && now >= options.deadlineAt) {
    return Promise.resolve({ admitted: false, reason: "deadline" });
  }
  let state = destinationBurstStates.get(destinationAccountId);
  if (!state) {
    state = { inFlight: 0, failedUntil: 0, waiters: [] };
    destinationBurstStates.set(destinationAccountId, state);
  }
  // If this destination recently failed a burst move, fall back to the shared ratio limiter
  // rather than opening another 3 unanswered moves against a known-failing destination.
  if (state.failedUntil > now) {
    if (!classifyPoolRecoveryDispatch("retry", now, options.limiter).admitted) {
      return Promise.resolve({ admitted: false, reason: "backpressure" });
    }
    return Promise.resolve({ admitted: true, lease: createBurstMoveLease(destinationAccountId, state, false) });
  }
  if (state.inFlight < CODEX_BURST_MOVE_MAX_UNANSWERED) {
    state.inFlight += 1;
    return Promise.resolve({ admitted: true, lease: createBurstMoveLease(destinationAccountId, state, true) });
  }
  return new Promise<BurstMoveAdmission>(resolve => {
    const onAbort = () => {
      const idx = state!.waiters.indexOf(waiter);
      if (idx >= 0) state!.waiters.splice(idx, 1);
      waiter.cleanup();
      pruneDestinationBurstState(destinationAccountId, state!, Date.now());
      resolve({ admitted: false, reason: "aborted" });
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onDeadline = () => {
      const idx = state!.waiters.indexOf(waiter);
      if (idx >= 0) state!.waiters.splice(idx, 1);
      waiter.cleanup();
      pruneDestinationBurstState(destinationAccountId, state!, Date.now());
      resolve({ admitted: false, reason: "deadline" });
    };
    const waiter: BurstMoveWaiter = {
      resolve,
      cleanup: () => {
        options.signal?.removeEventListener("abort", onAbort);
        if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
      },
    };
    state!.waiters.push(waiter);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.deadlineAt !== undefined) {
      timer = setTimeout(onDeadline, Math.max(0, options.deadlineAt - now));
      timer.unref?.();
    }
  });
}
