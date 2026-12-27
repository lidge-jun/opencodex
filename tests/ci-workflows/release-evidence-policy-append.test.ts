/** The command that appends an approved entry to the release evidence policy. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fixtureGitEnv } from "../helpers/git-fixture";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

const POLICY = ".github/scripts/release-evidence-policy.json";
const CI = ".github/workflows/ci.yml";
const SERVICE = ".github/workflows/service-lifecycle.yml";
type Entry = { kind: string; files: Record<string, string>; [field: string]: unknown };

let directory: string;
const write = (path: string, text: string): void => {
  mkdirSync(dirname(join(directory, path)), { recursive: true });
  writeFileSync(join(directory, path), text);
};
const git = (...args: string[]): string => {
  const result = spawnSync("git", args, { cwd: directory, encoding: "utf8", env: fixtureGitEnv() });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
};
const blob = (path: string): string => git("hash-object", "--no-filters", path);
const text = (): string => readFileSync(join(directory, POLICY), "utf8");
const append = (...args: string[]) =>
  spawnSync("node", [join(directory, ".github/scripts/append-release-evidence-policy.cjs"), ...args], { cwd: directory, encoding: "utf8", env: fixtureGitEnv() });
const refuses = (reason: string, ...args: string[]): void => {
  const before = text();
  const result = append(...args);
  expect({ args, status: result.status, stderr: result.stderr }).toEqual({ args, status: 1, stderr: expect.stringContaining(reason) });
  expect(text()).toBe(before);
};

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ocx-policy-append-"));
  for (const name of ["release-evidence.cjs", "append-release-evidence-policy.cjs"]) {
    mkdirSync(join(directory, ".github/scripts"), { recursive: true });
    cpSync(repoPath(".github", "scripts", name), join(directory, ".github/scripts", name));
  }
  write(CI, "jobs: one\n");
  write(SERVICE, "jobs: service\n");
  write("scripts/ci/helper.sh", "echo one\n");
  git("init", "--quiet");
  git("add", "-A");
  // An entry from before the shape fields, as the real history has them.
  const entries: Entry[] = [
    { kind: "ci", version: 1, windowsShards: 8, files: { [CI]: blob(CI), "scripts/ci/helper.sh": blob("scripts/ci/helper.sh") } },
    { kind: "service", version: 1, files: { [SERVICE]: blob(SERVICE) } },
  ];
  write(POLICY, "[\n" + entries.map(entry => JSON.stringify(entry)).join(",\n") + "\n]\n");
});
afterEach(() => removeTreeWithRetry(directory));

describe("append-release-evidence-policy", () => {
  test("adds one line with the whole shape and the current blob IDs, and prints what changed", () => {
    const old = blob(CI);
    const before = text();
    write(CI, "jobs: two\n");
    const result = append("ci");
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(CI + ": " + old + " -> " + blob(CI));
    expect(result.stdout).toContain("Required job shape: linuxShards 5, macosShards 4, windowsShards 8, jobSet 1");
    expect(result.stdout).toContain("WARNING: ci.yml changed and the job shape did not");
    expect(text().startsWith(before.slice(0, -"\n]\n".length) + ",\n")).toBe(true);
    expect(text().split("\n")).toHaveLength(before.split("\n").length + 1);
    expect(JSON.parse(text()).at(-1)).toEqual({
      kind: "ci", version: 1, linuxShards: 5, macosShards: 4, windowsShards: 8, jobSet: 1,
      files: { [CI]: blob(CI), "scripts/ci/helper.sh": blob("scripts/ci/helper.sh") },
    });
  }, SPAWN_BUDGET_MS);

  test("takes another shape, a new pin and the loss of a deleted file, and keeps a shape it is not told to change", () => {
    write(CI, "jobs: two\n");
    write("scripts/ci/new.sh", "echo new\n");
    rmSync(join(directory, "scripts/ci/helper.sh"));
    git("add", "-A");
    const result = append("ci", "linuxShards=4", "macosShards=3", "jobSet=2", "+scripts/ci/new.sh", "-scripts/ci/helper.sh");
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("linuxShards: 5 -> 4. WARNING: a run now needs fewer jobs");
    expect(result.stdout).toContain("jobSet: 1 -> 2\n");
    expect(result.stdout).not.toContain("the job shape did not");
    expect(result.stdout).toContain("scripts/ci/new.sh: not pinned -> ");
    expect(result.stdout).toMatch(/scripts\/ci\/helper\.sh: [0-9a-f]{40} -> dropped\. WARNING/);
    const shape = { linuxShards: 4, macosShards: 3, windowsShards: 8, jobSet: 2 };
    expect(JSON.parse(text()).at(-1)).toEqual({ kind: "ci", version: 1, ...shape, files: { [CI]: blob(CI), "scripts/ci/new.sh": blob("scripts/ci/new.sh") } });
    write(CI, "jobs: three\n");
    expect(append("ci").status).toBe(0);
    expect(JSON.parse(text()).at(-1)).toMatchObject(shape);
  }, SPAWN_BUDGET_MS);

  test("a service entry has no job shape", () => {
    write(SERVICE, "jobs: service two\n");
    refuses("invalid argument", "service", "linuxShards=4");
    expect(append("service").status).toBe(0);
    expect(JSON.parse(text()).at(-1)).toEqual({ kind: "service", version: 1, files: { [SERVICE]: blob(SERVICE) } });
  }, SPAWN_BUDGET_MS);

  test("refuses what would be wrong or never used, and leaves the file alone", () => {
    refuses("expected ci or service");
    refuses("expected ci or service", "other");
    // The shape fields alone do not make a new entry: the earlier one would still answer for this commit.
    refuses("nothing changed", "ci");
    refuses("hides it", "ci", "linuxShards=4");
    write(CI, "jobs: two\n");
    for (const argument of ["linuxShards=4.0", "linuxShards=0x4", "linuxShards=1e1", "linuxShards=04", "linuxShards=0", "linuxShards=", "linuxShards", "toString=4", "files=4", "--help", "+", "-"]) refuses("invalid argument", "ci", argument);
    refuses("invalid ci policy linuxShards", "ci", "linuxShards=65");
    refuses("invalid ci policy jobSet", "ci", "jobSet=99");
    write("scripts/ci/untracked.sh", "");
    refuses("not a tracked regular file", "ci", "+scripts/ci/untracked.sh");
    refuses("not a tracked regular file", "ci", "+scripts/ci");
    refuses("not a tracked regular file", "ci", "+scripts/ci/*.sh");
    refuses("already pinned", "ci", "+scripts/ci/helper.sh");
    refuses("still exists", "ci", "-scripts/ci/helper.sh");
    refuses("not pinned", "ci", "-scripts/ci/absent.sh");
    write(POLICY, JSON.stringify(JSON.parse(text()), null, 2) + "\n");
    refuses("one-line-per-entry", "ci");
  }, SPAWN_BUDGET_MS);

  test("refuses to write an entry without a pin whose file came back", () => {
    rmSync(join(directory, "scripts/ci/helper.sh"));
    expect(append("ci", "-scripts/ci/helper.sh").status).toBe(0);
    write("scripts/ci/helper.sh", "echo one\n");
    write(CI, "jobs: two\n");
    refuses("no longer pins an existing file: scripts/ci/helper.sh", "ci");
    expect(append("ci", "+scripts/ci/helper.sh").status).toBe(0);
  }, SPAWN_BUDGET_MS);

  test("a file that both kinds pin takes one entry of each, in either order", () => {
    const action = ".github/actions/setup-project-bun/action.yml";
    write(action, "runs: one\n");
    git("add", "-A");
    const start = text();
    for (const [first, second] of [["ci", "service"], ["service", "ci"]] as const) {
      write(POLICY, start);
      write(action, "runs: one\n");
      write(CI, "jobs: two\n");
      write(SERVICE, "jobs: service two\n");
      for (const kind of ["ci", "service"]) expect(append(kind, "+" + action).status).toBe(0);
      write(action, "runs: two\n");
      const result = append(first);
      expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
      expect(result.stdout).toContain("Run this command again with " + second);
      const last = append(second);
      expect(last.status).toBe(0);
      expect(last.stdout).not.toContain("again");
      write(CI, "jobs: one\n");
      write(SERVICE, "jobs: service\n");
    }
  }, SPAWN_BUDGET_MS);

  test("says when an earlier entry leaves a new pin without effect, and still allows a revert", () => {
    write("scripts/ci/new.sh", "echo new\n");
    git("add", "-A");
    const start = text();
    const unused = "WARNING: scripts/ci/new.sh is not checked for this commit, because entry ";
    for (const kind of ["ci", "service"]) {
      write(POLICY, start);
      // The first ci entry has 8 Windows shards and the legacy shape, as the new one does.
      const result = append(kind, "+scripts/ci/new.sh");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(unused + (kind === "ci" ? 1 : 2));
    }
    write(POLICY, start);
    write(CI, "jobs: two\n");
    expect(append("ci").stdout).not.toContain(unused);
    write(CI, "jobs: one\n");
    const revert = append("ci");
    expect(revert.status).toBe(0);
    expect(revert.stdout).not.toContain("is not checked");
  }, SPAWN_BUDGET_MS);

  test.skipIf(process.platform === "win32")("refuses to pin a symbolic link", () => {
    write(CI, "jobs: two\n");
    symlinkSync("helper.sh", join(directory, "scripts/ci/link.sh"));
    git("add", "-A");
    refuses("not a tracked regular file", "ci", "+scripts/ci/link.sh");
  }, SPAWN_BUDGET_MS);
});
