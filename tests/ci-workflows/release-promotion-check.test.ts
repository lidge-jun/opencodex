import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { Git } from "../../scripts/family/git";
import {
  EVIDENCE_ASSET, HOLD_PATH, checkStableOnGitHub, evidenceText, lockfileDigests, parseHolds, previewEvidence, readEvidenceGitHub,
  type Gh, type PreviewEvidence, type PromotionReport,
} from "../../scripts/release-promotion-check";
import { fixtureGitEnv, initFixtureRepo, repositoryGitEnv } from "../helpers/git-fixture";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath, repoRoot } from "../helpers/repo-root";

setDefaultTimeout(30_000);

const SCRIPT = repoPath("scripts", "release-promotion-check.ts");
const STABLE = "2.1.0";
const PREVIEW = "2.1.0-preview.20261228.1";
/** Every tracked dependency lockfile of the real repository, read from its index. */
const LOCKFILES = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: repoRoot(), env: repositoryGitEnv() }).stdout.toString()
  .split("\0").filter(path => /(?:^|\/)(?:bun|Cargo|family)\.lock$/.test(path)).sort();

type HoldEntry = Record<string, unknown>;
const hold = (entry: HoldEntry): HoldEntry => ({ reason: "Corrupts saved sessions", createdAt: "2026-12-28T00:00:00Z", ...entry });
const holdFile = (...holds: HoldEntry[]): string => JSON.stringify({ schemaVersion: 1, holds }, null, 2) + "\n";

interface Fixture {
  root: string;
  commit: string;
  git: (...args: string[]) => string;
  write: (path: string, text: string) => void;
  /** Commits everything and returns the new commit. */
  save: () => string;
  evidence: (change?: (value: PreviewEvidence) => void, commit?: string) => string;
  check: (...args: string[]) => { status: number; report: PromotionReport; output: string };
  stable: (evidencePath: string, ...args: string[]) => { status: number; report: PromotionReport; output: string };
}

function withRepo(use: (fixture: Fixture) => void | Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "ocx-promotion-"));
  const git = initFixtureRepo(root);
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const save = (): string => { git("add", "-A"); git("commit", "-q", "--allow-empty", "-m", "fixture"); return git("rev-parse", "HEAD").trim(); };
  for (const path of LOCKFILES) write(path, "lock of " + path + "\n");
  write(HOLD_PATH, holdFile());
  const commit = save();
  const check: Fixture["check"] = (...args) => {
    const env = fixtureGitEnv({ GITHUB_ACTIONS: "" });
    const run = Bun.spawnSync([process.execPath, SCRIPT, "--repo-root", root, "--json", ...args], { cwd: tmpdir(), env, stdout: "pipe", stderr: "pipe" });
    const output = run.stdout.toString();
    return { status: run.exitCode, report: (output ? JSON.parse(output) : null) as PromotionReport, output: output + run.stderr.toString() };
  };
  const fixture: Fixture = {
    root, commit, git, write, save, check,
    evidence: (change, tested = commit) => {
      const value = previewEvidence(PREVIEW, tested, lockfileDigests(Git.checkout(root), tested));
      change?.(value);
      const path = join(root, ".git", "evidence.json");
      writeFileSync(path, evidenceText(value));
      return path;
    },
    stable: (path, ...args) => check("--channel", "stable", "--commit", commit, "--version", STABLE, "--preview-evidence", path, ...args),
  };
  return (async () => { try { await use(fixture); } finally { removeTreeWithRetry(root); } })();
}
const codes = (report: PromotionReport): string[] => report.problems.map(problem => problem.code);
const messages = (report: PromotionReport): string => report.problems.map(problem => problem.message).join("\n");

