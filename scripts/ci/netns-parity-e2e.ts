#!/usr/bin/env bun
/**
 * Run the parity suites that need a Linux network namespace, and accept no skipped case.
 *
 * Usage: bun scripts/ci/netns-parity-e2e.ts
 *
 * The self-hosted machines refuse unprivileged user namespaces, so there these suites skip their namespace
 * cases and still pass. This script runs them on a hosted machine that allows namespaces. It sets
 * OCX_REQUIRE_NETNS=1, with which tests/helpers/netns.ts turns a missing namespace into a failure. A suite
 * that does not use that helper is held to the same result by its report: a skipped case, no executed
 * case or a missing report fails. .github/scripts/release-evidence-policy.json pins this file.
 */
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** With the value 1, a suite fails where it cannot use a namespace. Otherwise it skips those cases. */
export const REQUIRE_NETNS = "OCX_REQUIRE_NETNS";
/** Where a suite that starts another `bun test` leaves the report of that run, so its cases are counted too. */
export const REPORT_DIRECTORY = "OCX_NETNS_REPORT_DIR";

export const SUITE_DIRECTORY = "tests/e2e-style";
/** Discovery must find these. A renamed suite fails the job instead of dropping out of it. */
export const REQUIRED_SUITES: readonly string[] = ["parity-acp-cli", "parity-harness-home-swap", "parity-harness-runner", "parity-harness-sim", "parity-link-child"]
  .map(name => SUITE_DIRECTORY + "/" + name + ".test.ts");
const NAMESPACE_USE = /\b(?:unshare|namespaceGate|namespaceCommand|namespaceUnavailableReason|requireNamespace|isInNamespace)\b/;

/** The suites under tests/e2e-style that name a network namespace, so a new one needs no edit here. */
export function discoverSuites(root: string): string[] {
  const suites = readdirSync(join(root, SUITE_DIRECTORY)).filter(name => name.endsWith(".test.ts")).sort()
    .map(name => SUITE_DIRECTORY + "/" + name).filter(path => NAMESPACE_USE.test(readFileSync(join(root, path), "utf8")));
  const missing = REQUIRED_SUITES.filter(path => !suites.includes(path));
  if (missing.length) throw new Error("no network namespace suite at " + missing.join(", "));
  return suites;
}

export interface Report { executed: number; skipped: number; problems: string[] }

/** What Bun's JUnit report says about one run. Bun escapes "<" in names, so every "<skipped" is an element. */
export function checkReport(xml: string | null): Report {
  const root = xml?.match(/<testsuites\s[^>]*>/)?.[0];
  if (!xml || !root || !xml.trimEnd().endsWith("</testsuites>")) return { executed: 0, skipped: 0, problems: ["the test report is missing or incomplete"] };
  const elements = (name: string): number => xml.match(new RegExp("<" + name + "[\\s/>]", "g"))?.length ?? 0;
  const [cases, skipped, failed] = [elements("testcase"), elements("skipped"), elements("failure") + elements("error")];
  const problems: string[] = [];
  for (const [name, found] of [["tests", cases], ["skipped", skipped], ["failures", failed]] as const) {
    const stated = new RegExp("\\s" + name + '="(\\d+)"').exec(root)?.[1];
    if (stated !== String(found)) problems.push("the test report states " + (stated ?? "no") + " " + name + " and lists " + found);
  }
  if (cases - skipped < 1) problems.push("no case ran");
  if (skipped) problems.push(skipped + " skipped");
  if (failed) problems.push(failed + " failed");
  return { executed: cases - skipped, skipped, problems };
}

function runSuite(root: string, suite: string): Report {
  const directory = mkdtempSync(join(tmpdir(), "ocx-netns-parity-"));
  try {
    // A case that test.only hides is missing from the report. With CI=true Bun refuses it, also in a child run.
    const result = Bun.spawnSync([
      process.execPath, "test", "--isolate", "--timeout", "60000", "--reporter=junit", "--reporter-outfile=" + join(directory, "suite.xml"), "./" + suite,
    ], { cwd: root, env: { ...process.env, CI: "true", [REQUIRE_NETNS]: "1", [REPORT_DIRECTORY]: directory }, stdin: "ignore", stdout: "inherit", stderr: "inherit" });
    const files = [...new Set(["suite.xml", ...readdirSync(directory).filter(name => name.endsWith(".xml"))])];
    const reports = files.map(name => {
      let xml: string | null = null;
      try { xml = readFileSync(join(directory, name), "utf8"); } catch { /* No file is reported as a missing report. */ }
      return checkReport(xml);
    });
    const problems = reports.flatMap(report => report.problems);
    if (result.exitCode !== 0) problems.push("bun test ended with " + (result.exitCode ?? result.signalCode));
    const sum = (field: "executed" | "skipped") => reports.reduce((total, report) => total + report[field], 0);
    return { executed: sum("executed"), skipped: sum("skipped"), problems };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function main(root: string): boolean {
  const rows = discoverSuites(root).map(suite => {
    console.log("::group::" + suite);
    const report = runSuite(root, suite);
    console.log("::endgroup::");
    return { suite, ...report };
  });
  const failed = rows.filter(row => row.problems.length);
  const summary = [
    "### Network namespace parity: " + (failed.length ? "failed" : "passed"), "",
    "| Suite | Executed | Skipped | Result |", "| --- | --- | --- | --- |",
    ...rows.map(row => "| " + [row.suite, row.executed, row.skipped, row.problems.join(", ") || "PASS"].join(" | ") + " |"), "",
  ].join("\n");
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
  for (const row of failed) console.log("::error::" + row.suite + ": " + row.problems.join(", "));
  return failed.length === 0;
}

if (import.meta.main) {
  if (process.argv.length > 2) {
    console.error("usage: netns-parity-e2e.ts");
    process.exit(2);
  }
  process.exit(main(resolve(import.meta.dir, "..", "..")) ? 0 : 1);
}
