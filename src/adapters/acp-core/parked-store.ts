/** Registry of ACP turns that wait for client tool results. */
import { didRunOptionalShutdownHooks } from "../../lib/optional-shutdown-hooks";
import type { OcxMessage, OcxParsedRequest, OcxToolResultMessage } from "../../types";
import type { AcpAccountSwitchGuard } from "./account-switch";
import { createAcpMediaCollector, MAX_ACP_LINE_BYTES, UnsupportedAcpMediaError } from "./framing";
import { fitAcpImages } from "./images";
import { acpMcpToolResult, type AcpMcpToolResult } from "./parked-mcp";
import { releaseAcpLiveChild, type AcpAttachStdout, type AcpParkedTurn } from "./parked-turn";
import type { AcpTurnWorkspace } from "./process";
import type { AcpLiveChildHandle, AcpResumeOwner } from "./session";
import { canonicalHistoryPrefixHash } from "./session-keys";

interface AcpSessionIdentity {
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

interface AcpParkedStoreOptions {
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

type ReleaseOutcome = { ok: true } | { ok: false; error: unknown };

interface ParkedStoreState {
  options: AcpParkedStoreOptions;
  entries: Set<ParkedEntry>;
  byCallId: Map<string, ParkedEntry>;
  releasing: Set<Promise<ReleaseOutcome>>;
}

/** Results for exactly the parked calls, or why the open prompt cannot take them. */
async function readResults(
  messages: readonly OcxMessage[], { turn: { callIds }, live }: ParkedEntry, { parsed, signal }: AcpResumeParkedParams,
): Promise<{ kind: "exact"; results: Map<string, AcpMcpToolResult> } | { kind: "mixed" } | { kind: "partial" }> {
  const notes: string[] = [];
  const expected = new Set(callIds);
  const found = new Map<string, OcxToolResultMessage>();
  let mixed = false;
  for (const message of messages) {
    if (message.role === "toolResult") {
      if (expected.has(message.toolCallId) && !found.has(message.toolCallId)) found.set(message.toolCallId, message);
      else mixed = true;
    } else if (message.role === "developer") {
      if (typeof message.content === "string") notes.push(message.content);
      else if (message.content.every(part => part.type === "text")) notes.push(message.content.map(part => part.text).join("\n"));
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
  const batch = [...found.values()];
  if (!live.allowsImage && batch.some(item => Array.isArray(item.content) && item.content.some(part => part.type === "image"))) {
    throw new UnsupportedAcpMediaError("This ACP session does not accept inline image attachments.");
  }
  const fitted = await fitAcpImages({ ...parsed, context: { ...parsed.context, messages: batch } }, signal);
  const collector = createAcpMediaCollector({
    allowImages: live.allowsImage, allowAudio: live.allowsAudio, allowEmbeddedContext: live.allowsEmbeddedContext,
  });
  const results = new Map<string, AcpMcpToolResult>();
  for (const item of fitted.context.messages) {
    if (item.role !== "toolResult") continue;
    const result = acpMcpToolResult(item, live, collector);
    if (notes.length && item.toolCallId === callIds.at(-1)) result.content.push({ type: "text", text: "\n[context note]\n" + notes.join("\n") });
    if (Buffer.byteLength(JSON.stringify(result)) > MAX_ACP_LINE_BYTES - 4096) {
      throw new UnsupportedAcpMediaError("The ACP tool result exceeds the maximum frame size.");
    }
    results.set(item.toolCallId, result);
  }
  return { kind: "exact", results };
}

function unindexEntry(st: ParkedStoreState, entry: ParkedEntry): void {
  for (const id of entry.turn.callIds) st.byCallId.delete(id);
}

/** Stop owning the entry, without touching its child. */
function forgetEntry(st: ParkedStoreState, entry: ParkedEntry): boolean {
  if (!st.entries.delete(entry)) return false;
  unindexEntry(st, entry);
  clearTimeout(entry.idleTimer);
  entry.owner.signal.removeEventListener("abort", entry.onOwnerAbort);
  return true;
}

function releaseParkedChild(st: ParkedStoreState, params: AcpParkParams, reason: string): Promise<void> {
  st.options.onRelease?.(reason);
  params.turn.dispose();
  const work: Promise<ReleaseOutcome> = releaseAcpLiveChild(params.live)
    // An unconfirmed reap keeps the workspace, because the process may still use it.
    .then(
      () => params.workspace.remove().catch(() => { /* best-effort workspace removal */ }).then(() => ({ ok: true as const })),
      error => ({ ok: false as const, error }),
    )
    .finally(() => st.releasing.delete(work));
  st.releasing.add(work);
  return work.then(() => undefined);
}

function releaseParkedEntry(st: ParkedStoreState, entry: ParkedEntry, reason: string): Promise<void> {
  return forgetEntry(st, entry) ? releaseParkedChild(st, entry, reason) : Promise.resolve();
}

function findParkedEntry(st: ParkedStoreState, owner: AcpResumeOwner, messages: readonly OcxMessage[]): ParkedEntry | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role !== "toolResult") continue;
    const entry = st.byCallId.get(message.toolCallId);
    if (entry && entry.owner.key === owner.key && entry.owner.signal === owner.signal) return entry;
  }
  return undefined;
}

function matchesParkedRequest(entry: ParkedEntry, params: AcpResumeParkedParams): boolean {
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
}

function parkTurnInStore(st: ParkedStoreState, params: AcpParkParams): boolean {
  let historyHash: string | undefined;
  try {
    historyHash = canonicalHistoryPrefixHash(params.historyMessages);
  } catch {
    /* Tool arguments nested too deeply to hash. */
  }
  if (historyHash === undefined || params.owner.signal.aborted || didRunOptionalShutdownHooks()) {
    void releaseParkedChild(st, params, "not_parkable");
    return false;
  }
  if (st.entries.size >= st.options.maxTurns) {
    const idle = Array.from(st.entries).find(entry => !entry.claimed && entry.turn.state() === "clean");
    if (!idle) {
      void releaseParkedChild(st, params, "park_cap");
      return false;
    }
    void releaseParkedEntry(st, idle, "park_cap");
  }

  const entry: ParkedEntry = {
    ...params,
    historyHash,
    claimed: false,
    onOwnerAbort: () => void releaseParkedEntry(st, entry, "owner_aborted"),
  };
  st.entries.add(entry);
  for (const id of entry.turn.callIds) st.byCallId.set(id, entry);
  entry.owner.signal.addEventListener("abort", entry.onOwnerAbort, { once: true });
  entry.turn.onLost(() => void releaseParkedEntry(st, entry, "lost"));
  void entry.turn.settled.then(outcome => {
    if (outcome === "lost") void releaseParkedEntry(st, entry, "lost");
    if (outcome !== "clean" || !st.entries.has(entry)) return;
    entry.idleTimer = setTimeout(() => void releaseParkedEntry(st, entry, "idle_ttl"), st.options.idleTtlMs);
    entry.idleTimer.unref?.();
  });
  return true;
}

async function resumeParkedTurn(st: ParkedStoreState, params: AcpResumeParkedParams): Promise<AcpParkedResumption | undefined> {
  const { guard, parsed, signal } = params;
  const entry = findParkedEntry(st, params.owner, parsed.context.messages);
  if (!entry) return undefined;
  const { turn } = entry;
  guard.pin(turn.account);
  if (params.account !== turn.account) return { kind: "account_mismatch", account: turn.account };

  // Claimed in the same step, so a repeated request finds nothing.
  unindexEntry(st, entry);
  entry.claimed = true;
  const giveUp = (reason: string): undefined => {
    void releaseParkedEntry(st, entry, reason);
    guard.unpin();
    return undefined;
  };
  let messages: OcxMessage[];
  let read: Awaited<ReturnType<typeof readResults>>;
  try {
    if (!matchesParkedRequest(entry, params)) return giveUp("request_drift");
    messages = parsed.context.messages.slice(entry.historyMessages.length);
    read = await readResults(messages, entry, params);
    if (!st.entries.has(entry)) return giveUp("lost");
  } catch (error) {
    giveUp("unreadable_request");
    throw error;
  }
  if (read.kind === "partial") return giveUp("partial_results");
  if (signal?.aborted) return giveUp("request_aborted");

  const onRequestAbort = (): void => void releaseParkedEntry(st, entry, "request_aborted");
  signal?.addEventListener("abort", onRequestAbort, { once: true });
  let handedOver = false;
  const decline = (reason: string): Promise<void> => {
    if (handedOver) return Promise.resolve();
    signal?.removeEventListener("abort", onRequestAbort);
    guard.unpin();
    return releaseParkedEntry(st, entry, reason);
  };
  const handOff = (take: () => boolean): boolean => {
    if (handedOver) return false;
    try {
      handedOver = st.entries.has(entry) && take();
    } finally {
      if (handedOver) {
        signal?.removeEventListener("abort", onRequestAbort);
        forgetEntry(st, entry);
      } else {
        void decline("handoff_failed");
      }
    }
    return handedOver;
  };
  const session: ResumedSession = {
    account: turn.account, sessionId: turn.sessionId, live: entry.live, workspace: entry.workspace,
    release: () => decline("declined"),
  };
  if (read.kind === "exact" && turn.state() === "parked") {
    const { results } = read;
    return { ...session, kind: "in_place", promptId: turn.promptId, deliver: attach => handOff(() => turn.deliver(results, guard, attach)) };
  }
  turn.settle();
  const outcome = await turn.settled;
  if (outcome !== "clean" || turn.state() !== "clean" || !st.entries.has(entry)) {
    void decline("lost");
    return undefined;
  }
  return {
    ...session,
    kind: "rehydrate",
    delta: { ...parsed, context: { ...parsed.context, messages } },
    claim: attach => handOff(() => { guard.delivered(); return turn.claimIdle(attach); }),
  };
}

async function clearParkedStore(st: ParkedStoreState, propagateErrors: boolean): Promise<void> {
  for (const entry of Array.from(st.entries)) void releaseParkedEntry(st, entry, "cleared");
  const outcomes = await Promise.all(Array.from(st.releasing));
  if (propagateErrors) {
    const failed = outcomes.find(outcome => !outcome.ok);
    if (failed && !failed.ok) throw failed.error;
  }
}

export function createAcpParkedStore(options: AcpParkedStoreOptions) {
  const st: ParkedStoreState = { options, entries: new Set(), byCallId: new Map(), releasing: new Set() };
  return {
    /** Keep a parked turn. On false the child is already being released. */
    park: (params: AcpParkParams): boolean => parkTurnInStore(st, params),
    pinnedAccount: (params: { owner: AcpResumeOwner; parsed: OcxParsedRequest }): string | undefined =>
      findParkedEntry(st, params.owner, params.parsed.context.messages)?.turn.account,
    resume: (params: AcpResumeParkedParams): Promise<AcpParkedResumption | undefined> => resumeParkedTurn(st, params),
    size: () => st.entries.size,
    clear: (propagateErrors = false): Promise<void> => clearParkedStore(st, propagateErrors),
  };
}
