/**
 * Server-side thread / incremental delta reconstruction for Session Inspector.
 *
 * Modern clients such as Claude Code (`anthropic-beta: message-threads-2026-08-12`,
 * `body.thread = { type: "continue", previous_message_id }`) and OpenAI Responses
 * (`body.previous_response_id`) omit previously sent tools, system prompts, and prior
 * messages on continuation turns because the upstream server holds thread state.
 *
 * This module:
 * 1. Normalizes volatile per-turn billing headers (`x-anthropic-billing-header: ...`)
 *    so changing `cch=` hashes never masquerade as system-prompt cache breaks.
 * 2. Reconstructs the full effective wire-ordered context for delta turns from the
 *    parent turn's blocks + captured model response blocks, resolving tool-result names
 *    from prior tool calls while tagging inherited vs newly sent delta blocks.
 */
import { orphanResultIds, uniqueParent, type LinkEvidence } from "./lineage";
import {
  ANTHROPIC_BILLING_HEADER_HASH,
  extractTurnContinuationHint,
  isAnthropicBillingHeaderText,
} from "./parser";
import type {
  CapturedTurn,
  PromptBlock,
  PromptBlockSection,
  TurnContinuationMetadata,
  WireFormat,
} from "./types";

export function isVolatileBillingBlock(block: PromptBlock): boolean {
  return Boolean(block.volatileHeader)
    || (block.section === "system" && isAnthropicBillingHeaderText(block.text));
}

/**
 * Normalize `x-anthropic-billing-header:` blocks on legacy or un-normalized turns so they
 * get a stable `contentHash`, `volatileHeader: true`, clean `"Billing Header"` label, and
 * non-shifted numbering on the real system prompt blocks.
 */
