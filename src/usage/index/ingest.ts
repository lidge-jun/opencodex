import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { baseProviderLabel } from "../../providers/label";
import { openUsageLedger, type UsageLedgerFile, type UsageLogRevision } from "../ledger-file";
import { USAGE_LEDGER_MAX_ROW_BYTES } from "../ledger-layout";
import { usageLedgerLineHash } from "../ledger-lines";
import { USAGE_LEDGER_BOUNDARY_DIGEST_BYTES, UsageLedgerRebuildRequiredError } from "../ledger-scanner";
import {
  encodePersistedRequestedModel,
  normalizePersistedUsageRow,
  usageAttemptCount,
  usageLogIdentityKey,
  usageLogRevisionKey,
  type PersistedUsageEntry,
} from "../log";
import { usageAttributions } from "../summary";
import {
  isUsageIndexBusyError,
  readLedgerPathRevision,
  UsageIndexSourceError,
  withUsageIndexWriteTx,
  type UsageIndexTornSuffix,
} from "./open";

export const USAGE_INDEX_INSERT_BATCH = 500;
const USAGE_INDEX_READ_CHUNK_BYTES = 64 * 1024;
const MAX_CACHED_DIMS = 50_000;
const MAX_CACHED_STRINGS = 100_000;
const BATCH_BUSY_RETRIES = 3;
const BATCH_BUSY_RETRY_MS = 5;
const MAX_SCAN_SLICE_MS = 8;

export interface UsageIndexIngestOptions {
  ledgerPath?: string; startAtBytes?: number; endOffset?: number;
  expectedIdentityKey?: string; expectedBoundaryDigest?: string;
  signal?: AbortSignal; onBatch?: () => void; onProgress?: (position: number, end: number) => void;
}

export interface UsageIndexIngestResult {
  revision: UsageLogRevision | null; filterInsertedRows: number; historyInsertedRows: number;
  invalidRows: number; oversizedRows: number; tornSuffix: Exclude<UsageIndexTornSuffix, "unknown">;
  bytesRead: number; processedThroughBytes: number; processedThroughDigest: string;
  minTimestamp: number | null; maxTimestamp: number | null;
}

interface PendingUnifiedRow {
  offset: number; length: number; lineHash: number;
  filterEntry: PersistedUsageEntry | null; historyEntry: PersistedUsageEntry | null;
}

class RollingByteWindow {
  private readonly bytes: Buffer;
  private start = 0;
  private length = 0;
  constructor(private readonly capacity: number) { this.bytes = Buffer.allocUnsafe(capacity); }
  append(source: Buffer, from = 0, to = source.byteLength): void {
    const n = to - from;
    if (n <= 0) return;
    if (n >= this.capacity) { source.copy(this.bytes, 0, to - this.capacity, to); this.start = 0; this.length = this.capacity; return; }
    const overflow = Math.max(0, this.length + n - this.capacity);
    this.start = (this.start + overflow) % this.capacity;
    this.length -= overflow;
    const writeAt = (this.start + this.length) % this.capacity;
    const first = Math.min(n, this.capacity - writeAt);
    source.copy(this.bytes, writeAt, from, from + first);
    if (first < n) source.copy(this.bytes, 0, from + first, to);
    this.length += n;
  }
  appendByte(byte: number): void {
    if (this.length < this.capacity) { this.bytes[(this.start + this.length) % this.capacity] = byte; this.length += 1; return; }
    this.bytes[this.start] = byte;
    this.start = (this.start + 1) % this.capacity;
  }
  appendWindow(source: RollingByteWindow): void {
    if (source.length === 0) return;
    const first = Math.min(source.length, source.capacity - source.start);
    this.append(source.bytes, source.start, source.start + first);
    if (first < source.length) this.append(source.bytes, 0, source.length - first);
  }
  reset(): void { this.start = 0; this.length = 0; }
  digest(): string {
    const hash = createHash("sha256");
    if (this.length === 0) return hash.digest("hex");
    const first = Math.min(this.length, this.capacity - this.start);
    hash.update(this.bytes.subarray(this.start, this.start + first));
    if (first < this.length) hash.update(this.bytes.subarray(0, this.length - first));
    return hash.digest("hex");
  }
}

interface DimensionWriter {
  provider(value: unknown): number | null;
  model(value: unknown): number | null;
  text(value: unknown): number | null;
  clearCache(): void;
  finalize(): void;
}

