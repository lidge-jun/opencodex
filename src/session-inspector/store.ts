/**
 * Opt-in local Session Inspector store, persistent settings, and request capture hooks.
 *
 * Privacy & performance boundary:
 * - Default OFF. When disabled, `isSessionInspectorEnabled()` returns a cached boolean
 *   in O(1) without parsing bodies, allocating drafts, or touching disk.
 * - Opt-in persistent settings live in `OPENCODEX_HOME/session-inspector/settings.json`
 *   (0o600 in 0o700 dir) so enabling capture on the dashboard persists across restarts
 *   without touching `config.json`.
 * - Captured sessions live in memory and (when `persistToDisk` is enabled) under
 *   `OPENCODEX_HOME/session-inspector/sessions/<sessionId>.json.gz` (0o600), stored as
 *   content-deduplicated gzipped envelopes bounded by `maxSessions`, `maxTurnsPerSession`,
 *   `maxDiskMb`, and independent expanded-memory budgets. Legacy uncompressed `.json` files
 *   are migrated automatically on load.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { isBodyNonPersistable } from "../responses/state/body-policy";
import { getConfigDir } from "../config";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import { hardenSecretDir, windowsSecretAclApplies } from "../lib/windows-secret-acl";
import { REDACTED_SECRET, SENSITIVE_KEY_PATTERN, redactSecretString } from "../lib/redact";
import { computeCacheCutoff, placeTurnInTree } from "./analyzer";
import { regularSnapshot, snapshotDirectory, SnapshotRemovalUnsupported, supportsSnapshotRemoval } from "./snapshot-removal";
import { parsePromptPayload } from "./parser";
import { fingerprint, lostRawInput, markRelocation, MAX_SNAPSHOT_SOURCES, reconcileLoadedCopies, retireSavedTurn, savedTurnsCovered } from "./snapshot-reconcile";
import { anonymousSessionId, inspectorIdentity, linkedSession, resolveAgent, subagentId, uniqueParent, type InspectorIdentity } from "./lineage";
import { linkEvidence, repairSessionThreadContinuations, resolveTurnContext } from "./thread-reconstruct";
import {
  DEFAULT_SESSION_INSPECTOR_SETTINGS,
  type CapturedTurn,
  type CapturedTurnSummary,
  type CapturedTurnUsage,
  type PromptBlock,
  type PromptSectionHeading,
  type PromptToolDefinition,
  type SessionDetailResponse,
  type SessionInspectorSettings,
  type SessionInspectorSettingsState,
  type SessionSummary,
  type WireFormat,
} from "./types";

const SESSION_INSPECTOR_ENV = "OPENCODEX_SESSION_INSPECTOR";
const ACTIVE_WINDOW_MS = 5 * 60 * 1000;
const MAX_RAW_BODY_JSON_CHARS = 512 * 1024;
const MAX_RAW_BODY_TURNS_PER_SESSION = 3;
const DISK_PRESSURE_MIN_TURNS_PER_SESSION = 20;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const MEMORY_LIMIT_DEFAULTS = {
  maxTurnBytes: 16 * 1024 * 1024,
  maxSessionBytes: 64 * 1024 * 1024,
  maxTotalBytes: 128 * 1024 * 1024,
};
let memoryLimits = { ...MEMORY_LIMIT_DEFAULTS };

/** Conservative expanded-size accounting without serializing another copy of captured content. */
function expandedRetainedBytes(value: unknown, limit = Number.MAX_SAFE_INTEGER): number {
  const seen = new Set<object>();
  type Frame = { value: unknown } | { array: unknown[]; index: number } | {
    record: Record<string, unknown>;
    keys: string[];
    index: number;
  };
  const stack: Frame[] = [{ value }];
  let total = 0;
  while (stack.length > 0 && total <= limit) {
    const frame = stack.pop()!;
    if ("array" in frame) {
      if (frame.index < frame.array.length) {
        stack.push({ ...frame, index: frame.index + 1 }, { value: frame.array[frame.index] });
      }
      continue;
    }
    if ("record" in frame) {
      if (frame.index < frame.keys.length) {
        const key = frame.keys[frame.index]!;
        stack.push({ ...frame, index: frame.index + 1 }, { value: key }, { value: frame.record[key] });
      }
      continue;
    }
    const current = frame.value;
    if (typeof current === "string") {
      total += Math.max(Buffer.byteLength(current, "utf8"), current.length * 2);
    } else if (typeof current === "number" || typeof current === "bigint") {
      total += 8;
    } else if (typeof current === "boolean") {
      total += 4;
    } else if (current && typeof current === "object" && !seen.has(current)) {
      seen.add(current);
      if (Array.isArray(current)) {
        total += 32 + current.length * 8;
        if (total <= limit && current.length > 0) stack.push({ array: current, index: 0 });
      } else {
        const record = current as Record<string, unknown>;
        const keys = Object.keys(record);
        total += 64 + keys.length * 16;
        if (total <= limit && keys.length > 0) stack.push({ record, keys, index: 0 });
      }
    }
  }
  return total > limit ? limit + 1 : total;
}

/** Test seam for exercising production memory-admission behavior with small fixtures. */
export function setSessionInspectorMemoryLimitsForTests(
  limits: Partial<typeof MEMORY_LIMIT_DEFAULTS> | null,
): void {
  memoryLimits = { ...MEMORY_LIMIT_DEFAULTS, ...(limits ?? {}) };
}

/** Test-only visibility into the same expanded-size accounting used for admission. */
export function getSessionInspectorMemoryUsageForTests(): {
  totalBytes: number;
  sessionBytes: Record<string, number>;
} {
  const sessionBytes = Object.fromEntries([...sessions.entries()].map(([id, session]) => [
    id, retainedSessionSize(session),
  ]));
  return {
    totalBytes: retainedStoreBytes(),
    sessionBytes,
  };
}

interface PersistedHeading extends Omit<PromptSectionHeading, "id"> {
  /** Omitted when equal to `${block.id}-h-${index}` so shifted blocks still deduplicate. */
  id?: string;
}

interface DeduplicatedBlockBlob {
  text?: string;
  tools?: PromptToolDefinition[];
  rawData?: unknown;
  headings?: PersistedHeading[];
}

type CompactPromptBlock = Omit<PromptBlock, "text" | "tools" | "rawData" | "headings"> & {
  blobKey?: string;
};

type CompactCapturedTurn = Omit<CapturedTurn, "blocks" | "responseBlocks"> & {
  blocks: CompactPromptBlock[];
  responseBlocks?: CompactPromptBlock[];
};

interface PersistedSessionV2 {
  format: 2;
  session: Omit<StoredSession, "turns"> & { turns: CompactCapturedTurn[] };
  blobs: Record<string, DeduplicatedBlockBlob>;
}

const recheckCount = Symbol("recheckSavedCount");
interface StoredSession {
  [recheckCount]?: boolean;
  id: string;
  conversationId?: string;
  parentSessionId?: string;
  subagentThreadId?: string;
  title: string;
  client?: string;
  startedAt: number;
  lastActivityAt: number;
  turns: CapturedTurn[];
  /** New captures are classified at ingress, before outbound headers can change. */
  lineageResolved?: boolean;
}

interface PendingTurnCapture {
  requestId: string;
  sessionId: string;
  turnId: string;
}

// Per-OPENCODEX_HOME state cache so switching OPENCODEX_HOME in tests stays completely isolated.
let loadedConfigDir: string | null = null;
let cachedSettings: SessionInspectorSettings = { ...DEFAULT_SESSION_INSPECTOR_SETTINGS };
const sessions = new Map<string, StoredSession>();
const pendingByRequestId = new Map<string, PendingTurnCapture>();
const turnSessionIndex = new Map<string, string>();
// null protects independent memory loss. Each deferred move owns one release
// within its source's generation. Removing a file invalidates every old release.
type MoveProtection = { token: symbol; count: number };
const memoryDivergedDiskSessions = new Map<string, MoveProtection | null>();
let sessionsLoaded = false;
let retainedTurnBytes = new WeakMap<CapturedTurn, number>();
let retainedSessionBytes = new WeakMap<StoredSession, number>();

function retainedTurnSize(turn: CapturedTurn, limit = Number.MAX_SAFE_INTEGER): number {
  const cached = retainedTurnBytes.get(turn);
  if (cached !== undefined) return cached > limit ? limit + 1 : cached;
  const measured = expandedRetainedBytes(turn, limit);
  if (measured <= limit) retainedTurnBytes.set(turn, measured);
  return measured;
}

function fitCapturedTurn(turn: CapturedTurn): boolean {
  const limit = memoryLimits.maxTurnBytes;
  if (retainedTurnSize(turn, limit) <= limit) return true;
  delete turn.rawBodyJson;
  delete turn.rawBodyTruncated;
  retainedTurnBytes.delete(turn);
  return retainedTurnSize(turn, limit) <= limit;
}

function retainedSessionSize(session: StoredSession, limit = Number.MAX_SAFE_INTEGER): number {
  const cached = retainedSessionBytes.get(session);
  if (cached !== undefined) return cached > limit ? limit + 1 : cached;
  const { turns: _turns, ...metadata } = session;
  let total = expandedRetainedBytes({ ...metadata, turns: [] }, limit);
  if (total > limit) return limit + 1;
  total += session.turns.length * 8;
  if (total > limit) return limit + 1;
  for (const turn of session.turns) {
    total += retainedTurnSize(turn, limit - total);
    if (total > limit) return limit + 1;
  }
  retainedSessionBytes.set(session, total);
  return total;
}

function invalidateSessionSize(session: StoredSession, turn?: CapturedTurn): void {
  if (turn) retainedTurnBytes.delete(turn);
  retainedSessionBytes.delete(session);
}

function retainedStoreBytes(): number {
  let total = 32 + sessions.size * 8;
  for (const session of sessions.values()) total += retainedSessionSize(session);
  return total;
}

function resetMemoryAccountingCaches(): void {
  retainedTurnBytes = new WeakMap();
  retainedSessionBytes = new WeakMap();
}

function cloneSessionForMutation(session: StoredSession): StoredSession {
  const turns = session.turns.map(turn => {
    const clone = { ...turn };
    const size = retainedTurnBytes.get(turn);
    if (size !== undefined) retainedTurnBytes.set(clone, size);
    return clone;
  });
  return { ...session, turns };
}

function inspectorDir(): string {
  return join(getConfigDir(), "session-inspector");
}

function settingsPath(): string {
  return join(inspectorDir(), "settings.json");
}

function sessionsDir(): string {
  return join(inspectorDir(), "sessions");
}

function safeSessionStem(id: string): string {
  return SAFE_ID_RE.test(id) ? id : createHash("sha256").update(id).digest("hex").slice(0, 32);
}

function sessionGzPath(id: string): string {
  return join(sessionsDir(), `${safeSessionStem(id)}.json.gz`);
}

