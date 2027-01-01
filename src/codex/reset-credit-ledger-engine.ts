import { chmodSync } from "node:fs";
import { dirname } from "node:path";
import { Database } from "bun:sqlite";
import { NestedConfigMutationError, prepareConfigMutationDatabasePathForWrite } from "../config";
import { assertWriterEpoch } from "../runtime/home-lease";
import { initializeConfigGeneration } from "./generation";
import {
  assertStoredRecord, insertManualIdRecord, isTerminal, parseManualIdRecord, parseRecord, readRecord,
} from "./reset-credit-ledger-records";
import {
  ACCOUNT_KEY_PATTERN, CREATE_DOWNGRADE_BARRIER, CREATE_MANUAL_ID_TABLE, CREATE_TABLE, CREATE_TARGET_TABLE,
  DOWNGRADE_BARRIER_NAME, EXPECTED_COLUMNS, EXPECTED_MANUAL_ID_SCHEMA_SQL, EXPECTED_SCHEMA_SQL,
  EXPECTED_TARGET_SCHEMA_SQL, LEGACY_COLUMNS, LEGACY_CREATE_TABLE, LEGACY_TABLE_NAME, MANUAL_ID_COLUMNS,
  MANUAL_ID_TABLE_NAME, MAX_MANUAL_RESET_CREDIT_OPERATION_IDS, MAX_RESET_CREDIT_OPERATION_ACCOUNTS,
  PRIOR_COLUMNS, PRIOR_CREATE_TABLE, PRIOR_TABLE_NAME, SELECT_ALL, SELECT_ALL_MANUAL_IDS, SELECT_ALL_TARGETS,
  SELECT_BOUNDED_MANUAL_ID_COUNT, SELECT_DUPLICATE_RECOVERY_MANUAL_ID, TABLE_NAME, TARGET_COLUMNS,
  TARGET_TABLE_NAME, UPDATE_RECORD, type ColumnSpec, type ManualResetCreditOperationIdRecord,
  type ManualResetCreditOperationIdRow, type ResetCreditOperationKind, type ResetCreditOperationRecord,
  type ResetCreditOperationRow, type SchemaObjectRow, type TableColumnRow, type TableListRow,
  type UpdateResetCreditOperationResult,
} from "./reset-credit-ledger-schema";
import { isCodexResetCreditOperationId } from "./reset-credit-recovery";

type ResetCreditOperationMigrationFaultForTests = "after_first_write" | null;
let migrationFaultForTests: ResetCreditOperationMigrationFaultForTests = null;

/** @internal Test-only fault injection after the first transactional migration write. */
export function setResetCreditOperationMigrationFaultForTests(fault: ResetCreditOperationMigrationFaultForTests): void {
  if (process.env.OCX_TEST_HOME_GUARD !== "1") {
    throw new Error("reset-credit operation migration faults require the repository test preload");
  }
  migrationFaultForTests = fault;
}

function assertColumnLayout(database: Database, tableName: string, expectedColumns: readonly ColumnSpec[]): void {
  const tableRows = database.query<TableListRow, []>("PRAGMA main.table_list").all().filter(row => row.name === tableName);
  if (tableRows.length !== 1) throw new Error("invalid reset-credit operation ledger table");
  const table = tableRows[0]!;
  if (table.schema !== "main" || table.type !== "table" || table.ncol !== expectedColumns.length || table.wr !== 1 || table.strict !== 1) {
    throw new Error("invalid reset-credit operation ledger table");
  }
  const columns = database.query<TableColumnRow, []>(`PRAGMA main.table_xinfo(${tableName})`).all();
  if (columns.length !== expectedColumns.length) throw new Error("invalid reset-credit operation ledger columns");
  for (let index = 0; index < expectedColumns.length; index += 1) {
    const actual = columns[index]!;
    const expected = expectedColumns[index]!;
    if (actual.cid !== index || actual.name !== expected.name || actual.type !== expected.type
      || actual.notnull !== expected.notnull || actual.dflt_value !== null
      || actual.pk !== expected.pk || actual.hidden !== 0) {
      throw new Error("invalid reset-credit operation ledger columns");
    }
  }
}

