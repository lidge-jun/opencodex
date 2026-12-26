import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { initFixtureRepo, type GitRunner } from "./helpers/git-fixture";
import { removeTreeWithRetry } from "./helpers/remove-tree";
import { repoPath, repoRoot } from "./helpers/repo-root";
import { listTestFiles, planMoves } from "../scripts/test-layout/plan";
import { runMove } from "../scripts/test-layout/move";
import { runVerify } from "../scripts/test-layout/verify";
import * as runnerBun from "../scripts/lib/test-runner-bun";
import { testRunnerBun } from "../package.json";
import {
  anchors,
  currentPath,
  loadLayout,
  readLayoutJson,
  resolveTarget,
  rewriteMetaDirEscapes,
  rewriteSource,
  rewriteSpecifier,
  REWRITE_PREFIXES,
  scanEscapes,
  type Layout,
} from "../scripts/test-layout/schema";

// Independent oracle: the basename -> directory table from devlog 001 §2.D, committed as a
// fixture (optionally split across `test-layout-expected-*.json` shards). The layout guard
// shares the resolver with the mover, so a resolver defect could move a file to the wrong place
// and bless it; this fixture is the second opinion that catches it.
const EXPECTED_BASE_FILENAME = "test-layout-expected.json";
const EXPECTED_SHARD_PATTERN = /^test-layout-expected-[a-z0-9-]+\.json$/;

function loadExpectedFixtures(fixturesDir: string): Record<string, string> {
  const entries = readdirSync(fixturesDir);
  if (!entries.includes(EXPECTED_BASE_FILENAME)) {
    throw new Error(`Missing required expected layout fixture: ${EXPECTED_BASE_FILENAME}`);
  }
  const shardNames = entries.filter(name => EXPECTED_SHARD_PATTERN.test(name)).sort();
  const files = [EXPECTED_BASE_FILENAME, ...shardNames];
  const merged: Record<string, string> = {};
  const seenIn = new Map<string, string>();
  for (const name of files) {
    let parsed: unknown;
    try {
      parsed = readLayoutJson(join(fixturesDir, name));
    } catch (err) {
      throw new Error(`Malformed JSON in ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Expected layout fixture ${name} must be a JSON object`);
    }
    for (const [testName, target] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof target !== "string" || target.trim().length === 0) {
        throw new Error(`Expected layout fixture ${name} has invalid target for ${testName}: must be a non-empty string`);
      }
      const prev = seenIn.get(testName);
      if (prev !== undefined) {
        throw new Error(`Duplicate expected layout entry "${testName}" in ${name} (already defined in ${prev})`);
      }
      seenIn.set(testName, name);
      merged[testName] = target;
    }
  }
  return merged;
}

const EXPECTED = loadExpectedFixtures(repoPath("tests", "fixtures"));

describe("rewriteSpecifier", () => {
  const forms = [
    (s: string) => `import { x } from "${s}";`,
    (s: string) => `import "${s}";`,
    (s: string) => `export { y } from "${s}";`,
    (s: string) => `const m = await import("${s}");`,
    (s: string) => `const p = import("${s}");`,
    (s: string) => `type T = typeof import("${s}");`,
    (s: string) => `const r = require("${s}");`,
    (s: string) => `const u = import.meta.resolve("${s}");`,
    (s: string) => `const f = new URL("${s}", import.meta.url);`,
    (s: string) => `mock.module("${s}", () => ({}));`,
  ];

  test("every declared prefix is rewritten for depth 1 and 2 in every syntax form", () => {
    for (const depth of [1, 2]) {
      const { toTests, toRepo } = anchors(depth);
      for (const { prefix, anchor } of REWRITE_PREFIXES) {
        const spec = `${prefix}thing`;
        const stripped = prefix.startsWith("./") ? prefix.slice(2) : prefix.slice(3);
        const expected = `${anchor === "tests" ? toTests : toRepo}/${stripped}thing`;
        expect(rewriteSpecifier(spec, depth)).toBe(expected);
        for (const form of forms) {
          expect(rewriteSource(form(spec), depth)).toBe(form(expected));
        }
      }
    }
  });

  test("the bare ../ rule does not swallow longer prefixes", () => {
    expect(rewriteSpecifier("../helpers/remove-tree", 1)).toBe("../helpers/remove-tree");
    expect(rewriteSpecifier("../helpers/remove-tree", 2)).toBe("../../helpers/remove-tree");
    expect(rewriteSpecifier("../src/config", 1)).toBe("../../src/config");
    expect(rewriteSpecifier("../", 2)).toBe("../../../");
  });

  test("non-relative and depth-0 specifiers are untouched", () => {
    for (const spec of ["bun:test", "node:fs", "react", "@bufbuild/protobuf", "./sibling"]) {
      expect(rewriteSpecifier(spec, 1)).toBe(spec);
    }
    expect(rewriteSpecifier("../src/x", 0)).toBe("../src/x");
    expect(rewriteSource('import { a } from "bun:test";\nimport { b } from "./sibling";', 2))
      .toBe('import { a } from "bun:test";\nimport { b } from "./sibling";');
  });
});

