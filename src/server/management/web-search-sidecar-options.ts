import type { OcxConfig } from "../../types";
import { AUTH_SLOT_MODELS, isCodexAuthSlotModel, resolveSidecarAuth, resolveAnthropicSidecarAuth, resolveAnthropicHelperInstance, AnthropicHelperUnavailableError, type SidecarAuthState } from "../../sidecar/auth";
import { ANTHROPIC_INSTANCE_IDS, isAnthropicInstanceId, type AnthropicInstanceId } from "../../providers/anthropic-instance-id";
import { configuredAnthropicInstance } from "../../providers/anthropic-instance";
import { pickerVisibleSidecarCandidates, type SidecarCandidate } from "../../sidecar/candidates";
import { WEB_SEARCH_BACKENDS, webSearchSidecarCandidates } from "../../web-search/backends";
import { contextDevKey } from "../../web-search/context-dev-executor";
import type { WebSearchBackendId } from "../../web-search/index";

// The full configured union. Rows only ever materialize for backends whose
// executor admits the candidate, so inert arms (gemini/exa without config)
// simply never produce rows.
export type WebSearchBackend = WebSearchBackendId;

export function sidecarAnthropicPoolOptions(config: OcxConfig,
  settings: { backend?: string; anthropicInstance?: AnthropicInstanceId }, parentProviderName?: string): {
    backend?: string; parent?: AnthropicInstanceId; selected?: AnthropicInstanceId;
    resolved?: AnthropicInstanceId; mixed: boolean; available: AnthropicInstanceId[];
    code?: "anthropic_helper_unavailable";
  } {
  const parent = configuredAnthropicInstance(config, parentProviderName);
  const available = ANTHROPIC_INSTANCE_IDS.filter(instance => resolveAnthropicSidecarAuth(config, instance) !== undefined);
  const base = { ...(settings.backend ? { backend: settings.backend } : {}), ...(parent ? { parent } : {}), ...(settings.anthropicInstance ? { selected: settings.anthropicInstance } : {}),
    mixed: !!parent && !!settings.anthropicInstance && parent !== settings.anthropicInstance, available };
  if (settings.backend !== "anthropic") return base;
  try {
    const resolved = resolveAnthropicHelperInstance(config, { backendFamily: "anthropic",
      anthropicInstance: settings.anthropicInstance, parentProviderName });
    const legacy = resolved === undefined ? resolveSidecarAuth(config).anthropicProviderName : resolved;
    return { ...base, ...(isAnthropicInstanceId(legacy) ? { resolved: legacy } : {}) };
  } catch (error) {
    if (!(error instanceof AnthropicHelperUnavailableError)) throw error;
    return { ...base, code: error.code };
  }
}

/** An unavailable explicit pool removes its executor; it never resumes legacy discovery. */
export function sidecarOptionsAuth(config: OcxConfig, instance?: AnthropicInstanceId): SidecarAuthState {
  try { return resolveSidecarAuth(config, instance); }
  catch (error) {
    if (!(error instanceof AnthropicHelperUnavailableError)) throw error;
    // Preserve other backend defaults while removing all Anthropic executor authority.
    const otherBackends = { ...config, providers: Object.fromEntries(Object.entries(config.providers)
      .filter(([, provider]) => provider.adapter !== "anthropic")) };
    return { isCodexAuth: resolveSidecarAuth(otherBackends).isCodexAuth, isAnthropicAuth: false };
  }
}

/** Apply only the helper identity fields to a typed, isolated validation snapshot. */
export function sidecarSettingsAfterPatch<T extends { backend?: string; model?: string; anthropicInstance?: AnthropicInstanceId }>(
  stored: T | undefined, patch: Record<string, unknown>,
): T {
  const next = { ...stored } as T;
  for (const key of ["backend", "model", "anthropicInstance"] as const) {
    const value = patch[key];
    if (value === null || (key === "model" && value === "")) delete next[key];
    else if (value !== undefined) Object.assign(next, { [key]: value });
  }
  return next;
}

