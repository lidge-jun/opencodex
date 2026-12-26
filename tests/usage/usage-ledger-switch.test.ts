/** The moment a restore or a deletion hands over to another file: nothing that arrives then is overwritten, skipped or hidden. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compactUsageLedger, restoreUsageLedger, waitingRowBytes, type CompactionOptions, type CompactionStep } from "../../src/usage/ledger-compaction";
import { openUsageLedger, readUsageLedgerToEnd } from "../../src/usage/ledger-file";
import { usageSegmentsDir } from "../../src/usage/ledger-layout";
import { repoPath } from "../helpers/repo-root";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home = "";
let ledger = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-ledger-switch-"));
  ledger = join(home, "usage.jsonl");
});
afterEach(() => {
  chmodSync(home, 0o700);
  removeTreeWithRetry(home);
});

const row = (id: number): string => JSON.stringify({ requestId: "r" + id, timestamp: id, note: "x".repeat(id % 50) }) + "\n";
const rows = (from: number, to: number): string => Array.from({ length: to - from }, (_, index) => row(from + index)).join("");
const ids = (): number[] => {
  const file = openUsageLedger(ledger);
  try {
    return readUsageLedgerToEnd(file).toString("utf8").split("\n").filter(line => line.trim() !== "").map(line => Number(JSON.parse(line).requestId.slice(1)));
  } finally { file.close(); }
};
const range = (to: number): number[] => Array.from({ length: to }, (_, index) => index);
const later = (): number => Date.now() + 60 * 60_000 + 1000;
const compact = (extra: Partial<CompactionOptions> = {}) => compactUsageLedger({ ledgerPath: ledger, rotate: true, rotateBytes: 20_000, partBytes: 16_000, ...extra });
const restore = (extra: Partial<CompactionOptions> = {}) => restoreUsageLedger({ ledgerPath: ledger, settleMs: 0, ...extra });
const oldFiles = (): string[] => existsSync(usageSegmentsDir(ledger)) ? readdirSync(usageSegmentsDir(ledger)).filter(name => !name.endsWith(".json")) : [];
const cli = (...args: string[]) => {
  const { exitCode, stdout, stderr } = Bun.spawnSync([process.execPath, repoPath("src/cli/index.ts"), "storage", "ledger", ...args], { env: { ...process.env, OPENCODEX_HOME: home, HOME: home }, stderr: "pipe" });
  return { code: exitCode, out: stdout.toString(), err: stderr.toString() };
};
const at = (wanted: CompactionStep, work: () => void) => {
  let done = false;
  return (step: CompactionStep): void => { if (step === wanted && !done) { done = true; work(); } };
};

/** `row(id)` without its first `begun` bytes comes from a program that stopped in the middle of it for more than a day. */
const CUTS = { "in the middle": 20, "before its line feed": -1 };
const aDayLater = (): number => Date.now() + 25 * 60 * 60_000;

