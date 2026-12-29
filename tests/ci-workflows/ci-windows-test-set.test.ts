/**
 * The tests that block a release on Windows (scripts/ci/windows-test-set.ts), and the workflow that
 * runs the complete suite beside them.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isWindowsSensitive, WINDOWS_DIRECTORIES } from "../../scripts/ci/windows-test-set";
import { fixtureGitEnv } from "../helpers/git-fixture";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

const SCRIPT = repoPath("scripts", "ci", "windows-test-set.ts");
const plain = 'import { test } from "bun:test"; test("x", () => {});';
/** Whether a condition starts by selecting Windows. It does not use the rules, so it notices one that stopped matching. */
const selectsWindows = (source: string): boolean =>
  /\.(?:(?:runIf|if)\(\s*process\.platform\s*===?\s*["']win32["']|skipIf\(\s*process\.platform\s*!==?\s*["']win32["'])/.test(source);
const allTests = (): string[] => readdirSync(repoPath("tests"), { recursive: true, encoding: "utf8" })
  .map(path => "tests/" + path.replaceAll("\\", "/")).filter(path => /\.test\.tsx?$/.test(path));

describe("the rules", () => {
  test("a listed directory or a core name is enough", () => {
    // Written out, because a loop over the exported list cannot notice a folder that left it.
    expect([...WINDOWS_DIRECTORIES].sort()).toEqual(["clients", "config", "e2e-style", "service", "tray", "update", "windows"]);
    for (const directory of WINDOWS_DIRECTORIES) expect(isWindowsSensitive("tests/" + directory + "/a.test.ts", plain)).toBe(true);
    for (const name of ["server-kiro-e2e", "messages-endpoint", "gemini-inbound-x", "proxy-startup", "shutdown-drain", "a-restart", "home-lifecycle"]) {
      expect(name + ":" + isWindowsSensitive("tests/server/" + name + ".test.ts", plain)).toBe(name + ":true");
    }
    expect(isWindowsSensitive("tests/server/plain.test.ts", plain)).toBe(false);
    // A directory name inside another path does not count, and neither does a helper.
    expect(isWindowsSensitive("tests/server/windows/plain.test.ts", plain)).toBe(false);
    expect(isWindowsSensitive("tests/windows/helper.ts", 'const a = "win32";')).toBe(false);
  });

  test.each([
    'if (process.platform === "win32") run();', 'spawn("icacls", []);', 'spawn("powershell.exe");', 'run("schtasks");',
    'spawn("pwsh");', 'spawn("taskkill", []);', 'spawn("cmd.exe");', 'import "../../src/lib/windows-secret-acl";', 'await waitForAclHardening();',
    'process.env.LOCALAPPDATA;', 'setAsyncIcaclsRunnerForTests(null);', 'await settleQuotaPersistenceForTests();',
    'await removeTreeAfterBackgroundWork(home);', 'realpathSync.native(home);',
  ])("%s belongs to the set", source => {
    expect(isWindowsSensitive("tests/server/plain.test.ts", source)).toBe(true);
  });

  test("every file that kills a login refresh belongs to the set, although their Windows code is in a helper", () => {
    const files = allTests().filter(path => path.startsWith("tests/oauth/credential-protocol-kill"));
    expect(files.length).toBeGreaterThan(0);
    for (const path of files) expect(path + ":" + isWindowsSensitive(path, readFileSync(repoPath(path), "utf8"))).toBe(path + ":true");
  });

  test("a comment or the condition of a skip is not a reason, but another rule still is", () => {
    const skipped = 'test.skipIf(process.platform === "win32")("x", () => {});';
    const nested = 'describe.skipIf(process.platform === "win32" || !Bun.which("jq"))("x", () => {});';
    for (const source of ["// win32 and icacls\n" + plain, "/* realpath */ " + plain, skipped, nested]) {
      expect(isWindowsSensitive("tests/server/plain.test.ts", source)).toBe(false);
    }
    const runsElsewhere = 'test.runIf(process.platform !== "win32")("x", () => {});';
    expect(isWindowsSensitive("tests/server/plain.test.ts", runsElsewhere)).toBe(false);
    // The opposite conditions select Windows, so nothing but this lane would run the test.
    for (const source of ['test.runIf(process.platform === "win32")("x", () => {});',
      'describe.skipIf(process.platform !== "win32")("x", () => {});', "test.skipIf(process.platform != 'win32')('x', () => {});"]) {
      expect(isWindowsSensitive("tests/server/plain.test.ts", source)).toBe(true);
    }
    expect(isWindowsSensitive("tests/server/plain.test.ts", skipped + "\nrealpathSync(home);")).toBe(true);
    expect(isWindowsSensitive("tests/config/plain.test.ts", skipped)).toBe(true);
  });
});

describe("the set of this repository", () => {
  const sources = new Map(allTests().map(path => [path, readFileSync(repoPath(path), "utf8")]));
  const set = new Set([...sources].filter(([path, source]) => isWindowsSensitive(path, source)).map(([path]) => path));

  // There is no floor for the number of files, because merging test files lowers it without losing a test.
  test("keeps the tests that found real Windows failures", () => {
    for (const path of [
      "tests/codex-integration/codex-catalog-restore.test.ts", "tests/codex-integration/main-account-hard-lock-auth.test.ts",
      "tests/codex-integration/codex-quota-persistence.test.ts", "tests/claude-integration/claude-messages-endpoint.test.ts",
    ]) expect(path + ":" + set.has(path)).toBe(path + ":true");
  }, SPAWN_BUDGET_MS);

  test("keeps every test that selects Windows, and tests from every listed folder", () => {
    // Nothing else would run these.
    for (const source of ['test.if(process.platform === "win32")', "describe.runIf(process.platform == 'win32' && ready)", 'test.skipIf( process.platform!=="win32")']) {
      expect(source + ":" + selectsWindows(source)).toBe(source + ":true");
    }
    for (const source of ['test.if(process.platform !== "win32")', 'test.skipIf(process.platform === "win32")', 'if (process.platform === "win32") run();']) {
      expect(source + ":" + selectsWindows(source)).toBe(source + ":false");
    }
    const selected = [...sources].filter(([, source]) => selectsWindows(source)).map(([path]) => path);
    expect(selected).not.toEqual([]);
    expect(selected.filter(path => !set.has(path))).toEqual([]);
    // The tray tests are in tests/windows, so that folder may be empty.
    const empty = WINDOWS_DIRECTORIES.filter(directory => ![...set].some(path => path.startsWith("tests/" + directory + "/")));
    expect(empty.filter(directory => directory !== "tray")).toEqual([]);
  }, SPAWN_BUDGET_MS);

  test("the command prints the same set and refuses to print an empty one", () => {
    const run = (input: string) => spawnSync(process.execPath, [SCRIPT], { cwd: repoPath(), encoding: "utf8", input });
    const result = run(allTests().join("\n"));
    expect(result.status, result.stderr).toBe(0);
    expect(new Set(result.stdout.trim().split("\n"))).toEqual(set);
    expect(run("tests/test-layout.test.ts\n").status).not.toBe(0);
    expect(run("").status).not.toBe(0);
  }, SPAWN_BUDGET_MS);
});

test("--left names a test that lost its marker, was deleted or was renamed out of the set", () => {
  const directory = mkdtempSync(join(tmpdir(), "ocx-windows-set-"));
  try {
    const git = (...args: string[]): void => {
      const result = spawnSync("git", args, { cwd: directory, encoding: "utf8", env: fixtureGitEnv() });
      expect(result.status, result.stderr).toBe(0);
    };
    const write = (path: string, text: string): void => {
      mkdirSync(dirname(join(directory, path)), { recursive: true });
      writeFileSync(join(directory, path), text);
    };
    const commit = (): void => {
      git("add", "-A");
      git("-c", "user.name=CI Fixture", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false",
        "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", "fixture");
    };
    git("init", "--quiet");
    const marked = 'const platform = "win32";\n';
    for (const name of ["loses", "deleted", "renamed", "keeps"]) write("tests/server/" + name + ".test.ts", marked + "// " + name + "\n");
    write("tests/server/never.test.ts", "const a = 1;\n");
    commit();
    write("tests/server/loses.test.ts", "const platform = 1;\n");
    write("tests/server/keeps.test.ts", marked + "const more = 1;\n");
    write("tests/server/never.test.ts", "const a = 2;\n");
    git("rm", "--quiet", "tests/server/deleted.test.ts");
    git("mv", "tests/server/renamed.test.ts", "tests/server/other.test.ts");
    commit();
    const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: directory, encoding: "utf8", env: fixtureGitEnv() });
    const result = run("--left", "HEAD^1");
    expect(result.status, result.stderr).toBe(0);
    const named = [...result.stdout.matchAll(/^::warning [^:]*::(\S+)/gm)].map(match => match[1]);
    expect(named).toEqual(["tests/server/deleted.test.ts", "tests/server/loses.test.ts", "tests/server/renamed.test.ts"]);
    expect(run("--left", "no-such-commit").status).not.toBe(0);
    expect(run("--left").status).toBe(64);
  } finally {
    removeTreeWithRetry(directory);
  }
}, SPAWN_BUDGET_MS);

type Step = { name?: string; if?: string; run?: string; uses?: string; env?: Record<string, string> };
type Job = { name: string; "runs-on": string; "timeout-minutes": number; permissions?: unknown; needs?: string; strategy?: { matrix: { shard: number[] } }; steps: Step[] };
const load = (file: string) => Bun.YAML.parse(readFileSync(repoPath(".github", "workflows", file), "utf8")) as {
  name: string; "run-name": string; on: Record<string, unknown>; permissions: unknown; concurrency: { group: string }; jobs: Record<string, Job>;
};

describe("windows-full.yml", () => {
  const full = load("windows-full.yml");
  const job = full.jobs["windows-full"]!;

  test("runs every test, by hand only, on hosted runners without extra permissions", () => {
    expect(Object.keys(full.on)).toEqual(["workflow_dispatch"]);
    expect(full.permissions).toEqual({ contents: "read" });
    expect(full.concurrency.group).toContain("github.run_id");
    expect(job["runs-on"]).toBe("windows-latest");
    expect(job.permissions).toBeUndefined();
    expect(job.needs).toBe("validate-source");
    const step = job.steps.find(candidate => candidate.run?.includes("run-bun-test-batches.sh"))!;
    const shards = job.strategy!.matrix.shard;
    expect(shards).toEqual(shards.map((_, index) => index + 1));
    expect(step.env?.TEST_SHARD).toBe("$" + "{{ matrix.shard }}/" + shards.length);
    expect(step.env?.BUN_TEST_FILE_SCOPE).toBe("all");
    expect(job["timeout-minutes"] * 60 - Number(step.env?.BUN_TEST_SHARD_LIMIT_SECONDS)).toBeGreaterThanOrEqual(180);
    expect(readFileSync(repoPath(".github", "workflows", "windows-full.yml"), "utf8")).not.toContain("secrets.");
  });

  test("cannot be taken for release evidence", () => {
    const ci = load("ci.yml");
    expect(full.name).not.toBe(ci.name);
    expect(full["run-name"]).not.toContain("ocx-ci-v1");
    const { CI_JOBS } = require(repoPath(".github", "scripts", "release-evidence.cjs")) as { CI_JOBS: string[] };
    for (const shard of job.strategy!.matrix.shard) {
      expect(CI_JOBS).not.toContain(job.name.replace("$" + "{{ matrix.shard }}", String(shard)));
    }
  });
});

describe("windows-files.yml", () => {
  const RUNNER = repoPath("scripts", "ci", "run-named-tests.sh");
  const workflow = load("windows-files.yml");
  const job = workflow.jobs["windows-files"]!;

  test("runs by hand only, on a hosted runner, without extra permissions, and passes its input as data", () => {
    expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(workflow.concurrency.group).toContain("github.run_id");
    expect(job["runs-on"]).toBe("windows-latest");
    expect(job.permissions).toBeUndefined();
    const text = readFileSync(repoPath(".github", "workflows", "windows-files.yml"), "utf8");
    expect(text).not.toContain("secrets.");
    // An input inside a script would be run as code.
    for (const step of job.steps) expect(step.run ?? "").not.toContain("$" + "{{");
    expect(job.steps.at(-1)!.env?.NAMED_TEST_FILES).toBe("$" + "{{ inputs.files }}");
    expect(workflow["run-name"]).not.toContain("ocx-ci-v1");
    const { CI_JOBS } = require(repoPath(".github", "scripts", "release-evidence.cjs")) as { CI_JOBS: string[] };
    expect(CI_JOBS).not.toContain(job.name);
  });

  test.skipIf(process.platform === "win32")("accepts only test files of this commit and reports each failed round", () => {
    const directory = mkdtempSync(join(tmpdir(), "ocx-named-tests-"));
    try {
      mkdirSync(join(directory, "tests", "area"), { recursive: true });
      mkdirSync(join(directory, "gui", "tests"), { recursive: true });
      writeFileSync(join(directory, "gui", "tests", "panel.test.tsx"), "");
      for (const name of ["good", "bad"]) writeFileSync(join(directory, "tests", "area", name + ".test.ts"), "");
      const fake = join(directory, "fake-bun.sh");
      writeFileSync(fake, '#!/usr/bin/env bash\necho "$(basename "$PWD"): $*" >> "$CALLS"\n[[ "$*" != *bad.test.ts ]]\n', { mode: 0o755 });
      const run = (files: string, rounds = "1") => {
        writeFileSync(join(directory, "calls.txt"), "");
        const result = spawnSync("bash", [RUNNER], { cwd: directory, encoding: "utf8", env: {
          PATH: process.env.PATH, BUN_TEST_BIN: fake, NAMED_TEST_FILES: files, NAMED_TEST_ROUNDS: rounds, CALLS: join(directory, "calls.txt"), GITHUB_STEP_SUMMARY: join(directory, "summary.md"),
        } });
        return { status: result.status, output: result.stdout, calls: readFileSync(join(directory, "calls.txt"), "utf8").split("\n").filter(Boolean) };
      };
      const good = run("tests/area/good.test.ts", "3");
      expect(good.status).toBe(0);
      expect(good.calls).toEqual(Array(3).fill(basename(directory) + ": test --isolate --timeout 60000 ./tests/area/good.test.ts"));
      // Dashboard tests run in gui/, and the next file runs in the root again.
      expect(run("gui/tests/panel.test.tsx tests/area/good.test.ts").calls).toEqual([
        "gui: test --isolate --timeout 60000 ./tests/panel.test.tsx",
        basename(directory) + ": test --isolate --timeout 60000 ./tests/area/good.test.ts",
      ]);

      // A failure does not stop the files after it.
      const mixed = run("tests/area/bad.test.ts\n tests/area/good.test.ts");
      expect(mixed.status).toBe(1);
      expect(mixed.calls).toHaveLength(2);
      expect(mixed.output).toContain("::error::tests/area/bad.test.ts, round 1: exit 1");

      for (const refused of ["", "--help", "tests/*.test.ts", "/etc/a.test.ts", "tests/../a.test.ts", "tests/a.ts", "tests/area/good.test.ts;id", "$(id).test.ts"]) {
        expect({ refused, status: run(refused).status, calls: run(refused).calls }).toEqual({ refused, status: 64, calls: [] });
      }
      expect(run("tests/area/good.test.ts", "10").status).toBe(64);
      expect(run(Array(21).fill("tests/area/good.test.ts").join(" ")).status).toBe(64);
      expect(run("tests/area/missing.test.ts").status).toBe(66);
    } finally {
      removeTreeWithRetry(directory);
    }
  }, SPAWN_BUDGET_MS);
});

test("gates reports what leaves the set in the fast and in the full lane", () => {
  const step = load("ci.yml").jobs.gates!.steps.find(candidate => candidate.run?.includes("windows-test-set.ts"));
  expect(step?.run).toBe("bun scripts/ci/windows-test-set.ts --left 'HEAD^1'");
  expect(step?.if).toBe("github.event_name == 'pull_request'");
});
