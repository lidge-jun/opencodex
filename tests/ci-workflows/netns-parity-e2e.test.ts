/**
 * The parity suites that need a network namespace skip on the self-hosted pool. scripts/ci/netns-parity-e2e.ts
 * runs them on a hosted machine, where neither a missing namespace nor a skipped case may pass.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { checkReport, discoverSuites, REPORT_DIRECTORY, REQUIRED_SUITES, REQUIRE_NETNS } from "../../scripts/ci/netns-parity-e2e";
import { NETNS_CRATE, selectsNetnsParity } from "../../scripts/ci/rust-crates";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "ocx-netns-parity-test-")); });
afterEach(() => removeTreeWithRetry(directory));

const write = (path: string, text: string): string => {
  mkdirSync(dirname(join(directory, path)), { recursive: true });
  writeFileSync(join(directory, path), text);
  return join(directory, path);
};
/** The environment of the caller without what the hosted job sets, because this file may run there too. */
const environment = (extra: Record<string, string>): Record<string, string | undefined> =>
  ({ ...process.env, [REQUIRE_NETNS]: undefined, [REPORT_DIRECTORY]: undefined, OCX_E2E_NETWORK_NAMESPACE: undefined, GITHUB_STEP_SUMMARY: undefined, CI: undefined, ...extra });

