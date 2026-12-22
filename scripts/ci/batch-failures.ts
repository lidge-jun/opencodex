#!/usr/bin/env bun
/**
 * Name the test files that failed in one Bun batch, from Bun's JUnit report.
 *
 * Usage: bun scripts/ci/batch-failures.ts <junit.xml> <file>...
 *
 * Prints one failing file per line and exits 0. Exits 3 with a reason when the report does not
 * account for the whole batch. scripts/ci/run-bun-test-batches.sh repeats a failed batch only
 * after exit 0, so every doubt here keeps the shard red. The question is whether the report is
 * complete, so this checks nesting and counts. It is not an XML validator: Bun writes the report, and
 * code that could forge one could forge a valid one.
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

interface Open { name: string; tag: string; tests: number; failures: number }

/** Every suite tag, after checking the nesting and that each one counts what it contains. */
function checkedSuites(xml: string): string[] {
  const open: Open[] = [];
  const suites: string[] = [];
  let root = "";
  let end = 0;
  const malformed = (): never => { throw new Error("the report is not well formed"); };
  if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\dA-Fa-f]+);)/.test(xml)) malformed();
  // Bun escapes "<" and ">" inside attributes and text, so every "<" starts a tag.
  for (const match of xml.matchAll(/<(\/?)([A-Za-z]+)(?:\s+[A-Za-z]+="[^"<>]*")*\s*(\/?)>|<\?xml[^<>]*\?>/g)) {
    if (xml.slice(end, match.index).includes("<")) malformed();
    end = match.index + match[0].length;
    const [tag, closing, name, selfClosing] = match;
    if (name === undefined) continue;
    const attributes = [...tag.matchAll(/\s([A-Za-z]+)="/g)].map(attribute => attribute[1]);
    if (new Set(attributes).size !== attributes.length) malformed();
    if (!closing) {
      if (open.length === 0 && (root || name !== "testsuites")) malformed();
      if (name === "testsuites") root = tag;
      if (name === "testsuite") suites.push(tag);
      for (const parent of open) {
        if (name === "testcase") parent.tests += 1;
        if (name === "failure") parent.failures += 1;
      }
      if (!selfClosing) open.push({ name, tag, tests: 0, failures: 0 });
      continue;
    }
    const element = open.pop();
    if (element?.name !== name) malformed();
    if (name !== "testsuites" && name !== "testsuite") continue;
    const label = name === "testsuites" ? "the report" : "a suite";
    if (count(element!.tag, "tests") !== element!.tests) throw new Error(`${label} lists ${element!.tests} tests but counts ${count(element!.tag, "tests")}`);
    if (count(element!.tag, "failures") !== element!.failures) throw new Error(`${label} lists ${element!.failures} failures but counts ${count(element!.tag, "failures")}`);
  }
  if (open.length > 0 || xml.slice(end).trim() !== "") malformed();
  return suites;
}

/** The batch files with a failure, in batch order. Throws when the report is incomplete. */
export function failingFiles(xml: string, files: readonly string[]): string[] {
  if (!/<testsuites\s/.test(xml) || !xml.trimEnd().endsWith("</testsuites>")) throw new Error("the report is truncated or empty");
  const suites = checkedSuites(xml);

  const batch = new Set(files.map(normalized));
  const reported = new Set<string>();
  const failing = new Set<string>();
  for (const tag of suites) {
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
