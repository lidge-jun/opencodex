/**
 * Zero Prompt-Cache Breakage session store for Cursor ACP (`cursor-agent --disable-auto-update acp`).
 *
 * Keeps initialized `cursor-agent acp` child processes alive across turns (15m live TTL, 30m
 * resume TTL, capped at 8 live / 64 kept), keyed by `parsed._acpResumeOwner`.
 *
 * Before reusing a live child OR issuing `session/resume`, validates ALL FOUR invariants:
 * 1. Canonical history prefix hash (every message up to the previous turn boundary, INCLUDING
 *    assistant `toolCall` IDs/names/arguments and `toolResult` `toolCallId`/`isError`/content).
 * 2. Model ID (`requested`).
 * 3. System prompt hash (`systemKey`).
 * 4. Canonical tool catalog hash (`toolsKey`) + launch/profile/executable identity.
 *
 * Any prefix edit/compaction or drift actively retires the old session (reaping its live child and
 * cleaning up its workspace) and starts a clean `session/new`.
 */
import { createHash } from "node:crypto";
import { didRunOptionalShutdownHooks, registerAsyncOptionalShutdownHook } from "../../lib/optional-shutdown-hooks";
import type { OcxMessage, OcxParsedRequest } from "../../types";
import { acpSystemText } from "./acp";
import { canonicalToolsKey } from "./client-tools";
import type { CursorAcpChild, CursorTurnWorkspace } from "./process";
import { killTrackedCursorProcesses } from "./shutdown";

export const CURSOR_LIVE_TTL_MS = 15 * 60 * 1000;
export const CURSOR_RESUME_TTL_MS = 30 * 60 * 1000;
export const CURSOR_MAX_LIVE_SESSIONS = 8;
export const CURSOR_MAX_KEPT_SESSIONS = 64;

export type ResumeOwner = NonNullable<OcxParsedRequest["_acpResumeOwner"]>;

export interface LiveCursorChild {
  child: CursorAcpChild;
  nextId: number;
  configOptions: unknown;
  modes: unknown;
  allowsImage: boolean;
  supportsResume: boolean;
  supportsLoad: boolean;
  toolsKey: string;
  executableIdentity: string;
  profileKey: string;
  seenToolCalls: Set<string>;
  timer?: ReturnType<typeof setTimeout>;
  claim(): string | undefined;
  release(): Promise<void>;
}

export interface KeptCursorSession {
  ownerKey: string;
  lifetime: AbortSignal;
  sessionId: string;
  workspace: CursorTurnWorkspace;
  model: string;
  systemKey: string;
  toolsKey: string;
  profileKey: string;
  executableIdentity: string;
  prefixHash: string;
  prefixMessageCount: number;
  /** Emitted Responses tool call IDs from the assistant turn at `prefixMessageCount - 1`, if any. */
  lastToolCallIds: readonly string[];
  supportsResume: boolean;
  supportsLoad: boolean;
  timer: ReturnType<typeof setTimeout>;
  live?: LiveCursorChild;
  reaping?: Promise<void>;
}

export interface CursorResumeCandidate {
  sessionId: string;
  workspace: CursorTurnWorkspace;
  profileKey: string;
  toolsKey: string;
  supportsResume: boolean;
  supportsLoad: boolean;
  delta: OcxParsedRequest;
  live?: LiveCursorChild;
  liveTail?: string;
  reaping?: Promise<void>;
}

const keptByOwner = new Map<string, KeptCursorSession>();
const observedLifetimes = new WeakSet<AbortSignal>();

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/**
 * Canonicalize one message for prefix hashing, preserving:
 * - `role`
 * - text/media parts
 * - assistant `toolCall` IDs, names, and canonicalized arguments
 * - `toolResult` `toolCallId`, `isError`, and content
 */
function canonicalizeMessage(message: OcxMessage): unknown {
  if (message.role === "toolResult") {
    // Preserve exact significant whitespace (leading/trailing spaces, indentation, newlines) so
    // whitespace-only edits to earlier messages or tool outputs always retire the cached session.
    const parts: unknown[] = typeof message.content === "string"
      ? (message.content.length > 0 ? [["text", message.content]] : [])
      : Array.isArray(message.content)
        ? message.content.flatMap(part =>
            part.type === "text"
              ? (part.text.length > 0 ? [["text", part.text]] : [])
              : [[part.type, sha256(canonicalJson(part))]],
          )
        : [["raw", canonicalJson(message.content ?? "")]];
    return {
      role: "toolResult",
      toolCallId: message.toolCallId,
      isError: Boolean(message.isError),
      parts,
    };
  }
  if (typeof message.content === "string") {
    return { role: message.role, parts: message.content.length > 0 ? [["text", message.content]] : [] };
  }
  const parts: unknown[] = [];
  for (const part of message.content) {
    if (part.type === "thinking") continue;
    if (part.type === "text") {
      if (part.text.length > 0) parts.push(["text", part.text]);
    } else if (part.type === "toolCall") {
      parts.push(["toolCall", part.id, part.name, canonicalJson(part.arguments ?? {})]);
    } else {
      parts.push([part.type, sha256(canonicalJson(part))]);
    }
  }
  return { role: message.role, parts };
}