describe.skipIf(process.platform !== "linux")("a suite on a machine that refuses network namespaces", () => {
  /** Runs a real suite with an unshare that answers like the one on the self-hosted pool. */
  function suite(path: string, extra: Record<string, string>, ...args: string[]) {
    chmodSync(write("bin/unshare", "#!/bin/sh\necho 'unshare: write failed /proc/self/uid_map: Operation not permitted' >&2\nexit 1\n"), 0o755);
    const result = Bun.spawnSync([process.execPath, "test", "./" + path, ...args], {
      cwd: repoPath(), env: environment({ PATH: join(directory, "bin") + delimiter + process.env.PATH, ...extra }), stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
  }

  test.each([...REQUIRED_SUITES])("%s fails when a namespace is required", path => {
    const { code, output } = suite(path, { [REQUIRE_NETNS]: "1" });
    expect(code, output).not.toBe(0);
    expect(output).toContain("OCX_REQUIRE_NETNS=1, but a network namespace is not available: unshare: write failed /proc/self/uid_map: Operation not permitted");
    expect(output).not.toContain("(pass)");
  }, 60_000);

  // The pattern leaves out the cases that run without a namespace, which take a minute in the runner suite.
  test.each([
    ["parity-harness-home-swap", "published home", 13],
    ["parity-harness-runner", "an engine in the namespace serves loopback|port 10100 is not used|took over a PID", 7],
    ["parity-harness-sim", "a late request to a diagnostic upstream|not erased by another reset", 2],
  ] as const)("%s skips cleanly when none is required", (name, cases, least) => {
    const { code, output } = suite("tests/e2e-style/" + name + ".test.ts", {}, "--test-name-pattern", cases);
    expect(code, output).toBe(0);
    expect(output.match(/^\(skip\)/gm)?.length ?? 0, output).toBeGreaterThanOrEqual(least);
    expect(output).not.toMatch(/^\((?:pass|fail)\)/m);
  }, 60_000);
});

describe("the script", () => {
  const PASSING = 'import { test } from "bun:test";\n// needs unshare\ntest("a", () => {});\n';
  beforeEach(() => {
    mkdirSync(join(directory, "scripts", "ci"), { recursive: true });
    copyFileSync(repoPath("scripts", "ci", "netns-parity-e2e.ts"), join(directory, "scripts", "ci", "netns-parity-e2e.ts"));
    for (const path of REQUIRED_SUITES) write(path, PASSING);
  });
  /** Runs the script on synthetic suites. Every other suite passes, so only the given one can decide. */
  function script(source: string, ...args: string[]) {
    write("tests/e2e-style/parity-pool-d12.test.ts", source);
    const summary = join(directory, "summary.md");
    const result = Bun.spawnSync([process.execPath, join(directory, "scripts", "ci", "netns-parity-e2e.ts"), ...args], {
      cwd: directory, env: environment({ GITHUB_STEP_SUMMARY: summary }), stdout: "pipe", stderr: "pipe",
    });
    return { code: result.exitCode, output: result.stdout.toString(), summary: existsSync(summary) ? readFileSync(summary, "utf8") : "" };
  }
  const row = (executed: number, skipped: number, result: string) => "| tests/e2e-style/parity-pool-d12.test.ts | " + [executed, skipped, result].join(" | ") + " |\n";

  test("passes when every case of every suite ran, also those of a suite added later", () => {
    const { code, output, summary } = script('import { expect, test } from "bun:test"; // unshare\ntest("a", () => expect(process.env.OCX_REQUIRE_NETNS).toBe("1"));\ntest("b", () => {});\n');
    expect(code, output).toBe(0);
    expect(summary).toContain("### Network namespace parity: passed\n");
    for (const path of REQUIRED_SUITES) expect(summary).toContain("| " + path + " | 1 | 0 | PASS |\n");
    expect(summary).toContain(row(2, 0, "PASS"));
  }, 60_000);

  // Each entry is one source, and the row that the summary has to show for it.
  test.each([
    // In two parts, because the pull request hygiene check would take this fixture for a skipped test of this file.
    ["one skipped case beside a passing one", 'test("a", () => {}); test' + '.skip("b", () => {});', row(1, 1, "1 skipped")],
    // Even a suite without the shared gate must report an executed case.
    ["a suite that skips itself", 'describe.skipIf(true)("d", () => { test("a", () => {}); test("b", () => {}); });', row(0, 2, "no case ran, 2 skipped")],
    ["a case that is still to be written", 'test("a", () => {}); test.todo("b");', row(1, 1, "1 skipped")],
    // Bun leaves the other cases out of the report, so only its refusal shows that one is missing.
    ["a case that hides the others", 'test.only.each([1])("a %s", () => {}); test("b", () => { throw new Error("no"); });', "bun test ended with 1"],
    ["a failing case", 'test("a", () => { throw new Error("no"); });', row(1, 0, "1 failed, bun test ended with 1")],
    ["a clean exit before any case", "process.exit(0);", row(0, 0, "the test report is missing or incomplete")],
  ])("fails for %s", (_name, body, expected) => {
    const { code, output, summary } = script('import { describe, test } from "bun:test"; // unshare\n' + body + "\n");
    expect(code, output).toBe(1);
    expect(summary).toContain("### Network namespace parity: failed\n");
    expect(summary).toContain(expected);
    // The other suites still ran.
    for (const path of REQUIRED_SUITES) expect(summary).toContain("| " + path + " | 1 | 0 | PASS |\n");
    expect(output.match(/^::error::/gm)).toHaveLength(1);
  }, 60_000);

  test("fails for a suite without a case and for one that throws while it loads", () => {
    for (const body of ["", 'throw new Error("no namespace");']) {
      const { code, output, summary } = script("// unshare\n" + body + "\n");
      expect(code, output).toBe(1);
      expect(summary).toMatch(/parity-pool-d12\.test\.ts \| 0 \| 0 \| (?!PASS)/);
    }
  }, 60_000);

  test("counts the cases that a suite ran in a child process", () => {
    const child = (skipped: number) => '<testsuites name=\\"bun test\\" tests=\\"2\\" failures=\\"0\\" skipped=\\"' + skipped + '\\"><testcase name=\\"a\\" /><testcase name=\\"b\\">' + (skipped ? "<skipped />" : "") + "</testcase></testsuites>";
    const source = (skipped: number) => 'import { test } from "bun:test"; // unshare\ntest("a", () => { require("node:fs").writeFileSync(process.env.OCX_NETNS_REPORT_DIR + "/child.xml", "' + child(skipped) + '"); });\n';
    expect(script(source(0))).toMatchObject({ code: 0, summary: expect.stringContaining(row(3, 0, "PASS")) });
    expect(script(source(1))).toMatchObject({ code: 1, summary: expect.stringContaining(row(2, 1, "1 skipped")) });
  }, 60_000);

  test("fails before it runs anything when a required suite is gone, and takes no arguments", () => {
    expect(script(PASSING, "--allow-skips")).toMatchObject({ code: 2, summary: "" });
    write(REQUIRED_SUITES[0]!, 'import { test } from "bun:test";\ntest("a", () => {});\n');
    const { code, summary } = script(PASSING);
    expect([code, summary]).toEqual([1, ""]);
    expect(() => discoverSuites(directory)).toThrow("no network namespace suite at " + REQUIRED_SUITES[0]);
  }, 60_000);
});

test("a report that contradicts itself or ends early is a problem", () => {
  const report = (counts: string, cases: string) => "<testsuites " + counts + ">" + cases + "</testsuites>\n";
  const one = '<testcase name="a" />';
  expect(checkReport(report('tests="1" failures="0" skipped="0"', one))).toEqual({ executed: 1, skipped: 0, problems: [] });
  expect(checkReport(report('tests="2" failures="0" skipped="0"', one)).problems).toEqual(["the test report states 2 tests and lists 1"]);
  expect(checkReport(report('tests="1" failures="0" skipped="1"', one)).problems).toEqual(["the test report states 1 skipped and lists 0"]);
  expect(checkReport(report('tests="1" failures="0"', one)).problems).toEqual(["the test report states no skipped and lists 0"]);
  expect(checkReport(report('tests="0" failures="0" skipped="0"', "")).problems).toEqual(["no case ran"]);
  const whole = report('tests="1" failures="0" skipped="0"', one);
  for (const xml of [null, "", one, whole.slice(0, -5)]) expect(checkReport(xml).problems).toEqual(["the test report is missing or incomplete"]);
});

test("the repository's suites are found, and a change of anything they import starts them", () => {
  const suites = discoverSuites(repoPath());
  expect(suites).toEqual(expect.arrayContaining([...REQUIRED_SUITES, "tests/e2e-style/parity-pool-d12.test.ts"]));
  for (const name of ["parity-acp-cli", "parity-link-child"]) expect(REQUIRED_SUITES).toContain("tests/e2e-style/" + name + ".test.ts");
  // A static import that leaves the repository's own files is a package, which the lockfile covers.
  const transpiler = new Bun.Transpiler({ loader: "tsx" });
  const seen = new Set<string>();
  const queue = [...suites, "tests/preload.ts", "scripts/ci/netns-parity-e2e.ts"];
  for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
    if (seen.has(path)) continue;
    seen.add(path);
    if (!/\.tsx?$/.test(path) || path.startsWith("src/")) continue;
    for (const { path: name } of transpiler.scanImports(readFileSync(repoPath(path), "utf8").replace(/^#!.*/, ""))) {
      if (name.startsWith(".")) queue.push(relative(repoPath(), Bun.resolveSync(name, dirname(repoPath(path)))).replaceAll("\\", "/"));
    }
  }
  expect(seen).toContain("scripts/ci/native-parity.ts");
  const child = { dir: NETNS_CRATE, unit: NETNS_CRATE, dependencies: [] };
  expect([...seen].filter(path => !selectsNetnsParity([child], [path]))).toEqual([]);
});
