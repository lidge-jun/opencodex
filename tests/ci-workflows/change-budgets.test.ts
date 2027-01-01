import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import snapshot from "../../scripts/ratchets.json";
import { checkBaselines } from "../../scripts/check-baseline-tamper";
import { countLines, repoSnapshot } from "../../scripts/lib/repo-snapshot";
import { initFixtureRepo } from "../helpers/git-fixture";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

const { assessBloat, reviewDiff } = require(repoPath(".github/scripts/pr-bloat-triggers.cjs"));
const { assessHygiene, reconcileHeadBoundApprovals } = require(repoPath(".github/scripts/pr-hygiene.cjs"));
const source = "src/example.ts";
const spec = "tests/a/foo.test.ts";
const change = (filename: string, additions: number, deletions = 0) => ({ filename, additions, deletions });
const added = (filename: string) => ({ filename, status: "added" });

describe("PR review warnings", () => {
  test("checks strict growth boundaries and credits deletions", () => {
    const warnings = (a: number, d: number, prod: number, removed = 0) =>
      assessBloat([change(spec, a, d), change(source, prod, removed)]).warnings;
    for (const [a, d, p] of [[100, 0, 0], [101, 101, 0], [101, 0, 101], [180, 181, 1]]) {
      expect(warnings(a, d, p)).not.toContain("test-prod-ratio");
    }
    expect(warnings(101, 100, 100)).toContain("test-prod-ratio");
    expect(warnings(101, 0, 0)).toContain("test-prod-ratio");
    expect(warnings(160, 11, 160)).not.toContain("test-line-growth");
    expect(warnings(160, 10, 160)).toContain("test-line-growth");
    expect(warnings(100, 10, 420, 10)).not.toContain("combined-growth");
    expect(warnings(100, 10, 421, 10)).toContain("combined-growth");
    expect(assessBloat([change("src/generated/table.ts", 800)]).warnings).toEqual([]);
    const cases = (count: number) => assessBloat([{ filename: spec, patch: "+it('x', run)\n".repeat(count) + "-test('y', run)" }]);
    expect(cases(8).warnings).not.toContain("test-case-growth");
    expect(cases(9).warnings).toContain("test-case-growth");
    const table = "+test.each([\n" + "+  ['a,b', 1],\n".repeat(8) + "+])('row', run)";
    expect(assessBloat([{ filename: spec, patch: table }]).warnings).toContain("test-case-growth");
    expect(assessBloat([{ filename: spec, patch: "-it('old', run)\n" + table }]).cases).toBe(7);
  });

  test("matches suffixed test stems against unchanged siblings in the same base directory", () => {
    const check = (name: string) => assessBloat([added(name)], [spec]).warnings;
    for (const suffix of ["extra", "2", "part2"]) {
      expect(check("tests/a/foo-" + suffix + ".test.ts")).toEqual(["new-test-file", "test-no-duplicate-sibling-file"]);
    }
    for (const name of ["tests/b/foo-extra.test.ts", "tests/a/food-extra.test.ts", "plain.test.js"]) {
      expect(check(name)).toEqual(["new-test-file"]);
    }
    expect(assessBloat([{ filename: spec, status: "removed" }]).warnings).toEqual([]);
  });

  test("distinguishes added comment runs from context, removals, and invariant explanations", () => {
    const check = (patch: string) => assessBloat([{ filename: source, patch }]).warnings;
    for (const note of ["Wave 3", "Phase 2", "WP-4", "Audit #1", "It is safe to remove", "===", "---", "Arrange", "Act", "Assert", "#1234"]) {
      expect(check("+// " + note)).toHaveLength(1);
    }
    const four = "+// enforce the bound\n".repeat(4);
    expect(check(four + "@@\n" + four + " // Arrange\n-// ---\n+// #1234 preserves ordering")).toEqual([]);
    expect(check(four + "+// fifth")).toEqual(["long-comment"]);
    expect(check("+/*\n+ * one\n+ * two\n+ * three\n+ */")).toEqual(["long-comment"]);
    expect(check("+// This is intentional.")).toEqual(["permission-slip"]);
    expect(check("-// Phase 2\n+const s = '// Arrange';")).toEqual([]);
  });

  test("checks a synthetic merge diff and reports incomplete metadata", async () => {
    const pr = { number: 7, head: { sha: "head" }, base: { sha: "base" }, changed_files: 1 };
    const warnings: string[] = [];
    const core = { info() {}, warning: (text: string) => warnings.push(text) };
    const github = {
      paginate: async () => [added("tests/a/foo-2.test.ts")],
      rest: {
        pulls: { get: async () => ({ data: pr }) },
        git: {
          getCommit: async ({ commit_sha }: { commit_sha: string }) => {
            expect(commit_sha).toBe(pr.base.sha);
            return { data: { tree: { sha: "tree" }, message: "Merge head into base" } };
          },
          getTree: async () => ({ data: { tree: [{ type: "blob", path: spec }], truncated: true } }),
        },
      },
    };
    const run = () => reviewDiff({ github, core, context: { payload: { pull_request: pr } } });
    await run();
    expect(warnings.join()).toContain("test-no-duplicate-sibling-file");
    expect(warnings.join()).toContain("truncated");
    pr.changed_files++;
    await run();
    expect(warnings.at(-1)).toContain("incomplete");
  });
});

