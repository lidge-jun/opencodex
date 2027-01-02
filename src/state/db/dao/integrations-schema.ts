import type { Database } from "bun:sqlite";
import type { JournalEntry, JournalTombstone } from "../../../integrations/journal";
import type { OwnershipRecord } from "../../../integrations/ownership";
import type { OcxDbEngine } from "../connection";
import {
  OcxDaoSecretError,
  assertNoSecretPayload,
  clonePlainJsonObject,
  listStateDocs,
  listStateDocsByPrefix,
  normalizeSecretKeyName,
  type StateDocRow,
} from "./state-doc-codec";

export const INTEGRATION_RECORD_STORE_ID = "integration_record";
export const INTEGRATION_OPERATION_STORE_ID = "integration_operation";
export const DEFAULT_INTEGRATION_ROOT = "integrations";
export const ASIDE_PROFILES_ROOT_PREFIX = "integrations/aside-profiles/";
const FORBIDDEN_IDS = new Set(["__proto__", "constructor", "prototype"]);
const SNAPSHOT_FORBIDDEN_FIELDS = new Set([
  "text", "bytes", "content", "raw", "data", "before", "nexttext",
  "snapshottext", "snapshotbytes", "snapshotcontent",
]);

export type IntegrationOperationPhase = "committed" | "retired";
export type IntegrationOwnershipBody = OwnershipRecord & Record<string, unknown>;
export type IntegrationJournalBody = JournalEntry & Record<string, unknown>;
export type IntegrationTombstoneBody = JournalTombstone & Record<string, unknown>;

export interface IntegrationRecordRow {
  readonly root: string;
  readonly clientId: string;
  readonly body: IntegrationOwnershipBody;
  readonly generation: number;
  readonly contentSha256: string;
  readonly updatedAtMs: number;
  readonly updatedByEngine: OcxDbEngine;
}

export interface IntegrationOperationRow {
  readonly root: string;
  readonly opId: string;
  readonly seq: number;
  readonly phase: IntegrationOperationPhase;
  readonly body: IntegrationJournalBody;
  readonly retiredJson: IntegrationTombstoneBody | null;
  readonly generation: number;
  readonly contentSha256: string;
  readonly updatedAtMs: number;
  readonly updatedByEngine: OcxDbEngine;
}

export interface IntegrationShadowDiff {
  readonly storeId: typeof INTEGRATION_RECORD_STORE_ID | typeof INTEGRATION_OPERATION_STORE_ID;
  readonly root: string;
  readonly entityKey: string;
  readonly kind: "missing_in_sqlite" | "extra_in_sqlite" | "payload_mismatch" | "retirement_mismatch" | "order_mismatch" | "orphan_tombstone";
  readonly legacySha256: string | null;
  readonly sqliteSha256: string | null;
}

export interface IntegrationShadowCompareReport {
  readonly inSync: boolean;
  readonly roots: readonly string[];
  readonly legacyRecordsSha256: string;
  readonly sqliteRecordsSha256: string;
  readonly legacyOperationsSha256: string;
  readonly sqliteOperationsSha256: string;
  readonly diffs: readonly IntegrationShadowDiff[];
  readonly tornLegacyLines: number;
  readonly orphanLegacyTombstones: number;
}

export interface IntegrationReconcileReport {
  readonly roots: readonly string[];
  readonly recordsWritten: number;
  readonly recordsDeleted: number;
  readonly operationsWritten: number;
  readonly operationsRetired: number;
  readonly operationsDeleted: number;
  readonly tornLegacyLines: number;
  readonly orphanLegacyTombstones: number;
  readonly recordsSha256: string;
  readonly operationsSha256: string;
}

export interface IntegrationLegacyRootExport {
  readonly root: string;
  readonly recordsJson: string;
  readonly journalJsonl: string;
}

export interface IntegrationDaoOptions {
  readonly roots?: readonly string[];
  readonly nowUnixMs?: number;
  readonly engine?: OcxDbEngine;
  readonly recordConflicts?: boolean;
}

export class IntegrationDaoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IntegrationDaoError";
  }
}

export interface StoredRecordEnvelope {
  readonly root: string;
  readonly client_id: string;
  readonly body: IntegrationOwnershipBody;
}

export interface StoredOperationEnvelope {
  readonly root: string;
  readonly op_id: string;
  readonly seq: number;
  readonly phase: IntegrationOperationPhase;
  readonly body: IntegrationJournalBody;
  readonly retired_json: IntegrationTombstoneBody | null;
}

