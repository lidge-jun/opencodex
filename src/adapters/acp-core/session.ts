/** Shared capture-only client-tool and parked/live session hook surface for ACP adapters. */
import { randomBytes } from "node:crypto";
import type { StringDecoder } from "node:string_decoder";
import { didRunOptionalShutdownHooks, registerAsyncOptionalShutdownHook } from "../../lib/optional-shutdown-hooks";
import type { AdapterEvent, OcxMessage, OcxParsedRequest } from "../../types";
import type { AcpConfigOption } from "./config-options";
import type { AcpToolBridge } from "./parked-mcp";
import { createAcpParkedStore, type AcpParkParams, type AcpParkedResumption, type AcpResumeParkedParams } from "./parked-store";
import { releaseAcpLiveChild } from "./parked-turn";
import { featureDisabled } from "../../features/kill-switches";
import type { AcpChildProcess, AcpTurnWorkspace } from "./process";
import { canonicalHistoryPrefixHash } from "./session-keys";

export * from "./session-keys";

const DEFAULT_ACP_LIVE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_ACP_RESUME_TTL_MS = 30 * 60 * 1000;
const DEFAULT_ACP_MAX_LIVE_SESSIONS = 8;
const DEFAULT_ACP_MAX_KEPT_SESSIONS = 64;
/** Waiting turns serve running client requests, so they do not count against the idle children. */
const DEFAULT_ACP_MAX_PARKED_TURNS = 32;

export type AcpResumeOwner = NonNullable<OcxParsedRequest["_acpResumeOwner"]>;

interface AcpCapturedToolCall {
  id: string;
  callId: string;
  wireName: string;
  args: Record<string, unknown>;
  events: AdapterEvent[];
}

/** Composable hook surface for capture-only client tools and provider extensions. */
export interface AcpCaptureHooks {
  captureToolCall?: (raw: unknown, sibling?: boolean) => AcpCapturedToolCall | undefined;
  onExtRequest?: (method: string, params: unknown) => Record<string, unknown> | undefined;
  onExtNotification?: (method: string, params: unknown) => void;
  mintToolCallId?: () => string;
}

export interface AcpLiveChildHandle {
  child: AcpChildProcess;
  /** Tool endpoint this child was started with. It closes when the child is released. */
  toolBridge?: AcpToolBridge;
  nextId: number;
  configOptions?: AcpConfigOption[];
  rawConfigOptions?: unknown;
  modes: unknown;
  allowsImage: boolean;
  allowsAudio?: boolean;
  allowsEmbeddedContext?: boolean;
  supportsResume: boolean;
  supportsLoad: boolean;
  toolsKey: string;
  executableIdentity: string;
  profileKey: string;
  seenToolCalls: Set<string>;
  utf8Decoder?: StringDecoder;
  timer?: ReturnType<typeof setTimeout>;
  onUnexpectedExit?: (handler: () => void) => void;
  /** Claim ownership of the parked live child and receive any unread stdout tail (undefined if unusable). */
  claim(): string | undefined;
  /** Terminate and reap the parked live child. Rejects if tree cleanup is unconfirmed. */
  release(): Promise<void>;
}

interface AcpKeptSession {
  ownerKey: string;
  lifetime: AbortSignal;
  sessionId: string;
  workspace: AcpTurnWorkspace;
  model: string;
  systemKey: string;
  toolsKey: string;
  profileKey: string;
  executableIdentity: string;
  prefixHash: string;
  prefixMessageCount: number;
  lastToolCallIds: readonly string[];
  supportsResume: boolean;
  supportsLoad: boolean;
  timer: ReturnType<typeof setTimeout>;
  live?: AcpLiveChildHandle;
  reaping?: Promise<void>;
}

export interface AcpResumeCandidate {
  sessionId: string;
  workspace: AcpTurnWorkspace;
  profileKey: string;
  toolsKey: string;
  supportsResume: boolean;
  supportsLoad: boolean;
  delta: OcxParsedRequest;
  live?: AcpLiveChildHandle;
  liveTail?: string;
  reaping?: Promise<void>;
}

export interface AcpParkedSessionHooks {
  shutdownKey?: string;
  onShutdownIncomplete?: () => void;
  onIdleReclaim?: (entry: AcpKeptSession, reason: "idle_ttl" | "live_cap") => void;
  onRetire?: (entry: AcpKeptSession, reason: string) => void;
  onParkedRelease?: (reason: string) => void;
  liveTtlMs?: number;
  resumeTtlMs?: number;
  maxLiveSessions?: number;
  maxKeptSessions?: number;
  maxParkedTurns?: number;
  includeToolCallsAnchor?: boolean;
  requireReturnedToolCallIds?: boolean;
}