test("only shrinking refactors waive regression coverage and approvals expire on synchronization", () => {
  const codes = (patch: string, labels: string[] = []) =>
    assessHygiene({ files: [{ filename: source, patch }], labels }).map((f: { code: string }) => f.code);
  expect(codes("-obsolete()")).toEqual([]);
  const directive = "@ts-" + "expect-error";
  expect(codes("+// " + directive + ": exercise invalid input")).toEqual([]);
  for (const note of [directive, "oxlint-" + "disable-next-line"]) {
    expect(codes("+// " + note)).toContain("new_suppression");
  }
  for (const method of ["todo", "skip", "skip.each", "only"]) {
    const patch = "+it." + method + "('case')";
    expect(codes(patch)).toContain("focused_or_skipped_test");
    expect(codes(patch, ["test-exception-approved"])).not.toContain("focused_or_skipped_test");
  }
  const shrink = "-one()\n-two()\n+both()";
  expect(codes(shrink)).toContain("missing_regression_test");
  const mixed = [change("src/AGENTS.md", 0, 2), change(source, 1)];
  expect(assessHygiene({ files: mixed, labels: ["debloat"] })).toEqual([{ code: "missing_regression_test" }]);
  for (const label of ["refactor-only", "debloat"]) {
    expect(codes(shrink, [label])).toEqual([]);
    expect(codes("-one()\n+two()", [label])).toContain("missing_regression_test");
    const current = { labels: [label], headSha: "head", record: { head: "head", headRewrites: 0 }, headRewriteCount: 0 };
    expect(reconcileHeadBoundApprovals({ ...current, eventAction: "labeled" }).kept).toEqual([label]);
    expect(reconcileHeadBoundApprovals({ ...current, eventAction: "synchronize" }).stale).toEqual([label]);
  }
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ocx-limits-"));
  const git = initFixtureRepo(root);
  const write = (path: string, data: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), data);
  };
  const commit = (message: string) => { git("add", "."); git("commit", "-qm", message); };
  return { root, git, write, commit };
}

test("tracks text, comment-only and code lines once, excluding untracked files", async () => {
  const { root, write, git } = fixture();
  try {
    write(source, "// doc\r\n\r\n/**\n * text\n */\nlet x = 1; // inline\n/* ok */ x++;");
    git("add", ".");
    write("other.ts", "ignored");
    expect(await repoSnapshot(root)).toEqual([{ path: source, lines: 7, sloc: 2, comments: 4, binary: false }]);
    expect(countLines(Buffer.from('let s = "/*";\nrun(); /*\ntext\n*/\n\n'))).toEqual({ lines: 5, sloc: 2, comments: 2 });
    expect(countLines(Buffer.alloc(0))).toEqual({ lines: 0, sloc: 0, comments: 0 });
  } finally { removeTreeWithRetry(root); }
});

