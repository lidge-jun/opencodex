import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "../../config/atomic-write";
import { getConfigDir } from "../../config/paths";
import { assertNotRealHomeUnderTest } from "../../lib/test-home-guard";
import { getCacheStorePhase, readCacheStoreJson, writeCacheStoreJson } from "../../state/db/dao/cache-phase";
import { isEligibleConfiguredNativeOpenAiModel, setDiscoveredNativeOpenAiModels } from "./native-models";

export const DISCOVERED_NATIVE_MAX_ROWS = 32;
/**
 * A real row carries its full base instructions twice (`base_instructions` and the
 * `model_messages` template): GPT-6.1 Sol's live row was 87,183 bytes on 2026-09-30, so a
 * 64 KiB bound silently rejected exactly the model this store exists to discover.
 */
export const DISCOVERED_NATIVE_MAX_ROW_BYTES = 256 * 1024;
export const DISCOVERED_NATIVE_MAX_FILE_BYTES = DISCOVERED_NATIVE_MAX_ROWS * (DISCOVERED_NATIVE_MAX_ROW_BYTES + 1024);
export const DISCOVERED_NATIVE_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
/**
 * An unchanged row renews its last-seen time on disk at most this often. The entitlement path
 * records on every successful roster fetch, including request-time ones, so writing each renewal
 * would put a synchronous file replace (and on Windows an ACL pass) on ordinary traffic.
 */
export const DISCOVERED_NATIVE_RENEW_INTERVAL_MS = 60 * 60 * 1000;
const FILE_NAME = "discovered-native-models.json";
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

interface DiscoveredNativeModel {
  slug: string;
  row: Record<string, unknown>;
  firstSeenAt: number;
  lastSeenAt: number;
  clientVersion: string;
}

let loadedPath: string | undefined;
let models: DiscoveredNativeModel[] = [];
let fingerprint = "[]";
let generation = 0;

function containsLoneSurrogate(value: unknown): boolean {
  if (typeof value === "string") return LONE_SURROGATE.test(value);
  if (Array.isArray(value)) return value.some(containsLoneSurrogate);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, child]) => LONE_SURROGATE.test(key) || containsLoneSurrogate(child));
}

/** Validate untrusted roster rows without filesystem effects; keep upstream capability metadata. */
export function validateDiscoveredNativeRows(rows: unknown): Record<string, unknown>[] {
  if (!Array.isArray(rows)) return [];
  const accepted = new Map<string, Record<string, unknown>>();
  for (const candidate of rows) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const row = candidate as Record<string, unknown>;
    if (typeof row.slug !== "string" || row.slug.length > 128
      || !isEligibleConfiguredNativeOpenAiModel(row.slug)
      || row.supported_in_api !== true || row.visibility === "hide"
      || typeof row.display_name !== "string" || !row.display_name.trim()
      || !Array.isArray(row.supported_reasoning_levels)
      || row.supported_reasoning_levels.length > 16
      || !row.supported_reasoning_levels.every(level => level && typeof level === "object"
        && !Array.isArray(level) && typeof level.effort === "string" && level.effort.length > 0
        && level.effort.length <= 32 && typeof level.description === "string")) continue;
    if ([row.context_window, row.max_context_window].some(value => value !== undefined && value !== null
      && (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0))) continue;
    try {
      const serialized = JSON.stringify(row);
      if (Buffer.byteLength(serialized, "utf8") > DISCOVERED_NATIVE_MAX_ROW_BYTES) continue;
      const cloned = JSON.parse(serialized) as Record<string, unknown>;
      if (containsLoneSurrogate(cloned)) continue;
      if (accepted.size >= DISCOVERED_NATIVE_MAX_ROWS && !accepted.has(row.slug)) continue;
      accepted.set(row.slug, cloned);
    } catch { /* Cyclic/non-JSON rows cannot be persisted or sent to Codex. */ }
  }
  return [...accepted.values()];
}

function boundedModels(entries: DiscoveredNativeModel[], now: number): DiscoveredNativeModel[] {
  return entries.filter(entry => entry.lastSeenAt >= now - DISCOVERED_NATIVE_RETENTION_MS)
    .sort((a, b) => b.lastSeenAt - a.lastSeenAt || a.slug.localeCompare(b.slug))
    .slice(0, DISCOVERED_NATIVE_MAX_ROWS);
}

function readLegacyDiscoveredFile(path: string): { version?: unknown; models?: unknown } | null {
  try {
    if (statSync(path).size > DISCOVERED_NATIVE_MAX_FILE_BYTES) return null;
    const bytes = readFileSync(path, "utf8");
    if (Buffer.byteLength(bytes, "utf8") > DISCOVERED_NATIVE_MAX_FILE_BYTES) return null;
    return JSON.parse(bytes) as { version?: unknown; models?: unknown };
  } catch {
    return null;
  }
}

function readModels(dir: string, path: string, now: number): DiscoveredNativeModel[] {
  return readModelsWithCount(dir, path, now).models;
}

