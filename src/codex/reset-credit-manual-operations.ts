import type { Database } from "bun:sqlite";
import { updateOperation, warnLedgerUnavailable, withLedger } from "./reset-credit-ledger-engine";
import {
  assertStoredRecord, assertValidTimestamp, insertManualIdRecord, isConsumeCode, isTerminal,
  manualPhysicalAccountKey, manualTargetKey, operationOwner, parseManualIdRecord, readManualIdRecord,
  readRecord, snapshotManualIdentity, toAmbiguousRecord, toSettledRecord, writeOperationRecord,
} from "./reset-credit-ledger-records";
import {
  ACCOUNT_KEY_PATTERN, INSERT_TARGET, JOIN_MANUAL_OPERATION, MANUAL_RESET_CREDIT_HISTORY_HIGH_WATER_MARK,
  MAX_MANUAL_RESET_CREDIT_OPERATION_IDS, MAX_RESET_CREDIT_OPERATION_ACCOUNTS, SELECT_MANUAL_IDS_BY_CANONICAL,
  SELECT_TARGET, SETTLE_MANUAL_IDS, TOUCH_MANUAL_OPERATION, type ManualResetCreditOperationIdRecord,
  type ManualResetCreditOperationIdRow, type ManualResetCreditOperationIdentity,
  type OpenManualResetCreditOperationResult, type ResetCreditOperationRecord,
  type UpdateResetCreditOperationResult,
} from "./reset-credit-ledger-schema";
import type { CodexResetCreditConsumeCode, CodexReservedOperationId } from "./reset-credit-recovery";

let reportedManualHistoryLevel = 0;

function reportManualHistoryCapacity(count: number): void {
  const level = count >= MAX_MANUAL_RESET_CREDIT_OPERATION_IDS
    ? MAX_MANUAL_RESET_CREDIT_OPERATION_IDS
    : count >= MANUAL_RESET_CREDIT_HISTORY_HIGH_WATER_MARK
      ? MANUAL_RESET_CREDIT_HISTORY_HIGH_WATER_MARK
      : 0;
  if (level === 0 || level <= reportedManualHistoryLevel) return;
  reportedManualHistoryLevel = level;
  try {
    console.warn(
      `[opencodex] Reset-credit manual operation history is at ${count}/${MAX_MANUAL_RESET_CREDIT_OPERATION_IDS} entries${
        level === MAX_MANUAL_RESET_CREDIT_OPERATION_IDS
          ? "; new manual operation IDs, including aliases, are disabled until a maintainer expands capacity or applies an approved retirement policy."
          : "."
      }`,
    );
  } catch { /* Count-only operational reporting must never weaken the fail-closed result. */ }
}

function readManualTargetKey(database: Database, accountKey: string, canonicalOperationId: string): string | undefined {
  const rows = database.query<{ account_key: unknown; target_key: unknown }, [string]>(SELECT_TARGET).all(canonicalOperationId);
  if (rows.length === 0) return undefined;
  const row = rows[0]!;
  if (rows.length > 1 || row.account_key !== accountKey || typeof row.target_key !== "string" || !ACCOUNT_KEY_PATTERN.test(row.target_key)) {
    throw new Error("invalid manual reset-credit operation target");
  }
  return row.target_key;
}

function admitNewManualCallerId(
  database: Database,
  owner: { accountKey: string; operationId: string },
  manualIdCount: number,
): OpenManualResetCreditOperationResult | undefined {
  if (manualIdCount >= MAX_MANUAL_RESET_CREDIT_OPERATION_IDS) return Object.freeze({ kind: "capacity" as const });
  const existingOwner = operationOwner(database, owner.operationId);
  if (existingOwner !== undefined) {
    return Object.freeze({ kind: existingOwner === owner.accountKey ? "unavailable" as const : "identity-mismatch" as const });
  }
  return undefined;
}

