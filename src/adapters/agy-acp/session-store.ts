/**
 * In-memory multi-key session store and opaque default-login routing digest cache for `agy-acp`.
 * Supports tool-call and end-turn continuation keys, trimmed-text prefix hashing, sorted tool
 * catalog keys, 2-tier tool-wait live timeouts, retired/idle-reclaimed tracking, and Linux
 * descendant-reaper binding across adapter instances.
 */
import { createHash } from "node:crypto";
import { didRunOptionalShutdownHooks, registerAsyncOptionalShutdownHook } from "../../lib/optional-shutdown-hooks";
import type { OcxParsedRequest } from "../../types";
import { canonicalSystemPromptHash } from "../acp-core/session-keys";
import type { AcpToolBridge } from "../acp-core/parked-mcp";
import type { descendantReaper } from "./descendants";
import { clearIdleReclaimedSessionsForTests, idleReclaimedAgySessions } from "./idle-resume";
import { agyPoolAuthority, type AgyPoolContext } from "./pool";
import type { AgyAcpChild, TurnWorkspace } from "./process";
import { clearRetiredSessionsForTests, isAgySessionRetired } from "./recovery";
import { killTrackedAgyProcesses } from "./shutdown";
import type { AgyStderrFailureAction } from "./stderr";
import { agyLiveTimeout } from "./tool-wait";

const RESUME_TTL_MS = 30 * 60 * 1000;
const MAX_KEPT_SESSIONS = 64;
const MAX_LIVE = 8;

/** Prompts sent for one request, across accounts. An account refused before its prompt adds none. */
export interface PromptCount { count: number }

/** Fixed at account choice, including across transient retries on this login. */
export interface AccountAttempt {
  account: string;
  toolOwner: { authority: string; login?: string; selection: string };
  sameLogin: () => boolean;
}

export type StderrState = { onFailure: (action: AgyStderrFailureAction) => void; failed: boolean };

export type LiveAgy = {
  toolBridge?: AcpToolBridge;
  supportsResume?: boolean;
  child: AgyAcpChild;
  nextId: number;
  configOptions: unknown;
  allowsImage: boolean;
  allowsAudio?: boolean;
  allowsEmbeddedContext?: boolean;
  toolsKey: string;
  executableIdentity: string;
  profileKey: string;
  seen: Set<string>;
  timer?: ReturnType<typeof setTimeout>;
  stderrState: StderrState;
  claim(): string | undefined;
  release(): Promise<void>;
};

type KeptSession = {
  lifetime: AbortSignal;
  sessionId: string;
  workspace: TurnWorkspace;
  model: string;
  systemKey: string;
  profileKey: string;
  prefixHash?: string;
  toolWait?: AccountAttempt["toolOwner"] & { ids: string[] };
  account: string;
  timer: ReturnType<typeof setTimeout>;
  live?: LiveAgy;
  reaping?: Promise<void>;
};

export type ResumeFrom = {
  sessionId: string;
  profileKey: string;
  delta: OcxParsedRequest;
  live?: LiveAgy;
  liveTail?: string;
};

type CanonicalMessage = { role: string; text: string };
type ResumeOwner = NonNullable<OcxParsedRequest["_acpResumeOwner"]>;

const keptSessions = new Map<string, KeptSession>();
const observedLifetimes = new WeakSet<AbortSignal>();
let defaultRoutes = new WeakMap<AbortSignal, Map<string, number>>();
/** Module-level Linux descendant observers so a later adapter instance reaps a kept live process. */
export const agyDescendants = new WeakMap<AgyAcpChild, ReturnType<typeof descendantReaper>>();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const DEFAULT_SYSTEM_KEY = sha256("");
const DEFAULT_PROFILE_KEY = JSON.stringify([[], {}]);

function canonicalToolChoice(choice: OcxParsedRequest["options"]["toolChoice"]): unknown {
  if (!choice || typeof choice !== "object") return choice ?? null;
  const copy: Record<string, unknown> = { ...(choice as unknown as Record<string, unknown>) };
  if (Array.isArray(copy.allowedTools)) copy.allowedTools = [...copy.allowedTools].sort();
  if (Array.isArray(copy.qualifiedToolNames)) copy.qualifiedToolNames = [...copy.qualifiedToolNames].sort();
  return copy;
}

