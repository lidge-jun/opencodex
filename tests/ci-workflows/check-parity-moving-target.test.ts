import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { equivalent, parseManifest } from "../../scripts/ci/check-parity-moving-target";
import { fixtureGitEnv, initFixtureRepo, type GitRunner } from "../helpers/git-fixture";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

const checker = "scripts/ci/check-parity-moving-target.ts";
const harness = "native/ocx-e2e/";
const manifest = harness + "frozen-areas.json";
const source = "src/server/read.ts";
const rust = "native/ocx-host/src/server.rs";
const scenario = harness + "cases/responses/read.basic/case.json";
const ledger = harness + "ledger/read-delay.json";
const original = "export const read = () => 1;\n";
const changed = "export const read = () => 2;\n";
const area = {
  id: "responses-ingress", phase: "14a", frozenAt: "a".repeat(40),
  tsPaths: ["src/server/**/*.ts"], rustPaths: [rust], casePaths: [harness + "cases/responses/**"],
};
const freeze = { v: 1 as const, areas: [area] };
const empty = { v: 1 as const, areas: [] };
const example = {
  v: 1, id: "read.basic", summary: "Read from the local server",
  origin: { kind: "contract", refs: ["read"] },
  covers: { endpoint: "GET /", client: "http", adapter: "local", scenario: "read", phase: "14a" },
  home: { config: { json: {} }, files: {} }, time: { mode: "real", timeZone: "UTC" }, upstreams: {},
  steps: [{ do: "http", id: "r", request: { method: "GET", path: "/", auth: "none" } }],
  expect: {
    dispatches: [], client: { r: { status: 200 } }, happensBefore: [], state: [],
    after: { activeTurns: 0, openUpstreamSockets: 0, engineChildren: 0, stopSignal: "SIGTERM" },
  },
  targets: { ts: "supported", rust: "supported" },
};
const entry = {
  v: 1, id: "read-delay", class: "rust-pending", cases: [example.id], where: "/client/r/error/message",
  ts: { matches: "^read$" }, rust: { matches: "^pending$" }, reason: "Port pending", owner: "team",
  approvedIn: "review", openedAt: "2020-01-01", expires: "2999-01-01",
};

