/**
 * Which files failed in a Bun batch (scripts/ci/batch-failures.ts).
 *
 * The batch runner repeats a failed batch only when this parser accounts for every file, so the
 * cases that matter are the reports it must refuse. The last block runs the pinned Bun over files
 * that fail in different ways, because the parser is only as good as the report it reads.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failingFiles, INCOMPLETE_REPORT_EXIT } from "../../scripts/ci/batch-failures";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

const A = "tests/a.test.ts";
const B = "tests/b.test.ts";

const suite = (file: string, failed: boolean): string =>
  `<testsuite name="${file}" file="${file}" tests="1" failures="${failed ? 1 : 0}"><testcase name="t" file="${file}">`
  + `${failed ? '<failure type="AssertionError">x</failure>' : ""}</testcase></testsuite>`;
const report = (body: string, tests: number, failures: number): string =>
  `<?xml version="1.0"?>\n<testsuites name="bun test" tests="${tests}" failures="${failures}">${body}</testsuites>\n`;

describe("failing files in a report", () => {
  test("names every failing file in batch order", () => {
    const xml = report(suite(B, true) + suite(A, true), 2, 2);
    expect(failingFiles(xml, [A, B])).toEqual([A, B]);
    expect(failingFiles(report(suite(A, false) + suite(B, true), 2, 1), [A, B])).toEqual([B]);
  });

  test("accepts Windows separators and a leading ./", () => {
    const xml = report(suite("tests\\a.test.ts", true), 1, 1);
    expect(failingFiles(xml, ["./tests/a.test.ts"])).toEqual([A]);
  });

  test.each([
    ["an empty report", "", "truncated or empty"],
    ["a report cut off in the middle", report(suite(A, true) + suite(B, false), 2, 1).slice(0, -20), "truncated or empty"],
    ["a file the batch did not run", report(suite(A, true) + suite("tests/c.test.ts", false), 2, 1), "not in the batch"],
    ["a file that is missing", report(suite(A, true), 1, 1), `does not mention ${B}`],
    ["fewer tests than the total", report(suite(A, true) + suite(B, false), 3, 1), "lists 2 tests but counts 3"],
    ["fewer failures than the total", report(suite(A, true) + suite(B, false), 2, 2), "lists 1 failures but counts 2"],
    ["no failing file", report(suite(A, false) + suite(B, false), 2, 0), "no failing file"],
    ["a suite without a file", report(suite(A, true) + '<testsuite name="x" tests="0" failures="0"></testsuite>', 1, 1), "names no file"],
    ["a tag closed by another", report(suite(A, true) + suite(B, false), 2, 1).replace("</testsuite></testsuites>", "</wrong></testsuites>"), "not well formed"],
    ["a tag that is never closed", report(suite(A, true) + suite(B, false).replace("</testcase>", ""), 2, 1), "not well formed"],
    ["a repeated attribute", report(suite(A, true) + suite(B, false), 2, 1).replace('<failure type="AssertionError">', '<failure type="a" type="b">'), "not well formed"],
    ["an unknown entity", report(suite(A, true) + suite(B, false), 2, 1).replace('<failure type="AssertionError">', '<failure type="&bogus;">'), "not well formed"],
    ["a tag with a broken attribute", report(suite(A, true) + suite(B, false), 2, 1).replace('<failure type="AssertionError">', '<failure type="AssertionError" junk>'), "not well formed"],
    ["an attribute that is never closed", report(suite(A, true) + suite(B, false), 2, 1).replace('<failure type="AssertionError">', '<failure type="AssertionError>'), "not well formed"],
    ["text after the last tag was cut", report(suite(A, true) + suite(B, false) + "<testcase name=", 2, 1), "not well formed"],
    ["a suite that counts a failure it does not show", report(suite(A, true) + suite(B, false).replace('failures="0"', 'failures="1"'), 2, 1), "a suite lists"],
    ["a suite that shows a failure it does not count", report(suite(A, true).replace('failures="1"', 'failures="0"') + suite(B, false), 2, 1), "a suite lists"],
    ["a count that is not a number", report(suite(A, true) + suite(B, false), 2, 1).replace('tests="2"', 'tests="?"'), "no valid tests count"],
  ])("refuses %s", (_name, xml, reason) => {
    expect(() => failingFiles(xml, [A, B])).toThrow(reason);
  });
});

/** Runs the pinned Bun with the runner's reporter flags and returns what the parser says. */
function runBatch(files: Record<string, string>): { status: number | null; failing: string[] | string } {
  const directory = mkdtempSync(join(tmpdir(), "ocx-batch-failures-"));
  try {
    mkdirSync(join(directory, "tests"));
    const paths = Object.keys(files).map(name => `tests/${name}.test.ts`);
    for (const [name, source] of Object.entries(files)) writeFileSync(join(directory, "tests", `${name}.test.ts`), source);
    const outfile = join(directory, "report.xml");
    const env = { PATH: process.env.PATH ?? "", HOME: directory, TMPDIR: directory, TEMP: directory, SystemRoot: process.env.SystemRoot ?? "" };
    const run = Bun.spawnSync(
      [process.execPath, "test", "--isolate", "--reporter=junit", `--reporter-outfile=${outfile}`, ...paths],
      { cwd: directory, env, stdout: "pipe", stderr: "pipe" },
    );
    const parsed = Bun.spawnSync(
      [process.execPath, repoPath("scripts", "ci", "batch-failures.ts"), outfile, ...paths],
      { cwd: directory, env, stdout: "pipe", stderr: "pipe" },
    );
    if (parsed.exitCode !== 0) {
      expect(parsed.exitCode).toBe(INCOMPLETE_REPORT_EXIT);
      return { status: run.exitCode, failing: "incomplete" };
    }
    return { status: run.exitCode, failing: parsed.stdout.toString().trim().split("\n") };
  } finally {
    removeTreeWithRetry(directory);
  }
}

