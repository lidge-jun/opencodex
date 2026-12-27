/**
 * Fails when a test case disappears from `tests/` without a recorded reason.
 *
 * A case is known by its `describe > test` path as written in the source, and by how often it is
 * declared. No test runs, so the result is the same on every platform. `scripts/arch/test-behavior-roster.txt`
 * holds the paths: a `# group` line, then one `count<TAB>title` line for each case in that group. A
 * case may move to any other file, and an extra `describe` may be put around it. When it goes away,
 * or is declared fewer times, `scripts/arch/test-roster-removals.json` has to name it and say why.
 * The roster only grows, so the cases that should exist today are the roster minus the removals.
 *
 * Usage: bun scripts/check-test-roster.ts                 report missing cases, exit 1 on any
 *        bun scripts/check-test-roster.ts --update        also record cases added since the last update
 *        bun scripts/check-test-roster.ts --base <ref>    also refuse a roster that lost lines since <ref>
 *        bun scripts/check-test-roster.ts --moved         also list the cases found inside an added group
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { withoutGitRepositoryEnv } from "./git-repository-env";
import { collectCases, PATH_SEPARATOR, type Cases, type TestSource } from "./lib/test-cases";

export const ROSTER_FILE = "scripts/arch/test-behavior-roster.txt";
export const REMOVALS_FILE = "scripts/arch/test-roster-removals.json";

/** `count` is the number of declarations that went away, 1 when omitted. A renamed case names its new path in `replacedBy`. */
export interface Removal { name: string; reason: string; count?: number; replacedBy?: string }

const compare = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
const total = (cases: Cases): number => [...cases.values()].reduce((sum, count) => sum + count, 0);
const quoted = (name: string): string => JSON.stringify(name);

const ESCAPED: Record<string, string> = { "\\": "\\\\", "\n": "\\n", "\r": "\\r", "\t": "\\t" };
const PLAIN: Record<string, string> = { "\\": "\\", n: "\n", r: "\r", t: "\t" };
const escape = (text: string): string => text.replace(/[\\\n\r\t]/g, char => ESCAPED[char]!);
const unescape = (text: string): string => text.replace(/\\([\\nrt])/g, (_all, char: string) => PLAIN[char]!);

export function renderRoster(roster: Cases): string {
  const groups = new Map<string, string[]>();
  for (const [name, count] of roster) {
    const split = name.lastIndexOf(PATH_SEPARATOR);
    // An empty group title still gets its line, so " > case" and "case" stay apart.
    const group = split === -1 ? "" : `# ${escape(name.slice(0, split))}\n`;
    const title = split === -1 ? name : name.slice(split + PATH_SEPARATOR.length);
    groups.set(group, [...(groups.get(group) ?? []), `${escape(title)}\t${count}`]);
  }
  return [...groups].sort(([left], [right]) => compare(left, right)).map(([group, lines]) =>
    group + lines.sort(compare).map(line => {
      const tab = line.lastIndexOf("\t");
      return `${line.slice(tab + 1)}\t${line.slice(0, tab)}\n`;
    }).join("")).join("");
}

export function parseRoster(text: string): Cases {
  const roster: Cases = new Map();
  let group = "";
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (line === "") continue;
    if (line.startsWith("# ")) { group = unescape(line.slice(2)) + PATH_SEPARATOR; continue; }
    const match = /^([1-9]\d*)\t([\s\S]*)$/.exec(line);
    if (!match) throw new Error(`${ROSTER_FILE}:${index + 1} is not "count<TAB>title" or "# group"`);
    const name = group + unescape(match[2]!);
    if (roster.has(name)) throw new Error(`${ROSTER_FILE}:${index + 1} repeats a case`);
    roster.set(name, Number(match[1]));
  }
  return roster;
}

export interface Comparison {
  failures: string[];
  /** Removals whose cases are still declared. They would approve a later deletion. */
  unused: string[];
  removed: number;
  /** Recorded cases found inside an added outer group, as recorded path and live path. */
  moved: [string, string][];
  /** Cases the roster does not have yet. */
  added: Cases;
}