function assertNoLedgerTriggers(database: Database, tableName: string): void {
  const query = "SELECT name FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ? COLLATE NOCASE LIMIT 1";
  const tempQuery = "SELECT name FROM temp.sqlite_schema WHERE type = 'trigger' AND tbl_name = ? COLLATE NOCASE LIMIT 1";
  if (database.query<{ name: unknown }, [string]>(query).get(tableName)
    || database.query<{ name: unknown }, [string]>(tempQuery).get(tableName)) {
    throw new Error("reset-credit operation ledger triggers are forbidden");
  }
}

function isExactTableSchema(
  database: Database,
  schema: SchemaObjectRow,
  expectedSql: string,
  columns: readonly ColumnSpec[],
): boolean {
  if (schema.type !== "table" || schema.name !== TABLE_NAME || schema.tbl_name !== TABLE_NAME || schema.sql !== expectedSql) {
    return false;
  }
  try {
    assertColumnLayout(database, TABLE_NAME, columns);
    assertNoLedgerTriggers(database, TABLE_NAME);
    return true;
  } catch {
    return false;
  }
}

function migratePrimaryTable(
  database: Database,
  spec: { columns: readonly ColumnSpec[]; tempTable: string; selectSql: string; insertSelectSql: string; defaultKind?: "recovery" },
): void {
  assertColumnLayout(database, TABLE_NAME, spec.columns);
  assertNoLedgerTriggers(database, TABLE_NAME);
  const rows = database.query<Record<string, unknown>, []>(spec.selectSql).all();
  if (rows.length > MAX_RESET_CREDIT_OPERATION_ACCOUNTS) throw new Error("invalid reset-credit operation ledger capacity");
  const keys = new Set<string>();
  const operations = new Set<string>();
  for (const row of rows) {
    const normalized = {
      ...row,
      ...(spec.defaultKind ? { operation_kind: spec.defaultKind } : {}),
      joined_operation_id: null,
    } as ResetCreditOperationRow;
    const record = parseRecord(normalized);
    if (!record || keys.has(record.accountKey) || operations.has(record.operationId)) {
      throw new Error("invalid reset-credit operation ledger state");
    }
    keys.add(record.accountKey);
    operations.add(record.operationId);
  }
  database.exec(`ALTER TABLE main.${TABLE_NAME} RENAME TO ${spec.tempTable}`);
  if (migrationFaultForTests === "after_first_write") throw new Error("synthetic reset-credit operation migration failure");
  database.exec(CREATE_TABLE);
  database.exec(`INSERT INTO main.${TABLE_NAME} (account_key, operation_kind, credential_generation, exhaustion_generation, operation_id, joined_operation_id, state, code, created_at, updated_at) ${spec.insertSelectSql}`);
  database.exec(`DROP TABLE main.${spec.tempTable}`);
}

type PrimaryTableInitialization = "created" | "migrated" | "existing";

function selectSchemaObjects(database: Database, tableName: string): SchemaObjectRow[] {
  return database.query<SchemaObjectRow, [string, string]>(
    "SELECT type, name, tbl_name, sql FROM main.sqlite_schema WHERE name = ? COLLATE NOCASE OR tbl_name = ? COLLATE NOCASE ORDER BY type, name LIMIT 4",
  ).all(tableName, tableName);
}

