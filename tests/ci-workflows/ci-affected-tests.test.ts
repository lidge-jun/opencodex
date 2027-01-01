/**
 * Which tests a pull request runs by default (scripts/ci/affected-tests.ts).
 *
 * The selection replaced an unlimited one, so these cases pin what it may drop and what it may not:
 * a changed test and the ratchets always run, near tests come before distant ones, and everything
 * left out is reported.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  buildReverseGraph, DECLARATION, parsedImports, planAffectedTests, repositorySources, summaryOf, textImports,
  type Plan, type Sources,
} from "../../scripts/ci/affected-tests";
import { DURATIONS_TABLE, parseTable } from "../../scripts/ci/test-durations";
import { fixtureGitEnv } from "../helpers/git-fixture";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

function sources(files: Record<string, string>): Sources {
  return { paths: new Set(Object.keys(files)), read: path => files[path]! };
}
const names = (list: Plan["selected"]): string[] => list.map(candidate => candidate.path);
const seconds = (entries: Record<string, number>): Map<string, number> =>
  new Map(Object.entries(entries).map(([path, value]) => [path, value * 1000]));

const CHAIN = {
  "src/core.ts": "export const core = 1;",
  "src/middle.ts": 'export * from "./core";',
  "src/far.ts": 'import { core } from "./middle"; export const far = core;',
  "tests/a/direct.test.ts": 'import { core } from "../../src/core";',
  "tests/a/second.test.ts": 'import { core } from "../../src/middle";',
  "tests/a/third.test.ts": 'import { far } from "../../src/far";',
  "tests/a/unrelated.test.ts": 'import { test } from "bun:test";',
};

describe("selection by distance", () => {
  test("nearer tests come first and unrelated ones are not candidates", () => {
    const plan = planAffectedTests(sources(CHAIN), ["src/core.ts"], new Map());
    expect(plan.selected.map(candidate => [candidate.path, candidate.distance])).toEqual([
      ["tests/a/direct.test.ts", 1], ["tests/a/second.test.ts", 2], ["tests/a/third.test.ts", 3],
    ]);
    expect(plan.deferred).toEqual([]);
  });

  test("the budget defers distant tests and the summary counts them", () => {
    const durations = seconds({ "tests/a/direct.test.ts": 50, "tests/a/second.test.ts": 40, "tests/a/third.test.ts": 20 });
    const plan = planAffectedTests(sources(CHAIN), ["src/core.ts"], durations, { directMs: 200_000, budgetMs: 100_000 });
    expect(names(plan.selected)).toEqual(["tests/a/direct.test.ts", "tests/a/second.test.ts"]);
    expect(names(plan.deferred)).toEqual(["tests/a/third.test.ts"]);
    expect(plan.totalMs).toBe(90_000);
    const summary = summaryOf(plan);
    expect(summary).toContain("**Affected tests: 2 files run, 1 deferred** (90 recorded test-seconds)");
    expect(summary).toContain("| 3 steps or more | 0 | 1 |");
    expect(summary).toContain("ci:full");
  });

  test("direct importers may pass the budget, up to their own limit", () => {
    const durations = seconds({ "tests/a/direct.test.ts": 150, "tests/a/second.test.ts": 1, "tests/a/third.test.ts": 1 });
    const limits = { directMs: 200_000, budgetMs: 100_000 };
    const plan = planAffectedTests(sources(CHAIN), ["src/core.ts"], durations, limits);
    expect(names(plan.selected)).toEqual(["tests/a/direct.test.ts"]);
    const over = planAffectedTests(sources(CHAIN), ["src/core.ts"], seconds({ "tests/a/direct.test.ts": 201 }), limits);
    expect(names(over.deferred)).toContain("tests/a/direct.test.ts");
  });

  test("a changed test always runs, whatever it costs", () => {
    const plan = planAffectedTests(sources(CHAIN), ["tests/a/direct.test.ts"], seconds({ "tests/a/direct.test.ts": 9_999 }));
    expect(names(plan.selected)).toEqual(["tests/a/direct.test.ts"]);
  });

  test("the ratchet and layout guards always run, and the dedicated families never do", () => {
    const files = {
      ...CHAIN,
      "tests/test-layout.test.ts": "", "tests/ci-workflows/file-size-ratchet.test.ts": "",
      "tests/storage/api-storage-policy-run.test.ts": 'import "../../src/core";',
      "tests/storage/api-storage.test.ts": 'import "../../src/core";',
      "tests/server/api-usage.test.ts": 'import "../../src/core";',
    };
    const plan = planAffectedTests(sources(files), ["docs/readme.md"], new Map());
    expect(names(plan.selected)).toEqual(["tests/ci-workflows/file-size-ratchet.test.ts", "tests/test-layout.test.ts"]);
    const all = planAffectedTests(sources(files), ["src/core.ts"], new Map());
    expect([...names(all.selected), ...names(all.deferred)].filter(path => /api-(?:storage|usage)/.test(path))).toEqual([]);
  });

  test("the same input gives the same order", () => {
    const reversed = Object.fromEntries(Object.entries(CHAIN).reverse());
    expect(planAffectedTests(sources(reversed), ["src/core.ts"], new Map()))
      .toEqual(planAffectedTests(sources(CHAIN), ["src/core.ts"], new Map()));
  });
});

describe("headless CLI parity selection", () => {
  const parity = "tests/cli/cli-headless-parity.test.ts";
  const files = sources({
    "gui/src/request-history-api.ts": 'export const endpoint = "/api/request-history";',
    "gui/src/pages/Logs.tsx": 'import { endpoint } from "@/request-history-api"; export const url = endpoint;',
    [parity]: 'sourceFiles(repoPath("gui", "src"));',
  });

  test("modifying an imported GUI source selects parity even with no budget", () => {
    const plan = planAffectedTests(files, ["gui/src/request-history-api.ts"], new Map(), { directMs: 0, budgetMs: 0 });
    expect(names(plan.selected)).toEqual([parity]);
  });

  test("deleting a file under gui/src selects parity even with no budget", () => {
    const plan = planAffectedTests(files, ["gui/src/pages/removed.css"], new Map(), { directMs: 0, budgetMs: 0 });
    expect(names(plan.selected)).toEqual([parity]);
  });

  test("changes outside gui/src do not force parity", () => {
    const plan = planAffectedTests(files, ["gui/src-old/page.tsx", "gui/tests/page.test.ts", "src/router.ts"], new Map());
    expect(names(plan.selected)).not.toContain(parity);
  });
});

describe("files that no module imports", () => {
  const files = {
    "tests/a/reads.test.ts": 'readFileSync(repoPath("desktop", "src-tauri", "src", "exit_flow.rs"))',
    "tests/a/path.test.ts": 'read("native/child/Cargo.toml")',
    "tests/a/common.test.ts": 'read("other/Cargo.toml")',
    "tests/helpers/reader.ts": 'export const text = read("src/exit_flow.rs");',
    "tests/a/through-helper.test.ts": 'import { text } from "../helpers/reader";',
  };

  test("reach the tests that name them, directly or through a helper", () => {
    const plan = planAffectedTests(sources(files), ["desktop/src-tauri/src/exit_flow.rs"], new Map());
    expect(plan.selected.map(({ path, distance, reason }) => [path, distance, reason])).toEqual([
      ["tests/a/reads.test.ts", 1, "names"], ["tests/a/through-helper.test.ts", 2, "imports"],
    ]);
  });

  test("a common file name needs its folder to match", () => {
    const plan = planAffectedTests(sources(files), ["native/child/Cargo.toml"], new Map());
    expect(names(plan.selected)).toEqual(["tests/a/path.test.ts"]);
  });

  test("text inside a template string counts, a comment does not", () => {
    const plan = planAffectedTests(sources({
      "tests/a/literal.test.ts": "const lines = `\n// src/target.ts\n * src/target.ts\n`;",
      "tests/a/comment.test.ts": "/* src/target.ts */ const a = 1; // src/target.ts\n",
    }), ["src/target.ts"], new Map());
    expect(names(plan.selected)).toEqual(["tests/a/literal.test.ts"]);
  });

  test("ordinary and escape-bearing filenames both match after transpilation", () => {
    // Two-segment path keeps rawPrefilterTokens strictly to ["exit_flow.rs"] so every
    // escape-bearing fixture exercises POTENTIAL_LITERAL_ESCAPE rather than short-circuiting on a folder token.
    const plan = planAffectedTests(sources({
      "tests/a/ordinary.test.ts": 'read("scripts/exit_flow.rs");',
      "tests/a/unicode-escape.test.ts": 'read("scripts/\\u0065xit_flow.rs");',
      "tests/a/identity-escape.test.ts": 'read("scripts/exit_flo\\w.rs");',
      "tests/a/line-continuation.test.ts": 'read("scripts/exit_\\\nflow.rs");',
      "tests/a/unrelated.test.ts": 'const msg = "hello\\nworld\\t\\"ok\\"";',
    }), ["scripts/exit_flow.rs"], new Map());
    expect(names(plan.selected).sort()).toEqual([
      "tests/a/identity-escape.test.ts",
      "tests/a/line-continuation.test.ts",
      "tests/a/ordinary.test.ts",
      "tests/a/unicode-escape.test.ts",
    ]);
  });

  test("a comment is not a dependency, and guard data reaches only its guards", () => {
    const plan = planAffectedTests(sources({
      "tests/helpers/root.ts": '/**\n * See scripts/ci/tool.sh\n */\n// scripts/ci/tool.sh\nexport const fixtures = join(root, "tests", "fixtures");',
      "tests/a/any.test.ts": 'import { fixtures } from "../helpers/root";', "tests/test-layout.test.ts": "",
    }), ["scripts/ci/tool.sh", "tests/fixtures/file-size-baseline.json", "scripts/arch/test-behavior-roster.txt"], new Map());
    expect(names(plan.selected)).toEqual(["tests/test-layout.test.ts"]);
  });

  test("a new file reaches the tests that scan its folder", () => {
    const scan = { "tests/a/scan.test.ts": 'const SRC = "desktop/src-tauri/src"; readdirSync(repoPath(SRC));',
      "tests/a/segments.test.ts": 'readdirSync(repoPath("desktop", "src-tauri"));',
      "tests/a/other.test.ts": 'readdirSync(repoPath("desktop", "bootstrap"));' };
    const plan = planAffectedTests(sources(scan), ["desktop/src-tauri/src/brand_new.rs"], new Map());
    expect(names(plan.selected)).toEqual(["tests/a/scan.test.ts", "tests/a/segments.test.ts"]);
  });

  test("an imported file also reaches the tests that read its source", () => {
    const plan = planAffectedTests(sources({
      ...CHAIN, "tests/a/oracle.test.ts": 'readFileSync(repoPath("src", "core.ts"));',
      "tests/a/mention.test.ts": 'const label = "/core.ts";',
    }), ["src/core.ts"], new Map());
    expect(plan.selected.find(candidate => candidate.path === "tests/a/oracle.test.ts")).toMatchObject({ distance: 1, reason: "names" });
    expect(names(plan.selected)).not.toContain("tests/a/mention.test.ts");
  });

  test("a deleted file still reaches the tests that name it", () => {
    // It is in the diff and no longer among the tracked paths.
    const plan = planAffectedTests(sources({ "tests/a/x.test.ts": 'run("scripts/old-tool.sh")' }), ["scripts/old-tool.sh"], new Map());
    expect(names(plan.selected)).toEqual(["tests/a/x.test.ts"]);
  });
});