function legacySessionJsonPath(id: string): string {
  return join(sessionsDir(), `${safeSessionStem(id)}.json`);
}

/**
 * Captured prompts are private, so both directories get the per-user ACL other secret stores use.
 * POSIX modes do nothing on Windows; there the owner-only, inheritable DACL also covers every
 * snapshot written later. Hardening is required: when it fails, nothing is written.
 */
let hardenInspectorDir = (path: string): void => {
  if (windowsSecretAclApplies()) hardenSecretDir(path, { required: true });
};

/** Test seam for the Windows directory hardening. */
export function setSessionInspectorDirHardenerForTests(hardener: ((path: string) => void) | null): void {
  hardenInspectorDir = hardener ?? ((path: string) => {
    if (windowsSecretAclApplies()) hardenSecretDir(path, { required: true });
  });
}

function ensureDirs(): void {
  const cfgDir = getConfigDir();
  const root = inspectorDir();
  const sessDir = sessionsDir();
  recordOwnedConfigPath(cfgDir, root);
  mkdirSync(sessDir, { recursive: true, mode: 0o700 });
  for (const dir of [root, sessDir]) {
    const metadata = lstatSync(dir);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error("session inspector storage must be a real directory");
    try { chmodSync(dir, 0o700); } catch { /* best-effort */ }
    hardenInspectorDir(dir);
  }
}

function atomicWriteJson(filePath: string, payload: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const data = JSON.stringify(payload);
  writeFileSync(tmpPath, data, { encoding: "utf8", mode: 0o600 });
  try { chmodSync(tmpPath, 0o600); } catch { /* best-effort */ }
  renameSync(tmpPath, filePath);
  try { chmodSync(filePath, 0o600); } catch { /* best-effort */ }
}

function atomicWriteGzipJson(filePath: string, compressed: Uint8Array): void {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, compressed, { mode: 0o600 });
  try { chmodSync(tmpPath, 0o600); } catch { /* best-effort */ }
  renameSync(tmpPath, filePath);
  try { chmodSync(filePath, 0o600); } catch { /* best-effort */ }
}

/**
 * Deduplicate repeated block payloads (`text`, `tools`, `rawData`, `headings`) across all turns
 * of a session so an N-turn conversation persists O(N) unique content instead of O(N^2) copies.
 */
function serializeSessionV2(session: StoredSession): PersistedSessionV2 {
  const blobs: Record<string, DeduplicatedBlockBlob> = {};
  const textOnlyKey = new Map<string, string>();
  const keyByJson = new Map<string, string>();
  let nextBlobId = 0;

  const allocKey = (blob: DeduplicatedBlockBlob): string => {
    const key = `b${nextBlobId++}`;
    blobs[key] = blob;
    return key;
  };

  const compactBlock = (block: PromptBlock): CompactPromptBlock => {
    const { text, tools, rawData, headings, ...rest } = block;
    const hasHeadings = Array.isArray(headings) && headings.length > 0;
    if (text === undefined && tools === undefined && rawData === undefined && !hasHeadings) {
      return rest;
    }
    if (text !== undefined && tools === undefined && rawData === undefined && !hasHeadings) {
      let key = textOnlyKey.get(text);
      if (!key) {
        key = allocKey({ text });
        textOnlyKey.set(text, key);
      }
      return { ...rest, blobKey: key };
    }
    const normHeadings: PersistedHeading[] | undefined = hasHeadings
      ? headings.map((h, idx) => {
        if (h.id === `${block.id}-h-${idx}`) {
          const { id: _omitted, ...hRest } = h;
          return hRest;
        }
        return h;
      })
      : undefined;
    const blob: DeduplicatedBlockBlob = {
      ...(text !== undefined ? { text } : {}),
      ...(tools !== undefined ? { tools } : {}),
      ...(rawData !== undefined ? { rawData } : {}),
      ...(normHeadings ? { headings: normHeadings } : {}),
    };
    const jsonKey = JSON.stringify(blob);
    let key = keyByJson.get(jsonKey);
    if (!key) {
      key = allocKey(blob);
      keyByJson.set(jsonKey, key);
    }
    return { ...rest, blobKey: key };
  };

  const compactTurns: CompactCapturedTurn[] = session.turns.map(turn => {
    const { blocks, responseBlocks, ...turnRest } = turn;
    return {
      ...turnRest,
      blocks: blocks.map(compactBlock),
      ...(responseBlocks ? { responseBlocks: responseBlocks.map(compactBlock) } : {}),
    };
  });

  const { turns: _turns, ...sessionRest } = session;
  return {
    format: 2,
    session: { ...sessionRest, turns: compactTurns },
    blobs,
  };
}

function hydratePersistedBlock(
  compact: CompactPromptBlock,
  blobs: Record<string, DeduplicatedBlockBlob>,
): PromptBlock {
  const { blobKey, ...rest } = compact;
  const blob = blobKey ? blobs[blobKey] : undefined;
  if (!blob) return rest as PromptBlock;
  const headings: PromptSectionHeading[] | undefined = blob.headings?.length
    ? blob.headings.map((h, idx) => ({
      ...h,
      id: h.id ?? `${rest.id}-h-${idx}`,
    }))
    : undefined;
  return {
    ...rest,
    ...(blob.text !== undefined ? { text: blob.text } : {}),
    ...(blob.tools !== undefined ? { tools: blob.tools } : {}),
    ...(blob.rawData !== undefined ? { rawData: blob.rawData } : {}),
    ...(headings ? { headings } : {}),
  } as PromptBlock;
}

function deserializeSession(parsed: unknown): StoredSession | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  if (rec.format === 2 && rec.session && typeof rec.session === "object" && rec.blobs && typeof rec.blobs === "object") {
    const envelope = parsed as PersistedSessionV2;
    const sess = envelope.session;
    if (typeof sess.id !== "string" || !Array.isArray(sess.turns)) return null;
    const blobs = envelope.blobs;
    const turns: CapturedTurn[] = sess.turns.map(t => ({
      ...t,
      inFlight: false,
      blocks: Array.isArray(t.blocks) ? t.blocks.map(b => hydratePersistedBlock(b, blobs)) : [],
      ...(Array.isArray(t.responseBlocks)
        ? { responseBlocks: t.responseBlocks.map(b => hydratePersistedBlock(b, blobs)) }
        : {}),
    }));
    return { ...sess, turns };
  }
  const legacy = parsed as StoredSession;
  if (typeof legacy.id === "string" && Array.isArray(legacy.turns)) {
    for (const turn of legacy.turns) {
      if (turn.inFlight) turn.inFlight = false;
    }
    return legacy;
  }
  return null;
}

function trimSessionRawBodies(session: StoredSession, keepLatestCount: number): boolean {
  let changed = false;
  const cutoff = Math.max(0, session.turns.length - Math.max(0, keepLatestCount));
  for (let i = 0; i < cutoff; i++) {
    const turn = session.turns[i]!;
    if (turn.rawBodyJson !== undefined || turn.rawBodyTruncated !== undefined) {
      delete turn.rawBodyJson;
      delete turn.rawBodyTruncated;
      retainedTurnBytes.delete(turn);
      retainedSessionBytes.delete(session);
      changed = true;
    }
  }
  return changed;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function normalizeSessionInspectorSettings(
  raw: unknown,
  base: SessionInspectorSettings = DEFAULT_SESSION_INSPECTOR_SETTINGS,
): SessionInspectorSettings {
  const rec = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  return {
    enabled: typeof rec.enabled === "boolean" ? rec.enabled : base.enabled,
    persistToDisk: typeof rec.persistToDisk === "boolean" ? rec.persistToDisk : base.persistToDisk,
    maxSessions: clampInt(rec.maxSessions, base.maxSessions, 5, 500),
    maxTurnsPerSession: clampInt(rec.maxTurnsPerSession, base.maxTurnsPerSession, 10, 1000),
    maxDiskMb: clampInt(rec.maxDiskMb, base.maxDiskMb, 4, 4096),
    redactSecrets: typeof rec.redactSecrets === "boolean" ? rec.redactSecrets : base.redactSecrets,
  };
}

function repairTurnNumbersAndTree(turns: CapturedTurn[]): boolean {
  if (turns.length === 0) return false;
  let numbersChanged = false;
  for (let i = 1; i < turns.length; i++) {
    if (turns[i]!.turnNumber <= turns[i - 1]!.turnNumber) {
      numbersChanged = true;
      break;
    }
  }
  if (numbersChanged) {
    const startNum = turns[0]!.turnNumber > 0 && turns[0]!.turnNumber < 10_000 ? turns[0]!.turnNumber : 1;
    // If the very first turn was already stuck at the old cap (e.g. 281 repeated), renumber cleanly from 1.
    const allStuck = turns.length > 1 && turns[0]!.turnNumber === turns[turns.length - 1]!.turnNumber;
    const base = allStuck ? 1 : startNum;
    for (let i = 0; i < turns.length; i++) {
      turns[i]!.turnNumber = base + i;
    }
  }
  let treeChanged = false;
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    const prior = turns.slice(0, i);
    const { tree, divergence } = placeTurnInTree(prior, turn);
    if (
      turn.tree.parentTurnId !== tree.parentTurnId
      || turn.tree.branchId !== tree.branchId
      || turn.tree.branchDepth !== tree.branchDepth
      || turn.tree.branchReason !== tree.branchReason
      || turn.divergence.status !== divergence.status
      || turn.divergence.reason !== divergence.reason
    ) {
      treeChanged = true;
    }
    turn.tree = tree;
    turn.divergence = divergence;
    const bpIndices = turn.blocks.filter(b => Boolean(b.cacheControl)).map(b => b.index);
    turn.cacheCutoff = computeCacheCutoff({
      blocks: turn.blocks,
      totalEstimatedTokens: turn.totalEstimatedTokens,
      usage: turn.usage,
      automaticCacheControl: turn.cacheCutoff.automaticCacheControl,
      breakpointBlockIndices: bpIndices,
    });
  }
  return numbersChanged || treeChanged;
}

