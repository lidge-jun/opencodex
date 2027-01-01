import type { OcxParsedRequest, OcxToolCall, OcxToolResultMessage } from "../../types";
import {
  MAX_ACP_PROMPT_BYTES,
  UnsupportedAcpMediaError,
  acpSystemPromptText,
  clipBodyPreservingMarkers,
  ACP_TRUNCATION_NOTICE,
  isCodexMetadataUserText,
  fenceBody,
  fenceSection,
} from "./prompt";

const MIN_CLIPPED_BLOCK_BYTES = 256;

export interface AcpPromptStats {
  ingressBytes: number; promptBytes: number; budgetBytes: number; blocksTotal: number;
  blocksKept: number; blocksDropped: number; blocksClipped: number;
  latestUserPreserved: boolean; latestUserClipped: boolean; images: number;
}

interface AssistantCallSection { header: string; args: string }
interface AssistantCallParts { prose: string; calls: readonly AssistantCallSection[] }
interface PromptBlock {
  text: string;
  bytes: number;
  priority: boolean;
  callIds?: readonly string[];
  assistantCalls?: AssistantCallParts;
  toolCallId?: string;
}

interface CollectedBlocks {
  blocks: PromptBlock[];
  latestUserBlock: number;
  pairedCallOfResult: Map<number, number>;
  resultBlocksByCallBlock: Map<number, number[]>;
}

function toolResultText(content: OcxToolResultMessage["content"] | undefined): string {
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  return content.map(part =>
    part.type === "text" || part.type === "document" || part.type === "audio"
      ? part.text
      : part.type === "image" ? "[image]" : part.type === "video" ? "[video]" : "",
  ).join("\n");
}

// Clip an assistant block carrying tool calls while keeping every `[call ... id=...]` header intact.
function clipAssistantCallBlock(
  parts: AssistantCallParts,
  limitBytes: number,
  imagePattern?: RegExp,
): string | undefined {
  const headers = parts.calls.map(call => call.header + "\n");
  const minimum = headers.reduce((bytes, header) => bytes + Buffer.byteLength(header) + 2, Buffer.byteLength("[Assistant]\n") - 2);
  const omitted = "[arguments omitted]";
  const omittedBytes = Buffer.byteLength(omitted);
  const costs = parts.calls.map(call => Buffer.byteLength(call.args));
  const reserved = costs.reduce((sum, cost) => sum + Math.min(cost, omittedBytes), 0);
  let spare = limitBytes - minimum - reserved;
  if (spare < 0) return undefined;
  const args = parts.calls.map((call, index) => {
    const extra = Math.max(0, costs[index]! - omittedBytes);
    if (extra > spare) return omitted;
    spare -= extra;
    return call.args;
  });
  const sections = headers.map((header, index) => header + args[index]);
  if (parts.prose && spare >= 27) sections.unshift(clipBodyPreservingMarkers(parts.prose, spare - 2, imagePattern));
  return "[Assistant]\n" + sections.join("\n\n");
}

function tryClipBoundaryBlock(
  text: string,
  limitBytes: number,
  imagePattern?: RegExp,
  assistantCalls?: AssistantCallParts,
): string | undefined {
  if (limitBytes < MIN_CLIPPED_BLOCK_BYTES) return undefined;
  try {
    return assistantCalls
      ? clipAssistantCallBlock(assistantCalls, limitBytes, imagePattern)
      : clipBodyPreservingMarkers(text, limitBytes, imagePattern);
  } catch (error) {
    if (error instanceof UnsupportedAcpMediaError) return undefined;
    throw error;
  }
}

function extractUserText(message: OcxParsedRequest["context"]["messages"][number]): string {
  if (message.role !== "user") return "";
  if (typeof message.content === "string") return message.content;
  return message.content.map(part => (part.type === "text" ? part.text : "")).filter(Boolean).join("\n");
}

function userAnchors(messages: OcxParsedRequest["context"]["messages"]) {
  const hasUserText = (m: OcxParsedRequest["context"]["messages"][number]) => m.role === "user" && extractUserText(m).trim().length > 0;
  const isSubstantiveUser = (m: OcxParsedRequest["context"]["messages"][number]) => {
    if (m.role !== "user") return false;
    const text = extractUserText(m);
    return text.trim().length > 0 && !isCodexMetadataUserText(text);
  };
  const latestSubstantiveUser = messages.findLastIndex(isSubstantiveUser);
  const latestUser = latestSubstantiveUser >= 0 ? latestSubstantiveUser : messages.findLastIndex(hasUserText);
  const trailingUser = (index: number) => index > latestSubstantiveUser && hasUserText(messages[index]!);

  return { latestUser, trailingUser, isSubstantiveUser };
}

