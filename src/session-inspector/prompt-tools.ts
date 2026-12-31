import { redactSecretString } from "../lib/redact";
import { estimateTokens } from "../lib/token-estimate";
import { isRec, stripLargeBase64 } from "./prompt-content";
import { canonicalJson, promptHash, readCacheControl, sha12, stripCacheControl, type BlockDraft, type DraftOptions } from "./prompt-drafts";
import type { PromptToolDefinition, WireFormat } from "./types";

function parseToolDefinitions(rawTools: unknown[], wireFormat: WireFormat, modelId: string | undefined, redact: boolean): PromptToolDefinition[] {
  const result: PromptToolDefinition[] = [];
  for (let i = 0; i < rawTools.length; i++) {
    const raw = rawTools[i];
    if (!isRec(raw)) continue;
    const cacheControl = readCacheControl(raw);
    let name = `tool_${i}`;
    let description: string | undefined;
    let schema: unknown;

    if (wireFormat === "openai-chat" && raw.type === "function" && isRec(raw.function)) {
      name = typeof raw.function.name === "string" ? raw.function.name : name;
      description = typeof raw.function.description === "string" ? raw.function.description : undefined;
      schema = raw.function.parameters;
    } else if (wireFormat === "google" && Array.isArray(raw.functionDeclarations)) {
      for (const decl of raw.functionDeclarations) {
        if (!isRec(decl)) continue;
        const dName = typeof decl.name === "string" ? decl.name : `tool_${result.length}`;
        const dDesc = typeof decl.description === "string" ? (redact ? redactSecretString(decl.description) : decl.description) : undefined;
        const dSchema = decl.parameters ? stripLargeBase64(decl.parameters, redact) : undefined;
        const rawText = canonicalJson(decl);
        result.push({
          name: dName,
          ...(dDesc ? { description: dDesc } : {}),
          ...(dSchema !== undefined ? { schema: dSchema } : {}),
          estimatedTokens: estimateTokens(rawText, modelId),
          contentHash: sha12(rawText),
        });
      }
      continue;
    } else {
      name = typeof raw.name === "string"
        ? raw.name
        : typeof raw.type === "string"
          ? raw.type
          : name;
      description = typeof raw.description === "string" ? raw.description : undefined;
      schema = raw.input_schema ?? raw.parameters ?? raw.format;
    }

    const cleanDesc = description ? (redact ? redactSecretString(description) : description) : undefined;
    const cleanSchema = schema !== undefined ? stripLargeBase64(schema, redact) : undefined;
    const strippedJson = canonicalJson(stripCacheControl(raw));
    result.push({
      name,
      ...(cleanDesc ? { description: cleanDesc } : {}),
      ...(cleanSchema !== undefined ? { schema: cleanSchema } : {}),
      ...(cacheControl ? { cacheControl } : {}),
      estimatedTokens: estimateTokens(strippedJson, modelId),
      contentHash: sha12(strippedJson),
    });
  }
  return result;
}

export function buildToolsBlock(
  rawTools: unknown[],
  wireFormat: WireFormat,
  { modelId, redact }: DraftOptions,
): BlockDraft | null {
  if (rawTools.length === 0) return null;
  const tools = parseToolDefinitions(rawTools, wireFormat, modelId, redact);
  if (tools.length === 0) return null;
  const lastCache = [...tools].reverse().find(t => t.cacheControl)?.cacheControl;
  const totalTok = tools.reduce((sum, t) => sum + t.estimatedTokens, 0);
  const previewNames = tools.slice(0, 5).map(t => t.name).join(", ");
  const more = tools.length > 5 ? ` +${tools.length - 5}` : "";
  return {
    section: "tools",
    sectionIndex: 0,
    kind: "tool-definitions",
    label: `Tools (${tools.length})`,
    toolCount: tools.length,
    tools,
    preview: `${previewNames}${more}`,
    ...(lastCache ? { cacheControl: lastCache } : {}),
    estimatedTokens: totalTok,
    contentHash: promptHash(rawTools.map(stripCacheControl)),
    wireHash: promptHash(rawTools),
  };
}

export function appendTools(
  drafts: BlockDraft[],
  rawTools: unknown,
  wireFormat: WireFormat,
  options: DraftOptions,
): void {
  if (!Array.isArray(rawTools)) return;
  const block = buildToolsBlock(rawTools, wireFormat, options);
  if (block) drafts.push(block);
}