export function normalizeBillingHeaderBlocks(blocks: PromptBlock[]): { blocks: PromptBlock[]; changed: boolean } {
  let hasBilling = false;
  let changed = false;
  for (const b of blocks) {
    if (isVolatileBillingBlock(b)) {
      hasBilling = true;
      if (!b.volatileHeader || b.label !== "Billing Header" || b.contentHash !== ANTHROPIC_BILLING_HEADER_HASH) {
        changed = true;
      }
    }
  }
  if (!hasBilling) return { blocks, changed: false };

  const realSysBlocks = blocks.filter(b => b.section === "system" && !isVolatileBillingBlock(b));
  const realSysCount = realSysBlocks.length;
  let realSysIdx = 0;

  const updated = blocks.map(b => {
    if (isVolatileBillingBlock(b)) {
      if (b.volatileHeader && b.label === "Billing Header" && b.contentHash === ANTHROPIC_BILLING_HEADER_HASH) {
        return b;
      }
      changed = true;
      return {
        ...b,
        label: "Billing Header",
        contentHash: ANTHROPIC_BILLING_HEADER_HASH,
        volatileHeader: true,
      };
    }
    if (b.section === "system") {
      const expectedLabel = realSysCount > 1 ? `System #${++realSysIdx}` : "System";
      if (b.label !== expectedLabel && /^System(?:\s+#\d+)?$/.test(b.label)) {
        changed = true;
        return { ...b, label: expectedLabel };
      }
      return b;
    }
    return b;
  });

  return { blocks: changed ? updated : blocks, changed };
}

function cloneWithInherited(block: PromptBlock, overrides?: Partial<PromptBlock>): PromptBlock {
  const { cacheControl: _dropStaleBp, ...rest } = block;
  return {
    ...rest,
    ...overrides,
    inheritedFromThread: true,
  };
}

function sameMessage(a: PromptBlock, b: PromptBlock): boolean {
  if (a.kind !== b.kind || a.toolCallId !== b.toolCallId) return false;
  if (a.contentHash === b.contentHash) return true;
  if (a.truncated || b.truncated || !a.text || !b.text) return false;
  return a.text.trim() === b.text.trim() && a.toolName === b.toolName;
}

/** A bridge can replay all input or repeat the trailing assistant/tool calls. Keep wire copies. */
function inheritedHistory(parent: CapturedTurn, delta: readonly PromptBlock[]): PromptBlock[] {
  const prior = parent.blocks.filter(b => b.section === "messages");
  const reply = parent.responseBlocks ?? [];
  const history = [...prior, ...reply];
  // A single repeated user utterance is a legitimate new message.
  if (prior.length && delta.length > prior.length && prior.every((b, i) => sameMessage(b, delta[i]!))
    && (prior.length > 1 || (reply.length && sameMessage(reply[0]!, delta[prior.length]!)))) return [];
  let overlap = Math.min(reply.length, delta.length);
  while (overlap > 0) {
    const first = history[history.length - overlap]!;
    if ((first.kind === "assistant" || first.kind === "tool-call" || first.kind === "thinking")
      && history.slice(-overlap).every((b, i) => sameMessage(b, delta[i]!))) break;
    overlap--;
  }
  return history.slice(0, history.length - overlap).map(b => cloneWithInherited(b, { section: "messages" }));
}

function reindexBlocks(rawBlocks: PromptBlock[]): {
  blocks: PromptBlock[];
  totalEstimatedTokens: number;
  breakpointBlockIndices: number[];
} {
  const sectionCounters: Record<PromptBlockSection, number> = {
    tools: 0,
    system: 0,
    instructions: 0,
    messages: 0,
    response: 0,
  };
  let cumulative = 0;
  const breakpointBlockIndices: number[] = [];

  const blocks: PromptBlock[] = rawBlocks.map((block, index) => {
    const id = `blk-${index}`;
    const sectionIndex = sectionCounters[block.section]++;
    cumulative += block.estimatedTokens;
    if (block.cacheControl) breakpointBlockIndices.push(index);
    const headings = block.headings?.length
      ? block.headings.map((h, hIdx) => ({ ...h, id: `${id}-h-${hIdx}` }))
      : undefined;
    return {
      ...block,
      id,
      index,
      sectionIndex,
      ...(headings ? { headings } : {}),
      cumulativeEstimatedTokens: cumulative,
    };
  });

  return { blocks, totalEstimatedTokens: cumulative, breakpointBlockIndices };
}

export interface ReconstructedThreadResult {
  blocks: PromptBlock[];
  totalEstimatedTokens: number;
  breakpointBlockIndices: number[];
  continuation: TurnContinuationMetadata;
}

/**
 * Reconstruct the full wire-ordered prompt blocks for a server-side thread continuation turn
 * by combining `parentTurn.blocks` + `parentTurn.responseBlocks` with the newly sent `deltaBlocks`.
 */
export function reconstructThreadContinuation(input: {
  parentTurn: CapturedTurn;
  deltaBlocks: PromptBlock[];
  wireFormat: WireFormat;
  mode: TurnContinuationMetadata["mode"];
  threadBeta?: boolean;
  previousResponseId?: string;
}): ReconstructedThreadResult {
  const parentNorm = normalizeBillingHeaderBlocks(input.parentTurn.blocks).blocks;
  const deltaNorm = normalizeBillingHeaderBlocks(input.deltaBlocks).blocks;

  // Anthropic threads retain system and tools. Responses chains history items only.
  const inheritSettings = input.wireFormat === "anthropic" && (input.mode === "anthropic-thread"
    || (input.mode === "inferred-delta" && input.threadBeta));
  const section = (match: (b: PromptBlock) => boolean) => {
    const current = deltaNorm.filter(match);
    return current.length || !inheritSettings ? current : parentNorm.filter(match).map(b => cloneWithInherited(b));
  };
  const mergedTools = section(b => b.section === "tools");
  const mergedBilling = section(isVolatileBillingBlock);
  const mergedRealSys = section(b =>
    (b.section === "system" || b.section === "instructions") && !isVolatileBillingBlock(b));
  const deltaMessagesRaw = deltaNorm.filter(b => b.section === "messages");
  const parentMessages = inheritedHistory(input.parentTurn, deltaMessagesRaw);

  const toolCallNames = new Map<string, string>();
  for (const b of [...parentMessages, ...deltaMessagesRaw]) {
    if (b.kind === "tool-call" && b.toolCallId && b.toolName) {
      toolCallNames.set(b.toolCallId, b.toolName);
    }
  }

  const deltaMessages = deltaMessagesRaw.map(b => {
    if (b.kind === "tool-result" && b.toolCallId && (!b.toolName || b.toolName === "tool")) {
      const resolved = toolCallNames.get(b.toolCallId);
      if (resolved) {
        return {
          ...b,
          toolName: resolved,
          label: b.label.replace("Tool Result: tool", () => "Tool Result: " + resolved),
        };
      }
    }
    return b;
  });

  const mergedMessages = [...parentMessages, ...deltaMessages];

  // Assemble in exact wire order
  const ordered = input.wireFormat === "openai-responses" || input.wireFormat === "openai-chat"
    ? [...mergedBilling, ...mergedRealSys, ...mergedTools, ...mergedMessages]
    : [...mergedTools, ...mergedBilling, ...mergedRealSys, ...mergedMessages];

  const { blocks, totalEstimatedTokens, breakpointBlockIndices } = reindexBlocks(ordered);
  const inheritedBlockCount = blocks.filter(b => b.inheritedFromThread).length;
  const deltaBlockCount = blocks.filter(b => !b.inheritedFromThread && !b.volatileHeader).length;

  return {
    blocks,
    totalEstimatedTokens,
    breakpointBlockIndices,
    continuation: {
      mode: input.mode,
      parentTurnId: input.parentTurn.id,
      ...((input.parentTurn.continuation?.incomplete || !input.parentTurn.responseBlocks?.length)
        ? { incomplete: true } : {}),
      ...(input.previousResponseId ? { previousResponseId: input.previousResponseId } : {}),
      inheritedBlockCount,
      deltaBlockCount,
    },
  };
}

type ContextInput = Pick<CapturedTurn, "wireFormat" | "requestMetadata" | "blocks" | "provider" | "wireProvider" | "client">;

export function linkEvidence(input: ContextInput): LinkEvidence {
  const hint = extractTurnContinuationHint(input.requestMetadata, input.wireFormat);
  return {
    provider: input.wireProvider ?? input.provider, client: input.client, wireFormat: input.wireFormat,
    previousResponseId: hint?.previousResponseId,
    resultIds: hint?.threadCreate ? [] : orphanResultIds(input.blocks),
  };
}

/** Live capture and cold repair must make exactly the same decision about the predecessor. */
export function resolveTurnContext(input: ContextInput, prior: readonly CapturedTurn[]): ReconstructedThreadResult | undefined {
  const hint = extractTurnContinuationHint(input.requestMetadata, input.wireFormat);
  if (hint?.threadCreate) return;
  const link = linkEvidence(input);
  const conversation = input.requestMetadata.conversationDigest;
  const mode = hint?.mode ?? (conversation ? "openai-conversation" : link.resultIds.length ? "inferred-delta" : undefined);
  if (!mode) return;

  let parent = uniqueParent(prior, link);
  if (!parent && mode === "openai-conversation" && !link.resultIds.length) {
    const previous = prior.at(-1);
    if (previous && !previous.inFlight && (previous.wireProvider ?? previous.provider) === link.provider
      && previous.requestMetadata.conversationDigest === conversation && (previous.status ?? 200) < 400) parent = previous;
  }
  if (!parent) {
    const raw = reindexBlocks(input.blocks);
    return {
      ...raw,
      continuation: {
        mode, previousResponseId: link.previousResponseId, incomplete: true, inheritedBlockCount: 0,
        deltaBlockCount: input.blocks.filter(b => !b.volatileHeader).length,
      },
    };
  }
  const headers = input.requestMetadata._headers as Record<string, unknown> | undefined;
  const beta = headers?.["anthropic-beta"];
  return reconstructThreadContinuation({
    parentTurn: parent, deltaBlocks: input.blocks, mode, wireFormat: input.wireFormat,
    previousResponseId: link.previousResponseId,
    threadBeta: typeof beta === "string" && beta.toLowerCase().includes("message-threads"),
  });
}

/** Re-evaluate only legacy or unresolved links. Preserve already materialized, evicted history. */
export function repairSessionThreadContinuations(turns: CapturedTurn[], updatedParentId?: string): boolean {
  let changed = false;
  const updated = new Set(updatedParentId ? [updatedParentId] : []);
  const prior: CapturedTurn[] = [];
  for (const turn of turns) {
    const norm = normalizeBillingHeaderBlocks(turn.blocks);
    if (norm.changed) {
      turn.blocks = norm.blocks;
      changed = true;
    }
    const link = turn.continuation;
    // If an ancestor arrived out of order, propagate its repaired history down the chain.
    const refresh = link?.parentTurnId && link.incomplete && updated.has(link.parentTurnId);
    if (!turn.replayParentTurnId && (!link?.parentTurnId || refresh) && !(link?.inheritedBlockCount && !prior.length)) {
      const blocks = link ? turn.blocks.filter(b => !b.inheritedFromThread) : turn.blocks;
      const result = resolveTurnContext({ ...turn, blocks }, prior);
      if (result && (!link?.incomplete || result.continuation.parentTurnId)) {
        turn.blocks = result.blocks;
        turn.totalEstimatedTokens = result.totalEstimatedTokens;
        turn.continuation = result.continuation;
        updated.add(turn.id);
        changed = true;
      } else if (!result && link?.mode === "inferred-delta") {
        // Older versions treated the beta capability alone as evidence of a delta.
        const raw = reindexBlocks(blocks);
        turn.blocks = raw.blocks;
        turn.totalEstimatedTokens = raw.totalEstimatedTokens;
        delete turn.continuation;
        changed = true;
      }
    }
    prior.push(turn);
  }
  return changed;
}
