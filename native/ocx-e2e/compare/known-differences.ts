import { z } from "zod";
import { dateSchema, idSchema, textSchema } from "../schema";
import { clockProblem, describeDifference, type JudgedDifference } from "./judge";

/** The group for differences that nobody has described yet. The schema refuses it, so its lines have to move to another one. */
export const NEW_GROUP = "new";

/**
 * known-differences.json lists what ocx-host still does differently from the TypeScript engine. The ledger holds
 * differences that a maintainer accepts. Nothing in this list is accepted. It only keeps the comparison useful until
 * Rust is fixed: a difference that is not listed fails, and so does a listed one that no longer occurs.
 */
const groupSchema = z.strictObject({
  id: idSchema,
  /** What Rust does differently and where it has to be fixed. */
  reason: textSchema,
  owner: textSchema,
  /** The last UTC day on which the group applies. */
  expires: dateSchema,
  differences: z.array(z.string().regex(/^\S+ \S/, "must be a scenario and a difference")).min(1),
});
export const knownDifferencesSchema = z.strictObject({ v: z.literal(1), groups: z.array(groupSchema) }).superRefine(({ groups }, ctx) => {
  const report = (index: number, message: string) => ctx.addIssue({ code: "custom", path: ["groups", index], message });
  const [ids, lines] = [new Set<string>(), new Set<string>()];
  for (const [index, group] of groups.entries()) {
    if (group.id === NEW_GROUP) report(index, "is the group for new differences: move each line to a group that describes it");
    if (ids.has(group.id)) report(index, "uses the id " + group.id + " again");
    ids.add(group.id);
    for (const line of group.differences) {
      if (lines.has(line)) report(index, "lists a difference again: " + line);
      lines.add(line);
    }
  }
});
export type KnownDifferences = z.infer<typeof knownDifferencesSchema>;

/**
 * The scenario, the fingerprint and a hash of each value. Where Rust sends nothing, the line has only the place. The
 * value of TypeScript can then depend on the computer, and the line goes away as soon as Rust sends something.
 */
export function describeKnown(scenario: string, { fingerprint, digests, rust }: JudgedDifference): string {
  const [stage, place, , , kind] = fingerprint.split("|");
  if (rust.type === "absent") return scenario + " " + [stage, place, kind].join("|");
  return scenario + " " + fingerprint + " ts=" + digests.ts + " rust=" + digests.rust;
}

/** The scenario and the place of a line, which stay the same when a value changes. */
function placeOf(line: string): string {
  const [stage, place] = line.split("|");
  return stage + "|" + place;
}

export interface KnownInput {
  list: KnownDifferences;
  now: Date;
}

/** What is wrong for one scenario: differences that are not listed, listed ones that did not occur, and expired groups. */
export function checkKnownDifferences(scenario: string, differences: readonly JudgedDifference[], { list, now }: KnownInput): { known: number; problems: string[] } {
  const found = new Map(differences.map((difference) => [describeKnown(scenario, difference), difference]));
  const problems: string[] = [];
  let known = 0;
  for (const group of list.groups) {
    const own = group.differences.filter((line) => line.startsWith(scenario + " "));
    const problem = own.length > 0 ? clockProblem(group, { now, currentPhase: "" }) : null;
    if (problem !== null) problems.push("the known differences " + group.id + " of " + group.owner + " do not apply: " + problem);
    for (const line of own) {
      if (!found.delete(line)) problems.push("a known difference no longer occurs, so remove it from known-differences.json: " + line);
      else known++;
    }
  }
  problems.unshift(...[...found.values()].map((difference) => "new difference: " + scenario + " " + describeDifference(difference)));
  return { known, problems };
}

/** Lines of scenarios that do not exist. No comparison would ever look at them. */
export function unknownScenarios(list: KnownDifferences, scenarios: readonly string[]): string[] {
  return list.groups.flatMap((group) => group.differences).filter((line) => !scenarios.includes(line.split(" ")[0]!));
}

/**
 * The list for what a run found. A difference stays in the group that held its place. Everything else goes to a group
 * that the schema refuses, so that somebody has to describe it.
 */
export function updateKnownDifferences(list: KnownDifferences, found: ReadonlyMap<string, readonly JudgedDifference[]>): KnownDifferences {
  const groupOf = new Map(list.groups.flatMap((group) => group.differences.map((line) => [placeOf(line), group.id])));
  const lines = new Map<string, string[]>();
  for (const [scenario, differences] of found) {
    for (const difference of differences) {
      const line = describeKnown(scenario, difference);
      const id = groupOf.get(placeOf(line)) ?? NEW_GROUP;
      lines.set(id, [...(lines.get(id) ?? []), line]);
    }
  }
  const groups = list.groups.some((group) => group.id === NEW_GROUP) ? list.groups : [...list.groups, { id: NEW_GROUP, reason: "", owner: "", expires: "", differences: [] }];
  return { v: 1, groups: groups.map((group) => ({ ...group, differences: (lines.get(group.id) ?? []).sort() })).filter((group) => group.differences.length > 0) };
}
