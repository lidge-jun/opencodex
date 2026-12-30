import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { isValidCodexAccountId, MAIN_CODEX_ACCOUNT_ID } from "./account-id";
import {
  ACCOUNT_KEY_PATTERN, INSERT_MANUAL_ID, INSERT_RECORD, REPLACE_RECORD, SELECT_BY_KEY,
  SELECT_KEY_BY_OPERATION_ID, SELECT_MANUAL_ID, STATES, TERMINAL_STATE_BY_CODE,
  type ManualResetCreditOperationIdRecord, type ManualResetCreditOperationIdRow,
  type ManualResetCreditOperationIdentity, type ResetCreditOperationRecord,
  type ResetCreditOperationRow, type ResetCreditOperationState,
} from "./reset-credit-ledger-schema";
import {
  compareCodexResetCreditRecoveryGenerationOrder, isCodexResetCreditId, isCodexResetCreditOperationId,
  type CodexResetCreditConsumeCode, type CodexResetCreditRecoveryGeneration,
} from "./reset-credit-recovery";

function sha256Domain(domain: string, value: string): string {
  return createHash("sha256").update(`${domain}\0${value}`).digest("hex");
}

export function accountKey(accountId: string): string {
  return sha256Domain("codex-reset-credit-operation", accountId);
}

export function manualPhysicalAccountKey(chatgptAccountId: string): string {
  const normalized = chatgptAccountId.trim();
  if (!normalized) throw new TypeError("invalid manual reset-credit credential identity");
  return sha256Domain("codex-reset-credit-manual-physical", normalized);
}

/** Digest of the selected credit, or undefined when upstream chooses. */
export function manualTargetKey(identity: ManualResetCreditOperationIdentity): string | undefined {
  const creditId = (identity as unknown as Record<string, unknown>).creditId;
  if (creditId === undefined) return undefined;
  if (!isCodexResetCreditId(creditId)) throw new TypeError("invalid manual reset-credit credit id");
  return sha256Domain("codex-reset-credit-manual-target", creditId);
}

export function assertValidTimestamp(now: number): void {
  if (!Number.isSafeInteger(now) || now < 0) throw new TypeError("invalid reset-credit operation timestamp");
}

