import { readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isMissingPathError } from "../config/atomic-write";
import { readBoundedRegularFileSync } from "../lib/bounded-file-read";
import { NOT_UTF8, type IntegrationIO, type IntegrationTransaction, type ReadResult, type StatKind } from "./config-io";
import type { IntegrationStateStore } from "./store";
import type { OwnershipRecord } from "./ownership";
import { MAX_PENDING_BYTES, pendingOperationKey, type JournalEntry } from "./journal";
import { parseClineTransaction } from "./cline-transaction";
import { decodeClinePair, encodeClinePair, type ClineRawPair } from "./cline-document";

const CLINE_MARKER_NAME = /^cline-pending-([a-f0-9]{16})\.json$/;

/** Per-file atomic replacement with durable pair recovery, not simultaneous two-file visibility. */
export class ClineTransactionError extends Error {
  readonly residual = true;
  constructor(readonly snapshotPath: string) {
    super(`Cline has an unfinished two-file operation. Stop Cline and retry the mutation. If either file was edited, recover from ${snapshotPath} before retrying.`);
  }
}

/** One of the two files is not UTF-8 text. */
class ClineEncodingError extends ClineTransactionError {
  constructor(snapshotPath: string, readonly file: string) {
    super(snapshotPath);
    this.message = `${file} is not UTF-8 text. ${this.message}`;
  }
}

