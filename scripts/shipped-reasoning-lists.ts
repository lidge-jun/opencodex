/**
 * Keeps `src/providers/data/shipped-reasoning-lists.json`: every list of reasoning levels that a
 * released OpenCodex had built in. Providers added from a preset carry a copy of that list in the
 * user's config, so the record is what tells such a copy from a list the user wrote (#10031).
 *
 * The companion shipped-reasoning-sets.json records each list, map and default together as a
 * release shipped them. Entries are only added. Run after a change to any of those fields;
 * `--check` reports a missing current combination as well as a missing list.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { PROVIDER_REGISTRY } from "../src/providers/registry";
import { deriveKeyLoginMap, providerConfigSeed } from "../src/providers/derive";

const FILE = new URL("../src/providers/data/shipped-reasoning-lists.json", import.meta.url);
const SETS_FILE = new URL("../src/providers/data/shipped-reasoning-sets.json", import.meta.url);
type Shipped = Record<string, Record<string, string[]>>;
// Optional fourth element records that the same release's key-login save could omit its map.
export type ReasoningSet = [string | null, Record<string, string> | null, string | null, true?];
export type ShippedSets = Record<string, Record<string, ReasoningSet[]>>;

/** Canonicalize unordered ladders and mappings without separating release combinations. */
export function reasoningSet(efforts: readonly string[] | undefined, map?: Record<string, string>, defaultEffort?: string): ReasoningSet {
  if (efforts?.some(level => level.includes(","))) throw new Error("A reasoning level contains a comma; update the shipped-set encoding.");
  return [efforts === undefined ? null : [...new Set(efforts)].toSorted().join(","), map ? Object.fromEntries(Object.entries(map).toSorted(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : null, defaultEffort ?? null];
}

/** Add current seed combinations, preserving all earlier combinations. */
export function addCurrentSets(shipped: ShippedSets, registry: typeof PROVIDER_REGISTRY = PROVIDER_REGISTRY): string[] {
  const added: string[] = [];
  const logins = deriveKeyLoginMap();
  for (const entry of registry) {
    const seed = providerConfigSeed(entry);
    const models = new Set([...Object.keys(seed.modelReasoningEfforts ?? {}), ...Object.keys(seed.modelReasoningEffortMap ?? {}), ...Object.keys(seed.modelDefaultReasoningEfforts ?? {})]);
    if (seed.reasoningEfforts !== undefined || seed.reasoningEffortMap !== undefined) models.add("*");
    for (const model of models) {
      const efforts = model === "*" ? seed.reasoningEfforts : seed.modelReasoningEfforts?.[model];
      const item = reasoningSet(efforts, model === "*" ? seed.reasoningEffortMap : seed.modelReasoningEffortMap?.[model], model === "*" ? undefined : seed.modelDefaultReasoningEfforts?.[model]);
      const login = logins[entry.id];
      const loginList = model === "*" ? login?.reasoningEfforts : login?.modelReasoningEfforts?.[model];
      const loginMap = model === "*" ? login?.reasoningEffortMap : login?.modelReasoningEffortMap?.[model];
      const loginCanOmitMap = item[1] !== null && loginList !== undefined
        && reasoningSet(loginList)[0] === item[0] && loginMap === undefined;
      const known = ((shipped[entry.id] ??= {})[model] ??= []);
      const existing = known.find(value => JSON.stringify(reasoningSet(value[0] === null ? undefined : value[0] === "" ? [] : value[0].split(","), value[1] ?? undefined, value[2] ?? undefined)) === JSON.stringify(item));
      if (existing) {
        if (loginCanOmitMap && existing[3] !== true) { existing[3] = true; added.push(`${entry.id}/${model}`); }
        continue;
      }
      known.push(loginCanOmitMap ? [item[0], item[1], item[2], true] : item);
      added.push(`${entry.id}/${model}`);
    }
  }
  return added;
}

/** Add the lists of the current registry. Returns the names of the entries that were missing. */
export function addCurrentLists(shipped: Shipped): string[] {
  const added: string[] = [];
  for (const entry of PROVIDER_REGISTRY) {
    const lists = { ...entry.modelReasoningEfforts, ...(entry.reasoningEfforts ? { "*": entry.reasoningEfforts } : {}) };
    for (const [model, efforts] of Object.entries(lists)) {
      if (efforts.length === 0) continue;
      const known = ((shipped[entry.id] ??= {})[model] ??= []);
      if (known.includes(efforts.join(","))) continue;
      known.push(efforts.join(","));
      added.push(`${entry.id}/${model}`);
    }
  }
  return added;
}

function render(shipped: Shipped): string {
  const sorted = (value: object) => Object.entries(value).toSorted(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const providers = sorted(shipped).map(([provider, models]) =>
    `  ${JSON.stringify(provider)}: {\n${sorted(models).map(([model, lists]) => `    ${JSON.stringify(model)}: ${JSON.stringify(lists)}`).join(",\n")}\n  }`);
  return `{\n${providers.join(",\n")}\n}\n`;
}

function renderSets(shipped: ShippedSets): string {
  const sorted = (value: object) => Object.entries(value).toSorted(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const providers = sorted(shipped).map(([provider, models]) =>
    `  ${JSON.stringify(provider)}: {\n${sorted(models).map(([model, sets]) => `    ${JSON.stringify(model)}: ${JSON.stringify(sets)}`).join(",\n")}\n  }`);
  return `{\n${providers.join(",\n")}\n}\n`;
}

if (import.meta.main) {
  const shipped = JSON.parse(readFileSync(FILE, "utf8")) as Shipped;
  const sets = JSON.parse(readFileSync(SETS_FILE, "utf8")) as ShippedSets;
  const added = addCurrentLists(shipped);
  const addedSets = addCurrentSets(sets);
  if (process.argv.includes("--check")) {
    if (added.length > 0 || addedSets.length > 0) {
      console.error(`Missing built-in reasoning lists: ${added.join(", ")}; sets: ${addedSets.join(", ")}. Run bun run reasoning:lists.`);
      process.exit(1);
    }
  } else {
    writeFileSync(FILE, render(shipped));
    writeFileSync(SETS_FILE, renderSets(sets));
  }
  console.log(added.length === 0 && addedSets.length === 0 ? "Shipped reasoning lists and sets are current." : `Added ${added.length} lists and ${addedSets.length} sets.`);
}
