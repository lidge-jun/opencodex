/**
 * Process-local transport policy for canonical pooled Codex WebSocket turns.
 *
 * Two distinct qualifying transport disconnects (after the frame left, before any
 * upstream application event) inside a rolling window open a temporary HTTP/SSE
 * preference for the affected caller, conversation window (when the client supplies a bounded
 * x-codex-window-id), account, destination and effective egress path. The window id is client
 * input, so the caller is always part of the key and no caller can move another one to HTTP.
 * The state is deliberately bounded, timer-free and memory-only: no account
 * display label, credential, URL or close reason is retained or emitted.
 */
import { createHmac, randomBytes } from "node:crypto";
import { CODEX_WS_RESPONSE_PRELUDE_TIMEOUT_MS } from "./codex-ws-wire";

export const CODEX_WS_COOLDOWN_WINDOW_MS = 300_000;
export const CODEX_WS_COOLDOWN_FAILURE_THRESHOLD = 2;
export const CODEX_WS_COOLDOWN_PREFERENCE_MS = 120_000;
export const CODEX_WS_COOLDOWN_MAX_ENTRIES = 512;
/** A probe lease is reclaimed at the exchange's existing response-prelude deadline. */
export const CODEX_WS_COOLDOWN_PROBE_LEASE_MS = CODEX_WS_RESPONSE_PRELUDE_TIMEOUT_MS;

export type CodexWsCooldownTransport = "https" | "wss";
export type CodexWsCooldownReason =
  | "preference"
  | "probe"
  | "probe-active"
  | "capacity"
  | "transport-disconnect"
  | "ws-complete"
  | "neutral"
  | "stale";
export type CodexWsCooldownStage =
  | "decision"
  | "preference"
  | "no-upstream-frame"
  | "no-response-event"
  | "before-send"
  | "after-response-started"
  | "pre-output-refusal"
  | "protocol-refusal"
  | "fallback"
  | "terminal"
  | "cancelled"
  | "setup";

export interface CodexWsCooldownEvent {
  transport: CodexWsCooldownTransport;
  reason: CodexWsCooldownReason;
  stage: CodexWsCooldownStage;
  closeCode: number | null;
}

export interface CodexWsCooldownRoute {
  /** Admitted caller (codexWsCallerKey). Local requests without an API key have none and share one partition. */
  caller?: string;
  /** Client conversation-window generation, hashed in place and never logged. */
  window?: string;
  /** Opaque account partition input: the stored account id, never its display label. */
  account: string;
  /** Canonical upstream destination. */
  destination: string;
  /** Effective egress partition (dial destination and resolved proxy). */
  egress: string;
}

export type CodexWsCooldownOutcome =
  | { kind: "success"; closeCode: number | null }
  | { kind: "failure"; closeCode: number | null; stage: "no-upstream-frame" | "no-response-event" }
  | { kind: "neutral"; closeCode: number | null; stage: CodexWsCooldownStage };

export type CodexWsCooldownDecision =
  | { transport: "https"; reason: "preference" | "probe-active" }
  | {
    transport: "wss";
    reason: "normal" | "probe" | "capacity";
    key: string;
    epoch: number;
    probeGeneration: number | null;
    token: string;
    bypass: boolean;
  };

interface Entry {
  key: string;
  epoch: number;
  lastTouched: number;
  failureTimes: number[];
  /** Logical turns paired with failureTimes so an internal retry counts at most once. */
  failureTurns: string[];
  /** Ordinary turns started in this epoch that have not settled yet. */
  activeTurns: Set<string>;
  httpUntil: number | null;
  probeGeneration: number;
  lease?: { generation: number; expiresAt: number };
}

export interface CodexWsCooldownPolicyOptions {
  clock?: () => number;
  windowMs?: number;
  preferenceMs?: number;
  threshold?: number;
  maxEntries?: number;
  probeLeaseMs?: number;
  emit?: (event: CodexWsCooldownEvent) => void;
}

let processKey: Buffer | undefined;
let sequence = 0;

/** Opaque process-local key over the caller, conversation window (when present), account, destination and egress. */
export function codexWsCooldownKey(route: CodexWsCooldownRoute): string {
  processKey ??= randomBytes(32);
  return createHmac("sha256", processKey)
    .update(JSON.stringify([route.caller ?? null, route.window ?? null, route.account, route.destination, route.egress]))
    .digest("hex");
}