export function normalizeIntegrationRoot(root: string): string {
  if (typeof root !== "string" || root.length === 0 || root.includes("\0")) {
    throw new IntegrationDaoError("integration root must be a non-empty safe relative path");
  }
  const normalized = root.replaceAll("\\", "/").replace(/\/+$/, "");
  if (normalized === DEFAULT_INTEGRATION_ROOT) return DEFAULT_INTEGRATION_ROOT;
  if (normalized.startsWith(ASIDE_PROFILES_ROOT_PREFIX)) {
    const profileSegment = normalized.slice(ASIDE_PROFILES_ROOT_PREFIX.length);
    const id = Number(profileSegment);
    if (/^(?:0|[1-9]\d*)$/.test(profileSegment) && Number.isSafeInteger(id) && id >= 0) {
      return `${ASIDE_PROFILES_ROOT_PREFIX}${profileSegment}`;
    }
  }
  throw new IntegrationDaoError(`unsupported integration root: ${JSON.stringify(root)}`);
}

export function assertSafeIntegrationId(value: unknown, label: string): string {
  if (
    typeof value !== "string"
    || value.length === 0
    || value === "."
    || value === ".."
    || FORBIDDEN_IDS.has(value)
    || value.includes("/")
    || value.includes("\\")
    || value.includes("\0")
  ) {
    throw new IntegrationDaoError(`invalid ${label}`);
  }
  return value;
}

export function compositeIntegrationKey(root: string, id: string): string {
  return JSON.stringify([root, id]);
}

export function integrationRootBounds(root: string): readonly [string, string] {
  const encoded = JSON.stringify(root);
  return [`[${encoded},`, `[${encoded}-`];
}

function scanForbiddenSnapshotFields(value: unknown, path: string, seen: Set<unknown>): void {
  if (value === null || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) scanForbiddenSnapshotFields(value[i], `${path}[${i}]`, seen);
    return;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const childPath = `${path}.${key}`;
    if (SNAPSHOT_FORBIDDEN_FIELDS.has(normalizeSecretKeyName(key))) {
      throw new OcxDaoSecretError(childPath);
    }
    scanForbiddenSnapshotFields(entry, childPath, seen);
  }
}

function assertSafeSnapshotRelPath(relPath: unknown): void {
  if (typeof relPath !== "string" || relPath.length === 0) {
    throw new IntegrationDaoError("stored snapshot requires non-empty relPath");
  }
  const rel = relPath.replaceAll("\\", "/");
  if (rel.startsWith("/") || rel.includes("\0") || /^[A-Za-z]:/.test(rel)) {
    throw new IntegrationDaoError("stored snapshot relPath must be a safe relative path");
  }
  const segments = rel.split("/");
  if (segments.length < 2 || segments[0] !== "snapshots" || segments.some(seg => seg.length === 0 || seg === "." || seg === "..")) {
    throw new IntegrationDaoError("stored snapshot relPath escapes snapshots/");
  }
}

function assertSnapshotPathOnly(entry: Record<string, unknown>): void {
  for (const key of Object.keys(entry)) {
    if (SNAPSHOT_FORBIDDEN_FIELDS.has(normalizeSecretKeyName(key))) {
      throw new OcxDaoSecretError(`body.${key}`);
    }
  }
  const snapshot = entry.snapshot;
  if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw new IntegrationDaoError("integration operation snapshot must be an object");
  }
  scanForbiddenSnapshotFields(snapshot, "body.snapshot", new Set());
  const snap = snapshot as Record<string, unknown>;
  if (typeof snap.kind !== "string" || snap.kind.length === 0) {
    throw new IntegrationDaoError("integration operation snapshot.kind is required");
  }
  if (snap.kind === "stored") assertSafeSnapshotRelPath(snap.relPath);
}

function isValidFragmentPaths(value: unknown): boolean {
  return Array.isArray(value)
    && value.length > 0
    && value.every(path => Array.isArray(path) && path.length > 0 && path.every(seg => typeof seg === "string" && seg.length > 0));
}