describe("release promotion check: stable", () => {
  test("an unheld candidate with the commit and lockfiles of its preview passes", () => withRepo(repo => {
    const result = repo.stable(repo.evidence());
    expect(result.status, result.output).toBe(0);
    expect(result.report).toMatchObject({ ok: true, channel: "stable", problems: [], warnings: [],
      candidate: { commit: repo.commit, version: STABLE, tag: "v" + STABLE }, preview: { version: PREVIEW, tag: "v" + PREVIEW, commit: repo.commit } });
    expect(Object.keys(result.report.lockfiles!)).toEqual(LOCKFILES);
  }));

  test.each([
    ["commit", (commit: string) => ({ commits: [commit] }), "commit "],
    ["commit in capitals", (commit: string) => ({ commits: ["f".repeat(40), commit.toUpperCase()] }), "commit "],
    ["version", () => ({ versions: [STABLE] }), "version " + STABLE],
    ["version with a leading v", () => ({ versions: ["v" + STABLE] }), "version " + STABLE],
    ["tag", () => ({ tags: ["v" + STABLE] }), "tag v" + STABLE],
    ["preview version", () => ({ versions: [PREVIEW] }), "version " + PREVIEW],
    ["preview tag", () => ({ tags: ["v" + PREVIEW] }), "tag v" + PREVIEW],
  ] as const)("a hold by %s refuses the candidate and says why", (_name, selector, named) => withRepo(repo => {
    repo.write(HOLD_PATH, holdFile(hold({ versions: ["9.9.9"] }), hold({ ...selector(repo.commit), ownerNote: "ask the release owner" })));
    const result = repo.stable(repo.evidence());
    expect(result.status).toBe(1);
    expect(codes(result.report)).toEqual(["held"]);
    expect(messages(result.report)).toContain(named);
    expect(messages(result.report)).toContain("on hold since 2026-12-28T00:00:00Z: Corrupts saved sessions (ask the release owner)");
  }));

  test("a hold on something else does not refuse it", () => withRepo(repo => {
    repo.write(HOLD_PATH, holdFile(hold({ commits: ["f".repeat(40)], versions: ["2.1.1", "2.1.0-preview.20261227.1"], tags: ["v2.0.0"] })));
    expect(repo.stable(repo.evidence()).status).toBe(0);
  }));

  test("a missing or unreadable hold file refuses it", () => withRepo(repo => {
    const evidence = repo.evidence();
    const missing = repo.stable(evidence, "--hold-file", join(repo.root, "absent.json"));
    expect(missing.status).toBe(1);
    expect(codes(missing.report)).toEqual(["hold_missing"]);
    const folder = repo.stable(evidence, "--hold-file", join(repo.root, ".github"));
    expect(folder.status).toBe(1);
    expect(codes(folder.report)).toEqual(["hold_unreadable"]);
    if (process.platform !== "win32") {
      symlinkSync(join(repo.root, HOLD_PATH), join(repo.root, "link.json"));
      expect(codes(repo.stable(evidence, "--hold-file", join(repo.root, "link.json")).report)).toEqual(["hold_unreadable"]);
    }
  }));

  test.each([
    ["no JSON", "{", "hold_malformed"],
    ["an empty file", "", "hold_malformed"],
    ["a merge conflict", "<<<<<<< HEAD\n" + holdFile(), "hold_malformed"],
    ["a list", "[]", "hold_malformed"],
    ["a repeated key", '{"schemaVersion":1,"holds":[{"reason":"x"}],"holds":[]}', "hold_malformed"],
    ["no schema version", '{"holds":[]}', "hold_schema_unknown"],
    ["a newer schema version", '{"schemaVersion":2,"holds":[]}', "hold_schema_unknown"],
    ["a schema version as text", '{"schemaVersion":"1","holds":[]}', "hold_schema_unknown"],
    ["no holds", '{"schemaVersion":1}', "hold_invalid"],
    ["holds that are no list", '{"schemaVersion":1,"holds":{}}', "hold_invalid"],
    ["an unknown key", '{"schemaVersion":1,"holds":[],"active":false}', "hold_invalid"],
    ["an entry that is no object", holdFile(null as unknown as HoldEntry), "hold_invalid"],
    ["an entry without a reason", holdFile(hold({ versions: [STABLE], reason: " " })), "hold_invalid"],
    ["a reason of two lines", holdFile(hold({ versions: [STABLE], reason: "x\n::warning::y" })), "hold_invalid"],
    ["a date that does not exist", holdFile(hold({ versions: [STABLE], createdAt: "2026-02-30T00:00:00Z" })), "hold_invalid"],
    ["an entry that names nothing", holdFile(hold({})), "hold_invalid"],
    ["an empty selector", holdFile(hold({ versions: [] })), "hold_invalid"],
    ["a shortened commit", holdFile(hold({ commits: ["abcdef1"] })), "hold_invalid"],
    ["a version that is none", holdFile(hold({ versions: ["2.1"] })), "hold_invalid"],
    ["a tag without v", holdFile(hold({ tags: [STABLE] })), "hold_invalid"],
    ["a misspelled selector", holdFile(hold({ version: [STABLE] })), "hold_invalid"],
  ])("a hold file with %s refuses it", (_name, text, code) => withRepo(repo => {
    repo.write(HOLD_PATH, text);
    const result = repo.stable(repo.evidence());
    expect(result.status).toBe(1);
    expect(codes(result.report)).toEqual([code]);
  }));

  test("a hold file that is not UTF-8 refuses it", () => {
    expect(() => parseHolds(Buffer.from([0x7b, 0xff, 0x7d]))).toThrow("is not valid JSON");
  });

  test("every valid JSON notation is read, and a repeated key is found behind any of them", () => {
    const entry = '{ "reason": "caf\\u00e9 \\/ \\"x\\"", "createdAt": "2026-12-28T00:00:00Z", "v\\u0065rsions": ["2.1.0"] }';
    expect(parseHolds(Buffer.from('{\r\n\t"schemaVersion": 1.0, "holds": [' + entry + "] }"))).toMatchObject([{ reason: 'caf\u00e9 / "x"', versions: [STABLE] }]);
    expect(() => parseHolds(Buffer.from('{"schemaVersion":1,"holds":[' + entry + '],"h\\u006flds":[]}'))).toThrow("repeats a key");
  });

  test("a folder at the path of the hold file is no hold file", () => withRepo(repo => {
    repo.git("rm", "-q", HOLD_PATH);
    repo.write(HOLD_PATH + "/empty.json", holdFile());
    const folder = repo.save();
    expect(codes(repo.stable(repo.evidence(), "--hold-ref", folder).report)).toEqual(["hold_unreadable"]);
  }));

  test.skipIf(process.platform === "win32")("--hold-from-dev fetches dev after the evidence was read, so a hold merged meanwhile counts", () => withRepo(repo => {
    repo.git("update-ref", "refs/heads/dev", repo.commit);
    const evidence = readFileSync(repo.evidence(), "utf8");
    repo.write(HOLD_PATH, holdFile(hold({ versions: [STABLE] })));
    const held = repo.save();
    const work = mkdtempSync(join(tmpdir(), "ocx-promotion-work-"));
    try {
      const clone = join(work, "clone"), bin = join(work, "bin");
      repo.git("clone", "-q", repo.root, clone);
      mkdirSync(bin);
      writeFileSync(join(work, "asset"), evidence);
      writeFileSync(join(work, "refs"), JSON.stringify({ ref: "refs/tags/v" + PREVIEW, object: { type: "commit", sha: repo.commit } }) + "\n");
      writeFileSync(join(work, "release"), JSON.stringify({ tag_name: "v" + PREVIEW, draft: false, prerelease: true, assets: [
        { id: 7, name: EVIDENCE_ASSET, state: "uploaded", size: evidence.length, digest: "sha256:" + createHash("sha256").update(evidence).digest("hex") }] }));
      // The last answer about the evidence is the moment at which someone merges the hold.
      writeFileSync(join(bin, "gh"), '#!/bin/sh\ncase "$2" in\n*/matching-refs/*) cat "$WORK/refs" ;;\n*/releases/tags/*) cat "$WORK/release" ;;\n'
        + '*/releases/assets/*) cat "$WORK/asset"; git -C "$ORIGIN" update-ref refs/heads/dev "$MERGED" ;;\n*) exit 1 ;;\nesac\n', { mode: 0o755 });
      const run = (merged: string) => {
        repo.git("update-ref", "refs/heads/dev", repo.commit);
        const result = Bun.spawnSync([process.execPath, SCRIPT, "--channel", "stable", "--commit", repo.commit, "--version", STABLE, "--hold-from-dev", "--preview-release", "--json"], {
          cwd: clone, stdout: "pipe", stderr: "pipe", env: fixtureGitEnv({ PATH: bin + delimiter + process.env.PATH, WORK: work, ORIGIN: repo.root, MERGED: merged, GITHUB_ACTIONS: "" }) });
        return codes(JSON.parse(result.stdout.toString()) as PromotionReport);
      };
      expect(run(repo.commit)).toEqual([]);
      expect(run(held)).toEqual(["held"]);
      // dev cannot be fetched any more. The older copy of the clone holds this preview and must not decide either way.
      repo.write(HOLD_PATH, holdFile(hold({ versions: [PREVIEW] })));
      const older = repo.save();
      repo.git("update-ref", "refs/heads/dev", older);
      Git.checkout(clone).run(["fetch", "-q", "origin", "+refs/heads/dev:refs/remotes/origin/dev"]);
      repo.git("update-ref", "-d", "refs/heads/dev");
      const unfetched = (channel: string, version: string) => {
        const result = Bun.spawnSync([process.execPath, SCRIPT, "--channel", channel, "--commit", repo.commit, "--version", version, "--hold-from-dev", "--json",
          ...(channel === "stable" ? ["--preview-evidence", join(work, "asset")] : [])], { cwd: clone, env: fixtureGitEnv(), stdout: "pipe", stderr: "pipe" });
        const report = JSON.parse(result.stdout.toString() || '{"problems":[],"warnings":[]}') as PromotionReport;
        return { status: result.exitCode, problems: codes(report), warnings: report.warnings.map(warning => warning.code) };
      };
      expect(unfetched("stable", STABLE)).toEqual({ status: 1, problems: ["hold_unreadable"], warnings: [] });
      // A preview that npm already has would otherwise stay an unfinished draft.
      expect(unfetched("preview", PREVIEW)).toEqual({ status: 0, problems: [], warnings: ["hold_unreadable"] });
      // With a readable dev the same hold refuses the preview.
      repo.git("update-ref", "refs/heads/dev", older);
      expect(unfetched("preview", PREVIEW)).toEqual({ status: 1, problems: ["held"], warnings: [] });
    } finally { removeTreeWithRetry(work); }
  }));

  test("--hold-ref reads the hold file of that ref and ignores the checkout", () => withRepo(repo => {
    repo.write(HOLD_PATH, holdFile(hold({ versions: [STABLE] })));
    const held = repo.save();
    repo.git("rm", "-q", HOLD_PATH);
    const without = repo.save();
    const evidence = repo.evidence();
    expect(codes(repo.stable(evidence, "--hold-ref", repo.commit).report)).toEqual([]);
    expect(codes(repo.stable(evidence, "--hold-ref", held).report)).toEqual(["held"]);
    expect(codes(repo.stable(evidence, "--hold-ref", without).report)).toEqual(["hold_missing"]);
    expect(codes(repo.stable(evidence, "--hold-ref", "refs/remotes/origin/dev").report)).toEqual(["hold_unreadable"]);
  }));

  test("a commit that the preview did not test is refused, even with equal lockfiles", () => withRepo(repo => {
    repo.write("src/index.ts", "export {};\n");
    const later = repo.save();
    const result = repo.check("--channel", "stable", "--commit", later, "--version", STABLE, "--preview-evidence", repo.evidence());
    expect(result.status).toBe(1);
    expect(codes(result.report)).toEqual(["commit_mismatch"]);
    expect(messages(result.report)).toContain("tested commit " + repo.commit + " and the candidate is " + later);
  }));

  test("one changed digest of any lockfile refuses the same commit", () => withRepo(repo => {
    expect(LOCKFILES).toEqual(expect.arrayContaining(["bun.lock", "gui/bun.lock", "desktop/src-tauri/Cargo.lock", "native/ocx-protocol/Cargo.lock"]));
    for (const path of LOCKFILES) {
      const result = repo.stable(repo.evidence(value => { value.lockfiles[path] = "0".repeat(64); }));
      expect(result.status, path).toBe(1);
      expect(codes(result.report), path).toEqual(["lockfile_mismatch"]);
      expect(messages(result.report), path).toContain(path + " differs from the preview");
    }
  }));

  test("a lockfile on one side only refuses it", () => withRepo(repo => {
    const removed = repo.stable(repo.evidence(value => { delete value.lockfiles["gui/bun.lock"]; }));
    expect(messages(removed.report)).toBe("gui/bun.lock is not in the evidence of the preview");
    const added = repo.stable(repo.evidence(value => { value.lockfiles["tools/yarn.lock"] = "0".repeat(64); }));
    expect(messages(added.report)).toBe("tools/yarn.lock was in the preview and is not in the candidate");
  }));

  test("lockfiles of a new package or package manager are covered, and a commit without a required one is refused", () => withRepo(repo => {
    const added = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "deno.lock", "go.sum", "uv.lock", "Pipfile.lock",
      "Gemfile.lock", "gems.locked", "flake.lock", "mix.lock", "composer.lock", "packages.lock.json", "gradle.lockfile", ".terraform.lock.hcl", "Package.resolved"].map(name => "tools/new/" + name);
    for (const path of [...added, "tools/new/block.json", "tools/new/lock.ts", "tools/new/unlock"]) repo.write(path, "{}\n");
    const covered = Object.keys(lockfileDigests(Git.checkout(repo.root), repo.save()));
    expect(covered.filter(path => path.startsWith("tools/new/"))).toEqual(added.sort());
    repo.git("rm", "-q", "gui/bun.lock");
    const without = repo.save();
    const result = repo.check("--channel", "stable", "--commit", without, "--version", STABLE, "--preview-evidence", repo.evidence());
    expect(codes(result.report)).toContain("lockfile_missing");
  }));

  test("lockfiles come from the commit, not from a stamped work tree", () => withRepo(repo => {
    const evidence = repo.evidence();
    repo.write("desktop/src-tauri/Cargo.lock", "stamped\n");
    expect(repo.stable(evidence).status).toBe(0);
  }));

  test("missing, damaged or foreign evidence refuses it", () => withRepo(repo => {
    expect(codes(repo.check("--channel", "stable", "--commit", repo.commit, "--version", STABLE).report)).toEqual(["evidence_missing"]);
    expect(codes(repo.stable(join(repo.root, "absent.json")).report)).toEqual(["evidence_missing"]);
    const path = join(repo.root, ".git", "evidence.json");
    writeFileSync(path, "{");
    expect(codes(repo.stable(path).report)).toEqual(["evidence_malformed"]);
    for (const change of [
      (value: any) => { value.version = STABLE; value.tag = "v" + STABLE; }, (value: any) => { value.tag = "v9.9.9"; },
      (value: any) => { value.commit = "abc"; }, (value: any) => { value.lockfiles = {}; }, (value: any) => { value.lockfiles["bun.lock"] = "x"; },
      (value: any) => { value.schemaVersion = 2; }, (value: any) => { value.kind = "other"; }, (value: any) => { value.extra = true; },
    ]) expect(codes(repo.stable(repo.evidence(change)).report)).toEqual(["evidence_invalid"]);
  }));

  test("every problem is reported in one run, one line each", () => withRepo(repo => {
    repo.write(HOLD_PATH, holdFile(hold({ versions: [STABLE] })));
    const evidence = repo.evidence(value => { value.commit = "f".repeat(40); value.lockfiles["bun.lock"] = "0".repeat(64); });
    expect(codes(repo.stable(evidence).report)).toEqual(["held", "commit_mismatch", "lockfile_mismatch"]);
    const run = Bun.spawnSync([process.execPath, SCRIPT, "--channel", "stable", "--commit", repo.commit, "--version", STABLE, "--preview-evidence", evidence],
      { cwd: repo.root, env: fixtureGitEnv({ GITHUB_ACTIONS: "true" }), stdout: "pipe", stderr: "pipe" });
    expect(run.exitCode).toBe(1);
    expect(run.stdout.toString().split("\n").filter(line => line.startsWith("::error::"))).toHaveLength(3);
    expect(run.stdout.toString()).toContain("refused v" + STABLE + " at " + repo.commit + " (3 problem(s))");
  }));
});

