import { createHmac, randomBytes } from "node:crypto";
import { OUTPUT_FLOOR, reasoningBudget, usesAdaptiveThinking } from "../adapters/anthropic-model-contract";
import { googleStatesEffort, isImageCapableModel, maxOutputTokensForGoogleModel } from "../adapters/google-models";
import { anthropicInstanceRowShapeMatches, isAnthropicInstanceId } from "../providers/anthropic-instance-id";
import { retiredAntigravityFlashTier } from "../providers/antigravity-models";
import { isValidModelDiscoveryModelId } from "../providers/model-discovery-limits";
import { validateCopilotApiBaseUrl } from "../oauth/github-copilot-host";
import { getProviderRegistryEntry, providerMatchesRegistryTransport, providerModelResponsesUpstreamStreaming } from "../providers/registry";
import { registryEntryForProviderDestination } from "../providers/registry/catalog";
import { registryOwnsRoutedTransport } from "../providers/registry/transport";
import {
  ANTHROPIC_DEFAULT_MAX_OUTPUT_TOKENS,
  ANTHROPIC_MODELS,
  ANTHROPIC_MODEL_MAX_OUTPUT_TOKENS,
  ANTHROPIC_MODEL_REASONING_EFFORTS,
} from "../providers/registry/model-seeds";
import { routedWireAdapter } from "../providers/routed-wire";
import { CODEX_REASONING_LEVELS, configuredReasoningEfforts, isListableReasoningLevel, isReasoningEffortOmitted, modelRecordValue, reasoningEffortMapFor } from "../reasoning-effort";
import { isMetaAiResponsesDestination } from "../responses/muse-tool-name-alias";
import { MODEL_ADAPTER_OVERRIDE_ALLOWED as OPENAI_WIRES, modelInList } from "../types";
import type { OcxProviderConfig, ProviderPersistentConfig } from "../types/provider";
import { providerBaseUrlConfigError, providerHeadersConfigError } from "./provider-validation";
import { providerPersistentInstructions } from "./provider-persistent-prompt";

export type ProviderPersistentPolicy = Required<Omit<ProviderPersistentConfig, "target" | "completionReview">>
  & Pick<ProviderPersistentConfig, "completionReview">;

export function normalizedDestinationUrl(value: unknown, end = /\/+$/): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  try {
    const url = new URL(trimmed);
    return `${url.protocol}//${url.host}${url.pathname.replace(end, "")}${url.search}`;
  } catch {
    return trimmed.replace(end, "");
  }
}

type PersistentDestination = Partial<Record<"adapter" | "authMode" | "baseUrl" | "headers" | "apiKeyTransport"
  | "apiKey" | "apiKeyPool" | "chatCompletionsPath" | "responsesPath" | "googleMode", unknown>>;
type PersistentAuth = ProviderPersistentConfig["target"]["auth"];
const destinationSalt = randomBytes(32);
const openAiWire = (adapter: unknown): adapter is string => typeof adapter === "string" && OPENAI_WIRES.has(adapter);

/** A grant never crosses between the OpenAI protocols and Messages or Gemini. */
export function persistentWire(provider: OcxProviderConfig, modelId: string, providerName = ""): string | undefined {
  const wire = routedWireAdapter(providerName, modelId, provider);
  if (!openAiWire(wire)) return (wire === "anthropic" || wire === "google") && provider.adapter === wire ? wire : undefined;
  if (!openAiWire(provider.adapter)) return;
  if (wire === "openai-responses" && (
    // Meta has no reply that keeps the declared tools and forbids calling them.
    isMetaAiResponsesDestination(provider.baseUrl)
    || providerModelResponsesUpstreamStreaming(providerName, provider, modelId) === false)) return;
  return wire;
}

const googleMode = (row: PersistentDestination) => row.googleMode ?? (row.authMode === "oauth" ? "cloud-code-assist" : "ai-studio");
const isOpenCode = (baseUrl: unknown) => typeof baseUrl === "string" && /^https:\/\/(?:[^/]+\.)?opencode\.ai(?:[/:]|$)/i.test(baseUrl.trim());

