import { expandedRetainedBytes, memoryVictims } from "./retained-size";
import { syncSessionMetadata } from "./session-codec";
import { abandonMoves, movedFrom, type MovingTurn } from "./snapshot-reconcile";
import { hasSavedFiles, storeState, type StoredSession } from "./store-state";
import type { CapturedTurn } from "./types";

export const hasRawBody = (turn: CapturedTurn): boolean =>
  turn.rawBodyJson !== undefined || turn.rawBodyTruncated !== undefined;

export function stripTurnRawBody(turn: CapturedTurn, session?: StoredSession): boolean {
  if (!hasRawBody(turn)) return false;
  delete turn.rawBodyJson;
  delete turn.rawBodyTruncated;
  storeState.retainedTurnBytes.delete(turn);
  if (session) storeState.retainedSessionBytes.delete(session);
  return true;
}

export function retainedTurnSize(turn: CapturedTurn, limit = Number.MAX_SAFE_INTEGER): number {
  const cached = storeState.retainedTurnBytes.get(turn);
  if (cached !== undefined) return cached > limit ? limit + 1 : cached;
  const measured = expandedRetainedBytes(turn, limit);
  if (measured <= limit) storeState.retainedTurnBytes.set(turn, measured);
  return measured;
}

export function fitCapturedTurn(turn: CapturedTurn): boolean {
  const limit = storeState.memoryLimits.maxTurnBytes;
  if (retainedTurnSize(turn, limit) <= limit) return true;
  stripTurnRawBody(turn);
  return retainedTurnSize(turn, limit) <= limit;
}

export function retainedSessionSize(session: StoredSession, limit = Number.MAX_SAFE_INTEGER): number {
  const cached = storeState.retainedSessionBytes.get(session);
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
  storeState.retainedSessionBytes.set(session, total);
  return total;
}

export function invalidateSessionSize(session: StoredSession, turn?: CapturedTurn): void {
  if (turn) storeState.retainedTurnBytes.delete(turn);
  storeState.retainedSessionBytes.delete(session);
}

export function retainedStoreBytes(): number {
  let total = 32 + storeState.sessions.size * 8;
  for (const session of storeState.sessions.values()) total += retainedSessionSize(session);
  return total;
}

/** Test-only visibility into the same expanded-size accounting used for admission. */
export function getSessionInspectorMemoryUsageForTests(): { totalBytes: number; sessionBytes: Record<string, number> } {
  return {
    totalBytes: retainedStoreBytes(),
    sessionBytes: Object.fromEntries([...storeState.sessions].map(([id, session]) => [id, retainedSessionSize(session)])),
  };
}

export function cloneSessionForMutation(session: StoredSession): StoredSession {
  const turns = session.turns.map(turn => {
    const clone = { ...turn };
    const size = storeState.retainedTurnBytes.get(turn);
    if (size !== undefined) storeState.retainedTurnBytes.set(clone, size);
    return clone;
  });
  return { ...session, turns };
}

export function trimSessionRawBodies(session: StoredSession, keepLatestCount: number): boolean {
  let changed = false;
  const cutoff = Math.max(0, session.turns.length - Math.max(0, keepLatestCount));
  for (let i = 0; i < cutoff; i++) {
    if (stripTurnRawBody(session.turns[i]!, session)) changed = true;
  }
  return changed;
}

export function forgetTurn(turn: CapturedTurn, removed = true): void {
  if (removed) {
    abandonMoves(turn, storeState.memoryDivergedDiskSessions, storeState.cachedSettings.maxTurnsPerSession);
  }
  storeState.pendingByRequestId.delete(turn.id);
  storeState.turnSessionIndex.delete(turn.id);
}

export function dropTurn(session: StoredSession, turn: CapturedTurn): boolean {
  const index = session.turns.indexOf(turn);
  if (index < 0) return false;
  session.turns.splice(index, 1);
  invalidateSessionSize(session);
  return true;
}

export function indexSessionTurns(session: StoredSession): void {
  for (const turn of session.turns) {
    storeState.turnSessionIndex.set(turn.id, session.id);
    if (turn.inFlight) {
      storeState.pendingByRequestId.set(turn.id, { requestId: turn.id, sessionId: session.id, turnId: turn.id });
    }
  }
  while (storeState.pendingByRequestId.size > 1024) {
    storeState.pendingByRequestId.delete(storeState.pendingByRequestId.keys().next().value!);
  }
  while (storeState.turnSessionIndex.size > 1024) {
    storeState.turnSessionIndex.delete(storeState.turnSessionIndex.keys().next().value!);
  }
}

export function repairMemoryDraft(session: StoredSession): void {
  syncSessionMetadata(session);
  for (const turn of session.turns) storeState.retainedTurnBytes.delete(turn);
  storeState.retainedSessionBytes.delete(session);
}

/** A new in-memory view may have a saved counterpart outside the bounded load window. */
export function protectSavedSnapshot(id: string): void {
  if (hasSavedFiles(id)) storeState.memoryDivergedDiskSessions.set(id, null);
}