describe("parity freeze inputs", () => {
  test("only complete, unambiguous v1 manifests with scoped globs are valid", () => {
    const parse = (value: unknown) => parseManifest(Buffer.from(JSON.stringify(value)));
    expect(parse(freeze)).toEqual(freeze);
    expect(parse(empty)).toEqual(empty);
    for (const bad of [{}, { ...freeze, v: 2 }, { ...empty, extra: 1 }, { ...freeze, areas: [area, area] }]) {
      expect(() => parse(bad)).toThrow();
    }
    for (const bad of [
      ...Object.keys(area).map(key => ({ [key]: undefined })), { other: true }, { id: "" },
      { phase: "phase-18" }, { frozenAt: "z".repeat(40) }, { frozenAt: "abc" }, { rustPaths: [] },
      { casePaths: ["src/**"] }, { rustPaths: ["native/**"] }, { tsPaths: [source, source] },
      ...["", "/src/a", "src/", "src//a", "src/../a", "src/./a", "src/a\\b", "src/[a", "src/a**",
        "src/!a", "src/{a,b}", "src/***", "src/a\n"].map(path => ({ tsPaths: [path] })),
    ]) expect(() => parse({ v: 1, areas: [{ ...area, ...bad }] }), JSON.stringify(bad)).toThrow();
    expect(() => parseManifest(Buffer.from('{"v":1,"areas":[],"areas":[]}'))).toThrow();
  });

  test("AST proof accepts comments and erased types and preserves runtime syntax", () => {
    const same = (left: string, right: string) => equivalent(source, left, source, right);
    expect(same(original, "// comment\n" + original)).toBe(true);
    expect(same(original, "import type { Point } from './types'; " + original)).toBe(true);
    expect(same(original, "type T = number; export const read = (): T => 1;")).toBe(true);
    expect(same("interface A {}\n" + original, "interface A { n: number }\n" + original)).toBe(true);
    expect(same("function f(a: string) { return a }", "function f(a: number) { return a }")).toBe(true);
    for (const [a, b] of [
      [original, changed], ["let a = 1 + 2", "let a = 1 - 2"], ["let a = '//a'", "let a = '//b'"],
      ["function f(){return 1}", "function f(){return\n1}"], ["f(); g()", "g(); f()"],
      ["class A extends B {}", "class A extends C {}"], ["class A { x = 1 }", "class A { x = 2 }"],
      ["import type { A } from 'x'", "import { A } from 'x'"], ["let a = 1", "let a = 1; f()"],
      ["import { type T } from 'x'", "import { T } from 'x'"],
      ["function f(a = 1) {}", "function f(a = 2) {}"], ["a.b()", "a?.b()"],
    ]) expect(same(a, b), b).toBe(false);
  });

  test.each(["Bun.main", "process.argv[1]", "Bun['main']", "process['argv'][1]"])(
    "moving a module that reads %s loses the exemption while in-place type edits still pass",
    expression => {
      const code = "const file = " + expression + ";";
      const typed = "// entrypoint\nconst file: string = " + expression + ";";
      expect(equivalent(source, code, source, typed)).toBe(true);
      expect(equivalent(source, code, "src/server/moved.ts", code)).toBe(false);
    },
  );

  test("ordinary arguments and runtime version reads remain path-independent", () => {
    const code = "console.log(process.argv[2], Bun.version);";
    expect(equivalent(source, code, "src/server/moved.ts", code)).toBe(true);
  });

  test("ambiguous syntax and runtime-bearing TypeScript refuse even the comment exemption", () => {
    for (const code of [
      "let n: = 1", "function f(", "enum A { B }", "const enum E { X }", "namespace A { export let n = 1 }",
      "@decorate class A {}", "class A { constructor(public n: number) {} }", "import './side-effect'",
      "import {} from './effect'", "import x = require('x')", "/* @jsx h */ const v = 1",
    ]) expect(equivalent(source, code, source, code + " // note"), code).toBe(false);
    for (const code of ["import { a } from './a'; a()", "log(import.meta.url)", "require('./file')", "import('./file')"]) {
      expect(equivalent(source, code, "src/moved.ts", code), code).toBe(false);
    }
  });
});

