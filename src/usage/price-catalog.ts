/** Online price catalog: the two lowest tiers of price resolution (`src/usage/cost.ts`). */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "../config/atomic-write";
import { getConfigDir } from "../config/paths";
import { readBoundedResponseBytes } from "../lib/bounded-body";
import { trackBackgroundWork } from "../lib/background-work";
import { isPassiveRead } from "../lib/passive-read";
import { readCacheStoreNamespace, writeCacheStoreBatch, type OcxCacheBatchWriteItem } from "../state/db/dao/cache-phase";
import type { Cost4 } from "./expected-prices";
import { bumpPriceCatalogVersion } from "./price-catalog-version";
import { validCost4 } from "./user-cost-validation";

export { priceCatalogVersion } from "./price-catalog-version";

export type CatalogPriceSource = "models-dev" | "openrouter";
export interface CatalogPrice {
  source: CatalogPriceSource;
  cost4: Cost4;
  vendor: string;
  vendorModelId: string;
  fetchedAt: number;
  url: string;
}
export interface CatalogSourceStatus { ok: boolean; fetchedAt?: string; count?: number; error?: string }

interface Row { cost4: Cost4; vendor: string; vendorModelId: string; fetchedAt?: number }
interface Snapshot { fetchedAt: number; prices: Map<string, Row> }
interface CatalogFile {
  version: 1;
  sources: Partial<Record<CatalogPriceSource, { fetchedAt: number; prices: Record<string, Row> }>>;
  missCooldown?: Record<string, number>;
}
interface SourceDef { id: CatalogPriceSource; url: string; parse(raw: unknown): Map<string, Row> }

export const PRICE_CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
export const PRICE_CATALOG_MISS_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const FAILURE_BACKOFF_MS = 60_000;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_FEED_BYTES = 32 * 1024 * 1024;
const MAX_ROWS = 20_000;
const FILENAME = "price-catalog-cache.json";

/** Original vendors only: a reseller's listing is not the model's own price. */
const MODELS_DEV_VENDORS = ["anthropic", "openai", "google", "deepseek", "moonshotai", "minimax", "zai", "xai", "mistral", "xiaomi", "stepfun", "alibaba"];

const KNOWN_CHANNEL_PREFIX = /^cn:/i;
const normalizeVendor = (value: string): string => value.toLowerCase().replaceAll("-", "");

/** Same-model key: only known channel prefixes (`cn:`), case, dot-vs-hyphen and a `[...]` suffix are normalized. */
export function priceCatalogKey(modelId: string): string {
  const stripped = modelId.trim().replace(KNOWN_CHANNEL_PREFIX, "").replace(/\[[^\]]*\]$/, "");
  const slash = stripped.indexOf("/");
  if (slash > 0 && slash < stripped.length - 1) {
    const vendor = stripped.slice(0, slash);
    const tail = stripped.slice(slash + 1);
    if (!tail.includes("/")) return `${vendor.toLowerCase()}/${tail.toLowerCase().replaceAll(".", "-")}`;
  }
  return stripped.toLowerCase().replaceAll(".", "-");
}

function splitVendorKey(key: string): { vendor?: string; bare: string } {
  const slash = key.indexOf("/");
  if (slash <= 0 || slash === key.length - 1) return { bare: key };
  const tail = key.slice(slash + 1);
  if (tail.includes("/")) return { bare: key };
  return { vendor: key.slice(0, slash), bare: tail };
}

const record = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const rate = (v: unknown): number | undefined => {
  const n = typeof v === "string" && v.trim() ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
};

/** A key claimed by two rows with different prices answers nothing (the `addCandidate` rule of #8674). */
function addRow(out: Map<string, Row | null>, key: string, row: Row): void {
  if (!key) return;
  const existing = out.get(key);
  if (existing === undefined) out.set(key, row);
  else if (existing !== null && JSON.stringify(existing.cost4) !== JSON.stringify(row.cost4)) out.set(key, null);
}
function settle(out: Map<string, Row | null>): Map<string, Row> {
  const kept = new Map<string, Row>();
  for (const [key, row] of out) if (row && kept.size < MAX_ROWS) kept.set(key, row);
  return kept;
}
function priced(input?: number, output?: number, cacheRead?: number, cacheWrite?: number): Cost4 | undefined {
  if (input === undefined || output === undefined || (input === 0 && output === 0)) return undefined;
  const cost4 = { input, output, cacheRead: cacheRead ?? 0, cacheWrite: cacheWrite ?? 0 };
  return validCost4(cost4) ? cost4 : undefined;
}

