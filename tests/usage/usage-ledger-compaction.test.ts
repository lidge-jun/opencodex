/** Compressing old rows and putting them back never loses or doubles a row, wherever it is cut off. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compactUsageLedger, LedgerCompactionError, readCompactionFailure, restoreUsageLedger, writeCompactionFailure, type CompactionOptions, type CompactionStep,
} from "../../src/usage/ledger-compaction";
import { openUsageLedger, readUsageLedgerToEnd } from "../../src/usage/ledger-file";
import { enforceUsageLedgerSizeLimit } from "../../src/usage/ledger-retention";
import { LEDGER_MANIFEST_NAME, readLedgerLayout, USAGE_LEDGER_GAP_BYTES, usageSegmentsDir } from "../../src/usage/ledger-layout";
import { moveRows } from "../../src/usage/ledger-outgoing";
import { fixturePath } from "../helpers/repo-root";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const HOUR = 60 * 60_000;
const previousHome = process.env.OPENCODEX_HOME;
let home = "";
let ledger = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-ledger-compaction-"));
  ledger = join(home, "usage.jsonl");
});
afterEach(() => { removeTreeWithRetry(home); });

const row = (id: number): string => JSON.stringify({ requestId: "r" + id, timestamp: id, note: "x".repeat(id % 50) }) + "\n";
const rows = (from: number, to: number): string => Array.from({ length: to - from }, (_, index) => row(from + index)).join("");
/** Every non-blank line a reader sees. */
const seen = (): string[] => {
  const file = openUsageLedger(ledger);
  try { return readUsageLedgerToEnd(file).toString("utf8").split("\n").filter(line => line.trim() !== ""); } finally { file.close(); }
};
const ids = (): number[] => seen().map(line => Number(JSON.parse(line).requestId.slice(1)));
const range = (to: number): number[] => Array.from({ length: to }, (_, index) => index);
const files = (): string[] => existsSync(usageSegmentsDir(ledger)) ? readdirSync(usageSegmentsDir(ledger)).sort() : [];
const pendingFiles = (): string[] => files().filter(name => name.endsWith(".pending.jsonl"));
const partFiles = (): string[] => files().filter(name => name.endsWith(".zst"));
const settings = { rotate: true, rotateBytes: 20_000, partBytes: 16_000 };
const later = (): number => Date.now() + HOUR + 1000;
const compact = (extra: Partial<CompactionOptions> = {}) => compactUsageLedger({ ledgerPath: ledger, ...settings, ...extra });

const restore = (extra: Partial<CompactionOptions> = {}) => restoreUsageLedger({ ledgerPath: ledger, settleMs: 0, ...extra });

const WRITTEN_MEANWHILE = "another program wrote to the usage history; run the command again";
/**
 * Does what the refusal asks for, once. It comes when another program creates usage.jsonl during the restore.
 * The file exists from then on, and only a compaction renames it, so a second refusal is a defect.
 */
async function restoreWhileAppending(extra: Partial<CompactionOptions> = {}) {
  try {
    return await restoreUsageLedger({ ledgerPath: ledger, ...extra });
  } catch (error) {
    if (!(error instanceof LedgerCompactionError) || error.message !== WRITTEN_MEANWHILE) throw error;
    return await restoreUsageLedger({ ledgerPath: ledger, ...extra });
  }
}

