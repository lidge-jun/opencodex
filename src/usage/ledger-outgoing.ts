/**
 * The last step of a plain ledger file: move the rows that still reached it, then delete it.
 *
 * Such a file is called `<name>.<covered>.retired`. Its first `<covered>` bytes are stored elsewhere, and
 * readers ignore it. A program that opened it under its old name can still append. Rows after
 * `<covered>` move to usage.jsonl in rounds, and the file name is the record of each round:
 *
 *   1. `<name>.<covered>@<position>.retired` says that a move has begun, and how long usage.jsonl was
 *      before it.
 *   2. The rows up to a fixed end are appended to usage.jsonl and flushed.
 *   3. `<name>.<that end>.retired` says that they arrived.
 *
 * Only the end that was really moved counts as covered. A round that was cut off after 1 is repeated, and
 * only then are the rows behind `<position>` compared, because some may have arrived. The file is deleted
 * when it holds nothing after `<covered>`.
 */
import { closeSync, fstatSync, ftruncateSync, openSync, readSync, statSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { flushDirectoryToDisk, flushFileToDisk, renameDurably } from "../lib/durable-sync";
import { USAGE_LEDGER_MAX_ROW_BYTES } from "./ledger-layout";
import type { LedgerRead } from "./ledger-part";

const OUTGOING = /^(.+)\.(\d+)(?:@(\d+))?\.retired$/;
const CHUNK_BYTES = 1024 * 1024;
const LF = 0x0a;
/** A row without its line feed is still being written, unless the file has not changed for this long. */
export const CUT_OFF_ROW_MS = 60_000;
/** Compressing can wait longer for the rest of a row. That costs only disk space. */
export const CUT_OFF_ROW_PATIENT_MS = 24 * 60 * 60_000;
/** Rows that keep coming are left to the next run. */
const MAX_ROUNDS = 100;

export type OutgoingStep = "late-rows-recorded" | "late-rows-moved" | "late-rows-covered" | "before-unlink" | "unlinked";

export interface OutgoingOptions {
  ledgerPath: string;
  now: () => number;
  /** How long an unchanged file may end inside a row before that row counts as cut off. */
  cutOffMs: number;
  step: (step: OutgoingStep) => void;
}

export function outgoingName(name: string, covered: number): string {
  return `${name}.${covered}.retired`;
}

export function parseOutgoingName(fileName: string): { name: string; covered: number; movingTo?: number } | null {
  const match = OUTGOING.exec(fileName);
  if (!match) return null;
  return { name: match[1]!, covered: Number(match[2]), ...(match[3] === undefined ? {} : { movingTo: Number(match[3]) }) };
}

function readExactly(fd: number, position: number, length: number): Buffer {
  const bytes = Buffer.allocUnsafe(length);
  for (let filled = 0; filled < length;) {
    const count = readSync(fd, bytes, filled, length - filled, position + filled);
    if (count <= 0) throw new Error("a ledger file ended early");
    filled += count;
  }
  return bytes;
}

/**
 * Where the complete rows of an open file end, not before `from`. The size alone is not enough: while a
 * long row is written, it can show a part of it.
 */
export function completeRowsEnd(fd: number, from: number, now: number, cutOffMs = CUT_OFF_ROW_MS): number {
  const { size, mtimeMs } = fstatSync(fd);
  if (size <= from) return from;
  if (now - mtimeMs >= cutOffMs) return size;
  for (let end = size; end > from;) {
    const start = Math.max(from, end - CHUNK_BYTES);
    const index = readExactly(fd, start, end - start).lastIndexOf(LF);
    if (index >= 0) return start + index + 1;
    end = start;
  }
  return from;
}

export function endsInsideRow(fd: number): boolean {
  const { size } = fstatSync(fd);
  return size > 0 && readExactly(fd, size - 1, 1)[0] !== LF;
}

const isRow = (bytes: Buffer): boolean => {
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    return typeof value === "object" && value !== null;
  } catch {
    return false;
  }
};

/**
 * Where to go on copying a file whose first `from` bytes were copied before. They can end inside a row that
 * counted as cut off, and its program can still have written the rest. Then the whole row is copied once more,
 * from its start. The piece that was copied is not a row, so nothing is there twice. What follows can also be
 * another program's row, or only the line feed that a whole row lacked: then copying goes on at `from`.
 */
