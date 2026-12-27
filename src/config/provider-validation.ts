import { isCanonicalOpenAiForwardProvider } from "../providers/openai-tiers";
import { CODEX_FORWARD_BASE_URL } from "../providers/openai-forward-destination";
import { assertWorkBuddyDestination } from "../providers/workbuddy";
import { resolveDshAccountMessagesUrl } from "../providers/dsh-account-destination";
import { M365_COPILOT_BASE_URL } from "../providers/m365-copilot-models";
import { redactSecretString } from "../lib/redact";
import {
  isValidModelDiscoveryModelId,
  MODEL_DISCOVERY_MAX_MODELS,
} from "../providers/model-discovery-limits";
import { isDeclaredReasoningEffort, modelRecordValue } from "../reasoning-effort";
import { encodeRoutedModelId } from "../providers/slug-codec";
import { providerForwardClientHeadersConfigError } from "../lib/provider-client-headers";
import {
  isWirePinnedModel,
  MODEL_ADAPTER_OVERRIDE_ALLOWED,
  REASONING_SUMMARY_DELIVERY_VALUES,
  THINKING_DISPLAY_VALUES,
  UPSTREAM_HTTP_VERSION_VALUES,
  type OcxProviderConfig,
  type ModelCapabilities,
} from "../types";

const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const SENSITIVE_PROVIDER_HEADERS = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "proxy-authorization",
  "x-api-key",
  "x-goog-api-key",
  "x-amz-security-token",
]);
const REASONING_SUMMARY_DELIVERY_SET = new Set<string>(REASONING_SUMMARY_DELIVERY_VALUES);
const THINKING_DISPLAY_SET = new Set<string>(THINKING_DISPLAY_VALUES);
const DISPLAY_NAME_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const MAX_MODEL_DISPLAY_NAME_LENGTH = 128;

/** Stored account settings belong to the built-in Codex login transport. */
export function isCanonicalCodexLoginConfig(name: string, provider: { adapter?: unknown; authMode?: unknown; baseUrl?: unknown }): boolean {
  return name === "openai" && provider.adapter === "openai-responses" && provider.authMode === "forward"
    && typeof provider.baseUrl === "string" && provider.baseUrl.replace(/\/+$/, "") === CODEX_FORWARD_BASE_URL;
}

/** Operator pins share one strict boundary across config and management writes. */
export function pinnedReasoningEffortConfigError(value: unknown, allowClear = false): string | null {
  if (value === undefined || (allowClear && (value === null || value === ""))) return null;
  return typeof value === "string" && isDeclaredReasoningEffort(value)
    ? null : "pinnedReasoningEffort must be a declared reasoning effort";
}

export function modelPinnedEffortsConfigError(
  value: unknown,
  field = "modelPinnedEfforts",
  allowTombstones = false,
): string | null {
  if (value === undefined || (allowTombstones && value === null)) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    return `${field} must be a plain object`;
  }
  const keys = new Set<string>();
  for (const [key, effort] of Object.entries(value)) {
    const normalized = key.trim();
    if (!normalized || ["__proto__", "prototype", "constructor"].includes(normalized)) {
      return `${field} keys must be nonblank model ids and must not be reserved object keys`;
    }
    if (keys.has(normalized)) return `${field} keys must be unique after trimming`;
    keys.add(normalized);
    if (allowTombstones && (effort === null || effort === "")) continue;
    if (typeof effort !== "string" || !isDeclaredReasoningEffort(effort)) {
      return `${field} values must be declared reasoning efforts`;
    }
  }
  return null;
}

/** Apply a validated map patch; null clears the field, entry tombstones remove one key. */
export function mergeModelPinnedEfforts(
  current: Record<string, string> | undefined,
  patch: unknown,
): Record<string, string> | undefined {
  if (patch === undefined) return current === undefined ? undefined : { ...current };
  if (patch === null) return undefined;
  const next = Object.fromEntries(Object.entries(current ?? {}).map(([key, value]) => [key.trim(), value]));
  for (const [key, effort] of Object.entries(patch as Record<string, string | null>)) {
    if (effort === null || effort === "") delete next[key.trim()];
    else next[key.trim()] = effort;
  }
  return Object.keys(next).length ? next : undefined;
}

export function providerReasoningPinsConfigError(provider: Record<string, unknown>): string | null {
  return pinnedReasoningEffortConfigError(provider.pinnedReasoningEffort)
    ?? modelPinnedEffortsConfigError(provider.modelPinnedReasoningEfforts, "modelPinnedReasoningEfforts");
}

