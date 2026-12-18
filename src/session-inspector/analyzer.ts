/**
 * Prefix divergence comparison, token-calibrated cache cutoff estimation,
 * and lightweight linear/branching tree placement for Session Inspector turns.
 */
import { canonicalJson } from "./parser";
import type {
  CacheBreakpointInfo,
  CacheCutoffEstimate,
  CapturedTurn,
  CapturedTurnUsage,
  PrefixDivergence,
  PrefixDivergenceReason,
  PromptBlock,
  SettingsDiffEntry,
  TurnTreePosition,
} from "./types";

function compareSettings(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
): SettingsDiffEntry[] {
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  const diffs: SettingsDiffEntry[] = [];
  for (const field of keys) {
    if (canonicalJson(prev[field]) !== canonicalJson(next[field])) {
      diffs.push({ field, before: prev[field], after: next[field] });
    }
  }
  return diffs;
}

function findFirstChangedToolName(prevBlock: PromptBlock, nextBlock: PromptBlock): string | undefined {
  const left = prevBlock.tools ?? [];
  const right = nextBlock.tools ?? [];
  const minLen = Math.min(left.length, right.length);
  for (let i = 0; i < minLen; i++) {
    if (left[i]!.contentHash !== right[i]!.contentHash || left[i]!.name !== right[i]!.name) {
      return right[i]!.name || left[i]!.name;
    }
  }
  if (right.length > left.length) return right[minLen]?.name;
  if (left.length > right.length) return left[minLen]?.name;
  return undefined;
}

function snippet(block: PromptBlock | undefined): string | undefined {
  if (!block) return undefined;
  if (block.kind === "tool-definitions") return `${block.label}: ${block.preview}`;
  return block.preview || block.text?.slice(0, 120);
}

/** Find the first differing non-empty line between two block texts so the inline diff pinpoints the exact edit. */
function firstChangedLineSnippets(
  prevBlock: PromptBlock | undefined,
  nextBlock: PromptBlock | undefined,
): { beforePreview?: string; afterPreview?: string } {
  if (prevBlock?.text && nextBlock?.text && prevBlock.text !== nextBlock.text) {
    const leftLines = prevBlock.text.split(/\r?\n/);
    const rightLines = nextBlock.text.split(/\r?\n/);
    const maxLen = Math.max(leftLines.length, rightLines.length);
    for (let i = 0; i < maxLen; i++) {
      const l = leftLines[i]?.trim();
      const r = rightLines[i]?.trim();
      if (l !== r) {
        return {
          ...(l ? { beforePreview: l.slice(0, 140) } : {}),
          ...(r ? { afterPreview: r.slice(0, 140) } : {}),
        };
      }
    }
  }
  return {
    beforePreview: snippet(prevBlock),
    afterPreview: snippet(nextBlock),
  };
}

/**
 * Compare two prompt blocks for prefix equivalence:
 * - Volatile billing headers (e.g. `x-anthropic-billing-header`) always match each other.
 * - Normal blocks compare by `contentHash` (which already ignores moving `cache_control` markers).
 * - Blocks reconstructed from SSE responses (which lack Anthropic's opaque thinking signatures)
 *   fall back to matching kind + tool identity + normalized text against later full resends.
 */
function blocksMatchForPrefix(left: PromptBlock, right: PromptBlock): boolean {
  if (left.section !== right.section) return false;
  if (left.volatileHeader && right.volatileHeader) return true;
  if (left.contentHash === right.contentHash) return true;
  if (left.inheritedFromThread || right.inheritedFromThread) {
    if (left.kind !== right.kind) return false;
    if (left.toolName !== right.toolName || left.toolCallId !== right.toolCallId) return false;
    if (left.kind === "tool-definitions") {
      return false; // Equal names and counts do not imply equal schemas.
    }
    const lt = (left.text ?? "").trim();
    const rt = (right.text ?? "").trim();
    return lt.length > 0 && lt === rt;
  }
  return false;
}

/** Share of message-section blocks from `parent` that still appear at the start of `current`'s messages. */
function messagePrefixOverlap(
  parentBlocks: readonly PromptBlock[],
  currentBlocks: readonly PromptBlock[],
): number {
  const leftMsgs = parentBlocks.filter(b => b.section === "messages");
  const rightMsgs = currentBlocks.filter(b => b.section === "messages");
  if (leftMsgs.length === 0) return 1;
  const minLen = Math.min(leftMsgs.length, rightMsgs.length);
  let shared = 0;
  while (shared < minLen && blocksMatchForPrefix(leftMsgs[shared]!, rightMsgs[shared]!)) shared++;
  return shared / leftMsgs.length;
}

