/**
 * The tests that block a release on Windows (scripts/ci/windows-test-set.ts), and the workflow that
 * runs the complete suite beside them.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isWindowsSensitive, WINDOWS_DIRECTORIES } from "../../scripts/ci/windows-test-set";
import { fixtureGitEnv } from "../helpers/git-fixture";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

const SCRIPT = repoPath("scripts", "ci", "windows-test-set.ts");
const plain = 'import { test } from "bun:test"; test("x", () => {});';
const allTests = (): string[] => readdirSync(repoPath("tests"), { recursive: true, encoding: "utf8" })
  .map(path => "tests/" + path.replaceAll("\\", "/")).filter(path => /\.test\.tsx?$/.test(path));

describe("the rules", () => {
  test("a listed directory or a core name is enough", () => {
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
    'process.env.LOCALAPPDATA;', 'setAsyncIcaclsRunnerForTests(null);', 'await settleQuotaPersistenceForTests();',
    'await removeTreeAfterBackgroundWork(home);', 'realpathSync.native(home);',
  ])("%s belongs to the set", source => {
    expect(isWindowsSensitive("tests/server/plain.test.ts", source)).toBe(true);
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
  const set = new Set(allTests().filter(path => isWindowsSensitive(path, readFileSync(repoPath(path), "utf8"))));

  test("keeps its size and the tests that found real Windows failures", () => {
    // 1,197 of 3,726 files on 2026-12-22. A large drop means that a rule stopped matching.
    expect(set.size).toBeGreaterThan(1_100);
    for (const path of [
      "tests/codex-integration/codex-catalog-restore.test.ts", "tests/codex-integration/main-account-hard-lock-auth.test.ts",
      "tests/codex-integration/codex-quota-persistence.test.ts", "tests/claude-integration/claude-messages-endpoint.test.ts",
    ]) expect(path + ":" + set.has(path)).toBe(path + ":true");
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

test("gates reports what leaves the set in the fast and in the full lane", () => {
  const step = load("ci.yml").jobs.gates!.steps.find(candidate => candidate.run?.includes("windows-test-set.ts"));
  expect(step?.run).toBe("bun scripts/ci/windows-test-set.ts --left 'HEAD^1'");
  expect(step?.if).toBe("github.event_name == 'pull_request'");
});
