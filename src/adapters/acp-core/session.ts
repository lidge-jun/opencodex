/**
 * Shared capture-only client-tool and parked/live session hook surface for ACP adapters.
 *
 * Keeps initialized ACP children parked between turns with strict four-invariant cache validation:
 * 1. Canonical history prefix hash (preserving assistant `toolCall` IDs/names/args and
 *    `toolResult` `toolCallId`/`isError`/whitespace).
 * 2. Model ID.
 * 3. System prompt hash.
 * 4. Canonical tool catalog digest + profile key + executable identity.
 *
 * Any prefix drift, compaction, or profile/binary change actively retires the stale session and
 * starts a clean `session/new`.
 *
 * Turns that wait for client tool results are kept apart from these idle sessions, in
 * `parked-store.ts`, and are found by tool call id.
 */
import { randomBytes } from "node:crypto";
import type { StringDecoder } from "node:string_decoder";
import { didRunOptionalShutdownHooks, registerAsyncOptionalShutdownHook } from "../../lib/optional-shutdown-hooks";
import type { AdapterEvent, OcxMessage, OcxParsedRequest } from "../../types";
import type { AcpConfigOption } from "./framing";
import type { AcpToolBridge } from "./parked-mcp";
import { createAcpParkedStore, type AcpParkParams, type AcpParkedResumption, type AcpResumeParkedParams } from "./parked-store";
import { releaseAcpLiveChild } from "./parked-turn";
import { featureDisabled } from "../../features/kill-switches";
import type { AcpChildProcess, AcpTurnWorkspace } from "./process";
import { canonicalHistoryPrefixHash } from "./session-keys";

export * from "./session-keys";

export const DEFAULT_ACP_LIVE_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_ACP_RESUME_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_ACP_MAX_LIVE_SESSIONS = 8;
export const DEFAULT_ACP_MAX_KEPT_SESSIONS = 64;
/** Waiting turns serve running client requests, so they do not count against the idle children. */
export const DEFAULT_ACP_MAX_PARKED_TURNS = 32;

export type AcpResumeOwner = NonNullable<OcxParsedRequest["_acpResumeOwner"]>;

export interface AcpCapturedToolCall {
  id: string;
  callId: string;
  wireName: string;
  args: Record<string, unknown>;
  events: AdapterEvent[];
}

/** Composable hook surface for capture-only client tools and provider extensions. */
export interface AcpCaptureHooks {
  /** Inspect a tool call / permission payload and return captured events if owned by OpenCodex. */
  captureToolCall?: (raw: unknown, sibling?: boolean) => AcpCapturedToolCall | undefined;
  /** Handle an agent-initiated extension request; return a JSON-RPC result payload or undefined. */
  onExtRequest?: (method: string, params: unknown) => Record<string, unknown> | undefined;
  /** Observe an agent-initiated extension notification. */
  onExtNotification?: (method: string, params: unknown) => void;
  /** Mint a provider-safe tool call ID (default: 37-char `call_<32hex>`). */
  mintToolCallId?: () => string;
}

export interface AcpLiveChildHandle {
  child: AcpChildProcess;
  /** Tool endpoint this child was started with. It closes when the child is released. */
  toolBridge?: AcpToolBridge;
  nextId: number;
  configOptions?: AcpConfigOption[];
  modes: unknown;
  allowsImage: boolean;
  supportsResume: boolean;
  supportsLoad: boolean;
  toolsKey: string;
  executableIdentity: string;
  profileKey: string;
  seenToolCalls: Set<string>;
  utf8Decoder?: StringDecoder;
  timer?: ReturnType<typeof setTimeout>;
  /** Optional hook installed by the pool so unexpected exit or parked-buffer overflow drops the live child immediately. */
  onUnexpectedExit?: (handler: () => void) => void;
  /** Claim ownership of the parked live child and receive any unread stdout tail. */
  claim(): string | undefined;
  /** Terminate and reap the parked live child. Rejects if tree cleanup is unconfirmed. */
  release(): Promise<void>;
}

export interface AcpKeptSession {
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
  /** Key used when registering with `registerAsyncOptionalShutdownHook`. */
  shutdownKey?: string;
  /** Synchronous fallback registered as `onIncomplete` with `registerAsyncOptionalShutdownHook`. */
  onShutdownIncomplete?: () => void;
  /** Called before a live child is evicted for idle TTL or live-session cap. */
  onIdleReclaim?: (entry: AcpKeptSession, reason: "idle_ttl" | "live_cap") => void;
  /** Called when a kept session is retired due to drift, expiry, or lifetime abort. */
  onRetire?: (entry: AcpKeptSession, reason: string) => void;
  /** Called when a turn that waits for tool results is given up. */
  onParkedRelease?: (reason: string) => void;
  liveTtlMs?: number;
  resumeTtlMs?: number;
  maxLiveSessions?: number;
  maxKeptSessions?: number;
  maxParkedTurns?: number;
}