export function continuedRowStart(read: LedgerRead, from: number, to: number): number {
  if (from <= 0 || from >= to) return from;
  const bytesAt = (position: number, length: number): Buffer => {
    const bytes = Buffer.allocUnsafe(length);
    for (let filled = 0; filled < length;) {
      const count = read(bytes, filled, length - filled, position + filled);
      if (count <= 0) throw new Error("a ledger file ended early");
      filled += count;
    }
    return bytes;
  };
  if (bytesAt(from - 1, 1)[0] === LF) return from;
  // Readers skip a longer line anyway.
  const before = bytesAt(Math.max(0, from - USAGE_LEDGER_MAX_ROW_BYTES), Math.min(from, USAGE_LEDGER_MAX_ROW_BYTES));
  const begin = before.lastIndexOf(LF);
  if (begin < 0 && before.length < from) return from;
  const started = before.subarray(begin + 1);
  const after = bytesAt(from, Math.min(to - from, USAGE_LEDGER_MAX_ROW_BYTES));
  const end = after.indexOf(LF);
  const rest = end < 0 ? after : after.subarray(0, end);
  if (rest.toString("utf8").trim() === "" || isRow(started) || isRow(rest)) return from;
  if (end >= 0 && !isRow(Buffer.concat([started, rest]))) {
    console.warn(`[usage] a line of ${started.length + rest.length} bytes in an old history file is no readable request. It is kept in usage.jsonl, where readers skip it`);
  }
  return from - started.length;
}

/**
 * How many of the rows, which were appended in order, the ledger already holds after `from`. Only a line of its
 * own counts: if another program's row was glued to a row that was cut off right before its line feed, nobody
 * can read either. The ledger can have grown by a lot since, so it is read in chunks.
 */
function countArrivedRows(path: string, from: number, rows: Buffer[]): number {
  if (rows.length === 0) return 0;
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  try {
    const longest = rows.reduce((length, row) => Math.max(length, row.length), 0);
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
    let arrived = 0;
    /** The start of a line that goes on in the next chunk. One byte more than any row is enough to tell. */
    let begun: Buffer = Buffer.alloc(0);
    for (let position = from; arrived < rows.length;) {
      const count = readSync(fd, chunk, 0, chunk.length, position);
      // The last row may still lack its line feed.
      if (count <= 0) return begun.equals(rows[arrived]!) ? arrived + 1 : arrived;
      position += count;
      let start = 0;
      for (let end = chunk.subarray(0, count).indexOf(LF); end >= 0 && arrived < rows.length; end = chunk.subarray(0, count).indexOf(LF, start)) {
        const line = begun.length > 0 ? Buffer.concat([begun, chunk.subarray(start, end)]) : chunk.subarray(start, end);
        if (line.equals(rows[arrived]!)) arrived += 1;
        begun = Buffer.alloc(0);
        start = end + 1;
      }
      begun = Buffer.concat([begun, chunk.subarray(start, Math.min(count, start + longest + 1))]).subarray(0, longest + 1);
    }
    return arrived;
  } finally {
    closeSync(fd);
  }
}

/** What usage.jsonl ends with, as far as it is known to come from here. */
interface OwnEnd { written: Buffer; removable: boolean }
const NOT_OURS: OwnEnd = { written: Buffer.alloc(0), removable: false };

/**
 * What an earlier try left at the end of the ledger: a whole late row without its line feed, or the beginning of
 * the next one. Every row begins alike, so such a beginning can be another program's and must not be removed.
 */
function endOfEarlierTry(fd: number, from: number, to: number, last: Buffer | undefined, next: Buffer | undefined): OwnEnd {
  const start = Math.max(from, to - Math.max(last?.length ?? 0, next?.length ?? 0) - 1);
  const bytes = readExactly(fd, start, to - start);
  const lineFeed = bytes.lastIndexOf(LF);
  // An append of late rows begins with one.
  if (lineFeed < 0) return NOT_OURS;
  const written = bytes.subarray(lineFeed + 1);
  if (last?.equals(written)) return { written, removable: true };
  return next?.subarray(0, written.length).equals(written) ? { written, removable: false } : NOT_OURS;
}

function fileEndsWith(fd: number, end: number, expected: Buffer): boolean {
  if (expected.length === 0 || end < expected.length) return false;
  // One byte more shows whether another program has appended since.
  const bytes = Buffer.allocUnsafe(expected.length + 1);
  let filled = 0;
  for (let count = 1; count > 0 && filled < bytes.length; filled += count) count = readSync(fd, bytes, filled, bytes.length - filled, end - expected.length + filled);
  return filled === expected.length && bytes.subarray(0, filled).equals(expected);
}