/** Validate only pin fields, including callers that bypass the whole-config schema. */
export function configReasoningPinsConfigError(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const globalError = modelPinnedEffortsConfigError(raw.modelPinnedEfforts);
  if (globalError) return globalError;
  if (raw.providers && typeof raw.providers === "object") {
    for (const provider of Object.values(raw.providers)) {
      if (!provider || typeof provider !== "object") continue;
      const error = providerReasoningPinsConfigError(provider as Record<string, unknown>);
      if (error) return error;
    }
  }
  return null;
}

/** Validate a provider destination without coupling DTO callers to config persistence. */
export function providerBaseUrlConfigError(baseUrl: string): string | null {
  try {
    const parsed = new URL(baseUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "baseUrl must be an http(s) URL";
    if (parsed.username || parsed.password) return "baseUrl must not include embedded credentials";
    if (parsed.search || parsed.hash) return "baseUrl must not include query strings or fragments";
  } catch {
    return "baseUrl must be a valid URL";
  }
  return null;
}

/** Validate user-configured provider headers while keeping auth headers on owned fields. */
export function providerHeadersConfigError(headers: unknown): string | null {
  if (headers === undefined) return null;
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return "headers must be an object";
  for (const [name, value] of Object.entries(headers)) {
    const normalized = name.trim().toLowerCase();
    if (!normalized || !HEADER_NAME_PATTERN.test(name)) return "headers must use valid HTTP header names";
    if (SENSITIVE_PROVIDER_HEADERS.has(normalized)) return `headers must not include sensitive header "${name}"; use apiKey/authMode instead`;
    if (typeof value !== "string") return `header "${name}" value must be a string`;
    if (/[\r\n]/.test(value)) return `header "${name}" value must not include line breaks`;
  }
  return null;
}

export { providerForwardClientHeadersConfigError };

/** Keep the configured API-key header style scoped to Anthropic-compatible key auth. */
export function apiKeyTransportConfigError(
  provider: Pick<OcxProviderConfig, "adapter" | "authMode" | "apiKeyTransport">,
): string | null {
  if (provider.apiKeyTransport === undefined) return null;
  if (provider.apiKeyTransport !== "x-api-key" && provider.apiKeyTransport !== "bearer") {
    return 'apiKeyTransport must be "x-api-key" or "bearer"';
  }
  if (provider.adapter !== "anthropic") {
    return "apiKeyTransport is supported only by the anthropic adapter";
  }
  if (provider.authMode === "oauth" || provider.authMode === "forward" || provider.authMode === "local") {
    return "apiKeyTransport requires Anthropic API-key authentication";
  }
  return null;
}

/** Keep local project-file disclosure specific to the Command Code native adapter. */
export function projectContextConfigError(provider: Pick<OcxProviderConfig, "adapter" | "projectContext">): string | null {
  if (provider.projectContext === undefined) return null;
  if (provider.projectContext !== "off" && provider.projectContext !== "on") {
    return 'projectContext must be "off" or "on"';
  }
  return provider.adapter === "command-code" ? null : "projectContext is supported only by the command-code adapter";
}

/** Shared strict boundary for the per-provider upstream HTTP-version pin. */
export function upstreamHttpVersionConfigError(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !(UPSTREAM_HTTP_VERSION_VALUES as readonly string[]).includes(value)) {
    return 'upstreamHttpVersion must be one of "auto", "http1.1", "h1", "http2", "h2", or null to clear';
  }
  return null;
}

export function positiveIntegerRecordConfigError(value: unknown, field: string): string | null {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return `${field} must be a plain object`;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return `${field} must be a plain object with own properties`;
  for (const [key, entry] of Object.entries(value)) {
    if (!key.trim()) return `${field} keys must be nonblank model ids`;
    if (typeof entry !== "number" || !Number.isFinite(entry) || !Number.isInteger(entry) || entry <= 0) {
      return `${field}.${key} must be a positive finite integer`;
    }
  }
  return null;
}

export function positiveIntegerConfigError(value: unknown, field: string): string | null {
  if (value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    return `${field} must be a positive finite integer`;
  }
  return null;
}

export function nonBlankStringArrayConfigError(value: unknown, field: string): string | null {
  if (value === undefined) return null;
  if (!Array.isArray(value)) return `${field} must be an array`;
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== "string" || !entry.trim()) {
      return `${field}.${index} must be a nonblank model id`;
    }
  }
  return null;
}

function isMarkableModelId(id: unknown): id is string {
  return isValidModelDiscoveryModelId(id) && !["__proto__", "prototype", "constructor"].includes(id);
}

/** Load-time repair: one bad entry must not cost the other models their mark. */
export function validUserReasoningEffortModels(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(isMarkableModelId).slice(0, MODEL_DISCOVERY_MAX_MODELS) : [];
}