export function toolsKeyOf(parsed: OcxParsedRequest): string {
  const tools = Array.isArray(parsed.context.tools)
    ? [...parsed.context.tools].sort((a, b) => {
        const aKey = a && typeof a === "object" && typeof a.name === "string" ? `${a.namespace ?? ""}\0${a.name}` : "";
        const bKey = b && typeof b === "object" && typeof b.name === "string" ? `${b.namespace ?? ""}\0${b.name}` : "";
        return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
      })
    : [];
  return sha256(JSON.stringify([tools, canonicalToolChoice(parsed.options.toolChoice)]));
}

export const systemKeyOf = canonicalSystemPromptHash;

function dropLive(entry: KeptSession, plannedIdleReclaim = false): Promise<void> {
  const live = entry.live;
  entry.live = undefined;
  if (!live) return entry.reaping ?? Promise.resolve();
  clearTimeout(live.timer);
  const canRecordIdleReclaim = plannedIdleReclaim
    && !live.stderrState.failed
    && live.child.exitCode === null
    && live.child.signalCode === null;
  if (canRecordIdleReclaim) idleReclaimedAgySessions.record(entry.profileKey, entry.sessionId);
  else idleReclaimedAgySessions.remove(entry.profileKey, entry.sessionId);
  const reaping = live.release();
  entry.reaping = reaping;
  reaping.catch(() => { idleReclaimedAgySessions.remove(entry.profileKey, entry.sessionId); });
  return reaping;
}

function retireKept(entry: KeptSession, removeWorkspace = true): void {
  clearTimeout(entry.timer);
  idleReclaimedAgySessions.remove(entry.profileKey, entry.sessionId);
  void dropLive(entry).then(
    () => { if (removeWorkspace) void entry.workspace.remove().catch(() => { /* best-effort workspace removal */ }); },
    () => { /* reaper retains workspace when cleanup fails */ },
  );
}

function extractMessageText(message: OcxParsedRequest["context"]["messages"][number] | undefined): string {
  if (!message) return "";
  if (message.role === "toolResult") {
    const output = typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
    return JSON.stringify([message.toolCallId, message.isError, output]);
  }
  if (typeof message.content === "string") return message.content;
  return message.content
    .map(part => (part.type === "text" ? part.text : part.type === "thinking" ? "" : `\u0000${part.type}:${sha256(JSON.stringify(part))}`))
    .join("");
}

export function canonicalMessages(messages: readonly OcxParsedRequest["context"]["messages"][number][]): CanonicalMessage[] {
  return messages.map(message => ({ role: message.role, text: extractMessageText(message) }));
}

export function prefixHashOf(messages: readonly OcxParsedRequest["context"]["messages"][number][]): string {
  const stable = messages.map(message => (message.role === "assistant" && typeof message.content !== "string"
    ? { ...message, content: message.content.map(part => (part.type === "toolCall"
      ? { type: part.type, id: part.id, name: part.name, arguments: part.arguments } : part)) }
    : message));
  return sha256(JSON.stringify(canonicalMessages(stable).map(entry => [entry.role, entry.text.trim()])));
}

export function endTurnSessionKey(model: string, history: readonly CanonicalMessage[]): string | undefined {
  const last = history.at(-1);
  if (!last || last.role !== "assistant" || !last.text.trim()) return undefined;
  const digest = sha256(JSON.stringify([model, history.map(entry => [entry.role, entry.text.trim()])]));
  return `end_turn:${digest}`;
}