describe("scanEscapes", () => {
  test("rewriteMetaDirEscapes converts the documented shapes and adds the helper import once", () => {
    const src = [
      'import { join } from "node:path";',
      'import { x } from "../../src/x";',
      '',
      'const a = readFileSync(join(import.meta.dir, "..", "src", "cli", "index.ts"), "utf8");',
      'const b = join(import.meta.dir, "../src/lib/winsw.ts");',
      'const c = copyFileSync(join(import.meta.dir, "helpers", "child.ts"), out);',
      'const d = join(import.meta.dir, "..");',
      'const e = fileURLToPath(new URL("../", import.meta.url));',
      'const f = readFileSync(join(import.meta.dir, "fixtures/x.json"), "utf8");',
      'const g = join(import.meta.dir, "helpers/child.ts");',
      'const local = join(import.meta.dir, ".tmp-x");',
    ].join("\n");
    const { source, rewrites } = rewriteMetaDirEscapes(src, 1);
    expect(rewrites).toBe(7);
    expect(source).toContain('import { fixturePath, helperPath, repoPath, repoRoot } from "../helpers/repo-root";');
    expect(source).toContain('readFileSync(fixturePath("x.json"), "utf8")');
    expect(source).toContain('const g = helperPath("child.ts");');
    expect(source).toContain('readFileSync(repoPath("src", "cli", "index.ts"), "utf8")');
    expect(source).toContain('repoPath("src/lib/winsw.ts")');
    expect(source).toContain('copyFileSync(helperPath("child.ts"), out)');
    expect(source).toContain("const d = repoRoot();");
    expect(source).toContain("const e = repoRoot();");
    expect(source).toContain('join(import.meta.dir, ".tmp-x")');
    expect(scanEscapes(source)).toEqual([]);
    expect(rewriteMetaDirEscapes(source, 1).rewrites).toBe(0);
  });

  test("rewrites never touch string, template, or comment payloads", () => {
    const src = [
      'import { thing } from "../src/thing";',
      '// import { c } from "../src/comment";',
      'const oracle = \'expect(text).toContain(\\\'await import("../grok/inject")\\\')\';',
      'const tpl = `import { x } from "../src/tpl";`;',
      'const plain = "from \\"../src/plain\\"";',
      '/* join(import.meta.dir, "..", "src") */',
      'const note = "join(import.meta.dir, \\"..\\")";',
    ].join("\n");
    const out = rewriteMetaDirEscapes(rewriteSource(src, 2), 2);
    expect(out.rewrites).toBe(0);
    const lines = out.source.split("\n");
    expect(lines[0]).toBe('import { thing } from "../../../src/thing";');
    expect(lines.slice(1)).toEqual(src.split("\n").slice(1));
    expect(scanEscapes(src)).toEqual([]);
  });

  test("a local repoRoot binding is rebound through an aliased import; other helper-named locals stop the rewrite", () => {
    const src = 'import { join } from "node:path";\nconst repoRoot = join(import.meta.dir, "..");\nconst read = (rel: string) => readFileSync(join(repoRoot, rel), "utf8");\n';
    const out = rewriteMetaDirEscapes(src, 1);
    expect(out.rewrites).toBe(1);
    expect(out.source.split("\n")[1]).toBe('import { repoRoot as resolveRepoRoot } from "../helpers/repo-root";');
    expect(out.source).toContain("const repoRoot = resolveRepoRoot();");
    expect(out.source).toContain('readFileSync(join(repoRoot, rel), "utf8")');
    expect(scanEscapes(out.source)).toEqual([]);

    // A second escape in the same file must call the alias, never the local string; and a
    // dynamic import() deep in the file must not drag the helper import to the bottom.
    const two = 'import { join } from "node:path";\nconst repoRoot = join(import.meta.dir, "..");\nasync function f() {\n  const m = await import("../src/x");\n  return { cwd: join(import.meta.dir, "..") };\n}\n';
    const outTwo = rewriteMetaDirEscapes(two, 1);
    expect(outTwo.source.split("\n")[1]).toBe('import { repoRoot as resolveRepoRoot } from "../helpers/repo-root";');
    expect(outTwo.source).toContain("return { cwd: resolveRepoRoot() };");
    expect(outTwo.source).not.toContain("repoRoot()");

    // A file whose last line is a stray import still gets the helper in the leading block.
    const trailing = 'import { join } from "node:path";\n\nconst r = join(import.meta.dir, "..");\nimport { X } from "../helpers/x";\n';
    const outTrailing = rewriteMetaDirEscapes(trailing, 1).source.split("\n");
    expect(outTrailing[1]).toBe('import { repoRoot } from "../helpers/repo-root";');
    expect(outTrailing[outTrailing.length - 2]).toBe('import { X } from "../helpers/x";');

    const url = 'import { join } from "node:path";\nconst root = new URL("../../", import.meta.url);\nconst t = await Bun.file(new URL(p, root)).text();\n';
    const outUrl = rewriteMetaDirEscapes(url, 2);
    expect(outUrl.source).toContain('const root = pathToFileURL(repoRoot() + "/");');
    expect(outUrl.source).toContain('import { pathToFileURL } from "node:url";');
    expect(outUrl.source).toContain('import { repoRoot } from "../../helpers/repo-root";');

    const other = 'import { join } from "node:path";\nconst repoPath = (x: string) => x;\nconst s = join(import.meta.dir, "..", "src");\n';
    const outOther = rewriteMetaDirEscapes(other, 1);
    expect(outOther.rewrites).toBe(0);
    expect(outOther.source).toBe(other);
    expect(scanEscapes(other).map(h => h.line)).toEqual([3]);
  });

  test("resolve/dirname/fileURLToPath and multi-line import blocks are handled", () => {
    const src = [
      'import {',
      '  a,',
      '',
      '  b,',
      '} from "../src/ab";',
      'import { resolve, dirname } from "node:path";',
      '',
      'const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");',
      'const gen = resolve(import.meta.dir, "../src/generated/x.ts");',
    ].join("\n");
    const out = rewriteMetaDirEscapes(rewriteSource(src, 1), 1);
    expect(out.rewrites).toBe(2);
    const lines = out.source.split("\n");
    expect(lines[4]).toBe('} from "../../src/ab";');
    expect(lines[5]).toBe('import { resolve, dirname } from "node:path";');
    // Only the helpers the rewrite actually used are imported, so lint stays quiet.
    expect(lines[6]).toBe('import { repoPath, repoRoot } from "../helpers/repo-root";');
    expect(out.source).toContain("const root = repoRoot();");
    expect(out.source).toContain('const gen = repoPath("src/generated/x.ts");');
    expect(scanEscapes(out.source)).toEqual([]);
  });

  test("a partial repo-root import is augmented and a semicolonless import does not swallow the next statement", () => {
    const partial = 'import { repoPath } from "../helpers/repo-root";\nconst a = repoPath("x");\nconst c = copyFileSync(join(import.meta.dir, "helpers", "child.ts"), out);\n';
    const out = rewriteMetaDirEscapes(partial, 1);
    expect(out.source.split("\n")[0]).toBe('import { helperPath, repoPath } from "../helpers/repo-root";');
    expect(out.source.match(/helpers\/repo-root/g)).toHaveLength(1);

    const semicolonless = 'import { join } from "node:path"\nfunction f() {\n  return 1;\n}\nconst r = join(import.meta.dir, "..");\n';
    const lines = rewriteMetaDirEscapes(semicolonless, 1).source.split("\n");
    expect(lines[0]).toBe('import { join } from "node:path"');
    expect(lines[1]).toBe('import { repoRoot } from "../helpers/repo-root";');
    expect(lines[2]).toBe("function f() {");
  });

  test("file-local uses pass, escapes fail, the marker suppresses and is reported", () => {
    const local = 'const dir = join(import.meta.dir, ".tmp-x");';
    const escape = 'const src = join(import.meta.dir, "..", "src");';
    const marked = `const src = readFileSync(join(import.meta.dir, "../src/a.ts")); // layout: local`;
    expect(scanEscapes(local)).toEqual([]);
    expect(scanEscapes(escape)).toEqual([{ line: 1, text: escape, suppressed: false }]);
    expect(scanEscapes(marked)).toEqual([{ line: 1, text: marked, suppressed: true }]);
    // A rewritten URL specifier is what a correct move looks like; a bare "../" root URL is not.
    expect(scanEscapes('const u = new URL("../../package.json", import.meta.url);')).toEqual([]);
    expect(scanEscapes('const root = fileURLToPath(new URL("../", import.meta.url));')).toHaveLength(1);
    expect(scanEscapes('const root = fileURLToPath(new URL("..", import.meta.url));')).toHaveLength(1);
    expect(rewriteMetaDirEscapes('const R = fileURLToPath(new URL("..", import.meta.url));\nconst U = new URL("..", import.meta.url).href;\n', 1).source)
      .toContain('const R = repoRoot();\nconst U = pathToFileURL(repoRoot() + "/").href;');
    expect(scanEscapes('const c = join(import.meta.dir, "helpers", "child.ts");')).toHaveLength(1);
    expect(scanEscapes('const r = resolve(\n  import.meta.dir,\n  "..",\n);')).toHaveLength(1);
    expect(scanEscapes('const t = `${import.meta.dir}/../src/x.ts`;')).toHaveLength(1);
    expect(scanEscapes('const u = pathToFileURL(join(import.meta.dir, "../src/lib/x.ts")).href;')).toHaveLength(1);
    expect(scanEscapes('const s = await Bun.file(new URL(file, import.meta.url)).text();')).toHaveLength(1);
    expect(scanEscapes("const self = import.meta.path;")).toEqual([]);
  });
});

