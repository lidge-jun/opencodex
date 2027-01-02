import type { Database } from "bun:sqlite";
import { withWriteTransaction, type OcxDbEngine, type OcxDbHandle } from "./connection";
import { sha256Bytes } from "./store-fs";
import {
  assertStoreAllowedInOcxDb,
  getStoreFileOnDb,
  getStoreStateOnDb,
  listStoreStatesOnDb,
  upsertStateDocOnDb,
} from "./stores";

export const OCX_LEGACY_MIRROR_TOPIC = "legacy_mirror";
const DEFAULT_MAX_ATTEMPTS = 8;
const MAX_PRIOR_PENDING_DIGESTS = 16;

export type OcxOutboxStatus = "pending" | "processing" | "done" | "dead";

export interface OcxMirrorOutboxPayload {
  readonly version: 1;
  readonly store_id: string;
  readonly rel_path: string;
  readonly generation: number;
  readonly base_sha256: string | null;
  readonly pending_sha256: string;
  readonly pending_body: string;
  readonly dirty: boolean;
  readonly reason: string;
  readonly prior_pending_sha256s?: readonly string[];
}

export interface OcxOutboxRow {
  readonly id: number;
  readonly topic: string;
  readonly dedupeKey: string | null;
  readonly payloadJson: string;
  readonly payload: OcxMirrorOutboxPayload;
  readonly status: OcxOutboxStatus;
  readonly attempts: number;
  readonly availableAtMs: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly lastError: string | null;
}

export interface EnqueueMirrorWriteOptions {
  readonly storeId: string;
  readonly relPath: string;
  readonly pendingBody: string;
  readonly dirty?: boolean;
  readonly reason?: string;
  readonly engine?: OcxDbEngine;
  readonly nowUnixMs?: number;
  readonly persistStateDoc?: boolean;
  readonly schemaVersion?: number;
}

export function mirrorOutboxDedupeKey(storeId: string, relPath: string): string {
  return `${storeId}:${relPath}`;
}

export function parseMirrorOutboxPayload(payloadJson: string): OcxMirrorOutboxPayload {
  const parsed = JSON.parse(payloadJson) as Partial<OcxMirrorOutboxPayload>;
  if (
    !parsed
    || parsed.version !== 1
    || typeof parsed.store_id !== "string"
    || typeof parsed.rel_path !== "string"
    || typeof parsed.generation !== "number"
    || typeof parsed.pending_sha256 !== "string"
    || typeof parsed.pending_body !== "string"
    || typeof parsed.dirty !== "boolean"
    || typeof parsed.reason !== "string"
  ) {
    throw new Error("invalid legacy_mirror outbox payload");
  }
  const priors = Array.isArray(parsed.prior_pending_sha256s)
    ? parsed.prior_pending_sha256s.filter((v): v is string => typeof v === "string" && v.length > 0)
    : [];
  return {
    version: 1,
    store_id: parsed.store_id,
    rel_path: parsed.rel_path,
    generation: parsed.generation,
    base_sha256: typeof parsed.base_sha256 === "string" ? parsed.base_sha256 : null,
    pending_sha256: parsed.pending_sha256,
    pending_body: parsed.pending_body,
    dirty: parsed.dirty,
    reason: parsed.reason,
    ...(priors.length > 0 ? { prior_pending_sha256s: priors } : {}),
  };
}

interface RawOutboxRow {
  id: number;
  topic: string;
  dedupe_key: string | null;
  payload_json: string;
  status: OcxOutboxStatus;
  attempts: number;
  available_at_ms: number;
  created_at_ms: number;
  updated_at_ms: number;
  last_error: string | null;
}

function mapOutboxRow(row: RawOutboxRow): OcxOutboxRow {
  return {
    id: row.id,
    topic: row.topic,
    dedupeKey: row.dedupe_key,
    payloadJson: row.payload_json,
    payload: parseMirrorOutboxPayload(row.payload_json),
    status: row.status,
    attempts: row.attempts,
    availableAtMs: row.available_at_ms,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
    lastError: row.last_error,
  };
}

export function getActiveMirrorOutboxOnDb(
  db: Database,
  storeId: string,
  relPath: string,
): OcxOutboxRow | null {
  const dedupeKey = mirrorOutboxDedupeKey(storeId, relPath);
  const row = db
    .query<RawOutboxRow, [string, string]>(
      `SELECT id, topic, dedupe_key, payload_json, status, attempts,
              available_at_ms, created_at_ms, updated_at_ms, last_error
       FROM outbox
       WHERE topic = ?1 AND dedupe_key = ?2 AND status IN ('pending', 'processing')
       ORDER BY id DESC LIMIT 1`,
    )
    .get(OCX_LEGACY_MIRROR_TOPIC, dedupeKey);
  return row ? mapOutboxRow(row) : null;
}

