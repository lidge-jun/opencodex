import type { OcxProviderConfig } from "../types";

/** Preserve explicit per-model choices when a provider form omits reasoning metadata. */
export function carryUserReasoningLadders(
  candidate: OcxProviderConfig,
  submitted: Record<string, unknown>,
  live: OcxProviderConfig | undefined,
): void {
  if (Object.hasOwn(submitted, "userReasoningEffortModels")) return;
  if (Object.hasOwn(submitted, "modelReasoningEfforts")) {
    const lists = submitted.modelReasoningEfforts;
    if (lists && typeof lists === "object" && !Array.isArray(lists)) {
      const models = Object.entries(lists).filter(([, list]) => Array.isArray(list)).map(([model]) => model);
      if (models.length) candidate.userReasoningEffortModels = models;
      else delete candidate.userReasoningEffortModels;
    }
    return;
  }
  const marks = live?.userReasoningEffortModels;
  if (!marks?.length) {
    delete candidate.userReasoningEffortModels;
    return;
  }
  const lists = { ...candidate.modelReasoningEfforts };
  const maps = { ...candidate.modelReasoningEffortMap };
  const defaults = { ...candidate.modelDefaultReasoningEfforts };
  for (const model of marks) {
    const saved = live?.modelReasoningEfforts?.[model];
    if (saved) lists[model] = [...saved];
    const map = live?.modelReasoningEffortMap?.[model];
    if (map !== undefined) maps[model] = { ...map }; else delete maps[model];
    const defaultEffort = live?.modelDefaultReasoningEfforts?.[model];
    if (defaultEffort !== undefined) defaults[model] = defaultEffort; else delete defaults[model];
  }
  candidate.modelReasoningEfforts = lists;
  if (Object.keys(maps).length) candidate.modelReasoningEffortMap = maps; else delete candidate.modelReasoningEffortMap;
  if (Object.keys(defaults).length) candidate.modelDefaultReasoningEfforts = defaults; else delete candidate.modelDefaultReasoningEfforts;
  candidate.userReasoningEffortModels = [...marks];
}

/** The raw provider editor sends whole rows, so only changed model entries are manual writes. */
export function markChangedEditorReasoningLadders(
  candidate: OcxProviderConfig,
  before: OcxProviderConfig | undefined,
): void {
  const oldLists = before?.modelReasoningEfforts ?? {};
  const newLists = candidate.modelReasoningEfforts ?? {};
  const marks = new Set(candidate.userReasoningEffortModels ?? []);
  for (const model of new Set([...Object.keys(oldLists), ...Object.keys(newLists)])) {
    if (JSON.stringify(oldLists[model]) === JSON.stringify(newLists[model])) continue;
    if (Object.hasOwn(newLists, model)) marks.add(model); else marks.delete(model);
  }
  if (marks.size) candidate.userReasoningEffortModels = [...marks];
  else delete candidate.userReasoningEffortModels;
}

/** A direct config set is an explicit choice, including an unchanged list. */
export function markReasoningConfigWrite(value: unknown, path: readonly string[], removing: boolean): void {
  if (path[0] !== "providers" || !value || typeof value !== "object" || Array.isArray(value)) return;
  const providers = (value as Record<string, unknown>).providers;
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) return;
  const rows = providers as Record<string, unknown>;
  const providerNames = path.length === 1 ? Object.keys(rows) : [path[1]!];
  for (const name of providerNames) {
    const raw = rows[name];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const provider = raw as OcxProviderConfig;
    const lists = provider.modelReasoningEfforts;
    if (path.length <= 2) {
      if (removing || Object.hasOwn(provider, "userReasoningEffortModels") || !lists || typeof lists !== "object" || Array.isArray(lists)) continue;
      const models = Object.entries(lists).filter(([, list]) => Array.isArray(list)).map(([model]) => model);
      if (models.length) provider.userReasoningEffortModels = models;
      continue;
    }
    if (path[2] !== "modelReasoningEfforts") continue;
    const marks = new Set(Array.isArray(provider.userReasoningEffortModels) ? provider.userReasoningEffortModels : []);
    if (path.length === 3) {
      marks.clear();
      if (lists && typeof lists === "object" && !Array.isArray(lists)) {
        for (const [model, list] of Object.entries(lists)) if (Array.isArray(list)) marks.add(model);
      }
    } else {
      const model = path[3]!;
      if (lists && Object.hasOwn(lists, model) && Array.isArray(lists[model])) marks.add(model); else marks.delete(model);
    }
    if (marks.size) provider.userReasoningEffortModels = [...marks];
    else delete provider.userReasoningEffortModels;
  }
}
