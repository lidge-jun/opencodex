#!/usr/bin/env bun
/**
 * bun scripts/ci/check-oracle-protection.ts --base <commit> [--head <commit>]
 *
 * Keep this file self-contained. On pull requests rust-crates.yml runs the base commit's
 * copy outside the checkout, before loading any project code or configuration.
 */
import { execFileSync } from "node:child_process";

const HARNESS = "native/ocx-e2e/";
const DIRECTORIES = ["vectors/", "verifier/", "cases/", "coverage/", "ledger/"].map(dir => HARNESS + dir);
const FILES = new Set([
  HARNESS + "rules.json", HARNESS + "ledger.json", HARNESS + "frozen-areas.json",
  "scripts/ci/check-oracle-protection.ts", "scripts/ci/check-parity-moving-target.ts",
]);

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
  if (result.kind !== "mixed") return 0;

  console.error("Split engine changes and edits to existing parity oracles into separate pull requests.");
  console.error("Engine: " + JSON.stringify(result.implementationPaths));
  console.error("Oracle: " + JSON.stringify(result.oraclePaths));
  return 1;
}

// Early Node 24 can strip TypeScript but would silently skip the CLI.
if (typeof import.meta.main !== "boolean") throw new Error("Oracle protection requires Bun or Node with import.meta.main");
if (import.meta.main) {
  try {
    process.exitCode = check(process.argv.slice(2));
  } catch (error) {
    console.error("Cannot check parity oracles:", error instanceof Error ? error.message : error);
    process.exitCode = 2;
  }
}
