import { navigateHash, normalizeHashPath, splitHashQuery } from "../hash-routing";
import { JEV_AUTO_CREATE_HASH } from "../app-routing";

export type ModelsTab = "catalog" | "overall" | "combos" | "routing" | "compatibility";

/** "overall" (every model across providers, one list) sits beside the per-provider catalog. */
export const MODELS_TABS: readonly ModelsTab[] = ["catalog", "overall", "combos", "routing", "compatibility"];

export function modelsTabHash(tab: ModelsTab): string {
  return tab === "catalog" ? "models" : `models/${tab}`;
}

export function readModelsTab(hash = window.location.hash): ModelsTab {
  // A compatibility prefilter rides in `?query` (protocol-deep-links.ts); the tab is the path.
  const raw = splitHashQuery(normalizeHashPath(hash)).path;
  if (raw === "models/overall") return "overall";
  if (raw === "models/combos" || raw === JEV_AUTO_CREATE_HASH || raw === "combos" || raw.startsWith("combos/")) return "combos";
  if (raw === "models/routing" || raw === "routing" || raw.startsWith("routing/")) return "routing";
  if (raw === "models/compatibility" || raw === "lab" || raw.startsWith("lab/")) return "compatibility";
  return "catalog";
}

/** Deliberate navigation: pushes a history entry so Back/Forward restore the tab. */
export function selectModelsTab(next: ModelsTab): void {
  navigateHash(modelsTabHash(next));
}

export function modelsTabDomId(tab: ModelsTab): string {
  return `models-tab-${tab}`;
}

export function modelsPanelDomId(tab: ModelsTab): string {
  return `models-panel-${tab}`;
}