describe("resolver", () => {
  const layout: Layout = {
    version: 1,
    root: "tests",
    keepAtRoot: ["preload.ts"],
    domains: {
      providers: { match: ["^provider-"], children: { cursor: ["^cursor-"] } },
      server: { match: ["^server-"] },
    },
    explicit: { "cursor-odd.test.ts": "server" },
    migrated: ["server"],
  };

  test("explicit beats child regex beats domain regex; unknown is null", () => {
    expect(resolveTarget({ ...layout, keepAtRoot: ["server-kept.test.ts"] }, "server-kept.test.ts")).toBeNull();
    expect(resolveTarget(layout, "cursor-odd.test.ts")).toBe("server");
    expect(resolveTarget(layout, "cursor-adapter.test.ts")).toBe("providers/cursor");
    expect(resolveTarget(layout, "provider-x.test.ts")).toBe("providers");
    expect(resolveTarget(layout, "nothing.test.ts")).toBeNull();
  });

  test("currentPath is the root before migration and the target after", () => {
    expect(currentPath(layout, "server-a.test.ts")).toBe("server/server-a.test.ts");
    expect(currentPath(layout, "provider-x.test.ts")).toBe("provider-x.test.ts");
  });
});

describe("explicit layout shards", () => {
  function fixture(explicitShards: unknown, shards: Record<string, unknown>, explicit = { "inline.test.ts": "server" }) {
    const root = mkdtempSync(join(tmpdir(), "ocx-layout-shards-"));
    const path = join(root, "layout.json");
    writeFileSync(path, JSON.stringify({ version: 1, root: "tests", explicit, explicitShards }));
    writeFileSync(join(root, "seeds.json"), JSON.stringify({ keepAtRoot: [], migrated: [], domains: {} }));
    for (const [name, value] of Object.entries(shards)) writeFileSync(join(root, name), JSON.stringify(value));
    return { path, cleanup: () => removeTreeWithRetry(root) };
  }

  test("rejects duplicate keys before an inline map or shard can hide a target", () => {
    const { path, cleanup } = fixture(["layout-a.json"], { "layout-a.json": {} });
    try {
      const original = readFileSync(path, "utf8");
      writeFileSync(path, original.replace('"inline.test.ts":', '"inline.test.ts":"server","inline.test.ts":'));
      expect(() => loadLayout(path)).toThrow(/layout\.json.*duplicate.*inline\.test\.ts/);
      writeFileSync(path, original);
      const shard = join(dirname(path), "layout-a.json");
      writeFileSync(shard, String.raw`{"a.test.ts":"server","\u0061.test.ts" : "clients"}`);
      expect(() => loadLayout(path)).toThrow(/layout-a\.json.*duplicate.*a\.test\.ts/);
    } finally { cleanup(); }
  });

  test("names are local to each object and key-like text in a string is just data", () => {
    const { path, cleanup } = fixture(undefined, {});
    try {
      const data = [{ target: '}"target":{' }, { target: "server", child: { target: "other" } }];
      writeFileSync(path, JSON.stringify(data, null, 2));
      expect(readLayoutJson(path)).toEqual(data);
    } finally { cleanup(); }
  });

  test("inline and sharded entries resolve together without changing legacy maps", () => {
    const legacy = fixture(undefined, {});
    const sharded = fixture(["layout-clients.json"], { "layout-clients.json": { "desktop.test.ts": "clients" } });
    try {
      expect(loadLayout(legacy.path).explicit).toEqual({ "inline.test.ts": "server" });
      const layout = loadLayout(sharded.path);
      expect(layout.explicit).toEqual({ "inline.test.ts": "server", "desktop.test.ts": "clients" });
      expect(resolveTarget(layout, "desktop.test.ts")).toBe("clients");
    } finally { legacy.cleanup(); sharded.cleanup(); }
  });

  test.each([
    ["inline collision", ["layout-clients.json"], { "layout-clients.json": { "inline.test.ts": "clients" } }, /duplicate explicit test/],
    ["shard collision", ["layout-clients.json", "layout-other.json"], { "layout-clients.json": { "same.test.ts": "clients" }, "layout-other.json": { "same.test.ts": "clients" } }, /duplicate explicit test/],
    ["invalid list", "layout-clients.json", {}, /must be an array/],
    ["path escape", ["../outside.json"], {}, /sibling JSON filename/],
    ["invalid shard", ["layout-clients.json"], { "layout-clients.json": [] }, /must be an object/],
    ["invalid target", ["layout-clients.json"], { "layout-clients.json": { "desktop.test.ts": 1 } }, /must be a string/],
    ["missing shard", ["layout-clients.json"], {}, /ENOENT/],
  ])("rejects %s before resolving membership", (_name, names, shards, error) => {
    const { path, cleanup } = fixture(names, shards as Record<string, unknown>);
    try { expect(() => loadLayout(path)).toThrow(error as RegExp); } finally { cleanup(); }
  });
});

