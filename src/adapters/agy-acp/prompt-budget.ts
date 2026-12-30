/**
 * Priority-weighted, tool-call-pair-atomic prompt budgeting for Antigravity CLI (`agy acp`).
 * Reuses UTF-8 slicing, role fencing, inline image parsing, and marker expansion from `acp-core/prompt.ts`.
 */
import type { OcxParsedRequest, OcxToolCall, OcxToolResultMessage } from "../../types";
import {
  MAX_ACP_IMAGE_ENCODED_BYTES,
  MAX_ACP_IMAGES,
  MAX_ACP_PROMPT_BYTES,
  MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES,
  UnsupportedAcpMediaError,
  acpSystemPromptText,
  clipBodyPreservingMarkers,
  createAcpImageCollector,
  expandImageMarkerBlocks,
  fenceBody,
  fenceSection,
  parseAcpInlineImage,
  type AcpPromptBlock,
} from "../acp-core/prompt";

export {
  MAX_ACP_IMAGE_ENCODED_BYTES,
  MAX_ACP_IMAGES,
  MAX_ACP_PROMPT_BYTES,
  MAX_ACP_TOTAL_IMAGE_ENCODED_BYTES,
  UnsupportedAcpMediaError as UnsupportedAcpMedia,
  parseAcpInlineImage,
  type AcpPromptBlock,
};

/** Opens a replay that had to drop or shorten older history, so the model can tell a budget cut from a lost message. */
export const ACP_TRUNCATION_NOTICE =
  "[truncated] Earlier conversation history was omitted or shortened to fit the replay budget. Continue from the latest turn below.\n";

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

const CODEX_METADATA_TAGS = [
  "environment_context", "collaboration_mode", "skills_instructions", "plugins_instructions",
  "apps_instructions", "app-context", "model_switch", "multi_agent_mode", "permissions instructions",
  "memory_instructions", "codex_internal_context", "recommended_plugins", "system-reminder",
  "turn_aborted", "user_instructions", "INSTRUCTIONS",
] as const;

const AGENTS_MD_HEADER = "# AGENTS.md instructions";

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
  const prefixBytes = Buffer.byteLength("[Assistant]\n", "utf8");
  const callCount = parts.calls.length;
  const headerBytes = parts.calls.reduce((sum, call) => sum + Buffer.byteLength(call.header, "utf8") + 1, 0);
  const minArgsBytes = parts.calls.reduce((sum, call) => sum + Math.min(Buffer.byteLength(call.args, "utf8"), 5), 0);
  const minCallsBytes = prefixBytes + 2 * Math.max(0, callCount - 1) + headerBytes + minArgsBytes;
  if (minCallsBytes > limitBytes) return undefined;

  const includeProse = parts.prose.length > 0 && limitBytes >= minCallsBytes + 2 + 25;
  const sectionCount = (includeProse ? 1 : 0) + callCount;
  const fixedBytes = prefixBytes + 2 * Math.max(0, sectionCount - 1) + headerBytes;
  const entries: { key: number; text: string; bytes: number; fallback: string }[] = [];
  if (includeProse) {
    entries.push({ key: -1, text: parts.prose, bytes: Buffer.byteLength(parts.prose, "utf8"), fallback: "[...]" });
  }
  for (const [idx, call] of parts.calls.entries()) {
    entries.push({ key: idx, text: call.args, bytes: Buffer.byteLength(call.args, "utf8"), fallback: "{...}" });
  }
  entries.sort((a, b) => a.bytes - b.bytes);

  let bodyRemaining = limitBytes - fixedBytes;
  let pending = entries.length;
  const chosen = new Map<number, string>();
  for (const entry of entries) {
    const share = Math.floor(bodyRemaining / pending);
    const value = entry.bytes <= share
      ? entry.text
      : share >= 21 ? clipBodyPreservingMarkers(entry.text, share, imagePattern) : entry.fallback;
    chosen.set(entry.key, value);
    bodyRemaining -= Buffer.byteLength(value, "utf8");
    pending--;
  }

  const sections: string[] = [];
  if (includeProse) sections.push(chosen.get(-1)!);
  for (let idx = 0; idx < callCount; idx++) sections.push(`${parts.calls[idx]!.header}\n${chosen.get(idx)!}`);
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

