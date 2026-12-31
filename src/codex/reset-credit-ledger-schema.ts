import type { CodexResetCreditConsumeCode, CodexReservedOperationId } from "./reset-credit-recovery";

export const MAX_RESET_CREDIT_OPERATION_ACCOUNTS = 128;
export const MAX_MANUAL_RESET_CREDIT_OPERATION_IDS = 4_096;
export const MANUAL_RESET_CREDIT_HISTORY_HIGH_WATER_MARK = Math.ceil(MAX_MANUAL_RESET_CREDIT_OPERATION_IDS * 0.9);
export const ACCOUNT_KEY_PATTERN = /^[0-9a-f]{64}$/;

export const TERMINAL_STATE_BY_CODE: Readonly<Record<CodexResetCreditConsumeCode, "confirmed" | "stopped">> = Object.freeze({
  reset: "confirmed",
  already_redeemed: "confirmed",
  nothing_to_reset: "stopped",
  no_credit: "stopped",
});
export const STATES: ReadonlySet<string> = new Set(["pending", "ambiguous", "confirmed", "stopped"]);

export type ResetCreditOperationState = "pending" | "ambiguous" | "confirmed" | "stopped";
export type ResetCreditOperationKind = "recovery" | "manual";

export type ResetCreditOperationRecord = Readonly<{
  accountKey: string;
  operationKind: ResetCreditOperationKind;
  credentialGeneration?: number;
  exhaustionGeneration?: number;
  operationId: string;
  joinedOperationId?: string;
  state: ResetCreditOperationState;
  code?: CodexResetCreditConsumeCode;
  createdAt: number;
  updatedAt: number;
}>;

export type ResetCreditOperationRow = {
  account_key: unknown;
  operation_kind: unknown;
  credential_generation: unknown;
  exhaustion_generation: unknown;
  operation_id: unknown;
  joined_operation_id: unknown;
  state: unknown;
  code: unknown;
  created_at: unknown;
  updated_at: unknown;
};

export type ManualResetCreditOperationIdRecord = Readonly<{
  operationId: string;
  accountKey: string;
  canonicalOperationId: string;
  terminalCode?: CodexResetCreditConsumeCode;
  createdAt: number;
  updatedAt: number;
}>;

export type ManualResetCreditOperationIdRow = {
  operation_id: unknown;
  account_key: unknown;
  canonical_operation_id: unknown;
  terminal_code: unknown;
  created_at: unknown;
  updated_at: unknown;
};

export type OpenResetCreditOperationResult =
  | Readonly<{ kind: "execute"; operationId: CodexReservedOperationId; resumed: boolean }>
  | Readonly<{ kind: "terminal"; operationId: CodexReservedOperationId; code: CodexResetCreditConsumeCode }>
  | Readonly<{ kind: "stale-generation" | "unresolved-prior-generation" | "capacity" | "unavailable" }>;

export type UpdateResetCreditOperationResult =
  | Readonly<{ kind: "updated" }>
  | Readonly<{ kind: "mismatch" | "unavailable" }>;

export type ManualResetCreditOperationIdentity = Readonly<{
  accountId: string;
  chatgptAccountId: string;
  operationId: string;
  /** Selected upstream credit; absent means upstream chooses. Only `open` reads it. */
  creditId?: string;
}>;

export type OpenManualResetCreditOperationResult =
  | Readonly<{ kind: "execute"; operationId: CodexReservedOperationId; resumed: boolean }>
  | Readonly<{ kind: "terminal"; operationId: CodexReservedOperationId; code: CodexResetCreditConsumeCode }>
  | Readonly<{ kind: "capacity" | "identity-mismatch" | "target-mismatch" | "target-conflict" | "unavailable" }>;

export type SchemaObjectRow = { type: unknown; name: unknown; tbl_name: unknown; sql: unknown };
export type TableListRow = { schema: unknown; name: unknown; type: unknown; ncol: unknown; wr: unknown; strict: unknown };
export type TableColumnRow = {
  cid: unknown; name: unknown; type: unknown; notnull: unknown; dflt_value: unknown; pk: unknown; hidden: unknown;
};
export type ColumnSpec = Readonly<{ name: string; type: string; notnull: number; pk: number }>;

export const TABLE_NAME = "reset_credit_operations";
export const DOWNGRADE_BARRIER_NAME = "reset_credit_selected_guard";
export const CREATE_DOWNGRADE_BARRIER = `CREATE INDEX ${DOWNGRADE_BARRIER_NAME} ON ${TABLE_NAME}(account_key)`;

// Byte-for-byte canonical DDL strings compared against main.sqlite_schema.sql.
export const CREATE_TABLE = `CREATE TABLE main.reset_credit_operations (
    account_key TEXT PRIMARY KEY,
    operation_kind TEXT NOT NULL CHECK (operation_kind IN ('recovery', 'manual')),
    credential_generation INTEGER,
    exhaustion_generation INTEGER,
    operation_id TEXT NOT NULL,
    joined_operation_id TEXT,
    state TEXT NOT NULL,
    code TEXT,
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    CHECK (
      (operation_kind = 'recovery'
        AND credential_generation IS NOT NULL AND credential_generation >= 0
        AND exhaustion_generation IS NOT NULL AND exhaustion_generation >= 0
        AND joined_operation_id IS NULL)
      OR
      (operation_kind = 'manual'
        AND credential_generation IS NULL AND exhaustion_generation IS NULL)
    ),
    CHECK (joined_operation_id IS NULL OR joined_operation_id <> operation_id)
  ) STRICT, WITHOUT ROWID`;