describe("compressing", () => {
  test("the plain file stays for the grace period and goes only after that", async () => {
    writeFileSync(ledger, rows(0, 500), { mode: 0o600 });
    expect((await compact()).kind).toBe("waiting");
    expect(pendingFiles()).toHaveLength(1);
    expect(partFiles().length).toBeGreaterThan(1);
    expect(existsSync(ledger)).toBe(false);
    expect(ids()).toEqual(range(500));
    appendFileSync(ledger, rows(500, 510));
    expect((await compact()).kind).toBe("waiting");

    expect(await compact({ now: later })).toEqual({ kind: "idle" });
    expect(pendingFiles()).toHaveLength(0);
    expect(ids()).toEqual(range(510));
    if (process.platform !== "win32") {
      expect(statSync(usageSegmentsDir(ledger)).mode & 0o777).toBe(0o700);
      for (const name of files()) expect(statSync(join(usageSegmentsDir(ledger), name)).mode & 0o777).toBe(0o600);
    }
    // Below the size nothing happens, and a second round works the same way.
    expect(await compact({ now: later })).toEqual({ kind: "idle" });
    appendFileSync(ledger, rows(510, 1000));
    expect(await compact({ now: later })).toEqual({ kind: "idle" });
    expect(ids()).toEqual(range(1000));
  });

  test("a row that reaches the renamed file late is kept and starts the wait again", async () => {
    writeFileSync(ledger, rows(0, 500));
    const open = openSync(ledger, "a");
    await compact();
    const identity = readLedgerLayout(ledger)!.identity;
    writeSync(open, row(500));
    expect(ids()).toEqual(range(501));
    // Compressed again, because the parts no longer match.
    expect((await compact()).kind).toBe("waiting");
    expect(partFiles().some(name => name.includes("+" + row(500).length))).toBe(true);
    // Written between the last comparison and the deletion.
    const step = (name: CompactionStep): void => { if (name === "before-delete") writeSync(open, row(501)); };
    expect((await compact({ now: later, onStep: step })).kind).toBe("waiting");
    expect(pendingFiles()).toHaveLength(1);
    expect(ids()).toEqual(range(502));
    await compact({ now: later });
    closeSync(open);
    expect(ids()).toEqual(range(502));
    expect(readLedgerLayout(ledger)!.identity).not.toEqual(identity);
  });

  test("a row written after the plain file was deleted goes to the current file", async () => {
    writeFileSync(ledger, rows(0, 500));
    const open = openSync(ledger, "a");
    await compact();
    await compact({ now: later, onStep: name => { if (name === "retired") writeSync(open, row(500)); } });
    closeSync(open);
    expect(pendingFiles()).toHaveLength(0);
    // It brings the line feed that ends whatever was there before.
    expect(readFileSync(ledger, "utf8")).toBe("\n" + row(500));
    expect(ids()).toEqual(range(501));
  });

  test("a late row survives when it cannot be moved at first, and arrives once", async () => {
    writeFileSync(ledger, rows(0, 500));
    const open = openSync(ledger, "a");
    await compact();
    // usage.jsonl cannot be opened for writing: a folder has its name.
    const blocked = compact({ now: later, onStep: name => { if (name === "retired") { writeSync(open, row(500)); mkdirSync(ledger); } } });
    await expect(blocked).rejects.toThrow();
    closeSync(open);
    rmdirSync(ledger);
    expect(files().filter(name => name.endsWith(".retired"))).toHaveLength(1);
    expect(await compact({ now: later })).toEqual({ kind: "idle" });
    expect(files().filter(name => name.endsWith(".retired"))).toHaveLength(0);
    expect(ids()).toEqual(range(501));
  });

  test("the check for rows that already arrived also finds one that lies across two reads", async () => {
    writeFileSync(ledger, rows(0, 500));
    await compact();
    const [pending] = pendingFiles();
    const safe = statSync(join(usageSegmentsDir(ledger), pending!)).size;
    await compact({ now: later });
    writeFileSync(join(usageSegmentsDir(ledger), pending + "." + safe + "@0.retired"), rows(0, 501));
    // Reads are 1 MiB. The row begins 10 bytes before the end of the first one.
    const filler = JSON.stringify({ requestId: "r9999", note: "z".repeat(1000) }) + "\n";
    const start = 1024 * 1024 - 10;
    const before = Math.floor((start - 1) / filler.length);
    const pad = start - before * filler.length;
    writeFileSync(ledger, filler.repeat(before) + " ".repeat(pad - 1) + "\n" + row(500) + filler);
    const size = statSync(ledger).size;
    expect(readFileSync(ledger).indexOf(row(500))).toBe(start);
    await compactUsageLedger({ ledgerPath: ledger, rotate: false });
    expect(statSync(ledger).size).toBe(size);
  });

  test("a million late rows are moved, also when an earlier try has to be checked first", () => {
    const old = join(home, "old.jsonl");
    const text = Array.from({ length: 1_000_000 }, (_, id) => '{"id":' + id + "}\n").join("");
    writeFileSync(old, text);
    writeFileSync(ledger, "");
    const fd = openSync(old, "r");
    try { moveRows(fd, 0, text.length, ledger, 0, true); } finally { closeSync(fd); }
    expect(readFileSync(ledger, "utf8") === "\n" + text).toBe(true);
  }, 30_000);

  test("a late row that was moved before a crash is not added again", async () => {
    writeFileSync(ledger, rows(0, 500));
    await compact();
    const [pending] = pendingFiles();
    const safe = statSync(join(usageSegmentsDir(ledger), pending!)).size;
    await compact({ now: later });
    // What is left if the process dies between the append and the deletion.
    writeFileSync(join(usageSegmentsDir(ledger), pending + "." + safe + "@0.retired"), rows(0, 502));
    appendFileSync(ledger, row(500));
    await compact({ now: later });
    expect(ids()).toEqual(range(502));
    expect(files().some(name => name.endsWith(".retired"))).toBe(false);
  });

  test("a move that stopped inside a row, or right before its line feed, is completed", async () => {
    for (const cut of [10, row(501).length - 1]) {
      writeFileSync(ledger, rows(0, 500));
      await compact();
      const [pending] = pendingFiles();
      const safe = statSync(join(usageSegmentsDir(ledger), pending!)).size;
      await compact({ now: later });
      writeFileSync(join(usageSegmentsDir(ledger), pending + "." + safe + "@0.retired"), rows(0, 502));
      writeFileSync(ledger, row(500) + row(501).slice(0, cut));
      await compact({ now: later });
      appendFileSync(ledger, row(502));
      const complete = seen().filter(line => line.endsWith("}")).map(line => Number(JSON.parse(line).requestId.slice(1)));
      expect(complete).toEqual(range(503));
      await restore();
      rmSync(ledger);
    }
  });

  test("a moved row that another program's row was glued to does not count as arrived", async () => {
    writeFileSync(ledger, rows(0, 500));
    await compact();
    const [pending] = pendingFiles();
    const safe = statSync(join(usageSegmentsDir(ledger), pending!)).size;
    await compact({ now: later });
    writeFileSync(join(usageSegmentsDir(ledger), pending + "." + safe + "@0.retired"), rows(0, 502));
    // The move ended right before the last line feed, and nobody ran it again before the next request.
    writeFileSync(ledger, row(500) + row(501).trim() + row(502));
    await compact({ now: later });
    const complete = seen().filter(line => !line.includes("}{")).map(line => Number(JSON.parse(line).requestId.slice(1)));
    expect(complete).toEqual(range(502));
  });

  test("a late row that equals one already in the current file is kept as well", async () => {
    writeFileSync(ledger, rows(0, 500));
    const open = openSync(ledger, "a");
    await compact();
    appendFileSync(ledger, row(500));
    await compact({ now: later, onStep: name => { if (name === "retired") writeSync(open, row(500) + row(500)); } });
    closeSync(open);
    expect(ids()).toEqual([...range(500), 500, 500, 500]);
  });

  test("rows that keep arriving during the deletion are all kept once", async () => {
    const steps = ["before-delete", "retired", "late-rows-recorded", "late-rows-moved", "late-rows-covered", "before-unlink", "unlinked"] as const;
    for (const only of [...steps.slice(1).map(step => [step]), [...steps.slice(1)]]) {
      writeFileSync(ledger, rows(0, 500));
      const open = openSync(ledger, "a");
      await compact();
      let next = 500;
      const seenSteps = new Map<string, number>();
      // A few rounds at every step, so a row also arrives while an earlier one is moved.
      const onStep = (name: CompactionStep): void => {
        const count = seenSteps.get(name) ?? 0;
        if (!(only as string[]).includes(name) || count === 3) return;
        seenSteps.set(name, count + 1);
        writeSync(open, row(next++));
      };
      // Without a first late row there is no move to interrupt.
      const first = (name: CompactionStep): void => { if (name === "retired" && next === 500) writeSync(open, row(next++)); onStep(name); };
      expect(await compact({ now: later, onStep: first })).toEqual({ kind: "idle" });
      closeSync(open);
      expect([...seenSteps.keys()]).toEqual(expect.arrayContaining(only));
      expect(ids().toSorted((a, b) => a - b)).toEqual(range(next));
      expect(files().some(name => name.endsWith(".retired"))).toBe(false);
      await restore();
      rmSync(ledger);
    }
  });

  test("a row that is still being written is moved as a whole", async () => {
    writeFileSync(ledger, rows(0, 500));
    const open = openSync(ledger, "a");
    await compact();
    const [half, rest] = [row(501).slice(0, 15), row(501).slice(15)];
    // The file changed a moment ago for the deletion, although the grace period is over.
    let stopped = false;
    const now = (): number => stopped ? Date.now() : later();
    const onStep = (name: CompactionStep): void => { if (name === "retired") { stopped = true; writeSync(open, row(500) + half); } };
    expect((await compact({ now, onStep })).kind).toBe("waiting");
    expect(ids()).toEqual(range(501));
    appendFileSync(ledger, row(502));
    // Large enough to be renamed, which has to wait as well.
    expect((await compact({ rotateBytes: 1 })).kind).toBe("waiting");
    expect(pendingFiles()).toHaveLength(0);
    writeSync(open, rest);
    closeSync(open);
    await compact();
    expect(ids().toSorted((a, b) => a - b)).toEqual(range(503));
    expect(files().some(name => name.endsWith(".retired"))).toBe(false);
  });

  test("a compressed file that was damaged during the wait is never trusted", async () => {
    writeFileSync(ledger, rows(0, 500));
    await compact();
    const path = join(usageSegmentsDir(ledger), partFiles()[0]!);
    const bytes = readFileSync(path);
    bytes[40]! ^= 0xff;
    writeFileSync(path, bytes);
    await expect(compact({ now: later })).rejects.toThrow("incomplete");
    expect(pendingFiles()).toHaveLength(1);
    expect(partFiles()).toHaveLength(0);
    expect(ids()).toEqual(range(500));
    expect(await compact({ now: later })).toEqual({ kind: "idle" });
    expect(ids()).toEqual(range(500));
  });

  test("a failure leaves one plain copy, and usage.jsonl is not renamed again meanwhile", async () => {
    writeFileSync(ledger, rows(0, 500));
    const fail = (name: CompactionStep): void => { if (name === "part-written") throw new Error("the disk did not confirm a full flush"); };
    await expect(compact({ onStep: fail })).rejects.toThrow("full flush");
    expect(files()).toEqual([pendingFiles()[0]!, LEDGER_MANIFEST_NAME].sort());
    appendFileSync(ledger, rows(500, 1000));
    await expect(compact({ onStep: fail })).rejects.toThrow("full flush");
    expect(pendingFiles()).toHaveLength(1);
    expect(existsSync(ledger)).toBe(true);
    expect(ids()).toEqual(range(1000));
  });

  test("the reason is kept with the time it first appeared", () => {
    writeCompactionFailure(ledger, "no space", 1000);
    writeCompactionFailure(ledger, "no space", 2000);
    expect(readCompactionFailure(ledger)).toEqual({ since: new Date(1000).toISOString(), reason: "no space" });
    writeCompactionFailure(ledger, null, 3000);
    expect(readCompactionFailure(ledger)).toBeNull();
  });
});

