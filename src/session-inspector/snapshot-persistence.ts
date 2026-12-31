import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { placeTurnInTree } from "./analyzer";
import {
  forgetTurn, protectSavedSnapshot, repairMemoryDraft, retainedSessionSize, sessionsByActivity, trimSessionRawBodies,
} from "./memory-budget";
import { deserializeSession, serializeSessionV2 } from "./session-codec";
import {
  automaticCountPolicy, fingerprint, hasSnapshotSlot, planSavedEdit, safeSessionStem, savedFilesPastLimit,
  savedRecord, savedTurnsCovered, settleMoves, snapshotBytes, snapshotStem, snapshotStorage,
  takeOldestSession, verifiedRemovalNames, type Move, type SavedEdit,
} from "./snapshot-reconcile";
import { regularSnapshot, snapshotDirectory, SnapshotRemovalUnsupported, supportsSnapshotRemoval } from "./snapshot-removal";
import {
  atomicWritePrivateFile, bestEffortUnlink, DISK_PRESSURE_MIN_TURNS_PER_SESSION, ensureDirs,
  hasSavedFiles, legacySessionJsonPath, LOAD_LIMIT_DEFAULTS, MAX_RAW_BODY_TURNS_PER_SESSION,
  newReadBudget, sessionFilePaths, sessionGzPath, sessionsDir, storeState,
  type ReadBudget, type StoredSession,
} from "./store-state";

export const measureSessionDiskBytes = (sessionId: string): number =>
  (snapshotBytes(sessionGzPath(sessionId)) ?? 0) + (snapshotBytes(legacySessionJsonPath(sessionId)) ?? 0);

export const measureStorage = () => snapshotStorage(sessionsDir(), storeState.cachedSettings.maxSessions);

export function readSnapshot(path: string, budget: ReadBudget): unknown {
  const file = regularSnapshot(path);
  const limit = Math.min(storeState.loadLimits.maxDecompressedBytes, budget.remaining);
  if (!file || limit <= 0 || file.size > Math.min(limit, storeState.cachedSettings.maxDiskMb * 1024 * 1024)) return;
  budget.remaining -= limit;
  const bytes = readFileSync(path);
  const json = path.endsWith(".gz") ? gunzipSync(bytes, { maxOutputLength: limit }) : bytes;
  budget.remaining += limit - json.byteLength;
  return JSON.parse(json.toString("utf8"));
}

export function readSavedPayload(path: string, id: string, budget: ReadBudget): unknown {
  // Identity checks for DELETE never need to expand deduplicated blocks.
  const payload = readSnapshot(path, budget);
  return savedRecord(payload)?.id === id ? payload : undefined;
}

export function returningSourceCovered(id: string): boolean {
  try {
    const budget = newReadBudget();
    const live = storeState.sessions.get(id)?.turns ?? [];
    for (const path of sessionFilePaths(id)) {
      if (!existsSync(path)) continue;
      const saved = deserializeSession(readSavedPayload(path, id, budget));
      if (!saved || !savedTurnsCovered(saved.turns, live, id)) return false;
    }
    return true;
  } catch { return false; }
}

export function releaseMove(move: Move, complete: boolean): void {
  const guard = storeState.memoryDivergedDiskSessions.get(move.source);
  if (!guard || guard.token !== move.token || --guard.count > 0 || guard.abandoned?.size) return;
  if (complete) storeState.memoryDivergedDiskSessions.delete(move.source);
  else storeState.memoryDivergedDiskSessions.set(move.source, null);
}

export function forgetRemovedSnapshot(id: string): void {
  storeState.memoryDivergedDiskSessions.delete(id);
  storeState.evictedReceipts.forget(safeSessionStem(id));
}

export function removeSessionDiskFile(sessionId: string): boolean {
  let removed = true;
  for (const file of sessionFilePaths(sessionId)) {
    try {
      if (existsSync(file)) { storeState.beforeRetentionUnlink?.(file); unlinkSync(file); }
      if (existsSync(file)) removed = false;
    } catch { removed = false; }
  }
  if (removed) forgetRemovedSnapshot(sessionId);
  return removed;
}

export function finishSnapshotMove(sourceId: string, saved: boolean, adjusted: ReadonlySet<string>): void {
  if (!saved || adjusted.has(sourceId)) {
    if (!storeState.memoryDivergedDiskSessions.has(sourceId) || adjusted.has(sourceId)) protectSavedSnapshot(sourceId);
    return;
  }
  if (storeState.memoryDivergedDiskSessions.has(sourceId)) return;
  const source = storeState.sessions.get(sourceId);
  if (source) persistSession(source);
  else removeSessionDiskFile(sourceId);
}

