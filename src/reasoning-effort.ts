import type { OcxProviderConfig } from "./types";
import { modelInList } from "./types";
import { dropLearnedUnsupportedReasoningEfforts, ensureReasoningMetadataSnapshot, reasoningEffortsFromMetadata } from "./providers/reasoning-metadata";

// Descriptions mirror the upstream bundled models.json canonical wording (openai/codex PR #31684).
export const CODEX_REASONING_LEVELS: { effort: string; description: string }[] = [
  { effort: "low", description: "Fast responses with lighter reasoning" },
  { effort: "medium", description: "Balances speed and reasoning depth for everyday tasks" },
  { effort: "high", description: "Greater reasoning depth for complex problems" },
  { effort: "xhigh", description: "Extra high reasoning depth for complex problems" },
  { effort: "max", description: "Maximum reasoning depth for the hardest problems" },
  { effort: "ultra", description: "Maximum reasoning with automatic task delegation" },
];

/**
 * One canonical rung. Catalog writers that hold a partially populated ladder derive their
 * element type from this instead of restating `{ effort?: string }`: those restatements
 * silently excluded `description`, so pushing a canonical rung into them is a type error
 * that only surfaced once an unrelated import cycle through this module was broken.
 */
export type CodexReasoningLevel = (typeof CODEX_REASONING_LEVELS)[number];

const CODEX_REASONING_ORDER = CODEX_REASONING_LEVELS.map(l => l.effort);
const CODEX_REASONING_SET = new Set(CODEX_REASONING_ORDER);

/**
 * Sentinel wire value in reasoningEffortMap / modelReasoningEffortMap to explicitly
 * omit the reasoning_effort field from the upstream wire request (issue #2356).
 */
export const REASONING_EFFORT_OMIT_SENTINEL = "__omit__";

export function isReasoningEffortOmitted(wireEffort: string | undefined): boolean {
  return wireEffort === REASONING_EFFORT_OMIT_SENTINEL;
}

/**
 * Codex Persistent mode. The catalog and Codex config call it `persistent`; Codex sends it to the
 * Responses API as `reasoning.effort: "disabled"`, both at the top level and inside
 * `configuration_update` input items. Neither value is a ladder rung: Persistent has no rank and
 * never takes part in ladder ordering, defaults, or at-or-below clamping.
 */
export const PERSISTENT_REASONING_EFFORT = "persistent";
export const PERSISTENT_WIRE_EFFORT = "disabled";

/** True for either spelling of Codex Persistent mode (`persistent` or its wire value `disabled`). */
export function isPersistentReasoningEffort(effort: unknown): effort is "persistent" | "disabled" {
  return effort === PERSISTENT_REASONING_EFFORT || effort === PERSISTENT_WIRE_EFFORT;
}

const SESSION_ADAPTERS = new Set([
  "agy-acp", "cursor-acp", "vibe-acp", "grok-acp", "codex-app-server", "claude-cli",
  "codebuddy", "qoder", "step-cli", "cursor", "devin", "m365-copilot",
]);

export function ownsAgentSession(adapter: string): boolean {
  return SESSION_ADAPTERS.has(adapter);
}

export function carriesPersistentEffort(adapter: string): boolean {
  return adapter === "openai-chat" || adapter === "openai-responses" || adapter === "azure"
    || adapter === "azure-openai" || adapter === "workbuddy-ai" || adapter === "mimo-free";
}

/**
 * True when the operator lists Persistent in this routed model's own ladder
 * (`modelReasoningEfforts[modelId]`). This opt-in preserves native wire behavior (#9689).
 * Proxy-managed turns use a separate per-model policy and reach this layer with a fixed effort.
 */
export function configuredPersistentReasoning(provider: OcxProviderConfig, modelId: string): boolean {
  if (modelInList(provider.noReasoningModels, modelId) || ownsAgentSession(provider.adapter)
    || !carriesPersistentEffort(modelRecordValue(provider.modelAdapters, modelId) ?? provider.adapter)) return false;
  const ladder = modelRecordValue(provider.modelReasoningEfforts, modelId);
  return Array.isArray(ladder) && ladder.includes(PERSISTENT_REASONING_EFFORT);
}

/** True when `effort` is a member of the Codex reasoning ladder (low..ultra). */
export function isCodexReasoningEffort(effort: string): boolean {
  return CODEX_REASONING_SET.has(effort);
}