describe("size limit", () => {
  test("whole old parts go, and at least as much stays as after a trim", async () => {
    const maxBytes = 200_000;
    let next = 0;
    for (let round = 0; round < 14; round += 1) {
      appendFileSync(ledger, rows(next, next + 400));
      next += 400;
      await compact({ maxBytes, now: later });
    }
    const kept = ids();
    expect(kept.at(-1)).toBe(next - 1);
    expect(kept).toEqual(range(next).slice(kept[0]));
    expect(kept[0]).toBeGreaterThan(0);
    const bytes = seen().reduce((sum, line) => sum + line.length + 1, 0);
    expect(bytes).toBeGreaterThanOrEqual(maxBytes * 0.9);
    expect(bytes).toBeLessThanOrEqual(maxBytes * (0.9 + 0.125) + 1000);
    // Turned off again, the split ledger still keeps to the limit.
    appendFileSync(ledger, rows(next, next + 800));
    await compact({ rotate: false, maxBytes, now: later });
    expect(ids()[0]).toBeGreaterThan(kept[0]!);
  });

  test("it also holds while a newer file cannot be compressed", async () => {
    writeFileSync(ledger, rows(0, 2000));
    await compact({ now: later });
    appendFileSync(ledger, rows(2000, 2500));
    const fail = (name: CompactionStep): void => { if (name === "part-written") throw new Error("no space"); };
    const maxBytes = 60_000;
    await expect(compact({ maxBytes, onStep: fail, now: later })).rejects.toThrow("no space");
    expect(pendingFiles()).toHaveLength(1);
    expect(ids()[0]).toBeGreaterThan(0);
    expect(ids().at(-1)).toBe(2499);
    expect(seen().reduce((sum, line) => sum + line.length + 1, 0)).toBeGreaterThanOrEqual(maxBytes * 0.9);
  });
});

