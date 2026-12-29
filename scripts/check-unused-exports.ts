/**
 * Static unused-export downward-only ratchet over `src/`.
 * CLI flags: `--update` (strictly shrink baseline), `--json`.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfiguration } from "./check-arch";
import {
  buildRepositoryTree,
  scanUnusedExports,
  sortExportMap,
  type RepoFileTree,
  type UnusedExportsScan,
} from "./lib/unused-exports-graph";
import {
  analyzeModule,
  type ImportUse,
  type ModuleExportsAndImports,
  type ReexportEdge,
} from "./lib/unused-exports-parse";

export {
  analyzeModule,
  buildRepositoryTree,
  scanUnusedExports,
  type ImportUse,
  type ModuleExportsAndImports,
  type ReexportEdge,
  type RepoFileTree,
  type UnusedExportsScan,
};

export const BASELINE_REL = "tests/fixtures/unused-exports-baseline.json";

export interface UnusedExportsBaseline {
  schemaVersion: 1;
  deadExports: Record<string, string[]>;
  testOnlyExports: Record<string, string[]>;
}

export interface UnusedExportsEvaluation {
  addedDead: Array<{ path: string; symbol: string }>;
  addedTestOnly: Array<{ path: string; symbol: string }>;
  resolvedDead: Array<{ path: string; symbol: string }>;
  resolvedTestOnly: Array<{ path: string; symbol: string }>;
}

export function emptyBaseline(): UnusedExportsBaseline {
  return { schemaVersion: 1, deadExports: {}, testOnlyExports: {} };
}

function normalizeSymbolMap(raw: unknown, label: string): Record<string, string[]> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`invalid ${BASELINE_REL}: ${label} must be an object`);
  }
  const out: Record<string, string[]> = {};
  for (const [path, list] of Object.entries(raw)) {
    if (!Array.isArray(list) || !list.every((s) => typeof s === "string" && s.length > 0)) {
      throw new Error(`invalid ${BASELINE_REL}: ${label}["${path}"] must be a non-empty string[]`);
    }
    const sorted = [...new Set(list)].sort();
    if (sorted.length > 0) out[path] = sorted;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function loadBaseline(text: string): UnusedExportsBaseline {
  const raw = JSON.parse(text) as Partial<UnusedExportsBaseline>;
  if (!raw || raw.schemaVersion !== 1) throw new Error(`invalid ${BASELINE_REL}`);
  return {
    schemaVersion: 1,
    deadExports: normalizeSymbolMap(raw.deadExports ?? {}, "deadExports"),
    testOnlyExports: normalizeSymbolMap(raw.testOnlyExports ?? {}, "testOnlyExports"),
  };
}

function diffSymbolMaps(
  current: Readonly<Record<string, string[]>>,
  baseline: Readonly<Record<string, string[]>>,
): { added: Array<{ path: string; symbol: string }>; resolved: Array<{ path: string; symbol: string }> } {
  const added: Array<{ path: string; symbol: string }> = [];
  const resolved: Array<{ path: string; symbol: string }> = [];
  const allPaths = new Set([...Object.keys(current), ...Object.keys(baseline)]);
  for (const path of [...allPaths].sort()) {
    const curSet = new Set(current[path] ?? []);
    const baseSet = new Set(baseline[path] ?? []);
    for (const symbol of [...curSet].sort()) {
      if (!baseSet.has(symbol)) added.push({ path, symbol });
    }
    for (const symbol of [...baseSet].sort()) {
      if (!curSet.has(symbol)) resolved.push({ path, symbol });
    }
  }
  return { added, resolved };
}

export function evaluateUnusedExports(
  scan: Pick<UnusedExportsScan, "deadExports" | "testOnlyExports">,
  baseline: UnusedExportsBaseline,
): UnusedExportsEvaluation {
  const dead = diffSymbolMaps(scan.deadExports, baseline.deadExports);
  // A baselined dead export gaining a test moves from `deadExports` -> `testOnlyExports`,
  // which is an improvement (never a regression). Only genuinely new test-only exports fail.
  const addedTestOnly: Array<{ path: string; symbol: string }> = [];
  const resolvedTestOnly: Array<{ path: string; symbol: string }> = [];
  const testOnlyPaths = new Set([...Object.keys(scan.testOnlyExports), ...Object.keys(baseline.testOnlyExports)]);
  for (const path of [...testOnlyPaths].sort()) {
    const curSet = new Set(scan.testOnlyExports[path] ?? []);
    const baseTestSet = new Set(baseline.testOnlyExports[path] ?? []);
    const baseDeadSet = new Set(baseline.deadExports[path] ?? []);
    for (const symbol of [...curSet].sort()) {
      if (!baseTestSet.has(symbol) && !baseDeadSet.has(symbol)) addedTestOnly.push({ path, symbol });
    }
    for (const symbol of [...baseTestSet].sort()) {
      if (!curSet.has(symbol)) resolvedTestOnly.push({ path, symbol });
    }
  }
  return {
    addedDead: dead.added,
    resolvedDead: dead.resolved,
    addedTestOnly,
    resolvedTestOnly,
  };
}

function intersectSymbolMaps(
  current: Readonly<Record<string, string[]>>,
  baseline: Readonly<Record<string, string[]>>,
): Record<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [path, baseList] of Object.entries(baseline)) {
    const curSet = new Set(current[path] ?? []);
    const kept = baseList.filter((symbol) => curSet.has(symbol));
    if (kept.length > 0) out.set(path, kept);
  }
  return sortExportMap(out);
}

/**
 * Downward-only baseline update: strictly shrinks unused exports. Resolved exports
 * and deleted files are pruned; a legacy `deadExport` that gains test coverage may
 * migrate downward into `testOnlyExports`; ZERO new unused exports are admitted.
 */