/**
 * Deterministic SHA-256 hash of a message prefix (including tool call IDs, arguments, and
 * toolResult IDs + `isError`). Used to detect history compaction or edits before reusing a session.
 */
export function canonicalHistoryPrefixHash(messages: readonly OcxMessage[]): string {
  return sha256(canonicalJson(messages.map(canonicalizeMessage)));
}

export function systemPromptKey(parsed: OcxParsedRequest): string {
  return sha256(acpSystemText(parsed));
}

export function dropLiveCursorChild(entry: KeptCursorSession): Promise<void> {
  const live = entry.live;
  entry.live = undefined;
  if (!live) return entry.reaping ?? Promise.resolve();
  clearTimeout(live.timer);
  const reaping = live.release();
  entry.reaping = reaping;
  reaping.catch(() => { /* observed on claim or eviction */ });
  return reaping;
}

export function retireKeptCursorSession(entry: KeptCursorSession, removeWorkspace = true): void {
  clearTimeout(entry.timer);
  void dropLiveCursorChild(entry).then(
    () => {
      if (removeWorkspace) void entry.workspace.remove().catch(() => {});
    },
    () => { /* reaper retains workspace when cleanup fails */ },
  );
}

/**
 * Persist a session (and optionally its live initialized child) for `owner`.
 * Enforces `CURSOR_MAX_LIVE_SESSIONS` (8), `CURSOR_MAX_KEPT_SESSIONS` (64),
 * `CURSOR_LIVE_TTL_MS` (15m), `CURSOR_RESUME_TTL_MS` (30m), and shutdown hooks.
 */
export function keepCursorSession(params: {
  owner: ResumeOwner;
  sessionId: string;
  workspace: CursorTurnWorkspace;
  model: string;
  systemKey: string;
  toolsKey: string;
  profileKey: string;
  executableIdentity: string;
  prefixMessages: readonly OcxMessage[];
  lastToolCallIds?: readonly string[];
  supportsResume: boolean;
  supportsLoad: boolean;
  live?: LiveCursorChild;
  liveTtlMs?: number;
  resumeTtlMs?: number;
}): void {
  const { owner, sessionId, workspace, model, systemKey, toolsKey, profileKey, live } = params;
  if (owner.signal.aborted) {
    const released = live?.release() ?? Promise.resolve();
    void released.then(() => workspace.remove()).catch(() => {});
    return;
  }
  if (!observedLifetimes.has(owner.signal)) {
    const lifetime = owner.signal;
    observedLifetimes.add(lifetime);
    lifetime.addEventListener("abort", () => {
      for (const [key, entry] of keptByOwner) {
        if (entry.lifetime !== lifetime) continue;
        keptByOwner.delete(key);
        retireKeptCursorSession(entry);
      }
    }, { once: true });
  }

  const existing = keptByOwner.get(owner.key);
  if (existing) {
    keptByOwner.delete(owner.key);
    retireKeptCursorSession(existing, existing.workspace.dir !== workspace.dir);
  }
  while (keptByOwner.size >= CURSOR_MAX_KEPT_SESSIONS) {
    const oldestKey = keptByOwner.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = keptByOwner.get(oldestKey);
    keptByOwner.delete(oldestKey);
    if (oldest) retireKeptCursorSession(oldest);
  }

  const prefixHash = canonicalHistoryPrefixHash(params.prefixMessages);
  const resumeTtlMs = params.resumeTtlMs ?? CURSOR_RESUME_TTL_MS;
  const liveTtlMs = params.liveTtlMs ?? CURSOR_LIVE_TTL_MS;

  const timer = setTimeout(() => {
    const entry = keptByOwner.get(owner.key);
    if (entry?.timer === timer) {
      keptByOwner.delete(owner.key);
      retireKeptCursorSession(entry);
    }
  }, resumeTtlMs);
  timer.unref?.();

  const entry: KeptCursorSession = {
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
    const lives = [...keptByOwner.values()].filter(other => other.live);
    for (let i = 0; i <= lives.length - CURSOR_MAX_LIVE_SESSIONS; i++) {
      void dropLiveCursorChild(lives[i]!);
    }
    entry.live = live;
    live.timer = setTimeout(() => void dropLiveCursorChild(entry), liveTtlMs);
    live.timer.unref?.();
  }

  keptByOwner.set(owner.key, entry);

  if (didRunOptionalShutdownHooks()) {
    keptByOwner.delete(owner.key);
    retireKeptCursorSession(entry);
    return;
  }

  registerAsyncOptionalShutdownHook(
    "cursor-acp-sessions",
    async () => {
      const entries = [...keptByOwner.values()];
      keptByOwner.clear();
      await Promise.all(
        entries.map(async kept => {
          clearTimeout(kept.timer);
          await dropLiveCursorChild(kept);
          await kept.workspace.remove().catch(() => {});
        }),
      );
    },
    killTrackedCursorProcesses,
  );
}