export interface AcpSessionPool {
  keep(params: {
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
  }): boolean;
  take(params: {
    owner: AcpResumeOwner;
    parsed: OcxParsedRequest;
    model: string;
    systemKey: string;
    toolsKey: string;
    profileKey: string;
    executableIdentity: string;
  }): AcpResumeCandidate | undefined;
  /** Keep a turn whose tool calls wait for the client. On false the child is already being released. */
  park(params: AcpParkParams): boolean;
  /** Account of the parked turn this request answers. Use it instead of choosing one. */
  pinnedAccount(params: { owner: AcpResumeOwner; parsed: OcxParsedRequest }): string | undefined;
  /** Continue the parked turn this request answers. Call it before take() and before guard.begin(). */
  resumeParked(params: AcpResumeParkedParams): Promise<AcpParkedResumption | undefined>;
  clear(): Promise<void>;
  size(): number;
  liveCount(): number;
  parkedCount(): number;
}

/**
 * Create a bounded parked/live ACP session pool with shutdown-hook integration and strict
 * prefix-invariant enforcement.
 */
export function createAcpSessionPool(hooks: AcpParkedSessionHooks = {}): AcpSessionPool {
  const keptByOwner = new Map<string, AcpKeptSession>();
  const observedLifetimes = new WeakSet<AbortSignal>();
  let shutdownHookRegistered = false;

  const maxLive = hooks.maxLiveSessions ?? DEFAULT_ACP_MAX_LIVE_SESSIONS;
  const maxKept = hooks.maxKeptSessions ?? DEFAULT_ACP_MAX_KEPT_SESSIONS;
  const parked = createAcpParkedStore({
    maxTurns: hooks.maxParkedTurns ?? DEFAULT_ACP_MAX_PARKED_TURNS,
    idleTtlMs: hooks.liveTtlMs ?? DEFAULT_ACP_LIVE_TTL_MS,
    onRelease: hooks.onParkedRelease,
  });

  const dropLiveChild = (entry: AcpKeptSession): Promise<void> => {
    const live = entry.live;
    entry.live = undefined;
    if (!live) return entry.reaping ?? Promise.resolve();
    clearTimeout(live.timer);
    const reaping = releaseAcpLiveChild(live);
    entry.reaping = reaping;
    reaping.catch(() => { /* observed on claim or eviction */ });
    return reaping;
  };

  const retire = (entry: AcpKeptSession, reason: string, removeWorkspace = true): void => {
    clearTimeout(entry.timer);
    hooks.onRetire?.(entry, reason);
    void dropLiveChild(entry).then(
      () => {
        if (removeWorkspace) void entry.workspace.remove().catch(() => {});
      },
      () => { /* retain workspace if tree reap failed */ },
    );
  };

  const clearAll = async (): Promise<void> => {
    const entries = Array.from(keptByOwner.values());
    keptByOwner.clear();
    await Promise.allSettled([
      parked.clear(),
      ...entries.map(async entry => {
        clearTimeout(entry.timer);
        await dropLiveChild(entry);
        await entry.workspace.remove().catch(() => {});
      }),
    ]);
  };

  const shutdownKey = hooks.shutdownKey ?? `acp-session-pool-${randomBytes(6).toString("hex")}`;

  const ensureShutdownHook = (): void => {
    if (shutdownHookRegistered || didRunOptionalShutdownHooks()) return;
    shutdownHookRegistered = true;
    registerAsyncOptionalShutdownHook(
      shutdownKey,
      async () => {
        await clearAll();
      },
      hooks.onShutdownIncomplete,
    );
  };

  const liveCount = (): number => {
    let count = 0;
    for (const entry of keptByOwner.values()) {
      if (entry.live) count++;
    }
    return count;
  };

  return {
    keep(params): boolean {
      const { owner, sessionId, workspace, model, systemKey, toolsKey, profileKey, live } = params;
      if (owner.signal.aborted || didRunOptionalShutdownHooks()) {
        const released = live ? releaseAcpLiveChild(live) : Promise.resolve();
        void released.then(() => workspace.remove().catch(() => {}), () => {});
        return false;
      }

      let prefixHash: string;
      try {
        prefixHash = canonicalHistoryPrefixHash(params.prefixMessages);
      } catch {
        // Never throw from keep() (e.g. deeply nested tool args > 64 levels): decline parking cleanly.
        const released = live ? releaseAcpLiveChild(live) : Promise.resolve();
        void released.then(() => workspace.remove().catch(() => {}), () => {});
        return false;
      }

      ensureShutdownHook();

      if (!observedLifetimes.has(owner.signal)) {
        const lifetime = owner.signal;
        observedLifetimes.add(lifetime);
        lifetime.addEventListener("abort", () => {
          for (const [key, entry] of keptByOwner) {
            if (entry.lifetime !== lifetime) continue;
            keptByOwner.delete(key);
            retire(entry, "lifetime_aborted");
          }
        }, { once: true });
      }

      const existing = keptByOwner.get(owner.key);
      if (existing) {
        keptByOwner.delete(owner.key);
        retire(existing, "replaced", existing.workspace.dir !== workspace.dir);
      }

      while (keptByOwner.size >= maxKept) {
        const oldestKey = keptByOwner.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = keptByOwner.get(oldestKey);
        keptByOwner.delete(oldestKey);
        if (oldest) retire(oldest, "kept_cap");
      }

      const resumeTtlMs = params.resumeTtlMs ?? hooks.resumeTtlMs ?? DEFAULT_ACP_RESUME_TTL_MS;
      const liveTtlMs = params.liveTtlMs ?? hooks.liveTtlMs ?? DEFAULT_ACP_LIVE_TTL_MS;

      const timer = setTimeout(() => {
        const current = keptByOwner.get(owner.key);
        if (current?.timer === timer) {
          keptByOwner.delete(owner.key);
          retire(current, "resume_ttl");
        }
      }, resumeTtlMs);
      timer.unref?.();

      const entry: AcpKeptSession = {
        ownerKey: owner.key,
        lifetime: owner.signal,
        sessionId,
        workspace,
        model,
        systemKey,
        toolsKey,
        profileKey,
        executableIdentity: params.executableIdentity,
        prefixHash,
        prefixMessageCount: params.prefixMessages.length,
        lastToolCallIds: params.lastToolCallIds ?? [],
        supportsResume: params.supportsResume,
        supportsLoad: params.supportsLoad,
        timer,
      };

      if (live) {
        while (liveCount() >= maxLive) {
          let victim: AcpKeptSession | undefined;
          for (const candidate of keptByOwner.values()) {
            if (candidate.live) {
              victim = candidate;
              break;
            }
          }
          if (!victim) break;
          hooks.onIdleReclaim?.(victim, "live_cap");
          void dropLiveChild(victim);
        }
        entry.live = live;
        const liveTimer = setTimeout(() => {
          if (entry.live === live) {
            hooks.onIdleReclaim?.(entry, "idle_ttl");
            void dropLiveChild(entry);
          }
        }, liveTtlMs);
        liveTimer.unref?.();
        live.timer = liveTimer;
        live.onUnexpectedExit?.(() => {
          if (entry.live === live) {
            void dropLiveChild(entry);
          }
        });
      }

      keptByOwner.set(owner.key, entry);
      return true;
    },

    take(params) {
      const entry = keptByOwner.get(params.owner.key);
      if (!entry) return undefined;
      keptByOwner.delete(params.owner.key);
      clearTimeout(entry.timer);

      const messages = params.parsed.context.messages;
      const matchesMeta = entry.lifetime === params.owner.signal
        && !params.owner.signal.aborted
        && entry.model === params.model
        && entry.systemKey === params.systemKey
        && entry.toolsKey === params.toolsKey
        && entry.profileKey === params.profileKey
        && entry.executableIdentity === params.executableIdentity;

      // This child was started with the parked tool server. A new turn needs one with the capture server.
      if (entry.live?.toolBridge && featureDisabled("parked-mcp")) {
        retire(entry, "parked_mcp_disabled");
        return undefined;
      }

      if (!matchesMeta || messages.length <= entry.prefixMessageCount) {
        retire(entry, "meta_or_length_drift");
        return undefined;
      }

      let incomingPrefixHash: string;
      try {
        incomingPrefixHash = canonicalHistoryPrefixHash(messages.slice(0, entry.prefixMessageCount));
      } catch {
        retire(entry, "prefix_hash_error");
        return undefined;
      }
      if (incomingPrefixHash !== entry.prefixHash) {
        retire(entry, "prefix_hash_drift");
        return undefined;
      }

      const deltaMessages = messages.slice(entry.prefixMessageCount);
      if (entry.lastToolCallIds.length > 0) {
        const returnedIds = new Set(
          deltaMessages
            .filter(m => m.role === "toolResult")
            .map(m => m.toolCallId),
        );
        for (const expectedId of entry.lastToolCallIds) {
          if (!returnedIds.has(expectedId)) {
            retire(entry, "tool_call_id_mismatch");
            return undefined;
          }
        }
      }

      const live = entry.live;
      entry.live = undefined;
      let liveTail: string | undefined;
      let claimedLive: AcpLiveChildHandle | undefined;
      if (live) {
        clearTimeout(live.timer);
        if (live.child.exitCode === null && live.child.signalCode === null) {
          liveTail = live.claim();
          claimedLive = live;
        } else {
          void releaseAcpLiveChild(live).catch(() => {});
        }
      }

      return {
        sessionId: entry.sessionId,
        workspace: entry.workspace,
        profileKey: entry.profileKey,
        toolsKey: entry.toolsKey,
        supportsResume: entry.supportsResume,
        supportsLoad: entry.supportsLoad,
        delta: {
          ...params.parsed,
          context: {
            ...params.parsed.context,
            messages: deltaMessages,
          },
        },
        ...(claimedLive ? { live: claimedLive, liveTail } : {}),
        ...(entry.reaping ? { reaping: entry.reaping } : {}),
      };
    },

    park(params) {
      ensureShutdownHook();
      return parked.park(params);
    },
    pinnedAccount: parked.pinnedAccount,
    resumeParked: parked.resume,

    clear: clearAll,
    size: () => keptByOwner.size,
    liveCount,
    parkedCount: parked.size,
  };
}
