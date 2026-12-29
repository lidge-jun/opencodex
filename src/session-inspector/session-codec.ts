import { REDACTED_SECRET, SENSITIVE_KEY_PATTERN, redactSecretString } from "../lib/redact";
import { computeCacheCutoff, placeTurnInTree } from "./analyzer";
import { ACTIVE_WINDOW_MS, MAX_RAW_BODY_JSON_CHARS, type StoredSession } from "./store-state";
import type {
  CapturedTurn,
  CapturedTurnSummary,
  PromptBlock,
  PromptSectionHeading,
  PromptToolDefinition,
  SessionSummary,
  WireFormat,
} from "./types";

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

/** Deduplicate repeated block payloads across turns so an N-turn session persists O(N) unique content. */
export function serializeSessionV2(session: StoredSession): PersistedSessionV2 {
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
    if (text === undefined && tools === undefined && rawData === undefined && !hasHeadings) return rest;
    if (text !== undefined && tools === undefined && rawData === undefined && !hasHeadings) {
      let key = textOnlyKey.get(text);
      if (!key) { key = allocKey({ text }); textOnlyKey.set(text, key); }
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
    if (!key) { key = allocKey(blob); keyByJson.set(jsonKey, key); }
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
  return { format: 2, session: { ...sessionRest, turns: compactTurns }, blobs };
}

function hydratePersistedBlock(
  compact: CompactPromptBlock,
  blobs: Record<string, DeduplicatedBlockBlob>,
): PromptBlock {
  const { blobKey, ...rest } = compact;
  const blob = blobKey ? blobs[blobKey] : undefined;
  if (!blob) return rest as PromptBlock;
  const headings: PromptSectionHeading[] | undefined = blob.headings?.length
    ? blob.headings.map((h, idx) => ({ ...h, id: h.id ?? `${rest.id}-h-${idx}` }))
    : undefined;
  return {
    ...rest,
    ...(blob.text !== undefined ? { text: blob.text } : {}),
    ...(blob.tools !== undefined ? { tools: blob.tools } : {}),
    ...(blob.rawData !== undefined ? { rawData: blob.rawData } : {}),
    ...(headings ? { headings } : {}),
  } as PromptBlock;
}

export function deserializeSession(parsed: unknown, onLoad = true): StoredSession | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  if (rec.format === 2 && rec.session && typeof rec.session === "object" && rec.blobs && typeof rec.blobs === "object") {
    const envelope = parsed as PersistedSessionV2;
    const sess = envelope.session;
    if (typeof sess.id !== "string" || !Array.isArray(sess.turns)) return null;
    const blobs = envelope.blobs;
    const turns: CapturedTurn[] = sess.turns.map(t => ({
      ...t,
      inFlight: onLoad ? false : t.inFlight,
      blocks: Array.isArray(t.blocks) ? t.blocks.map(b => hydratePersistedBlock(b, blobs)) : [],
      ...(Array.isArray(t.responseBlocks) ? { responseBlocks: t.responseBlocks.map(b => hydratePersistedBlock(b, blobs)) } : {}),
    }));
    return { ...sess, turns };
  }
  const legacy = parsed as StoredSession;
  if (typeof legacy.id === "string" && Array.isArray(legacy.turns)) {
    for (const turn of legacy.turns) if (onLoad && turn.inFlight) turn.inFlight = false;
    return legacy;
  }
  return null;
}

export function repairTurnNumbersAndTree(turns: CapturedTurn[]): boolean {
  if (turns.length === 0) return false;
  let numbersChanged = false;
  for (let i = 1; i < turns.length; i++) {
    if (turns[i]!.turnNumber <= turns[i - 1]!.turnNumber) { numbersChanged = true; break; }
  }
  if (numbersChanged) {
    const startNum = turns[0]!.turnNumber > 0 && turns[0]!.turnNumber < 10_000 ? turns[0]!.turnNumber : 1;
    const allStuck = turns.length > 1 && turns[0]!.turnNumber === turns[turns.length - 1]!.turnNumber;
    const base = allStuck ? 1 : startNum;
    for (let i = 0; i < turns.length; i++) turns[i]!.turnNumber = base + i;
  }
  let treeChanged = false;
  const prior: CapturedTurn[] = [];
  for (const turn of turns) {
    const { tree, divergence } = placeTurnInTree(prior, turn);
    prior.push(turn);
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
    turn.cacheCutoff = computeCacheCutoff({
      blocks: turn.blocks,
      totalEstimatedTokens: turn.totalEstimatedTokens,
      usage: turn.usage,
      automaticCacheControl: turn.cacheCutoff.automaticCacheControl,
      breakpointBlockIndices: turn.blocks.filter(b => Boolean(b.cacheControl)).map(b => b.index),
    });
  }
  return numbersChanged || treeChanged;
}

export function syncSessionMetadata(session: StoredSession, updateLastActivity = false): void {
  repairTurnNumbersAndTree(session.turns);
  session.title = deriveSessionTitle(session.turns, session.id);
  session.startedAt = session.turns[0]?.timestamp ?? session.startedAt;
  if (updateLastActivity) {
    session.lastActivityAt = session.turns[session.turns.length - 1]?.timestamp ?? session.lastActivityAt;
  }
}

export function deriveSessionTitle(turns: readonly CapturedTurn[], sessionId: string): string {
  for (const turn of turns) {
    const firstUser = turn.blocks.find(b => b.kind === "user" && b.text && b.text.trim().length > 0);
    if (firstUser?.preview) return firstUser.preview.slice(0, 96);
  }
  const latest = turns[turns.length - 1];
  return latest ? `${latest.model} · ${sessionId.slice(0, 8)}` : `Session ${sessionId.slice(0, 8)}`;
}

export function isSessionActive(session: StoredSession, now: number): boolean {
  return session.turns.some(t => t.inFlight) || now - session.lastActivityAt <= ACTIVE_WINDOW_MS;
}

export function summarizeTurn(turn: CapturedTurn): CapturedTurnSummary {
  const cachedTokens = turn.usage?.cacheReadInputTokens ?? turn.usage?.cachedInputTokens;
  const lastUser = [...turn.blocks].reverse().find(b => b.kind === "user" && b.preview);
  const respBlocks = turn.responseBlocks ?? [];
  const respToolCount = respBlocks.filter(b => b.kind === "tool-call").length;
  const responsePreview = (respBlocks.find(b => b.kind === "assistant" && b.preview) ?? respBlocks.find(b => b.preview))?.preview;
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

export function summarizeSession(session: StoredSession, now = Date.now()): SessionSummary {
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
      if (typeof cached === "number" && cached >= 0) { totalCacheReadTokens += cached; cacheRateInputDenom += inp; }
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

export function sanitizeEndpointPath(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return undefined;
  }
}

export function serializeBoundedRawBody(rawBody: unknown, redact: boolean): { json?: string; truncated?: boolean } {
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
      return { json: `${text.slice(0, MAX_RAW_BODY_JSON_CHARS)}\n… [truncated ${text.length - MAX_RAW_BODY_JSON_CHARS} chars]`, truncated: true };
    }
    return { json: text };
  } catch {
    return {};
  }
}