export function persistentAuth(row: PersistentDestination): PersistentAuth | undefined {
  const mode = row.authMode === undefined ? "key" : row.authMode;
  if (row.adapter === "anthropic") {
    if (mode === "oauth") return row.apiKeyTransport === undefined ? "oauth" : undefined;
    if (mode !== "key") return;
    return row.apiKeyTransport === undefined || row.apiKeyTransport === "x-api-key" ? "x-api-key"
      : row.apiKeyTransport === "bearer" ? "bearer" : undefined;
  }
  if (row.adapter === "google") {
    // Vertex authenticates through ambient credentials this grant cannot name.
    const service = googleMode(row);
    if (row.apiKeyTransport !== undefined || isOpenCode(row.baseUrl)) return;
    if (mode === "oauth") return service === "cloud-code-assist" ? "oauth" : undefined;
    return mode === "key" && service === "ai-studio" && (row.apiKey || Array.isArray(row.apiKeyPool) && row.apiKeyPool.length) ? "x-goog-api-key" : undefined;
  }
  if (!openAiWire(row.adapter) || row.apiKeyTransport !== undefined) return;
  if (mode === "oauth") return "oauth";
  if (mode !== "key" && mode !== "local") return;
  return row.apiKey || Array.isArray(row.apiKeyPool) && row.apiKeyPool.length ? "bearer" : "none";
}

/** A static header may select another tenant. Compared unresolved, so no header value reaches a receipt. */
export function persistentDestinationKey(row?: PersistentDestination): string | undefined {
  if (typeof row?.baseUrl !== "string" || !row.baseUrl || (row.headers !== undefined && !record(row.headers))) return;
  const auth = persistentAuth(row);
  if (!auth) return;
  const headers: [string, string][] = [];
  for (const [name, value] of Object.entries(row.headers ?? {})) {
    if (typeof value !== "string") return;
    headers.push([name.toLowerCase(), value]);
  }
  headers.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  // Before a custom path the adapters drop one trailing slash. A second one reaches the server.
  const end = (row.chatCompletionsPath ?? row.responsesPath) === undefined ? undefined : /\/$/;
  return createHmac("sha256", destinationSalt)
    .update(JSON.stringify([row.adapter, normalizedDestinationUrl(row.baseUrl, end), auth, headers, row.chatCompletionsPath ?? null,
      row.responsesPath ?? null])).digest("base64url");
}

export function samePersistentDestination(candidate?: PersistentDestination, original?: PersistentDestination): boolean {
  const key = persistentDestinationKey(candidate);
  return key !== undefined && key === persistentDestinationKey(original);
}

const MAX_REVIEW_TOKENS = 4096;
export const reviewOutputTokens = (adapter: string, maxOutputTokens: number) =>
  Math.min(maxOutputTokens, adapter === "anthropic" ? MAX_REVIEW_TOKENS : 2 * MAX_REVIEW_TOKENS);
/** Native Persistent allows a turn 24 hours too. The number of calls bounds what a turn can cost. */
const limits = {
  budgetSeconds: { min: 30, max: 86_400, fallback: 86_400 },
  maxRequests: { min: 1, max: 2_000, fallback: 300 },
  maxInputBytes: { min: 8_192, max: 4_294_967_296, fallback: 0 },
  maxOutputTokens: { min: 256, max: 128_000, fallback: 8_192 },
  maxContinuations: { min: 0, max: 100, fallback: 10 },
} satisfies Record<Exclude<keyof ProviderPersistentPolicy, "effort" | "completionReview">, { min: number; max: number; fallback: number }>;

/** Every request repeats the history, so the byte limit follows the number of calls unless it is set by hand. */
const inputBytes = (maxRequests: number) => Math.min(limits.maxInputBytes.max, maxRequests * 2_097_152);

/** What the dashboard offers. A review needs one call for the work and one for itself. */
export const PERSISTENT_LIMITS = {
  maxContinuations: { ...limits.maxContinuations, min: 1 },
  budgetSeconds: { ...limits.budgetSeconds, min: 60 },
  maxRequests: { ...limits.maxRequests, min: 3 },
} as const;
export type PersistentLimit = keyof typeof PERSISTENT_LIMITS;
/** `null` goes back to the default. */
export type PersistentLimitChanges = Partial<Record<PersistentLimit, number | null>>;