function makeDimPool(db: Database, table: string, col: string, maxSize: number) {
  const find = db.prepare<{ id: number }, [string]>(`SELECT id FROM ${table} WHERE ${col} = ?`);
  const add = db.prepare<unknown, [string]>(`INSERT INTO ${table} (${col}) VALUES (?)`);
  const cache = new Map<string, number>();
  return {
    get(value: unknown): number | null {
      if (typeof value !== "string") return null;
      const cached = cache.get(value);
      if (cached !== undefined) return cached;
      const id = find.get(value)?.id ?? Number(add.run(value).lastInsertRowid);
      if (cache.size >= maxSize) cache.clear();
      cache.set(value, id);
      return id;
    },
    clear() { cache.clear(); },
    finalize() { find.finalize(); add.finalize(); },
  };
}

function createDimensionWriter(db: Database): DimensionWriter {
  const providers = makeDimPool(db, "usage_providers", "name", MAX_CACHED_DIMS);
  const models = makeDimPool(db, "usage_models", "name", MAX_CACHED_DIMS);
  const strings = makeDimPool(db, "usage_strings", "value", MAX_CACHED_STRINGS);
  return {
    provider: providers.get,
    model: models.get,
    text: strings.get,
    clearCache() { providers.clear(); models.clear(); strings.clear(); },
    finalize() { providers.finalize(); models.finalize(); strings.finalize(); },
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const numberOrNull = (v: unknown): number | null => typeof v === "number" && Number.isFinite(v) ? v : null;

function isJsonWhitespace(bytes: Buffer, length: number): boolean {
  for (let i = 0; i < length; i += 1) {
    const b = bytes[i];
    if (b !== 0x20 && b !== 0x09 && b !== 0x0d) return false;
  }
  return true;
}

function parseHistoryEntry(raw: unknown): PersistedUsageEntry | null {
  if (!isRecord(raw)) return null;
  const ok = typeof raw.requestId === "string" && typeof raw.provider === "string" && typeof raw.model === "string"
    && typeof raw.timestamp === "number" && Number.isFinite(raw.timestamp)
    && typeof raw.status === "number" && Number.isFinite(raw.status)
    && typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs);
  return ok ? raw as unknown as PersistedUsageEntry : null;
}

interface AttemptFacts {
  sentUpstream: boolean;
  attempts: Array<{ ordinal: number; record: Record<string, unknown>; sent: boolean; finalSend: boolean }>;
}

function extractAttemptFacts(entry: PersistedUsageEntry): AttemptFacts {
  if (!Array.isArray(entry.attempts)) return { sentUpstream: entry.failureCause !== "local-refusal", attempts: [] };
  const records = (entry.attempts as unknown[]).filter(isRecord);
  const wasSent = (r: Record<string, unknown>) => r.locallyAnswered !== true && r.sendCount !== 0;
  const last = records.filter(wasSent).at(-1);
  return {
    sentUpstream: last !== undefined,
    attempts: records.length > 1
      ? records.map((record, ordinal) => ({ ordinal, record, sent: wasSent(record), finalSend: record === last }))
      : [],
  };
}

const ROW_INSERT_SQL = `INSERT OR REPLACE INTO usage_rows (
  byte_offset, is_filter_row, is_history_primary, byte_length, line_hash, request_id, timestamp,
  norm_api_key_id, client_id, norm_surface_id, admission_kind_id, unattributable,
  provider_id, model_id, requested_model_id, status, duration_ms, first_output_ms, classifier_stage,
  raw_surface_id, inbound_protocol_id, raw_api_key_id, conversation_id, profile_id, profile_revision_id,
  usage_status_id, terminal_status_id, close_reason_id, attempt_count, sent_upstream
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const ATTR_INSERT_SQL = "INSERT OR IGNORE INTO usage_attributions (byte_offset, provider_id, model_id) VALUES (?, ?, ?)";
const ATTEMPT_INSERT_SQL = `INSERT OR IGNORE INTO usage_attempts (
  byte_offset, ordinal, provider_id, model_id, timestamp, status, duration_ms, sent, final_send
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;

interface PreparedWriters {
  findRequest: ReturnType<Database["prepare"]>;
  insertRow: ReturnType<Database["prepare"]>;
  insertAttr: ReturnType<Database["prepare"]>;
  insertAttempt: ReturnType<Database["prepare"]>;
  dims: DimensionWriter;
}

function safeAttributions(entry: PersistedUsageEntry): ReturnType<typeof usageAttributions> {
  try {
    return usageAttributions(entry).filter(a => typeof a.provider === "string" && typeof a.model === "string");
  } catch {
    return [];
  }
}

function historyCols(h: PersistedUsageEntry | null, facts: AttemptFacts, dims: DimensionWriter): Array<string | number | null> {
  if (!h) return [null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, 1, 1];
  const profile = h.routeDecision?.profile;
  const requested = typeof h.requestedModel === "string" ? dims.model(encodePersistedRequestedModel(h.requestedModel)) : null;
  const stage = h.classifierStage === "stage1" || h.classifierStage === "stage2" ? h.classifierStage : null;
  return [
    dims.provider(h.provider), dims.model(h.model), requested, h.status, h.durationMs, numberOrNull(h.firstOutputMs),
    stage, dims.text(h.surface), dims.text(h.inboundProtocol), dims.text(h.apiKeyId), dims.text(h.conversationId),
    dims.text(profile?.id), dims.text(profile?.revision), dims.text(h.usageStatus), dims.text(h.terminalStatus),
    dims.text(h.closeReason), usageAttemptCount(h) ?? 1, facts.sentUpstream ? 1 : 0,
  ];
}

function writeOneRow(writers: PreparedWriters, row: PendingUnifiedRow): { filter: number; history: number } {
  const f = row.filterEntry;
  const h = row.historyEntry !== null && writers.findRequest.get(row.historyEntry.requestId) === null ? row.historyEntry : null;
  if (!f && !h) return { filter: 0, history: 0 };

  const attributable = f ? safeAttributions(f) : [];
  const facts = h ? extractAttemptFacts(h) : { sentUpstream: true, attempts: [] };
  const timestamp = h ? h.timestamp : f && Number.isFinite(f.timestamp) ? f.timestamp : null;
  const filterCols = f
    ? [writers.dims.text(f.apiKeyId), writers.dims.text(f.client), writers.dims.text(f.surface), writers.dims.text(f.admissionKind), attributable.length === 0 ? 1 : 0]
    : [null, null, null, null, 0];

  writers.insertRow.run(
    row.offset, f ? 1 : 0, h ? 1 : 0, row.length, row.lineHash, h ? h.requestId : null, timestamp,
    ...filterCols, ...historyCols(h, facts, writers.dims),
  );
  if (f) {
    for (const attr of attributable) {
      const pId = writers.dims.provider(baseProviderLabel(attr.provider).toLowerCase());
      const mId = writers.dims.model(attr.model.toLowerCase());
      if (pId !== null && mId !== null) writers.insertAttr.run(row.offset, pId, mId);
    }
  }
  if (h) {
    for (const { ordinal, record, sent, finalSend } of facts.attempts) {
      const pId = writers.dims.provider(record.provider);
      const mId = writers.dims.model(record.model);
      if (pId !== null && mId !== null) {
        writers.insertAttempt.run(row.offset, ordinal, pId, mId, h.timestamp, numberOrNull(record.status), numberOrNull(record.durationMs), sent ? 1 : 0, finalSend ? 1 : 0);
      }
    }
  }
  return { filter: f ? 1 : 0, history: h ? 1 : 0 };
}

function commitBatch(db: Database, writers: PreparedWriters, batch: readonly PendingUnifiedRow[], onBatch?: () => void) {
  for (let attempt = 0; ; attempt += 1) {
    db.exec("BEGIN IMMEDIATE");
    try {
      let filterInserted = 0;
      let historyInserted = 0;
      for (const row of batch) {
        const added = writeOneRow(writers, row);
        filterInserted += added.filter;
        historyInserted += added.history;
      }
      db.exec("COMMIT");
      onBatch?.();
      return { filterInserted, historyInserted };
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* lock already released */ }
      writers.dims.clearCache();
      if (!isUsageIndexBusyError(error) || attempt >= BATCH_BUSY_RETRIES) throw error;
      Bun.sleepSync(BATCH_BUSY_RETRY_MS);
    }
  }
}

function decodeLine(lineBytes: Buffer, strictDecoder: TextDecoder) {
  try {
    const parsed = JSON.parse(strictDecoder.decode(lineBytes));
    const filterEntry = normalizePersistedUsageRow(parsed) ?? null;
    return { filterEntry, historyEntry: parseHistoryEntry(parsed), invalidForFilter: filterEntry === null };
  } catch {
    try {
      return { filterEntry: null, historyEntry: parseHistoryEntry(JSON.parse(lineBytes.toString("utf-8"))), invalidForFilter: true };
    } catch {
      return { filterEntry: null, historyEntry: null, invalidForFilter: true };
    }
  }
}

function validateScanBoundary(
  ledger: UsageLedgerFile,
  startAtBytes: number,
  scanEnd: number,
  expectedIdentityKey: string | undefined,
  expectedDigest: string | undefined,
  scratch: Buffer,
  committedTail: RollingByteWindow,
  signal: AbortSignal | undefined,
): void {
  if (startAtBytes > 0 && (expectedIdentityKey === undefined || expectedDigest === undefined)) {
    throw new TypeError("usage index append requires expectedIdentityKey and expectedBoundaryDigest");
  }
  if (scanEnd < startAtBytes) throw new UsageLedgerRebuildRequiredError("shrink");
  if (startAtBytes > 0) {
    const prev = Buffer.allocUnsafe(1);
    if (ledger.read(prev, 0, 1, startAtBytes - 1) !== 1) throw new UsageLedgerRebuildRequiredError("shrink");
    if (prev[0] !== 0x0a) throw new UsageLedgerRebuildRequiredError("boundary_mismatch");
  }
  if (expectedDigest === undefined) return;
  for (let pos = Math.max(0, startAtBytes - USAGE_LEDGER_BOUNDARY_DIGEST_BYTES); pos < startAtBytes;) {
    signal?.throwIfAborted();
    const read = ledger.read(scratch, 0, Math.min(scratch.byteLength, startAtBytes - pos), pos);
    if (read === 0) throw new UsageLedgerRebuildRequiredError("shrink");
    committedTail.append(scratch, 0, read);
    pos += read;
  }
  if (committedTail.digest() !== expectedDigest) throw new UsageLedgerRebuildRequiredError("content_changed");
}

function clearUncommittedTailRows(db: Database, startAtBytes: number): void {
  if (db.query("SELECT 1 FROM usage_rows WHERE byte_offset >= ? LIMIT 1").get(startAtBytes) === null) return;
  withUsageIndexWriteTx(db, () => {
    db.query("DELETE FROM usage_attributions WHERE byte_offset >= ?").run(startAtBytes);
    db.query("DELETE FROM usage_attempts WHERE byte_offset >= ?").run(startAtBytes);
    db.query("DELETE FROM usage_rows WHERE byte_offset >= ?").run(startAtBytes);
  });
}

async function verifyPostScanRevision(
  ledger: UsageLedgerFile,
  openedRevision: UsageLogRevision,
  openedIdentityKey: string,
  startAtBytes: number,
  scanEnd: number,
  capturedHash: ReturnType<typeof createHash>,
  scratch: Buffer,
  options: UsageIndexIngestOptions,
): Promise<void> {
  options.signal?.throwIfAborted();
  const ending = ledger.revision();
  if (usageLogIdentityKey(ending) !== openedIdentityKey || ending.size < scanEnd) {
    throw new UsageLedgerRebuildRequiredError(ending.size < scanEnd ? "shrink" : "identity_mismatch");
  }
  const pathRev = readLedgerPathRevision(openedRevision.path);
  if (!pathRev || usageLogIdentityKey(pathRev) !== openedIdentityKey || pathRev.size < scanEnd) {
    throw new UsageLedgerRebuildRequiredError(pathRev && pathRev.size < scanEnd ? "shrink" : "identity_mismatch");
  }
  const openedKey = usageLogRevisionKey(openedRevision);
  if (usageLogRevisionKey(ending) === openedKey && usageLogRevisionKey(pathRev) === openedKey) return;
  const hash = createHash("sha256");
  for (let pos = startAtBytes; pos < scanEnd;) {
    options.signal?.throwIfAborted();
    const read = ledger.read(scratch, 0, Math.min(scratch.byteLength, scanEnd - pos), pos);
    if (read === 0) throw new UsageLedgerRebuildRequiredError("shrink");
    hash.update(scratch.subarray(0, read));
    pos += read;
    if (pos < scanEnd) await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  if (capturedHash.digest("hex") !== hash.digest("hex")) throw new UsageLedgerRebuildRequiredError("content_changed");
  const verifiedFd = ledger.revision();
  const verifiedPath = readLedgerPathRevision(openedRevision.path);
  if (!verifiedPath || usageLogIdentityKey(verifiedFd) !== openedIdentityKey || usageLogIdentityKey(verifiedPath) !== openedIdentityKey) {
    throw new UsageLedgerRebuildRequiredError("identity_mismatch");
  }
  if (verifiedFd.size < scanEnd || verifiedPath.size < scanEnd) throw new UsageLedgerRebuildRequiredError("shrink");
}

function openLedgerForIngest(options: UsageIndexIngestOptions, startAtBytes: number): UsageLedgerFile | null {
  try {
    return openUsageLedger(options.ledgerPath);
  } catch (error) {
    const missing = error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";
    if (!missing) throw new UsageIndexSourceError(error);
    if (startAtBytes > 0 || (options.expectedIdentityKey && options.expectedIdentityKey !== usageLogIdentityKey(null))) {
      throw new UsageLedgerRebuildRequiredError("identity_mismatch");
    }
    return null;
  }
}

export async function ingestUsageLedgerToDb(
  db: Database,
  options: UsageIndexIngestOptions = {},
): Promise<UsageIndexIngestResult> {
  const startAtBytes = options.startAtBytes ?? 0;
  options.signal?.throwIfAborted();
  const ledger = openLedgerForIngest(options, startAtBytes);
  if (!ledger) {
    return {
      revision: null, filterInsertedRows: 0, historyInsertedRows: 0, invalidRows: 0, oversizedRows: 0,
      tornSuffix: "none", bytesRead: 0, processedThroughBytes: 0,
      processedThroughDigest: createHash("sha256").digest("hex"), minTimestamp: null, maxTimestamp: null,
    };
  }

  const writers: PreparedWriters = {
    findRequest: db.prepare("SELECT 1 FROM usage_rows WHERE request_id = ? LIMIT 1"),
    insertRow: db.prepare(ROW_INSERT_SQL),
    insertAttr: db.prepare(ATTR_INSERT_SQL),
    insertAttempt: db.prepare(ATTEMPT_INSERT_SQL),
    dims: createDimensionWriter(db),
  };

  const strictDecoder = new TextDecoder("utf-8", { fatal: true });
  const chunk = Buffer.allocUnsafe(USAGE_INDEX_READ_CHUNK_BYTES);
  const line = Buffer.allocUnsafe(USAGE_LEDGER_MAX_ROW_BYTES);
  const committedTail = new RollingByteWindow(USAGE_LEDGER_BOUNDARY_DIGEST_BYTES);
  const pendingTail = new RollingByteWindow(USAGE_LEDGER_BOUNDARY_DIGEST_BYTES);
  const capturedHash = createHash("sha256");

  let lineLength = 0, droppingOversized = false, pendingLineBytes = 0;
  let pending: PendingUnifiedRow[] = [];
  let filterInsertedRows = 0, historyInsertedRows = 0, invalidRows = 0, oversizedRows = 0, bytesRead = 0;
  let processedThroughBytes = startAtBytes, minTimestamp: number | null = null, maxTimestamp: number | null = null;
  let lastYieldAt = performance.now();

  const flushPending = () => {
    if (pending.length === 0) return;
    const counts = commitBatch(db, writers, pending, options.onBatch);
    filterInsertedRows += counts.filterInserted;
    historyInsertedRows += counts.historyInserted;
    pending = [];
  };

  const emitLine = (rowStartBytes: number) => {
    if (lineLength === 0 || isJsonWhitespace(line, lineLength)) return;
    const slice = line.subarray(0, lineLength);
    const decoded = decodeLine(slice, strictDecoder);
    if (decoded.invalidForFilter) invalidRows += 1;
    if (decoded.filterEntry && Number.isFinite(decoded.filterEntry.timestamp)) {
      const ts = decoded.filterEntry.timestamp;
      if (minTimestamp === null || ts < minTimestamp) minTimestamp = ts;
      if (maxTimestamp === null || ts > maxTimestamp) maxTimestamp = ts;
    }
    if (!decoded.filterEntry && !decoded.historyEntry) return;
    pending.push({ offset: rowStartBytes, length: lineLength, lineHash: usageLedgerLineHash(slice), filterEntry: decoded.filterEntry, historyEntry: decoded.historyEntry });
    if (pending.length >= USAGE_INDEX_INSERT_BATCH) flushPending();
  };

  try {
    const openedRevision = ledger.revision();
    const openedIdentityKey = usageLogIdentityKey(openedRevision);
    if (options.expectedIdentityKey && options.expectedIdentityKey !== openedIdentityKey) {
      throw new UsageLedgerRebuildRequiredError("identity_mismatch");
    }
    const scanEnd = options.endOffset === undefined ? openedRevision.size : Math.min(openedRevision.size, options.endOffset);
    validateScanBoundary(ledger, startAtBytes, scanEnd, options.expectedIdentityKey, options.expectedBoundaryDigest, line, committedTail, options.signal);
    clearUncommittedTailRows(db, startAtBytes);

    const storedTotal = ledger.storedBytes(0, scanEnd);
    for (let position = startAtBytes; position < scanEnd;) {
      options.signal?.throwIfAborted();
      const chunkStart = position;
      const read = ledger.read(chunk, 0, Math.min(chunk.byteLength, scanEnd - position), position);
      if (read === 0) throw new UsageLedgerRebuildRequiredError("shrink");
      position += read;
      bytesRead += read;
      capturedHash.update(chunk.subarray(0, read));

      let cursor = 0;
      while (cursor < read) {
        const newline = chunk.indexOf(0x0a, cursor);
        const segmentEnd = newline >= 0 && newline < read ? newline : read;
        const segmentLength = segmentEnd - cursor;
        if (segmentLength > 0) {
          pendingTail.append(chunk, cursor, segmentEnd);
          pendingLineBytes = Math.min(USAGE_LEDGER_BOUNDARY_DIGEST_BYTES, pendingLineBytes + segmentLength);
          if (!droppingOversized) {
            if (lineLength + segmentLength > USAGE_LEDGER_MAX_ROW_BYTES) {
              oversizedRows += 1;
              droppingOversized = true;
              lineLength = 0;
            } else {
              chunk.copy(line, lineLength, cursor, segmentEnd);
              lineLength += segmentLength;
            }
          }
        }
        if (newline < 0 || newline >= read) break;

        const rowStartBytes = processedThroughBytes;
        processedThroughBytes = chunkStart + newline + 1;
        if (pendingLineBytes + 1 >= USAGE_LEDGER_BOUNDARY_DIGEST_BYTES) committedTail.reset();
        committedTail.appendWindow(pendingTail);
        committedTail.appendByte(0x0a);
        pendingTail.reset();
        pendingLineBytes = 0;

        if (droppingOversized) droppingOversized = false;
        else emitLine(rowStartBytes);
        lineLength = 0;
        cursor = newline + 1;
        if (performance.now() - lastYieldAt >= MAX_SCAN_SLICE_MS) {
          await new Promise<void>(resolve => setTimeout(resolve, 0));
          options.signal?.throwIfAborted();
          lastYieldAt = performance.now();
        }
      }
      options.onProgress?.(ledger.storedBytes(0, position), storedTotal);
    }

    flushPending();
    let tornSuffix: Exclude<UsageIndexTornSuffix, "unknown"> = droppingOversized ? "oversized" : "none";
    if (!droppingOversized && lineLength > 0 && !isJsonWhitespace(line, lineLength)) {
      invalidRows += 1;
      tornSuffix = "invalid";
    }
    await verifyPostScanRevision(ledger, openedRevision, openedIdentityKey, startAtBytes, scanEnd, capturedHash, line, options);

    return {
      revision: options.endOffset !== undefined ? { ...openedRevision, size: scanEnd } : openedRevision,
      filterInsertedRows, historyInsertedRows, invalidRows, oversizedRows, tornSuffix,
      bytesRead, processedThroughBytes, processedThroughDigest: committedTail.digest(), minTimestamp, maxTimestamp,
    };
  } finally {
    ledger.close();
    // Finalize every prepared statement so Windows releases file locks before close/rename.
    writers.findRequest.finalize();
    writers.insertRow.finalize();
    writers.insertAttr.finalize();
    writers.insertAttempt.finalize();
    writers.dims.finalize();
  }
}