export const EXPECTED_SCHEMA_SQL = CREATE_TABLE.replace("main.", "");

export const MANUAL_ID_TABLE_NAME = "reset_credit_manual_operation_ids";
export const CREATE_MANUAL_ID_TABLE = `CREATE TABLE main.reset_credit_manual_operation_ids (
    operation_id TEXT PRIMARY KEY,
    account_key TEXT NOT NULL,
    canonical_operation_id TEXT NOT NULL,
    terminal_code TEXT CHECK (
      terminal_code IS NULL OR terminal_code IN (
        'reset', 'already_redeemed', 'nothing_to_reset', 'no_credit'
      )
    ),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at)
  ) STRICT, WITHOUT ROWID`;
export const EXPECTED_MANUAL_ID_SCHEMA_SQL = CREATE_MANUAL_ID_TABLE.replace("main.", "");

export const TARGET_TABLE_NAME = "reset_credit_manual_operation_targets";
export const CREATE_TARGET_TABLE = `CREATE TABLE main.reset_credit_manual_operation_targets (
    canonical_operation_id TEXT PRIMARY KEY,
    account_key TEXT NOT NULL,
    target_key TEXT NOT NULL
  ) STRICT, WITHOUT ROWID`;
export const EXPECTED_TARGET_SCHEMA_SQL = CREATE_TARGET_TABLE.replace("main.", "");

export const PRIOR_TABLE_NAME = "reset_credit_operations_legacy_v2";
export const PRIOR_CREATE_TABLE = `CREATE TABLE reset_credit_operations (
    account_key TEXT PRIMARY KEY,
    operation_kind TEXT NOT NULL CHECK (operation_kind IN ('recovery', 'manual')),
    credential_generation INTEGER,
    exhaustion_generation INTEGER,
    operation_id TEXT NOT NULL,
    state TEXT NOT NULL,
    code TEXT,
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    CHECK (
      (operation_kind = 'recovery'
        AND credential_generation IS NOT NULL AND credential_generation >= 0
        AND exhaustion_generation IS NOT NULL AND exhaustion_generation >= 0)
      OR
      (operation_kind = 'manual'
        AND credential_generation IS NULL AND exhaustion_generation IS NULL)
    )
  ) STRICT, WITHOUT ROWID`;

export const LEGACY_TABLE_NAME = "reset_credit_operations_legacy_v1";
export const LEGACY_CREATE_TABLE = `CREATE TABLE reset_credit_operations (
    account_key TEXT PRIMARY KEY,
    credential_generation INTEGER NOT NULL CHECK (credential_generation >= 0),
    exhaustion_generation INTEGER NOT NULL CHECK (exhaustion_generation >= 0),
    operation_id TEXT NOT NULL,
    state TEXT NOT NULL,
    code TEXT,
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at)
  ) STRICT, WITHOUT ROWID`;

const OPERATION_COLUMNS_SQL = "account_key, operation_kind, credential_generation, exhaustion_generation, operation_id, joined_operation_id, state, code, created_at, updated_at";
const MANUAL_ID_COLUMNS_SQL = "operation_id, account_key, canonical_operation_id, terminal_code, created_at, updated_at";

