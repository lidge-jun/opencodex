import { grokDefaultReasoningEffort } from "../grok/effort";
import type { CursorEffortTable } from "../integrations/cursor-effort-table";

/** Extended capability advertisement for the OpenAI-shape `GET /v1/models` list. */

// Grok Build discovers models through this endpoint, and its model picker only enables /effort for
// entries that advertise the reasoning ladder in the Grok model catalog shape
// (supports_reasoning_effort + reasoning_efforts[]).
const grokEffortOption = (value: string, isDefault: boolean) => ({
  value,
  label: `${value[0].toUpperCase()}${value.slice(1)} Effort`,
  ...(isDefault ? { default: true } : {}),
});
export function grokEffortFields(efforts: string[], configuredDefault?: string) {
  const defaultEffort = grokDefaultReasoningEffort(efforts, configuredDefault);
  if (defaultEffort === undefined) return {};
  return {
    supports_reasoning_effort: true,
    reasoning_effort: defaultEffort,
    reasoning_efforts: efforts.map(effort => grokEffortOption(effort, effort === defaultEffort)),
  };
}

/**
 * Membership is load-bearing for Cursor: its wire selector picks the Anthropic Messages path only
 * when NO OpenAI-family type (`chat_completions`/`responses`/`openai_chat`/`openai_responses`)
 * is present. Keep at least one OpenAI-family entry; a unit test guards this.
 */
const OPENCODEX_MODEL_API_TYPES: readonly string[] = Object.freeze(["chat_completions", "responses", "anthropic_messages"]);

const CURSOR_EFFORT_FAMILIES: ReadonlyArray<{ test: RegExp; ladder: readonly string[] }> = [
  { test: /^gpt-5[.-]6-(?:luna|sol|terra)$/u, ladder: ["low", "medium", "high", "xhigh"] },
  { test: /^gpt-5(?:\.\d+)?$/u, ladder: ["low", "medium", "high", "xhigh"] },
  { test: /^claude-opus-5$/u, ladder: ["low", "medium", "high", "xhigh", "max"] },
  { test: /^claude-opus-4[-.](?:7|8)$/u, ladder: ["low", "medium", "high", "xhigh", "max"] },
  { test: /^claude-sonnet-5$/u, ladder: ["low", "medium", "high", "xhigh", "max"] },
  { test: /^claude-opus-4[-.](?:5|6)$/u, ladder: ["low", "medium", "high", "max"] },
  { test: /^claude-sonnet-4[-.]6$/u, ladder: ["low", "medium", "high", "max"] },
  { test: /^grok-4[.-](?:3|5|6)(?:-(?:batch|build|nocomp))?$/u, ladder: ["minimal", "low", "medium", "high", "xhigh"] },
  { test: /^grok-build-latest$/u, ladder: ["minimal", "low", "medium", "high", "xhigh"] },
  { test: /^gemini-3\.[1-9].*flash-lite/u, ladder: [] },
  { test: /^gemini-/u, ladder: ["minimal", "low", "medium", "high"] },
];

export function cursorEffortFamily(modelId: string): string[] | null {
  const id = normalizeCursorPickerId(modelId);
  for (const family of CURSOR_EFFORT_FAMILIES) {
    if (family.test.test(id)) return family.ladder.length > 0 ? [...family.ladder] : null;
  }
  return null;
}

interface CursorEffortPrediction {
  ladder: string[] | null;
  source: "bundle" | "static";
  /** Bundle family id when one matched (e.g. "anthropic-opus-5"); null otherwise. */
  family: string | null;
  outputCap?: number;
}

function normalizeCursorPickerId(modelId: string): string {
  let id = modelId.trim().toLowerCase();
  const slash = id.lastIndexOf("/");
  if (slash !== -1) id = id.slice(slash + 1);
  const at = id.indexOf("@");
  if (at !== -1) id = id.slice(0, at);
  return id;
}

/**
 * `supportsReasoning` is what the gateway row will advertise in
 * `capabilities.supports_reasoning`; Cursor's gemini family withholds its control when that is
 * false (`effortRequiresReasoningCapability`). Callers that do not know the row pass nothing
 * and get the id-only prediction.
 */
export function predictCursorEffort(
  modelId: string,
  table: CursorEffortTable | null,
  supportsReasoning?: boolean,
): CursorEffortPrediction {
  const id = normalizeCursorPickerId(modelId);
  if (table) {
    for (const family of table.families) {
      if (family.pattern.test(id)) {
        if (family.requiresReasoningCapability && supportsReasoning === false) {
          return { ladder: null, source: "bundle", family: family.id };
        }
        return {
          ladder: family.ladder.length > 0 ? [...family.ladder] : null,
          source: "bundle",
          family: family.id,
          ...(family.outputCap !== undefined ? { outputCap: family.outputCap } : {}),
        };
      }
    }
    if (table.bareGpt5?.pattern.test(id)) return { ladder: [...table.bareGpt5.ladder], source: "bundle", family: "gpt-5" };
    return { ladder: null, source: "bundle", family: null };
  }
  const staticLadder = cursorEffortFamily(modelId);
  const gated = supportsReasoning === false && id.startsWith("gemini-") ? null : staticLadder;
  return { ladder: gated, source: "static", family: null };
}