export function updateBaseline(
  scan: Pick<UnusedExportsScan, "deadExports" | "testOnlyExports">,
  baseline: UnusedExportsBaseline,
  seed: boolean,
): UnusedExportsBaseline {
  if (seed) {
    return {
      schemaVersion: 1,
      deadExports: normalizeSymbolMap(scan.deadExports, "deadExports"),
      testOnlyExports: normalizeSymbolMap(scan.testOnlyExports, "testOnlyExports"),
    };
  }
  const testOnlyOut = new Map<string, string[]>();
  const eligiblePaths = new Set([...Object.keys(baseline.testOnlyExports), ...Object.keys(baseline.deadExports)]);
  for (const path of eligiblePaths) {
    const curTestSet = new Set(scan.testOnlyExports[path] ?? []);
    if (curTestSet.size === 0) continue;
    const allowed = new Set([...(baseline.testOnlyExports[path] ?? []), ...(baseline.deadExports[path] ?? [])]);
    const kept = [...curTestSet].filter((symbol) => allowed.has(symbol));
    if (kept.length > 0) testOnlyOut.set(path, kept);
  }
  return {
    schemaVersion: 1,
    deadExports: intersectSymbolMaps(scan.deadExports, baseline.deadExports),
    testOnlyExports: sortExportMap(testOnlyOut),
  };
}

/** Compact deterministic JSON serialization (stays well under repository file-size caps). */
export function serializeBaseline(baseline: UnusedExportsBaseline): string {
  const formatSection = (name: string, record: Record<string, string[]>, trailingComma: string): string => {
    const entries = Object.entries(record);
    if (entries.length === 0) return `  ${JSON.stringify(name)}: {}${trailingComma}`;
    const perLine = entries.length > 400 ? 2 : 1;
    const rows: string[] = [];
    for (let i = 0; i < entries.length; i += perLine) {
      const slice = entries
        .slice(i, i + perLine)
        .map(([path, symbols]) => `${JSON.stringify(path)}: ${JSON.stringify(symbols)}`)
        .join(", ");
      rows.push(`    ${slice}${i + perLine < entries.length ? "," : ""}`);
    }
    return [`  ${JSON.stringify(name)}: {`, ...rows, `  }${trailingComma}`].join("\n");
  };
  return [
    "{",
    `  "schemaVersion": ${baseline.schemaVersion},`,
    formatSection("deadExports", baseline.deadExports, ","),
    formatSection("testOnlyExports", baseline.testOnlyExports, ""),
    "}",
    "",
  ].join("\n");
}

if (import.meta.main) {
  const started = performance.now();
  const root = resolve(import.meta.dir, "..");
  const baselinePath = join(root, BASELINE_REL);
  const existed = existsSync(baselinePath);
  const baseline = existed ? loadBaseline(readFileSync(baselinePath, "utf8")) : emptyBaseline();
  const { entrypoints } = loadConfiguration(root);
  const scan = scanUnusedExports(buildRepositoryTree(root), entrypoints);
  const ms = Math.round(performance.now() - started);

  if (process.argv.includes("--update")) {
    const next = updateBaseline(scan, baseline, !existed);
    writeFileSync(baselinePath, serializeBaseline(next));
    const deadCount = Object.values(next.deadExports).reduce((s, list) => s + list.length, 0);
    const testOnlyCount = Object.values(next.testOnlyExports).reduce((s, list) => s + list.length, 0);
    console.log(
      `wrote ${BASELINE_REL} (${deadCount} dead exports across ${Object.keys(next.deadExports).length} files, ${testOnlyCount} test-only exports across ${Object.keys(next.testOnlyExports).length} files in ${ms} ms)`,
    );
    process.exit(0);
  }

  const evaluation = evaluateUnusedExports(scan, baseline);
  const regressions = evaluation.addedDead.length + evaluation.addedTestOnly.length;
  const resolved = evaluation.resolvedDead.length + evaluation.resolvedTestOnly.length;

  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ producerFiles: scan.producerFiles, consumerFiles: scan.consumerFiles, totalExports: scan.totalExports, ms, ...evaluation }, null, 2));
  } else if (regressions === 0) {
    const deadCount = Object.values(scan.deadExports).reduce((s, list) => s + list.length, 0);
    const testOnlyCount = Object.values(scan.testOnlyExports).reduce((s, list) => s + list.length, 0);
    const note = resolved > 0 ? `, ${resolved} resolved (--update)` : "";
    console.log(
      `check:unused-exports passed: ${scan.producerFiles} src/ modules (${scan.totalExports} exports, ${deadCount} baselined dead, ${testOnlyCount} baselined test-only${note}) (${ms} ms)`,
    );
  } else {
    for (const item of evaluation.addedDead) {
      console.error(`  - [NEW DEAD EXPORT] ${item.path}: ${item.symbol} (0 production and 0 test consumers)`);
    }
    for (const item of evaluation.addedTestOnly) {
      console.error(`  - [NEW TEST-ONLY EXPORT] ${item.path}: ${item.symbol} (0 production consumers; imported only by tests/)`);
    }
    console.error(`check:unused-exports failed: ${regressions} new unused export(s) (${ms} ms)`);
  }
  process.exit(regressions === 0 ? 0 : 1);
}
