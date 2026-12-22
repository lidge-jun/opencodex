import type { OcxProviderConfig } from "../types";

type Ladders = OcxProviderConfig["modelReasoningEfforts"];

/**
 * Models of a written whole row or whole field whose list is the user's choice: it was marked
 * before, or it differs from the list it replaces. A client that sends a row back unchanged must
 * not turn the built-in lists in it into user choices.
 */
function userLadderModels(written: unknown, replaced: Ladders, marked: readonly string[] | undefined): string[] {
  if (!written || typeof written !== "object" || Array.isArray(written)) return [];
  return Object.entries(written).filter(([model, list]) => Array.isArray(list) && (marked?.includes(model)
    || !replaced || !Object.hasOwn(replaced, model) || JSON.stringify(replaced[model]) !== JSON.stringify(list)))
    .map(([model]) => model);
}

function setMarks(provider: OcxProviderConfig, models: readonly string[]): void {
  if (models.length) provider.userReasoningEffortModels = [...models];
  else delete provider.userReasoningEffortModels;
}

/**
 * Preserve explicit per-model choices when a provider form omits reasoning metadata.
 * `live` is the saved row at the same destination, `builtIn` the preset lists for a new row.
 * Returns an error when the request names a default that a kept list does not offer.
 */
export function carryUserReasoningLadders(
  candidate: OcxProviderConfig,
  submitted: Record<string, unknown>,
  live: OcxProviderConfig | undefined,
  builtIn?: Ladders,
): string | undefined {
  if (Object.hasOwn(submitted, "userReasoningEffortModels")) return undefined;
  if (Object.hasOwn(submitted, "modelReasoningEfforts")) {
    setMarks(candidate, userLadderModels(submitted.modelReasoningEfforts,
      live?.modelReasoningEfforts ?? builtIn, live?.userReasoningEffortModels));
    return undefined;
  }
  // A mark without a saved list protects nothing, and would claim the built-in list instead.
  const marks = live?.userReasoningEffortModels?.filter(model => live.modelReasoningEfforts
    && Object.hasOwn(live.modelReasoningEfforts, model));
  if (!marks?.length) {
    delete candidate.userReasoningEffortModels;
    return undefined;
  }
  const lists = { ...candidate.modelReasoningEfforts };
  const maps = { ...candidate.modelReasoningEffortMap };
  const defaults = { ...candidate.modelDefaultReasoningEfforts };
  for (const model of marks) {
    const saved = live?.modelReasoningEfforts?.[model];
    if (saved) lists[model] = [...saved];
    // A map or default that the request names is an edit, and wins over the saved one.
    if (!Object.hasOwn(submitted, "modelReasoningEffortMap")) {
      const map = live?.modelReasoningEffortMap?.[model];
      if (map !== undefined) maps[model] = { ...map }; else delete maps[model];
    }
    if (!Object.hasOwn(submitted, "modelDefaultReasoningEfforts")) {
      const defaultEffort = live?.modelDefaultReasoningEfforts?.[model];
      if (defaultEffort !== undefined) defaults[model] = defaultEffort; else delete defaults[model];
    } else if (typeof defaults[model] === "string" && !lists[model]?.includes(defaults[model])) {
      return `modelDefaultReasoningEfforts.${model} must be one of the levels you chose for this model: ${lists[model]?.join(", ") || "none"}`;
    }
  }
  candidate.modelReasoningEfforts = lists;
  if (Object.keys(maps).length) candidate.modelReasoningEffortMap = maps; else delete candidate.modelReasoningEffortMap;
  if (Object.keys(defaults).length) candidate.modelDefaultReasoningEfforts = defaults; else delete candidate.modelDefaultReasoningEfforts;
  candidate.userReasoningEffortModels = [...marks];
  return undefined;
}

/** The raw provider editor sends whole rows, so only changed model entries are manual writes. */
export function markChangedEditorReasoningLadders(
  candidate: OcxProviderConfig,
  before: OcxProviderConfig | undefined,
): void {
  // Leave a malformed value for the validation that follows, which rejects it by name.
  const written: unknown = candidate.userReasoningEffortModels;
  if (written !== undefined && (!Array.isArray(written) || written.some(id => typeof id !== "string"))) return;
  const oldLists = before?.modelReasoningEfforts ?? {};
  const newLists = candidate.modelReasoningEfforts ?? {};
  const marks = new Set(candidate.userReasoningEffortModels ?? []);
  for (const model of new Set([...Object.keys(oldLists), ...Object.keys(newLists)])) {
    if (JSON.stringify(oldLists[model]) === JSON.stringify(newLists[model])) continue;
    if (Object.hasOwn(newLists, model)) marks.add(model); else marks.delete(model);
  }
  setMarks(candidate, [...marks]);
}

/**
 * Setting one model's list is an explicit choice, including an unchanged list. A whole field, row
 * or provider map marks only the lists that differ from `before`. A whole row without saved lists is
 * compared with the preset, because a client can send the built-in lists back with it.
 */
export function markReasoningConfigWrite(
  value: unknown,
  path: readonly string[],
  removing: boolean,
  before: Readonly<Record<string, OcxProviderConfig>>,
  builtIn: (provider: string) => Ladders,
): void {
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
    const old = Object.hasOwn(before, name) ? before[name] : undefined;
    if (path.length <= 2) {
      if (removing || Object.hasOwn(provider, "userReasoningEffortModels")) continue;
      setMarks(provider, userLadderModels(lists, old?.modelReasoningEfforts ?? builtIn(name), old?.userReasoningEffortModels));
      continue;
    }
    if (path[2] !== "modelReasoningEfforts") continue;
    if (path.length === 3) {
      setMarks(provider, userLadderModels(lists, old?.modelReasoningEfforts, old?.userReasoningEffortModels));
      continue;
    }
    const marks = new Set(Array.isArray(provider.userReasoningEffortModels) ? provider.userReasoningEffortModels : []);
    const model = path[3]!;
    if (lists && Object.hasOwn(lists, model) && Array.isArray(lists[model])) marks.add(model); else marks.delete(model);
    setMarks(provider, [...marks]);
  }
}
