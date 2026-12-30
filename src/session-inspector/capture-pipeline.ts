import { computeCacheCutoff, placeTurnInTree } from "./analyzer";
import { anonymousSessionId, inspectorIdentity, linkedSession, resolveAgent, uniqueParent, type InspectorIdentity } from "./lineage";
import { cloneSessionForMutation, dropTurn, protectSavedSnapshot, repairMemoryDraft, trimSessionRawBodies } from "./memory-budget";
import type { parsePromptPayload } from "./parser";
import { deriveSessionTitle, repairTurnNumbersAndTree, sanitizeEndpointPath } from "./session-codec";
import { editSavedTurns, finishSnapshotMove, persistSession, releaseMove, returningSourceCovered } from "./snapshot-persistence";
import { fingerprint, lostRawInput, movedFrom, type Move, type MovingTurn } from "./snapshot-reconcile";
import { MAX_RAW_BODY_TURNS_PER_SESSION, newReadBudget, storeState, type StoredSession } from "./store-state";
import { linkEvidence, resolveTurnContext } from "./thread-reconstruct";
import type { CapturedTurn } from "./types";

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

export interface ResolvedCaptureTarget {
  sessionId: string;
  session: StoredSession;
  previous?: StoredSession;
  oldIndex: number;
  old?: CapturedTurn;
  replacing: boolean;
  replayId?: string;
  evidence: ReturnType<typeof linkEvidence>;
  context: ReturnType<typeof parsePromptPayload> & { provider: string; client?: string };
}

export function resolveCaptureTargetSession(
  input: CaptureTurnInput,
  parsed: ReturnType<typeof parsePromptPayload>,
  now: number,
): ResolvedCaptureTarget | null {
  const existingPending = storeState.pendingByRequestId.get(input.requestId);
  const previous = existingPending ? storeState.sessions.get(existingPending.sessionId) : undefined;
  const oldIndex = previous?.turns.findIndex(t => t.id === input.requestId) ?? -1;
  const old = previous?.turns[oldIndex];
  if (old?.payloadSource === "outbound" && input.payloadSource === "inbound-fallback") return null;

  const identity = input.ingress ?? inspectorIdentity(new Headers(input.headers));
  const conversation = input.conversationId === identity.promotedConversationId
    ? undefined : input.conversationId?.trim().slice(0, 64) || undefined;
  const serverConversation = parsed.requestMetadata.conversationDigest;
  const rootId = conversation ?? identity.root
    ?? (typeof serverConversation === "string" ? "conv-" + serverConversation : undefined);
  const context = { ...parsed, provider: input.provider, client: input.client };
  const evidence = linkEvidence(context);
  const replayId = !parsed.continuationHint ? input.replayedResponseId : undefined;
  if (replayId) evidence.previousResponseId = replayId;
  const agent = resolveAgent(storeState.sessions, identity, rootId);
  const sessionId = agent?.id ?? (previous?.subagentThreadId ? previous.id : undefined)
    ?? (identity.ownThread ? rootId : undefined)
    ?? linkedSession(storeState.sessions, evidence, now, rootId) ?? rootId
    ?? previous?.id ?? anonymousSessionId(storeState.sessions.values(), parsed.blocks, evidence, now);

  let session = storeState.sessions.get(sessionId);
  if (!session) {
    if (!storeState.memoryDivergedDiskSessions.has(sessionId)) protectSavedSnapshot(sessionId);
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
  return { sessionId, session, previous, oldIndex, old, replacing: previous === session && old !== undefined, replayId, evidence, context };
}

export function buildCapturedTurn(
  input: CaptureTurnInput,
  parsed: ReturnType<typeof parsePromptPayload>,
  rawSerialized: { json?: string; truncated?: boolean },
  target: ResolvedCaptureTarget,
  now: number,
): CapturedTurn {
  const prior = target.replacing ? target.session.turns.slice(0, target.oldIndex) : target.session.turns;
  const replayParentTurnId = target.replayId ? uniqueParent(prior, target.evidence)?.id : undefined;
  const reconstructed = target.replayId ? undefined : resolveTurnContext(target.context, prior);
  const effective = reconstructed ?? parsed;
  const continuation = reconstructed?.continuation;
  const { tree, divergence } = placeTurnInTree(prior, {
    blocks: effective.blocks, continuation, replayParentTurnId,
    settingsSnapshot: parsed.settingsSnapshot, settingsFingerprint: parsed.settingsFingerprint,
  });
  return {
    id: input.requestId,
    turnNumber: target.replacing ? target.old!.turnNumber : (target.session.turns.at(-1)?.turnNumber ?? 0) + 1,
    timestamp: target.old?.timestamp ?? now,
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
      blocks: effective.blocks, totalEstimatedTokens: effective.totalEstimatedTokens,
      automaticCacheControl: parsed.automaticCacheControl, breakpointBlockIndices: effective.breakpointBlockIndices,
    }),
    tree,
    ...(rawSerialized.json ? { rawBodyJson: rawSerialized.json } : {}),
    ...(rawSerialized.truncated ? { rawBodyTruncated: true } : {}),
  };
}

