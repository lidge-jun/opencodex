/**
 * Opt-in local Session Inspector store, persistent settings, and request capture hooks.
 * Default OFF: `isSessionInspectorEnabled()` returns a cached boolean in O(1) without disk I/O.
 */
import { existsSync } from "node:fs";
import { isBodyNonPersistable } from "../responses/state/body-policy";
import { computeCacheCutoff } from "./analyzer";
import {
  buildCapturedTurn, buildCaptureDrafts, resolveCaptureTargetSession, settleCapturedMoveOnDisk,
  type CaptureTurnInput,
} from "./capture-pipeline";
import {
  applyMemoryPlan, cloneSessionForMutation, enforceMemoryRetention, fitCapturedTurn,
  hasRawBody, planMemoryAdmission, repairMemoryDraft, retainedSessionSize,
  retainedStoreBytes, sessionsByActivity, stripTurnRawBody,
} from "./memory-budget";
import { parsePromptPayload } from "./parser";
import { expandedRetainedBytes, MEMORY_LIMIT_DEFAULTS } from "./retained-size";
import { deserializeSession, isSessionActive, serializeBoundedRawBody, summarizeSession, summarizeTurn } from "./session-codec";
import { loadFromDiskIfNeeded } from "./snapshot-loader";
import {
  clearStoredSnapshots, deleteSavedSession, discardSession, editSavedTurns, enforceRetention,
  forgetRemovedSnapshot, measureStorage, persistSession, readSavedPayload, settleSavedCount, trimSavedSessionCount,
} from "./snapshot-persistence";
import {
  lostRawInput, markRelocation, MAX_SNAPSHOT_SOURCES, movedFrom, safeSessionStem, settleMoves,
  takeOldestSession, type Move, type MovingTurn,
} from "./snapshot-reconcile";
import { snapshotDirectory, SnapshotRemovalUnsupported, supportsSnapshotRemoval } from "./snapshot-removal";
import {
  atomicWritePrivateFile, clearInMemoryStoreState, ensureDirs, hasSavedFiles, isSessionInspectorEnabled,
  isSessionInspectorEnvForced, loadSettingsIfNeeded, newReadBudget, normalizeSessionInspectorSettings,
  sessionFilePaths, sessionsDir, settingsPath, storeState, type StoredSession,
} from "./store-state";
import { repairSessionThreadContinuations } from "./thread-reconstruct";
import {
  DEFAULT_SESSION_INSPECTOR_SETTINGS,
  type CapturedTurn, type CapturedTurnUsage, type SessionDetailResponse,
  type SessionInspectorSettings, type SessionInspectorSettingsState, type SessionSummary,
} from "./types";

export { type CaptureTurnInput } from "./capture-pipeline";
export {
  getSessionInspectorSettings, hasRemainingSession, isSessionInspectorEnabled, isSessionInspectorEnvForced,
  normalizeSessionInspectorSettings, setSessionInspectorDirHardenerForTests, setSessionInspectorLoadLimitsForTests,
  setSessionInspectorMemoryLimitsForTests, setSessionInspectorRetentionHookForTests, shouldRedactSessionInspectorSecrets,
} from "./store-state";
export { getSessionInspectorMemoryUsageForTests } from "./memory-budget";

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

function commitSingleSessionDraft(draft: StoredSession, oldTurn: CapturedTurn, newTurn: CapturedTurn): boolean {
  const admission = planMemoryAdmission(new Map([[draft.id, draft]]), new Set([newTurn.id]));
  if (!admission.admitted) return false;
  if (lostRawInput(oldTurn, newTurn)) admission.memoryAdjusted.add(draft.id);
  applyMemoryPlan(admission);
  const committed = storeState.sessions.get(draft.id);
  if (committed && !admission.memoryAdjusted.has(draft.id)) persistSession(committed);
  enforceRetention();
  return true;
}

