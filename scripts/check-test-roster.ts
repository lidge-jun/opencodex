/**
 * Fails when a test case disappears from `tests/` without a recorded reason.
 *
 * A case is known by its `describe > test` path as written in the source, and by how often it is
 * declared. No test runs, so the result is the same on every platform. `scripts/arch/test-behavior-roster.txt`
 * holds the paths: a `# group` line, then one `count<TAB>title` line for each case in that group. A
 * case may move to any other file, and an extra `describe` may be put around it. When it goes away,
 * or is declared fewer times, `scripts/arch/test-roster-removals` has to name it and say why.
 * The roster only grows, so the cases that should exist today are the roster minus the removals.
 *
 * Usage: bun scripts/check-test-roster.ts                 report missing cases, exit 1 on any
 *        bun scripts/check-test-roster.ts --update        also record cases added since the last update
 *        bun scripts/check-test-roster.ts --base <ref>    check roster losses and live test growth since <ref>
 *        bun scripts/check-test-roster.ts --consolidate <category> --reason <text>   record all missing cases
 *        bun scripts/check-test-roster.ts --moved         also list the cases found inside an added group
 */
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { baseFiles, resolveCommit, workingPaths } from "./lib/repo-snapshot";
import { collectCases, PATH_SEPARATOR, type Cases, type TestSource } from "./lib/test-cases";

export const ROSTER_FILE = "scripts/arch/test-behavior-roster.txt";
export const REMOVALS_DIR = "scripts/arch/test-roster-removals";

const categories = ["consolidated", "oracle-replaced", "slop-pruned", "duplicate-removed"] as const;
type Category = typeof categories[number];

/** `count` is the number of declarations that went away, 1 when omitted. A renamed case names its new path in `replacedBy`. */
export interface Removal { name: string; reason: string; count?: number; replacedBy?: string; category?: Category }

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
  missing: Cases;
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
  for (const { name, reason, count = 1, replacedBy, category } of removals) {
    const label = `${REMOVALS_DIR}: ${quoted(name)}`;
    if (category !== undefined && !categories.includes(category)) failures.push(label + " has an unknown category");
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
    .map(name => `${REMOVALS_DIR}: ${quoted(name)} is still declared more often than the entry allows; correct the entry, or run --update if the case was added again`);

  const lastTitle = (name: string): string => name.split(PATH_SEPARATOR).at(-1)!;
  const wrapped = new Map<string, string[]>();
  if (unmet.length > 0) for (const name of added.keys()) wrapped.set(lastTitle(name), [...(wrapped.get(lastTitle(name)) ?? []), name]);
  const moved: [string, string][] = [];
  const deficits: Cases = new Map();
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
    deficits.set(name, missing);
    const documented = removed.get(name) ?? 0;
    failures.push(`missing case ${quoted(name)}: the roster has ${roster.get(name)}, tests/ has ${roster.get(name)! - documented - missing}`
      + (documented > 0 ? `, ${documented} removed on purpose` : ""));
  }
  return { failures: failures.sort(compare), unused, missing: deficits, removed: total(removed), moved, added };
}

/** The roster with new cases added. It never drops one, so an update cannot hide a deletion. */
export function updatedRoster(roster: Cases, added: Cases): Cases {
  const next = new Map(roster);
  for (const [name, count] of added) next.set(name, (next.get(name) ?? 0) + count);
  return next;
}

export function lostLines(before: Cases, after: Cases): string[] {
  return [...before].filter(([name, count]) => (after.get(name) ?? 0) < count)
    .map(([name]) => `${ROSTER_FILE} lost ${quoted(name)}; restore the line and record the removal in ${REMOVALS_DIR}`);
}

const isSource = (path: string): boolean => path.endsWith(".ts") && !path.startsWith("tests/fixtures/");

export function testSources(root: string): TestSource[] {
  return workingPaths(root, "tests")
    .filter(path => isSource(path) && existsSync(join(root, path)))
    .map(path => ({ path, source: readFileSync(join(root, path), "utf8") }));
}

function readRemovals(dir: string): Map<string, Removal[]> {
  const names = readdirSync(dir).filter(name => name.endsWith(".json")).sort();
  if (!names.length) throw new Error(REMOVALS_DIR + " has no shards");
  return new Map(names.map(name => {
    const path = join(dir, name);
    const { removals } = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(removals)) throw new Error(name + " needs a removals array");
    return [name, removals];
  }));
}

function consolidateRemovals(shards: Map<string, Removal[]>, missing: Cases, category: Category, reason: string): Map<string, Removal[]> {
  const changed = new Map<string, Removal[]>();
  for (const [path, rows] of shards) {
    for (const row of rows) {
      const count = missing.get(row.name);
      if (!count) continue;
      row.count = (row.count ?? 1) + count;
      row.reason += `\n${category} (+${count}) ${reason}`;
      row.category ??= category;
      missing.delete(row.name);
      changed.set(path, rows);
    }
  }
  const rows = Array.from(missing, ([name, count]) => ({ name, count, category, reason }));
  let shard = 1;
  for (let i = 0; i < rows.length; i += 100) {
    let path: string;
    do { path = String(shard++).padStart(3, "0") + ".json"; } while (shards.has(path));
    changed.set(path, rows.slice(i, i + 100));
  }
  return changed;
}

