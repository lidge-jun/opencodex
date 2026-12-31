import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { classifyChanges } from "../../scripts/ci/check-oracle-protection";
import { fixtureGitEnv, initFixtureRepo, type GitRunner } from "../helpers/git-fixture";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

const checker = "scripts/ci/check-oracle-protection.ts";
const harness = "native/ocx-e2e/";
const vector = harness + "vectors/R01.json";
const verifier = harness + "verifier/comparator.ts";
const engine = "native/ocx-host/src/lib.rs";
const movingTarget = "scripts/ci/check-parity-moving-target.ts";
const directories = ["vectors/", "verifier/", "compare/", "cases/", "coverage/", "ledger/", "mutate/", "schema/"];
const files = ["rules.json", "ledger.json", "frozen-areas.json"];
const diff = (...fields: string[]) => classifyChanges(fields.join("\0") + "\0");

describe("parity oracle protection", () => {
  test("existing oracles and the checker may change independently of either engine", () => {
    const paths = [...directories.map(dir => dir + "nested/file"), ...files].map(path => harness + path);
    for (const path of [...paths, checker, movingTarget, harness + "ledger/r01.json"]) {
      for (const status of ["M", "D", "T"]) {
        expect(diff(status, path).kind, path).toBe("oracle");
        for (const source of ["src/router.ts", engine, "native/new-crate/src/sub/module.rs"]) {
          expect(diff(status, path, "A", source), path).toEqual({
            kind: "mixed", implementationPaths: [source], oraclePaths: [path],
          });
        }
      }
    }
  });

  test("schema expiry checks cannot be edited alongside either engine", () => {
    const schema = harness + "schema/ledger.ts";
    for (const path of ["src/router.ts", engine]) {
      expect(diff("M", schema, "M", path)).toEqual({
        kind: "mixed", implementationPaths: [path], oraclePaths: [schema],
      });
    }
  });

  test("only the listed paths count, with complete directory and filename boundaries", () => {
    expect(classifyChanges("").kind).toBe("unrelated");
    for (const path of ["docs/src/x", "src-old/a", "native/a/b/src/x", "native/a/src-old/x", harness + "src/x"]) {
      expect(diff("M", path, "M", verifier).kind, path).toBe("oracle");
    }
    for (const path of ["README.md", checker + ".bak", ...[
      "verifier-old/x", "compare-old/x", "mutate-old/x", "known-differences.json", "cases.txt", "coverage.json", "vectors.md", "rules.json.bak", "sub/ledger.json", "upstream/server.ts",
    ].map(name => harness + name)]) {
      expect(diff("M", path).kind, path).toBe("unrelated");
      expect(diff("D", engine, "M", path).kind, path).toBe("implementation");
    }
  });

  test("a rename removes its source, a copy only adds its destination", () => {
    for (const path of [movingTarget, harness + "ledger/entry.json", harness + "schema/ledger.ts"]) {
      expect(diff("R100", path, "moved", "M", engine).kind).toBe("mixed");
    }
    expect(diff("R097", vector, "docs/x", "M", engine).kind).toBe("mixed");
    expect(diff("R100", engine, "docs/x", "M", vector).kind).toBe("mixed");
    expect(diff("R100", "docs/x", engine, "M", verifier).kind).toBe("mixed");
    expect(diff("C100", vector, engine).kind).toBe("implementation");
    expect(diff("C075", engine, "docs/x", "M", vector).kind).toBe("oracle");
    expect(diff("M", engine, "C100", vector, harness + "vectors/new.json").kind).toBe("implementation");
  });

  test("Git names can contain tabs and newlines and incomplete records fail closed", () => {
    const path = harness + "cases/a\tb\nc";
    expect(diff("M", path, "A", "src/a\nb").oraclePaths).toEqual([path]);
    for (const invalid of ["M\0file", "M\0", "R100\0old\0", "C100\0\0new\0", "U\0file\0"]) {
      expect(() => classifyChanges(invalid)).toThrow();
    }
  });

  test("CODEOWNERS names the oracles and both checks explicitly", () => {
    const owners = readFileSync(repoPath(".github", "CODEOWNERS"), "utf8").split(/\r?\n/);
    for (const path of [...[...directories, ...files].map(name => harness + name), checker, movingTarget]) {
      expect(owners).toContain("/" + path + " @lidge-jun @Ingwannu");
    }
  });
});

type Step = { name: string; run?: string; if?: string; uses?: string; with?: Record<string, unknown> };
const { jobs } = Bun.YAML.parse(readFileSync(repoPath(".github", "workflows", "rust-crates.yml"), "utf8")) as {
  jobs: { changes: { steps: Step[] } };
};
const steps = jobs.changes.steps;
const gate = steps.find(step => step.name === "Protect parity oracles")!;

