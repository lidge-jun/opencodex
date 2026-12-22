/** Runs one compaction or restore and kills itself with SIGKILL after the named step. */
import { compactUsageLedger, restoreUsageLedger, type CompactionStep } from "../../src/usage/ledger-compaction";

const [mode, ledgerPath, killAt, killCount, options] = process.argv.slice(2);
let left = Number(killCount);
const onStep = (step: CompactionStep): void => {
  if (step === killAt && --left === 0) process.kill(process.pid, "SIGKILL");
};
if (mode === "restore") await restoreUsageLedger({ ledgerPath: ledgerPath!, onStep });
else await compactUsageLedger({ ledgerPath: ledgerPath!, onStep, ...JSON.parse(options!) });