export function userReasoningEffortModelsConfigError(value: unknown): string | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length > MODEL_DISCOVERY_MAX_MODELS || !value.every(isMarkableModelId)) {
    return "userReasoningEffortModels must be an array of valid model ids";
  }
  return null;
}

/** Normalize only after validation so whitespace-only entries cannot silently disappear. */
export function normalizeNonBlankStringArray(value: readonly string[]): string[] {
  return [...new Set(value.map(entry => entry.trim()))];
}

export function booleanRecordConfigError(value: unknown, field: string): string | null {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return `${field} must be a plain object`;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return `${field} must be a plain object with own properties`;
  for (const [key, entry] of Object.entries(value)) {
    if (!key.trim()) return `${field} keys must be nonblank model ids`;
    if (typeof entry !== "boolean") return `${field}.${key} must be a boolean`;
  }
  return null;
}

/** Validate display-only labels without changing the provider's model identity. */
export function modelDisplayNamesConfigError(
  value: unknown,
  field = "modelDisplayNames",
): string | null {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return `${field} must be a plain object`;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return `${field} must be a plain object with own properties`;
  }
  const entries = Object.entries(value);
  // One discovered model can own one label, so both maps share the same safe cap.
  if (entries.length > MODEL_DISCOVERY_MAX_MODELS) {
    return `${field} must contain at most ${MODEL_DISCOVERY_MAX_MODELS} entries`;
  }
  for (const [modelId, displayName] of entries) {
    if (!isValidModelDiscoveryModelId(modelId)) return `${field} keys must be valid model ids`;
    const safeModelId = JSON.stringify(redactSecretString(modelId));
    if (typeof displayName !== "string") return `${field}.${safeModelId} must be a string`;
    const trimmed = displayName.trim();
    if (!trimmed) return `${field}.${safeModelId} must be nonblank`;
    if (displayName !== trimmed) return `${field}.${safeModelId} must be trimmed`;
    if (displayName.length > MAX_MODEL_DISPLAY_NAME_LENGTH) {
      return `${field}.${safeModelId} must be at most ${MAX_MODEL_DISPLAY_NAME_LENGTH} characters`;
    }
    if (displayName.includes("/")) return `${field}.${safeModelId} must not contain /`;
    if (DISPLAY_NAME_CONTROL_CHARS.test(displayName)) {
      return `${field}.${safeModelId} must not contain control characters`;
    }
  }
  return null;
}

/** Characters that make a Codex catalog selector ambiguous or unrepresentable. */
export const AUTO_REVIEW_MODEL_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\s]/;

/** Validate one auto-review target (provider-wide value or map value). */
export function autoReviewModelTargetConfigError(
  value: unknown,
  field = "autoReviewModel",
  allowClear = false,
): string | null {
  if (value === undefined || (allowClear && value === null)) return null;
  if (typeof value !== "string") return `${field} must be a string`;
  const trimmed = value.trim();
  // `allowClear` callers trim then delete, so whitespace-only is a clear, not a blank selector.
  if (!trimmed) return allowClear ? null : `${field} must be nonblank`;
  if (trimmed.length > 1024 || AUTO_REVIEW_MODEL_CONTROL_CHARS.test(trimmed)) {
    return `${field} must be a catalog selector without whitespace or control characters`;
  }
  return null;
}

/** True when the value is a valid Codex catalog auto-review selector. */
export function isValidAutoReviewModel(value: unknown): value is string {
  return typeof value === "string" && autoReviewModelTargetConfigError(value) === null;
}

/**
 * Validate the global auto-review override block the Models settings panel writes.
 *
 * `enabled` is optional so a save may carry only the model during an edit; `model` follows the
 * same selector rules as the provider-scoped field, and an empty value clears the override.
 */
export function autoReviewOverrideConfigError(value: unknown, field = "autoReviewOverride"): string | null {
  if (value === undefined || value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return `${field} must be a plain object`;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return `${field} must be a plain object with own properties`;
  }
  const block = value as Record<string, unknown>;
  if (block.enabled !== undefined && typeof block.enabled !== "boolean") {
    return `${field}.enabled must be a boolean`;
  }
  return autoReviewModelTargetConfigError(block.model, `${field}.model`, true);
}

/** Canonical model key used for map matching, duplicate detection, and route tombstones. */
export function canonicalAutoReviewModelKey(modelId: string): string {
  return encodeRoutedModelId(modelId.trim());
}