export function buildCaptureDrafts(
  input: CaptureTurnInput,
  target: ResolvedCaptureTarget,
  turn: CapturedTurn,
  now: number,
): Map<string, StoredSession> | null {
  const logicalDrafts = new Map<string, StoredSession>();
  const targetDraft: StoredSession = storeState.sessions.has(target.sessionId)
    ? cloneSessionForMutation(target.session) : { ...target.session, turns: [] };
  if (target.replacing) {
    const idx = targetDraft.turns.findIndex(candidate => candidate.id === target.old!.id);
    if (idx < 0) return null;
    targetDraft.turns[idx] = turn;
    if (idx + 1 < targetDraft.turns.length) {
      repairTurnNumbersAndTree(targetDraft.turns);
      for (const candidate of targetDraft.turns) storeState.retainedTurnBytes.delete(candidate);
    }
  } else targetDraft.turns.push(turn);
  trimSessionRawBodies(targetDraft, MAX_RAW_BODY_TURNS_PER_SESSION);
  targetDraft.lastActivityAt = now;
  if (input.client && !targetDraft.client) targetDraft.client = input.client;
  targetDraft.title = deriveSessionTitle(targetDraft.turns, targetDraft.id);
  storeState.retainedSessionBytes.delete(targetDraft);
  logicalDrafts.set(targetDraft.id, targetDraft);

  if (!target.replacing && target.old && target.previous) {
    const sourceDraft = cloneSessionForMutation(target.previous);
    const sourceOld = sourceDraft.turns.find(candidate => candidate.id === target.old!.id);
    if (!sourceOld || !dropTurn(sourceDraft, sourceOld)) return null;
    if (sourceDraft.turns.length > 0) {
      sourceDraft.lastActivityAt = Math.max(...sourceDraft.turns.map(candidate => candidate.completedAt ?? candidate.timestamp));
      repairMemoryDraft(sourceDraft);
    }
    logicalDrafts.set(sourceDraft.id, sourceDraft);
  }
  return logicalDrafts;
}

export function settleCapturedMoveOnDisk(
  target: ResolvedCaptureTarget,
  turn: CapturedTurn,
  origins: Move[] | undefined,
  memoryAdjusted: ReadonlySet<string>,
): void {
  for (const move of origins ?? []) {
    if (move.source !== target.sessionId) continue;
    const guard = storeState.memoryDivergedDiskSessions.get(target.sessionId);
    if (guard && guard.token === move.token) {
      releaseMove(move, guard.count > 1 || returningSourceCovered(target.sessionId));
    }
  }
  const destination = storeState.sessions.get(target.sessionId);
  const saved = Boolean(destination) && !memoryAdjusted.has(target.sessionId)
    && persistSession(destination!, target.replacing ? undefined : target.previous?.id)
    && destination!.turns.some(candidate => candidate.id === turn.id && (!target.old || !lostRawInput(target.old, candidate)));
  if (target.replacing || !target.old || !target.previous) return;

  const prevId = target.previous.id;
  const alreadyProtected = storeState.memoryDivergedDiskSessions.has(prevId);
  finishSnapshotMove(prevId, saved, memoryAdjusted);
  if (!storeState.memoryDivergedDiskSessions.has(prevId)) return;
  const moved = destination?.turns.find(t => t.id === turn.id) as MovingTurn | undefined;
  if (!moved) return;
  if (!alreadyProtected && !memoryAdjusted.has(prevId)) {
    storeState.memoryDivergedDiskSessions.set(prevId, { token: Symbol(), count: 0 });
  }
  const guard = storeState.memoryDivergedDiskSessions.get(prevId);
  if (guard) guard.count++;
  const move: Move = {
    source: prevId, id: target.old.id, timestamp: target.old.timestamp,
    payloadSource: target.old.payloadSource, token: guard?.token, tag: fingerprint(prevId, target.old), saved,
  };
  if (!saved || !editSavedTurns(prevId, newReadBudget(), { move, destination: moved })) {
    moved[movedFrom] = [...(moved[movedFrom] ?? []), move];
  }
}
