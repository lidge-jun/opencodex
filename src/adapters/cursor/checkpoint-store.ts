import { createHash } from "node:crypto";
import { fromBinary } from "@bufbuild/protobuf";
import { ConversationStateStructureSchema, type ConversationStateStructure } from "./gen/agent_pb";
import {
  createCursorBlobCheckpointLease,
  pinCursorBlobIdsForCheckpoint,
  releaseCursorBlobRequestScope,
  type CursorBlobRequestScopeToken,
} from "./blob-store";
import { normalizeCursorIdentityScope, pruneTtlMap, touchLruMapEntry } from "./bounded-map";

export const CURSOR_CHECKPOINT_TTL_MS = 15 * 60_000;
const CURSOR_CHECKPOINT_MAX_ENTRIES = 64;
const CURSOR_CHECKPOINT_MAX_TOTAL_BYTES = 16 * 1024 * 1024;

export type CursorCheckpointInvalidationReason =
  | "missing_ref"
  | "expired"
  | "decode_failed"
  | "conversation_changed"
  | "identity_changed"
  | "model_changed"
  | "compaction"
  | "trailing_tool_result"
  | "force_fresh"
  | "upstream_invalid_argument"
  | "lineage_mismatch"
  /** The checkpoint's own roots leave no room for the uncovered suffix inside Cursor's root envelope. */
  | "envelope_exhausted";

export interface CursorCheckpointSnapshot {
  ref: string;
  conversationId: string;
  identityScope: string;
  modelId: string;
  checkpointBytes: Uint8Array;
  createdAt: number;
  lastAccessAt: number;
  blobLease?: CursorBlobRequestScopeToken;
  coveredMessageCount?: number;
  prefixDigest?: string;
  systemDigest?: string;
  principalKey?: string;
  toolSuspended?: boolean;
}

interface CursorCheckpointStore {
  snapshots: Map<string, CursorCheckpointSnapshot>;
  prefixIndex: Map<string, Set<string>>;
  totalBytes: number;
}

const store: CursorCheckpointStore = {
  snapshots: new Map(),
  prefixIndex: new Map(),
  totalBytes: 0,
};

let nowFn = (): number => Date.now();
let scheduleFn = (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return timer;
};
let clearScheduleFn = (timer: ReturnType<typeof setTimeout>): void => {
  clearTimeout(timer);
};
let pruneTimer: ReturnType<typeof setTimeout> | undefined;

function now(): number {
  return nowFn();
}

export function installCursorCheckpointClockForTests(input: {
  now?: () => number;
  schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clear?: (timer: ReturnType<typeof setTimeout>) => void;
}): void {
  if (input.now) nowFn = input.now;
  if (input.schedule) scheduleFn = input.schedule;
  if (input.clear) clearScheduleFn = input.clear;
}

function resetCursorCheckpointClockForTests(): void {
  nowFn = () => Date.now();
  scheduleFn = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  };
  clearScheduleFn = timer => {
    clearTimeout(timer);
  };
  stopPruneTimer();
}

function stopPruneTimer(): void {
  if (pruneTimer !== undefined) clearScheduleFn(pruneTimer);
  pruneTimer = undefined;
}

function schedulePrune(at = now()): void {
  stopPruneTimer();
  let nextExpiry = Number.POSITIVE_INFINITY;
  for (const snapshot of store.snapshots.values()) {
    nextExpiry = Math.min(nextExpiry, snapshot.lastAccessAt + CURSOR_CHECKPOINT_TTL_MS);
  }
  if (!Number.isFinite(nextExpiry)) return;
  pruneTimer = scheduleFn(() => {
    pruneTimer = undefined;
    prune();
    schedulePrune();
  }, Math.max(0, nextExpiry - at));
}

function prune(at = now()): void {
  pruneTtlMap(store.snapshots, at, CURSOR_CHECKPOINT_TTL_MS, snapshot => snapshot.lastAccessAt, ref => deleteSnapshot(ref));
  while (store.snapshots.size > CURSOR_CHECKPOINT_MAX_ENTRIES || store.totalBytes > CURSOR_CHECKPOINT_MAX_TOTAL_BYTES) {
    const oldest = store.snapshots.keys().next().value;
    if (oldest === undefined) break;
    deleteSnapshot(oldest);
  }
  schedulePrune(at);
}