function assertCanonicalTable(database: Database): PrimaryTableInitialization {
  const schemaObjects = selectSchemaObjects(database, TABLE_NAME);
  const barriers = schemaObjects.filter(row => row.name === DOWNGRADE_BARRIER_NAME);
  if (barriers.length > 1 || barriers.some(row => row.type !== "index" || row.tbl_name !== TABLE_NAME || row.sql !== CREATE_DOWNGRADE_BARRIER)) {
    throw new Error("invalid reset-credit downgrade barrier");
  }
  const schemaRows = schemaObjects.filter(row => row.name !== DOWNGRADE_BARRIER_NAME);
  let initialization: PrimaryTableInitialization;
  if (schemaRows.length === 0) {
    database.exec(CREATE_TABLE);
    initialization = "created";
  } else if (schemaRows.length === 1 && isExactTableSchema(database, schemaRows[0]!, LEGACY_CREATE_TABLE, LEGACY_COLUMNS)) {
    migratePrimaryTable(database, {
      columns: LEGACY_COLUMNS,
      tempTable: LEGACY_TABLE_NAME,
      defaultKind: "recovery",
      selectSql: `SELECT account_key, credential_generation, exhaustion_generation, operation_id, state, code, created_at, updated_at FROM main.reset_credit_operations ORDER BY account_key LIMIT ${MAX_RESET_CREDIT_OPERATION_ACCOUNTS + 1}`,
      insertSelectSql: `SELECT account_key, 'recovery', credential_generation, exhaustion_generation, operation_id, NULL, state, code, created_at, updated_at FROM main.${LEGACY_TABLE_NAME}`,
    });
    initialization = "migrated";
  } else if (schemaRows.length === 1 && isExactTableSchema(database, schemaRows[0]!, PRIOR_CREATE_TABLE, PRIOR_COLUMNS)) {
    migratePrimaryTable(database, {
      columns: PRIOR_COLUMNS,
      tempTable: PRIOR_TABLE_NAME,
      selectSql: `SELECT account_key, operation_kind, credential_generation, exhaustion_generation, operation_id, state, code, created_at, updated_at FROM main.reset_credit_operations ORDER BY account_key LIMIT ${MAX_RESET_CREDIT_OPERATION_ACCOUNTS + 1}`,
      insertSelectSql: `SELECT account_key, operation_kind, credential_generation, exhaustion_generation, operation_id, NULL, state, code, created_at, updated_at FROM main.${PRIOR_TABLE_NAME}`,
    });
    initialization = "migrated";
  } else if (schemaRows.length !== 1 || schemaRows[0]?.type !== "table" || schemaRows[0]?.name !== TABLE_NAME
    || schemaRows[0]?.tbl_name !== TABLE_NAME || schemaRows[0]?.sql !== EXPECTED_SCHEMA_SQL) {
    throw new Error("invalid reset-credit operation ledger schema");
  } else {
    initialization = "existing";
  }
  assertColumnLayout(database, TABLE_NAME, EXPECTED_COLUMNS);
  assertNoLedgerTriggers(database, TABLE_NAME);
  return initialization;
}

function ensureAuxiliaryTable(
  database: Database,
  spec: {
    tableName: string; createSql: string; expectedSql: string; columns: readonly ColumnSpec[];
    allowCreate: boolean; missingError?: string; invalidError: string;
  },
): boolean {
  const schemaRows = selectSchemaObjects(database, spec.tableName);
  let created = false;
  if (schemaRows.length === 0) {
    if (!spec.allowCreate) throw new Error(spec.missingError ?? spec.invalidError);
    database.exec(spec.createSql);
    created = true;
  } else if (schemaRows.length !== 1 || schemaRows[0]?.type !== "table" || schemaRows[0]?.name !== spec.tableName
    || schemaRows[0]?.tbl_name !== spec.tableName || schemaRows[0]?.sql !== spec.expectedSql) {
    throw new Error(spec.invalidError);
  }
  assertColumnLayout(database, spec.tableName, spec.columns);
  assertNoLedgerTriggers(database, spec.tableName);
  return created;
}

function hasSchemaObject(database: Database, name: string): boolean {
  return database.query<{ present: number }, [string, string]>(
    "SELECT 1 AS present FROM main.sqlite_schema WHERE name = ? COLLATE NOCASE OR tbl_name = ? COLLATE NOCASE LIMIT 1",
  ).get(name, name) !== null;
}

