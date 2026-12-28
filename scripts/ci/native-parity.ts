#!/usr/bin/env bun
/**
 * Run the native/ocx-e2e harness and decide whether it proved anything.
 *
 * Usage: bun scripts/ci/native-parity.ts --rust-bin <path to the ocx-host built from this commit> [--allow-open-egress]
 *
 * The harness compares the TypeScript proxy with itself and with the Rust host against a scripted loopback
 * upstream. Its exit code alone is not enough: it accepts a subset of the scenarios, and it writes no row
 * when an engine does not start. So this script reads the rows and requires a pass for each scenario and
 * the rejection of each negative control. A pass against Rust can rest on native/ocx-e2e/known-differences.json, so
 * the report names how many of those differences each scenario still has. Every part runs after an earlier one failed, and nothing is
 * repeated. .github/workflows/rust-crates.yml runs it, and it works the same way on a developer machine with
 * Linux. The harness blocks the public network with a Linux network namespace and refuses to run without one.
 * --allow-open-egress accepts that for this run, for example on macOS. CI does not use it.
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { withoutGitRepositoryEnv } from "../git-repository-env";

/** Written out here, so a scenario or control that disappears from the harness fails instead of shrinking the check. */
export const SCENARIOS = ["R01", "R02", "R03", "R04", "R05", "R06", "R07A", "R07B", "R07C", "R08", "R09", "R10"] as const;
export const CONTROLS = ["NC01", "NC02", "NC03", "NC04"] as const;

/** The states a harness row can report. INVALID is ours: a repeated row, or a pass that its other fields contradict. */
const ROW_STATES = ["PASS", "FAIL", "BLOCKED", "UNSUPPORTED", "SKIP", "NOT_RUN", "STALE", "FLAKY"];
export interface Checked { states: Record<string, string>; problems: string[]; known?: Record<string, number> }
export interface Expected { run: string; sha: string; rust: "PASS" | "NOT_RUN" }

type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);

/** The fields of a row that must hold before its verdict counts. */
function rowProblems(row: Row, expected: Expected): string[] {
  const required: Row = {
    run: expected.run, scope: "M1-v1", ts_sha: expected.sha, candidate_sha: expected.sha, partialRun: false, allowStaleRustBin: false,
    ts: "PASS", rust: expected.rust, diff: "PASS", verdict: "PASS",
    ...(expected.rust === "PASS" ? { buildSha: expected.sha, buildDirty: false } : { knownDifferences: undefined }),
  };
  return Object.entries(required).filter(([field, value]) => row[field] !== value)
    .map(([field, value]) => field + " is " + JSON.stringify(row[field]) + ", expected " + JSON.stringify(value));
}

/** Reads the rows of one comparison. A scenario without a row is NOT_RUN, and only an all-pass result has no problems. */
export function checkComparison(jsonl: string | null, expected: Expected): Checked {
  const problems: string[] = [];
  if (!/^[0-9a-f]{40}$/.test(expected.sha)) problems.push("the checked-out commit is unknown");
  const states: Record<string, string> = Object.fromEntries(SCENARIOS.map(id => [id, "NOT_RUN"]));
  const known: Record<string, number> = {};
  const seen = new Set<string>();
  for (const line of (jsonl ?? "").split("\n").filter(text => text.trim())) {
    let row: unknown;
    try { row = JSON.parse(line); } catch { row = undefined; }
    const id = isRow(row) ? row.id : undefined;
    if (!isRow(row) || typeof id !== "string" || !(SCENARIOS as readonly string[]).includes(id)) {
      problems.push("unknown or malformed row: " + line.slice(0, 200));
      continue;
    }
    const wrong = rowProblems(row, expected);
    if (seen.has(id)) wrong.push("more than one row");
    seen.add(id);
    const verdict = typeof row.verdict === "string" && ROW_STATES.includes(row.verdict) ? row.verdict : "INVALID";
    states[id] = wrong.length && verdict === "PASS" ? "INVALID" : verdict;
    if (wrong.length) problems.push(id + ": " + wrong.join(", "));
    else if (Number.isSafeInteger(row.knownDifferences) && Number(row.knownDifferences) > 0) known[id] = Number(row.knownDifferences);
  }
  for (const id of SCENARIOS) if (!seen.has(id)) problems.push(id + ": no row");
  return { states, problems, ...(Object.keys(known).length ? { known } : {}) };
}

/** Each control is a deliberately broken trace. The harness has to reject all of them, once each. */
export function checkControls(results: readonly unknown[]): Checked {
  const problems: string[] = [];
  const states: Record<string, string> = Object.fromEntries(CONTROLS.map(id => [id, "NOT_RUN"]));
  const seen = new Set<string>();
  for (const result of results) {
    const id = isRow(result) ? result.id : undefined;
    if (!isRow(result) || typeof id !== "string" || !(CONTROLS as readonly string[]).includes(id)) {
      problems.push("unknown negative control: " + String(id));
      continue;
    }
    const rejected = result.rejectedAsExpected === true;
    if (!rejected) problems.push(id + ": the broken trace was accepted");
    if (seen.has(id)) problems.push(id + ": reported more than once");
    states[id] = seen.has(id) ? "INVALID" : rejected ? "REJECTED" : "ACCEPTED";
    seen.add(id);
  }
  for (const id of CONTROLS) if (!seen.has(id)) problems.push(id + ": not run");
  return { states, problems };
}