const SOURCES: readonly SourceDef[] = [
  {
    id: "models-dev",
    url: "https://models.dev/api.json",
    parse(raw) {
      const out = new Map<string, Row | null>();
      const root = record(raw);
      for (const vendor of MODELS_DEV_VENDORS) {
        for (const [id, value] of Object.entries(record(record(root?.[vendor])?.models) ?? {})) {
          const cost = record(record(value)?.cost);
          const cost4 = priced(rate(cost?.input), rate(cost?.output), rate(cost?.cache_read), rate(cost?.cache_write));
          if (cost4 && id.length <= 256) {
            const { bare } = splitVendorKey(priceCatalogKey(id));
            addRow(out, bare, { cost4, vendor, vendorModelId: id });
          }
        }
      }
      return settle(out);
    },
  },
  {
    id: "openrouter",
    url: "https://openrouter.ai/api/v1/models",
    parse(raw) {
      const out = new Map<string, Row | null>();
      const data = record(raw)?.data;
      const perMillion = (v: unknown) => { const n = rate(v); return n === undefined ? undefined : n * 1_000_000; };
      for (const value of Array.isArray(data) ? data : []) {
        const row = record(value);
        const id = row?.id;
        if (typeof id !== "string" || id.length > 256 || id.includes(":") || id.startsWith("openrouter/") || !id.includes("/")) continue;
        const p = record(row?.pricing);
        const cost4 = priced(perMillion(p?.prompt), perMillion(p?.completion), perMillion(p?.input_cache_read), perMillion(p?.input_cache_write));
        const parsed = splitVendorKey(priceCatalogKey(id));
        if (cost4 && parsed.vendor) addRow(out, parsed.bare, { cost4, vendor: id.slice(0, id.indexOf("/")), vendorModelId: id });
      }
      return settle(out);
    },
  },
];

/** A running fetch; a partial one keeps its parsed feed so a joining partial caller can merge its keys. */
interface Flight { full: boolean; promise: Promise<CatalogSourceStatus>; parsed?: ReadonlyMap<string, Row> }
interface State {
  snapshots: Map<CatalogPriceSource, Snapshot>;
  inFlight: Map<CatalogPriceSource, Flight>;
  retryAfter: Map<CatalogPriceSource, number>;
  lastMissFetch: Map<CatalogPriceSource, number>;
  cooldown: Map<string, number>;
  pendingMiss: Set<string>;
  missScheduled: boolean;
}
const states = new Map<string, State>();
let autoEnabled = false;
let testFetch: typeof fetch | null = null;

/** A cached epoch that `Date` can represent; a finite but out-of-range one would throw in `toISOString()`. */
function validEpochMs(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(new Date(value).getTime());
}

function readLegacyCatalogFile(dir: string): Record<string, unknown> | null {
  try {
    return record(JSON.parse(readFileSync(join(dir, FILENAME), "utf8"))) ?? null;
  } catch {
    return null;
  }
}

function loadFile(dir: string, s: State): void {
  try {
    const file = readCacheStoreNamespace<Record<string, unknown>>({
      store: "price-catalog",
      configDir: dir,
      includeExpired: true,
      readLegacy: () => readLegacyCatalogFile(dir),
      fromEntries: entries => {
        const sources: Record<string, unknown> = Object.create(null);
        let missCooldown: Record<string, unknown> | undefined;
        for (const entry of entries) {
          if (entry.docKey.startsWith("source:")) {
            const sourceId = entry.docKey.slice("source:".length);
            const raw = record(entry.value);
            if (raw) sources[sourceId] = { fetchedAt: raw.fetchedAt, prices: raw.prices };
          } else if (entry.docKey === "miss-cooldown") {
            const raw = record(entry.value);
            const cooldown = record(raw?.missCooldown);
            if (cooldown) missCooldown = cooldown;
          }
        }
        return { version: 1, sources, ...(missCooldown ? { missCooldown } : {}) };
      },
    });
    if (file?.version !== 1) return;
    for (const def of SOURCES) {
      const src = record(record(file.sources)?.[def.id]);
      if (!src || !validEpochMs(src.fetchedAt)) continue;
      const prices = new Map<string, Row>();
      for (const [key, v] of Object.entries(record(src.prices) ?? {})) {
        const r = record(v);
        const c = r?.cost4 as Cost4 | undefined;
        if (prices.size >= MAX_ROWS || !r || typeof r.vendor !== "string" || typeof r.vendorModelId !== "string" || !validCost4(c)) continue;
        prices.set(key, {
          cost4: { input: c.input, output: c.output, cacheRead: c.cacheRead, cacheWrite: c.cacheWrite },
          vendor: r.vendor,
          vendorModelId: r.vendorModelId,
          ...(validEpochMs(r.fetchedAt) ? { fetchedAt: r.fetchedAt } : {}),
        });
      }
      s.snapshots.set(def.id, { fetchedAt: src.fetchedAt, prices });
    }
    for (const [key, until] of Object.entries(record(file.missCooldown) ?? {})) {
      if (typeof until === "number" && until > Date.now()) s.cooldown.set(key, until);
    }
  } catch { /* Missing or corrupt cache: no catalog, today's behavior. */ }
}

