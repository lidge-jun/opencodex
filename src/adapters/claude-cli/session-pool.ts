import { createHash } from "node:crypto";
import type { OcxMessage, OcxParsedRequest } from "../../types";
import { didRunOptionalShutdownHooks, registerAsyncOptionalShutdownHook } from "../../lib/optional-shutdown-hooks";
import { killTrackedClaudeProcesses } from "./shutdown";
import { hashCanonicalClaudeMessage } from "./stable-replay";

/** Default idle TTL for a live persistent Claude CLI child process (15 minutes). */
export const CLAUDE_LIVE_TTL_MS = 15 * 60 * 1000;
/** Default retention TTL for a cold-resumable `--resume=<session_id>` entry (30 minutes). */
export const CLAUDE_RESUME_TTL_MS = 30 * 60 * 1000;
/** Maximum number of concurrently kept conversation entries in process memory. */
export const CLAUDE_MAX_KEPT_SESSIONS = 64;
/** Maximum number of concurrently alive idle Claude CLI children across all conversations. */
export const CLAUDE_MAX_LIVE_SESSIONS = 8;

export type ClaudeResumeOwner = NonNullable<OcxParsedRequest["_acpResumeOwner"]>;

/** Strict session invariants; any mismatch retires the previous session and starts fresh. */
export interface ClaudeSessionFingerprint {
  modelId: string;
  effort: string;
  thinkingKey: string;
  systemKey: string;
  toolsKey: string;
  envKey: string;
  profileName?: string;
}

export interface ClaudeSessionWorkspace {
  dir: string;
  promptFile: string;
  mcpConfigPath?: string;
  remove(): Promise<void>;
}

export interface LiveClaudeHandle {
  isAlive(): boolean;
  supportsInterruptCancelQueued(): boolean;
  release(): Promise<void>;
  /** Resolves once the underlying child process has actually closed (even past reapTimeoutMs). */
  whenClosed(): Promise<void>;
}

export interface ClaudeSessionHistory {
  readonly fingerprint: Readonly<ClaudeSessionFingerprint>;
  readonly expectedHashes: readonly string[];
}

interface KeptClaudeSession<TLive extends LiveClaudeHandle = LiveClaudeHandle> {
  ownerKey: string;
  historyLimit: number;
  lifetime: AbortSignal;
  sessionId: string;
  history: ClaudeSessionHistory;
  workspace: ClaudeSessionWorkspace;
  timer: ReturnType<typeof setTimeout>;
  live?: TLive;
  liveTimer?: ReturnType<typeof setTimeout>;
  reaping?: Promise<void>;
  reapingLive?: TLive;
  clearTimeoutFn: typeof clearTimeout;
}

export interface ClaimedClaudeSession<TLive extends LiveClaudeHandle = LiveClaudeHandle> {
  sessionId: string;
  workspace: ClaudeSessionWorkspace;
  deltaMessages: OcxMessage[];
  prefixHashes: readonly string[];
  live?: TLive;
  reaping?: Promise<void>;
  reapingLive?: TLive;
}

export interface ClaudeSessionPoolOptions {
  liveTtlMs?: number;
  resumeTtlMs?: number;
  maxLiveSessions?: number;
  maxKeptSessions?: number;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
}

export interface KeepClaudeSessionInput<TLive extends LiveClaudeHandle = LiveClaudeHandle> {
  sessionId: string;
  fingerprint: ClaudeSessionFingerprint;
  expectedHashes: readonly string[];
  workspace: ClaudeSessionWorkspace;
  live?: TLive;
}

const keptSessions = new Map<string, KeptClaudeSession>();
// A stateless success may outlive the original session. Retain only its immutable
// prefix for loss checks, never a session ID, workspace, child or authority to resume.
type ReplayCheckpoint = Pick<KeptClaudeSession, "lifetime" | "history" | "timer" | "clearTimeoutFn">;
const fallbackHistories = new Map<string, ReplayCheckpoint>();
// A claimed or capacity-evicted session leaves only its hashes and original deadline.
// These entries never compete with completed stateless turns.
const detachedHistories = new Map<string, ReplayCheckpoint>();
const pendingRetirements = new Set<Promise<void>>();
const observedLifetimes = new WeakSet<AbortSignal>();
// CLI processes being ended, by profile, so a profile's directory is not deleted under one of them.
const closingProcesses = new Set<{ profileName: string; closed: Promise<void> }>();

