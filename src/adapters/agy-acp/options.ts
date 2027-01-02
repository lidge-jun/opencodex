// ACP session config options for `agy acp`: model and thought-level selection, and the Gemini/Claude
// model proof (delegating generic config-option parsing and matching to `acp-core/config-options`).
import { isNewReasoningLevel } from "../../reasoning-effort";
import {
  currentAcpSelection,
  findAcpConfigSelector,
  matchAcpSelectValue,
  normalizeAcpLabel,
  parseAcpConfigOptions,
  type AcpConfigOption,
  type AcpSelectValue,
} from "../acp-core/config-options";

export {
  currentAcpSelection as currentSelection,
  findAcpConfigSelector as findSelector,
  matchAcpSelectValue as matchValue,
  normalizeAcpLabel as normalizeLabel,
  parseAcpConfigOptions as parseConfigOptions,
};
export type {
  AcpConfigOption,
  AcpSelectValue,
};

const GEMINI_MODEL = /^gemini[-\s.]/i;
const CLAUDE_MODEL = /^claude[-\s.]/i;
const NON_ALLOWED_MODEL = /^(?:gpt|o[134]|grok|deepseek|qwen|llama|gemma|mistral|mixtral)(?:[-\s./]|$)/i;

type ModelFamily = "gemini" | "claude" | "other" | null;

function classifyModelFamily(raw: string): ModelFamily {
  const segments = raw.split("/").map(segment => segment.trim()).filter(Boolean);
  let allowed: "gemini" | "claude" | null = null;
  for (const segment of segments) {
    if (NON_ALLOWED_MODEL.test(segment)) return "other";
    const hit: "gemini" | "claude" | null = GEMINI_MODEL.test(segment)
      ? "gemini"
      : CLAUDE_MODEL.test(segment) ? "claude" : null;
    if (hit) {
      if (allowed && allowed !== hit) return "other";
      allowed = hit;
    }
  }
  return allowed;
}

/** Either field can establish an allowed family (Gemini or Claude), unless the other contradicts it. */
export function isGeminiValue(value: AcpSelectValue): boolean {
  const vf = classifyModelFamily(value.value);
  const nf = classifyModelFamily(value.name);
  if (vf === "other" || nf === "other") return false;
  if (vf && nf && vf !== nf) return false;
  return vf === "gemini" || vf === "claude" || nf === "gemini" || nf === "claude";
}

/** Codex efforts and the thought-level labels each may select. */
const EFFORT_LABELS: Record<string, readonly string[]> = {
  minimal: ["minimal"],
  low: ["low"],
  medium: ["medium"],
  high: ["high"],
  xhigh: ["extra", "xhigh", "extra-high"],
  max: ["max"],
};

export function effortLabels(effort: string, allowNewLevel = false): readonly string[] | undefined {
  const key = effort.trim().toLowerCase();
  return Object.hasOwn(EFFORT_LABELS, key) ? EFFORT_LABELS[key] : allowNewLevel && isNewReasoningLevel(key) ? [key] : undefined;
}

export interface AgyThoughtLevels {
  efforts: string[];
  current?: string;
}

/** Only advertise strengths the turn adapter can match to one distinct wire value. */
export function readThoughtLevels(state: readonly AcpConfigOption[]): AgyThoughtLevels {
  const found = findAcpConfigSelector(state, "thought_level");
  if (!found.ok) return { efforts: [] };
  const { selector } = found;
  const current = currentAcpSelection(selector);
  const levels: AgyThoughtLevels = { efforts: [] };
  const matchedValues = new Set<string>();
  const standardFor = (raw: string) => Object.entries(EFFORT_LABELS).find(([, names]) => names.includes(normalizeAcpLabel(raw)))?.[0];
  for (const [effort, labels] of Object.entries(EFFORT_LABELS)) {
    const match = matchAcpSelectValue(selector.values, labels);
    if (!match.ok || selector.values.filter(v => v.value === match.value.value).length !== 1) continue;
    const wireEffort = standardFor(match.value.value);
    if (wireEffort && wireEffort !== effort) continue;
    levels.efforts.push(effort);
    matchedValues.add(match.value.value);
    if (current === match.value) levels.current = effort;
  }
  for (const option of selector.values) {
    if (matchedValues.has(option.value) || selector.values.filter(v => v.value === option.value).length !== 1) continue;
    if (standardFor(option.value) || standardFor(option.name)) continue;
    const normalized = normalizeAcpLabel(option.value);
    if (!isNewReasoningLevel(normalized) || levels.efforts.includes(normalized)) continue;
    const match = matchAcpSelectValue(selector.values, [normalized]);
    if (!match.ok || match.value !== option) continue;
    levels.efforts.push(normalized);
    if (current === option) levels.current = normalized;
  }
  return levels;
}

/** A per-model override can narrow the CLI's choices or choose one of them as default. */
export function projectThoughtLevels(levels: AgyThoughtLevels, allowed?: readonly string[], preferred?: string) {
  const reasoningEfforts = levels.efforts.filter(effort => !allowed || allowed.includes(effort));
  const defaultReasoningEffort = [preferred, levels.current].find(value => value && reasoningEfforts.includes(value));
  return { reasoningEfforts, defaultReasoningEffort, supportsThinkingToggle: false, supportsReasoningEffort: reasoningEfforts.length > 0 };
}

type ModelPhase = "initial" | "pending" | "selected";
type ModelProof =
  | { ok: true; selector: AcpConfigOption; target?: AcpSelectValue }
  | { ok: false; reason: "no_selector" | "ambiguous_selector" | "unknown_current" | "not_gemini" | "requested_not_offered" | "requested_ambiguous" | "not_requested" };

/** Phase-aware Gemini/Claude model proof. */
export function proveModel(state: readonly AcpConfigOption[], phase: ModelPhase, requested: string | undefined): ModelProof {
  const found = findAcpConfigSelector(state, "model");
  if (!found.ok) return { ok: false, reason: found.reason === "missing" ? "no_selector" : "ambiguous_selector" };
  const selector = found.selector;
  const current = currentAcpSelection(selector);
  if (!current) return { ok: false, reason: "unknown_current" };
  if (phase === "pending") return { ok: true, selector };
  if (phase === "initial") {
    if (requested === undefined) return isGeminiValue(current) ? { ok: true, selector, target: current } : { ok: false, reason: "not_gemini" };
    const match = matchAcpSelectValue(selector.values.filter(isGeminiValue), [requested]);
    if (!match.ok) return { ok: false, reason: match.reason === "none" ? "requested_not_offered" : "requested_ambiguous" };
    return { ok: true, selector, target: match.value };
  }
  if (!isGeminiValue(current)) return { ok: false, reason: "not_gemini" };
  if (requested !== undefined) {
    const match = matchAcpSelectValue(selector.values.filter(isGeminiValue), [requested]);
    if (!match.ok || current.value !== match.value.value) return { ok: false, reason: "not_requested" };
  }
  return { ok: true, selector, target: current };
}
