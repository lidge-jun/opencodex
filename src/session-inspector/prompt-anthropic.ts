import { estimateTokens } from "../lib/token-estimate";
import { isRec, makePreview, safeJsonPretty, stripLargeBase64, summarizeMediaBlock, type Rec } from "./prompt-content";
import {
  canonicalJson, imageDraft, messageDraft, otherDraft, promptHash, readCacheControl, stripCacheControl, textDraft,
  type BlockDraft, type DraftOptions,
} from "./prompt-drafts";
import { appendTools } from "./prompt-tools";

export const ANTHROPIC_BILLING_HEADER_HASH = "anthropic-billing-header";

export function isAnthropicBillingHeaderText(text: string | undefined): boolean {
  return typeof text === "string" && /^\s*x-anthropic-billing-header\s*:/i.test(text);
}

function appendSystem(drafts: BlockDraft[], system: unknown, options: DraftOptions): void {
  const single = typeof system === "string" && system.length > 0;
  const entries = single ? [system] : Array.isArray(system) ? system : [];
  const blocks = entries.map(raw => {
    const rawText = typeof raw === "string" ? raw
      : isRec(raw) && typeof raw.text === "string" ? raw.text : safeJsonPretty(raw, options.redact);
    return { raw, rawText, isBilling: isAnthropicBillingHeaderText(rawText) };
  });
  const numbered = blocks.filter(block => !block.isBilling).length > 1;
  let number = 0;
  blocks.forEach(({ raw, rawText, isBilling }, sectionIndex) => {
    const label = isBilling ? "Billing Header" : numbered ? `System #${++number}` : "System";
    const wireHash = promptHash(single ? { section: "system", text: raw } : raw);
    const draft = textDraft({
      section: "system", sectionIndex, kind: "system", role: "system", label,
    }, rawText, options, {
      fallback: isBilling ? "Anthropic billing header" : single ? "System prompt" : `System block ${sectionIndex + 1}`,
      cacheControl: readCacheControl(raw),
      contentHash: isBilling ? ANTHROPIC_BILLING_HEADER_HASH : single ? wireHash : promptHash(stripCacheControl(raw)),
      wireHash,
    });
    if (isBilling) draft.volatileHeader = true;
    drafts.push(draft);
  });
}

function toolResultText(content: unknown, redact: boolean): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return safeJsonPretty(content ?? "", redact);
  return content.map(part => {
    if (isRec(part) && part.type === "text" && typeof part.text === "string") return part.text;
    if (isRec(part) && (part.type === "image" || part.type === "document")) return summarizeMediaBlock(part);
    return safeJsonPretty(part, redact);
  }).join("\n\n");
}

function messagePart(
  part: Rec,
  role: string,
  sectionIndex: number,
  callNames: Map<string, string>,
  options: DraftOptions,
): BlockDraft {
  const type = typeof part.type === "string" ? part.type : "other";
  const cacheControl = readCacheControl(part);
  const contentHash = promptHash({ role, part: stripCacheControl(part) });
  const wireHash = promptHash({ role, part });
  const source = { cacheControl, contentHash, wireHash };

  if (type === "thinking" || type === "redacted_thinking") {
    const text = typeof part.thinking === "string" ? part.thinking
      : type === "redacted_thinking"
        ? `[Redacted thinking block${typeof part.data === "string" ? ` (${part.data.length} chars)` : ""}]`
        : "";
    return textDraft({
      section: "messages", sectionIndex, kind: "thinking", role,
      label: type === "redacted_thinking" ? "Thinking (redacted)" : "Thinking",
    }, text, options, { ...source, fallback: "Thinking" });
  }
  if (type === "text") {
    return messageDraft(sectionIndex, role, typeof part.text === "string" ? part.text : "", options, source);
  }
  if (type === "tool_use" || type === "server_tool_use") {
    const toolName = typeof part.name === "string" ? part.name : "tool";
    const toolCallId = typeof part.id === "string" ? part.id : undefined;
    if (toolCallId) callNames.set(toolCallId, toolName);
    const text = safeJsonPretty(part.input ?? {}, options.redact);
    return {
      section: "messages", sectionIndex, kind: "tool-call", role,
      label: `Tool Call: ${toolName}`,
      toolName,
      ...(toolCallId ? { toolCallId } : {}),
      text,
      rawData: stripLargeBase64(part.input, options.redact),
      preview: makePreview(text, toolName),
      ...(cacheControl ? { cacheControl } : {}),
      estimatedTokens: estimateTokens(`${toolName} ${canonicalJson(part.input ?? {})}`, options.modelId),
      contentHash,
      wireHash,
    };
  }
  if (type === "tool_result") {
    const toolCallId = typeof part.tool_use_id === "string" ? part.tool_use_id : undefined;
    const toolName = (toolCallId ? callNames.get(toolCallId) : undefined) ?? "tool";
    return textDraft({
      section: "messages", sectionIndex, kind: "tool-result", role,
      label: `Tool Result: ${toolName}${part.is_error === true ? " (error)" : ""}`,
      toolName,
      ...(toolCallId ? { toolCallId } : {}),
    }, toolResultText(part.content, options.redact), options, source);
  }
  if (type === "image" || type === "document") {
    const label = type === "document" ? "Document" : "Image";
    return imageDraft({ sectionIndex, role, label }, part, source);
  }
  return otherDraft({ sectionIndex, role, label: type }, part, options, source);
}

export function parseAnthropicBody(body: Rec, options: DraftOptions): BlockDraft[] {
  const drafts: BlockDraft[] = [];
  appendTools(drafts, body.tools, "anthropic", options);
  appendSystem(drafts, body.system, options);
  if (!Array.isArray(body.messages)) return drafts;

  const callNames = new Map<string, string>();
  let sectionIndex = 0;
  for (const message of body.messages) {
    if (!isRec(message)) continue;
    const role = typeof message.role === "string" ? message.role : "user";
    const content = message.content;
    if (typeof content === "string") {
      drafts.push(messageDraft(sectionIndex++, role, content, options, { wireHash: promptHash({ role, content }) }));
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (isRec(part)) drafts.push(messagePart(part, role, sectionIndex++, callNames, options));
      }
    }
  }
  return drafts;
}
