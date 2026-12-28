/**
 * Settle a change whose process died before it finished.
 *
 * The client file is replaced in one step, so it holds the old text, the new text, or what somebody wrote since. The
 * only open question is whether our change reached it, and the answer decides what the bookkeeping has to say. The
 * client file itself is never written here, so no edit can be lost.
 *
 * The caller holds the writer lock of the client file: no writer that uses the lock is inside the change.
 *
 * Contract and decision table: structure/clients/integration-recovery.md.
 */
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readBoundedRegularFileSync } from "../lib/bounded-file-read";
import { PARSE_FAILED, loadTarget, parseConfig, type IntegrationIO } from "./config-io";
import type { PendingOperation } from "./journal";
import { AmbiguousSelectorError, InvalidSelectorError, readPath } from "./merge";
import { semanticContribution, type OwnershipRecord } from "./ownership";
import { isRemainderOf, ownedRemainder } from "./ownership-policy";
import type { TargetFormat } from "./serialize";
import type { IntegrationStateStore } from "./store";

export interface PendingRecovery {
  operation: PendingOperation;
  io: IntegrationIO;
  store: IntegrationStateStore;
  /** How to read the client file, for the case that somebody edited it since. */
  format: TargetFormat;
  jsonc?: boolean;
  /** Why the entries of a record can be in another file of the client, or null. */
  entriesElsewhere: (record: OwnershipRecord) => string | null;
  /** Whether a document of the client still leads to the proxy, whatever its entries are called. */
  namesProxy: (document: unknown) => boolean;
}

/** Whether the change reached the client file. Null when the file proves neither. */
type Landed = boolean | null;

function sameRecord(left: OwnershipRecord | null, right: OwnershipRecord | null): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** The values at the managed paths, comparable as text, and which of the paths exist. Null when unreadable. */
function managedValues(
  { operation, format, jsonc }: PendingRecovery,
  text: string | null,
): { values: string; present: string } | null {
  const paths = [operation.record, operation.priorRecord].flatMap(record => record?.fragmentPaths ?? []);
  const parsed = parseConfig(text, format, jsonc ? { jsonc: true } : undefined);
  if (paths.length === 0 || parsed === PARSE_FAILED) return null;
  try {
    // Wrapped, so an absent value stays different from a null one.
    const fragments = paths.map(path => ({ path, value: [readPath(parsed, path)].filter(value => value !== undefined) }));
    return {
      values: semanticContribution({ clientId: operation.entry.clientId, fragments }),
      present: fragments.map(({ value }) => value.length).join(),
    };
  } catch (error) {
    if (error instanceof AmbiguousSelectorError || error instanceof InvalidSelectorError) return null;
    throw error;
  }
}

function hasLanded(recovery: PendingRecovery, current: string | null): Landed {
  const { before, nextText } = recovery.operation;
  if (current === nextText) return true;
  if (current === before) return false;
  const [now, old, wanted] = [current, before, nextText].map(text => managedValues(recovery, text));
  if (!now || !old || !wanted) return null;
  // Somebody edited the file since. Our own values tell first, then whether our block is there at all.
  for (const aspect of ["values", "present"] as const) {
    if (old[aspect] === wanted[aspect]) continue;
    if (now[aspect] === wanted[aspect]) return true;
    if (now[aspect] === old[aspect]) return false;
  }
  return null;
}

/**
 * A change that only gave up the ownership. No text tells whether it landed, the stored record does.
 *
 * With the record still there nothing had happened, and the next disable looks at everything again. Single settings are
 * finished right here while none of them is ours. Without the record the change is finished, unless entries like ours are
 * in this file again, or in another one of the client: this change is then their only trace, so it stays.
 */
function ownershipWasGivenUp(recovery: PendingRecovery, stored: OwnershipRecord | null, current: string | null): boolean {
  const { before, priorRecord, entry: { configPath } } = recovery.operation;
  if (stored !== null && !stored.fragmentFingerprints) return false;
  if (!priorRecord) return true;
  let left: OwnershipRecord | null = null;
  if (current !== before) {
    left = priorRecord;
    const parsed = parseConfig(current, recovery.format, recovery.jsonc ? { jsonc: true } : undefined);
    try {
      // A single setting the person changed is theirs, wherever it leads.
      if (parsed !== PARSE_FAILED && (priorRecord.fragmentFingerprints || !recovery.namesProxy(parsed))) left = ownedRemainder(priorRecord, parsed);
    } catch (error) { if (!(error instanceof AmbiguousSelectorError || error instanceof InvalidSelectorError)) throw error; }
  }
  const refusal = left === null ? recovery.entriesElsewhere(priorRecord)
    : `${configPath} was edited since and may hold opencodex entries again. Take them out of it and try again`;
  if (refusal === null) return true;
  if (stored !== null) return false;
  throw new Error(refusal);
}

