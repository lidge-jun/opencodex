import type { OcxConfig } from "../types";
import { slugEquals, slugsEquivalent } from "../providers/slug-codec";
import { codexAccountNamespaceForModel } from "./account-namespace-match";
import { catalogModelSlug, type CatalogModel } from "./catalog";

/**
 * The models a subagent can be pinned to: enabled native slugs first, then visible routed
 * models, then any saved roster slot that has since gone out of view.
 *
 * One list behind both the dashboard's subagent roster and role-model pickers
 * (GET /api/subagent-models) and the role auto-assign candidates, so a proposal can only name a
 * model the picker would offer. A saved roster slot stays representable after its model is
 * disabled elsewhere: the roster UI treats this list as the rows it can render, and a Save of a
 * list missing that slot would silently truncate the persisted roster.
 */
export function subagentSelectableModels(
  config: Pick<OcxConfig, "disabledModels" | "subagentModels">,
  models: readonly CatalogModel[],
  nativeSlugs: readonly string[],
): string[] {
  const disabled = new Set(config.disabledModels ?? []);
  const visibleRouted = [...new Set(models
    .filter(m => ![...disabled].some(stored =>
      stored === catalogModelSlug(m) || slugEquals(stored, m.provider, m.id)
    ))
    .map(catalogModelSlug))];
  const selectable = [...nativeSlugs.filter(ns => !disabled.has(ns)), ...visibleRouted];
  const selectableSet = new Set(selectable);
  return [
    ...selectable,
    ...[...new Set(config.subagentModels ?? [])].filter(model => !selectableSet.has(model)),
  ];
}

/**
 * Saved roster ids that no enabled catalog row serves. They keep their slot, but Codex answers a
 * spawn that names a missing row with "Unknown model", so the dashboard has to say so.
 */
export function unavailableSubagentModels(
  config: Pick<OcxConfig, "disabledModels" | "subagentModels" | "codexAccountNamespaces">,
  visibleModels: readonly CatalogModel[],
  nativeSlugs: readonly string[],
): string[] {
  const disabled = new Set(config.disabledModels ?? []);
  const natives = nativeSlugs.filter(slug => !disabled.has(slug));
  const served = [
    ...natives,
    ...visibleModels.flatMap(model => [catalogModelSlug(model), `${model.provider}/${model.id}`]),
  ];
  return [...new Set(config.subagentModels ?? [])].filter(model => {
    // "<selector>/<native>" follows its native row, which is the only one listed here.
    const selector = codexAccountNamespaceForModel(config.codexAccountNamespaces, model);
    if (selector) return disabled.has(model) || !natives.includes(model.slice(selector.length + 1));
    return !served.some(slug => slugsEquivalent(slug, model));
  });
}
