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
 * What remains: a program that opened a file under its old name, was stopped in the middle of its append
 * and writes after that file is deleted loses that one row. When compressing, it has to be stopped for
 * longer than the grace period, when restoring for longer than RESTORE_SETTLE_MS.
 */
import { createHash } from "node:crypto";
import { closeSync, fstatSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmdirSync, statfsSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { flushDirectoryToDisk, flushFileToDisk, flushPathToDisk, renameDurably } from "../lib/durable-sync";
import {
  isLedgerPieceName, isPendingFileName, lateLedgerBytes, LEDGER_MANIFEST_NAME, ledgerIdentityText, ledgerManifestText, openLedgerPiece, partFileName, pendingFileName,
  readLedgerLayout, readRestoreMark, restoredHead, usageSegmentsDir, type LedgerIdentity, type LedgerLayout, type LedgerManifest, type LedgerPiece,
} from "./ledger-layout";
import { completeRowsEnd, continuedRowStart, CUT_OFF_ROW_MS, CUT_OFF_ROW_PATIENT_MS, deleteOutgoingFile, endsInsideRow, isInUse, moveRows, outgoingName, parseOutgoingName, type OutgoingStep } from "./ledger-outgoing";
import { openLedgerPart, writeFully, writeLedgerPart, type LedgerRead } from "./ledger-part";
import { USAGE_LEDGER_RETENTION_TARGET_RATIO } from "./retention-contract";

/** usage.jsonl is renamed once it is this large. */
export const LEDGER_ROTATE_BYTES = 256 * 1024 * 1024;
/** Original bytes in one compressed part. */
export const LEDGER_PART_BYTES = 512 * 1024 * 1024;
/** How long the plain file stays after its last change, the rename included. */
export const LEDGER_GRACE_MS = 60 * 60_000;
/** An old file can wait a day for the rest of a row, so it is not looked at every minute. */
const OUTGOING_RETRY_MS = 10 * 60_000;
const PARTS_PER_LIMIT = 8;
const MIN_SAVING = 0.25;
const SPACE_PER_BYTE = 0.2;
const SPACE_RESERVE_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;
const TEMPORARY_SUFFIX = ".tmp";
const RESTORE_NAME = "restore" + TEMPORARY_SUFFIX;
const LINK_PROBE_NAME = "link" + TEMPORARY_SUFFIX;
const NO_SECOND_NAME = "this disk cannot give a file a second name, which a safe restore needs. Nothing was changed";
const COPY_HINT = "`ocx storage ledger print` still writes out every row";
/** The usage.jsonl that a restore replaced, as an outgoing file. */
const REPLACED_NAME = "replaced";
/** An append opens, writes and closes at once. After this long, none that began before a rename is left. */
export const RESTORE_SETTLE_MS = 2_000;
const SWITCH_ATTEMPTS = 20;
const SWITCH_RETRY_MS = 100;
export const LEDGER_STATUS_NAME = "status.json";

export type CompactionStep =
  | "renamed" | "recorded" | "part-written" | "part-verified" | "part-published" | "before-delete" | "retired" | OutgoingStep | "deleted"
  | "drop-recorded" | "restore-written" | "restore-marked" | "restore-linked" | "restore-committed" | "restore-piece-deleted";

export interface CompactionOptions {
  ledgerPath: string;
  /** Rename usage.jsonl when it is large enough. Without it, a run only finishes what was started. */
  rotate: boolean;
  maxBytes?: number;
  rotateBytes?: number;
  partBytes?: number;
  graceMs?: number;
  settleMs?: number;
  /** How long an old file that ends inside a row is kept, in case the rest still comes. */
  cutOffMs?: number;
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

/** Unlike existsSync, this fails when nobody can tell. Taking an unfinished restore for a missing one would hide rows. */
const exists = (path: string): boolean => statSync(path, { throwIfNoEntry: false }) !== undefined;

function removeIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function sameFile(a: string, b: string): boolean {
  const [first, second] = [a, b].map(path => statSync(path, { bigint: true, throwIfNoEntry: false }));
  return first !== undefined && second !== undefined && first.dev === second.dev && first.ino === second.ino;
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

type RestoredFile = { dev: bigint; ino: bigint; birthtimeNs?: bigint };

class Run {
  readonly dir: string;
  readonly pause: (bytes: number) => Promise<void>;
  readonly step: (step: CompactionStep) => void;
  readonly now: () => number;
  private firstRestoredFile?: RestoredFile;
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

  /**
   * Clear what an interrupted run left: unfinished files, a restore that never happened, dropped parts.
   * False when an outgoing file has to stay for now; usage.jsonl must not be renamed until it is gone.
   */
  async sweep(): Promise<boolean> {
    if (!exists(this.dir)) return true;
    const mark = readRestoreMark(this.options.ledgerPath);
    removeIfPresent(join(this.dir, LINK_PROBE_NAME));
    if (mark.state === "committed") return this.deletePieces(mark.plain);
    for (const name of readdirSync(this.dir)) if (name.endsWith(TEMPORARY_SUFFIX)) removeIfPresent(join(this.dir, name));
    const clear = this.deleteOutgoing();
    const layout = readLedgerLayout(this.options.ledgerPath);
    if (!layout) return clear;
    if (mark.state === "open" || !layout.recorded) writeManifest(this.dir, layout.original, { start: layout.base, currentStart: layout.currentStart });
    for (const path of layout.dropped) removeIfPresent(path);
    return clear;
  }

  /** Finish deletions that were cut off. False when one has to wait. */
  deleteOutgoing(): boolean {
    let clear = true;
    for (const fileName of readdirSync(this.dir)) {
      const outgoing = parseOutgoingName(fileName);
      if (!outgoing) continue;
      // A restore that never happened: this is a second name of the usage.jsonl in use.
      const path = join(this.dir, fileName);
      if (sameFile(path, this.options.ledgerPath)) unlinkSync(path);
      // Its rows are in the restored file, but another program put its own file there instead.
      else if (outgoing.name === REPLACED_NAME && readRestoreMark(this.options.ledgerPath).state !== "committed") {
        // With a lost manifest this can also be a finished restore, which the layout recognizes and explains.
        readLedgerLayout(this.options.ledgerPath, { allowOverflow: true });
        throw new LedgerCompactionError(strandedRowsMessage(path));
      }
      else clear = this.deleteOutgoingFile(path) && clear;
    }
    return clear;
  }

  deleteOutgoingFile(path: string): boolean {
    return deleteOutgoingFile(path, { ledgerPath: this.options.ledgerPath, now: this.now, cutOffMs: this.options.cutOffMs ?? CUT_OFF_ROW_PATIENT_MS, step: this.step });
  }

  /**
   * Deletes the pieces after their rows are back in usage.jsonl. `plain` says how much of each plain file
   * was copied. The manifest goes last, because it is what says so, and the oldest piece before it, because
   * readers recognize a restored file by it if the manifest is lost. False when a file has to wait.
   */
  async deletePieces(plain: Record<string, number>, written?: RestoredFile): Promise<boolean> {
    // A run that ended right after the switch may not have made it durable, and this deletes the originals.
    flushDirectoryToDisk(dirname(this.options.ledgerPath));
    await Bun.sleep(this.options.settleMs ?? RESTORE_SETTLE_MS);
    // A resumed restore closes the file after comparing it. Its number can be reused during the wait.
    const verified = written ?? await this.compareRestoredFile();
    // A replacement can match the checksum but lack rows copied after the manifest was written.
    const first = this.firstRestoredFile ??= verified;
    const matches = (file?: RestoredFile) => file?.dev === first.dev
      && file.ino === first.ino
      && (first.birthtimeNs === undefined || file.birthtimeNs === undefined || file.birthtimeNs === first.birthtimeNs);
    // Last, because another program can replace the file at any time. Nothing below waits.
    const used = statSync(this.options.ledgerPath, { bigint: true, throwIfNoEntry: false });
    if (!matches(verified) || !matches(used)) throw this.notTheRestoredFile();
    if (first.birthtimeNs === undefined && used) this.firstRestoredFile = used;
    let clear = true;
    for (const name of readdirSync(this.dir).sort().reverse()) {
      let path = join(this.dir, name);
      if (plain[name] !== undefined) {
        const target = join(this.dir, outgoingName(name, plain[name]));
        try {
          renameDurably(path, target);
        } catch (error) {
          if (!isInUse(error)) throw error;
          clear = false;
          continue;
        }
        path = target;
        this.step("retired");
      }
      if (parseOutgoingName(basename(path))) clear = this.deleteOutgoingFile(path) && clear;
      else if (isPendingFileName(name)) throw new LedgerCompactionError(`${path} is not part of the restored file, so it is kept`);
      else if (isLedgerPieceName(name) || name.endsWith(TEMPORARY_SUFFIX) || name === LEDGER_STATUS_NAME) removeIfPresent(path);
      else continue;
      this.step("restore-piece-deleted");
    }
    flushDirectoryToDisk(this.dir);
    if (!clear) return false;
    removeIfPresent(join(this.dir, LEDGER_MANIFEST_NAME));
    try { rmdirSync(this.dir); } catch { /* it holds a file that is not ours */ }
    return true;
  }

  private notTheRestoredFile(): LedgerCompactionError {
    return new LedgerCompactionError(`usage.jsonl is not the restored file any more. Stop OpenCodex and keep both usage.jsonl and the remaining files in ${this.dir} until you have checked the history.`);
  }

  /** What the deletion of the originals rests on. Another program may have changed the file since a run was cut off. */
  private async compareRestoredFile(): Promise<RestoredFile> {
    const { ledgerPath } = this.options;
    const mark = readRestoreMark(ledgerPath);
    if (mark.state !== "committed") throw this.notTheRestoredFile();
    const hash = createHash("sha256");
    const fd = openSync(ledgerPath, "r");
    try {
      const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
      for (let position = 0; position < mark.bytes;) {
        const count = readSync(fd, buffer, 0, Math.min(buffer.length, mark.bytes - position), position);
        if (count <= 0) break;
        hash.update(buffer.subarray(0, count));
        position += count;
        await this.pause(count);
      }
      if (hash.digest("hex") !== mark.sha256) throw this.notTheRestoredFile();
      return fstatSync(fd, { bigint: true });
    } finally { closeSync(fd); }
  }

  /** Give the plain ledger its final name. The next append creates a new usage.jsonl. */
  rename(): void {
    const { ledgerPath } = this.options;
    const layout = readLedgerLayout(ledgerPath);
    // They belong to a finished restore. Next to a new file they would make the whole history unreadable.
    if (!layout && exists(this.dir) && readdirSync(this.dir).some(isLedgerPieceName)) throw new LedgerCompactionError("old history files are still there");
    // The name says how long the file is at least, so this is measured before the flush makes it true.
    const { size, birthtimeMs } = statSync(ledgerPath);
    // The rows were appended without a flush; from here on this file is an original others rely on.
    flushPathToDisk(ledgerPath);
    const { dev, ino } = statSync(ledgerPath, { bigint: true });
    const identity: LedgerIdentity = layout?.original ?? { dev: dev.toString(), ino: ino.toString(), birthtimeMs };
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const start = layout?.currentStart ?? 0;
    const target = join(this.dir, pendingFileName(identity, start, size));
    if (exists(target)) throw new LedgerCompactionError("the renamed file already exists");
    this.assertRestorable();
    renameDurably(ledgerPath, target);
    this.step("renamed");
    const renamed = readLedgerLayout(ledgerPath)!;
    writeManifest(this.dir, identity, { start: renamed.base, currentStart: renamed.currentStart });
    this.step("recorded");
  }

  /** A restore needs second names, which some disks do not have. Better not to start than to have no way back. */
  private assertRestorable(): void {
    const probe = join(this.dir, LINK_PROBE_NAME);
    removeIfPresent(probe);
    try {
      linkSync(this.options.ledgerPath, probe);
    } catch (error) {
      removeIfPresent(probe);
      throw new LedgerCompactionError(`${NO_SECOND_NAME} (${(error as NodeJS.ErrnoException).code})`);
    }
    unlinkSync(probe);
  }

  async withPending<T>(layout: LedgerLayout, piece: LedgerPiece, work: (context: {
    parts: PlannedPart[]; ledgerId: string; read: LedgerRead; before: FileFacts;
  }) => Promise<T>): Promise<T> {
    const fd = openSync(piece.path, "r");
    try {
      const before = facts(fstatSync(fd));
      const read: LedgerRead = (target, offset, length, position) => readSync(fd, target, offset, length, position - piece.start);
      // The layout was read a moment earlier; a row that arrived since belongs to the next run.
      const parts = planParts(this.dir, layout.original, piece, piece.start + before.size, read, this.partBytes);
      return await work({ parts, ledgerId: ledgerIdentityText(layout.original), read, before });
    } finally {
      closeSync(fd);
    }
  }

  /** Write the parts of one renamed file next to it. Readers keep using the plain file. */
  async compress(layout: LedgerLayout, piece: LedgerPiece): Promise<void> {
    await this.withPending(layout, piece, async ({ parts, ledgerId, read, before }) => {
      const wanted = new Set(parts.map(part => part.path));
      for (const path of layout.superseded) if (!wanted.has(path)) removeIfPresent(path);
      const missing = parts.filter(part => !exists(part.path));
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

  private endsInsideRow(path: string): boolean {
    const fd = openSync(path, "r");
    try { return endsInsideRow(fd); } finally { closeSync(fd); }
  }

  /** Milliseconds until the plain file may go, 0 when it is gone. */
  async retirePlainFile(layout: LedgerLayout, piece: LedgerPiece): Promise<number> {
    const graceMs = Math.max(this.options.graceMs ?? LEDGER_GRACE_MS, this.endsInsideRow(piece.path) ? this.options.cutOffMs ?? CUT_OFF_ROW_PATIENT_MS : 0);
    // Renaming and appending both move the change time, so either starts the wait again. A clock that
    // was set back only makes it longer, up to one full period from now.
    const age = this.now() - statSync(piece.path).ctimeMs;
    if (age < graceMs) return Math.min(graceMs, graceMs - age);
    // Compared again although it was compared when written: this is what the deletion rests on.
    const compared = await this.withPending(layout, piece, async ({ parts, ledgerId, read, before }) => {
      for (const part of parts) {
        if (!exists(part.path)) return null;
        try {
          await comparePart(part.path, { ...part, ledgerId }, read, this.pause);
        } catch (error) {
          for (const candidate of parts) removeIfPresent(candidate.path);
          throw error;
        }
      }
      return before;
    });
    flushDirectoryToDisk(this.dir);
    this.step("before-delete");
    if (compared === null || !unchanged(compared, facts(statSync(piece.path)))) return 1;
    const outgoing = join(this.dir, outgoingName(basename(piece.path), compared.size));
    try {
      renameDurably(piece.path, outgoing);
    } catch (error) {
      if (isInUse(error)) return CUT_OFF_ROW_MS;
      throw error;
    }
    // From here on the parts are the ledger. The plain file stays until it holds nothing they lack.
    this.step("retired");
    if (!this.deleteOutgoingFile(outgoing)) return OUTGOING_RETRY_MS;
    this.step("deleted");
    flushDirectoryToDisk(this.dir);
    return 0;
  }

  /** Drop the oldest parts that the size limit does not need. Never leaves less than a trim would. */
  enforceLimit(): void {
    const { maxBytes, ledgerPath } = this.options;
    const layout = readLedgerLayout(ledgerPath);
    if (maxBytes === undefined || !layout) return;
    const sizes = layout.pieces.map(piece => rowBytes(piece, layout.original));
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

function rowBytes(piece: LedgerPiece, original: LedgerIdentity): number {
  if (piece.kind === "pending") return statSync(piece.path).size;
  const part = openLedgerPiece(piece, original);
  try { return part.end - part.start; } finally { part.close(); }
}

/** One pass over everything that is due. A failure leaves every row readable and throws. */
export async function compactUsageLedger(options: CompactionOptions): Promise<CompactionOutcome> {
  const run = new Run(options);
  if (!await run.sweep()) return { kind: "waiting", delayMs: OUTGOING_RETRY_MS };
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
  try {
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
  } catch (error) {
    // Nobody else applies the limit to a split ledger, so a file that cannot be compressed must not stop it.
    try { run.enforceLimit(); } catch { /* the first error says why nothing is saved */ }
    throw error;
  }
  run.enforceLimit();
  return delayMs > 0 ? { kind: "waiting", delayMs } : { kind: "idle" };
}

/** Read again before each try, since files that are done are not listed under their old names any more. */
function readRestoredPlain(ledgerPath: string): Record<string, number> {
  const mark = readRestoreMark(ledgerPath);
  if (mark.state !== "committed") throw new LedgerCompactionError("usage.jsonl was replaced while the old history files were removed");
  return mark.plain;
}

function strandedRowsMessage(path: string): string {
  return `usage.jsonl was replaced by another program while a restore ran. The rows it held before are in ${path}, and the history lacks them. To get them back, run \`ocx stop\`, append that file to usage.jsonl unless usage.jsonl already has its rows, move that file to another folder, and run \`ocx storage ledger restore --yes\``;
}

/** Rows that no run can bring back on its own, and what to do about them. */
export function strandedRows(ledgerPath: string): string | null {
  const dir = usageSegmentsDir(ledgerPath);
  if (!exists(dir)) return null;
  const name = readdirSync(dir).find(candidate => parseOutgoingName(candidate)?.name === REPLACED_NAME && !sameFile(join(dir, candidate), ledgerPath));
  // Asked last: a restore that is switching files right now is finished by then.
  return name === undefined || readRestoreMark(ledgerPath).state === "committed" ? null : strandedRowsMessage(join(dir, name));
}

/**
 * Bytes of rows that reached an old file late and are not in the ledger yet, because the run that moves
 * them was cut off. Readers do not see them until the next run or restore has finished it.
 */
export function waitingRowBytes(ledgerPath: string): number {
  const dir = usageSegmentsDir(ledgerPath);
  let names: string[];
  try { names = readdirSync(dir); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  const mark = readRestoreMark(ledgerPath);
  return names.reduce((sum, name) => {
    const path = join(dir, name);
    const outgoing = parseOutgoingName(name);
    const covered = outgoing?.name === REPLACED_NAME && mark.state !== "committed" ? 0
      : outgoing?.covered ?? (mark.state === "committed" ? mark.plain[name] : undefined);
    if (covered === undefined || sameFile(path, ledgerPath)) return sum;
    return sum + Math.max(0, (statSync(path, { throwIfNoEntry: false })?.size ?? 0) - covered);
  }, 0);
}

export type RestoreOutcome = { kind: "plain" } | { kind: "restored"; bytes: number };

/** Whether the restored file has its final name, or that is not known. Then nothing may be taken back. */
function mayBeSwitched(temporary: string, ledgerPath: string): boolean {
  try {
    return statSync(temporary, { throwIfNoEntry: false }) === undefined || sameFile(temporary, ledgerPath);
  } catch {
    return true;
  }
}

/** Give the restored file its name where no usage.jsonl was. One that appeared since must not be replaced. */
function publishAsNew(temporary: string, ledgerPath: string): void {
  // On Windows a move without "replace" does that. Elsewhere a rename always replaces, but a link never does.
  if (process.platform === "win32") return renameDurably(temporary, ledgerPath);
  try {
    linkSync(temporary, ledgerPath);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    throw new LedgerCompactionError(code === "EEXIST" ? WRITTEN_MEANWHILE : `${NO_SECOND_NAME} (${code}). ${COPY_HINT}`);
  }
  flushDirectoryToDisk(dirname(ledgerPath));
}

const WRITTEN_MEANWHILE = "another program wrote to the usage history; run the command again";

/**
 * Put every row back into one plain usage.jsonl and remove the parts. Also the way out when a renamed
 * file grew past its gap, which makes ordinary reads fail.
 */
export async function restoreUsageLedger(options: Pick<CompactionOptions, "ledgerPath" | "pause" | "settleMs" | "now" | "onStep">): Promise<RestoreOutcome> {
  const { ledgerPath } = options;
  const run = new Run({ ...options, rotate: false, cutOffMs: CUT_OFF_ROW_MS });
  /** A row that is still being written holds this up for CUT_OFF_ROW_MS at most. */
  const finish = async (work: () => boolean | Promise<boolean>): Promise<void> => {
    for (const deadline = Date.now() + 2 * CUT_OFF_ROW_MS; !await work();) {
      if (Date.now() > deadline) throw new LedgerCompactionError("another program keeps an old history file open. No row is lost; run the command again when it has ended");
      await Bun.sleep(1000);
    }
  };
  if (exists(run.dir)) {
    // A run that was cut off can have left this second name of a plain file, which would outlive its deletion.
    removeIfPresent(join(run.dir, LINK_PROBE_NAME));
    const mark = readRestoreMark(ledgerPath);
    if (mark.state === "committed") {
      await finish(() => run.deletePieces(readRestoredPlain(ledgerPath)));
      return { kind: "restored", bytes: statSync(ledgerPath).size };
    }
    await finish(() => run.deleteOutgoing());
  }
  const layout = readLedgerLayout(ledgerPath, { allowOverflow: true });
  if (!layout) {
    try { rmdirSync(run.dir); } catch { /* there is none, or it holds something */ }
    return { kind: "plain" };
  }
  const temporary = join(run.dir, RESTORE_NAME);
  removeIfPresent(temporary);
  assertSpace(run.dir, layout.pieces.reduce((sum, piece) => sum + rowBytes(piece, layout.original), statSync(ledgerPath, { throwIfNoEntry: false })?.size ?? 0));

  let current: number | undefined;
  let output = openSync(temporary, "wx+", 0o600);
  /** Closing one twice would close whatever file has its number by then. */
  const open = new Set([output]);
  const close = (): void => {
    for (const fd of open) {
      open.delete(fd);
      try { closeSync(fd); } catch { /* everything in it was flushed, or is not needed any more */ }
    }
  };
  /** Set when the file was opened again, where writing would start at the front. */
  let outputEnd: number | undefined;
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  let bytes = 0;
  let lastByte = 0x0a;
  const write = (chunk: Buffer): void => {
    writeFully(output, chunk, outputEnd);
    if (outputEnd !== undefined) outputEnd += chunk.length;
    hash.update(chunk);
    bytes += chunk.length;
    lastByte = chunk[chunk.length - 1]!;
  };
  const endLine = (): void => {
    if (lastByte !== 0x0a) write(Buffer.from("\n"));
  };
  /**
   * The only way into the restored file. Whatever is there may end in a cut-off row, so every range starts on
   * a line of its own. One that goes on in a file therefore begins at `continuedRowStart`.
   */
  const copy = async (read: LedgerRead, from: number, end: number): Promise<void> => {
    if (from < end) endLine();
    for (let position = from; position < end;) {
      const count = read(buffer, 0, Math.min(buffer.length, end - position), position);
      if (count <= 0) throw new LedgerCompactionError("a ledger file ended early");
      write(buffer.subarray(0, count));
      position += count;
      await run.pause(count);
    }
  };
  let committed = false;
  try {
    const plainSizes = new Map<string, number>();
    for (const piece of layout.pieces) {
      if (piece.kind === "part") {
        const part = openLedgerPiece(piece, layout.original);
        try {
          await copy(part.read, part.start, part.end);
        } finally { part.close(); }
        continue;
      }
      const fd = openSync(piece.path, "r");
      try {
        // A row that is still being written is moved later, as a whole.
        const end = completeRowsEnd(fd, 0, run.now());
        plainSizes.set(basename(piece.path), end);
        await copy((target, offset, length, position) => readSync(fd, target, offset, length, position), 0, end);
      } finally { closeSync(fd); }
    }
    try { open.add(current = openSync(ledgerPath, "r")); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const readCurrent: LedgerRead = (target, offset, length, position) => readSync(current!, target, offset, length, position);
    let copied = 0;
    /** Which file was copied, because usage.jsonl could name another one later. */
    let copiedFile: { dev: bigint; ino: bigint } | undefined;
    if (current !== undefined) {
      copiedFile = fstatSync(current, { bigint: true });
      copied = completeRowsEnd(current, 0, run.now());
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
    const sha256 = hash.copy().digest("hex");
    const writtenStat = fstatSync(output, { bigint: true });
    // Windows NTFS file-system tunneling can replace restore.tmp's creation time with the old
    // usage.jsonl's CreationTime when MoveFileExW moves it into place. NTFS file IDs include a
    // reuse sequence number, so compare (dev, ino) across the move and adopt the post-move
    // birthtimeNs on the first deletePieces check.
    const written: RestoredFile = process.platform === "win32"
      ? { dev: writtenStat.dev, ino: writtenStat.ino }
      : writtenStat;
    if (check.digest("hex") !== sha256) throw new LedgerCompactionError("the restored file could not be read back");
    run.step("restore-written");
    writeManifest(run.dir, layout.original, { start: layout.base, currentStart: layout.currentStart, restored: { ...restoredHead(output, bytes), sha256, plain: Object.fromEntries(plainSizes) } });
    run.step("restore-marked");
    // A second name keeps the replaced file until rows that still reach it have been moved.
    let second = "";
    for (let attempt = 1; !committed; attempt += 1) {
      if (current === undefined && exists(ledgerPath)) throw new LedgerCompactionError(WRITTEN_MEANWHILE);
      if (current !== undefined) {
        const end = completeRowsEnd(current, copied, run.now());
        await copy(readCurrent, continuedRowStart(readCurrent, copied, end), end);
        copied = end;
      }
      // The next row is appended to this file by anybody, who does not look at what is there.
      endLine();
      flushFileToDisk(output);
      if (current !== undefined) {
        second = join(run.dir, outgoingName(REPLACED_NAME, copied));
        try {
          linkSync(ledgerPath, second);
        } catch (error) {
          throw new LedgerCompactionError(`${NO_SECOND_NAME} (${(error as NodeJS.ErrnoException).code}). ${COPY_HINT}`);
        }
        const linked = statSync(second, { bigint: true });
        if (linked.dev !== copiedFile!.dev || linked.ino !== copiedFile!.ino) {
          unlinkSync(second);
          throw new LedgerCompactionError(WRITTEN_MEANWHILE);
        }
        flushDirectoryToDisk(run.dir);
      }
      run.step("restore-linked");
      if (process.platform === "win32") {
        // Windows does not replace a file that anybody has open, this process included.
        close();
      }
      try {
        // Windows cannot flush a folder. Flushing the file under its second name makes that name durable.
        if (process.platform === "win32" && second !== "") flushPathToDisk(second);
        if (current === undefined) publishAsNew(temporary, ledgerPath);
        else renameDurably(temporary, ledgerPath, { replace: true });
        committed = true;
      } catch (error) {
        if (mayBeSwitched(temporary, ledgerPath)) {
          // The second name is all that is left of the replaced file. The next run finishes from here.
          committed = true;
          throw new LedgerCompactionError(`the disk did not confirm the restored usage.jsonl (${error instanceof Error ? error.message : String(error)}). No file was removed; run the command again`);
        }
        if (second !== "" && sameFile(second, ledgerPath)) unlinkSync(second);
        if (!isInUse(error)) throw error;
        if (attempt === SWITCH_ATTEMPTS) throw new LedgerCompactionError("another program has usage.jsonl open; run the command again when it has ended");
        await Bun.sleep(SWITCH_RETRY_MS);
        // Both are only closed on Windows, which is also the only system that gets here.
        output = openSync(temporary, "r+");
        open.add(output);
        outputEnd = bytes;
        if (current !== undefined) open.add(current = openSync(ledgerPath, "r"));
      }
    }
    flushDirectoryToDisk(dirname(ledgerPath));
    run.step("restore-committed");
    // It was read back above, so it needs no second look, only that it is still in use.
    await finish(() => run.deletePieces(readRestoredPlain(ledgerPath), written));
    // Rows that arrived during the switch came on top.
    return { kind: "restored", bytes: statSync(ledgerPath, { throwIfNoEntry: false })?.size ?? bytes };
  } finally {
    close();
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
