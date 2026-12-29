/**
 * Test quality and anti-flake downward-only ratchet for `tests/` and `gui/tests/`.
 * CLI flags: `--update` (shrink via Math.min, prune 0s), `--json`.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { withoutGitRepositoryEnv } from "./git-repository-env";
import {
  HARD_BAN_RULES,
  RATCHET_RULES,
  TIMEOUT_THRESHOLD_MS,
  isScannedTestPath,
  isSleepExemptPath,
  scanTestSource,
  type Finding,
  type HardBanRule,
  type RatchetRule,
  type TestQualityRule,
} from "./lib/test-quality-scan";

export {
  HARD_BAN_RULES,
  RATCHET_RULES,
  TIMEOUT_THRESHOLD_MS,
  isScannedTestPath,
  isSleepExemptPath,
  scanTestSource,
  type Finding,
  type HardBanRule,
  type RatchetRule,
  type TestQualityRule,
};

export const BASELINE_REL = "tests/fixtures/test-quality-baseline.json";

export interface TestQualityBaseline {
  schemaVersion: 1;
  rules: Record<RatchetRule, Record<string, number>>;
}

export interface Regression {
  rule: RatchetRule;
  path: string;
  current: number;
  baseline: number;
  lines: number[];
}

export interface Shrinkable {
  rule: RatchetRule;
  path: string;
  current: number;
  baseline: number;
}

export interface TestQualityEvaluation {
  hardBans: Finding[];
  regressions: Regression[];
  shrinkable: Shrinkable[];
  totals: Record<TestQualityRule, number>;
}

export function emptyBaseline(): TestQualityBaseline {
  return {
    schemaVersion: 1,
    rules: {
      "mock-module": {},
      "unquarantined-skip": {},
      "unreasoned-timeout": {},
      "wall-clock-sleep": {},
      "brittle-assertion": {},
      "static-markup-render": {},
    },
  };
}

function sortRecord(input: Record<string, number>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(input).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

export function loadBaseline(text: string): TestQualityBaseline {
  const raw = JSON.parse(text) as Partial<TestQualityBaseline>;
  if (!raw || raw.schemaVersion !== 1 || typeof raw.rules !== "object" || raw.rules === null) {
    throw new Error(`invalid ${BASELINE_REL}`);
  }
  const rules = emptyBaseline().rules;
  for (const rule of RATCHET_RULES) {
    const entries = raw.rules[rule];
    if (entries === undefined) continue;
    if (typeof entries !== "object" || entries === null || Array.isArray(entries)) {
      throw new Error(`invalid ${BASELINE_REL}: rules.${rule} must be an object`);
    }
    for (const [path, count] of Object.entries(entries)) {
      if (typeof count !== "number" || !Number.isInteger(count) || count < 1) {
        throw new Error(`invalid ${BASELINE_REL}: rules.${rule}["${path}"] must be a positive integer`);
      }
      rules[rule][path] = count;
    }
    rules[rule] = sortRecord(rules[rule]);
  }
  return { schemaVersion: 1, rules };
}

export function evaluateFindings(
  findings: readonly Finding[],
  baseline: TestQualityBaseline,
): TestQualityEvaluation {
  const hardBanSet = new Set<string>(HARD_BAN_RULES);
  const hardBans: Finding[] = [];
  const totals: Record<TestQualityRule, number> = {
    "focused-test": 0,
    "test-self-assertion": 0,
    "mock-module": 0,
    "unquarantined-skip": 0,
    "unreasoned-timeout": 0,
    "wall-clock-sleep": 0,
    "brittle-assertion": 0,
    "static-markup-render": 0,
  };
  const grouped = new Map<RatchetRule, Map<string, number[]>>();
  for (const rule of RATCHET_RULES) grouped.set(rule, new Map());

  for (const finding of findings) {
    totals[finding.rule] += 1;
    if (hardBanSet.has(finding.rule)) {
      hardBans.push(finding);
    } else {
      const byFile = grouped.get(finding.rule as RatchetRule)!;
      const lines = byFile.get(finding.path);
      if (lines) lines.push(finding.line);
      else byFile.set(finding.path, [finding.line]);
    }
  }

  const regressions: Regression[] = [];
  const shrinkable: Shrinkable[] = [];

  for (const rule of RATCHET_RULES) {
    const byFile = grouped.get(rule)!;
    const baseEntries = baseline.rules[rule];
    const allPaths = new Set([...byFile.keys(), ...Object.keys(baseEntries)]);
    for (const path of [...allPaths].sort()) {
      const lines = byFile.get(path) ?? [];
      const current = lines.length;
      const cap = baseEntries[path] ?? 0;
      if (current > cap) {
        regressions.push({ rule, path, current, baseline: cap, lines });
      } else if (current < cap) {
        shrinkable.push({ rule, path, current, baseline: cap });
      }
    }
  }

  return { hardBans, regressions, shrinkable, totals };
}

/**
 * Downward-only baseline update: lowers existing caps via `Math.min` and
 * auto-prunes any file whose count reached `0` (or was deleted). Only `seed=true`
 * (first-time baseline generation) admits new files.
 */
