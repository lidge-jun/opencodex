/**
 * Fails when a production module cannot be reached from a production entrypoint.
 *
 * The graph starts at `scripts/arch/entrypoints.json` and follows imports (type imports included),
 * `new URL("./x", import.meta.url)`, `new Worker("./x")`, `import.meta.resolve("./x")` and
 * `join(import.meta.dir, "x")`. A path built any other way needs a `loadedByPath` entry. Tests and
 * `gui/classic/` are never read, so a module that only they use counts as unreachable. A module that
 * is staged for a later cutover needs an entry in `scripts/arch/exceptions.json`, which stops
 * working after its date.
 *
 * Usage: bun scripts/check-arch.ts [--json]
 */
import { existsSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { withoutGitRepositoryEnv } from "./git-repository-env";
import { maskSource, stripComments } from "./lib/source-mask";

export const ENTRYPOINTS_FILE = "scripts/arch/entrypoints.json";
export const EXCEPTIONS_FILE = "scripts/arch/exceptions.json";
export const MAX_EXCEPTION_DAYS = 30;

export interface Root {
  path: string;
  kind: string;
  /** The file that starts this entrypoint, and the text in it that proves so (default: the file name). */
  declaredIn: string;
  reference?: string;
  note?: string;
}
/** A file another module opens or starts by path. It is reachable only while `loadedBy` is. */
export interface LoadedByPath { path: string; loadedBy: string }
export interface Entrypoints { roots: Root[]; loadedByPath: LoadedByPath[] }
/** `issue` is an issue number such as #123, or a phase that the same file describes under `phases`. */
export interface Exception { path: string; issue: string; owner: string; expiresAt: string }
export interface Exceptions { phases: Record<string, string>; exceptions: Exception[] }
export interface Tree { paths: ReadonlySet<string>; read: (path: string) => string }
export interface ArchReport { failures: string[]; production: number; reachable: number; excepted: number }

const MODULE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const PRODUCTION = /^(?:src|gui\/src)\/.+\.(?:[cm]?[jt]s|[jt]sx|css|json)$/;
const NOT_PRODUCTION = /^(?:tests|gui\/tests|gui\/classic)\/|\.test\.[jt]sx?$/;
const SUFFIXES = ["", ".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs", ".json", "/index.ts", "/index.tsx"];

const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*|\bnew\s+(?:URL|Worker)\s*\(\s*|\bimport\.meta\.resolve\s*\(\s*)(["'])/g;
const JOINED = /\b(?:join|resolve)\(\s*(?:import\.meta\.dir(?:name)?|dirname\(\s*fileURLToPath\(\s*import\.meta\.url\s*\)\s*\))\s*((?:,\s*(?:"[^"]*"|'[^']*')\s*)+),?\s*\)/g;
const CSS_IMPORT = /@import\s+(?:url\(\s*)?["']([^"']+)["']/g;

/** Every local path a module loads, as written. */
export function references(path: string, source: string): string[] {
  if (path.endsWith(".css")) {
    return [...source.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(CSS_IMPORT)].map(match => match[1]!);
  }
  if (!MODULE.test(path)) return [];
  const code = maskSource(source);
  const found: string[] = [];
  for (const match of code.matchAll(IMPORT)) {
    const start = match.index + match[0].length;
    found.push(source.slice(start, code.indexOf(match[1]!, start)));
  }
  for (const match of code.matchAll(JOINED)) {
    const written = source.slice(match.index, match.index + match[0].length);
    const from = match[0].length - match[0].slice(match[0].indexOf(match[1]!)).length;
    const parts = [...written.slice(from).matchAll(/["']([^"']*)["']/g)].map(part => part[1]!);
    found.push(`./${parts.join("/")}`);
  }
  return found.filter(entry => /^(?:\.{1,2}|@)\//.test(entry) || (path.startsWith("gui/") && entry.startsWith("/src/")));
}

export function resolveReference(from: string, reference: string, paths: ReadonlySet<string>): string | null {
  const written = reference.replace(/[?#].*$/, "");
  if (written.startsWith("@/") && !from.startsWith("gui/")) return null;
  const base = written.startsWith("@/") ? `gui/src/${written.slice(2)}`
    : written.startsWith("/") ? `gui${written}` : posix.join(posix.dirname(from), written);
  const target = posix.normalize(base);
  for (const suffix of SUFFIXES) if (paths.has(target + suffix)) return target + suffix;
  if (!/\.[cm]?jsx?$/.test(target)) return null;
  const stem = target.replace(/\.([cm]?)jsx?$/, ".$1");
  return [`${stem}ts`, `${stem}tsx`].find(candidate => paths.has(candidate)) ?? null;
}

/** `x.d.mts` describes `x.mjs`; the pair is judged by the module that runs. */
function describedModule(path: string, paths: ReadonlySet<string>): string | null {
  const match = /^(.+)\.d\.([cm]?)ts$/.exec(path);
  if (!match) return null;
  const module = `${match[1]}.${match[2]}js`;
  return paths.has(module) ? module : null;
}

export function reachableFrom(tree: Tree, entrypoints: Entrypoints): Set<string> {
  const pathLoads = new Map<string, string[]>();
  for (const { path, loadedBy } of entrypoints.loadedByPath) {
    pathLoads.set(loadedBy, [...(pathLoads.get(loadedBy) ?? []), path]);
  }
  const seen = new Set<string>();
  const queue: string[] = [];
  const visit = (path: string): void => {
    if (seen.has(path) || NOT_PRODUCTION.test(path) || !tree.paths.has(path)) return;
    seen.add(path);
    queue.push(path);
  };
  for (const root of entrypoints.roots) visit(root.path);
  for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
    for (const next of pathLoads.get(path) ?? []) visit(next);
    for (const reference of references(path, tree.read(path))) {
      const target = resolveReference(path, reference, tree.paths);
      if (target) visit(target);
    }
  }
  return seen;
}

function checkEntrypoints(tree: Tree, { roots, loadedByPath }: Entrypoints): string[] {
  const failures: string[] = [];
  const declared = [
    ...roots.map(root => ({ path: root.path, by: root.declaredIn, text: root.reference })),
    ...loadedByPath.map(entry => ({ path: entry.path, by: entry.loadedBy, text: undefined })),
  ];
  const seen = new Set<string>();
  for (const { path, by, text } of declared) {
    const label = `${ENTRYPOINTS_FILE}: ${path}`;
    if (seen.has(path)) failures.push(`${label} is listed twice`);
    seen.add(path);
    if (!tree.paths.has(path)) { failures.push(`${label} does not exist`); continue; }
    if (NOT_PRODUCTION.test(path)) failures.push(`${label} is test or classic code, which cannot be an entrypoint`);
    if (NOT_PRODUCTION.test(by) || by.endsWith(".md") || !tree.paths.has(by)) {
      failures.push(`${label} must name a tracked production, build or workflow file that starts it, not ${by}`);
    } else if (!(MODULE.test(by) ? stripComments(tree.read(by)) : tree.read(by)).includes(text ?? posix.basename(path))) {
      failures.push(`${label} is no longer started by ${by}; it does not contain "${text ?? posix.basename(path)}"`);
    }
  }
  return failures;
}

const DAY = 86_400_000;

/** `today` and `expiresAt` are UTC dates. An entry still counts on its last day. */
export function exceptionProblem(entry: Partial<Exception>, today: string, phases: Readonly<Record<string, string>> = {}): string | null {
  for (const key of ["path", "issue", "owner", "expiresAt"] as const) {
    if (typeof entry[key] !== "string" || entry[key].trim() === "") return `needs a non-empty ${key}`;
  }
  if (!/^#\d+$/.test(entry.issue!) && !Object.hasOwn(phases, entry.issue!)) return "needs an issue number (#123) or a name from phases in issue";
  const expires = Date.parse(`${entry.expiresAt}T00:00:00Z`);
  if (Number.isNaN(expires) || new Date(expires).toISOString().slice(0, 10) !== entry.expiresAt) {
    return "needs expiresAt as YYYY-MM-DD";
  }
  const days = (expires - Date.parse(`${today}T00:00:00Z`)) / DAY;
  if (days < 0) return `expired on ${entry.expiresAt}; wire the module in or delete it (${entry.issue}, ${entry.owner})`;
  if (days > MAX_EXCEPTION_DAYS) return `expires more than ${MAX_EXCEPTION_DAYS} days from now`;
  return null;
}

export function checkArchitecture(tree: Tree, entrypoints: Entrypoints, { phases, exceptions }: Exceptions, today: string): ArchReport {
  const failures = checkEntrypoints(tree, entrypoints);
  const reachable = reachableFrom(tree, entrypoints);
  const production = [...tree.paths].filter(path => PRODUCTION.test(path) && !NOT_PRODUCTION.test(path)).sort();
  const dead = new Set(production.filter(path => !reachable.has(path) && !describedModule(path, tree.paths)));
  const excepted = new Set<string>();
  for (const entry of exceptions) {
    const label = `${EXCEPTIONS_FILE}: ${entry.path}`;
    const problem = exceptionProblem(entry, today, phases);
    if (problem) failures.push(`${label} ${problem}`);
    if (typeof entry.path !== "string") continue;
    if (excepted.has(entry.path)) failures.push(`${label} is listed twice`);
    excepted.add(entry.path);
    if (!tree.paths.has(entry.path)) failures.push(`${label} does not exist any more; remove the entry`);
    else if (!dead.has(entry.path)) failures.push(`${label} is not an unreachable production module; remove the entry`);
  }
  for (const path of dead) {
    if (!excepted.has(path)) failures.push(`${path} is not reachable from any production entrypoint`);
  }
  return {
    failures, production: production.length,
    reachable: production.length - dead.size, excepted: [...dead].filter(path => excepted.has(path)).length,
  };
}

/** Tracked files plus new ones that are not ignored, so a module fails before it is staged. */
export function repositoryTree(root: string): Tree {
  const listed = Bun.spawnSync(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root, env: withoutGitRepositoryEnv(process.env),
  });
  if (listed.exitCode !== 0) throw new Error(`git ls-files failed: ${listed.stderr.toString()}`);
  const paths = new Set(listed.stdout.toString().split("\0").filter(Boolean));
  for (const path of paths) if (PRODUCTION.test(path) && !existsSync(join(root, path))) paths.delete(path);
  return { paths, read: path => readFileSync(join(root, path), "utf8") };
}

export function loadConfiguration(root: string): { entrypoints: Entrypoints; exceptions: Exceptions } {
  const read = (file: string): unknown => JSON.parse(readFileSync(join(root, file), "utf8"));
  const entrypoints = read(ENTRYPOINTS_FILE) as Entrypoints;
  const exceptions = read(EXCEPTIONS_FILE) as Exceptions;
  if (!Array.isArray(entrypoints.roots) || entrypoints.roots.length === 0 || !Array.isArray(entrypoints.loadedByPath)) {
    throw new Error(`${ENTRYPOINTS_FILE} needs a non-empty "roots" array and a "loadedByPath" array`);
  }
  if (!Array.isArray(exceptions.exceptions) || typeof exceptions.phases !== "object") {
    throw new Error(`${EXCEPTIONS_FILE} needs a "phases" object and an "exceptions" array`);
  }
  return { entrypoints, exceptions };
}

if (import.meta.main) {
  const started = performance.now();
  const root = resolve(import.meta.dir, "..");
  const { entrypoints, exceptions } = loadConfiguration(root);
  const report = checkArchitecture(repositoryTree(root), entrypoints, exceptions, new Date().toISOString().slice(0, 10));
  const ms = Math.round(performance.now() - started);
  if (process.argv.includes("--json")) console.log(JSON.stringify({ ...report, ms }, null, 2));
  else if (report.failures.length === 0) {
    console.log(`check:arch passed: ${report.reachable} of ${report.production} production files reachable, ${report.excepted} dated exceptions (${ms} ms)`);
  } else {
    for (const failure of report.failures) console.error(`  - ${failure}`);
    console.error(`check:arch: ${report.failures.length} failure(s) (${ms} ms)`);
    console.error(`Load the module from a production entrypoint or delete it. If a path built at run time loads it, add it to loadedByPath in ${ENTRYPOINTS_FILE}. See "Replacement cutover" in AGENTS.md.`);
  }
  process.exit(report.failures.length === 0 ? 0 : 1);
}