test("rejects raised, replaced, missing and malformed baselines even alongside authorized creation", () => {
  const { root, write, commit } = fixture();
  const check = (...args: string[]) => checkBaselines(root, ["--base", "HEAD", ...args]);
  const limits = "scripts/sample-baseline.json";
  const policy = "scripts/ratchets.json";
  const totals = ["test-files-total", "test-lines-total", "prod-comment-lines-total", "repo-comment-lines-total"];
  const otherLimits = (n: number): Record<string, unknown> => ({
    "scripts/arch/source-oracle-allowlist.json": { version: 1, permanentGuards: n ? { a: "guard" } : {} },
    "tests/fixtures/file-size-baseline.json": { files: { [source]: n }, exempt: [] },
    "tests/fixtures/function-budget-baseline.json": { fn: { lines: n, branches: 0 } },
    "tests/fixtures/i18n-hardcoded-baseline.json": { version: 1, files: { "test-lines-total": n } },
    "tests/fixtures/import-cycle-baseline.json": { cyclic: n ? [source] : [] },
    "tests/fixtures/test-quality-baseline.json": { schemaVersion: 1, rules: { "mock-module": { [spec]: n } } },
    "tests/fixtures/unused-exports-baseline.json": { schemaVersion: 1, deadExports: { [source]: n ? ["a"] : [] } },
    "tests/fixtures/vague-modules-baseline.json": { schemaVersion: 1, vagueFiles: n ? [source] : [] },
  });
  const others = otherLimits(0);
  const raised = otherLimits(1);
  const entries = "scripts/arch/exceptions.json";
  const allow = "--allow-new-baseline";
  try {
    write(limits, '{"nested":{"max":10},"cyclic":["a","b"]}');
    write(entries, '{"exceptions":[{"path":"a"}]}');
    for (const [path, data] of Object.entries(others)) write(path, JSON.stringify(data));
    write(policy, JSON.stringify(snapshot));
    commit("limits");
    expect(() => check(allow)).toThrow("initial");
    for (const [path, data] of Object.entries(others)) {
      write(path, JSON.stringify(raised[path]));
      expect(() => check()).toThrow(path);
      unlinkSync(join(root, path));
      expect(() => check()).toThrow("Missing or irregular baseline: " + path);
      write(path, JSON.stringify(data));
    }
    const { ratchets } = snapshot;
    for (const [name, value] of Object.entries(ratchets)) {
      write(policy, JSON.stringify({ version: 1, ratchets: { ...ratchets, [name]: value + 1 } }));
      if (totals.includes(name)) check();
      else expect(() => check()).toThrow(name);
      write(policy, JSON.stringify({ version: 1, ratchets: { ...ratchets, [name]: undefined } }));
      expect(() => check()).toThrow(name);
    }
    for (const invalid of [
      { ratchets }, { version: 1 }, { ...snapshot, version: 2 }, { ...snapshot, ratchets: [] },
      { version: 1, ratchets: { ...ratchets, extra: 1 } }, { ...snapshot, extra: 1 },
      ...[-1, 1.5, "1", null].map(value => ({ version: 1, ratchets: { ...ratchets, "test-lines-total": value } })),
    ]) {
      write(policy, JSON.stringify(invalid));
      expect(() => check()).toThrow(policy);
    }
    write(policy, JSON.stringify({ version: 1, ratchets: { ...ratchets, "test-lines-total": 0, "prod-as-any": 0 } }));
    check();
    write("tests/fixtures/next-baseline.json", '{"files":{"a":5}}');
    expect(() => check()).toThrow("creation");
    for (const value of ['{"cyclic":[],"nested":{"max":11}}', '{"cyclic":[],"nested":{"max":"10"}}', '{"cyclic":["c"]}', '{"cyclic":[],"new":1}', "{}", "{"]) {
      write(limits, value);
      expect(() => check(allow)).toThrow();
    }
    write(limits, '{"nested":{"max":9},"cyclic":["b"]}');
    check(allow);
    write(entries, '{"exceptions":[{"path":"b"}]}');
    expect(() => check(allow)).toThrow("exceptions");
    write(entries, '{"exceptions":[{"path":"a"},{"path":"b"}]}');
    expect(() => check(allow)).toThrow("grew");
    unlinkSync(join(root, entries));
    expect(() => check(allow)).toThrow("Missing");
    expect(() => checkBaselines(root, ["--base", "invalid"])).toThrow("--base");
  } finally { removeTreeWithRetry(root); }
});

test("checks the first parent of a merge and requires a fetched base at a shallow boundary", () => {
  const { root, git, write, commit } = fixture();
  const path = "tests/fixtures/sample-baseline.json";
  try {
    write(path, '{"files":{"a":5}}');
    commit("initial");
    checkBaselines(root, ["--allow-new-baseline"], "");
    const base = git("rev-parse", "HEAD").trim();
    write(path, '{"files":{"a":6}}');
    commit("change");
    const head = git("rev-parse", "HEAD").trim();
    const merge = git("commit-tree", "HEAD^{tree}", "-p", base, "-p", head, "-m", "Merge " + head + " into " + base).trim();
    git("update-ref", "HEAD", merge);
    expect(() => checkBaselines(root, [])).toThrow("increased");
    write(".git/shallow", merge + "\n");
    expect(() => checkBaselines(root, ["--allow-new-baseline"], "dev")).toThrow("Fetch");
    git("update-ref", "refs/remotes/origin/dev", base);
    expect(() => checkBaselines(root, [], "dev")).toThrow("increased");
    write(path, '{"files":{"a":4}}');
    checkBaselines(root, [], "dev");
  } finally { removeTreeWithRetry(root); }
});