/** Validate a per-model auto-review override map. */
export function autoReviewModelOverridesConfigError(
  value: unknown,
  field = "autoReviewModelOverrides",
  allowTombstones = false,
): string | null {
  if (value === undefined) return null;
  if (value === null && allowTombstones) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return `${field} must be a plain object`;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return `${field} must be a plain object with own properties`;
  }
  const entries = Object.entries(value);
  if (entries.length > MODEL_DISCOVERY_MAX_MODELS) {
    return `${field} must contain at most ${MODEL_DISCOVERY_MAX_MODELS} entries`;
  }
  const canonicalKeys = new Set<string>();
  for (const [modelId, target] of entries) {
    if (!isValidModelDiscoveryModelId(modelId) || ["__proto__", "prototype", "constructor"].includes(modelId)) {
      return `${field} keys must be valid non-reserved model ids`;
    }
    const safeModelId = JSON.stringify(redactSecretString(modelId));
    const canonicalKey = canonicalAutoReviewModelKey(modelId);
    if (canonicalKeys.has(canonicalKey)) {
      return `${field} keys must be unique after trimming and slash normalization`;
    }
    canonicalKeys.add(canonicalKey);
    if (allowTombstones && (target === null || target === "")) continue;
    const targetError = autoReviewModelTargetConfigError(target, `${field}.${safeModelId}`);
    if (targetError) return targetError;
  }
  return null;
}

