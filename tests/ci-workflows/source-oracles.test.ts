import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import {
  ALLOWLIST_FILE,
  evaluateSourceOracles,
  listTestFiles,
  loadAllowlist,
  scanRepoSourceOracles,
  scanTestFileForSourceOracles,
  updateAllowlist,
  type SourceOracleAllowlist,
} from "../../scripts/check-source-oracles";
import { repoPath, repoRoot } from "../helpers/repo-root";

describe("source-oracle ban: detector", () => {
  test("detects direct, repoPath, repoRoot, import.meta.url, local binding, wrapper, and glob reads of src/ and gui/src/", () => {
    const sample = [
      'import { readFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'const a = readFileSync("src/router.ts", "utf8");',
      'const b = readFileSync(repoPath("src", "server", "index.ts"), "utf8");',
      'const c = await Bun.file(join(repoRoot(), "gui/src/App.tsx")).text();',
      'const d = readFileSync(new URL("../../src/config.ts", import.meta.url), "utf8");',
      'const TARGET = repoPath("src/usage/log.ts");',
      'const e = readFileSync(TARGET, "utf8");',
      'const read = (p: string) => readFileSync(repoPath(p), "utf8");',
      'const f = read("src/bridge.ts");',
      'const ignored = read("package.json");',
      'for (const file of new Bun.Glob("src/**/*.ts").scanSync(repoRoot())) {',
      '  await Bun.file(repoRoot() + "/" + file).text();',
      "}",
      "const h = readResponsesCoreSource();",
      "",
    ].join("\n");

    const scan = scanTestFileForSourceOracles("tests/server/sample.test.ts", sample);
    expect(scan.reads).toBe(8);
  });

  test("detects GUI test reads targeting ../src/", () => {
    const sample = [
      'const a = await Bun.file(new URL("../src/pages/Models.tsx", import.meta.url)).text();',
      'const b = readFileSync(join(import.meta.dir, "../src/ui.tsx"), "utf8");',
      'const c = await Bun.file("../src/styles.css").text();',
      'const ok = await Bun.file(new URL("../public/logo.svg", import.meta.url)).text();',
      "",
    ].join("\n");

    const scan = scanTestFileForSourceOracles("gui/tests/sample.test.ts", sample);
    expect(scan.reads).toBe(3);
  });

  test("still catches Bun.file reads after a JSX child-text apostrophe in .tsx and .jsx tests", () => {
    const sample = 'export const X = () => <p>You\'re here</p>; const text = await Bun.file("src/a.ts").text();\n';
    expect(scanTestFileForSourceOracles("gui/tests/apostrophe.test.tsx", sample).reads).toBe(1);
    expect(scanTestFileForSourceOracles("gui/tests/apostrophe.test.jsx", sample).reads).toBe(1);

    const genericAndNested = [
      "export const id = <T = unknown>(x: T) => x;",
      "export const cfn = <const T extends Foo>(a: T) => a;",
      'export const card = () => <Card header={<span>Don\'t</span>}>It\'s</Card>;',
      'const text = await Bun.file("src/a.ts").text();',
      "",
    ].join("\n");
    expect(scanTestFileForSourceOracles("gui/tests/complex.test.tsx", genericAndNested).reads).toBe(1);
  });

  test("catches process.cwd, block-body/multi-param wrappers, URL templates, loop props, test.each, and relative/Windows paths", () => {
    const sample = [
      'import { readFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'const a = readFileSync(join(process.cwd(), "src/router.ts"), "utf8");',
      'const blockRead = (p: string) => {\n  return readFileSync(repoPath(p), "utf8");\n};',
      'const b = blockRead("src/config.ts");',
      'function multiRead(p: string, enc = "utf8") { return readFileSync(repoPath(p), enc); }',
      'const c = multiRead("src/bridge.ts", "utf8");',
      'for (const p of ["src/router.ts"]) readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");',
      'const surfaces = [{ file: "src/server/index.ts" }];',
      'for (const s of surfaces) readFileSync(repoPath(s.file), "utf8");',
      'for (const [file] of [["src/cli/index.ts"]] as const) readFileSync(repoPath(file), "utf8");',
      'test.each([["src/usage/log.ts"]] as const)("%s", (file) => { readFileSync(repoPath(file), "utf8"); });',
      'const spreadRead = (p: string) => readFileSync(repoPath(...p.split("/")), "utf8");',
      'const sp = spreadRead("src/router.ts");',
      'const bareArrow = p => readFileSync(repoPath(p), "utf8");',
      'const ba = bareArrow("src/config.ts");',
      'test.each(["src/bridge.ts"])("%s", file => { readFileSync(repoPath(file), "utf8"); });',
      'const rel = readFileSync("../../src/router.ts", "utf8");',
      'const win = readFileSync("src\\\\router.ts", "utf8");',
      "",
    ].join("\n");

    const scan = scanTestFileForSourceOracles("tests/server/bypasses.test.ts", sample);
    expect(scan.reads).toBe(12);
  });

  test("ignores comments, string fixtures, non-src subtrees, temp dirs, and runtime spawns", () => {
    const sample = [
      '// readFileSync("src/router.ts", "utf8");',
      '/* await Bun.file(repoPath("src/config.ts")).text(); */',
      'const fixture = \'readFileSync(repoPath("src/core.ts"))\';',
      'const docs = readFileSync(repoPath("docs-site/src/data/models.ts"), "utf8");',
      'const tauri = readFileSync(repoPath("desktop/src-tauri/src/main.rs"), "utf8");',
      'const rust = readFileSync(repoPath("native/ocx-child/src/cli.rs"), "utf8");',
      'const pkg = readFileSync(repoPath("package.json"), "utf8");',
      'const tmp = readFileSync(join(tmpDir, "src", "index.ts"), "utf8");',
      'Bun.spawnSync([process.execPath, repoPath("src/cli/index.ts")]);',
      'mock.module("../../src/config", () => ({}));',
      "",
    ].join("\n");

    const scan = scanTestFileForSourceOracles("tests/ci-workflows/clean.test.ts", sample);
    expect(scan.reads).toBe(0);
    expect(scan.hits).toEqual([]);
  });
});