describe("restoring", () => {
  test("gives back the same bytes in one plain file", async () => {
    const original = rows(0, 1200);
    writeFileSync(ledger, original);
    await compact({ now: later });
    expect(pendingFiles()).toHaveLength(0);
    appendFileSync(ledger, rows(1200, 1210));
    expect(await restore()).toEqual({ kind: "restored", bytes: original.length + rows(1200, 1210).length });
    expect(readFileSync(ledger, "utf8")).toBe(original + rows(1200, 1210));
    expect(existsSync(usageSegmentsDir(ledger))).toBe(false);
    expect(await restore()).toEqual({ kind: "plain" });
    if (process.platform !== "win32") expect(statSync(ledger).mode & 0o777).toBe(0o600);
  });

  test("a renamed file that outgrew its gap comes back completely", async () => {
    writeFileSync(ledger, rows(0, 500));
    await compact();
    const pending = join(usageSegmentsDir(ledger), pendingFiles()[0]!);
    const filler = JSON.stringify({ requestId: "r500", note: "y".repeat(USAGE_LEDGER_GAP_BYTES) }) + "\n";
    // Cut off in the middle of a row as well.
    appendFileSync(pending, filler + '{"requestId":"r5');
    appendFileSync(ledger, row(501));
    expect(() => seen()).toThrow("ocx storage ledger restore");
    await expect(compact({ now: later })).rejects.toThrow("ocx storage ledger restore");
    expect((await restore({ now: later })).kind).toBe("restored");
    expect(readFileSync(ledger, "utf8")).toBe(rows(0, 500) + filler + '{"requestId":"r5\n' + row(501));
  });

  test("a damaged part stops it before anything changes", async () => {
    writeFileSync(ledger, rows(0, 1200));
    await compact({ now: later });
    appendFileSync(ledger, row(1200));
    truncateSync(join(usageSegmentsDir(ledger), partFiles()[0]!), 100);
    const before = files();
    await expect(restore()).rejects.toThrow("incomplete");
    expect(files()).toEqual(before);
    expect(readFileSync(ledger, "utf8")).toBe(row(1200));
  });

  test("a row appended while it runs is part of the result", async () => {
    writeFileSync(ledger, rows(0, 1200));
    await compact({ now: later });
    appendFileSync(ledger, row(1200));
    // Windows does not replace a file that is open, so there the rows come through handles of their own.
    const open = process.platform === "win32" ? null : openSync(ledger, "a");
    const append = (text: string): void => { if (open === null) appendFileSync(ledger, text); else writeSync(open, text); };
    await restore({ onStep: name => {
      if (name === "restore-marked") append(row(1201));
      if (name === "restore-linked") append(row(1202));
      if (name === "restore-committed") append(row(1203));
    } });
    if (open !== null) closeSync(open);
    expect(ids().toSorted((a, b) => a - b)).toEqual(range(1204));
  });

  test.if(process.platform === "win32")("Windows: it stops while another program has usage.jsonl open, and loses nothing", async () => {
    writeFileSync(ledger, rows(0, 1200));
    await compact({ now: later });
    appendFileSync(ledger, row(1200));
    const open = openSync(ledger, "a");
    try {
      await expect(restore()).rejects.toThrow("has usage.jsonl open");
      writeSync(open, row(1201));
      expect(ids()).toEqual(range(1202));
    } finally { closeSync(open); }
    expect((await restore()).kind).toBe("restored");
    expect(readFileSync(ledger, "utf8")).toBe(rows(0, 1202));
  }, 30_000);
});