describe("release promotion check: arguments", () => {
  const sha = "a".repeat(40);
  test.each([
    [["--commit", sha, "--version", STABLE]],
    [["--channel", "latest", "--commit", sha, "--version", STABLE]],
    [["--channel", "stable", "--commit", "abc", "--version", STABLE]],
    [["--channel", "stable", "--commit", sha]],
    [["--channel", "stable", "--commit", sha, "--version", PREVIEW]],
    [["--channel", "preview", "--commit", sha, "--version", STABLE]],
    [["--channel", "stable", "--commit", sha, "--version", STABLE, "--tag", "v2.1.1"]],
    [["--channel", "stable", "--commit", sha, "--version", STABLE, "--manifest-out", "x.json"]],
    [["--channel", "stable", "--commit", sha, "--version", STABLE, "--hold-file", "x", "--hold-ref", "y"]],
    [["--channel", "stable", "--commit", sha, "--version", STABLE, "--force"]],
  ])("%j is wrong usage", args => {
    const run = Bun.spawnSync([process.execPath, SCRIPT, ...args], { cwd: tmpdir(), env: fixtureGitEnv(), stdout: "pipe", stderr: "pipe" });
    expect(run.exitCode).toBe(2);
    expect(run.stderr.toString()).toContain("Usage: ");
    expect(existsSync(join(tmpdir(), "x.json"))).toBe(false);
  });
});