export function persistentLimitChanges(value: unknown): PersistentLimitChanges | string {
  if (!record(value)) return "limits must be an object";
  for (const [key, number] of Object.entries(value)) {
    if (!Object.hasOwn(PERSISTENT_LIMITS, key)) return "limits accepts " + Object.keys(PERSISTENT_LIMITS).join(", ");
    const { min, max } = PERSISTENT_LIMITS[key as PersistentLimit];
    if (number !== null && (typeof number !== "number" || !Number.isSafeInteger(number) || number < min || number > max)) {
      return `limits.${key} must be an integer from ${min} to ${max}, or null for the default`;
    }
  }
  return value;
}

export const PROVIDER_PERSISTENT_POLICY_KEYS = ["effort", "target", "completionReview", ...Object.keys(limits)];
export const PROVIDER_PERSISTENT_TARGET_KEYS = ["adapter", "baseUrl", "path", "auth", "headers"] as const;
export const PERSISTENT_DEFAULT_EFFORT = "default";
type PersistentEffort = ProviderPersistentConfig["effort"];
const efforts = CODEX_REASONING_LEVELS.map(level => level.effort).filter(effort => effort !== "ultra") as PersistentEffort[];

const contracts = new Map<string, { efforts: Set<string>; outputLimit: number }>();
for (const id of ANTHROPIC_MODELS) contracts.set(id, { efforts: new Set(ANTHROPIC_MODEL_REASONING_EFFORTS[id]),
  outputLimit: ANTHROPIC_MODEL_MAX_OUTPUT_TOKENS[id] ?? ANTHROPIC_DEFAULT_MAX_OUTPUT_TOKENS });

export function smallestOutput(provider: PersistentDestination, modelId: string, effort: string): number {
  return provider.adapter === "anthropic" && !usesAdaptiveThinking(modelId) ? reasoningBudget(effort) + OUTPUT_FLOOR : limits.maxOutputTokens.min;
}
const outputTokens = (provider: PersistentDestination, modelId: string, policy: { effort: string; maxOutputTokens?: unknown }) =>
  Number(policy.maxOutputTokens ?? Math.max(limits.maxOutputTokens.fallback, smallestOutput(provider, modelId, policy.effort)));

function withPresetEfforts(provider: OcxProviderConfig, providerName: string): OcxProviderConfig {
  const preset = registryEntryForProviderDestination(provider)
    ?? (providerMatchesRegistryTransport(providerName, provider) ? getProviderRegistryEntry(providerName) : undefined);
  if (!preset) return provider;
  return { ...provider,
    reasoningEfforts: provider.reasoningEfforts ?? preset.reasoningEfforts,
    reasoningEffortMap: provider.reasoningEffortMap ?? preset.reasoningEffortMap,
    modelReasoningEfforts: { ...preset.modelReasoningEfforts, ...provider.modelReasoningEfforts },
    modelReasoningEffortMap: { ...preset.modelReasoningEffortMap, ...provider.modelReasoningEffortMap },
    noReasoningModels: provider.noReasoningModels ?? preset.noReasoningModels,
    thinkingBudgetModels: provider.thinkingBudgetModels ?? preset.thinkingBudgetModels,
  };
}

export const COPILOT_AUTO_REFUSAL = "GitHub Copilot Auto picks another model and protocol for each request. Choose a named model";
export function isCopilotAuto(provider: { baseUrl?: unknown }, modelId: string): boolean {
  return modelId === "auto" && typeof provider.baseUrl === "string" && validateCopilotApiBaseUrl(provider.baseUrl) !== undefined;
}

const openRoster = (adapter: unknown) => openAiWire(adapter) || adapter === "google";

