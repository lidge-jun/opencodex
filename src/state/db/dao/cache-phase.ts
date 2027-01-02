import { existsSync } from "node:fs";
import { assertNotRealHomeUnderTest } from "../../../lib/test-home-guard";
import type { OcxDbHandle, OcxStorePhase } from "../connection";
import { ocxDbPathForHome, openOcxDb } from "../open";
import {
  assertNoSecretCachePayload,
  canonicalCacheJson,
  createOcxCacheDao,
  putCacheDocBatch,
  type OcxCacheDao,
  type OcxCacheEntry,
  type OcxCacheStoreId,
} from "./cache";

export type OcxCachePhase = OcxStorePhase | "db";

export type OcxCachePhaseResolver = (
  store: OcxCacheStoreId,
  configDir: string,
) => OcxCachePhase | undefined;

export interface OcxCacheShadowDiagnostic {
  readonly store: OcxCacheStoreId;
  readonly docKey?: string;
  readonly configDir: string;
  readonly operation: "read" | "write";
  readonly phase: OcxStorePhase;
  readonly ok: boolean;
  readonly error?: string;
}

export type OcxCacheDiagnosticHook = (event: OcxCacheShadowDiagnostic) => void;

export interface OcxCacheReadAdapterOptions<T> {
  readonly store: OcxCacheStoreId;
  readonly docKey: string;
  readonly configDir: string;
  readonly includeExpired?: boolean;
  readonly nowUnixMs?: number;
  readonly readLegacy: () => T | null;
}

export interface OcxCacheNamespaceReadAdapterOptions<T> {
  readonly store: OcxCacheStoreId;
  readonly configDir: string;
  readonly includeExpired?: boolean;
  readonly nowUnixMs?: number;
  readonly readLegacy: () => T | null;
  readonly fromEntries: (entries: readonly OcxCacheEntry<unknown>[]) => T | null;
}

export interface OcxCacheWriteAdapterOptions {
  readonly store: OcxCacheStoreId;
  readonly docKey: string;
  readonly configDir: string;
  readonly value: unknown;
  readonly etag?: string | null;
  readonly expiresAtMs?: number | null;
  readonly updatedAtMs?: number;
  readonly strictWrite?: boolean;
  readonly writeLegacy: () => void;
}

export interface OcxCacheBatchWriteItem {
  readonly docKey: string;
  readonly value: unknown;
  readonly etag?: string | null;
  readonly expiresAtMs?: number | null;
  readonly updatedAtMs?: number;
}

export interface OcxCacheBatchWriteAdapterOptions {
  readonly store: OcxCacheStoreId;
  readonly configDir: string;
  readonly put: readonly OcxCacheBatchWriteItem[];
  readonly deleteKeys?: readonly string[];
  readonly strictWrite?: boolean;
  readonly writeLegacy: () => void;
}

const globalPhases = new Map<OcxCacheStoreId, OcxStorePhase>();
const dirPhases = new Map<string, Map<OcxCacheStoreId, OcxStorePhase>>();
let phaseResolver: OcxCachePhaseResolver | null = null;
let diagnosticHook: OcxCacheDiagnosticHook | null = null;

export function normalizeCachePhase(phase: OcxCachePhase): OcxStorePhase {
  return phase === "db" ? "sqlite_only" : phase;
}

export function setCacheStorePhase(
  store: OcxCacheStoreId,
  phase: OcxCachePhase,
  configDir?: string,
): void {
  const normalized = normalizeCachePhase(phase);
  if (configDir !== undefined) {
    let scoped = dirPhases.get(configDir);
    if (!scoped) {
      scoped = new Map();
      dirPhases.set(configDir, scoped);
    }
    scoped.set(store, normalized);
    return;
  }
  globalPhases.set(store, normalized);
}

export function getCacheStorePhase(store: OcxCacheStoreId, configDir?: string): OcxStorePhase {
  if (configDir !== undefined) {
    const scoped = dirPhases.get(configDir)?.get(store);
    if (scoped !== undefined) return scoped;
  }
  const globalOverride = globalPhases.get(store);
  if (globalOverride !== undefined) return globalOverride;
  if (phaseResolver && configDir !== undefined) {
    const resolved = phaseResolver(store, configDir);
    if (resolved !== undefined) return normalizeCachePhase(resolved);
  }
  return "legacy";
}

export function setCacheStorePhaseResolver(resolver: OcxCachePhaseResolver | null): void {
  phaseResolver = resolver;
}

export function setCacheStoreDiagnosticHook(hook: OcxCacheDiagnosticHook | null): void {
  diagnosticHook = hook;
}

export function resetCacheStorePhases(configDir?: string): void {
  if (configDir !== undefined) {
    dirPhases.delete(configDir);
    return;
  }
  globalPhases.clear();
  dirPhases.clear();
  phaseResolver = null;
  diagnosticHook = null;
}

function emitDiagnostic(event: OcxCacheShadowDiagnostic): void {
  try {
    diagnosticHook?.(event);
  } catch {
    // Diagnostics never interrupt cache reads or writes.
  }
}