describe("imports", () => {
  test("a module outside src and tests, and the @/ alias of the dashboard, have edges", () => {
    const files = {
      "desktop/scripts/verify.ts": "export const ok = 1;", ".github/scripts/tool.cjs": "module.exports = 1;",
      "gui/src/leaf.ts": "export const leaf = 1;", "gui/src/page.tsx": 'import { leaf } from "@/leaf"; export const page = leaf;',
      "tests/a/verify.test.ts": 'import { ok } from "../../desktop/scripts/verify";',
      "tests/a/tool.test.ts": 'const tool = require("../../.github/scripts/tool.cjs");',
      "tests/a/page.test.ts": 'import { page } from "../../gui/src/page";',
    };
    const run = (path: string): string[] => names(planAffectedTests(sources(files), [path], new Map()).selected);
    expect(run("desktop/scripts/verify.ts")).toEqual(["tests/a/verify.test.ts"]);
    expect(run(".github/scripts/tool.cjs")).toEqual(["tests/a/tool.test.ts"]);
    expect(run("gui/src/leaf.ts")).toEqual(["tests/a/page.test.ts"]);
  });

  test("a file with a #! line and a file that does not parse still have edges", () => {
    const graph = buildReverseGraph(sources({
      "src/a.ts": "export const a = 1;",
      "src/tool.ts": '#!/usr/bin/env bun\nimport { a } from "./a";\nconsole.log(a);',
      "src/broken.ts": 'import { a } from "./a";\nconst = ;',
    }));
    expect([...graph.get("src/a.ts")!].sort()).toEqual(["src/broken.ts", "src/tool.ts"]);
  });

  test("in this repository every file parses, and the text match misses nothing the parser finds", () => {
    const { paths, read } = repositorySources();
    const missed: string[] = [];
    let files = 0;
    for (const path of paths) {
      if (!/\.(?:[cm]?[jt]s|[jt]sx)$/.test(path) || DECLARATION.test(path)) continue;
      files += 1;
      const text = new Set(textImports(read(path)));
      for (const specifier of parsedImports(path, read(path))) if (!text.has(specifier)) missed.push(`${path}: ${specifier}`);
    }
    expect(files).toBeGreaterThan(5_000);
    expect(missed).toEqual([]);
  }, SPAWN_BUDGET_MS);
});

