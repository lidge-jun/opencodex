/**
 * Models tab identity and hash mapping for the classic dashboard.
 *
 * The classic Models page keeps its pre-redesign four tabs (Catalog, Combos, Routing,
 * Compatibility); `#models/overall` falls back cleanly to `catalog`.
 */

import { navigateHash, normalizeHashPath, splitHashQuery } from "../hash-routing";
import { JEV_AUTO_CREATE_HASH } from "../app-routing";

export type ModelsTab = "catalog" | "combos" | "routing" | "compatibility";

export const MODELS_TABS: readonly ModelsTab[] = ["catalog", "combos", "routing", "compatibility"];

export function modelsTabHash(tab: ModelsTab): string {
  return tab === "catalog" ? "models" : `models/${tab}`;
}

export function readModelsTab(hash = window.location.hash): ModelsTab {
  const raw = splitHashQuery(normalizeHashPath(hash)).path;
  if (raw === "models/combos" || raw === JEV_AUTO_CREATE_HASH || raw === "combos" || raw.startsWith("combos/")) return "combos";
  if (raw === "models/routing" || raw === "routing" || raw.startsWith("routing/")) return "routing";
  if (raw === "models/compatibility" || raw === "lab" || raw.startsWith("lab/")) return "compatibility";
  return "catalog";
}

export function selectModelsTab(next: ModelsTab): void {
  navigateHash(modelsTabHash(next));
}

export function modelsTabDomId(tab: ModelsTab): string {
  return `models-tab-${tab}`;
}

export function modelsPanelDomId(tab: ModelsTab): string {
  return `models-panel-${tab}`;
}