describe("a row whose program goes on after a long stop", () => {
  const steps: CompactionStep[] = ["restore-written", "restore-marked", "restore-linked", "restore-committed", "before-unlink"];
  test.each(Object.keys(CUTS).flatMap(cut => steps.map(step => [cut, step] as const)))("is whole after a restore, begun in usage.jsonl and cut %s, going on at %s", async (cut, step) => {
    writeFileSync(ledger, rows(0, 500));
    await compact({ now: later });
    const begun = row(500).slice(0, CUTS[cut as keyof typeof CUTS]);
    writeFileSync(ledger, begun);
    const open = openSync(ledger, "a");
    // Windows does not replace a file that a program has open.
    const goOn = (): void => { writeSync(open, row(500).slice(begun.length)); closeSync(open); };
    if (process.platform === "win32" && step !== "restore-written" && step !== "restore-marked") return closeSync(open);
    await restore({ now: aDayLater, onStep: at(step, goOn) });
    const lines = readFileSync(ledger, "utf8").split("\n").filter(line => line !== "");
    expect(lines.filter(line => line + "\n" === row(500))).toHaveLength(1);
    expect(lines.filter(line => line.endsWith("}"))).toHaveLength(501);
  });

  test("keeps its old file for a day, and is moved as a whole when it ends later", async () => {
    writeFileSync(ledger, rows(0, 500) + row(500).slice(0, 20));
    await compact();
    expect(await compact({ now: later })).toMatchObject({ kind: "waiting" });
    expect(oldFiles().filter(name => name.endsWith(".pending.jsonl"))).toHaveLength(1);
    const plain = join(usageSegmentsDir(ledger), oldFiles().find(name => name.endsWith(".pending.jsonl"))!);
    const open = openSync(plain, "a");
    await compact({ now: aDayLater, onStep: at("retired", () => { writeSync(open, row(500).slice(20)); closeSync(open); }) });
    expect(readFileSync(ledger, "utf8").split("\n")).toContain(row(500).trim());
    expect(oldFiles().filter(name => !name.endsWith(".zst"))).toEqual([]);
  });

  test("another program's row behind it stays a row of its own, and a line that is no row is kept", async () => {
    const warnings = spyOn(console, "warn").mockImplementation(() => {});
    try {
      writeFileSync(ledger, rows(0, 500));
      await compact({ now: later });
      writeFileSync(ledger, '{"requestId":"cut');
      await restore({ now: aDayLater, onStep: at("restore-marked", () => appendFileSync(ledger, row(500))) });
      expect(readFileSync(ledger, "utf8").split("\n")).toContain(row(500).trim());
      expect(warnings).not.toHaveBeenCalled();
      await compact({ now: later });
      writeFileSync(ledger, '{"requestId":"cut');
      await restore({ now: aDayLater, onStep: at("restore-marked", () => appendFileSync(ledger, "off and wrong\n")) });
      expect(readFileSync(ledger, "utf8").split("\n")).toContain('{"requestId":"cutoff and wrong');
      expect(String(warnings.mock.calls[0])).toContain("no readable request");
    } finally { warnings.mockRestore(); }
  });
});