describe("the report of the pinned Bun", () => {
  const passing = 'import { expect, test } from "bun:test"; test("ok", () => { expect(1).toBe(1); });';

  test("names each file that fails, whatever the kind of failure", () => {
    const result = runBatch({
      ok: passing,
      assertion: 'import { expect, test } from "bun:test"; test("bad <&> name", () => { expect("</testcase>").toBe("x"); });',
      missing: 'import { gone } from "./gone"; import { test } from "bun:test"; test("never", () => { gone(); });',
      load: 'throw new Error("at load");',
      late: 'import { test } from "bun:test"; test("first", () => { setTimeout(() => { throw new Error("late"); }, 5); }); test("second", async () => { await Bun.sleep(50); });',
      hook: 'import { afterAll, test } from "bun:test"; test("fine", () => {}); afterAll(() => { throw new Error("hook"); });',
      slow: 'import { test } from "bun:test"; test("slow", async () => { await Bun.sleep(5_000); }, 50);',
      zlast: passing,
    });
    expect(result.status).toBe(1);
    expect(result.failing).toEqual(["assertion", "missing", "load", "late", "hook", "slow"].map(name => `tests/${name}.test.ts`));
  }, SPAWN_BUDGET_MS);

  test("a file that ends the process leaves no usable report", () => {
    const result = runBatch({ ok: passing, exits: 'import { test } from "bun:test"; test("exit", () => { process.exit(1); });' });
    expect(result).toEqual({ status: 1, failing: "incomplete" });
  }, SPAWN_BUDGET_MS);
});

test("the shard runner asks Bun for the report it parses", () => {
  const runner = readFileSync(repoPath("scripts", "ci", "run-bun-test-batches.sh"), "utf8");
  expect(runner.match(/--reporter=junit "--reporter-outfile=\$report_path"/g)).toHaveLength(2);
  expect(runner).toContain('"$batch_script_dir/batch-failures.ts" "$report" "$@"');
});
