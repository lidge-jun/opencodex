import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { compareTraces, validateScenarioInvariants } from "./comparator";
import {
  executeScenario,
  REPO_ROOT,
  startEngine,
  startUpstream,
  type EngineLaunchOptions,
  type UpstreamLaunchOptions,
} from "./engine-runner";
import {
  M1_SCENARIOS,
  type EngineKind,
  type RunsJsonlRow,
  type ScenarioId,
  type ScenarioTrace,
  type VerdictState,
} from "./types";

const DEFAULT_UPSTREAM_SCRIPT = "native/ocx-e2e/upstream/server.ts";
const HARNESS_FILES = [
  "native/ocx-e2e/verifier/types.ts",
  "native/ocx-e2e/verifier/sse-spec-parser.ts",
  "native/ocx-e2e/verifier/comparator.ts",
  "native/ocx-e2e/verifier/negative-controls.ts",
  "native/ocx-e2e/verifier/engine-runner.ts",
  "native/ocx-e2e/verifier/run-m1.ts",
] as const;

export interface CliArgs {
  engineA: EngineKind;
  engineB: EngineKind;
  rustBin?: string;
  upstreamScript?: string;
  upstreamCmd?: string;
  upstreamUrl?: string;
  outJsonl?: string;
  cases: ScenarioId[];
  runId: string;
  rawCommand: string;
}

function parseEngineKind(value: string | undefined, flag: string): EngineKind {
  if (value === "ts" || value === "rust") return value;
  throw new Error(`Invalid ${flag}: expected "ts" or "rust", got ${JSON.stringify(value)}`);
}

function parseCases(raw: string | undefined): ScenarioId[] {
  if (!raw) return [...M1_SCENARIOS];
  const valid = new Set<string>(M1_SCENARIOS);
  const out: ScenarioId[] = [];
  for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (!valid.has(part)) {
      throw new Error(`Unknown scenario in --cases: ${JSON.stringify(part)}`);
    }
    if (!out.includes(part as ScenarioId)) {
      out.push(part as ScenarioId);
    }
  }
  if (out.length === 0) throw new Error("--cases resolved to empty scenario list");
  return out;
}

export function parseCliArgs(argv: string[]): CliArgs {
  let engineA: EngineKind = "ts";
  let engineB: EngineKind = "ts";
  let rustBin: string | undefined;
  let upstreamScript: string | undefined;
  let upstreamCmd: string | undefined;
  let upstreamUrl: string | undefined;
  let outJsonl: string | undefined;
  let casesRaw: string | undefined;
  let runId = `m1-${new Date().toISOString().replace(/[:.]/g, "-")}`;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = argv[i + 1];
    if (arg === "--engine-a") {
      engineA = parseEngineKind(next, "--engine-a");
      i++;
    } else if (arg === "--engine-b") {
      engineB = parseEngineKind(next, "--engine-b");
      i++;
    } else if (arg === "--rust-bin") {
      rustBin = next;
      i++;
    } else if (arg === "--upstream-script") {
      upstreamScript = next;
      i++;
    } else if (arg === "--upstream-cmd") {
      upstreamCmd = next;
      i++;
    } else if (arg === "--upstream-url") {
      upstreamUrl = next;
      i++;
    } else if (arg === "--out-jsonl") {
      outJsonl = next;
      i++;
    } else if (arg === "--cases") {
      casesRaw = next;
      i++;
    } else if (arg === "--run-id") {
      if (!next) throw new Error("--run-id requires a value");
      runId = next;
      i++;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: bun native/ocx-e2e/verifier/run-m1.ts --engine-a ts --engine-b ts|rust [--rust-bin <path>] [--upstream-script <path>|--upstream-cmd <cmd>|--upstream-url <url>] [--out-jsonl <path>] [--cases R01,R02,...] [--run-id <id>]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  return {
    engineA,
    engineB,
    rustBin,
    upstreamScript,
    upstreamCmd,
    upstreamUrl,
    outJsonl,
    cases: parseCases(casesRaw),
    runId,
    rawCommand: `bun native/ocx-e2e/verifier/run-m1.ts ${argv.join(" ")}`.trim(),
  };
}

function getGitHeadSha(): string | null {
  try {
    const res = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: REPO_ROOT });
    if (res.exitCode === 0) {
      return new TextDecoder().decode(res.stdout).trim() || null;
    }
  } catch {
    /* ignore */
  }
  return null;
}

