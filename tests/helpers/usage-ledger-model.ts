/**
 * A model of a usage ledger that several programs write to while it is compressed, restored and limited.
 *
 * Before every single file operation of the code under test the other programs can act: open usage.jsonl, write
 * any piece of a row, wait for any time, close it, or stop for good inside a row. One operation of a run can also
 * fail, and a later run then goes on from there. Time is a number here, so a day costs nothing and a seed always
 * gives the same case.
 *
 * The rule at the end: every row whose last byte reached a file is there exactly once and can be read. Only these
 * may be missing, and each is counted under its reason:
 * - "unfinished": its line feed never came.
 * - "plain": another program wrote into its line. If the code under test did too, the row also has to be unreadable
 *   in the same file without what that code wrote.
 * - "split by a move": only a move of late rows to usage.jsonl wrote between its pieces. That is one more program that
 *   appends there, and any two of them can do this to each other. No other write of the code under test may be the
 *   first one there. After it the row is split already.
 * - "dropped": the size limit removed the part that held it.
 * - "after the last look": it reached an old file after the size check that directly precedes the deletion.
 * - "cut-off write": a full disk had just cut off a row that a run was moving to usage.jsonl, and another program
 *   wrote right behind it before that run could look at the file again. That can be the row it wrote, or the
 *   moved one if only its line feed was missing.
 * - "same beginning": a move that failed ended this row with a line feed, because its first piece is also the
 *   beginning of the late row that an earlier run can have started there. Nobody can tell the two apart.
 *
 * Two steps can be left out without a failure here, because the rows they are for are moved from the old file
 * later: the second copy of the current file in `restoreUsageLedger`, and the `unchanged` check in `retirePlainFile`.
 */
import { afterAll, beforeAll, expect, mock, spyOn, test } from "bun:test";
import * as nodeFs from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import * as nodeDurable from "../../src/lib/durable-sync";

const real = { ...nodeFs };
const durable = { ...nodeDurable };
const realSleep = Bun.sleep;
const realNow = Date.now;
const LF = 0x0a;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const FAULTS = ["kill", "fail", "late", "short", "short and error", "nothing stored", "full", "almost full"] as const;
/** "cut" is the part of the write that is stored. After it, "nothing" further writes store nothing at all. */
type Fault = { at: number; mode: typeof FAULTS[number]; cut?: number; nothing?: number };
const ON_WRITES: ReadonlySet<Fault["mode"]> = new Set(["short", "short and error", "nothing stored", "full", "almost full"]);
/** The longest run here needs a few thousand. More means that a loop does not end. */
const MOST_OPERATIONS = 100_000;
type Reason = "unfinished" | "plain" | "split by a move" | "dropped" | "after the last look" | "cut-off write" | "same beginning";

class Stopped extends Error {}
const failure = (operation: string, code = "EIO"): Error => Object.assign(new Error("injected " + operation), { code });

let compaction: typeof import("../../src/usage/ledger-compaction");
let layouts: typeof import("../../src/usage/ledger-layout");
let parts: typeof import("../../src/usage/ledger-part");
let windows = false;
/** The case whose code runs right now. */
let active: Model | null = null;

interface FileState {
  modified: number;
  changed: number;
  /** Who wrote the line that is still open at the end. */
  tail: { ours: boolean; others: boolean };
  /** The last time its size was read while it had a name, and after that. */
  namedLook: number;
  lateLook: number;
  deleted: { at: number; outgoing: boolean; run: number } | null;
}
/** Bytes that one call stored. "by" is null for the code under test, and "moves" says that it wrote late rows. */
interface Piece { start: number; end: number; by: Writer | null; moves: boolean; at: number }
/** "mixed" is a line that other programs and the code under test wrote into. */
interface Row { text: string; key: string; doneAt: number; excused: Reason | null; mixed: boolean }

const keyOf = (stat: { dev: bigint; ino: bigint }): string => stat.dev + ":" + stat.ino;
const bytesOf = (args: unknown[]): Buffer => {
  const data = args[1];
  if (typeof data === "string") return Buffer.from(data);
  const view = data as Uint8Array;
  const offset = Number(args[2] ?? 0);
  return Buffer.from(view.subarray(offset, args[3] === undefined ? undefined : offset + Number(args[3])));
};

/** Another program. A short one opens the file for every row, as OpenCodex does. */
class Writer {
  fd: number | null = null;
  row = "";
  written = 0;
  /** Where its row begins. */
  begin = 0;
  /** Whether it begins behind a started row of the code under test, and whether that one may be there. */
  behindOurs: "allowed" | "wrong" | null = null;
  stopped = false;
  constructor(readonly model: Model, readonly keepsOpen: boolean) {}
  /** Writes so many bytes of the row it is at. A new row begins when the last one is done. */
  write(count: number): void {
    if (this.stopped || this.model.diskIsFull) return;
    if (this.fd === null) {
      const isNew = real.statSync(this.model.ledger, { throwIfNoEntry: false }) === undefined;
      try { this.fd = real.openSync(this.model.ledger, "a+"); } catch { return; }
      if (isNew) this.model.created(this.fd);
    }
    if (this.row === "") { this.row = this.model.newRow(); this.written = 0; }
    const piece = this.row.slice(this.written, this.written + Math.max(1, count));
    this.model.foreignWrite(this, this.fd, piece);
    this.written += piece.length;
    this.model.note((this.keepsOpen ? "holder" : "writer") + " writes " + piece.length + (this.written === this.row.length ? " and ends " : " of ") + this.row.slice(14, 19));
    if (this.written < this.row.length) return;
    this.model.finished(this, this.fd, this.row.slice(0, -1));
    this.row = "";
    if (!this.keepsOpen) this.close();
  }
  get left(): number { return this.row === "" ? 0 : this.row.length - this.written; }
  stop(): void { this.stopped = true; if (!this.keepsOpen) this.close(); }
  close(): void { if (this.fd !== null) real.closeSync(this.fd); this.fd = null; }
}

