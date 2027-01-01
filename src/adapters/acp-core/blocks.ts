import type { OcxParsedRequest } from "../../types";
import {
  MAX_ACP_PROMPT_BYTES, MAX_ACP_LINE_BYTES, UnsupportedAcpMediaError, createAcpMediaCollector,
  expandImageMarkerBlocks, type AcpMediaOptions, type AcpPromptBlock,
} from "./prompt";
import { buildAcpPrompt, type AcpPromptStats } from "./replay";

export function acpPromptBlocks(
  parsed: OcxParsedRequest,
  includeSystem: boolean,
  prefix?: string,
  onClipped?: (stats: AcpPromptStats) => void,
  onStats?: (stats: AcpPromptStats) => void,
  options: AcpMediaOptions = {},
): AcpPromptBlock[] {
  const marker = crypto.randomUUID();
  const collector = createAcpMediaCollector(options);
  const messages = parsed.context.messages.map(message => {
    if (message.role === "assistant" || typeof message.content === "string") return message;
    const content = message.content.map(part => {
      const block = collector.collect(part);
      if (block.type === "text") return block;
      if (message.role === "developer") throw new UnsupportedAcpMediaError("ACP requires inline attachments in user messages or tool results.");
      return { type: "text" as const, text: marker + (collector.blocks.length - 1) + marker };
    });
    return { ...message, content };
  });
  const pattern = new RegExp(marker + "(\\d+)" + marker, "g");
  const prefixText = prefix ? prefix + "\n\n" : "";
  const prefixBytes = Buffer.byteLength(prefixText);
  const budgetBytes = options.budgetBytes ?? MAX_ACP_PROMPT_BYTES;
  const available = MAX_ACP_LINE_BYTES - 4096;
  const mediaBytes = Buffer.byteLength(JSON.stringify(collector.blocks));
  let limit = Math.min(budgetBytes, available - mediaBytes);
  const request = { ...parsed, context: { ...parsed.context, messages } };
  for (;;) {
    if (limit <= prefixBytes) throw new UnsupportedAcpMediaError("The ACP prompt exceeds the replay budget.");
    let stats: AcpPromptStats | undefined;
    const text = buildAcpPrompt(request, includeSystem, collector.blocks.length ? pattern : undefined,
      limit - prefixBytes, undefined, onClipped || onStats ? value => { stats = value; } : undefined);
    const blocks = expandImageMarkerBlocks(text, collector.blocks, pattern, prefixText);
    const excess = limit * 6 + mediaBytes + 8192 < available ? 0 : Buffer.byteLength(JSON.stringify(blocks)) - available;
    if (excess > 0) {
      limit = Math.floor(limit * Math.min(0.875, available / (excess + available)));
      continue;
    }
    if (stats) {
      const delivery = { ...stats, images: blocks.filter(block => block.type === "image").length, ingressBytes: stats.ingressBytes + prefixBytes, promptBytes: stats.promptBytes + prefixBytes, budgetBytes: limit };
      if (stats.blocksDropped || stats.blocksClipped) onClipped?.(delivery);
      onStats?.(delivery);
    }
    return blocks;
  }
}

export function buildAcpPromptBlocks(parsed: OcxParsedRequest, options: AcpMediaOptions & { includeSystem: boolean; prefix?: string }): AcpPromptBlock[] {
  return acpPromptBlocks(parsed, options.includeSystem, options.prefix, undefined, undefined, options);
}
