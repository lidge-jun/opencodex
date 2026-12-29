import {
  canonicalAutoReviewModelKey,
  contextTierRecordConfigError,
  dropPatchedModelCapabilityProbes,
  mergeModelCapabilities,
  modelCapabilitiesConfigError,
} from "../../config/provider-validation";
import { DECLARABLE_HOSTED_TOOL_TYPES } from "../../responses/hosted-tool-policy";
import {
  nonBlankStringArrayConfigError,
  normalizeNonBlankStringArray,
  providerHeadersConfigError,
  requestPacingConfigError,
  upstreamHttpVersionConfigError,
} from "../../config";
import { applyAgyAcpPatchFields } from "./provider-agy-acp-fields";
import { applyProviderPinFields } from "./provider-pin-fields";
import { applyProviderCompatPatchFields, providerOverwriteKeepsDestination, sampleProviderOverwrite } from "./provider-overwrite-carry";
import { providerMatchesRegistryTransport } from "../../providers/registry";
import { CODEX_FORWARD_BASE_URL, isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { modelAutoCompactTokenLimitsConfigError } from "../../providers/auto-compact-budget";
import { getProviderRegistryEntry } from "../../providers/registry";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import { applyThinkingDisplayPatchFields } from "./provider-thinking-display-patch";
import { applyOpenRouterRoutingPatchFields } from "./provider-openrouter-routing-patch";
import { XAI_RESPONSES_OPT_IN_MODELS, XAI_RESPONSES_DEFAULT_VERSION } from "../../providers/xai-responses-opt-in";
import { githubCopilotHostConfigError, normalizeGithubCopilotHost } from "../../oauth/github-copilot-host";
import { isPlainRecord } from "./shared";

type ProviderPatchApplication =
  | { error: string }
  | {
      next: OcxProviderConfig;
      touched: boolean;
      editorTouched: boolean;
      enablingOpenAi: boolean;
      headersTouched: boolean;
    };

// A plain policy still replaces the block. The dashboard uses a distinct edit envelope so
// older servers reject the unknown field instead of accidentally replacing the whole policy.
// Recompute on each pass, including the replay under the write lock after destination validation.
function materializeRetryEdit(
  name: string, current: OcxProviderConfig, next: OcxProviderConfig, body: Record<string, unknown>,
): { body: Record<string, unknown> } | { error: string } {
  const value = body.transientRetryOn5xx;
  if (!isPlainRecord(value) || !Object.hasOwn(value, "edit")) return { body };
  if (name !== "openai" || !isCanonicalOpenAiForwardProvider(current) || !isCanonicalOpenAiForwardProvider(next)) {
    return { error: "retry edits require the canonical openai provider" };
  }
  const edit = value.edit;
  if (Object.keys(value).length !== 1 || !isPlainRecord(edit) || !Object.keys(edit).length) {
    return { error: "transientRetryOn5xx.edit must be a nonempty object without sibling fields" };
  }
  const saved = current.transientRetryOn5xx;
  const policy: Record<string, unknown> = { ...saved };
  if (Object.hasOwn(edit, "attempts")) {
    // A reset can drop a redundant enable, but must keep a disabled Pool hold dormant.
    if (edit.attempts === null) {
      if (saved?.enabled === true) delete policy.enabled;
    } else if (saved?.enabled === false) {
      delete policy.enabled; // Only an explicit count opts back in.
    }
    if (edit.attempts === null || edit.attempts === 1 || saved?.enabled === false || (saved?.attempts ?? 0) <= 1) {
      delete policy.overloadBackoff;
    }
  }
  for (const [key, change] of Object.entries(edit)) {
    if (key !== "attempts" && key !== "holdMaxMs" && key !== "overloadBackoff") {
      return { error: "unknown transientRetryOn5xx.edit field" };
    }
    if (change === null) delete policy[key];
    else policy[key] = change;
  }
  if (edit.overloadBackoff === "extended" &&
      (policy.enabled === false || typeof policy.attempts !== "number" || policy.attempts <= 1)) {
    return { error: "extended overload waits require at least two enabled sends" };
  }
  // The regular replacement path validates all merged values with the config schema.
  return { body: { ...body, transientRetryOn5xx: Object.keys(policy).length ? policy : null } };
}

export function applyProviderPatchFields(
  name: string,
  provider: OcxProviderConfig,
  rawBody: Record<string, unknown>,
  keys: string[],
  config: OcxConfig,
): ProviderPatchApplication {
  const next: OcxProviderConfig = { ...provider };
  let touched = false;
  let headersTouched = false;

  if (Object.hasOwn(rawBody, "disabled")) {
    if (typeof rawBody.disabled !== "boolean") return { error: "disabled must be a boolean" };
    if (rawBody.disabled && name === config.defaultProvider) {
      return { error: "cannot disable the default provider; set another default first" };
    }
    next.disabled = rawBody.disabled;
    touched = true;
  }
  if (Object.hasOwn(rawBody, "adapter")) {
    if (typeof rawBody.adapter !== "string" || !rawBody.adapter.trim()) return { error: "adapter must be a non-empty string" };
    next.adapter = rawBody.adapter.trim();
    touched = true;
  }
  if (Object.hasOwn(rawBody, "baseUrl")) {
    if (typeof rawBody.baseUrl !== "string" || !rawBody.baseUrl.trim()) return { error: "baseUrl must be a non-empty string" };
    next.baseUrl = rawBody.baseUrl.trim();
    touched = true;
  }
  if (Object.hasOwn(rawBody, "defaultModel")) {
    if (typeof rawBody.defaultModel !== "string") return { error: "defaultModel must be a string" };
    const dm = rawBody.defaultModel.trim();
    if (dm) next.defaultModel = dm;
    else delete next.defaultModel;
    touched = true;
  }
  for (const field of ["project", "location"] as const) {
    if (!Object.hasOwn(rawBody, field)) continue;
    const value = rawBody[field];
    if (typeof value !== "string") return { error: `${field} must be a string` };
    if (value.trim()) next[field] = value.trim();
    else delete next[field];
    touched = true;
  }
  if (Object.hasOwn(rawBody, "authMode")) {
    if (typeof rawBody.authMode !== "string") return { error: "authMode must be a string" };
    const mode = rawBody.authMode.trim();
    if (mode === "key" || mode === "forward" || mode === "oauth" || mode === "local") {
      next.authMode = mode;
      touched = true;
    } else if (mode === "") {
      delete next.authMode;
      touched = true;
    } else {
      return { error: "authMode must be key, forward, oauth, or local" };
    }
  }
  if (Object.hasOwn(rawBody, "apiKeyTransport")) {
    const transport = rawBody.apiKeyTransport;
    if (transport === "x-api-key" || transport === "bearer") {
      next.apiKeyTransport = transport;
      touched = true;
    } else if (transport === "") {
      delete next.apiKeyTransport;
      touched = true;
    } else {
      return { error: "apiKeyTransport must be x-api-key, bearer, or empty to clear" };
    }
  }
  if (Object.hasOwn(rawBody, "note")) {
    if (typeof rawBody.note !== "string") return { error: "note must be a string" };
    const note = rawBody.note.trim();
    if (note) next.note = note;
    else delete next.note;
    touched = true;
  }
  if (Object.hasOwn(rawBody, "allowPrivateNetwork")) {
    if (typeof rawBody.allowPrivateNetwork !== "boolean") return { error: "allowPrivateNetwork must be a boolean" };
    next.allowPrivateNetwork = rawBody.allowPrivateNetwork;
    touched = true;
  }
  if (Object.hasOwn(rawBody, "videoApi")) {
    const value = rawBody.videoApi;
    if (value === null || value === "") delete next.videoApi;
    else if (value === "xai" || value === "openai") next.videoApi = value;
    else return { error: "videoApi must be xai, openai, or null to clear" };
    touched = true;
  }
  if (Object.hasOwn(rawBody, "liveModels")) {
    if (typeof rawBody.liveModels !== "boolean") return { error: "liveModels must be a boolean" };
    next.liveModels = rawBody.liveModels;
    touched = true;
  }
  const agyAcp = applyAgyAcpPatchFields(name, next, rawBody, config);
  if ("error" in agyAcp) return agyAcp;
  if (agyAcp.touched) touched = true;
  if (Object.hasOwn(rawBody, "annotateEmptyToolOutputs")) {
    const value = rawBody.annotateEmptyToolOutputs;
    if (value === null) {
      delete next.annotateEmptyToolOutputs;
    } else if (typeof value === "boolean") {
      next.annotateEmptyToolOutputs = value;
    } else {
      return { error: "annotateEmptyToolOutputs must be a boolean or null" };
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "fastEnabled")) {
    const value = rawBody.fastEnabled;
    if (value === null) delete next.fastEnabled;
    else if (typeof value === "boolean") next.fastEnabled = value;
    else return { error: "fastEnabled must be a boolean or null" };
    touched = true;
  }
  if (Object.hasOwn(rawBody, "xaiResponsesOptIn")) {
    if (name !== "xai") return { error: "xaiResponsesOptIn is valid only for provider xai" };
    if (typeof rawBody.xaiResponsesOptIn !== "boolean") {
      return { error: "xaiResponsesOptIn must be a boolean" };
    }
    const modelAdapters = { ...(next.modelAdapters ?? {}) };
    for (const model of XAI_RESPONSES_OPT_IN_MODELS) {
      if (rawBody.xaiResponsesOptIn) modelAdapters[model] = "openai-responses";
      else modelAdapters[model] = "openai-chat";
    }
    if (Object.keys(modelAdapters).length > 0) next.modelAdapters = modelAdapters;
    else delete next.modelAdapters;
    next.xaiResponsesDefaultVersion = Math.max(next.xaiResponsesDefaultVersion ?? 0, XAI_RESPONSES_DEFAULT_VERSION);
    touched = true;
  }
  if (Object.hasOwn(rawBody, "requestPacing")) {
    const value = rawBody.requestPacing;
    if (value === null) {
      delete next.requestPacing;
    } else {
      if (!isPlainRecord(value)) return { error: "requestPacing must be a plain object or null" };
      const pacingError = requestPacingConfigError(value);
      if (pacingError) return { error: pacingError };
      // `requestPacingConfigError` is the runtime narrowing boundary above; keep the
      // assertion explicit because a generic plain record cannot express `enabled`.
      next.requestPacing = structuredClone(value) as unknown as OcxProviderConfig["requestPacing"];
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "upstreamHttpVersion")) {
    const value = rawBody.upstreamHttpVersion;
    if (value === null || value === "") {
      delete next.upstreamHttpVersion;
    } else {
      const versionError = upstreamHttpVersionConfigError(value);
      if (versionError) return { error: versionError };
      // `upstreamHttpVersionConfigError` is the shared write boundary; the assertion is
      // explicit because the incoming value is an unknown JSON scalar.
      next.upstreamHttpVersion = value as OcxProviderConfig["upstreamHttpVersion"];
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "upstreamWebsocket")) {
    if (typeof rawBody.upstreamWebsocket !== "boolean") return { error: "upstreamWebsocket must be a boolean" };
    next.upstreamWebsocket = rawBody.upstreamWebsocket;
    touched = true;
  }
  if (Object.hasOwn(rawBody, "upstreamWebsocketCooldown")) {
    if (typeof rawBody.upstreamWebsocketCooldown !== "boolean") return { error: "upstreamWebsocketCooldown must be a boolean" };
    next.upstreamWebsocketCooldown = rawBody.upstreamWebsocketCooldown;
    touched = true;
  }
  // The Models page edits the catalog hints in place; keep them on the existing
  // provider mutation path so validation, cache invalidation, and convergence stay unified (#1073).
  if (Object.hasOwn(rawBody, "contextWindow")) {
    const value = rawBody.contextWindow;
    if (value === null) {
      delete next.contextWindow;
    // `Number.isInteger(1e100)` is true, so an integer check alone admits a value that
    // serializes into the catalog as an enormous number and can make Codex reject the whole
    // file. Safe-integer is the real bound for something that ends up in a JSON int field.
    } else if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
      next.contextWindow = value;
    } else {
      return { error: "contextWindow must be a positive safe integer or null" };
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "modelCapabilities")) {
    const error = modelCapabilitiesConfigError(rawBody.modelCapabilities, true);
    if (error) return { error };
    const capabilities = mergeModelCapabilities(next.modelCapabilities, rawBody.modelCapabilities);
    if (capabilities === undefined) delete next.modelCapabilities;
    else next.modelCapabilities = capabilities;
    dropPatchedModelCapabilityProbes(next, rawBody.modelCapabilities);
    touched = true;
  }
  if (Object.hasOwn(rawBody, "modelContextTiers")) {
    const error = contextTierRecordConfigError(rawBody.modelContextTiers, true);
    if (error) return { error };
    if (rawBody.modelContextTiers === null) delete next.modelContextTiers;
    else next.modelContextTiers = Object.assign(Object.create(null), next.modelContextTiers ?? {}, rawBody.modelContextTiers);
    touched = true;
  }
  if (Object.hasOwn(rawBody, "githubCopilotHost")) {
    if (name !== "github-copilot") return { error: "githubCopilotHost is valid only for provider github-copilot" };
    const value = rawBody.githubCopilotHost;
    if (value === null || value === "") {
      delete next.githubCopilotHost;
    } else {
      const error = githubCopilotHostConfigError(value);
      if (error) return { error };
      next.githubCopilotHost = normalizeGithubCopilotHost(value)!;
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "modelContextWindows")) {
    const value = rawBody.modelContextWindows;
    if (value === null) {
      delete next.modelContextWindows;
    } else {
      if (!isPlainRecord(value)) return { error: "modelContextWindows must be a plain object or null" };
      // A prototype-named model id must survive the merge: assigning
      // "__proto__" on an ordinary object invokes the inherited setter instead
      // of creating an own property, so the PATCH would report success while
      // silently dropping that override.
      const windows: Record<string, number> = Object.assign(
        Object.create(null),
        next.modelContextWindows ?? {},
      );
      for (const [model, window] of Object.entries(value)) {
        if (!model.trim()) return { error: "modelContextWindows keys must be nonblank model ids" };
        if (window === null) {
          delete windows[model];
          continue;
        }
        if (typeof window !== "number" || !Number.isSafeInteger(window) || window <= 0) {
          return { error: "modelContextWindows values must be positive safe integers or null" };
        }
        windows[model] = window;
      }
      if (Object.keys(windows).length > 0) next.modelContextWindows = windows;
      else delete next.modelContextWindows;
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "pinnedReasoningEffort") || Object.hasOwn(rawBody, "modelPinnedReasoningEfforts")) {
    const error = applyProviderPinFields(next, rawBody, provider);
    if (error) return { error };
    touched = true;
  }
  if (Object.hasOwn(rawBody, "autoReviewModel")) {
    const value = rawBody.autoReviewModel;
    if (value === null || value === "") {
      delete next.autoReviewModel;
    } else if (typeof value === "string" && value.trim()) {
      next.autoReviewModel = value.trim();
    } else {
      return { error: "autoReviewModel must be a catalog selector string or null" };
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "autoReviewModelOverrides")) {
    const value = rawBody.autoReviewModelOverrides;
    if (value === null) {
      delete next.autoReviewModelOverrides;
    } else if (isPlainRecord(value)) {
      const merged: Record<string, string> = { ...(next.autoReviewModelOverrides ?? {}) };
      const existingByCanonical = new Map<string, string>();
      for (const existingKey of Object.keys(merged)) {
        existingByCanonical.set(canonicalAutoReviewModelKey(existingKey), existingKey);
      }
      const submittedCanonicalKeys = new Set<string>();
      for (const [model, target] of Object.entries(value)) {
        const key = model.trim();
        if (["__proto__", "prototype", "constructor"].includes(key)) {
          return { error: "autoReviewModelOverrides keys must be non-reserved model ids" };
        }
        const canonicalKey = canonicalAutoReviewModelKey(model);
        // Uniqueness is enforced before the tombstone branch: a clear and a set that normalize to
        // the same key would otherwise resolve in object order instead of being rejected.
        if (submittedCanonicalKeys.has(canonicalKey)) {
          return { error: "autoReviewModelOverrides keys must be unique after trimming and slash normalization" };
        }
        submittedCanonicalKeys.add(canonicalKey);
        if (target === null || target === "") {
          const previousKey = existingByCanonical.get(canonicalKey);
          if (previousKey !== undefined) delete merged[previousKey];
          if (Object.hasOwn(merged, key)) delete merged[key];
          continue;
        }
        if (typeof target !== "string" || !target.trim()) {
          return { error: "autoReviewModelOverrides values must be catalog selectors, null, or empty to remove" };
        }
        const previousKey = existingByCanonical.get(canonicalKey);
        if (previousKey !== undefined && previousKey !== key) delete merged[previousKey];
        merged[key] = target.trim();
        existingByCanonical.set(canonicalKey, key);
      }
      if (Object.keys(merged).length > 0) next.autoReviewModelOverrides = merged;
      else delete next.autoReviewModelOverrides;
    } else {
      return { error: "autoReviewModelOverrides must be a plain object or null" };
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "modelAutoCompactTokenLimits")) {
    const value = rawBody.modelAutoCompactTokenLimits;
    const error = modelAutoCompactTokenLimitsConfigError(value, {
      allowTombstones: true,
      requireNativeIds: name === "openai",
    });
    if (error) return { error };
    if (value === null) {
      delete next.modelAutoCompactTokenLimits;
    } else {
      const budgets: Record<string, number> = Object.assign(
        Object.create(null) as Record<string, number>,
        next.modelAutoCompactTokenLimits ?? {},
      );
      for (const [model, budget] of Object.entries(value as Record<string, number | null>)) {
        if (budget === null) delete budgets[model];
        else budgets[model] = budget;
      }
      if (Object.keys(budgets).length > 0) next.modelAutoCompactTokenLimits = budgets;
      else delete next.modelAutoCompactTokenLimits;
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "modelSupportsServiceTier")) {
    const value = rawBody.modelSupportsServiceTier;
    if (value === null) {
      delete next.modelSupportsServiceTier;
    } else {
      if (!isPlainRecord(value)) return { error: "modelSupportsServiceTier must be a plain object or null" };
      const capabilities: Record<string, boolean> = { ...(next.modelSupportsServiceTier ?? {}) };
      for (const [model, supported] of Object.entries(value)) {
        if (!model.trim()) return { error: "modelSupportsServiceTier keys must be nonblank model ids" };
        if (supported === null) {
          delete capabilities[model];
          continue;
        }
        if (typeof supported !== "boolean") {
          return { error: "modelSupportsServiceTier values must be booleans or null" };
        }
        capabilities[model] = supported;
      }
      if (Object.keys(capabilities).length > 0) next.modelSupportsServiceTier = capabilities;
      else delete next.modelSupportsServiceTier;
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "modelSuppressSyntheticMax")) {
    const value = rawBody.modelSuppressSyntheticMax;
    if (value === null) {
      delete next.modelSuppressSyntheticMax;
    } else {
      if (!isPlainRecord(value)) return { error: "modelSuppressSyntheticMax must be a plain object or null" };
      const capabilities: Record<string, boolean> = { ...(next.modelSuppressSyntheticMax ?? {}) };
      for (const [model, suppressed] of Object.entries(value)) {
        if (!model.trim()) return { error: "modelSuppressSyntheticMax keys must be nonblank model ids" };
        if (suppressed === null) {
          delete capabilities[model];
          continue;
        }
        if (typeof suppressed !== "boolean") {
          return { error: "modelSuppressSyntheticMax values must be booleans or null" };
        }
        capabilities[model] = suppressed;
      }
      if (Object.keys(capabilities).length > 0) next.modelSuppressSyntheticMax = capabilities;
      else delete next.modelSuppressSyntheticMax;
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "thinkingDisplay") || Object.hasOwn(rawBody, "modelThinkingDisplay")) {
    const displayError = applyThinkingDisplayPatchFields(next, rawBody);
    if (displayError) return displayError;
    touched = true;
  }
  if (Object.hasOwn(rawBody, "openRouterRouting") || Object.hasOwn(rawBody, "modelOpenRouterRouting")) {
    const routingError = applyOpenRouterRoutingPatchFields(next, rawBody);
    if (routingError) return routingError;
    touched = true;
  }
  if (Object.hasOwn(rawBody, "noStructuredOutputModels")) {
    const value = rawBody.noStructuredOutputModels;
    if (value === null) {
      delete next.noStructuredOutputModels;
    } else {
      const error = nonBlankStringArrayConfigError(value, "noStructuredOutputModels");
      if (error) return { error };
      const models = normalizeNonBlankStringArray(value as string[]);
      if (models.length > 0) next.noStructuredOutputModels = models;
      else delete next.noStructuredOutputModels;
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "noJsonSchemaModels")) {
    const value = rawBody.noJsonSchemaModels;
    if (value === null) {
      delete next.noJsonSchemaModels;
    } else {
      const error = nonBlankStringArrayConfigError(value, "noJsonSchemaModels");
      if (error) return { error };
      const models = normalizeNonBlankStringArray(value as string[]);
      if (models.length > 0) next.noJsonSchemaModels = models;
      else delete next.noJsonSchemaModels;
    }
    touched = true;
  }
  // The conditional list (#8204) shares the unconditional list's vocabulary and clearing rules.
  for (const field of ["unsupportedHostedTools", "unsupportedHostedToolsWithClientTools"] as const) {
    if (!Object.hasOwn(rawBody, field)) continue;
    const value = rawBody[field];
    if (value === null) {
      delete next[field];
    } else {
      const error = nonBlankStringArrayConfigError(value, field);
      if (error) return { error };
      const tools = normalizeNonBlankStringArray(value as string[]);
      const unknownTool = tools.find(tool => !DECLARABLE_HOSTED_TOOL_TYPES.has(tool));
      if (unknownTool !== undefined) {
        return {
          error: `${field} must name only hosted tool types: `
            + `${[...DECLARABLE_HOSTED_TOOL_TYPES].join(", ")}`,
        };
      }
      if (tools.length > 0) next[field] = tools;
      else delete next[field];
    }
    touched = true;
  }
  for (const field of ["retainModels", "embeddingModels", "omitReasoningEffortWithToolsModels"] as const) {
    if (!Object.hasOwn(rawBody, field)) continue;
    const value = rawBody[field];
    if (value === null) delete next[field];
    else {
      const error = nonBlankStringArrayConfigError(value, field);
      if (error) return { error };
      const models = normalizeNonBlankStringArray(value as string[]);
      if (models.length > 0) next[field] = models;
      else delete next[field];
    }
    touched = true;
  }
  // The reasoning-replay lists, foldDeveloperRoleToSystem and reasoningWireFormat (#5563).
  const retry = materializeRetryEdit(name, provider, next, rawBody);
  if ("error" in retry) return { error: retry.error };
  const compat = applyProviderCompatPatchFields(retry.body, next, name);
  if ("error" in compat) return { error: compat.error };
  if (compat.touched) touched = true;

  // headers is the one object-valued field in the mask. PATCH semantics merge it
  // shallowly into the existing block so a single fingerprint header can be added
  // without wiping the rest; null or an empty object clears user-managed headers.
  if (Object.hasOwn(rawBody, "headers")) {
    const headersValue = rawBody.headers;
    if (headersValue === null || (isPlainRecord(headersValue) && Object.keys(headersValue).length === 0)) {
      // Registry-owned static metadata (e.g. meta-muse's x-api-version marker)
      // is not user-managed: restoring it keeps the upstream transport intact after a
      // clear instead of deleting the whole block.
      const entry = getProviderRegistryEntry(name);
      if (entry?.staticHeaders && providerMatchesRegistryTransport(name, next)) {
        next.headers = { ...entry.staticHeaders };
      } else {
        delete next.headers;
      }
    } else {
      if (!isPlainRecord(headersValue)) return { error: "headers must be an object" };
      const headersError = providerHeadersConfigError(headersValue);
      if (headersError) return { error: headersError };
      // Header names are case-insensitive on the wire. Drop any existing key whose
      // lowercase name collides with an incoming one, or Headers normalization would
      // send a combined "x-custom: v1, v2" value upstream.
      const incoming = new Map(
        Object.entries(headersValue as Record<string, string>).map(([key, value]) => [key.toLowerCase(), [key, value] as const]),
      );
      const merged: Record<string, string> = {};
      for (const [key, value] of Object.entries(next.headers ?? {})) {
        if (!incoming.has(key.toLowerCase())) merged[key] = value;
      }
      for (const [key, value] of incoming.values()) merged[key] = value;
      next.headers = merged;
    }
    touched = true;
    headersTouched = true;
  }

  if (!touched) return { error: "no recognized fields to update" };

  // A disabled-only toggle preserves the v2 fast lane for non-openai providers: it changes
  // routing eligibility, not the provider shape. Re-enabling `openai` is different — a
  // malformed disabled row must not come back online unchanged, so canonicalize/reject
  // against the same built-in gate used by mode PATCH and POST.
  const editorTouched = keys.some(key => key !== "disabled");
  const enablingOpenAi = name === "openai"
    && Object.hasOwn(rawBody, "disabled")
    && rawBody.disabled === false
    && provider.disabled === true;
  if (!editorTouched && enablingOpenAi) {
    if (!isCanonicalOpenAiForwardProvider(next)) {
      return { error: "provider openai must be the canonical built-in provider" };
    }
    // Persist the byte-identical canonical URL so config.ts startup checks (case-sensitive)
    // accept the row after we fill mode. Equivalent hosts like CHATGPT.com/:443 normalize here.
    next.baseUrl = CODEX_FORWARD_BASE_URL;
    // Fill missing mode so a disabled canonical row becomes a complete live openai entry.
    if (next.codexAccountMode !== "pool" && next.codexAccountMode !== "direct") {
      next.codexAccountMode = "pool";
    }
    if (next.disabled === false) delete next.disabled;
    // Canonical openai never uses private-network opt-in; drop a stale flag that
    // was ignored for the DNS probe so it cannot linger on the live row.
    delete next.allowPrivateNetwork;
  }
  if (next.modelCapabilityProbes && !providerOverwriteKeepsDestination(next, provider, sampleProviderOverwrite(rawBody))) {
    delete next.modelCapabilityProbes;
  }
  return { next, touched, editorTouched, enablingOpenAi, headersTouched };
}

/** Validate the canonical OpenAI soft-budget overlay against a fresh registry seed. */