/** Pairs every recorded case with a live one: first by its exact path, then inside added outer groups. */
export function compareRoster(roster: Cases, live: Cases, removals: readonly Removal[]): Comparison {
  const failures: string[] = [];
  const removed: Cases = new Map();
  /** Live cases that replace a renamed one. They cannot also stand for another recorded case. */
  const reserved: Cases = new Map();
  for (const { name, reason, count = 1, replacedBy } of removals) {
    const label = `${REMOVALS_FILE}: ${quoted(name)}`;
    if (typeof reason !== "string" || reason.trim() === "") failures.push(`${label} needs a non-empty reason`);
    else if (/\brenam/i.test(reason) && replacedBy === undefined) failures.push(`${label} is a rename and needs replacedBy`);
    // The replacement may itself be renamed or removed later, so a recorded case is enough.
    if (replacedBy !== undefined && (replacedBy === name || (!live.has(replacedBy) && !roster.has(replacedBy)))) {
      failures.push(`${label} names ${quoted(replacedBy)} in replacedBy, which is not another case`);
    }
    if (!Number.isInteger(count) || count < 1) { failures.push(`${label} needs a count of 1 or more`); continue; }
    if (removed.has(name)) failures.push(`${label} is listed twice`);
    removed.set(name, count);
    if (replacedBy !== undefined) reserved.set(replacedBy, (reserved.get(replacedBy) ?? 0) + count);
    if (count > (roster.get(name) ?? 0)) failures.push(`${label} removes ${count}, but the roster has ${roster.get(name) ?? 0}`);
  }

  const added = new Map(live);
  const take = (name: string, wanted: number): number => {
    const taken = Math.min(wanted, added.get(name) ?? 0);
    if (taken > 0 && taken === added.get(name)) added.delete(name);
    else if (taken > 0) added.set(name, added.get(name)! - taken);
    return taken;
  };
  const unmet: { name: string; missing: number }[] = [];
  for (const [name, expected] of roster) {
    const wanted = expected - (removed.get(name) ?? 0);
    const taken = take(name, wanted);
    // A replacement the roster already has is matched here and needs no reservation any more.
    if (reserved.has(name)) reserved.set(name, Math.max(0, reserved.get(name)! - taken));
    const missing = wanted - taken;
    if (missing > 0) unmet.push({ name, missing });
  }
  const unused = [...removed.keys()].filter(name => added.has(name))
    .map(name => `${REMOVALS_FILE}: ${quoted(name)} is still declared more often than the entry allows; correct the entry, or run --update if the case was added again`);

  const lastTitle = (name: string): string => name.split(PATH_SEPARATOR).at(-1)!;
  const wrapped = new Map<string, string[]>();
  if (unmet.length > 0) for (const name of added.keys()) wrapped.set(lastTitle(name), [...(wrapped.get(lastTitle(name)) ?? []), name]);
  const moved: [string, string][] = [];
  // The longest path first: whatever contains it could also stand for its shorter endings.
  for (const { name, missing: wanted } of unmet.sort((left, right) => right.name.length - left.name.length)) {
    let missing = wanted;
    const ending = PATH_SEPARATOR + name;
    for (const candidate of wrapped.get(lastTitle(name)) ?? []) {
      if (missing === 0 || !candidate.endsWith(ending)) continue;
      const free = Math.max(0, (added.get(candidate) ?? 0) - (reserved.get(candidate) ?? 0));
      const taken = take(candidate, Math.min(missing, free));
      if (taken > 0) moved.push([name, candidate]);
      missing -= taken;
    }
    if (missing === 0) continue;
    const documented = removed.get(name) ?? 0;
    failures.push(`missing case ${quoted(name)}: the roster has ${roster.get(name)}, tests/ has ${roster.get(name)! - documented - missing}`
      + (documented > 0 ? `, ${documented} removed on purpose` : ""));
  }
  return { failures: failures.sort(compare), unused, removed: total(removed), moved, added };
}

/** The roster with new cases added. It never drops one, so an update cannot hide a deletion. */
export function updatedRoster(roster: Cases, added: Cases): Cases {
  const next = new Map(roster);
  for (const [name, count] of added) next.set(name, (next.get(name) ?? 0) + count);
  return next;
}

export function lostLines(before: Cases, after: Cases): string[] {
  return [...before].filter(([name, count]) => (after.get(name) ?? 0) < count)
    .map(([name]) => `${ROSTER_FILE} lost ${quoted(name)}; restore the line and record the removal in ${REMOVALS_FILE}`);
}

function git(root: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd: root, env: withoutGitRepositoryEnv(process.env) });
  if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

export function testSources(root: string): TestSource[] {
  return git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "tests").split("\0")
    .filter(path => path.endsWith(".ts") && !path.startsWith("tests/fixtures/") && existsSync(join(root, path)))
    .map(path => ({ path, source: readFileSync(join(root, path), "utf8") }));
}

export function runTestRoster(root: string, args: readonly string[]): number {
  const started = performance.now();
  const rosterPath = join(root, ROSTER_FILE);
  const update = args.includes("--update");
  if (!existsSync(rosterPath) && !update) throw new Error(`${ROSTER_FILE} is missing`);
  const roster = existsSync(rosterPath) ? parseRoster(readFileSync(rosterPath, "utf8")) : new Map<string, number>();
  const { removals } = JSON.parse(readFileSync(join(root, REMOVALS_FILE), "utf8")) as { removals: Removal[] };
  if (!Array.isArray(removals)) throw new Error(`${REMOVALS_FILE} needs a "removals" array`);
  const live = collectCases(testSources(root));
  const { failures, unused, removed, moved, added } = compareRoster(roster, live, removals);
  // Recording the case again keeps an unused entry from approving its next deletion.
  if (!update) failures.push(...unused);
  if (args.includes("--base")) {
    const base = args[args.indexOf("--base") + 1];
    if (!base) throw new Error("--base needs a git ref");
    // A base from before the roster existed has nothing to lose.
    if (git(root, "ls-tree", "--name-only", base, "--", ROSTER_FILE) !== "") {
      failures.push(...lostLines(parseRoster(git(root, "show", `${base}:${ROSTER_FILE}`)), roster));
    }
  }
  const ms = (): number => Math.round(performance.now() - started);
  if (failures.length > 0) {
    for (const failure of failures) console.error(`  - ${failure}`);
    console.error(`check:test-roster: ${failures.length} failure(s) (${ms()} ms)`);
    console.error(`Restore the case, or add it to ${REMOVALS_FILE} with a reason. A renamed case also needs replacedBy.`);
    return 1;
  }
  if (args.includes("--moved")) for (const [name, path] of moved) console.log(`  ${quoted(name)} is now ${quoted(path)}`);
  if (update) writeFileSync(rosterPath, renderRoster(updatedRoster(roster, added)));
  console.log(`check:test-roster passed: ${total(live)} cases under ${live.size} names, ${removed} removed on purpose, `
    + `${moved.length} inside an added group, ${total(added)} ${update ? "added to the roster" : "not in the roster yet"} (${ms()} ms)`);
  return 0;
}

if (import.meta.main) process.exit(runTestRoster(resolve(import.meta.dir, ".."), process.argv.slice(2)));