interface ModelCapabilityInput {
  supportsReasoning?: boolean;
  supportsThinkingToggle?: boolean;
  supportsReasoningEffort?: boolean;
  defaultThinkingEnabled?: boolean;
  reasoningEfforts?: readonly string[];
  contextWindow?: number;
  longContextWindow?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  inputModalities?: readonly string[];
}

interface ModelCapabilityFields {
  api_types: readonly string[];
  capabilities: {
    context_length?: number;
    max_input_tokens?: number;
    max_output_tokens?: number;
    /** Cursor's extended-row filter REQUIRES this to contain "text"; every route emits text. */
    output_modalities: string[];
    input_modalities?: string[];
    supports_tool_use: true;
    supports_streaming: true;
    supports_reasoning?: boolean;
    supports_thinking_toggle?: boolean;
    supports_reasoning_effort?: boolean;
    default_thinking_enabled?: boolean;
    supports_vision?: boolean;
    reasoning_effort?: string[];
  };
  /**
   * Mirrored top-level context window for external/legacy client discovery (e.g. pi-ai, DSH)
   * that reads top-level context_window / context_length instead of nested capabilities.
   */
  context_window?: number;
  /**
   * Top-level context length alias matching capabilities.context_length for clients expecting context_length.
   */
  context_length?: number;
  max_input_tokens?: number;
  /**
   * Mirrored top-level max output token limit for external/legacy client discovery.
   */
  max_output_tokens?: number;
  pricing?: { overrides: Array<{ min_prompt_tokens: number }> };
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const floored = Math.floor(value);
  // Catalog limits are safe integers everywhere else; an unsafe finite value is a bad row.
  return floored > 0 && Number.isSafeInteger(floored) ? floored : undefined;
}

export function modelCapabilityFields(input: ModelCapabilityInput): ModelCapabilityFields {
  const efforts = input.supportsReasoning === false || input.supportsReasoningEffort === false ? []
    : (input.reasoningEfforts ?? []).filter(effort => typeof effort === "string" && effort.length > 0);
  // Legacy discovery used an explicit empty ladder to withhold Cursor reasoning controls.
  // Independent capability declarations replace that compatibility inference per axis.
  const legacyEmptyLadder = input.reasoningEfforts?.length === 0
    && input.supportsThinkingToggle === undefined && input.supportsReasoningEffort === undefined;
  const supportsReasoning = input.supportsReasoning
    ?? (input.supportsThinkingToggle === true || input.supportsReasoningEffort === true || efforts.length > 0
      ? true : legacyEmptyLadder ? false : undefined);
  const contextLength = positiveInt(input.contextWindow);
  const longContextLength = positiveInt(input.longContextWindow);
  const maxInputTokens = positiveInt(input.maxInputTokens);
  const maxOutputTokens = positiveInt(input.maxOutputTokens);
  const limits = {
    ...(maxInputTokens !== undefined ? { max_input_tokens: maxInputTokens } : {}),
    ...(maxOutputTokens !== undefined ? { max_output_tokens: maxOutputTokens } : {}),
  };
  const hasLongTier = contextLength !== undefined && longContextLength !== undefined && longContextLength > contextLength;
  const effectiveContextLength = hasLongTier ? longContextLength : contextLength;
  const modalities = Array.isArray(input.inputModalities)
    ? input.inputModalities.filter(modality => typeof modality === "string" && modality.length > 0)
    : undefined;
  const supportsVision = modalities !== undefined ? modalities.includes("image") : undefined;
  return {
    api_types: [...OPENCODEX_MODEL_API_TYPES],
    capabilities: {
      ...(effectiveContextLength !== undefined ? { context_length: effectiveContextLength } : {}),
      ...limits,
      // Once a gateway advertises api_types, Cursor keeps only rows whose output_modalities
      // include "text"; omitting the key drops the row from the extended catalog.
      output_modalities: ["text"],
      ...(modalities !== undefined && modalities.length > 0 ? { input_modalities: [...modalities] } : {}),
      supports_tool_use: true,
      supports_streaming: true,
      ...(supportsReasoning !== undefined ? { supports_reasoning: supportsReasoning } : {}),
      ...(input.supportsThinkingToggle !== undefined ? { supports_thinking_toggle: input.supportsThinkingToggle } : {}),
      ...(input.supportsReasoningEffort !== undefined ? { supports_reasoning_effort: input.supportsReasoningEffort } : {}),
      ...(input.defaultThinkingEnabled !== undefined ? { default_thinking_enabled: input.defaultThinkingEnabled } : {}),
      ...(supportsVision !== undefined ? { supports_vision: supportsVision } : {}),
      ...(efforts.length > 0 ? { reasoning_effort: [...efforts] } : {}),
    },
    ...(effectiveContextLength !== undefined
      ? { context_window: effectiveContextLength, context_length: effectiveContextLength }
      : {}),
    ...limits,
    ...(hasLongTier ? { pricing: { overrides: [{ min_prompt_tokens: contextLength }] } } : {}),
  };
}