/**
 * Compare a candidate turn's wire-ordered blocks against a parent turn's blocks.
 * Uses contentHash (which strips moving `cache_control` markers) so normal sliding
 * cache breakpoints do NOT falsely report as content divergence.
 */
export function computePrefixDivergence(
  parent: Pick<CapturedTurn, "id" | "turnNumber" | "blocks" | "settingsSnapshot" | "settingsFingerprint"> | undefined,
  current: Pick<CapturedTurn, "blocks" | "settingsSnapshot" | "settingsFingerprint">,
): PrefixDivergence {
  if (!parent) {
    return {
      status: "first",
      sharedPrefixBlocks: 0,
      parentTotalBlocks: 0,
      overlapRatio: 1,
    };
  }

  const left = parent.blocks;
  const right = current.blocks;
  const minLen = Math.min(left.length, right.length);
  let shared = 0;
  while (shared < minLen && blocksMatchForPrefix(left[shared]!, right[shared]!)) {
    shared++;
  }

  const parentTotal = left.length;
  const overlapRatio = parentTotal === 0 ? 1 : shared / parentTotal;
  const settingsDiff = parent.settingsFingerprint !== current.settingsFingerprint
    ? compareSettings(parent.settingsSnapshot, current.settingsSnapshot)
    : [];
  const settingsChanged = settingsDiff.length > 0;

  // All of parent's blocks matched in exact order
  if (shared === parentTotal) {
    if (right.length === parentTotal) {
      if (settingsChanged) {
        return {
          status: "diverged",
          parentTurnId: parent.id,
          parentTurnNumber: parent.turnNumber,
          firstDivergentBlockIndex: 0,
          firstDivergentSection: right[0]?.section,
          firstDivergentLabel: right[0]?.label,
          reason: "settings-changed",
          settingsChanged: true,
          settingsDiff,
          sharedPrefixBlocks: shared,
          parentTotalBlocks: parentTotal,
          overlapRatio,
        };
      }
      return {
        status: "equal",
        parentTurnId: parent.id,
        parentTurnNumber: parent.turnNumber,
        sharedPrefixBlocks: shared,
        parentTotalBlocks: parentTotal,
        overlapRatio: 1,
      };
    }

    // right.length > parentTotal
    const firstAdded = right[parentTotal]!;
    if (firstAdded.section === "messages" && !settingsChanged) {
      return {
        status: "append-only",
        parentTurnId: parent.id,
        parentTurnNumber: parent.turnNumber,
        sharedPrefixBlocks: shared,
        parentTotalBlocks: parentTotal,
        overlapRatio: 1,
      };
    }
    const reason: PrefixDivergenceReason = settingsChanged
      ? "settings-changed"
      : firstAdded.section === "tools"
        ? "tools-changed"
        : "system-changed";
    return {
      status: "diverged",
      parentTurnId: parent.id,
      parentTurnNumber: parent.turnNumber,
      firstDivergentBlockIndex: parentTotal,
      firstDivergentSection: firstAdded.section,
      firstDivergentLabel: firstAdded.label,
      reason,
      ...(settingsChanged ? { settingsChanged: true, settingsDiff } : {}),
      afterPreview: snippet(firstAdded),
      sharedPrefixBlocks: shared,
      parentTotalBlocks: parentTotal,
      overlapRatio,
    };
  }

  // Divergence occurred at index `shared`
  const prevBlock = left[shared];
  const nextBlock = right[shared];

  let reason: PrefixDivergenceReason;
  if (!nextBlock) {
    // Current turn is strictly shorter than parent (truncated / compacted / rewound)
    reason = right.length < Math.floor(parentTotal * 0.65) ? "compacted" : "message-removed";
  } else if (nextBlock.section === "tools" || prevBlock?.section === "tools") {
    reason = "tools-changed";
  } else if (nextBlock.section === "system" || nextBlock.section === "instructions"
    || prevBlock?.section === "system" || prevBlock?.section === "instructions") {
    reason = "system-changed";
  } else if (right.length < Math.floor(parentTotal * 0.65)) {
    reason = "compacted";
  } else {
    reason = "message-edited";
  }

  const firstDivergentToolName = prevBlock?.kind === "tool-definitions" && nextBlock?.kind === "tool-definitions"
    ? findFirstChangedToolName(prevBlock, nextBlock)
    : undefined;

  const diffPreviews = firstChangedLineSnippets(prevBlock, nextBlock);
  return {
    status: "diverged",
    parentTurnId: parent.id,
    parentTurnNumber: parent.turnNumber,
    firstDivergentBlockIndex: Math.min(shared, Math.max(0, right.length - 1)),
    firstDivergentSection: nextBlock?.section ?? prevBlock?.section,
    firstDivergentLabel: nextBlock?.label ?? prevBlock?.label,
    ...(firstDivergentToolName ? { firstDivergentToolName } : {}),
    reason,
    ...(settingsChanged ? { settingsChanged: true, settingsDiff } : {}),
    ...(diffPreviews.beforePreview ? { beforePreview: diffPreviews.beforePreview } : {}),
    ...(diffPreviews.afterPreview ? { afterPreview: diffPreviews.afterPreview } : {}),
    sharedPrefixBlocks: shared,
    parentTotalBlocks: parentTotal,
    overlapRatio,
  };
}