describe("release promotion check: preview", () => {
  const preview = (repo: Fixture, ...args: string[]) => repo.check("--channel", "preview", "--commit", repo.commit, "--version", PREVIEW, ...args);

  test("writes the same evidence every time, and a stable release accepts it", () => withRepo(repo => {
    const [first, second] = ["first", "second"].map(name => {
      const path = join(repo.root, ".git", name, "evidence.json");
      const result = preview(repo, "--manifest-out", path);
      expect(result.status, result.output).toBe(0);
      expect(result.report.warnings).toEqual([]);
      return path;
    }) as [string, string];
    expect(readFileSync(second, "utf8")).toBe(readFileSync(first, "utf8"));
    const digests = Object.fromEntries(LOCKFILES.map(path => [path, createHash("sha256").update("lock of " + path + "\n").digest("hex")]));
    expect(JSON.parse(readFileSync(first, "utf8"))).toEqual({
      schemaVersion: 1, kind: "opencodex-preview-evidence", version: PREVIEW, tag: "v" + PREVIEW, commit: repo.commit, lockfiles: digests,
    });
    expect(repo.stable(first).status).toBe(0);
  }));

  test("an invalid hold file, or a hold for the stable release, only warns", () => withRepo(repo => {
    const path = join(repo.root, ".git", "evidence.json");
    repo.write(HOLD_PATH, "{");
    const damaged = preview(repo, "--manifest-out", path);
    expect(damaged.status).toBe(0);
    expect(damaged.report.warnings.map(warning => warning.code)).toEqual(["hold_malformed"]);
    expect(existsSync(path)).toBe(true);
    repo.write(HOLD_PATH, holdFile(hold({ commits: [repo.commit] }), hold({ tags: ["v" + STABLE] })));
    const held = preview(repo);
    expect(held.status).toBe(0);
    expect(held.report.warnings.map(warning => warning.code)).toEqual(["held_for_stable", "held_for_stable"]);
  }));

  test("only a stable release and the evidence itself need the source commit", () => withRepo(repo => {
    const absent = "a".repeat(40), path = join(repo.root, ".git", "evidence.json");
    const passed = repo.check("--channel", "preview", "--commit", absent, "--version", PREVIEW);
    expect(passed.status, passed.output).toBe(0);
    expect(passed.report).toMatchObject({ problems: [], warnings: [], lockfiles: null });
    const text = Bun.spawnSync([process.execPath, SCRIPT, "--channel", "preview", "--commit", absent, "--version", PREVIEW], { cwd: repo.root, env: fixtureGitEnv(), stdout: "pipe", stderr: "pipe" });
    expect(text.stdout.toString()).toContain("passed for v" + PREVIEW + " at " + absent + ".");
    const unwritten = repo.check("--channel", "preview", "--commit", absent, "--version", PREVIEW, "--manifest-out", path);
    expect([unwritten.status, existsSync(path)]).toEqual([1, false]);
    const evidence = repo.evidence(value => { value.commit = absent; });
    const stable = repo.check("--channel", "stable", "--commit", absent, "--version", STABLE, "--preview-evidence", evidence);
    expect(stable.status).toBe(1);
    expect(codes(stable.report)).toHaveLength(1);
    // The hold of this preview still counts without the commit.
    repo.write(HOLD_PATH, holdFile(hold({ tags: ["v" + PREVIEW] })));
    expect(codes(repo.check("--channel", "preview", "--commit", absent, "--version", PREVIEW).report)).toEqual(["held"]);
  }));

  test("a hold on this very preview refuses it and writes nothing", () => withRepo(repo => {
    const path = join(repo.root, ".git", "evidence.json");
    for (const selector of [{ versions: [PREVIEW] }, { tags: ["v" + PREVIEW] }]) {
      repo.write(HOLD_PATH, holdFile(hold(selector)));
      const result = preview(repo, "--manifest-out", path);
      expect(result.status).toBe(1);
      expect(codes(result.report)).toEqual(["held"]);
      expect(existsSync(path)).toBe(false);
    }
  }));
});