describe("the switch at the end of a restore", () => {
  test("says how large the restored file is, late rows included", async () => {
    writeFileSync(ledger, rows(0, 500));
    await compact({ now: later });
    writeFileSync(ledger, rows(500, 510));
    const outcome = await restore({ onStep: at("restore-linked", () => appendFileSync(ledger, row(510))) });
    expect(outcome).toEqual({ kind: "restored", bytes: statSync(ledger).size });
  });

  test.each(["empty", "a started row"] as const)("the first row of a new usage.jsonl does not run into a row that was cut off before it (%s)", async start => {
    writeFileSync(ledger, rows(0, 500) + '{"requestId":"cut');
    await compact();
    const first = row(500);
    const begun = start === "empty" ? 0 : 5;
    writeFileSync(ledger, first.slice(0, begun));
    // The old file is old enough that nobody completes its last row any more. The new file is not.
    const plain = join(usageSegmentsDir(ledger), oldFiles().find(name => name.endsWith(".pending.jsonl"))!);
    const past = new Date(Date.now() - 2 * 60 * 60_000);
    utimesSync(plain, past, past);
    await restore({ onStep: at("restore-marked", () => appendFileSync(ledger, first.slice(begun))) });
    const lines = readFileSync(ledger, "utf8").split("\n");
    expect(lines).toContain(first.trim());
    expect(lines.filter(line => line.startsWith('{"requestId":"r'))).toHaveLength(501);
  });

  test("does not replace a usage.jsonl that another program has just created", async () => {
    writeFileSync(ledger, rows(0, 500));
    await compact();
    expect(existsSync(ledger)).toBe(false);
    await restore({ onStep: at("restore-linked", () => appendFileSync(ledger, row(500))) }).catch(() => {});
    expect(ids()).toEqual(range(501));
    await restore();
    expect(ids()).toEqual(range(501));
    expect(existsSync(usageSegmentsDir(ledger))).toBe(false);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("keeps the second name of the replaced file when the disk does not confirm it", async () => {
    writeFileSync(ledger, rows(0, 500));
    await compact();
    writeFileSync(ledger, rows(500, 510));
    const open = openSync(ledger, "a");
    // Without read permission the folder can still be changed, but not opened for the flush after it.
    const failed = restore({ onStep: at("restore-linked", () => { writeSync(open, row(510)); chmodSync(home, 0o300); }) });
    await expect(failed).rejects.toThrow();
    closeSync(open);
    chmodSync(home, 0o700);
    await restore();
    expect(ids()).toEqual(range(511));
    expect(existsSync(usageSegmentsDir(ledger))).toBe(false);
  });

  test("keeps the replaced file when another program put its own usage.jsonl there after a restore was cut off", async () => {
    writeFileSync(ledger, rows(0, 500));
    await compact({ now: later });
    writeFileSync(ledger, rows(500, 510));
    await expect(restore({ onStep: at("restore-linked", () => { throw new Error("stopped"); }) })).rejects.toThrow("stopped");
    renameSync(ledger, ledger + ".other");
    rmSync(ledger + ".other");
    writeFileSync(ledger, rows(510, 512));
    await expect(restore()).rejects.toThrow("The rows it held before are in");
    await expect(compact({ now: later })).rejects.toThrow("The rows it held before are in");
    const replaced = oldFiles().find(name => name.startsWith("replaced"))!;
    expect(readFileSync(join(usageSegmentsDir(ledger), replaced), "utf8")).toBe(rows(500, 510));
    expect(waitingRowBytes(ledger)).toBe(rows(500, 510).length);
    // No run brings these rows back, so nothing may say so. What it says instead has to work.
    const path = join(usageSegmentsDir(ledger), replaced);
    const shown = cli();
    const refused = cli("print");
    for (const text of [shown.out, refused.err]) {
      expect(text).toContain(path);
      expect(text).toContain("append that file to usage.jsonl");
      expect(text).not.toContain("on its own");
    }
    expect(refused).toMatchObject({ code: 1, out: "" });
    expect(JSON.parse(cli("--json").out).strandedRows).toContain(path);
    appendFileSync(ledger, readFileSync(path));
    renameSync(path, join(home, "kept.jsonl"));
    await restore();
    expect(ids().toSorted((a, b) => a - b)).toEqual(range(512));
    expect(existsSync(usageSegmentsDir(ledger))).toBe(false);
  }, 60_000);

  test("deletes nothing when the restored file was changed before the next run, wherever the change is", async () => {
    const all = Array.from({ length: 1000 }, (_, id) => JSON.stringify({ requestId: "r" + id, timestamp: id, note: "x".repeat(200) }) + "\n").join("");
    writeFileSync(ledger, all);
    await compact({ now: later });
    await expect(restore({ onStep: at("restore-committed", () => { throw new Error("stopped"); }) })).rejects.toThrow("stopped");
    const left = oldFiles();
    expect(left.length).toBeGreaterThan(1);
    // Same length and the same beginning, but one row far behind it is another one.
    writeFileSync(ledger, all.replace('"r900"', '"q900"'));
    await expect(restore()).rejects.toThrow("is not the restored file any more");
    await expect(compact({ now: later })).rejects.toThrow("is not the restored file any more");
    expect(oldFiles()).toEqual(left);
    writeFileSync(ledger, all + row(1000));
    await restore();
    expect(readFileSync(ledger, "utf8")).toBe(all + row(1000));
    expect(existsSync(usageSegmentsDir(ledger))).toBe(false);
  });

  test.each(["rewrite", "replace", "append"] as const)("checks the restored rows again before retrying the last plain file (%s)", async change => {
    const all = rows(0, 1500);
    writeFileSync(ledger, all);
    await compact({ now: later });
    writeFileSync(ledger, row(1500));
    // The switch copies row 1501 after the manifest checksum has been written.
    await expect(restore({ onStep(step) {
      if (step === "restore-marked") appendFileSync(ledger, row(1501));
      if (step === "restore-committed") throw new Error("stopped");
    } })).rejects.toThrow("stopped");
    const old = join(usageSegmentsDir(ledger), oldFiles().find(name => name.startsWith("replaced"))!);
    const restored = all + rows(1500, 1502);
    appendFileSync(old, row(1502).slice(0, -1));

    // The incomplete row makes cleanup wait. Finish it once the first attempt has passed the old file.
    const onStep = at("restore-piece-deleted", () => {
      appendFileSync(old, "\n");
      if (change === "rewrite") {
        // Keep the file number and the first 64 KiB, even where file numbers are never reused.
        writeFileSync(ledger, restored.replace('"r1400"', '"q1400"'));
      } else if (change === "replace") {
        // All bytes covered by the checksum still match, but the late row is different.
        writeFileSync(join(home, "other"), restored.replace('"r1501"', '"q1501"'));
        renameSync(join(home, "other"), ledger);
      } else appendFileSync(ledger, row(1503));
    });
    if (change === "append") {
      await restore({ onStep });
      expect(ids()).toEqual([...range(1502), 1503, 1502]);
    } else {
      await expect(restore({ onStep })).rejects.toThrow("is not the restored file any more");
      expect(readFileSync(old, "utf8")).toBe(rows(1500, 1503));
      writeFileSync(ledger, restored);
      await restore();
      expect(ids()).toEqual(range(1503));
    }
    expect(existsSync(usageSegmentsDir(ledger))).toBe(false);
  });

  test("deletes nothing when another program replaces the restored file while it is compared", async () => {
    writeFileSync(ledger, rows(0, 1000));
    await compact({ now: later });
    await expect(restore({ onStep: at("restore-committed", () => { throw new Error("stopped"); }) })).rejects.toThrow("stopped");
    const left = oldFiles();
    const pause = async (): Promise<void> => {
      writeFileSync(join(home, "other"), rows(0, 1000).replace('"r900"', '"q900"'));
      renameSync(join(home, "other"), ledger);
    };
    // Windows does not even let the other program replace a file that is being read.
    await expect(restore({ pause })).rejects.toThrow(process.platform === "win32" ? "EPERM" : "is not the restored file any more");
    expect(oldFiles()).toEqual(left);
  });
});

test("a late row is moved although another program appends the same row at that moment", async () => {
  writeFileSync(ledger, rows(0, 500));
  const open = openSync(ledger, "a");
  await compact();
  const step = (name: CompactionStep): void => {
    if (name === "retired") writeSync(open, row(500));
    if (name === "late-rows-recorded") appendFileSync(ledger, row(500));
  };
  await compact({ now: later, onStep: step });
  closeSync(open);
  expect(readdirSync(usageSegmentsDir(ledger)).filter(name => name.endsWith(".retired"))).toEqual([]);
  expect(ids()).toEqual([...range(501), 500]);
});

test("rows that a cut-off run left in an old file are reported, and print refuses until they are back", async () => {
  writeFileSync(ledger, rows(0, 500));
  await compact();
  writeFileSync(ledger, rows(500, 510));
  // The replaced file has only its second name by then, which is how the late row gets there.
  const cut = at("restore-committed", () => {
    appendFileSync(join(usageSegmentsDir(ledger), oldFiles().find(name => name.startsWith("replaced"))!), row(510));
    throw new Error("stopped");
  });
  await expect(restore({ onStep: cut })).rejects.toThrow("stopped");
  expect(waitingRowBytes(ledger)).toBe(row(510).length);
  expect(JSON.parse(cli("--json").out)).toMatchObject({ waitingRowBytes: row(510).length });
  const refused = cli("print");
  expect(refused).toMatchObject({ code: 1, out: "" });
  expect(refused.err).toContain("nothing was printed");
  await restore();
  expect(waitingRowBytes(ledger)).toBe(0);
  expect(cli("print").out).toBe(rows(0, 511));
}, 60_000);

test("a restore of a plain ledger removes the empty folder that a refused pass left", async () => {
  writeFileSync(ledger, rows(0, 5));
  mkdirSync(usageSegmentsDir(ledger));
  expect(await restore()).toEqual({ kind: "plain" });
  expect(existsSync(usageSegmentsDir(ledger))).toBe(false);
  expect(ids()).toEqual(range(5));
});

test("print keeps a row that starts with blanks and leaves only the filler out", async () => {
  writeFileSync(ledger, rows(0, 499) + "  " + row(499));
  await compact();
  writeFileSync(ledger, " " + row(500));
  expect(cli("print").out).toBe(rows(0, 499) + "  " + row(499) + " " + row(500));
}, 60_000);

test("an open ledger keeps its parts when the size limit deletes them", async () => {
  writeFileSync(ledger, rows(0, 2000));
  await compact({ now: later });
  const file = openUsageLedger(ledger);
  try {
    await compact({ now: later, maxBytes: 30_000 });
    expect(ids()[0]).toBeGreaterThan(0);
    expect(readUsageLedgerToEnd(file).toString("utf8")).toStartWith(rows(0, 2000));
  } finally { file.close(); }
});

test("a renamed file that lost its end is refused by reading, compressing and restoring", async () => {
  writeFileSync(ledger, rows(0, 500));
  await compact();
  const pending = join(usageSegmentsDir(ledger), oldFiles().find(name => name.endsWith(".pending.jsonl"))!);
  truncateSync(pending, statSync(pending).size - 1);
  const left = oldFiles();
  expect(() => ids()).toThrow("shorter than when it was renamed");
  await expect(compact({ now: later })).rejects.toThrow("shorter than when it was renamed");
  await expect(restore()).rejects.toThrow("shorter than when it was renamed");
  expect(oldFiles()).toEqual(left);
});
