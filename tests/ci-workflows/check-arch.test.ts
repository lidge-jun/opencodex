/** Reachability from production entrypoints (scripts/check-arch.ts). */
import { describe, expect, test } from "bun:test";
import {
  checkArchitecture, exceptionProblem, loadConfiguration, reachableFrom, references, repositoryTree, resolveReference,
  type Entrypoints, type Exception, type Tree,
} from "../../scripts/check-arch";
import { DECLARATION, parsedImports } from "../../scripts/ci/affected-tests";
import { repoRoot } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

const TODAY = "2026-12-27";
const ENTRYPOINTS: Entrypoints = {
  roots: [{ path: "src/main.ts", kind: "cli", declaredIn: "package.json", reference: "src/main.ts" }],
  loadedByPath: [],
};
const BASE = { "package.json": '{ "start": "bun src/main.ts" }', "src/main.ts": 'import { used } from "./used";', "src/used.ts": "" };
const tree = (files: Record<string, string>): Tree => ({ paths: new Set(Object.keys(files)), read: path => files[path]! });
const check = (files: Record<string, string>, exceptions: Exception[] = [], entrypoints = ENTRYPOINTS) =>
  checkArchitecture(tree({ ...BASE, ...files }), entrypoints, { phases: {}, exceptions }, TODAY).failures;
const exception = (path: string, expiresAt = "2027-01-10"): Exception => ({ path, issue: "#1", owner: "someone", expiresAt });

describe("reachability", () => {
  test("a tree whose modules are all loaded passes", () => {
    expect(check({})).toEqual([]);
  });

  test("a module nothing loads fails, and so does the module only it loads", () => {
    expect(check({ "src/new.ts": 'import "./new-helper";', "src/new-helper.ts": "" })).toEqual([
      "src/new-helper.ts is not reachable from any production entrypoint",
      "src/new.ts is not reachable from any production entrypoint",
    ]);
  });

  test("tests and the classic dashboard do not make a module reachable", () => {
    const files = {
      "src/tested.ts": "", "tests/a/tested.test.ts": 'import "../../src/tested";',
      "gui/src/old.ts": "", "gui/classic/src/App.tsx": 'import "../../src/old";', "gui/tests/old.test.ts": 'import "../src/old";',
    };
    expect(check(files)).toEqual([
      "gui/src/old.ts is not reachable from any production entrypoint",
      "src/tested.ts is not reachable from any production entrypoint",
    ]);
  });

  test("an import in a comment, a string or a template is not an import", () => {
    const source = [
      'import { used } from "./used";', '// import "./dead";', '/* import("./dead") */',
      "const text = 'import \"./dead\"';", "const child = `import \"./dead\"; ${used}`;",
    ].join("\n");
    expect(check({ "src/main.ts": source, "src/dead.ts": "" })).toEqual(["src/dead.ts is not reachable from any production entrypoint"]);
  });

  test("every way production code loads a file is followed", () => {
    const source = [
      'import type { T } from "./types";', 'export * from "./again";', 'const lazy = () => import("./lazy");',
      'const old = require("./old.cjs");', 'type U = import("./named").U;',
      'new Worker(new URL("./worker.ts", import.meta.url));', 'const child = join(import.meta.dir, "child", "run.ts");',
      'new Worker("./direct.ts");', 'const found = import.meta.resolve("./found.ts");', 'const next = resolve(import.meta.dir, "next.ts");',
      'const data = join(dirname(fileURLToPath(import.meta.url)), "data.json");', 'import { m } from "./plain.mjs";', 'import "./used";',
    ].join("\n");
    const files = Object.fromEntries(["types.ts", "again/index.ts", "lazy.ts", "old.cjs", "named.ts", "worker.ts", "child/run.ts",
      "direct.ts", "found.ts", "next.ts", "data.json", "plain.mjs", "plain.d.mts"].map(name => [`src/${name}`, ""]));
    expect(check({ ...files, "src/main.ts": source })).toEqual([]);
  });

  test("the dashboard alias and stylesheet imports resolve", () => {
    const paths = new Set(["gui/src/lib/a.ts", "gui/src/b.css", "src/lib/a.ts"]);
    expect(resolveReference("gui/src/main.tsx", "@/lib/a", paths)).toBe("gui/src/lib/a.ts");
    expect(resolveReference("src/main.ts", "@/lib/a", paths)).toBeNull();
    expect(references("gui/src/a.css", '@import "./b.css";\n/* @import "./c.css"; */')).toEqual(["./b.css"]);
  });

  test("a file loaded by path is reachable only while its loader is", () => {
    const entrypoints = { ...ENTRYPOINTS, loadedByPath: [{ path: "src/child.ts", loadedBy: "src/used.ts" }] };
    expect(check({ "src/used.ts": 'spawn("child.ts")', "src/child.ts": "" }, [], entrypoints)).toEqual([]);
    expect(check({ "src/main.ts": "", "src/used.ts": 'spawn("child.ts")', "src/child.ts": "" }, [], entrypoints)).toEqual([
      "src/child.ts is not reachable from any production entrypoint", "src/used.ts is not reachable from any production entrypoint",
    ]);
  });
});

