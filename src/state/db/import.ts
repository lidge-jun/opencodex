import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { readBoundedRegularFileSync } from "../../lib/bounded-file-read";
import { STATE_STORE_FORMATS } from "../formats";
import { withWriteTransaction, type OcxDbEngine, type OcxDbHandle } from "./connection";
import { assertNoSecretCachePayload, canonicalCacheJson } from "./dao/cache";
import { LEGACY_CACHE_IMPORTERS } from "./import-cache-parsers";

const DEFAULT_MAX_FILE_BYTES = 32 * 1024 * 1024;
const CREDENTIAL_STORES = STATE_STORE_FORMATS.filter(entry => entry.kind === "credential");
const CREDENTIAL_STORE_IDS = new Set(CREDENTIAL_STORES.map(entry => entry.id));

function compileWildcardPattern(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*");
  return new RegExp(`^${escaped}$`);
}

const CREDENTIAL_FILE_MATCHERS = CREDENTIAL_STORES.map(entry => ({
  id: entry.id,
  regex: compileWildcardPattern(entry.filename.replaceAll("\\", "/")),
  baseRegex: entry.filename.includes("/") ? null : compileWildcardPattern(entry.filename),
}));

function matchCredentialStorePath(homeDir: string, filePath: string): string | null {
  const rel = relative(homeDir, filePath).replaceAll("\\", "/");
  const base = basename(filePath);
  for (const matcher of CREDENTIAL_FILE_MATCHERS) {
    if (matcher.regex.test(rel)) return matcher.id;
    if (matcher.baseRegex && matcher.baseRegex.test(base)) return matcher.id;
  }
  return null;
}

export type OcxLegacyImportTarget = "cache_doc" | "state_doc";

export interface OcxLegacyImportCacheRow {
  readonly target: "cache_doc";
  readonly namespace: string;
  readonly docKey: string;
  readonly content: unknown;
  readonly etag?: string | null;
  readonly expiresAtMs?: number | null;
  readonly updatedAtMs?: number;
}

export interface OcxLegacyImportStateRow {
  readonly target: "state_doc";
  readonly storeId: string;
  readonly docKey: string;
  readonly schemaVersion: number;
  readonly payload: unknown;
  readonly updatedAtMs?: number;
  readonly updatedByEngine?: OcxDbEngine;
}

export type OcxLegacyImportRow = OcxLegacyImportCacheRow | OcxLegacyImportStateRow;

export interface OcxLegacyImportRejection {
  readonly path: string;
  readonly entryKey?: string;
  readonly reason: string;
}

export interface OcxLegacyReadFile {
  readonly path: string;
  readonly name: string;
  readonly bytes: Buffer;
  readonly text: string;
  readonly sha256: string;
  readonly byteLen: number;
  readonly mtimeMs: number;
}

export interface OcxLegacyParsedFile {
  readonly rows: readonly OcxLegacyImportRow[];
  readonly rejected: readonly OcxLegacyImportRejection[];
}

export interface OcxLegacyStoreImporter {
  readonly store: string;
  readonly target: OcxLegacyImportTarget;
  readonly maxFileBytes?: number;
  resolveFiles(homeDir: string): readonly string[];
  parseFile(file: OcxLegacyReadFile, nowUnixMs: number): OcxLegacyParsedFile;
}

export interface OcxLegacyImportFileReport {
  readonly path: string;
  readonly exists: boolean;
  readonly sha256: string | null;
  readonly byteLen: number;
  readonly rowCount: number;
  readonly rejectedCount: number;
}

export interface OcxLegacyImportPreviewRow {
  readonly target: OcxLegacyImportTarget;
  readonly scope: string;
  readonly docKey: string;
  readonly contentSha256: string;
  readonly expiresAtMs: number | null;
}