function writeShards(dir: string, changed: Map<string, Removal[]>): void {
  for (const [name, rows] of changed) {
    const path = join(dir, name);
    const body = rows.map(row => "    " + JSON.stringify(row)).join(",\n");
    const temp = path + "." + process.pid + ".tmp";
    writeFileSync(temp, '{\n  "removals": [\n' + body + '\n  ]\n}\n', { flag: "wx" });
    try { renameSync(temp, path); }
    finally { rmSync(temp, { force: true }); }
  }
}

function compareBase(root: string, ref: string, roster: Cases, sources: TestSource[], live: Cases, exempt: boolean): string[] {
  const base = resolveCommit(root, ref);
  if (!base) throw new Error("Cannot resolve --base");
  const files = baseFiles(root, base, path => path === ROSTER_FILE || isSource(path), "tests", ROSTER_FILE);
  const original = files.get(ROSTER_FILE);
  const failures = original === undefined ? [] : lostLines(parseRoster(original), roster);
  if (!exempt) {
    files.delete(ROSTER_FILE);
    const before = collectCases(Array.from(files, ([path, source]) => ({ path, source })));
    const growth = total(live) - total(before);
    const addedFiles = sources.filter(({ path }) => path.endsWith(".test.ts") && !files.has(path)).length;
    if (growth > 25) failures.push("Net growth of " + growth + " test cases exceeds 25");
    if (addedFiles > 3) failures.push(addedFiles + " new test files exceed 3");
  }
  return failures;
}

export function runTestRoster(root: string, args: readonly string[]): number {
  const started = performance.now();
  const rosterPath = join(root, ROSTER_FILE);
  const { values } = parseArgs({ args: [...args], options: {
    base: { type: "string" }, update: { type: "boolean" }, moved: { type: "boolean" },
    consolidate: { type: "string" }, reason: { type: "string" }, "allow-test-growth": { type: "string" },
  } });
  const { update, base, consolidate, reason } = values;
  const exemption = values["allow-test-growth"];
  if (exemption !== undefined && (!base || !exemption.trim())) throw new Error("--allow-test-growth requires --base and a reason");
  const category = categories.find(value => value === consolidate);
  if (consolidate !== undefined || reason !== undefined) {
    if (!category || !reason?.trim() || update) {
      throw new Error("Use --consolidate <" + categories.join("|") + "> --reason <text> separately from --update");
    }
  }
  if (!existsSync(rosterPath) && !update) throw new Error(`${ROSTER_FILE} is missing`);
  const roster = existsSync(rosterPath) ? parseRoster(readFileSync(rosterPath, "utf8")) : new Map<string, number>();
  const dir = join(root, REMOVALS_DIR);
  const shards = readRemovals(dir);
  const sources = testSources(root);
  const live = collectCases(sources);
  const compareCurrent = () => compareRoster(roster, live, [...shards.values()].flat());
  let result = compareCurrent();
  let pending = new Map<string, Removal[]>();
  if (category && reason) {
    pending = consolidateRemovals(shards, result.missing, category, reason);
    for (const [path, rows] of pending) shards.set(path, rows);
    result = compareCurrent();
  }
  const { failures, unused, removed, moved, added } = result;
  if (!update) failures.push(...unused);
  if (base !== undefined) failures.push(...compareBase(root, base, roster, sources, live, !!exemption));
  if (exemption) console.log("Local growth exemption:", exemption);
  const ms = (): number => Math.round(performance.now() - started);
  if (failures.length > 0) {
    for (const failure of failures) console.error(`  - ${failure}`);
    console.error(`check:test-roster: ${failures.length} failure(s) (${ms()} ms)`);
    if (failures.some(issue => issue.startsWith("missing case "))) console.error(`Restore the case, or add it to ${REMOVALS_DIR} with a reason. A renamed case also needs replacedBy.`);
    return 1;
  }
  writeShards(dir, pending);
  if (values.moved) for (const [name, path] of moved) console.log(`  ${quoted(name)} is now ${quoted(path)}`);
  if (update) writeFileSync(rosterPath, renderRoster(updatedRoster(roster, added)));
  console.log(`check:test-roster passed: ${total(live)} cases under ${live.size} names, ${removed} removed on purpose, `
    + `${moved.length} inside an added group, ${total(added)} ${update ? "added to the roster" : "not in the roster yet"} (${ms()} ms)`);
  return 0;
}

if (import.meta.main) process.exit(runTestRoster(resolve(import.meta.dir, ".."), process.argv.slice(2)));