export function keepSession(
  owner: ResumeOwner,
  continuation: string,
  sessionId: string,
  workspace: TurnWorkspace,
  model: string,
  systemKey: string,
  profileKey: string,
  live?: LiveAgy,
  prefixHash?: string,
  account = "default",
  toolWait?: KeptSession["toolWait"],
): void {
  if (owner.signal.aborted) {
    const released = live?.release() ?? Promise.resolve();
    void released.then(() => workspace.remove()).catch(() => { /* retain on failed cleanup */ });
    return;
  }
  if (!observedLifetimes.has(owner.signal)) {
    const lifetime = owner.signal;
    observedLifetimes.add(lifetime);
    lifetime.addEventListener("abort", () => {
      for (const [key, entry] of keptSessions) {
        if (entry.lifetime !== lifetime) continue;
        keptSessions.delete(key);
        retireKept(entry);
      }
    }, { once: true });
  }
  const key = JSON.stringify([owner.key, continuation]);
  const existing = keptSessions.get(key);
  if (existing) {
    keptSessions.delete(key);
    retireKept(existing, existing.workspace.dir !== workspace.dir);
  }
  while (keptSessions.size >= MAX_KEPT_SESSIONS) {
    const oldestKey = keptSessions.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = keptSessions.get(oldestKey);
    keptSessions.delete(oldestKey);
    if (oldest) retireKept(oldest);
  }
  const timer = setTimeout(() => {
    const entry = keptSessions.get(key);
    keptSessions.delete(key);
    if (entry) retireKept(entry);
    else void workspace.remove().catch(() => { /* best-effort workspace removal */ });
  }, RESUME_TTL_MS);
  timer.unref?.();
  const entry: KeptSession = { lifetime: owner.signal, sessionId, workspace, model, systemKey, profileKey, prefixHash, account, timer, toolWait };
  if (live) {
    const lives = [...keptSessions.values()].filter(other => other.live);
    for (let i = 0; i <= lives.length - MAX_LIVE; i++) void dropLive(lives[i]!, true);
    entry.live = live;
    live.timer = setTimeout(() => void dropLive(entry, true), agyLiveTimeout(prefixHash !== undefined));
    live.timer.unref?.();
  }
  keptSessions.set(key, entry);
  if (didRunOptionalShutdownHooks()) {
    keptSessions.delete(key);
    retireKept(entry);
    return;
  }
  registerAsyncOptionalShutdownHook("agy-acp-sessions", async () => {
    const entries = [...keptSessions.values()];
    keptSessions.clear();
    await Promise.all(entries.map(async kept => {
      clearTimeout(kept.timer);
      await dropLive(kept);
      await kept.workspace.remove();
    }));
  }, killTrackedAgyProcesses);
}

function claimKept(kept: KeptSession): { live?: LiveAgy; liveTail?: string; reaping?: Promise<void> } {
  clearTimeout(kept.timer);
  const live = kept.live;
  kept.live = undefined;
  if (!live) return kept.reaping ? { reaping: kept.reaping } : {};
  clearTimeout(live.timer);
  const liveTail = live.claim();
  if (liveTail === undefined) {
    const reaping = live.release();
    reaping.catch(() => { /* observed by runTurn */ });
    return { reaping };
  }
  return { live, liveTail };
}

/** Match only a still-owned tool turn, before consuming its one-shot session. */
export function waitingForTools(parsed: OcxParsedRequest, model: string): KeptSession | undefined {
  const owner = parsed._acpResumeOwner;
  if (!owner || owner.signal.aborted) return undefined;
  const messages = parsed.context.messages;
  const at = messages.findLastIndex(m => m.role === "assistant");
  const last = messages[at];
  if (last?.role !== "assistant" || typeof last.content === "string") return undefined;
  for (const part of last.content) {
    if (part.type !== "toolCall") continue;
    const entry = keptSessions.get(JSON.stringify([owner.key, part.id])) ?? [...keptSessions.values()].find(
      kept => kept.toolWait?.ids.includes(part.id) && keptSessions.get(JSON.stringify([owner.key, kept.toolWait.ids[0]])) === kept,
    );
    if (entry?.toolWait && entry.lifetime === owner.signal && entry.model === model && entry.systemKey === systemKeyOf(parsed)
      && !isAgySessionRetired(entry.sessionId) && entry.prefixHash === prefixHashOf(messages.slice(0, at))) return entry;
  }
  return undefined;
}

function routeDigest(owner: ResumeOwner, model: string, system: string, authority: string, selection: string, key: string, prefix?: string): string {
  return sha256(JSON.stringify([owner.key, model, system, authority, selection, key, prefix]));
}

export function rememberDefaultRoute(
  parsed: OcxParsedRequest,
  model: string,
  system: string,
  selected: AccountAttempt["toolOwner"],
  text: string,
  call?: string,
): void {
  const owner = parsed._acpResumeOwner;
  if (!owner || owner.signal.aborted) return;
  const history = parsed.context.messages;
  const key = call ?? endTurnSessionKey(model, [...canonicalMessages(history), { role: "assistant", text }]);
  if (!key) return;
  const digest = routeDigest(owner, model, system, selected.authority, selected.selection, key, call ? prefixHashOf(history) : undefined);
  const entries = defaultRoutes.get(owner.signal) ?? new Map<string, number>();
  entries.delete(digest);
  if (entries.size >= MAX_KEPT_SESSIONS) entries.delete(entries.keys().next().value!);
  entries.set(digest, Date.now() + RESUME_TTL_MS);
  defaultRoutes.set(owner.signal, entries);
}