function indexPrefix(digest: string | undefined, ref: string): void {
  if (!digest) return;
  const refs = store.prefixIndex.get(digest) ?? new Set<string>();
  refs.add(ref);
  store.prefixIndex.set(digest, refs);
}

function unindexPrefix(digest: string | undefined, ref: string): void {
  if (!digest) return;
  const refs = store.prefixIndex.get(digest);
  if (!refs) return;
  refs.delete(ref);
  if (refs.size === 0) store.prefixIndex.delete(digest);
}

function deleteSnapshot(ref: string): void {
  const existing = store.snapshots.get(ref);
  if (!existing) return;
  if (existing.blobLease) releaseCursorBlobRequestScope(existing.blobLease);
  unindexPrefix(existing.prefixDigest, ref);
  unindexPrefix(existing.principalKey, ref);
  store.snapshots.delete(ref);
  store.totalBytes = Math.max(0, store.totalBytes - existing.checkpointBytes.byteLength);
}

function collectStateBlobIds(state: ConversationStateStructure, ids: Uint8Array[]): void {
  ids.push(
    ...state.rootPromptMessagesJson,
    ...state.turns,
    ...state.turnsOld,
    ...state.todos,
    ...state.summaryArchives,
  );
  if (state.summary) ids.push(state.summary);
  if (state.summaryArchive) ids.push(state.summaryArchive);
  if (state.plan) ids.push(state.plan);
  for (const value of Object.values(state.fileStates)) ids.push(value);
  for (const value of Object.values(state.fileStatesV2)) {
    if (value.content) ids.push(value.content);
    if (value.initialContent) ids.push(value.initialContent);
  }
  for (const nested of Object.values(state.subagentStates)) {
    if (nested.conversationState) collectStateBlobIds(nested.conversationState, ids);
  }
}

function collectCheckpointBlobIds(checkpointBytes: Uint8Array): Uint8Array[] | undefined {
  try {
    const ids: Uint8Array[] = [];
    collectStateBlobIds(fromBinary(ConversationStateStructureSchema, checkpointBytes), ids);
    return ids.filter(id => id.byteLength > 0);
  } catch {
    return undefined;
  }
}

export function cursorCheckpointRefHash(ref: string): string {
  return createHash("sha256").update("ocx:cursor:ckpt-ref:").update(ref).digest("hex").slice(0, 16);
}

/** Counts only — never content. */
export function cursorCheckpointShape(checkpointBytes: Uint8Array | undefined): {
  turns: number;
  turnsOld: number;
  rootPromptMessages: number;
  todos: number;
  pendingToolCalls: number;
} | undefined {
  if (!checkpointBytes || checkpointBytes.byteLength === 0) return undefined;
  try {
    const state = fromBinary(ConversationStateStructureSchema, checkpointBytes);
    return {
      turns: state.turns.length,
      turnsOld: state.turnsOld.length,
      rootPromptMessages: state.rootPromptMessagesJson.length,
      todos: state.todos.length,
      pendingToolCalls: state.pendingToolCalls.length,
    };
  } catch {
    return undefined;
  }
}

