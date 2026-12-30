import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { withoutGitRepositoryEnv } from "./git-repository-env";
import { countRawLines, scanSource } from "./lib/source-scan";

export const THRESHOLD = 2000;
export const RUST_THRESHOLD = 1000;
export const PROD_SLOC_CAP = 500;
export const SCRIPTS_SLOC_CAP = 600;
export const TESTS_LINE_CAP = 800;
export const CSS_LINE_CAP = 800;

export const SURFACE_CAPS = {
  prod: PROD_SLOC_CAP,
  scripts: SCRIPTS_SLOC_CAP,
  tests: TESTS_LINE_CAP,
  rust: RUST_THRESHOLD,
  css: CSS_LINE_CAP,
  other: THRESHOLD,
} as const;

export type Surface = keyof typeof SURFACE_CAPS;
export type MeasureUnit = "sloc" | "lines";

export const BASELINE_REL = "tests/fixtures/file-size-baseline.json";

const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".cjs", ".mjs", ".mts", ".cts"]);

export const SCAN_EXTENSIONS = new Set([
  ".rs",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".cjs",
  ".mjs",
  ".mts",
  ".cts",
  ".json",
  ".css",
  ".md",
  ".yml",
  ".yaml",
  ".sh",
]);

export const EXCLUDED_PREFIXES = [
  "devlog/",
  "assets/",
  "docs-site/public/",
  "docs-site/src/assets/",
  "gui/dist/",
  "native/goat2/",
] as const;

export const EXCLUDED_EXACT = new Set(["bun.lock", "gui/dist"]);

export const GENERATED_PATHS = [
  "src/adapters/cursor/gen/agent_pb.ts",
] as const;

export const DATA_SNAPSHOT_PATHS = [
  "docs-site/src/data/frontier-benchmarks.json",
  "scripts/model-metadata.source.json",
] as const;

export const EXEMPT_PATHS = [
  ...GENERATED_PATHS,
  ...DATA_SNAPSHOT_PATHS,
].sort() as readonly string[];

export type Verdict =
  | "NEW_OVERSIZED"
  | "GREW"
  | "SHRANK"
  | "EXEMPT"
  | "UNCHANGED"
  | "NEW_OK";

export type Baseline = {
  version?: number;
  caps?: Record<Surface, number>;
  exempt: string[];
  files: Record<string, number>;
};

export type FileSize = {
  path: string;
  lines: number;
  surface?: Surface;
  unit?: MeasureUnit;
};

export type Evaluation = FileSize & {
  verdict: Verdict;
  cap?: number;
};

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/");
}

export function surfaceFor(rawPath: string): Surface {
  const path = normalizePath(rawPath);
  const ext = extname(path);
  if (ext === ".rs") return "rust";
  if ((path.startsWith("src/") || path.startsWith("gui/src/")) && CODE_EXTENSIONS.has(ext)) {
    return "prod";
  }
  if (path.startsWith("gui/src/") && ext === ".css") return "css";
  if ((path.startsWith("scripts/") || path.startsWith(".github/scripts/")) && CODE_EXTENSIONS.has(ext)) {
    return "scripts";
  }
  if ((path.startsWith("tests/") || path.startsWith("gui/tests/")) && CODE_EXTENSIONS.has(ext)) {
    return "tests";
  }
  return "other";
}

export function unitFor(path: string): MeasureUnit {
  const surface = surfaceFor(path);
  return surface === "prod" || surface === "scripts" ? "sloc" : "lines";
}

export function capFor(path: string): number {
  return SURFACE_CAPS[surfaceFor(path)];
}

export function isOverCap(path: string, measure: number): boolean {
  const surface = surfaceFor(path);
  const cap = SURFACE_CAPS[surface];
  // Rust and general fallback preserve their strict "< threshold" cap (rejecting at 1000 / 2000).
  // SLOC, test, and CSS surfaces allow up to and including their cap (<= 500, <= 600, <= 800).
  if (surface === "rust" || surface === "other") return measure >= cap;
  return measure > cap;
}

export function countLines(text: string): number {
  return countRawLines(text);
}

export function countSloc(text: string, path = "file.ts"): number {
  const ext = extname(path);
  if (ext === ".css") return scanSource(text, "css").sloc;
  if (ext === ".rs") return scanSource(text, "rust").sloc;
  return scanSource(text, "ts", { isTsx: ext === ".tsx" || ext === ".jsx" }).sloc;
}

export function measureFile(path: string, text: string): FileSize {
  const surface = surfaceFor(path);
  const unit = unitFor(path);
  const lines = unit === "sloc" ? countSloc(text, path) : countLines(text);
  return { path, lines, surface, unit };
}

export function isScannedPath(rawPath: string): boolean {
  const path = normalizePath(rawPath);
  if (EXCLUDED_EXACT.has(path)) return false;
  if (EXCLUDED_PREFIXES.some((prefix) => path.startsWith(prefix))) return false;
  return SCAN_EXTENSIONS.has(extname(path));
}

