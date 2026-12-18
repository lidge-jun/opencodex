import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { compareTraces, validateScenarioInvariants } from "./comparator";
import {
  executeScenario,
  REPO_ROOT,
  startEngine,
  startUpstream,
  validateLoopbackUpstreamUrl,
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
const DEFAULT_UPSTREAM_FIXTURE_FILES = [
  "native/ocx-e2e/upstream/types.ts",
  "native/ocx-e2e/upstream/scenarios.ts",
  "native/ocx-e2e/upstream/server.ts",
] as const;
const HARNESS_FILES = [
  "native/ocx-e2e/verifier/types.ts",
  "native/ocx-e2e/verifier/sse-spec-parser.ts",
  "native/ocx-e2e/verifier/comparator.ts",
  "native/ocx-e2e/verifier/negative-controls.ts",
  "native/ocx-e2e/verifier/engine-runner.ts",
  "native/ocx-e2e/verifier/run-m1.ts",
] as const;
const KNOWN_CLI_FLAGS = new Set([
  "--engine-a",
  "--engine-b",
  "--rust-bin",
  "--upstream-script",
  "--upstream-cmd",
  "--upstream-url",
  "--out-jsonl",
  "--cases",
  "--run-id",
  "--help",
  "-h",
]);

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

function quoteShellArg(arg: string): string {
  if (arg.length > 0 && /^[A-Za-z0-9_./:=,@+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function requireOperand(argv: string[], flagIdx: number, flag: string): string {
  if (flagIdx + 1 >= argv.length) {
    throw new Error(`${flag} requires a value`);
  }
  const value = argv[flagIdx + 1]!;
  if (value.trim().length === 0) {
    throw new Error(`${flag} requires a non-empty value`);
  }
  if (KNOWN_CLI_FLAGS.has(value)) {
    throw new Error(`${flag} requires a value, got flag ${JSON.stringify(value)}`);
  }
  return value;
}

function parseEngineKind(value: string | undefined, flag: string): EngineKind {
  if (value === "ts" || value === "rust") return value;
  throw new Error(`Invalid ${flag}: expected "ts" or "rust", got ${JSON.stringify(value)}`);
}

function parseCases(raw: string): ScenarioId[] {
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
    if (arg === "--engine-a") {
      engineA = parseEngineKind(requireOperand(argv, i, "--engine-a"), "--engine-a");
      i++;
    } else if (arg === "--engine-b") {
      engineB = parseEngineKind(requireOperand(argv, i, "--engine-b"), "--engine-b");
      i++;
    } else if (arg === "--rust-bin") {
      rustBin = requireOperand(argv, i, "--rust-bin");
      i++;
    } else if (arg === "--upstream-script") {
      upstreamScript = requireOperand(argv, i, "--upstream-script");
      i++;
    } else if (arg === "--upstream-cmd") {
      upstreamCmd = requireOperand(argv, i, "--upstream-cmd");
      i++;
    } else if (arg === "--upstream-url") {
      upstreamUrl = validateLoopbackUpstreamUrl(requireOperand(argv, i, "--upstream-url"));
      i++;
    } else if (arg === "--out-jsonl") {
      outJsonl = requireOperand(argv, i, "--out-jsonl");
      i++;
    } else if (arg === "--cases") {
      casesRaw = requireOperand(argv, i, "--cases");
      i++;
    } else if (arg === "--run-id") {
      runId = requireOperand(argv, i, "--run-id");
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

  const upstreamCount = Number(Boolean(upstreamScript)) + Number(Boolean(upstreamCmd)) + Number(Boolean(upstreamUrl));
  if (upstreamCount > 1) {
    throw new Error(
      "Conflicting upstream options: specify at most one of --upstream-script, --upstream-cmd, or --upstream-url",
    );
  }

  return {
    engineA,
    engineB,
    rustBin,
    upstreamScript,
    upstreamCmd,
    upstreamUrl,
    outJsonl,
    cases: casesRaw !== undefined ? parseCases(casesRaw) : [...M1_SCENARIOS],
    runId,
    rawCommand: ["bun", "native/ocx-e2e/verifier/run-m1.ts", ...argv.map(quoteShellArg)].join(" "),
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

type ResolvedUpstreamSource =
  | { kind: "url"; url: string }
  | { kind: "cmd"; cmd: string }
  | { kind: "script"; script: string; isDefaultFixture: boolean };

export function resolveUpstreamSource(args: Pick<CliArgs, "upstreamUrl" | "upstreamCmd" | "upstreamScript">): ResolvedUpstreamSource {
  const specified = Number(Boolean(args.upstreamUrl)) + Number(Boolean(args.upstreamCmd)) + Number(Boolean(args.upstreamScript));
  if (specified > 1) {
    throw new Error(
      "Conflicting upstream options: specify at most one of --upstream-script, --upstream-cmd, or --upstream-url",
    );
  }
  if (args.upstreamUrl) {
    return { kind: "url", url: validateLoopbackUpstreamUrl(args.upstreamUrl) };
  }
  if (args.upstreamCmd) {
    return { kind: "cmd", cmd: args.upstreamCmd };
  }
  const script = args.upstreamScript ?? DEFAULT_UPSTREAM_SCRIPT;
  const isDefaultFixture = resolve(REPO_ROOT, script) === resolve(REPO_ROOT, DEFAULT_UPSTREAM_SCRIPT);
  return { kind: "script", script, isDefaultFixture };
}

export function computeFixtureHash(source: ResolvedUpstreamSource): string | null {
  const hash = createHash("sha256");
  if (source.kind === "url") {
    hash.update(`url:${source.url}`);
    return hash.digest("hex").slice(0, 16);
  }
  if (source.kind === "cmd") {
    hash.update(`cmd:${source.cmd}`);
    return hash.digest("hex").slice(0, 16);
  }
  if (source.isDefaultFixture) {
    let foundAny = false;
    for (const rel of DEFAULT_UPSTREAM_FIXTURE_FILES) {
      const abs = resolve(REPO_ROOT, rel);
      hash.update(rel);
      hash.update("\0");
      if (existsSync(abs)) {
        foundAny = true;
        hash.update(readFileSync(abs));
      }
      hash.update("\0");
    }
    return foundAny ? hash.digest("hex").slice(0, 16) : null;
  }
  const abs = resolve(REPO_ROOT, source.script);
  if (existsSync(abs)) {
    hash.update(readFileSync(abs));
    return hash.digest("hex").slice(0, 16);
  }
  hash.update(`missing:${source.script}`);
  return hash.digest("hex").slice(0, 16);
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

export function computeEngineColumns(
  engineA: EngineKind,
  engineB: EngineKind,
  statusA: VerdictState,
  statusB: VerdictState,
): { tsState: VerdictState; rustState: VerdictState } {
  const tsState: VerdictState =
    engineA === "ts" && engineB === "ts"
      ? statusA === "PASS" && statusB === "PASS"
        ? "PASS"
        : "FAIL"
      : engineA === "ts"
        ? statusA
        : engineB === "ts"
          ? statusB
          : "NOT_RUN";

  const rustState: VerdictState =
    engineA === "rust" && engineB === "rust"
      ? statusA === "PASS" && statusB === "PASS"
        ? "PASS"
        : "FAIL"
      : engineA === "rust"
        ? statusA
        : engineB === "rust"
          ? statusB
          : "NOT_RUN";

  return { tsState, rustState };
}

export async function runM1(args: CliArgs): Promise<{ exitCode: number; rows: RunsJsonlRow[] }> {
  const upstreamSource = resolveUpstreamSource(args);
  const headSha = getGitHeadSha();
  const harnessHash = computeHarnessHash();
  const fixtureHash = computeFixtureHash(upstreamSource);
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
  if (upstreamSource.kind === "url") {
    upstreamOpts.upstreamUrl = upstreamSource.url;
  } else if (upstreamSource.kind === "cmd") {
    upstreamOpts.upstreamCmd = upstreamSource.cmd;
  } else {
    const scriptAbs = resolve(REPO_ROOT, upstreamSource.script);
    if (!existsSync(scriptAbs)) {
      throw new Error(
        `Upstream server script not found at ${scriptAbs}; pass --upstream-script, --upstream-cmd, or --upstream-url`,
      );
    }
    upstreamOpts.upstreamScript = upstreamSource.script;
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

      const { tsState, rustState } = computeEngineColumns(args.engineA, args.engineB, statusA, statusB);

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