const root = resolve(import.meta.dir, "../..");
const HARNESS = "native/ocx-e2e";

/**
 * Runs one harness program with this Bun and returns its exit code, or null when a signal ended it, as at its
 * time limit. The program writes to a file in the given directory, which is printed afterwards: a process that
 * it leaves behind can then no longer reach the log. What the engines wrote is in there, so a random marker
 * keeps the runner from reading workflow commands in it. The marker is made after the output was read, because
 * nothing that ran before may know it.
 */
function harness(directory: string, limitSeconds: number, program: string, ...args: string[]): number | null {
  const file = join(directory, randomUUID() + ".log");
  const output = openSync(file, "w");
  console.log("::group::" + [program, ...args].join(" "));
  const started = performance.now();
  let code: number | null;
  try {
    const result = Bun.spawnSync([process.execPath, join(HARNESS, program), ...args], {
      // The harness looks up the commit as well, and an inherited GIT_DIR would show it another repository.
      cwd: root, env: withoutGitRepositoryEnv(process.env), stdin: "ignore", stdout: output, stderr: output,
      timeout: limitSeconds * 1000, killSignal: "SIGKILL",
    });
    code = result.signalCode ? null : result.exitCode;
  } finally {
    closeSync(output);
  }
  const text = readFileSync(file, "utf8");
  const marker = randomUUID();
  // The output may end in the middle of a line, and the marker has to start one.
  console.log(["::stop-commands::" + marker, text, "::" + marker + "::", "::endgroup::"].join("\n"));
  console.log(program + ": exit " + (code ?? "by signal") + " after " + ((performance.now() - started) / 1000).toFixed(1) + " s");
  return code;
}

async function controls(): Promise<Checked> {
  try {
    const { runNegativeControls } = await import("../../native/ocx-e2e/verifier/negative-controls");
    return checkControls(runNegativeControls());
  } catch (error) {
    const checked = checkControls([]);
    return { ...checked, problems: ["could not run: " + String(error), ...checked.problems] };
  }
}

async function main(rustBin: string, openEgress: string[]): Promise<boolean> {
  const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root, env: withoutGitRepositoryEnv(process.env) });
  const sha = head.success ? head.stdout.toString().trim() : "";
  const directory = mkdtempSync(join(tmpdir(), "ocx-native-parity-"));
  const problems: string[] = [];
  const fail = (part: string, found: readonly string[]) => problems.push(...found.map(problem => part + ": " + problem));
  const compare = (part: string, run: string, rust: Expected["rust"], ...args: string[]): Checked => {
    const file = join(directory, run + ".jsonl");
    const code = harness(directory, 240, "verifier/run-m1.ts", "--engine-a", "ts", ...args, "--run-id", run, "--out-jsonl", file, ...openEgress);
    let jsonl: string | null = null;
    try { jsonl = readFileSync(file, "utf8"); } catch { /* No file means no rows, and each scenario is reported as NOT_RUN. */ }
    const checked = checkComparison(jsonl, { run, sha, rust });
    if (code !== 0) fail(part, ["exit " + (code ?? "by signal")]);
    fail(part, checked.problems);
    return checked;
  };
  try {
    const selfChecks = ([["upstream", 60, []], ["verifier", 240, openEgress]] as const).map(([name, limit, args]) => {
      const passed = harness(directory, limit, name + "/self-check.ts", ...args) === 0;
      if (!passed) fail(name + " self-check", ["failed"]);
      return [name + " self-check", passed ? "PASS" : "FAIL"];
    });
    const negative = await controls();
    fail("negative controls", negative.problems);
    const same = compare("TypeScript vs TypeScript", "ts-vs-ts", "NOT_RUN", "--engine-b", "ts");
    const native = compare("TypeScript vs Rust", "ts-vs-rust", "PASS", "--engine-b", "rust", "--rust-bin", resolve(rustBin));

    // Fixed names and known states only. What the engines wrote stays in the log.
    const report = [
      "### Native parity: " + (problems.length ? "failed" : "passed"), "",
      "| Check | Result |", "| --- | --- |",
      ...[...selfChecks, ...CONTROLS.map(id => ["negative control " + id, negative.states[id]])].map(cells => "| " + cells.join(" | ") + " |"), "",
      "| Scenario | TypeScript vs TypeScript | TypeScript vs Rust |", "| --- | --- | --- |",
      ...SCENARIOS.map(id => "| " + [id, same.states[id], native.states[id] + (native.known?.[id] ? " (" + native.known[id] + " known differences)" : "")].join(" | ") + " |"), "",
    ].join("\n");
    console.log(report);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report + "\n");
    for (const problem of problems) console.log("::error::" + problem.replace(/\s+/g, " ").replaceAll("%", "%25"));
    return problems.length === 0;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [flag, rustBin, ...openEgress] = process.argv.slice(2);
  if (flag !== "--rust-bin" || !rustBin || openEgress.length > 1 || (openEgress[0] ?? "--allow-open-egress") !== "--allow-open-egress") {
    console.error("usage: native-parity.ts --rust-bin <path> [--allow-open-egress]");
    process.exit(2);
  }
  process.exit(await main(rustBin, openEgress) ? 0 : 1);
}
