#!/usr/bin/env bun
/**
 * Choose the `gui/tests` files affected by a Stage 1 pull request diff.
 *
 * Traces the reverse import graph across BOTH `gui/` and `src/` (since `gui/tests/` imports shared
 * `src/` modules as well as `gui/src/` via relative and `@/` paths) and also matches `gui/tests/`
 * files that reference a changed file by path/basename as text.
 *
 * Falls back to `ALL` (run the entire `gui/tests` suite) on any GUI config/dependency/CSS/helper/
 * fixture/workflow/toolchain change or on any git diff error (fail-open). Stage 2 (`ci:train`,
 * `ci:full`) and Stage 3 (`workflow_dispatch`, `schedule`) always run the full `gui/tests` suite.
 *
 * Usage:
 *   bun scripts/ci/affected-gui-tests.ts --base <commit> [--relative-to-gui]
 *
 * Stdout contract:
 *   - `ALL`           -> run the full `gui/tests` directory
 *   - `NONE`          -> zero `gui/tests` files are affected by this diff
 *   - one file/line   -> run exactly these test files (repo-relative, or `tests/...` with `--relative-to-gui`)
 */
import { appendFileSync } from "node:fs";
import { basename, dirname, join, normalize } from "node:path";
import { POTENTIAL_LITERAL_ESCAPE, buildReverseGraph, changedPaths, repositorySources, textImports, withoutComments, type Sources } from "./affected-tests";

export interface GuiTestPlan {
  mode: "all" | "selected" | "none";
  reason: string;
  selected: string[];
  totalGuiTests: number;
}

const GUI_TEST = /^gui\/tests\/.+\.test\.tsx?$/;

/** Any change matching these patterns invalidates narrow GUI test selection and forces full `gui/tests`. */
const FULL_GUI_FALLBACK_PATTERNS: readonly RegExp[] = [
  /^gui\/(?:package\.json|bun\.lock|vite\.config\.ts|tsconfig(?:\.[^/]+)?\.json|index\.html|components\.json)$/,
  /^gui\/public\//,
  /^gui\/tests\/(?:helpers|fixtures)\//,
  /^gui\/.+\.css$/,
  /^(?:package\.json|bun\.lock|bunfig\.toml|tsconfig\.json)$/,
  /^\.github\/(?:workflows\/ci\.yml|actions\/)/,
  /^scripts\/(?:ci\/|test(?:\.ts$|-[^/]*\.ts$)|lib\/test-runner-bun\.ts$)/,
];

/**
 * Directory-, glob-, and dynamic-template-reading GUI tests whose inputs are discovered at runtime
 * via `readdir`/`Glob`/template paths rather than static imports or literal filenames.
 * Any changed path matching `match` selects `testFile`.
 * (`gui/tests/provider-marks-assets.test.ts` and `gui/tests/provider-icons.test.ts` scan
 * `gui/public/`, which already triggers full `gui/tests` via `FULL_GUI_FALLBACK_PATTERNS`.)
 */
export const GUI_DIRECTORY_SCANNER_RULES: readonly { readonly testFile: string; readonly match: RegExp }[] = [
  { testFile: "gui/tests/form-controls-rule.test.ts", match: /^gui\/src\/.+\.tsx$/ },
  { testFile: "gui/tests/switch-rule.test.ts", match: /^gui\/src\/.+\.tsx$/ },
  { testFile: "gui/tests/professional-rules.test.ts", match: /^gui\/src\/(?:pages|components\/(?:shared|ui-v2|v2-[^/]+))\/.+\.tsx$/ },
  { testFile: "gui/tests/control-size-rule.test.ts", match: /^gui\/src\/components\/(?:shared|ui-v2|v2-[^/]+)\/.+\.tsx?$/ },
  { testFile: "gui/tests/text-encoding-hygiene.test.ts", match: /^gui\/(?:index\.html|src\/.+\.(?:css|html|js|jsx|ts|tsx))$/ },
  { testFile: "gui/tests/i18n-pure-modules.test.ts", match: /^gui\/src\/i18n\/.+\.tsx?$/ },
  { testFile: "gui/tests/locale-parity.test.ts", match: /^gui\/src\/i18n\/.+\.tsx?$/ },
  { testFile: "gui/tests/i18n-locales.test.ts", match: /^gui\/src\/i18n\/.+\.tsx?$/ },
  { testFile: "gui/tests/remote-link.test.tsx", match: /^src\/server\/management\/link-(?:routes|enrollment|route-state|child-ops-routes)\.ts$/ },
];

