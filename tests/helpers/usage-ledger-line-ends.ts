/**
 * Whatever a ledger file ends with, a row that comes after it starts on a line of its own.
 *
 * Goes through what each file can hold (whole rows, a row that was cut off, a started row, blank lines, nothing)
 * together with what its neighbour holds. Another program appends one row at every step in turn, and more
 * afterwards. `usage-ledger-faults-*.test.ts` stops and fails the single file operations. Each
 * `usage-ledger-line-ends-*.test.ts` does one kind of work, so that none comes near the time limit of CI.
 */
import { afterAll, beforeAll, expect, mock, spyOn, test } from "bun:test";
import { appendFileSync, closeSync, existsSync, mkdtempSync, openSync, readdirSync, renameSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompactionOptions, CompactionStep } from "../../src/usage/ledger-compaction";
import * as durableSync from "../../src/lib/durable-sync";
import { openUsageLedger, readUsageLedgerToEnd } from "../../src/usage/ledger-file";
import { usageSegmentsDir } from "../../src/usage/ledger-layout";
import { removeTreeWithRetry } from "./remove-tree";

/** Flushing takes most of the time and shows nothing here. The other tests of the ledger do it. */
const real = { ...durableSync };
let onWindows = false;
let compactUsageLedger: typeof import("../../src/usage/ledger-compaction").compactUsageLedger;
let restoreUsageLedger: typeof import("../../src/usage/ledger-compaction").restoreUsageLedger;
beforeAll(async () => {
  const none = (): void => {};
  // A restore asks once a second whether a started row is finished.
  const sleep = Bun.sleep;
  spyOn(Bun, "sleep").mockImplementation(ms => sleep(Math.min(Number(ms), 5)));
  mock.module("../../src/lib/durable-sync", () => ({ ...real, flushFileToDisk: none, flushPathToDisk: none, flushDirectoryToDisk: none, renameDurably: onWindows ? real.renameDurably : renameSync }));
  ({ compactUsageLedger, restoreUsageLedger } = await import("../../src/usage/ledger-compaction"));
});
afterAll(() => { mock.restore(); mock.module("../../src/lib/durable-sync", () => real); });

const CUT_OFF = '{"requestId":"cut';
const OLD_ENDS = { "whole rows": "", "a cut-off row": CUT_OFF, "blank lines": "\n  \n\n" };
const CURRENT = { "no file": null, "nothing": "", "whole rows": "", "whole rows and a cut-off row": CUT_OFF, "only a cut-off row": CUT_OFF, "a started row": "", "only blank lines": "\n \n" };
type OldEnd = keyof typeof OLD_ENDS;
type Current = keyof typeof CURRENT;
type OldFile = readonly [end: OldEnd, kind: "compressed" | "renamed"];
/** A file that ends inside a row waits a day for the rest. */
const later = (): number => Date.now() + 25 * 60 * 60_000;

class Home {
  constructor(readonly limited: boolean) {}
  readonly dir = mkdtempSync(join(tmpdir(), "ocx-ledger-ends-"));
  readonly ledger = join(this.dir, "usage.jsonl");
  readonly expected: string[] = [];
  private next = 0;
  /** A program that has begun to write a row. It goes on in the file it has open, whatever that is called by then. */
  private started: { fd: number; rest: string } | null = null;
  /** A file that ends in a cut-off row. The next row in that same file continues it, compressed or not. */
  private cutOffFile = -1;
  /** Old enough to be deleted, except while somebody is in the middle of a row. */
  readonly options: CompactionOptions = { ledgerPath: this.ledger, rotate: true, rotateBytes: 1, partBytes: 1500, settleMs: 0, now: () => this.started ? Date.now() : later() };
  /** Rows that the size limit removed. It may only take the oldest ones. */
  dropped = 0;