function computeHarnessHash(): string {
  const hash = createHash("sha256");
  for (const rel of HARNESS_FILES) {
    const abs = resolve(REPO_ROOT, rel);
    hash.update(rel);
    hash.update("\0");
    if (existsSync(abs)) {
      hash.update(readFileSync(abs));
    }
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

function computeFixtureHash(args: CliArgs): string | null {
  const hash = createHash("sha256");
  if (args.upstreamScript) {
    const abs = resolve(REPO_ROOT, args.upstreamScript);
    if (existsSync(abs)) {
      hash.update(readFileSync(abs));
      return hash.digest("hex").slice(0, 16);
    }
    hash.update(`missing:${args.upstreamScript}`);
    return hash.digest("hex").slice(0, 16);
  }
  if (args.upstreamCmd) {
    hash.update(`cmd:${args.upstreamCmd}`);
    return hash.digest("hex").slice(0, 16);
  }
  if (args.upstreamUrl) {
    hash.update(`url:${args.upstreamUrl}`);
    return hash.digest("hex").slice(0, 16);
  }
  const defaultAbs = resolve(REPO_ROOT, DEFAULT_UPSTREAM_SCRIPT);
  if (existsSync(defaultAbs)) {
    hash.update(readFileSync(defaultAbs));
    return hash.digest("hex").slice(0, 16);
  }
  return null;
}

function osLabel(): string {
  if (process.platform === "darwin") return "macOS";
  if (process.platform === "win32") return "Windows";
  if (process.platform === "linux") return "Linux";
  return process.platform;
}

/**
 * Partition requested scenarios into isolated engine sessions so:
 * - R06 always runs with zero prior combo cooldown from R05
 * - R08 always runs in a brand-new OPENCODEX_HOME with empty usage.jsonl & logs
 * - Non-interfering scenarios share one clean boot (with R04 before R05)
 */
function buildIsolatedSessions(cases: ScenarioId[]): ScenarioId[][] {
  const group1Order: ScenarioId[] = ["R01", "R02", "R03", "R07A", "R07B", "R04", "R05"];
  const requested = new Set(cases);
  const sessions: ScenarioId[][] = [];

  const g1 = group1Order.filter((id) => requested.has(id));
  if (g1.length > 0) sessions.push(g1);
  if (requested.has("R06")) sessions.push(["R06"]);
  if (requested.has("R08")) sessions.push(["R08"]);

  return sessions;
}

async function runEngineSuite(
  engineOptions: Omit<EngineLaunchOptions, "upstreamBaseUrl">,
  upstreamBaseUrl: string,
  cases: ScenarioId[],
): Promise<Map<ScenarioId, ScenarioTrace>> {
  const traces = new Map<ScenarioId, ScenarioTrace>();
  const sessions = buildIsolatedSessions(cases);

  for (const sessionCases of sessions) {
    const engine = await startEngine({
      ...engineOptions,
      upstreamBaseUrl,
    });
    try {
      for (const scenario of sessionCases) {
        const trace = await executeScenario(engine, upstreamBaseUrl, scenario);
        traces.set(scenario, trace);
      }
    } finally {
      await engine.stop();
    }
  }

  return traces;
}

function writeJsonlRows(outPath: string, rows: RunsJsonlRow[]): void {
  const abs = resolve(REPO_ROOT, outPath);
  mkdirSync(dirname(abs), { recursive: true });
  const lines = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  appendFileSync(abs, lines, "utf8");
}

function printSummaryTable(args: CliArgs, rows: RunsJsonlRow[]): void {
  const header = [
    "ID".padEnd(6),
    "TS".padEnd(9),
    "RUST".padEnd(9),
    "DIFF".padEnd(9),
    "VERDICT".padEnd(9),
    "EVIDENCE",
  ].join(" | ");
  const sep = "-".repeat(Math.min(110, header.length + 24));
  console.log(`\nM1-v1 Run Summary (${args.runId} | ${args.engineA} vs ${args.engineB})`);
  console.log(sep);
  console.log(header);
  console.log(sep);
  for (const row of rows) {
    console.log(
      [
        row.id.padEnd(6),
        row.ts.padEnd(9),
        row.rust.padEnd(9),
        row.diff.padEnd(9),
        row.verdict.padEnd(9),
        row.evidence ?? "",
      ].join(" | "),
    );
  }
  console.log(sep);
}

export async function runM1(args: CliArgs): Promise<{ exitCode: number; rows: RunsJsonlRow[] }> {
  const headSha = getGitHeadSha();
  const harnessHash = computeHarnessHash();
  const fixtureHash = computeFixtureHash(args);
  const os = osLabel();
  const toolchain = `bun ${Bun.version}`;

  const needsRust = args.engineA === "rust" || args.engineB === "rust";
  if (needsRust) {
    const resolvedRust = args.rustBin ? resolve(REPO_ROOT, args.rustBin) : null;
    if (!resolvedRust || !existsSync(resolvedRust)) {
      const reason = resolvedRust
        ? `rust binary not found at ${resolvedRust}`
        : "--rust-bin not provided for rust engine run";
      const rows: RunsJsonlRow[] = args.cases.map((id) => ({
        run: args.runId,
        scope: "M1-v1",
        id,
        ts_sha: headSha,
        candidate_sha: null,
        os,
        toolchain,
        fixture_hash: fixtureHash,
        harness_hash: harnessHash,
        ts: "NOT_RUN",
        rust: "BLOCKED",
        diff: "BLOCKED",
        verdict: "BLOCKED",
        command: args.rawCommand,
        evidence: reason,
      }));
      if (args.outJsonl) writeJsonlRows(args.outJsonl, rows);
      printSummaryTable(args, rows);
      return { exitCode: 2, rows };
    }
  }

  const upstreamOpts: UpstreamLaunchOptions = {};
  if (args.upstreamUrl) {
    upstreamOpts.upstreamUrl = args.upstreamUrl;
  } else if (args.upstreamCmd) {
    upstreamOpts.upstreamCmd = args.upstreamCmd;
  } else if (args.upstreamScript) {
    upstreamOpts.upstreamScript = args.upstreamScript;
  } else {
    const defaultAbs = resolve(REPO_ROOT, DEFAULT_UPSTREAM_SCRIPT);
    if (!existsSync(defaultAbs)) {
      throw new Error(
        `Default upstream server not found at ${defaultAbs}; pass --upstream-script, --upstream-cmd, or --upstream-url`,
      );
    }
    upstreamOpts.upstreamScript = DEFAULT_UPSTREAM_SCRIPT;
  }

  const upstream = await startUpstream(upstreamOpts);
  try {
    const tracesA = await runEngineSuite(
      { kind: args.engineA, rustBin: args.rustBin ? resolve(REPO_ROOT, args.rustBin) : undefined },
      upstream.baseUrl,
      args.cases,
    );
    const tracesB = await runEngineSuite(
      { kind: args.engineB, rustBin: args.rustBin ? resolve(REPO_ROOT, args.rustBin) : undefined },
      upstream.baseUrl,
      args.cases,
    );

    const rows: RunsJsonlRow[] = [];
    let anyFail = false;

    for (const id of args.cases) {
      const traceA = tracesA.get(id)!;
      const traceB = tracesB.get(id)!;
      const cmp = compareTraces(traceA, traceB);
      const errA = validateScenarioInvariants(traceA);
      const errB = validateScenarioInvariants(traceB);

      const statusA: VerdictState = errA.length === 0 ? "PASS" : "FAIL";
      const statusB: VerdictState = errB.length === 0 ? "PASS" : "FAIL";
      const diffState: VerdictState = cmp.ok ? "PASS" : "FAIL";
      const verdict: VerdictState = cmp.ok ? "PASS" : "FAIL";
      if (verdict !== "PASS") anyFail = true;

      const tsState: VerdictState =
        args.engineA === "ts" && args.engineB === "ts"
          ? statusA === "PASS" && statusB === "PASS"
            ? "PASS"
            : "FAIL"
          : args.engineA === "ts"
            ? statusA
            : statusB;

      const rustState: VerdictState =
        args.engineA === "rust" && args.engineB === "rust"
          ? statusA === "PASS" && statusB === "PASS"
            ? "PASS"
            : "FAIL"
          : args.engineA === "rust"
            ? statusA
            : args.engineB === "rust"
              ? statusB
              : "NOT_RUN";

      const evidence = cmp.ok
        ? `dispatches=${JSON.stringify(traceA.upstream.dispatchesByTarget)} turns=${traceA.turns.length}`
        : cmp.mismatches.slice(0, 4).join(" | ");

      rows.push({
        run: args.runId,
        scope: "M1-v1",
        id,
        ts_sha: headSha,
        candidate_sha: headSha,
        os,
        toolchain,
        fixture_hash: fixtureHash,
        harness_hash: harnessHash,
        ts: tsState,
        rust: rustState,
        diff: diffState,
        verdict,
        command: args.rawCommand,
        evidence,
      });
    }

    if (args.outJsonl) writeJsonlRows(args.outJsonl, rows);
    printSummaryTable(args, rows);
    return { exitCode: anyFail ? 1 : 0, rows };
  } finally {
    await upstream.stop();
  }
}

if (import.meta.main) {
  try {
    const cliArgs = parseCliArgs(process.argv.slice(2));
    const { exitCode } = await runM1(cliArgs);
    process.exit(exitCode);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