/**
 * After a failed append, usually on a full disk: the ledger must not end inside a row, because the next
 * program's row would continue it and be lost with it. It can also end inside a row that another program is
 * still writing, so nothing happens unless the file ends with `written`. Without room for a line feed it takes
 * the started row back, which the old file has. `removable` says that those bytes are certainly not another
 * program's.
 */
function endCutOffRow(fd: number, ledgerPath: string, before: number, { written, removable }: OwnEnd): void {
  const { size, dev, ino } = fstatSync(fd, { bigint: true });
  const end = Number(size);
  const isLast = (): boolean => fileEndsWith(fd, end, written);
  if (written.length === 0 || written.at(-1) === LF || end - written.length < before || !isLast()) return;
  try {
    if (writeSync(fd, "\n") === 1) return;
  } catch { /* not even one byte */ }
  // Only if the file ends exactly where this append ended, and only the row it started. Whole rows stay: an
  // index may know them.
  if (!removable || !isLast()) return;
  const started = written.length - (written.lastIndexOf(LF) + 1);
  const writable = openSync(ledgerPath, "r+");
  try {
    // What another program appends between this check and the shortening goes as well. Its first row continues
    // the cut-off one, so nobody could read that anyway. Only a second one in the same instant would be lost.
    const now = fstatSync(writable, { bigint: true });
    if (now.dev === dev && now.ino === ino && now.size === size) ftruncateSync(writable, end - started);
  } finally {
    closeSync(writable);
  }
}

/**
 * Appends rows to a file that other programs append to as well. The file may end in a cut-off row, and that
 * can change until the very moment of the write. So the line feed that ends it is part of the same write,
 * needed or not: readers skip an empty line. The same after a write that stored only a part: the row it cut
 * off is written again, on a line of its own. `openRow` is a whole late row already at the end of the file
 * without its line feed: its line feed is only written if the file still ends with that row, so it never splits
 * a row another program started since. `stored` gets what each write stored and whether those bytes are
 * certainly ours to remove on failure.
 */
function appendRows(fd: number, rows: Buffer[], openRow: Buffer | undefined, stored: (bytes: Buffer, removable: boolean) => void): void {
  const lineFeed = Buffer.from("\n");
  for (let first = 0; first < rows.length || openRow !== undefined;) {
    if (first === rows.length) {
      const expected = Buffer.concat([lineFeed, openRow!]);
      const { size } = fstatSync(fd);
      if (!fileEndsWith(fd, size, expected)) {
        throw new Error("another program appended behind a late row before its line feed was written");
      }
      const count = writeSync(fd, lineFeed);
      if (count !== 1) throw new Error("the disk took only a part of a late row. It may be full");
      if (readExactly(fd, size, 1)[0] !== LF) {
        throw new Error("another program appended behind a late row before its line feed was written");
      }
      stored(lineFeed, false);
      openRow = undefined;
      break;
    }
    const bytes = Buffer.concat([lineFeed, ...rows.slice(first).flatMap(row => [row, lineFeed])]);
    const { size } = fstatSync(fd);
    let count: number;
    try {
      count = writeSync(fd, bytes);
    } catch (error) {
      // It can have stored a part before it failed. Only the end of the file says how much.
      const end = fstatSync(fd).size;
      const added = readExactly(fd, Math.max(size, end - bytes.length), Math.min(end - size, bytes.length));
      for (let start = added.indexOf(LF); start >= 0; start = added.indexOf(LF, start + 1)) {
        const part = added.subarray(start);
        if (!part.equals(bytes.subarray(0, part.length))) continue;
        // Every row begins alike, so after a throwing write a partial prefix can be another program's
        // and must not be removed. Only a whole late row lacking its trailing line feed is certainly ours.
        stored(part, part.length < bytes.length && bytes[part.length] === LF);
        break;
      }
      throw error;
    }
    stored(bytes.subarray(0, count), true);
    const before = first;
    let end = 1;
    for (; first < rows.length && end + rows[first]!.length <= count; first += 1) end += rows[first]!.length + 1;
    if (count === 0 || (first === before && first < rows.length)) throw new Error("the disk took only a part of a late row. It may be full");
    openRow = end > count ? rows[first - 1] : undefined;
  }
}

/**
 * Appends the rows between two offsets to the ledger and flushes. `resumed` says that an earlier try may
 * have written some of them after `movingTo`. Otherwise an equal row there is another program's.
 */
