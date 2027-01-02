import type { OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../types";
import { modelInList } from "../types";
import { codexEffortRank, configuredPersistentReasoning, configuredReasoningEfforts, isCodexReasoningEffort, isNewReasoningLevel, isDeclaredReasoningEffort, isPersistentReasoningEffort, modelRecordValue } from "../reasoning-effort";
import { catalogModelEfforts } from "../codex/catalog/effort";
import { nativeModelSupportsPersistent } from "../codex/catalog/persistent-reasoning";
import { isCanonicalOpenAiForwardProvider } from "../providers/openai-forward-destination";
import { multiAgentModelModesSelectV2 } from "../config/multi-agent-surface";

/** True when the request carries codex-rs's spawned-child markers, matched EXACTLY. */
export function isThreadSpawnRequest(headers: Headers): boolean {
  return headers.get("x-openai-subagent") === "collab_spawn"
    || isThreadSpawnTurnMetadata(headers.get("x-codex-turn-metadata"));
}

export function isThreadSpawnTurnMetadata(turnMeta: unknown): boolean {
  if (typeof turnMeta !== "string" || !turnMeta) return false;
  try {
    const parsed = JSON.parse(turnMeta) as { subagent_kind?: unknown };
    return parsed.subagent_kind === "thread_spawn";
  } catch {
    return false;
  }
}

export function effortCapFor(config: OcxConfig, subagent: boolean): string | undefined {
  const caps: string[] = [];
  if (config.effortCap && isCodexReasoningEffort(config.effortCap)) caps.push(config.effortCap);
  if (subagent && config.subagentEffortCap && isCodexReasoningEffort(config.subagentEffortCap)) {
    caps.push(config.subagentEffortCap);
  }
  if (caps.length === 0) return undefined;
  return caps.reduce((low, cap) => (codexEffortRank(cap) < codexEffortRank(low) ? cap : low));
}

/** A lower cap withdraws a Persistent grant and never picks a substitute, because the grant promises one effort. */
export function effortCapAllows(config: Pick<OcxConfig, "effortCap"> | undefined, effort: string): boolean {
  const cap = config?.effortCap;
  // "default" sends no effort at all.
  if (!cap || !isCodexReasoningEffort(cap) || effort === "default") return true;
  return isCodexReasoningEffort(effort) && codexEffortRank(effort) <= codexEffortRank(cap);
}

/** - a v1-surface MAIN turn (no child markers) never qualifies. */
export function effortCapAppliesTo(
  surface: "v1" | "v2" | null,
  headers: Headers,
  config: OcxConfig,
  compaction = false,
): boolean {
  if (compaction) return false;
  if (config.multiAgentMode === "v1" && !multiAgentModelModesSelectV2(config)) return false;
  return surface === "v2" || isThreadSpawnRequest(headers);
}

/**
 * Empty ladders mean "no effort control", not "this model cannot emit reasoning".
 * Drop only `effort` so a Chat Completions `include_reasoning` / `reasoning.summary`
 * request still reaches parseRequest and is not hidden by hideThinkingSummary.
 */
export function stripEmptyLadderEffort(
  reasoning: unknown,
  ladder: readonly string[] | undefined,
): unknown {
  if (ladder === undefined || ladder.length > 0) return reasoning;
  if (reasoning === undefined || reasoning === null || typeof reasoning !== "object" || Array.isArray(reasoning)) {
    return reasoning;
  }
  const next = { ...(reasoning as Record<string, unknown>) };
  delete next.effort;
  return Object.keys(next).length > 0 ? next : undefined;
}

export function supportedLadderFor(route: { provider: OcxProviderConfig; modelId: string }): string[] | undefined {
  const { provider, modelId } = route;
  if (modelInList(provider.noReasoningModels, modelId)) return [];
  const raw = modelRecordValue(provider.modelReasoningEfforts, modelId) ?? provider.reasoningEfforts;
  if (raw !== undefined) {
    const sanitized = configuredReasoningEfforts(provider, modelId) ?? [];
    if (supportsPersistent(route)) return [...sanitized, "persistent"];
    if (sanitized.length === 0 && raw.length > 0) return undefined;
    return sanitized;
  }
  if (provider.adapter === "openai-responses" && provider.authMode === "forward") {
    // Catalog rows describe the native destination; another forward endpoint never inherits Persistent.
    const persistent = supportsPersistent(route);
    const efforts = catalogModelEfforts([modelId]).get(modelId)?.filter(effort => persistent || effort !== "persistent");
    if (efforts && efforts.length > 0) return persistent && !efforts.includes("persistent") ? [...efforts, "persistent"] : efforts;
    if (persistent) return ["persistent"];
  }
  return undefined;
}

export function supportsPersistent(route: { provider: OcxProviderConfig; modelId: string }): boolean {
  return (isCanonicalOpenAiForwardProvider(route.provider) && nativeModelSupportsPersistent(route.modelId))
    || configuredPersistentReasoning(route.provider, route.modelId);
}

/**
 * Resolve the configured cap against the model's supported ladder. Returns the effective
 * ceiling rung, or null when the turn must be STRIPPED of its effort entirely. The cap
 * NEVER raises: when rankable rungs exist but none sits at or below the cap, the model
 * cannot run within the ceiling, so the effort is stripped and the provider default
 * applies (never a rung above the cap).
 */
export function resolveCappedEffort(cap: string, supported: readonly string[] | undefined): string | null {
  if (supported === undefined) return cap;
  const rankable = supported.filter(isCodexReasoningEffort);
  if (rankable.length === 0) {
    // Nonempty but non-rankable (e.g. ["enabled"]) -> unknown ladder, cap as-is.
    // Genuinely empty -> no effort control at all -> strip.
    return supported.length > 0 ? cap : null;
  }
  const capRank = codexEffortRank(cap);
  let best: string | null = null;
  for (const rung of rankable) {
    const rank = codexEffortRank(rung);
    if (rank <= capRank && (best === null || rank > codexEffortRank(best))) best = rung;
  }
  return best;
}

export function applyEffortCap(
  parsed: OcxParsedRequest,
  headers: Headers,
  config: OcxConfig,
  supported?: readonly string[] | undefined,
): { from: string; to: string; subagent: boolean } | null {
  const subagent = isThreadSpawnRequest(headers);
  const cap = effortCapFor(config, subagent);
  if (!cap) return null;
  const resolved = resolveCappedEffort(cap, supported);
  const requested = parsed.options.reasoning;
  const raw = parsed._rawBody as { reasoning?: { effort?: string } } | undefined;
  if (isPersistentReasoningEffort(requested) && supported?.includes("persistent")) return null;
  if (resolved === null) {
    if (!requested) return null;
    parsed.options.reasoning = undefined;
    if (raw?.reasoning && typeof raw.reasoning === "object") delete raw.reasoning.effort;
    return { from: requested, to: "none", subagent };
  }
  if (!requested) return null;
  if (isPersistentReasoningEffort(requested)) {
    if (supported?.includes("persistent")) return null;
  } else if (!isNewReasoningLevel(requested)
    && (!isCodexReasoningEffort(requested) || codexEffortRank(requested) <= codexEffortRank(resolved))) return null;
  parsed.options.reasoning = resolved;
  if (raw?.reasoning && typeof raw.reasoning === "object") raw.reasoning.effort = resolved;
  return { from: requested, to: resolved, subagent };
}

export function resolvePinnedEffort(
  route: { provider: OcxProviderConfig; modelId: string; providerName?: string },
  parsedModelId?: string,
  config?: OcxConfig,
): string | undefined {
  const prov = route.provider;
  const rawProvModel = modelRecordValue(prov.modelPinnedReasoningEfforts, route.modelId)
    ?? (parsedModelId ? modelRecordValue(prov.modelPinnedReasoningEfforts, parsedModelId) : undefined);
  if (rawProvModel && isDeclaredReasoningEffort(rawProvModel)) {
    return rawProvModel;
  }
  if (prov.pinnedReasoningEffort && isDeclaredReasoningEffort(prov.pinnedReasoningEffort)) {
    return prov.pinnedReasoningEffort;
  }
  if (config?.modelPinnedEfforts) {
    const rawGlobal = (parsedModelId ? modelRecordValue(config.modelPinnedEfforts, parsedModelId) : undefined)
      ?? (route.providerName ? modelRecordValue(config.modelPinnedEfforts, `${route.providerName}/${route.modelId}`) : undefined)
      ?? modelRecordValue(config.modelPinnedEfforts, route.modelId);
    if (rawGlobal && isDeclaredReasoningEffort(rawGlobal)) {
      return rawGlobal;
    }
  }
  return undefined;
}

interface EffortSnapshot {
  selector: string;
  providerName: string;
  modelId: string;
  reasoningPresent: boolean;
  reasoning: OcxParsedRequest["options"]["reasoning"];
  thinkingEnabled: boolean | undefined;
  rawEffortPresent: boolean;
  rawEffort: unknown;
}

const effortSnapshots = new WeakMap<OcxParsedRequest, EffortSnapshot>();

/** Capture effective synthetic/combo defaults before final model namespace rewriting.
 * A different destination restores effort and thinking choice; intervening summary edits survive.
 * Credential retries do not change the destination and retain their existing decision.
 */
export function prepareEffortNormalization(
  parsed: OcxParsedRequest,
  route: { providerName: string; modelId: string },
): string {
  const raw = parsed._rawBody as { reasoning?: Record<string, unknown> } | undefined;
  const previous = effortSnapshots.get(parsed);
  if (!previous) {
    effortSnapshots.set(parsed, {
      selector: parsed.modelId,
      providerName: route.providerName,
      modelId: route.modelId,
      reasoningPresent: Object.hasOwn(parsed.options, "reasoning"),
      reasoning: parsed.options.reasoning,
      thinkingEnabled: parsed.options.thinkingEnabled,
      rawEffortPresent: !!raw?.reasoning && Object.hasOwn(raw.reasoning, "effort"),
      rawEffort: raw?.reasoning?.effort,
    });
    return parsed.modelId;
  }
  if (previous.providerName === route.providerName && previous.modelId === route.modelId) {
    return previous.selector;
  }
  if (previous.reasoningPresent) parsed.options.reasoning = previous.reasoning;
  else delete parsed.options.reasoning;
  if (previous.thinkingEnabled !== undefined) parsed.options.thinkingEnabled = previous.thinkingEnabled;
  else delete parsed.options.thinkingEnabled;
  if (raw && previous.rawEffortPresent) {
    if (!raw.reasoning || typeof raw.reasoning !== "object") raw.reasoning = {};
    raw.reasoning.effort = previous.rawEffort;
  } else if (raw?.reasoning && typeof raw.reasoning === "object") {
    delete raw.reasoning.effort;
  }
  // An unchanged wire model is the previous destination, not a new requested alias.
  previous.selector = parsed.modelId === previous.modelId || parsed.modelId === previous.selector
    ? `${route.providerName}/${route.modelId}`
    : parsed.modelId;
  previous.providerName = route.providerName;
  previous.modelId = route.modelId;
  return previous.selector;
}

export function chatCollabSurface(chatBody: Record<string, unknown>): "v1" | "v2" | null {
  if (!Array.isArray(chatBody.tools)) return null;
  let namespacedSpawn = false;
  let flatSpawn = false;
  let v1Only = false;
  let v2Only = false;
  for (const raw of chatBody.tools) {
    if (!raw || typeof raw !== "object") continue;
    const tool = raw as Record<string, unknown>;
    let name = "";
    let namespace: string | undefined = undefined;
    if (tool.type === "function" && tool.function && typeof tool.function === "object") {
      const fn = tool.function as Record<string, unknown>;
      name = typeof fn.name === "string" ? fn.name : "";
    } else if (tool.type === "custom" && tool.custom && typeof tool.custom === "object") {
      const cust = tool.custom as Record<string, unknown>;
      name = typeof cust.name === "string" ? cust.name : "";
    } else if (typeof tool.name === "string") {
      name = tool.name;
    }
    if (typeof tool.namespace === "string") namespace = tool.namespace;
    if (name === "spawn_agent") {
      if (namespace) namespacedSpawn = true;
      else flatSpawn = true;
    } else if (name === "send_input" || name === "resume_agent" || name === "close_agent") {
      v1Only = true;
    } else if (name === "send_message" || name === "followup_task" || name === "interrupt_agent" || name === "list_agents") {
      v2Only = true;
    }
  }
  if (!namespacedSpawn && !flatSpawn) return null;
  if (namespacedSpawn && flatSpawn) return null;
  if (v1Only && v2Only) return null;
  if (v1Only) return "v1";
  if (v2Only) return "v2";
  return namespacedSpawn ? "v1" : "v2";
}

/**
 * Apply effortCap to a native chat completions body when admitted by the collaboration gate.
 */
export function applyChatEffortCap(
  chatBody: Record<string, unknown>,
  headers: Headers,
  config: OcxConfig,
  supported?: readonly string[] | undefined,
): { from: string; to: string; subagent: boolean } | null {
  const subagent = isThreadSpawnRequest(headers);
  const cap = effortCapFor(config, subagent);
  if (!cap) return null;
  const resolved = resolveCappedEffort(cap, supported);
  const requested = typeof chatBody.reasoning_effort === "string" ? chatBody.reasoning_effort : undefined;
  if (isPersistentReasoningEffort(requested) && supported?.includes("persistent")) return null;
  if (resolved === null) {
    if (!requested) return null;
    delete chatBody.reasoning_effort;
    return { from: requested, to: "none", subagent };
  }
  if (!requested) return null;
  if (isPersistentReasoningEffort(requested)) {
    if (supported?.includes("persistent")) return null;
  } else if (!isNewReasoningLevel(requested)
    && (!isCodexReasoningEffort(requested) || codexEffortRank(requested) <= codexEffortRank(resolved))) return null;
  chatBody.reasoning_effort = resolved;
  return { from: requested, to: resolved, subagent };
}

export function applyPinnedEffort(
  parsed: OcxParsedRequest,
  route: { provider: OcxProviderConfig; modelId: string; providerName?: string },
  config?: OcxConfig,
  selector = effortSnapshots.get(parsed)?.selector ?? parsed.modelId,
): { from: string | undefined; to: string } | null {
  if (parsed._compactionRequest === true) return null;
  const pinned = resolvePinnedEffort(route, selector, config);
  if (!pinned) return null;
  const requested = parsed.options.reasoning;
  const raw = parsed._rawBody as { reasoning?: { effort?: string } } | undefined;
  if ((isPersistentReasoningEffort(requested) || isPersistentReasoningEffort(raw?.reasoning?.effort)) && supportsPersistent(route)) return null;
  const targetEffort = pinned === "none" ? undefined : pinned;
  parsed.options.reasoning = targetEffort;
  if (targetEffort) {
    if (raw && typeof raw === "object") {
      if (!raw.reasoning || typeof raw.reasoning !== "object") raw.reasoning = {};
      raw.reasoning.effort = targetEffort;
    }
  } else if (raw?.reasoning && typeof raw.reasoning === "object") {
    delete raw.reasoning.effort;
  }
  return { from: requested, to: pinned };
}