test("a file-size cap can retire only with its file", () => {
  const { root, git, write, commit } = fixture();
  const baseline = "tests/fixtures/file-size-baseline.json";
  try {
    write(source, "one\n");
    write(baseline, JSON.stringify({ files: { [source]: 1 }, exempt: [] }));
    commit("initial");
    write(baseline, '{"files":{},"exempt":[]}');
    expect(() => checkBaselines(root, ["--base", "HEAD"])).toThrow("cap");
    git("rm", "-q", source);
    checkBaselines(root, ["--base", "HEAD"]);
  } finally { removeTreeWithRetry(root); }
});

describe("v2 file-size baseline live cap retirement", () => {
  type Surface = "prod" | "scripts" | "tests" | "rust" | "css" | "other";
  const baseline = "tests/fixtures/file-size-baseline.json";
  const surfaceCaps: Record<Surface, number> = { prod: 500, scripts: 600, tests: 800, rust: 1000, css: 800, other: 2000 };
  const distinctCaps = { ...surfaceCaps, css: 900 };
  const surfaceSamples: ReadonlyArray<readonly [string, Surface]> = [
    ["src/example.ts", "prod"],
    ["gui/src/App.tsx", "prod"],
    ["scripts/tool.ts", "scripts"],
    [".github/scripts/gate.cjs", "scripts"],
    ["tests/a/foo.test.ts", "tests"],
    ["gui/tests/bar.test.tsx", "tests"],
    ["native/ocx-child/src/lib.rs", "rust"],
    ["src/nested/mod.rs", "rust"],
    ["gui/src/styles.css", "css"],
    ["docs-site/guide.md", "other"],
    ["src/styles.css", "other"],
    ["scripts/run.sh", "other"],
  ];

  test("permits retiring live files above their surface cap across all six surfaces", () => {
    for (const caps of [surfaceCaps, distinctCaps]) {
      const { root, write, commit } = fixture();
      try {
        const files: Record<string, number> = {};
        for (const [path, expectedSurface] of surfaceSamples) {
          write(path, "one\n");
          files[path] = caps[expectedSurface] + 1;
        }
        write(baseline, JSON.stringify({ version: 2, caps, exempt: [], files }));
        commit("v2-initial");
        write(baseline, JSON.stringify({ version: 2, caps, exempt: [], files: {} }));
        checkBaselines(root, ["--base", "HEAD"]);
      } finally { removeTreeWithRetry(root); }
    }
  });

  test("rejects retiring live files at or below their surface cap, forged cap downgrades, and legacy v1 high caps", () => {
    const { root, write, commit } = fixture();
    try {
      const atCapFiles: Record<string, number> = {};
      for (const [path, surface] of surfaceSamples) {
        write(path, "one\n");
        atCapFiles[path] = distinctCaps[surface];
      }
      write("src/below.ts", "one\n");
      atCapFiles["src/below.ts"] = distinctCaps.prod - 50;
      write(baseline, JSON.stringify({ version: 2, caps: distinctCaps, exempt: [], files: atCapFiles }));
      commit("v2-at-or-below");

      for (const path of Object.keys(atCapFiles)) {
        const nextFiles = { ...atCapFiles };
        delete nextFiles[path];
        write(baseline, JSON.stringify({ version: 2, caps: distinctCaps, exempt: [], files: nextFiles }));
        expect(() => checkBaselines(root, ["--base", "HEAD"])).toThrow("Removed live file-size cap: " + path);
      }

      const lowered = (files: Record<string, number>) =>
        JSON.stringify({ version: 2, caps: { ...distinctCaps, prod: 400 }, exempt: [], files });
      const forgedFiles = { ...atCapFiles };
      delete forgedFiles["src/below.ts"];
      write(baseline, lowered(forgedFiles));
      expect(() => checkBaselines(root, ["--base", "HEAD"])).toThrow("Removed live file-size cap: src/below.ts");

      write(baseline, lowered(atCapFiles));
      checkBaselines(root, ["--base", "HEAD"]);
      commit("v2-step1-lower-caps");
      write(baseline, lowered(forgedFiles));
      expect(() => checkBaselines(root, ["--base", "HEAD"])).toThrow("Removed live file-size cap: src/below.ts");
    } finally { removeTreeWithRetry(root); }

    const legacy = fixture();
    try {
      legacy.write(source, "one\n");
      legacy.write(baseline, JSON.stringify({ files: { [source]: 900 }, exempt: [] }));
      legacy.commit("v1-high-cap");
      legacy.write(baseline, JSON.stringify({ files: {}, exempt: [] }));
      expect(() => checkBaselines(legacy.root, ["--base", "HEAD"])).toThrow("Removed live file-size cap: " + source);
    } finally { removeTreeWithRetry(legacy.root); }
  });

  test("rejects deleting caps, dropping a surface cap, invalid surface caps, or raising a surface cap", () => {
    const { root, write, commit } = fixture();
    try {
      write(source, "one\n");
      const files = { [source]: 700 };
      write(baseline, JSON.stringify({ version: 2, caps: { ...surfaceCaps }, exempt: [], files }));
      commit("v2-caps");

      write(baseline, JSON.stringify({ version: 2, exempt: [], files }));
      expect(() => checkBaselines(root, ["--base", "HEAD"])).toThrow("caps is missing");

      write(baseline, JSON.stringify({ version: 2, exempt: [], files: {} }));
      expect(() => checkBaselines(root, ["--base", "HEAD"])).toThrow("Removed live file-size cap: " + source);

      const { prod: _dropped, ...partialCaps } = surfaceCaps;
      write(baseline, JSON.stringify({ version: 2, caps: partialCaps, exempt: [], files }));
      expect(() => checkBaselines(root, ["--base", "HEAD"])).toThrow("v2 file-size caps");

      write(baseline, JSON.stringify({ version: 2, caps: { ...surfaceCaps, prod: 499.5 }, exempt: [], files }));
      expect(() => checkBaselines(root, ["--base", "HEAD"])).toThrow("v2 file-size caps");

      write(baseline, JSON.stringify({ version: 2, caps: { ...surfaceCaps, prod: 501 }, exempt: [], files }));
      expect(() => checkBaselines(root, ["--base", "HEAD"])).toThrow("caps.prod");
    } finally { removeTreeWithRetry(root); }

    const initial = fixture();
    try {
      initial.write(source, "one\n");
      initial.commit("empty");
      const { prod: _missingProd, ...partialCaps } = surfaceCaps;
      for (const badCaps of [partialCaps, { ...surfaceCaps, prod: -1 }, { ...surfaceCaps, prod: 499.5 }]) {
        initial.write(baseline, JSON.stringify({ version: 2, caps: badCaps, exempt: [], files: { [source]: 700 } }));
        expect(() => checkBaselines(initial.root, ["--base", "HEAD", "--allow-new-baseline"])).toThrow(
          "Incomplete or invalid v2 file-size caps",
        );
      }
      initial.write(baseline, JSON.stringify({ version: 2, exempt: [], files: { [source]: 700 } }));
      expect(() => checkBaselines(initial.root, ["--base", "HEAD", "--allow-new-baseline"])).toThrow(
        "Incomplete or invalid v2 file-size caps",
      );
    } finally { removeTreeWithRetry(initial.root); }

    for (const [priorProd, afterProd] of [[-1, -2], [499.5, 499.2]] as const) {
      const invalidPrior = fixture();
      try {
        invalidPrior.write(source, "one\n");
        const capsFor = (prod: number) => JSON.stringify({ version: 2, caps: { ...surfaceCaps, prod }, exempt: [], files: { [source]: 700 } });
        invalidPrior.write(baseline, capsFor(priorProd));
        invalidPrior.commit("invalid-prior");
        invalidPrior.write(baseline, capsFor(afterProd));
        expect(() => checkBaselines(invalidPrior.root, ["--base", "HEAD"])).toThrow(
          "Incomplete or invalid v2 file-size caps",
        );
      } finally { removeTreeWithRetry(invalidPrior.root); }
    }
  });

  test("rejects retiring a live file in v2 when it is exempt, unless the file is removed", () => {
    const { root, git, write, commit } = fixture();
    try {
      write(source, "one\n");
      write(baseline, JSON.stringify({
        version: 2,
        caps: { ...surfaceCaps },
        exempt: [source],
        files: { [source]: 700 },
      }));
      commit("v2-exempt");

      write(baseline, JSON.stringify({
        version: 2,
        caps: { ...surfaceCaps },
        exempt: [source],
        files: {},
      }));
      expect(() => checkBaselines(root, ["--base", "HEAD"])).toThrow("Removed live file-size cap: " + source);

      git("rm", "-q", source);
      checkBaselines(root, ["--base", "HEAD"]);
    } finally { removeTreeWithRetry(root); }
  });
});