export function sessionsByActivity(): StoredSession[] {
  return [...storeState.sessions.values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
}

export interface MemoryAdmissionPlan {
  admitted: boolean;
  drafts: Map<string, StoredSession>;
  evicted: Set<string>;
  memoryAdjusted: Set<string>;
  discarded?: Array<{ id: string; turn: MovingTurn }>;
}

interface AdmissionContext {
  drafts: Map<string, StoredSession>;
  virtual: Map<string, StoredSession>;
  evicted: Set<string>;
  memoryAdjusted: Set<string>;
  discarded: NonNullable<MemoryAdmissionPlan["discarded"]>;
  dirty: Set<string>;
  protectedIds: ReadonlySet<string>;
}

function mutableAdmissionDraft(ctx: AdmissionContext, id: string): StoredSession | undefined {
  const current = ctx.virtual.get(id);
  if (!current) return undefined;
  const existing = ctx.drafts.get(id);
  if (existing) return existing;
  const draft = cloneSessionForMutation(current);
  ctx.drafts.set(id, draft);
  ctx.virtual.set(id, draft);
  return draft;
}

function markAdmissionChanged(ctx: AdmissionContext, session: StoredSession, needsRepair: boolean): void {
  storeState.retainedSessionBytes.delete(session);
  ctx.memoryAdjusted.add(session.id);
  if (needsRepair) ctx.dirty.add(session.id);
}

function stripAdmissionRaw(ctx: AdmissionContext, session: StoredSession, turn: CapturedTurn): boolean {
  if (!stripTurnRawBody(turn)) return false;
  markAdmissionChanged(ctx, session, false);
  return true;
}

function removeAdmissionTurn(ctx: AdmissionContext, session: StoredSession, turn: CapturedTurn): boolean {
  if (!dropTurn(session, turn)) return false;
  if ((turn as MovingTurn)[movedFrom]) ctx.discarded.push({ id: session.id, turn });
  markAdmissionChanged(ctx, session, true);
  if (session.turns.length === 0) {
    ctx.virtual.delete(session.id);
    ctx.evicted.add(session.id);
  }
  return true;
}

function fitAdmissionSession(ctx: AdmissionContext, id: string): boolean {
  const limits = storeState.memoryLimits;
  let session = ctx.virtual.get(id);
  if (!session) return true;
  for (const turn of [...session.turns]) {
    if (retainedTurnSize(turn, limits.maxTurnBytes) <= limits.maxTurnBytes) continue;
    session = mutableAdmissionDraft(ctx, id)!;
    const draftTurn = session.turns.find(candidate => candidate.id === turn.id);
    if (draftTurn && stripAdmissionRaw(ctx, session, draftTurn)
      && retainedTurnSize(draftTurn, limits.maxTurnBytes) <= limits.maxTurnBytes) continue;
    if (turn.inFlight || ctx.protectedIds.has(turn.id)) return false;
    if (draftTurn) removeAdmissionTurn(ctx, session, draftTurn);
    if (!ctx.virtual.has(id)) return true;
  }
  while (retainedSessionSize(ctx.virtual.get(id)!, limits.maxSessionBytes) > limits.maxSessionBytes) {
    session = mutableAdmissionDraft(ctx, id)!;
    const raw = memoryVictims(session).find(hasRawBody);
    if (raw && stripAdmissionRaw(ctx, session, raw)) continue;
    const victim = memoryVictims(session, ctx.protectedIds).find(turn => !turn.inFlight);
    if (!victim) return false;
    removeAdmissionTurn(ctx, session, victim);
    if (!ctx.virtual.has(id)) return true;
  }
  return true;
}

function admissionStoreSize(virtual: ReadonlyMap<string, StoredSession>): number {
  const maxTotal = storeState.memoryLimits.maxTotalBytes;
  let total = 32 + virtual.size * 8;
  if (total > maxTotal) return maxTotal + 1;
  for (const session of virtual.values()) {
    total += retainedSessionSize(session, maxTotal - total);
    if (total > maxTotal) return maxTotal + 1;
  }
  return total;
}

function settleAdmissionSessionLimits(ctx: AdmissionContext): boolean {
  const repairDirty = () => {
    for (const id of ctx.dirty) {
      const session = ctx.virtual.get(id);
      if (session) repairMemoryDraft(session);
    }
    ctx.dirty.clear();
  };
  for (let pass = 0; pass < 3; pass++) {
    repairDirty();
    for (const id of [...ctx.virtual.keys()]) {
      if (!fitAdmissionSession(ctx, id)) return false;
    }
    if (ctx.dirty.size === 0) return true;
  }
  repairDirty();
  const { maxSessionBytes, maxTurnBytes } = storeState.memoryLimits;
  return [...ctx.virtual.values()].every(session =>
    retainedSessionSize(session, maxSessionBytes) <= maxSessionBytes
    && session.turns.every(turn => retainedTurnSize(turn, maxTurnBytes) <= maxTurnBytes));
}

function evictOneForTotalBudget(ctx: AdmissionContext): boolean {
  const ordered = [...ctx.virtual.values()].sort((a, b) => a.lastActivityAt - b.lastActivityAt);
  const rawCandidate = ordered
    .flatMap(session => memoryVictims(session).filter(hasRawBody).map(turn => ({ session, turn })))
    .sort((a, b) => (a.turn.inFlight === b.turn.inFlight ? a.turn.timestamp - b.turn.timestamp : a.turn.inFlight ? 1 : -1))[0];
  if (rawCandidate) {
    const draft = mutableAdmissionDraft(ctx, rawCandidate.session.id)!;
    const draftTurn = draft.turns.find(turn => turn.id === rawCandidate.turn.id);
    if (draftTurn && stripAdmissionRaw(ctx, draft, draftTurn)) return true;
  }
  for (const current of ordered) {
    const completed = memoryVictims(current, ctx.protectedIds).find(turn => !turn.inFlight);
    if (!completed) continue;
    const draft = mutableAdmissionDraft(ctx, current.id)!;
    const draftTurn = draft.turns.find(turn => turn.id === completed.id);
    return Boolean(draftTurn && removeAdmissionTurn(ctx, draft, draftTurn));
  }
  return false;
}

export function planMemoryAdmission(
  initialDrafts: ReadonlyMap<string, StoredSession>,
  protectedIds: ReadonlySet<string> = new Set(),
): MemoryAdmissionPlan {
  const ctx: AdmissionContext = {
    drafts: new Map(initialDrafts),
    virtual: new Map(storeState.sessions),
    evicted: new Set<string>(),
    memoryAdjusted: new Set<string>(),
    discarded: [],
    dirty: new Set<string>(),
    protectedIds,
  };
  for (const [id, draft] of ctx.drafts) {
    storeState.retainedSessionBytes.delete(draft);
    if (draft.turns.length === 0) { ctx.virtual.delete(id); ctx.evicted.add(id); }
    else ctx.virtual.set(id, draft);
  }
  if (!settleAdmissionSessionLimits(ctx)) {
    return { admitted: false, drafts: ctx.drafts, evicted: ctx.evicted, memoryAdjusted: ctx.memoryAdjusted };
  }
  while (admissionStoreSize(ctx.virtual) > storeState.memoryLimits.maxTotalBytes) {
    // With only protected or in-flight turns left, decline the new diagnostic atomically.
    if (!evictOneForTotalBudget(ctx) || !settleAdmissionSessionLimits(ctx)) {
      return { admitted: false, drafts: ctx.drafts, evicted: ctx.evicted, memoryAdjusted: ctx.memoryAdjusted };
    }
  }
  return { admitted: true, drafts: ctx.drafts, evicted: ctx.evicted, memoryAdjusted: ctx.memoryAdjusted, discarded: ctx.discarded };
}

export function applyMemoryPlan(plan: MemoryAdmissionPlan): void {
  for (const { id, turn } of plan.discarded ?? []) {
    if (hasSavedFiles(id)) storeState.evictedReceipts.hold(id, turn);
    abandonMoves(turn, storeState.memoryDivergedDiskSessions, storeState.cachedSettings.maxTurnsPerSession);
  }
  for (const id of plan.memoryAdjusted) protectSavedSnapshot(id);
  const affected = new Set([...plan.evicted, ...plan.drafts.keys()]);
  for (const id of affected) {
    const session = storeState.sessions.get(id);
    if (session) for (const turn of session.turns) forgetTurn(turn, false);
  }
  for (const id of plan.evicted) storeState.sessions.delete(id);
  for (const [id, draft] of plan.drafts) {
    if (!plan.evicted.has(id) && draft.turns.length > 0) {
      storeState.sessions.set(id, draft);
      indexSessionTurns(draft);
    }
  }
}

export function canAdmitLoadedSession(session: StoredSession): boolean {
  if (session.turns.length === 0) return false;
  for (const turn of session.turns) {
    const hadRaw = hasRawBody(turn);
    if (!fitCapturedTurn(turn)) return false;
    if (hadRaw && !hasRawBody(turn)) storeState.memoryDivergedDiskSessions.set(session.id, null);
  }
  const size = retainedSessionSize(session, storeState.memoryLimits.maxSessionBytes);
  const replacing = storeState.sessions.get(session.id);
  const replacedBytes = replacing ? retainedSessionSize(replacing) : 0;
  return size <= storeState.memoryLimits.maxSessionBytes
    && retainedStoreBytes() - replacedBytes + size + (replacing ? 0 : 8) <= storeState.memoryLimits.maxTotalBytes;
}

export function enforceMemoryRetention(): void {
  const plan = planMemoryAdmission(new Map());
  if (plan.admitted) applyMemoryPlan(plan);
}
