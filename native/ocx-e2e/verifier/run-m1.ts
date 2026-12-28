import { ALLOW_RULES } from "../compare/allowlist";
import { localSimulator } from "../sim/server";
import { readRunLedger } from "./ledger";
import { M1_SCENARIOS, scenario as lookup } from "../sim/cases";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import { checkCustomCa, type CustomCaReport } from "../drive/custom-ca";
import { createTemporaryFolder, removeTemporaryFolder } from "../drive/guards";
import { errorText, stopAfter, TeardownError } from "../drive/launch";
import { isInNamespace } from "../drive/loopback";
import { checkEgress, requireNamespace } from "../drive/network";
import type { TeardownReport } from "../drive/protocol";
import { checkKnownDifferences, describeKnown } from "../compare/known-differences";
import { compareTraces, validateScenarioInvariants } from "./comparator";
import { parseKnownDifferences, writeKnownDifferences } from "./known-registry";
import { crossesMidnight } from "./wave2-dashboard";
import {
  executeScenario,
  checkRequests,
  checkStartup,
  inspectUpstream,
  resetUpstream,
  REPO_ROOT,
  startEngine,
  startUpstream,
  TS_CONFIG_ADDITIONS,
  validateLoopbackUpstreamUrl,
  type EngineLaunchOptions,
  type UpstreamHandle,
  type UpstreamLaunchOptions,
} from "./engine-runner";
import {
  type EngineKind,
  type RunIsolation,
  type RunsJsonlRow,
  type ScenarioId,
  type ScenarioTrace,
  type VerdictState,
} from "./types";

const { version: packageVersion } = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8")) as { version: string };
const DEFAULT_UPSTREAM_SCRIPT = "native/ocx-e2e/upstream/server.ts";
const UPSTREAM_DIR_REL = "native/ocx-e2e/upstream";
/** The verifier, the code that runs the engines and the code that decides what is compared. */
const HARNESS_DIRS_REL = ["native/ocx-e2e/sim", "native/ocx-e2e/compare", "native/ocx-e2e/drive", "native/ocx-e2e/schema", "native/ocx-e2e/verifier"];
/** What decides the result besides them. */
const RULES_REL = "native/ocx-e2e/rules.json";
// Hash the validated policy from which the comparator compiled its patterns. Reading the
// file again could describe a replacement that never took effect in this process.
const effectiveRules = JSON.stringify({ rules: ALLOW_RULES });
const KNOWN_DIFFERENCES_REL = "native/ocx-e2e/known-differences.json";
const KNOWN_CLI_FLAGS = new Set([
  "--engine-a",
  "--engine-b",
  "--rust-bin",
  "--allow-stale-rust-bin",
  "--allow-open-egress",
  "--upstream-script",
  "--upstream-cmd",
  "--upstream-url",
  "--out-jsonl",
  "--cases",
  "--ledger",
  "--run-id",
  "--update-known-differences",
  "--help",
  "-h",
]);

