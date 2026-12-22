/**
 * Moves old rows of the usage ledger into compressed parts, and back.
 *
 * One rule holds at every step: a plain file is deleted only after the compressed files that replace it
 * were flushed, published under their final names, read back and compared with it byte for byte.
 * Every step can be cut off by a crash. The next run looks at the files that are there and continues,
 * so nothing has to be remembered between runs.
 *
 * The caller holds the home's spend-ledger lease, which only one OpenCodex process can have. Programs
 * that append without it (`ocx batch`, an older process that is shutting down) are expected: a row that
 * lands in a file after it was renamed is noticed and kept.
 *
 * What remains: a process that opened a file before it was renamed, was suspended since and writes
 * after that file is deleted loses that one row. When compressing, that takes longer than the grace
 * period. A restore has no grace period, so there it is a program that is still in the middle of an
 * append when the command ends.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmdirSync, statfsSync, statSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { flushDirectoryToDisk, flushFileToDisk, renameDurably } from "../lib/durable-sync";
import {
  isLedgerPieceName, lateLedgerBytes, LEDGER_MANIFEST_NAME, ledgerIdentityText, ledgerManifestText, partFileName, pendingFileName, readLedgerLayout, readRestoreMark,
  restoredHead, usageSegmentsDir, type LedgerIdentity, type LedgerLayout, type LedgerManifest, type LedgerPiece,
} from "./ledger-layout";
import { openLedgerPart, writeLedgerPart, type LedgerRead } from "./ledger-part";
import { USAGE_LEDGER_RETENTION_TARGET_RATIO } from "./retention-contract";

/** usage.jsonl is renamed once it is this large. */
export const LEDGER_ROTATE_BYTES = 256 * 1024 * 1024;
/** Original bytes in one compressed part. */
export const LEDGER_PART_BYTES = 512 * 1024 * 1024;
/** How long the plain file stays after its last change, the rename included. */
export const LEDGER_GRACE_MS = 60 * 60_000;
const PARTS_PER_LIMIT = 8;
const MIN_SAVING = 0.25;
const SPACE_PER_BYTE = 0.2;
const SPACE_RESERVE_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;
const TEMPORARY_SUFFIX = ".tmp";
const RESTORE_NAME = "restore" + TEMPORARY_SUFFIX;
/**
 * A plain file on its way out, with the length that is safe elsewhere: `<name>.<length>.retired`, and
 * for the usage.jsonl that a restore replaced `replaced.<length>.retired`. If rows after that length
 * have to be moved, `@<offset>` records where in usage.jsonl the move starts. Readers ignore all of them.
 */
const RETIRED = /^(.+)\.(\d+)(?:@(\d+))?\.retired$/;
const REPLACED_NAME = "replaced";
const retiredName = (name: string, safeBytes: number, movedTo?: number): string =>
  `${name}.${safeBytes}${movedTo === undefined ? "" : `@${movedTo}`}.retired`;
export const LEDGER_STATUS_NAME = "status.json";

export type CompactionStep =
  | "renamed" | "recorded" | "part-written" | "part-verified" | "part-published" | "before-delete" | "retired" | "late-rows-moved" | "deleted"
  | "drop-recorded" | "restore-written" | "restore-marked" | "restore-linked" | "restore-committed" | "restore-piece-deleted";

export interface CompactionOptions {
  ledgerPath: string;
  /** Rename usage.jsonl when it is large enough. Without it, a run only finishes what was started. */
  rotate: boolean;
  maxBytes?: number;
  rotateBytes?: number;
  partBytes?: number;
  graceMs?: number;
  now?: () => number;
  /** Runs after each chunk of work with the bytes it covered. */
  pause?: (bytes: number) => Promise<void>;
  /** Test hook between two steps. */
  onStep?: (step: CompactionStep) => void;
}