export interface AcpKeepSessionParams {
  owner: AcpResumeOwner;
  sessionId: string;
  workspace: AcpTurnWorkspace;
  model: string;
  systemKey: string;
  toolsKey: string;
  profileKey: string;
  executableIdentity: string;
  prefixMessages: readonly OcxMessage[];
  lastToolCallIds?: readonly string[];
  supportsResume: boolean;
  supportsLoad: boolean;
  live?: AcpLiveChildHandle;
  liveTtlMs?: number;
  resumeTtlMs?: number;
}

interface AcpTakeSessionParams {
  owner: AcpResumeOwner;
  parsed: OcxParsedRequest;
  model: string;
  systemKey: string;
  toolsKey: string;
  profileKey?: string;
  executableIdentity?: string;
}

export interface AcpSessionPool {
  keep(params: AcpKeepSessionParams): boolean;
  take(params: AcpTakeSessionParams): AcpResumeCandidate | undefined;
  park(params: AcpParkParams): boolean;
  pinnedAccount(params: { owner: AcpResumeOwner; parsed: OcxParsedRequest }): string | undefined;
  resumeParked(params: AcpResumeParkedParams): Promise<AcpParkedResumption | undefined>;
  clear(): Promise<void>;
  size(): number;
  liveCount(): number;
  parkedCount(): number;
}

interface PoolInternalState {
  keptByOwner: Map<string, AcpKeptSession>;
  observedLifetimes: WeakSet<AbortSignal>;
  hooks: AcpParkedSessionHooks;
  maxLive: number;
  maxKept: number;
  includeToolCallsAnchor: boolean;
  requireReturnedToolCallIds: boolean;
  shutdownKey: string;
  parked: ReturnType<typeof createAcpParkedStore>;
}

function dropLiveChild(entry: AcpKeptSession): Promise<void> {
  const live = entry.live;
  entry.live = undefined;
  if (!live) return entry.reaping ?? Promise.resolve();
  clearTimeout(live.timer);
  const reaping = releaseAcpLiveChild(live);
  entry.reaping = reaping;
  reaping.catch(() => { /* observed on claim, eviction, or shutdown */ });
  return reaping;
}

function retireEntry(
  entry: AcpKeptSession,
  reason: string,
  hooks: AcpParkedSessionHooks,
  removeWorkspace = true,
): void {
  clearTimeout(entry.timer);
  hooks.onRetire?.(entry, reason);
  void dropLiveChild(entry).then(
    () => {
      if (removeWorkspace) void entry.workspace.remove().catch(() => { /* best-effort workspace removal */ });
    },
    () => { /* retain workspace if tree reap failed */ },
  );
}

function discardRejectedKeep(live: AcpLiveChildHandle | undefined, workspace: AcpTurnWorkspace): void {
  const released = live ? releaseAcpLiveChild(live) : Promise.resolve();
  void released.then(
    () => workspace.remove().catch(() => { /* best-effort cleanup */ }),
    () => { /* retain workspace if tree reap failed */ },
  );
}

function claimEntryLive(entry: AcpKeptSession): {
  live?: AcpLiveChildHandle;
  liveTail?: string;
  reaping?: Promise<void>;
} {
  const live = entry.live;
  entry.live = undefined;
  if (!live) return entry.reaping ? { reaping: entry.reaping } : {};
  clearTimeout(live.timer);
  if (live.child.exitCode === null && live.child.signalCode === null) {
    const liveTail = live.claim();
    if (liveTail !== undefined) return { live, liveTail };
  }
  const reaping = releaseAcpLiveChild(live);
  reaping.catch(() => { /* observed by caller via candidate.reaping */ });
  return { reaping };
}

function buildResumeDelta(
  parsed: OcxParsedRequest,
  entry: AcpKeptSession,
  includeToolCallsAnchor: boolean,
): OcxParsedRequest {
  const messages = parsed.context.messages;
  const deltaMessages = messages.slice(entry.prefixMessageCount);
  if (!includeToolCallsAnchor || entry.lastToolCallIds.length === 0) {
    return { ...parsed, context: { ...parsed.context, messages: deltaMessages } };
  }
  const prevAssistant = messages[entry.prefixMessageCount - 1];
  const anchor = prevAssistant && prevAssistant.role === "assistant" && Array.isArray(prevAssistant.content)
    ? [{ ...prevAssistant, content: prevAssistant.content.filter(part => part.type === "toolCall") }]
    : [];
  return { ...parsed, context: { ...parsed.context, messages: [...anchor, ...deltaMessages] } };
}