export function editSavedTurns(id: string, budget: ReadBudget, edit?: SavedEdit): boolean {
  const move = typeof edit === "object" ? edit.move : undefined;
  const live = storeState.sessions.get(id)?.turns ?? [];
  try {
    if (!snapshotDirectory(sessionsDir())) return false;
    const guard = storeState.memoryDivergedDiskSessions.get(id);
    const retired = new Set(guard?.abandoned);
    const trim = edit || !hasSavedFiles(id) ? undefined
      : storeState.evictedReceipts.trackTrim(id, live.slice(0, -storeState.cachedSettings.maxTurnsPerSession));
    let reconciled = true;
    for (const path of sessionFilePaths(id)) {
      if (!existsSync(path)) continue;
      const saved = deserializeSession(readSavedPayload(path, id, budget), false);
      if (!saved || saved.id !== id) return false;
      const plan = planSavedEdit(id, saved.turns, live, storeState.cachedSettings.maxTurnsPerSession, edit, guard?.abandoned);
      if (!plan) return false;
      trim?.observe(saved.turns, plan.turns);
      if (retired.size) for (const t of plan.turns) retired.delete(fingerprint(id, t));
      if (!plan.complete) reconciled = false;
      if (!plan.changed) continue;
      if (!plan.turns.length) { if (!deleteSavedSession(id, path)) return false; continue; }
      saved.turns = plan.turns;
      const limit = LOAD_LIMIT_DEFAULTS.maxDecompressedBytes;
      if (retainedSessionSize(saved, limit) > limit) return false;
      repairMemoryDraft(saved);
      saved.lastActivityAt = plan.turns.reduce((last, t) => Math.max(last, t.completedAt ?? t.timestamp), 0);
      ensureDirs();
      atomicWritePrivateFile(
        path,
        path.endsWith(".gz") ? Bun.gzipSync(Buffer.from(JSON.stringify(serializeSessionV2(saved)))) : JSON.stringify(saved),
      );
    }
    trim?.commit();
    for (const tag of retired) guard?.abandoned?.delete(tag);
    if (move) releaseMove(move, reconciled);
    else if (edit === "merge" && guard?.count === 0 && reconciled) storeState.memoryDivergedDiskSessions.delete(id);
    return true;
  } catch { return false; }
}

function hasRoomForFreshSnapshot(session: StoredSession, source?: string): boolean {
  if (!supportsSnapshotRemoval()) return true;
  const dir = sessionsDir();
  const probes = newReadBudget();
  const victims = newReadBudget();
  return hasSnapshotSlot(
    dir, readdirSync(dir), storeState.cachedSettings.maxSessions, session, source,
    storeState.sessions, storeState.memoryDivergedDiskSessions, storeState.newSnapshots,
    name => readSnapshot(join(dir, name), victims),
    name => deserializeSession(readSnapshot(join(dir, name), probes)),
  );
}

export function persistSession(session: StoredSession, source?: string): boolean {
  if (!storeState.cachedSettings.persistToDisk) return false;
  if (storeState.memoryDivergedDiskSessions.has(session.id)) {
    if (storeState.memoryDivergedDiskSessions.get(session.id)) editSavedTurns(session.id, newReadBudget(), "merge");
    return false;
  }
  try {
    ensureDirs();
    const gzPath = sessionGzPath(session.id);
    const fresh = !hasSavedFiles(session.id);
    const maxBytes = storeState.cachedSettings.maxDiskMb * 1024 * 1024;
    for (;;) {
      const compressed = Bun.gzipSync(Buffer.from(JSON.stringify(serializeSessionV2(session)), "utf8"));
      if (compressed.byteLength <= maxBytes) {
        if (fresh && !hasRoomForFreshSnapshot(session, source)) return false;
        atomicWritePrivateFile(gzPath, compressed);
        if (fresh) storeState.newSnapshots.add(safeSessionStem(session.id));
        break;
      }
      if (trimSessionRawBodies(session, 0)) continue;
      if (session.turns.length <= 1) { removeSessionDiskFile(session.id); return false; }
      trimTurns(session, Math.ceil(session.turns.length / 2));
    }
    const legacyPath = legacySessionJsonPath(session.id);
    if (existsSync(legacyPath)) bestEffortUnlink(legacyPath);
    if (!existsSync(legacyPath)) storeState.evictedReceipts.forget(safeSessionStem(session.id));
    const budget = newReadBudget();
    settleMoves(session.turns, "save", (move, destination) => editSavedTurns(move.source, budget, { move, destination }));
  } catch { return false; }
  return true;
}