export class Model {
  readonly home = real.mkdtempSync(join(tmpdir(), "ocx-ledger-model-"));
  readonly ledger = join(this.home, "usage.jsonl");
  readonly rows: Row[] = [];
  readonly trace: string[] = [];
  readonly problems: string[] = [];
  readonly excused: Partial<Record<Reason, number>> = {};
  /** How often a move went on after a run that was ended, and usage.jsonl ended inside another program's row. */
  readonly reached = { "resumed behind a started row": 0, "of these, the disk was full": 0 };
  private resumes = false;
  private behindStarted: number | null = null;
  readonly writers: Writer[] = [];
  /** A fault for the test of this model: a line feed in usage.jsonl before an old file is deleted. */
  extraLineFeed = false;
  /** Called before every file operation and in every wait of the code under test. */
  others: (operation: number) => void = () => {};
  clock = 1_800_000_000_000;
  operation = 0;
  run = 0;
  private readonly failedRuns = new Set<number>();
  private readonly generations = new Map<string, number>();
  private readonly files = new Map<string, FileState>();
  private readonly handles = new Map<number, string>();
  private readonly pieces = new Map<string, Piece[]>();
  private readonly partRows = new Map<string, { nextStart: number; rows: string[] }>();
  private nextRow = 0;
  private fault: Fault | null = null;
  private runStart = 0;
  private dead = false;
  private room: number | null = null;
  private nothing = 0;
  private inOthers = false;

  get diskIsFull(): boolean { return this.room !== null; }
  /** Whether the last run was ended. It can report another error, because its own error handling still runs. */
  get wasStopped(): boolean { return this.killedRuns.has(this.run); }
  note(text: string): void { this.trace.push(this.operation + ": " + text); }
  newRow(): string {
    const id = this.nextRow++;
    return JSON.stringify({ requestId: "r" + String(id).padStart(4, "0"), note: "x".repeat(60 + id % 30) }) + "\n";
  }
  writer(keepsOpen = false): Writer { const writer = new Writer(this, keepsOpen); this.writers.push(writer); return writer; }
  /** Whole rows from programs that are never interrupted. */
  fill(count: number): void { const writer = new Writer(this, false); for (let i = 0; i < count; i += 1) writer.write(Infinity); }
  wait(ms: number): void { this.clock += ms; this.note("waits " + ms / 1000 + " s"); }

  /**
   * Names one file for the whole case. Its number does not: ext4 gives the number of a deleted file to the next
   * new one, and a row still needs to know what happened to the file that it was written to.
   */
  id(stat: { dev: bigint; ino: bigint }): string { return keyOf(stat) + "#" + (this.generations.get(keyOf(stat)) ?? 0); }
  created(fd: number): void { this.isAnother(real.fstatSync(fd, { bigint: true })); }
  private isAnother(stat: { dev: bigint; ino: bigint }): void { this.generations.set(keyOf(stat), (this.generations.get(keyOf(stat)) ?? 0) + 1); }
  /** The same for what a path leads to. That is never a deleted file, so it is a new one, or a new folder. */
  idAt(stat: { dev: bigint; ino: bigint }): string {
    if (this.files.get(this.id(stat))?.deleted) this.isAnother(stat);
    return this.id(stat);
  }
  private file(key: string): FileState {
    let state = this.files.get(key);
    if (!state) this.files.set(key, state = { modified: this.clock, changed: this.clock, tail: { ours: false, others: false }, namedLook: -1, lateLook: -1, deleted: null });
    return state;
  }
  private wrote(key: string, bytes: Buffer, author: "ours" | "others"): void {
    if (bytes.length === 0) return;
    const state = this.file(key);
    state.modified = state.changed = this.clock;
    if (bytes.includes(LF)) state.tail = { ours: false, others: false };
    if (bytes.at(-1) !== LF) state.tail[author] = true;
  }
  private record(key: string, start: number, length: number, by: Writer | null, moves = false): void {
    if (length === 0) return;
    const pieces = this.pieces.get(key);
    const piece = { start, end: start + length, by, moves, at: this.operation };
    if (pieces) pieces.push(piece); else this.pieces.set(key, [piece]);
  }
  /** One write of the code under test. Only a move of late rows begins with a line feed and goes on. */
  private oursWrote(fd: number, bytes: Buffer, stored: number, position: number | null): void {
    const key = this.handles.get(fd)!;
    this.record(key, position ?? real.fstatSync(fd).size - stored, stored, null, bytes[0] === LF && bytes.some(byte => byte !== LF));
    this.wrote(key, bytes.subarray(0, stored), "ours");
  }
  foreignWrite(writer: Writer, fd: number, text: string): void {
    const stat = real.fstatSync(fd, { bigint: true });
    const key = this.id(stat);
    const { tail } = this.file(key);
    const behindOurs = tail.ours && !tail.others;
    if (behindOurs && active && this.cutRun === this.run) this.joinsWholeRow(fd);
    if (writer.written === 0) {
      writer.begin = Number(stat.size);
      // Only a run that is still at it, was ended, or hit a throwing partial write whose repair line feed was refused may leave a started row behind.
      writer.behindOurs = !behindOurs ? null : this.cutRun === this.run && (active !== null || this.killedRuns.has(this.run) || this.refusedRepairRuns.has(this.run)) ? "allowed" : "wrong";
    }
    this.record(key, Number(stat.size), text.length, writer);
    real.writeSync(fd, text);
    this.wrote(key, Buffer.from(text), "others");
  }
  /** The write was cut off exactly between a row that was moved here and its line feed. Nobody can tell in time. */
  private joinsWholeRow(fd: number): void {
    const { size } = real.fstatSync(fd);
    const end = Buffer.alloc(Math.min(size, 400));
    real.readSync(fd, end, 0, end.length, size - end.length);
    const line = end.toString().slice(end.lastIndexOf(LF) + 1);
    for (const row of this.rows) if (row.text === line) row.excused ??= "cut-off write";
  }
  /** A row has its line feed. Whether it stands on a line of its own is up to everybody who wrote there. */
  finished(writer: Writer, fd: number, text: string): void {
    const stat = real.fstatSync(fd, { bigint: true });
    const size = Number(stat.size);
    const line = Buffer.alloc(Math.min(size, text.length + 2));
    real.readSync(fd, line, 0, line.length, size - line.length);
    const whole = line.toString() === "\n" + text + "\n" || (size === text.length + 1 && line.toString() === text + "\n");
    const row: Row = { text, key: this.id(stat), doneAt: this.operation, excused: null, mixed: false };
    if (!whole) this.whoBroke(row, writer, fd);
    this.rows.push(row);
  }
  /** Decides from the recorded writes who else wrote into the line of this row. */
  private whoBroke(row: Row, writer: Writer, fd: number): void {
    const front = Buffer.alloc(writer.begin);
    real.readSync(fd, front, 0, front.length, 0);
    const lineStart = front.lastIndexOf(LF) + 1;
    const pieces = this.pieces.get(row.key)!.filter(piece => piece.by !== writer && piece.end > lineStart);
    const ours = pieces.filter(piece => piece.by === null);
    const inside = ours.filter(piece => piece.start >= writer.begin);
    const name = row.text.slice(14, 19);
    if (writer.behindOurs === "allowed" && ours.length === pieces.length) row.excused = "cut-off write";
    else if (pieces.length === 0) this.problems.push(name + " is no line of its own, and nobody else wrote there");
    else if (ours.length < pieces.length) {
      row.excused = "plain";
      row.mixed = ours.length > 0;
      // The same line of the same file without the writes of the code under test.
      const all = Buffer.alloc(Number(real.fstatSync(fd).size));
      real.readSync(fd, all, 0, all.length, 0);
      const without = this.pieces.get(row.key)!.filter(piece => piece.by !== null && piece.end > lineStart).toSorted((a, b) => a.start - b.start)
        .map(piece => all.subarray(Math.max(piece.start, lineStart), piece.end).toString()).join("");
      if (row.mixed && without.split("\n").includes(row.text)) this.problems.push(name + " could be read without the writes of the code under test");
    }
    else if (writer.behindOurs === "wrong") this.problems.push("a run left a started row at the end of usage.jsonl, and " + name + " continued it");
    // What comes after the first of them finds the row split already, like the repair of a move that was cut off.
    else if (!inside[0]!.moves && this.beginsLateRow(row, writer, fd, lineStart, inside[0]!)) row.excused = "same beginning";
    else if (!inside[0]!.moves) this.problems.push(name + " was split by a write that moves no late row");
    else row.excused = "split by a move";
  }
  /** Whether the line was also the beginning of a row that an outgoing file still has, at the last look before that line feed. */
  private beginsLateRow(row: Row, writer: Writer, fd: number, from: number, lineFeed: Piece): boolean {
    const later = this.pieces.get(row.key)!.filter(({ by, at, start }) => by === writer && at === lineFeed.at && start < lineFeed.start);
    const to = Math.min(lineFeed.start, ...later.map(({ start }) => start));
    if (to <= from) return false;
    const begun = Buffer.alloc(to - from);
    real.readSync(fd, begun, 0, begun.length, from);
    return this.rows.some(({ text, key }) => key !== row.key && !this.file(key).deleted && text.startsWith(begun.toString()));
  }
  private cutRun = -1;
  private readonly killedRuns = new Set<number>();
  private readonly unreportedCutRuns = new Set<number>();
  private readonly refusedRepairRuns = new Set<number>();

