/** Cleans or reads the update records of a home as a process of its own. Prints how often a check refused. */
import { removeFinishedCodexCliUpdateRecords } from "../../src/codex/cli-update-recovery-cleanup";
import { codexCliUpdateRecoveryBlocksAdmission, codexCliUpdateRecoveryBlocksAdmissionAsync } from "../../src/codex/cli-update-recovery";
import { trustWindowsTempFixtureAncestry } from "./windows-temp-ancestry";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [action, home, signals, temporaryRoot] = process.argv.slice(2) as [string, string, string, string];
if (process.platform === "win32") trustWindowsTempFixtureAncestry(home, temporaryRoot);
writeFileSync(join(signals, "ready-" + process.pid), "");
while (!existsSync(join(signals, "go"))) await Bun.sleep(2);
if (action === "clean") {
  const { removed } = await removeFinishedCodexCliUpdateRecords(home);
  console.log(JSON.stringify({ removed }));
} else {
  let checks = 0, refused = 0;
  while (!existsSync(join(signals, "stop"))) {
    if (codexCliUpdateRecoveryBlocksAdmission(home)) refused++;
    if (await codexCliUpdateRecoveryBlocksAdmissionAsync(home)) refused++;
    checks += 2;
  }
  console.log(JSON.stringify({ checks, refused }));
}
