/**
 * Single-pass repository bloat ratchet checker.
 *
 * Computes 14 structural and code-hygiene metrics in one lexical pass over the
 * repository and enforces downward-only ceilings stored in `scripts/ratchets.json`.
 *
 * Usage:
 *   bun scripts/check-ratchets.ts            # enforce ceilings, exit 1 on regressions
 *   bun scripts/check-ratchets.ts --update   # tighten ceilings downward only (Math.min)
 *   bun scripts/check-ratchets.ts --json     # emit JSON report
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { GENERATED_PATHS, PROD_SLOC_CAP, TESTS_LINE_CAP } from "./file-size-ratchet";
import { withoutGitRepositoryEnv } from "./git-repository-env";
import { countRawLines, scanSource, type CommentSpan } from "./lib/source-scan";

export const RATCHETS_FILE = "scripts/ratchets.json";
export const ARCH_EXCEPTIONS_FILE = "scripts/arch/exceptions.json";

export const RATCHET_NAMES = [
  "test-files-total",
  "test-lines-total",
  "test-files-over-800",
  "test-files-over-1000",
  "prod-files-over-500-sloc",
  "prod-comment-lines-total",
  "repo-comment-lines-total",
  "prod-comment-blocks-over-4-lines",
  "bare-issue-ref-comments",
  "wave-archaeology-and-permission-slip-comments",
  "ascii-divider-comments",
  "prod-as-any",
  "suppression-without-reason",
  "arch-exceptions-total",
] as const;

export type RatchetName = (typeof RATCHET_NAMES)[number];
export type RatchetCounts = Record<RatchetName, number>;

export interface RatchetConfig {
  version: 1;
  ratchets: RatchetCounts;
}

export interface RatchetFinding {
  name: RatchetName;
  current: number;
  ceiling: number;
  delta: number;
}

export interface RatchetReport {
  counts: RatchetCounts;
  failures: RatchetFinding[];
  improvements: RatchetFinding[];
  filesScanned: number;
  ms: number;
}

const CODE_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".cjs", ".mjs", ".mts", ".cts"]);
const TEST_FILE_RE = /^(?:tests|gui\/tests)\/.*\.test\.[cm]?[jt]sx?$/;
const REPO_CODE_PREFIXES = [
  "src/",
  "gui/src/",
  "scripts/",
  ".github/scripts/",
  "tests/",
  "gui/tests/",
  "bin/",
] as const;
const GENERATED_SET = new Set<string>(GENERATED_PATHS);
const RATCHET_INFRA_PATHS = new Set<string>([
  "scripts/file-size-ratchet.ts",
  "scripts/check-ratchets.ts",
  "tests/ci-workflows/file-size-ratchet.test.ts",
  "tests/ci-workflows/ratchets.test.ts",
  "tests/ci-workflows/ci-affected-tests.test.ts",
  "tests/ci-workflows/ci-test-lane.test.ts",
]);

const URL_RE = /https?:\/\/\S+/g;
const ISSUE_TOKEN_RE = /(?:^|[\s([,;:—–-])#(\d{3,6})(?![0-9A-Fa-f\w])/g;
const CSS_HEX_COLOR_CONTEXT_RE = /\b(?:color|background|bg|border|fill|stroke|rgb|rgba|hsl|hex|palette|swatch|tint|shade|dark|light|mono|var\(--)\b/i;
const MONOCHROME_HEX = new Set(["000", "111", "222", "333", "444", "555", "666", "777", "888", "999", "000000", "111111", "141414", "222222", "303030", "333333", "666666", "888888", "999999"]);

const WAVE_NUMBERED_CASE_SENSITIVE_RE = /\b(?:Wave|Phase|Cycle|Sprint|Batch|Round)\s+\d+(?:\.\d+)?\b/;
const WAVE_OTHER_RE =
  /\bWP\d{1,3}\b|devlog\/_(?:plan|fin)\/\d{6}_|\b2[5-9]\d{4}_[a-z][a-z0-9_]+\b|\b(?:file-size[- ]ratchet|ratchet\s+cap|file-size-baseline\.json|permission[- ]slip)\b|\bsits?\s+at\s+(?:exactly\s+)?its\s+(?:recorded\s+|committed\s+)?(?:size\s+)?cap\b|\bkeeps?\s+(?:this|the)\s+file\s+under\s+(?:the\s+)?(?:cap|limit|ratchet)\b/i;

const ASCII_DIVIDER_RE = /(?:[-=*─═~_]{10,}|[-=*─═]{5,}\s+[^-=*─═\n]+\s+[-=*─═]{5,})/;
const AS_ANY_RE = /\bas\s+any\b/g;

const LINT_SUPPRESSION_RE = /^(?:eslint-disable(?:-next-line|-line)?|oxlint-disable(?:-next-line|-line)?)\b([\s\S]*)/;
const BIOME_SUPPRESSION_RE = /^biome-ignore\b([\s\S]*)/;
const TS_SUPPRESSION_RE = /^@(?:ts-ignore|ts-expect-error|ts-nocheck)\b([\s\S]*)/;

export function emptyCounts(): RatchetCounts {
  return {
    "test-files-total": 0,
    "test-lines-total": 0,
    "test-files-over-800": 0,
    "test-files-over-1000": 0,
    "prod-files-over-500-sloc": 0,
    "prod-comment-lines-total": 0,
    "repo-comment-lines-total": 0,
    "prod-comment-blocks-over-4-lines": 0,
    "bare-issue-ref-comments": 0,
    "wave-archaeology-and-permission-slip-comments": 0,
    "ascii-divider-comments": 0,
    "prod-as-any": 0,
    "suppression-without-reason": 0,
    "arch-exceptions-total": 0,
  };
}

export function isBareIssueRefLine(line: string, isCss = false): boolean {
  const cleaned = line
    .replace(/^\s*(?:\/\/+|\/\*+|\*+\/?)/, " ")
    .replace(URL_RE, " ");
  ISSUE_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ISSUE_TOKEN_RE.exec(cleaned)) !== null) {
    const digits = match[1]!;
    const colorContext = isCss || CSS_HEX_COLOR_CONTEXT_RE.test(cleaned);
    if (MONOCHROME_HEX.has(digits) && colorContext) continue;
    if (digits.length === 6 && colorContext) continue;
    return true;
  }
  return false;
}

export function isWaveOrPermissionSlipLine(line: string): boolean {
  return WAVE_NUMBERED_CASE_SENSITIVE_RE.test(line) || WAVE_OTHER_RE.test(line);
}

export function isAsciiDividerLine(line: string): boolean {
  // Ignore URLs and markdown/table paths containing underscores (like snake_case identifiers).
  const trimmed = line.replace(/^\s*(?:\/\/+|\/\*+|\*+\/?)\s*/, "").replace(/\*\/\s*$/, "");
  if (!ASCII_DIVIDER_RE.test(trimmed)) return false;
  // Require the divider run not to be inside an identifier (e.g. long snake_case).
  if (/[A-Za-z0-9]_{10,}[A-Za-z0-9]/.test(trimmed)) return false;
  return true;
}