  private act(): void {
    if (this.inOthers) return;
    this.inOthers = true;
    try { this.others(this.operation); } finally { this.inOthers = false; }
  }
  sleep(ms: number): void {
    if (this.dead) throw new Stopped();
    this.operation += 1;
    this.clock += ms;
    if (this.operation - this.runStart > MOST_OPERATIONS) throw new Error("this run does not end");
    this.act();
  }

  /** One file operation of the code under test. */
  perform(name: string, args: unknown[], work: (...args: unknown[]) => unknown): unknown {
    if (name !== "writeSync" || this.behindStarted === null || args[0] !== this.behindStarted) return this.operate(name, args, work);
    this.behindStarted = null;
    let stored = 0;
    try { return stored = this.operate(name, args, work) as number; } finally {
      if (!this.dead && stored < bytesOf(args).length) this.reached["of these, the disk was full"] += 1;
    }
  }
  private operate(name: string, args: unknown[], work: (...args: unknown[]) => unknown): unknown {
    if (name === "closeSync") { this.handles.delete(args[0] as number); return work(...args); }
    if (this.dead) throw new Stopped();
    this.operation += 1;
    this.clock += 1;
    if (this.operation - this.runStart > MOST_OPERATIONS) throw new Error("this run does not end");
    this.act();
    const at = this.operation;
    let late = false;
    if (this.fault && at - this.runStart >= this.fault.at && (name === "writeSync" || !ON_WRITES.has(this.fault.mode))) {
      const { mode, cut = 0.5, nothing = 0 } = this.fault;
      this.fault = null;
      this.failedRuns.add(this.run);
      this.note(mode + " at " + name + " " + (typeof args[0] === "string" ? basename(args[0]) : ""));
      if (mode === "kill") { this.dead = true; this.killedRuns.add(this.run); throw new Stopped(); }
      if (name === "existsSync" && (mode === "fail" || mode === "late")) return false;
      if (mode === "fail") throw failure(name);
      if (mode === "late") late = true;
      else {
        this.nothing = nothing;
        return this.cutWrite(args, mode, cut);
      }
    } else if (name === "writeSync" && this.nothing > 0) {
      this.nothing -= 1;
      if (this.unreportedCutRuns.has(this.run) && bytesOf(args).equals(Buffer.from("\n"))) this.refusedRepairRuns.add(this.run);
      return 0;
    }
    if (name === "writeSync" && this.room !== null) {
      const bytes = bytesOf(args);
      if (bytes.length > this.room) {
        if (this.unreportedCutRuns.has(this.run) && bytes.equals(Buffer.from("\n"))) this.refusedRepairRuns.add(this.run);
        throw failure(name, "ENOSPC");
      }
      this.room -= bytes.length;
    }
    if (this.extraLineFeed && name === "unlinkSync" && String(args[0]).endsWith(".retired")) {
      const fd = real.openSync(this.ledger, "a");
      this.handles.set(fd, this.id(real.fstatSync(fd, { bigint: true })));
      real.writeSync(fd, "\n");
      this.oursWrote(fd, Buffer.from("\n"), 1, null);
      this.handles.delete(fd);
      real.closeSync(fd);
    }
    if (name === "ftruncateSync") this.removes(args[0] as number, Number(args[1] ?? 0));
    const before = name === "unlinkSync" || name === "rename" ? this.lastName(String(name === "rename" ? args[1] : args[0]), String(args[0])) : null;
    const isNew = name === "openSync" && real.statSync(args[0] as string, { throwIfNoEntry: false }) === undefined;
    const result = work(...args);
    if (name === "openSync") {
      if (isNew) this.created(result as number);
      const key = this.id(real.fstatSync(result as number, { bigint: true }));
      // Only a move of late rows opens it like this.
      if (args[0] === this.ledger && args[1] === "a+") {
        const { tail } = this.file(key);
        this.behindStarted = this.resumes && !isNew && tail.others && !tail.ours ? result as number : null;
        if (this.behindStarted !== null) this.reached["resumed behind a started row"] += 1;
        this.resumes = false;
      }
      this.handles.set(result as number, key);
      if (isNew) this.file(key);
    } else if (name === "writeSync") this.oursWrote(args[0] as number, bytesOf(args), result as number, (args[4] ?? null) as number | null);
    else if (name === "ftruncateSync") {
      const key = this.handles.get(args[0] as number)!;
      const size = Number(args[1] ?? 0);
      this.pieces.set(key, (this.pieces.get(key) ?? []).filter(piece => piece.start < size).map(piece => ({ ...piece, end: Math.min(piece.end, size) })));
      const state = this.file(key);
      state.modified = state.changed = this.clock;
      state.tail = { ours: false, others: state.tail.others };
    } else if (name === "fstatSync" || name === "statSync") this.looked(name, args, at, result);
    else if (name === "rename" || name === "linkSync") {
      const target = real.statSync(args[1] as string, { bigint: true, throwIfNoEntry: false });
      if (target) this.file(this.idAt(target)).changed = this.clock;
    }
    if (before) this.file(before.key).deleted = { at, outgoing: before.path.endsWith(".retired"), run: this.run };
    if (late) {
      if (name === "openSync") { real.closeSync(result as number); this.handles.delete(result as number); }
      throw failure(name);
    }
    return result;
  }
  /** Other programs' bytes may only go with a line that the code under test began: nobody could read them there. */
  private removes(fd: number, from: number): void {
    const gone = this.pieces.get(this.handles.get(fd)!)!.filter(piece => piece.end > from).toSorted((a, b) => a.start - b.start);
    const others = gone.filter(piece => piece.by !== null);
    if (others.length === 0) return;
    const between = Buffer.alloc(others.at(-1)!.start - Math.min(from, others.at(-1)!.start));
    real.readSync(fd, between, 0, between.length, from);
    if (gone[0]!.by !== null || between.includes(LF)) this.problems.push("bytes of another program were removed from usage.jsonl");
  }
  /** Whether another program or the code under test has this file open. */
  isOpen(key: string): boolean {
    return [...this.handles.values()].includes(key) || this.writers.some(({ fd }) => fd !== null && this.id(real.fstatSync(fd, { bigint: true })) === key);
  }
  private lastName(path: string, from: string): { key: string; path: string } | null {
    const stat = real.statSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat || stat.nlink !== 1n || (path !== from && real.statSync(from, { bigint: true }).ino === stat.ino)) return null;
    return { key: this.idAt(stat), path };
  }
  private looked(name: string, args: unknown[], at: number, result: unknown): void {
    const stat = name === "fstatSync" ? real.fstatSync(args[0] as number, { bigint: true }) : real.statSync(args[0] as string, { bigint: true, throwIfNoEntry: false });
    if (!stat) return;
    const state = this.file(name === "fstatSync" ? this.id(stat) : this.idAt(stat));
    if (state.deleted) state.lateLook = at; else state.namedLook = at;
    const shown = result as { mtimeMs: number | bigint; ctimeMs: number | bigint };
    if (typeof shown.mtimeMs === "number") Object.assign(shown, { mtimeMs: state.modified, ctimeMs: state.changed });
  }
  private cutWrite(args: unknown[], mode: Fault["mode"], cut: number): number {
    const bytes = bytesOf(args);
    const count = mode === "nothing stored" ? 0 : Math.min(bytes.length - 1, Math.round(bytes.length * cut));
    const position = (args[4] ?? null) as number | null;
    if (count > 0) real.writeSync(args[0] as number, bytes, 0, count, position);
    this.oursWrote(args[0] as number, bytes, count, position);
    this.cutRun = this.run;
    if (mode === "full" || mode === "almost full") this.room = mode === "full" ? 0 : 1;
    if (mode === "short and error") {
      this.unreportedCutRuns.add(this.run);
      throw failure("writeSync", "ENOSPC");
    }
    return count;
  }

  /** Runs the code under test once. With "after", the operations until the fault are counted from that step. What it throws is a normal outcome: the next run has to cope with it. */
  async execute(kind: "compress" | "restore" | "limit", fault: Fault | null = null, after = ""): Promise<string> {
    if (kind === "restore") this.collectDropped();
    this.run += 1;
    this.runStart = this.operation;
    this.fault = after === "" ? fault : null;
    this.dead = false;
    this.nothing = 0;
    this.behindStarted = null;
    const dir = layouts.usageSegmentsDir(this.ledger);
    this.resumes = real.existsSync(dir) && real.readdirSync(dir).some(name => /@\d+\.retired$/.test(name));
    this.note("== " + kind);
    active = this;
    const { platform } = process;
    if (windows) Object.defineProperty(process, "platform", { value: "win32" });
    let outcome: string;
    try {
      const common = { ledgerPath: this.ledger, onStep: (step: string) => { if (this.dead) return; this.note("-- " + step);
        if (step === "part-published") this.readParts();
        if (fault && step === after) { this.fault = { ...fault, at: this.operation - this.runStart + fault.at }; after = ""; }
      } };
      const result = kind === "restore" ? await compaction.restoreUsageLedger(common)
        : await compaction.compactUsageLedger({ ...common, rotate: true, rotateBytes: 600, partBytes: 600, ...(kind === "limit" ? { maxBytes: 4000 } : {}) });
      outcome = result.kind;
      if (result.kind === "restored" || result.kind === "plain") this.partRows.clear();
    } catch (error) {
      if (this.operation - this.runStart > MOST_OPERATIONS) this.problems.push(kind + " does not end");
      outcome = error instanceof Stopped ? "stopped" : String(error);
      this.failedRuns.add(this.run);
    } finally {
      active = null;
      Object.defineProperty(process, "platform", { value: platform });
      this.fault = null;
      this.room = null;
      for (const fd of this.handles.keys()) try { real.closeSync(fd); } catch { /* closed */ }
      this.handles.clear();
    }
    this.note("=> " + outcome.slice(0, 160));
    return outcome;
  }
  private readParts(): void {
    const saved = active;
    active = null;
    try {
      const dir = layouts.usageSegmentsDir(this.ledger);
      for (const name of real.readdirSync(dir)) {
        if (!name.endsWith(".zst") || this.partRows.has(name)) continue;
        const part = parts.openLedgerPart(join(dir, name));
        try {
          const bytes = Buffer.alloc(part.end - part.start);
          for (let filled = 0; filled < bytes.length;) filled += part.read(bytes, filled, bytes.length - filled, part.start + filled);
          this.partRows.set(name, { nextStart: part.nextStart, rows: bytes.toString().split("\n") });
        } finally { part.close(); }
      }
    } finally { active = saved; }
  }
  /** Rows in parts that lie before the beginning of the ledger. */
  private collectDropped(): void {
    let base: number | undefined;
    try { base = layouts.readLedgerLayout(this.ledger, { allowOverflow: true })?.base; } catch { return; }
    if (base === undefined) return;
    const gone = new Set([...this.partRows.values()].filter(part => part.nextStart <= base).flatMap(part => part.rows));
    for (const row of this.rows) if (gone.has(row.text)) row.excused ??= "dropped";
  }

  /** Everybody ends, two clean runs follow, and every row is looked up. */
  async judge(): Promise<string[]> {
    this.others = () => {};
    this.note("== the end");
    for (const writer of this.writers) { if (writer.left > 0) this.count("unfinished"); writer.close(); }
    this.wait(3 * DAY);
    await this.execute("compress");
    this.wait(3 * DAY);
    const outcome = await this.execute("restore");
    if (outcome !== "restored" && outcome !== "plain") this.problems.push("the last restore failed: " + outcome);
    const seen = new Map<string, number>();
    for (const line of real.existsSync(this.ledger) ? real.readFileSync(this.ledger, "utf8").split("\n") : []) seen.set(line, (seen.get(line) ?? 0) + 1);
    for (const row of this.rows) {
      const count = seen.get(row.text) ?? 0;
      const name = row.text.slice(14, 19);
      if (count > 1) this.problems.push(name + " is there " + count + " times");
      if (count > 0) continue;
      const reason = row.excused ?? (this.missedLastLook(row) ? "after the last look" : null);
      if (reason) this.count(reason);
      else this.problems.push(name + " is lost");
    }
    return this.problems;
  }
  private count(reason: Reason): void { this.excused[reason] = (this.excused[reason] ?? 0) + 1; }
  private missedLastLook(row: Row): boolean {
    const state = this.files.get(row.key);
    // Nothing may lie between the look and the deletion, and only an old file is ever deleted.
    if (!state?.deleted?.outgoing || state.deleted.at - state.namedLook !== 1 || row.doneAt <= state.namedLook) return false;
    // The file is looked at once more after the deletion. What that finds is only lost if the run failed there.
    return row.doneAt > Math.max(state.lateLook, state.deleted.at + 1) || this.failedRuns.has(state.deleted.run);
  }
  remove(): void {
    for (const writer of this.writers) writer.close();
    real.rmSync(this.home, { recursive: true, force: true });
  }
}