/** Record an inbound or outbound prompt payload for a request; outbound captures supersede inbound fallbacks. */
export function captureSessionTurn(input: CaptureTurnInput): void {
  if (!isSessionInspectorEnabled() || isBodyNonPersistable(input.body)) return;
  try {
    loadFromDiskIfNeeded();
    if (expandedRetainedBytes(input.body, storeState.memoryLimits.maxTurnBytes) > storeState.memoryLimits.maxTurnBytes) return;
    const now = Date.now();
    let parsedObj: unknown = input.body;
    if (typeof input.body === "string") {
      try { parsedObj = JSON.parse(input.body); } catch { parsedObj = { raw: input.body }; }
    }
    if (expandedRetainedBytes(parsedObj, storeState.memoryLimits.maxTurnBytes) > storeState.memoryLimits.maxTurnBytes) return;
    const parsed = parsePromptPayload(parsedObj, {
      wireFormatHint: input.wireFormatHint, modelId: input.model, headers: input.headers, redactSecrets: storeState.cachedSettings.redactSecrets,
    });
    const target = resolveCaptureTargetSession(input, parsed, now);
    if (!target) return;
    const turn = buildCapturedTurn(input, parsed, serializeBoundedRawBody(parsedObj, storeState.cachedSettings.redactSecrets), target, now);
    const origins = (target.old as MovingTurn | undefined)?.[movedFrom];
    const pending = origins?.filter(move => move.source !== target.sessionId);
    if (pending?.length) {
      if (!target.replacing && pending.length >= MAX_SNAPSHOT_SOURCES) return;
      (turn as MovingTurn)[movedFrom] = pending;
    }
    if (target.old && target.previous) markRelocation(turn, target.old, target.previous.id, target.replacing);
    if (!fitCapturedTurn(turn)) return;
    const logicalDrafts = buildCaptureDrafts(input, target, turn, now);
    if (!logicalDrafts) return;
    const admission = planMemoryAdmission(logicalDrafts, new Set([turn.id]));
    if (!admission.admitted) return;
    const rawLost = Boolean(target.old) && lostRawInput(target.old!, turn);
    if (rawLost && !target.replacing) return;
    if (rawLost) admission.memoryAdjusted.add(target.sessionId);
    applyMemoryPlan(admission);
    settleCapturedMoveOnDisk(target, turn, origins, admission.memoryAdjusted);
    enforceRetention();
  } catch { /* capture diagnostics must never affect request handling */ }
}

/** Finalize an in-flight captured turn with authoritative usage, status, and cache cutoff estimate. */
export function finalizeSessionTurn(input: FinalizeTurnInput): void {
  if (!isSessionInspectorEnabled()) return;
  try {
    const pending = storeState.pendingByRequestId.get(input.requestId);
    const session = pending ? storeState.sessions.get(pending.sessionId) : undefined;
    const turnIdx = session && pending ? session.turns.findIndex(t => t.id === pending.turnId) : -1;
    if (!session || turnIdx < 0) return;

    const draft = cloneSessionForMutation(session);
    const turn = draft.turns[turnIdx]!;
    const now = Date.now();
    turn.inFlight = false;
    turn.completedAt = now;
    turn.status = input.status;
    turn.durationMs = input.durationMs;
    if (input.firstOutputMs !== undefined) turn.firstOutputMs = input.firstOutputMs;
    if (input.provider && input.provider !== turn.provider) { turn.wireProvider = turn.provider; turn.provider = input.provider; }
    if (input.model) turn.model = input.model;
    if (input.client) { turn.client = input.client; if (!draft.client) draft.client = input.client; }
    if (input.usage) {
      turn.usage = { ...input.usage };
      turn.cacheCutoff = computeCacheCutoff({
        blocks: turn.blocks, totalEstimatedTokens: turn.totalEstimatedTokens, usage: turn.usage,
        automaticCacheControl: turn.cacheCutoff.automaticCacheControl, breakpointBlockIndices: turn.cacheCutoff.breakpointBlockIndices,
      });
    }
    draft.lastActivityAt = now;
    storeState.retainedTurnBytes.delete(turn);
    storeState.retainedSessionBytes.delete(draft);
    fitCapturedTurn(turn);
    if (!commitSingleSessionDraft(draft, session.turns[turnIdx]!, turn)) {
      session.turns[turnIdx]!.inFlight = false;
      storeState.pendingByRequestId.delete(input.requestId);
      persistSession(session);
      settleSavedCount();
    }
  } catch { /* capture diagnostics must never affect request handling */ }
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
    let sessionId = storeState.turnSessionIndex.get(turnId) ?? storeState.pendingByRequestId.get(turnId)?.sessionId;
    if (!sessionId) {
      for (const candidate of storeState.sessions.values()) {
        if (candidate.turns.some(t => t.id === turnId)) { sessionId = candidate.id; break; }
      }
    }
    const session = sessionId ? storeState.sessions.get(sessionId) : undefined;
    const turnIndex = session ? session.turns.findIndex(t => t.id === turnId) : -1;
    const turn = session && turnIndex >= 0 ? session.turns[turnIndex] : undefined;
    if (!session || !turn) return;

    const base = { ...turn, ...(upstreamResponseId ? { upstreamResponseId } : {}) };
    const full = { ...base };
    if (responseBlocks.length) { full.responseBlocks = responseBlocks; delete full.responseCaptureOmitted; }
    const candidates = responseBlocks.length && !turn.responseBlocks?.length
      ? [full, { ...base, responseCaptureOmitted: true }] : [full];
    for (const candidate of candidates) {
      if (!fitCapturedTurn(candidate)) continue;
      const draft = cloneSessionForMutation(session);
      draft.turns[turnIndex] = candidate;
      if (draft.turns.at(-1) !== candidate && repairSessionThreadContinuations(draft.turns, candidate.id)) {
        repairMemoryDraft(draft);
      }
      draft.lastActivityAt = Math.max(draft.lastActivityAt, Date.now());
      if (hasRawBody(candidate)) {
        const size = retainedSessionSize(draft);
        if (size > storeState.memoryLimits.maxSessionBytes
          || retainedStoreBytes() - retainedSessionSize(session) + size > storeState.memoryLimits.maxTotalBytes) {
          stripTurnRawBody(candidate, draft);
        }
      }
      if (commitSingleSessionDraft(draft, turn, candidate)) return;
    }
  } catch { /* response capture diagnostics must never affect request handling */ }
}

