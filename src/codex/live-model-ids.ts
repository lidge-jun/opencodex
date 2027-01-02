import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "../config/atomic-write";
import { getConfigDir } from "../config/paths";
import { assertNotRealHomeUnderTest } from "../lib/test-home-guard";
import { oauthCredentialSlot } from "../oauth/credential-siblings";
import { peekAuthStore } from "../oauth/store";
import { resolveProviderModelDiscovery } from "../providers/model-discovery";
import { discoveryProfileIdentity } from "../providers/model-discovery-config";
import { routedProviderConfig } from "../providers/routed-config";
import { encodeRoutedModelId } from "../providers/slug-codec";
import { readCacheStoreJson, writeCacheStoreJson } from "../state/db/dao/cache-phase";
import type { OcxProviderConfig } from "../types";

/** Native ids with a slash from each provider's last live model list, kept across restarts. */
const FILE_NAME = "live-model-ids.json";
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_PROVIDERS = 256;
const MAX_IDS = 2_000;
const MAX_ID_LENGTH = 256;

interface Entry { destination: string; ids: string[] }
type Store = Map<string, Entry>;

const stores = new Map<string, Store>();

/**
 * What a saved list belongs to. Undefined when that cannot be told: a sign-in provider without an
 * active account, or an account file that cannot be read. Saving and reading must agree, so the
 * sign-in mode is resolved here for both, including for a built-in provider whose row leaves it out.
 */
export function liveRosterDestination(provider: string, prov: OcxProviderConfig): string | undefined {
  try {
    const signIn = routedProviderConfig(provider, prov).authMode === "oauth";
    const account = signIn ? peekAuthStore()[oauthCredentialSlot(provider)]?.activeAccountId : null;
    if (account === undefined) return undefined;
    const baseUrl = prov.baseUrl.trim().replace(/\/+$/, "");
    const discovery = prov.modelDiscovery?.profile ? resolveProviderModelDiscovery(provider, prov) : prov.modelDiscovery;
    const identity = discoveryProfileIdentity(discovery);
    const destination = identity === "standard" ? [baseUrl, account] : [baseUrl, account, identity];
    return createHash("sha256").update(JSON.stringify(destination)).digest("hex");
  } catch { return undefined; }
}

const isId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_ID_LENGTH && !/[\u0000-\u001f\u007f]/.test(value);

/**
 * Ids a cold router would misread: those with a slash, and those with the `--` of a fast or effort
 * row. Ids that share an encoded form are left out before the limit applies, so a cut can never turn
 * an ambiguous id into a guess.
 */
function idsWorthKeeping(ids: readonly unknown[]): string[] {
  const usable = [...new Set(ids.filter(isId))];
  const owners = new Map<string, number>();
  for (const id of usable) {
    const encoded = encodeRoutedModelId(id);
    owners.set(encoded, (owners.get(encoded) ?? 0) + 1);
  }
  return usable
    .filter(id => (id.includes("/") || id.includes("--")) && owners.get(encodeRoutedModelId(id)) === 1)
    .sort().slice(0, MAX_IDS);
}

function readLegacyLiveModelIds(dir: string): { version?: unknown; providers?: unknown } | null {
  try {
    const path = join(dir, FILE_NAME);
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    return JSON.parse(readFileSync(path, "utf8")) as { version?: unknown; providers?: unknown };
  } catch {
    return null;
  }
}

/** The saved file, or nothing at all: a file this module could not have written is not half used. */
function readStore(dir: string): Store {
  const store: Store = new Map();
  try {
    const file = readCacheStoreJson<{ version?: unknown; providers?: unknown }>({
      store: "codex-discovered-models",
      docKey: "live-model-ids",
      configDir: dir,
      includeExpired: true,
      readLegacy: () => readLegacyLiveModelIds(dir),
    });
    if (!file || file.version !== 1 || !Array.isArray(file.providers) || file.providers.length > MAX_PROVIDERS) return store;
    for (const row of file.providers) {
      if (typeof row?.name !== "string" || typeof row.destination !== "string" || !Array.isArray(row.ids)
        || row.ids.length > MAX_IDS || store.has(row.name)) return new Map();
      const ids = idsWorthKeeping(row.ids);
      if (ids.length !== row.ids.length) return new Map();
      store.set(row.name, { destination: row.destination, ids });
    }
    return store;
  } catch { return new Map(); /* Ids pass through undecoded, as without the file. */ }
}

function storeFor(dir: string): Store {
  let store = stores.get(dir);
  if (!store) stores.set(dir, store = readStore(dir));
  return store;
}

const sameEntry = (a: Entry | undefined, b: Entry | undefined): boolean =>
  a?.destination === b?.destination && a?.ids.length === b?.ids.length && (a?.ids ?? []).every((id, i) => id === b?.ids[i]);

/** Remember a published live list. Best effort: losing it only delays decoding until discovery. */
export function rememberLiveModelIds(provider: string, destination: string | undefined, ids: readonly string[], dir = getConfigDir()): void {
  // A discovery that began under another home has nothing to say about this one.
  if (destination === undefined || dir !== getConfigDir()) return;
  try {
    const kept = idsWorthKeeping(ids);
    const next = kept.length > 0 ? { destination, ids: kept } : undefined;
    // Start from the file, not from memory: another process may share this home, and an entry that
    // was lost or never written is put back by the next discovery.
    const store = readStore(dir);
    if (!sameEntry(store.get(provider), next)) {
      assertNotRealHomeUnderTest(dir);
      store.delete(provider);
      if (next) store.set(provider, next);
      while (store.size > MAX_PROVIDERS) store.delete(store.keys().next().value!);
      const payload = { version: 1, providers: [...store].map(([name, entry]) => ({ name, ...entry })) };
      const content = JSON.stringify(payload) + "\n";
      if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) return;
      writeCacheStoreJson({
        store: "codex-discovered-models",
        docKey: "live-model-ids",
        configDir: dir,
        value: payload,
        expiresAtMs: null,
        writeLegacy: () => {
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          atomicWriteFile(join(dir, FILE_NAME), content);
        },
      });
    }
    stores.set(dir, store);
  } catch { /* The in-memory live list still serves this process. */ }
}

/** Ids saved for this provider at this destination. Reads the file at most once per home. */
export function rememberedLiveModelIds(provider: string, destination: () => string | undefined): readonly string[] {
  const entry = storeFor(getConfigDir()).get(provider);
  return entry && entry.destination === destination() ? entry.ids : [];
}

export function resetLiveModelIdsForTests(): void {
  stores.clear();
}