interface WebSearchCandidateRow extends SidecarCandidate {
  /** Executor backend that admitted this exact candidate row. */
  backend: WebSearchBackend;
}

interface WebSearchModelOption {
  value: string;
  label: string;
  /** Exact runnable pair represented by this picker row. */
  backend: WebSearchBackend;
  model: string;
  /** True when the row is an auth-slot entitlement rather than a picker row. */
  authSlot?: boolean;
}

/** The candidate rows the web-search executors can actually run right now. */
export async function webSearchCandidateRows(config: OcxConfig): Promise<WebSearchCandidateRow[]> {
  const auth = sidecarOptionsAuth(config, config.webSearchSidecar?.anthropicInstance);
  const all = await pickerVisibleSidecarCandidates(config, auth);
  return webSearchSidecarCandidates(config, auth, all).flatMap(candidate => {
   const descriptor = WEB_SEARCH_BACKENDS.find(entry =>
      entry.isActive(auth, config) && entry.eligibleModel(candidate, auth));
    return descriptor ? [{ ...candidate, backend: descriptor.backend }] : [];
  });
}

export function webSearchModelOptionsFrom(
  config: Pick<OcxConfig, "webSearchSidecar">,
  candidates: readonly WebSearchCandidateRow[],
): WebSearchModelOption[] {
  const byValue = new Map<string, WebSearchModelOption>();
  for (const candidate of candidates) {
    if (byValue.has(candidate.id)) continue;
    byValue.set(candidate.id, {
      value: candidate.id,
      label: candidate.id,
      backend: candidate.backend,
      model: candidate.id,
      ...(candidate.authSlot ? { authSlot: true } : {}),
    });
  }
  const persisted = config.webSearchSidecar?.backend === "context-dev" ? undefined : config.webSearchSidecar?.model;
  if (persisted && !byValue.has(persisted)) {
    byValue.set(persisted, {
      value: persisted,
      label: persisted,
      backend: config.webSearchSidecar?.backend ?? "openai",
      model: persisted,
    });
  }
  if (contextDevKey() || config.webSearchSidecar?.backend === "context-dev") {
    let value = "search:context-dev";
    while (byValue.has(value)) value += ":";
    byValue.set(value, { value, label: "Context.dev", backend: "context-dev", model: "" });
  }
  return [...byValue.values()].sort((a, b) => a.value.localeCompare(b.value));
}

export function webSearchModelIsRejected(
  backend: WebSearchBackend,
  requested: string,
  candidates: readonly WebSearchCandidateRow[],
): boolean {
  if (isCodexAuthSlotModel(requested)) return backend !== "openai";
  if (requested === AUTH_SLOT_MODELS.anthropic) return backend !== "anthropic";
  return !candidates.some(candidate => candidate.backend === backend && candidate.id === requested);
}

/** Uniform 400 payload naming the filter, mirroring visionDescriberRejection's shape. */
export function webSearchModelRejection(
  field: string,
  backend: WebSearchBackend,
  requested: string,
  candidates: readonly WebSearchCandidateRow[],
): { error: string; allowedModels: string[] } {
  const allowed = new Set(candidates
    .filter(candidate => candidate.backend === backend)
    .map(candidate => candidate.id));
  // Preserve the response contract: allowedModels lists both always-configurable
  // auth-slot ids even though the pair gate below binds each to its own backend.
  allowed.add(AUTH_SLOT_MODELS.codex);
  allowed.add(AUTH_SLOT_MODELS.anthropic);
  return {
    error: `${field}: backend/model pair "${backend}/${requested}" is not a web-search sidecar candidate — ` +
      "the model must be picker-visible and runnable by that executor-backed backend (or its auth-slot model)",
    allowedModels: [...allowed].sort(),
  };
}
