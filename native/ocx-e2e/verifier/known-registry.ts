import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { M1_SCENARIOS } from "../sim/cases";
import { knownDifferencesSchema, NEW_GROUP, unknownScenarios, updateKnownDifferences, type KnownDifferences } from "../compare/known-differences";
import type { TraceComparison } from "./comparator";
import type { ScenarioId } from "./types";

export function parseKnownDifferences(bytes: Buffer | null): KnownDifferences {
  if (bytes === null) throw new Error("known-differences.json is missing");
  const result = knownDifferencesSchema.safeParse(JSON.parse(bytes.toString("utf8")));
  const problems = result.success
    ? unknownScenarios(result.data, M1_SCENARIOS).map((line) => "unknown scenario: " + line)
    : result.error.issues.map((issue) => issue.path.join(".") + ": " + issue.message);
  if (!result.success || problems.length > 0) throw new Error("known-differences.json is not valid: " + problems.join(" | "));
  return result.data;
}

/**
 * Writes the differences of a run that has ended. Nothing else that is wrong can become a known difference. Returns
 * the bytes of the file. They can hold a group that somebody has to describe first, so parse them before you use them.
 */
export function writeKnownDifferences(path: string, comparisons: ReadonlyMap<ScenarioId, TraceComparison>, shutdownProblems: readonly string[]): Buffer {
  const problems = [...shutdownProblems, ...[...comparisons].flatMap(([id, comparison]) => comparison.problems.map((problem) => id + " " + problem))];
  if (problems.length > 0) throw new Error("known-differences.json was not updated, because the run has other problems: " + problems.join(" | "));
  // The file can hold the group of an earlier update that nobody has described yet, so it is not validated here.
  const before = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as KnownDifferences) : { v: 1 as const, groups: [] };
  const found = new Map([...comparisons].map(([id, comparison]) => [id, comparison.differences.filter((difference) => difference.excusedBy === null)]));
  const list = updateKnownDifferences(before, found);
  const bytes = Buffer.from(JSON.stringify(list, null, 2) + "\n");
  // Renamed into place, so that an interrupted write leaves the old list. Another run has its own draft.
  const draft = path + ".tmp-" + process.pid + "-" + randomUUID();
  try {
    writeFileSync(draft, bytes);
    renameSync(draft, path);
  } finally {
    rmSync(draft, { force: true });
  }
  const fresh = list.groups.find((group) => group.id === NEW_GROUP);
  if (fresh) console.log(fresh.differences.length + " differences are in the group " + JSON.stringify(NEW_GROUP) + ". Move them to a group with a reason, an owner and an expiry.");
  return bytes;
}