function skipWhitespace(text: string, pos: number): number {
  while (pos < text.length && /\s/.test(text[pos]!)) pos++;
  return pos;
}

function consumeTagBlock(text: string, pos: number, tag: string): number {
  const afterTagIdx = pos + 1 + tag.length;
  const afterTag = text[afterTagIdx];
  if (afterTag !== ">" && afterTag !== "/" && (afterTag === undefined || !/\s/.test(afterTag))) return -1;
  const gt = text.indexOf(">", afterTagIdx);
  if (gt < 0) return -1;
  const nestedLt = text.indexOf("<", pos + 1);
  if (nestedLt >= 0 && nestedLt < gt) return -1;
  if (text[gt - 1] === "/") return afterTag === "/" && afterTagIdx !== gt - 1 ? -1 : gt + 1;
  if (afterTag === "/") return -1;
  const closeTag = `</${tag}>`;
  const closeIdx = text.indexOf(closeTag, gt + 1);
  return closeIdx >= 0 ? closeIdx + closeTag.length : -1;
}

function consumeCodexMetadataBlock(text: string, pos: number): number {
  if (text.startsWith(AGENTS_MD_HEADER, pos)) {
    const nl = text.indexOf("\n", pos);
    if (nl < 0) return -1;
    const suffix = text.slice(pos + AGENTS_MD_HEADER.length, nl).replace(/\r$/, "");
    if (suffix.trim().length > 0 && !suffix.startsWith(" for ")) return -1;
    const bodyPos = skipWhitespace(text, nl + 1);
    if (text[bodyPos] === "<" && text.startsWith("INSTRUCTIONS", bodyPos + 1)) {
      return consumeTagBlock(text, bodyPos, "INSTRUCTIONS");
    }
    return -1;
  }
  if (text[pos] === "<") {
    for (const tag of CODEX_METADATA_TAGS) {
      if (text.startsWith(tag, pos + 1)) return consumeTagBlock(text, pos, tag);
    }
  }
  return -1;
}

/** Return true only when a user message consists solely of Codex metadata envelopes. */
export function isCodexMetadataUserText(text: string): boolean {
  let pos = skipWhitespace(text, 0);
  if (pos >= text.length) return false;
  let consumed = 0;
  while (pos < text.length) {
    const next = consumeCodexMetadataBlock(text, pos);
    if (next <= pos) return false;
    consumed++;
    pos = skipWhitespace(text, next);
  }
  return consumed > 0;
}

function extractUserText(message: OcxParsedRequest["context"]["messages"][number]): string {
  if (message.role !== "user") return "";
  if (typeof message.content === "string") return message.content;
  return message.content.map(part => (part.type === "text" ? part.text : "")).filter(Boolean).join("\n");
}