function boundedCloseCode(value: number | null): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

function defaultEmit(event: CodexWsCooldownEvent): void {
  console.warn(`[codex-ws-cooldown] ${JSON.stringify({
    transport: event.transport,
    reason: event.reason,
    stage: event.stage,
    closeCode: event.closeCode,
  })}`);
}

export class CodexWsCooldownPolicy {
  private readonly entries = new Map<string, Entry>();
  private readonly clock?: () => number;
  private readonly windowMs: number;
  private readonly preferenceMs: number;
  private readonly threshold: number;
  private readonly maxEntries: number;
  private readonly probeLeaseMs: number;
  private readonly emit: (event: CodexWsCooldownEvent) => void;
  private epochSequence = 0;

  constructor(options: CodexWsCooldownPolicyOptions = {}) {
    this.clock = options.clock;
    this.windowMs = options.windowMs ?? CODEX_WS_COOLDOWN_WINDOW_MS;
    this.preferenceMs = options.preferenceMs ?? CODEX_WS_COOLDOWN_PREFERENCE_MS;
    this.threshold = Math.max(1, options.threshold ?? CODEX_WS_COOLDOWN_FAILURE_THRESHOLD);
    this.maxEntries = Math.max(1, options.maxEntries ?? CODEX_WS_COOLDOWN_MAX_ENTRIES);
    this.probeLeaseMs = Math.max(1, options.probeLeaseMs ?? CODEX_WS_COOLDOWN_PROBE_LEASE_MS);
    this.emit = options.emit ?? defaultEmit;
  }

  now(): number {
    return this.clock ? this.clock() : Date.now();
  }

  private nextToken(): string {
    sequence += 1;
    return `cooldown-turn-${sequence}`;
  }

  private nextEpoch(): number {
    this.epochSequence += 1;
    return this.epochSequence;
  }

  private report(transport: CodexWsCooldownTransport, reason: CodexWsCooldownReason,
    stage: CodexWsCooldownStage, closeCode: number | null = null): void {
    this.emit({ transport, reason, stage, closeCode: boundedCloseCode(closeCode) });
  }

  private pruneFailures(entry: Entry, now: number): void {
    // Half-open rolling window: a failure exactly windowMs old has aged out.
    const cutoff = now - this.windowMs;
    while (entry.failureTimes.length > 0 && entry.failureTimes[0]! <= cutoff) {
      entry.failureTimes.shift();
      entry.failureTurns.shift();
    }
  }

  private reclaimExpiredLease(entry: Entry, now: number): void {
    if (entry.lease && entry.lease.expiresAt <= now) entry.lease = undefined;
  }

  private isIdleExpired(entry: Entry, now: number): boolean {
    if (entry.lease || entry.activeTurns.size > 0) return false;
    if (entry.httpUntil !== null) return false;
    this.pruneFailures(entry, now);
    return entry.failureTimes.length === 0;
  }

  /** Evict idle expired records first, then least-recently-used idle records; never active leases. */
  private evictForCapacity(now: number): void {
    for (const entry of this.entries.values()) this.reclaimExpiredLease(entry, now);
    const idle = [...this.entries.values()].filter(entry => !entry.lease && entry.activeTurns.size === 0);
    const expired = idle.filter(entry => this.isIdleExpired(entry, now))
      .sort((left, right) => left.lastTouched - right.lastTouched);
    for (const entry of expired) {
      this.entries.delete(entry.key);
      if (this.entries.size < this.maxEntries) return;
    }
    for (const entry of idle.filter(candidate => this.entries.has(candidate.key))
      .sort((left, right) => left.lastTouched - right.lastTouched)) {
      this.entries.delete(entry.key);
      if (this.entries.size < this.maxEntries) return;
    }
  }

  private entryFor(key: string, now: number): Entry | undefined {
    const existing = this.entries.get(key);
    if (existing) return existing;
    if (this.entries.size >= this.maxEntries) {
      this.evictForCapacity(now);
      if (this.entries.size >= this.maxEntries) return undefined;
    }
    const entry: Entry = {
      key,
      epoch: this.nextEpoch(),
      lastTouched: now,
      failureTimes: [],
      failureTurns: [],
      activeTurns: new Set(),
      httpUntil: null,
      probeGeneration: 0,
    };
    this.entries.set(key, entry);
    return entry;
  }