function directiveLacksReason(body: string): boolean {
  const lintMatch = LINT_SUPPRESSION_RE.exec(body);
  if (lintMatch) return !/--\s*\S/.test(lintMatch[1] ?? "");
  const biomeMatch = BIOME_SUPPRESSION_RE.exec(body);
  if (biomeMatch) {
    const rest = biomeMatch[1] ?? "";
    return !(/(?::|--)\s*\S/.test(rest));
  }
  const tsMatch = TS_SUPPRESSION_RE.exec(body);
  if (tsMatch) return (tsMatch[1] ?? "").replace(/^[\s:—–-]+/, "").length === 0;
  return false;
}

export function isSuppressionWithoutReason(comment: CommentSpan): boolean {
  if (comment.kind === "hashbang") return false;
  if (comment.kind === "line") return directiveLacksReason(comment.text.slice(2).trim());
  const raw = comment.text.slice(2, comment.text.endsWith("*/") ? -2 : undefined);
  const trimmed = raw.trim();
  if (directiveLacksReason(trimmed)) return true;
  // Support multiline `/*\n * eslint-disable ...\n */` directives without matching prose inside JSDoc.
  if (!comment.text.startsWith("/**")) {
    const firstNonEmpty = raw
      .split("\n")
      .map((l) => l.replace(/^\s*\*?\s*/, "").trim())
      .find((l) => l.length > 0);
    if (firstNonEmpty && directiveLacksReason(firstNonEmpty)) return true;
  }
  return false;
}

export interface FileClassification {
  isTestFile: boolean;
  isProdCode: boolean;
  isProdCss: boolean;
  isRepoScannable: boolean;
  isCss: boolean;
  isTsx: boolean;
  skipPermissionSlip: boolean;
}