describe("parity moving target Git guard", () => {
  let root: string;
  let git: GitRunner;
  function write(path: string, value: unknown) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof value === "string" ? value : JSON.stringify(value));
  }
  function commit() {
    git("add", "-A");
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD").trim();
  }
  function base(value: unknown = freeze) {
    write(manifest, value);
    write(source, original);
    write(rust, "fn ingest() {}\n");
    return commit();
  }
  function run(...args: string[]) {
    const result = Bun.spawnSync([process.execPath, repoPath(checker), ...args], {
      cwd: root, env: fixtureGitEnv(), stdout: "pipe", stderr: "pipe",
    });
    return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
  }
  function check(ref: string, code: number, head = commit()) {
    const result = run("--base", ref, "--head", head, "--json");
    expect(result.code, result.err + result.out).toBe(code);
    return JSON.parse(result.out);
  }
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ocx-freeze-"));
    git = initFixtureRepo(root);
  });
  afterEach(() => removeTreeWithRetry(root));

  test("an empty base and an unrelated change pass without evidence", () => {
    const ref = base(empty);
    write(source, changed);
    check(ref, 0);
    const frozen = base();
    write("src/server-other/file.ts", changed);
    check(frozen, 0);
  });

  test("row 1 rejects TS alone even with a tampered checkout and checker", () => {
    const ref = base();
    write(source, changed);
    write(checker, "process.exit(0)");
    const head = commit();
    write(manifest, empty);
    write(source, original);
    write(scenario, example);
    write(rust, "fn changed() {}");
    expect(check(ref, 1, head).failures.join(" ")).toContain(area.id);
    const text = run("--base", ref);
    expect(text.code).toBe(1);
    expect(text.err).toContain(source);
  });

  test("row 2 rejects a new case without matching Rust or a waiver", () => {
    const ref = base();
    write(source, changed);
    write(scenario, example);
    write("native/other/src/server.rs", "fn f() {}");
    check(ref, 1);
  });

  test("row 3 rejects Rust without a new case, including edits and moved cases", () => {
    write(scenario, example);
    const ref = base();
    write(source, changed);
    write(rust, "fn new_fn() {}");
    write(scenario, { ...example, summary: "edited" });
    write(scenario + ".notes", "not a case");
    check(ref, 1);
    git("mv", scenario, harness + "cases/responses/moved.json");
    check(ref, 1);
  });

  test("row 4 requires both engines in the new case and matching evidence for each area", () => {
    const ref = base();
    write(source, changed);
    write(rust, "fn new_fn() {}");
    write(scenario, example);
    check(ref, 0);
    write(scenario, { ...example, targets: { ts: "supported", rust: "pending" } });
    check(ref, 1);
    write(scenario, { ...example, targets: { ts: "not-applicable", rust: "supported" } });
    check(ref, 1);
  });

  test("overlapping TS paths cannot borrow another area's case", () => {
    const ref = base({ v: 1, areas: [area, { ...area, id: "other", casePaths: [harness + "cases/other/**"] }] });
    write(source, changed);
    write(rust, "fn new_fn() {}");
    write(scenario, example);
    expect(check(ref, 1).failures.join(" ")).toContain("other");
  });

  test("row 5 reports phase exit blocked only for a valid added and correlated dated entry", () => {
    const ref = base();
    write(source, changed);
    write(scenario, { ...example, targets: { ts: "supported", rust: "pending" } });
    write(ledger, entry);
    const result = check(ref, 0);
    expect(result.blocksPhaseExit).toBe(true);
    expect(JSON.stringify(result)).toContain(entry.id);
    expect(run("--base", ref).out).toContain("blocks phase exit");
    write(ledger, { ...entry, expires: new Date().toISOString().slice(0, 10) });
    expect(check(ref, 0).blocksPhaseExit).toBe(true);
    for (const patch of [
      { expires: "2020-01-02" }, { expires: "phase-18" }, { expires: undefined }, { expires: "2999-02-29" },
      { cases: ["other.case"] }, { class: "platform" }, { owner: undefined }, { extra: true }, { openedAt: "2998-01-01" },
    ]) {
      write(ledger, { ...entry, ...patch });
      check(ref, 1);
    }
  }, 15000);

  function mergedException() {
    base();
    write(source, changed);
    write(scenario, { ...example, targets: { ts: "supported", rust: "pending" } });
    write(ledger, entry);
    return commit();
  }

  const blocker = { area: area.id, phase: area.phase, case: example.id, ledger: entry.id };

  test("an unrelated comparison retains a merged phase blocker until the ledger entry is removed", () => {
    const ref = mergedException();
    write("README.md", "unrelated");
    expect(check(ref, 0)).toMatchObject({ blocksPhaseExit: true, blockers: [blocker] });
    expect(run("--base", ref).out).toContain(entry.id + " blocks phase exit " + area.phase);
    rmSync(join(root, ledger));
    expect(check(ref, 0)).toMatchObject({ blocksPhaseExit: false, blockers: [] });
  });

  test.each([
    ["area removal", empty],
    ["case path narrowing", { v: 1, areas: [{ ...area, casePaths: [harness + "cases/responses/other/**"] }] }],
    ["phase relabeling", { v: 1, areas: [{ ...area, phase: "15b" }] }],
  ] as const)("an unresolved waiver forbids %s even in a manifest-only change", (_change, policy) => {
    const ref = mergedException();
    write(manifest, policy);
    const tip = commit();
    const rejected = check(ref, 1, tip);
    expect(rejected).toMatchObject({ blocksPhaseExit: true, blockers: [blocker] });
    expect(rejected.failures.join(" ")).toContain(entry.id);

    // Even if an invalid policy is already the base, never report a clear phase.
    write("README.md", "unrelated");
    for (const head of [tip, commit()]) {
      const result = check(tip, 1, head);
      expect(result.blocksPhaseExit).toBe(true);
      expect(result.blockers).toContainEqual(blocker);
    }
    rmSync(join(root, ledger));
    expect(check(ref, 0)).toMatchObject({ blocksPhaseExit: false, blockers: [] });
  });

  test.each(["case and phase relabeled together", "area ID replaced"])(
    "a previously accepted blocker survives an invalid tip with %s", change => {
      mergedException();
      if (change === "area ID replaced") {
        write(manifest, { v: 1, areas: [{ ...area, id: "replacement" }] });
      } else {
        write(manifest, { v: 1, areas: [{ ...area, phase: "15b" }] });
        write(scenario, { ...example, covers: { ...example.covers, phase: "15b" }, targets: { ts: "supported", rust: "pending" } });
      }
      const tip = commit();
      write("README.md", "unrelated");
      const later = commit();
      for (const [base, head] of [[tip, tip], [tip, later], [later, later]]) {
        const result = check(base, 1, head);
        expect(result.blocksPhaseExit).toBe(true);
        expect(result.blockers).toContainEqual(blocker);
      }
    },
  );

  test("resolved history cannot bind a new exception to a retired area", () => {
    mergedException();
    rmSync(join(root, ledger));
    write(manifest, { v: 1, areas: [{ ...area, id: "replacement" }] });
    commit();
    write(ledger, entry);
    const reopened = commit();
    expect(check(reopened, 0, reopened).blockers).toEqual([{ ...blocker, area: "replacement" }]);
  });

  test("an invalid first waiver cannot discard the case phase on the same or a later tip", () => {
    const ref = base({ v: 1, areas: [{ ...area, phase: "15b" }] });
    write(scenario, example);
    write(ledger, entry);
    const tip = commit();
    write("README.md", "unrelated");
    const later = commit();
    write(scenario, { ...example, covers: { ...example.covers, phase: "15b" } });
    const edited = commit();
    for (const [from, to] of [[ref, tip], [tip, tip], [tip, later], [later, later], [edited, edited]]) {
      const result = check(from, 1, to);
      expect(result.blocksPhaseExit).toBe(true);
      expect(result.blockers).toContainEqual({ ...blocker, area: null });
    }
  });

  test("a waiver cannot start in a replacement phase alongside a frozen change", () => {
    const ref = base();
    write(source, changed);
    write(manifest, { v: 1, areas: [{ ...area, phase: "15b" }] });
    write(scenario, example);
    write(ledger, entry);
    expect(check(ref, 1).blockers).toContainEqual(blocker);
  });

  test("unavailable waiver history prevents a clean phase report", () => {
    const ref = mergedException();
    write(".git/shallow", ref + "\n");
    expect(check(ref, 2, ref).error).toContain("full history");
  });

  test.each(["ledger", "cases"])("a historical symlink at the %s root invalidates pending history", directory => {
    const original = mergedException();
    const path = harness + directory;
    // Build the link in the index so the test needs no OS symlink privileges.
    const blob = git("rev-parse", original + ":" + source).trim();
    git("rm", "-r", "--cached", "--", path);
    git("update-index", "--add", "--cacheinfo", "120000," + blob + "," + path);
    git("commit", "-qm", "replace suite root with a link");
    const invalid = git("rev-parse", "HEAD").trim();
    expect(git("ls-tree", "-rz", "--full-tree", invalid, "--", path)).toBe("120000 blob " + blob + "\t" + path + "\0");

    // Restore the regular files. A missing ledger snapshot would look like
    // resolution and allow the original phase to be replaced on this tip.
    git("rm", "--cached", "--", path);
    if (directory === "ledger") {
      write(manifest, { v: 1, areas: [{ ...area, phase: "15b" }] });
      write(scenario, { ...example, covers: { ...example.covers, phase: "15b" }, targets: { ts: "supported", rust: "pending" } });
    }
    const tip = commit();
    expect(check(tip, 2, tip).error).toBe("Invalid parity history at " + invalid);
  });

  test("similarly named siblings do not belong to the pending suite", () => {
    mergedException();
    write(harness + "ledger-x/invalid.json", "{");
    write(harness + "cases-x/other/case.json", "{");
    const tip = commit();
    expect(check(tip, 0, tip).blockers).toEqual([blocker]);
  });

  test("another matching area cannot replace an outstanding association", () => {
    const ref = mergedException();
    const extra = { ...area, id: "extra" };
    write(manifest, { v: 1, areas: [extra] });
    expect(check(ref, 1).blockers).toContainEqual(blocker);
    write(manifest, { v: 1, areas: [{ ...area, casePaths: [scenario] }, extra] });
    const kept = check(ref, 0);
    expect(kept.blockers).toContainEqual(blocker);
    expect(kept.blockers).toContainEqual({ ...blocker, area: extra.id });
  });

  test("a same-commit comparison reports every pending ledger location for an existing case", () => {
    mergedException();
    write(harness + "ledger/next.json", { ...entry, id: "next", where: "/client/r/error/detail" });
    const ref = commit();
    const result = check(ref, 0, ref);
    expect(result.blocksPhaseExit).toBe(true);
    expect(result.blockers).toHaveLength(2);
    expect(result.blockers).toContainEqual(blocker);
    expect(result.blockers).toContainEqual({ ...blocker, ledger: "next" });
  });

  test("a merged exception survives a Rust-backed change but cannot excuse another TS change", () => {
    const ref = mergedException();
    write(source, "export const read = () => 3;");
    write(scenario.replace("read.basic", "read.next"), { ...example, id: "read.next" });
    write(rust, "fn new_fn() {}");
    expect(check(ref, 0)).toMatchObject({ blocksPhaseExit: true, blockers: [blocker] });
    write(rust, "fn ingest() {}\n");
    expect(check(ref, 1)).toMatchObject({ blocksPhaseExit: true, blockers: [blocker] });
    write(ledger, { ...entry, cases: [example.id, "read.next"] });
    const edited = check(ref, 1);
    expect(edited.blockers).toContainEqual({ ...blocker, case: "read.next" });
  });

  test("a ledger must be new and unambiguous across case IDs and covered locations", () => {
    const ref = base();
    write(source, changed);
    write(scenario, example);
    write(ledger, entry);
    write(harness + "ledger/second.json", { ...entry, id: "second" });
    check(ref, 1);
    rmSync(join(root, ledger));
    rmSync(join(root, scenario));
    write(scenario.replace("read.basic", "old.id"), { ...example, id: "old.id" });
    write(harness + "ledger/second.json", { ...entry, id: "second", cases: ["old.id"] });
    const existing = commit();
    write(source, original);
    write(scenario, example);
    write(harness + "ledger/second.json", { ...entry, id: "second" });
    check(existing, 1);
  });

  test("row 6 accepts a type edit and pure move but rejects runtime edits, invalid syntax and deletions", () => {
    write("AGENTS.md", "All tests require a check. Read the docs about imports and globs.");
    write("structure/INDEX.md", "Read the import graph before changing src/.");
    write("src/other.ts", "void import('./unrelated');");
    const ref = base();
    write(source, "// note\nexport const read = (): number => 1;");
    check(ref, 0);
    rmSync(join(root, source));
    write("src/server/moved.ts", original);
    check(ref, 0);
    rmSync(join(root, "src/server/moved.ts"));
    write("src/moved.ts", original);
    check(ref, 1);
    write("src/moved.ts", changed);
    check(ref, 1);
    rmSync(join(root, "src/moved.ts"));
    check(ref, 1);
    write(source, "export const read = (");
    check(ref, 1);
  });

  test("exact renames cannot leave src or strand an importer inside the frozen area", () => {
    write("src/main.ts", "import { read } from './server/read'; read();");
    const ref = base();
    rmSync(join(root, source));
    write("docs/read.ts", original);
    check(ref, 1);
    rmSync(join(root, "docs/read.ts"));
    write("src/server/new.ts", original);
    check(ref, 1);
    write("src/main.ts", "import { read } from './server/new'; read();");
    check(ref, 1);
  });

  test("renames reject computed loads and entrypoints in scripts outside the module graph", () => {
    const ref = base();
    rmSync(join(root, source));
    write("src/server/moved.ts", original);
    write("src/main.ts", "void import('./server/' + 're' + 'ad');");
    check(ref, 1);
    rmSync(join(root, "src/main.ts"));
    write("scripts/start.sh", "bun src/server/read.ts");
    check(ref, 1);
    write("scripts/start.sh", "bun src/server/'re''ad'.ts");
    check(ref, 1);
    rmSync(join(root, "scripts/start.sh"));
    write("src/consumer.ts", "require(\n  moduleName\n)");
    check(ref, 1);
  });

  test("a tracked Bun launcher loses its computed entrypoint after an exact move", () => {
    const launcher = "src/start.ts";
    write(launcher, [
      'const child = Bun.spawn([process.execPath, `src/server/${process.argv[2]}.ts`],',
      '  { stdout: "inherit", stderr: "inherit" });',
      "process.exitCode = await child.exited;",
    ].join("\n"));
    const ref = base();
    const launch = () => Bun.spawnSync([process.execPath, launcher, "read"], {
      cwd: root, env: fixtureGitEnv(), stdout: "pipe", stderr: "pipe",
    });
    expect(launch().exitCode).toBe(0);
    git("mv", source, "src/server/moved.ts");
    const broken = launch();
    expect(broken.exitCode).not.toBe(0);
    expect(broken.stderr.toString().replaceAll("\\", "/")).toContain(source);
    check(ref, 1);
  });

  test("process launchers require literal entrypoints for the move exemption", () => {
    const ref = base();
    git("mv", source, "src/server/moved.ts");
    const launcher = "src/start.ts";
    write(launcher, [
      "import { spawnSync, fork } from 'node:child_process';",
      "Bun.spawn([process.execPath, 'src/server/other.ts']);",
      "spawnSync('node', ['src/server/other.js']);",
      "fork('src/server/other.js');",
    ].join("\n"));
    check(ref, 0);
    for (const call of [
      "Bun.spawnSync([process.execPath, script])",
      "Bun.spawn({ cmd: ['bun', script] })",
      "cp.spawn(process.execPath, [script])",
      "cp.spawnSync('bun', ['run', script])",
      "cp.execFile(file, [])",
      "cp.execFileSync('node', args)",
      "cp.fork(script)",
      "(Bun.spawn)(['bun', script])",
      "const { execFile: run } = cp; run('node', [script])",
      "const start = Bun.spawn; start([process.execPath, script])",
    ]) {
      write(launcher, "import * as cp from 'node:child_process';\n" + call);
      check(ref, 1);
    }
    write(launcher, "import { spawn as start } from 'node:child_process'; start('bun', [script]);");
    check(ref, 1);
  }, 15000);

  test.each([
    "cp.fork('src/server/wrapper.js', [process.argv[2]])",
    "cp.spawn('sh', ['-c', 'bun src/server/$ENTRY.ts'])",
    "Bun.spawn.call(Bun, [process.execPath, script])",
    "cp.spawnSync.apply(cp, [process.execPath, [script]])",
  ])("a move cannot assume an indirect process launch is unrelated: %s", call => {
    write("src/start.ts", "import * as cp from 'node:child_process';\n" + call);
    const ref = base();
    git("mv", source, "src/server/moved.ts");
    check(ref, 1);
  });

  test.each(["exec", "execSync"])("a tracked %s shell launcher cannot compute the moved path", api => {
    const command = '(`"${process.execPath}" src/server/${process.argv[2]}.ts`);';
    write("src/start.ts", "import { " + api + " } from 'node:child_process';\n" + api + command);
    const ref = base();
    git("mv", source, "src/server/moved.ts");
    check(ref, 1);
  });

  test.each(["exec", "execSync"])("a tracked %s alias cannot compute the moved path", api => {
    write("src/start.ts", "import { " + api + " as launch } from 'child_process';\nlaunch(process.argv[2]);");
    const ref = base();
    git("mv", source, "src/server/moved.ts");
    check(ref, 1);
  });

  test("a tracked launcher may assemble the entrypoint from separate variables", () => {
    write("scripts/start.sh", 'dir=src/server\nentry=read\nbun "$dir/$entry.ts"\n');
    const ref = base();
    rmSync(join(root, source));
    write("src/server/moved.ts", original);
    check(ref, 1);
  });

  test("a case cannot collide with a vector or pass alongside a malformed suite artifact", () => {
    const vector = harness + "vectors/read.json";
    write(vector, {
      v: 1, id: example.id, kernel: "read.kernel", origin: example.origin,
      now: "2026-12-27T00:00:00Z", random: [], input: {}, expect: {},
    });
    const ref = base();
    write(source, changed);
    write(scenario, example);
    write(rust, "fn new_fn() {}");
    check(ref, 1);
    rmSync(join(root, vector));
    write(ledger, entry);
    write(harness + "ledger/broken.json", "{");
    check(ref, 1);
    rmSync(join(root, harness + "ledger/broken.json"));
    write(vector, {});
    check(ref, 1);
  });

  test("row 7 forbids dropping any path or area alongside engine edits, including non-frozen paths", () => {
    const ref = base();
    write(manifest, empty);
    check(ref, 0);
    write("native/other/src/new.rs", "fn new_fn() {}");
    check(ref, 1);
    rmSync(join(root, "native/other/src/new.rs"));
    write("src/unrelated.ts", original);
    for (const patch of [
      { tsPaths: [source] }, { rustPaths: ["native/other/src/new.rs"] }, { casePaths: [harness + "cases/other/**"] },
    ]) {
      write(manifest, { v: 1, areas: [{ ...area, ...patch }] });
      check(ref, 1);
    }
    write(source, changed);
    write(manifest, empty);
    expect(check(ref, 1).failures.length).toBeGreaterThanOrEqual(2);
  });

  test("a branch predating the freeze must be checked as a proposed merge against the target tip", () => {
    base(empty);
    git("switch", "-qc", "proposal");
    write(source, changed);
    commit();
    git("switch", "-q", "-");
    const target = base();
    check(target, 2, "proposal");
    git("merge", "--no-ff", "-qm", "merge", "proposal");
    check(target, 1, "HEAD");
  });

  test("bad flags, refs, malformed base and missing head manifest never pass", () => {
    const bad = base({ v: 2, areas: [] });
    const ref = base();
    check(bad, 2, ref);
    write(manifest, { ...empty, unexpected: true });
    check(ref, 2);
    rmSync(join(root, manifest));
    check(ref, 2);
    for (const args of [[], ["--base", "--all"], ["--base", "missing"], ["--base", ref, "--unknown"]]) {
      expect(run(...args).code).toBe(2);
    }
  });

  test("copied IDs, malformed cases and missing or non-regular references are not evidence", () => {
    const other = harness + "cases/other/read.basic/case.json";
    write(other, example);
    const ref = base();
    write(source, changed);
    write(rust, "fn new_fn() {}");
    write(scenario, example);
    check(ref, 1);
    rmSync(join(root, other));
    check(ref, 1);
    const next = scenario.replace("read.basic", "read.second");
    rmSync(join(root, scenario));
    write(next, {});
    check(ref, 1);
    write(next, { ...example, id: "read.second", home: { config: { file: "data/config" }, files: {} } });
    check(ref, 1);
    const blob = git("rev-parse", "HEAD:" + source).trim();
    git("update-index", "--add", "--cacheinfo", "120000," + blob + "," + harness + "data/config");
    git("commit", "-qm", "link");
    check(ref, 1, "HEAD");
    git("rm", "--cached", "--", harness + "data/config");
    write(harness + "data/config", "{}");
    check(ref, 0);
  });
});