function splitMixedSubagentSessionsOnLoad(): void {
  const moves = new Map<string, Map<string, string[]>>();
  const emptySessionIds: string[] = [];

  for (const session of [...sessions.values()]) {
    // Only split sessions that aren't already dedicated subagent sessions
    if (session.subagentThreadId || session.lineageResolved) continue;
    const subagentGroups = new Map<string, CapturedTurn[]>();
    const parentTurns: CapturedTurn[] = [];
    for (const turn of session.turns) {
      const headers = turn.requestMetadata?._headers as Record<string, string> | undefined;
      const subTid = headers ? inspectorIdentity(new Headers(headers)).child : undefined;
      if (subTid) {
        const list = subagentGroups.get(subTid) ?? [];
        list.push(turn);
        subagentGroups.set(subTid, list);
      } else {
        parentTurns.push(turn);
      }
    }
    if (subagentGroups.size === 0) continue;

    const destinations = new Map<string, string[]>();
    moves.set(session.id, destinations);
    for (const [subTid, subTurns] of subagentGroups) {
      const subId = subagentId(subTid, session.id);
      destinations.set(subId, subTurns.map(turn => turn.id));
      let subSession = sessions.get(subId);
      if (!subSession) {
        protectSavedSnapshot(subId);
        const sorted = [...subTurns].sort((a, b) => a.timestamp - b.timestamp);
        subSession = {
          id: subId,
          parentSessionId: session.id,
          subagentThreadId: subTid,
          title: deriveSessionTitle(sorted, subId),
          ...(session.client ? { client: session.client } : {}),
          startedAt: sorted[0]!.timestamp,
          lastActivityAt: sorted[sorted.length - 1]!.timestamp,
          turns: sorted,
        };
        sessions.set(subId, subSession);
      } else {
        const existingIds = new Set(subSession.turns.map(t => t.id));
        for (const t of subTurns) {
          if (!existingIds.has(t.id)) subSession.turns.push(t);
        }
        subSession.turns.sort((a, b) => a.timestamp - b.timestamp);
        if (!subSession.parentSessionId) subSession.parentSessionId = session.id;
      }
      repairTurnNumbersAndTree(subSession.turns);
      subSession.title = deriveSessionTitle(subSession.turns, subSession.id);
      subSession.startedAt = subSession.turns[0]?.timestamp ?? subSession.startedAt;
      subSession.lastActivityAt = subSession.turns[subSession.turns.length - 1]?.timestamp ?? subSession.lastActivityAt;
    }

    if (parentTurns.length === 0) {
      emptySessionIds.push(session.id);
    } else {
      session.turns = parentTurns;
      repairTurnNumbersAndTree(session.turns);
      session.title = deriveSessionTitle(session.turns, session.id);
      session.startedAt = session.turns[0]?.timestamp ?? session.startedAt;
      session.lastActivityAt = session.turns[session.turns.length - 1]?.timestamp ?? session.lastActivityAt;
    }
  }

  for (const emptyId of emptySessionIds) sessions.delete(emptyId);
  resetMemoryAccountingCaches();
  const admission = planMemoryAdmission(new Map());
  if (admission.admitted) applyMemoryPlan(admission);
  for (const [source, destinations] of moves) {
    let saved = admission.admitted;
    for (const [id, turnIds] of destinations) {
      const target = sessions.get(id);
      if (!target || admission.memoryAdjusted.has(id) || !persistSession(target)
        || !turnIds.every(turnId => target.turns.some(turn => turn.id === turnId))) saved = false;
    }
    finishSnapshotMove(source, saved, admission.memoryAdjusted);
  }
}

function loadSettingsIfNeeded(): void {
  const currentDir = getConfigDir();
  if (loadedConfigDir === currentDir) return;
  loadedConfigDir = currentDir;
  sessions.clear();
  pendingByRequestId.clear();
  turnSessionIndex.clear();
  memoryDivergedDiskSessions.clear();
  resetMemoryAccountingCaches();
  sessionsLoaded = false;
  cachedSettings = { ...DEFAULT_SESSION_INSPECTOR_SETTINGS };

  try {
    const sPath = settingsPath();
    if (existsSync(sPath)) {
      const parsed = JSON.parse(readFileSync(sPath, "utf8")) as unknown;
      cachedSettings = normalizeSessionInspectorSettings(parsed, DEFAULT_SESSION_INSPECTOR_SETTINGS);
    }
  } catch {
    cachedSettings = { ...DEFAULT_SESSION_INSPECTOR_SETTINGS };
  }
}

/**
 * Load bounds. Snapshots are local files, but a damaged or hostile one must not turn a restart into
 * a memory spike: only the newest `maxSessions` files are read, a file larger than the disk budget is
 * skipped, and decompression stops at a per-file and a total ceiling.
 */
const LOAD_LIMIT_DEFAULTS = {
  maxDecompressedBytes: MEMORY_LIMIT_DEFAULTS.maxSessionBytes,
  maxTotalDecompressedBytes: MEMORY_LIMIT_DEFAULTS.maxTotalBytes,
};
let loadLimits = { ...LOAD_LIMIT_DEFAULTS };

/** Test seam for the decompression ceilings. */
export function setSessionInspectorLoadLimitsForTests(limits: Partial<typeof LOAD_LIMIT_DEFAULTS> | null): void {
  loadLimits = { ...LOAD_LIMIT_DEFAULTS, ...(limits ?? {}) };
}

/** Loading, disk budgets and Clear must agree on which filenames the store owns. */
function snapshotStem(file: string, suffix = file.endsWith(".json.gz") ? ".json.gz" : ".json"): string | undefined {
  if (!file.endsWith(suffix)) return undefined;
  const stem = file.slice(0, -suffix.length);
  return SAFE_ID_RE.test(stem) ? stem : undefined;
}

/** The newest session files with this suffix, at most `limit`, skipping ones over `maxBytes`. */
function newestSessionFiles(dir: string, entries: readonly string[], suffix: string, limit: number, maxBytes: number): string[] {
  const files: { file: string; mtimeMs: number }[] = [];
  for (const file of entries) {
    if (!snapshotStem(file, suffix)) continue;
    try {
      const metadata = regularSnapshot(join(dir, file));
      if (metadata && metadata.size <= maxBytes) files.push({ file, mtimeMs: metadata.mtimeMs });
    } catch { /* ignore vanished file */ }
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, Math.max(0, limit)).map(entry => entry.file);
}

function loadFromDiskIfNeeded(): void {
  loadSettingsIfNeeded();
  if (sessionsLoaded) return;
  sessionsLoaded = true;
  try {
    const dir = snapshotDirectory(sessionsDir())?.dir;
    if (dir) {
      const entries = readdirSync(dir);
      const maxFileBytes = cachedSettings.maxDiskMb * 1024 * 1024;
      const gzFiles = newestSessionFiles(dir, entries, ".json.gz", cachedSettings.maxSessions, maxFileBytes);
      const legacyFiles = newestSessionFiles(dir, entries, ".json", cachedSettings.maxSessions,
        Math.min(maxFileBytes, loadLimits.maxDecompressedBytes));
      let decompressedBytes = 0;

      for (const file of gzFiles) {
        if (decompressedBytes >= loadLimits.maxTotalDecompressedBytes) break;
        try {
          const rawBytes = readFileSync(join(dir, file));
          const remaining = loadLimits.maxTotalDecompressedBytes - decompressedBytes;
          // zlib throws once the output would pass the ceiling, before allocating the rest.
          const inflated = gunzipSync(rawBytes, { maxOutputLength: Math.min(loadLimits.maxDecompressedBytes, remaining) });
          decompressedBytes += inflated.byteLength;
          const jsonText = inflated.toString("utf8");
          const session = deserializeSession(JSON.parse(jsonText));
          if (session) {
            const repairedThreads = repairSessionThreadContinuations(session.turns);
            const repairedNumbers = repairTurnNumbersAndTree(session.turns);
            if (!canAdmitLoadedSession(session)) {
              memoryDivergedDiskSessions.set(session.id, null);
              continue;
            }
            sessions.set(session.id, session);
            if ((repairedThreads || repairedNumbers) && cachedSettings.persistToDisk) {
              persistSession(session);
            }
          }
        } catch {
          /* ignore corrupt gzip session file */
        }
      }

      for (const file of legacyFiles) {
        if (sessions.size >= cachedSettings.maxSessions) break;
        const legacyPath = join(dir, file);
        try {
          const session = deserializeSession(JSON.parse(readFileSync(legacyPath, "utf8")));
          if (!session) continue;
          if (sessions.has(session.id)) {
            // Already migrated to .json.gz in an earlier run; clean up stale legacy file.
            try { unlinkSync(legacyPath); } catch { /* ignore */ }
            continue;
          }
          // A skipped gzip snapshot takes precedence over a stale legacy copy.
          if (existsSync(sessionGzPath(session.id))) continue;
          trimSessionRawBodies(session, MAX_RAW_BODY_TURNS_PER_SESSION);
          repairSessionThreadContinuations(session.turns);
          repairTurnNumbersAndTree(session.turns);
          if (!canAdmitLoadedSession(session)) {
            memoryDivergedDiskSessions.set(session.id, null);
            continue;
          }
          sessions.set(session.id, session);
          if (cachedSettings.persistToDisk) {
            if (persistSession(session)) {
              try { unlinkSync(legacyPath); } catch { /* ignore */ }
            }
          }
        } catch {
          /* ignore corrupt legacy session file */
        }
      }

      reconcileLoadedCopies(sessions, session => {
        repairMemoryDraft(session);
        session.lastActivityAt = session.turns.reduce((last, t) => Math.max(last, t.completedAt ?? t.timestamp), 0);
      }, rememberLoadedMove);
      splitMixedSubagentSessionsOnLoad();
    }
  } catch {
    /* ignore missing dir */
  }
}

export function isSessionInspectorEnvForced(): boolean {
  return process.env[SESSION_INSPECTOR_ENV] === "1";
}

export function isSessionInspectorEnabled(): boolean {
  loadSettingsIfNeeded();
  return isSessionInspectorEnvForced() || cachedSettings.enabled;
}

export function getSessionInspectorSettings(): SessionInspectorSettings {
  loadSettingsIfNeeded();
  return { ...cachedSettings };
}

function snapshotBytes(path: string): number | undefined {
  try {
    return regularSnapshot(path)?.size;
  } catch {
    return undefined;
  }
}

function measureSessionDiskBytes(sessionId: string): number {
  return (snapshotBytes(sessionGzPath(sessionId)) ?? 0) + (snapshotBytes(legacySessionJsonPath(sessionId)) ?? 0);
}

function measureStorage(): { storageBytes: number; hasStoredSnapshots: boolean } {
  const usage = { storageBytes: 0, hasStoredSnapshots: false };
  try {
    const dir = snapshotDirectory(sessionsDir())?.dir;
    if (!dir) return usage;
    for (const file of readdirSync(dir)) {
      if (!snapshotStem(file)) continue;
      const bytes = snapshotBytes(join(dir, file));
      if (bytes === undefined) continue;
      usage.hasStoredSnapshots = true;
      usage.storageBytes += bytes;
    }
  } catch { /* ignore */ }
  return usage;
}

export function getSessionInspectorSettingsState(): SessionInspectorSettingsState {
  loadFromDiskIfNeeded();
  const now = Date.now();
  let activeSessionCount = 0;
  for (const s of sessions.values()) {
    if (isSessionActive(s, now)) activeSessionCount++;
  }
  return {
    settings: { ...cachedSettings },
    effectiveEnabled: isSessionInspectorEnabled(),
    envForced: isSessionInspectorEnvForced(),
    sessionCount: sessions.size,
    activeSessionCount,
    ...measureStorage(),
  };
}