/**
 * True for ladder members plus the `none`/`minimal` sentinels. Both are valid declared
 * efforts (OpenAI accepts `minimal`; Codex validates `none` against
 * `supported_reasoning_levels` for no-reasoning subagent spawns, #883/#962) but are NOT
 * part of the low..ultra ladder: they never appear in default ladders, ranks, or clamps
 * (`minimal` is mapped to `low` on the wire by requestToCodexEffort).
 */
export function isDeclaredReasoningEffort(effort: string): boolean {
  return effort === "none" || effort === "minimal" || CODEX_REASONING_SET.has(effort);
}

const LEVEL_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
/** Words providers list beside levels that switch reasoning instead of grading it. Persistent has its own rules. */
const NOT_A_LEVEL = new Set(["enabled", "disabled", "on", "off", "true", "false", "auto", "default", PERSISTENT_REASONING_EFFORT]);

/** True for a level name this version has no rank for, as a provider can add at any time (#10031). */
export function isNewReasoningLevel(effort: unknown): boolean {
  return typeof effort === "string" && LEVEL_NAME.test(effort) && !NOT_A_LEVEL.has(effort) && !isDeclaredReasoningEffort(effort);
}

/** A level a person may list for a model: a known one, or one their provider added since. */
export function isListableReasoningLevel(effort: unknown): boolean {
  return typeof effort === "string" && (isDeclaredReasoningEffort(effort) || isNewReasoningLevel(effort));
}

/**
 * Reorder any declared subset (low..ultra, plus the optional `none`/`minimal` sentinels
 * first, in that order) into canonical order and drop duplicates. Catalog
 * `supported_reasoning_levels` follow the input order and the fallback default picks the
 * first entry, so a caller-chosen order would otherwise leak into the catalog.
 */
export function canonicalizeReasoningEfforts(values: readonly string[]): string[] {
  const seen = new Set(values);
  const ordered = CODEX_REASONING_ORDER.filter(effort => seen.has(effort));
  const sentinels = ["none", "minimal"].filter(effort => seen.has(effort));
  return [...sentinels, ...ordered];
}

/** The same order for a list that may hold new levels: they follow the known ones, as given. */
export function canonicalizeListedReasoningLevels(values: readonly string[]): string[] {
  return [...canonicalizeReasoningEfforts(values), ...new Set(values.filter(isNewReasoningLevel))];
}

/**
 * Reasoning ladder accepted for the OpenAI vision sidecar. `ultra` is deliberately excluded:
 * the vision describer is a single helper call, and `ultra` would be collapsed to `max` by the
 * upstream client boundary anyway.
 */
export const VISION_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type VisionReasoningEffort = typeof VISION_REASONING_EFFORTS[number];

/** True when `effort` is one of the vision sidecar's supported Responses reasoning levels. */
export function isVisionReasoningEffort(effort: unknown): effort is VisionReasoningEffort {
  return typeof effort === "string" && (VISION_REASONING_EFFORTS as readonly string[]).includes(effort);
}

/**
 * Normalize a persisted/configured vision reasoning value. Invalid values (hand-edited config,
 * stale files) degrade to `undefined` so the caller falls back to the documented default instead
 * of forwarding an upstream-rejected effort.
 */
export function sanitizeVisionReasoning(effort: unknown): VisionReasoningEffort | undefined {
  return isVisionReasoningEffort(effort) ? effort : undefined;
}

/** Position of `effort` in the Codex ladder (low=0 .. ultra=5), or -1 when not a ladder member. */
export function codexEffortRank(effort: string): number {
  return CODEX_REASONING_ORDER.indexOf(effort);
}

/**
 * Resolve a requested effort against the rungs a target actually supports, never
 * raising above the request.
 *
 * Returns the request itself when supported, otherwise the highest supported rung
 * at or below it, otherwise the lowest supported rung, and `undefined` when the
 * supported set contains no rankable rung at all (including the empty ladder, which
 * is how a no-reasoning model is expressed).
 *
 * This lives here rather than beside its first caller because two very different
 * planes need the same answer: the catalog advertises a combo's default effort, and
 * the request path injects one. When they disagreed, the catalog promised `max` and
 * the runtime silently sent nothing, so the provider default applied instead (#3108).
 * `reasoning-effort.ts` is a leaf — its only import is `./types` — so the request
 * path can share this without pulling the catalog plane along.
 */
export function resolveEffortAtOrBelow(
  requested: string | null | undefined,
  supported: readonly string[],
): string | undefined {
  if (!requested) return undefined;
  if (supported.includes(requested)) return requested;
  const requestedRank = codexEffortRank(requested);
  const ranked = supported
    .map(effort => ({ effort, rank: codexEffortRank(effort) }))
    .filter(item => item.rank >= 0)
    .sort((a, b) => a.rank - b.rank);
  if (ranked.length === 0) return undefined;
  const atOrBelow = ranked.filter(item => item.rank <= requestedRank);
  return atOrBelow.at(-1)?.effort ?? ranked[0]!.effort;
}