/**
 * Estimate where the cache read cutoff landed in the wire-ordered prompt blocks,
 * calibrated against reported total input tokens when available.
 */
export function computeCacheCutoff(input: {
  blocks: PromptBlock[];
  totalEstimatedTokens: number;
  usage?: CapturedTurnUsage;
  automaticCacheControl?: CacheBreakpointInfo;
  breakpointBlockIndices: number[];
}): CacheCutoffEstimate {
  const cachedTokens = input.usage?.cacheReadInputTokens ?? input.usage?.cachedInputTokens ?? 0;
  const cacheWriteTokens = input.usage?.cacheCreationInputTokens;
  const totalInputTokens = input.usage?.inputTokens;
  const hitRate = totalInputTokens && totalInputTokens > 0 && cachedTokens >= 0
    ? Math.min(1, Math.max(0, cachedTokens / totalInputTokens))
    : undefined;

  const base: CacheCutoffEstimate = {
    cachedTokens,
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(totalInputTokens !== undefined ? { totalInputTokens } : {}),
    ...(hitRate !== undefined ? { hitRate } : {}),
    confidence: cachedTokens > 0 ? "reported" : "none",
    ...(input.automaticCacheControl ? { automaticCacheControl: input.automaticCacheControl } : {}),
    breakpointBlockIndices: [...input.breakpointBlockIndices],
  };

  if (cachedTokens <= 0 || input.blocks.length === 0 || input.totalEstimatedTokens <= 0) {
    return base;
  }

  // Calibrate cumulative heuristic token estimates against reported total input tokens
  // so the cutoff line aligns cleanly with the real tokenizer's density.
  const rawScale = totalInputTokens && totalInputTokens > 0
    ? totalInputTokens / input.totalEstimatedTokens
    : 1;
  const scale = Math.min(2.2, Math.max(0.45, rawScale));

  let prevScaled = 0;
  for (let i = 0; i < input.blocks.length; i++) {
    const block = input.blocks[i]!;
    const scaledCum = block.cumulativeEstimatedTokens * scale;
    if (scaledCum >= cachedTokens) {
      const span = Math.max(1, scaledCum - prevScaled);
      const pct = Math.min(100, Math.max(0, Math.round(((cachedTokens - prevScaled) / span) * 100)));
      return {
        ...base,
        estimatedCutoffBlockIndex: i,
        estimatedCutoffPercentInBlock: pct,
      };
    }
    prevScaled = scaledCum;
  }

  return {
    ...base,
    estimatedCutoffBlockIndex: input.blocks.length - 1,
    estimatedCutoffPercentInBlock: 100,
  };
}

/**
 * Place a new turn in the lightweight session tree:
 * - Normal append-only turns or small tweaks stay on the straight main trunk.
 * - Significant forks / rewinds (matching an earlier turn much better than the previous turn)
 *   branch visually off their true ancestor turn.
 * - Context compactions keep the main trunk continuous with a `compacted` branch marker.
 */