function trackProcessClose(
  profileName: string | undefined,
  released: Promise<void>,
  live: Pick<LiveClaudeHandle, "whenClosed"> | undefined,
): void {
  if (profileName === undefined) return;
  // A release that times out leaves the process running. Only its close counts.
  const entry = { profileName, closed: released.catch(() => live?.whenClosed()) };
  closingProcesses.add(entry);
  void entry.closed.finally(() => closingProcesses.delete(entry));
}

function trackRetirement(promise: Promise<void>): Promise<void> {
  const tracked = promise.catch(() => {}).finally(() => {
    pendingRetirements.delete(tracked);
  });
  pendingRetirements.add(tracked);
  return tracked;
}

/**
 * Schedule workspace removal after a timed-out child eventually closes so the directory is never
 * deleted while the process can still read it and never leaked once late closure arrives.
 */
export function scheduleWorkspaceRemovalOnClose(
  live: Pick<LiveClaudeHandle, "whenClosed">,
  workspace: ClaudeSessionWorkspace,
): void {
  void live.whenClosed().then(
    () => workspace.remove().catch(() => { /* best-effort late cleanup */ }),
    () => { /* whenClosed never rejects */ },
  );
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function fingerprintsEqual(a: ClaudeSessionFingerprint, b: ClaudeSessionFingerprint): boolean {
  return a.modelId === b.modelId
    && a.effort === b.effort
    && a.thinkingKey === b.thinkingKey
    && a.systemKey === b.systemKey
    && a.toolsKey === b.toolsKey
    && a.envKey === b.envKey
    && (a.profileName ?? "") === (b.profileName ?? "");
}

function dropLive(entry: KeptClaudeSession): { reaping: Promise<void>; live?: LiveClaudeHandle } {
  if (entry.liveTimer !== undefined) {
    entry.clearTimeoutFn(entry.liveTimer);
    entry.liveTimer = undefined;
  }
  const live = entry.live;
  entry.live = undefined;
  if (!live) return { reaping: entry.reaping ?? Promise.resolve() };
  const reaping = live.release();
  entry.reaping = reaping;
  reaping.catch(() => { /* observed on claim or shutdown */ });
  return { reaping, live };
}

function retireKept(entry: KeptClaudeSession, removeWorkspace = true): Promise<void> {
  if (detachedHistories.get(entry.ownerKey)?.timer !== entry.timer) entry.clearTimeoutFn(entry.timer);
  if (entry.liveTimer !== undefined) {
    entry.clearTimeoutFn(entry.liveTimer);
    entry.liveTimer = undefined;
  }
  const { reaping, live } = dropLive(entry);
  const cleanupLive = live ?? entry.reapingLive;
  trackProcessClose(entry.history.fingerprint.profileName, reaping, cleanupLive);
  return trackRetirement(
    reaping.then(
      async () => {
        if (removeWorkspace) {
          await entry.workspace.remove().catch(() => { /* best-effort workspace removal */ });
        }
      },
      () => {
        // Keep workspace while the timed-out child may still be reading it, and remove it once
        // the child's eventual close is confirmed.
        if (removeWorkspace && cleanupLive) {
          scheduleWorkspaceRemovalOnClose(cleanupLive, entry.workspace);
        }
      },
    ),
  );
}

/** Safe to hold across a storage check without pinning a child, workspace or lifetime. */
export function getClaudeSessionHistory(owner: ClaudeResumeOwner): ClaudeSessionHistory | undefined {
  const session = keptSessions.get(owner.key);
  return !owner.signal.aborted && session?.lifetime === owner.signal ? session.history : undefined;
}

/** Return the owning profile name of the newest continuity history for tool-result pinning. */
export function getClaudeSessionProfileName(owner: ClaudeResumeOwner): string | undefined {
  return getClaudeContinuityHistory(owner)?.fingerprint.profileName;
}

/** Only the middle entry belongs to a resumable session. The others protect replay. */
export function getClaudeReplayHistories(owner: ClaudeResumeOwner) {
  function prefix(pool: Map<string, ReplayCheckpoint>) {
    const record = pool.get(owner.key);
    return !owner.signal.aborted && record?.lifetime === owner.signal ? record.history : undefined;
  }
  return [prefix(fallbackHistories), getClaudeSessionHistory(owner), prefix(detachedHistories)] as const;
}

export function getClaudeContinuityHistory(owner: ClaudeResumeOwner): ClaudeSessionHistory | undefined {
  // A successful stateless continuation can be newer than the resumable session.
  const [checkpoint, session, detached] = getClaudeReplayHistories(owner);
  return checkpoint ?? session ?? detached;
}

function forgetCheckpoint(pool: Map<string, ReplayCheckpoint>, key: string): void {
  const entry = pool.get(key);
  if (!entry) return;
  entry.clearTimeoutFn(entry.timer);
  pool.delete(key);
}

function detachHistory(entry: KeptClaudeSession): void {
  const { ownerKey, lifetime, history, timer, clearTimeoutFn, historyLimit } = entry;
  forgetCheckpoint(detachedHistories, ownerKey);
  while (detachedHistories.size >= historyLimit) {
    forgetCheckpoint(detachedHistories, detachedHistories.keys().next().value!);
  }
  detachedHistories.set(ownerKey, { lifetime, history, timer, clearTimeoutFn });
}

// Capture only the key and timer so detached history cannot keep a workspace or child alive.
function scheduleExpiry(key: string, ttl: number, schedule: typeof setTimeout) {
  const timer = schedule(() => {
    if (detachedHistories.get(key)?.timer === timer) detachedHistories.delete(key);
    const current = keptSessions.get(key);
    if (current?.timer !== timer) return;
    keptSessions.delete(key);
    void retireKept(current);
  }, ttl);
  (timer as { unref?: () => void }).unref?.();
  return timer;
}

function observeSessionLifetime(lifetime: AbortSignal): void {
  registerAsyncOptionalShutdownHook("claude-cli-sessions", retireAllClaudeSessions, killTrackedClaudeProcesses);
  if (observedLifetimes.has(lifetime)) return;
  observedLifetimes.add(lifetime);
  lifetime.addEventListener("abort", () => {
    for (const pool of [fallbackHistories, detachedHistories]) {
      for (const [key, entry] of pool) if (entry.lifetime === lifetime) forgetCheckpoint(pool, key);
    }
    for (const [key, entry] of keptSessions) {
      if (entry.lifetime !== lifetime) continue;
      keptSessions.delete(key);
      void retireKept(entry);
    }
  }, { once: true });
}

/** Only a completed stateless turn can allocate or replace a stateless checkpoint. */
export function keepClaudeFallbackHistory(
  owner: ClaudeResumeOwner,
  history: ClaudeSessionHistory,
  options: ClaudeSessionPoolOptions,
  completion: { observedSession: ClaudeSessionHistory | undefined },
): void {
  const { key, signal } = owner;
  if (signal.aborted || didRunOptionalShutdownHooks()) return;
  const fallback = fallbackHistories.get(key);
  if (fallback && fallback.lifetime !== signal) return;
  // A claim moves the same immutable history to the detached pool. It does not
  // make an older completion eligible to take another owner's checkpoint slot.
  const session = keptSessions.get(key) ?? detachedHistories.get(key);
  if (session && (session.lifetime !== signal || session.history !== completion.observedSession)) return;
  observeSessionLifetime(signal);
  forgetCheckpoint(fallbackHistories, key);
  const limit = Math.max(1, options.maxKeptSessions ?? CLAUDE_MAX_KEPT_SESSIONS);
  while (fallbackHistories.size >= limit) forgetCheckpoint(fallbackHistories, fallbackHistories.keys().next().value!);
  const timer = (options.setTimeout ?? setTimeout)(() => {
    if (fallbackHistories.get(key)?.timer === timer) fallbackHistories.delete(key);
  }, Math.max(1, options.resumeTtlMs ?? CLAUDE_RESUME_TTL_MS));
  (timer as { unref?: () => void }).unref?.();
  fallbackHistories.set(key, { lifetime: signal, history, timer, clearTimeoutFn: options.clearTimeout ?? clearTimeout });
}

/** Check without consuming a live child or its cold-resume entry. */
export function matchesClaudeSession(
  owner: ClaudeResumeOwner,
  fingerprint: ClaudeSessionFingerprint,
  messages: readonly OcxMessage[],
  entry = getClaudeSessionHistory(owner),
): boolean {
  if (!entry || owner.signal.aborted || !fingerprintsEqual(entry.fingerprint, fingerprint)
    || messages.length <= entry.expectedHashes.length) return false;
  try {
    return entry.expectedHashes.every((hash, index) => hashCanonicalClaudeMessage(messages[index]!) === hash);
  } catch {
    return false;
  }
}

/**
 * Claim a kept session for an owned conversation if and only if:
 * - the owner lifetime is still active,
 * - model, effort, thinking, system prompt, canonical MCP tool catalog, and env all match, and
 * - `nonDeveloperMessages` strictly extends the exact canonical history prefix hash recorded at
 *   the end of the prior turn (including tool call IDs, arguments, and tool-result `isError`).
 *
 * Any mismatch cleanly retires the stale session (closing any live child and removing its temp
 * directory) so compacted, edited, rewound, or reconfigured turns never desync history or cache.
 */
export function claimClaudeSession<TLive extends LiveClaudeHandle>(
  owner: ClaudeResumeOwner,
  fingerprint: ClaudeSessionFingerprint,
  nonDeveloperMessages: readonly OcxMessage[],
): ClaimedClaudeSession<TLive> | undefined {
  if (owner.signal.aborted) return undefined;
  const entry = keptSessions.get(owner.key);
  if (!entry || entry.lifetime !== owner.signal) return undefined;

  const prefixMatches = matchesClaudeSession(owner, fingerprint, nonDeveloperMessages, entry.history);
  keptSessions.delete(owner.key);
  if (prefixMatches) detachHistory(entry);
  if (entry.liveTimer !== undefined) {
    entry.clearTimeoutFn(entry.liveTimer);
    entry.liveTimer = undefined;
  }

  if (!prefixMatches) {
    void retireKept(entry);
    return undefined;
  }

  const prefixHashes = entry.history.expectedHashes;
  const deltaMessages = nonDeveloperMessages.slice(prefixHashes.length);
  const live = entry.live as TLive | undefined;
  entry.live = undefined;
  if (live) {
    if (live.isAlive()) {
      return {
        sessionId: entry.sessionId,
        workspace: entry.workspace,
        deltaMessages,
        prefixHashes,
        live,
      };
    }
    const reaping = live.release();
    reaping.catch(() => { /* observed by runner */ });
    return {
      sessionId: entry.sessionId,
      workspace: entry.workspace,
      deltaMessages,
      prefixHashes,
      reaping,
      reapingLive: live,
    };
  }

  return {
    sessionId: entry.sessionId,
    workspace: entry.workspace,
    deltaMessages,
    prefixHashes,
    ...(entry.reaping ? { reaping: entry.reaping } : {}),
    ...(entry.reapingLive ? { reapingLive: entry.reapingLive as TLive } : {}),
  };
}

/**
 * Retain a persistent Claude SDK session (live process + resumable `sessionId`) under the
 * verified conversation owner, enforcing live/kept caps, idle TTLs, owner-lifetime abort cleanup,
 * and proxy shutdown teardown via `registerAsyncOptionalShutdownHook`.
 */
export function keepClaudeSession<TLive extends LiveClaudeHandle>(
  owner: ClaudeResumeOwner,
  session: KeepClaudeSessionInput<TLive>,
  options: ClaudeSessionPoolOptions = {},
): void {
  const liveTtlMs = Math.max(1, options.liveTtlMs ?? CLAUDE_LIVE_TTL_MS);
  const resumeTtlMs = Math.max(1, options.resumeTtlMs ?? CLAUDE_RESUME_TTL_MS);
  const maxLiveSessions = Math.max(0, options.maxLiveSessions ?? CLAUDE_MAX_LIVE_SESSIONS);
  const maxKeptSessions = Math.max(1, options.maxKeptSessions ?? CLAUDE_MAX_KEPT_SESSIONS);
  const setTimeoutFn = options.setTimeout ?? setTimeout;
  const clearTimeoutFn = options.clearTimeout ?? clearTimeout;

  const immediateRetire = (): void => {
    const released = session.live ? session.live.release() : Promise.resolve();
    trackProcessClose(session.fingerprint.profileName, released, session.live);
    void trackRetirement(
      released.then(
        () => session.workspace.remove().catch(() => {}),
        () => {
          if (session.live) scheduleWorkspaceRemovalOnClose(session.live, session.workspace);
        },
      ),
    );
  };

  if (owner.signal.aborted || didRunOptionalShutdownHooks()) {
    immediateRetire();
    return;
  }

  observeSessionLifetime(owner.signal);
  forgetCheckpoint(fallbackHistories, owner.key);
  forgetCheckpoint(detachedHistories, owner.key);
  const existing = keptSessions.get(owner.key);
  if (existing) {
    keptSessions.delete(owner.key);
    void retireKept(existing, existing.workspace.dir !== session.workspace.dir);
  }

  while (keptSessions.size >= maxKeptSessions) {
    const oldestKey = keptSessions.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = keptSessions.get(oldestKey);
    keptSessions.delete(oldestKey);
    if (oldest) {
      detachHistory(oldest);
      void retireKept(oldest);
    }
  }

  const entry: KeptClaudeSession = {
    ownerKey: owner.key,
    historyLimit: maxKeptSessions,
    lifetime: owner.signal,
    sessionId: session.sessionId,
    history: Object.freeze({
      fingerprint: Object.freeze({ ...session.fingerprint }),
      expectedHashes: Object.freeze([...session.expectedHashes]),
    }),
    workspace: session.workspace,
    timer: scheduleExpiry(owner.key, resumeTtlMs, setTimeoutFn),
    clearTimeoutFn,
  };

  if (session.live && session.live.isAlive()) {
    if (maxLiveSessions === 0) {
      const reaping = session.live.release();
      entry.reaping = reaping;
      entry.reapingLive = session.live;
      reaping.catch(() => {});
    } else {
      const lives = [...keptSessions.values()].filter(other => other.live);
      for (let i = 0; i <= lives.length - maxLiveSessions; i++) {
        const dropped = lives[i]!;
        const { reaping, live: droppedLive } = dropLive(dropped);
        if (droppedLive) dropped.reapingLive = droppedLive;
        void reaping;
      }
      entry.live = session.live;
      entry.liveTimer = setTimeoutFn(() => {
        if (entry.live) {
          const { live: droppedLive } = dropLive(entry);
          if (droppedLive) entry.reapingLive = droppedLive;
        }
      }, liveTtlMs);
      (entry.liveTimer as { unref?: () => void }).unref?.();
    }
  } else if (session.live) {
    const reaping = session.live.release();
    entry.reaping = reaping;
    entry.reapingLive = session.live;
    reaping.catch(() => {});
  }

  keptSessions.set(owner.key, entry);

  if (didRunOptionalShutdownHooks()) {
    keptSessions.delete(owner.key);
    void retireKept(entry);
  }
}

/** Retire every kept persistent session of one profile. Resolves once its CLI processes have closed. */
export async function retireClaudeSessionsForProfile(profileName: string): Promise<void> {
  const retirements: Promise<void>[] = [];
  for (const pool of [fallbackHistories, detachedHistories]) {
    for (const [key, entry] of pool) {
      if (entry.history.fingerprint.profileName === profileName) {
        forgetCheckpoint(pool, key);
      }
    }
  }
  for (const [key, entry] of keptSessions) {
    if (entry.history.fingerprint.profileName !== profileName) continue;
    keptSessions.delete(key);
    retirements.push(retireKept(entry));
  }
  await Promise.all(retirements);
  await Promise.all([...closingProcesses].filter(entry => entry.profileName === profileName).map(entry => entry.closed));
}

/** Retire every kept persistent session and await all in-flight retirements. */
export async function retireAllClaudeSessions(): Promise<void> {
  for (const pool of [fallbackHistories, detachedHistories]) {
    for (const key of pool.keys()) forgetCheckpoint(pool, key);
  }
  while (keptSessions.size > 0 || pendingRetirements.size > 0) {
    const entries = [...keptSessions.values()];
    keptSessions.clear();
    for (const entry of entries) void retireKept(entry);
    if (pendingRetirements.size > 0) {
      await Promise.all([...pendingRetirements]);
    }
  }
}

/** Test hook: await all in-flight background retirements without fixed sleeps. */
export async function waitForPendingClaudeRetirementsForTests(): Promise<void> {
  while (pendingRetirements.size > 0) {
    await Promise.all([...pendingRetirements]);
  }
}

/** Test hook: clear every kept session and wait for live cleanup. */
export async function clearClaudeCliSessionsForTests(): Promise<void> {
  await retireAllClaudeSessions();
}

/** Test hook: inspect current kept/live pool counts and session IDs without leaking internals. */
export function getClaudeCliSessionPoolSnapshotForTests(): {
  keptCount: number;
  liveCount: number;
  entries: Array<{ ownerKey: string; sessionId: string; hasLive: boolean; expectedHashCount: number }>;
} {
  const entries = [...keptSessions.values()].map(entry => ({
    ownerKey: entry.ownerKey,
    sessionId: entry.sessionId,
    hasLive: Boolean(entry.live?.isAlive()),
    expectedHashCount: entry.history.expectedHashes.length,
  }));
  return {
    keptCount: entries.length,
    liveCount: entries.filter(e => e.hasLive).length,
    entries,
  };
}
