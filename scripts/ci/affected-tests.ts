#!/usr/bin/env bun
/**
 * Choose the tests a pull request runs by default: those closest to the change, up to a time budget.
 *
 * Usage: bun scripts/ci/affected-tests.ts --base <commit>    prints one test file per line
 *
 * `bun test --changed` follows the import graph without a limit. In this repository that is a median
 * of 1,155 and up to 2,938 of about 3,700 files for one pull request, and it never finds a test that
 * reads a changed file as text. Here a test has a distance: 0 when the pull request changed it, 1 when
 * it imports a changed module or names a changed file as data, and so on. Near tests
 * run and distant ones are deferred to the batch run on dev, with their number in the job summary.
 * Measurements: devlog/_plan/261222_opt_in_ci/001_baseline.md.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { basename, dirname, join, normalize } from "node:path";
import { withoutGitRepositoryEnv } from "../git-repository-env";
import { DURATIONS_TABLE, parseTable } from "./test-durations";

export type Reason = "always" | "changed" | "imports" | "names";
export interface Candidate { path: string; distance: number; reason: Reason; ms: number }
export interface Plan { selected: Candidate[]; deferred: Candidate[]; totalMs: number }
export interface Sources { paths: ReadonlySet<string>; read: (path: string) => string }

/** Recorded test time the selection may reach with direct importers, and with everything else. */
export const DIRECT_LIMIT_MS = 1_200_000;
export const BUDGET_MS = 600_000;

const MODULE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
/** Bun does not parse a declaration such as `export const LIMIT: number;`. */
export const DECLARATION = /\.d\.[cm]?ts$/;
/** The tests of gui/ run in `gates` on every pull request, so they are not candidates here. */
const TEST = /^tests\/.+\.test\.tsx?$/;
/** Guards over files that are read as data. They are cheap and break most often after a clean merge. */
const ALWAYS = /^tests\/(?:test-layout|ci-workflows\/(?:[^/]*ratchet[^/]*|fixture-dir-uniqueness))\.test\.ts$/;
/** Data that only a guard or a static check reads. Many changes touch one, and no other test depends on them. */
const GUARD_DATA = /^(?:scripts\/arch\/test-[^/]+$|tests\/fixtures\/file-size-baseline\.json$)/;
/** These need a process of their own and run as steps of `gates`. */
const DEDICATED = /\/(?:api-storage-policy[^/]*|api-storage|api-usage)\.test\.ts$/;
/** File names too common to identify one file. Their last two path segments still do. */
const COMMON_NAMES = new Set([
  "index.ts", "index.tsx", "types.ts", "package.json", "tsconfig.json", "README.md", "AGENTS.md", "SKILL.md",
  "Cargo.toml", "mod.rs", "main.rs", "lib.rs",
]);
const RESOLVE = ["", ".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs", ".json", "/index.ts", "/index.tsx"];

const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
  js: new Bun.Transpiler({ loader: "jsx" }),
};

/** Relative paths, and the `@/` alias that gui/tsconfig.json maps to gui/src. */
const LOCAL = /^(?:\.{1,2}|@)\//;

/** Every quoted local path after from, import or require. Finds at least what the parser finds. */
export function textImports(source: string): string[] {
  const pattern = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']((?:\.{1,2}|@)\/[^"'\n]+)["']/g;
  return [...source.matchAll(pattern)].map(match => match[1]!);
}

function transpilerFor(path: string): Bun.Transpiler {
  return transpilers[/\.[cm]?js$|\.jsx$/.test(path) ? "js" : path.endsWith("x") ? "tsx" : "ts"];
}