test("every test that loads the size baseline always runs, and so does the layout guard", () => {
  const all = repositorySources();
  const always = new Set(names(planAffectedTests(all, [], new Map()).selected));
  const plan = planAffectedTests(all, ["scripts/file-size-ratchet.ts"], new Map());
  // This file names the path without reading what it loads.
  const readers = names([...plan.selected, ...plan.deferred].filter(candidate => candidate.reason !== "names"));
  expect(readers.filter(path => !always.has(path))).toEqual([]);
  expect([...always]).toContain("tests/ci-workflows/fixture-dir-uniqueness.test.ts");
  expect([...always]).toContain("tests/test-layout.test.ts");
}, SPAWN_BUDGET_MS);

test("modules that tests import from outside src are in the real graph", () => {
  const plan = planAffectedTests(repositorySources(), ["desktop/scripts/verify-release-assets.ts"], new Map());
  expect([...names(plan.selected), ...names(plan.deferred)]).toContain("tests/ci-workflows/release-desktop-scripts.test.ts");
}, SPAWN_BUDGET_MS);

test("the desktop files of #10012 select the tests that read them as text", () => {
  const plan = planAffectedTests(
    repositorySources(),
    ["desktop/src-tauri/src/exit.rs", "desktop/src-tauri/src/lib.rs", "desktop/src-tauri/src/runtime_stop.rs",
      "desktop/src-tauri/src/update_drain.rs", "src/cli/index.ts", "src/cli/stop-report.ts", "src/desktop-update/drain.ts"],
    parseTable(readFileSync(DURATIONS_TABLE, "utf8")),
  );
  expect(names(plan.selected)).toContain("tests/clients/desktop-exit-ownership.test.ts");
}, SPAWN_BUDGET_MS);

