import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "../config/atomic-write";
import { getConfigDir } from "../config/paths";
import { assertNotRealHomeUnderTest } from "../lib/test-home-guard";
import { isValidModelDiscoveryModelId, MODEL_DISCOVERY_MAX_MODELS } from "../providers/model-discovery-limits";
import { isListableReasoningLevel } from "../reasoning-effort";
import { boundedOwnedBy, MODEL_DISCOVERY_METADATA_CONTROL_CHARS, positiveSafeInteger } from "./catalog/discovery-metadata";
import type { CatalogModel } from "./catalog";

/**
 * Each provider's last reported rows, before any configured limit. They replace the memory copy that a
 * restart loses, only while the provider gives no usable answer, and only at the same destination.
 */
const FILE_NAME = "live-model-rows.json";
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_PROVIDERS = 256;

interface Entry { destination: string; models: CatalogModel[] }
type Store = Map<string, Entry>;

function validField(key: string, value: unknown): boolean {
  switch (key) {
    case "id": case "provider": return true;
    case "owned_by": return boundedOwnedBy(value) !== undefined;
    case "contextWindow": case "maxInputTokens": case "maxOutputTokens": return positiveSafeInteger(value) !== undefined;
    case "supportsReasoning": case "supportsThinkingToggle": case "supportsReasoningEffort": case "defaultThinkingEnabled":
      return typeof value === "boolean";
    case "pricingStatus": return value === "free" || value === "paid";
    case "inputModalities": return Array.isArray(value) && value.length > 0 && value.length <= 3
      && value.every(item => item === "text" || item === "image" || item === "audio");
    case "reasoningEfforts": return Array.isArray(value) && value.length <= 16 && value.every(isListableReasoningLevel);
    case "capabilities": return Array.isArray(value) && value.length > 0 && value.length <= 32
      && value.every(item => typeof item === "string" && item.length > 0 && item.length <= 64 && !MODEL_DISCOVERY_METADATA_CONTROL_CHARS.test(item));
    default: return false;
  }
}

function validModels(provider: string, models: unknown): models is CatalogModel[] {
  if (!Array.isArray(models) || models.length > MODEL_DISCOVERY_MAX_MODELS) return false;
  const seen = new Set<string>();
  for (const model of models) {
    if (!isValidModelDiscoveryModelId(model?.id) || model.provider !== provider || seen.has(model.id)) return false;
    if (!Object.entries(model).every(([key, value]) => validField(key, value))) return false;
    seen.add(model.id);
  }
  return true;
}

/** The saved file, or nothing at all: a file this module could not have written is not half used. */
function readStore(dir: string): Store {
  const store: Store = new Map();
  try {
    const path = join(dir, FILE_NAME);
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return store;
    const file = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown; providers?: unknown };
    if (file?.version !== 1 || !Array.isArray(file.providers) || file.providers.length > MAX_PROVIDERS) return store;
    for (const row of file.providers) {
      if (typeof row?.name !== "string" || !row.name || store.has(row.name)
        || typeof row.destination !== "string" || !/^[a-f0-9]{64}$/.test(row.destination)
        || !validModels(row.name, row.models)) return new Map();
      store.set(row.name, { destination: row.destination, models: row.models });
    }
    return store;
  } catch { return new Map(); /* The provider's models return with its next answer, as without the file. */ }
}

function boundedContent(store: Store): string {
  const prefix = '{"version":1,"providers":[';
  const suffix = ']}\n';
  let remaining = MAX_FILE_BYTES - prefix.length - suffix.length;
  const rows: string[] = [];
  for (const [name, entry] of [...store].reverse()) {
    if (rows.length === MAX_PROVIDERS) break;
    const row = JSON.stringify({ name, ...entry });
    const bytes = Buffer.byteLength(row) + (rows.length ? 1 : 0);
    if (bytes > remaining) continue;
    rows.push(row);
    remaining -= bytes;
  }
  return prefix + rows.reverse().join(",") + suffix;
}

/** Remember a published live list. Best effort: losing it only matters if the provider is away after a restart. */
export function rememberLiveModelRows(provider: string, destination: string | undefined, models: readonly CatalogModel[], dir = getConfigDir()): void {
  // A discovery that began under another home has nothing to say about this one.
  if (destination === undefined || dir !== getConfigDir()) return;
  try {
    const next: Entry = { destination, models: [...models] };
    const store = readStore(dir);
    if (JSON.stringify(store.get(provider)) === JSON.stringify(next)) return;
    store.delete(provider);
    store.set(provider, next);
    const content = boundedContent(store);
    assertNotRealHomeUnderTest(dir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    atomicWriteFile(join(dir, FILE_NAME), content);
  } catch { /* The in-memory live list still serves this process. */ }
}

/** Rows saved for this provider at this destination. Reads the file each time: only a provider that is away needs it. */
export function rememberedLiveModelRows(provider: string, destination: string | undefined): CatalogModel[] | null {
  if (!destination) return null;
  const entry = readStore(getConfigDir()).get(provider);
  return entry && entry.destination === destination ? entry.models : null;
}