test("a program that appends all the time loses nothing to compressing and restoring", async () => {
  writeFileSync(ledger, rows(0, 500));
  const script = 'const fs = require("fs"); const [path, note] = process.argv.slice(1); let id = 100000; let run = true; process.stdin.on("data", () => { run = false; }); console.log("up"); while (run) { fs.appendFileSync(path, JSON.stringify({ requestId: "r" + id++, timestamp: 1 }) + "\\n"); if (id % 8 === 0) await new Promise(done => setTimeout(done, 1)); } fs.writeFileSync(note, String(id)); process.exit(0);';
  const note = join(home, "note.txt");
  const child = Bun.spawn([process.execPath, "-e", script, ledger, note], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  await child.stdout.getReader().read();
  for (let round = 0; round < 4; round += 1) {
    for (let pass = 0; pass < 6; pass += 1) await compact({ graceMs: 50 });
    // The real wait, since this program opens and closes the file as OpenCodex does.
    await restoreWhileAppending();
  }
  child.stdin.write("stop");
  child.stdin.end();
  await child.exited;
  const last = Number(readFileSync(note, "utf8"));
  expect(last).toBeGreaterThan(100_500);
  const found = ids().toSorted((a, b) => a - b);
  expect(found.length).toBe(500 + last - 100_000);
  expect(new Set(found).size).toBe(found.length);
}, 60_000);

describe("running a refused restore again", () => {
  test.each(["restore-marked", "restore-linked"] as const)("a usage.jsonl created at %s is refused without a loss, and the second run restores every row", async step => {
    writeFileSync(ledger, rows(0, 500));
    await compact();
    expect(existsSync(ledger)).toBe(false);
    let runs = 0;
    const outcome = await restoreWhileAppending({ settleMs: 0, onStep: name => {
      if (name === "restore-written" && ++runs === 2) expect(ids()).toEqual(range(501));
      if (name === step && runs === 1) appendFileSync(ledger, row(500));
    } });
    expect(runs).toBe(2);
    expect(outcome.kind).toBe("restored");
    expect(readFileSync(ledger, "utf8")).toBe(rows(0, 501));
    expect(existsSync(usageSegmentsDir(ledger))).toBe(false);
  });

  test.each([
    ["a second refusal", new LedgerCompactionError(WRITTEN_MEANWHILE), 2],
    ["another refusal", new LedgerCompactionError("a ledger file ended early"), 1],
    ["the same words from elsewhere", new Error(WRITTEN_MEANWHILE), 1],
  ] as const)("%s is reported", async (_, error, expected) => {
    writeFileSync(ledger, rows(0, 500));
    await compact();
    let runs = 0;
    await expect(restoreWhileAppending({ settleMs: 0, onStep: name => {
      if (name !== "restore-written") return;
      runs += 1;
      throw error;
    } })).rejects.toBe(error);
    expect(runs).toBe(expected);
    expect(ids()).toEqual(range(500));
  });
});

describe("rows that arrive while a restore runs", () => {
  test.each(["restore-written", "restore-marked", "restore-linked", "restore-committed", "restore-piece-deleted"] as const)("into a renamed file at %s", async step => {
    writeFileSync(ledger, rows(0, 500));
    const open = openSync(ledger, "a");
    await compact();
    appendFileSync(ledger, row(500));
    let written = false;
    await restore({ onStep: name => {
      if (name !== step || written || pendingFiles().length === 0) return;
      written = true;
      writeSync(open, row(501));
    } });
    closeSync(open);
    if (step !== "restore-piece-deleted") expect(written).toBe(true);
    expect(ids().toSorted((a, b) => a - b)).toEqual(range(written ? 502 : 501));
    expect(existsSync(usageSegmentsDir(ledger))).toBe(false);
  });

  test("a crash after the switch does not lose a row that reached an old file", async () => {
    writeFileSync(ledger, rows(0, 500));
    const renamed = openSync(ledger, "a");
    await compact();
    appendFileSync(ledger, row(500));
    // Windows does not switch the file while anybody has it open.
    const replaced = process.platform === "win32" ? null : openSync(ledger, "a");
    crash("restore", "restore-committed");
    writeSync(renamed, row(501));
    closeSync(renamed);
    if (replaced === null) appendFileSync(ledger, row(502));
    else { writeSync(replaced, row(502)); closeSync(replaced); }
    expect((await restore()).kind).toBe("restored");
    expect(ids().toSorted((a, b) => a - b)).toEqual(range(503));
  });
});

/** A real process that dies at the step, so no cleanup code runs. */
function crash(mode: "compact" | "restore", step: CompactionStep, count = 1, extra: Partial<CompactionOptions> = {}, late?: { paths: string[]; row: string; note: string; from: CompactionStep }): void {
  const child = Bun.spawnSync([process.execPath, fixturePath("ledger-compaction-crash.ts"), mode, ledger, step, String(count), JSON.stringify({ ...settings, settleMs: 0, ...extra }), ...(late ? [JSON.stringify(late)] : [])], {
    env: { ...process.env, OPENCODEX_HOME: home, HOME: home }, stderr: "pipe",
  });
  if (child.exitCode === 0) throw new Error("the process did not reach " + step);
  expect(child.stderr.toString()).toBe("");
  if (process.platform !== "win32") expect(child.signalCode).toBe("SIGKILL");
}

test("a second name of the file in use is never taken for an old file, even without a manifest", async () => {
  writeFileSync(ledger, rows(0, 800));
  await compact({ now: later });
  appendFileSync(ledger, rows(800, 805));
  crash("restore", "restore-linked");
  rmSync(join(usageSegmentsDir(ledger), LEDGER_MANIFEST_NAME));
  appendFileSync(ledger, row(805));
  await compact({ now: later });
  expect(ids()).toEqual(range(806));
});

test("a manifest with a wrong number neither hides rows nor deletes them", async () => {
  writeFileSync(ledger, rows(0, 800));
  await compact({ now: later });
  const path = join(usageSegmentsDir(ledger), LEDGER_MANIFEST_NAME);
  const start = Number(partFiles()[1]!.slice(0, 16));
  writeFileSync(path, readFileSync(path, "utf8").replace('"start":0', '"start":' + start));
  expect(ids()).toEqual(range(800));
  const parts = partFiles();
  await compact({ now: later });
  expect(partFiles()).toEqual(parts);
  expect(ids()).toEqual(range(800));
});

test.each([
  ["restore-committed", 1, null], ["restore-committed", 1, "{"], ["restore-piece-deleted", 1, null], ["restore-piece-deleted", 2, null],
] as const)("a restore cut off at %s %d whose manifest is lost never counts rows twice", async (step, count, text) => {
  writeFileSync(ledger, rows(0, 800));
  await compact({ now: later });
  appendFileSync(ledger, rows(800, 805));
  crash("restore", step, count);
  const path = join(usageSegmentsDir(ledger), LEDGER_MANIFEST_NAME);
  if (text === null) rmSync(path); else writeFileSync(path, text);
  const parts = partFiles();
  expect(parts.length).toBeGreaterThan(0);
  expect(() => ids()).toThrow("usage.jsonl was restored");
  await expect(compact({ now: later })).rejects.toThrow("usage.jsonl was restored");
  await expect(restore()).rejects.toThrow("usage.jsonl was restored");
  expect(partFiles()).toEqual(parts);
  // What the message says.
  renameSync(usageSegmentsDir(ledger), join(home, "aside"));
  expect(readFileSync(ledger, "utf8")).toBe(rows(0, 805));
});

test.each([1, 50, 2000])("a lost manifest after a cut-off restore is noticed when %d late rows reached the old plain file", async late => {
  writeFileSync(ledger, rows(0, 800));
  await compact();
  appendFileSync(ledger, rows(800, 805));
  crash("restore", "restore-committed");
  const waiting = pendingFiles();
  expect(waiting).toHaveLength(1);
  appendFileSync(join(usageSegmentsDir(ledger), waiting[0]!), rows(805, 805 + late));
  // With its manifest the restored file counts, and the late rows are moved by the next run.
  expect(ids()).toEqual(range(805));
  const path = join(usageSegmentsDir(ledger), LEDGER_MANIFEST_NAME);
  const manifest = readFileSync(path);
  rmSync(path);
  expect(() => ids()).toThrow("usage.jsonl was restored");
  await expect(compact({ now: later })).rejects.toThrow("usage.jsonl was restored");
  await expect(restore()).rejects.toThrow("usage.jsonl was restored");
  expect(pendingFiles()).toEqual(waiting);
  writeFileSync(path, manifest);
  await compact({ now: later });
  expect(ids()).toEqual(range(805 + late));
});

test("a lost manifest does not make a normal ledger look restored, even if old rows were appended again", async () => {
  writeFileSync(ledger, rows(0, 800));
  await compact({ now: later });
  expect(partFiles().length).toBeGreaterThan(1);
  // As much as the whole oldest part, so its beginning is the same.
  appendFileSync(ledger, rows(0, 400));
  rmSync(join(usageSegmentsDir(ledger), LEDGER_MANIFEST_NAME));
  expect(ids()).toEqual([...range(800), ...range(400)]);
});

test("the size limit does not bring back old parts after a restore that was cut off", async () => {
  process.env.OPENCODEX_HOME = home;
  try {
    writeFileSync(ledger, "x".repeat(999).concat("\n").repeat(1100) + rows(0, 800));
    await compact({ now: later });
    crash("restore", "restore-committed");
    expect(readLedgerLayout(ledger)).toBeNull();
    expect(enforceUsageLedgerSizeLimit(1024 * 1024)).toMatchObject({ kind: "deferred", reason: "split" });
    await compact({ now: later, rotate: false });
    expect(existsSync(usageSegmentsDir(ledger))).toBe(false);
    expect(enforceUsageLedgerSizeLimit(1024 * 1024).kind).toBe("replaced");
    expect(readLedgerLayout(ledger)).toBeNull();
  } finally {
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
  }
});

describe("a crash at any step", () => {
  const waiting: CompactionStep[] = ["renamed", "recorded", "part-written", "part-verified", "part-published"];
  test.each([...waiting.map(step => [step, 1] as const), ["part-published", 2] as const])("while compressing: %s %d", async (step, count) => {
    writeFileSync(ledger, rows(0, 800));
    crash("compact", step, count);
    expect(ids()).toEqual(range(800));
    // Work goes on before the next run, and the next run finishes what was started.
    appendFileSync(ledger, rows(800, 805));
    expect(ids()).toEqual(range(805));
    expect(await compact({ now: later })).toEqual({ kind: "idle" });
    expect(pendingFiles()).toHaveLength(0);
    expect(files().filter(name => name.endsWith(".tmp"))).toEqual([]);
    expect(ids()).toEqual(range(805));
    await restore();
    expect(readFileSync(ledger, "utf8")).toBe(rows(0, 805));
  });

  test.each(["before-delete", "retired", "deleted"] as const)("while deleting the plain file: %s", async step => {
    writeFileSync(ledger, rows(0, 800));
    await compact();
    crash("compact", step, 1, { graceMs: 0 });
    expect(pendingFiles()).toHaveLength(step === "before-delete" ? 1 : 0);
    expect(ids()).toEqual(range(800));
    expect(await compact({ now: later })).toEqual({ kind: "idle" });
    expect(ids()).toEqual(range(800));
  });

  test.each(["compact", "restore"] as const)("after late rows were moved, before their file is deleted: %s", async mode => {
    writeFileSync(ledger, rows(0, 800));
    const open = openSync(ledger, "a");
    await compact();
    appendFileSync(ledger, row(800));
    if (mode === "restore") {
      crash("restore", "restore-committed");
      writeSync(open, row(801) + row(802));
    } else {
      const stop = (name: CompactionStep): void => { if (name === "retired") { writeSync(open, row(801) + row(802)); throw new Error("stop"); } };
      await expect(compact({ now: later, onStep: stop })).rejects.toThrow("stop");
    }
    closeSync(open);
    crash(mode, "late-rows-moved");
    expect(ids()).toEqual(range(803));
    appendFileSync(ledger, row(803));
    await compact({ now: later });
    expect(ids()).toEqual(range(804));
    expect(files().filter(name => name.endsWith(".retired"))).toEqual([]);
  });

  const deletion: CompactionStep[] = ["before-delete", "retired", "late-rows-recorded", "late-rows-moved", "late-rows-covered", "before-unlink", "unlinked"];
  const switching: CompactionStep[] = ["restore-written", "restore-marked", "restore-linked", "restore-committed", ...deletion.slice(1), "restore-piece-deleted"];
  test.each([
    ...deletion.flatMap(step => [["compact", step, 1], ["compact", step, 2]] as const),
    ...switching.flatMap(step => [["restore", step, 1], ["restore", step, 2], ["restore", step, 3]] as const),
  ])("while rows keep arriving in the old files: %s, %s %d", async (mode, step, count) => {
    writeFileSync(ledger, rows(0, 800));
    await compact();
    appendFileSync(ledger, rows(800, 810));
    const note = join(home, "note.txt");
    writeFileSync(note, "");
    const paths = [join(usageSegmentsDir(ledger), pendingFiles()[0]!), ...(mode === "restore" ? [ledger] : [])];
    // In a file that is not on its way out yet, a new row only starts the grace period again.
    const from = mode === "restore" ? "restore-written" : step === "before-delete" ? step : "retired";
    let killed = true;
    try {
      crash(mode, step, count, { graceMs: 0 }, { paths, row: row(0), note, from });
    } catch (error) {
      // Not every step comes up that often.
      if (count === 1 || !String(error).includes("did not reach")) throw error;
      killed = false;
    }
    if (count === 1) expect(killed).toBe(true);
    // Readers in between never see a row twice.
    expect(new Set(ids()).size).toBe(ids().length);
    appendFileSync(ledger, row(810));
    if (mode === "restore") await restore({ now: later });
    else await compact({ now: later });
    const noted = readFileSync(note, "utf8").trim().split("\n").map(line => line.split(" ") as [string, string]);
    const expected = noted.filter(([state]) => state === "kept").map(([, id]) => Number(id));
    expect(expected.length).toBeGreaterThan(0);
    const found = ids().toSorted((a, b) => a - b);
    expect(new Set(found).size).toBe(found.length);
    expect(found).toEqual(expect.arrayContaining([...range(811), ...expected]));
    expect(files().filter(name => name.endsWith(".retired"))).toEqual([]);
  }, 30_000);

  test("while dropping parts for the size limit", async () => {
    writeFileSync(ledger, rows(0, 3000));
    crash("compact", "drop-recorded", 1, { maxBytes: 100_000, graceMs: 0 });
    const kept = ids();
    expect(kept[0]).toBeGreaterThan(0);
    const count = partFiles().length;
    await compact({ maxBytes: 100_000, now: later });
    expect(partFiles().length).toBeLessThan(count);
    expect(ids()).toEqual(kept);
  });

  test.each([["restore-written", 1], ["restore-marked", 1], ["restore-linked", 1], ["restore-committed", 1], ["restore-piece-deleted", 1], ["restore-piece-deleted", 2]] as const)(
    "while restoring: %s %d", async (step, count) => {
      writeFileSync(ledger, rows(0, 800));
      await compact({ now: later });
      appendFileSync(ledger, rows(800, 805));
      crash("restore", step, count);
      expect(ids()).toEqual(range(805));
      appendFileSync(ledger, row(805));
      expect(ids()).toEqual(range(806));
      // Either command can be the next one.
      if (count === 1) await compact({ now: later });
      expect(ids()).toEqual(range(806));
      await restore();
      expect(readFileSync(ledger, "utf8")).toBe(rows(0, 806));
      expect(existsSync(usageSegmentsDir(ledger))).toBe(false);
    });
});