export function getSessionInspectorSettingsState(): SessionInspectorSettingsState {
  loadFromDiskIfNeeded();
  const now = Date.now();
  let activeSessionCount = 0;
  for (const s of storeState.sessions.values()) if (isSessionActive(s, now)) activeSessionCount++;
  return {
    settings: { ...storeState.cachedSettings },
    effectiveEnabled: isSessionInspectorEnabled(),
    envForced: isSessionInspectorEnvForced(),
    sessionCount: storeState.sessions.size,
    activeSessionCount,
    ...measureStorage(),
  };
}

export function updateSessionInspectorSettings(patch: Partial<SessionInspectorSettings>): SessionInspectorSettingsState {
  loadFromDiskIfNeeded();
  const previous = storeState.cachedSettings;
  const next = normalizeSessionInspectorSettings(patch, previous);
  const disabling = !next.enabled && !isSessionInspectorEnvForced();
  if (next.maxSessions < previous.maxSessions && storeState.sessions.size > next.maxSessions && !supportsSnapshotRemoval()) {
    const ordered = sessionsByActivity();
    while (ordered.length > next.maxSessions) {
      const { id } = takeOldestSession(ordered, undefined, disabling ? 0 : next.maxTurnsPerSession);
      if (storeState.memoryDivergedDiskSessions.has(id) && hasSavedFiles(id)) throw new SnapshotRemovalUnsupported();
    }
  }
  storeState.cachedSettings = next;
  if (disabling) {
    for (const session of storeState.sessions.values()) {
      for (const turn of session.turns) if (turn.inFlight) turn.inFlight = false;
    }
    storeState.pendingByRequestId.clear();
  }
  try { ensureDirs(); atomicWritePrivateFile(settingsPath(), JSON.stringify(storeState.cachedSettings)); } catch { /* best-effort */ }
  enforceMemoryRetention();
  const removed = patch.maxSessions !== undefined && storeState.cachedSettings.maxSessions <= previous.maxSessions
    ? trimSavedSessionCount() : undefined;
  if (storeState.cachedSettings.maxTurnsPerSession < previous.maxTurnsPerSession) {
    const budget = newReadBudget();
    for (const id of storeState.memoryDivergedDiskSessions.keys()) {
      if (budget.remaining <= 0) break;
      editSavedTurns(id, budget);
    }
  }
  enforceRetention(removed);
  return getSessionInspectorSettingsState();
}