export function isGenerationNumber(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

export function isConsumeCode(value: unknown): value is CodexResetCreditConsumeCode {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(TERMINAL_STATE_BY_CODE, value);
}

export function snapshotManualIdentity(identity: ManualResetCreditOperationIdentity): {
  accountKey: string;
  operationId: string;
} {
  if (!identity || typeof identity !== "object" || Array.isArray(identity)) {
    throw new TypeError("manual reset-credit identity must be an object");
  }
  const value = identity as unknown as Record<string, unknown>;
  const hasOwn = Object.prototype.hasOwnProperty;
  if (!hasOwn.call(value, "accountId") || !hasOwn.call(value, "chatgptAccountId") || !hasOwn.call(value, "operationId")) {
    throw new TypeError("manual reset-credit identity fields must be own properties");
  }
  const { accountId, chatgptAccountId, operationId } = value;
  if (!isCodexResetCreditOperationId(operationId)) throw new TypeError("invalid manual reset-credit operation id");
  if (typeof accountId !== "string" || (accountId !== MAIN_CODEX_ACCOUNT_ID && !isValidCodexAccountId(accountId))) {
    throw new TypeError("invalid manual reset-credit account");
  }
  if (typeof chatgptAccountId !== "string") throw new TypeError("invalid manual reset-credit credential identity");
  return Object.freeze({ accountKey: manualPhysicalAccountKey(chatgptAccountId), operationId });
}

export function parseRecord(row: ResetCreditOperationRow | null): ResetCreditOperationRecord | undefined {
  if (!row) return undefined;
  const { state, code, joined_operation_id: joinedOperationId } = row;
  if (typeof row.account_key !== "string" || !ACCOUNT_KEY_PATTERN.test(row.account_key)
    || (row.operation_kind !== "recovery" && row.operation_kind !== "manual")
    || !isCodexResetCreditOperationId(row.operation_id)
    || (joinedOperationId !== null && (!isCodexResetCreditOperationId(joinedOperationId) || joinedOperationId === row.operation_id))
    || typeof state !== "string" || !STATES.has(state)
    || !isGenerationNumber(row.created_at) || !isGenerationNumber(row.updated_at) || row.updated_at < row.created_at) {
    return undefined;
  }
  const recovery = row.operation_kind === "recovery";
  const manual = row.operation_kind === "manual";
  if (recovery !== (isGenerationNumber(row.credential_generation) && isGenerationNumber(row.exhaustion_generation))
    || manual !== (row.credential_generation === null && row.exhaustion_generation === null)
    || (recovery && joinedOperationId !== null)) {
    return undefined;
  }
  const terminal = state === "confirmed" || state === "stopped";
  if (!terminal && code !== null) return undefined;
  const terminalState = isConsumeCode(code) ? TERMINAL_STATE_BY_CODE[code] : undefined;
  if (terminal !== (terminalState !== undefined) || (terminal && state !== terminalState)) return undefined;
  return Object.freeze({
    accountKey: row.account_key,
    operationKind: row.operation_kind,
    ...(recovery ? { credentialGeneration: row.credential_generation as number, exhaustionGeneration: row.exhaustion_generation as number } : {}),
    operationId: row.operation_id,
    ...(joinedOperationId === null ? {} : { joinedOperationId }),
    state: state as ResetCreditOperationState,
    ...(terminal ? { code: code as CodexResetCreditConsumeCode } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

export function parseManualIdRecord(row: ManualResetCreditOperationIdRow | null): ManualResetCreditOperationIdRecord | undefined {
  if (!row) return undefined;
  const terminalCode = row.terminal_code;
  if (!isCodexResetCreditOperationId(row.operation_id)
    || typeof row.account_key !== "string" || !ACCOUNT_KEY_PATTERN.test(row.account_key)
    || !isCodexResetCreditOperationId(row.canonical_operation_id)
    || (terminalCode !== null && !isConsumeCode(terminalCode))
    || !isGenerationNumber(row.created_at) || !isGenerationNumber(row.updated_at) || row.updated_at < row.created_at) {
    return undefined;
  }
  return Object.freeze({
    operationId: row.operation_id,
    accountKey: row.account_key,
    canonicalOperationId: row.canonical_operation_id,
    ...(terminalCode === null ? {} : { terminalCode }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function readSingleRow<Row, Parsed>(
  database: Database,
  sql: string,
  param: string,
  parse: (row: Row | null) => Parsed | undefined,
  duplicateError: string,
  invalidError: string,
): Parsed | undefined {
  const rows = database.query<Row, [string]>(sql).all(param);
  if (rows.length > 1) throw new Error(duplicateError);
  const row = rows[0];
  const parsed = parse(row ?? null);
  if (row && !parsed) throw new Error(invalidError);
  return parsed;
}

export function readRecord(database: Database, key: string): ResetCreditOperationRecord | undefined {
  return readSingleRow(database, SELECT_BY_KEY, key, parseRecord, "duplicate reset-credit operation records", "invalid reset-credit operation record");
}

export function readManualIdRecord(database: Database, operationId: string): ManualResetCreditOperationIdRecord | undefined {
  return readSingleRow(database, SELECT_MANUAL_ID, operationId, parseManualIdRecord, "duplicate manual reset-credit operation ids", "invalid manual reset-credit operation identity");
}

function sameManualIdRecord(left: ManualResetCreditOperationIdRecord, right: ManualResetCreditOperationIdRecord): boolean {
  return left.operationId === right.operationId && left.accountKey === right.accountKey
    && left.canonicalOperationId === right.canonicalOperationId && left.terminalCode === right.terminalCode
    && left.createdAt === right.createdAt && left.updatedAt === right.updatedAt;
}

export function insertManualIdRecord(database: Database, record: ManualResetCreditOperationIdRecord): void {
  const result = database.query(INSERT_MANUAL_ID).run(
    record.operationId, record.accountKey, record.canonicalOperationId, record.terminalCode ?? null, record.createdAt, record.updatedAt,
  );
  if (result.changes !== 1) throw new Error("manual reset-credit operation identity insert failed");
  const stored = readManualIdRecord(database, record.operationId);
  if (!stored || !sameManualIdRecord(stored, record)) throw new Error("manual reset-credit operation identity write did not persist");
}

export function operationOwner(database: Database, operationId: string): string | undefined {
  const rows = database.query<{ account_key: unknown }, [string, string, string]>(SELECT_KEY_BY_OPERATION_ID).all(operationId, operationId, operationId);
  if (rows.length > 1) throw new Error("duplicate reset-credit operation ids");
  const owner = rows[0]?.account_key;
  if (owner !== undefined && (typeof owner !== "string" || !ACCOUNT_KEY_PATTERN.test(owner))) {
    throw new Error("invalid reset-credit operation owner");
  }
  return owner;
}

function sameRecord(left: ResetCreditOperationRecord, right: ResetCreditOperationRecord): boolean {
  return left.accountKey === right.accountKey && left.operationKind === right.operationKind
    && left.credentialGeneration === right.credentialGeneration && left.exhaustionGeneration === right.exhaustionGeneration
    && left.operationId === right.operationId && left.joinedOperationId === right.joinedOperationId
    && left.state === right.state && left.code === right.code
    && left.createdAt === right.createdAt && left.updatedAt === right.updatedAt;
}

export function assertStoredRecord(database: Database, expected: ResetCreditOperationRecord): void {
  const stored = readRecord(database, expected.accountKey);
  if (!stored || !sameRecord(stored, expected)) throw new Error("reset-credit operation write did not persist the expected record");
}

export function writeOperationRecord(
  database: Database,
  record: ResetCreditOperationRecord,
  replaceCurrent: boolean,
  lostOwnershipError: string,
): void {
  const values = [
    record.operationKind, record.credentialGeneration ?? null, record.exhaustionGeneration ?? null,
    record.operationId, record.joinedOperationId ?? null, record.state, record.code ?? null, record.createdAt, record.updatedAt,
  ] as const;
  const result = replaceCurrent
    ? database.query(REPLACE_RECORD).run(...values, record.accountKey)
    : database.query(INSERT_RECORD).run(record.accountKey, ...values);
  if (result.changes !== 1) throw new Error(lostOwnershipError);
  assertStoredRecord(database, record);
}

export function compareGeneration(record: ResetCreditOperationRecord, generation: CodexResetCreditRecoveryGeneration): -1 | 0 | 1 {
  return compareCodexResetCreditRecoveryGenerationOrder({
    accountId: generation.accountId,
    credentialGeneration: record.credentialGeneration!,
    exhaustionGeneration: record.exhaustionGeneration!,
  }, generation);
}

export const isTerminal = (record: ResetCreditOperationRecord): boolean => record.state === "confirmed" || record.state === "stopped";

export function toAmbiguousRecord(record: ResetCreditOperationRecord, now: number): ResetCreditOperationRecord | undefined {
  if (isTerminal(record)) return undefined;
  return Object.freeze({ ...record, state: "ambiguous", code: undefined, updatedAt: Math.max(record.updatedAt, now) });
}

export function toSettledRecord(
  record: ResetCreditOperationRecord,
  code: CodexResetCreditConsumeCode,
  now: number,
): ResetCreditOperationRecord | undefined {
  if (isTerminal(record)) return record.code === code ? record : undefined;
  return Object.freeze({ ...record, state: TERMINAL_STATE_BY_CODE[code], code, updatedAt: Math.max(record.updatedAt, now) });
}