export function updateSessionInspectorSettings(patch: Partial<SessionInspectorSettings>): SessionInspectorSettingsState {
  loadFromDiskIfNeeded();
  const previous = cachedSettings;
  cachedSettings = normalizeSessionInspectorSettings(patch, cachedSettings);
  if (!cachedSettings.enabled && !isSessionInspectorEnvForced()) {
    for (const { sessionId, turnId } of pendingByRequestId.values()) {
      const turn = sessions.get(sessionId)?.turns.find(t => t.id === turnId);
      if (turn) turn.inFlight = false;
    }
    pendingByRequestId.clear();
  }
  try {
    ensureDirs();
    atomicWriteJson(settingsPath(), cachedSettings);
  } catch {
    /* best-effort persistence */
  }
  enforceMemoryRetention();
  const removed = patch.maxSessions !== undefined && cachedSettings.maxSessions <= previous.maxSessions
    ? trimSavedSessionCount() : undefined;
  if (cachedSettings.maxTurnsPerSession < previous.maxTurnsPerSession) {
    const budget = { remaining: loadLimits.maxTotalDecompressedBytes };
    for (const id of memoryDivergedDiskSessions.keys()) {
      if (budget.remaining <= 0) break;
      editSavedTurns(id, budget);
    }
  }
  enforceRetention(removed);
  return getSessionInspectorSettingsState();
}

// An explicit count reduction applies to the disk's own ordering, including unloaded files.
function trimSavedSessionCount(onCreation = false): Set<string> | undefined {
  // Without directory-bound bulk removal, keep the normal loaded-session eviction path.
  if (!supportsSnapshotRemoval()) return;
  const removed = new Set<string>();
  try {
    const storage = snapshotDirectory(sessionsDir());
    if (!storage) return removed;
    storage.clear((names, remove) => {
      const files = new Map<string, { time: number; names: string[] }>();
      for (const name of names) {
        const stem = snapshotStem(name);
        if (!stem) continue;
        const stat = regularSnapshot(join(storage.dir, name));
        if (!stat) continue;
        const entry = files.get(stem) ?? { time: 0, names: [] };
        entry.time = Math.max(entry.time, stat.mtimeMs);
        entry.names.push(name);
        files.set(stem, entry);
      }
      // A partial live view cannot replace its saved source. Prefer that file
      // on automatic admission. Explicit settings always use the disk's order.
      const protect = new Set<string>();
      if (onCreation) for (const id of memoryDivergedDiskSessions.keys()) {
        if (sessions.has(id)) protect.add(safeSessionStem(id));
      }
      const oldest = [...files].sort(([a, x], [b, y]) =>
        Number(protect.has(b)) - Number(protect.has(a)) || y.time - x.time)
        .slice(cachedSettings.maxSessions).map(([, entry]) => entry);
      for (const entry of oldest) for (const name of entry.names) {
        try {
          remove(name);
          removed.add(snapshotStem(name)!);
        } catch { /* Continue with independent files. Resubmitting the limit retries survivors. */ }
      }
      return true;
    });
    for (const id of memoryDivergedDiskSessions.keys()) {
      if (!existsSync(sessionGzPath(id)) && !existsSync(legacySessionJsonPath(id))) memoryDivergedDiskSessions.delete(id);
    }
  } catch { /* Leave surviving files protected. */ }
  return removed;
}

type ReadBudget = { remaining: number };
function readSavedPayload(path: string, id: string, budget: ReadBudget): unknown {
  const file = regularSnapshot(path);
  const limit = Math.min(loadLimits.maxDecompressedBytes, budget.remaining);
  if (!file || limit <= 0 || file.size > Math.min(limit, cachedSettings.maxDiskMb * 1024 * 1024)) return;
  budget.remaining -= limit;
  const bytes = readFileSync(path);
  const json = path.endsWith(".gz") ? gunzipSync(bytes, { maxOutputLength: limit }) : bytes;
  budget.remaining += limit - json.byteLength;
  // Identity checks for DELETE never need to expand deduplicated blocks.
  const payload = JSON.parse(json.toString("utf8"));
  const saved = payload?.format === 2 ? payload.session : payload;
  return saved?.id === id && Array.isArray(saved.turns) ? payload : undefined;
}

// Pending cleanup lives only as long as the destination turn. Object spreads carry it,
// JSON serialization does not. Never retire a different incarnation of the same request.
const movedFrom = Symbol("movedFrom");
type Move = Pick<CapturedTurn, "id" | "timestamp" | "payloadSource"> & {
  source: string; token?: symbol; recovered?: string;
};
type MovingTurn = CapturedTurn & { [movedFrom]?: Move[] };

function rememberLoadedMove(source: string, old: CapturedTurn, destination: MovingTurn, tag: string): boolean {
  // Only two matching loaded sessions qualify. A receipt alone never authorizes a disk edit.
  const moves = destination[movedFrom] ??= [];
  if (moves.length >= MAX_SNAPSHOT_SOURCES) return false;
  moves.push({ source, id: old.id, timestamp: old.timestamp, payloadSource: old.payloadSource, recovered: tag });
  return true;
}

function returningSourceCovered(id: string): boolean {
  try {
    const budget = { remaining: loadLimits.maxTotalDecompressedBytes };
    const live = sessions.get(id)?.turns ?? [];
    for (const path of [sessionGzPath(id), legacySessionJsonPath(id)]) {
      if (!existsSync(path)) continue;
      const saved = deserializeSession(readSavedPayload(path, id, budget));
      if (!saved || !savedTurnsCovered(saved.turns, live, id)) return false;
    }
    return true;
  } catch { return false; }
}

function releaseMove(move: Move, complete: boolean): void {
  const guard = memoryDivergedDiskSessions.get(move.source);
  if (!guard || guard.token !== move.token || --guard.count > 0) return;
  if (complete) memoryDivergedDiskSessions.delete(move.source);
  else memoryDivergedDiskSessions.set(move.source, null);
}

function editSavedTurns(id: string, budget: ReadBudget, move?: Move): boolean {
  try {
    if (!snapshotDirectory(sessionsDir())) return false;
    let reconciled = true;
    for (const path of [sessionGzPath(id), legacySessionJsonPath(id)]) {
      if (!existsSync(path)) continue;
      const saved = deserializeSession(readSavedPayload(path, id, budget));
      if (!saved || saved.id !== id) return false;
      // On recovery only the exact old incarnation qualifies. Preserve all disk siblings.
      const result = move && !move.recovered && retireSavedTurn(saved.turns, sessions.get(id)?.turns ?? [], move);
      const combined = move?.recovered
        ? saved.turns.filter(t => t.id !== move.id || fingerprint(id, t) !== move.recovered)
        : result ? result.turns : saved.turns;
      const turns = combined.slice(-cachedSettings.maxTurnsPerSession);
      if (result && !result.complete && !savedTurnsCovered(turns, sessions.get(id)?.turns ?? [], id)) {
        reconciled = false;
      }
      if ((!result || !result.changed) && turns.length === saved.turns.length) continue;
      if (!turns.length) {
        if (!deleteSavedSession(id, path)) return false;
        continue;
      }
      // Operate on the independent snapshot without touching live pending/index entries.
      saved.turns = turns;
      const limit = LOAD_LIMIT_DEFAULTS.maxDecompressedBytes;
      if (retainedSessionSize(saved, limit) > limit) return false;
      repairMemoryDraft(saved);
      saved.lastActivityAt = turns.reduce((last, t) => Math.max(last, t.completedAt ?? t.timestamp), 0);
      ensureDirs();
      if (path.endsWith(".gz")) {
        atomicWriteGzipJson(path, Bun.gzipSync(Buffer.from(JSON.stringify(serializeSessionV2(saved)))));
      } else atomicWriteJson(path, saved);
    }
    if (move) releaseMove(move, reconciled);
    return true;
  } catch { return false; }
}

let beforeRetentionUnlink: ((path: string) => void) | undefined;

export function setSessionInspectorRetentionHookForTests(hook?: (path: string) => void): void {
  beforeRetentionUnlink = hook;
}

function removeSessionDiskFile(sessionId: string): void {
  let removed = true;
  for (const file of [sessionGzPath(sessionId), legacySessionJsonPath(sessionId)]) {
    try {
      if (existsSync(file)) {
        beforeRetentionUnlink?.(file);
        unlinkSync(file);
      }
      if (existsSync(file)) removed = false;
    } catch { removed = false; }
  }
  if (removed) memoryDivergedDiskSessions.delete(sessionId);
}

/** A new in-memory view may have a saved counterpart outside the bounded load window. */
function protectSavedSnapshot(id: string): void {
  if (existsSync(sessionGzPath(id)) || existsSync(legacySessionJsonPath(id))) memoryDivergedDiskSessions.set(id, null);
}

function finishSnapshotMove(sourceId: string, saved: boolean, adjusted: ReadonlySet<string>): void {
  if (!saved || adjusted.has(sourceId)) {
    if (!memoryDivergedDiskSessions.has(sourceId) || adjusted.has(sourceId)) protectSavedSnapshot(sourceId);
    return;
  }
  if (memoryDivergedDiskSessions.has(sourceId)) return;
  const source = sessions.get(sourceId);
  if (source) persistSession(source);
  else removeSessionDiskFile(sourceId);
}

function persistSession(session: StoredSession): boolean {
  if (!cachedSettings.persistToDisk || memoryDivergedDiskSessions.has(session.id)) return false;
  try {
    ensureDirs();
    const gzPath = sessionGzPath(session.id);
    const recheck = session[recheckCount] || (memoryDivergedDiskSessions.size > 0
      && !existsSync(gzPath) && !existsSync(legacySessionJsonPath(session.id)));
    const maxBytes = cachedSettings.maxDiskMb * 1024 * 1024;
    // A single large capture must not evict every other session, nor can the
    // last remaining session be allowed to exceed the budget on its own.
    for (;;) {
      const compressed = Bun.gzipSync(Buffer.from(JSON.stringify(serializeSessionV2(session)), "utf8"));
      if (compressed.byteLength <= maxBytes) {
        atomicWriteGzipJson(gzPath, compressed);
        break;
      }
      if (trimSessionRawBodies(session, 0)) continue;
      if (session.turns.length <= 1) {
        removeSessionDiskFile(session.id);
        return false; // The newest turn remains available in memory.
      }
      trimTurns(session, Math.ceil(session.turns.length / 2));
    }
    const legacyPath = legacySessionJsonPath(session.id);
    if (existsSync(legacyPath)) {
      try { unlinkSync(legacyPath); } catch { /* ignore */ }
    }
    if (recheck) {
      const dropped = trimSavedSessionCount(true);
      if (dropped?.has(safeSessionStem(session.id))) return false;
      if (dropped) {
        delete session[recheckCount];
        markRemovedSnapshots(dropped);
      }
    }
    const budget = { remaining: loadLimits.maxTotalDecompressedBytes };
    for (const turn of session.turns as MovingTurn[]) {
      if (!turn[movedFrom]) continue;
      const pending = turn[movedFrom].filter(move => !editSavedTurns(move.source, budget, move));
      if (pending.length) turn[movedFrom] = pending;
      else delete turn[movedFrom];
    }
  } catch {
    /* persistence must never break request path */
    return false;
  }
  return true;
}