function loadAndValidatePrimaryRecords(database: Database): Map<string, ResetCreditOperationRecord> {
  const rows = database.query<ResetCreditOperationRow, []>(SELECT_ALL).all();
  if (rows.length > MAX_RESET_CREDIT_OPERATION_ACCOUNTS) throw new Error("invalid reset-credit operation ledger capacity");
  const accountKeys = new Set<string>();
  const operationIds = new Set<string>();
  const records = new Map<string, ResetCreditOperationRecord>();
  for (const row of rows) {
    const record = parseRecord(row);
    const ids = record ? [record.operationId, ...(record.joinedOperationId ? [record.joinedOperationId] : [])] : [];
    if (!record || accountKeys.has(record.accountKey) || ids.some(id => operationIds.has(id))) {
      throw new Error("invalid reset-credit operation ledger state");
    }
    accountKeys.add(record.accountKey);
    records.set(record.accountKey, record);
    for (const id of ids) operationIds.add(id);
  }
  return records;
}

function backfillManualIdRecords(database: Database, records: Map<string, ResetCreditOperationRecord>): void {
  for (const record of records.values()) {
    if (record.operationKind !== "manual") continue;
    const ids = [record.operationId, ...(record.joinedOperationId ? [record.joinedOperationId] : [])];
    for (const operationId of ids) {
      insertManualIdRecord(database, Object.freeze({
        operationId,
        accountKey: record.accountKey,
        canonicalOperationId: record.operationId,
        ...(record.code === undefined ? {} : { terminalCode: record.code }),
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      }));
    }
  }
}

function validateManualIdHistory(
  database: Database,
  records: Map<string, ResetCreditOperationRecord>,
  manualIdCount: number,
): Map<string, ManualResetCreditOperationIdRecord> {
  const manualRows = database.query<ManualResetCreditOperationIdRow, []>(SELECT_ALL_MANUAL_IDS).all();
  if (manualRows.length !== manualIdCount) throw new Error("invalid manual reset-credit operation identity state");
  const manualIds = new Map<string, ManualResetCreditOperationIdRecord>();
  for (const row of manualRows) {
    const record = parseManualIdRecord(row);
    if (!record || manualIds.has(record.operationId)) throw new Error("invalid manual reset-credit operation identity state");
    manualIds.set(record.operationId, record);
  }
  for (const record of manualIds.values()) {
    const canonical = manualIds.get(record.canonicalOperationId);
    if (!canonical || canonical.operationId !== canonical.canonicalOperationId
      || canonical.accountKey !== record.accountKey || canonical.terminalCode !== record.terminalCode) {
      throw new Error("invalid manual reset-credit operation identity state");
    }
    if (record.terminalCode === undefined) {
      const current = records.get(record.accountKey);
      if (!current || current.operationKind !== "manual" || isTerminal(current) || current.operationId !== record.canonicalOperationId) {
        throw new Error("invalid manual reset-credit operation identity state");
      }
    }
  }
  return manualIds;
}

function validateManualTargets(database: Database, manualIds: Map<string, ManualResetCreditOperationIdRecord>): void {
  const targetRows = database.query<{ canonical_operation_id: unknown; account_key: unknown; target_key: unknown }, []>(SELECT_ALL_TARGETS).all();
  if (targetRows.length > MAX_MANUAL_RESET_CREDIT_OPERATION_IDS) throw new Error("invalid manual reset-credit operation target capacity");
  for (const row of targetRows) {
    const canonical = typeof row.canonical_operation_id === "string" ? manualIds.get(row.canonical_operation_id) : undefined;
    if (!canonical || canonical.canonicalOperationId !== canonical.operationId || canonical.accountKey !== row.account_key
      || typeof row.target_key !== "string" || !ACCOUNT_KEY_PATTERN.test(row.target_key)) {
      throw new Error("invalid manual reset-credit operation target state");
    }
  }
}

function validatePrimaryManualLinks(
  records: Map<string, ResetCreditOperationRecord>,
  manualIds: Map<string, ManualResetCreditOperationIdRecord>,
): void {
  for (const record of records.values()) {
    if (record.operationKind === "recovery") {
      if (manualIds.has(record.operationId)) throw new Error("duplicate reset-credit operation ids");
      continue;
    }
    const expectedIds = [record.operationId, ...(record.joinedOperationId ? [record.joinedOperationId] : [])];
    for (const operationId of expectedIds) {
      const identity = manualIds.get(operationId);
      if (!identity || identity.accountKey !== record.accountKey
        || identity.canonicalOperationId !== record.operationId || identity.terminalCode !== record.code) {
        throw new Error("invalid manual reset-credit operation identity state");
      }
    }
  }
}