export interface OcxLegacyImportReport {
  readonly store: string;
  readonly target: OcxLegacyImportTarget;
  readonly dryRun: boolean;
  readonly rowCount: number;
  readonly insertedCount: number;
  readonly updatedCount: number;
  readonly unchangedCount: number;
  readonly rejectedCount: number;
  readonly sha256: string;
  readonly sourceSha256: string;
  readonly files: readonly OcxLegacyImportFileReport[];
  readonly rejected: readonly OcxLegacyImportRejection[];
  readonly previewRows: readonly OcxLegacyImportPreviewRow[];
}

export interface OcxLegacyImportOptions {
  readonly homeDir: string;
  readonly dryRun?: boolean;
  readonly nowUnixMs?: number;
  readonly engine?: OcxDbEngine;
}

export interface JsonStateDocImporterOptions {
  readonly store: string;
  readonly filename: string;
  readonly schemaVersion?: number;
  readonly entriesField?: string;
  readonly validateEntry?: (entryKey: string, value: unknown) => boolean;
}

export class OcxLegacyImportCredentialStoreError extends Error {
  readonly code = "OCX_LEGACY_IMPORT_CREDENTIAL_FORBIDDEN";
  constructor(readonly store: string) {
    super(`refusing to import credential store into ocx.db: ${store}`);
    this.name = "OcxLegacyImportCredentialStoreError";
  }
}

interface PreparedRow {
  readonly target: OcxLegacyImportTarget;
  readonly scope: string;
  readonly docKey: string;
  readonly contentJson: string;
  readonly contentSha256: string;
  readonly etag: string | null;
  readonly expiresAtMs: number | null;
  readonly schemaVersion: number;
  readonly updatedAtMs: number;
  readonly updatedByEngine: OcxDbEngine;
}