function collectPromptBlocks(parsed: OcxParsedRequest, includeSystem: boolean): CollectedBlocks {
  const messages = parsed.context.messages;
  const hasUserText = (m: OcxParsedRequest["context"]["messages"][number]) => m.role === "user" && extractUserText(m).trim().length > 0;
  const isSubstantiveUser = (m: OcxParsedRequest["context"]["messages"][number]) => {
    if (m.role !== "user") return false;
    const text = extractUserText(m);
    return text.trim().length > 0 && !isCodexMetadataUserText(text);
  };
  const latestSubstantiveUser = messages.findLastIndex(isSubstantiveUser);
  const latestUser = latestSubstantiveUser >= 0 ? latestSubstantiveUser : messages.findLastIndex(hasUserText);
  const trailingUser = (index: number) => index > latestSubstantiveUser && hasUserText(messages[index]!);

  const blocks: PromptBlock[] = [];
  const latestCallBlock = new Map<string, number>();
  const pairedCallOfResult = new Map<number, number>();
  const resultBlocksByCallBlock = new Map<number, number[]>();
  const add = (text: string, priority = false, meta: { callIds?: readonly string[]; assistantCalls?: AssistantCallParts; toolCallId?: string } = {}) => {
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
  const final = messages.at(-1);
  const pairedCall = final?.role === "toolResult"
    ? messages.findLastIndex(m => m.role === "assistant" && m.content.some(p => p.type === "toolCall" && p.id === final.toolCallId))
    : -1;
  let latestUserBlock = -1;

  for (const [index, message] of messages.entries()) {
    const priority = index === latestUser || trailingUser(index) || index === priorUser || index === priorReply
      || index === pairedCall || index === messages.length - 1;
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
      text = [text, ...toolCalls.map(c => `[call ${c.name} id=${c.id}]\n${JSON.stringify(c.arguments ?? {})}`)].filter(Boolean).join("\n\n");
    }
    if (!text.trim()) continue;
    const label = message.role === "assistant" ? "Assistant" : message.role === "developer" ? "System" : "User";
    if (index === latestUser) latestUserBlock = blocks.length;
    add(fenceSection(label, text), priority, callIds ? { callIds, assistantCalls } : {});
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

/** Flatten the conversation into the single bounded text block one `agy acp` prompt carries. */
export function buildAcpPrompt(
  parsed: OcxParsedRequest,
  includeSystem: boolean,
  imagePattern?: RegExp,
  budgetBytes = MAX_ACP_PROMPT_BYTES,
  onClipped?: (stats: AcpPromptStats) => void,
  onStats?: (stats: AcpPromptStats) => void,
): string {
  const collected = collectPromptBlocks(parsed, includeSystem);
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
  const header = ACP_TRUNCATION_NOTICE;
  const { kept, remaining } = allocatePriorityBlocks(collected, budgetBytes - Buffer.byteLength(header, "utf8"), imagePattern);
  fillRemainingBlocksBackwards(collected, kept, remaining, imagePattern);
  const result = header + blocks.flatMap((_, i) => (kept.has(i) ? [kept.get(i)!] : [])).join("\n\n");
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

/** Preserve the transcript positions of images, including MCP tool results. */
export function acpPromptBlocks(
  parsed: OcxParsedRequest,
  includeSystem: boolean,
  prefix?: string,
  onClipped?: (stats: AcpPromptStats) => void,
  onStats?: (stats: AcpPromptStats) => void,
): AcpPromptBlock[] {
  const marker = crypto.randomUUID();
  const collector = createAcpImageCollector(marker, true);
  const messages = parsed.context.messages.map(message => {
    if (message.role === "assistant" || typeof message.content === "string") return message;
    const content = message.content.map(part => {
      if (part.type === "document") return { type: "text" as const, text: part.text };
      if (part.type !== "image") return part;
      if (message.role === "developer") {
        throw new UnsupportedAcpMediaError("Gemini ACP requires inline image attachments in user messages or tool results.");
      }
      return { type: "text" as const, text: collector.push(part.imageUrl) };
    });
    return { ...message, content };
  });
  const pattern = new RegExp(marker + "(\\d+)" + marker, "g");
  const prefixText = prefix ? prefix + "\n\n" : "";
  const prefixBytes = Buffer.byteLength(prefixText, "utf8");
  const bodyBudget = MAX_ACP_PROMPT_BYTES - prefixBytes;
  if (bodyBudget < 1) throw new UnsupportedAcpMediaError("The ACP prompt exceeds the replay budget.");

  const adjustStats = (stats: AcpPromptStats): AcpPromptStats => ({
    ...stats,
    ingressBytes: stats.ingressBytes + prefixBytes,
    promptBytes: stats.promptBytes + prefixBytes,
    budgetBytes: MAX_ACP_PROMPT_BYTES,
  });
  const text = buildAcpPrompt(
    { ...parsed, context: { ...parsed.context, messages } },
    includeSystem,
    collector.images.length ? pattern : undefined,
    bodyBudget,
    onClipped ? stats => onClipped(adjustStats(stats)) : undefined,
    onStats ? stats => onStats(adjustStats(stats)) : undefined,
  );
  return expandImageMarkerBlocks(text, collector.images, pattern, prefixText);
}