describe("release promotion check: evidence on GitHub", () => {
  type Release = { tag_name?: string; draft?: boolean; prerelease?: boolean; assets?: unknown[] };
  /** Answers the three requests from data. Anything else fails, as an unreachable GitHub does. */
  function github(bytes: string, options: { refs?: unknown[]; release?: Release; asset?: Record<string, unknown>; hold?: string } = {}, commit = "a".repeat(40)): { gh: Gh; calls: string[][] } {
    const calls: string[][] = [];
    const asset = { id: 7, name: EVIDENCE_ASSET, state: "uploaded", size: bytes.length, digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"), ...options.asset };
    const ref = (version: string, sha: string, type = "commit") => ({ ref: "refs/tags/v" + version, object: { type, sha } });
    const refs = options.refs ?? [ref("2.0.0", commit), ref("2.1.0-preview.20261227.9", "b".repeat(40)), ref(PREVIEW, commit)];
    const release = { tag_name: "v" + PREVIEW, draft: false, prerelease: true, assets: [{ name: "other.zip" }, asset], ...options.release };
    return { calls, gh: async args => {
      calls.push(args);
      const path = args[1]!.slice("repos/lidge-jun/opencodex/".length);
      if (path.startsWith("git/matching-refs/tags/v")) return Buffer.from(refs.map(value => JSON.stringify(value) + "\n").join(""));
      if (path === "releases/tags/v" + PREVIEW) return Buffer.from(JSON.stringify(release));
      if (path === "releases/assets/7") return Buffer.from(bytes);
      if (path.startsWith("contents/" + HOLD_PATH) && options.hold !== undefined) return Buffer.from(options.hold);
      throw new Error("gh exited with 1");
    } };
  }
  const commit = "a".repeat(40);
  const text = evidenceText(previewEvidence(PREVIEW, commit, { "bun.lock": "1".repeat(64) }));
  const result = async (...args: Parameters<typeof github>) => {
    const read = await readEvidenceGitHub(github(...args).gh, "lidge-jun/opencodex", commit);
    return read.ok ? read.value.tag : read.problem.code;
  };

  test("takes the evidence of the published preview of exactly this commit", async () => {
    expect(await result(text)).toBe("v" + PREVIEW);
    // No argument may need quoting when gh is a .cmd file on Windows.
    const { gh, calls } = github(text);
    await readEvidenceGitHub(gh, "lidge-jun/opencodex", commit);
    expect(calls.flat().filter(arg => /[\^&|<>"%!\r\n]/.test(arg))).toEqual([]);
  });

  test("refuses when no preview has this commit, or an annotated tag hides it", async () => {
    expect(await result(text, { refs: [] })).toBe("evidence_missing");
    expect(await result(text, { refs: [{ ref: "refs/tags/v2.1.0", object: { type: "commit", sha: commit } }] })).toBe("evidence_missing");
    expect(await result(text, { refs: [{ ref: "refs/tags/v" + PREVIEW, object: { type: "tag", sha: commit } }] })).toBe("evidence_missing");
  });

  test("refuses drafts, other channels, incomplete uploads and changed bytes", async () => {
    expect(await result(text, { release: { draft: true } })).toBe("evidence_invalid");
    expect(await result(text, { release: { prerelease: false } })).toBe("evidence_invalid");
    expect(await result(text, { release: { assets: [] } })).toBe("evidence_missing");
    expect(await result(text, { asset: { state: "starter" } })).toBe("evidence_invalid");
    expect(await result(text, { asset: { digest: null } })).toBe("evidence_invalid");
    expect(await result(text, { asset: { digest: "sha256:" + "0".repeat(64) } })).toBe("evidence_invalid");
    expect(await result(evidenceText(previewEvidence("2.1.0-preview.20261227.9", commit, { "bun.lock": "1".repeat(64) })))).toBe("evidence_invalid");
  });

  test("a failed request refuses it", async () => {
    const failed: Gh = async () => { throw new Error("gh exited with 4"); };
    const read = await readEvidenceGitHub(failed, "lidge-jun/opencodex", commit);
    expect(read).toEqual({ ok: false, problem: { code: "evidence_unreadable", message: "Cannot read the release tags from GitHub: gh exited with 4" } });
  });

  test("the release helper reads the hold file from GitHub's dev", () => withRepo(async repo => {
    const evidence = readFileSync(repo.evidence(), "utf8");
    const { gh, calls } = github(evidence, { hold: holdFile() }, repo.commit);
    await checkStableOnGitHub(Git.checkout(repo.root), repo.commit, gh);
    // Last, so that it is as fresh as it can be.
    expect(calls.at(-1)?.[1]).toContain("contents/" + HOLD_PATH + "?ref=dev");
    const check = async (file: string | undefined): Promise<string[]> =>
      codes(await checkStableOnGitHub(Git.checkout(repo.root), repo.commit, github(evidence, file === undefined ? {} : { hold: file }, repo.commit).gh));
    expect(await check(holdFile())).toEqual([]);
    expect(await check(holdFile(hold({ commits: [repo.commit] })))).toEqual(["held"]);
    expect(await check(holdFile(hold({ tags: ["v" + PREVIEW] })))).toEqual(["held"]);
    expect(await check("{")).toEqual(["hold_malformed"]);
    expect(await check(undefined)).toEqual(["hold_unreadable"]);
  }));
});

type Step = { name?: string; id?: string; if?: string; run?: string; env?: Record<string, string>; "continue-on-error"?: boolean };
type Job = { if?: string; env?: Record<string, string>; steps: Step[] };

describe("release promotion check: wiring", () => {
  const release = Bun.YAML.parse(readFileSync(repoPath(".github", "workflows", "release.yml"), "utf8")) as { jobs: Record<string, Job> };
  const CHECK = "bun scripts/release-promotion-check.ts";

  test("the committed hold file is valid, whatever it holds", () => {
    // Not that it is empty: merging a hold is what the file is for, and must not break CI.
    expect(() => parseHolds(readFileSync(repoPath(HOLD_PATH)))).not.toThrow();
    expect(parseHolds(Buffer.from(holdFile()))).toEqual([]);
    expect(parseHolds(Buffer.from(holdFile(hold({ versions: [STABLE] }))))).toHaveLength(1);
  });

  test.skipIf(process.platform === "win32")("nothing comes between the check on the current dev and npm publish, and a refusal stops it", () => withRepo(repo => {
    const step = release.jobs.publish!.steps.find(candidate => candidate.id === "publication")!;
    expect(step.if).toBeUndefined();
    expect(step["continue-on-error"]).toBeUndefined();
    expect(step.env?.GH_TOKEN).toBe("${{ github.token }}");
    const run = (tag: string, status: string, resume = "false") => {
      const output = join(repo.root, "output");
      writeFileSync(output, "");
      const mock = 'git() { echo "git $*"; }; bun() { echo "bun $* token=$GH_TOKEN"; return "$STATUS"; }; npm() { echo "npm $1 token=${GH_TOKEN-none}"; }\n';
      const result = Bun.spawnSync(["bash", "-e", "-c", mock + step.run!], { stdout: "pipe", stderr: "pipe", env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin", GH_TOKEN: "fixture", NPM_DIST_TAG: tag, NPM_TARBALL: "./x.tgz", SOURCE_SHA: repo.commit, RELEASE_VERSION: STABLE, STATUS: status,
        RESUME: resume, VERIFIED_RESUME_SHA: repo.commit, VERIFIED_RESUME_DECISION: repo.commit, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: join(repo.root, "summary") } });
      return { status: result.exitCode, calls: result.stdout.toString().trim().split("\n"), published: readFileSync(output, "utf8").includes("published=true") };
    };
    const calls = (channel: string) => [
      CHECK + " --channel " + channel + " --commit " + repo.commit + " --version " + STABLE + " --preview-release --hold-from-dev token=fixture",
    ];
    expect(run("latest", "0")).toEqual({ status: 0, calls: [...calls("stable"), "npm publish token=none"], published: true });
    expect(run("preview", "0").calls).toEqual([...calls("preview"), "npm publish token=none"]);
    expect(run("latest", "1")).toEqual({ status: 1, calls: calls("stable"), published: false });
    // A resume publishes nothing to npm. The preflight and the last check before the release becomes public cover it.
    expect(run("latest", "1", "true").calls.some(call => call.startsWith("npm"))).toBe(false);
  }));

  test("a preview packs its evidence after the bundle was verified and before its digests are bound", () => {
    const steps = release.jobs["verify-release"]!.steps;
    const verify = steps.findIndex(step => step.name === "Verify release assets");
    const run = steps[verify]!.run!;
    expect(run).toContain("--manifest-out dist/release/" + EVIDENCE_ASSET);
    expect(run.indexOf("verify-release-assets.ts")).toBeLessThan(run.indexOf(CHECK + " --channel preview"));
    expect(run).toContain('if [[ "$RELEASE_VERSION" == *-preview.* ]]; then');
    expect(verify).toBeLessThan(steps.findIndex(step => step.name === "Bind verified asset digests"));
  });

  test.skipIf(process.platform === "win32")("the draft becomes public only after the check passed again on the current dev", () => {
    const step = release.jobs["attach-release"]!.steps.find(candidate => candidate.name === "Attach to the release")!;
    expect(step.env).toEqual({ GH_TOKEN: "${{ github.token }}", NPM_DIST_TAG: "${{ inputs.tag }}" });
    // Everything after the upload runs here: the check, the last look at the remote assets and the publication.
    const upload = 'gh release upload "$release_tag" "${missing[@]}"\nfi\n';
    expect(step.run!.split(upload)).toHaveLength(2);
    const publishDraft = step.run!.split(upload)[1]!;
    const run = (tag: string, state: string, status: string, fetched = "0"): { status: number; calls: string[] } => {
      const mock = 'release_tag="v$RELEASE_VERSION"; git() { echo "git $*"; return "$FETCHED"; }; bun() { echo "bun $*"; return "$STATUS"; }\n'
        + 'checker=checker; node() { echo "verify assets final=$CHECK_FINAL" >&3; }; exec 3>&1\n'
        + 'gh() { if [ "$2" = view ]; then echo "$STATE"; else echo "gh $*"; fi; }\n';
      const result = Bun.spawnSync(["bash", "-e", "-c", mock + publishDraft], { stdout: "pipe", stderr: "pipe", env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin", NPM_DIST_TAG: tag, SOURCE_SHA: "a".repeat(40), RELEASE_VERSION: STABLE, STATE: state, STATUS: status, FETCHED: fetched } });
      return { status: result.exitCode, calls: result.stdout.toString().trim().split("\n") };
    };
    const fetch = "git fetch --no-tags --depth=1 origin " + "a".repeat(40);
    const check = (channel: string) => CHECK + " --channel " + channel + " --commit " + "a".repeat(40) + " --version " + STABLE + " --preview-release --hold-from-dev";
    const publication = ["verify assets final=true", "gh release edit v" + STABLE + " --draft=false"];
    expect(run("latest", "true", "0")).toEqual({ status: 0, calls: [fetch, check("stable"), ...publication] });
    // A preview needs no source commit here. One that npm already has must not depend on that fetch.
    expect(run("preview", "true", "0")).toEqual({ status: 0, calls: [check("preview"), ...publication] });
    for (const tag of ["latest", "preview"]) {
      const refused = run(tag, "true", "1");
      expect(refused.status, tag).not.toBe(0);
      expect(refused.calls.at(-1), tag).toStartWith(CHECK);
    }
    // Without its source commit a stable release stops, and a preview does not notice.
    expect(run("latest", "true", "0", "1")).toEqual({ status: 1, calls: [fetch] });
    expect(run("preview", "true", "0", "1").status).toBe(0);
    // The check also runs for a release that is public already. Nothing is edited then.
    expect(run("latest", "false", "0")).toEqual({ status: 0, calls: [fetch, check("stable"), publication[0]!] });
    expect(run("latest", "false", "1").status).not.toBe(0);
  });

  test("the preflight runs it before packaging, for dry runs and resumes too", () => {
    const script = readFileSync(repoPath("scripts", "ci", "release-preflight.sh"), "utf8");
    const line = script.split("\n").find(candidate => candidate.includes("release-promotion-check.ts"))!;
    expect(line).toBeDefined();
    expect(line).not.toMatch(/dry_run|resume/);
    expect(script).toContain("--hold-ref refs/remotes/origin/dev --preview-release");
    const preflight = release.jobs.preflight!.steps.find(step => step.run?.trim() === "bash scripts/ci/release-preflight.sh")!;
    expect(preflight.if).toBeUndefined();
    expect(preflight.env?.GH_TOKEN).toBe("${{ github.token }}");
  });

  test("nothing that runs on a user's machine reads the hold file or the check", () => {
    // Update, rollback and repair live in these folders. A hold must not reach them.
    const shipped = Bun.spawnSync(["git", "grep", "-l", "-E", "release-hold|release-promotion-check|opencodex-preview-evidence", "--", "src", "bin", "gui/src", "desktop", "app", "native", "package.json"],
      { cwd: repoRoot(), env: repositoryGitEnv(), stdout: "pipe", stderr: "pipe" });
    expect(shipped.exitCode, shipped.stdout.toString() + shipped.stderr.toString()).toBe(1);
    expect(shipped.stdout.toString()).toBe("");
  });
});
