/**
 * Restore a stored release home (tests/fixtures/homes/) as a directory that a build can open.
 *
 * Git keeps neither POSIX modes nor empty directories, so both come from the manifest. Account pins
 * and the response cache expire 24 hours after their last use, and spend history after 7 days. Their
 * times all move by one amount, which makes the newest record one second old and keeps their order.
 */
import { Database } from "bun:sqlite";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readManifest, type FixtureVariant } from "../../scripts/lib/fixture-home-manifest";

/** Create `destination`, which must not exist, as the OPENCODEX_HOME of one captured state. */
export function restoreReleaseHome(fixture: string, variant: FixtureVariant, destination: string, now = Date.now()): void {
  if (existsSync(destination)) throw new Error("the destination already exists");
  const tree = readManifest(fixture).variants[variant];
  cpSync(join(fixture, variant), destination, { recursive: true });
  for (const directory of tree.emptyDirectories) mkdirSync(join(destination, ...directory.split("/")), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    chmodSync(destination, 0o700);
    for (const file of tree.files) {
      const parts = file.path.split("/");
      for (let depth = 1; depth < parts.length; depth += 1) chmodSync(join(destination, ...parts.slice(0, depth)), 0o700);
      if (file.mode !== undefined) chmodSync(join(destination, ...parts), Number.parseInt(file.mode, 8));
    }
  }
  moveTimedRecords(destination, now - 1_000);
}

function moveTimedRecords(home: string, newest: number): void {
  const responsesPath = join(home, "responses-state.json");
  const spendPath = join(home, "spend-ledger.jsonl");
  const responses = JSON.parse(readFileSync(responsesPath, "utf8")) as { states: Array<[string, { createdAt: number }]> };
  const spend = readFileSync(spendPath, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { at: number });
  const database = new Database(join(home, "codex-affinity.sqlite"), { readwrite: true });
  try {
    const { pinned } = database.query(
      "SELECT max(last_used_at) AS pinned FROM (SELECT last_used_at FROM threads UNION ALL SELECT last_used_at FROM issuers)",
    ).get() as { pinned: number | null };
    const times = [...responses.states.map(([, state]) => state.createdAt), ...spend.map(record => record.at), ...(pinned === null ? [] : [pinned])];
    if (times.length === 0) return;
    const shift = newest - Math.max(...times);
    database.query("UPDATE threads SET created_at = created_at + ?1, last_used_at = last_used_at + ?1").run(shift);
    database.query("UPDATE issuers SET last_used_at = last_used_at + ?").run(shift);
    for (const [, state] of responses.states) state.createdAt += shift;
    for (const record of spend) record.at += shift;
  } finally {
    database.close(true);
  }
  writeFileSync(responsesPath, JSON.stringify(responses));
  writeFileSync(spendPath, spend.map(record => `${JSON.stringify(record)}\n`).join(""));
}
