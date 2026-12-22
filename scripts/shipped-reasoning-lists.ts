/**
 * Keeps `src/providers/data/shipped-reasoning-lists.json`: every list of reasoning levels that a
 * released OpenCodex had built in. Providers added from a preset carry a copy of that list in the
 * user's config, so the record is what tells such a copy from a list the user wrote (#10031).
 *
 * Entries are only added. Run it after a change to a built-in list; `--check` reports what is missing.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { PROVIDER_REGISTRY } from "../src/providers/registry";

const FILE = new URL("../src/providers/data/shipped-reasoning-lists.json", import.meta.url);
type Shipped = Record<string, Record<string, string[]>>;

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

if (import.meta.main) {
  const shipped = JSON.parse(readFileSync(FILE, "utf8")) as Shipped;
  const added = addCurrentLists(shipped);
  if (process.argv.includes("--check")) {
    if (added.length > 0) {
      console.error(`Missing built-in reasoning lists: ${added.join(", ")}. Run bun run reasoning:lists.`);
      process.exit(1);
    }
  } else {
    writeFileSync(FILE, render(shipped));
  }
  console.log(added.length === 0 ? "Shipped reasoning lists are current." : `Added ${added.length} lists.`);
}