export const SELECT_TARGET = "SELECT account_key, target_key FROM main.reset_credit_manual_operation_targets WHERE canonical_operation_id = ? LIMIT 2";
export const SELECT_ALL_TARGETS = `SELECT canonical_operation_id, account_key, target_key FROM main.reset_credit_manual_operation_targets ORDER BY canonical_operation_id LIMIT ${MAX_MANUAL_RESET_CREDIT_OPERATION_IDS + 1}`;
export const INSERT_TARGET = "INSERT INTO main.reset_credit_manual_operation_targets (canonical_operation_id, account_key, target_key) VALUES (?, ?, ?)";
export const SELECT_ALL = `SELECT ${OPERATION_COLUMNS_SQL} FROM main.reset_credit_operations ORDER BY account_key LIMIT ${MAX_RESET_CREDIT_OPERATION_ACCOUNTS + 1}`;
export const SELECT_BY_KEY = `SELECT ${OPERATION_COLUMNS_SQL} FROM main.reset_credit_operations WHERE account_key = ? LIMIT 2`;
export const SELECT_KEY_BY_OPERATION_ID = "SELECT account_key FROM (SELECT account_key FROM main.reset_credit_operations WHERE operation_id = ? OR joined_operation_id = ? UNION SELECT account_key FROM main.reset_credit_manual_operation_ids WHERE operation_id = ?) LIMIT 2";
export const SELECT_ALL_MANUAL_IDS = `SELECT ${MANUAL_ID_COLUMNS_SQL} FROM main.reset_credit_manual_operation_ids ORDER BY operation_id LIMIT ${MAX_MANUAL_RESET_CREDIT_OPERATION_IDS + 1}`;
export const SELECT_BOUNDED_MANUAL_ID_COUNT = `SELECT COUNT(*) AS count FROM (SELECT 1 FROM main.reset_credit_manual_operation_ids LIMIT ${MAX_MANUAL_RESET_CREDIT_OPERATION_IDS + 1})`;
export const SELECT_DUPLICATE_RECOVERY_MANUAL_ID = "SELECT operations.operation_id FROM main.reset_credit_operations AS operations JOIN main.reset_credit_manual_operation_ids AS manual_ids ON manual_ids.operation_id = operations.operation_id WHERE operations.operation_kind = 'recovery' LIMIT 1";
export const SELECT_MANUAL_ID = `SELECT ${MANUAL_ID_COLUMNS_SQL} FROM main.reset_credit_manual_operation_ids WHERE operation_id = ? LIMIT 2`;
export const SELECT_MANUAL_IDS_BY_CANONICAL = `SELECT ${MANUAL_ID_COLUMNS_SQL} FROM main.reset_credit_manual_operation_ids WHERE account_key = ? AND canonical_operation_id = ? ORDER BY operation_id LIMIT ${MAX_MANUAL_RESET_CREDIT_OPERATION_IDS + 1}`;
export const INSERT_MANUAL_ID = `INSERT INTO main.reset_credit_manual_operation_ids (${MANUAL_ID_COLUMNS_SQL}) VALUES (?, ?, ?, ?, ?, ?)`;
export const SETTLE_MANUAL_IDS = "UPDATE main.reset_credit_manual_operation_ids SET terminal_code = ?, updated_at = ? WHERE account_key = ? AND canonical_operation_id = ? AND (terminal_code IS NULL OR terminal_code = ?)";
export const INSERT_RECORD = `INSERT INTO main.reset_credit_operations (${OPERATION_COLUMNS_SQL}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
export const REPLACE_RECORD = "UPDATE main.reset_credit_operations SET operation_kind = ?, credential_generation = ?, exhaustion_generation = ?, operation_id = ?, joined_operation_id = ?, state = ?, code = ?, created_at = ?, updated_at = ? WHERE account_key = ?";
export const UPDATE_RECORD = "UPDATE main.reset_credit_operations SET state = ?, code = ?, updated_at = ? WHERE account_key = ? AND operation_kind = ? AND operation_id = ? AND credential_generation IS ? AND exhaustion_generation IS ?";
export const JOIN_MANUAL_OPERATION = "UPDATE main.reset_credit_operations SET joined_operation_id = ?, updated_at = ? WHERE account_key = ? AND operation_kind = 'manual' AND operation_id = ? AND joined_operation_id IS NULL AND state IN ('pending', 'ambiguous')";
export const TOUCH_MANUAL_OPERATION = "UPDATE main.reset_credit_operations SET updated_at = ? WHERE account_key = ? AND operation_kind = 'manual' AND operation_id = ? AND joined_operation_id IS NOT NULL AND state IN ('pending', 'ambiguous')";

const col = (name: string, type: string, notnull = 1, pk = 0): ColumnSpec => Object.freeze({ name, type, notnull, pk });
const OP_TAIL_COLUMNS: readonly ColumnSpec[] = [
  col("state", "TEXT"), col("code", "TEXT", 0), col("created_at", "INTEGER"), col("updated_at", "INTEGER"),
];

export const EXPECTED_COLUMNS = Object.freeze([
  col("account_key", "TEXT", 1, 1), col("operation_kind", "TEXT"), col("credential_generation", "INTEGER", 0),
  col("exhaustion_generation", "INTEGER", 0), col("operation_id", "TEXT"), col("joined_operation_id", "TEXT", 0),
  ...OP_TAIL_COLUMNS,
]);
export const MANUAL_ID_COLUMNS = Object.freeze([
  col("operation_id", "TEXT", 1, 1), col("account_key", "TEXT"), col("canonical_operation_id", "TEXT"),
  col("terminal_code", "TEXT", 0), col("created_at", "INTEGER"), col("updated_at", "INTEGER"),
]);
export const TARGET_COLUMNS = Object.freeze([
  col("canonical_operation_id", "TEXT", 1, 1), col("account_key", "TEXT"), col("target_key", "TEXT"),
]);
export const LEGACY_COLUMNS = Object.freeze([
  col("account_key", "TEXT", 1, 1), col("credential_generation", "INTEGER"),
  col("exhaustion_generation", "INTEGER"), col("operation_id", "TEXT"), ...OP_TAIL_COLUMNS,
]);
export const PRIOR_COLUMNS = Object.freeze([
  col("account_key", "TEXT", 1, 1), col("operation_kind", "TEXT"), col("credential_generation", "INTEGER", 0),
  col("exhaustion_generation", "INTEGER", 0), col("operation_id", "TEXT"), ...OP_TAIL_COLUMNS,
]);