function withReadOnlyDb<T>(
  configDir: string,
  fn: (dao: OcxCacheDao) => T,
): { ok: true; value: T | null } | { ok: false; error: string } {
  const dbPath = ocxDbPathForHome(configDir);
  if (!existsSync(dbPath)) return { ok: true, value: null };
  let handle: OcxDbHandle | null = null;
  try {
    handle = openOcxDb({ path: dbPath, readOnly: true, autoMigrate: false });
    return { ok: true, value: fn(createOcxCacheDao(handle)) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    try {
      handle?.close();
    } catch {
      handle?.closeWithoutCheckpoint();
    }
  }
}

function withWritableDb<T>(
  configDir: string,
  fn: (handle: OcxDbHandle, dao: OcxCacheDao) => T,
): { ok: true; value: T } | { ok: false; error: unknown } {
  let handle: OcxDbHandle | null = null;
  try {
    assertNotRealHomeUnderTest(configDir);
    handle = openOcxDb({ path: ocxDbPathForHome(configDir), engine: "ts" });
    return { ok: true, value: fn(handle, createOcxCacheDao(handle)) };
  } catch (error) {
    return { ok: false, error };
  } finally {
    try {
      handle?.close();
    } catch {
      handle?.closeWithoutCheckpoint();
    }
  }
}

function executePhaseRead<T>(
  store: OcxCacheStoreId,
  configDir: string,
  docKey: string | undefined,
  readLegacy: () => T | null,
  queryDb: (dao: OcxCacheDao) => T | null,
): T | null {
  const phase = getCacheStorePhase(store, configDir);
  if (phase === "legacy") return readLegacy();

  const readDb = (): { ok: true; value: T | null } | { ok: false; error: string } => {
    const result = withReadOnlyDb(configDir, queryDb);
    emitDiagnostic({
      store,
      ...(docKey !== undefined ? { docKey } : {}),
      configDir,
      operation: "read",
      phase,
      ok: result.ok,
      ...(result.ok ? {} : { error: result.error }),
    });
    return result;
  };

  if (phase === "sqlite_only") {
    const dbRes = readDb();
    return dbRes.ok ? dbRes.value : null;
  }
  if (phase === "sqlite_primary") {
    const dbRes = readDb();
    return dbRes.ok && dbRes.value !== null ? dbRes.value : readLegacy();
  }
  const legacyValue = readLegacy();
  const dbRes = readDb();
  return phase === "dual_write" && legacyValue === null && dbRes.ok ? dbRes.value : legacyValue;
}

function executePhaseWrite(
  store: OcxCacheStoreId,
  configDir: string,
  docKey: string | undefined,
  strictWrite: boolean | undefined,
  writeLegacy: () => void,
  mutateDb: (handle: OcxDbHandle, dao: OcxCacheDao) => void,
): void {
  const phase = getCacheStorePhase(store, configDir);
  if (phase === "legacy") {
    writeLegacy();
    return;
  }

  const writeDb = (): { ok: true } | { ok: false; error: unknown } => {
    const result = withWritableDb(configDir, mutateDb);
    emitDiagnostic({
      store,
      ...(docKey !== undefined ? { docKey } : {}),
      configDir,
      operation: "write",
      phase,
      ok: result.ok,
      ...(result.ok ? {} : { error: result.error instanceof Error ? result.error.message : String(result.error) }),
    });
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  };

  if (phase === "sqlite_only") {
    const dbRes = writeDb();
    if (!dbRes.ok && strictWrite) throw dbRes.error;
    return;
  }
  if (phase === "sqlite_primary") {
    const dbRes = writeDb();
    if (!dbRes.ok && strictWrite) throw dbRes.error;
    try {
      writeLegacy();
    } catch {
      // Legacy write is secondary fallback in sqlite_primary.
    }
    return;
  }
  writeLegacy();
  writeDb();
}

export function readCacheStoreJson<T>(options: OcxCacheReadAdapterOptions<T>): T | null {
  return executePhaseRead(options.store, options.configDir, options.docKey, options.readLegacy, dao => {
    const entry = dao.get<T>(options.store, options.docKey, {
      includeExpired: options.includeExpired,
      nowUnixMs: options.nowUnixMs,
    });
    return entry ? entry.value : null;
  });
}

export function readCacheStoreNamespace<T>(options: OcxCacheNamespaceReadAdapterOptions<T>): T | null {
  return executePhaseRead(options.store, options.configDir, undefined, options.readLegacy, dao => {
    const entries = dao.list<unknown>(options.store, {
      includeExpired: options.includeExpired,
      nowUnixMs: options.nowUnixMs,
    });
    return entries.length > 0 ? options.fromEntries(entries) : null;
  });
}

export function writeCacheStoreJson(options: OcxCacheWriteAdapterOptions): void {
  executePhaseWrite(
    options.store,
    options.configDir,
    options.docKey,
    options.strictWrite,
    options.writeLegacy,
    (_handle, dao) => {
      dao.put(options.store, options.docKey, options.value, {
        etag: options.etag,
        expiresAtMs: options.expiresAtMs,
        updatedAtMs: options.updatedAtMs,
      });
    },
  );
}

export function writeCacheStoreBatch(options: OcxCacheBatchWriteAdapterOptions): void {
  executePhaseWrite(
    options.store,
    options.configDir,
    undefined,
    options.strictWrite,
    options.writeLegacy,
    handle => {
      const puts = options.put.map(item => {
        assertNoSecretCachePayload(item.value);
        return {
          docKey: item.docKey,
          contentJson: canonicalCacheJson(item.value),
          etag: item.etag,
          expiresAtMs: item.expiresAtMs,
          updatedAtMs: item.updatedAtMs,
        };
      });
      putCacheDocBatch(handle, options.store, puts, options.deleteKeys);
    },
  );
}
