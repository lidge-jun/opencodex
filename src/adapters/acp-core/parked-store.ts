/**
 * Registry of ACP turns that wait for client tool results.
 *
 * Entries are found by tool call id. Other requests of the same client thread, such as title or
 * summary calls, carry none of the ids and leave the entry alone. The store owns the child until a
 * client request has taken it over, so an abort or a shutdown at any point still releases it.
 */
import { didRunOptionalShutdownHooks } from "../../lib/optional-shutdown-hooks";
import type { OcxMessage, OcxParsedRequest, OcxToolResultMessage } from "../../types";
import type { AcpAccountSwitchGuard } from "./account-switch";
import { UnsupportedAcpMediaError } from "./framing";
import { acpMcpToolResult, type AcpMcpToolResult } from "./parked-mcp";
import { releaseAcpLiveChild, type AcpAttachStdout, type AcpParkedTurn } from "./parked-turn";
import type { AcpTurnWorkspace } from "./process";
import type { AcpLiveChildHandle, AcpResumeOwner } from "./session";
import { canonicalHistoryPrefixHash } from "./session-keys";

export interface AcpSessionIdentity {
  model: string;
  systemKey: string;
  toolsKey: string;
  profileKey: string;
  executableIdentity: string;
}

export interface AcpParkParams extends AcpSessionIdentity {
  owner: AcpResumeOwner;
  turn: AcpParkedTurn;
  live: AcpLiveChildHandle;
  workspace: AcpTurnWorkspace;
  /** Messages of the client request that emitted the calls. */
  historyMessages: readonly OcxMessage[];
}

export interface AcpResumeParkedParams extends AcpSessionIdentity {
  owner: AcpResumeOwner;
  parsed: OcxParsedRequest;
  /** Account the adapter is about to use. Read pinnedAccount() before choosing one. */
  account: string;
  guard: AcpAccountSwitchGuard;
  /** Abort signal of the client request. */
  signal?: AbortSignal;
}

interface ResumedSession {
  account: string;
  sessionId: string;
  live: AcpLiveChildHandle;
  workspace: AcpTurnWorkspace;
  /** Give the child up instead of taking it over. */
  release(): Promise<void>;
}

export type AcpParkedResumption =
  /** The open prompt continues. Send no new prompt. Deliver after guard.begin() and the send accounting. */
  | ResumedSession & {
      kind: "in_place";
      promptId: AcpParkedTurn["promptId"];
      /** False means the wait ended meanwhile and the child is released. Replay the full history. */
      deliver(attach: AcpAttachStdout): boolean;
    }
  /** The prompt was cancelled. Send a new one with the delta. */
  | ResumedSession & {
      kind: "rehydrate";
      /** The assistant turn with the calls, their results, and whatever followed. */
      delta: OcxParsedRequest;
      /** Call it after guard.begin(). False means the child was lost meanwhile and is released. Replay the full history. */
      claim(attach: AcpAttachStdout): boolean;
    }
  /** The parked turn belongs to another account and stays parked. */
  | { kind: "account_mismatch"; account: string };

export interface AcpParkedStoreOptions {
  maxTurns: number;
  /** How long a cancelled turn keeps its idle child. */
  idleTtlMs: number;
  onRelease?: (reason: string) => void;
}

interface ParkedEntry extends AcpParkParams {
  historyHash: string;
  idleTimer?: ReturnType<typeof setTimeout>;
  claimed: boolean;
  onOwnerAbort: () => void;
}