export function classifyPath(rawPath: string): FileClassification {
  const path = rawPath.replace(/\\/g, "/");
  const ext = extname(path);
  const isCode = CODE_EXT.has(ext);
  const isCss = ext === ".css";
  const isGenerated = GENERATED_SET.has(path);
  const isTestFile = !path.startsWith("tests/fixtures/") && TEST_FILE_RE.test(path);
  const isProdDir = path.startsWith("src/") || path.startsWith("gui/src/");
  const isProdCode = isProdDir && isCode && !isGenerated;
  const isProdCss = isProdDir && isCss && !isGenerated;
  const inRepoCode = REPO_CODE_PREFIXES.some((prefix) => path.startsWith(prefix))
    && !path.startsWith("tests/fixtures/")
    && !isGenerated;
  const isRepoScannable = inRepoCode && (isCode || isCss);
  return {
    isTestFile,
    isProdCode,
    isProdCss,
    isRepoScannable,
    isCss,
    isTsx: ext === ".tsx" || ext === ".jsx",
    skipPermissionSlip: RATCHET_INFRA_PATHS.has(path),
  };
}

export function accumulateFileMetrics(counts: RatchetCounts, path: string, source: string): void {
  const cls = classifyPath(path);
  if (cls.isTestFile) {
    const rawLines = countRawLines(source);
    counts["test-files-total"] += 1;
    counts["test-lines-total"] += rawLines;
    if (rawLines > TESTS_LINE_CAP) counts["test-files-over-800"] += 1;
    if (rawLines > 1000) counts["test-files-over-1000"] += 1;
  }
  if (!cls.isRepoScannable) return;

  const scan = scanSource(source, cls.isCss ? "css" : "ts", {
    isTsx: cls.isTsx,
    includeMasked: cls.isProdCode && /\bas\s+any\b/.test(source),
  });

  counts["repo-comment-lines-total"] += scan.commentOnlyLines;

  if (cls.isProdCode || cls.isProdCss) {
    counts["prod-comment-lines-total"] += scan.commentOnlyLines;
    for (const run of scan.commentBlockRuns) {
      if (run > 4) counts["prod-comment-blocks-over-4-lines"] += 1;
    }
  }

  if (cls.isProdCode) {
    if (scan.sloc > PROD_SLOC_CAP) counts["prod-files-over-500-sloc"] += 1;
    if (scan.masked) {
      AS_ANY_RE.lastIndex = 0;
      while (AS_ANY_RE.exec(scan.masked) !== null) counts["prod-as-any"] += 1;
    }
    for (const comment of scan.comments) {
      if (isSuppressionWithoutReason(comment)) counts["suppression-without-reason"] += 1;
    }
  }

  for (const comment of scan.comments) {
    if (comment.kind === "hashbang") continue;
    const text = comment.text;
    const mayHaveIssue = text.includes("#");
    const mayHaveDivider = /[-=*─═~_]{5}/.test(text);
    const mayHaveWave = !cls.skipPermissionSlip && (WAVE_NUMBERED_CASE_SENSITIVE_RE.test(text) || WAVE_OTHER_RE.test(text));
    if (!mayHaveIssue && !mayHaveDivider && !mayHaveWave) continue;
    const lines = text.includes("\n") ? text.split("\n") : [text];
    for (const line of lines) {
      if (mayHaveIssue && line.includes("#") && isBareIssueRefLine(line, cls.isCss)) {
        counts["bare-issue-ref-comments"] += 1;
      }
      if (mayHaveWave && isWaveOrPermissionSlipLine(line)) {
        counts["wave-archaeology-and-permission-slip-comments"] += 1;
      }
      if (mayHaveDivider && isAsciiDividerLine(line)) {
        counts["ascii-divider-comments"] += 1;
      }
    }
  }
}

export function readArchExceptionsCount(repoRoot: string): number {
  const file = join(repoRoot, ARCH_EXCEPTIONS_FILE);
  if (!existsSync(file)) return 0;
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { exceptions?: unknown };
  if (!Array.isArray(parsed.exceptions)) {
    throw new Error(`${ARCH_EXCEPTIONS_FILE} must contain an "exceptions" array`);
  }
  return parsed.exceptions.length;
}