function collectPromptBlocks(parsed: OcxParsedRequest, includeSystem: boolean, mediaPattern?: RegExp): CollectedBlocks {
  const messages = parsed.context.messages;
  const { latestUser, trailingUser, isSubstantiveUser } = userAnchors(messages);
  const blocks: PromptBlock[] = [];
  const latestCallBlock = new Map<string, number>();
  const pairedCallOfResult = new Map<number, number>();
  const resultBlocksByCallBlock = new Map<number, number[]>();
  const add = (text: string, priority = false, meta: { callIds?: readonly string[]; assistantCalls?: AssistantCallParts; toolCallId?: string } = {}) => {
    if (mediaPattern && text.search(mediaPattern) >= 0) priority = true;
    const index = blocks.push({ text, bytes: Buffer.byteLength(text, "utf8"), priority, ...meta }) - 1;
    if (meta.callIds?.length) {
      resultBlocksByCallBlock.set(index, []);
      for (const id of meta.callIds) latestCallBlock.set(id, index);
    }
    if (meta.toolCallId !== undefined) {
      const callIndex = latestCallBlock.get(meta.toolCallId);
      if (callIndex !== undefined) {
        pairedCallOfResult.set(index, callIndex);
        resultBlocksByCallBlock.get(callIndex)!.push(index);
      }
    }
  };

  const system = includeSystem ? acpSystemPromptText(parsed) : "";
  if (system) add(fenceSection("System", system), true);

  const before = messages.slice(0, Math.max(latestUser, 0));
  const priorUser = before.findLastIndex(isSubstantiveUser);
  const priorReply = before.findLastIndex(m => m.role === "assistant" && m.content.some(p => p.type === "text"));
  const anchors = new Set([latestUser, priorUser, priorReply, messages.length - 1, messages.findLastIndex(message => message.role !== "developer")]);
  let latestUserBlock = -1;

  let referenceReads = 0;
  for (const [index, message] of messages.entries()) {
    let priority = anchors.has(index) || trailingUser(index);
    if (message.role === "toolResult") {
      const status = message.isError ? " error" : "";
      add(fenceSection("Tool", `[result${status} id=${message.toolCallId}]\n${toolResultText(message.content)}`), priority, { toolCallId: message.toolCallId });
      continue;
    }
    let text = typeof message.content === "string"
      ? message.content
      : message.content.map(p => (p.type === "text" ? p.text : "")).filter(Boolean).join("\n");
    let callIds: string[] | undefined;
    let assistantCalls: AssistantCallParts | undefined;
    if (message.role === "assistant") {
      const toolCalls = message.content.filter((p): p is OcxToolCall => p.type === "toolCall");
      if (toolCalls.length) {
        callIds = toolCalls.map(c => c.id);
        assistantCalls = {
          prose: text ? fenceBody(text) : "",
          calls: toolCalls.map(c => ({ header: `[call ${c.name} id=${c.id}]`, args: fenceBody(JSON.stringify(c.arguments ?? {})) })),
        };
      }
      if (assistantCalls) {
        if (referenceReads < 3 && assistantCalls.calls.some(call => /(?:skill\.md|playbook|instructions\.md|agents\.md)/i.test(call.args))) {
          priority = true;
          referenceReads++;
        }
        text = [text, ...assistantCalls.calls.map(call => call.header + "\n" + call.args)].filter(Boolean).join("\n\n");
      }
    }
    if (!text.trim()) continue;
    const label = message.role === "assistant" ? "Assistant" : message.role === "developer" ? "System" : "User";
    if (index === latestUser) latestUserBlock = blocks.length;
    add(fenceSection(label, text), priority, callIds ? { callIds, assistantCalls } : {});
  }

  for (const [result, call] of pairedCallOfResult) {
    if (blocks[result]!.priority) blocks[call]!.priority = true;
  }
  for (const [i, block] of blocks.entries()) {
    if (!block.priority || !block.callIds?.length) continue;
    for (const resultIndex of resultBlocksByCallBlock.get(i) ?? []) blocks[resultIndex]!.priority = true;
  }
  return { blocks, latestUserBlock, pairedCallOfResult, resultBlocksByCallBlock };
}

