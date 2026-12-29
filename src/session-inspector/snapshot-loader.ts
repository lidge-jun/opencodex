import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { inspectorIdentity, subagentId } from "./lineage";
import {
  applyMemoryPlan, canAdmitLoadedSession, fitCapturedTurn, planMemoryAdmission,
  protectSavedSnapshot, repairMemoryDraft, trimSessionRawBodies,
} from "./memory-budget";
import { deriveSessionTitle, deserializeSession, repairTurnNumbersAndTree, syncSessionMetadata } from "./session-codec";
import { persistSession, settleSavedCount } from "./snapshot-persistence";
import {
  newestSessionFiles, prepareSplit, reconcileLoadedCopies, rememberLoadedMove, splitLoadedTurns,
} from "./snapshot-reconcile";
import { snapshotDirectory } from "./snapshot-removal";
import {
  bestEffortUnlink, loadSettingsIfNeeded, MAX_RAW_BODY_TURNS_PER_SESSION,
  resetMemoryAccountingCaches, sessionGzPath, sessionsDir, storeState, type StoredSession,
} from "./store-state";
import { repairSessionThreadContinuations } from "./thread-reconstruct";
import type { CapturedTurn } from "./types";

function groupSubagentTurns(session: StoredSession): { groups: Map<string, CapturedTurn[]>; parentTurns: CapturedTurn[] } {
  const groups = new Map<string, CapturedTurn[]>();
  const parentTurns: CapturedTurn[] = [];
  for (const turn of session.turns) {
    const headers = turn.requestMetadata?._headers as Record<string, string> | undefined;
    const subTid = headers ? inspectorIdentity(new Headers(headers)).child : undefined;
    if (subTid) {
      const list = groups.get(subTid) ?? [];
      list.push(turn);
      groups.set(subTid, list);
    } else parentTurns.push(turn);
  }
  return { groups, parentTurns };
}

function mergeSubagentGroup(parent: StoredSession, subTid: string, subTurns: CapturedTurn[]): string {
  const subId = subagentId(subTid, parent.id);
  let subSession = storeState.sessions.get(subId);
  if (!subSession) {
    protectSavedSnapshot(subId);
    const sorted = [...subTurns].sort((a, b) => a.timestamp - b.timestamp);
    subSession = {
      id: subId,
      parentSessionId: parent.id,
      subagentThreadId: subTid,
      title: deriveSessionTitle(sorted, subId),
      ...(parent.client ? { client: parent.client } : {}),
      startedAt: sorted[0]!.timestamp,
      lastActivityAt: sorted[sorted.length - 1]!.timestamp,
      turns: sorted,
    };
    storeState.sessions.set(subId, subSession);
  } else {
    const existingIds = new Set(subSession.turns.map(t => t.id));
    for (const t of subTurns) if (!existingIds.has(t.id)) subSession.turns.push(t);
    subSession.turns.sort((a, b) => a.timestamp - b.timestamp);
    if (!subSession.parentSessionId) subSession.parentSessionId = parent.id;
  }
  syncSessionMetadata(subSession, true);
  return subId;
}

function splitMixedSubagentSessionsOnLoad(): void {
  const moves = new Map<string, Map<string, CapturedTurn[]>>();
  const adjusted = new Set<string>();
  const emptySessionIds: string[] = [];

  for (const session of [...storeState.sessions.values()]) {
    if (session.subagentThreadId || session.lineageResolved) continue;
    const { groups, parentTurns } = groupSubagentTurns(session);
    if (groups.size === 0) continue;
    const destinations = new Map<string, CapturedTurn[]>();
    moves.set(session.id, destinations);
    for (const [subTid, originals] of groups) {
      const { turns: subTurns, adjusted: trimmed } = splitLoadedTurns(session.id, originals, fitCapturedTurn);
      const subId = mergeSubagentGroup(session, subTid, subTurns);
      destinations.set(subId, originals);
      if (trimmed) adjusted.add(subId);
    }
    if (parentTurns.length === 0) emptySessionIds.push(session.id);
    else { session.turns = parentTurns; syncSessionMetadata(session, true); }
  }

  for (const emptyId of emptySessionIds) storeState.sessions.delete(emptyId);
  resetMemoryAccountingCaches();
  const admission = planMemoryAdmission(new Map());
  for (const id of adjusted) admission.memoryAdjusted.add(id);
  if (admission.admitted) applyMemoryPlan(admission);
  for (const [source, destinations] of moves) {
    if (!admission.admitted) { storeState.memoryDivergedDiskSessions.set(source, null); continue; }
    const guard = prepareSplit(source, destinations, storeState.sessions);
    if (!storeState.memoryDivergedDiskSessions.has(source)) {
      storeState.memoryDivergedDiskSessions.set(source, admission.memoryAdjusted.has(source) ? null : guard);
    }
    for (const id of destinations.keys()) {
      const target = storeState.sessions.get(id);
      if (target && !admission.memoryAdjusted.has(id)) persistSession(target, source);
    }
  }
  settleSavedCount();
}