export function listRepoFiles(repoRoot: string): string[] {
  const result = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: repoRoot,
    env: withoutGitRepositoryEnv(process.env),
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ls-files failed: ${new TextDecoder().decode(result.stderr)}`);
  }
  return new TextDecoder().decode(result.stdout).split("\0").filter(Boolean);
}

function readIfExists(absPath: string): string | null {
  try {
    return readFileSync(absPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export function measureRepo(repoRoot: string): { counts: RatchetCounts; filesScanned: number } {
  const counts = emptyCounts();
  let filesScanned = 0;
  for (const path of listRepoFiles(repoRoot)) {
    const cls = classifyPath(path);
    if (!cls.isTestFile && !cls.isRepoScannable) continue;
    const text = readIfExists(join(repoRoot, path));
    if (text === null) continue;
    accumulateFileMetrics(counts, path, text);
    filesScanned += 1;
  }
  counts["arch-exceptions-total"] = readArchExceptionsCount(repoRoot);
  return { counts, filesScanned };
}

export function loadRatchets(text: string): RatchetConfig {
  const raw = JSON.parse(text) as Partial<RatchetConfig>;
  if (raw.version !== 1 || typeof raw.ratchets !== "object" || raw.ratchets === null || Array.isArray(raw.ratchets)) {
    throw new Error(`invalid ${RATCHETS_FILE}: expected { version: 1, ratchets: { ... } }`);
  }
  for (const name of RATCHET_NAMES) {
    const val = (raw.ratchets as Record<string, unknown>)[name];
    if (typeof val !== "number" || !Number.isInteger(val) || val < 0) {
      throw new Error(`invalid ${RATCHETS_FILE}: missing or non-integer ratchet "${name}"`);
    }
  }
  return raw as RatchetConfig;
}

export function evaluateRatchets(counts: RatchetCounts, ceilings: RatchetCounts): {
  failures: RatchetFinding[];
  improvements: RatchetFinding[];
} {
  const failures: RatchetFinding[] = [];
  const improvements: RatchetFinding[] = [];
  for (const name of RATCHET_NAMES) {
    const current = counts[name];
    const ceiling = ceilings[name];
    const delta = current - ceiling;
    if (delta > 0) failures.push({ name, current, ceiling, delta });
    else if (delta < 0) improvements.push({ name, current, ceiling, delta });
  }
  return { failures, improvements };
}

export function updateRatchets(
  counts: RatchetCounts,
  existing: RatchetConfig | null,
  seed: boolean,
): RatchetConfig {
  const next = emptyCounts();
  for (const name of RATCHET_NAMES) {
    const prev = existing?.ratchets[name];
    if (prev === undefined) {
      if (!seed) throw new Error(`missing ceiling for "${name}" (pass --seed to initialize)`);
      next[name] = counts[name];
    } else {
      next[name] = Math.min(prev, counts[name]);
    }
  }
  return { version: 1, ratchets: next };
}

if (import.meta.main) {
  const started = performance.now();
  const repoRoot = resolve(import.meta.dir, "..");
  const configPath = join(repoRoot, RATCHETS_FILE);
  const existed = existsSync(configPath);
  const existing = existed ? loadRatchets(readFileSync(configPath, "utf8")) : null;
  const { counts, filesScanned } = measureRepo(repoRoot);

  if (process.argv.includes("--update")) {
    const seed = !existed || process.argv.includes("--seed");
    const next = updateRatchets(counts, existing, seed);
    writeFileSync(configPath, `${JSON.stringify(next, null, 2)}\n`);
    const ms = Math.round(performance.now() - started);
    console.log(`wrote ${RATCHETS_FILE} (${RATCHET_NAMES.length} ratchets, ${filesScanned} files, ${ms} ms)`);
    process.exit(0);
  }

  if (!existing) {
    console.error(`${RATCHETS_FILE} is missing; run bun scripts/check-ratchets.ts --update`);
    process.exit(1);
  }

  const { failures, improvements } = evaluateRatchets(counts, existing.ratchets);
  const ms = Math.round(performance.now() - started);
  const report: RatchetReport = { counts, failures, improvements, filesScanned, ms };

  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
    process.exit(failures.length === 0 ? 0 : 1);
  }

  if (failures.length > 0) {
    console.error(`check:ratchets failed (${failures.length} regression(s), ${filesScanned} files, ${ms} ms):`);
    for (const f of failures) {
      console.error(`  - ${f.name}: ${f.current} > ceiling ${f.ceiling} (+${f.delta})`);
    }
    process.exit(1);
  }

  console.log(
    `check:ratchets passed (${RATCHET_NAMES.length} ratchets, ${filesScanned} files, ${improvements.length} tightened, ${ms} ms)`,
  );
}