function forgetTurn(turn: CapturedTurn): void {
  pendingByRequestId.delete(turn.id);
  turnSessionIndex.delete(turn.id);
}

function discardSession(session: StoredSession, removeDisk = true): void {
  for (const turn of session.turns) forgetTurn(turn);
  sessions.delete(session.id);
  if (removeDisk) removeSessionDiskFile(session.id);
}

function trimTurns(session: StoredSession, keep: number): void {
  const dropped = session.turns.splice(0, session.turns.length - keep);
  retainedSessionBytes.delete(session);
  const removed = new Set(dropped.map(t => t.id));
  for (const turn of dropped) forgetTurn(turn);
  for (const turn of session.turns) {
    if (turn.tree.parentTurnId && removed.has(turn.tree.parentTurnId)) {
      const root = placeTurnInTree([], turn);
      turn.tree = root.tree;
      turn.divergence = root.divergence;
      retainedTurnBytes.delete(turn);
    }
  }
}

function dropTurn(session: StoredSession, turn: CapturedTurn): boolean {
  const index = session.turns.indexOf(turn);
  if (index < 0) return false;
  session.turns.splice(index, 1);
  invalidateSessionSize(session);
  return true;
}

interface MemoryAdmissionPlan {
  admitted: boolean;
  drafts: Map<string, StoredSession>;
  evicted: Set<string>;
  memoryAdjusted: Set<string>;
}

function indexSessionTurns(session: StoredSession): void {
  for (const turn of session.turns) {
    turnSessionIndex.set(turn.id, session.id);
    if (turn.inFlight) pendingByRequestId.set(turn.id, {
      requestId: turn.id, sessionId: session.id, turnId: turn.id,
    });
  }
  while (pendingByRequestId.size > 1024) pendingByRequestId.delete(pendingByRequestId.keys().next().value!);
  while (turnSessionIndex.size > 1024) turnSessionIndex.delete(turnSessionIndex.keys().next().value!);
}

function repairMemoryDraft(session: StoredSession): void {
  repairTurnNumbersAndTree(session.turns);
  session.title = deriveSessionTitle(session.turns, session.id);
  session.startedAt = session.turns[0]?.timestamp ?? session.startedAt;
  for (const turn of session.turns) retainedTurnBytes.delete(turn);
  retainedSessionBytes.delete(session);
}

function memoryVictims(session: StoredSession, protectedIds: ReadonlySet<string>): CapturedTurn[] {
  return session.turns.filter(turn => !protectedIds.has(turn.id)).sort((a, b) => {
    if (a.inFlight !== b.inFlight) return a.inFlight ? 1 : -1;
    return a.timestamp - b.timestamp;
  });
}

function planMemoryAdmission(
  initialDrafts: ReadonlyMap<string, StoredSession>,
  protectedIds: ReadonlySet<string> = new Set(),
): MemoryAdmissionPlan {
  const drafts = new Map(initialDrafts);
  const virtual = new Map(sessions);
  const evicted = new Set<string>();
  const memoryAdjusted = new Set<string>();
  const dirty = new Set<string>();
  for (const [id, draft] of drafts) {
    retainedSessionBytes.delete(draft);
    if (draft.turns.length === 0) {
      virtual.delete(id);
      evicted.add(id);
    } else {
      virtual.set(id, draft);
    }
  }

  const mutableDraft = (id: string): StoredSession | undefined => {
    const current = virtual.get(id);
    if (!current) return undefined;
    const existing = drafts.get(id);
    if (existing) return existing;
    const draft = cloneSessionForMutation(current);
    drafts.set(id, draft);
    virtual.set(id, draft);
    return draft;
  };
  const markChanged = (session: StoredSession, needsRepair: boolean): void => {
    retainedSessionBytes.delete(session);
    memoryAdjusted.add(session.id);
    if (needsRepair) dirty.add(session.id);
  };
  const stripRaw = (session: StoredSession, turn: CapturedTurn): boolean => {
    if (turn.rawBodyJson === undefined && turn.rawBodyTruncated === undefined) return false;
    delete turn.rawBodyJson;
    delete turn.rawBodyTruncated;
    retainedTurnBytes.delete(turn);
    markChanged(session, false);
    return true;
  };
  const removeTurn = (session: StoredSession, turn: CapturedTurn): boolean => {
    if (!dropTurn(session, turn)) return false;
    markChanged(session, true);
    if (session.turns.length === 0) {
      virtual.delete(session.id);
      evicted.add(session.id);
    }
    return true;
  };
  const fitSession = (id: string): boolean => {
    let session = virtual.get(id);
    if (!session) return true;
    for (const turn of [...session.turns]) {
      if (retainedTurnSize(turn, memoryLimits.maxTurnBytes) <= memoryLimits.maxTurnBytes) continue;
      if (turn.inFlight || protectedIds.has(turn.id)) return false;
      session = mutableDraft(id)!;
      const draftTurn = session.turns.find(candidate => candidate.id === turn.id);
      if (draftTurn) removeTurn(session, draftTurn);
      if (!virtual.has(id)) return true;
    }
    while (retainedSessionSize(virtual.get(id)!, memoryLimits.maxSessionBytes) > memoryLimits.maxSessionBytes) {
      session = mutableDraft(id)!;
      const victims = memoryVictims(session, protectedIds);
      const raw = victims.find(turn => turn.rawBodyJson !== undefined || turn.rawBodyTruncated !== undefined);
      if (raw && stripRaw(session, raw)) continue;
      const victim = victims.find(turn => !turn.inFlight);
      if (!victim) return false;
      removeTurn(session, victim);
      if (!virtual.has(id)) return true;
    }
    return true;
  };
  const storeSize = (): number => {
    let total = 32 + virtual.size * 8;
    if (total > memoryLimits.maxTotalBytes) return memoryLimits.maxTotalBytes + 1;
    for (const session of virtual.values()) {
      total += retainedSessionSize(session, memoryLimits.maxTotalBytes - total);
      if (total > memoryLimits.maxTotalBytes) return memoryLimits.maxTotalBytes + 1;
    }
    return total;
  };
  const repairDirty = (): void => {
    for (const id of dirty) {
      const session = virtual.get(id);
      if (session) repairMemoryDraft(session);
    }
    dirty.clear();
  };
  const settleSessionLimits = (): boolean => {
    for (let pass = 0; pass < 3; pass++) {
      repairDirty();
      for (const id of [...virtual.keys()]) {
        if (!fitSession(id)) return false;
      }
      if (dirty.size === 0) return true;
    }
    repairDirty();
    return [...virtual.values()].every(session =>
      retainedSessionSize(session, memoryLimits.maxSessionBytes) <= memoryLimits.maxSessionBytes);
  };

  if (!settleSessionLimits()) return { admitted: false, drafts, evicted, memoryAdjusted };

  while (storeSize() > memoryLimits.maxTotalBytes) {
    const ordered = [...virtual.values()].sort((a, b) => a.lastActivityAt - b.lastActivityAt);
    let changed = false;
    const rawCandidate = ordered.flatMap(session => memoryVictims(session, protectedIds)
      .filter(turn => turn.rawBodyJson !== undefined || turn.rawBodyTruncated !== undefined)
      .map(turn => ({ session, turn })))
      .sort((a, b) => a.turn.inFlight === b.turn.inFlight
        ? a.turn.timestamp - b.turn.timestamp : a.turn.inFlight ? 1 : -1)[0];
    if (rawCandidate) {
      const draft = mutableDraft(rawCandidate.session.id)!;
      const draftTurn = draft.turns.find(turn => turn.id === rawCandidate.turn.id);
      if (draftTurn && stripRaw(draft, draftTurn)) changed = true;
    }
    if (!changed) {
      for (const current of ordered) {
        const completed = memoryVictims(current, protectedIds).find(turn => !turn.inFlight);
        if (!completed) continue;
        const draft = mutableDraft(current.id)!;
        const draftTurn = draft.turns.find(turn => turn.id === completed.id);
        if (draftTurn && removeTurn(draft, draftTurn)) changed = true;
        break;
      }
    }
    // With only protected or in-flight turns left, decline the new diagnostic atomically.
    if (!changed) return { admitted: false, drafts, evicted, memoryAdjusted };
    if (!settleSessionLimits()) return { admitted: false, drafts, evicted, memoryAdjusted };
  }
  return { admitted: true, drafts, evicted, memoryAdjusted };
}

function applyMemoryPlan(plan: MemoryAdmissionPlan): void {
  for (const id of plan.memoryAdjusted) {
    protectSavedSnapshot(id);
  }
  const affected = new Set([...plan.evicted, ...plan.drafts.keys()]);
  for (const id of affected) {
    const session = sessions.get(id);
    if (session) for (const turn of session.turns) forgetTurn(turn);
  }
  for (const id of plan.evicted) {
    sessions.delete(id);
  }
  for (const [id, draft] of plan.drafts) {
    if (!plan.evicted.has(id) && draft.turns.length > 0) {
      sessions.set(id, draft);
      indexSessionTurns(draft);
    }
  }
}

function canAdmitLoadedSession(session: StoredSession): boolean {
  if (session.turns.length === 0) return false;
  for (const turn of session.turns) {
    const hadRaw = turn.rawBodyJson !== undefined || turn.rawBodyTruncated !== undefined;
    if (!fitCapturedTurn(turn)) return false;
    if (hadRaw && turn.rawBodyJson === undefined && turn.rawBodyTruncated === undefined) {
      memoryDivergedDiskSessions.set(session.id, null);
    }
  }
  const size = retainedSessionSize(session, memoryLimits.maxSessionBytes);
  const replacing = sessions.get(session.id);
  const replacedBytes = replacing ? retainedSessionSize(replacing) : 0;
  return size <= memoryLimits.maxSessionBytes
    && retainedStoreBytes() - replacedBytes + size + (replacing ? 0 : 8) <= memoryLimits.maxTotalBytes;
}

function enforceMemoryRetention(): void {
  const plan = planMemoryAdmission(new Map());
  if (plan.admitted) applyMemoryPlan(plan);
}

function markRemovedSnapshots(removed: ReadonlySet<string>): void {
  for (const session of sessions.values()) if (removed.has(safeSessionStem(session.id))) session[recheckCount] = true;
}