export function discardSession(session: StoredSession, removeDisk = true): void {
  const retained = !removeDisk && hasSavedFiles(session.id);
  for (const turn of session.turns) {
    if (retained) storeState.evictedReceipts.hold(session.id, turn);
    forgetTurn(turn);
  }
  storeState.sessions.delete(session.id);
  if (removeDisk) removeSessionDiskFile(session.id);
}

export function trimTurns(session: StoredSession, keep: number): void {
  const dropped = session.turns.splice(0, session.turns.length - keep);
  storeState.retainedSessionBytes.delete(session);
  const removed = new Set(dropped.map(t => t.id));
  const retained = hasSavedFiles(session.id);
  for (const turn of dropped) {
    if (retained) storeState.evictedReceipts.hold(session.id, turn);
    forgetTurn(turn);
  }
  for (const turn of session.turns) {
    if (turn.tree.parentTurnId && removed.has(turn.tree.parentTurnId)) {
      const root = placeTurnInTree([], turn);
      turn.tree = root.tree;
      turn.divergence = root.divergence;
      storeState.retainedTurnBytes.delete(turn);
    }
  }
}

// An explicit count reduction applies to the disk's own ordering, including unloaded files.
export function trimSavedSessionCount(onCreation = false): Set<string> | undefined {
  if (!supportsSnapshotRemoval()) return;
  const removed = new Set<string>();
  try {
    const storage = snapshotDirectory(sessionsDir());
    if (!storage) return removed;
    if (onCreation && readdirSync(storage.dir).length <= storeState.cachedSettings.maxSessions) return removed;
    storage.clear((names, remove) => {
      const budget = newReadBudget();
      const policy = onCreation
        ? automaticCountPolicy(storeState.sessions.values(), storeState.memoryDivergedDiskSessions.keys(), name => readSnapshot(join(storage.dir, name), budget))
        : undefined;
      if (policy) for (const stem of storeState.newSnapshots) policy.protect.add(stem);
      const oldest = savedFilesPastLimit(
        names, storeState.cachedSettings.maxSessions, policy?.protect ?? new Set(), snapshotStem,
        name => regularSnapshot(join(storage.dir, name))?.mtimeMs, policy?.active, policy?.eligible,
      );
      for (const name of oldest) {
        try { remove(name); removed.add(snapshotStem(name)!); } catch { /* continue with independent files */ }
      }
      return true;
    });
    for (const stem of removed) if (!hasSavedFiles(stem)) storeState.evictedReceipts.forget(stem);
    for (const id of storeState.memoryDivergedDiskSessions.keys()) if (!hasSavedFiles(id)) storeState.memoryDivergedDiskSessions.delete(id);
  } catch { /* leave surviving files protected */ }
  return removed;
}

export function settleSavedCount(): Set<string> | undefined {
  if (!storeState.newSnapshots.size) return;
  try { return trimSavedSessionCount(true); } finally { storeState.newSnapshots.clear(); }
}

function reclaimDiskBytes(id: string, totalBytes: number, action: () => void, subtractActual = false): number {
  const before = measureSessionDiskBytes(id);
  action();
  const after = measureSessionDiskBytes(id);
  return subtractActual ? Math.max(0, totalBytes - before + after) : Math.max(0, totalBytes - Math.max(0, before - after));
}