function reserveManualOperation(
  database: Database,
  owner: { accountKey: string; operationId: string },
  targetKey: string | undefined,
  manualIdCount: number,
  now: number,
  replaceCurrent: boolean,
): OpenManualResetCreditOperationResult {
  const rejected = admitNewManualCallerId(database, owner, manualIdCount);
  if (rejected) return rejected;
  const record: ResetCreditOperationRecord = Object.freeze({
    accountKey: owner.accountKey, operationKind: "manual", operationId: owner.operationId,
    state: "pending", createdAt: now, updatedAt: now,
  });
  writeOperationRecord(database, record, replaceCurrent, "manual reset-credit reservation lost ownership");
  insertManualIdRecord(database, Object.freeze({
    operationId: owner.operationId, accountKey: owner.accountKey, canonicalOperationId: owner.operationId,
    createdAt: now, updatedAt: now,
  }));
  if (targetKey !== undefined) {
    const inserted = database.query(INSERT_TARGET).run(owner.operationId, owner.accountKey, targetKey);
    if (inserted.changes !== 1 || readManualTargetKey(database, owner.accountKey, owner.operationId) !== targetKey) {
      throw new Error("manual reset-credit operation target write did not persist");
    }
  }
  return Object.freeze({ kind: "execute" as const, operationId: owner.operationId as CodexReservedOperationId, resumed: false });
}

function resumeKnownManualIdentity(
  database: Database,
  owner: { accountKey: string; operationId: string },
  knownIdentity: ManualResetCreditOperationIdRecord,
  targetKey: string | undefined,
): OpenManualResetCreditOperationResult {
  if (knownIdentity.accountKey !== owner.accountKey) return Object.freeze({ kind: "identity-mismatch" as const });
  if (readManualTargetKey(database, owner.accountKey, knownIdentity.canonicalOperationId) !== targetKey) {
    return Object.freeze({ kind: "target-mismatch" as const });
  }
  if (knownIdentity.terminalCode !== undefined) {
    return Object.freeze({
      kind: "terminal" as const,
      operationId: knownIdentity.canonicalOperationId as CodexReservedOperationId,
      code: knownIdentity.terminalCode,
    });
  }
  const current = readRecord(database, owner.accountKey);
  if (!current || current.operationKind !== "manual" || isTerminal(current) || current.operationId !== knownIdentity.canonicalOperationId) {
    throw new Error("manual reset-credit operation identity lost its active owner");
  }
  return Object.freeze({ kind: "execute" as const, operationId: current.operationId as CodexReservedOperationId, resumed: true });
}

function joinPendingManualOperation(
  database: Database,
  owner: { accountKey: string; operationId: string },
  current: ResetCreditOperationRecord,
  targetKey: string | undefined,
  manualIdCount: number,
  now: number,
): OpenManualResetCreditOperationResult {
  const rejected = admitNewManualCallerId(database, owner, manualIdCount);
  if (rejected) return rejected;
  if (readManualTargetKey(database, owner.accountKey, current.operationId) !== targetKey) {
    return Object.freeze({ kind: "target-conflict" as const });
  }
  insertManualIdRecord(database, Object.freeze({
    operationId: owner.operationId, accountKey: owner.accountKey, canonicalOperationId: current.operationId,
    createdAt: now, updatedAt: now,
  }));
  const joined: ResetCreditOperationRecord = Object.freeze({
    ...current,
    ...(current.joinedOperationId === undefined ? { joinedOperationId: owner.operationId } : {}),
    updatedAt: Math.max(current.updatedAt, now),
  });
  const result = current.joinedOperationId === undefined
    ? database.query(JOIN_MANUAL_OPERATION).run(owner.operationId, joined.updatedAt, owner.accountKey, current.operationId)
    : database.query(TOUCH_MANUAL_OPERATION).run(joined.updatedAt, owner.accountKey, current.operationId);
  if (result.changes !== 1) throw new Error("manual reset-credit join lost ownership");
  assertStoredRecord(database, joined);
  return Object.freeze({ kind: "execute" as const, operationId: current.operationId as CodexReservedOperationId, resumed: true });
}