function sameRecord(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

export function clinePendingPath(store: IntegrationStateStore, configPath: string): string {
  return join(store.root, `cline-pending-${pendingOperationKey(configPath)}.json`);
}

/** An unfinished two-file change of any Cline configuration, the current one or an earlier one. */
export interface ClineMarker {
  path: string;
  /** `pendingOperationKey` of the settings file. */
  key: string;
  /** Null when the marker cannot be read or names another file than its own name does. */
  configPath: string | null;
  /** The history row this change will append, when the marker is valid. */
  entry?: JournalEntry;
}

/** Every marker in the store. The configured Cline path can have changed since one was written. */
export function listClineMarkers(store: IntegrationStateStore): ClineMarker[] {
  let names: string[];
  try { names = readdirSync(store.root); }
  catch (error) {
    if (isMissingPathError(error)) return [];
    throw error;
  }
  return names.sort().flatMap(name => {
    const key = CLINE_MARKER_NAME.exec(name)?.[1];
    if (key === undefined) return [];
    const path = join(store.root, name);
    let configPath: string | null = null;
    let entry: JournalEntry | undefined;
    try {
      const text = readBoundedRegularFileSync(path, MAX_PENDING_BYTES).toString("utf8");
      const named: unknown = JSON.parse(text)?.entry?.configPath;
      if (typeof named === "string" && pendingOperationKey(named) === key) {
        configPath = named;
        entry = parseClineTransaction(text, named).entry;
      }
    } catch (error) {
      // Its own writer finished it since the directory was read.
      if (isMissingPathError(error)) return [];
    }
    return [{ path, key, configPath, ...(entry ? { entry } : {}) }];
  });
}

/** Snapshot/ownership remain in the existing store. Only the filesystem projection changes. */
export function createClineIO(
  base: IntegrationIO,
  configPath: string,
  store: IntegrationStateStore,
  recover = false,
): IntegrationIO {
  const catalogPath = join(dirname(configPath), "models.json");
  const markerPath = clinePendingPath(store, configPath);
  const targets = { settings: configPath, catalog: catalogPath };
  const keys = ["settings", "catalog"] as const;
  const kind = (path: string) => (base.lstatKind ?? base.statKind)(path);
  const readPair = (): ClineRawPair => {
    const pair: ClineRawPair = { settings: null, catalog: null };
    for (const key of keys) {
      const path = targets[key];
      const state = kind(path);
      if (state === "missing") continue;
      if (state !== "file") throw new ClineTransactionError(markerPath);
      const read = base.readText(path);
      if (read.kind === "failed" && read.code === NOT_UTF8) throw new ClineEncodingError(markerPath, path);
      if (read.kind !== "text") throw new ClineTransactionError(markerPath);
      pair[key] = read.text;
    }
    return pair;
  };
  const writeMember = (key: typeof keys[number], text: string | null): void => {
    if (text === null) base.removeFile(targets[key]);
    else { base.mkdirp(dirname(targets[key])); base.writeText(targets[key], text); }
  };
  const writePair = (pair: ClineRawPair): void => {
    for (const key of keys) writeMember(key, pair[key]);
  };
  const readPending = (): IntegrationTransaction | null => {
    if (kind(markerPath) === "missing") return null;
    if (kind(markerPath) !== "file") throw new ClineTransactionError(markerPath);
    const read = base.readText(markerPath);
    if (read.kind !== "text") throw new ClineTransactionError(markerPath);
    try {
      return parseClineTransaction(read.text, configPath);
    } catch { throw new ClineTransactionError(markerPath); }
  };
  /** There is one Cline record, and after a move it can own the settings file of another directory. That is not this change's to judge. */
  const ownedElsewhere = (record: OwnershipRecord | null | undefined): boolean => record != null && record.configPath !== configPath;
  const committed = (pending: IntegrationTransaction, current: ClineRawPair): boolean => {
    let operation: JournalEntry | null;
    let record: OwnershipRecord | undefined;
    try { operation = store.findCommittedOperation(pending.entry.opId); record = store.readRecordsStrict().cline; }
    catch { throw new ClineTransactionError(markerPath); }
    return operation !== null && operation.clientId === "cline" && operation.configPath === configPath
      && operation.resultFingerprint === pending.entry.resultFingerprint
      && encodeClinePair(current) === pending.nextText
      && (ownedElsewhere(record) || sameRecord(record, pending.record));
  };
  const cleanup = (): void => {
    // The append is the commit boundary. Cleanup failure never rolls back a committed pair.
    try { base.removeFile(markerPath); } catch { /* The next mutation recognizes the committed record. */ }
  };
  /** While this very object makes a change, the files are its own to look at. */
  let changing = false;
  const pendingSafe = (): boolean => {
    if (changing) return true;
    const pending = readPending();
    return pending === null || committed(pending, readPair());
  };

  if (resolve(configPath).toLowerCase() === resolve(catalogPath).toLowerCase()) throw new ClineTransactionError(markerPath);
  if (recover) {
    const pending = readPending();
    if (pending) {
      const current = readPair();
      if (committed(pending, current)) cleanup();
      else {
        // A journaled but mixed/inconsistent result is not an interrupted uncommitted write.
        try {
          if (store.findCommittedOperation(pending.entry.opId)) throw new ClineTransactionError(markerPath);
        } catch { throw new ClineTransactionError(markerPath); }
        const before = decodeClinePair(pending.before);
        const after = decodeClinePair(pending.nextText);
        if (!keys.every(key => current[key] === before[key] || current[key] === after[key])) throw new ClineTransactionError(markerPath);
        let record: OwnershipRecord | null;
        try { record = store.readRecordsStrict().cline ?? null; }
        catch { throw new ClineTransactionError(markerPath); }
        // An undo can give ownership back to another directory, so this change's own record is recognized first.
        const written = sameRecord(record, pending.record);
        if (!written && !ownedElsewhere(record) && !sameRecord(record, pending.priorRecord)) throw new ClineTransactionError(markerPath);
        try {
          // A change that only gave up the ownership wrote neither file.
          if (pending.before !== pending.nextText) writePair(before);
          if (written || sameRecord(record, pending.priorRecord)) {
            if (pending.priorRecord) base.putRecord(pending.priorRecord);
            else base.dropRecord("cline");
          }
          base.removeFile(markerPath);
        } catch { throw new ClineTransactionError(markerPath); }
      }
    }
  }

  return {
    ...base,
    statKind: (path): StatKind => {
      if (path !== configPath) return base.statKind(path);
      try {
        if (!pendingSafe()) return "failed";
        const pair = readPair();
        return pair.settings === null && pair.catalog === null ? "missing" : "file";
      } catch (error) { return error instanceof ClineEncodingError ? "file" : "failed"; } // readText says what is wrong
    },
    readText: (path): ReadResult => {
      if (path !== configPath) return base.readText(path);
      try {
        if (!pendingSafe()) return { kind: "failed", code: "CLINE_PENDING" };
        const text = encodeClinePair(readPair());
        return text === null ? { kind: "missing" } : { kind: "text", text };
      } catch (error) {
        return error instanceof ClineEncodingError ? { kind: "failed", code: NOT_UTF8, path: error.file } : { kind: "failed", code: "CLINE_UNSAFE" };
      }
    },
    beginTransaction: transaction => {
      if (transaction.entry.clientId !== "cline" || transaction.entry.configPath !== configPath) throw new ClineTransactionError(markerPath);
      if (readPending() !== null) throw new ClineTransactionError(markerPath);
      if (encodeClinePair(readPair()) !== transaction.before) throw new ClineTransactionError(markerPath);
      base.mkdirp(store.root);
      const { entry, before, nextText, record, priorRecord } = transaction;
      base.writeText(markerPath, JSON.stringify({ entry, before, nextText, record, priorRecord }));
      changing = true;
    },
    writeText: (path, text) => {
      if (path !== configPath) return base.writeText(path, text);
      writePair(decodeClinePair(text));
    },
    removeFile: path => {
      if (path !== configPath) return base.removeFile(path);
      writePair({ settings: null, catalog: null });
    },
    finishTransaction: () => { changing = false; cleanup(); },
  };
}