test("the command reads the diff of the merge commit, renames included, and rejects a missing base", () => {
  const directory = mkdtempSync(join(tmpdir(), "ocx-affected-tests-"));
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
    write("src/old.ts", "export const value = 1;\n");
    write("tests/a/value.test.ts", 'import { value } from "../../src/old";\n');
    write("tests/a/named.test.ts", 'readFileSync("src/old.ts");\n');
    commit();
    git("mv", "src/old.ts", "src/new.ts");
    write("tests/a/value.test.ts", 'import { value } from "../../src/new";\n');
    commit();
    const run = (...args: string[]) => spawnSync(process.execPath, [repoPath("scripts", "ci", "affected-tests.ts"), ...args], {
      cwd: directory, encoding: "utf8", env: { ...fixtureGitEnv(), GITHUB_STEP_SUMMARY: join(directory, "summary.md") },
    });
    const result = run("--base", "HEAD^1");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual(["./tests/a/value.test.ts", "./tests/a/named.test.ts"]);
    expect(readFileSync(join(directory, "summary.md"), "utf8")).toContain("2 files run, 0 deferred");
    expect(run("--base", "no-such-commit").status).not.toBe(0);
    expect(run().status).toBe(64);
  } finally {
    removeTreeWithRetry(directory);
  }
}, SPAWN_BUDGET_MS);