function countLiveEntries(keptByOwner: Map<string, AcpKeptSession>): number {
  let count = 0;
  for (const entry of keptByOwner.values()) if (entry.live) count++;
  return count;
}

function attachLiveToEntry(
  st: PoolInternalState,
  entry: AcpKeptSession,
  live: AcpLiveChildHandle,
  liveTtlMs: number,
): void {
  while (countLiveEntries(st.keptByOwner) >= st.maxLive) {
    let victim: AcpKeptSession | undefined;
    for (const candidate of st.keptByOwner.values()) {
      if (candidate.live) { victim = candidate; break; }
    }
    if (!victim) break;
    st.hooks.onIdleReclaim?.(victim, "live_cap");
    void dropLiveChild(victim);
  }
  entry.live = live;
  const liveTimer = setTimeout(() => {
    if (entry.live === live) {
      st.hooks.onIdleReclaim?.(entry, "idle_ttl");
      void dropLiveChild(entry);
    }
  }, liveTtlMs);
  liveTimer.unref?.();
  live.timer = liveTimer;
  live.onUnexpectedExit?.(() => {
    if (entry.live === live) void dropLiveChild(entry);
  });
}

async function clearPoolEntries(st: PoolInternalState, propagateErrors: boolean): Promise<void> {
  const entries = Array.from(st.keptByOwner.values());
  st.keptByOwner.clear();
  const outcomes = await Promise.allSettled([
    st.parked.clear(propagateErrors),
    ...entries.map(async entry => {
      clearTimeout(entry.timer);
      await dropLiveChild(entry);
      await entry.workspace.remove().catch(() => { /* best-effort workspace removal */ });
    }),
  ]);
  if (propagateErrors) {
    const rejected = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
    if (rejected) throw rejected.reason;
  }
}

function ensurePoolShutdownHook(st: PoolInternalState): void {
  if (didRunOptionalShutdownHooks()) return;
  registerAsyncOptionalShutdownHook(st.shutdownKey, () => clearPoolEntries(st, true), st.hooks.onShutdownIncomplete);
}

function observeOwnerLifetime(st: PoolInternalState, lifetime: AbortSignal): void {
  if (st.observedLifetimes.has(lifetime)) return;
  st.observedLifetimes.add(lifetime);
  lifetime.addEventListener("abort", () => {
    for (const [key, entry] of st.keptByOwner) {
      if (entry.lifetime !== lifetime) continue;
      st.keptByOwner.delete(key);
      retireEntry(entry, "lifetime_aborted", st.hooks);
    }
  }, { once: true });
}

function keepSessionInPool(st: PoolInternalState, params: AcpKeepSessionParams): boolean {
  const { owner, sessionId, workspace, model, systemKey, toolsKey, profileKey, live } = params;
  if (owner.signal.aborted || didRunOptionalShutdownHooks()) {
    discardRejectedKeep(live, workspace);
    return false;
  }
  let prefixHash: string;
  try {
    prefixHash = canonicalHistoryPrefixHash(params.prefixMessages);
  } catch {
    discardRejectedKeep(live, workspace);
    return false;
  }

  observeOwnerLifetime(st, owner.signal);
  const existing = st.keptByOwner.get(owner.key);
  if (existing) {
    st.keptByOwner.delete(owner.key);
    retireEntry(existing, "replaced", st.hooks, existing.workspace.dir !== workspace.dir);
  }
  while (st.keptByOwner.size >= st.maxKept) {
    const oldestKey = st.keptByOwner.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = st.keptByOwner.get(oldestKey);
    st.keptByOwner.delete(oldestKey);
    if (oldest) retireEntry(oldest, "kept_cap", st.hooks);
  }

  const resumeTtlMs = params.resumeTtlMs ?? st.hooks.resumeTtlMs ?? DEFAULT_ACP_RESUME_TTL_MS;
  const liveTtlMs = params.liveTtlMs ?? st.hooks.liveTtlMs ?? DEFAULT_ACP_LIVE_TTL_MS;
  const timer = setTimeout(() => {
    const current = st.keptByOwner.get(owner.key);
    if (current?.timer === timer) {
      st.keptByOwner.delete(owner.key);
      retireEntry(current, "resume_ttl", st.hooks);
    }
  }, resumeTtlMs);
  timer.unref?.();

  const entry: AcpKeptSession = {
    ownerKey: owner.key, lifetime: owner.signal, sessionId, workspace, model, systemKey, toolsKey, profileKey,
    executableIdentity: params.executableIdentity, prefixHash, prefixMessageCount: params.prefixMessages.length,
    lastToolCallIds: params.lastToolCallIds ?? [], supportsResume: params.supportsResume,
    supportsLoad: params.supportsLoad, timer,
  };
  if (live) attachLiveToEntry(st, entry, live, liveTtlMs);

  st.keptByOwner.set(owner.key, entry);
  if (didRunOptionalShutdownHooks()) {
    st.keptByOwner.delete(owner.key);
    retireEntry(entry, "shutdown_started", st.hooks);
    return false;
  }
  ensurePoolShutdownHook(st);
  return true;
}