function initializeTable(database: Database, validationScope: ResetCreditOperationKind): Readonly<{ recordCount: number; manualIdCount: number }> {
  const manualSchemaPresentBefore = hasSchemaObject(database, MANUAL_ID_TABLE_NAME);
  const targetSchemaPresentBefore = hasSchemaObject(database, TARGET_TABLE_NAME);
  const primaryInitialization = assertCanonicalTable(database);
  if (primaryInitialization !== "existing" && (manualSchemaPresentBefore || targetSchemaPresentBefore)) {
    throw new Error("invalid partial reset-credit operation ledger schema");
  }
  const records = loadAndValidatePrimaryRecords(database);
  const manualTableCreated = ensureAuxiliaryTable(database, {
    tableName: MANUAL_ID_TABLE_NAME, createSql: CREATE_MANUAL_ID_TABLE, expectedSql: EXPECTED_MANUAL_ID_SCHEMA_SQL,
    columns: MANUAL_ID_COLUMNS, allowCreate: primaryInitialization !== "existing",
    missingError: "missing manual reset-credit operation identity schema", invalidError: "invalid manual reset-credit operation identity schema",
  });
  ensureAuxiliaryTable(database, {
    tableName: TARGET_TABLE_NAME, createSql: CREATE_TARGET_TABLE, expectedSql: EXPECTED_TARGET_SCHEMA_SQL,
    columns: TARGET_COLUMNS, allowCreate: true, invalidError: "invalid manual reset-credit operation target schema",
  });
  if (manualTableCreated) backfillManualIdRecords(database, records);
  const manualIdCount = database.query<{ count: unknown }, []>(SELECT_BOUNDED_MANUAL_ID_COUNT).get()?.count;
  if (typeof manualIdCount !== "number" || !Number.isSafeInteger(manualIdCount) || manualIdCount < 0
    || manualIdCount > MAX_MANUAL_RESET_CREDIT_OPERATION_IDS) {
    throw new Error("invalid manual reset-credit operation identity capacity");
  }
  if (validationScope === "recovery") {
    if (database.query<{ operation_id: unknown }, []>(SELECT_DUPLICATE_RECOVERY_MANUAL_ID).get()) {
      throw new Error("duplicate reset-credit operation ids");
    }
    return Object.freeze({ recordCount: records.size, manualIdCount });
  }
  const manualIds = validateManualIdHistory(database, records, manualIdCount);
  validateManualTargets(database, manualIds);
  validatePrimaryManualLinks(records, manualIds);
  return Object.freeze({ recordCount: records.size, manualIdCount });
}

function isThenable(value: unknown): boolean {
  return (typeof value === "object" && value !== null) || typeof value === "function"
    ? typeof (value as { then?: unknown }).then === "function"
    : false;
}

type Synchronous<T> = T extends PromiseLike<unknown> ? never : T;

// Keep the downgrade barrier index precisely while a selected manual operation is unresolved.
function synchronizeDowngradeBarrier(database: Database): void {
  const unresolved = database.query(
    "SELECT 1 FROM main.reset_credit_operations AS operations JOIN main.reset_credit_manual_operation_targets AS targets ON targets.canonical_operation_id = operations.operation_id AND targets.account_key = operations.account_key WHERE operations.operation_kind = 'manual' AND operations.state IN ('pending', 'ambiguous') LIMIT 1",
  ).get() !== null;
  const marker = database.query<SchemaObjectRow, [string]>(
    "SELECT type, name, tbl_name, sql FROM main.sqlite_schema WHERE name = ? COLLATE NOCASE",
  ).get(DOWNGRADE_BARRIER_NAME);
  if (marker && (marker.type !== "index" || marker.name !== DOWNGRADE_BARRIER_NAME
    || marker.tbl_name !== TABLE_NAME || marker.sql !== CREATE_DOWNGRADE_BARRIER)) {
    throw new Error("invalid reset-credit downgrade barrier");
  }
  const present = marker !== null;
  if (unresolved && !present) database.exec(CREATE_DOWNGRADE_BARRIER);
  if (!unresolved && present) database.exec(`DROP INDEX main.${DOWNGRADE_BARRIER_NAME}`);
}