export function parsedImports(path: string, source: string): string[] {
  return transpilerFor(path).scanImports(source.replace(/^#!.*/, "")).map(entry => entry.path).filter(entry => LOCAL.test(entry));
}

/** The source without comments, or unchanged when Bun cannot parse it. Strings keep their text. */
export function withoutComments(path: string, source: string): string {
  try {
    return transpilerFor(path).transformSync(source.replace(/^#!.*/, ""));
  } catch {
    return source;
  }
}

function importsOf(path: string, source: string): string[] {
  if (DECLARATION.test(path)) return textImports(source);
  try {
    return parsedImports(path, source);
  } catch {
    return textImports(source);
  }
}

/** For each file, the modules that import it. */
export function buildReverseGraph({ paths, read }: Sources): Map<string, Set<string>> {
  const importers = new Map<string, Set<string>>();
  for (const path of paths) {
    if (!MODULE.test(path)) continue;
    for (const specifier of importsOf(path, read(path))) {
      if (specifier.startsWith("@/") && !path.startsWith("gui/")) continue;
      const from = specifier.startsWith("@/") ? join("gui/src", specifier.slice(2)) : join(dirname(path), specifier);
      const target = normalize(from).replaceAll("\\", "/");
      const found = RESOLVE.map(suffix => target + suffix).find(candidate => paths.has(candidate))
        ?? [".ts", ".tsx"].map(suffix => target.replace(/\.jsx?$/, suffix)).find(candidate => paths.has(candidate));
      if (!found) continue;
      let set = importers.get(found);
      if (!set) importers.set(found, set = new Set());
      set.add(path);
    }
  }
  return importers;
}

/**
 * Needles a test module uses to name `file` as data: its last two path segments, a distinctive
 * file name, or a folder that holds it. An imported file counts only by its path, because its importers
 * already say most of what depends on it.
 */
function namingNeedles(file: string, imported: boolean): string[] {
  const segments = file.split("/");
  const name = basename(file);
  const needles = [segments.slice(-2).join("/")];
  if (!imported) {
    if (!COMMON_NAMES.has(name)) needles.push(`"${name}"`, `'${name}'`, `/${name}`);
    for (let length = 2; length < segments.length; length += 1) {
      const folder = segments.slice(0, length).join("/");
      needles.push(`"${folder}"`, `'${folder}'`, `\`${folder}\``);
    }
  }
  return needles;
}

/**
 * Matches any JS string escape that can produce a filename/path character or erase a line break
 * when `Bun.Transpiler.transformSync` normalizes string/template literals (`\uXXXX`, `\xXX`,
 * octal, line continuations, or identity escapes such as `\e`, `\.`, `\/`). Control/quote/
 * backslash escapes (`\n`, `\r`, `\t`, `\b`, `\f`, `\v`, `\"`, `\'`, `` \` ``, `\\`) cannot
 * spell a new path character or hide an existing basename.
 */
export const POTENTIAL_LITERAL_ESCAPE = /\\(?:[\r\n\u2028\u2029]|[^nrtbfv"'`\\])/;

/**
 * Sound raw-source pre-filter tokens for `namingNeedles`: `withoutComments` removes comments,
 * decodes JS string escapes, and joins comma-separated literals (`"a", "b"` -> `a/b`), so a
 * source without any raw token AND without `POTENTIAL_LITERAL_ESCAPE` cannot match a needle.
 */
function rawPrefilterTokens(file: string, imported: boolean): string[] {
  const segments = file.split("/");
  const name = basename(file);
  const tokens = new Set<string>([name]);
  if (!imported) {
    for (let length = 2; length < segments.length; length += 1) {
      tokens.add(segments[length - 1]!);
    }
  }
  return [...tokens];
}

/**
 * Modules under tests/ that read a file as data. Only test files whose raw source mentions at least
 * one path segment of a changed non-test file (or contains a potential string-literal escape that
 * could spell one after transpilation) are parsed through `withoutComments`, avoiding redundant
 * Bun transpiler passes on unrelated tests.
 */
function modulesNamingChanged(
  sources: Sources,
  importers: ReadonlyMap<string, Set<string>>,
  changed: readonly string[],
): string[] {
  const targets = changed.filter(path => !TEST.test(path) && !GUARD_DATA.test(path));
  if (targets.length === 0) return [];
  const specs = targets.map(file => {
    const imported = importers.has(file);
    return { file, needles: namingNeedles(file, imported), rawTokens: rawPrefilterTokens(file, imported) };
  });
  const allRawTokens = [...new Set(specs.flatMap(spec => spec.rawTokens))];
  const matched = new Set<string>();
  for (const path of sources.paths) {
    if (!path.startsWith("tests/") || !MODULE.test(path)) continue;
    const raw = sources.read(path);
    if (!allRawTokens.some(token => raw.includes(token)) && !POTENTIAL_LITERAL_ESCAPE.test(raw)) continue;
    const text = withoutComments(path, raw).replace(/["'`],\s*["'`]/g, "/");
    for (const spec of specs) {
      if (path !== spec.file && spec.needles.some(needle => text.includes(needle))) {
        matched.add(path);
        break;
      }
    }
  }
  return [...matched];
}

/** Import distance from the change for every file it reaches. */
export function distances(sources: Sources, changed: readonly string[]): Map<string, { distance: number; reason: Reason }> {
  const importers = buildReverseGraph(sources);
  const reached = new Map<string, { distance: number; reason: Reason }>();
  for (const path of changed) reached.set(path, { distance: 0, reason: "changed" });
  let frontier = [...changed];
  for (let distance = 1; frontier.length > 0; distance += 1) {
    const next: string[] = [];
    const reach = (path: string, reason: Reason): void => {
      if (reached.has(path)) return;
      reached.set(path, { distance, reason });
      next.push(path);
    };
    for (const path of frontier) for (const importer of importers.get(path) ?? []) reach(importer, "imports");
    if (distance === 1) {
      for (const module of modulesNamingChanged(sources, importers, changed)) reach(module, "names");
    }
    frontier = next;
  }
  return reached;
}

function medianOf(values: Iterable<number>): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted.length > 0 ? sorted[Math.floor((sorted.length - 1) / 2)]! : 1000;
}

export function planAffectedTests(
  sources: Sources,
  changed: readonly string[],
  durations: ReadonlyMap<string, number>,
  limits: { directMs: number; budgetMs: number } = { directMs: DIRECT_LIMIT_MS, budgetMs: BUDGET_MS },
): Plan {
  const median = medianOf(durations.values());
  const reached = distances(sources, changed);
  // Headless parity scans the whole GUI source tree, including modules whose importers hide folder matches.
  const guiSourceChanged = changed.some(path => path.startsWith("gui/src/"));
  const candidates: Candidate[] = [];
  for (const path of sources.paths) {
    if (!TEST.test(path) || DEDICATED.test(path)) continue;
    const always = ALWAYS.test(path) || (guiSourceChanged && path === "tests/cli/cli-headless-parity.test.ts");
    const hit = always ? { distance: 0, reason: "always" as const } : reached.get(path);
    if (hit) candidates.push({ path, ...hit, ms: durations.get(path) ?? median });
  }
  candidates.sort((left, right) => left.distance - right.distance || left.ms - right.ms || (left.path < right.path ? -1 : 1));

  const plan: Plan = { selected: [], deferred: [], totalMs: 0 };
  for (const candidate of candidates) {
    const limit = candidate.distance === 0 ? Infinity : candidate.distance === 1 ? limits.directMs : limits.budgetMs;
    if (plan.totalMs + candidate.ms <= limit) {
      plan.selected.push(candidate);
      plan.totalMs += candidate.ms;
    } else {
      plan.deferred.push(candidate);
    }
  }
  return plan;
}

export function summaryOf(plan: Plan): string {
  const rows = new Map<string, { ran: number; deferred: number }>();
  const label = (candidate: Candidate): string => candidate.reason === "always" ? "always run"
    : candidate.distance === 0 ? "changed here"
    : candidate.distance === 1 ? "direct"
    : candidate.distance === 2 ? "2 steps" : "3 steps or more";
  for (const [key, list] of [["ran", plan.selected], ["deferred", plan.deferred]] as const) {
    for (const candidate of list) {
      const row = rows.get(label(candidate)) ?? { ran: 0, deferred: 0 };
      row[key] += 1;
      rows.set(label(candidate), row);
    }
  }
  const lines = [
    `**Affected tests: ${plan.selected.length} files run, ${plan.deferred.length} deferred** (${Math.round(plan.totalMs / 1000)} recorded test-seconds)`,
    "",
    "| Distance from the change | Run | Deferred |",
    "|---|---|---|",
    ...[...rows].map(([name, row]) => `| ${name} | ${row.ran} | ${row.deferred} |`),
  ];
  if (plan.deferred.length > 0) {
    lines.push("", "Deferred tests run in the next batch on dev. Add the `ci:full` label to run the whole Linux suite here.");
  }
  return `${lines.join("\n")}\n`;
}

function git(args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { env: withoutGitRepositoryEnv(process.env), stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.toString().trim()}`);
  return result.stdout.toString();
}

/** Tracked files of the current checkout, read once each. */
export function repositorySources(): Sources {
  const paths = new Set(git(["ls-files", "-z"]).split("\0").filter(path => path && !path.startsWith("devlog/")));
  const contents = new Map<string, string>();
  const read = (path: string): string => {
    let text = contents.get(path);
    if (text === undefined) contents.set(path, text = readFileSync(path, "utf8"));
    return text;
  };
  return { paths, read };
}

/** Changed paths. A rename counts as its old and its new path. */
export function changedPaths(base: string): string[] {
  return git(["diff", "--name-only", "--no-renames", "-z", base, "HEAD", "--"]).split("\0").filter(Boolean);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const base = args[args.indexOf("--base") + 1];
  if (!args.includes("--base") || !base || base.startsWith("-")) {
    console.error("usage: affected-tests.ts --base <commit>");
    process.exit(64);
  }
  const plan = planAffectedTests(repositorySources(), changedPaths(base), parseTable(readFileSync(DURATIONS_TABLE, "utf8")));
  const summary = summaryOf(plan);
  console.error(summary);
  for (const candidate of plan.deferred) console.error(`deferred (${candidate.distance}) ${candidate.path}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  console.log(plan.selected.map(candidate => `./${candidate.path}`).join("\n"));
}