describe("source-oracle ban: allowlist enforcement and downward-only updates", () => {
  const baseAllowlist = (): SourceOracleAllowlist => ({
    version: 1,
    permanentGuards: {
      "tests/lab/guard.test.ts": "Structural import boundary guard.",
    },
    legacyAllowlist: {
      "tests/server/legacy.test.ts": 2,
      "tests/server/cleaned.test.ts": 1,
    },
  });

  test("hard-fails on any new source-oracle test file or legacy read count growth", () => {
    const scans = [
      { path: "tests/lab/guard.test.ts", reads: 9, hits: [{ line: 10, snippet: "readFileSync" }] },
      { path: "tests/server/legacy.test.ts", reads: 3, hits: [{ line: 5, snippet: "readFileSync" }] },
      { path: "tests/server/new-oracle.test.ts", reads: 1, hits: [{ line: 12, snippet: "readFileSync" }] },
    ];
    const result = evaluateSourceOracles(scans, baseAllowlist());
    expect(result.guardFiles).toBe(1);
    expect(result.legacyFiles).toBe(1);
    expect(result.failures).toHaveLength(2);
    expect(result.failures[0]).toContain("LEGACY_ORACLE_GREW tests/server/legacy.test.ts");
    expect(result.failures[1]).toContain("NEW_SOURCE_ORACLE tests/server/new-oracle.test.ts");
  });

  test("rejects stale, duplicate, or reasonless permanentGuards entries", () => {
    const bad: SourceOracleAllowlist = {
      version: 1,
      permanentGuards: {
        "tests/lab/missing.test.ts": "Missing file",
        "tests/lab/empty-reason.test.ts": "   ",
        "tests/server/legacy.test.ts": "Duplicate",
      },
      legacyAllowlist: {
        "tests/server/legacy.test.ts": 1,
      },
    };
    const existing = new Set(["tests/lab/empty-reason.test.ts", "tests/server/legacy.test.ts"]);
    const { failures } = evaluateSourceOracles([], bad, existing);
    expect(failures.some((f) => f.includes("STALE_GUARD tests/lab/missing.test.ts"))).toBe(true);
    expect(failures.some((f) => f.includes("INVALID_GUARD tests/lab/empty-reason.test.ts"))).toBe(true);
    expect(failures.some((f) => f.includes("DUPLICATE_ENTRY tests/server/legacy.test.ts"))).toBe(true);
  });

  test("updateAllowlist lowers legacy caps downward only, prunes 0s, and never adds new files without seed", () => {
    const scans = [
      { path: "tests/server/legacy.test.ts", reads: 1, hits: [] },
      { path: "tests/server/new-oracle.test.ts", reads: 4, hits: [] },
    ];
    const lowered = updateAllowlist(scans, baseAllowlist(), false);
    expect(lowered.legacyAllowlist).toEqual({ "tests/server/legacy.test.ts": 1 });

    // Growing a legacy file must not raise its cap on --update.
    const notRaised = updateAllowlist(
      [{ path: "tests/server/legacy.test.ts", reads: 5, hits: [] }],
      lowered,
      false,
    );
    expect(notRaised.legacyAllowlist).toEqual({ "tests/server/legacy.test.ts": 1 });

    // Reaching 0 prunes the file completely.
    const pruned = updateAllowlist([], lowered, false);
    expect(pruned.legacyAllowlist).toEqual({});
  });
});

describe("source-oracle ban: repository", () => {
  test("live repository passes with zero unallowlisted source-oracle reads", () => {
    const root = repoRoot();
    const allowlist = loadAllowlist(readFileSync(repoPath(ALLOWLIST_FILE), "utf8"));
    const allFiles = listTestFiles(root);
    const existingPaths = new Set(allFiles.filter((p) => existsSync(repoPath(p))));
    const { scans, filesScanned } = scanRepoSourceOracles(root);

    expect(filesScanned).toBeGreaterThan(1000);
    expect(scans.some((s) => s.path === "tests/ci-workflows/source-oracles.test.ts")).toBe(false);

    const { failures, guardFiles } = evaluateSourceOracles(scans, allowlist, existingPaths);
    expect(guardFiles).toBeGreaterThanOrEqual(25);
    expect(failures).toEqual([]);
  });
});