export function moveRows(fd: number, from: number, to: number, ledgerPath: string, movingTo: number, resumed: boolean): void {
  if (to <= from) return;
  const begin = continuedRowStart((target, offset, length, position) => readSync(fd, target, offset, length, position), from, to);
  const late = readExactly(fd, begin, to - begin);
  const rows: Buffer[] = [];
  for (let start = 0; start < late.length;) {
    const index = late.indexOf(LF, start);
    const row = late.subarray(start, index < 0 ? late.length : index);
    if (row.length > 0) rows.push(row);
    start += row.length + 1;
  }
  const arrived = countArrivedRows(ledgerPath, movingTo, resumed ? rows : []);
  const target = openSync(ledgerPath, "a+", 0o600);
  try {
    const before = fstatSync(target).size;
    let end = resumed && before > movingTo ? endOfEarlierTry(target, movingTo, before, rows[arrived - 1], rows[arrived]) : NOT_OURS;
    try {
      // A write that stored nothing says nothing about how the file ends.
      appendRows(target, rows.slice(arrived), end.removable ? end.written : undefined, (bytes, removable) => {
        if (bytes.length > 0) end = { written: bytes, removable };
      });
    } catch (error) {
      try { endCutOffRow(target, ledgerPath, resumed ? movingTo : before, end); } catch { /* the first error says why */ }
      throw error;
    }
    // Also when nothing was missing: an earlier try may have ended before its flush.
    flushFileToDisk(target);
  } finally {
    closeSync(target);
  }
  // This may have created the file, and its name has to survive as well.
  flushDirectoryToDisk(dirname(ledgerPath));
}

const ledgerSize = (path: string): number => statSync(path, { throwIfNoEntry: false })?.size ?? 0;

/** Windows: a program that opened the file without delete sharing keeps it from being renamed or deleted. */
export function isInUse(error: unknown): boolean {
  return process.platform === "win32" && ["EBUSY", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException | null)?.code ?? "");
}

/**
 * Moves what is left and deletes the file. False when that has to wait, because a row is still being
 * written to it or another program holds it: the file stays and this has to be called again later.
 * Nothing else may rename or replace usage.jsonl until then.
 */
export function deleteOutgoingFile(path: string, options: OutgoingOptions): boolean {
  try {
    return moveAndDelete(path, options);
  } catch (error) {
    if (isInUse(error)) return false;
    throw error;
  }
}

function moveAndDelete(path: string, { ledgerPath, now, cutOffMs, step }: OutgoingOptions): boolean {
  const parsed = parseOutgoingName(basename(path));
  if (!parsed) throw new Error(`${path} is not an outgoing ledger file`);
  const { name } = parsed;
  let { covered, movingTo } = parsed;
  const rename = (next: string): void => {
    const target = join(dirname(path), next);
    renameDurably(path, target);
    path = target;
  };
  const withFile = <T>(work: (fd: number) => T): T => {
    const fd = openSync(path, "r");
    try { return work(fd); } finally { closeSync(fd); }
  };
  const unlinkIfCovered = (): boolean => withFile(fd => {
    step("before-unlink");
    if (fstatSync(fd).size > covered) return false;
    unlinkSync(path);
    step("unlinked");
    // The file has no name any more, so this cannot be repeated after a crash. Only a program that
    // was stopped in the middle of an append since the file was renamed can still get here.
    moveRows(fd, covered, fstatSync(fd).size, ledgerPath, ledgerSize(ledgerPath), false);
    return true;
  });
  let resumed = movingTo !== undefined;
  for (let round = 0; ; round += 1) {
    if (movingTo === undefined) {
      const { size, end } = withFile(fd => ({ size: fstatSync(fd).size, end: completeRowsEnd(fd, covered, now(), cutOffMs) }));
      if (size <= covered) {
        if (unlinkIfCovered()) return true;
        // A row arrived since. It gets a round of its own.
        continue;
      }
      if (end === covered || round >= MAX_ROUNDS) return false;
      movingTo = ledgerSize(ledgerPath);
      rename(`${name}.${covered}@${movingTo}.retired`);
      step("late-rows-recorded");
    }
    const start = movingTo;
    covered = withFile(fd => {
      const end = completeRowsEnd(fd, covered, now(), cutOffMs);
      moveRows(fd, covered, end, ledgerPath, start, resumed);
      return end;
    });
    resumed = false;
    step("late-rows-moved");
    rename(outgoingName(name, covered));
    movingTo = undefined;
    step("late-rows-covered");
  }
}
