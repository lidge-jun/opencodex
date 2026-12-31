/**
 * The release gate for native/goat2: a release must not carry a patch that was pending when the previous
 * stable release came out. Real repositories, and the place of the check in release.yml.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportPatch } from "../../scripts/family/export";
import { Git } from "../../scripts/family/git";
import { newestStable, requireFreshPatches } from "../../scripts/family/release-gate";
import { FamilyFixture, LIB, keepLockfile, libText, pendingFamily } from "../helpers/family-fixture";
import { fixtureGitEnv } from "../helpers/git-fixture";
import { repoPath } from "../helpers/repo-root";

setDefaultTimeout(120_000);

describe("the previous stable release", () => {
  const tags = ["v1.0.0", "v1.0.10", "v1.0.9", "v1.1.0-preview.20260101.1", "v2", "v01.0.0", "nightly", "v1.0.10+x", ""];

  test("is the newest stable tag below the release", () => {
    expect(newestStable(tags)).toBe("1.0.10");
    expect(newestStable(tags, "1.0.11")).toBe("1.0.10");
    expect(newestStable(tags, "1.1.0-preview.20260102.1")).toBe("1.0.10");
    // A resumed publication finds its own tag.
    expect(newestStable(tags, "1.0.10")).toBe("1.0.9");
    // A preview comes before the stable release of the same version.
    expect(newestStable(tags, "1.0.10-preview.20260101.1")).toBe("1.0.9");
    expect(newestStable(tags, "1.0.0")).toBeNull();
    expect(() => newestStable(tags, "latest")).toThrow("not a release version");
  });
});

describe("the gate", () => {
  let fixture: FamilyFixture;
  beforeEach(() => { fixture = new FamilyFixture(); });
  afterEach(() => fixture.dispose());
  const head = (): string => fixture.git("rev-parse", "HEAD").trim();
  const gate = (stable: string | null, source = head()): string => requireFreshPatches(Git.checkout(fixture.root), source, stable);
  async function pending(): Promise<void> {
    await fixture.start();
    fixture.write(fixture.family(LIB), libText({ alpha: 7 }));
    await exportPatch({ root: fixture.root, title: "Change alpha", since: "1.0.0", lockfile: keepLockfile });
    fixture.commit("patch");
  }

  test("a source without imported crates or without patches passes, whatever the tags say", async () => {
    const before = head();
    expect(gate(null)).toContain("no imported crates");
    await fixture.start();
    expect(gate(null)).toContain("no pending patches");
    // The commit that is released counts, and the checked out one does not.
    expect(gate(null, before)).toContain("no imported crates");
  });

  test("a patch passes until the next stable release is out", async () => {
    await pending();
    expect(gate("1.0.0")).toContain("1 pending patch(es), none older than 1.0.0");
    expect(() => gate("1.0.1")).toThrow("0001-change-alpha.patch was written at release 1.0.0, and 1.0.1");
    expect(() => gate("0.9.0")).toThrow("names release 1.0.0, and the last stable one is 0.9.0");
    expect(() => gate(null)).toThrow("no earlier stable release tag");
  });

  test("an environment variable does not change the answer", async () => {
    await pending();
    const saved = process.env.OCX_FAMILY_LAST_STABLE;
    process.env.OCX_FAMILY_LAST_STABLE = "1.0.0";
    try { expect(() => gate("1.0.1")).toThrow("has been released since"); }
    finally { if (saved === undefined) delete process.env.OCX_FAMILY_LAST_STABLE; else process.env.OCX_FAMILY_LAST_STABLE = saved; }
  });

  test("a replacement object does not stand in for the source", async () => {
    const empty = head();
    await pending();
    const source = head();
    fixture.git("replace", source, empty);
    // Plain git now shows the older commit under the SHA of the source.
    expect(fixture.git("ls-tree", source, "--", "native/goat2")).toBe("");
    expect(() => gate("1.0.1", source)).toThrow("has been released since");
    expect(gate("1.0.0", source)).toContain("1 pending patch(es)");
  });

  test("a name stands for its commit, through tags of either kind", () => {
    const git = Git.checkout(fixture.root), commit = head();
    fixture.git("tag", "light");
    fixture.git("tag", "-a", "-m", "x", "annotated");
    fixture.git("tag", "-a", "-m", "x", "nested", "annotated");
    for (const name of [commit, "HEAD", "dev", "light", "annotated", "nested"]) expect(git.commit(name), name).toBe(commit);
    // A tag of something else, other objects, ranges, options and an ID that nothing has.
    fixture.git("tag", "-a", "-m", "x", "tree", "HEAD^{tree}");
    const blob = fixture.git("hash-object", "-w", fixture.path(".gitattributes")).trim();
    for (const name of ["tree", blob, "HEAD:native", "HEAD..HEAD", "--all", "0".repeat(40), "missing", ""]) expect(() => git.commit(name), name).toThrow("no commit");
    // The gate itself wants the commit, so the ID of a tag object is refused.
    expect(() => gate(null, fixture.git("rev-parse", "annotated").trim())).toThrow("is not a commit");
  });

  test("the path of the repository is no argument for git", async () => {
    await pending();
    const source = head(), parent = mkdtempSync(join(tmpdir(), "ocx-family-path-"));
    const spawned = spyOn(Bun, "spawnSync");
    try {
      // Legal in a Windows path. Bun refuses these in an argument when git is a .cmd file.
      const root = join(parent, "a^b&c%d%");
      cpSync(fixture.root, root, { recursive: true });
      expect(requireFreshPatches(Git.checkout(root), source, "1.0.0")).toContain("1 pending patch(es)");
      expect(Git.cache(join(root, ".git")).commit(source)).toBe(source);
      const args = spawned.mock.calls.flatMap(call => call[0] as unknown as string[]);
      expect(args).toContain("ls-tree");
      expect(args).toContain("--git-dir");
      expect(args.filter(arg => /[\^&|<>"%!\r\n]/.test(arg))).toEqual([]);
    } finally { spawned.mockRestore(); rmSync(parent, { recursive: true, force: true }); }
  });

  test("what cannot be read is a refusal", async () => {
    await pending();
    const start = head();
    for (const source of ["HEAD", "dev", start.slice(0, 12), "0".repeat(40), fixture.git("rev-parse", "HEAD^{tree}").trim(), "--help"]) expect(() => gate("1.0.0", source), source).toThrow();
    for (const [edit, reason] of [
      [() => rmSync(fixture.path(fixture.family("family.lock"))), "family.lock is missing"],
      [() => fixture.write(fixture.family("family.lock"), "format = 2\n"), "unsupported format"],
      [() => fixture.write(fixture.family("patches/0002-hidden.patch"), "x\n"), "does not record patches/0002-hidden.patch"],
      [() => rmSync(fixture.path(fixture.family("patches/0001-change-alpha.patch"))), "is recorded and missing"],
      [() => fixture.write(fixture.family("patches/0001-change-alpha.patch"), "x\n"), "recorded SHA-256"],
    ] as const) {
      edit();
      fixture.commit("edit");
      expect(() => gate("1.0.0"), reason).toThrow(reason);
      fixture.git("reset", "--quiet", "--hard", start);
    }
  });
});

describe("the release workflow", () => {
  type Step = { name?: string; run?: string; if?: string; "continue-on-error"?: unknown };
  const { jobs } = Bun.YAML.parse(readFileSync(repoPath(".github", "workflows", "release.yml"), "utf8")) as { jobs: Record<string, { steps: Step[] }> };
  const GATE = 'bun scripts/family/release-gate.ts --source "$SOURCE_SHA" --before "$RELEASE_VERSION"';

  test("the preflight script runs the gate before packaging", () => {
    // tests/ci-workflows/release-preflight.test.ts runs the script itself.
    expect(readFileSync(repoPath("scripts", "ci", "release-preflight.sh"), "utf8")).toContain(GATE.replace("scripts/", '"$repo_root/scripts/').replace(".ts ", '.ts" '));
    expect(jobs.preflight!.steps.some(step => step.run?.trim() === "bash scripts/ci/release-preflight.sh" && step.if === undefined)).toBe(true);
  });

  test("the publish job repeats it with fresh tags before npm publish", () => {
    const steps = jobs.publish!.steps;
    const step = steps.find(candidate => candidate.run?.includes("release-gate.ts"))!;
    const lines = step.run!.trim().split("\n").map(line => line.trim());
    expect(lines[0]).toBe("set -euo pipefail");
    expect(lines[1]).toBe("git fetch --force --tags origin");
    expect(lines.at(-1)).toBe('[ "$RESUME" = true ] || ' + GATE);
    // A resume skips it, so nothing on that path may publish to npm.
    const publish = steps.filter(candidate => /^\s*npm publish\b/m.test(candidate.run ?? ""));
    expect(publish.map(candidate => candidate.name)).toEqual(["Publish verified npm tarball"]);
    // Between else and npm publish is only the promotion check (release-promotion-check.test.ts).
    expect(publish[0]!.run!.replace(/\s+/g, " ")).toMatch(/^set -euo pipefail if \[ "\$RESUME" = true \]; then .*exit 1 fi echo "[^"]*npm publish skipped\." else bun scripts\/release-promotion-check\.ts [^;|&]*--hold-from-dev unset GH_TOKEN npm publish [^;]* fi /);
    expect(step.if).toBeUndefined();
    expect(step["continue-on-error"]).toBeUndefined();
    expect(steps.indexOf(step)).toBeLessThan(steps.findIndex(candidate => candidate.name === "Publish verified npm tarball"));
  });

  // The job runs on ubuntu-latest. Windows need not have bash on PATH.
  test.skipIf(process.platform === "win32")("the publish step, executed, refuses a tag that arrived while the run packaged", async () => {
    const step = jobs.publish!.steps.find(candidate => candidate.run?.includes("release-gate.ts"))!;
    const fixture = new FamilyFixture();
    try {
      const { lock, patch } = pendingFamily("1.0.0");
      fixture.write(fixture.family("family.lock"), lock);
      fixture.write(fixture.family("patches/0001-x.patch"), patch);
      const source = fixture.commit("source");
      const remote = join(fixture.directory, "remote.git");
      fixture.git("clone", "--quiet", "--bare", fixture.root, remote);
      fixture.git("remote", "add", "origin", remote);
      // The step names its scripts relative to the checkout.
      rmSync(fixture.path("scripts"), { recursive: true });
      symlinkSync(repoPath("scripts"), fixture.path("scripts"));
      const publish = (tag: string, resume = "false") => {
        fixture.git("--git-dir", remote, "tag", "--force", tag, source);
        const result = Bun.spawnSync(["bash", "-e", "-c", step.run!], {
          cwd: fixture.root, env: fixtureGitEnv({ SOURCE_SHA: source, RELEASE_VERSION: "1.0.2", RESUME: resume }), stdout: "pipe", stderr: "pipe",
        });
        return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
      };
      expect(publish("v1.0.0")).toMatchObject({ code: 0 });
      const refused = publish("v1.0.1");
      expect(refused.code).not.toBe(0);
      expect(refused.output).toContain("0001-x.patch was written at release 1.0.0, and 1.0.1");
      // npm has the version of a resumed release already.
      expect(publish("v1.0.1", "true")).toMatchObject({ code: 0 });
    } finally { fixture.dispose(); }
  });

  test("the script runs from any folder and fails with a message", () => {
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, repoPath("scripts", "family", "release-gate.ts"), ...args], { env: fixtureGitEnv(), cwd: repoPath("tests"), stdout: "pipe", stderr: "pipe" });
    expect(run().stderr.toString()).toContain("--source and --before are required");
    const refused = run("--source", "HEAD", "--before", "1.0.0");
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr.toString().trim()).toBe("--source needs a full commit SHA");
  });
});