function allocatePriorityBlocks(
  collected: CollectedBlocks,
  initialRemaining: number,
  imagePattern: RegExp | undefined,
): { kept: Map<number, string>; remaining: number } {
  const { blocks, latestUserBlock } = collected;
  let remaining = initialRemaining;
  const priority = blocks.flatMap((block, index) => (block.priority ? [index] : []));
  const available = remaining - priority.length * 2;
  const fairShare = Math.floor(available / Math.max(1, priority.length));
  if (fairShare < 1) throw new UnsupportedAcpMediaError("The inline images exceed the ACP replay budget.");

  const allowances = new Map<number, number>();
  const others = priority.filter(index => index !== latestUserBlock).sort((a, b) => blocks[a]!.bytes - blocks[b]!.bytes);
  let unallocated = available;
  if (latestUserBlock >= 0) {
    const reserved = others.reduce((sum, index) => sum + Math.min(blocks[index]!.bytes, fairShare), 0);
    const claim = Math.min(blocks[latestUserBlock]!.bytes, available - reserved);
    allowances.set(latestUserBlock, claim);
    unallocated -= claim;
  }
  for (const [position, index] of others.entries()) {
    const share = Math.floor(unallocated / (others.length - position));
    const allocation = Math.min(blocks[index]!.bytes, share);
    allowances.set(index, allocation);
    unallocated -= allocation;
  }

  const kept = new Map<number, string>();
  for (const [i, block] of blocks.entries()) {
    if (!block.priority) continue;
    const allowance = allowances.get(i)!;
    let chosen: string;
    if (block.bytes <= allowance) {
      chosen = block.text;
    } else if (block.assistantCalls) {
      const clipped = clipAssistantCallBlock(block.assistantCalls, allowance, imagePattern);
      if (clipped === undefined) throw new UnsupportedAcpMediaError("The ACP prompt exceeds the replay budget.");
      chosen = clipped;
    } else {
      chosen = clipBodyPreservingMarkers(block.text, allowance, imagePattern);
    }
    kept.set(i, chosen);
    remaining -= Buffer.byteLength(chosen, "utf8") + 2;
  }
  return { kept, remaining };
}

function tryStageCallResultGroup(
  unkeptGroup: readonly number[],
  blocks: readonly PromptBlock[],
  remaining: number,
  imagePattern: RegExp | undefined,
): Map<number, string> | undefined {
  const sorted = [...unkeptGroup].sort((a, b) => blocks[a]!.bytes - blocks[b]!.bytes);
  let leftover = remaining;
  let pending = sorted.length;
  const staged = new Map<number, string>();
  for (const index of sorted) {
    const candidate = blocks[index]!;
    const share = Math.floor(leftover / pending) - 2;
    if (candidate.bytes <= share) {
      staged.set(index, candidate.text);
      leftover -= candidate.bytes + 2;
    } else {
      const clipped = tryClipBoundaryBlock(candidate.text, share, imagePattern, candidate.assistantCalls);
      if (clipped === undefined) return undefined;
      staged.set(index, clipped);
      leftover -= Buffer.byteLength(clipped, "utf8") + 2;
    }
    pending--;
  }
  return staged;
}

function fillRemainingBlocksBackwards(
  collected: CollectedBlocks,
  kept: Map<number, string>,
  initialRemaining: number,
  imagePattern: RegExp | undefined,
): void {
  const { blocks, pairedCallOfResult, resultBlocksByCallBlock } = collected;
  let remaining = initialRemaining;
  const keep = (index: number, text: string) => {
    kept.set(index, text);
    remaining -= Buffer.byteLength(text, "utf8") + 2;
  };
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (kept.has(i)) continue;
    const block = blocks[i]!;
    if (block.toolCallId !== undefined) {
      const callIndex = pairedCallOfResult.get(i);
      if (callIndex !== undefined) {
        const group = [callIndex, ...(resultBlocksByCallBlock.get(callIndex) ?? [])];
        const unkeptGroup = group.filter(index => !kept.has(index));
        const fullBytes = unkeptGroup.reduce((sum, index) => sum + blocks[index]!.bytes + 2, 0);
        if (fullBytes <= remaining) {
          for (const index of unkeptGroup) keep(index, blocks[index]!.text);
          continue;
        }
        const staged = tryStageCallResultGroup(unkeptGroup, blocks, remaining, imagePattern);
        if (staged) for (const [index, text] of staged) keep(index, text);
        break;
      }
      if (block.bytes + 2 <= remaining) { keep(i, block.text); continue; }
      const clippedResult = tryClipBoundaryBlock(block.text, remaining - 2, imagePattern);
      if (clippedResult !== undefined) keep(i, clippedResult);
      break;
    }
    if (block.callIds?.length) {
      const results = resultBlocksByCallBlock.get(i) ?? [];
      if (!results.length || results.some(resultIndex => !kept.has(resultIndex))) break;
    }
    if (block.bytes + 2 <= remaining) { keep(i, block.text); continue; }
    const clipped = tryClipBoundaryBlock(block.text, remaining - 2, imagePattern, block.assistantCalls);
    if (clipped !== undefined) keep(i, clipped);
    break;
  }
}