export function listCapturedSessions(options?: { query?: string; activeOnly?: boolean }): SessionSummary[] {
  loadFromDiskIfNeeded();
  const now = Date.now();
  const q = options?.query?.trim().toLowerCase() ?? "";
  let list = [...storeState.sessions.values()].map(s => summarizeSession(s, now));
  if (options?.activeOnly) list = list.filter(s => s.active);
  if (q) {
    list = list.filter(s =>
      s.title.toLowerCase().includes(q) || s.id.toLowerCase().includes(q)
      || s.subagentThreadId?.toLowerCase().includes(q) || s.parentSessionId?.toLowerCase().includes(q)
      || (s.client?.toLowerCase().includes(q) ?? false)
      || s.models.some(m => m.toLowerCase().includes(q)) || s.providers.some(p => p.toLowerCase().includes(q)));
  }
  return list.sort((a, b) => (a.inFlightCount !== b.inFlightCount ? b.inFlightCount - a.inFlightCount : b.lastActivityAt - a.lastActivityAt));
}

function findSession(sessionId: string): StoredSession | undefined {
  const direct = storeState.sessions.get(sessionId);
  if (direct) return direct;
  for (const candidate of storeState.sessions.values()) if (candidate.conversationId === sessionId) return candidate;
  return undefined;
}

export function getCapturedSessionDetail(sessionId: string, requestedTurnId?: string): SessionDetailResponse | null {
  loadFromDiskIfNeeded();
  const session = findSession(sessionId);
  if (!session) return null;
  const selectedTurn = requestedTurnId
    ? session.turns.find(t => t.id === requestedTurnId) ?? session.turns[session.turns.length - 1]
    : session.turns[session.turns.length - 1];
  return { summary: summarizeSession(session), turns: session.turns.map(summarizeTurn), ...(selectedTurn ? { selectedTurn } : {}) };
}

export function getCapturedSessionTurn(sessionId: string, turnId: string): CapturedTurn | null {
  loadFromDiskIfNeeded();
  return findSession(sessionId)?.turns.find(t => t.id === turnId) ?? null;
}

export function deleteCapturedSession(sessionId: string): boolean {
  loadFromDiskIfNeeded();
  const session = storeState.sessions.get(sessionId);
  const budget = newReadBudget();
  const retire = (move: Move, destination: CapturedTurn) => editSavedTurns(move.source, budget, { move, destination, deleting: true });
  if (hasSavedFiles(sessionId) && !storeState.evictedReceipts.settle(sessionId, () => {
    if (!supportsSnapshotRemoval() || !snapshotDirectory(sessionsDir())) return null;
    return sessionFilePaths(sessionId).filter(existsSync)
      .map(path => deserializeSession(readSavedPayload(path, sessionId, budget), false));
  }, retire)) return false;
  if (session && !settleMoves(session.turns, "delete", retire)) return false;
  if (!deleteSavedSession(sessionId, undefined, budget)) return false;
  forgetRemovedSnapshot(sessionId);
  if (session) discardSession(session, false);
  return true;
}

export function clearCapturedSessions(beforeRemove?: (path: string) => void): number {
  loadSettingsIfNeeded();
  const stems = new Set(Array.from(storeState.sessions.keys(), safeSessionStem));
  storeState.sessionsLoaded = true;
  clearInMemoryStoreState(false);
  if (!clearStoredSnapshots(stems, beforeRemove)) throw new Error("Could not clear all snapshots");
  storeState.evictedReceipts.reset();
  return stems.size;
}

/** Test helper: resets in-memory cache so tests get a clean slate. */
export function resetSessionInspectorForTests(): void {
  storeState.loadedConfigDir = null;
  clearInMemoryStoreState();
  storeState.sessionsLoaded = false;
  storeState.cachedSettings = { ...DEFAULT_SESSION_INSPECTOR_SETTINGS };
  storeState.memoryLimits = { ...MEMORY_LIMIT_DEFAULTS };
  storeState.beforeRetentionUnlink = undefined;
}