export function commitCursorCheckpoint(input: {
  conversationId: string;
  identityScope?: string;
  modelId: string;
  checkpointBytes: Uint8Array;
  coveredMessageCount?: number;
  prefixDigest?: string;
  systemDigest?: string;
  principalKey?: string;
  toolSuspended?: boolean;
}): string | undefined {
  if (!input.conversationId || !input.modelId || input.checkpointBytes.byteLength === 0) return undefined;
  if (input.checkpointBytes.byteLength > CURSOR_CHECKPOINT_MAX_TOTAL_BYTES) return undefined;
  prune();
  const createdAt = now();
  const normalizedScope = normalizeCursorIdentityScope(input.identityScope);
  const ref = createHash("sha256")
    .update("ocx:cursor:ckpt:")
    .update(input.conversationId)
    .update("|")
    .update(normalizedScope)
    .update("|")
    .update(input.modelId)
    .update("|")
    .update(String(createdAt))
    .update("|")
    .update(input.checkpointBytes)
    .digest("hex")
    .slice(0, 32);
  const snapshot: CursorCheckpointSnapshot = {
    ref,
    conversationId: input.conversationId,
    identityScope: normalizedScope,
    modelId: input.modelId,
    checkpointBytes: input.checkpointBytes.slice(),
    createdAt,
    lastAccessAt: createdAt,
    ...(input.coveredMessageCount !== undefined ? { coveredMessageCount: input.coveredMessageCount } : {}),
    ...(input.prefixDigest ? { prefixDigest: input.prefixDigest } : {}),
    ...(input.systemDigest ? { systemDigest: input.systemDigest } : {}),
    ...(input.principalKey ? { principalKey: input.principalKey } : {}),
    ...(input.toolSuspended ? { toolSuspended: true } : {}),
  };
  const blobIds = collectCheckpointBlobIds(input.checkpointBytes);
  if (blobIds === undefined) return undefined;
  if (blobIds.length > 0) {
    const lease = createCursorBlobCheckpointLease(ref);
    if (!pinCursorBlobIdsForCheckpoint(blobIds, lease)) {
      releaseCursorBlobRequestScope(lease);
      return undefined;
    }
    snapshot.blobLease = lease;
  }
  deleteSnapshot(ref);
  store.snapshots.set(ref, snapshot);
  store.totalBytes += snapshot.checkpointBytes.byteLength;
  indexPrefix(snapshot.prefixDigest, ref);
  indexPrefix(snapshot.principalKey, ref);
  prune(createdAt);
  return store.snapshots.has(ref) ? ref : undefined;
}

export function getCursorCheckpointForPrefix(input: {
  conversationId: string;
  prefixDigest: string;
  systemDigest: string;
  coveredMessageCount: number;
  identityScope?: string;
  modelId: string;
}): CursorCheckpointSnapshot | undefined {
  prune();
  const refs = store.prefixIndex.get(input.prefixDigest);
  if (!refs) return undefined;
  const identityScope = normalizeCursorIdentityScope(input.identityScope);
  let foundRef: string | undefined;
  for (const ref of refs) {
    const snapshot = store.snapshots.get(ref);
    if (!snapshot) continue;
    if (snapshot.conversationId !== input.conversationId) continue;
    if (snapshot.systemDigest !== input.systemDigest) continue;
    if (snapshot.coveredMessageCount !== input.coveredMessageCount) continue;
    if (snapshot.identityScope !== identityScope) continue;
    if (snapshot.modelId !== input.modelId) continue;
    if (foundRef) return undefined;
    foundRef = ref;
  }
  return getCursorCheckpoint(foundRef);
}

/** The one live snapshot saved under this key, or nothing when two turns cannot be told apart. */
export function getCursorCheckpointForPrincipal(
  principalKey: string,
  identityScope: string,
  modelId: string,
): CursorCheckpointSnapshot | undefined {
  prune();
  const matches = [...store.prefixIndex.get(principalKey) ?? []].filter(ref => {
    const snapshot = store.snapshots.get(ref);
    return snapshot?.principalKey === principalKey && snapshot.identityScope === identityScope && snapshot.modelId === modelId;
  });
  return matches.length === 1 ? getCursorCheckpoint(matches[0]) : undefined;
}

export function getCursorCheckpoint(ref: string | undefined): CursorCheckpointSnapshot | undefined {
  if (!ref) return undefined;
  prune();
  const snapshot = store.snapshots.get(ref);
  if (!snapshot) return undefined;
  const at = now();
  if (at - snapshot.lastAccessAt > CURSOR_CHECKPOINT_TTL_MS) {
    deleteSnapshot(ref);
    return undefined;
  }
  snapshot.lastAccessAt = at;
  touchLruMapEntry(store.snapshots, ref, snapshot);
  return snapshot;
}

export function invalidateCursorCheckpoint(ref: string | undefined): void {
  if (!ref) return;
  deleteSnapshot(ref);
}

export function clearCursorCheckpointsForTests(): void {
  stopPruneTimer();
  for (const ref of [...store.snapshots.keys()]) deleteSnapshot(ref);
  store.snapshots.clear();
  store.prefixIndex.clear();
  store.totalBytes = 0;
  resetCursorCheckpointClockForTests();
}

export function cursorCheckpointStoreMetricsForTests(): { count: number; totalBytes: number } {
  return { count: store.snapshots.size, totalBytes: store.totalBytes };
}