export function listActiveMirrorOutboxOnDb(db: Database, storeId?: string): OcxOutboxRow[] {
  const rows = db
    .query<RawOutboxRow, [string]>(
      `SELECT id, topic, dedupe_key, payload_json, status, attempts,
              available_at_ms, created_at_ms, updated_at_ms, last_error
       FROM outbox
       WHERE topic = ?1 AND status IN ('pending', 'processing')
       ORDER BY available_at_ms ASC, id ASC`,
    )
    .all(OCX_LEGACY_MIRROR_TOPIC)
    .map(mapOutboxRow);
  return storeId ? rows.filter(row => row.payload.store_id === storeId) : rows;
}

export function countPendingOutboxOnDb(db: Database): number {
  const row = db
    .query<{ total: number }, []>(
      "SELECT COUNT(*) AS total FROM outbox WHERE status IN ('pending', 'processing')",
    )
    .get();
  return row?.total ?? 0;
}

function collectPriorPendingDigests(
  existing: OcxOutboxRow | null,
  nextPendingSha: string,
): string[] {
  if (!existing) return [];
  const merged = new Set<string>(existing.payload.prior_pending_sha256s ?? []);
  if (existing.payload.pending_sha256 !== nextPendingSha) {
    merged.add(existing.payload.pending_sha256);
  }
  merged.delete(nextPendingSha);
  const list = [...merged];
  return list.length > MAX_PRIOR_PENDING_DIGESTS
    ? list.slice(list.length - MAX_PRIOR_PENDING_DIGESTS)
    : list;
}

export function enqueueMirrorWriteOnDb(
  db: Database,
  options: EnqueueMirrorWriteOptions,
): OcxOutboxRow {
  assertStoreAllowedInOcxDb(options.storeId);
  const now = options.nowUnixMs ?? Date.now();
  const engine: OcxDbEngine = options.engine ?? "ts";
  const pendingSha256 = sha256Bytes(options.pendingBody);
  const dedupeKey = mirrorOutboxDedupeKey(options.storeId, options.relPath);
  const existingStore = getStoreStateOnDb(db, options.storeId);
  const existingFile = getStoreFileOnDb(db, options.storeId, options.relPath);
  const existingOutbox = getActiveMirrorOutboxOnDb(db, options.storeId, options.relPath);

  let generation = existingStore ? existingStore.generation + 1 : 1;
  if (options.persistStateDoc !== false) {
    const doc = upsertStateDocOnDb(db, {
      storeId: options.storeId,
      docKey: options.relPath,
      schemaVersion: options.schemaVersion ?? existingStore?.formatVersion ?? 1,
      payloadJson: options.pendingBody,
      engine,
      nowUnixMs: now,
    });
    generation = Math.max(generation, doc.generation);
  }

  if (existingStore) {
    db.query(
      `UPDATE store_state
       SET generation = ?1, sqlite_sha256 = ?2, updated_at_ms = ?3, updated_by_engine = ?4
       WHERE store_id = ?5`,
    ).run(generation, pendingSha256, now, engine, options.storeId);
  }

  const dirty = options.dirty ?? existingOutbox?.payload.dirty ?? false;
  const baseSha256 = dirty
    ? null
    : (existingOutbox?.payload.base_sha256 ?? existingFile?.sha256 ?? existingStore?.legacySha256 ?? null);
  const priorPending = dirty ? [] : collectPriorPendingDigests(existingOutbox, pendingSha256);
  const payload: OcxMirrorOutboxPayload = {
    version: 1,
    store_id: options.storeId,
    rel_path: options.relPath,
    generation,
    base_sha256: baseSha256,
    pending_sha256: pendingSha256,
    pending_body: options.pendingBody,
    dirty,
    reason: options.reason ?? "write",
    ...(priorPending.length > 0 ? { prior_pending_sha256s: priorPending } : {}),
  };
  const payloadJson = JSON.stringify(payload);

  if (existingOutbox) {
    db.query(
      `UPDATE outbox
       SET payload_json = ?1, status = 'pending', available_at_ms = ?2, updated_at_ms = ?2, last_error = NULL
       WHERE id = ?3`,
    ).run(payloadJson, now, existingOutbox.id);
    const updated = getActiveMirrorOutboxOnDb(db, options.storeId, options.relPath);
    if (!updated) throw new Error(`failed to read updated outbox row ${existingOutbox.id}`);
    return updated;
  }

  const inserted = db
    .query(
      `INSERT INTO outbox
         (topic, dedupe_key, payload_json, status, attempts, available_at_ms, created_at_ms, updated_at_ms, last_error)
       VALUES (?1, ?2, ?3, 'pending', 0, ?4, ?4, ?4, NULL)`,
    )
    .run(OCX_LEGACY_MIRROR_TOPIC, dedupeKey, payloadJson, now);

  const row = db
    .query<RawOutboxRow, [number]>(
      `SELECT id, topic, dedupe_key, payload_json, status, attempts,
              available_at_ms, created_at_ms, updated_at_ms, last_error
       FROM outbox WHERE id = ?1`,
    )
    .get(Number(inserted.lastInsertRowid));
  if (!row) throw new Error("failed to read inserted outbox row");
  return mapOutboxRow(row);
}

export function enqueueMirrorWrite(
  handle: OcxDbHandle,
  options: EnqueueMirrorWriteOptions,
): OcxOutboxRow {
  return withWriteTransaction(handle, db => enqueueMirrorWriteOnDb(db, options));
}