const OPERATIONS = [
  "openSync", "closeSync", "readSync", "writeSync", "fstatSync", "statSync", "existsSync", "readdirSync", "readFileSync",
  "linkSync", "unlinkSync", "renameSync", "mkdirSync", "rmdirSync", "statfsSync", "ftruncateSync",
] as const;

/**
 * What `renameDurably` does on Windows, decided at once: it does not replace a file that anybody has open, and
 * without "replace" none at all. The real one tries five times, with a wait that the clock here does not shorten.
 */
const moves = { all: 0, blocked: 0, waited: 0 };
function moveAsWindows(from: unknown, to: unknown, options: unknown = {}): void {
  const target = real.statSync(to as string, { bigint: true, throwIfNoEntry: false });
  const replace = (options as { replace?: boolean }).replace === true;
  if (target && (!replace || active!.isOpen(active!.idAt(target)))) throw Object.assign(new Error("could not move " + String(from)), { code: "EBUSY" });
  real.renameSync(from as string, to as string);
}

function useLedgerModel(onWindows: boolean): void {
  windows = onWindows;
  beforeAll(async () => {
    const wrap = (name: string, work: (...args: unknown[]) => unknown) => (...args: unknown[]): unknown => active ? active.perform(name, args, work) : work(...args);
    const wrapped = { ...real, ...Object.fromEntries(OPERATIONS.map(name => [name, wrap(name === "renameSync" ? "rename" : name, real[name] as (...args: unknown[]) => unknown)])) };
    mock.module("node:fs", () => ({ ...wrapped, default: wrapped }));
    const flush = wrap("flush", () => {});
    // OCX_LEDGER_REAL_MOVES takes the real ones on Windows, to see how long they wait.
    const rename = windows && process.env.OCX_LEDGER_REAL_MOVES ? durable.renameDurably as typeof moveAsWindows
      : windows ? moveAsWindows : (from: unknown, to: unknown) => real.renameSync(from as string, to as string);
    const move = (...args: unknown[]): void => {
      const begun = performance.now();
      moves.all += 1;
      try { rename(args[0], args[1], args[2]); } catch (error) {
        moves.blocked += 1;
        moves.waited += performance.now() - begun;
        throw error;
      }
    };
    mock.module("../../src/lib/durable-sync", () => ({ ...durable, flushFileToDisk: flush, flushPathToDisk: flush, flushDirectoryToDisk: flush, renameDurably: wrap("rename", move) }));
    spyOn(console, "warn").mockImplementation(() => {});
    // Not with spyOn, which keeps a list of every call. There are many millions of them.
    Date.now = () => active ? active.clock : realNow();
    Bun.sleep = ms => { if (!active) return realSleep(ms); active.sleep(Number(ms)); return Promise.resolve(); };
    compaction = await import("../../src/usage/ledger-compaction");
    layouts = await import("../../src/usage/ledger-layout");
    parts = await import("../../src/usage/ledger-part");
  });
  afterAll(() => {
    if (process.env.OCX_LEDGER_PROGRESS) console.log("renames: " + moves.all + ", blocked: " + moves.blocked + ", waited for them: " + Math.round(moves.waited) + " ms");
    active = null;
    mock.restore();
    Date.now = realNow;
    Bun.sleep = realSleep;
    mock.module("node:fs", () => ({ ...real, default: real }));
    mock.module("../../src/lib/durable-sync", () => durable);
  });
}

