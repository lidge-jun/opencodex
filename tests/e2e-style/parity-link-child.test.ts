import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runParityScript } from "../helpers/parity-cases";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { fixturePath, repoPath } from "../helpers/repo-root";
import { namespaceGate, requiredProbe } from "../helpers/netns";
import { rustToolchainEnv } from "../helpers/rust-toolchain-env";

const reason = namespaceGate();
if (reason !== null) console.warn("PH-13 link needs a Linux loopback namespace: " + reason);
const cargo = rustToolchainEnv("cargo");
const runs = reason === null && requiredProbe(cargo.bin !== null, "Cargo for ocx-child");
if (reason === null && !runs) console.warn("PH-13 link needs Cargo to build ocx-child");
const fixture = fixturePath("link", "ocx-child-conformance.json");
/** How many rows of the fixture each case plays. The runner checks the ids. */
const cases: [string, number][] = [["relay", 67], ["reconnect", 4], ["capabilities", 3], ["parity", 8], ["settings", 4], ["cleanup", 13]];

/** Always built, so that no older binary is tested, and before the namespace starts, because Cargo may have to download crates. */
function childBinary(): string {
  const manifest = repoPath("native/ocx-child/Cargo.toml");
  const target = process.env.CARGO_TARGET_DIR?.trim();
  const build = Bun.spawnSync([cargo.bin!, "build", "--locked", "--manifest-path", manifest], { env: cargo.env, stdout: "ignore", stderr: "pipe", timeout: 280_000 });
  if (build.exitCode !== 0) throw new Error("cargo build failed: " + build.stderr.toString() + "\ntoolchain: " + cargo.describe());
  return join(target ? resolve(target) : repoPath("native/ocx-child/target"), "debug", "ocx-child");
}

test("PH-13 link names every case of the runner", async () => {
  expect((await runParityScript("link/run.ts", ["--list"], 20_000)).split("\n")).toEqual(cases.map(([id]) => id));
});

type Suite = Record<string, { id: string }[]>;
/** The runner reads the fixture before it needs a namespace or the binary, so these run everywhere. */
test.each<[string, (suite: Suite) => void, string]>([
  ["lacks a row", suite => { suite.routeCases!.pop(); }, "the fixture lacks a row of rows.json"],
  ["has a new row", suite => { suite.childParityCases!.push({ ...suite.childParityCases![0]!, id: "new_row" }); }, "a row that rows.json does not know"],
  ["has another row in place of one", suite => { suite.routeCases![0]!.id = "other_row"; }, "a row that rows.json does not know"],
  ["repeats a row", suite => { suite.framingCases!.push(suite.framingCases![0]!); }, "the fixture repeats a row"],
  ["has a new group", suite => { suite.newCases = [{ id: "new_row" }]; }, "a group of the fixture has no case"],
])("PH-13 link refuses a fixture that %s", async (_, change, reason) => {
  const suite = JSON.parse(readFileSync(fixture, "utf8")) as Suite;
  change(suite);
  const folder = mkdtempSync(join(tmpdir(), "ocx-parity-link-rows-"));
  try {
    const changed = join(folder, "fixture.json");
    writeFileSync(changed, JSON.stringify(suite));
    const proc = Bun.spawn([process.execPath, repoPath("native/ocx-e2e/cases/link/run.ts"), changed, "no-binary", "relay"], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(stderr).toContain(reason);
    expect([code, stdout]).toEqual([1, ""]);
  } finally {
    removeTreeWithRetry(folder);
  }
}, 20_000);

describe.skipIf(!runs)("PH-13 real Home and ocx-child", () => {
  let binary = "";
  beforeAll(() => { if (runs) binary = childBinary(); }, 300_000);

  test.each(cases)("%s", async (id, rows) => {
    const printed = await runParityScript("link/run.ts", [fixture, binary, id], 110_000);
    expect(printed).toBe("PASS " + id + " " + rows);
  }, 120_000);
});