describe("expected layout fixture shards", () => {
  function fixtureDir(files: Record<string, string>) {
    const root = mkdtempSync(join(tmpdir(), "ocx-expected-shards-"));
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(root, name), content, "utf8");
    }
    return { root, cleanup: () => removeTreeWithRetry(root) };
  }

  test("merges base and sharded fixtures with parity to a single-file map", () => {
    const single = fixtureDir({
      "test-layout-expected.json": JSON.stringify({ "a.test.ts": "server", "b.test.ts": "providers/cursor" }),
    });
    const sharded = fixtureDir({
      "test-layout-expected.json": JSON.stringify({ "a.test.ts": "server" }),
      "test-layout-expected-providers.json": JSON.stringify({ "b.test.ts": "providers/cursor" }),
      "unrelated.json": JSON.stringify({ ignored: true }),
    });
    try {
      expect(loadExpectedFixtures(sharded.root)).toEqual(loadExpectedFixtures(single.root));
    } finally {
      single.cleanup();
      sharded.cleanup();
    }
  });

  test.each([
    ["missing base file", { "test-layout-expected-providers.json": JSON.stringify({ "a.test.ts": "providers" }) }, /Missing required expected layout fixture/],
    ["duplicate inside one fixture", {
      "test-layout-expected.json": '{"dup.test.ts":"server","dup.test.ts":"clients"}',
    }, /duplicate.*dup\.test\.ts/],
    ["duplicate across base and shard", {
      "test-layout-expected.json": JSON.stringify({ "dup.test.ts": "server" }),
      "test-layout-expected-providers.json": JSON.stringify({ "dup.test.ts": "providers" }),
    }, /Duplicate expected layout entry "dup\.test\.ts"/],
    ["duplicate across shards", {
      "test-layout-expected.json": JSON.stringify({}),
      "test-layout-expected-a.json": JSON.stringify({ "dup.test.ts": "server" }),
      "test-layout-expected-b.json": JSON.stringify({ "dup.test.ts": "clients" }),
    }, /Duplicate expected layout entry "dup\.test\.ts"/],
    ["malformed JSON", {
      "test-layout-expected.json": "{not-json",
    }, /Malformed JSON/],
    ["non-object shard", {
      "test-layout-expected.json": JSON.stringify({}),
      "test-layout-expected-providers.json": JSON.stringify(["a.test.ts"]),
    }, /must be a JSON object/],
    ["non-string target", {
      "test-layout-expected.json": JSON.stringify({ "bad.test.ts": 42 }),
    }, /must be a non-empty string/],
    ["empty target", {
      "test-layout-expected.json": JSON.stringify({ "empty.test.ts": "  " }),
    }, /must be a non-empty string/],
  ])("rejects %s", (_name, files, error) => {
    const { root, cleanup } = fixtureDir(files);
    try { expect(() => loadExpectedFixtures(root)).toThrow(error); } finally { cleanup(); }
  });
});

