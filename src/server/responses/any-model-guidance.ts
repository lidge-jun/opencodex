/**
 * "Any model" (`subagentAnyModel`): tells the parent agent every model id a sub-agent can run on.
 *
 * Codex accepts any catalog row by exact id, but it shows the agent at most sixteen of them, and
 * the user names models the way people do ("Astra 6.3"). An agent that cannot see the id reports
 * the model as unavailable. This text carries the whole list and the matching rules, on both
 * collaboration surfaces and at every effort.
 */
import { statSync } from "node:fs";
import type { SpawnAgentSurface } from "../../codex/catalog";
import type { OcxParsedRequest } from "../../types";
import { collabSurface, OPENCODEX_ANY_MODEL_CLOSE_TAG, OPENCODEX_ANY_MODEL_OPEN_TAG } from "./collaboration";

/** Room for the id list, about 100 routed ids. Longer catalogs keep the first ids by priority. */
export const ANY_MODEL_IDS_CHAR_BUDGET = 4_000;

/** The guidance for one session, or null when no model can be named. */
export function anyModelGuidanceText(ids: readonly string[], currentModel: string): string | null {
  if (ids.length === 0) return null;
  const shown: string[] = [];
  let length = 0;
  for (const id of ids) {
    length += id.length + 2;
    if (length > ANY_MODEL_IDS_CHAR_BUDGET) break;
    shown.push(id);
  }
  const omitted = ids.length - shown.length;
  return OPENCODEX_ANY_MODEL_OPEN_TAG + [
    "Any model is turned on in OpenCodex. The ids at the end are the models a sub-agent can run on."
      + " spawn_agent accepts each of them, including those its own list or list_agent_models leaves out."
      + ` This session runs on "${currentModel}".`,
    "When the user names a model for a sub-agent, pass the matching id as `model`."
      + " People shorten names, so match them whatever the word order, spacing or missing provider prefix:"
      + ' "Sonnet 5" means "anthropic/claude-sonnet-5".'
      + " If several ids match, take the one with the same provider prefix as this session, then one without a prefix,"
      + " then the first in the list, and tell the user which id you used."
      + " If no id matches, say so and do not pick another model.",
    "When the user names no model, leave `model` out. Nothing here asks you to delegate.",
    "If spawn_agent refuses an id from this list, Codex still runs with an older catalog:"
      + " tell the user that restarting Codex loads the current one.",
    `Model ids: ${shown.join(", ")}`
      + (omitted > 0 ? `. ${omitted} more are not shown; for one of those, pass the exact provider/model id the user gives.` : ""),
  ].join("\n") + OPENCODEX_ANY_MODEL_CLOSE_TAG;
}

let cached: { key: string; ids: Record<SpawnAgentSurface, string[]> } | undefined;

/** Ids of the visible catalog rows. The parse is reused until the catalog file changes. */
async function spawnableModelIds(surface: SpawnAgentSurface): Promise<string[]> {
  const { readCatalog, readCodexCatalogPath } = await import("../../codex/catalog");
  const { spawnableCatalogEntries } = await import("../../codex/catalog/subagent-roster");
  const path = readCodexCatalogPath();
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat) return [];
  const key = `${path}\0${stat.mtimeMs}\0${stat.size}`;
  if (cached?.key !== key) {
    const entries = readCatalog(path)?.models ?? [];
    const idsFor = (target: SpawnAgentSurface) => spawnableCatalogEntries(entries, target).map(entry => entry.slug as string);
    cached = { key, ids: { v1: idsFor("v1"), v2: idsFor("v2") } };
  }
  return cached.ids[surface];
}

/**
 * Guidance for this request, or null when it exposes no `spawn_agent`.
 *
 * Unlike the preferred-model guidance, this is sent while a running Codex holds an older catalog.
 * It only answers a model the user names, and a refused id leads to the restart advice above, which
 * is what that state needs.
 */
export async function anyModelGuidance(parsed: OcxParsedRequest, currentModel: string): Promise<string | null> {
  const surface = collabSurface(parsed);
  return surface === null ? null : anyModelGuidanceText(await spawnableModelIds(surface), currentModel);
}