  /** Decide the transport for one logical submission and route. */
  begin(key: string, now = this.now()): CodexWsCooldownDecision {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = this.entryFor(key, now);
      if (!entry) {
        this.report("wss", "capacity", "decision");
        return {
          transport: "wss", reason: "capacity", key, epoch: 0, probeGeneration: null,
          token: this.nextToken(), bypass: true,
        };
      }
    }
    this.reclaimExpiredLease(entry, now);
    entry.lastTouched = now;
    if (entry.httpUntil === null) {
      this.pruneFailures(entry, now);
      const token = this.nextToken();
      entry.activeTurns.add(token);
      return {
        transport: "wss", reason: "normal", key, epoch: entry.epoch, probeGeneration: null,
        token, bypass: false,
      };
    }
    if (now < entry.httpUntil) {
      return { transport: "https", reason: "preference" };
    }
    if (entry.lease) {
      return { transport: "https", reason: "probe-active" };
    }
    const generation = entry.probeGeneration + 1;
    const token = this.nextToken();
    entry.probeGeneration = generation;
    entry.lease = { generation, expiresAt: now + this.probeLeaseMs };
    this.report("wss", "probe", "decision");
    return {
      transport: "wss", reason: "probe", key, epoch: entry.epoch, probeGeneration: generation,
      token, bypass: false,
    };
  }

  /**
   * Keep the active probe lease tied to its live exchange (prelude metadata, pongs, the physical
   * send). Returns false for a stale or already-settled generation without touching replacement state.
   */
  renewProbeLease(decision: CodexWsCooldownDecision, now = this.now()): boolean {
    if (decision.transport !== "wss" || decision.bypass || decision.probeGeneration === null) return false;
    const entry = this.entries.get(decision.key);
    if (!entry || entry.epoch !== decision.epoch) return false;
    const lease = entry.lease;
    if (!lease || lease.generation !== decision.probeGeneration) return false;
    entry.lastTouched = now;
    lease.expiresAt = now + this.probeLeaseMs;
    return true;
  }

  /** Re-arm ordinary ownership when an internal retry reuses a settled logical turn's decision. */
  reacquire(decision: CodexWsCooldownDecision, now = this.now()): boolean {
    if (decision.transport !== "wss" || decision.bypass || decision.probeGeneration !== null) return false;
    const entry = this.entries.get(decision.key);
    if (!entry || entry.epoch !== decision.epoch) return false;
    entry.lastTouched = now;
    entry.activeTurns.add(decision.token);
    return true;
  }

  /** Whether this decision still owns the exact probe lease it claimed. */
  ownsProbeLease(decision: CodexWsCooldownDecision, now = this.now()): boolean {
    if (decision.transport !== "wss" || decision.bypass || decision.probeGeneration === null) return false;
    const entry = this.entries.get(decision.key);
    return entry?.epoch === decision.epoch && entry.lease?.generation === decision.probeGeneration
      && entry.lease.expiresAt > now;
  }

  /** Finalize the WS outcome once per exchange. Stale generations and duplicate turns are ignored. */
  settle(decision: CodexWsCooldownDecision, outcome: CodexWsCooldownOutcome, now = this.now()): void {
    if (decision.transport !== "wss" || decision.bypass) return;
    const entry = this.entries.get(decision.key);
    if (!entry || entry.epoch !== decision.epoch) {
      this.report("wss", "stale", "setup", outcome.closeCode);
      return;
    }
    // Ownership tracks a live exchange. A neutral pre-send fallback releases it, and an
    // internal retry re-arms the same logical decision through reacquire().
    if (decision.probeGeneration === null) entry.activeTurns.delete(decision.token);
    if (decision.probeGeneration !== null) {
      const lease = entry.lease;
      // begin() reclaims an expired lease by advancing the generation. A matching generation that
      // merely passed its deadline without replacement is still this exchange's outcome; only a
      // missing lease (already settled/reclaimed) or a replacement generation is stale.
      if (!lease || lease.generation !== decision.probeGeneration) {
        this.report("wss", "stale", "setup", outcome.closeCode);
        return;
      }
      entry.lastTouched = now;
      if (outcome.kind === "success") {
        entry.lease = undefined;
        entry.httpUntil = null;
        entry.failureTimes = [];
        entry.failureTurns = [];
        if (entry.activeTurns.size === 0) this.entries.delete(decision.key);
        this.report("wss", "ws-complete", "terminal", outcome.closeCode);
        return;
      }
      if (outcome.kind === "failure") {
        entry.lease = undefined;
        entry.httpUntil = now + this.preferenceMs;
        entry.failureTimes = [];
        entry.failureTurns = [];
        this.report("wss", "transport-disconnect", outcome.stage, outcome.closeCode);
        this.report("https", "preference", "decision");
        return;
      }
      entry.lease = undefined;
      this.report("wss", "neutral", outcome.stage, outcome.closeCode);
      return;
    }
    entry.lastTouched = now;
    if (outcome.kind === "success") {
      // A turn started before the preference window can complete after another turn owns the
      // post-expiry probe. Its success proves that historical exchange completed, but must not
      // release the lease of the probe generation it did not run. Only the lease owner may
      // clear the preferred route.
      if (entry.lease) return;
      const cleared = entry.failureTimes.length > 0 || entry.httpUntil !== null;
      entry.httpUntil = null;
      entry.failureTimes = [];
      entry.failureTurns = [];
      if (entry.activeTurns.size === 0) this.entries.delete(decision.key);
      if (cleared) this.report("wss", "ws-complete", "terminal", outcome.closeCode);
      return;
    }
    if (entry.httpUntil !== null) {
      this.report("wss", "stale", "setup", outcome.closeCode);
      return;
    }
    if (outcome.kind === "failure") {
      this.pruneFailures(entry, now);
      if (entry.failureTurns.includes(decision.token)) {
        this.report("wss", "stale", "setup", outcome.closeCode);
        return;
      }
      entry.failureTimes.push(now);
      entry.failureTurns.push(decision.token);
      if (entry.failureTimes.length >= this.threshold) {
        entry.httpUntil = now + this.preferenceMs;
        entry.failureTimes = [];
        entry.failureTurns = [];
        this.report("wss", "transport-disconnect", outcome.stage, outcome.closeCode);
        this.report("https", "preference", "decision");
      }
      return;
    }
  }

  /** Test/diagnostic snapshot only; never exposes keys or payloads. */
  snapshot(now = this.now()): { size: number; activeLeases: number; preferences: number; probes: number } {
    let activeLeases = 0;
    let preferences = 0;
    let probes = 0;
    for (const entry of this.entries.values()) {
      const leaseActive = entry.lease !== undefined && entry.lease.expiresAt > now;
      if (leaseActive) activeLeases += 1;
      if (entry.httpUntil !== null && entry.httpUntil > now) preferences += 1;
      else if (entry.httpUntil !== null) probes += 1;
    }
    return { size: this.entries.size, activeLeases, preferences, probes };
  }

  clear(): void {
    this.entries.clear();
  }
}

/** One logical submission's frozen decisions, keyed by route. */
export class CodexWsCooldownTurn {
  private readonly decisions = new Map<string, CodexWsCooldownDecision>();

  /** The caller stays with the submission, so a retry on another account keeps it. */
  constructor(readonly caller?: string) {}

  decide(key: string, policy: CodexWsCooldownPolicy): CodexWsCooldownDecision {
    const cached = this.decisions.get(key);
    if (cached) {
      if (cached.transport === "https" || cached.bypass) return cached;
      // A retry can reuse a probe only while it still owns the lease; an ordinary retry
      // re-arms ownership after a neutral pre-send fallback released the exchange.
      if (cached.reason === "probe") {
        if (policy.ownsProbeLease(cached)) return cached;
      } else if (policy.reacquire(cached)) {
        return cached;
      }
    }
    const decision = policy.begin(key);
    this.decisions.set(key, decision);
    return decision;
  }
}

export const codexWsCooldown = new CodexWsCooldownPolicy();

/** Tests only: drop all process-local cooldown records. */
export function resetCodexWsCooldownForTests(): void {
  codexWsCooldown.clear();
}