/** Small and repeatable. A case is only its seed. */
function randomFrom(seed: number): <T>(choices: readonly T[]) => T {
  let state = seed >>> 0;
  return choices => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return choices[((mixed ^ (mixed >>> 14)) >>> 0) % choices.length]!;
  };
}

const upTo = (count: number): number[] => Array.from({ length: count }, (_, index) => index);

/** With OCX_LEDGER_PROGRESS every case is named before it starts, so that one that hangs is known. */
const starting = (name: string): void => { if (process.env.OCX_LEDGER_PROGRESS) console.log("start " + name); };

/** A larger case: several programs, several runs, most of them with a fault. */
async function randomCase(seed: number): Promise<Model> {
  const pick = randomFrom(seed);
  const model = new Model();
  const pace = pick([4, 10, 25, 60]);
  const act = (): void => {
    const writer = pick(model.writers);
    const kind = pick(["piece", "piece", "piece", "rest", "rest", "rest", "all but the line feed", "wait", "wait", "stop"]);
    if (kind === "wait") return model.wait(pick([1_000, 10_000, 61_000, 5 * MINUTE, 2 * HOUR, 25 * HOUR]));
    if (kind === "stop") { if (pick(upTo(6)) === 0) { writer.stop(); model.note("a program stops"); } return; }
    if (kind === "rest") return writer.write(Infinity);
    if (kind === "piece") return writer.write(pick([1, 5, 14, 20, 40, 70, 90]));
    if (writer.left !== 1) writer.write((writer.left || 200) - 1);
  };
  try {
    for (let i = pick([1, 2, 3]); i > 0; i -= 1) model.writer(pick([true, false]));
    model.fill(pick([1, 8, 20]));
    for (let runs = pick([1, 2, 3, 4]); runs > 0; runs -= 1) {
      for (let i = pick(upTo(5)); i > 0; i -= 1) act();
      if (pick([true, true, false])) model.wait(2 * HOUR);
      model.others = () => { if (pick(upTo(pace)) === 0) act(); };
      await model.execute(pick(["compress", "compress", "restore", "restore", "limit"] as const), pick([true, true, false]) ? { at: pick(upTo(pick([10, 40, 150]))), mode: pick(FAULTS), cut: pick([0.01, 0.1, 0.5, 0.9, 0.99, 1]), nothing: pick([0, 0, 1, 2, Infinity]) } : null);
      model.others = () => {};
      if (pick([true, false])) model.fill(pick([1, 8]));
    }
    for (const writer of model.writers) if (pick([true, true, false])) writer.write(Infinity);
    await model.judge();
  } catch (error) {
    model.problems.push("the model failed: " + (error instanceof Error ? error.stack : String(error)));
  } finally {
    active = null;
    model.remove();
  }
  return model;
}