/** Normalize a persisted auto-review override map (trim, drop blanks, keep insertion order). */
export function normalizeAutoReviewModelOverrides(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out = Object.create(null) as Record<string, string>;
  for (const [modelId, target] of Object.entries(value)) {
    const key = modelId.trim();
    if (!key) continue;
    if (target === null || typeof target !== "string") continue;
    const trimmed = target.trim();
    if (!trimmed) continue;
    out[key] = trimmed;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Validate the management DTO boundary for the opt-in empty-tool-output annotation. */
export function providerEmptyToolOutputConfigError(name: string, provider: unknown): string | null {
  const raw = provider as Record<string, unknown> | null | undefined;
  const value = raw === null || raw === undefined ? undefined : raw.annotateEmptyToolOutputs;
  if (value !== undefined && typeof value !== "boolean") {
    return `provider ${JSON.stringify(redactSecretString(name))} annotateEmptyToolOutputs must be a boolean`;
  }
  return null;
}

export function reasoningSummaryDeliveryRecordConfigError(
  value: unknown,
  supportsReasoningSummaries: unknown,
  field = "modelReasoningSummaryDelivery",
): string | null {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return `${field} must be a plain object`;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return `${field} must be a plain object with own properties`;

  const supports = booleanRecordConfigError(supportsReasoningSummaries, "modelSupportsReasoningSummaries") === null
    && supportsReasoningSummaries && typeof supportsReasoningSummaries === "object"
    ? supportsReasoningSummaries as Record<string, boolean>
    : undefined;
  for (const [key, entry] of Object.entries(value)) {
    if (!key.trim()) return `${field} keys must be nonblank model ids`;
    if (typeof entry !== "string" || !REASONING_SUMMARY_DELIVERY_SET.has(entry)) {
      return `${field}.${key} must be one of: ${REASONING_SUMMARY_DELIVERY_VALUES.join(", ")}`;
    }
    if (modelRecordValue(supports, key) === false) {
      return `${field}.${key} conflicts with modelSupportsReasoningSummaries=false`;
    }
  }
  return null;
}

/** Validate `thinkingDisplay`: one closed vocabulary shared by config and management writes. */
export function thinkingDisplayConfigError(value: unknown, field = "thinkingDisplay"): string | null {
  if (value === undefined) return null;
  if (typeof value !== "string" || !THINKING_DISPLAY_SET.has(value)) {
    return `${field} must be one of: ${THINKING_DISPLAY_VALUES.join(", ")}`;
  }
  return null;
}

/** Validate `modelThinkingDisplay`: a plain map of model id to the same closed vocabulary. */
export function modelThinkingDisplayConfigError(value: unknown, field = "modelThinkingDisplay"): string | null {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return `${field} must be a plain object`;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return `${field} must be a plain object with own properties`;
  for (const [key, entry] of Object.entries(value)) {
    const safeKey = JSON.stringify(redactSecretString(key));
    if (!key.trim()) return `${field} keys must be nonblank model ids`;
    if (["__proto__", "prototype", "constructor"].includes(key)) {
      return `${field} keys must not be reserved object keys`;
    }
    const entryError = thinkingDisplayConfigError(entry, `${field}.${safeKey}`);
    if (entryError) return entryError;
  }
  return null;
}

/** Validate a provider's per-model wire override map against runtime routing rules. */
export function modelAdapterRecordConfigError(
  value: unknown,
  field: string,
  providerName: string,
  provider: { adapter?: unknown; authMode?: unknown; baseUrl?: unknown },
): string | null {
  if (value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return `${field} must be a plain object`;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return `${field} must be a plain object with own properties`;
  const entries = Object.entries(value);
  if (entries.length > 0 && isCanonicalOpenAiForwardProvider(provider as OcxProviderConfig)) {
    return `${field} is not supported on the canonical ChatGPT forward provider`;
  }
  for (const [key, entry] of entries) {
    if (!key.trim()) return `${field} keys must be nonblank model ids`;
    if (typeof entry !== "string" || !MODEL_ADAPTER_OVERRIDE_ALLOWED.has(entry)) {
      return `${field}.${key} must be one of: ${[...MODEL_ADAPTER_OVERRIDE_ALLOWED].join(", ")}`;
    }
    if (isWirePinnedModel(providerName, key.trim(), provider)) {
      return `${field}.${key} cannot be overridden: the upstream only speaks one wire for this model`;
    }
  }
  return null;
}


/**
 * The `dsh-account` row owns the DeepSeek Harness account token, which every helper resolves by this
 * provider name. Keeping the row on its own adapter and DeepSeek's Anthropic host means no generic
 * helper (Anthropic sidecars, discovery, probes) can be pointed at another destination with it.
 */
export function credentialPinnedProviderConfigError(
  providerName: string,
  provider: { adapter?: unknown; baseUrl?: unknown },
): string | null {
  if (providerName === "workbuddy-ai" || provider.adapter === "workbuddy-ai") {
    if (provider.adapter !== undefined && provider.adapter !== "workbuddy-ai") return 'adapter must stay "workbuddy-ai"';
    try { if (typeof provider.baseUrl === "string") assertWorkBuddyDestination(provider.baseUrl); }
    catch { return "WorkBuddy AI credentials require https://www.workbuddy.ai/v2"; }
    return null;
  }
  if (providerName === "m365-copilot") {
    if (provider.adapter !== undefined && provider.adapter !== "m365-copilot") {
      return 'adapter must stay "m365-copilot": its Microsoft account token is pinned to that adapter';
    }
    if (typeof provider.baseUrl === "string" && provider.baseUrl.replace(/\/+$/, "") !== M365_COPILOT_BASE_URL) {
      return `baseUrl must stay on ${M365_COPILOT_BASE_URL}: its Microsoft account token is pinned to that host`;
    }
    return null;
  }
  if (providerName !== "dsh-account") return null;
  if (provider.adapter !== undefined && provider.adapter !== "dsh-account") {
    return 'adapter must stay "dsh-account": its account token is pinned to that adapter';
  }
  if (typeof provider.baseUrl === "string") {
    try { resolveDshAccountMessagesUrl(provider.baseUrl); } catch {
      return "baseUrl must stay on https://api.deepseek.com/anthropic: its account token is pinned to that host";
    }
  }
  return null;
}

function capabilityRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

/** Provider-wide fallback; the same modality vocabulary as exact model declarations. */
export function providerInputModalitiesConfigError(value: unknown): string | null {
  if (value === undefined) return null;
  return Array.isArray(value) && value.length > 0
    && value.every(item => typeof item === "string" && ["text", "image", "audio", "video"].includes(item))
    ? null : "inputModalities must be a nonempty array of text, image, audio or video";
}

/** Strict per-model context-tier values; PATCH accepts null to clear the entire map. */
export function contextTierRecordConfigError(value: unknown, allowClear = false): string | null {
  if (value === undefined || (allowClear && value === null)) return null;
  if (!capabilityRecord(value)) return "modelContextTiers must be a plain object";
  if (Object.keys(value).length > MODEL_DISCOVERY_MAX_MODELS) return "modelContextTiers has too many models";
  for (const [id, tier] of Object.entries(value)) {
    if (!isValidModelDiscoveryModelId(id) || ["__proto__", "prototype", "constructor"].includes(id))
      return "modelContextTiers keys must be exact non-reserved model ids";
    if (tier !== "default" && tier !== "long_context") return "modelContextTiers values must be default or long_context";
  }
  return null;
}

/** Every field one `modelCapabilities` row accepts. */
export const MODEL_CAPABILITY_AXES = ["inputModalities", "contextTier", "video", "deepseekImageFiles", "mistralMaxImages", "maxImagesPerRequest", "toolCalling", "responsesCustomTools", "responsesOutputEncryptedContent", "responsesWebSearchContentTypes", "supportsReasoning", "supportsThinkingToggle", "supportsReasoningEffort", "defaultThinkingEnabled"] as const;
export const MODEL_CAPABILITY_VIDEO_KEYS = ["processing"] as const;

/** Strict writes; only PATCH may carry deletion tombstones. Model IDs are exact. */
export function modelCapabilitiesConfigError(value: unknown, allowTombstones = false): string | null {
  if (value === undefined || (allowTombstones && value === null)) return null;
  if (!capabilityRecord(value)) return "modelCapabilities must be a plain object";
  if (Object.keys(value).length > MODEL_DISCOVERY_MAX_MODELS) return "modelCapabilities has too many models";
  for (const [id, row] of Object.entries(value)) {
    if (!isValidModelDiscoveryModelId(id) || ["__proto__", "prototype", "constructor"].includes(id)) {
      return "modelCapabilities keys must be exact non-reserved model ids without surrounding whitespace";
    }
    if (allowTombstones && row === null) continue;
    if (!capabilityRecord(row)) return "modelCapabilities rows must be plain objects";
    for (const [axis, declaration] of Object.entries(row)) {
      if (!(MODEL_CAPABILITY_AXES as readonly string[]).includes(axis)) return "modelCapabilities contains an unknown axis";
      if (allowTombstones && declaration === null) continue;
      if (axis === "inputModalities") {
        if (!Array.isArray(declaration) || declaration.length === 0
          || declaration.some(item => typeof item !== "string" || !["text", "image", "audio", "video"].includes(item))) {
          return "modelCapabilities inputModalities must be a nonempty array of text, image, audio or video";
        }
      } else if (axis === "contextTier") {
        if (declaration !== "default" && declaration !== "long_context") return "modelCapabilities contextTier must be default or long_context";
      } else if (axis === "mistralMaxImages" || axis === "maxImagesPerRequest") {
        if (typeof declaration !== "number" || !Number.isSafeInteger(declaration) || declaration < 1 || declaration > 1000) {
          return `modelCapabilities ${axis} must be an integer from 1 to 1000`;
        }
      } else if (["deepseekImageFiles", "toolCalling", "responsesCustomTools", "responsesOutputEncryptedContent", "responsesWebSearchContentTypes", "supportsReasoning", "supportsThinkingToggle", "supportsReasoningEffort", "defaultThinkingEnabled"].includes(axis)) {
        if (typeof declaration !== "boolean") return `modelCapabilities ${axis} must be a boolean`;
      } else {
        if (!capabilityRecord(declaration) || Object.keys(declaration).some(key => !(MODEL_CAPABILITY_VIDEO_KEYS as readonly string[]).includes(key))) {
          return "modelCapabilities video must be a plain object containing only processing";
        }
        if (Object.hasOwn(declaration, "processing") && declaration.processing !== "static" && declaration.processing !== "agentic"
          && !(allowTombstones && declaration.processing === null)) return "modelCapabilities video processing must be static or agentic";
      }
    }
  }
  return null;
}

/** Merge a validated patch without sharing nested objects with the live provider. */
export function mergeModelCapabilities(
  current: Record<string, ModelCapabilities> | undefined,
  patch: unknown,
): Record<string, ModelCapabilities> | undefined {
  if (patch === null) return undefined;
  const next = Object.fromEntries(Object.entries(current ?? {}).map(([id, row]) => [id, structuredClone(row)]));
  if (patch !== undefined) for (const [id, raw] of Object.entries(patch as Record<string, Record<string, unknown> | null>)) {
    if (raw === null) { delete next[id]; continue; }
    const row: ModelCapabilities = Object.hasOwn(next, id) ? next[id]! : {};
    for (const [axis, value] of Object.entries(raw)) {
      if (axis === "inputModalities") {
        if (value === null) delete row.inputModalities;
        else row.inputModalities = [...(value as NonNullable<ModelCapabilities["inputModalities"]>)];
      } else if (axis === "contextTier") {
        if (value === null) delete row.contextTier;
        else row.contextTier = value as ModelCapabilities["contextTier"];
      } else if (axis === "deepseekImageFiles") {
        if (value === null) delete row.deepseekImageFiles;
        else row.deepseekImageFiles = value as boolean;
      } else if (axis === "mistralMaxImages" || axis === "maxImagesPerRequest") {
        if (value === null) delete row[axis];
        else row[axis] = value as number;
      } else if (axis === "toolCalling" || axis === "responsesCustomTools" || axis === "responsesOutputEncryptedContent" || axis === "responsesWebSearchContentTypes" || axis === "supportsReasoning" || axis === "supportsThinkingToggle" || axis === "supportsReasoningEffort" || axis === "defaultThinkingEnabled") {
        if (value === null) delete row[axis];
        else row[axis] = value as boolean;
      } else if (axis === "video") {
        if (value === null) delete row.video;
        else {
          const video = { ...(row.video ?? {}) };
          const change = value as { processing?: "static" | "agentic" | null };
          if (Object.hasOwn(change, "processing")) {
            if (change.processing === null) delete video.processing;
            else video.processing = change.processing;
          }
          if (Object.keys(video).length) row.video = video;
          else delete row.video;
        }
      }
    }
    if (Object.keys(row).length) next[id] = row;
    else delete next[id];
  }
  return Object.keys(next).length ? next : undefined;
}

/** Load-only repair preserves independent valid axes; malformed explicit modalities restrict to text. */
export function sanitizeModelCapabilitiesForLoad(value: unknown): Record<string, ModelCapabilities> | undefined {
  if (!capabilityRecord(value)) return undefined;
  const rows: Record<string, ModelCapabilities> = Object.create(null);
  for (const [id, raw] of Object.entries(value).slice(0, MODEL_DISCOVERY_MAX_MODELS)) {
    if (!capabilityRecord(raw) || !isValidModelDiscoveryModelId(id) || ["__proto__", "prototype", "constructor"].includes(id)) continue;
    const row: Record<string, unknown> = {};
    for (const axis of ["inputModalities", "contextTier", "video", "deepseekImageFiles", "mistralMaxImages", "maxImagesPerRequest", "toolCalling", "responsesCustomTools", "responsesOutputEncryptedContent", "responsesWebSearchContentTypes", "supportsReasoning", "supportsThinkingToggle", "supportsReasoningEffort", "defaultThinkingEnabled"] as const) {
      if (!Object.hasOwn(raw, axis)) continue;
      const declaration = raw[axis];
      if (modelCapabilitiesConfigError({ [id]: { [axis]: declaration } }) === null) row[axis] = declaration;
      else if (axis === "inputModalities") row.inputModalities = ["text"];
    }
    const normalized = mergeModelCapabilities(undefined, { [id]: row });
    if (normalized?.[id]) rows[id] = normalized[id];
  }
  return Object.keys(rows).length ? rows : undefined;
}

const PROBE_AXES = ["inputModalities", "reasoningEfforts"] as const;
export const MODEL_CAPABILITY_PROBE_KEYS = ["probedAt", ...PROBE_AXES] as const;
export type ModelCapabilityProbeAxis = typeof PROBE_AXES[number];
const PROBED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

/**
 * Strict check for `modelCapabilityProbes`, the provenance a capability probe records. Each row
 * names the model's probed axes with `true` and carries an ISO 8601 UTC `probedAt`; a row that
 * names no axis is meaningless and rejected, because the field is stored sparsely.
 */
export function modelCapabilityProbesConfigError(value: unknown): string | null {
  if (value === undefined) return null;
  if (!capabilityRecord(value)) return "modelCapabilityProbes must be a plain object";
  if (Object.keys(value).length > MODEL_DISCOVERY_MAX_MODELS) return "modelCapabilityProbes has too many models";
  for (const [id, row] of Object.entries(value)) {
    if (!isValidModelDiscoveryModelId(id) || ["__proto__", "prototype", "constructor"].includes(id)) {
      return "modelCapabilityProbes keys must be exact non-reserved model ids";
    }
    if (!capabilityRecord(row)) return "modelCapabilityProbes rows must be plain objects";
    if (Object.keys(row).some(key => !(MODEL_CAPABILITY_PROBE_KEYS as readonly string[]).includes(key))) {
      return "modelCapabilityProbes contains an unknown field";
    }
    if (typeof row.probedAt !== "string" || !PROBED_AT_PATTERN.test(row.probedAt) || Number.isNaN(Date.parse(row.probedAt))) {
      return "modelCapabilityProbes probedAt must be an ISO 8601 UTC timestamp";
    }
    for (const axis of PROBE_AXES) {
      if (Object.hasOwn(row, axis) && row[axis] !== true) return `modelCapabilityProbes ${axis} must be true`;
    }
    if (!PROBE_AXES.some(axis => row[axis] === true)) return "modelCapabilityProbes rows must name at least one probed axis";
  }
  return null;
}

/** The declaration a probe flag labels: the model's input modalities or its reasoning ladder. */
function probedDeclaration(provider: OcxProviderConfig, id: string, axis: ModelCapabilityProbeAxis): unknown {
  return axis === "inputModalities"
    ? provider.modelCapabilities && Object.hasOwn(provider.modelCapabilities, id) ? provider.modelCapabilities[id]?.inputModalities : undefined
    : provider.modelReasoningEfforts && Object.hasOwn(provider.modelReasoningEfforts, id) ? provider.modelReasoningEfforts[id] : undefined;
}

/**
 * The `[model, axis]` flags whose declaration differs between two rows, for the models `probes`
 * labels. A flag carried onto a changed declaration would label a manual value as probed.
 */
export function changedModelCapabilityProbeAxes(
  probes: NonNullable<OcxProviderConfig["modelCapabilityProbes"]>,
  before: OcxProviderConfig,
  after: OcxProviderConfig,
): Array<readonly [string, ModelCapabilityProbeAxis]> {
  const changed: Array<readonly [string, ModelCapabilityProbeAxis]> = [];
  for (const [id, row] of Object.entries(probes)) {
    for (const axis of PROBE_AXES) {
      if (row?.[axis] === true && JSON.stringify(probedDeclaration(before, id, axis)) !== JSON.stringify(probedDeclaration(after, id, axis))) {
        changed.push([id, axis]);
      }
    }
  }
  return changed;
}

/**
 * Rebuild `modelCapabilityProbes` so a flag never outlives the declaration it labels, optionally
 * dropping named `[model, axis]` flags first (a manual edit wins). Always writes a fresh record and
 * never mutates the stored one, because PATCH works on a shallow copy of the live row. The field is
 * removed when nothing is left. Returns whether any flag was dropped.
 */
export function pruneModelCapabilityProbes(
  provider: OcxProviderConfig,
  dropped: Iterable<readonly [string, ModelCapabilityProbeAxis]> = [],
): boolean {
  const probes = provider.modelCapabilityProbes;
  if (probes === undefined) return false;
  const drop = new Set([...dropped].map(([id, axis]) => `${axis}\u0000${id}`));
  const declared = (id: string, axis: ModelCapabilityProbeAxis) => Array.isArray(probedDeclaration(provider, id, axis));
  const next: NonNullable<OcxProviderConfig["modelCapabilityProbes"]> = {};
  let changed = false;
  for (const [id, row] of Object.entries(probes)) {
    if (["__proto__", "prototype", "constructor"].includes(id)) { changed = true; continue; }
    const kept: NonNullable<OcxProviderConfig["modelCapabilityProbes"]>[string] = { probedAt: row.probedAt };
    for (const axis of PROBE_AXES) {
      if (row[axis] !== true) continue;
      if (!drop.has(`${axis}\u0000${id}`) && declared(id, axis)) kept[axis] = true;
      else changed = true;
    }
    if (kept.inputModalities || kept.reasoningEfforts) next[id] = kept;
  }
  if (Object.keys(next).length > 0) provider.modelCapabilityProbes = next;
  else delete provider.modelCapabilityProbes;
  return changed;
}

/** A PATCH of `modelCapabilities` that touches a model's input modalities makes that axis manual. */
export function dropPatchedModelCapabilityProbes(provider: OcxProviderConfig, patch: unknown): void {
  const probes = provider.modelCapabilityProbes;
  if (probes === undefined) return;
  const ids = patch === null ? Object.keys(probes) : capabilityRecord(patch)
    ? Object.entries(patch).filter(([, row]) => row === null || (capabilityRecord(row) && Object.hasOwn(row, "inputModalities"))).map(([id]) => id)
    : [];
  pruneModelCapabilityProbes(provider, ids.map(id => [id, "inputModalities"] as const));
}

/**
 * Same-name `POST /api/providers` overwrite: the provider form never sends the provenance, so an
 * omitted field carries the live row's flags only if the destination stays the same. The form never sends reasoning ladders either, so on
 * a same-destination save that omits `modelReasoningEfforts` a probe-written ladder is carried with
 * its flag. Then a carried flag whose declaration the overwrite changed, and every flag whose
 * declaration did not survive, is dropped. A submitted value is validated by
 * `providerCompatFieldConfigError`.
 */
export function carryModelCapabilityProbes(
  candidate: OcxProviderConfig,
  submitted: Record<string, unknown>,
  live: OcxProviderConfig | undefined,
  keepsDestination = false,
): void {
  const probes = live?.modelCapabilityProbes;
  if (Object.hasOwn(submitted, "modelCapabilityProbes") || !live || !probes) {
    pruneModelCapabilityProbes(candidate);
    return;
  }
  if (!keepsDestination) {
    delete candidate.modelCapabilityProbes;
    return;
  }
  if (!Object.hasOwn(submitted, "modelReasoningEfforts")) {
    for (const [id, row] of Object.entries(probes)) {
      const ladder = probedDeclaration(live, id, "reasoningEfforts");
      if (row?.reasoningEfforts !== true || !Array.isArray(ladder) || ["__proto__", "prototype", "constructor"].includes(id)) continue;
      candidate.modelReasoningEfforts = { ...(candidate.modelReasoningEfforts ?? {}), [id]: [...ladder] };
    }
  }
  candidate.modelCapabilityProbes = structuredClone(probes);
  pruneModelCapabilityProbes(candidate, changedModelCapabilityProbeAxes(probes, live, candidate));
}
