/**
 * Unit and repository contract tests for:
 *   - `scripts/check-vague-modules.ts` (vague dumping-ground names + non-index pure wrapper re-exports)
 *   - `scripts/check-unused-exports.ts` (static unused-export graph over `src/`)
 *   - `gui/doctor.config.json` (scoped React Doctor bloat guards)
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { loadConfiguration, type Entrypoints } from "../../scripts/check-arch";
import {
  BASELINE_REL as UNUSED_BASELINE_REL,
  analyzeModule,
  buildRepositoryTree,
  evaluateUnusedExports,
  loadBaseline as loadUnusedBaseline,
  scanUnusedExports,
  updateBaseline as updateUnusedBaseline,
  type RepoFileTree,
} from "../../scripts/check-unused-exports";
import {
  BASELINE_REL as VAGUE_BASELINE_REL,
  evaluateScan as evaluateVagueScan,
  isVagueModulePath,
  isWrapperReexportShim,
  loadBaseline as loadVagueBaseline,
  scanRepositoryModules,
  updateBaseline as updateVagueBaseline,
} from "../../scripts/check-vague-modules";
import { repoPath, repoRoot } from "../helpers/repo-root";
import { STORE_BUDGET_MS } from "../helpers/test-budget";

const syntheticTree = (files: Record<string, string>): RepoFileTree => ({
  paths: new Set(Object.keys(files)),
  read: (path) => files[path]!,
});

const SYNTHETIC_ENTRYPOINTS: Entrypoints = {
  roots: [{ path: "src/index.ts", kind: "package", declaredIn: "package.json", reference: "./src/index.ts" }],
  loadedByPath: [],
};

describe("check-vague-modules: naming and wrapper re-export rules", () => {
  test("rejects vague dumping-ground basenames and suffixes while allowing domain names", () => {
    for (const bad of [
      "src/routing/helpers.ts",
      "src/routing/helper.ts",
      "src/lib/utils.ts",
      "gui/src/util.ts",
      "src/foo/misc.ts",
      "src/foo/common.ts",
      "gui/src/pages/shared.ts",
      "src/server/foo-utils.ts",
      "gui/src/components/bar-helpers.tsx",
      "src/adapters/x-common.ts",
      "gui/src/pages/z-shared.ts",
    ]) {
      expect(isVagueModulePath(bad), bad).toBe(true);
    }

    for (const good of [
      "src/routing/policy.ts",
      "src/adapters/base.ts",
      "src/types/config.ts",
      "src/server/responses/core.ts",
      "gui/src/components/claude-code-background-helper.tsx",
      "src/usage/shared-ledger-scan.ts",
    ]) {
      expect(isVagueModulePath(good), good).toBe(false);
    }
  });

  test("rejects non-index pure re-export shims while allowing index barrels, declarations, and real logic", () => {
    expect(isWrapperReexportShim("src/foo/facade.ts", `// comment\nexport * from "./impl";\n`)).toBe(true);
    expect(isWrapperReexportShim("src/foo/facade.ts", `export { a, type B as C } from "./impl";\n`)).toBe(true);
    expect(
      isWrapperReexportShim("src/foo/facade.ts", `import { a } from "./impl";\nexport { a };\n`),
    ).toBe(true);
    expect(
      isWrapperReexportShim("src/foo/default-shim.ts", `import impl from "./impl";\nexport default impl;\n`),
    ).toBe(true);
    expect(
      isWrapperReexportShim("src/foo/json-shim.ts", `import data from "./data.json" with { type: "json" };\nexport default data;\n`),
    ).toBe(true);

    // Barrel index.* files are allowed.
    expect(isWrapperReexportShim("src/foo/index.ts", `export * from "./impl";\n`)).toBe(false);
    // Declaration files are allowed.
    expect(isWrapperReexportShim("src/foo/facade.d.mts", `export * from "./impl";\n`)).toBe(false);
    // Side-effect imports execute runtime logic.
    expect(isWrapperReexportShim("src/foo/init.ts", `import "./register";\nexport * from "./impl";\n`)).toBe(false);
    // Modules with local definitions are not pure shims.
    expect(
      isWrapperReexportShim("src/foo/real.ts", `export * from "./impl";\nexport const VERSION = 1;\n`),
    ).toBe(false);
    // Empty file is not a re-export shim.
    expect(isWrapperReexportShim("src/foo/empty.ts", `// nothing here\n`)).toBe(false);
  });

  test("downward-only update removes resolved paths and never admits new violations", () => {
    const baseline = {
      schemaVersion: 1 as const,
      vagueFiles: ["src/a/utils.ts", "src/old/shared.ts"],
      wrapperReexports: ["src/a/shim.ts", "src/old/shim.ts"],
    };
    const current = {
      vagueFiles: ["src/a/utils.ts", "src/new/helpers.ts"],
      wrapperReexports: ["src/a/shim.ts", "src/new/shim.ts"],
    };
    const ev = evaluateVagueScan(current, baseline);
    expect(ev.addedVagueFiles).toEqual(["src/new/helpers.ts"]);
    expect(ev.resolvedVagueFiles).toEqual(["src/old/shared.ts"]);
    expect(ev.addedWrapperReexports).toEqual(["src/new/shim.ts"]);
    expect(ev.resolvedWrapperReexports).toEqual(["src/old/shim.ts"]);

    const updated = updateVagueBaseline(current, baseline, false);
    expect(updated.vagueFiles).toEqual(["src/a/utils.ts"]);
    expect(updated.wrapperReexports).toEqual(["src/a/shim.ts"]);
  });
});

describe("check-unused-exports: static export/import graph", () => {
  test("does not misparse generic type commas or generic arrow functions as extra exported identifiers", () => {
    const parsed = analyzeModule(
      "src/example.ts",
      [
        `export const REGISTRY: Record<string, number> = {};`,
        `export const CACHE = new Map<string, readonly string[]>();`,
        `export const pair = <T, U>(a: T, b: U): [T, U] => [a, b];`,
        `export const maybePair = ok ? <T, U>(a: T, b: U) => [a, b] : null;`,
        `export const { first, second: renamed } = sourceObj;`,
        `export type Alias = Map<string, boolean>;`,
      ].join("\n"),
    );
    expect([...parsed.exports].sort()).toEqual(["Alias", "CACHE", "REGISTRY", "first", "maybePair", "pair", "renamed"]);
  });

  test("handles dynamic import().then(...), typed dynamic imports, (await import()).prop, and non-src re-export consumers", () => {
    const tree = syntheticTree({
      "src/index.ts": [
        `export function boot() {`,
        `  import("./lazy-then").then((m) => m.runLazy());`,
        `  import("./lazy-destruct").then(({ pickMe }) => pickMe());`,
        `  const typed: { usedProp: number } = await import("./typed-dyn");`,
        `  const direct = (await import("./paren-dyn")).pickedFn();`,
        `  return [typed, direct];`,
        `}`,
      ].join("\n"),
      "src/lazy-then.ts": `export function runLazy() { return 1; }\n`,
      "src/lazy-destruct.ts": `export function pickMe() { return 1; }\nexport function skipMe() { return 2; }\n`,
      "src/typed-dyn.ts": `export const usedProp = 1;\nexport const otherProp = 2;\n`,
      "src/paren-dyn.ts": `export function pickedFn() { return 1; }\nexport function unusedFn() { return 2; }\n`,
      "src/reexported-by-bin.ts": `export const binExport = 1;\n`,
      "bin/proxy.mjs": `export { binExport } from "../src/reexported-by-bin.ts";\n`,
    });

    const scan = scanUnusedExports(tree, SYNTHETIC_ENTRYPOINTS);
    expect(scan.deadExports).toEqual({
      "src/lazy-destruct.ts": ["skipMe"],
      "src/paren-dyn.ts": ["unusedFn"],
    });
    expect(scan.testOnlyExports).toEqual({});
  });

  test("distinguishes production-used, test-only, and dead exports while honoring entrypoints and re-exports", () => {
    const tree = syntheticTree({
      "src/index.ts": `export { startApp } from "./app";\nexport const publicSurface = 1;\n`,
      "src/app.ts": [
        `import { usedHelper } from "./barrel";`,
        `import * as ns from "./ns-mod";`,
        `export function startApp() { return usedHelper() + ns.a; }`,
        `export function testHelperOnly() { return 1; }`,
        `export function deadHelper() { return 2; }`,
      ].join("\n"),
      "src/barrel.ts": `export * from "./leaf";\n`,
      "src/leaf.ts": `export function usedHelper() { return 1; }\nexport function unusedLeaf() { return 0; }\n`,
      "src/ns-mod.ts": `export const a = 1;\nexport const b = 2;\n`,
      "src/dyn.ts": `export const lazyUsed = 1;\nexport const lazyDead = 2;\n`,
      "bin/cli.mjs": `const { lazyUsed } = await import("../src/dyn.ts"); console.log(lazyUsed);\n`,
      "tests/app.test.ts": `import { testHelperOnly } from "../src/app"; void testHelperOnly;\n`,
    });

    const scan = scanUnusedExports(tree, SYNTHETIC_ENTRYPOINTS);
    expect(scan.deadExports).toEqual({
      "src/app.ts": ["deadHelper"],
      "src/dyn.ts": ["lazyDead"],
      "src/leaf.ts": ["unusedLeaf"],
    });
    expect(scan.testOnlyExports).toEqual({
      "src/app.ts": ["testHelperOnly"],
    });
  });

  test("downward-only update strictly shrinks dead and test-only baselines and permits dead -> test-only migration", () => {
    const baseline = {
      schemaVersion: 1 as const,
      deadExports: { "src/a.ts": ["keepDead", "fixedDead", "gainedTest"] },
      testOnlyExports: { "src/b.ts": ["keepTest", "wiredProd"] },
    };
    const current = {
      deadExports: { "src/a.ts": ["keepDead", "newDead"] },
      testOnlyExports: {
        "src/a.ts": ["gainedTest"],
        "src/b.ts": ["keepTest"],
        "src/c.ts": ["newTestOnly"],
      },
    };
    const ev = evaluateUnusedExports(current, baseline);
    expect(ev.addedDead).toEqual([{ path: "src/a.ts", symbol: "newDead" }]);
    expect(ev.resolvedDead).toEqual([
      { path: "src/a.ts", symbol: "fixedDead" },
      { path: "src/a.ts", symbol: "gainedTest" },
    ]);
    // `gainedTest` migrated downward from dead -> test-only and is NOT a regression; `newTestOnly` IS.
    expect(ev.addedTestOnly).toEqual([{ path: "src/c.ts", symbol: "newTestOnly" }]);
    expect(ev.resolvedTestOnly).toEqual([{ path: "src/b.ts", symbol: "wiredProd" }]);

    const updated = updateUnusedBaseline(current, baseline, false);
    expect(updated.deadExports).toEqual({ "src/a.ts": ["keepDead"] });
    expect(updated.testOnlyExports).toEqual({
      "src/a.ts": ["gainedTest"],
      "src/b.ts": ["keepTest"],
    });
  });
});

describe("gui/doctor.config.json: scoped bloat guards", () => {
  test("keeps no-giant-component and bloat rules globally active with explicit existing file overrides", () => {
    const config = JSON.parse(readFileSync(repoPath("gui/doctor.config.json"), "utf8")) as {
      blocking?: string;
      rules?: Record<string, string>;
      ignore?: { overrides?: Array<{ files?: string[]; rules?: string[] }> };
    };

    expect(config.blocking).toBe("warning");
    for (const enabledRule of [
      "react-doctor/no-giant-component",
      "react-doctor/no-derived-state",
      "react-doctor/no-derived-state-effect",
      "react-doctor/prefer-useReducer",
      "react-doctor/only-export-components",
      "react-doctor/no-pass-data-to-parent",
      "react-doctor/no-pass-live-state-to-parent",
      "react-doctor/no-prop-callback-in-effect",
      "react-doctor/prefer-html-dialog",
      "react-doctor/rerender-state-only-in-handlers",
      "react-doctor/js-hoist-intl",
      "react-doctor/prefer-use-effect-event",
    ]) {
      expect(config.rules?.[enabledRule], `${enabledRule} must not be globally off`).toBeUndefined();
    }

    const overrides = config.ignore?.overrides ?? [];
    expect(overrides.length).toBeGreaterThan(0);
    const modelsOverrides = overrides.filter((entry) => (entry.files ?? []).includes("src/pages/Models.tsx"));
    expect(modelsOverrides).toHaveLength(1);
    expect(modelsOverrides[0]!.rules).toContain("react-doctor/no-giant-component");

    for (const entry of overrides) {
      const files = entry.files ?? [];
      expect(files.length).toBeGreaterThan(0);
      expect(new Set(files).size).toBe(files.length);
      for (const rel of files) {
        expect(existsSync(repoPath("gui", rel)), `override references missing gui/${rel}`).toBe(true);
      }
    }
  });
});

describe("module-hygiene: repository ratchets", () => {
  test("vague-modules and wrapper-reexport baseline has no regressions and is non-vacuous", () => {
    const root = repoRoot();
    const baseline = loadVagueBaseline(readFileSync(repoPath(VAGUE_BASELINE_REL), "utf8"));
    for (const path of [...baseline.vagueFiles, ...baseline.wrapperReexports]) {
      expect(existsSync(repoPath(path)), `baseline references missing file ${path}`).toBe(true);
    }
    const scan = scanRepositoryModules(root);
    expect(scan.files).toBeGreaterThan(4_000);
    const ev = evaluateVagueScan(scan, baseline);
    expect(ev.addedVagueFiles).toEqual([]);
    expect(ev.addedWrapperReexports).toEqual([]);
  }, STORE_BUDGET_MS);

  test("unused-exports baseline has no regressions and is non-vacuous", () => {
    const root = repoRoot();
    const baseline = loadUnusedBaseline(readFileSync(repoPath(UNUSED_BASELINE_REL), "utf8"));
    for (const path of [...Object.keys(baseline.deadExports), ...Object.keys(baseline.testOnlyExports)]) {
      expect(existsSync(repoPath(path)), `baseline references missing file ${path}`).toBe(true);
    }
    const { entrypoints } = loadConfiguration(root);
    const scan = scanUnusedExports(buildRepositoryTree(root), entrypoints);
    expect(scan.producerFiles).toBeGreaterThan(3_000);
    const ev = evaluateUnusedExports(scan, baseline);
    expect(ev.addedDead).toEqual([]);
    expect(ev.addedTestOnly).toEqual([]);
  }, STORE_BUDGET_MS);
});