describe("membership oracle", () => {
  const layout = loadLayout();

  test("the live tree and the fixture agree entry by entry", () => {
    // The explicit map and the fixture are two copies of the same table; they must be identical
    // so a file added to one side cannot silently ride on the regex seeds.
    expect(layout.explicit).toEqual(EXPECTED);
    const live = listTestFiles(repoRoot()).map(rel => basename(rel)).filter(name => !layout.keepAtRoot.includes(name));
    const liveSet = new Set(live);
    const missingFromTree = Object.keys(EXPECTED).filter(name => !liveSet.has(name)).sort();
    // A file the fixture does not know yet (added on dev after the snapshot) is fine as long as
    // the regex seeds place it: that is the whole point of the seeds. It is only an error when
    // nothing resolves it, or when the map and the fixture disagree about a file both know.
    const unresolvedNew = live.filter(name => !(name in EXPECTED) && resolveTarget(layout, name) === null).sort();
    const wrongTarget = live
      .filter(name => name in EXPECTED && resolveTarget(layout, name) !== EXPECTED[name])
      .map(name => `${name}: ${resolveTarget(layout, name)} != ${EXPECTED[name]}`)
      .sort();
    expect({ unresolvedNew, missingFromTree, wrongTarget }).toEqual({ unresolvedNew: [], missingFromTree: [], wrongTarget: [] });
  });

  // The regex seeds place a conventionally named file, so a regression test can sit in the tree,
  // run in CI, and never appear in the authoritative table — which is how these three landed with
  // their subjects (#5050, #5051, #5055) and stayed invisible to the inventory (#5059). The seeds
  // are deliberately allowed to carry a brand-new file; what they must not do is carry a merged
  // regression test indefinitely. Naming them here is the difference between "something resolves
  // it" and "the table says which domain owns it".
  test("the merged regression tests are classified explicitly, not by seed", () => {
    const owners = {
      "ci-structure-gate.test.ts": "ci-workflows",
      "responses-code-mode-patch-compile.test.ts": "responses",
      "gui-codex-usage-score-parity.test.ts": "gui",
      "server-combo-cooldown-fallback.test.ts": "server",
      "claude-estimate-projection.test.ts": "claude-integration",
    } as const;
    const classified = Object.fromEntries(
      Object.keys(owners).map(name => [name, layout.explicit[name] ?? null]),
    );
    expect(classified).toEqual(owners);
    // The file has to be where its registration says, or the registration is a claim about a
    // tree that does not exist.
    const live = new Set(listTestFiles(repoRoot()));
    const placed = Object.entries(owners).map(([name, domain]) => `tests/${domain}/${name}`);
    expect(placed.filter(rel => !live.has(rel))).toEqual([]);
  });

  test("the fixture histogram never drops below the inventory in devlog 001 §2.B", () => {
    // 001 is a snapshot of 2026-09-05; files added on dev afterwards join the fixture and
    // raise a domain's count. A count that falls below the snapshot means a file was dropped
    // from the map, which is the defect this guards against.
    const histogram: Record<string, number> = {};
    for (const target of Object.values(EXPECTED)) histogram[target] = (histogram[target] ?? 0) + 1;
    const doc = readFileSync(repoPath("devlog", "_fin", "260905_test_modularization_and_windows", "001_test_inventory.md"), "utf8");
    const expected: Record<string, number> = {};
    for (const m of doc.matchAll(/^#### `tests\/([a-z0-9/-]+)\/` \((\d+)\)\r?$/gm)) expected[m[1]!] = Number(m[2]);
    expect(Object.keys(expected).length).toBeGreaterThan(20);
    expect(Object.keys(histogram).sort()).toEqual(Object.keys(expected).sort());
    const below = Object.entries(expected).filter(([dir, n]) => (histogram[dir] ?? 0) < n).map(([dir, n]) => `${dir}: ${histogram[dir]} < ${n}`);
    expect(below).toEqual([]);
  });

  test("a file that only the regex seeds know still resolves (new test files before they are mapped)", () => {
    const layout = loadLayout();
    const seedOnly: Layout = { ...layout, explicit: {} };
    // A seed may only ever disagree with the explicit table on a file the table pins on purpose
    // (the 001 §2 "9 disagreeing files" whose name says one thing and whose imports say another).
    // Anything else is a seed pointing at the wrong domain, which would place a brand-new file
    // incorrectly on the day it is added.
    const pinnedOverrides = new Set([
      "openai-responses-passthrough.test.ts",
      // Exercises native server handlers and TCP fallback; the native- seed names Codex integration.
      "native-remote-local-fallback.test.ts",
      // Placed under routing/ by its author (#3523, restored by #3530): it exercises the oauth
      // routing quorum, not the Anthropic adapter, so the anthropic- seed is wrong for it.
      "anthropic-quorum-cache.test.ts",
      // Lives under server/ with the other management-route tests; the advisor- seed names the
      // advisor SUBSYSTEM, not the domain this file's siblings live in.
      "advisor-routes.test.ts",
    ]);
    const mismatches: string[] = [];
    let resolved = 0;
    for (const [name, target] of Object.entries(layout.explicit)) {
      const r = resolveTarget(seedOnly, name);
      if (r === null) continue;
      resolved += 1;
      if (r !== target && !pinnedOverrides.has(name)) mismatches.push(`${name}: seed ${r} != ${target}`);
    }
    expect(resolved).toBeGreaterThan(600);
    expect(mismatches).toEqual([]);
  });
});

describe("move end to end", () => {
  function scratchRepo(): { root: string; git: GitRunner; cleanup(): void } {
    const root = mkdtempSync(join(tmpdir(), "ocx-test-layout-"));
    const git = initFixtureRepo(root);
    mkdirSync(join(root, "tests", "helpers"), { recursive: true });
    mkdirSync(join(root, "tests", "providers"), { recursive: true });
    mkdirSync(join(root, "scripts", "test-layout"), { recursive: true });
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@bitkyc08/opencodex" }));
    writeFileSync(join(root, "src", "thing.ts"), "export const thing = 1;\n");
    writeFileSync(join(root, "tests", "helpers", "remove-tree.ts"), "export const removeTree = 1;\n");
    writeFileSync(join(root, "tests", "helpers", "child.ts"), "console.log(1);\n");
    writeFileSync(join(root, "tests", "server-a.test.ts"), 'import { thing } from "../src/thing";\nimport { removeTree } from "./helpers/remove-tree";\nconst c = join(import.meta.dir, "helpers", "child.ts");\n');
    writeFileSync(join(root, "tests", "cursor-b.test.ts"), 'import { thing } from "../src/thing";\nconst r = new URL("../package.json", import.meta.url);\n');
    writeFileSync(join(root, "tests", "provider-c.test.ts"), 'import { thing } from "../src/thing"; // names tests/cursor-b.test.ts\n');
    writeFileSync(join(root, "scripts", "test.ts"), 'export const SERIAL_FULL_SUITE_FILES = [\n  "cursor-b.test.ts",\n] as const;\n');
    const layout: Layout = {
      version: 1,
      root: "tests",
      keepAtRoot: [],
      domains: { server: { match: ["^server-"] }, providers: { match: ["^provider-"], children: { cursor: ["^cursor-"] } } },
      explicit: {},
      migrated: [],
    };
    writeFileSync(join(root, "scripts", "test-layout", "layout.json"), JSON.stringify({ version: layout.version, root: layout.root, explicit: layout.explicit }, null, 2));
    writeFileSync(join(root, "scripts", "test-layout", "seeds.json"), JSON.stringify({ keepAtRoot: layout.keepAtRoot, domains: layout.domains, migrated: layout.migrated }, null, 2));
    git("add", "-A");
    git("commit", "-q", "-m", "seed");
    return { root, git, cleanup: () => removeTreeWithRetry(root) };
  }

  test("moves, rewrites, appends migrated, and refuses a dirty write set", () => {
    const { root, git, cleanup } = scratchRepo();
    try {
      const layoutPath = join(root, "scripts", "test-layout", "layout.json");
      const layoutBefore = readFileSync(layoutPath, "utf8");
      const logs: string[] = [];
      const plan = planMoves(loadLayout(layoutPath), root, ["server", "providers"]);
      expect(plan.moves.map(m => m.to).sort()).toEqual([
        "tests/providers/cursor/cursor-b.test.ts",
        "tests/providers/provider-c.test.ts",
        "tests/server/server-a.test.ts",
      ]);

      // Dirty rewrite target (scripts/test.ts names a serial-lane file in the slice) aborts.
      writeFileSync(join(root, "scripts", "test.ts"), 'export const SERIAL_FULL_SUITE_FILES = [\n  "cursor-b.test.ts", // dirty\n] as const;\n');
      expect(() => runMove({ root, domains: ["server", "providers"], dryRun: false, layoutPath, log: l => logs.push(l) })).toThrow(/dirty files in the write set/);
      expect(readFileSync(join(root, "tests", "server-a.test.ts"), "utf8")).toContain("./helpers/remove-tree");
      git("checkout", "--", "scripts/test.ts");

      // Dirt outside the write set does not abort.
      writeFileSync(join(root, "src", "thing.ts"), "export const thing = 2;\n");
      const dry = runMove({ root, domains: ["server", "providers"], dryRun: true, layoutPath, log: l => logs.push(l) });
      expect(dry.exitCode).toBe(0);
      expect(dry.manual).toEqual([]);
      expect(git("status", "--porcelain")).toBe(" M src/thing.ts\n");
      const report = runMove({ root, domains: ["server", "providers"], dryRun: false, layoutPath, skipVerify: true, log: l => logs.push(l) });
      expect(report.exitCode).toBe(0);
      expect(report.manual).toEqual([]);
      const verify = runVerify({ root, domains: ["server", "providers"], layoutPath, skipTests: true, log: l => logs.push(l) });
      expect(verify.staleLiterals).toEqual([]);
      expect(verify.manual).toEqual([]);
      expect(verify.ok).toBe(true);
      // The guard's placement rule on the migrated scratch tree: nothing at root, nothing misplaced.
      const migratedLayout = loadLayout(layoutPath);
      for (const rel of listTestFiles(root)) {
        const dirName = rel.slice("tests/".length, rel.lastIndexOf("/"));
        expect(dirName).toBe(resolveTarget(migratedLayout, basename(rel))!);
      }

      const serverA = readFileSync(join(root, "tests", "server", "server-a.test.ts"), "utf8");
      expect(serverA).toContain('from "../../src/thing"');
      expect(serverA).toContain('from "../helpers/remove-tree"');
      expect(serverA).toContain('helperPath("child.ts")');
      expect(serverA).toContain('from "../helpers/repo-root"');
      const cursorB = readFileSync(join(root, "tests", "providers", "cursor", "cursor-b.test.ts"), "utf8");
      expect(cursorB).toContain('from "../../../src/thing"');
      expect(cursorB).toContain('new URL("../../../package.json", import.meta.url)');
      const providerC = readFileSync(join(root, "tests", "providers", "provider-c.test.ts"), "utf8");
      expect(providerC).toContain("names tests/providers/cursor/cursor-b.test.ts");
      const serial = readFileSync(join(root, "scripts", "test.ts"), "utf8");
      expect(serial).toContain('"providers/cursor/cursor-b.test.ts"');
      expect(loadLayout(layoutPath).migrated).toEqual(["providers", "server"]);
      expect(readFileSync(layoutPath, "utf8")).toBe(layoutBefore);
      expect(JSON.parse(readFileSync(join(root, "scripts", "test-layout", "seeds.json"), "utf8")).migrated).toEqual(["providers", "server"]);
      expect(readFileSync(join(root, "src", "thing.ts"), "utf8")).toBe("export const thing = 2;\n");
      const status = git("status", "--porcelain");
      // Renamed in the index, then rewritten in the worktree: git reports "RM".
      expect(status).toContain("RM tests/server-a.test.ts -> tests/server/server-a.test.ts");
      expect(status).toContain("RM tests/cursor-b.test.ts -> tests/providers/cursor/cursor-b.test.ts");
    } finally {
      cleanup();
    }
  });

  test("domain verification distinguishes interrupted checks from completed diagnostics", () => {
    const root = mkdtempSync(join(tmpdir(), "ocx-verify-exit-"));
    try {
      mkdirSync(join(root, "tests", "server"), { recursive: true });
      writeFileSync(join(root, "tests", "server", "case.test.ts"), "");
      mkdirSync(join(root, "scripts", "test-layout"), { recursive: true });
      writeFileSync(join(root, "scripts", "test-layout", "tsconfig.verify.json"), '{"include":[]}');
      const result = (exitCode: number | null) => ({
        exitCode, stdout: Buffer.from(""), stderr: Buffer.from(""),
      } as ReturnType<typeof Bun.spawnSync>);
      const select = spyOn(runnerBun, "getTestRunnerBun").mockReturnValue(process.execPath);
      const spawn = spyOn(Bun, "spawnSync").mockReturnValue(result(0));
      try {
        const verify = () => runVerify({ root, domains: ["server"], log: () => {} });
        // git grep, then tsc, then (only if tsc finished) the domain tests.
        spawn.mockReturnValueOnce(result(1)).mockReturnValueOnce(result(null));
        expect(verify).toThrow(/typecheck.*without an exit code/);
        expect(select).not.toHaveBeenCalled();
        spawn.mockReturnValueOnce(result(1)).mockReturnValueOnce(result(0)).mockReturnValueOnce(result(null));
        expect(verify).toThrow(/domain tests.*without an exit code/);
        spawn.mockReturnValueOnce(result(1)).mockReturnValueOnce(result(2)).mockReturnValueOnce(result(0));
        expect(verify()).toMatchObject({ ok: true, typecheckExit: 2, testExit: 0 });
      } finally {
        spawn.mockRestore();
        select.mockRestore();
      }
    } finally { removeTreeWithRetry(root); }
  });

  const otherBunVersion = testRunnerBun === "1.4.3" ? "1.4.4" : "1.4.3";
  test.each([
    ["matching caller", testRunnerBun, testRunnerBun, false],
    ["different caller", otherBunVersion, testRunnerBun, false],
    ["wrong override version", otherBunVersion, otherBunVersion, true],
  ] as const)("domain verification preserves the configured runner role: %s", (_name, currentVersion, overrideVersion, refused) => {
    const { root, cleanup } = scratchRepo();
    const layoutPath = join(root, "scripts", "test-layout", "layout.json");
    try {
      runMove({ root, domains: ["server", "providers"], dryRun: false, layoutPath, skipVerify: true, log: () => {} });
      const binaryName = process.platform === "win32" ? "bun.exe" : "bun";
      const pinnedRunner = join(root, "test-runner", binaryName);
      const caller = currentVersion === testRunnerBun ? pinnedRunner : join(root, "runtime", binaryName);
      const probes: string[] = [];
      // Keep role resolution real, but version probes independent of the host and the spawn mock.
      const select = spyOn(runnerBun, "getTestRunnerBun").mockImplementation(() => runnerBun.resolveTestRunnerBun({
        pin: testRunnerBun, currentVersion, execPath: caller,
        env: { OCX_TEST_RUNNER_BUN: pinnedRunner }, pathEntries: [], homeDir: root, platform: process.platform,
        probeVersion: binary => { probes.push(binary); return binary === pinnedRunner ? overrideVersion : undefined; },
      }));
      const spawn = spyOn(Bun, "spawnSync").mockReturnValue({
        exitCode: 0, stdout: Buffer.from(""), stderr: Buffer.from(""),
      } as ReturnType<typeof Bun.spawnSync>);
      try {
        const verify = () => runVerify({ root, domains: ["server", "providers"], layoutPath, log: () => {} });
        if (refused) expect(verify).toThrow(`OCX_TEST_RUNNER_BUN reports ${overrideVersion}`);
        else expect(verify()).toMatchObject({ ok: true, testExit: 0 });
        expect(select).toHaveBeenCalledTimes(1);
        expect(probes).toEqual(currentVersion === testRunnerBun ? [] : [pinnedRunner]);
        const testSpawns = spawn.mock.calls.filter(([command]) => Array.isArray(command) && command[1] === "test");
        expect(testSpawns.map(([command]) => command)).toEqual(refused ? [] : [
          [pinnedRunner, "test", "--isolate", "tests/server", "tests/providers"],
        ]);
        if (!refused) expect(testSpawns[0]?.[1]).toMatchObject({ cwd: root, stdout: "inherit", stderr: "inherit" });
      } finally {
        spawn.mockRestore();
        select.mockRestore();
      }
    } finally {
      cleanup();
    }
  });
});
