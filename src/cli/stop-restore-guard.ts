import { withConfigMutationLockSync } from "../config";
import { ConfigMutationLockError } from "../config/mutation-lock";
import { inspectStopRestoreOwnership } from "../client/restore-ownership";
export { inspectStopRestoreOwnership, stopRestoreWriteGuard } from "../client/restore-ownership";
import type { StopRunRecord } from "./stop-report";
import {
  clearPendingTeardown,
  pendingTeardownPathFor,
  readPendingTeardown,
  selectRedundantPendingTeardowns,
  type OutstandingTeardown,
} from "../config/pending-teardown";

type RestoreRecord = Pick<StopRunRecord, "sharedTeardown" | "receiptClearFailed">;

const MUTATION_LOCK_RETRY_DELAYS_MS = [25, 50] as const;

function isConfigMutationLockBusy(error: unknown): boolean {
  return error instanceof ConfigMutationLockError
    || (typeof error === "object" && error !== null
      && (error as { code?: unknown }).code === "CONFIG_MUTATION_LOCK_UNAVAILABLE");
}

function refuse(record: RestoreRecord): true {
  record.sharedTeardown = "refused";
  console.error("❌ The client connection could not be confirmed (it may be changing); restoration stopped and the obligation is kept. Rerun 'ocx stop'.");
  return true;
}

export interface ClearReceiptsIo {
  withLock?: typeof withConfigMutationLockSync;
  sleep?: (milliseconds: number) => void;
}

/** Only the named, discharged nonces are removed; C covers both ownership and unlink. */
export function clearRestoredStopReceipts(
  record: RestoreRecord,
  nonces: string[],
  restored = true,
  io?: ClearReceiptsIo,
): boolean {
  const sleep = io?.sleep ?? Bun.sleepSync;
  const runOnce = () => {
    let entered = false;
    try {
      const execute = () => {
        entered = true;
        const boundary = inspectStopRestoreOwnership();
        if (boundary === "unproven" || boundary === "restore" && !restored) return refuse(record);
        if (boundary === "hub-owned") {
          record.sharedTeardown = "skipped";
          console.log("↩️  A hub connection was committed while this stop ran; it owns Codex routing, its catalog and the Grok config, so restoration stopped.");
        }
        let failed = false;
        for (const nonce of nonces) {
          if (!clearPendingTeardown(nonce)) {
            failed = true;
            record.receiptClearFailed = true;
            console.error(`❌ The shared teardown was discharged, but its receipt could not be removed: ${pendingTeardownPathFor(nonce)}`);
            console.error("   Remove it manually; otherwise every later stop and update will try to recover it again.");
          }
        }
        return failed;
      };
      if (io?.withLock) return io.withLock(execute);
      return withConfigMutationLockSync(() => {
        return execute();
      });
    } catch (error) {
      if (!entered && isConfigMutationLockBusy(error)) throw error;
      if (entered) record.receiptClearFailed = true;
      return refuse(record);
    }
  };
  for (let attempt = 0; ; attempt += 1) {
    try {
      return runOnce();
    } catch (error) {
      if (!isConfigMutationLockBusy(error) || attempt >= MUTATION_LOCK_RETRY_DELAYS_MS.length) {
        return refuse(record);
      }
      sleep(MUTATION_LOCK_RETRY_DELAYS_MS[attempt]!);
    }
  }
}

export function settleUnrestoredStopBoundary(
  boundary: "hub-owned" | "unproven", record: RestoreRecord, nonces: string[],
): boolean {
  return boundary === "unproven" ? refuse(record) : clearRestoredStopReceipts(record, nonces, false);
}

/**
 * Prune redundant abandoned exact receipts for endpoints that already have a verified
 * surviving exact receipt on disk (#9674). Runs under C and re-verifies each endpoint's
 * keeper receipt before removing any superseded duplicate; returns only nonces confirmed gone.
 */
export function pruneRedundantStopReceipts(
  reads: readonly OutstandingTeardown[],
  recoveredNonces: readonly string[],
  currentNonce?: string,
  io?: ClearReceiptsIo,
): Set<string> {
  const currentRead = currentNonce ? readPendingTeardown(currentNonce) : null;
  const currentKeeper = currentRead?.state === "valid" ? currentRead.receipt : null;
  const { redundant } = selectRedundantPendingTeardowns(reads, recoveredNonces, currentKeeper);
  const pruned = new Set<string>();
  if (redundant.length === 0) return pruned;

  const sleep = io?.sleep ?? Bun.sleepSync;
  const withLock = io?.withLock ?? withConfigMutationLockSync;
  for (let attempt = 0; ; attempt += 1) {
    let entered = false;
    try {
      withLock(() => {
        entered = true;
        const verifiedKeepers = new Map<string, boolean>();
        for (const { nonce, keeperNonce } of redundant) {
          let keeperValid = verifiedKeepers.get(keeperNonce);
          if (keeperValid === undefined) {
            keeperValid = readPendingTeardown(keeperNonce).state === "valid";
            verifiedKeepers.set(keeperNonce, keeperValid);
          }
          if (!keeperValid) continue;
          if (clearPendingTeardown(nonce)) pruned.add(nonce);
        }
      });
      return pruned;
    } catch (error) {
      if (!entered && isConfigMutationLockBusy(error) && attempt < MUTATION_LOCK_RETRY_DELAYS_MS.length) {
        sleep(MUTATION_LOCK_RETRY_DELAYS_MS[attempt]!);
        continue;
      }
      return pruned;
    }
  }
}