/** `storedCount` is the raw entry count, so a caller can tell pruning from an unchanged store. */
function readModelsWithCount(dir: string, path: string, now: number): { models: DiscoveredNativeModel[]; storedCount: number } {
  const empty = { models: [], storedCount: 0 };
  try {
    const data = readCacheStoreJson<{ version?: unknown; models?: unknown }>({
      store: "codex-discovered-models",
      docKey: "discovered-natives",
      configDir: dir,
      includeExpired: true,
      readLegacy: () => readLegacyDiscoveredFile(path),
    });
    if (!data || data.version !== 1 || !Array.isArray(data.models) || data.models.length > DISCOVERED_NATIVE_MAX_ROWS) return empty;
    const valid = new Map<string, DiscoveredNativeModel>();
    for (const entry of data.models) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const row = validateDiscoveredNativeRows([entry.row])[0];
      if (!row || entry.slug !== row.slug
        || !Number.isSafeInteger(entry.firstSeenAt) || entry.firstSeenAt < 0
        || !Number.isSafeInteger(entry.lastSeenAt) || entry.lastSeenAt < entry.firstSeenAt
        || entry.lastSeenAt > now
        || typeof entry.clientVersion !== "string" || entry.clientVersion.length > 64) continue;
      valid.set(entry.slug, { slug: entry.slug, row, firstSeenAt: entry.firstSeenAt,
        lastSeenAt: entry.lastSeenAt, clientVersion: entry.clientVersion });
    }
    return { models: boundedModels([...valid.values()], now), storedCount: data.models.length };
  } catch { return empty; }
}

function publish(entries: DiscoveredNativeModel[]): void {
  models = entries;
  // Seen-at timestamps extend retention but do not invalidate an otherwise identical catalog.
  const next = JSON.stringify(entries.map(({ slug, row }) => ({ slug, row })).sort((a, b) => a.slug.localeCompare(b.slug)));
  if (next === fingerprint) return;
  fingerprint = next;
  generation += 1;
  setDiscoveredNativeOpenAiModels(entries.map(entry => entry.row));
}

/** Load on config activation; switching OpenCodex homes never carries the previous home's rows. */
export function loadDiscoveredNativeModels(now = Date.now()): void {
  const dir = getConfigDir();
  const path = join(dir, FILE_NAME);
  loadedPath = path;
  publish(readModels(dir, path, now));
}

/** Monotonic process-local catalog evidence generation, independent of account identity. */
export function discoveredNativeModelsGeneration(): number {
  return generation;
}

/** A confirmed nonempty roster owns discovery. Optional persistence must never fail entitlement. */
export function recordDiscoveredNativeModels(rows: unknown, clientVersion: string, now = Date.now()): void {
  try {
    if (!Number.isSafeInteger(now) || now < 0 || clientVersion.length > 64) return;
    const dir = getConfigDir();
    const path = join(dir, FILE_NAME);
    // Re-read the store rather than trusting this process's snapshot: another OpenCodex process
    // sharing the home may have recorded a model since, and merging onto a stale copy would drop
    // it at the replace below. The write is atomic, not locked, so only a same-instant race remains.
    const { models: onDisk, storedCount } = readModelsWithCount(dir, path, now);
    const merged = new Map(loadedPath === path ? models.map(entry => [entry.slug, entry]) : []);
    for (const entry of onDisk) {
      const known = merged.get(entry.slug);
      if (!known || entry.lastSeenAt >= known.lastSeenAt) merged.set(entry.slug, entry);
    }
    loadedPath = path;
    for (const row of validateDiscoveredNativeRows(rows)) {
      const slug = row.slug as string;
      const previous = merged.get(slug);
      if (previous && previous.lastSeenAt > now) continue;
      if (previous && JSON.stringify(previous.row) === JSON.stringify(row)
        && now - previous.lastSeenAt < DISCOVERED_NATIVE_RENEW_INTERVAL_MS) continue;
      merged.set(slug, { slug, row, firstSeenAt: previous?.firstSeenAt ?? now, lastSeenAt: now, clientVersion });
    }
    const next = boundedModels([...merged.values()], now);
    const payload = { version: 1, models: next };
    const serialized = JSON.stringify(payload);
    if (Buffer.byteLength(serialized, "utf8") > DISCOVERED_NATIVE_MAX_FILE_BYTES) return;
    publish(next);
    // Nothing new to say: skip the write (and, for empty rosters, never create the file).
    if (storedCount === onDisk.length && serialized === JSON.stringify({ version: 1, models: onDisk })) return;
    const phase = getCacheStorePhase("codex-discovered-models", dir);
    const hasPersistedStore = phase === "sqlite_only" ? storedCount > 0 : storedCount > 0 || existsSync(path);
    if (next.length === 0 && !hasPersistedStore) return;
    assertNotRealHomeUnderTest(dir);
    const maxSeenAt = next.reduce((max, entry) => Math.max(max, entry.lastSeenAt), 0);
    writeCacheStoreJson({
      store: "codex-discovered-models",
      docKey: "discovered-natives",
      configDir: dir,
      value: payload,
      expiresAtMs: maxSeenAt > 0 ? maxSeenAt + DISCOVERED_NATIVE_RETENTION_MS : null,
      updatedAtMs: maxSeenAt > 0 ? maxSeenAt : now,
      writeLegacy: () => {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        atomicWriteFile(path, serialized + "\n");
      },
    });
  } catch { /* Discovery is optional; current in-memory metadata survives a disk write failure. */ }
}

export function resetDiscoveredNativeModelsForTests(): void {
  loadedPath = undefined;
  models = [];
  fingerprint = "[]";
  generation += 1;
  setDiscoveredNativeOpenAiModels([]);
}