export function claimMirrorOutboxOnDb(
  db: Database,
  outboxId: number,
  nowUnixMs = Date.now(),
): OcxOutboxRow | null {
  const updated = db
    .query(
      `UPDATE outbox
       SET status = 'processing', attempts = attempts + 1, updated_at_ms = ?1
       WHERE id = ?2 AND status IN ('pending', 'processing')`,
    )
    .run(nowUnixMs, outboxId);
  if (updated.changes === 0) return null;
  const row = db
    .query<RawOutboxRow, [number]>(
      `SELECT id, topic, dedupe_key, payload_json, status, attempts,
              available_at_ms, created_at_ms, updated_at_ms, last_error
       FROM outbox WHERE id = ?1`,
    )
    .get(outboxId);
  return row ? mapOutboxRow(row) : null;
}

export function markOutboxDoneOnDb(db: Database, outboxId: number, nowUnixMs = Date.now()): void {
  db.query(
    `UPDATE outbox SET status = 'done', updated_at_ms = ?1, last_error = NULL WHERE id = ?2`,
  ).run(nowUnixMs, outboxId);
}

export function markOutboxDoneIfMatchingOnDb(
  db: Database,
  outboxId: number,
  expectedPayloadJson: string,
  nowUnixMs = Date.now(),
): boolean {
  const result = db
    .query(
      `UPDATE outbox
       SET status = 'done', updated_at_ms = ?1, last_error = NULL
       WHERE id = ?2 AND status = 'processing' AND payload_json = ?3`,
    )
    .run(nowUnixMs, outboxId, expectedPayloadJson);
  return result.changes > 0;
}

export function markOutboxFailureOnDb(
  db: Database,
  outboxId: number,
  errorMessage: string,
  options: { readonly nowUnixMs?: number; readonly retryDelayMs?: number; readonly maxAttempts?: number } = {},
): OcxOutboxStatus {
  const now = options.nowUnixMs ?? Date.now();
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const row = db
    .query<{ attempts: number }, [number]>("SELECT attempts FROM outbox WHERE id = ?1")
    .get(outboxId);
  const nextStatus: OcxOutboxStatus = (row?.attempts ?? 0) >= maxAttempts ? "dead" : "pending";
  const nextAvailable = now + (options.retryDelayMs ?? 1000);
  db.query(
    `UPDATE outbox
     SET status = ?1, available_at_ms = ?2, updated_at_ms = ?3, last_error = ?4
     WHERE id = ?5`,
  ).run(nextStatus, nextAvailable, now, errorMessage, outboxId);
  return nextStatus;
}

export function markOutboxDirtyForRestoreOnDb(
  db: Database,
  options: { readonly nowUnixMs?: number; readonly engine?: OcxDbEngine; readonly reason?: string } = {},
): { readonly markedStores: string[]; readonly outboxIds: number[] } {
  const now = options.nowUnixMs ?? Date.now();
  const engine: OcxDbEngine = options.engine ?? "ts";
  const reason = options.reason ?? "post_restore";
  const markedStores = new Set<string>();
  const outboxIds: number[] = [];
  const dbPhasedStores = new Set(
    listStoreStatesOnDb(db).filter(store => store.phase === "db").map(store => store.storeId),
  );

  for (const row of listActiveMirrorOutboxOnDb(db)) {
    if (!dbPhasedStores.has(row.payload.store_id)) {
      markOutboxDoneOnDb(db, row.id, now);
      continue;
    }
    const dirtyPayload: OcxMirrorOutboxPayload = {
      version: 1,
      store_id: row.payload.store_id,
      rel_path: row.payload.rel_path,
      generation: row.payload.generation,
      base_sha256: null,
      pending_sha256: row.payload.pending_sha256,
      pending_body: row.payload.pending_body,
      dirty: true,
      reason,
    };
    db.query(
      `UPDATE outbox
       SET payload_json = ?1, status = 'pending', available_at_ms = ?2, updated_at_ms = ?2, last_error = NULL
       WHERE id = ?3`,
    ).run(JSON.stringify(dirtyPayload), now, row.id);
    markedStores.add(row.payload.store_id);
    outboxIds.push(row.id);
  }

  for (const storeId of dbPhasedStores) {
    const docs = db
      .query<{ doc_key: string; payload_json: string }, [string]>(
        "SELECT doc_key, payload_json FROM state_doc WHERE store_id = ?1 ORDER BY doc_key ASC",
      )
      .all(storeId);
    for (const doc of docs) {
      const entry = enqueueMirrorWriteOnDb(db, {
        storeId,
        relPath: doc.doc_key,
        pendingBody: doc.payload_json,
        dirty: true,
        reason,
        engine,
        nowUnixMs: now,
        persistStateDoc: false,
      });
      markedStores.add(storeId);
      if (!outboxIds.includes(entry.id)) outboxIds.push(entry.id);
    }
  }

  db.query(
    `INSERT INTO ocx_meta (key, value, updated_at_ms)
     VALUES ('outbox_restore_dirty_at_ms', ?1, ?2)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms`,
  ).run(String(now), now);

  return { markedStores: [...markedStores].sort(), outboxIds };
}
