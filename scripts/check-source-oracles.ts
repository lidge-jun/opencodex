/**
 * Static ban on brittle test files reading `src/` or `gui/src/` source code as text.
 *
 * Scans `tests/` (excluding `tests/fixtures/`) and `gui/tests/` and enforces two
 * explicit buckets in `scripts/arch/source-oracle-allowlist.json`:
 *   - `permanentGuards`: genuine structural, AST, security, boundary, or SSOT guards.
 *   - `legacyAllowlist`: downward-only `{ path: maxReadCount }` map; auto-pruned at 0.
 *
 * Usage:
 *   bun scripts/check-source-oracles.ts            # enforce ban and ceilings
 *   bun scripts/check-source-oracles.ts --update   # tighten legacy counts downward & prune 0s
 *   bun scripts/check-source-oracles.ts --json     # emit JSON report
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { withoutGitRepositoryEnv } from "./git-repository-env";
import {
  scanTestFileForSourceOracles,
  type FileOracleScan,
  type SourceOracleHit,
} from "./lib/source-oracle-scan";

export { scanTestFileForSourceOracles, type FileOracleScan, type SourceOracleHit };

export const ALLOWLIST_FILE = "scripts/arch/source-oracle-allowlist.json";

const CODE_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".cjs", ".mjs", ".mts", ".cts"]);

export interface SourceOracleAllowlist {
  version: 1;
  permanentGuards: Record<string, string>;
  legacyAllowlist: Record<string, number>;
}

export interface SourceOracleReport {
  failures: string[];
  filesScanned: number;
  guardFiles: number;
  legacyFiles: number;
  legacyTotalReads: number;
  ms: number;
}

export function isScannedTestPath(rawPath: string): boolean {
  const path = rawPath.replace(/\\/g, "/");
  if (path.startsWith("tests/fixtures/")) return false;
  if (!path.startsWith("tests/") && !path.startsWith("gui/tests/")) return false;
  return CODE_EXT.has(extname(path));
}

export function listTestFiles(repoRoot: string): string[] {
  const result = Bun.spawnSync(
    ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "tests", "gui/tests"],
    { cwd: repoRoot, env: withoutGitRepositoryEnv(process.env) },
  );
  if (result.exitCode !== 0) {
    throw new Error(`git ls-files failed: ${new TextDecoder().decode(result.stderr)}`);
  }
  return new TextDecoder()
    .decode(result.stdout)
    .split("\0")
    .filter((p) => p.length > 0 && isScannedTestPath(p))
    .sort();
}

function readIfExists(absPath: string): string | null {
  try {
    return readFileSync(absPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export function scanRepoSourceOracles(repoRoot: string): { scans: FileOracleScan[]; filesScanned: number } {
  const files = listTestFiles(repoRoot);
  const scans: FileOracleScan[] = [];
  let filesScanned = 0;
  for (const rel of files) {
    const text = readIfExists(join(repoRoot, rel));
    if (text === null) continue;
    filesScanned += 1;
    const result = scanTestFileForSourceOracles(rel, text);
    if (result.reads > 0) scans.push(result);
  }
  return { scans, filesScanned };
}

export function loadAllowlist(text: string): SourceOracleAllowlist {
  const raw = JSON.parse(text) as Partial<SourceOracleAllowlist>;
  if (
    raw.version !== 1
    || typeof raw.permanentGuards !== "object"
    || raw.permanentGuards === null
    || Array.isArray(raw.permanentGuards)
    || typeof raw.legacyAllowlist !== "object"
    || raw.legacyAllowlist === null
    || Array.isArray(raw.legacyAllowlist)
  ) {
    throw new Error(`invalid ${ALLOWLIST_FILE}: expected { version: 1, permanentGuards, legacyAllowlist }`);
  }
  return raw as SourceOracleAllowlist;
}

export function evaluateSourceOracles(
  scans: FileOracleScan[],
  allowlist: SourceOracleAllowlist,
  existingPaths?: ReadonlySet<string>,
): { failures: string[]; guardFiles: number; legacyFiles: number; legacyTotalReads: number } {
  const failures: string[] = [];

  for (const [path, reason] of Object.entries(allowlist.permanentGuards)) {
    if (typeof reason !== "string" || reason.trim().length === 0) {
      failures.push(`INVALID_GUARD ${path}: permanentGuards entry needs a non-empty reason`);
    }
    if (Object.hasOwn(allowlist.legacyAllowlist, path)) {
      failures.push(`DUPLICATE_ENTRY ${path}: listed in both permanentGuards and legacyAllowlist`);
    }
    if (existingPaths && !existingPaths.has(path)) {
      failures.push(`STALE_GUARD ${path}: permanentGuards entry does not exist`);
    }
  }

  for (const [path, cap] of Object.entries(allowlist.legacyAllowlist)) {
    if (typeof cap !== "number" || !Number.isInteger(cap) || cap < 1) {
      failures.push(`INVALID_LEGACY_CAP ${path}: cap must be a positive integer`);
    }
  }

  let guardFiles = 0;
  let legacyFiles = 0;
  let legacyTotalReads = 0;

  for (const scan of scans) {
    if (scan.reads === 0) continue;
    if (Object.hasOwn(allowlist.permanentGuards, scan.path)) {
      guardFiles += 1;
      continue;
    }
    const cap = allowlist.legacyAllowlist[scan.path];
    if (cap === undefined) {
      const lines = scan.hits.slice(0, 5).map((h) => `L${h.line}`).join(", ");
      failures.push(
        `NEW_SOURCE_ORACLE ${scan.path}: ${scan.reads} source-text read(s) (${lines}) — test runtime behavior instead of reading src/ or gui/src/ as text`,
      );
      continue;
    }
    legacyFiles += 1;
    legacyTotalReads += scan.reads;
    if (scan.reads > cap) {
      failures.push(
        `LEGACY_ORACLE_GREW ${scan.path}: ${scan.reads} source-text read(s) exceeds legacy cap ${cap}`,
      );
    }
  }

  return { failures: failures.sort(), guardFiles, legacyFiles, legacyTotalReads };
}

function sortObject<T>(input: Record<string, T>): Record<string, T> {
  return Object.fromEntries(
    Object.entries(input).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

export function updateAllowlist(
  scans: FileOracleScan[],
  existing: SourceOracleAllowlist,
  seed: boolean,
): SourceOracleAllowlist {
  const byPath = new Map(scans.map((s) => [s.path, s.reads] as const));
  const permanentGuards = sortObject(existing.permanentGuards);
  const legacyAllowlist: Record<string, number> = {};

  for (const [path, cap] of Object.entries(existing.legacyAllowlist)) {
    if (Object.hasOwn(permanentGuards, path)) continue;
    const reads = byPath.get(path) ?? 0;
    const nextCap = Math.min(cap, reads);
    if (nextCap > 0) legacyAllowlist[path] = nextCap;
  }

  if (seed) {
    for (const [path, reads] of byPath) {
      if (reads <= 0 || Object.hasOwn(permanentGuards, path) || legacyAllowlist[path] !== undefined) continue;
      legacyAllowlist[path] = reads;
    }
  }

  return { version: 1, permanentGuards, legacyAllowlist: sortObject(legacyAllowlist) };
}

if (import.meta.main) {
  const started = performance.now();
  const repoRoot = resolve(import.meta.dir, "..");
  const allowlistPath = join(repoRoot, ALLOWLIST_FILE);
  const existed = existsSync(allowlistPath);
  const allFiles = listTestFiles(repoRoot);
  const existingPaths = new Set(allFiles.filter((p) => existsSync(join(repoRoot, p))));
  const { scans, filesScanned } = scanRepoSourceOracles(repoRoot);

  if (process.argv.includes("--update")) {
    const seed = !existed || process.argv.includes("--seed");
    const base: SourceOracleAllowlist = existed
      ? loadAllowlist(readFileSync(allowlistPath, "utf8"))
      : { version: 1, permanentGuards: {}, legacyAllowlist: {} };
    const next = updateAllowlist(scans, base, seed);
    writeFileSync(allowlistPath, `${JSON.stringify(next, null, 2)}\n`);
    const ms = Math.round(performance.now() - started);
    console.log(
      `wrote ${ALLOWLIST_FILE} (${Object.keys(next.permanentGuards).length} guards, ${Object.keys(next.legacyAllowlist).length} legacy files, ${ms} ms)`,
    );
    process.exit(0);
  }

  if (!existed) {
    console.error(`${ALLOWLIST_FILE} is missing; run bun scripts/check-source-oracles.ts --update --seed`);
    process.exit(1);
  }

  const allowlist = loadAllowlist(readFileSync(allowlistPath, "utf8"));
  const { failures, guardFiles, legacyFiles, legacyTotalReads } = evaluateSourceOracles(
    scans,
    allowlist,
    existingPaths,
  );
  const ms = Math.round(performance.now() - started);
  const report: SourceOracleReport = {
    failures,
    filesScanned,
    guardFiles,
    legacyFiles,
    legacyTotalReads,
    ms,
  };

  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
    process.exit(failures.length === 0 ? 0 : 1);
  }

  if (failures.length > 0) {
    console.error(`check:source-oracles failed (${failures.length} failure(s), ${filesScanned} files, ${ms} ms):`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }

  console.log(
    `check:source-oracles passed (${filesScanned} files scanned, ${guardFiles} guards, ${legacyFiles} legacy files / ${legacyTotalReads} reads, ${ms} ms)`,
  );
}
