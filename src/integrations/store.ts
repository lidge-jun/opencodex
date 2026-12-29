/**
 * One store, bound once.
 *
 * Passing a directory per call was not enough: retention would honor it while
 * records, the journal and snapshots still resolved the global root, so an
 * operation that believed itself isolated could read and mutate the developer's
 * real store. Every method here derives from one `root`, and `io()` binds the
 * bookkeeping seams to that same store so the two can never point at different
 * roots.
 *
 * Design of record: devlog/_fin/260802_client_toggle_api/006 §Config-dir seam.
 */
import {
  appendOperation,
  appendTombstone,
  beginPendingOperation,
  captureSnapshot,
  clearPruneFailure,
  countSnapshots,
  discardUncommittedSnapshot,
  endPendingOperation,
  findOperation,
  findCommittedOperation,
  hasOperationRow,
  listOperations,
  listPendingOperations,
  listUnknownPendingOperations,
  markPruneFailure,
  mayHaveLaterOperation,
  pruneSnapshots,
  readMaintenance,
  readSnapshot,
  setAsidePendingOperation,
  type JournalEntry,
  type JournalTombstone,
  type MaintenanceState,
  type PendingOperation,
  type PendingOperationFile,
  type SnapshotRef,
} from "./journal";
import { fileIO, type IntegrationIO, type IntegrationTransaction } from "./config-io";
import {
  deleteRecord,
  integrationsDir,
  readRecords,
  readRecordsStrict,
  writeRecord,
  type OwnershipRecord,
} from "./ownership";
import type { IntegrationClientId } from "./registry";

export interface IntegrationStateStore {
  /** The integrations directory itself — never a config root to resolve again. */
  readonly root: string;
  readRecords(): Partial<Record<IntegrationClientId, OwnershipRecord>>;
  readRecordsStrict(): Partial<Record<IntegrationClientId, OwnershipRecord>>;
  putRecord(record: OwnershipRecord): void;
  dropRecord(clientId: IntegrationClientId): void;
  appendJournal(entry: JournalEntry): void;
  /** Retire one operation. Append-only; see journal.ts `appendTombstone`. */
  retireOperation(record: JournalTombstone): void;
  listOperations(clientId?: IntegrationClientId, limit?: number): JournalEntry[];
  findOperation(opId: string): JournalEntry | null;
  findCommittedOperation(opId: string): JournalEntry | null;
  /** Whether history lists the operation; the commit point recovery decides by. */
  hasOperationRow(opId: string): boolean;
  /** Whether an operation that ignores pending files may have changed the client since. */
  mayHaveLaterOperation(operation: PendingOperation): boolean;
  /** Write a change down before its client file is touched; see journal.ts `PendingOperation`. */
  beginPendingOperation(transaction: IntegrationTransaction): void;
  endPendingOperation(entry: Pick<JournalEntry, "clientId" | "configPath" | "opId">): void;
  /** Changes a crash interrupted, or that another process is making now. Only a lock holder may tell. */
  listPendingOperations(): PendingOperationFile[];
  /** Pending files of clients only a newer version knows. They stay, and an uninstall refuses while there is one. */
  listUnknownPendingOperations(): { path: string; clientId: string }[];
  setAsidePendingOperation(file: PendingOperationFile): void;
  captureSnapshot(clientId: IntegrationClientId, opId: string, text: string | null): SnapshotRef;
  discardUncommittedSnapshot(clientId: IntegrationClientId, opId: string): void;
  readSnapshot(entry: JournalEntry):
    | { kind: "none" }
    | { kind: "stored"; text: string; path: string }
    | { kind: "expired" };
  countSnapshots(clientId: IntegrationClientId): number | null;
  pruneSnapshots(clientId: IntegrationClientId): { ok: true } | { ok: false; error: string };
  readMaintenance(): MaintenanceState;
  markPruneFailure(clientId: IntegrationClientId, error: string): void;
  clearPruneFailure(clientId: IntegrationClientId): void;
  retryPendingPrunes(): void;
  /** Filesystem seam with bookkeeping bound to THIS store. */
  io(): IntegrationIO;
}

/**
 * Bind every integration state path to ONE root.
 *
 * Ownership-manifest note: writes go through `atomicWriteFile`, which records
 * the target in the opencodex uninstall manifest. That registration is scoped
 * by `manifestRelativePath` and refuses any path outside the process config
 * dir, so a store rooted in a temp dir — the shape every test uses — touches
 * no global state. A store rooted UNDER the real config dir does register its
 * files there, which is correct: those files genuinely are opencodex-owned and
 * should be removed on uninstall.
 */
export function createIntegrationStateStore(root: string = integrationsDir()): IntegrationStateStore {
  const dir = root;
  const store: IntegrationStateStore = {
    root: dir,
    readRecords: () => readRecords(dir),
    readRecordsStrict: () => readRecordsStrict(dir),
    putRecord: record => writeRecord(record, dir),
    dropRecord: clientId => deleteRecord(clientId, dir),
    appendJournal: entry => appendOperation(entry, dir),
    retireOperation: record => appendTombstone(record, dir),
    listOperations: (clientId, limit) => listOperations(clientId, limit, dir),
    findOperation: opId => findOperation(opId, dir),
    findCommittedOperation: opId => findCommittedOperation(opId, dir),
    hasOperationRow: opId => hasOperationRow(opId, dir),
    mayHaveLaterOperation: operation => mayHaveLaterOperation(operation, dir),
    beginPendingOperation: transaction => beginPendingOperation(transaction, dir),
    endPendingOperation: entry => endPendingOperation(entry, dir),
    listPendingOperations: () => listPendingOperations(dir),
    listUnknownPendingOperations: () => listUnknownPendingOperations(dir),
    setAsidePendingOperation: file => setAsidePendingOperation(file),
    captureSnapshot: (clientId, opId, text) => captureSnapshot(clientId, opId, text, dir),
    discardUncommittedSnapshot: (clientId, opId) => discardUncommittedSnapshot(clientId, opId, dir),
    readSnapshot: entry => readSnapshot(entry, dir),
    countSnapshots: clientId => countSnapshots(clientId, dir),
    pruneSnapshots: clientId => pruneSnapshots(clientId, dir),
    readMaintenance: () => readMaintenance(dir),
    markPruneFailure: (clientId, error) => markPruneFailure(clientId, error, dir),
    clearPruneFailure: clientId => clearPruneFailure(clientId, dir),
    retryPendingPrunes: () => {
      for (const clientId of Object.keys(store.readMaintenance().pruneFailures) as IntegrationClientId[]) {
        if (store.pruneSnapshots(clientId).ok) store.clearPruneFailure(clientId);
      }
    },
    io: () => ({
      ...fileIO(),
      appendJournal: entry => store.appendJournal(entry),
      putRecord: record => store.putRecord(record),
      dropRecord: clientId => store.dropRecord(clientId),
    }),
  };
  return store;
}
