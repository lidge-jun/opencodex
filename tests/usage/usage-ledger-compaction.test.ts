/** Compressing old rows and putting them back never loses or doubles a row, wherever it is cut off. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compactUsageLedger, readCompactionFailure, restoreUsageLedger, writeCompactionFailure, type CompactionOptions, type CompactionStep,
} from "../../src/usage/ledger-compaction";
import { openUsageLedger, readUsageLedgerToEnd } from "../../src/usage/ledger-file";
import { LEDGER_MANIFEST_NAME, readLedgerLayout, USAGE_LEDGER_GAP_BYTES, usageSegmentsDir } from "../../src/usage/ledger-layout";
import { fixturePath } from "../helpers/repo-root";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const HOUR = 60 * 60_000;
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
    expect(readFileSync(ledger, "utf8")).toBe(row(500));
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
    // Reads are 8 MiB plus the length of the longest row without its line feed.
    const filler = JSON.stringify({ requestId: "r9999", note: "z".repeat(1000) }) + "\n";
    const before = Math.floor((8 * 1024 * 1024 + row(500).length - 1 - 40) / filler.length);
    const pad = 8 * 1024 * 1024 + row(500).length - 1 - 40 - before * filler.length;
    writeFileSync(ledger, filler.repeat(before) + " ".repeat(pad - 1) + "\n" + row(500) + filler);
    const size = statSync(ledger).size;
    await compactUsageLedger({ ledgerPath: ledger, rotate: false });
    expect(statSync(ledger).size).toBe(size);
  });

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
      await restoreUsageLedger({ ledgerPath: ledger });
      rmSync(ledger);
    }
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
});

describe("restoring", () => {
  test("gives back the same bytes in one plain file", async () => {
    const original = rows(0, 1200);
    writeFileSync(ledger, original);
    await compact({ now: later });
    expect(pendingFiles()).toHaveLength(0);
    appendFileSync(ledger, rows(1200, 1210));
    expect(await restoreUsageLedger({ ledgerPath: ledger })).toEqual({ kind: "restored", bytes: original.length + rows(1200, 1210).length });
    expect(readFileSync(ledger, "utf8")).toBe(original + rows(1200, 1210));
    expect(existsSync(usageSegmentsDir(ledger))).toBe(false);
    expect(await restoreUsageLedger({ ledgerPath: ledger })).toEqual({ kind: "plain" });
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
    expect((await restoreUsageLedger({ ledgerPath: ledger })).kind).toBe("restored");
    expect(readFileSync(ledger, "utf8")).toBe(rows(0, 500) + filler + '{"requestId":"r5\n' + row(501));
  });

  test("a damaged part stops it before anything changes", async () => {
    writeFileSync(ledger, rows(0, 1200));
    await compact({ now: later });
    appendFileSync(ledger, row(1200));
    truncateSync(join(usageSegmentsDir(ledger), partFiles()[0]!), 100);
    const before = files();
    await expect(restoreUsageLedger({ ledgerPath: ledger })).rejects.toThrow("incomplete");
    expect(files()).toEqual(before);
    expect(readFileSync(ledger, "utf8")).toBe(row(1200));
  });

  test("a row appended while it runs is part of the result", async () => {
    writeFileSync(ledger, rows(0, 1200));
    await compact({ now: later });
    appendFileSync(ledger, row(1200));
    const open = openSync(ledger, "a");
    await restoreUsageLedger({ ledgerPath: ledger, onStep: name => {
      if (name === "restore-marked") writeSync(open, row(1201));
      if (name === "restore-committed" && process.platform !== "win32") writeSync(open, row(1202));
    } });
    closeSync(open);
    expect(ids()).toEqual(range(process.platform === "win32" ? 1202 : 1203));
  });
});

describe("rows that arrive while a restore runs", () => {
  test.each(["restore-written", "restore-marked", "restore-linked", "restore-committed", "restore-piece-deleted"] as const)("into a renamed file at %s", async step => {
    writeFileSync(ledger, rows(0, 500));
    const open = openSync(ledger, "a");
    await compact();
    appendFileSync(ledger, row(500));
    let written = false;
    await restoreUsageLedger({ ledgerPath: ledger, onStep: name => {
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
    const replaced = openSync(ledger, "a");
    crash("restore", "restore-committed");
    writeSync(renamed, row(501));
    writeSync(replaced, row(502));
    closeSync(renamed);
    closeSync(replaced);
    expect((await restoreUsageLedger({ ledgerPath: ledger })).kind).toBe("restored");
    expect(ids().toSorted((a, b) => a - b)).toEqual(range(503));
  });
});

/** A real process that dies at the step, so no cleanup code runs. */
function crash(mode: "compact" | "restore", step: CompactionStep, count = 1, extra: Partial<CompactionOptions> = {}): void {
  const child = Bun.spawnSync([process.execPath, fixturePath("ledger-compaction-crash.ts"), mode, ledger, step, String(count), JSON.stringify({ ...settings, ...extra })], {
    env: { ...process.env, OPENCODEX_HOME: home, HOME: home }, stderr: "pipe",
  });
  if (child.exitCode === 0) throw new Error("the process did not reach " + step);
  expect(child.stderr.toString()).toBe("");
  if (process.platform !== "win32") expect(child.signalCode).toBe("SIGKILL");
}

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
    await restoreUsageLedger({ ledgerPath: ledger });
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
      await restoreUsageLedger({ ledgerPath: ledger });
      expect(readFileSync(ledger, "utf8")).toBe(rows(0, 806));
      expect(existsSync(usageSegmentsDir(ledger))).toBe(false);
    });
});
