#!/usr/bin/env bun
/**
 * bun scripts/ci/check-oracle-protection.ts --base <commit> [--head <commit>]
 *
 * Keep this file self-contained. On pull requests rust-crates.yml runs the base commit's
 * copy outside the checkout, before loading any project code or configuration.
 */
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";

const HARNESS = "native/ocx-e2e/";
const DIRECTORIES = ["vectors/", "verifier/", "compare/", "cases/", "coverage/", "ledger/", "mutate/", "schema/"].map(dir => HARNESS + dir);
const FILES = new Set([
  HARNESS + "rules.json", HARNESS + "ledger.json", HARNESS + "frozen-areas.json",
  "scripts/ci/check-oracle-protection.ts", "scripts/ci/check-parity-moving-target.ts",
]);

/** What ocx-host still does differently. An engine change may remove lines that it fixed, and nothing else. */
export const KNOWN_DIFFERENCES = HARNESS + "known-differences.json";

function implementation(path: string): boolean {
  return path.startsWith("src/") || (!path.startsWith(HARNESS) && /^native\/[^/]+\/src\//.test(path));
}

export interface Classification {
  kind: "implementation" | "oracle" | "unrelated" | "mixed";
  implementationPaths: string[];
  oraclePaths: string[];
}

interface Change { path: string; added: boolean }

/** Shared with the trusted PR hygiene check for edits to rust-crates.yml itself. */
export function classifyPaths(changes: readonly Change[]): Classification {
  const implementationPaths: string[] = [];
  const oraclePaths: string[] = [];
  for (const { path, added } of changes) {
    if (implementation(path)) implementationPaths.push(path);
    if (!added && (FILES.has(path) || DIRECTORIES.some(dir => path.startsWith(dir)))) oraclePaths.push(path);
  }
  const kind = implementationPaths.length
    ? oraclePaths.length ? "mixed" : "implementation"
    : oraclePaths.length ? "oracle" : "unrelated";
  return { kind, implementationPaths, oraclePaths };
}

/** Read git diff --name-status -z. A rename removes the old path. A copy leaves it alone. */
export function classifyChanges(diff: string): Classification {
  const changes: Change[] = [];
  const fields = diff.split("\0");
  if (fields.pop() !== "") throw new Error("unterminated Git diff");
  let index = 0;
  function nextPath(): string {
    const path = fields[index++];
    if (!path) throw new Error("missing path in Git diff");
    return path;
  }
  while (index < fields.length) {
    const status = fields[index++];
    if (/^[RC]\d{1,3}$/.test(status)) {
      const source = nextPath();
      if (status.startsWith("R")) changes.push({ path: source, added: false });
      changes.push({ path: nextPath(), added: true });
    } else if (/^[AMDT]$/.test(status)) {
      changes.push({ path: nextPath(), added: status === "A" });
    } else {
      throw new Error("unexpected status in Git diff");
    }
  }
  return classifyPaths(changes);
}

interface KnownList { groups: { id: string; differences: string[] }[] }

/** Why a change of the known differences is more than the removal of lines, or null. A group without lines goes away. */
function removalProblem(base: string, head: string): string | null {
  try {
    const [before, after] = [base, head].map(text => JSON.parse(text) as KnownList);
    const kept = new Map(after.groups.map(group => [group.id, new Set(group.differences)]));
    const groups = before.groups
      .map(group => ({ ...group, differences: group.differences.filter(line => kept.get(group.id)?.has(line)) }))
      .filter(group => group.differences.length > 0);
    // The text itself, because a parsed list would not show a repeated key.
    if (head === JSON.stringify({ ...before, groups }, null, 2) + "\n") return null;
    const lines = (list: KnownList) => list.groups.flatMap(group => group.differences.map(line => group.id + ": " + line));
    const known = new Set(lines(before));
    const added = lines(after).filter(line => !known.has(line));
    return added.length === 0 ? "a group, the order or the format changed, or something is repeated"
      : "new or changed lines: " + JSON.stringify(added.slice(0, 20)) + (added.length > 20 ? " and " + (added.length - 20) + " more" : "");
  } catch {
    return "the list cannot be read";
  }
}

function knownDifferencesProblem(base: string, head: string): string | null {
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const [before, after] = [base, head].map(commit => git("ls-tree", "--full-tree", commit, "--", KNOWN_DIFFERENCES));
  if (before === after) return null;
  const [baseBlob, headBlob] = [before, after].map(entry => /^100644 blob ([0-9a-f]+)\t/.exec(entry)?.[1]);
  if (!baseBlob || !headBlob) return "the file was added, removed or replaced by something else";
  return removalProblem(git("cat-file", "blob", baseBlob), git("cat-file", "blob", headBlob));
}

function check(args: string[]): number {
  const [baseFlag, base, headFlag, head = "HEAD"] = args;
  if (baseFlag !== "--base" || !(args.length === 2 || (args.length === 4 && headFlag === "--head"))
      || !base || base.startsWith("-") || !head || head.startsWith("-")) {
    console.error("usage: check-oracle-protection.ts --base <commit> [--head <commit>]");
    return 2;
  }

  const diff = execFileSync("git", [
    "diff", "--name-status", "-z", "-M", "-C", "--no-relative", "--ignore-submodules=none", base, head, "--",
  ], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const result = classifyChanges(diff);
  console.log("Parity oracle protection: " + result.kind);
  const problem = result.implementationPaths.length > 0 ? knownDifferencesProblem(base, head) : null;
  if (problem !== null) {
    console.error("A pull request that changes an engine may only remove lines from " + KNOWN_DIFFERENCES + ". Make other edits of the list in a separate one.");
    console.error("Found " + problem);
  }
  if (result.kind !== "mixed") return problem === null ? 0 : 1;

  console.error("Split engine changes and edits to existing parity oracles into separate pull requests.");
  console.error("Engine: " + JSON.stringify(result.implementationPaths));
  console.error("Oracle: " + JSON.stringify(result.oraclePaths));
  return 1;
}

// Not import.meta.main: Node 24.2 reports false there for a TypeScript file, and the check would silently not run.
const started = process.argv[1];
if (started !== undefined && existsSync(started) && realpathSync(started) === realpathSync(import.meta.filename)) {
  try {
    process.exitCode = check(process.argv.slice(2));
  } catch (error) {
    console.error("Cannot check parity oracles:", error instanceof Error ? error.message : error);
    process.exitCode = 2;
  }
}