const COMMON_NAMES = new Set([
  "index.ts", "index.tsx", "types.ts", "package.json", "tsconfig.json", "README.md", "AGENTS.md", "SKILL.md",
]);

function namingNeedles(file: string): string[] {
  const segments = file.split("/");
  const name = basename(file);
  const needles = [segments.slice(-2).join("/")];
  if (!COMMON_NAMES.has(name)) {
    needles.push(`"${name}"`, `'${name}'`, `/${name}`);
  }
  return needles;
}

function guiTestsNamingChanged(sources: Sources, changed: readonly string[]): string[] {
  const targets = changed.filter(path => !GUI_TEST.test(path));
  if (targets.length === 0) return [];
  const specs = targets.map(file => ({
    file,
    token: basename(file),
    needles: namingNeedles(file),
  }));
  const rawTokens = [...new Set(specs.map(spec => spec.token))];
  const matched = new Set<string>();

  for (const path of sources.paths) {
    if (!GUI_TEST.test(path)) continue;
    const raw = sources.read(path);
    if (!rawTokens.some(token => raw.includes(token)) && !POTENTIAL_LITERAL_ESCAPE.test(raw)) continue;
    const text = withoutComments(path, raw).replace(/["'`],\s*["'`]/g, "/");
    for (const spec of specs) {
      if (spec.needles.some(needle => text.includes(needle))) {
        matched.add(path);
        break;
      }
    }
  }
  return [...matched];
}

export function planAffectedGuiTests(sources: Sources, changed: readonly string[]): GuiTestPlan {
  const allGuiTests = [...sources.paths].filter(path => GUI_TEST.test(path)).sort();
  if (allGuiTests.length === 0) {
    return { mode: "all", reason: "no gui/tests discovered (fail-open)", selected: [], totalGuiTests: 0 };
  }

  for (const path of changed) {
    if (FULL_GUI_FALLBACK_PATTERNS.some(pattern => pattern.test(path))) {
      return {
        mode: "all",
        reason: `shared GUI/harness/config input changed (${path})`,
        selected: allGuiTests,
        totalGuiTests: allGuiTests.length,
      };
    }
  }

  // Modules under gui/, src/, data/, tests/helpers/, and scripts/ can be imported by gui/tests/.
  const scopedPaths = new Set<string>();
  for (const path of sources.paths) {
    if (
      path.startsWith("gui/")
      || path.startsWith("src/")
      || path.startsWith("data/")
      || path.startsWith("tests/helpers/")
      || path.startsWith("scripts/")
    ) {
      scopedPaths.add(path);
    }
  }
  const importers = buildReverseGraph({ paths: scopedPaths, read: sources.read });
  // Include changed paths (e.g. deleted or renamed modules absent from HEAD's `git ls-files`)
  // as valid resolution targets so dangling extensionless imports in `gui/tests/` are still caught.
  const knownTargets = new Set<string>([...scopedPaths, ...changed]);
  // Also include `import type` and re-export edges via textImports (Bun.Transpiler.scanImports drops type-only imports).
  const RESOLVE = ["", ".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs", ".json", "/index.ts", "/index.tsx"];
  for (const path of scopedPaths) {
    if (!/\.(?:[cm]?[jt]s|[jt]sx)$/.test(path)) continue;
    for (const specifier of textImports(sources.read(path))) {
      if (specifier.startsWith("@/") && !path.startsWith("gui/")) continue;
      const from = specifier.startsWith("@/") ? join("gui/src", specifier.slice(2)) : join(dirname(path), specifier);
      const target = normalize(from).replaceAll("\\", "/");
      const found = RESOLVE.map(suffix => target + suffix).find(candidate => knownTargets.has(candidate))
        ?? [".ts", ".tsx"].map(suffix => target.replace(/\.jsx?$/, suffix)).find(candidate => knownTargets.has(candidate));
      if (!found) continue;
      let set = importers.get(found);
      if (!set) importers.set(found, set = new Set());
      set.add(path);
    }
  }

  const reached = new Set<string>(changed);
  let frontier = [...changed];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const file of frontier) {
      for (const importer of importers.get(file) ?? []) {
        if (reached.has(importer)) continue;
        reached.add(importer);
        next.push(importer);
      }
    }
    frontier = next;
  }

  for (const named of guiTestsNamingChanged(sources, changed)) {
    reached.add(named);
  }

  for (const rule of GUI_DIRECTORY_SCANNER_RULES) {
    if (sources.paths.has(rule.testFile) && changed.some(path => rule.match.test(path))) {
      reached.add(rule.testFile);
    }
  }

  const selected = allGuiTests.filter(testFile => reached.has(testFile));
  if (selected.length === 0) {
    return {
      mode: "none",
      reason: "no gui/tests file reached by changed modules",
      selected: [],
      totalGuiTests: allGuiTests.length,
    };
  }
  // If >60% of the GUI suite is affected, running the whole directory is cleaner and avoids argv bloat.
  if (selected.length >= Math.ceil(allGuiTests.length * 0.6)) {
    return {
      mode: "all",
      reason: `${selected.length}/${allGuiTests.length} GUI tests reached (>=60% threshold)`,
      selected: allGuiTests,
      totalGuiTests: allGuiTests.length,
    };
  }
  return {
    mode: "selected",
    reason: `${selected.length}/${allGuiTests.length} GUI tests reached via import/data graph`,
    selected,
    totalGuiTests: allGuiTests.length,
  };
}

