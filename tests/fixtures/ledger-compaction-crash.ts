/**
 * Runs one compaction or restore in its own process and kills it with SIGKILL after the named step.
 * With "late", rows keep arriving through handles that were opened before the run: one at every step,
 * noted in a side file before the kill.
 */
import { appendFileSync, fstatSync, openSync, writeSync } from "node:fs";
import { compactUsageLedger, restoreUsageLedger, type CompactionStep } from "../../src/usage/ledger-compaction";

const [mode, ledgerPath, killAt, killCount, options, late] = process.argv.slice(2);
let left = Number(killCount);
const handles = late ? (JSON.parse(late) as { paths: string[]; row: string; note: string; from: string }) : null;
const open = handles?.paths.map(path => openSync(path, "a")) ?? [];
const MAX_PER_STEP = 3;
const perStep = new Map<string, number>();
let written = 0;
let started = false;
const onStep = (step: CompactionStep): void => {
  // Every row starts another round of moving, so they have to end at some point.
  started ||= step === handles?.from;
  const count = started ? (perStep.get(step) ?? 0) + 1 : MAX_PER_STEP + 1;
  perStep.set(step, count);
  for (const fd of count <= MAX_PER_STEP ? open : []) {
    const id = 100_000 + written++;
    // Without a name the file is deleted already, and nobody can promise to keep what is written now.
    const kept = fstatSync(fd).nlink > 0;
    writeSync(fd, handles!.row.replaceAll("0", String(id)));
    appendFileSync(handles!.note, (kept ? "kept " : "gone ") + id + "\n");
  }
  if (step === killAt && --left === 0) process.kill(process.pid, "SIGKILL");
};
const extra = JSON.parse(options!) as Record<string, number>;
if (mode === "restore") await restoreUsageLedger({ ledgerPath: ledgerPath!, onStep, settleMs: extra.settleMs! });
else await compactUsageLedger({ ledgerPath: ledgerPath!, onStep, rotate: true, ...extra });