/** A move of late rows is ended, another program begins a row, and the next run goes on with the move. */
async function resumedCase(seed: number): Promise<Model> {
  const pick = randomFrom(seed);
  const model = new Model();
  try {
    const holder = model.writer(true);
    const other = model.writer(pick([true, false]));
    holder.write(Infinity);
    model.fill(8);
    await model.execute("compress");
    model.wait(2 * DAY);
    // Before that step they would only be compressed with the others.
    model.others = () => {
      if (holder.stopped || !model.trace.at(-1)!.endsWith("-- retired")) return;
      for (let i = pick([1, 1, 2, 4]); i > 0; i -= 1) holder.write(Infinity);
      holder.stop();
    };
    const writeFault = (mode: Fault["mode"]): Fault => ({ at: pick([0, 0, 0, 1]), mode, cut: pick([0.01, 0.1, 0.3, 0.5, 0.9, 0.99, 1]), nothing: pick([0, 0, 1, 2, Infinity]) });
    await model.execute("compress", pick([true, false]) ? { at: pick(upTo(14)), mode: "kill" } : writeFault(pick(["short", "short and error", "nothing stored", "full"])), "late-rows-recorded");
    model.others = () => {};
    // 14 bytes begin every row, and 16 most of them.
    other.write(pick([1, 5, 14, 16, 18, 40, 90]));
    if (pick([true, false])) model.wait(pick([1_000, 61_000, 2 * HOUR, 25 * HOUR]));
    const pace = pick([4, 10, 25]);
    model.others = () => { if (pick(upTo(pace)) === 0) other.write(pick([1, 5, 40, Infinity])); };
    await model.execute(pick(["compress", "compress", "restore"] as const), pick([true, true, true, false]) ? writeFault(pick(["short", "short and error", "nothing stored", "full", "almost full"])) : null);
    model.others = () => {};
    other.write(Infinity);
    if (pick([true, false])) model.fill(2);
    await model.judge();
  } catch (error) {
    model.problems.push("the model failed: " + (error instanceof Error ? error.stack : String(error)));
  } finally {
    active = null;
    model.remove();
  }
  return model;
}