function enforceDiskBudget(ordered: StoredSession[], skipped: (id: string) => boolean): void {
  const maxBytes = storeState.cachedSettings.maxDiskMb * 1024 * 1024;
  let totalBytes = measureStorage().storageBytes;
  if (totalBytes <= maxBytes) return;
  for (let i = ordered.length - 1; i >= 0 && totalBytes > maxBytes; i--) {
    const session = ordered[i]!;
    if (skipped(session.id)) continue;
    const before = measureSessionDiskBytes(session.id);
    if (!trimSessionRawBodies(session, 0) && before <= maxBytes) continue;
    totalBytes = reclaimDiskBytes(session.id, totalBytes, () => { persistSession(session); });
  }
  for (let i = ordered.length - 1; i >= 0 && totalBytes > maxBytes; i--) {
    const session = ordered[i]!;
    if (skipped(session.id) || session.turns.length <= DISK_PRESSURE_MIN_TURNS_PER_SESSION) continue;
    trimTurns(session, Math.max(DISK_PRESSURE_MIN_TURNS_PER_SESSION, Math.floor(session.turns.length / 2)));
    totalBytes = reclaimDiskBytes(session.id, totalBytes, () => { persistSession(session); });
  }
  if (totalBytes > maxBytes) {
    const protectedSnapshots = [...storeState.memoryDivergedDiskSessions.keys()].map(id => {
      let mtimeMs = 0;
      try { mtimeMs = regularSnapshot(sessionGzPath(id))?.mtimeMs ?? 0; } catch { /* missing snapshot */ }
      return { id, mtimeMs };
    }).sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const snapshot of protectedSnapshots) {
      if (totalBytes <= maxBytes) break;
      totalBytes = reclaimDiskBytes(snapshot.id, totalBytes, () => { removeSessionDiskFile(snapshot.id); }, true);
    }
  }
  while (totalBytes > maxBytes && ordered.length > 1) {
    const evicted = takeOldestSession(ordered);
    if (skipped(evicted.id)) continue;
    totalBytes = reclaimDiskBytes(evicted.id, totalBytes, () => { discardSession(evicted); }, true);
  }
}

export function enforceRetention(removed?: ReadonlySet<string>): void {
  removed ??= settleSavedCount();
  const skipped = (id: string) => Boolean(removed?.has(safeSessionStem(id)) || storeState.memoryDivergedDiskSessions.has(id));
  const ordered = sessionsByActivity();
  for (const session of ordered) {
    let dirty = false;
    if (session.turns.length > storeState.cachedSettings.maxTurnsPerSession) {
      trimTurns(session, storeState.cachedSettings.maxTurnsPerSession);
      dirty = true;
    }
    if (trimSessionRawBodies(session, MAX_RAW_BODY_TURNS_PER_SESSION)) dirty = true;
    if (dirty && !skipped(session.id)) persistSession(session);
  }
  while (ordered.length > storeState.cachedSettings.maxSessions) {
    const evicted = takeOldestSession(ordered, removed);
    discardSession(evicted, !supportsSnapshotRemoval() && !storeState.memoryDivergedDiskSessions.has(evicted.id));
  }
  if (storeState.cachedSettings.persistToDisk) enforceDiskBudget(ordered, skipped);
}

export function deleteSavedSession(id: string, onlyPath?: string, budget: ReadBudget = newReadBudget()): boolean {
  try {
    const memoryOnly = !onlyPath && storeState.sessions.has(id) && !hasSavedFiles(id);
    const storage = snapshotDirectory(sessionsDir());
    if (!storage) return memoryOnly;
    const verify = (names: Iterable<string>) => verifiedRemovalNames(
      names, id, storeState.sessions, name => readSnapshot(join(storage.dir, name), budget), onlyPath ? basename(onlyPath) : undefined,
    );
    if (memoryOnly) return verify(readdirSync(storage.dir))?.length === 0;
    if (!supportsSnapshotRemoval()) {
      if (onlyPath || !storeState.sessions.has(id) || storeState.memoryDivergedDiskSessions.has(id)) return false;
      return Boolean(verify(readdirSync(storage.dir))?.length) && removeSessionDiskFile(id);
    }
    const removed = storage.clear((names, remove) => {
      const matches = verify(names);
      if (!matches?.length) return false;
      for (const name of matches) remove(name);
      return true;
    });
    if (onlyPath && removed && !hasSavedFiles(id)) forgetRemovedSnapshot(id);
    return removed && (Boolean(onlyPath) || !hasSavedFiles(id));
  } catch { return false; }
}

/** Clear also covers snapshots skipped by the bounded loader. Never inflate files to delete them. */
export function clearStoredSnapshots(stems: Set<string>, beforeRemove?: (path: string) => void): boolean {
  const storage = snapshotDirectory(sessionsDir());
  if (!storage) return true;
  const { dir } = storage;
  if (!supportsSnapshotRemoval()) {
    if (storage.hasRegularSnapshot(name => Boolean(snapshotStem(name)))) throw new SnapshotRemovalUnsupported();
    return true;
  }
  return storage.clear((names, remove) => {
    let complete = true;
    for (const name of names) {
      const stem = snapshotStem(name);
      if (!stem) continue;
      try { beforeRemove?.(join(dir, name)); remove(name); stems.add(stem); } catch { complete = false; }
    }
    return complete;
  });
}