export function updateBaseline(
  findings: readonly Finding[],
  baseline: TestQualityBaseline,
  seed: boolean,
): TestQualityBaseline {
  const counts = new Map<RatchetRule, Map<string, number>>();
  for (const rule of RATCHET_RULES) counts.set(rule, new Map());
  for (const finding of findings) {
    if ((HARD_BAN_RULES as readonly string[]).includes(finding.rule)) continue;
    const byFile = counts.get(finding.rule as RatchetRule)!;
    byFile.set(finding.path, (byFile.get(finding.path) ?? 0) + 1);
  }

  const next = emptyBaseline();
  for (const rule of RATCHET_RULES) {
    const currentByFile = counts.get(rule)!;
    const out: Record<string, number> = {};
    for (const [path, cap] of Object.entries(baseline.rules[rule])) {
      const current = currentByFile.get(path) ?? 0;
      const lowered = Math.min(cap, current);
      if (lowered > 0) out[path] = lowered;
    }
    if (seed) {
      for (const [path, current] of currentByFile) {
        if (current > 0 && out[path] === undefined) out[path] = current;
      }
    }
    next.rules[rule] = sortRecord(out);
  }
  return next;
}

export function listRepositoryTestFiles(root: string): string[] {
  const result = Bun.spawnSync(
    ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "tests", "gui/tests"],
    { cwd: root, env: withoutGitRepositoryEnv(process.env) },
  );
  if (result.exitCode !== 0) {
    throw new Error(`git ls-files failed: ${result.stderr.toString()}`);
  }
  return result.stdout
    .toString()
    .split("\0")
    .filter((path) => path !== "" && isScannedTestPath(path) && existsSync(join(root, path)))
    .sort();
}

export function scanRepositoryTests(root: string): { files: number; findings: Finding[] } {
  const paths = listRepositoryTestFiles(root);
  const findings: Finding[] = [];
  for (const path of paths) {
    const source = readFileSync(join(root, path), "utf8");
    findings.push(...scanTestSource(path, source));
  }
  return { files: paths.length, findings };
}

export function serializeBaseline(baseline: TestQualityBaseline): string {
  return `${JSON.stringify(baseline, null, 2)}\n`;
}

if (import.meta.main) {
  const started = performance.now();
  const root = resolve(import.meta.dir, "..");
  const baselinePath = join(root, BASELINE_REL);
  const existed = existsSync(baselinePath);
  const baseline = existed ? loadBaseline(readFileSync(baselinePath, "utf8")) : emptyBaseline();
  const { files, findings } = scanRepositoryTests(root);
  const ms = Math.round(performance.now() - started);

  if (process.argv.includes("--update")) {
    const next = updateBaseline(findings, baseline, !existed);
    writeFileSync(baselinePath, serializeBaseline(next));
    const totalEntries = RATCHET_RULES.reduce((sum, r) => sum + Object.keys(next.rules[r]).length, 0);
    console.log(`wrote ${BASELINE_REL} (${totalEntries} file caps across ${RATCHET_RULES.length} rules in ${ms} ms)`);
    process.exit(0);
  }

  const evaluation = evaluateFindings(findings, baseline);
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ files, ms, ...evaluation }, null, 2));
  } else if (evaluation.hardBans.length === 0 && evaluation.regressions.length === 0) {
    const shrinkNote =
      evaluation.shrinkable.length > 0
        ? `, ${evaluation.shrinkable.length} shrinkable (--update)`
        : "";
    console.log(
      `check:test-quality passed: ${files} test files scanned, 0 hard bans, 0 regressions${shrinkNote} (${ms} ms)`,
    );
  } else {
    for (const ban of evaluation.hardBans) {
      console.error(`  - [HARD BAN ${ban.rule}] ${ban.path}:${ban.line} (${ban.detail})`);
    }
    for (const reg of evaluation.regressions) {
      console.error(
        `  - [REGRESSION ${reg.rule}] ${reg.path}: ${reg.current} > baseline ${reg.baseline} (lines: ${reg.lines.slice(0, 8).join(", ")})`,
      );
    }
    console.error(
      `check:test-quality failed: ${evaluation.hardBans.length} hard ban(s), ${evaluation.regressions.length} regression(s) (${ms} ms)`,
    );
  }
  process.exit(evaluation.hardBans.length === 0 && evaluation.regressions.length === 0 ? 0 : 1);
}