export function formatGuiTestSummary(plan: GuiTestPlan): string {
  if (plan.mode === "all") {
    return `**GUI tests (full suite)**: running all ${plan.totalGuiTests} files (${plan.reason}).\n`;
  }
  if (plan.mode === "none") {
    return `**GUI tests (Stage 1 affected)**: 0 of ${plan.totalGuiTests} files affected (${plan.reason}). Full suite runs on \`ci:train\` / \`ci:full\` and Stage 3 \`dev\` dispatches.\n`;
  }
  return `**GUI tests (Stage 1 affected)**: running ${plan.selected.length} of ${plan.totalGuiTests} files (${plan.reason}). Full suite runs on \`ci:train\` / \`ci:full\` and Stage 3 \`dev\` dispatches.\n`;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const baseIdx = args.indexOf("--base");
  const base = baseIdx >= 0 ? args[baseIdx + 1] : undefined;
  const relativeToGui = args.includes("--relative-to-gui");
  if (!base || base.startsWith("-")) {
    console.error("usage: affected-gui-tests.ts --base <commit> [--relative-to-gui]");
    process.exit(64);
  }

  let plan: GuiTestPlan;
  try {
    plan = planAffectedGuiTests(repositorySources(), changedPaths(base));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`affected-gui-tests: falling back to ALL (${detail})`);
    plan = { mode: "all", reason: `diff/graph error (${detail})`, selected: [], totalGuiTests: 0 };
  }

  const summary = formatGuiTestSummary(plan);
  console.error(summary.trim());
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  }

  if (plan.mode === "all") {
    console.log("ALL");
  } else if (plan.mode === "none") {
    console.log("NONE");
  } else {
    for (const file of plan.selected) {
      console.log(relativeToGui ? file.replace(/^gui\//, "") : file);
    }
  }
}
