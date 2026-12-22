#!/usr/bin/env bun
/**
 * Name the test files that failed in one Bun batch, from Bun's JUnit report.
 *
 * Usage: bun scripts/ci/batch-failures.ts <junit.xml> <file>...
 *
 * Prints one failing file per line and exits 0. Exits 3 with a reason when the report does not
 * account for the whole batch. scripts/ci/run-bun-test-batches.sh repeats a failed batch only
 * after exit 0, so every doubt here keeps the shard red.
 */
import { readFileSync } from "node:fs";

export const INCOMPLETE_REPORT_EXIT = 3;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };

function attribute(tag: string, name: string): string | undefined {
  const value = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
  return value?.replace(/&(amp|lt|gt|quot|apos);/g, (_, entity: string) => ENTITIES[entity]!);
}

function count(tag: string, name: string): number {
  const value = attribute(tag, name);
  if (value === undefined || !/^\d+$/.test(value)) throw new Error(`the report has no valid ${name} count`);
  return Number(value);
}

const normalized = (path: string): string => path.replaceAll("\\", "/").replace(/^\.\//, "");

/** The batch files with a failure, in batch order. Throws when the report is incomplete. */
export function failingFiles(xml: string, files: readonly string[]): string[] {
  const root = /<testsuites\s[^>]*>/.exec(xml)?.[0];
  if (!root || !xml.trimEnd().endsWith("</testsuites>")) throw new Error("the report is truncated or empty");

  // Bun escapes "<" and ">" inside attributes and text, so these matches cannot start in a message.
  const cases = xml.match(/<testcase\s/g)?.length ?? 0;
  const failures = xml.match(/<failure[\s>]/g)?.length ?? 0;
  if (count(root, "tests") !== cases) throw new Error("the report lists fewer tests than it counts");
  if (count(root, "failures") !== failures) throw new Error("the report lists fewer failures than it counts");

  const batch = new Set(files.map(normalized));
  const reported = new Set<string>();
  const failing = new Set<string>();
  for (const [tag] of xml.matchAll(/<testsuite\s[^>]*>/g)) {
    const file = attribute(tag, "file");
    if (file === undefined) throw new Error("a suite names no file");
    const path = normalized(file);
    if (!batch.has(path)) throw new Error(`the report names ${path}, which is not in the batch`);
    reported.add(path);
    if (count(tag, "failures") > 0) failing.add(path);
  }
  const missing = [...batch].filter(path => !reported.has(path));
  if (missing.length > 0) throw new Error(`the report does not mention ${missing.join(", ")}`);
  if (failing.size === 0) throw new Error("the report names no failing file");
  return [...batch].filter(path => failing.has(path));
}

if (import.meta.main) {
  const [report, ...files] = process.argv.slice(2);
  try {
    if (!report || files.length === 0) throw new Error("usage: batch-failures.ts <junit.xml> <file>...");
    console.log(failingFiles(readFileSync(report, "utf8"), files).join("\n"));
  } catch (error) {
    console.error(`batch-failures: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(INCOMPLETE_REPORT_EXIT);
  }
}