const compressed = async (model: Model, rows: number): Promise<void> => {
  model.fill(rows);
  await model.execute("compress");
  model.wait(2 * DAY);
  await model.execute("compress");
};
/** What was there before the program opened a file, what happened since, and the run that everything is tried against. */
const SITUATIONS = {
  "compressing and deleting": { kind: "compress", async before() {}, async since(model: Model) { model.fill(8); await model.execute("compress"); } },
  "restoring next to a current file": { kind: "restore", before: (model: Model) => compressed(model, 8), async since(model: Model) { model.fill(2); } },
  "restoring a renamed file": { kind: "restore", async before() {}, async since(model: Model) { model.fill(8); await model.execute("compress"); } },
  "applying the size limit": { kind: "limit", before: (model: Model) => compressed(model, 40), async since(model: Model) { model.fill(6); } },
} as const;
type Situation = keyof typeof SITUATIONS;
const situations = Object.keys(SITUATIONS) as Situation[];
const CUTS = { "one byte": 1, "half": 40, "all but the bracket": -2, "all but the line feed": -1 };
const PAUSES = [0, 61_000, 25 * HOUR];

/** One row, begun at one operation and ended at another. "early" opens the file before anything happens to it. */
interface Order { situation: Situation; opened: "early" | "late"; begins: number; ends: number; cut: number; pause: number; fault: Fault | null }

async function orderedCase({ situation, opened, begins, ends, cut, pause, fault }: Order): Promise<{ model: Model; operations: number }> {
  const model = new Model();
  let operations = 0;
  try {
    const writer = model.writer(true);
    const { kind, before, since } = SITUATIONS[situation];
    await before(model);
    if (opened === "early") writer.write(Infinity);
    await since(model);
    model.wait(2 * HOUR);
    const start = (): void => {
      if (cut > 0) return writer.write(cut);
      // Only a row that was begun has a length.
      writer.write(1);
      writer.write(writer.left + cut);
    };
    const end = (): void => { model.wait(pause); writer.write(Infinity); };
    if (begins < 0) { start(); if (pause > 0) model.wait(pause); }
    const first = model.operation;
    model.others = operation => {
      if (operation - first === begins) start();
      if (operation - first === ends) end();
    };
    await model.execute(kind, fault);
    operations = model.operation - first;
    model.others = () => {};
    if (begins <= operations && ends > operations) end();
    await model.judge();
  } catch (error) {
    model.problems.push("the model failed: " + (error instanceof Error ? error.stack : String(error)));
  } finally {
    active = null;
    model.remove();
  }
  return { model, operations };
}

/**
 * Every order of one row in two pieces and one run: where it begins and ends, or where it ends and what fails.
 * Of these, "stride" tries every so many, and 1 tries them all.
 */
async function everyOrder(situation: Situation, stride: number, offset = 0): Promise<{ cases: number; failed: string[]; excused: Record<string, number>; trace: string[] }> {
  const failed: string[] = [];
  const excused: Record<string, number> = {};
  let trace: string[] = [];
  let cases = 0;
  let index = offset;
  const attempt = async (order: Order): Promise<void> => {
    if (index++ % stride !== 0) return;
    cases += 1;
    starting("order " + JSON.stringify(order));
    const { model } = await orderedCase(order);
    for (const [reason, count] of Object.entries(model.excused)) excused[reason] = (excused[reason] ?? 0) + count;
    if (model.problems.length === 0) return;
    if (failed.length === 0) trace = model.trace;
    failed.push(JSON.stringify(order) + ": " + model.problems.join("; "));
  };
  for (const opened of ["early", "late"] as const) {
    const quiet = await orderedCase({ situation, opened, begins: Infinity, ends: Infinity, cut: 1, pause: 0, fault: null });
    // The row makes the run a little longer.
    const last = quiet.operations + 12;
    for (const cut of Object.values(CUTS)) {
      for (const pause of PAUSES) for (let begins = 1; begins <= last; begins += 1) for (let ends = begins; ends <= last; ends += 1) await attempt({ situation, opened, begins, ends, cut, pause, fault: null });
      for (const mode of FAULTS) for (let at = 0; at <= last; at += 1) for (let ends = 1; ends <= last; ends += 1) await attempt({ situation, opened, begins: -1, ends, cut, pause: 25 * HOUR, fault: { at, mode } });
    }
  }
  return { cases, failed, excused, trace };
}

/** A restore is ended at every operation, and in the next pass one operation near its start fails: it must not go on as if that file were missing. */
async function failureAfterStop(situation: Situation): Promise<{ cases: number; failed: string[] }> {
  const failed: string[] = [];
  let cases = 0;
  for (let stopAt = 0, reached = true; reached; stopAt += 1) for (let at = 0; at < 10; at += 1) {
    starting(situation + ", stopped at " + stopAt + ", then failed at " + at);
    const model = new Model();
    try {
      const { kind, before, since } = SITUATIONS[situation];
      await before(model);
      await since(model);
      model.wait(2 * HOUR);
      await model.execute(kind, { at: stopAt, mode: "kill" });
      reached = model.wasStopped;
      model.fill(8);
      await model.execute("compress", { at, mode: "fail" });
      await model.judge();
      cases += 1;
      if (model.problems.length > 0) failed.push(situation + ", stopped at " + stopAt + ", then failed at " + at + ": " + model.problems.join("; "));
    } finally { model.remove(); }
  }
  return { cases, failed };
}