export interface CliArgs {
  engineA: EngineKind;
  engineB: EngineKind;
  rustBin?: string;
  allowStaleRustBin: boolean;
  /** Run without a network namespace, so the engines can reach the public network. */
  allowOpenEgress: boolean;
  upstreamScript?: string;
  upstreamCmd?: string;
  upstreamUrl?: string;
  ledger?: string;
  outJsonl?: string;
  cases: ScenarioId[];
  runId: string;
  /** Rewrite known-differences.json with what this run finds. */
  updateKnownDifferences: boolean;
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
  let allowStaleRustBin = false;
  let allowOpenEgress = false;
  let upstreamScript: string | undefined;
  let upstreamCmd: string | undefined;
  let upstreamUrl: string | undefined;
  let ledger: string | undefined;
  let outJsonl: string | undefined;
  let casesRaw: string | undefined;
  let updateKnown = false;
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
    } else if (arg === "--allow-stale-rust-bin") {
      allowStaleRustBin = true;
    } else if (arg === "--allow-open-egress") {
      allowOpenEgress = true;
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
    } else if (arg === "--ledger") {
      if (ledger) throw new Error("Only one --ledger file or directory may be supplied");
      ledger = requireOperand(argv, i++, arg);
    } else if (arg === "--cases") {
      casesRaw = requireOperand(argv, i, "--cases");
      i++;
    } else if (arg === "--run-id") {
      runId = requireOperand(argv, i, "--run-id");
      i++;
    } else if (arg === "--update-known-differences") {
      updateKnown = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: bun native/ocx-e2e/verifier/run-m1.ts --engine-a ts --engine-b ts|rust [--rust-bin <path>] [--allow-stale-rust-bin] [--allow-open-egress] [--upstream-script <path>|--upstream-cmd <cmd>|--upstream-url <url>] [--out-jsonl <path>] [--ledger <file-or-directory>] [--cases R01,R02,...] [--run-id <id>] [--update-known-differences]",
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

  if (ledger && (updateKnown || engineA === engineB)) throw new Error("--ledger needs a TS/Rust comparison without registry updates");
  if (updateKnown && (engineA !== "ts" || engineB !== "rust" || casesRaw !== undefined || allowStaleRustBin || upstreamCount > 0)) {
    throw new Error("--update-known-differences needs --engine-a ts --engine-b rust, all scenarios, a current binary and the built-in upstream");
  }

  return {
    engineA,
    engineB,
    rustBin,
    allowStaleRustBin,
    allowOpenEgress,
    upstreamScript,
    upstreamCmd,
    upstreamUrl,
    ledger,
    outJsonl,
    cases: casesRaw !== undefined ? parseCases(casesRaw) : [...M1_SCENARIOS],
    runId,
    updateKnownDifferences: updateKnown,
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

export function getRustcVersion(): string | null {
  try {
    const res = Bun.spawnSync(["rustc", "--version"], { cwd: REPO_ROOT });
    if (res.exitCode === 0) {
      return new TextDecoder().decode(res.stdout).trim() || null;
    }
  } catch {
    /* ignore */
  }
  return null;
}

export function computeFileSha256(absPath: string): string | null {
  if (!existsSync(absPath)) return null;
  return createHash("sha256").update(readFileSync(absPath)).digest("hex");
}

function listTsFilesSorted(dirRel: string, all = false): string[] {
  const rootAbs = resolve(REPO_ROOT, dirRel);
  if (!existsSync(rootAbs)) return [];
  const results: string[] = [];
  const walk = (currentAbs: string) => {
    for (const entry of readdirSync(currentAbs, { withFileTypes: true })) {
      const childAbs = resolve(currentAbs, entry.name);
      if (entry.isDirectory()) {
        walk(childAbs);
      } else if (entry.isFile() && (all || entry.name.endsWith(".ts"))) {
        const rel = relative(REPO_ROOT, childAbs).split("\\").join(posix.sep);
        results.push(rel);
      }
    }
  };
  walk(rootAbs);
  results.sort();
  return results;
}

/** File contents by path, or null for a file that does not exist. */
type FileContents = Map<string, Buffer | null>;

function readFiles(relPaths: string[]): FileContents {
  return new Map(relPaths.map((rel) => {
    const abs = resolve(REPO_ROOT, rel);
    return [rel, existsSync(abs) ? readFileSync(abs) : null];
  }));
}

function hashContents(files: FileContents): string | null {
  if ([...files.values()].every((bytes) => bytes === null)) return null;
  const hash = createHash("sha256");
  for (const [rel, bytes] of files) {
    hash.update(rel);
    hash.update("\0");
    if (bytes !== null) hash.update(bytes);
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

export function listHarnessFiles(): string[] {
  return [...HARNESS_DIRS_REL.flatMap(dir => listTsFilesSorted(dir)), KNOWN_DIFFERENCES_REL, RULES_REL];
}

export function readHarnessFiles(): FileContents {
  const files = readFiles(listHarnessFiles().filter(path => path !== RULES_REL));
  return files.set(RULES_REL, Buffer.from(effectiveRules));
}

export function computeHarnessHash(files: FileContents = readHarnessFiles()): string {
  return hashContents(files) ?? createHash("sha256").digest("hex").slice(0, 16);
}

type ResolvedUpstreamSource =
  | { kind: "url"; url: string }
  | { kind: "cmd"; cmd: string }
  | { kind: "script"; script: string; isUpstreamDirFixture: boolean };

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
  const upstreamDirAbs = resolve(REPO_ROOT, UPSTREAM_DIR_REL);
  const scriptAbs = resolve(REPO_ROOT, script);
  const isUpstreamDirFixture =
    scriptAbs === resolve(REPO_ROOT, DEFAULT_UPSTREAM_SCRIPT) ||
    scriptAbs.startsWith(`${upstreamDirAbs}/`) ||
    scriptAbs.startsWith(`${upstreamDirAbs}\\`);
  return { kind: "script", script, isUpstreamDirFixture };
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
  if (source.isUpstreamDirFixture) {
    return hashContents(readFiles([...listTsFilesSorted(UPSTREAM_DIR_REL), ...listTsFilesSorted("native/ocx-e2e/cases", true)]));
  }
  const abs = resolve(REPO_ROOT, source.script);
  if (existsSync(abs)) {
    hash.update(readFileSync(abs));
    return hash.digest("hex").slice(0, 16);
  }
  hash.update(`missing:${source.script}`);
  return hash.digest("hex").slice(0, 16);
}

const GIT_SHA_40_RE = /^[0-9a-f]{40}$/i;

export function evaluateRustProvenance(opts: {
  buildSha: string | null;
  buildDirty: boolean | null;
  candidateSha: string | null;
  allowStale: boolean;
}): { stale: boolean; reason: string | null } {
  const reasons: string[] = [];
  const validCandidateSha = typeof opts.candidateSha === "string" && GIT_SHA_40_RE.test(opts.candidateSha);
  if (!validCandidateSha) {
    reasons.push(`invalid or missing candidate_sha=${JSON.stringify(opts.candidateSha)} (expected 40-hex git SHA)`);
  }
  if (!opts.buildSha) {
    reasons.push("missing buildSha in /healthz");
  } else if (validCandidateSha && opts.buildSha !== opts.candidateSha) {
    reasons.push(`buildSha=${opts.buildSha} !== candidate_sha=${opts.candidateSha}`);
  }
  if (opts.buildDirty !== false) {
    reasons.push(`buildDirty=${String(opts.buildDirty)} in /healthz (must be boolean false)`);
  }
  if (reasons.length === 0) {
    return { stale: false, reason: null };
  }
  const reason = reasons.join("; ");
  return { stale: !opts.allowStale, reason };
}

function osLabel(): string {
  if (process.platform === "darwin") return "macOS";
  if (process.platform === "win32") return "Windows";
  if (process.platform === "linux") return "Linux";
  return process.platform;
}

/** How the processes of a run ended. */
interface ShutdownLog {
  teardowns: RunIsolation["teardowns"];
  /** Failed shutdowns. The processes have ended by then, so the comparison goes on and the run fails at the end. */
  problems: string[];
}

async function startRecorded<T>(name: RunIsolation["teardowns"][number]["process"], start: () => Promise<T>, log: ShutdownLog): Promise<T> {
  try {
    return await start();
  } catch (err) {
    if (err instanceof TeardownError) log.teardowns.push({ process: name, ...err.report });
    throw err;
  }
}

async function stopRecorded(
  name: RunIsolation["teardowns"][number]["process"],
  stop: () => Promise<TeardownReport | undefined>,
  failure: unknown,
  log: ShutdownLog,
): Promise<void> {
  try {
    const report = await stopAfter(stop, failure);
    if (report) log.teardowns.push({ process: name, ...report });
  } catch (err) {
    if (err instanceof TeardownError) log.teardowns.push({ process: name, ...err.report });
    if (failure !== undefined) throw err;
    log.problems.push(err instanceof Error ? err.message : String(err));
  }
}

/** A midnight crossing may invalidate a comparison window, never a leak or a bad recording.
 * Use the same one-engine checks and secret scan as the normal path before discarding an attempt. */
export function assertRepeatable(trace: ScenarioTrace): void {
  const result = compareTraces(trace, trace);
  if (!result.ok) throw new Error(trace.scenario + ": unsafe to repeat after a failed single-engine check at midnight");
}

async function runEngineSuite(
  engineOptions: Omit<EngineLaunchOptions, "upstreamBaseUrl">,
  upstreamBaseUrl: string,
  cases: ScenarioId[],
  log: ShutdownLog,
  provenanceCheck?: { candidateSha: string | null; allowStale: boolean },
): Promise<{
  traces: Map<ScenarioId, ScenarioTrace>;
  buildSha: string | null;
  buildDirty: boolean | null;
  staleReason: string | null;
}> {
  const traces = new Map<ScenarioId, ScenarioTrace>();
  const sessions = [...cases];
  let buildSha: string | null = null;
  let buildDirty: boolean | null = null;

  for (let scenario = sessions.shift(); scenario; scenario = sessions.shift()) {
    // Startup probes belong to the new engine, never to the preceding trace.
    const simulator = localSimulator(upstreamBaseUrl);
    await resetUpstream(upstreamBaseUrl, scenario);
    const fixture = lookup(scenario);
    const engine = await startRecorded(engineOptions.kind, () => startEngine({
      ...engineOptions,
      upstreamBaseUrl,
      fixture,
    }), log);
    let trace: ScenarioTrace;
    let failure: unknown;
    try {
      if (engineOptions.kind === "rust") {
        buildSha = engine.buildSha;
        buildDirty = engine.buildDirty;
        if (provenanceCheck) {
          const prov = evaluateRustProvenance({
            buildSha: engine.buildSha,
            buildDirty: engine.buildDirty,
            candidateSha: provenanceCheck.candidateSha,
            allowStale: provenanceCheck.allowStale,
          });
          if (prov.stale) {
            return { traces, buildSha, buildDirty, staleReason: prov.reason ?? "stale rust binary" };
          }
        }
      }
      trace = await executeScenario(engine, upstreamBaseUrl, scenario);
    } catch (err) {
      failure = err;
      throw err;
    } finally {
      await stopRecorded(engineOptions.kind, engine.stop, failure, log);
    }
    // Include requests made during shutdown, even with an external diagnostic upstream.
    const final = simulator ? await simulator.afterStop() : await inspectUpstream(upstreamBaseUrl);
    checkRequests(final);
    if (final.scenario !== scenario || final.receivedRequests !== trace.upstream.receivedRequests ||
      final.dispatches.length !== trace.upstream.dispatches.length) throw new Error("Unexpected dispatch during shutdown");
    const assigned = { enginePort: engine.port, upstreamPort: Number(new URL(upstreamBaseUrl).port), adminToken: engine.adminToken, packageVersion };
    const finished = { ...trace, upstream: final, assigned };
    if (finished.dashboard && crossesMidnight(finished.dashboard)) {
      assertRepeatable(finished);
      console.log(scenario + " of the " + engineOptions.kind + " engine ran across midnight UTC, so it is repeated with a new engine.");
      sessions.unshift(scenario);
      continue;
    }
    traces.set(scenario, finished);
  }

  return { traces, buildSha, buildDirty, staleReason: null };
}

function writeJsonlRows(outPath: string, rows: RunsJsonlRow[], isolation?: RunIsolation): void {
  const abs = resolve(REPO_ROOT, outPath);
  mkdirSync(dirname(abs), { recursive: true });
  const lines = rows.map((r) => JSON.stringify(isolation ? { ...r, isolation } : r)).join("\n") + "\n";
  appendFileSync(abs, lines, "utf8");
}

function printIsolation({ egress, customCa }: RunIsolation): void {
  const network = egress.blocked
    ? `IP connections blocked by a network namespace (${egress.probes.map((probe) => `${probe.target}: ${probe.outcome}`).join(", ")})`
    : `OPEN (${egress.reason ?? "the probes were not refused"})`;
  console.log(`Public network: ${network}`);
  console.log(`Custom certificate authority: ${customCa.available ? `trusted through ${customCa.variable}` : `unavailable (${customCa.reason})`}`);
}

function printTeardowns({ teardowns }: RunIsolation): void {
  for (const { process: name, leftovers } of teardowns) {
    if (leftovers.length === 0) continue;
    const list = leftovers.map((note) => `${note.executable ?? "unknown program"} (pid ${note.pid})`).join(", ");
    console.log(`Left over after the ${name} process ended: ${list}`);
  }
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
  const ledger = readRunLedger(args);
  const upstreamSource = resolveUpstreamSource(args);
  const headSha = getGitHeadSha();
  // The list of known differences is judged by these bytes too, so that the hash names the list that decided the run.
  const harnessFiles = readHarnessFiles();
  let harnessHash = computeHarnessHash(harnessFiles);
  if (ledger) harnessHash = createHash("sha256").update(harnessHash + ledger.evidence.digest).digest("hex").slice(0, 16);
  const fixtureHash = computeFixtureHash(upstreamSource);
  const os = osLabel();
  const toolchain = `bun ${Bun.version}`;
  const rustcVersion = getRustcVersion();
  const resolvedRust = args.rustBin ? resolve(REPO_ROOT, args.rustBin) : null;
  const partialRun = M1_SCENARIOS.some((id) => !args.cases.includes(id));

  const needsRust = args.engineA === "rust" || args.engineB === "rust";
  if (needsRust) {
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
        rustcVersion,
        rustBinSha256: null,
        buildSha: null,
        buildDirty: null,
        allowStaleRustBin: args.allowStaleRustBin,
        partialRun,
        fixture_hash: fixtureHash,
        harness_hash: harnessHash,
        ts: "NOT_RUN",
        rust: "BLOCKED",
        diff: "BLOCKED",
        verdict: "BLOCKED",
        command: args.rawCommand,
        evidence: reason,
      }));
      if (ledger) for (const row of rows) row.ledger = ledger.evidence;
      if (args.outJsonl) writeJsonlRows(args.outJsonl, rows);
      printSummaryTable(args, rows);
      return { exitCode: 2, rows };
    }
  }

  // Copy the Rust binary into a private immutable temp path and hash THAT copy so
  // provenance preflight and all Rust sessions execute the exact binary recorded in rustBinSha256.
  let stagedRustDir: string | null = null;
  let stagedRustBin: string | null = null;
  let rustBinSha256: string | null = null;
  if (needsRust && resolvedRust) {
    stagedRustDir = createTemporaryFolder("ocx-e2e-rust-bin");
    stagedRustBin = join(stagedRustDir, basename(resolvedRust));
    copyFileSync(resolvedRust, stagedRustBin);
    chmodSync(stagedRustBin, 0o755);
    rustBinSha256 = computeFileSha256(stagedRustBin);
  } else if (resolvedRust && existsSync(resolvedRust)) {
    rustBinSha256 = computeFileSha256(resolvedRust);
  }

  try {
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
      if (args.upstreamScript) upstreamOpts.upstreamScript = upstreamSource.script;
    }

    const log: ShutdownLog = { teardowns: [], problems: [] };
    const egress = await checkEgress();
    const customCa = await startRecorded("certificate check", checkCustomCa, log).catch((err: unknown): CustomCaReport => {
      const reason = "The certificate check failed: " + errorText(err);
      log.problems.push(reason);
      return { available: false, variable: "NODE_EXTRA_CA_CERTS", reason };
    });
    const isolation: RunIsolation = { egress, customCa, tsConfigAdditions: TS_CONFIG_ADDITIONS, teardowns: log.teardowns };
    printIsolation(isolation);
    const { allowOpenEgress } = args;

    // The result is worked out after the upstream has stopped too, because an update needs a clean shutdown.
    const compareEngines = async (upstream: UpstreamHandle): Promise<() => { exitCode: number; rows: RunsJsonlRow[] }> => {
      let rustBuildSha: string | null = null;
      let rustBuildDirty: boolean | null = null;

      // Fast E1 provenance preflight when Rust is requested: fail immediately with STALE (exit 3)
      // before burning a full TS run if the binary's /healthz buildSha/buildDirty fails provenance.
      if (needsRust && stagedRustBin) {
        const rustBin = stagedRustBin;
        await resetUpstream(upstream.baseUrl, M1_SCENARIOS[0]!);
        const probeEngine = await startRecorded("rust", () => startEngine({
          kind: "rust",
          upstreamBaseUrl: upstream.baseUrl,
          rustBin,
          allowOpenEgress,
        }), log);
        rustBuildSha = probeEngine.buildSha;
        rustBuildDirty = probeEngine.buildDirty;
        await stopRecorded("rust", probeEngine.stop, undefined, log);
        checkStartup(await inspectUpstream(upstream.baseUrl), lookup(M1_SCENARIOS[0]!), probeEngine.adminToken);
        const prov = evaluateRustProvenance({
          buildSha: rustBuildSha,
          buildDirty: rustBuildDirty,
          candidateSha: headSha,
          allowStale: args.allowStaleRustBin,
        });
        if (prov.stale) {
          const rows: RunsJsonlRow[] = args.cases.map((id) => ({
            run: args.runId,
            scope: "M1-v1",
            id,
            ts_sha: headSha,
            candidate_sha: headSha,
            os,
            toolchain,
            rustcVersion,
            rustBinSha256,
            buildSha: rustBuildSha,
            buildDirty: rustBuildDirty,
            allowStaleRustBin: args.allowStaleRustBin,
            partialRun,
            fixture_hash: fixtureHash,
            harness_hash: harnessHash,
            ts: "NOT_RUN",
            rust: "STALE",
            diff: "STALE",
            verdict: "STALE",
            command: args.rawCommand,
            evidence: `STALE rust binary: ${prov.reason}`,
          }));
          return () => ({ exitCode: 3, rows });
        }
      }

      const suiteA = await runEngineSuite(
        { kind: args.engineA, rustBin: stagedRustBin ?? undefined, allowOpenEgress },
        upstream.baseUrl,
        args.cases,
        log,
        { candidateSha: headSha, allowStale: args.allowStaleRustBin },
      );
      if (suiteA.staleReason) {
        const rows: RunsJsonlRow[] = args.cases.map((id) => ({
          run: args.runId,
          scope: "M1-v1",
          id,
          ts_sha: headSha,
          candidate_sha: headSha,
          os,
          toolchain,
          rustcVersion,
          rustBinSha256,
          buildSha: suiteA.buildSha,
          buildDirty: suiteA.buildDirty,
          allowStaleRustBin: args.allowStaleRustBin,
          partialRun,
          fixture_hash: fixtureHash,
          harness_hash: harnessHash,
          ts: "NOT_RUN",
          rust: "STALE",
          diff: "STALE",
          verdict: "STALE",
          command: args.rawCommand,
          evidence: `STALE rust binary: ${suiteA.staleReason}`,
        }));
        return () => ({ exitCode: 3, rows });
      }
      const suiteB = await runEngineSuite(
        { kind: args.engineB, rustBin: stagedRustBin ?? undefined, allowOpenEgress },
        upstream.baseUrl,
        args.cases,
        log,
        { candidateSha: headSha, allowStale: args.allowStaleRustBin },
      );
      if (suiteB.staleReason) {
        const rows: RunsJsonlRow[] = args.cases.map((id) => ({
          run: args.runId,
          scope: "M1-v1",
          id,
          ts_sha: headSha,
          candidate_sha: headSha,
          os,
          toolchain,
          rustcVersion,
          rustBinSha256,
          buildSha: suiteB.buildSha,
          buildDirty: suiteB.buildDirty,
          allowStaleRustBin: args.allowStaleRustBin,
          partialRun,
          fixture_hash: fixtureHash,
          harness_hash: harnessHash,
          ts: "NOT_RUN",
          rust: "STALE",
          diff: "STALE",
          verdict: "STALE",
          command: args.rawCommand,
          evidence: `STALE rust binary: ${suiteB.staleReason}`,
        }));
        return () => ({ exitCode: 3, rows });
      }

      const tracesA = suiteA.traces;
      const tracesB = suiteB.traces;
      if (args.engineB === "rust") {
        rustBuildSha = suiteB.buildSha ?? rustBuildSha;
        rustBuildDirty = suiteB.buildDirty ?? rustBuildDirty;
      } else if (args.engineA === "rust") {
        rustBuildSha = suiteA.buildSha ?? rustBuildSha;
        rustBuildDirty = suiteA.buildDirty ?? rustBuildDirty;
      }

      const comparisons = new Map(args.cases.map((id) => [id, compareTraces(tracesA.get(id)!, tracesB.get(id)!, ledger?.forCase(id))]));
      return () => {
        if (args.updateKnownDifferences) {
          harnessFiles.set(KNOWN_DIFFERENCES_REL, writeKnownDifferences(resolve(REPO_ROOT, KNOWN_DIFFERENCES_REL), comparisons, log.problems));
          harnessHash = computeHarnessHash(harnessFiles);
        }
        const known = args.engineA === args.engineB ? null : { list: parseKnownDifferences(harnessFiles.get(KNOWN_DIFFERENCES_REL) ?? null), now: new Date() };
        const listedLines = new Set(known?.list.groups.flatMap(group => group.differences));
        const rows: RunsJsonlRow[] = [];
        let anyFail = false;

        for (const id of args.cases) {
          const traceA = tracesA.get(id)!;
          const traceB = tracesB.get(id)!;
          const cmp = comparisons.get(id)!;
          // An accepted wording change can already be in the registry. Still verify that exact line.
          const remaining = cmp.differences.filter(d => d.excusedBy === null || listedLines.has(describeKnown(id, d)));
          const listed = known && !cmp.hasLeak && checkKnownDifferences(id, remaining, known);
          const mismatches = listed ? [...cmp.problems, ...listed.problems] : cmp.mismatches;
          const ok = mismatches.length === 0;
          const errA = validateScenarioInvariants(traceA);
          const errB = validateScenarioInvariants(traceB);

          const statusA: VerdictState = errA.length === 0 ? "PASS" : "FAIL";
          const statusB: VerdictState = errB.length === 0 ? "PASS" : "FAIL";
          const diffState: VerdictState = ok ? "PASS" : "FAIL";
          const verdict: VerdictState = ok ? "PASS" : "FAIL";
          if (verdict !== "PASS") anyFail = true;

          const { tsState, rustState } = computeEngineColumns(args.engineA, args.engineB, statusA, statusB);

          const evidence = ok
            ? `dispatches=${JSON.stringify(traceA.upstream.dispatchesByTarget)} turns=${traceA.turns.length}${listed ? ` known-differences=${listed.known}` : ""}`
            : mismatches.slice(0, 4).join(" | ");

          rows.push({
            run: args.runId,
            scope: "M1-v1",
            id,
            ts_sha: headSha,
            candidate_sha: headSha,
            os,
            toolchain,
            rustcVersion,
            rustBinSha256,
            buildSha: rustBuildSha,
            buildDirty: rustBuildDirty,
            allowStaleRustBin: args.allowStaleRustBin,
            partialRun,
            fixture_hash: fixtureHash,
            harness_hash: harnessHash,
            ts: tsState,
            rust: rustState,
            diff: diffState,
            verdict,
            ...(listed ? { knownDifferences: listed.known } : {}),
            command: args.rawCommand,
            evidence,
          });
        }

        return { exitCode: anyFail ? 1 : 0, rows };
      };
    };

    // Called only after everything has stopped, so a failed shutdown cannot follow a passing result.
    const finish = (exitCode: number, compared: RunsJsonlRow[]): { exitCode: number; rows: RunsJsonlRow[] } => {
      if (ledger) for (const row of compared) row.ledger = ledger.evidence;
      const failed = log.problems.length > 0;
      const rows = !failed ? compared : compared.map((row): RunsJsonlRow => ({
        ...row,
        verdict: row.verdict === "PASS" ? "FAIL" : row.verdict,
        evidence: [row.evidence, ...log.problems].join(" | "),
      }));
      // Printed first, so that a results file that cannot be written does not hide the result.
      printSummaryTable(args, rows);
      printTeardowns(isolation);
      if (args.outJsonl) writeJsonlRows(args.outJsonl, rows, isolation);
      return { exitCode: failed && exitCode === 0 ? 1 : exitCode, rows };
    };
    let result: { exitCode: number; rows: RunsJsonlRow[] };
    try {
      const upstream = await startRecorded("upstream", () => startUpstream({ ...upstreamOpts, allowOpenEgress }), log);
      let failure: unknown;
      let judgeRun: () => { exitCode: number; rows: RunsJsonlRow[] };
      try {
        judgeRun = await compareEngines(upstream);
      } catch (err) {
        failure = err;
        throw err;
      } finally {
        await stopRecorded("upstream", upstream.stop, failure, log);
      }
      result = judgeRun();
    } catch (err) {
      // The run broke off, or the list of known differences cannot be used.
      const message = err instanceof Error ? err.message : String(err);
      console.error(message);
      const rows = args.cases.map((id): RunsJsonlRow => ({
        run: args.runId,
        scope: "M1-v1",
        id,
        ts_sha: headSha,
        candidate_sha: headSha,
        os,
        toolchain,
        rustcVersion,
        rustBinSha256,
        buildSha: null,
        buildDirty: null,
        allowStaleRustBin: args.allowStaleRustBin,
        partialRun,
        fixture_hash: fixtureHash,
        harness_hash: harnessHash,
        ts: "NOT_RUN",
        rust: "NOT_RUN",
        diff: "NOT_RUN",
        verdict: "FAIL",
        command: args.rawCommand,
        evidence: message,
      }));
      result = { exitCode: 1, rows };
    }
    return finish(result.exitCode, result.rows);
  } finally {
    if (stagedRustDir) {
      removeTemporaryFolder(stagedRustDir);
    }
  }
}

if (import.meta.main) {
  try {
    const cliArgs = parseCliArgs(process.argv.slice(2));
    if (!cliArgs.allowOpenEgress) {
      if (cliArgs.upstreamUrl && !isInNamespace()) {
        throw new Error("--upstream-url names a server outside the run's network namespace. Let the run start the upstream, or pass --allow-open-egress");
      }
      await requireNamespace(import.meta.path, process.argv.slice(2));
    }
    const { exitCode } = await runM1(cliArgs);
    process.exit(exitCode);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
