/**
 * OpenAI reasoning-model sampling parameter policy (`temperature` / `top_p`).
 *
 * OpenAI's reasoning models (o1+, GPT-5+, GPT-6+; e.g. `gpt-6-luna`, `gpt-6.1-sol`,
 * `gpt-6.1-terra`, `gpt-6.3-astra`) reject `temperature` and `top_p` whenever reasoning is
 * active (any effort other than `"none"`, or default reasoning on models without a `"none"`
 * level). Sending them produces HTTP 400 on official OpenAI API, Azure OpenAI, and GitHub
 * Copilot:
 * - "Unsupported parameter: 'temperature' is not supported with this model."
 * - "Unsupported value: 'temperature' does not support 0.1 with this model. Only the default (1) value is supported."
 *
 * Scoped strictly to destinations where OpenAI's rules run (OpenAI API, Azure OpenAI, GitHub
 * Copilot); third-party relays, OpenRouter, and other vendors are left untouched.
 */

import { modelRecordValue } from "../../reasoning-effort";
import type { OcxProviderConfig } from "../../types";

const OPENAI_REASONING_MODEL_RE = /^(?:o[1-9]\d*(?:-|$)|gpt-(?:[5-9]|[1-9]\d+)(?:[.-]|$))/i;

/** Known OpenAI reasoning models that accept `reasoning_effort: "none"` (and sampling there). */
const DEFAULT_NONE_CAPABLE_MODELS = new Set([
  "gpt-5.1",
  "gpt-5.2",
  "gpt-5.4",
  "gpt-5.4-mini",
  "gpt-5.4-nano",
  "gpt-5.6-terra",
  "gpt-6.1-terra",
]);

export type SamplingEffortClass = "none" | "default" | "on";

/** Classify a turn's reasoning effort for sampling compatibility & refusal caching. */
export function samplingEffortClass(effort: unknown): SamplingEffortClass {
  if (typeof effort !== "string") return "default";
  const normalized = effort.trim().toLowerCase();
  if (normalized === "") return "default";
  if (normalized === "none") return "none";
  return "on";
}

/** True when `modelId` is an OpenAI reasoning model (o1+, gpt-5+, gpt-6+), excluding `-chat` variants. */
export function isOpenAIReasoningModel(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  return OPENAI_REASONING_MODEL_RE.test(normalized) && !normalized.includes("-chat");
}

/** True when the provider destination runs OpenAI's reasoning sampling rules (OpenAI, Azure, Copilot). */
export function appliesOpenAIReasoningSamplingRules(
  provider: Pick<OcxProviderConfig, "adapter" | "baseUrl">,
): boolean {
  if (provider.adapter === "azure-openai") return true;
  if (typeof provider.baseUrl !== "string" || !provider.baseUrl.trim()) return false;
  let host: string;
  try {
    host = new URL(provider.baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === "api.openai.com"
    || host === "api.githubcopilot.com"
    || host.endsWith(".githubcopilot.com")
    || host.endsWith(".openai.azure.com")
    || host.endsWith(".cognitiveservices.azure.com");
}

/** Whether `modelId` supports `reasoning_effort: "none"` (so omitted effort may keep sampling). */
export function openAIReasoningModelSupportsNoneEffort(
  provider: Pick<OcxProviderConfig, "modelReasoningEfforts" | "reasoningEfforts">,
  modelId: string,
): boolean {
  const configured = modelRecordValue(provider.modelReasoningEfforts, modelId) ?? provider.reasoningEfforts;
  if (configured !== undefined) {
    return configured.some(level => level.toLowerCase() === "none");
  }
  const base = modelId.trim().toLowerCase().replace(/-\d{4}-\d{2}-\d{2}$/, "");
  return DEFAULT_NONE_CAPABLE_MODELS.has(base);
}

/**
 * Strip `temperature` and `top_p` in place when OpenAI reasoning rules forbid them for this
 * destination, model, and effort. Returns true when any field was removed.
 */
export function stripOpenAIReasoningSampling(
  body: Record<string, unknown>,
  provider: Pick<OcxProviderConfig, "adapter" | "baseUrl" | "modelReasoningEfforts" | "reasoningEfforts">,
  modelId: string,
  effort: unknown,
): boolean {
  if (body.temperature === undefined && body.top_p === undefined) return false;
  if (!appliesOpenAIReasoningSamplingRules(provider) || !isOpenAIReasoningModel(modelId)) return false;
  const cls = samplingEffortClass(effort);
  if (cls === "none") return false;
  if (cls === "default" && openAIReasoningModelSupportsNoneEffort(provider, modelId)) return false;
  let changed = false;
  if (body.temperature !== undefined) { delete body.temperature; changed = true; }
  if (body.top_p !== undefined) { delete body.top_p; changed = true; }
  return changed;
}

const UNSUPPORTED_SAMPLING_RE =
  /unsupported parameter[^a-z0-9]{0,20}\\?['"`]?(temperature|top_p)\b\\?['"`]?(?:\s+is\s+not\s+supported)?/gi;

const ONLY_DEFAULT_SAMPLING_RE =
  /\\?['"`](temperature|top_p)\\?['"`]\s+does not support\b.{0,120}?\bonly the default\b/gi;

/**
 * Identify sampling fields (`temperature` / `top_p`) refused by an upstream HTTP 400 body,
 * including both "Unsupported parameter" and OpenAI's "does not support ... Only the default"
 * wording (while leaving out-of-range value errors untouched). On OpenAI reasoning models,
 * refusing either field expands to drop both carried sampling fields so a retry cannot 400
 * a second time on the sibling parameter.
 */
export function detectRefusedSamplingFields(
  status: number,
  errorText: string,
  sentBody: Record<string, unknown>,
  provider?: Pick<OcxProviderConfig, "adapter" | "baseUrl">,
  modelId?: string,
): Array<"temperature" | "top_p"> {
  if (status !== 400 || typeof errorText !== "string" || !errorText) return [];
  const refused = new Set<"temperature" | "top_p">();
  for (const pattern of [UNSUPPORTED_SAMPLING_RE, ONLY_DEFAULT_SAMPLING_RE]) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(errorText)) !== null) {
      const field = match[1]!.toLowerCase() as "temperature" | "top_p";
      if (sentBody[field] !== undefined) refused.add(field);
    }
  }
  if (
    refused.size > 0
    && provider
    && modelId
    && appliesOpenAIReasoningSamplingRules(provider)
    && isOpenAIReasoningModel(modelId)
  ) {
    if (sentBody.temperature !== undefined) refused.add("temperature");
    if (sentBody.top_p !== undefined) refused.add("top_p");
  }
  return [...refused];
}