function admitLoadedSession(file: string, session: StoredSession): boolean {
  if (canAdmitLoadedSession(session)) {
    storeState.sessions.set(session.id, session);
    return true;
  }
  storeState.memoryDivergedDiskSessions.set(session.id, null);
  storeState.evictedReceipts.noteRejected(file, session);
  return false;
}

function loadGzipSnapshots(dir: string, files: string[]): void {
  let decompressedBytes = 0;
  for (const file of files) {
    if (decompressedBytes >= storeState.loadLimits.maxTotalDecompressedBytes) break;
    try {
      const remaining = storeState.loadLimits.maxTotalDecompressedBytes - decompressedBytes;
      const inflated = gunzipSync(readFileSync(join(dir, file)), {
        maxOutputLength: Math.min(storeState.loadLimits.maxDecompressedBytes, remaining),
      });
      decompressedBytes += inflated.byteLength;
      const session = deserializeSession(JSON.parse(inflated.toString("utf8")));
      if (!session) continue;
      const repairedThreads = repairSessionThreadContinuations(session.turns);
      const repairedNumbers = repairTurnNumbersAndTree(session.turns);
      if (admitLoadedSession(file, session) && (repairedThreads || repairedNumbers) && storeState.cachedSettings.persistToDisk) {
        persistSession(session);
      }
    } catch { /* ignore corrupt gzip session file */ }
  }
}

function loadLegacySnapshots(dir: string, files: string[]): void {
  for (const file of files) {
    if (storeState.sessions.size >= storeState.cachedSettings.maxSessions) break;
    const legacyPath = join(dir, file);
    try {
      const session = deserializeSession(JSON.parse(readFileSync(legacyPath, "utf8")));
      if (!session) continue;
      if (storeState.sessions.has(session.id)) { bestEffortUnlink(legacyPath); continue; }
      if (existsSync(sessionGzPath(session.id))) continue;
      trimSessionRawBodies(session, MAX_RAW_BODY_TURNS_PER_SESSION);
      repairSessionThreadContinuations(session.turns);
      repairTurnNumbersAndTree(session.turns);
      if (admitLoadedSession(file, session) && storeState.cachedSettings.persistToDisk && persistSession(session)) {
        bestEffortUnlink(legacyPath);
      }
    } catch { /* ignore corrupt legacy session file */ }
  }
}

export function loadFromDiskIfNeeded(): void {
  loadSettingsIfNeeded();
  if (storeState.sessionsLoaded) return;
  storeState.sessionsLoaded = true;
  try {
    const dir = snapshotDirectory(sessionsDir())?.dir;
    if (!dir) return;
    const entries = readdirSync(dir);
    const maxFileBytes = storeState.cachedSettings.maxDiskMb * 1024 * 1024;
    loadGzipSnapshots(dir, newestSessionFiles(dir, entries, ".json.gz", storeState.cachedSettings.maxSessions, maxFileBytes));
    loadLegacySnapshots(dir, newestSessionFiles(
      dir, entries, ".json", storeState.cachedSettings.maxSessions, Math.min(maxFileBytes, storeState.loadLimits.maxDecompressedBytes),
    ));
    reconcileLoadedCopies(
      storeState.sessions,
      session => {
        repairMemoryDraft(session);
        session.lastActivityAt = session.turns.reduce((last, t) => Math.max(last, t.completedAt ?? t.timestamp), 0);
      },
      (id, old, target, tag) => !storeState.memoryDivergedDiskSessions.has(id) && rememberLoadedMove(id, old, target, tag),
    );
    storeState.evictedReceipts.matchRejected(storeState.sessions);
    splitMixedSubagentSessionsOnLoad();
  } catch { /* ignore missing dir */ }
}