/**
 * Remove the temporary files the dead process left beside the client file.
 *
 * A temporary file is a copy of the client file with everything in it. The name carries the writer's PID, and the bytes
 * are the beginning of a text of this very change, so another program's file never matches.
 */
function removeTemporaryFiles({ operation, io }: PendingRecovery): void {
  const { entry: { configPath }, pid, before, nextText } = operation;
  const files = io.physicalFiles ?? ((text: string | null) => [{ path: configPath, text }]);
  const after = files(nextText);
  files(before).forEach(({ path, text }, index) => removeTemporaryFilesOf(path, pid, [text, after[index]!.text]));
}

function removeTemporaryFilesOf(file: string, pid: number, contents: readonly (string | null)[]): void {
  const directory = dirname(file);
  const prefix = `${basename(file)}.ocx.${pid}.`;
  const texts = contents.filter(text => text !== null).map(text => Buffer.from(text, "utf8"));
  const longest = Math.max(0, ...texts.map(text => text.length));
  let names: string[];
  try {
    names = readdirSync(directory).filter(name => name.startsWith(prefix) && name.endsWith(".tmp"));
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(directory, name);
    try {
      const stats = lstatSync(path);
      if (!stats.isFile() || stats.size > longest) continue;
      const bytes = readBoundedRegularFileSync(path, longest);
      if (texts.some(text => text.subarray(0, bytes.length).equals(bytes))) rmSync(path, { force: true });
    } catch (error) {
      console.warn(`[integrations] could not remove ${path}, a leftover copy of the client file: ${String(error)}`);
    }
  }
}

/**
 * Settle one interrupted change, or throw and leave its pending file for the next attempt.
 *
 * True when the change was undone: it never reached the client file, and nothing has replaced it since.
 */
export function settlePendingOperation(recovery: PendingRecovery): boolean {
  const { operation: { entry, record, priorRecord, before, nextText }, io, store } = recovery;
  const { clientId, configPath, opId } = entry;
  let undone = false;
  /*
   * The row is the commit point: with it, only the pending file was left to remove. After a later operation of this
   * client the file and its ownership are that operation's result, or what the user made of it. Both cases leave
   * ownership alone. Missing it costs a question, while claiming it wrongly lets a disable delete the user's own block.
   */
  if (!store.hasOperationRow(opId) && !store.mayHaveLaterOperation(recovery.operation)) {
    const stored = store.readRecordsStrict()[clientId] ?? null;
    let ownsNew = sameRecord(stored, record);
    let ownsOld = sameRecord(stored, priorRecord);
    if (!ownsNew && !ownsOld) {
      // An earlier attempt gave values up, as below, and died before the row. What it left of a record still tells which.
      ownsOld = isRemainderOf(stored, priorRecord);
      ownsNew = !ownsOld && isRemainderOf(stored, record);
    }
    const judged = stored === null || ownsNew || ownsOld;
    // A change to two files can have reached one of them, and so can the attempt to put both back.
    const partial = judged ? io.settlePartialWrite?.(recovery.operation, ownsNew && !ownsOld) ?? null : null;
    const target = loadTarget(io, configPath);
    if (!target.ok) throw new Error(`${configPath} cannot be read`);
    // Any other record was written by an operation whose row did not reach history.
    if (judged) {
      // Ownership is only written after the client file, so finding it there answers what the file cannot.
      const landed = partial ? partial.landed
        : before === nextText && record === null ? ownershipWasGivenUp(recovery, stored, target.before)
        : hasLanded(recovery, target.before) ?? (ownsNew && !ownsOld ? true : null);
      // The stored record stays when it is the right one already, also without the values an earlier attempt gave up.
      let wanted = landed === null || (landed ? ownsNew : ownsOld) ? stored : landed ? record : priorRecord;
      if (partial && partial.released.length > 0 && wanted) {
        wanted = ownedRemainder(wanted, partial.document, partial.released);
      }
      if (!sameRecord(stored, wanted)) {
        if (wanted) io.putRecord(wanted);
        else io.dropRecord(clientId);
      }
      if (landed === false) {
        undone = true;
        // An unused backup that cannot be removed now is collected with the next change.
        try { store.discardUncommittedSnapshot(clientId, opId); } catch { /* see above */ }
      } else {
        io.appendJournal(entry);
      }
    }
  }
  removeTemporaryFiles(recovery);
  store.endPendingOperation(entry);
  return undone;
}