function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readLegacyFileReadOnly(
  filePath: string,
  maxBytes: number,
): { kind: "missing" } | { kind: "error"; reason: string } | { kind: "ok"; file: OcxLegacyReadFile } {
  let entryBefore;
  try {
    entryBefore = lstatSync(filePath, { throwIfNoEntry: false });
  } catch (error) {
    return { kind: "error", reason: error instanceof Error ? error.message : String(error) };
  }
  if (!entryBefore) return { kind: "missing" };
  if (entryBefore.isSymbolicLink()) return { kind: "error", reason: "refusing symbolic link source file" };
  if (!entryBefore.isFile()) return { kind: "error", reason: "source path is not a regular file" };

  try {
    const bytes = readBoundedRegularFileSync(filePath, maxBytes);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return {
      kind: "ok",
      file: {
        path: filePath,
        name: basename(filePath),
        bytes,
        text,
        sha256: sha256Hex(bytes),
        byteLen: bytes.byteLength,
        mtimeMs: Math.max(0, Math.trunc(entryBefore.mtimeMs)),
      },
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return { kind: "missing" };
    if (code === "ELOOP") return { kind: "error", reason: "refusing symbolic link source file" };
    return { kind: "error", reason: error instanceof Error ? error.message : String(error) };
  }
}

function prepareRow(
  target: OcxLegacyImportTarget,
  fileMtimeMs: number,
  row: OcxLegacyImportRow,
  engine: OcxDbEngine,
): PreparedRow {
  if (row.target !== target) throw new Error(`target mismatch: expected ${target}, got ${row.target}`);
  if (typeof row.docKey !== "string" || row.docKey.length === 0) throw new Error("missing docKey");
  const value = row.target === "cache_doc" ? row.content : row.payload;
  assertNoSecretCachePayload(value);
  const contentJson = canonicalCacheJson(value);
  const contentSha256 = sha256Hex(contentJson);
  const updatedAtMs = row.updatedAtMs ?? fileMtimeMs;
  if (!Number.isSafeInteger(updatedAtMs) || updatedAtMs < 0) throw new Error(`invalid updatedAtMs: ${updatedAtMs}`);

  if (row.target === "cache_doc") {
    if (typeof row.namespace !== "string" || row.namespace.length === 0) throw new Error("missing namespace");
    if (CREDENTIAL_STORE_IDS.has(row.namespace)) throw new OcxLegacyImportCredentialStoreError(row.namespace);
    const expiresAtMs = row.expiresAtMs ?? null;
    if (expiresAtMs !== null && (!Number.isSafeInteger(expiresAtMs) || expiresAtMs < 0)) {
      throw new Error(`invalid expiresAtMs: ${expiresAtMs}`);
    }
    return {
      target: "cache_doc",
      scope: row.namespace,
      docKey: row.docKey,
      contentJson,
      contentSha256,
      etag: row.etag ?? null,
      expiresAtMs,
      schemaVersion: 1,
      updatedAtMs,
      updatedByEngine: engine,
    };
  }

  if (typeof row.storeId !== "string" || row.storeId.length === 0) throw new Error("missing storeId");
  if (CREDENTIAL_STORE_IDS.has(row.storeId)) throw new OcxLegacyImportCredentialStoreError(row.storeId);
  if (!Number.isSafeInteger(row.schemaVersion) || row.schemaVersion < 1) {
    throw new Error(`invalid schemaVersion: ${row.schemaVersion}`);
  }
  return {
    target: "state_doc",
    scope: row.storeId,
    docKey: row.docKey,
    contentJson,
    contentSha256,
    etag: null,
    expiresAtMs: null,
    schemaVersion: row.schemaVersion,
    updatedAtMs,
    updatedByEngine: row.updatedByEngine ?? engine,
  };
}

function collectLegacyImportPlan(importer: OcxLegacyStoreImporter, options: OcxLegacyImportOptions) {
  if (CREDENTIAL_STORE_IDS.has(importer.store)) {
    throw new OcxLegacyImportCredentialStoreError(importer.store);
  }
  const nowUnixMs = options.nowUnixMs ?? Date.now();
  const engine = options.engine ?? "ts";
  const maxBytes = importer.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const resolvedPaths = [...new Set(importer.resolveFiles(options.homeDir))].sort();

  const deduped = new Map<string, PreparedRow>();
  const files: OcxLegacyImportFileReport[] = [];
  const rejected: OcxLegacyImportRejection[] = [];
  const sourceDigests: Array<{ path: string; sha256: string | null }> = [];

  for (const filePath of resolvedPaths) {
    const credentialMatch = matchCredentialStorePath(options.homeDir, filePath);
    if (credentialMatch !== null) {
      throw new OcxLegacyImportCredentialStoreError(credentialMatch);
    }
    const read = readLegacyFileReadOnly(filePath, maxBytes);
    if (read.kind === "missing") {
      files.push({ path: filePath, exists: false, sha256: null, byteLen: 0, rowCount: 0, rejectedCount: 0 });
      sourceDigests.push({ path: filePath, sha256: null });
      continue;
    }
    if (read.kind === "error") {
      rejected.push({ path: filePath, reason: read.reason });
      files.push({ path: filePath, exists: true, sha256: null, byteLen: 0, rowCount: 0, rejectedCount: 1 });
      sourceDigests.push({ path: filePath, sha256: null });
      continue;
    }

    sourceDigests.push({ path: filePath, sha256: read.file.sha256 });
    let parsed: OcxLegacyParsedFile;
    try {
      parsed = importer.parseFile(read.file, nowUnixMs);
    } catch (error) {
      rejected.push({ path: filePath, reason: error instanceof Error ? error.message : String(error) });
      files.push({ path: filePath, exists: true, sha256: read.file.sha256, byteLen: read.file.byteLen, rowCount: 0, rejectedCount: 1 });
      continue;
    }

    const fileRejected: OcxLegacyImportRejection[] = [...parsed.rejected];
    let fileRowCount = 0;
    for (const row of parsed.rows) {
      try {
        const prepared = prepareRow(importer.target, read.file.mtimeMs, row, engine);
        deduped.set(`${prepared.target}\0${prepared.scope}\0${prepared.docKey}`, prepared);
        fileRowCount += 1;
      } catch (error) {
        if (error instanceof OcxLegacyImportCredentialStoreError) throw error;
        fileRejected.push({
          path: filePath,
          entryKey: `${importer.store}:${row.docKey}`,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    rejected.push(...fileRejected);
    files.push({
      path: filePath,
      exists: true,
      sha256: read.file.sha256,
      byteLen: read.file.byteLen,
      rowCount: fileRowCount,
      rejectedCount: fileRejected.length,
    });
  }

  const prepared = [...deduped.values()].sort((a, b) =>
    a.scope.localeCompare(b.scope) || a.docKey.localeCompare(b.docKey),
  );
  const sha256 = sha256Hex(
    canonicalCacheJson(
      prepared.map(row => ({
        target: row.target,
        scope: row.scope,
        docKey: row.docKey,
        contentSha256: row.contentSha256,
        etag: row.etag,
        expiresAtMs: row.expiresAtMs,
        schemaVersion: row.schemaVersion,
      })),
    ),
  );
  return { prepared, files, rejected, sha256, sourceSha256: sha256Hex(canonicalCacheJson(sourceDigests)) };
}

function buildImportReport(
  importer: OcxLegacyStoreImporter,
  plan: ReturnType<typeof collectLegacyImportPlan>,
  counts: { dryRun: boolean; insertedCount: number; updatedCount: number; unchangedCount: number },
): OcxLegacyImportReport {
  return {
    store: importer.store,
    target: importer.target,
    dryRun: counts.dryRun,
    rowCount: plan.prepared.length,
    insertedCount: counts.insertedCount,
    updatedCount: counts.updatedCount,
    unchangedCount: counts.unchangedCount,
    rejectedCount: plan.rejected.length,
    sha256: plan.sha256,
    sourceSha256: plan.sourceSha256,
    files: plan.files,
    rejected: plan.rejected,
    previewRows: plan.prepared.map(row => ({
      target: row.target,
      scope: row.scope,
      docKey: row.docKey,
      contentSha256: row.contentSha256,
      expiresAtMs: row.expiresAtMs,
    })),
  };
}

export function previewLegacyStoreImport(
  importer: OcxLegacyStoreImporter,
  options: Omit<OcxLegacyImportOptions, "dryRun">,
): OcxLegacyImportReport {
  const plan = collectLegacyImportPlan(importer, { ...options, dryRun: true });
  return buildImportReport(importer, plan, { dryRun: true, insertedCount: 0, updatedCount: 0, unchangedCount: 0 });
}

export function importLegacyStore(
  handle: OcxDbHandle,
  importer: OcxLegacyStoreImporter,
  options: OcxLegacyImportOptions,
): OcxLegacyImportReport {
  if (options.dryRun) return previewLegacyStoreImport(importer, options);
  const plan = collectLegacyImportPlan(importer, options);
  let insertedCount = 0;
  let updatedCount = 0;
  let unchangedCount = 0;

  if (plan.prepared.length > 0) {
    withWriteTransaction(handle, db => {
      const selectCache = db.query<
        { content_json: string; etag: string | null; expires_at_ms: number | null },
        [string, string]
      >("SELECT content_json, etag, expires_at_ms FROM cache_doc WHERE namespace = ?1 AND doc_key = ?2");
      const upsertCache = db.query(
        `INSERT INTO cache_doc (namespace, doc_key, content_json, etag, expires_at_ms, updated_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(namespace, doc_key) DO UPDATE SET
           content_json = excluded.content_json,
           etag = excluded.etag,
           expires_at_ms = excluded.expires_at_ms,
           updated_at_ms = excluded.updated_at_ms
         WHERE cache_doc.content_json IS NOT excluded.content_json
            OR cache_doc.etag IS NOT excluded.etag
            OR cache_doc.expires_at_ms IS NOT excluded.expires_at_ms`,
      );
      const selectState = db.query<
        { schema_version: number; payload_json: string; content_sha256: string },
        [string, string]
      >("SELECT schema_version, payload_json, content_sha256 FROM state_doc WHERE store_id = ?1 AND doc_key = ?2");
      const upsertState = db.query(
        `INSERT INTO state_doc
           (store_id, doc_key, schema_version, generation, payload_json, content_sha256, updated_at_ms, updated_by_engine)
         VALUES (?1, ?2, ?3, 1, ?4, ?5, ?6, ?7)
         ON CONFLICT(store_id, doc_key) DO UPDATE SET
           schema_version = excluded.schema_version,
           generation = state_doc.generation + 1,
           payload_json = excluded.payload_json,
           content_sha256 = excluded.content_sha256,
           updated_at_ms = excluded.updated_at_ms,
           updated_by_engine = excluded.updated_by_engine
         WHERE state_doc.schema_version != excluded.schema_version
            OR state_doc.payload_json != excluded.payload_json
            OR state_doc.content_sha256 != excluded.content_sha256`,
      );

      for (const row of plan.prepared) {
        if (row.target === "cache_doc") {
          const existing = selectCache.get(row.scope, row.docKey);
          if (!existing) {
            upsertCache.run(row.scope, row.docKey, row.contentJson, row.etag, row.expiresAtMs, row.updatedAtMs);
            insertedCount += 1;
          } else if (existing.content_json === row.contentJson && existing.etag === row.etag && existing.expires_at_ms === row.expiresAtMs) {
            unchangedCount += 1;
          } else {
            upsertCache.run(row.scope, row.docKey, row.contentJson, row.etag, row.expiresAtMs, row.updatedAtMs);
            updatedCount += 1;
          }
          continue;
        }
        const existing = selectState.get(row.scope, row.docKey);
        if (!existing) {
          upsertState.run(row.scope, row.docKey, row.schemaVersion, row.contentJson, row.contentSha256, row.updatedAtMs, row.updatedByEngine);
          insertedCount += 1;
        } else if (existing.schema_version === row.schemaVersion && existing.payload_json === row.contentJson && existing.content_sha256 === row.contentSha256) {
          unchangedCount += 1;
        } else {
          upsertState.run(row.scope, row.docKey, row.schemaVersion, row.contentJson, row.contentSha256, row.updatedAtMs, row.updatedByEngine);
          updatedCount += 1;
        }
      }
    });
  }

  return buildImportReport(importer, plan, { dryRun: false, insertedCount, updatedCount, unchangedCount });
}

export function createJsonStateDocImporter(options: JsonStateDocImporterOptions): OcxLegacyStoreImporter {
  const schemaVersion = options.schemaVersion ?? 1;
  return {
    store: options.store,
    target: "state_doc",
    resolveFiles: homeDir => [join(homeDir, options.filename)],
    parseFile(file) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(file.text);
      } catch (error) {
        return { rows: [], rejected: [{ path: file.path, reason: error instanceof Error ? error.message : "invalid JSON" }] };
      }
      const root = asRecord(parsed);
      if (!root) return { rows: [], rejected: [{ path: file.path, reason: "expected JSON object" }] };
      const entriesSource = options.entriesField ? asRecord(root[options.entriesField]) : root;
      if (!entriesSource) {
        return { rows: [], rejected: [{ path: file.path, reason: `missing object field: ${options.entriesField}` }] };
      }
      const rows: OcxLegacyImportStateRow[] = [];
      const rejected: OcxLegacyImportRejection[] = [];
      for (const [entryKey, value] of Object.entries(entriesSource)) {
        if (options.validateEntry && !options.validateEntry(entryKey, value)) {
          rejected.push({ path: file.path, entryKey, reason: "entry failed validation" });
          continue;
        }
        rows.push({
          target: "state_doc",
          storeId: options.store,
          docKey: entryKey,
          schemaVersion,
          payload: value,
          updatedAtMs: file.mtimeMs,
        });
      }
      return { rows, rejected };
    },
  };
}

export function importAllLegacyCacheStores(
  handle: OcxDbHandle,
  options: OcxLegacyImportOptions,
): readonly OcxLegacyImportReport[] {
  return (Object.values(LEGACY_CACHE_IMPORTERS) as OcxLegacyStoreImporter[]).map(importer =>
    importLegacyStore(handle, importer, options),
  );
}