  row(): string {
    const id = this.next++;
    return JSON.stringify({ requestId: "r" + id, note: "x".repeat(100 + id % 40) });
  }
  isWriting(): boolean { return this.started !== null; }
  append(): void {
    if (this.started) {
      writeSync(this.started.fd, this.started.rest);
      closeSync(this.started.fd);
      this.started = null;
      return;
    }
    const row = this.row();
    const file = statSync(this.ledger, { throwIfNoEntry: false });
    appendFileSync(this.ledger, row + "\n");
    if (file !== undefined && file.ino === this.cutOffFile) this.cutOffFile = -1;
    else this.expected.push(row);
  }
  async old([end, kind]: OldFile): Promise<void> {
    const rows = Array.from({ length: 20 }, () => this.row());
    this.expected.push(...rows);
    appendFileSync(this.ledger, rows.join("\n") + "\n" + OLD_ENDS[end]);
    await compactUsageLedger({ ...this.options, now: kind === "compressed" ? later : Date.now });
    expect(existsSync(this.ledger)).toBe(false);
  }
  current(kind: Current): void {
    const text = CURRENT[kind];
    if (text === null) return;
    writeFileSync(this.ledger, "");
    if (kind.startsWith("whole rows")) for (let count = 0; count < 3; count += 1) this.append();
    if (kind === "a started row") {
      const row = this.row();
      this.expected.push(row);
      const fd = openSync(this.ledger, "a");
      writeSync(fd, row.slice(0, 9));
      this.started = { fd, rest: row.slice(9) + "\n" };
    }
    appendFileSync(this.ledger, text);
    if (text === CUT_OFF) this.cutOffFile = statSync(this.ledger).ino;
  }
  problems(when: string): string[] {
    const file = openUsageLedger(this.ledger);
    let lines: string[];
    try { lines = readUsageLedgerToEnd(file).toString("utf8").split("\n"); } finally { file.close(); }
    const rows = lines.filter(line => line.startsWith('{"requestId":"r') && line.endsWith("}"));
    if (this.limited) while (this.dropped < this.expected.length - 1 && !rows.includes(this.expected[this.dropped]!)) this.dropped += 1;
    const lost = this.expected.slice(this.dropped).filter(row => !rows.includes(row));
    return [
      ...(lost.length > 0 ? [when + ": lost " + lost.join(" ")] : []),
      ...(new Set(rows).size !== rows.length ? [when + ": a row is there twice"] : []),
    ];
  }
}

const ENDS = Object.keys(OLD_ENDS) as OldEnd[];
const OLD: ReadonlyArray<readonly OldFile[]> = [
  ...ENDS.flatMap((end): OldFile[][] => [[[end, "compressed"]], [[end, "renamed"]]]),
  ...ENDS.flatMap(first => ENDS.map((second): OldFile[] => [[first, "compressed"], [second, "renamed"]])),
];
type Step = (step: CompactionStep) => void;
const WORK = {
  restoring: (home: Home, onStep: Step) => restoreUsageLedger({ ...home.options, onStep }),
  compressing: (home: Home, onStep: Step) => compactUsageLedger({ ...home.options, onStep }),
  "compressing with a size limit": (home: Home, onStep: Step) => compactUsageLedger({ ...home.options, maxBytes: 4_000, onStep }),
};
type Work = keyof typeof WORK;
let droppedRows = 0;

/** One run in which the row of another program arrives at step `at`. Returns the number of steps. */
async function run(old: readonly OldFile[], current: Current, work: Work, at: number, problems: string[]): Promise<number> {
  const home = new Home(work === "compressing with a size limit");
  const name = "old files: " + old.map(file => file.join(", ")).join("; ") + " / usage.jsonl: " + current;
  let steps = 0;
  let reached = "before the first step";
  try {
    for (const file of old) await home.old(file);
    home.current(current);
    if (at < 0) home.append();
    // A run waits for a row that is being written. Then no further step comes until the program goes on.
    const goOn = setInterval(() => { if (home.isWriting()) home.append(); }, 20);
    await WORK[work](home, step => { if (steps++ === at) { reached = step; home.append(); } }).catch(error => {
      // Two refusals are right here, and they must not cost a row either.
      if (!/another program wrote|less than a quarter/.test(String(error))) throw error;
    }).finally(() => clearInterval(goOn));
    home.append();
    home.append();
    problems.push(...home.problems(name + " / " + reached));
    await restoreUsageLedger(home.options);
    home.append();
    problems.push(...home.problems(name + " / " + reached + ", then restored"));
    droppedRows += home.dropped;
    if (existsSync(usageSegmentsDir(home.ledger))) problems.push(name + ": files are left: " + readdirSync(usageSegmentsDir(home.ledger)).join(", "));
  } finally { removeTreeWithRetry(home.dir); }
  return steps;
}

/**
 * Every pair of neighbours for one kind of work. The size limit takes minutes on Windows, so its cases are dealt
 * out to several files: `part` of `parts`. CI picks the tests for Windows by what a test file says itself, so
 * the files that belong there pass `windows`, and the others leave it out.
 */
export function testLineEnds(work: Work, { part = 1, parts = 1, windows = process.platform === "win32" } = {}): void {
  onWindows = windows;
  const mine = (Object.keys(CURRENT) as Current[]).filter((_, index) => index % parts === part - 1);
  test.each(mine)(work + ", while usage.jsonl holds %s, keeps every row on its own line", async current => {
    const problems: string[] = [];
    for (const old of OLD) {
      const steps = await run(old, current, work, -1, problems);
      for (let at = 0; at < steps; at += 1) await run(old, current, work, at, problems);
    }
    expect(problems.slice(0, 8)).toEqual([]);
    if (work === "compressing with a size limit" && current === "whole rows") expect(droppedRows).toBeGreaterThan(0);
  }, 300_000);
}