export type CompactionOutcome =
  | { kind: "idle" }
  /** A compressed file waits until its plain original has been unchanged for the grace period. */
  | { kind: "waiting"; delayMs: number }
  /** Windows: another program has usage.jsonl open, so it cannot be renamed now. */
  | { kind: "in-use" };

/** Nothing was lost and nothing was saved: the rows stay in the plain file. */
export class LedgerCompactionError extends Error {
  override readonly name = "LedgerCompactionError";
}

interface FileFacts { size: number; mtimeMs: number; ctimeMs: number }
const facts = ({ size, mtimeMs, ctimeMs }: FileFacts): FileFacts => ({ size, mtimeMs, ctimeMs });
const unchanged = (a: FileFacts, b: FileFacts): boolean => a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;

function writeFully(fd: number, bytes: Uint8Array): void {
  for (let written = 0; written < bytes.length;) written += writeSync(fd, bytes, written, bytes.length - written);
}

function removeIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Replace a small file as a whole and return once the new content is on the disk. */
function writeSmallFile(path: string, text: string): void {
  const temporary = path + TEMPORARY_SUFFIX;
  removeIfPresent(temporary);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeFully(fd, Buffer.from(text));
    flushFileToDisk(fd);
  } finally {
    closeSync(fd);
  }
  renameDurably(temporary, path, { replace: true });
}

function writeManifest(dir: string, identity: LedgerIdentity, manifest: LedgerManifest): void {
  writeSmallFile(join(dir, LEDGER_MANIFEST_NAME), ledgerManifestText(identity, manifest));
}

function assertSpace(dir: string, bytes: number): void {
  let free: number;
  try {
    const { bavail, bsize } = statfsSync(dir);
    free = bavail * bsize;
  } catch {
    return; // Unknown. A full disk then fails the write, which changes nothing.
  }
  const needed = bytes + SPACE_RESERVE_BYTES;
  if (free < needed) throw new LedgerCompactionError(`about ${Math.ceil(needed / 1e6)} MB of free disk space is needed and ${Math.floor(free / 1e6)} MB is free`);
}

/** First line end at or after `from`, or `end` when the rest is one line. */
function lineEndAfter(read: LedgerRead, from: number, end: number): number {
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  for (let position = from; position < end;) {
    const count = read(buffer, 0, Math.min(buffer.length, end - position), position);
    if (count <= 0) break;
    const index = buffer.subarray(0, count).indexOf(0x0a);
    if (index >= 0) return position + index + 1;
    position += count;
  }
  return end;
}

/**
 * How many of the rows, which were appended in order, the file already holds after `from`. It can have
 * grown by a lot since, so it is read in chunks.
 */