export function providerPersistentEfforts(saved: OcxProviderConfig, modelId: string, providerName = ""): PersistentEffort[] {
  if (saved.adapter === "anthropic") return efforts.filter(effort => contracts.get(modelId)?.efforts.has(effort));
  if (!openRoster(saved.adapter) || !isValidModelDiscoveryModelId(modelId) || isCopilotAuto(saved, modelId)) return [];
  if (saved.adapter === "google" && (isImageCapableModel(modelId)
    || googleMode(saved) === "cloud-code-assist" && retiredAntigravityFlashTier(modelId) !== undefined)) return [];
  const provider = withPresetEfforts(saved, providerName);
  const map = reasoningEffortMapFor(provider, modelId);
  const ladder = configuredReasoningEfforts(provider, modelId, { refreshMetadata: false }) ?? [];
  const usable = efforts.filter(effort => ladder.includes(effort) && !isReasoningEffortOmitted(map?.[effort])
    && (saved.adapter !== "google" || googleStatesEffort({ ...provider, googleMode: googleMode(provider) as OcxProviderConfig["googleMode"] }, modelId, effort)));
  if (!usable.length) return [PERSISTENT_DEFAULT_EFFORT];
  // A numeric Chat budget uses the mapped rank. Unknown aliases fall back to Medium.
  if (provider.thinkingBudgetModels !== undefined && !Array.isArray(provider.thinkingBudgetModels)) return [];
  if (modelInList(provider.thinkingBudgetModels, modelId) && persistentWire(provider, modelId, providerName) === "openai-chat") {
    return usable.filter(effort => map?.[effort] === undefined || map[effort] === effort);
  }
  return usable;
}