function enforceRetention(removed?: ReadonlySet<string>): void {
  if (removed?.size) markRemovedSnapshots(removed);
  const skipped = (id: string) => removed?.has(safeSessionStem(id)) || memoryDivergedDiskSessions.has(id);
  const ordered = [...sessions.values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  // Tier 1: enforce maxTurnsPerSession and keep rawBodyJson only on the latest few turns.
  for (const session of ordered) {
    let dirty = false;
    if (session.turns.length > cachedSettings.maxTurnsPerSession) {
      trimTurns(session, cachedSettings.maxTurnsPerSession);
      dirty = true;
    }
    if (trimSessionRawBodies(session, MAX_RAW_BODY_TURNS_PER_SESSION)) {
      dirty = true;
    }
    if (dirty && !skipped(session.id)) persistSession(session);
  }

  // Tier 2: enforce maxSessions (preferring to evict non-inFlight oldest sessions first).
  while (ordered.length > cachedSettings.maxSessions) {
    let evictIdx = ordered.length - 1;
    while (evictIdx > 0 && ordered[evictIdx]!.turns.some(t => t.inFlight)) {
      evictIdx--;
    }
    const [evicted] = ordered.splice(evictIdx, 1);
    if (!evicted) break;
    discardSession(evicted, !removed && !memoryDivergedDiskSessions.has(evicted.id));
  }

  // Tier 3: enforce maxDiskMb progressively — compact rawBodyJson and trim oversized sessions
  // before ever deleting whole sessions.
  if (cachedSettings.persistToDisk) {
    const maxBytes = cachedSettings.maxDiskMb * 1024 * 1024;
    let totalBytes = measureStorage().storageBytes;

    // 3a: strip remaining rawBodyJson from oldest sessions first and re-persist.
    if (totalBytes > maxBytes) {
      for (let i = ordered.length - 1; i >= 0 && totalBytes > maxBytes; i--) {
        const session = ordered[i]!;
        const before = measureSessionDiskBytes(session.id);
        if (skipped(session.id)) continue;
        // Recheck a file written under a larger previous limit even without raw bodies.
        if (!trimSessionRawBodies(session, 0) && before <= maxBytes) continue;
        persistSession(session);
        const after = measureSessionDiskBytes(session.id);
        totalBytes = Math.max(0, totalBytes - Math.max(0, before - after));
      }
    }

    // 3b: trim oldest turns on oversized sessions (> 20 turns) before deleting whole sessions.
    if (totalBytes > maxBytes) {
      for (let i = ordered.length - 1; i >= 0 && totalBytes > maxBytes; i--) {
        const session = ordered[i]!;
        if (skipped(session.id)) continue;
        if (session.turns.length <= DISK_PRESSURE_MIN_TURNS_PER_SESSION) continue;
        const keep = Math.max(DISK_PRESSURE_MIN_TURNS_PER_SESSION, Math.floor(session.turns.length / 2));
        trimTurns(session, keep);
        const before = measureSessionDiskBytes(session.id);
        persistSession(session);
        const after = measureSessionDiskBytes(session.id);
        totalBytes = Math.max(0, totalBytes - Math.max(0, before - after));
      }
    }

    // 3c: memory-only views cannot compact their intact snapshots, but explicit disk pressure may
    // remove those files without discarding the newer in-memory view.
    if (totalBytes > maxBytes) {
      const protectedSnapshots = [...memoryDivergedDiskSessions.keys()].map(id => {
        let mtimeMs = 0;
        try {
          mtimeMs = regularSnapshot(sessionGzPath(id))?.mtimeMs ?? 0;
        } catch { /* missing snapshot */ }
        return { id, mtimeMs };
      }).sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const snapshot of protectedSnapshots) {
        if (totalBytes <= maxBytes) break;
        const size = measureSessionDiskBytes(snapshot.id);
        removeSessionDiskFile(snapshot.id);
        totalBytes = Math.max(0, totalBytes - size + measureSessionDiskBytes(snapshot.id));
      }
    }

    // 3d: last resort — evict oldest non-inFlight sessions until within maxDiskMb.
    while (totalBytes > maxBytes && ordered.length > 1) {
      let evictIdx = ordered.length - 1;
      while (evictIdx > 0 && ordered[evictIdx]!.turns.some(t => t.inFlight)) {
        evictIdx--;
      }
      const [evicted] = ordered.splice(evictIdx, 1);
      if (!evicted) break;
      // A failed removal cannot free space by dropping its newer in-memory view.
      if (skipped(evicted.id)) continue;
      const size = measureSessionDiskBytes(evicted.id);
      discardSession(evicted);
      totalBytes = Math.max(0, totalBytes - size + measureSessionDiskBytes(evicted.id));
    }
  }
}

function deriveSessionTitle(turns: readonly CapturedTurn[], sessionId: string): string {
  for (const turn of turns) {
    const firstUser = turn.blocks.find(b => b.kind === "user" && b.text && b.text.trim().length > 0);
    if (firstUser?.preview) return firstUser.preview.slice(0, 96);
  }
  const latest = turns[turns.length - 1];
  if (latest) return `${latest.model} · ${sessionId.slice(0, 8)}`;
  return `Session ${sessionId.slice(0, 8)}`;
}

function isSessionActive(session: StoredSession, now: number): boolean {
  if (session.turns.some(t => t.inFlight)) return true;
  return now - session.lastActivityAt <= ACTIVE_WINDOW_MS;
}

