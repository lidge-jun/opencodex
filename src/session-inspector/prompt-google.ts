import { estimateTokens } from "../lib/token-estimate";
import { isRec, makePreview, safeJsonPretty, type Rec } from "./prompt-content";
import { imageDraft, messageDraft, promptHash, textDraft, type BlockDraft, type DraftOptions } from "./prompt-drafts";
import { appendTools } from "./prompt-tools";

function googlePart(part: Rec, role: string, sectionIndex: number, options: DraftOptions): BlockDraft | null {
  const wireHash = promptHash({ role, part });
  if (typeof part.text === "string") {
    if (part.thought === true) {
      return textDraft({
        section: "messages", sectionIndex, kind: "thinking", role, label: "Thinking",
      }, part.text, options, { wireHash });
    }
    return messageDraft(sectionIndex, role, part.text, options, { wireHash });
  }

  const call = isRec(part.functionCall) ? part.functionCall : undefined;
  const tool = call ?? (isRec(part.functionResponse) ? part.functionResponse : undefined);
  if (tool) {
    const toolName = typeof tool.name === "string" ? tool.name : "tool";
    const text = safeJsonPretty((call ? tool.args : tool.response) ?? {}, options.redact);
    return {
      section: "messages",
      sectionIndex,
      kind: call ? "tool-call" : "tool-result",
      role: call ? "assistant" : "tool",
      label: `${call ? "Tool Call" : "Tool Result"}: ${toolName}`,
      toolName,
      text,
      preview: makePreview(text, toolName),
      estimatedTokens: estimateTokens(call ? `${toolName} ${text}` : text, options.modelId),
      contentHash: wireHash,
      wireHash,
    };
  }
  if (isRec(part.inlineData)) {
    return imageDraft({ sectionIndex, role, label: "Media" }, part, { wireHash });
  }
  return null;
}

export function parseGoogleBody(body: Rec, options: DraftOptions): BlockDraft[] {
  const drafts: BlockDraft[] = [];
  const instruction = body.systemInstruction ?? body.system_instruction;
  if (isRec(instruction) && Array.isArray(instruction.parts)) {
    const text = instruction.parts.filter(isRec).map(p => typeof p.text === "string" ? p.text : "").filter(Boolean).join("\n\n");
    if (text) {
      drafts.push(textDraft({
        section: "system", sectionIndex: 0, kind: "system", role: "system", label: "System Instruction",
      }, text, options, { wireHash: promptHash(instruction) }));
    }
  }
  appendTools(drafts, body.tools, "google", options);
  if (!Array.isArray(body.contents)) return drafts;
  const start = drafts.length;
  for (const content of body.contents) {
    if (!isRec(content) || !Array.isArray(content.parts)) continue;
    const role = content.role === "model" ? "assistant" : "user";
    for (const part of content.parts) {
      if (!isRec(part)) continue;
      const draft = googlePart(part, role, drafts.length - start, options);
      if (draft) drafts.push(draft);
    }
  }
  return drafts;
}