/** The disk takes nothing any more, from any operation on, and never says that it is an error. Every run has to end. */
async function diskThatTakesNothing(situation: Situation): Promise<string[]> {
  const failed: string[] = [];
  for (let at = 0, reached = true; reached; at += 1) {
    starting(situation + ", nothing stored from " + at);
    const model = new Model();
    try {
      const { kind, before, since } = SITUATIONS[situation];
      await before(model);
      await since(model);
      model.wait(2 * HOUR);
      const first = model.operation;
      await model.execute(kind, { at, mode: "nothing stored", nothing: Infinity });
      reached = at < model.operation - first;
      await model.judge();
      if (model.problems.length > 0) failed.push(situation + ", from " + at + ": " + model.problems.join("; "));
    } finally { model.remove(); }
  }
  return failed;
}

/** A program stops in the middle of a row in usage.jsonl while an old file is deleted, with or without a late row in it. */
async function splitRow(lateRow: boolean, extraLineFeed: boolean): Promise<{ excused: Model["excused"]; problem: string }> {
  const model = new Model();
  try {
    const holder = model.writer(true);
    const other = model.writer(true);
    holder.write(Infinity);
    // The parts name the file number. With few rows, a long one keeps compression from saving a quarter.
    model.fill(40);
    await model.execute("compress");
    model.wait(2 * DAY);
    model.extraLineFeed = extraLineFeed;
    let done = false;
    model.others = () => {
      if (done || !model.trace.at(-1)!.endsWith("-- retired")) return;
      done = true;
      if (lateRow) holder.write(Infinity);
      other.write(40);
    };
    const outcome = await model.execute("compress");
    model.others = () => {};
    model.extraLineFeed = false;
    if (!done) throw new Error("the old file was never renamed for its deletion: " + outcome + "\n" + model.trace.join("\n"));
    other.write(Infinity);
    await model.judge();
  } finally {
    active = null;
    model.remove();
  }
  return { excused: model.excused, problem: model.problems[0] ?? "" };
}

/**
 * All tests of the model, with a small share of the cases. `windows` is the platform check or true, and a file for
 * the Windows part of CI has to say so itself. The environment asks for more or for other cases:
 * OCX_LEDGER_MODEL_SEED and OCX_LEDGER_MODEL_CASES, and OCX_LEDGER_MODEL_STRIDE and OCX_LEDGER_MODEL_OFFSET, where
 * a stride of 1 means every order. That takes hours, so only then there is no real time limit.
 */
export function testLedgerModel({ windows: rules, cases, stride }: { windows: boolean; cases: number; stride: number }): void {
  const number = (name: string, normal: number): number => Number(process.env["OCX_LEDGER_MODEL_" + name] ?? normal);
  const limit = Object.keys(process.env).some(name => name.startsWith("OCX_LEDGER_MODEL_")) ? DAY : 180_000;
  useLedgerModel(rules);

  test("random cases keep every row exactly once", async () => {
    const first = number("SEED", 1);
    const count = number("CASES", cases);
    const failed: string[] = [];
    const excused: Record<string, number> = {};
    const reached: Record<string, number> = {};
    let rows = 0;
    for (let seed = first; seed < first + count; seed += 1) {
      starting("seed " + seed);
      // Without this share, only a handful of the others get there.
      const model = seed % 5 === 0 ? await resumedCase(seed) : await randomCase(seed);
      for (const [name, times] of Object.entries(model.reached)) reached[name] = (reached[name] ?? 0) + times;
      rows += model.rows.length;
      for (const [reason, times] of Object.entries(model.excused)) excused[reason] = (excused[reason] ?? 0) + times;
      if (model.problems.length === 0) continue;
      if (failed.length === 0) console.log(model.trace.join("\n"));
      failed.push("seed " + seed + ": " + model.problems.join("; "));
    }
    console.log(count + " cases from seed " + first + ", " + rows + " rows, " + failed.length + " failed, not expected: " + JSON.stringify(excused) + ", reached: " + JSON.stringify(reached));
    expect(failed.slice(0, 10)).toEqual([]);
    // Usually 58 and more. With a file number of 19 digits, compression saves too little in many of these small cases, and 12 are left.
    if (count >= 500) expect(Object.values(reached).every(times => times >= 10)).toBe(true);
  }, limit);

  test.each(situations)("a row in two pieces keeps its place in every order: %s", async situation => {
    const { cases: orders, failed, excused, trace } = await everyOrder(situation, number("STRIDE", stride), number("OFFSET", 0));
    if (trace.length > 0) console.log(trace.join("\n"));
    console.log(situation + ": " + orders + " orders, " + failed.length + " failed, not expected: " + JSON.stringify(excused));
    expect(failed.slice(0, 10)).toEqual([]);
  }, limit);

  test("a split row is only excused when a late row was moved between its pieces", async () => {
    expect(await splitRow(false, false)).toEqual({ excused: {}, problem: "" });
    expect(await splitRow(true, false)).toEqual({ excused: { "split by a move": 1 }, problem: "" });
    expect((await splitRow(false, true)).problem).toContain("was split by a write that moves no late row");
  });

  test("what cannot be read once does not count as missing", async () => {
    const { cases: stops, failed } = await failureAfterStop("restoring a renamed file");
    expect(stops).toBeGreaterThan(300);
    expect(failed.slice(0, 10)).toEqual([]);
  }, limit);

  test.each(situations)("a disk that takes nothing does not hold it up forever: %s", async situation => {
    expect((await diskThatTakesNothing(situation)).slice(0, 10)).toEqual([]);
  }, limit);
}
