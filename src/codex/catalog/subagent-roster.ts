// Holds INV-AGENT-01 from structure/overview.md; keep the id here if this file is split or renamed.
import { slugsEquivalent } from "../../providers/slug-codec";
import { readCatalog, readCodexCatalogPath } from "./parsing";
import type { RawEntry } from "./parsing";
import { SUPPORTED_NATIVE_OPENAI_SLUGS } from "./metadata";
import { trustedAccountBoundNativeCatalogSlug } from "./account-models";
import { catalogEntryEfforts } from "./effort";
import { hasProviderPersistentLevel } from "./persistent-reasoning";
import { MAX_SUBAGENT_MODELS } from "../../config/subagent-models";

export const MAX_SPAWN_AGENT_MODEL_OVERRIDES = MAX_SUBAGENT_MODELS;

const ROUTED_NATURAL_PRIORITY = 5;

export function routedNaturalPriority(featuredCount: number): number {
  return featuredCount <= ROUTED_NATURAL_PRIORITY
    ? ROUTED_NATURAL_PRIORITY
    : Math.max(MAX_SUBAGENT_MODELS, featuredCount);
}

export const PICKER_ORDER_PRIORITY_BASE = 1_000;

export const SPAWN_PRIORITY_FIELD = "opencodex_spawn_priority";

// OpenCodex-private catalog field: this row is listed but currently unable to serve (#1711).
// Codex ignores unknown catalog fields (same as opencodex_catalog_kind and the spawn priority
// above) and ensureStrictCatalogFields does not strip extras, so this is invisible to the native
// picker and cannot change what Codex offers. It never touches `visibility`.
export const CATALOG_INACTIVE_REASON_FIELD = "opencodex_inactive_reason";

export type SpawnAgentSurface = "v1" | "v2";

export type SubagentRosterExclusionReason =
  | "missing_catalog_entry"
  | "picker_hidden"
  | "surface_incompatible"
  | "outside_display_limit";

/** Upstream changed this rule in codex-rs `6d4d9442c` ("Support leaf models in multi-agent v2"). */
export function isEligibleV2SubagentEntry(entry: RawEntry): boolean {
  return entry.multi_agent_version !== "disabled";
}

export interface EffectiveSubagentModel {
  model: string;
  efforts: string[];
}

export interface SubagentRosterExclusion {
  configured: string;
  reason: SubagentRosterExclusionReason;
  catalogModel?: string;
}

export interface EffectiveSubagentRoster {
  candidates: EffectiveSubagentModel[];
  /** Configured models within that projection; exact-name eligibility is a separate check. */
  advertised: EffectiveSubagentModel[];
  excluded: SubagentRosterExclusion[];
}

export function configuredCatalogEntry(entries: readonly RawEntry[], configured: string): RawEntry | undefined {
  return entries.find(entry => entry.slug === configured)
    ?? entries.find(entry => typeof entry.slug === "string" && slugsEquivalent(configured, entry.slug));
}

function configuredSubagentModelMatchesEntry(configured: string, entry: RawEntry): boolean {
  if (typeof entry.slug !== "string") return false;
  if (slugsEquivalent(configured, entry.slug)) return true;
  const nativeSlug = trustedAccountBoundNativeCatalogSlug(entry);
  return !configured.includes("/")
    && nativeSlug !== undefined
    && SUPPORTED_NATIVE_OPENAI_SLUGS.has(nativeSlug)
    && slugsEquivalent(configured, nativeSlug);
}

/** Visible rows a sub-agent can be spawned on for this surface, by natural priority. */
export function spawnableCatalogEntries(entries: readonly RawEntry[], surface: SpawnAgentSurface): RawEntry[] {
  return entries
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => typeof entry.slug === "string")
    .filter(({ entry }) => entry.visibility === "list")
    .filter(({ entry }) => surface !== "v2" || isEligibleV2SubagentEntry(entry))
    .sort((left, right) => {
      const spawnPriorityOf = (entry: RawEntry): number => {
        const spawn = entry[SPAWN_PRIORITY_FIELD];
        if (typeof spawn === "number" && Number.isFinite(spawn)) return spawn;
        return typeof entry.priority === "number" && Number.isFinite(entry.priority)
          ? entry.priority : Number.MAX_SAFE_INTEGER;
      };
      const leftPriority = spawnPriorityOf(left.entry);
      const rightPriority = spawnPriorityOf(right.entry);
      return leftPriority - rightPriority || left.index - right.index;
    })
    .map(({ entry }) => entry);
}

function subagentEfforts(entry: RawEntry): string[] {
  const efforts = catalogEntryEfforts(entry);
  return hasProviderPersistentLevel(entry) ? efforts.filter(effort => effort !== "persistent") : efforts;
}

export function effectiveSubagentRoster(
  configuredModels: readonly string[],
  surface: SpawnAgentSurface,
  catalogEntries?: readonly RawEntry[],
): EffectiveSubagentRoster {
  const configured = configuredModels
    .filter(model => model.trim().length > 0)
    .filter((model, index, all) =>
      !all.slice(0, index).some(previous => slugsEquivalent(previous, model))
    );
  const entries = catalogEntries ?? readCatalog(readCodexCatalogPath())?.models ?? [];
  const ordered = spawnableCatalogEntries(entries, surface).slice(0, MAX_SPAWN_AGENT_MODEL_OVERRIDES);
  const orderedEntries = new Set(ordered);

  const candidates = ordered.map(entry => ({
    model: entry.slug as string,
    efforts: subagentEfforts(entry),
  }));
  const advertised = ordered
    .filter(entry => configured.some(model => configuredSubagentModelMatchesEntry(model, entry)))
    .map(entry => ({
      model: entry.slug as string,
      efforts: subagentEfforts(entry),
    }));
  const excluded = configured.flatMap((model): SubagentRosterExclusion[] => {
    const matchingEntries = entries.filter(entry => configuredSubagentModelMatchesEntry(model, entry));
    if (matchingEntries.some(entry => orderedEntries.has(entry))) return [];
    if (matchingEntries.length === 0) return [{ configured: model, reason: "missing_catalog_entry" }];
    const visibleCompatible = matchingEntries.find(entry =>
      entry.visibility === "list"
      && (surface !== "v2" || isEligibleV2SubagentEntry(entry))
    );
    if (visibleCompatible) {
      return [{
        configured: model,
        catalogModel: visibleCompatible.slug as string,
        reason: "outside_display_limit",
      }];
    }
    const visible = matchingEntries.find(entry => entry.visibility === "list");
    if (visible) {
      return [{
        configured: model,
        catalogModel: visible.slug as string,
        reason: "surface_incompatible",
      }];
    }
    const hidden = configuredCatalogEntry(entries, model) ?? matchingEntries[0]!;
    return [{ configured: model, catalogModel: hidden.slug as string, reason: "picker_hidden" }];
  });
  return { candidates, advertised, excluded };
}