export function withLedger<T>(
  validationScope: ResetCreditOperationKind,
  operation: (database: Database, recordCount: number, manualIdCount: number) => Synchronous<T>,
): T {
  const path = prepareConfigMutationDatabasePathForWrite();
  let database: Database | undefined;
  let transactionOpen = false;
  try {
    database = new Database(path, { create: true });
    try { chmodSync(path, 0o600); } catch { /* platform may ignore chmod */ }
    database.exec("PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 0; PRAGMA synchronous = FULL; BEGIN IMMEDIATE");
    transactionOpen = true;
    assertWriterEpoch(dirname(path), database);
    initializeConfigGeneration(database);
    const counts = initializeTable(database, validationScope);
    const value = operation(database, counts.recordCount, counts.manualIdCount);
    if (isThenable(value) || !database.inTransaction) {
      throw new Error("reset-credit operation ledger work escaped its synchronous transaction");
    }
    synchronizeDowngradeBarrier(database);
    database.exec("COMMIT");
    transactionOpen = false;
    return value;
  } catch (error) {
    if (transactionOpen) {
      try { database?.exec("ROLLBACK"); } catch { /* close still releases the write lock */ }
      transactionOpen = false;
    }
    throw error;
  } finally {
    try { database?.close(); } catch { /* operation already completed */ }
  }
}

function isLedgerBusyError(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
  const message = error instanceof Error ? error.message : "";
  return code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" || /database (?:is|table is) locked/i.test(message);
}

export function warnLedgerUnavailable(error: unknown): void {
  if (isLedgerBusyError(error)) return;
  const nested = error instanceof NestedConfigMutationError;
  // Keep warnings categorical so absolute filesystem paths never leak into logs.
  console.warn(nested
    ? "[opencodex] Reset-credit operation ledger refused a nested config mutation."
    : "[opencodex] Reset-credit operation ledger is unavailable.");
}

export function updateOperation(
  owner: Readonly<{
    accountKey: string; operationKind: ResetCreditOperationKind;
    credentialGeneration?: number; exhaustionGeneration?: number;
  }>,
  operationId: string,
  update: (record: ResetCreditOperationRecord) => ResetCreditOperationRecord | undefined,
  afterWrite?: (database: Database, updated: ResetCreditOperationRecord) => void,
): UpdateResetCreditOperationResult {
  if (!isCodexResetCreditOperationId(operationId)) return Object.freeze({ kind: "mismatch" });
  try {
    return withLedger(owner.operationKind, database => {
      const current = readRecord(database, owner.accountKey);
      if (!current || current.operationKind !== owner.operationKind
        || current.credentialGeneration !== owner.credentialGeneration
        || current.exhaustionGeneration !== owner.exhaustionGeneration
        || current.operationId !== operationId) {
        return Object.freeze({ kind: "mismatch" as const });
      }
      const updated = update(current);
      if (!updated) return Object.freeze({ kind: "mismatch" as const });
      const result = database.query(UPDATE_RECORD).run(
        updated.state, updated.code ?? null, updated.updatedAt, owner.accountKey, owner.operationKind,
        operationId, owner.credentialGeneration ?? null, owner.exhaustionGeneration ?? null,
      );
      if (result.changes !== 1) throw new Error("reset-credit operation update lost ownership");
      assertStoredRecord(database, updated);
      afterWrite?.(database, updated);
      return Object.freeze({ kind: "updated" as const });
    });
  } catch (error) {
    warnLedgerUnavailable(error);
    return Object.freeze({ kind: "unavailable" });
  }
}