describe("entrypoints", () => {
  const root = (path: string, declaredIn: string): Entrypoints => ({ ...ENTRYPOINTS, roots: [...ENTRYPOINTS.roots, { path, kind: "script", declaredIn }] });

  test("one that its declaring file no longer names fails", () => {
    expect(check({ "src/extra.ts": "" }, [], root("src/extra.ts", "package.json"))).toEqual([
      'scripts/arch/entrypoints.json: src/extra.ts is no longer started by package.json; it does not contain "extra.ts"',
    ]);
  });

  test("a comment in the declaring module is no proof", () => {
    const entrypoints = { ...ENTRYPOINTS, loadedByPath: [{ path: "src/child.ts", loadedBy: "src/used.ts" }] };
    expect(check({ "src/used.ts": "// child.ts is not started here any more", "src/child.ts": "" }, [], entrypoints)[0]).toContain("is no longer started by src/used.ts");
  });

  test("a missing file, a test, and a declaration by a test or a document fail", () => {
    expect(check({}, [], root("src/gone.ts", "package.json"))[0]).toContain("does not exist");
    expect(check({ "tests/a.test.ts": "" }, [], root("tests/a.test.ts", "package.json"))[0]).toContain("cannot be an entrypoint");
    for (const by of ["tests/a.test.ts", "README.md"]) {
      expect(check({ "src/extra.ts": "", [by]: "extra.ts" }, [], root("src/extra.ts", by))[0]).toContain("must name a tracked production");
    }
  });
});

describe("exceptions", () => {
  test("a dated entry covers one file until its last day", () => {
    const files = { "src/staged.ts": 'import "./staged-too";', "src/staged-too.ts": "" };
    expect(check(files, [exception("src/staged.ts"), exception("src/staged-too.ts", TODAY)])).toEqual([]);
    expect(check(files, [exception("src/staged.ts")])).toEqual(["src/staged-too.ts is not reachable from any production entrypoint"]);
  });

  test("an expired entry fails", () => {
    expect(check({ "src/staged.ts": "" }, [exception("src/staged.ts", "2026-12-26")])).toEqual([
      "scripts/arch/exceptions.json: src/staged.ts expired on 2026-12-26; wire the module in or delete it (#1, someone)",
    ]);
  });

  test("an entry for a reachable, deleted or repeated file fails", () => {
    expect(check({}, [exception("src/used.ts")])[0]).toContain("is not an unreachable production module");
    expect(check({}, [exception("src/gone.ts")])[0]).toContain("does not exist any more");
    expect(check({ "src/staged.ts": "" }, [exception("src/staged.ts"), exception("src/staged.ts")])[0]).toContain("listed twice");
  });

  test.each([
    [{ issue: "" }, "needs a non-empty issue"],
    [{ owner: " " }, "needs a non-empty owner"],
    [{ issue: "later" }, "needs an issue number"],
    [{ issue: "Phase 1" }, null],
    [{ issue: "Phase 2" }, "needs an issue number"],
    [{ expiresAt: "2027-02-30" }, "needs expiresAt as YYYY-MM-DD"],
    [{ expiresAt: "2027-01-26" }, null],
    [{ expiresAt: "2027-01-27" }, "expires more than 30 days from now"],
  ])("%j is checked", (change, problem) => {
    const found = exceptionProblem({ ...exception("src/a.ts"), ...change }, TODAY, { "Phase 1": "described" });
    if (problem === null) expect(found).toBeNull();
    else expect(found).toContain(problem);
  });
});

describe("this repository", () => {
  test("the scan finds every import that Bun's parser finds in reachable production code", () => {
    const repository = repositoryTree(repoRoot());
    const missed: string[] = [];
    let files = 0;
    for (const path of reachableFrom(repository, loadConfiguration(repoRoot()).entrypoints)) {
      if (!/\.(?:[cm]?[jt]s|[jt]sx)$/.test(path) || DECLARATION.test(path)) continue;
      files += 1;
      const source = repository.read(path);
      const found = new Set(references(path, source));
      for (const specifier of parsedImports(path, source)) if (!found.has(specifier)) missed.push(`${path}: ${specifier}`);
    }
    expect(files).toBeGreaterThan(1_000);
    expect(missed).toEqual([]);
  }, SPAWN_BUDGET_MS);
});