function stateFor(dir: string): State {
  let s = states.get(dir);
  if (!s) {
    s = { snapshots: new Map(), inFlight: new Map(), retryAfter: new Map(), lastMissFetch: new Map(), cooldown: new Map(), pendingMiss: new Set(), missScheduled: false };
    states.set(dir, s);
    loadFile(dir, s);
  }
  return s;
}

function persist(dir: string, s: State): void {
  const file: CatalogFile = { version: 1, sources: {} };
  const batchPut: OcxCacheBatchWriteItem[] = [];
  for (const [id, snap] of s.snapshots) {
    const prices = Object.fromEntries(snap.prices);
    file.sources[id] = { fetchedAt: snap.fetchedAt, prices };
    batchPut.push({
      docKey: `source:${id}`,
      value: { version: 1, fetchedAt: snap.fetchedAt, prices },
      expiresAtMs: snap.fetchedAt + PRICE_CATALOG_TTL_MS,
      updatedAtMs: snap.fetchedAt,
    });
  }
  const now = Date.now();
  const live = [...s.cooldown].filter(([, until]) => until > now).slice(-500);
  const deleteKeys: string[] = [];
  if (live.length) {
    const missCooldown = Object.fromEntries(live);
    file.missCooldown = missCooldown;
    batchPut.push({
      docKey: "miss-cooldown",
      value: { version: 1, missCooldown },
      expiresAtMs: Math.max(...live.map(([, until]) => until)),
      updatedAtMs: now,
    });
  } else {
    deleteKeys.push("miss-cooldown");
  }
  writeCacheStoreBatch({
    store: "price-catalog",
    configDir: dir,
    put: batchPut,
    deleteKeys,
    writeLegacy: () => {
      try { atomicWriteFile(join(dir, FILENAME), JSON.stringify(file) + "\n"); } catch { /* Memory still serves lookups. */ }
    },
  });
}

/** Synchronous lookup: the first source in registry order that holds the key and matches any claimed vendor. */
export function lookupCatalogPrice(modelId: string, dir = getConfigDir()): CatalogPrice | null {
  const key = priceCatalogKey(modelId);
  if (!key) return null;
  const { vendor: claimedVendor, bare } = splitVendorKey(key);
  if (!bare) return null;
  const s = stateFor(dir);
  for (const def of SOURCES) {
    const snap = s.snapshots.get(def.id);
    const row = snap?.prices.get(bare);
    if (snap && row && (!claimedVendor || normalizeVendor(row.vendor) === normalizeVendor(claimedVendor))) {
      return { source: def.id, cost4: row.cost4, vendor: row.vendor, vendorModelId: row.vendorModelId, fetchedAt: row.fetchedAt ?? snap.fetchedAt, url: def.url };
    }
  }
  return null;
}

/** Lookup for the resolver: on a miss, queue a background fetch for this key. Never blocks. */
export function resolveCatalogPrice(modelId: string): CatalogPrice | null {
  const found = lookupCatalogPrice(modelId);
  if (!found) notePriceCatalogMiss(modelId);
  return found;
}

function autoAllowed(): boolean {
  return (testFetch !== null || process.env["NODE_ENV"] !== "test") && !isPassiveRead();
}

