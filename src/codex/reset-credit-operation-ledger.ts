import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import {
  setResetCreditOperationMigrationFaultForTests, updateOperation, warnLedgerUnavailable, withLedger,
} from "./reset-credit-ledger-engine";
import {
  accountKey, assertValidTimestamp, compareGeneration, isConsumeCode, isTerminal, operationOwner,
  readRecord, toAmbiguousRecord, toSettledRecord, writeOperationRecord,
} from "./reset-credit-ledger-records";
import {
  MAX_MANUAL_RESET_CREDIT_OPERATION_IDS, MAX_RESET_CREDIT_OPERATION_ACCOUNTS,
  type ManualResetCreditOperationIdentity, type OpenManualResetCreditOperationResult,
  type OpenResetCreditOperationResult, type ResetCreditOperationRecord, type UpdateResetCreditOperationResult,
} from "./reset-credit-ledger-schema";
import {
  markManualResetCreditOperationAmbiguous, openManualResetCreditOperation,
  settleManualResetCreditOperation, unresolvedTargetedResetCreditOperation,
} from "./reset-credit-manual-operations";
import {
  isCodexResetCreditOperationId, snapshotCodexResetCreditRecoveryGeneration,
  type CodexResetCreditConsumeCode, type CodexResetCreditRecoveryGeneration, type CodexReservedOperationId,
} from "./reset-credit-recovery";

export {
  MAX_MANUAL_RESET_CREDIT_OPERATION_IDS,
  MAX_RESET_CREDIT_OPERATION_ACCOUNTS,
  markManualResetCreditOperationAmbiguous,
  openManualResetCreditOperation,
  setResetCreditOperationMigrationFaultForTests,
  settleManualResetCreditOperation,
  unresolvedTargetedResetCreditOperation,
};
export type {
  ManualResetCreditOperationIdentity,
  OpenManualResetCreditOperationResult,
  OpenResetCreditOperationResult,
  UpdateResetCreditOperationResult,
};

function evaluateExistingRecoveryRecord(
  current: ResetCreditOperationRecord,
  generationSnapshot: CodexResetCreditRecoveryGeneration,
): OpenResetCreditOperationResult | undefined {
  if (current.operationKind !== "recovery") return Object.freeze({ kind: "unresolved-prior-generation" as const });
  const comparison = compareGeneration(current, generationSnapshot);
  if (comparison > 0) return Object.freeze({ kind: "stale-generation" as const });
  if (comparison === 0) {
    if (isTerminal(current)) {
      return Object.freeze({ kind: "terminal" as const, operationId: current.operationId as CodexReservedOperationId, code: current.code! });
    }
    return Object.freeze({ kind: "execute" as const, operationId: current.operationId as CodexReservedOperationId, resumed: true });
  }
  if (!isTerminal(current)) return Object.freeze({ kind: "unresolved-prior-generation" as const });
  return undefined;
}

function reserveRecoveryOperation(
  database: Database,
  key: string,
  generationSnapshot: CodexResetCreditRecoveryGeneration,
  now: number,
  replaceCurrent: boolean,
): OpenResetCreditOperationResult {
  const operationId = randomUUID();
  if (!isCodexResetCreditOperationId(operationId)) throw new Error("runtime generated invalid UUID");
  if (operationOwner(database, operationId) !== undefined) throw new Error("duplicate reset-credit operation ids");
  const record: ResetCreditOperationRecord = Object.freeze({
    accountKey: key,
    operationKind: "recovery",
    credentialGeneration: generationSnapshot.credentialGeneration,
    exhaustionGeneration: generationSnapshot.exhaustionGeneration,
    operationId,
    state: "pending",
    createdAt: now,
    updatedAt: now,
  });
  writeOperationRecord(database, record, replaceCurrent, "reset-credit operation reservation lost ownership");
  return Object.freeze({ kind: "execute" as const, operationId: operationId as CodexReservedOperationId, resumed: false });
}

export function openResetCreditOperation(
  generation: CodexResetCreditRecoveryGeneration,
  now = Date.now(),
): OpenResetCreditOperationResult {
  const generationSnapshot = snapshotCodexResetCreditRecoveryGeneration(generation);
  assertValidTimestamp(now);
  try {
    return withLedger("recovery", (database, recordCount) => {
      const key = accountKey(generationSnapshot.accountId);
      const current = readRecord(database, key);
      if (current) {
        const decision = evaluateExistingRecoveryRecord(current, generationSnapshot);
        if (decision) return decision;
      } else if (recordCount >= MAX_RESET_CREDIT_OPERATION_ACCOUNTS) {
        return Object.freeze({ kind: "capacity" as const });
      }
      return reserveRecoveryOperation(database, key, generationSnapshot, now, Boolean(current));
    });
  } catch (error) {
    warnLedgerUnavailable(error);
    return Object.freeze({ kind: "unavailable" });
  }
}

export function markResetCreditOperationAmbiguous(
  generation: CodexResetCreditRecoveryGeneration,
  operationId: string,
  now = Date.now(),
): UpdateResetCreditOperationResult {
  assertValidTimestamp(now);
  const snapshot = snapshotCodexResetCreditRecoveryGeneration(generation);
  return updateOperation({
    accountKey: accountKey(snapshot.accountId),
    operationKind: "recovery",
    credentialGeneration: snapshot.credentialGeneration,
    exhaustionGeneration: snapshot.exhaustionGeneration,
  }, operationId, record => toAmbiguousRecord(record, now));
}

export function settleResetCreditOperation(
  generation: CodexResetCreditRecoveryGeneration,
  operationId: string,
  code: CodexResetCreditConsumeCode,
  now = Date.now(),
): UpdateResetCreditOperationResult {
  assertValidTimestamp(now);
  if (!isConsumeCode(code)) return Object.freeze({ kind: "mismatch" });
  const snapshot = snapshotCodexResetCreditRecoveryGeneration(generation);
  return updateOperation({
    accountKey: accountKey(snapshot.accountId),
    operationKind: "recovery",
    credentialGeneration: snapshot.credentialGeneration,
    exhaustionGeneration: snapshot.exhaustionGeneration,
  }, operationId, record => toSettledRecord(record, code, now));
}