function makePromptStats(
  ingressBytes: number, promptBytes: number, budgetBytes: number, blocksTotal: number, blocksKept: number,
  blocksClipped: number, latestUserPreserved: boolean, latestUserClipped: boolean, body: string, imagePattern?: RegExp,
): AcpPromptStats {
  return {
    ingressBytes, promptBytes, budgetBytes, blocksTotal, blocksKept,
    blocksDropped: blocksTotal - blocksKept, blocksClipped, latestUserPreserved, latestUserClipped,
    images: imagePattern ? [...body.matchAll(imagePattern)].length : 0,
  };
}

export function buildAcpPrompt(
  parsed: OcxParsedRequest,
  includeSystem: boolean,
  imagePattern?: RegExp,
  budgetBytes = MAX_ACP_PROMPT_BYTES,
  onClipped?: (stats: AcpPromptStats) => void,
  onStats?: (stats: AcpPromptStats) => void,
): string {
  const collected = collectPromptBlocks(parsed, includeSystem, imagePattern);
  const { blocks, latestUserBlock } = collected;
  if (!blocks.length) {
    const empty = "(empty)";
    onStats?.(makePromptStats(0, Buffer.byteLength(empty, "utf8"), budgetBytes, 0, 0, 0, false, false, empty));
    return empty;
  }
  const totalBytes = blocks.reduce((sum, block, index) => sum + block.bytes + (index > 0 ? 2 : 0), 0);
  if (totalBytes <= budgetBytes) {
    const body = blocks.map(block => block.text).join("\n\n");
    onStats?.(makePromptStats(totalBytes, totalBytes, budgetBytes, blocks.length, blocks.length, 0, latestUserBlock >= 0, false, body, imagePattern));
    return body;
  }
  const omittedIndexBudget = budgetBytes >= 4096 ? 192 : 0;
  const header = ACP_TRUNCATION_NOTICE;
  const { kept, remaining } = allocatePriorityBlocks(collected, budgetBytes - Buffer.byteLength(header, "utf8") - omittedIndexBudget, imagePattern);
  fillRemainingBlocksBackwards(collected, kept, remaining, imagePattern);
  const omitted = new Set<string>();
  if (omittedIndexBudget) {
    for (const [i, block] of blocks.entries()) {
      if (!block.assistantCalls || kept.has(i)) continue;
      for (const call of block.assistantCalls.calls) {
        const name = /^\[call ([a-z0-9_.-]{1,32}) id=/i.exec(call.header)?.[1];
        omitted.add(name ?? "tool");
        if (omitted.size === 4) break;
      }
      if (omitted.size === 4) break;
    }
  }
  const index = omitted.size ? "[Omitted tool history: " + [...omitted].join(", ") + ". Re-read if needed.]\n" : "";
  const result = header + index + blocks.flatMap((_, i) => (kept.has(i) ? [kept.get(i)!] : [])).join("\n\n");
  if (onClipped || onStats) {
    const clipped = [...kept].filter(([i, text]) => text !== blocks[i]!.text).length;
    const latestKept = latestUserBlock >= 0 && kept.has(latestUserBlock);
    const stats = makePromptStats(
      totalBytes, Buffer.byteLength(result, "utf8"), budgetBytes, blocks.length, kept.size, clipped,
      latestKept, latestKept && kept.get(latestUserBlock) !== blocks[latestUserBlock]!.text, result, imagePattern,
    );
    onClipped?.(stats);
    onStats?.(stats);
  }
  return result;
}