export function priceCatalogMissRetryAt(modelId: string): number {
  const now = Date.now();
  const key = priceCatalogKey(modelId);
  if (!key || !autoEnabled || !autoAllowed()) return now + FAILURE_BACKOFF_MS;
  const s = stateFor(getConfigDir());
  const nextSourceRetry = Math.min(...SOURCES.map(def => {
    const snapshot = s.snapshots.get(def.id);
    const expiresAt = snapshot ? snapshot.fetchedAt + PRICE_CATALOG_TTL_MS : 0;
    const lastMissFetch = s.lastMissFetch.get(def.id);
    const sourceCooldown = lastMissFetch === undefined ? 0 : Math.min(expiresAt, lastMissFetch + PRICE_CATALOG_MISS_COOLDOWN_MS);
    return Math.max(s.retryAfter.get(def.id) ?? 0, sourceCooldown);
  }));
  const retryAt = Math.max(s.cooldown.get(key) ?? 0, nextSourceRetry);
  return retryAt > now ? retryAt : now + 1_000;
}

/** Record a key no tier could price and schedule one coalesced background refresh. */
export function notePriceCatalogMiss(modelId: string): void {
  if (!autoEnabled || !autoAllowed()) return;
  const key = priceCatalogKey(modelId);
  const dir = getConfigDir();
  const s = stateFor(dir);
  if (!key || s.pendingMiss.has(key) || (s.cooldown.get(key) ?? 0) > Date.now()) return;
  s.pendingMiss.add(key);
  if (s.missScheduled) return;
  s.missScheduled = true;
  setTimeout(() => { trackBackgroundWork("price-catalog-miss", flushMisses(dir, s).catch(() => undefined)); }, 0);
}

async function flushMisses(dir: string, s: State): Promise<void> {
  const keys = new Set(s.pendingMiss);
  s.pendingMiss.clear();
  s.missScheduled = false;
  const now = Date.now();
  let fetched = false;
  let failed = false;
  for (const def of SOURCES) {
    const snap = s.snapshots.get(def.id);
    const due = !snap || now - snap.fetchedAt >= PRICE_CATALOG_TTL_MS;
    if (!due && now - (s.lastMissFetch.get(def.id) ?? 0) < PRICE_CATALOG_MISS_COOLDOWN_MS) continue;
    const status = await refreshSource(dir, s, def, due ? { full: true } : { full: false, keys });
    if (status.ok) {
      fetched = true;
      if (!due) s.lastMissFetch.set(def.id, Date.now());
    } else failed = true;
  }
  if (!fetched) return;
  // A source that failed never answered for these keys: leave them to its short failure backoff.
  if (!failed) {
    const until = Date.now() + PRICE_CATALOG_MISS_COOLDOWN_MS;
    for (const key of keys) if (!lookupCatalogPrice(key, dir)) s.cooldown.set(key, until);
  }
  persist(dir, s);
}

async function fetchFeed(def: SourceDef): Promise<Map<string, Row>> {
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const response = await (testFetch ?? fetch)(def.url, {
    headers: { accept: "application/json", "user-agent": "opencodex-price-catalog" },
    redirect: "error",
    signal,
  });
  if (!response.ok) throw new Error(`http_${response.status}`);
  const body = await readBoundedResponseBytes(response, { maxBytes: MAX_FEED_BYTES, signal });
  if (body.oversized) throw new Error("too_large");
  const parsed = def.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes)));
  if (parsed.size === 0) throw new Error("empty");
  return parsed;
}

function statusOf(s: State, def: SourceDef): CatalogSourceStatus {
  const snap = s.snapshots.get(def.id);
  return snap ? { ok: true, fetchedAt: new Date(snap.fetchedAt).toISOString(), count: snap.prices.size } : { ok: true, count: 0 };
}

type Mode = { full: true; force?: boolean } | { full: false; keys: ReadonlySet<string> };