function record(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** The request path set by hand. Routing fills a preset's own path on that preset's row, so there it names nothing new. */
export function persistentCustomPath(provider: PersistentDestination, wire: unknown, name: string): unknown {
  const field = wire === "openai-chat" ? "chatCompletionsPath" : wire === "openai-responses" ? "responsesPath" : undefined;
  if (!field || typeof provider.baseUrl !== "string") return;
  const preset = getProviderRegistryEntry(name);
  const filled = preset && registryOwnsRoutedTransport(preset, provider as OcxProviderConfig) ? preset[field] : undefined;
  return provider[field] === filled ? undefined : provider[field];
}

/** Without the row's name, a check cannot tell whether routing fills the path. The resolver knows the name and decides. */
function namesPath(provider: PersistentDestination, path: unknown, wire: unknown, name: string | undefined): boolean {
  if (name !== undefined) return path === persistentCustomPath(provider, wire, name);
  const preset = registryEntryForProviderDestination(provider as OcxProviderConfig);
  return path === persistentCustomPath(provider, wire, "") || !!preset && path === persistentCustomPath(provider, wire, preset.id);
}

/** The policy names its own target, because an older editor can replace the URL around it. */
export function matchesPersistentTarget(provider: PersistentDestination, target: unknown, wire?: string, name?: string): boolean {
  if (!record(target) || !Object.hasOwn(target, "baseUrl") || !Object.hasOwn(target, "auth")
    || Object.keys(target).some(key => !PROVIDER_PERSISTENT_TARGET_KEYS.some(known => key === known))
    || typeof target.baseUrl !== "string" || providerBaseUrlConfigError(target.baseUrl)
    || typeof provider.baseUrl !== "string" || providerBaseUrlConfigError(provider.baseUrl)
    || providerHeadersConfigError(target.headers)) return false;
  const named = target.adapter ?? "anthropic";
  if ((wire !== undefined ? named !== wire : named !== provider.adapter && !(openAiWire(named) && openAiWire(provider.adapter)))
    || target.auth !== persistentAuth(provider) || !namesPath(provider, target.path, named, name)) return false;
  return samePersistentDestination(provider, { ...provider, baseUrl: target.baseUrl, headers: target.headers });
}

export function providerPersistentConfigError(provider: OcxProviderConfig | Record<string, unknown>, only?: string, name?: string): string | null {
  const value = provider.modelPersistent;
  if (value === undefined) return null;
  if (!record(value)) return "modelPersistent must map exact model ids to policies";
  for (const [id, policy] of only === undefined ? Object.entries(value) : [[only, value[only]] as const]) {
    const contract = provider.adapter === "anthropic" ? contracts.get(id) : undefined;
    if (!contract && (!openRoster(provider.adapter) || !isValidModelDiscoveryModelId(id))) {
      return "modelPersistent requires a supported Anthropic Messages model id, or a Chat Completions, Responses or Gemini provider";
    }
    if (isCopilotAuto(provider, id)) return COPILOT_AUTO_REFUSAL;
    if (!record(policy) || !Object.hasOwn(policy, "effort") || typeof policy.effort !== "string"
      || !(contract ? contract.efforts.has(policy.effort) : policy.effort === PERSISTENT_DEFAULT_EFFORT || efforts.some(effort => effort === policy.effort))) {
      return "modelPersistent requires an exact supported effort";
    }
    if (!Object.hasOwn(policy, "target") || !matchesPersistentTarget(provider, policy.target, undefined, name)) {
      return "modelPersistent requires a matching target with baseUrl, auth and any configured path or headers";
    }
    for (const [key, number] of Object.entries(policy)) {
      if (key === "effort" || key === "target") continue;
      if (key === "completionReview") {
        if (number !== "independent") return "modelPersistent.completionReview must be independent or omitted";
        if (policy.maxContinuations === 0) return "Independent review requires a positive continuation budget";
        if (policy.maxRequests === 1) return "Independent review requires at least two calls";
        continue;
      }
      if (!Object.hasOwn(limits, key)) return "Unknown modelPersistent setting";
      const { min, max } = limits[key as keyof typeof limits];
      if (typeof number !== "number" || !Number.isSafeInteger(number) || number < min || number > max) {
        return `modelPersistent.${key} must be an integer from ${min} to ${max}`;
      }
    }
    const ceiling = contract?.outputLimit ?? (provider.adapter === "google" ? maxOutputTokensForGoogleModel(id) : undefined);
    const output = outputTokens(provider, id, policy as { effort: string });
    if (ceiling !== undefined && output > ceiling) return "modelPersistent.maxOutputTokens exceeds the model output limit";
    if (output < smallestOutput(provider, id, policy.effort)) return "modelPersistent.maxOutputTokens leaves no room for an answer after this effort's thinking";
  }
  return null;
}

function offersModel(provider: OcxProviderConfig, modelId: string): boolean {
  // A malformed list can be a string, and a substring match is not a grant.
  for (const list of [provider.models, provider.selectedModels, provider.retainModels, provider.embeddingModels,
    provider.noReasoningModels, provider.omitReasoningEffortWithToolsModels]) {
    if (list !== undefined && (!Array.isArray(list) || !list.every(isValidModelDiscoveryModelId))) return false;
  }
  return !(provider.disabled || provider.perMessageEffort
    || (provider.requestPacing?.enabled && provider.requestPacing.keySelection === "round-robin" && (provider.apiKeyPool?.length ?? 0) > 1)
    || (provider.initialModelSelection && provider.initialModelSelection.status !== "ready")
    || (provider.selectedModels?.length && !provider.selectedModels.includes(modelId))
    || provider.liveModels === false && !(provider.models?.includes(modelId) || provider.retainModels?.includes(modelId) || provider.defaultModel === modelId)
    || provider.embeddingModels?.includes(modelId));
}

function keepsEffort(provider: OcxProviderConfig, modelId: string, providerName: string | undefined, effort: PersistentEffort): boolean {
  const byDefault = effort === PERSISTENT_DEFAULT_EFFORT;
  if (!byDefault && (provider.noReasoningModels?.includes(modelId) || provider.omitReasoningEffortWithToolsModels?.includes(modelId))) return false;
  const capabilities = modelRecordValue(provider.modelCapabilities, modelId);
  if (capabilities?.toolCalling === false
    || !byDefault && (capabilities?.supportsReasoning === false || capabilities?.supportsReasoningEffort === false)) return false;
  if (provider.modelReasoningEfforts !== undefined && !record(provider.modelReasoningEfforts)) return false;
  const modelLadder = modelRecordValue(provider.modelReasoningEfforts, modelId);
  const ladder = modelLadder === undefined ? provider.reasoningEfforts : modelLadder;
  const pinned = modelRecordValue(provider.modelPinnedReasoningEfforts, modelId) ?? provider.pinnedReasoningEffort;
  const mapped = reasoningEffortMapFor(provider, modelId)?.[effort];
  if (ladder !== undefined && (!Array.isArray(ladder) || !ladder.every(isListableReasoningLevel))) return false;
  if (!providerPersistentEfforts(provider, modelId, providerName).includes(effort) || pinned !== undefined && pinned !== effort) return false;
  return provider.adapter !== "anthropic" || (ladder === undefined || ladder.includes(effort)) && (mapped === undefined || mapped === effort);
}

export function resolveProviderPersistent(provider: OcxProviderConfig, modelId: string, providerName?: string): ProviderPersistentPolicy | undefined {
  // Only the two registered instance shapes can bind physical Anthropic OAuth ownership.
  if (provider.adapter === "anthropic" && provider.authMode === "oauth" && providerName !== undefined
    && (!isAnthropicInstanceId(providerName) || !anthropicInstanceRowShapeMatches(providerName, provider))) return;
  const policies = provider.modelPersistent;
  if (!Object.hasOwn(provider, "modelPersistent") || !policies || !Object.hasOwn(policies, modelId)
    || providerPersistentConfigError(provider, modelId, providerName)) return undefined;
  const policy = policies[modelId]!;
  if (!persistentAuth(provider)) return undefined;
  const wire = persistentWire(provider, modelId, providerName);
  if (!wire || !matchesPersistentTarget(provider, policy.target, wire, providerName)) return undefined;
  if (!offersModel(provider, modelId) || !keepsEffort(provider, modelId, providerName, policy.effort)) return undefined;
  const maxOutputTokens = outputTokens(provider, modelId, policy);
  const smallestCeiling = policy.completionReview ? reviewOutputTokens(wire, maxOutputTokens) : maxOutputTokens;
  if ((provider.minMaxOutputTokens ?? 0) > smallestCeiling) return undefined;
  const maxRequests = policy.maxRequests ?? limits.maxRequests.fallback;
  return {
    effort: policy.effort,
    ...(Object.hasOwn(policy, "completionReview") && policy.completionReview === "independent"
      ? { completionReview: policy.completionReview } : {}),
    budgetSeconds: policy.budgetSeconds ?? limits.budgetSeconds.fallback,
    maxRequests,
    maxInputBytes: policy.maxInputBytes ?? inputBytes(maxRequests),
    maxOutputTokens,
    maxContinuations: policy.maxContinuations ?? limits.maxContinuations.fallback,
  };
}

/** Limits can change while a turn runs or while Codex still shows older ones. Everything else is a new grant. */
export const sameGrant = (a: ProviderPersistentPolicy | undefined, b: ProviderPersistentPolicy | undefined): boolean =>
  !!a && !!b && a.effort === b.effort && a.completionReview === b.completionReview && a.maxOutputTokens === b.maxOutputTokens;

export function lowerLimits(a: ProviderPersistentPolicy, b: ProviderPersistentPolicy): ProviderPersistentPolicy {
  const lower = (key: PersistentLimit | "maxInputBytes") => Math.min(a[key], b[key]);
  return { ...b, budgetSeconds: lower("budgetSeconds"), maxRequests: lower("maxRequests"), maxInputBytes: lower("maxInputBytes"), maxContinuations: lower("maxContinuations") };
}

export const PROVIDER_PERSISTENT_DEADLINE = "OpenCodex deadline: {{ deadline }}";

export function providerPersistentMessages(policy: ProviderPersistentPolicy) {
  return {
    persistent_instructions: providerPersistentInstructions(policy),
    persistent_turn_budget: {
      instructions: `Stay within this turn's fixed ${policy.budgetSeconds}-second budget. Finish promptly when verified. Stop at the deadline and report unfinished work.`,
      deadline_template: PROVIDER_PERSISTENT_DEADLINE,
      budget_seconds: policy.budgetSeconds,
    },
  };
}