function takeSessionFromPool(st: PoolInternalState, params: AcpTakeSessionParams): AcpResumeCandidate | undefined {
  const entry = st.keptByOwner.get(params.owner.key);
  if (!entry) return undefined;
  st.keptByOwner.delete(params.owner.key);
  clearTimeout(entry.timer);

  const messages = params.parsed.context.messages;
  const matchesMeta = entry.lifetime === params.owner.signal
    && !params.owner.signal.aborted
    && entry.model === params.model
    && entry.systemKey === params.systemKey
    && entry.toolsKey === params.toolsKey
    && (params.profileKey === undefined || entry.profileKey === params.profileKey)
    && (params.executableIdentity === undefined || entry.executableIdentity === params.executableIdentity);

  if (entry.live?.toolBridge && featureDisabled("parked-mcp")) {
    retireEntry(entry, "parked_mcp_disabled", st.hooks);
    return undefined;
  }
  if (!matchesMeta || messages.length <= entry.prefixMessageCount) {
    retireEntry(entry, "meta_or_length_drift", st.hooks);
    return undefined;
  }
  let incomingPrefixHash: string;
  try {
    incomingPrefixHash = canonicalHistoryPrefixHash(messages.slice(0, entry.prefixMessageCount));
  } catch {
    retireEntry(entry, "prefix_hash_error", st.hooks);
    return undefined;
  }
  if (incomingPrefixHash !== entry.prefixHash) {
    retireEntry(entry, "prefix_hash_drift", st.hooks);
    return undefined;
  }
  const deltaMessages = messages.slice(entry.prefixMessageCount);
  if (st.requireReturnedToolCallIds && entry.lastToolCallIds.length > 0) {
    const returnedIds = new Set(deltaMessages.filter(m => m.role === "toolResult").map(m => m.toolCallId));
    if (!entry.lastToolCallIds.every(id => returnedIds.has(id))) {
      retireEntry(entry, "tool_call_id_mismatch", st.hooks);
      return undefined;
    }
  }

  return {
    sessionId: entry.sessionId,
    workspace: entry.workspace,
    profileKey: entry.profileKey,
    toolsKey: entry.toolsKey,
    supportsResume: entry.supportsResume,
    supportsLoad: entry.supportsLoad,
    delta: buildResumeDelta(params.parsed, entry, st.includeToolCallsAnchor),
    ...claimEntryLive(entry),
  };
}

function createPoolState(hooks: AcpParkedSessionHooks): PoolInternalState {
  return {
    keptByOwner: new Map(),
    observedLifetimes: new WeakSet(),
    hooks,
    maxLive: hooks.maxLiveSessions ?? DEFAULT_ACP_MAX_LIVE_SESSIONS,
    maxKept: hooks.maxKeptSessions ?? DEFAULT_ACP_MAX_KEPT_SESSIONS,
    includeToolCallsAnchor: hooks.includeToolCallsAnchor ?? false,
    requireReturnedToolCallIds: hooks.requireReturnedToolCallIds ?? true,
    shutdownKey: hooks.shutdownKey ?? `acp-session-pool-${randomBytes(6).toString("hex")}`,
    parked: createAcpParkedStore({
      maxTurns: hooks.maxParkedTurns ?? DEFAULT_ACP_MAX_PARKED_TURNS,
      idleTtlMs: hooks.liveTtlMs ?? DEFAULT_ACP_LIVE_TTL_MS,
      onRelease: hooks.onParkedRelease,
    }),
  };
}

/** Create a bounded parked/live ACP session pool with shutdown-hook integration and strict prefix validation. */
export function createAcpSessionPool(hooks: AcpParkedSessionHooks = {}): AcpSessionPool {
  const st = createPoolState(hooks);
  return {
    keep: params => keepSessionInPool(st, params),
    take: params => takeSessionFromPool(st, params),
    park(params) {
      ensurePoolShutdownHook(st);
      return st.parked.park(params);
    },
    pinnedAccount: st.parked.pinnedAccount,
    resumeParked: st.parked.resume,
    clear: () => clearPoolEntries(st, false),
    size: () => st.keptByOwner.size,
    liveCount: () => countLiveEntries(st.keptByOwner),
    parkedCount: st.parked.size,
  };
}