export function validateIntegrationRecordBody(bodyInput: unknown, expectedClientId?: string): IntegrationOwnershipBody {
  const body = clonePlainJsonObject(bodyInput, "integration ownership record");
  assertNoSecretPayload(body, "integration_record.body");
  const clientId = assertSafeIntegrationId(body.clientId, "clientId");
  if (expectedClientId !== undefined && clientId !== expectedClientId) {
    throw new IntegrationDaoError(`record clientId ${clientId} does not match key ${expectedClientId}`);
  }
  if (typeof body.configPath !== "string" || body.configPath.length === 0) {
    throw new IntegrationDaoError("record configPath is required");
  }
  assertSafeIntegrationId(body.opId, "opId");
  if (typeof body.appliedAt !== "string" || !Number.isFinite(Date.parse(body.appliedAt))) {
    throw new IntegrationDaoError("record appliedAt must be a valid timestamp");
  }
  if (typeof body.fileFingerprint !== "string" || !/^[a-f0-9]{16}$/.test(body.fileFingerprint)) {
    throw new IntegrationDaoError("record fileFingerprint is invalid");
  }
  if (typeof body.blockFingerprint !== "string" || !/^[a-f0-9]{16}$/.test(body.blockFingerprint)) {
    throw new IntegrationDaoError("record blockFingerprint is invalid");
  }
  if (!isValidFragmentPaths(body.fragmentPaths)) {
    throw new IntegrationDaoError("record fragmentPaths must be a non-empty array of non-empty string paths");
  }
  return body as IntegrationOwnershipBody;
}

export function validateIntegrationOperationBody(bodyInput: unknown): IntegrationJournalBody {
  const body = clonePlainJsonObject(bodyInput, "integration journal entry");
  assertNoSecretPayload(body, "integration_operation.body");
  assertSafeIntegrationId(body.opId, "opId");
  assertSafeIntegrationId(body.clientId, "clientId");
  if (typeof body.configPath !== "string" || body.configPath.length === 0) {
    throw new IntegrationDaoError("operation configPath is required");
  }
  if (typeof body.at !== "string" || !Number.isFinite(Date.parse(body.at))) {
    throw new IntegrationDaoError("operation at must be a valid timestamp");
  }
  assertSnapshotPathOnly(body);
  return body as IntegrationJournalBody;
}

export function validateIntegrationTombstoneBody(tombstoneInput: unknown): IntegrationTombstoneBody {
  const body = clonePlainJsonObject(tombstoneInput, "integration journal tombstone");
  assertNoSecretPayload(body, "integration_operation.retired_json");
  assertSafeIntegrationId(body.tombstone, "tombstone");
  if (typeof body.at !== "string" || !Number.isFinite(Date.parse(body.at))) {
    throw new IntegrationDaoError("tombstone at must be a valid timestamp");
  }
  if (typeof body.by !== "string" || body.by.length === 0) {
    throw new IntegrationDaoError("tombstone by is required");
  }
  return body as IntegrationTombstoneBody;
}

export function decodeIntegrationRecordRow(row: StateDocRow): IntegrationRecordRow {
  const parsed = JSON.parse(row.payloadJson) as StoredRecordEnvelope;
  return {
    root: parsed.root,
    clientId: parsed.client_id,
    body: parsed.body,
    generation: row.generation,
    contentSha256: row.contentSha256,
    updatedAtMs: row.updatedAtMs,
    updatedByEngine: row.updatedByEngine,
  };
}

export function decodeIntegrationOperationRow(row: StateDocRow): IntegrationOperationRow {
  const parsed = JSON.parse(row.payloadJson) as StoredOperationEnvelope;
  return {
    root: parsed.root,
    opId: parsed.op_id,
    seq: parsed.seq,
    phase: parsed.phase,
    body: parsed.body,
    retiredJson: parsed.retired_json,
    generation: row.generation,
    contentSha256: row.contentSha256,
    updatedAtMs: row.updatedAtMs,
    updatedByEngine: row.updatedByEngine,
  };
}

export function listIntegrationRecordsOnDb(db: Database, root?: string): IntegrationRecordRow[] {
  const rows = root === undefined
    ? listStateDocs(db, INTEGRATION_RECORD_STORE_ID)
    : listStateDocsByPrefix(db, INTEGRATION_RECORD_STORE_ID, ...integrationRootBounds(normalizeIntegrationRoot(root)));
  return rows.map(decodeIntegrationRecordRow);
}

export function listIntegrationOperationsOnDb(db: Database, root: string): IntegrationOperationRow[] {
  const normRoot = normalizeIntegrationRoot(root);
  return listStateDocsByPrefix(db, INTEGRATION_OPERATION_STORE_ID, ...integrationRootBounds(normRoot))
    .map(decodeIntegrationOperationRow)
    .sort((a, b) => a.seq - b.seq || a.opId.localeCompare(b.opId));
}