/** The key that holds a model's entry: its exact id, then its family (`base` for `base:tag`), then any case. */
export function modelRecordKey(record: Record<string, unknown> | undefined, modelId: string): string | undefined {
  if (!record) return undefined;
  if (Object.prototype.hasOwnProperty.call(record, modelId)) return modelId;
  const colon = modelId.indexOf(":");
  if (colon > 0) {
    const family = modelId.slice(0, colon);
    if (Object.prototype.hasOwnProperty.call(record, family)) return family;
  }
  const folded = modelId.toLowerCase();
  return Object.keys(record).find(key => key.toLowerCase() === folded);
}

export function modelRecordValue<T>(record: Record<string, T> | undefined, modelId: string): T | undefined {
  const key = modelRecordKey(record, modelId);
  return key === undefined ? undefined : record![key];
}

export function sanitizeCodexReasoningEfforts(efforts: readonly string[] | undefined): string[] | undefined {
  if (efforts === undefined) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const effort of efforts) {
    // `none`/`minimal` are valid declared sentinels, kept and sorted first (rank -1); they
    // never appear in the default ladder.
    if ((effort !== "none" && effort !== "minimal" && !CODEX_REASONING_SET.has(effort)) || seen.has(effort)) continue;
    seen.add(effort);
    out.push(effort);
  }
  return out.sort((a, b) => CODEX_REASONING_ORDER.indexOf(a) - CODEX_REASONING_ORDER.indexOf(b));
}

/**
 * The same list with new levels kept, after the known ones and in the order given. Their rank is
 * unknown, so they never come first and never become an implicit default beside a known level.
 */
export function keepReasoningLevels(efforts: readonly string[] | undefined): string[] | undefined {
  if (efforts === undefined) return undefined;
  return [...sanitizeCodexReasoningEfforts(efforts)!, ...new Set(efforts.filter(isNewReasoningLevel))];
}

/**
 * Provider/model configured reasoning levels for the Codex catalog. `undefined` means “no override”,
 * while an empty array means “intentionally expose no effort control for this model”.
 * Read-only callers can suppress stale-snapshot refresh without changing the returned ladder.
 */
export function configuredReasoningEfforts(
  provider: OcxProviderConfig,
  modelId: string,
  options?: { refreshMetadata?: boolean },
): string[] | undefined {
  if (modelInList(provider.noReasoningModels, modelId)) return [];
  const modelEfforts = modelRecordValue(provider.modelReasoningEfforts, modelId);
  // Rungs this account actually had refused are removed for every ladder source (registry
  // config or models.dev), so a learned refusal is honoured even when the ladder is pinned in
  // code; otherwise a rejected pinned rung would replay-and-fail on every request.
  if (modelEfforts !== undefined) {
    return dropLearnedUnsupportedReasoningEfforts(provider, modelId, healMappedTiers(provider, modelId, keepReasoningLevels(modelEfforts) ?? []));
  }
  if (provider.reasoningEfforts !== undefined) {
    return dropLearnedUnsupportedReasoningEfforts(provider, modelId, healMappedTiers(provider, modelId, keepReasoningLevels(provider.reasoningEfforts) ?? []));
  }
  // models.dev publishes the per-model ladder that routed providers never expose on /models.
  // (OpenCode Zen Go answers ids only). Only consulted when nothing was configured for this
  // model, so every hand-written contract stays authoritative. Catalog sync bootstraps the
  // snapshot with a bounded wait; an existing stale snapshot refreshes in the background.
  // The refresh helper refuses to fetch a missing snapshot, so it only ever refreshes a STALE
  // snapshot, including when a classified model supplied the fallback ladder. Review asked for
  // the opposite — refresh when the snapshot is missing or corrupt, since that is the case this
  // lookup cannot serve. That is declined here:
  // a missing snapshot is the default state of every fresh install and every test process, so
  // requesting the fetch here puts a models.dev request on the request path of the first routed
  // turn to a gated destination. Refreshing a snapshot that does not exist is catalog-sync work,
  // not request work.
  const fromMetadata = reasoningEffortsFromMetadata(provider, modelId);
  if (fromMetadata !== undefined) {
    if (options?.refreshMetadata !== false) ensureReasoningMetadataSnapshot();
    return dropLearnedUnsupportedReasoningEfforts(provider, modelId, healMappedTiers(provider, modelId, fromMetadata));
  }
  return undefined;
}

