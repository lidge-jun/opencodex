import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "../config/atomic-write";
import { getConfigDir } from "../config/paths";
import { assertNotRealHomeUnderTest } from "../lib/test-home-guard";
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
      if (typeof row?.name !== "string" || typeof row.destination !== "string" || !Array.isArray(row.models) || store.has(row.name)
        || !row.models.every((model: Partial<CatalogModel> | null) => typeof model?.id === "string" && model.id !== "" && model.provider === row.name)) return new Map();
      store.set(row.name, { destination: row.destination, models: row.models });
    }
    return store;
  } catch { return new Map(); /* The provider's models return with its next answer, as without the file. */ }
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
    while (store.size > MAX_PROVIDERS) store.delete(store.keys().next().value!);
    const content = JSON.stringify({ version: 1, providers: [...store].map(([name, entry]) => ({ name, ...entry })) }) + "\n";
    if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) return;
    assertNotRealHomeUnderTest(dir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    atomicWriteFile(join(dir, FILE_NAME), content);
  } catch { /* The in-memory live list still serves this process. */ }
}

/** Rows saved for this provider at this destination. Reads the file each time: only a provider that is away needs it. */
export function rememberedLiveModelRows(provider: string, destination: string | undefined): CatalogModel[] | null {
  const entry = readStore(getConfigDir()).get(provider);
  return entry && entry.destination === destination ? entry.models : null;
}