export function placeTurnInTree(
  existingTurns: readonly CapturedTurn[],
  candidate: Pick<CapturedTurn, "blocks" | "settingsSnapshot" | "settingsFingerprint" | "continuation" | "replayParentTurnId">,
): { tree: TurnTreePosition; divergence: PrefixDivergence } {
  const link = candidate.continuation;
  const parentId = link?.parentTurnId ?? candidate.replayParentTurnId;
  const parent = parentId ? existingTurns.find(t => t.id === parentId) : undefined;
  if (!existingTurns.length || ((link || parentId) && !parent)) {
    return {
      tree: {
        parentTurnId: null,
        branchId: "main",
        branchDepth: 0,
        isBranchPoint: false,
      },
      divergence: computePrefixDivergence(undefined, candidate),
    };
  }

  if (parent) return placeOnParent(existingTurns, parent, computePrefixDivergence(parent, candidate));

  const prev = existingTurns[existingTurns.length - 1]!;
  const prevDiv = computePrefixDivergence(prev, candidate);

  // 1. Exact direct continuation of the immediately preceding turn -> stay straight on its branch.
  if (prevDiv.status === "append-only" || prevDiv.status === "equal") {
    return {
      tree: {
        parentTurnId: prev.id,
        branchId: prev.tree.branchId,
        branchDepth: prev.tree.branchDepth,
        isBranchPoint: false,
      },
      divergence: prevDiv,
    };
  }

  // 2. Scan earlier turns BEFORE assuming compaction or divergence, so interleaved branches
  //    or genuine rewinds attach cleanly to their true matching ancestor instead of falsely
  //    flagging a cache break / compaction against an unrelated immediately preceding turn.
  let bestAncestor: CapturedTurn | null = null;
  let bestAncestorDiv: PrefixDivergence | null = null;
  let bestScore = -1;
  for (let i = existingTurns.length - 2; i >= 0; i--) {
    const turn = existingTurns[i]!;
    const div = computePrefixDivergence(turn, candidate);
    const exactBonus = div.status === "append-only" || div.status === "equal" ? 1_000_000 : 0;
    const score = exactBonus + div.sharedPrefixBlocks * 100 + Math.round(div.overlapRatio * 100);
    if (score > bestScore) {
      bestScore = score;
      bestAncestor = turn;
      bestAncestorDiv = div;
    }
  }

  const bestIsExact = bestAncestorDiv !== null
    && (bestAncestorDiv.status === "append-only" || bestAncestorDiv.status === "equal");
  const bestClearlyBeatsPrev = bestAncestor !== null && bestAncestorDiv !== null && (
    bestIsExact
    || (bestAncestorDiv.overlapRatio >= 0.75 && prevDiv.overlapRatio < 0.75)
    || (bestAncestorDiv.sharedPrefixBlocks > prevDiv.sharedPrefixBlocks + 2 && bestAncestorDiv.overlapRatio >= 0.6)
  );

  if (bestClearlyBeatsPrev && bestAncestor && bestAncestorDiv) {
    return placeOnParent(existingTurns, bestAncestor, bestAncestorDiv);
  }

  // 3. Minor in-place edit on the immediately preceding turn -> stay on the same branch line
  //    while flagging the cache-break badge.
  const msgOverlap = messagePrefixOverlap(prev.blocks, candidate.blocks);
  const isMinorChange =
    prevDiv.overlapRatio >= 0.75
    || msgOverlap >= 0.75
    || prev.blocks.length < 4
    || (prevDiv.sharedPrefixBlocks >= prev.blocks.length - 1);

  if (isMinorChange) {
    return {
      tree: {
        parentTurnId: prev.id,
        branchId: prev.tree.branchId,
        branchDepth: prev.tree.branchDepth,
        isBranchPoint: false,
      },
      divergence: prevDiv,
    };
  }

  // 4. Compaction: context shrank significantly from a long session — stay on main trunk so
  //    the rest of the session continues cleanly down the center line.
  if (prevDiv.reason === "compacted" && candidate.blocks.length < prev.blocks.length * 0.65) {
    return {
      tree: {
        parentTurnId: prev.id,
        branchId: "main",
        branchDepth: 0,
        isBranchPoint: false,
        branchReason: "compacted",
      },
      divergence: prevDiv,
    };
  }

  // 5. Major context rewrite without an earlier matching ancestor
  return {
    tree: {
      parentTurnId: prev.id,
      branchId: `branch-${prev.turnNumber}`,
      branchDepth: Math.min(2, prev.tree.branchDepth + 1),
      isBranchPoint: true,
      branchReason: "diverged",
    },
    divergence: prevDiv,
  };
}

function placeOnParent(existing: readonly CapturedTurn[], parent: CapturedTurn, divergence: PrefixDivergence) {
  const children = existing.filter(t => t.tree.parentTurnId === parent.id).length;
  const tree: TurnTreePosition = {
    parentTurnId: parent.id,
    branchId: children ? `branch-${parent.turnNumber}-${children + 1}` : parent.tree.branchId,
    branchDepth: parent.tree.branchDepth + (children ? 1 : 0),
    isBranchPoint: children > 0,
    ...(children ? { branchReason: "fork" } : {}),
  };
  return { tree, divergence };
}
