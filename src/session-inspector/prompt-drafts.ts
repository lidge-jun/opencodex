import { createHash } from "node:crypto";
import { estimateTokens } from "../lib/token-estimate";
import { isRec, makePreview, safeJsonPretty, sanitizeText, summarizeMediaBlock, type Rec } from "./prompt-content";
import type { CacheBreakpointInfo, PromptBlock } from "./types";

export type BlockDraft = Omit<PromptBlock, "id" | "index" | "headings" | "cumulativeEstimatedTokens" | "inheritedFromThread">;

export interface DraftOptions {
  modelId?: string;
  redact: boolean;
}

type DraftHeader = Pick<BlockDraft, "section" | "sectionIndex" | "kind" | "role" | "label" | "toolName" | "toolCallId">;
type DraftSource = Pick<BlockDraft, "wireHash" | "cacheControl"> & { contentHash?: string };

export function sha12(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 12);
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const rec = value as Rec;
  return `{${Object.keys(rec).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(",")}}`;
}

export function stripCacheControl(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(stripCacheControl);
  const rec = value as Rec;
  const out: Rec = {};
  for (const key of Object.keys(rec)) {
    if (key === "cache_control") continue;
    out[key] = stripCacheControl(rec[key]);
  }
  return out;
}

export function readCacheControl(value: unknown): CacheBreakpointInfo | undefined {
  if (!isRec(value)) return undefined;
  const raw = value.cache_control;
  if (!isRec(raw)) return undefined;
  const type = typeof raw.type === "string" && raw.type.trim() ? raw.type.trim() : "ephemeral";
  const ttl = typeof raw.ttl === "string" && raw.ttl.trim() ? raw.ttl.trim() : undefined;
  return ttl ? { type, ttl } : { type };
}

export function promptHash(value: unknown): string {
  return sha12(canonicalJson(value));
}

export function textDraft(
  header: DraftHeader,
  rawText: string,
  { modelId, redact }: DraftOptions,
  source: DraftSource & { fallback?: string; tokenText?: string },
): BlockDraft {
  const { text, truncated } = sanitizeText(rawText, redact);
  const { wireHash, contentHash = wireHash, cacheControl } = source;
  return {
    ...header,
    text,
    preview: makePreview(text, source.fallback ?? header.toolName ?? header.label),
    ...(cacheControl ? { cacheControl } : {}),
    estimatedTokens: estimateTokens(source.tokenText ?? rawText, modelId),
    contentHash,
    wireHash,
    ...(truncated ? { truncated: true } : {}),
  };
}

export function imageDraft(
  header: Pick<BlockDraft, "sectionIndex" | "role" | "label">,
  part: Rec,
  { wireHash, contentHash = wireHash, cacheControl }: DraftSource,
): BlockDraft {
  const summary = summarizeMediaBlock(part);
  return {
    section: "messages",
    sectionIndex: header.sectionIndex,
    kind: "image",
    role: header.role,
    label: header.label,
    text: summary,
    preview: summary,
    ...(cacheControl ? { cacheControl } : {}),
    estimatedTokens: 1000,
    contentHash,
    wireHash,
  };
}

export function otherDraft(
  header: Pick<BlockDraft, "sectionIndex" | "role" | "label">,
  value: Rec,
  { modelId, redact }: DraftOptions,
  { wireHash, contentHash = wireHash, cacheControl }: DraftSource,
): BlockDraft {
  const text = safeJsonPretty(value, redact);
  return {
    section: "messages",
    sectionIndex: header.sectionIndex,
    kind: "other",
    ...(header.role !== undefined ? { role: header.role } : {}),
    label: header.label,
    text,
    preview: makePreview(text, header.label),
    ...(cacheControl ? { cacheControl } : {}),
    estimatedTokens: estimateTokens(text, modelId),
    contentHash,
    wireHash,
  };
}

export function messageDraft(
  sectionIndex: number,
  role: string,
  text: string,
  options: DraftOptions,
  source: DraftSource,
): BlockDraft {
  return textDraft({
    section: "messages",
    sectionIndex,
    kind: role === "assistant" ? "assistant" : "user",
    role,
    label: role === "assistant" ? "Assistant" : "User",
  }, text, options, { ...source, fallback: role });
}