/** Results for exactly the parked calls, or why the open prompt cannot take them. */
function readResults(messages: readonly OcxMessage[], callIds: readonly string[]):
  { kind: "exact"; results: Map<string, AcpMcpToolResult> } | { kind: "mixed" } | { kind: "partial" } {
  const expected = new Set(callIds);
  const found = new Map<string, OcxToolResultMessage>();
  let mixed = false;
  for (const message of messages) {
    if (message.role === "toolResult") {
      if (expected.has(message.toolCallId) && !found.has(message.toolCallId)) found.set(message.toolCallId, message);
      else mixed = true;
    } else if (message.role === "assistant") {
      const calls = Array.isArray(message.content) ? message.content.filter(part => part.type === "toolCall") : [];
      if (calls.some(call => !expected.has(call.id)) || (calls.length === 0 && found.size > 0)) mixed = true;
    } else {
      mixed = true;
    }
  }
  if (found.size < expected.size) return { kind: "partial" };
  if (mixed) return { kind: "mixed" };
  try {
    return { kind: "exact", results: new Map(Array.from(found, ([id, message]) => [id, acpMcpToolResult(message)])) };
  } catch (error) {
    // The prompt path reports unsupported media to the client.
    if (error instanceof UnsupportedAcpMediaError) return { kind: "mixed" };
    throw error;
  }
}