/**
 * Stale-ladder self-heal: a registry wire map is authoritative evidence of the upstream tiers
 * it can emit. Merge Codex-native map values into an older persisted ladder so newly documented
 * tiers appear without rewriting the user's config. Non-Codex values such as enabled/disabled
 * and Kimi's none sentinel are ignored here; they remain request-only wire aliases.
 */
function healMappedTiers(provider: OcxProviderConfig, modelId: string, efforts: string[]): string[] {
  if (efforts.length === 0) return efforts;
  const wireMap = reasoningEffortMapFor(provider, modelId);
  if (!wireMap) return efforts;
  const mappedTiers = Object.values(wireMap).filter(isCodexReasoningEffort);
  if (mappedTiers.length === 0) return efforts;
  return keepReasoningLevels([...efforts, ...mappedTiers]) ?? efforts;
}

function requestToCodexEffort(requested: string): string | undefined {
  if (requested === "none") return undefined;
  if (requested === "minimal") return "low";
  return CODEX_REASONING_SET.has(requested) ? requested : undefined;
}

function clampToSupportedCodexEffort(requested: string, listed: readonly string[]): string | undefined {
  const supported = listed.filter(effort => !isNewReasoningLevel(effort));
  if (supported.length === 0) return undefined;
  const codex = requestToCodexEffort(requested);
  if (!codex) return undefined;
  if (supported.includes(codex)) return codex;

  const requestedRank = CODEX_REASONING_ORDER.indexOf(codex);
  let best = supported[0];
  let bestRank = CODEX_REASONING_ORDER.indexOf(best);
  for (const effort of supported) {
    const rank = CODEX_REASONING_ORDER.indexOf(effort);
    if (rank <= requestedRank && rank >= bestRank) {
      best = effort;
      bestRank = rank;
    }
  }
  // If every supported tier is above the requested tier, choose the lowest supported tier.
  return best;
}

export function reasoningEffortMapFor(provider: OcxProviderConfig, modelId: string): Record<string, string> | undefined {
  return modelRecordValue(provider.modelReasoningEffortMap, modelId) ?? provider.reasoningEffortMap;
}

/**
 * Translate Codex's reasoning label into the provider's real wire value. Prefer identity labels
 * (`xhigh` stays `xhigh`, `max` stays `max`); provider maps are only for real upstream aliases.
 */
export function mapReasoningEffort(provider: OcxProviderConfig, modelId: string, requested: string | undefined): string | undefined {
  if (!requested) return undefined;
  if (modelInList(provider.noReasoningModels, modelId)) return undefined;

  // Upstream codex-rs converts ultra -> max before ANY provider request (core/src/client.rs
  // `reasoning_effort_for_request`), so "ultra" must never influence the provider wire — not even
  // through a raw alias. Apply the boundary before alias/clamp resolution.
  let boundary = requested === "ultra" ? "max" : requested;

  // Codex Persistent is resolved before any alias lookup: an opted-in route always receives Codex's
  // wire spelling, and any other route receives its top standard rung (including that rung's
  // alias), never a Persistent spelling an alias map might produce.
  if (isPersistentReasoningEffort(boundary)) {
    if (configuredPersistentReasoning(provider, modelId)) return PERSISTENT_WIRE_EFFORT;
    boundary = "max";
  }

  const wireMap = reasoningEffortMapFor(provider, modelId);
  if (wireMap && Object.prototype.hasOwnProperty.call(wireMap, boundary)) {
    const mapped = wireMap[boundary];
    return mapped === REASONING_EFFORT_OMIT_SENTINEL ? undefined : mapped;
  }

  const supported = configuredReasoningEfforts(provider, modelId);
  // A new level has no rank to clamp by: the model lists it, or it is not sent.
  if (isNewReasoningLevel(boundary)) return supported?.includes(boundary) ? boundary : undefined;
  const codexEffort = supported !== undefined ? clampToSupportedCodexEffort(boundary, supported) : requestToCodexEffort(boundary);
  if (!codexEffort) return undefined;

  // Belt for the odd config where the supported ladder is ultra-only and the clamp lands on it.
  const wire = codexEffort === "ultra" ? "max" : codexEffort;
  if (wireMap && Object.prototype.hasOwnProperty.call(wireMap, wire)) {
    const mapped = wireMap[wire];
    return mapped === REASONING_EFFORT_OMIT_SENTINEL ? undefined : mapped;
  }
  if (wire === REASONING_EFFORT_OMIT_SENTINEL) return undefined;
  return wire;
}