/** Merge only `keys` from a fetched feed into the source's snapshot; true when a row was added. */
function mergeKeys(s: State, def: SourceDef, parsed: ReadonlyMap<string, Row>, keys: ReadonlySet<string>, at: number): boolean {
  const before = s.snapshots.get(def.id);
  const next = new Map(before?.prices ?? []);
  const additions = new Map<string, Row>();
  for (const key of keys) {
    const { vendor: claimedVendor, bare } = splitVendorKey(key);
    const row = parsed.get(bare);
    if (row && (!claimedVendor || normalizeVendor(row.vendor) === normalizeVendor(claimedVendor)) && !next.has(bare) && !additions.has(bare)) {
      additions.set(bare, { ...row, fetchedAt: at });
    }
  }
  if (!additions.size) return false;
  // Evict oldest unrequested entries so merged rows stay within MAX_ROWS and survive loadFile().
  const overflow = Math.max(0, next.size + additions.size - MAX_ROWS);
  if (overflow > 0) {
    let evicted = 0;
    for (const existingKey of next.keys()) {
      if (evicted >= overflow) break;
      next.delete(existingKey);
      evicted++;
    }
  }
  for (const [bare, row] of additions) {
    if (next.size >= MAX_ROWS) break;
    next.set(bare, row);
  }
  // No snapshot yet: fetchedAt 0 keeps the source due for its full daily refresh.
  s.snapshots.set(def.id, { fetchedAt: before?.fetchedAt ?? 0, prices: next });
  bumpPriceCatalogVersion();
  return true;
}

async function refreshSource(dir: string, s: State, def: SourceDef, mode: Mode): Promise<CatalogSourceStatus> {
  while (true) {
    const flight = s.inFlight.get(def.id);
    if (!flight) break;
    const joined = await flight.promise;
    if (flight.full) return joined;
    if (!mode.full) {
      // The flight merged only its own keys; merge this caller's from the same feed.
      if (flight.parsed && mergeKeys(s, def, flight.parsed, mode.keys, Date.now())) persist(dir, s);
      return flight.parsed ? statusOf(s, def) : joined;
    }
  }
  const now = Date.now();
  const snap = s.snapshots.get(def.id);
  const forced = mode.full && mode.force === true;
  if (!forced && now < (s.retryAfter.get(def.id) ?? 0)) return { ok: false, error: "backoff" };
  if (mode.full && !forced && snap && now - snap.fetchedAt < PRICE_CATALOG_TTL_MS) return statusOf(s, def);
  const entry: Flight = { full: mode.full, promise: undefined as unknown as Promise<CatalogSourceStatus> };
  const promise = (async (): Promise<CatalogSourceStatus> => {
    try {
      const parsed = await fetchFeed(def);
      const at = Date.now();
      if (mode.full) {
        s.snapshots.set(def.id, { fetchedAt: at, prices: parsed });
        bumpPriceCatalogVersion();
      } else {
        entry.parsed = parsed;
        mergeKeys(s, def, parsed, mode.keys, at);
      }
      persist(dir, s);
      s.retryAfter.delete(def.id);
      return statusOf(s, def);
    } catch (error) {
      s.retryAfter.set(def.id, Date.now() + FAILURE_BACKOFF_MS);
      const message = error instanceof Error ? error.message : "";
      const code = /^(http_\d+|too_large|empty)$/.test(message) ? message : error instanceof SyntaxError ? "bad_json" : "fetch_failed";
      return { ok: false, error: code };
    }
  })();
  entry.promise = promise;
  s.inFlight.set(def.id, entry);
  try { return await promise; } finally { if (s.inFlight.get(def.id)?.promise === promise) s.inFlight.delete(def.id); }
}

/**
 * Daily refresh of every source: skip a fresh one unless `force`, coalesce concurrent callers,
 * keep the previous snapshot when a fetch fails. `force` also clears miss cooldowns.
 */
export async function refreshPriceCatalogs(options: { force?: boolean; configDir?: string } = {}): Promise<Record<CatalogPriceSource, CatalogSourceStatus>> {
  const dir = options.configDir ?? getConfigDir();
  const s = stateFor(dir);
  if (options.force) {
    s.cooldown.clear();
    s.lastMissFetch.clear();
  }
  const out = {} as Record<CatalogPriceSource, CatalogSourceStatus>;
  await Promise.all(SOURCES.map(async def => { out[def.id] = await refreshSource(dir, s, def, { full: true, force: options.force }); }));
  if (options.force) persist(dir, s);
  return out;
}

/** Called from GET /api/models and GET /api/usage: arms miss-driven fetching and refreshes a stale source. */
export function triggerPriceCatalogRefresh(): void {
  if (!autoAllowed()) return;
  autoEnabled = true;
  trackBackgroundWork("price-catalog-refresh", refreshPriceCatalogs().catch(() => undefined));
}

export function setPriceCatalogFetchForTests(impl: typeof fetch | null): void {
  testFetch = impl;
  autoEnabled = impl !== null;
}

export function resetPriceCatalogForTests(): void {
  states.clear();
  testFetch = null;
  autoEnabled = false;
}