/** A routing preference goes through the selector's normal eligibility and cooldown checks. */
export function conversationAccount(parsed: OcxParsedRequest, model: string, pool: AgyPoolContext, selection: string): string | undefined {
  const owner = parsed._acpResumeOwner;
  const messages = parsed.context.messages;
  const at = messages.findLastIndex(message => message.role === "assistant");
  const last = messages[at];
  if (!owner || owner.signal.aborted || !last || last.role !== "assistant") return undefined;
  const calls = typeof last.content === "string" ? [] : last.content.flatMap(part => (part.type === "toolCall" ? [part.id] : []));
  const keys = calls.length ? calls : [endTurnSessionKey(model, canonicalMessages(messages.slice(0, at + 1)))];
  for (const key of keys) {
    const kept = key === undefined ? undefined : keptSessions.get(JSON.stringify([owner.key, key]));
    if (kept?.lifetime === owner.signal && kept.model === model) return kept.account;
  }
  const routes = defaultRoutes.get(owner.signal);
  if (!routes) return undefined;
  const authority = agyPoolAuthority(pool, "default");
  if (!authority) return undefined;
  const system = systemKeyOf(parsed);
  const prefix = calls.length ? prefixHashOf(messages.slice(0, at)) : undefined;
  for (const key of keys) {
    if (!key) continue;
    const until = routes.get(routeDigest(owner, model, system, authority, selection, key, prefix));
    if (until && until > Date.now()) return "default";
  }
  return undefined;
}

/** The kept session that produced the latest assistant tool call or end_turn reply, plus the messages that came after it. */
export function takeKeptSession(
  parsed: OcxParsedRequest,
  model: string,
): (ResumeFrom & { workspace: TurnWorkspace; reaping?: Promise<void> }) | undefined {
  const owner = parsed._acpResumeOwner;
  if (!owner || owner.signal.aborted) return undefined;
  const messages = parsed.context.messages;
  const at = messages.findLastIndex(message => message.role === "assistant");
  const last = messages[at];
  if (!last || last.role !== "assistant" || at === messages.length - 1) return undefined;
  const systemKey = systemKeyOf(parsed);
  let hasToolCall = false;
  if (typeof last.content !== "string") {
    for (const part of last.content) {
      if (part.type !== "toolCall") continue;
      hasToolCall = true;
      const key = JSON.stringify([owner.key, part.id]);
      const kept = keptSessions.get(key);
      if (!kept || kept.lifetime !== owner.signal || kept.model !== model || kept.systemKey !== systemKey) continue;
      keptSessions.delete(key);
      if (isAgySessionRetired(kept.sessionId) || kept.prefixHash !== prefixHashOf(messages.slice(0, at))) {
        retireKept(kept);
        return undefined;
      }
      const calls = { ...last, content: last.content.filter(p => p.type === "toolCall") };
      const delta = { ...parsed, context: { ...parsed.context, messages: [calls, ...messages.slice(at + 1)] } };
      return { sessionId: kept.sessionId, profileKey: kept.profileKey, workspace: kept.workspace, delta, ...claimKept(kept) };
    }
  }
  if (!hasToolCall) {
    const endKey = endTurnSessionKey(model, canonicalMessages(messages.slice(0, at + 1)));
    if (!endKey) return undefined;
    const key = JSON.stringify([owner.key, endKey]);
    const kept = keptSessions.get(key);
    if (kept && kept.lifetime === owner.signal && kept.model === model && kept.systemKey === systemKey) {
      keptSessions.delete(key);
      if (isAgySessionRetired(kept.sessionId)) { retireKept(kept); return undefined; }
      const delta = { ...parsed, context: { ...parsed.context, messages: messages.slice(at + 1) } };
      return { sessionId: kept.sessionId, profileKey: kept.profileKey, workspace: kept.workspace, delta, ...claimKept(kept) };
    }
  }
  return undefined;
}

/** Test hook: register a kept session without a live turn. */
export function keepSessionForTests(
  owner: ResumeOwner,
  callId: string,
  sessionId: string,
  workspace: TurnWorkspace,
  model: string,
  prefix: readonly OcxParsedRequest["context"]["messages"][number][] = [],
  systemKey = DEFAULT_SYSTEM_KEY,
  profileKey = DEFAULT_PROFILE_KEY,
): void {
  keepSession(owner, callId, sessionId, workspace, model, systemKey, profileKey, undefined, prefixHashOf(prefix));
}

/** Test hook: drop all kept sessions and cancel their expiry timers. */
export function clearKeptSessionsForTests(): void {
  for (const kept of keptSessions.values()) retireKept(kept);
  keptSessions.clear();
  defaultRoutes = new WeakMap();
  clearRetiredSessionsForTests();
  clearIdleReclaimedSessionsForTests();
}