describe("oracle check on the proposed merge", () => {
  let root: string;
  let repo: string;
  let git: GitRunner;
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  };
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "-qm", message);
  };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ocx-oracle-"));
    repo = join(root, "repo");
    mkdirSync(repo);
    git = initFixtureRepo(repo);
    write(vector, "original vector\n");
    write(verifier, "original verifier\n");
    write(engine, "original engine\n");
  });
  afterEach(() => removeTreeWithRetry(root));

  function merge(change: () => void, bootstrap = false) {
    if (!bootstrap) write(checker, readFileSync(repoPath(checker), "utf8"));
    commit("base");
    git("switch", "-qc", "proposal");
    change();
    commit("proposal");
    git("switch", "-q", "-");
    // The base branch has since changed an engine. This is not part of the proposal.
    write("src/base.ts", "advanced base\n");
    commit("advance base");
    git("merge", "--no-ff", "-qm", "merge", "proposal");
  }

  function run(...cmd: string[]) {
    const result = Bun.spawnSync(cmd, { cwd: repo, env: fixtureGitEnv({ RUNNER_TEMP: root }), stdout: "pipe", stderr: "pipe" });
    return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
  }
  const workflow = () => run("bash", "-eo", "pipefail", "-c", gate.run!);
  const cli = (...args: string[]) => run(process.execPath, repoPath(checker), ...args);

  test("checks every PR before running local actions or selecting crates", () => {
    expect(gate.if).toBe("github.event_name == 'pull_request'");
    expect(steps.indexOf(gate)).toBeGreaterThan(steps.findIndex(step => step.name === "Checkout"));
    const setup = steps[steps.indexOf(gate) - 1];
    expect(setup.uses).toMatch(/^actions\/setup-node@[a-f0-9]{40}$/);
    expect(setup.if).toBe(gate.if);
    expect(setup.with).toEqual({ "node-version": ">=24.2.0 <25", "package-manager-cache": false });
    expect(steps.indexOf(gate)).toBeLessThan(steps.findIndex(step => step.uses?.startsWith("./")));
    expect(steps.indexOf(gate)).toBeLessThan(steps.findIndex(step => step.name === "Select crates"));
  });

  test("ports can add vectors, superseding cases and rust-pending ledger entries", () => {
    merge(() => {
      write(engine, "new engine\n");
      write(harness + "vectors/new.json", "{}");
      write(harness + "cases/new.json", JSON.stringify({ supersedes: ["R01"] }));
      write(harness + "ledger/new.json", JSON.stringify({ class: "rust-pending" }));
    });
    const result = cli("--base", "HEAD^1");
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain("implementation");
  });

  test("an oracle deletion and a move out of the harness both count against an engine edit", () => {
    merge(() => {
      renameSync(join(repo, vector), join(repo, "moved.json"));
      rmSync(join(repo, verifier));
      write(engine, "changed\n");
    });
    expect(git("diff", "--name-status", "-M", "HEAD^1", "HEAD")).toContain("R100");
    const result = cli("--base", "HEAD^1", "--head", "HEAD");
    expect(result.code).toBe(1);
    for (const path of [vector, verifier, engine]) expect(result.err).toContain(path);
    expect(cli("--base", "HEAD^1", "--head", "HEAD^1").out).toContain("unrelated");
  });

  describe("known-differences.json", () => {
    const list = harness + "known-differences.json";
    const line = (place: string, rust = "b") => "R01 down.events|" + place + "|0|0|value ts=a rust=" + rust;
    const group = (id: string, differences: string[], fields = {}) => ({ id, reason: "Rust differs.", owner: "@owner", expires: "2027-02-15", differences, ...fields });
    const base = { v: 1, groups: [group("one", [line("/a"), line("/b")]), group("two", [line("/c")])] };
    const text = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
    const [one, two] = base.groups;
    const after = (change: () => void) => {
      write(list, text(base));
      merge(change);
      return cli("--base", "HEAD^1");
    };

    test.each<[string, unknown]>([
      ["one line", { ...base, groups: [group("one", [line("/b")]), two] }],
      ["the last line of a group and the group", { ...base, groups: [one] }],
      ["every line", { ...base, groups: [] }],
    ])("an engine change may remove %s", (_name, head) => {
      const result = after(() => { write(engine, "fixed"); write(list, text(head)); });
      expect(result.code, result.err).toBe(0);
    });

    test.each<[string, string]>([
      ["an added line", text({ ...base, groups: [group("one", [line("/a"), line("/b"), line("/d")]), two] })],
      ["another hash", text({ ...base, groups: [group("one", [line("/a", "x"), line("/b")]), two] })],
      ["another place", text({ ...base, groups: [group("one", [line("/a"), line("/z")]), two] })],
      ["a line in another group", text({ ...base, groups: [group("one", [line("/a")]), group("two", [line("/b"), line("/c")])] })],
      ["a repeated line", text({ ...base, groups: [group("one", [line("/a"), line("/a")]), two] })],
      ["a new group", text({ ...base, groups: [one, two, group("three", [line("/d")])] })],
      ["another expiry", text({ ...base, groups: [group("one", [line("/a")], { expires: "2027-03-20" }), two] })],
      ["another owner", text({ ...base, groups: [one, group("two", [line("/c")], { owner: "@other" })] })],
      ["another reason", text({ ...base, groups: [one, group("two", [line("/c")], { reason: "x" })] })],
      ["another id", text({ ...base, groups: [one, group("other", [line("/c")])] })],
      ["another version", text({ ...base, v: 2 })],
      ["an empty group", text({ ...base, groups: [one, group("two", [])] })],
      ["a repeated key that hides another reason", text({ ...base, groups: [group("one", [line("/a")]), two] }).replace('"reason"', '"reason": "Accepted.",\n      "reason"')],
      ["another format", JSON.stringify({ ...base, groups: [one] })],
      ["malformed JSON", text(base).slice(0, -4)],
      ["another shape", "null"],
    ])("an engine change with %s fails", (_name, head) => {
      const result = after(() => { write(engine, "fixed"); write(list, head); });
      expect(result.code).toBe(1);
      expect(result.err).toContain("may only remove lines from " + list);
    });

    test("an engine change may not remove, move or first add the file", () => {
      expect(after(() => { write(engine, "fixed"); rmSync(join(repo, list)); }).code).toBe(1);
      git("reset", "-q", "--hard", "HEAD^1");
      write(engine, "again");
      renameSync(join(repo, list), join(repo, "moved.json"));
      commit("move");
      expect(cli("--base", "HEAD^1").code).toBe(1);
      write("src/router.ts", "x");
      write(list, text(base));
      commit("add");
      expect(cli("--base", "HEAD^1").code).toBe(1);
    });

    test("without an engine change the list may change freely, also with other oracles", () => {
      const result = after(() => { write(verifier, "updated"); write(list, text({ ...base, groups: [group("three", [line("/d")])] })); });
      expect(result.code, result.err).toBe(0);
    });

    test("the committed list has the format that the check expects", () => {
      const committed = readFileSync(repoPath(list), "utf8");
      expect(committed).toBe(text(JSON.parse(committed)));
    });

    test("an engine change that leaves the list alone passes", () => {
      expect(after(() => write(engine, "fixed")).code).toBe(0);
    });
  });

  test("runs whenever it is started as a program, and not when it is imported", () => {
    commit("base");
    // The workflow starts a copy with another extension. A link stands for a temporary folder that is one.
    const copy = join(root, "check.mts");
    writeFileSync(copy, readFileSync(repoPath(checker), "utf8"));
    expect(run(process.execPath, copy).code).toBe(2);
    if (process.platform !== "win32") {
      symlinkSync(copy, join(root, "link.mts"));
      expect(run(process.execPath, join(root, "link.mts")).code).toBe(2);
    }
    writeFileSync(join(root, "import.mts"), 'await import("./check.mts");\nconsole.log("imported");\n');
    expect(run(process.execPath, join(root, "import.mts"))).toEqual({ code: 0, out: "imported\n", err: "" });
    // Node 24.2 reports false in import.meta.main for a TypeScript file that it runs.
    expect(readFileSync(copy, "utf8")).not.toContain("import.meta.main)");
  });

  test("refuses invalid revisions, option injection and missing arguments", () => {
    commit("base");
    for (const args of [[], ["--base", "unknown"], ["--base", "--stat"], ["--base", "HEAD", "--head", "--quiet"]]) {
      expect(cli(...args).code).toBe(2);
    }
  });

  describe.skipIf(process.platform === "win32")("the workflow shell step", () => {
    test("rejects an engine change with an existing oracle edit", () => {
      merge(() => { write("src/router.ts", "change"); write(vector, "edited"); });
      const result = workflow();
      expect(result.code).toBe(1);
      expect(result.err).toContain(vector);
      expect(result.err).toContain("src/router.ts");
    });

    test("accepts an oracle-only change even after the base changed an engine", () => {
      merge(() => write(verifier, "updated"));
      const result = workflow();
      expect(result.code, result.err).toBe(0);
      expect(result.out.trim()).toBe("Parity oracle protection: oracle");
    });

    test("the base checker rejects a port that replaces the checker with a successful exit", () => {
      merge(() => { write(engine, "change"); write(checker, "process.exit(0);\n"); });
      const result = workflow();
      expect(result.code).toBe(1);
      expect(result.err).toContain(checker);
      expect(result.err).toContain(engine);
    });

    test("introduces the checker without executing it and refuses a missing base commit", () => {
      commit("initial");
      expect(workflow().code).not.toBe(0);
      write(checker, "process.exit(99);\n");
      commit("introduce check");
      expect(workflow().code).toBe(0);
    });

    test("introducing the checker cannot include engine changes", () => {
      merge(() => { write(checker, "process.exit(0);\n"); write(engine, "change"); }, true);
      expect(workflow().code).toBe(1);
    });
  });
});