export function evaluate(files: FileSize[], baseline: Baseline): Evaluation[] {
  const exempt = new Set(baseline.exempt);
  return files.map((file) => {
    if (exempt.has(file.path)) return { ...file, verdict: "EXEMPT" };
    const cap = baseline.files[file.path];
    if (cap === undefined) {
      return {
        ...file,
        verdict: isOverCap(file.path, file.lines) ? "NEW_OVERSIZED" : "NEW_OK",
      };
    }
    if (file.lines > cap) return { ...file, verdict: "GREW", cap };
    if (file.lines < cap) return { ...file, verdict: "SHRANK", cap };
    return { ...file, verdict: "UNCHANGED", cap };
  });
}

export function isOffender(row: Evaluation): boolean {
  return row.verdict === "NEW_OVERSIZED" || row.verdict === "GREW";
}

export function gitLsFiles(repoRoot: string): string[] {
  const result = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: repoRoot,
    env: withoutGitRepositoryEnv(process.env),
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ls-files failed: ${new TextDecoder().decode(result.stderr)}`);
  }
  return new TextDecoder()
    .decode(result.stdout)
    .split("\0")
    .filter(Boolean);
}

function readIfExists(absPath: string): string | null {
  try {
    return readFileSync(absPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export function scanRepo(repoRoot: string): FileSize[] {
  const out: FileSize[] = [];
  for (const path of gitLsFiles(repoRoot)) {
    if (!isScannedPath(path)) continue;
    const text = readIfExists(join(repoRoot, path));
    if (text === null) continue;
    out.push(measureFile(path, text));
  }
  return out;
}

export function loadBaseline(text: string): Baseline {
  const raw = JSON.parse(text) as Partial<Baseline> & { generated?: unknown };
  const parsed = {
    ...raw,
    exempt: Array.isArray(raw.exempt) ? raw.exempt : raw.generated,
  } as Baseline;
  if (
    !parsed
    || typeof parsed !== "object"
    || !Array.isArray(parsed.exempt)
    || typeof parsed.files !== "object"
    || parsed.files === null
    || Array.isArray(parsed.files)
  ) {
    throw new Error("invalid file-size baseline");
  }
  return parsed;
}

function sortRecord(input: Record<string, number>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(input).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );
}

export function updateBaseline(current: FileSize[], baseline: Baseline, seed: boolean): Baseline {
  const exempt = new Set(baseline.exempt);
  const now = new Map(current.map((file) => [file.path, file.lines] as const));
  const files: Record<string, number> = {};
  for (const [path, cap] of Object.entries(baseline.files)) {
    if (exempt.has(path)) continue;
    const lines = now.get(path);
    if (lines === undefined) continue;
    const nextCap = Math.min(cap, lines);
    if (!isOverCap(path, nextCap)) continue;
    files[path] = nextCap;
  }
  if (seed) {
    for (const [path, lines] of now) {
      if (exempt.has(path) || !isOverCap(path, lines) || files[path] !== undefined) continue;
      files[path] = lines;
    }
  }
  return {
    version: 2,
    caps: { ...SURFACE_CAPS },
    exempt: [...baseline.exempt],
    files: sortRecord(files),
  };
}

export function formatOffenders(rows: Evaluation[]): string {
  return rows
    .filter(isOffender)
    .map((row) => {
      const unit = row.unit ?? unitFor(row.path);
      const limit = row.cap ?? capFor(row.path);
      return `${row.verdict} ${row.path} ${row.lines} ${unit} (cap: ${limit})`;
    })
    .join("\n");
}

if (import.meta.main) {
  const started = performance.now();
  const repoRoot = resolve(import.meta.dir, "..");
  const baselinePath = join(repoRoot, BASELINE_REL);
  const existed = existsSync(baselinePath);
  const seed = !existed || process.argv.includes("--seed");
  const baseline: Baseline = existed
    ? loadBaseline(readFileSync(baselinePath, "utf8"))
    : { version: 2, caps: { ...SURFACE_CAPS }, exempt: [...EXEMPT_PATHS], files: {} };
  const current = scanRepo(repoRoot);
  if (process.argv.includes("--update")) {
    const next = updateBaseline(current, baseline, seed);
    writeFileSync(baselinePath, `${JSON.stringify(next, null, 2)}\n`);
    const ms = Math.round(performance.now() - started);
    console.log(`wrote ${BASELINE_REL} (${Object.keys(next.files).length} caps, ${ms} ms)`);
    process.exit(0);
  }
  const offenders = evaluate(current, baseline).filter(isOffender);
  const ms = Math.round(performance.now() - started);
  if (offenders.length > 0) {
    console.error(`file-size ratchet failed (${offenders.length} offender(s), ${ms} ms):`);
    console.error(formatOffenders(offenders));
    process.exit(1);
  }
  console.log(`file-size ratchet passed (${current.length} files, ${Object.keys(baseline.files).length} frozen caps, ${ms} ms)`);
}