export function openManualResetCreditOperation(
  identity: ManualResetCreditOperationIdentity,
  now = Date.now(),
): OpenManualResetCreditOperationResult {
  const owner = snapshotManualIdentity(identity);
  const targetKey = manualTargetKey(identity);
  assertValidTimestamp(now);
  try {
    return withLedger("manual", (database, recordCount, manualIdCount) => {
      reportManualHistoryCapacity(manualIdCount);
      const knownIdentity = readManualIdRecord(database, owner.operationId);
      if (knownIdentity) return resumeKnownManualIdentity(database, owner, knownIdentity, targetKey);
      const current = readRecord(database, owner.accountKey);
      if (current) {
        if (current.operationKind !== "manual") return Object.freeze({ kind: "unavailable" as const });
        if (!isTerminal(current)) return joinPendingManualOperation(database, owner, current, targetKey, manualIdCount, now);
        return reserveManualOperation(database, owner, targetKey, manualIdCount, now, true);
      }
      if (recordCount >= MAX_RESET_CREDIT_OPERATION_ACCOUNTS) return Object.freeze({ kind: "capacity" as const });
      return reserveManualOperation(database, owner, targetKey, manualIdCount, now, false);
    });
  } catch (error) {
    warnLedgerUnavailable(error);
    return Object.freeze({ kind: "unavailable" });
  }
}

/** Whether this physical account holds an unsettled targeted manual redemption tracked by the downgrade barrier. */
export function unresolvedTargetedResetCreditOperation(chatgptAccountId: string): "unresolved" | "clear" | "unavailable" {
  if (typeof chatgptAccountId !== "string") throw new TypeError("invalid manual reset-credit credential identity");
  const key = manualPhysicalAccountKey(chatgptAccountId);
  try {
    return withLedger("manual", database => (database.query<unknown, [string]>(
      "SELECT 1 FROM main.reset_credit_operations AS operations JOIN main.reset_credit_manual_operation_targets AS targets ON targets.canonical_operation_id = operations.operation_id AND targets.account_key = operations.account_key WHERE operations.account_key = ? AND operations.operation_kind = 'manual' AND operations.state IN ('pending', 'ambiguous') LIMIT 1",
    ).get(key) !== null ? "unresolved" as const : "clear" as const));
  } catch (error) {
    warnLedgerUnavailable(error);
    return "unavailable";
  }
}

export function markManualResetCreditOperationAmbiguous(
  identity: ManualResetCreditOperationIdentity,
  now = Date.now(),
): UpdateResetCreditOperationResult {
  const owner = snapshotManualIdentity(identity);
  assertValidTimestamp(now);
  return updateOperation({ accountKey: owner.accountKey, operationKind: "manual" }, owner.operationId, record => toAmbiguousRecord(record, now));
}

export function settleManualResetCreditOperation(
  identity: ManualResetCreditOperationIdentity,
  code: CodexResetCreditConsumeCode,
  now = Date.now(),
): UpdateResetCreditOperationResult {
  const owner = snapshotManualIdentity(identity);
  assertValidTimestamp(now);
  if (!isConsumeCode(code)) return Object.freeze({ kind: "mismatch" });
  return updateOperation(
    { accountKey: owner.accountKey, operationKind: "manual" },
    owner.operationId,
    record => toSettledRecord(record, code, now),
    (database, updated) => {
      const result = database.query(SETTLE_MANUAL_IDS).run(code, updated.updatedAt, owner.accountKey, owner.operationId, code);
      if (result.changes < 1) throw new Error("manual reset-credit terminal identity update lost ownership");
      const rows = database.query<ManualResetCreditOperationIdRow, [string, string]>(SELECT_MANUAL_IDS_BY_CANONICAL).all(owner.accountKey, owner.operationId);
      if (rows.length < 1 || rows.length > MAX_MANUAL_RESET_CREDIT_OPERATION_IDS) {
        throw new Error("invalid manual reset-credit terminal identity set");
      }
      for (const row of rows) {
        const stored = parseManualIdRecord(row);
        if (!stored || stored.accountKey !== owner.accountKey || stored.canonicalOperationId !== owner.operationId
          || stored.terminalCode !== code || stored.updatedAt !== updated.updatedAt) {
          throw new Error("manual reset-credit terminal identity write did not persist");
        }
      }
    },
  );
}