function claimKept(kept: KeptCursorSession): { live?: LiveCursorChild; liveTail?: string; reaping?: Promise<void> } {
  clearTimeout(kept.timer);
  const live = kept.live;
  kept.live = undefined;
  if (!live) return kept.reaping ? { reaping: kept.reaping } : {};
  clearTimeout(live.timer);
  const liveTail = live.claim();
  if (liveTail === undefined) {
    const reaping = live.release();
    reaping.catch(() => { /* observed by caller */ });
    return { reaping };
  }
  return { live, liveTail };
}

/**
 * Attempt to claim a kept Cursor ACP session for `parsed`.
 *
 * Validates canonical history prefix hash, model, system prompt, and canonical tool catalog.
 * If a session exists for `owner.key` but the prefix was compacted/edited or model/system/tools
 * drifted, the stale session is retired immediately and `undefined` is returned so the caller
 * starts a clean `session/new`.
 */
export function takeKeptCursorSession(
  parsed: OcxParsedRequest,
  model: string,
  profileKey?: string,
  executableIdentity?: string,
): CursorResumeCandidate | undefined {
  const owner = parsed._acpResumeOwner;
  if (!owner || owner.signal.aborted) return undefined;
  const kept = keptByOwner.get(owner.key);
  if (!kept) return undefined;

  const messages = parsed.context.messages;
  const systemKey = systemPromptKey(parsed);
  const toolsKey = canonicalToolsKey(parsed);

  const prefixLen = kept.prefixMessageCount;
  const hasContinuation = messages.length > prefixLen;
  const prefixMatches = hasContinuation
    && canonicalHistoryPrefixHash(messages.slice(0, prefixLen)) === kept.prefixHash;
  const metaMatches = kept.model === model
    && kept.systemKey === systemKey
    && kept.toolsKey === toolsKey
    && (profileKey === undefined || kept.profileKey === profileKey)
    && (executableIdentity === undefined || kept.executableIdentity === executableIdentity);

  // Remove from map regardless: either claimed for this turn or retired because prefix/settings drifted.
  keptByOwner.delete(owner.key);

  if (!prefixMatches || !metaMatches) {
    retireKeptCursorSession(kept);
    return undefined;
  }

  // Delta contains the messages appended after the confirmed prefix (e.g. toolResult(s) or next
  // user turn). When the previous turn ended with cancelled client tool_use calls, prepend the
  // assistant toolCall declarations so Cursor can correlate OpenCodex's minted `call_<32hex>` IDs
  // with their tool names and arguments on continuation.
  const newMessages = messages.slice(prefixLen);
  const prevAssistant = kept.lastToolCallIds.length > 0 ? messages[prefixLen - 1] : undefined;
  const toolCallsAnchor = prevAssistant && prevAssistant.role === "assistant" && Array.isArray(prevAssistant.content)
    ? [{ ...prevAssistant, content: prevAssistant.content.filter(part => part.type === "toolCall") }]
    : [];
  const delta: OcxParsedRequest = {
    ...parsed,
    context: { ...parsed.context, messages: [...toolCallsAnchor, ...newMessages] },
  };

  return {
    sessionId: kept.sessionId,
    workspace: kept.workspace,
    profileKey: kept.profileKey,
    toolsKey: kept.toolsKey,
    supportsResume: kept.supportsResume,
    supportsLoad: kept.supportsLoad,
    delta,
    ...claimKept(kept),
  };
}

/** Inspection helper for tests and diagnostics. */
export function keptCursorSessionStats(): { kept: number; live: number } {
  let live = 0;
  for (const entry of keptByOwner.values()) {
    if (entry.live) live++;
  }
  return { kept: keptByOwner.size, live };
}

/** Test hook: clear all kept sessions and reap any live children. */
export async function clearKeptCursorSessionsForTests(): Promise<void> {
  const entries = [...keptByOwner.values()];
  keptByOwner.clear();
  await Promise.all(
    entries.map(async kept => {
      clearTimeout(kept.timer);
      await dropLiveCursorChild(kept).catch(() => {});
      await kept.workspace.remove().catch(() => {});
    }),
  );
}