function countMovedRows(path: string, from: number, rows: Buffer[]): { moved: number; endsInRow: boolean } {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { moved: 0, endsInRow: false };
    throw error;
  }
  try {
    const overlap = Math.max(0, ...rows.map(row => row.length));
    const buffer = Buffer.allocUnsafe(8 * CHUNK_BYTES + overlap);
    let moved = 0;
    let kept = 0;
    let lastByte = 0x0a;
    // The byte before shows whether the file ended in the middle of a row even then.
    for (let position = Math.max(0, from - 1); ;) {
      const count = readSync(fd, buffer, kept, buffer.length - kept, position);
      if (count <= 0) return { moved, endsInRow: lastByte !== 0x0a };
      position += count;
      const window = buffer.subarray(0, kept + count);
      lastByte = window[window.length - 1]!;
      let searched = 0;
      while (moved < rows.length) {
        const index = window.indexOf(rows[moved]!, searched);
        if (index < 0) break;
        searched = index + rows[moved]!.length;
        moved += 1;
      }
      // A row can lie across two chunks.
      kept = Math.min(overlap, window.length - searched);
      window.copy(buffer, 0, window.length - kept);
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Appends the rows after `from` in an outgoing file to usage.jsonl and returns once they are on the
 * disk. `movedTo` is the length usage.jsonl had before the first try, so repeating this after a crash
 * adds only what is missing.
 */
function keepLateRows(fd: number, from: number, ledgerPath: string, movedTo: number): void {
  const size = fstatSync(fd).size;
  if (size <= from) return;
  const late = Buffer.alloc(size - from);
  for (let filled = 0; filled < late.length;) {
    const count = readSync(fd, late, filled, late.length - filled, from + filled);
    if (count <= 0) throw new LedgerCompactionError("a renamed file could not be read to its end");
    filled += count;
  }
  const rows: Buffer[] = [];
  for (let start = 0; start < late.length;) {
    const index = late.indexOf(0x0a, start);
    const row = late.subarray(start, index < 0 ? late.length : index);
    if (row.length > 0) rows.push(row);
    start += row.length + 1;
  }
  const { moved, endsInRow } = countMovedRows(ledgerPath, movedTo, rows);
  const missing = rows.slice(moved).flatMap(row => [row, Buffer.from("\n")]);
  // The file, or an earlier try, may end in the middle of a row.
  if (endsInRow) missing.unshift(Buffer.from("\n"));
  if (missing.length === 0) return;
  const target = openSync(ledgerPath, "a", 0o600);
  try {
    writeFully(target, Buffer.concat(missing));
    flushFileToDisk(target);
  } finally {
    closeSync(target);
  }
  // This may have created the file, and its name has to survive as well.
  flushDirectoryToDisk(dirname(ledgerPath));
}

const ledgerSize = (path: string): number => statSync(path, { throwIfNoEntry: false })?.size ?? 0;

/** Deletes a plain file whose first `safeBytes` are stored elsewhere. Later rows are moved first. */
function deletePlainFile(path: string, safeBytes: number, ledgerPath: string, step: (step: CompactionStep) => void, movedTo?: number): void {
  if (movedTo === undefined && statSync(path).size > safeBytes) {
    movedTo = ledgerSize(ledgerPath);
    const name = RETIRED.exec(basename(path))?.[1] ?? basename(path);
    const recorded = join(dirname(path), retiredName(name, safeBytes, movedTo));
    renameDurably(path, recorded);
    path = recorded;
  }
  const fd = openSync(path, "r");
  let open = true;
  try {
    keepLateRows(fd, safeBytes, ledgerPath, movedTo ?? ledgerSize(ledgerPath));
    if (movedTo !== undefined) step("late-rows-moved");
    const moved = Math.max(safeBytes, fstatSync(fd).size);
    if (process.platform === "win32") {
      closeSync(fd);
      open = false;
    }
    unlinkSync(path);
    if (open) keepLateRows(fd, moved, ledgerPath, ledgerSize(ledgerPath));
  } finally {
    if (open) closeSync(fd);
  }
}

interface PlannedPart { path: string; start: number; end: number; nextStart: number }

function planParts(dir: string, identity: LedgerIdentity, piece: LedgerPiece, end: number, read: LedgerRead, partBytes: number): PlannedPart[] {
  const parts: PlannedPart[] = [];
  for (let start = piece.start; start < end;) {
    const partEnd = end - start <= partBytes ? end : lineEndAfter(read, start + partBytes - 1, end);
    const last = partEnd === end;
    const nextStart = last ? piece.nextStart : partEnd;
    parts.push({ path: join(dir, partFileName(identity, start, nextStart, last ? lateLedgerBytes(end, piece.nextStart) : 0)), start, end: partEnd, nextStart });
    start = partEnd;
  }
  return parts;
}

/** Throws unless the part holds exactly the plain bytes of its range. */
async function comparePart(path: string, expected: PlannedPart & { ledgerId: string }, read: LedgerRead, pause: (bytes: number) => Promise<void>): Promise<number> {
  const part = openLedgerPart(path);
  try {
    if (part.ledgerId !== expected.ledgerId || part.start !== expected.start || part.end !== expected.end || part.nextStart !== expected.nextStart) {
      throw new LedgerCompactionError("a compressed file describes another range than was written");
    }
    const hash = createHash("sha256");
    const stored = Buffer.allocUnsafe(CHUNK_BYTES);
    const plain = Buffer.allocUnsafe(CHUNK_BYTES);
    for (let position = part.start; position < part.end;) {
      const count = part.read(stored, 0, stored.length, position);
      let filled = 0;
      while (filled < count) {
        const got = read(plain, filled, count - filled, position + filled);
        if (got <= 0) break;
        filled += got;
      }
      if (count <= 0 || filled !== count || !stored.subarray(0, count).equals(plain.subarray(0, count))) {
        throw new LedgerCompactionError("a compressed file differs from the original rows");
      }
      hash.update(stored.subarray(0, count));
      position += count;
      await pause(count);
    }
    if (hash.digest("hex") !== part.sha256) throw new LedgerCompactionError("a compressed file has a wrong checksum");
    return part.storedBytes;
  } finally {
    part.close();
  }
}

class Run {
  readonly dir: string;
  readonly pause: (bytes: number) => Promise<void>;
  readonly step: (step: CompactionStep) => void;
  readonly now: () => number;
  constructor(readonly options: CompactionOptions) {
    this.dir = usageSegmentsDir(options.ledgerPath);
    this.pause = options.pause ?? (async () => {});
    this.step = options.onStep ?? (() => {});
    this.now = options.now ?? Date.now;
  }

  get partBytes(): number {
    const { maxBytes, partBytes = LEDGER_PART_BYTES } = this.options;
    return maxBytes === undefined ? partBytes : Math.max(1, Math.min(partBytes, Math.floor(maxBytes / PARTS_PER_LIMIT)));
  }

  /** Clear what an interrupted run left: unfinished files, a restore that never happened, dropped parts. */
  sweep(): void {
    if (!existsSync(this.dir)) return;
    const mark = readRestoreMark(this.options.ledgerPath);
    if (mark.state === "committed") {
      deletePieces(this.options.ledgerPath, mark.plain, this.step);
      return;
    }
    for (const name of readdirSync(this.dir)) if (name.endsWith(TEMPORARY_SUFFIX)) removeIfPresent(join(this.dir, name));
    this.deleteRetired(mark.state === "open");
    const layout = readLedgerLayout(this.options.ledgerPath);
    if (!layout) return;
    if (mark.state === "open" || !layout.recorded) writeManifest(this.dir, layout.original, { start: layout.base, currentStart: layout.currentStart });
    for (const path of layout.dropped) removeIfPresent(path);
  }

  /** Finish deletions that were cut off. */
  deleteRetired(restoreIsOpen: boolean): void {
    for (const name of readdirSync(this.dir)) {
      const [, original, safeBytes, movedTo] = RETIRED.exec(name) ?? [];
      if (original === undefined) continue;
      const path = join(this.dir, name);
      // A restore that never happened: this is a second name of the usage.jsonl in use.
      if (original === REPLACED_NAME && restoreIsOpen) unlinkSync(path);
      else deletePlainFile(path, Number(safeBytes), this.options.ledgerPath, this.step, movedTo === undefined ? undefined : Number(movedTo));
    }
  }

  /** Give the plain ledger its final name. The next append creates a new usage.jsonl. */
  rename(): void {
    const { ledgerPath } = this.options;
    const layout = readLedgerLayout(ledgerPath);
    const fd = openSync(ledgerPath, "r");
    let identity: LedgerIdentity;
    let size: number;
    try {
      const { dev, ino } = fstatSync(fd, { bigint: true });
      const stat = fstatSync(fd);
      size = stat.size;
      identity = layout?.original ?? { dev: dev.toString(), ino: ino.toString(), birthtimeMs: Number(stat.birthtimeMs) };
      // The rows were appended without a flush; from here on this file is an original others rely on.
      flushFileToDisk(fd);
    } finally {
      closeSync(fd);
    }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const start = layout?.currentStart ?? 0;
    const target = join(this.dir, pendingFileName(identity, start, size));
    if (existsSync(target)) throw new LedgerCompactionError("the renamed file already exists");
    renameDurably(ledgerPath, target);
    this.step("renamed");
    const renamed = readLedgerLayout(ledgerPath)!;
    writeManifest(this.dir, identity, { start: renamed.base, currentStart: renamed.currentStart });
    this.step("recorded");
  }

  async withPending<T>(layout: LedgerLayout, piece: LedgerPiece, work: (context: {
    parts: PlannedPart[]; ledgerId: string; read: LedgerRead; fd: number; before: FileFacts;
  }) => Promise<T>): Promise<T> {
    const fd = openSync(piece.path, "r");
    try {
      const before = facts(fstatSync(fd));
      const read: LedgerRead = (target, offset, length, position) => readSync(fd, target, offset, length, position - piece.start);
      // The layout was read a moment earlier; a row that arrived since belongs to the next run.
      const parts = planParts(this.dir, layout.original, piece, piece.start + before.size, read, this.partBytes);
      return await work({ parts, ledgerId: ledgerIdentityText(layout.original), read, fd, before });
    } finally {
      closeSync(fd);
    }
  }

  /** Write the parts of one renamed file next to it. Readers keep using the plain file. */
  async compress(layout: LedgerLayout, piece: LedgerPiece): Promise<void> {
    await this.withPending(layout, piece, async ({ parts, ledgerId, read, before }) => {
      const wanted = new Set(parts.map(part => part.path));
      for (const path of layout.superseded) if (!wanted.has(path)) removeIfPresent(path);
      const missing = parts.filter(part => !existsSync(part.path));
      if (missing.length === 0) return;
      try {
        assertSpace(this.dir, before.size * SPACE_PER_BYTE);
        let original = 0;
        let stored = 0;
        for (const part of missing) {
          const temporary = part.path + TEMPORARY_SUFFIX;
          removeIfPresent(temporary);
          let reported = 0;
          await writeLedgerPart(temporary, { ledgerId, start: part.start, end: part.end, nextStart: part.nextStart }, read, async done => {
            const bytes = done - reported;
            reported = done;
            await this.pause(bytes);
          });
          this.step("part-written");
          stored += await comparePart(temporary, { ...part, ledgerId }, read, this.pause);
          original += part.end - part.start;
          this.step("part-verified");
          if (stored > original * (1 - MIN_SAVING)) throw new LedgerCompactionError("compression would save less than a quarter of the space");
          renameDurably(temporary, part.path);
          this.step("part-published");
        }
      } catch (error) {
        // Keep one copy only: the plain one. What cannot be removed here is ignored by readers and swept later.
        for (const part of parts) for (const path of [part.path, part.path + TEMPORARY_SUFFIX]) {
          try { removeIfPresent(path); } catch { /* reported by the error below */ }
        }
        throw error;
      }
    });
  }

  /** Milliseconds until the plain file may go, 0 when it is gone. */
  async retirePlainFile(layout: LedgerLayout, piece: LedgerPiece): Promise<number> {
    const graceMs = this.options.graceMs ?? LEDGER_GRACE_MS;
    // Renaming and appending both move the change time, so either starts the wait again. A clock that
    // was set back only makes it longer, up to one full period from now.
    const age = this.now() - statSync(piece.path).ctimeMs;
    if (age < graceMs) return Math.min(graceMs, graceMs - age);
    return this.withPending(layout, piece, async ({ parts, ledgerId, read, fd, before }) => {
      // Checked again although it was checked when written: this is what the deletion rests on.
      for (const part of parts) {
        if (!existsSync(part.path)) return 1;
        try {
          await comparePart(part.path, { ...part, ledgerId }, read, this.pause);
        } catch (error) {
          for (const candidate of parts) removeIfPresent(candidate.path);
          throw error;
        }
      }
      flushDirectoryToDisk(this.dir);
      this.step("before-delete");
      if (!unchanged(before, facts(fstatSync(fd))) || !unchanged(before, facts(statSync(piece.path)))) return 1;
      // From here on the parts are the ledger. The plain file stays until it is known to hold nothing more.
      const retired = join(this.dir, retiredName(basename(piece.path), before.size));
      renameDurably(piece.path, retired);
      this.step("retired");
      deletePlainFile(retired, before.size, this.options.ledgerPath, this.step);
      this.step("deleted");
      flushDirectoryToDisk(this.dir);
      return 0;
    });
  }

  /** Drop the oldest parts that the size limit does not need. Never leaves less than a trim would. */
  enforceLimit(): void {
    const { maxBytes, ledgerPath } = this.options;
    const layout = readLedgerLayout(ledgerPath);
    if (maxBytes === undefined || !layout) return;
    const sizes = layout.pieces.map(storedBytes);
    let total = sizes.reduce((sum, size) => sum + size, statSync(ledgerPath, { throwIfNoEntry: false })?.size ?? 0);
    if (total <= maxBytes) return;
    const target = Math.floor(maxBytes * USAGE_LEDGER_RETENTION_TARGET_RATIO);
    let count = 0;
    while (layout.pieces[count]?.kind === "part" && total - sizes[count]! >= target) total -= sizes[count++]!;
    if (count === 0) return;
    // Recorded first: a crash in between leaves files that readers already ignore.
    writeManifest(this.dir, layout.original, { start: layout.pieces[count - 1]!.nextStart, currentStart: layout.currentStart });
    this.step("drop-recorded");
    for (const piece of layout.pieces.slice(0, count)) unlinkSync(piece.path);
  }

  shouldRename(): boolean {
    const { rotate, maxBytes, rotateBytes = LEDGER_ROTATE_BYTES, ledgerPath } = this.options;
    const limited = maxBytes === undefined ? rotateBytes : Math.max(1, Math.min(rotateBytes, Math.floor(maxBytes / PARTS_PER_LIMIT)));
    // With a limit, a ledger that is already split has to keep moving or nothing could be dropped.
    if (!rotate && (maxBytes === undefined || readLedgerLayout(ledgerPath) === null)) return false;
    return (statSync(ledgerPath, { throwIfNoEntry: false })?.size ?? 0) >= limited;
  }
}

function storedBytes(piece: LedgerPiece): number {
  if (piece.kind === "pending") return statSync(piece.path).size;
  const part = openLedgerPart(piece.path);
  try { return part.end - part.start; } finally { part.close(); }
}

/** One pass over everything that is due. A failure leaves every row readable and throws. */
export async function compactUsageLedger(options: CompactionOptions): Promise<CompactionOutcome> {
  const run = new Run(options);
  run.sweep();
  let delayMs = 0;
  const finishPending = async (): Promise<void> => {
    const layout = readLedgerLayout(options.ledgerPath);
    delayMs = 0;
    for (const piece of layout?.pieces ?? []) {
      if (piece.kind !== "pending") continue;
      await run.compress(layout!, piece);
      const wait = await run.retirePlainFile(layout!, piece);
      if (wait > 0) delayMs = Math.max(delayMs, wait);
    }
  };
  await finishPending();
  // One renamed file at a time, so a file that cannot be compressed never becomes two.
  if (delayMs === 0 && run.shouldRename()) {
    try {
      run.rename();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EBUSY") return { kind: "in-use" };
      throw error;
    }
    await finishPending();
  }
  run.enforceLimit();
  return delayMs > 0 ? { kind: "waiting", delayMs } : { kind: "idle" };
}

/**
 * Deletes the pieces after their rows are back in usage.jsonl. The manifest goes last: it is what says
 * so, and how much of each plain file was copied.
 */
function deletePieces(ledgerPath: string, plain: Record<string, number>, step: (step: CompactionStep) => void): void {
  const dir = usageSegmentsDir(ledgerPath);
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const retired = RETIRED.exec(name);
    if (retired) deletePlainFile(path, Number(retired[2]), ledgerPath, step, retired[3] === undefined ? undefined : Number(retired[3]));
    else if (plain[name] !== undefined) deletePlainFile(path, plain[name], ledgerPath, step);
    else if (isLedgerPieceName(name) || name.endsWith(TEMPORARY_SUFFIX) || name === LEDGER_STATUS_NAME) removeIfPresent(path);
    else continue;
    step("restore-piece-deleted");
  }
  flushDirectoryToDisk(dir);
  removeIfPresent(join(dir, LEDGER_MANIFEST_NAME));
  try { rmdirSync(dir); } catch { /* it holds a file that is not ours */ }
}

export type RestoreOutcome = { kind: "plain" } | { kind: "restored"; bytes: number };

/**
 * Put every row back into one plain usage.jsonl and remove the parts. Also the way out when a renamed
 * file grew past its gap, which makes ordinary reads fail.
 */
export async function restoreUsageLedger(options: Pick<CompactionOptions, "ledgerPath" | "pause" | "onStep">): Promise<RestoreOutcome> {
  const { ledgerPath } = options;
  const run = new Run({ ...options, rotate: false });
  if (existsSync(run.dir)) {
    const mark = readRestoreMark(ledgerPath);
    if (mark.state === "committed") {
      deletePieces(ledgerPath, mark.plain, run.step);
      return { kind: "restored", bytes: statSync(ledgerPath).size };
    }
    run.deleteRetired(mark.state === "open");
  }
  const layout = readLedgerLayout(ledgerPath, { allowOverflow: true });
  if (!layout) return { kind: "plain" };
  const temporary = join(run.dir, RESTORE_NAME);
  removeIfPresent(temporary);
  assertSpace(run.dir, layout.pieces.reduce((sum, piece) => sum + storedBytes(piece), statSync(ledgerPath, { throwIfNoEntry: false })?.size ?? 0));

  let current: number | undefined;
  const output = openSync(temporary, "wx+", 0o600);
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  let bytes = 0;
  let lastByte = 0x0a;
  const put = (chunk: Buffer): void => {
    writeFully(output, chunk);
    hash.update(chunk);
    bytes += chunk.length;
    lastByte = chunk[chunk.length - 1]!;
  };
  const copy = async (read: LedgerRead, from: number, end: number): Promise<void> => {
    // A row that was cut off must not run into the next file.
    if (lastByte !== 0x0a && from < end) put(Buffer.from("\n"));
    for (let position = from; position < end;) {
      const count = read(buffer, 0, Math.min(buffer.length, end - position), position);
      if (count <= 0) throw new LedgerCompactionError("a ledger file ended early");
      put(buffer.subarray(0, count));
      position += count;
      await run.pause(count);
    }
  };
  let committed = false;
  let linked = false;
  try {
    const plainSizes = new Map<string, number>();
    for (const piece of layout.pieces) {
      if (piece.kind === "part") {
        const part = openLedgerPart(piece.path);
        try {
          if (part.start !== piece.start || part.nextStart !== piece.nextStart) throw new LedgerCompactionError(`${piece.path} holds another range than its name says`);
          await copy(part.read, part.start, part.end);
        } finally { part.close(); }
        continue;
      }
      const fd = openSync(piece.path, "r");
      try {
        const size = fstatSync(fd).size;
        plainSizes.set(basename(piece.path), size);
        await copy((target, offset, length, position) => readSync(fd, target, offset, length, position), 0, size);
      } finally { closeSync(fd); }
    }
    try { current = openSync(ledgerPath, "r"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const readCurrent: LedgerRead = (target, offset, length, position) => readSync(current!, target, offset, length, position);
    let copied = 0;
    if (current !== undefined) {
      copied = fstatSync(current).size;
      await copy(readCurrent, 0, copied);
    }
    // Everything written so far is read back before anything is replaced.
    const check = createHash("sha256");
    for (let position = 0; position < bytes;) {
      const count = readSync(output, buffer, 0, Math.min(buffer.length, bytes - position), position);
      if (count <= 0) break;
      check.update(buffer.subarray(0, count));
      position += count;
      await run.pause(count);
    }
    if (check.digest("hex") !== hash.copy().digest("hex")) throw new LedgerCompactionError("the restored file could not be read back");
    run.step("restore-written");
    writeManifest(run.dir, layout.original, { start: layout.base, currentStart: layout.currentStart, restored: { ...restoredHead(output, bytes), plain: Object.fromEntries(plainSizes) } });
    run.step("restore-marked");
    // No await from here to the rename: only another program can still append.
    if (current !== undefined) {
      const size = fstatSync(current).size;
      if (size > copied) {
        const tail = Buffer.allocUnsafe(size - copied);
        if (readSync(current, tail, 0, tail.length, copied) !== tail.length) throw new LedgerCompactionError("usage.jsonl could not be read");
        put(tail);
        copied = size;
      }
    } else if (existsSync(ledgerPath)) {
      throw new LedgerCompactionError("another program wrote to the usage history; run the command again");
    }
    flushFileToDisk(output);
    if (current !== undefined) {
      // A second name keeps the replaced file until rows that still reach it have been moved.
      try {
        linkSync(ledgerPath, join(run.dir, retiredName(REPLACED_NAME, copied)));
        linked = true;
        flushDirectoryToDisk(run.dir);
      } catch { /* no hard links here; the open file is checked below instead */ }
    }
    run.step("restore-linked");
    if (process.platform === "win32") {
      // Windows neither moves nor replaces a file this process still has open.
      closeSync(output);
      if (current !== undefined) closeSync(current);
      current = undefined;
    }
    renameDurably(temporary, ledgerPath, { replace: true });
    committed = true;
    flushDirectoryToDisk(dirname(ledgerPath));
    run.step("restore-committed");
    if (current !== undefined && !linked) keepLateRows(current, copied, ledgerPath, ledgerSize(ledgerPath));
    deletePieces(ledgerPath, Object.fromEntries(plainSizes), run.step);
    return { kind: "restored", bytes };
  } finally {
    if (current !== undefined) closeSync(current);
    try { closeSync(output); } catch { /* closed before the rename on Windows */ }
    if (!committed) try { removeIfPresent(temporary); } catch { /* swept by the next run */ }
  }
}

/** Why no space is being saved. Written by the proxy, read by `ocx storage ledger status`. */
export interface LedgerCompactionFailure { since: string; reason: string }

export function readCompactionFailure(ledgerPath: string): LedgerCompactionFailure | null {
  try {
    const value = JSON.parse(readFileSync(join(usageSegmentsDir(ledgerPath), LEDGER_STATUS_NAME), "utf8")) as Partial<LedgerCompactionFailure>;
    return typeof value.since === "string" && typeof value.reason === "string" ? { since: value.since, reason: value.reason } : null;
  } catch {
    return null;
  }
}

/** Keeps the first time of an unchanged reason. */
export function writeCompactionFailure(ledgerPath: string, reason: string | null, now: number): void {
  const dir = usageSegmentsDir(ledgerPath);
  const path = join(dir, LEDGER_STATUS_NAME);
  if (reason === null) {
    removeIfPresent(path);
    return;
  }
  const previous = readCompactionFailure(ledgerPath);
  if (previous?.reason === reason) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeSmallFile(path, `${JSON.stringify({ since: previous?.since ?? new Date(now).toISOString(), reason })}\n`);
}