export function createAcpParkedStore(options: AcpParkedStoreOptions) {
  const entries = new Set<ParkedEntry>();
  const byCallId = new Map<string, ParkedEntry>();
  const releasing = new Set<Promise<void>>();

  const unindex = (entry: ParkedEntry): void => {
    for (const id of entry.turn.callIds) byCallId.delete(id);
  };

  /** Stop owning the entry, without touching its child. */
  const forget = (entry: ParkedEntry): boolean => {
    if (!entries.delete(entry)) return false;
    unindex(entry);
    clearTimeout(entry.idleTimer);
    entry.owner.signal.removeEventListener("abort", entry.onOwnerAbort);
    return true;
  };

  const releaseChild = (params: AcpParkParams, reason: string): Promise<void> => {
    options.onRelease?.(reason);
    params.turn.dispose();
    const work = releaseAcpLiveChild(params.live)
      // An unconfirmed reap keeps the workspace, because the process may still use it.
      .then(() => params.workspace.remove(), () => {})
      .catch(() => {})
      .finally(() => releasing.delete(work));
    releasing.add(work);
    return work;
  };

  const release = (entry: ParkedEntry, reason: string): Promise<void> =>
    forget(entry) ? releaseChild(entry, reason) : Promise.resolve();

  const find = (owner: AcpResumeOwner, messages: readonly OcxMessage[]): ParkedEntry | undefined => {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index]!;
      if (message.role !== "toolResult") continue;
      const entry = byCallId.get(message.toolCallId);
      if (entry && entry.owner.key === owner.key && entry.owner.signal === owner.signal) return entry;
    }
    return undefined;
  };

  const matches = (entry: ParkedEntry, params: AcpResumeParkedParams): boolean => {
    const { messages } = params.parsed.context;
    const count = entry.historyMessages.length;
    if (
      entry.model !== params.model
      || entry.systemKey !== params.systemKey
      || entry.toolsKey !== params.toolsKey
      || entry.profileKey !== params.profileKey
      || entry.executableIdentity !== params.executableIdentity
      || messages.length <= count
    ) return false;
    try {
      return canonicalHistoryPrefixHash(messages.slice(0, count)) === entry.historyHash;
    } catch {
      return false;
    }
  };

  return {
    /** Keep a parked turn. On false the child is already being released. */
    park(params: AcpParkParams): boolean {
      let historyHash: string | undefined;
      try {
        historyHash = canonicalHistoryPrefixHash(params.historyMessages);
      } catch {
        /* Tool arguments nested too deeply to hash. */
      }
      if (historyHash === undefined || params.owner.signal.aborted || didRunOptionalShutdownHooks()) {
        void releaseChild(params, "not_parkable");
        return false;
      }
      if (entries.size >= options.maxTurns) {
        const idle = Array.from(entries).find(entry => !entry.claimed && entry.turn.state() === "clean");
        if (!idle) {
          void releaseChild(params, "park_cap");
          return false;
        }
        void release(idle, "park_cap");
      }

      const entry: ParkedEntry = {
        ...params,
        historyHash,
        claimed: false,
        onOwnerAbort: () => void release(entry, "owner_aborted"),
      };
      entries.add(entry);
      for (const id of entry.turn.callIds) byCallId.set(id, entry);
      entry.owner.signal.addEventListener("abort", entry.onOwnerAbort, { once: true });
      entry.turn.onLost(() => void release(entry, "lost"));
      void entry.turn.settled.then(outcome => {
        if (outcome === "lost") void release(entry, "lost");
        if (outcome !== "clean" || !entries.has(entry)) return;
        entry.idleTimer = setTimeout(() => void release(entry, "idle_ttl"), options.idleTtlMs);
        entry.idleTimer.unref?.();
      });
      return true;
    },

    pinnedAccount(params: { owner: AcpResumeOwner; parsed: OcxParsedRequest }): string | undefined {
      return find(params.owner, params.parsed.context.messages)?.turn.account;
    },

    async resume(params: AcpResumeParkedParams): Promise<AcpParkedResumption | undefined> {
      const { guard, parsed, signal } = params;
      const entry = find(params.owner, parsed.context.messages);
      if (!entry) return undefined;
      const { turn } = entry;
      guard.pin(turn.account);
      if (params.account !== turn.account) return { kind: "account_mismatch", account: turn.account };

      // Claimed in the same step, so a repeated request finds nothing.
      unindex(entry);
      entry.claimed = true;
      const giveUp = (reason: string): undefined => {
        void release(entry, reason);
        guard.unpin();
        return undefined;
      };
      let messages: OcxMessage[];
      let read: ReturnType<typeof readResults>;
      try {
        if (!matches(entry, params)) return giveUp("request_drift");
        messages = parsed.context.messages.slice(entry.historyMessages.length);
        read = readResults(messages, turn.callIds);
      } catch (error) {
        giveUp("unreadable_request");
        throw error;
      }
      if (read.kind === "partial") return giveUp("partial_results");
      if (signal?.aborted) return giveUp("request_aborted");

      const onRequestAbort = (): void => void release(entry, "request_aborted");
      signal?.addEventListener("abort", onRequestAbort, { once: true });
      let handedOver = false;
      /** The child is not passed on. The lock ends too, because no turn waits any more. */
      const decline = (reason: string): Promise<void> => {
        if (handedOver) return Promise.resolve();
        signal?.removeEventListener("abort", onRequestAbort);
        guard.unpin();
        return release(entry, reason);
      };
      /** Pass the child on. Ownership ends only when the consumer is attached. */
      const handOff = (take: () => boolean): boolean => {
        if (handedOver) return false;
        try {
          handedOver = entries.has(entry) && take();
        } finally {
          if (handedOver) {
            signal?.removeEventListener("abort", onRequestAbort);
            forget(entry);
          } else {
            void decline("handoff_failed");
          }
        }
        return handedOver;
      };
      const session = {
        account: turn.account,
        sessionId: turn.sessionId,
        live: entry.live,
        workspace: entry.workspace,
        release: () => decline("declined"),
      };

      if (read.kind === "exact" && turn.state() === "parked") {
        const { results } = read;
        return {
          ...session,
          kind: "in_place",
          promptId: turn.promptId,
          deliver: attach => handOff(() => turn.deliver(results, guard, attach)),
        };
      }

      turn.settle();
      const outcome = await turn.settled;
      if (outcome !== "clean" || turn.state() !== "clean" || !entries.has(entry)) {
        void decline("lost");
        return undefined;
      }
      return {
        ...session,
        kind: "rehydrate",
        delta: { ...parsed, context: { ...parsed.context, messages } },
        claim: attach => handOff(() => {
          // The child belongs to the pinned account until it has been taken over.
          guard.delivered();
          return turn.claimIdle(attach);
        }),
      };
    },

    size: () => entries.size,

    async clear(): Promise<void> {
      for (const entry of Array.from(entries)) void release(entry, "cleared");
      await Promise.allSettled(Array.from(releasing));
    },
  };
}