function summarizeTurn(turn: CapturedTurn): CapturedTurnSummary {
  const cachedTokens = turn.usage?.cacheReadInputTokens ?? turn.usage?.cachedInputTokens;
  const lastUser = [...turn.blocks].reverse().find(b => b.kind === "user" && b.preview);
  const respBlocks = turn.responseBlocks ?? [];
  const respToolCount = respBlocks.filter(b => b.kind === "tool-call").length;
  const respAssistant = respBlocks.find(b => b.kind === "assistant" && b.preview);
  const respFallback = respBlocks.find(b => b.preview);
  const responsePreview = respAssistant?.preview ?? respFallback?.preview;
  return {
    id: turn.id,
    turnNumber: turn.turnNumber,
    timestamp: turn.timestamp,
    ...(turn.completedAt !== undefined ? { completedAt: turn.completedAt } : {}),
    inFlight: turn.inFlight,
    ...(turn.status !== undefined ? { status: turn.status } : {}),
    ...(turn.durationMs !== undefined ? { durationMs: turn.durationMs } : {}),
    provider: turn.provider,
    model: turn.model,
    wireFormat: turn.wireFormat,
    blockCount: turn.blocks.length,
    totalEstimatedTokens: turn.totalEstimatedTokens,
    ...(turn.usage?.inputTokens !== undefined ? { inputTokens: turn.usage.inputTokens } : {}),
    ...(turn.usage?.outputTokens !== undefined ? { outputTokens: turn.usage.outputTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(turn.usage?.cacheCreationInputTokens !== undefined ? { cacheWriteTokens: turn.usage.cacheCreationInputTokens } : {}),
    ...(turn.cacheCutoff.hitRate !== undefined ? { cacheHitRate: turn.cacheCutoff.hitRate } : {}),
    breakpointCount: turn.cacheCutoff.breakpointBlockIndices.length,
    automaticCache: turn.cacheCutoff.automaticCacheControl !== undefined,
    divergence: turn.divergence,
    tree: turn.tree,
    ...(lastUser?.preview ? { lastUserPreview: lastUser.preview } : {}),
    ...(responsePreview ? { responsePreview } : {}),
    ...(respToolCount > 0 ? { responseToolCount: respToolCount } : {}),
    ...(turn.continuation ? {
      isDeltaContinuation: true,
      inheritedBlockCount: turn.continuation.inheritedBlockCount,
      deltaBlockCount: turn.continuation.deltaBlockCount,
    } : {}),
  };
}

function summarizeSession(session: StoredSession, now = Date.now()): SessionSummary {
  const providers = new Set<string>();
  const models = new Set<string>();
  const wireFormats = new Set<WireFormat>();
  const branches = new Set<string>();
  let inFlightCount = 0;
  let cacheBreakCount = 0;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheWriteTokens = 0;
  let cacheRateInputDenom = 0;
  let latestInputTokens: number | undefined;

  for (const turn of session.turns) {
    if (turn.provider) providers.add(turn.provider);
    if (turn.model) models.add(turn.model);
    wireFormats.add(turn.wireFormat);
    branches.add(turn.tree.branchId);
    if (turn.inFlight) inFlightCount++;
    if (turn.divergence.status === "diverged") cacheBreakCount++;
    const inp = turn.usage?.inputTokens;
    const cached = turn.usage?.cacheReadInputTokens ?? turn.usage?.cachedInputTokens;
    const write = turn.usage?.cacheCreationInputTokens;
    if (typeof inp === "number" && inp > 0) {
      totalInputTokens += inp;
      latestInputTokens = inp;
      if (typeof cached === "number" && cached >= 0) {
        totalCacheReadTokens += cached;
        cacheRateInputDenom += inp;
      }
    } else if (typeof cached === "number" && cached > 0) {
      totalCacheReadTokens += cached;
    }
    if (typeof write === "number" && write > 0) totalCacheWriteTokens += write;
  }

  return {
    id: session.id,
    title: session.title,
    ...(session.client ? { client: session.client } : {}),
    providers: [...providers],
    models: [...models],
    wireFormats: [...wireFormats],
    startedAt: session.startedAt,
    lastActivityAt: session.lastActivityAt,
    active: isSessionActive(session, now),
    inFlightCount,
    turnCount: session.turns.length,
    branchCount: Math.max(1, branches.size),
    cacheBreakCount,
    ...(latestInputTokens !== undefined ? { latestInputTokens } : {}),
    totalInputTokens,
    totalCacheReadTokens,
    totalCacheWriteTokens,
    ...(cacheRateInputDenom > 0 ? { avgCacheHitRate: Math.min(1, totalCacheReadTokens / cacheRateInputDenom) } : {}),
    ...(session.conversationId ? { conversationId: session.conversationId } : {}),
    ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
    ...(session.subagentThreadId ? { subagentThreadId: session.subagentThreadId, isSubagent: true } : {}),
  };
}

function sanitizeEndpointPath(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return undefined;
  }
}

function serializeBoundedRawBody(rawBody: unknown, redact: boolean): { json?: string; truncated?: boolean } {
  try {
    const text = JSON.stringify(rawBody, (key, value: unknown) => {
      if (redact && SENSITIVE_KEY_PATTERN.test(key)) return REDACTED_SECRET;
      if (typeof value !== "string") return value;
      if (value.length > 512 && (value.startsWith("data:") || ["data", "encrypted_content", "signature"].includes(key))) {
        return "[" + (key || "media") + ": " + value.length + " chars]";
      }
      return redact ? redactSecretString(value) : value;
    }, 2);
    if (!text) return {};
    if (text.length > MAX_RAW_BODY_JSON_CHARS) {
      return {
        json: `${text.slice(0, MAX_RAW_BODY_JSON_CHARS)}\n… [truncated ${text.length - MAX_RAW_BODY_JSON_CHARS} chars]`,
        truncated: true,
      };
    }
    return { json: text };
  } catch {
    return {};
  }
}

export interface CaptureTurnInput {
  requestId: string;
  conversationId?: string;
  provider: string;
  model: string;
  client?: string;
  inboundProtocol?: string;
  wireFormatHint?: string;
  payloadSource: "outbound" | "inbound-fallback";
  endpointUrl?: string;
  headers?: HeadersInit;
  ingress?: InspectorIdentity;
  replayedResponseId?: string;
  body: unknown;
}

/**
 * Record an inbound or outbound prompt payload for a request.
 * Outbound captures overwrite an earlier inbound-fallback capture for the same requestId
 * so the inspector always shows the exact wire payload delivered to the model.
 */
export function captureSessionTurn(input: CaptureTurnInput): void {
  if (!isSessionInspectorEnabled() || isBodyNonPersistable(input.body)) return;
  try {
    loadFromDiskIfNeeded();
    if (expandedRetainedBytes(input.body, memoryLimits.maxTurnBytes) > memoryLimits.maxTurnBytes) return;
    const now = Date.now();
    let parsedObj: unknown = input.body;
    if (typeof input.body === "string") {
      try { parsedObj = JSON.parse(input.body); } catch { parsedObj = { raw: input.body }; }
    }
    if (expandedRetainedBytes(parsedObj, memoryLimits.maxTurnBytes) > memoryLimits.maxTurnBytes) return;
    const parsed = parsePromptPayload(parsedObj, {
      wireFormatHint: input.wireFormatHint,
      modelId: input.model,
      headers: input.headers,
      redactSecrets: cachedSettings.redactSecrets,
    });
    const rawSerialized = serializeBoundedRawBody(parsedObj, cachedSettings.redactSecrets);
    const existingPending = pendingByRequestId.get(input.requestId);

    const previous = existingPending && sessions.get(existingPending.sessionId);
    const oldIndex = previous?.turns.findIndex(t => t.id === input.requestId) ?? -1;
    const old = previous?.turns[oldIndex];
    if (old?.payloadSource === "outbound" && input.payloadSource === "inbound-fallback") return;

    const identity = input.ingress ?? inspectorIdentity(new Headers(input.headers));
    const conversation = input.conversationId === identity.promotedConversationId
      ? undefined : input.conversationId?.trim().slice(0, 64) || undefined;
    const serverConversation = parsed.requestMetadata.conversationDigest;
    const rootId = conversation ?? identity.root
      ?? (typeof serverConversation === "string" ? "conv-" + serverConversation : undefined);
    const context = { ...parsed, provider: input.provider, client: input.client };
    const evidence = linkEvidence(context);
    // Local Responses replay can remove previous_response_id or change protocols.
    // Preserve the causal link without adding history to a complete wire payload.
    const replayId = !parsed.continuationHint ? input.replayedResponseId : undefined;
    if (replayId) evidence.previousResponseId = replayId;
    const agent = resolveAgent(sessions, identity, rootId);
    const sessionId = agent?.id ?? (previous?.subagentThreadId ? previous.id : undefined)
      ?? (identity.ownThread ? rootId : undefined)
      ?? linkedSession(sessions, evidence, now, rootId) ?? rootId
      ?? previous?.id ?? anonymousSessionId(sessions.values(), parsed.blocks, evidence, now);

    let session = sessions.get(sessionId);
    if (!session) {
      if (!memoryDivergedDiskSessions.has(sessionId)) protectSavedSnapshot(sessionId);
      session = {
        id: sessionId,
        ...(agent ?? (rootId ? { conversationId: rootId } : {})),
        lineageResolved: true,
        title: "",
        ...(input.client ? { client: input.client } : {}),
        startedAt: old?.timestamp ?? now,
        lastActivityAt: now,
        turns: [],
      };
    }

    const replacing = previous === session && old !== undefined;
    const prior = replacing ? session.turns.slice(0, oldIndex) : session.turns;
    const replayParentTurnId = replayId ? uniqueParent(prior, evidence)?.id : undefined;
    const reconstructed = replayId ? undefined : resolveTurnContext(context, prior);
    const effective = reconstructed ?? parsed;
    const continuation = reconstructed?.continuation;
    const { tree, divergence } = placeTurnInTree(prior, {
      blocks: effective.blocks, continuation, replayParentTurnId,
      settingsSnapshot: parsed.settingsSnapshot, settingsFingerprint: parsed.settingsFingerprint,
    });
    const turn: CapturedTurn = {
      id: input.requestId,
      turnNumber: replacing ? old.turnNumber : (session.turns.at(-1)?.turnNumber ?? 0) + 1,
      timestamp: old?.timestamp ?? now,
      inFlight: true,
      provider: input.provider,
      model: input.model,
      ...(parsed.wireModel ? { wireModel: parsed.wireModel } : {}),
      ...(input.client ? { client: input.client } : {}),
      ...(input.inboundProtocol ? { inboundProtocol: input.inboundProtocol } : {}),
      wireFormat: parsed.wireFormat,
      payloadSource: input.payloadSource,
      ...(input.endpointUrl ? { endpointPath: sanitizeEndpointPath(input.endpointUrl) } : {}),
      requestMetadata: parsed.requestMetadata,
      settingsSnapshot: parsed.settingsSnapshot,
      settingsFingerprint: parsed.settingsFingerprint,
      blocks: effective.blocks,
      totalEstimatedTokens: effective.totalEstimatedTokens,
      ...(continuation ? { continuation } : {}),
      ...(replayParentTurnId ? { replayParentTurnId } : {}),
      divergence,
      cacheCutoff: computeCacheCutoff({
        blocks: effective.blocks,
        totalEstimatedTokens: effective.totalEstimatedTokens,
        automaticCacheControl: parsed.automaticCacheControl,
        breakpointBlockIndices: effective.breakpointBlockIndices,
      }),
      tree,
      ...(rawSerialized.json ? { rawBodyJson: rawSerialized.json } : {}),
      ...(rawSerialized.truncated ? { rawBodyTruncated: true } : {}),
    };

    const origins = (old as MovingTurn | undefined)?.[movedFrom];
    const pending = origins?.filter(move => move.source !== sessionId);
    if (pending?.length) {
      if (!replacing && pending.length >= MAX_SNAPSHOT_SOURCES) return;
      (turn as MovingTurn)[movedFrom] = pending;
    }
    if (old && previous) markRelocation(turn, old, previous.id, replacing);
    if (!fitCapturedTurn(turn)) return;
    const logicalDrafts = new Map<string, StoredSession>();
    const targetDraft: StoredSession = sessions.has(sessionId)
      ? cloneSessionForMutation(session) : { ...session, turns: [] };
    if (replacing) {
      const replacementIndex = targetDraft.turns.findIndex(candidate => candidate.id === old.id);
      if (replacementIndex < 0) return;
      targetDraft.turns[replacementIndex] = turn;
      if (replacementIndex + 1 < targetDraft.turns.length) {
        repairTurnNumbersAndTree(targetDraft.turns);
        for (const candidate of targetDraft.turns) retainedTurnBytes.delete(candidate);
      }
    } else {
      targetDraft.turns.push(turn);
    }
    trimSessionRawBodies(targetDraft, MAX_RAW_BODY_TURNS_PER_SESSION);
    targetDraft.lastActivityAt = now;
    if (input.client && !targetDraft.client) targetDraft.client = input.client;
    targetDraft.title = deriveSessionTitle(targetDraft.turns, targetDraft.id);
    retainedSessionBytes.delete(targetDraft);
    logicalDrafts.set(targetDraft.id, targetDraft);

    if (!replacing && old && previous) {
      const sourceDraft = cloneSessionForMutation(previous);
      const sourceOld = sourceDraft.turns.find(candidate => candidate.id === old.id);
      if (!sourceOld || !dropTurn(sourceDraft, sourceOld)) return;
      if (sourceDraft.turns.length > 0) {
        sourceDraft.title = deriveSessionTitle(sourceDraft.turns, sourceDraft.id);
        sourceDraft.startedAt = sourceDraft.turns[0]!.timestamp;
        sourceDraft.lastActivityAt = Math.max(...sourceDraft.turns.map(candidate => candidate.completedAt ?? candidate.timestamp));
        repairMemoryDraft(sourceDraft);
      }
      logicalDrafts.set(sourceDraft.id, sourceDraft);
    }

    const admission = planMemoryAdmission(logicalDrafts, new Set([turn.id]));
    if (!admission.admitted) return;
    const rawLost = !!old && lostRawInput(old, turn);
    if (rawLost && !replacing) return; // Decline the move without disturbing the richer source.
    if (rawLost) admission.memoryAdjusted.add(sessionId);
    applyMemoryPlan(admission);
    for (const move of origins ?? []) {
      if (move.source !== sessionId) continue;
      const guard = memoryDivergedDiskSessions.get(sessionId);
      if (guard && guard.token === move.token) {
        releaseMove(move, guard.count > 1 || returningSourceCovered(sessionId));
      }
    }
    const destination = sessions.get(sessionId);
    const saved = !!destination && !admission.memoryAdjusted.has(sessionId) && persistSession(destination)
      && destination.turns.some(candidate => candidate.id === turn.id);
    if (!replacing && old && previous) {
      const alreadyProtected = memoryDivergedDiskSessions.has(previous.id);
      finishSnapshotMove(previous.id, saved, admission.memoryAdjusted);
      if (memoryDivergedDiskSessions.has(previous.id)) {
        const moved = destination?.turns.find(t => t.id === turn.id) as MovingTurn | undefined;
        if (moved) {
          if (!alreadyProtected && !admission.memoryAdjusted.has(previous.id)) {
            memoryDivergedDiskSessions.set(previous.id, { token: Symbol(), count: 0 });
          }
          const guard = memoryDivergedDiskSessions.get(previous.id);
          if (guard) guard.count++;
          const move: Move = { source: previous.id, id: old.id, timestamp: old.timestamp,
            payloadSource: old.payloadSource, token: guard?.token };
          if (!saved || !editSavedTurns(previous.id, { remaining: loadLimits.maxTotalDecompressedBytes }, move)) {
            moved[movedFrom] = [...(moved[movedFrom] ?? []), move];
          }
        }
      }
    }
    enforceRetention();
  } catch {
    /* capture diagnostics must never affect request handling */
  }
}

export interface FinalizeTurnInput {
  requestId: string;
  conversationId?: string;
  provider?: string;
  model?: string;
  client?: string;
  status: number;
  durationMs: number;
  firstOutputMs?: number;
  usage?: CapturedTurnUsage;
}

/** Finalize an in-flight captured turn with authoritative usage, status, and cache cutoff estimate. */
export function finalizeSessionTurn(input: FinalizeTurnInput): void {
  if (!isSessionInspectorEnabled()) return;
  try {
    const pending = pendingByRequestId.get(input.requestId);
    if (!pending) return;

    const session = sessions.get(pending.sessionId);
    if (!session) return;
    const turnIdx = session.turns.findIndex(t => t.id === pending.turnId);
    if (turnIdx < 0) return;

    const draft = cloneSessionForMutation(session);
    const turn = draft.turns[turnIdx]!;
    const now = Date.now();
    turn.inFlight = false;
    turn.completedAt = now;
    turn.status = input.status;
    turn.durationMs = input.durationMs;
    if (input.firstOutputMs !== undefined) turn.firstOutputMs = input.firstOutputMs;
    if (input.provider && input.provider !== turn.provider) {
      turn.wireProvider = turn.provider;
      turn.provider = input.provider;
    }
    if (input.model) turn.model = input.model;
    if (input.client) {
      turn.client = input.client;
      if (!draft.client) draft.client = input.client;
    }
    if (input.usage) {
      turn.usage = { ...input.usage };
      turn.cacheCutoff = computeCacheCutoff({
        blocks: turn.blocks,
        totalEstimatedTokens: turn.totalEstimatedTokens,
        usage: turn.usage,
        automaticCacheControl: turn.cacheCutoff.automaticCacheControl,
        breakpointBlockIndices: turn.cacheCutoff.breakpointBlockIndices,
      });
    }
    draft.lastActivityAt = now;
    invalidateSessionSize(draft, turn);
    fitCapturedTurn(turn);
    const admission = planMemoryAdmission(new Map([[draft.id, draft]]), new Set([turn.id]));
    if (!admission.admitted) {
      // Completion metadata can exceed the remaining budget. Flipping the existing boolean
      // costs no additional retained bytes and makes the original capture evictable again.
      session.turns[turnIdx]!.inFlight = false;
      pendingByRequestId.delete(input.requestId);
      persistSession(session);
      return;
    }
    if (lostRawInput(session.turns[turnIdx]!, turn)) admission.memoryAdjusted.add(draft.id);
    applyMemoryPlan(admission);
    const committed = sessions.get(draft.id);
    if (committed && !admission.memoryAdjusted.has(draft.id)) persistSession(committed);
    enforceRetention();
  } catch {
    /* capture diagnostics must never affect request handling */
  }
}

export function shouldRedactSessionInspectorSecrets(): boolean {
  loadSettingsIfNeeded();
  return cachedSettings.redactSecrets;
}

/** Attach captured model output blocks (thinking, assistant text, tool calls) and upstream ID to a turn. */
export function attachSessionTurnResponse(
  turnId: string,
  responseBlocks: CapturedTurn["blocks"],
  upstreamResponseId?: string,
): void {
  if (!isSessionInspectorEnabled() || (responseBlocks.length === 0 && !upstreamResponseId)) return;
  try {
    loadFromDiskIfNeeded();
    let sessionId = turnSessionIndex.get(turnId) ?? pendingByRequestId.get(turnId)?.sessionId;
    if (!sessionId) {
      for (const candidate of sessions.values()) {
        if (candidate.turns.some(t => t.id === turnId)) {
          sessionId = candidate.id;
          break;
        }
      }
    }
    if (!sessionId) return;
    const session = sessions.get(sessionId);
    if (!session) return;
    const turnIndex = session.turns.findIndex(t => t.id === turnId);
    const turn = session.turns[turnIndex];
    if (!turn) return;

    const base = { ...turn, ...(upstreamResponseId ? { upstreamResponseId } : {}) };
    const full = { ...base };
    if (responseBlocks.length) {
      full.responseBlocks = responseBlocks;
      delete full.responseCaptureOmitted;
    }
    const candidates = [full];
    if (responseBlocks.length && !turn.responseBlocks?.length) {
      candidates.push({ ...base, responseCaptureOmitted: true });
    }
    for (const candidate of candidates) {
      if (!fitCapturedTurn(candidate)) continue;
      // A failed attempt may have repaired parallel continuations. Start from the original.
      const draft = cloneSessionForMutation(session);
      draft.turns[turnIndex] = candidate;
      if (draft.turns.at(-1) !== candidate && repairSessionThreadContinuations(draft.turns, candidate.id)) {
        repairMemoryDraft(draft);
      }
      draft.lastActivityAt = Math.max(draft.lastActivityAt, Date.now());
      // A protected response is excluded from eviction. Release its duplicate first.
      if (candidate.rawBodyJson !== undefined || candidate.rawBodyTruncated !== undefined) {
        const size = retainedSessionSize(draft);
        if (size > memoryLimits.maxSessionBytes
          || retainedStoreBytes() - retainedSessionSize(session) + size > memoryLimits.maxTotalBytes) {
          delete candidate.rawBodyJson;
          delete candidate.rawBodyTruncated;
          invalidateSessionSize(draft, candidate);
        }
      }
      const admission = planMemoryAdmission(new Map([[draft.id, draft]]), new Set([candidate.id]));
      if (!admission.admitted) continue;
      if (lostRawInput(turn, candidate)) admission.memoryAdjusted.add(draft.id);
      applyMemoryPlan(admission);
      const committed = sessions.get(draft.id);
      if (committed && !admission.memoryAdjusted.has(draft.id)) persistSession(committed);
      enforceRetention();
      return;
    }
  } catch {
    /* response capture diagnostics must never affect request handling */
  }
}

export function listCapturedSessions(options?: { query?: string; activeOnly?: boolean }): SessionSummary[] {
  loadFromDiskIfNeeded();
  const now = Date.now();
  const q = options?.query?.trim().toLowerCase() ?? "";
  let list = [...sessions.values()].map(s => summarizeSession(s, now));
  if (options?.activeOnly) list = list.filter(s => s.active);
  if (q) {
    list = list.filter(s =>
      s.title.toLowerCase().includes(q)
      || s.id.toLowerCase().includes(q)
      || s.subagentThreadId?.toLowerCase().includes(q)
      || s.parentSessionId?.toLowerCase().includes(q)
      || (s.client?.toLowerCase().includes(q) ?? false)
      || s.models.some(m => m.toLowerCase().includes(q))
      || s.providers.some(p => p.toLowerCase().includes(q)));
  }
  return list.sort((a, b) => {
    if (a.inFlightCount !== b.inFlightCount) return b.inFlightCount - a.inFlightCount;
    return b.lastActivityAt - a.lastActivityAt;
  });
}

function findSession(sessionId: string): StoredSession | undefined {
  const direct = sessions.get(sessionId);
  if (direct) return direct;
  for (const candidate of sessions.values()) {
    if (candidate.conversationId === sessionId) return candidate;
  }
  return undefined;
}

export function getCapturedSessionDetail(sessionId: string, requestedTurnId?: string): SessionDetailResponse | null {
  loadFromDiskIfNeeded();
  const session = findSession(sessionId);
  if (!session) return null;
  const turns = session.turns.map(summarizeTurn);
  const selectedTurn = requestedTurnId
    ? session.turns.find(t => t.id === requestedTurnId) ?? session.turns[session.turns.length - 1]
    : session.turns[session.turns.length - 1];
  return {
    summary: summarizeSession(session),
    turns,
    ...(selectedTurn ? { selectedTurn } : {}),
  };
}

export function getCapturedSessionTurn(sessionId: string, turnId: string): CapturedTurn | null {
  loadFromDiskIfNeeded();
  const session = findSession(sessionId);
  if (!session) return null;
  return session.turns.find(t => t.id === turnId) ?? null;
}

function deleteSavedSession(id: string, onlyPath?: string): boolean {
  try {
    const storage = snapshotDirectory(sessionsDir());
    if (!storage || !supportsSnapshotRemoval()) return false;
    const stem = safeSessionStem(id);
    const budget = { remaining: loadLimits.maxTotalDecompressedBytes };
    const removed = storage.clear((names, remove) => {
      const matches: string[] = [];
      for (const name of names) {
        if (snapshotStem(name) !== stem) continue;
        const path = join(storage.dir, name);
        if (onlyPath && path !== onlyPath) continue;
        if (!readSavedPayload(path, id, budget)) return false;
        matches.push(name);
      }
      for (const name of matches) remove(name);
      return matches.length > 0;
    });
    if (removed && !existsSync(sessionGzPath(id)) && !existsSync(legacySessionJsonPath(id))) {
      memoryDivergedDiskSessions.delete(id);
    }
    return removed;
  } catch { return false; }
}

export function deleteCapturedSession(sessionId: string): boolean {
  loadFromDiskIfNeeded();
  const session = sessions.get(sessionId);
  if (!session) return deleteSavedSession(sessionId);
  // Keep the receipt until the exact interrupted source copy is gone. An
  // ordinary unsaved move has no such authority over its only durable copy.
  const budget = { remaining: loadLimits.maxTotalDecompressedBytes };
  for (const turn of session.turns as MovingTurn[]) {
    for (const move of turn[movedFrom] ?? []) {
      if (move.recovered && !editSavedTurns(move.source, budget, move)) return false;
    }
  }
  discardSession(session);
  return true;
}

/** Clear also covers snapshots skipped by the bounded loader. Never inflate files to delete them. */
function clearStoredSnapshots(stems: Set<string>, beforeRemove?: (path: string) => void): boolean {
  const storage = snapshotDirectory(sessionsDir());
  if (!storage) return true;
  const { dir } = storage;
  if (!supportsSnapshotRemoval()) {
    if (storage.hasRegularSnapshot(name => !!snapshotStem(name))) throw new SnapshotRemovalUnsupported();
    return true;
  }
  return storage.clear((names, remove) => {
    let complete = true;
    for (const name of names) {
      const stem = snapshotStem(name);
      if (!stem) continue;
      try {
        beforeRemove?.(join(dir, name));
        remove(name);
        stems.add(stem);
      } catch {
        complete = false;
      }
    }
    return complete;
  });
}

export function clearCapturedSessions(beforeRemove?: (path: string) => void): number {
  loadSettingsIfNeeded();
  const stems = new Set(Array.from(sessions.keys(), safeSessionStem));
  // Clear replaces the initial load. A failed removal stays on disk for retry, out of this live view.
  sessionsLoaded = true;
  // Clear live state even if the directory cannot be read. Late completions must not restore old turns.
  sessions.clear();
  pendingByRequestId.clear();
  turnSessionIndex.clear();
  memoryDivergedDiskSessions.clear();
  resetMemoryAccountingCaches();
  if (!clearStoredSnapshots(stems, beforeRemove)) throw new Error("Could not clear all snapshots");
  return stems.size;
}

/** Test helper: resets in-memory cache so tests get a clean slate. */
export function resetSessionInspectorForTests(): void {
  loadedConfigDir = null;
  sessions.clear();
  pendingByRequestId.clear();
  turnSessionIndex.clear();
  memoryDivergedDiskSessions.clear();
  sessionsLoaded = false;
  cachedSettings = { ...DEFAULT_SESSION_INSPECTOR_SETTINGS };
  memoryLimits = { ...MEMORY_LIMIT_DEFAULTS };
  beforeRetentionUnlink = undefined;
  resetMemoryAccountingCaches();
}
