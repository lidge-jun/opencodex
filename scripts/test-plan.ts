import { readFileSync, writeFileSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { basename, join } from "node:path";
import { DURATIONS_TABLE, parseTable, WINDOWS_DURATIONS_TABLE } from "./ci/test-durations";
import { withoutGitRepositoryEnv } from "./git-repository-env";

export function hasCliFlag(requested: string[], name: string): boolean {
  const delimiterIndex = requested.indexOf("--");
  const wrapperArgs = delimiterIndex === -1 ? requested : requested.slice(0, delimiterIndex);
  return wrapperArgs.some(arg => arg === name || arg.startsWith(`${name}=`));
}

/**
 * Locally use half the logical CPUs, bounded to 12 and to one worker per 4 GiB of memory above the historical four-worker floor.
 * CI keeps the historical four-worker default.
 */
export function defaultTestParallelism(logicalCpus: number = availableParallelism(), memoryBytes: number = totalmem(), ci: boolean = process.env.CI === "true"): number {
  if (ci) return 4;
  return Math.max(1, Math.min(12, Math.max(4, Math.floor(logicalCpus / 2)), Math.max(4, Math.floor(memoryBytes / (4 * 1024 ** 3)))));
}
export const DEFAULT_TEST_PARALLELISM = defaultTestParallelism();
// Bun's own per-test default is 5 s. Every CI lane passes 60 s, so a local run under load
// reports the same verdicts as CI instead of failing slow-but-correct tests early.
const DEFAULT_TEST_TIMEOUT_MS = 60_000;

// Bun 1.4.0 builds `bun test` options from its test, runtime, transpiler, and base tables.
// Only required values consume the next argument. Optional values such as `--parallel=2`
// must stay attached so a bare option cannot hide the positional filter that follows it.
const BUN_TEST_OPTIONS_REQUIRING_VALUES = new Set([
  // Test options.
  "--timeout",
  "--rerun-each",
  "--retry",
  "--seed",
  "--coverage-reporter",
  "--coverage-dir",
  "-t",
  "--test-name-pattern",
  "--grep",
  "--reporter",
  "--reporter-outfile",
  "--max-concurrency",
  "--path-ignore-patterns",
  "--parallel-delay",
  "--shard",
  "--timings",
  // Runtime options accepted by `bun test`.
  "--watch-kill-signal",
  "-r",
  "--preload",
  "--require",
  "--import",
  "--cpu-prof-name",
  "--cpu-prof-dir",
  "--cpu-prof-interval",
  "--heap-prof-name",
  "--heap-prof-dir",
  "--heap-prof-interval",
  "--install",
  "-e",
  "--eval",
  "-p",
  "--print",
  "--port",
  "--origin",
  "--conditions",
  "--fetch-preconnect",
  "--max-http-header-size",
  "--dns-result-order",
  "--redirect-warnings",
  "--disable-warning",
  "--title",
  "--unhandled-rejections",
  "--console-depth",
  "--user-agent",
  "--cron-title",
  "--cron-period",
  "--trace-event-categories",
  "--trace-event-file-pattern",
  "--stack-trace-limit",
  // Transpiler and base options accepted by `bun test`.
  "--main-fields",
  "--extension-order",
  "--tsconfig-override",
  "-d",
  "--define",
  "--drop",
  "--feature",
  "-l",
  "--loader",
  "--jsx-factory",
  "--jsx-fragment",
  "--jsx-import-source",
  "--jsx-runtime",
  "--env-file",
  "--cwd",
  "-c",
  "--config",
]);

export interface ChangedRunPreflight {
  comparisonRef: string;
  comparisonCommit: string;
  changedFiles: string[];
}

const changedComparisonRefs = ["upstream/dev", "origin/dev", "dev"] as const;

/** Choose the highest-priority conventional dev ref without assuming which remote is canonical. */
export function selectChangedComparisonRef(refExists: (ref: string) => boolean): string | null {
  return changedComparisonRefs.find(refExists) ?? null;
}

export function decodeOutput(output: Uint8Array | undefined): string {
  return output ? new TextDecoder().decode(output) : "";
}

function changedComparisonRef(requested: string[]): string | null {
  const delimiterIndex = requested.indexOf("--");
  const wrapperArgs = delimiterIndex === -1 ? requested : requested.slice(0, delimiterIndex);
  const changedArg = wrapperArgs.find(arg => arg === "--changed" || arg.startsWith("--changed="));
  if (!changedArg) return null;
  if (changedArg === "--changed" || changedArg === "--changed=") {
    throw new Error(
      "[test] changed mode requires an explicit comparison ref; use --changed=<ref> so the selection can be validated.",
    );
  }
  return changedArg.slice("--changed=".length);
}

function gitRefExists(
  ref: string,
  cwd: string,
  env: Record<string, string | undefined>,
): boolean {
  const result = Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    cwd,
    env,
    stdout: "ignore",
    stderr: "ignore",
  });
  return result.exitCode === 0;
}

function gitOutput(
  args: string[],
  cwd: string,
  env: Record<string, string | undefined>,
): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    const detail = decodeOutput(result.stderr).trim() || `exit ${result.exitCode ?? "unknown"}`;
    throw new Error(`[test] git ${args[0]} failed while validating changed mode: ${detail}`);
  }
  return decodeOutput(result.stdout);
}

/** Resolve changed mode and inventory the diff against that commit before invoking Bun. */
export function inspectChangedRun(
  requested: string[],
  cwd: string = process.cwd(),
  env: Record<string, string | undefined> = process.env,
): ChangedRunPreflight | null {
  const requestedComparisonRef = changedComparisonRef(requested);
  if (!requestedComparisonRef) return null;
  // `cwd` names the checkout to compare; an inherited GIT_DIR must not substitute another one.
  env = withoutGitRepositoryEnv(env);
  if (requestedComparisonRef.startsWith("-")) {
    throw new Error(
      `[test] --changed comparison ref ${JSON.stringify(requestedComparisonRef)} is invalid.`,
    );
  }

  const comparisonRef = requestedComparisonRef === "dev"
    ? selectChangedComparisonRef(ref => gitRefExists(ref, cwd, env))
    : requestedComparisonRef;
  if (!comparisonRef) {
    throw new Error(
      `[test] --changed=dev could not resolve a comparison ref; none of ${changedComparisonRefs.join(", ")} exists.`,
    );
  }

  if (!gitRefExists(comparisonRef, cwd, env)) {
    throw new Error(
      `[test] --changed comparison ref ${JSON.stringify(comparisonRef)} does not resolve to a commit.`,
    );
  }

  const comparisonCommit = gitOutput(["merge-base", "HEAD", comparisonRef], cwd, env).trim();
  if (!comparisonCommit) {
    throw new Error(
      `[test] --changed comparison ref ${JSON.stringify(comparisonRef)} has no merge base with HEAD.`,
    );
  }

  const diff = gitOutput(["diff", "--name-only", comparisonCommit, "--"], cwd, env);
  const changedFiles = [...new Set(diff.split("\n").filter(Boolean))];
  return { comparisonRef, comparisonCommit, changedFiles };
}

/** Refuse a successful changed-mode run when Bun silently selected no tests for a real diff. */
export function changedSelectionFailure(
  preflight: ChangedRunPreflight,
  output: string,
): string | null {
  if (preflight.changedFiles.length === 0) return null;
  const summary = output
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "")
    .match(/Ran\s+(\d+)\s+tests?\s+across\s+(\d+)\s+files?\b/i);
  if (!summary) {
    return `[test] could not validate --changed=${preflight.comparisonCommit} (${preflight.comparisonRef} merge base): Bun did not emit a recognizable selection summary for a diff containing ${preflight.changedFiles.length} changed file(s).`;
  }
  if (Number(summary[1]) !== 0 || Number(summary[2]) !== 0) return null;
  return `[test] --changed=${preflight.comparisonCommit} (${preflight.comparisonRef} merge base) selected 0 tests across 0 files, but the diff contains ${preflight.changedFiles.length} changed file(s). Bun follows only the parsed module graph; run the relevant focused tests for subprocess, read-as-data, or golden-file dependencies, or run the full suite.`;
}

/**
 * True for a filter-less `bun run test`: no file arguments and no `--changed`.
 * `--timeout` / `--dots` / `--parallel=N` still count as full.
 */
/** True for a filter-less `bun run test`. `--timeout` / `--dots` / `--parallel=N` still count. */
export function isFullSuiteRun(requested: string[]): boolean {
  const delimiterIndex = requested.indexOf("--");
  const wrapperArgs = delimiterIndex === -1 ? requested : requested.slice(0, delimiterIndex);
  const passedThrough = delimiterIndex === -1 ? [] : requested.slice(delimiterIndex + 1);
  if (passedThrough.length > 0) return false;
  if (hasCliFlag(requested, "--changed")) return false;

  for (let index = 0; index < wrapperArgs.length; index++) {
    const arg = wrapperArgs[index];
    if (arg === "-" || !arg.startsWith("-")) return false;
    if (!arg.includes("=") && BUN_TEST_OPTIONS_REQUIRING_VALUES.has(arg)) index++;
  }
  return true;
}

export function resolveBunTestArgs(
  requested: string[],
  comparisonCommit?: string,
): string[] {
  const delimiterIndex = requested.indexOf("--");
  const effectiveRequested = comparisonCommit
    ? requested.map((arg, index) => (
        (delimiterIndex === -1 || index < delimiterIndex)
          && (arg === "--changed" || arg.startsWith("--changed="))
          ? "--changed=" + comparisonCommit
          : arg
      ))
    : requested;
  const args = ["--isolate"];
  if (!hasCliFlag(effectiveRequested, "--parallel")) {
    args.push(`--parallel=${DEFAULT_TEST_PARALLELISM}`);
  }
  if (process.env.CI !== "true" && !hasCliFlag(effectiveRequested, "--timeout")) {
    args.push(`--timeout=${DEFAULT_TEST_TIMEOUT_MS}`);
  }
  args.push(...effectiveRequested);
  if (isFullSuiteRun(effectiveRequested)) args.push("./tests/");
  return args;
}

/**
 * Write the committed CI durations for this platform as a Bun `--timings` file in `directory`.
 * With it, `--parallel` starts the slowest files first and `--shard` balances by time. Files
 * `testFiles` without a row weigh the table's median, as in `scripts/ci/run-bun-test-batches.sh`,
 * instead of starting last. Read and write failures abort the run.
 */
export function writeDefaultTestTimings(
  directory: string,
  platform: string = process.platform,
  testFiles: Iterable<string> = new Bun.Glob("tests/**/*.test.{ts,tsx}").scanSync({ cwd: join(import.meta.dir, "..") }),
): string {
    const recorded = parseTable(readFileSync(platform === "win32" ? WINDOWS_DURATIONS_TABLE : DURATIONS_TABLE, "utf8"));
    const sorted = [...recorded.values()].sort((left, right) => left - right);
    const median = sorted.length > 0 ? sorted[Math.floor((sorted.length - 1) / 2)]! : 1000;
    const files = Object.fromEntries(recorded);
    for (const file of testFiles) files[file.replaceAll("\\", "/")] ??= median;
    const file = join(directory, "bun-test-timings.json");
    writeFileSync(file, JSON.stringify({ version: 1, files }));
    return file;
}

// Paths relative to tests/. Update an entry when its file moves; the lane label, the ignore glob,
// and the timeout table all key on the basename.
export const SERIAL_FULL_SUITE_FILES = [
  "codex-integration/codex-shim.test.ts",
  "providers/cursor/cursor-native-exec-shell.test.ts",
  "codex-integration/issue-452-empty-503.test.ts",
  "adapters/openai/openai-provider-option-e2e.test.ts",
  // Three Linux runs in a row timed out mid-file inside a 12-file batch while
  // every case passed alone (37730984813, 37732846946, 37735238354, all test
  // 1/4 batch 4): the same multi-file process-state class as the entries below.
  "ci-workflows/ci-gui-typecheck-gate.test.ts",
  "ci-workflows/release-helper.test.ts",
  // The full macOS isolate pool stalled in the structure gate's synchronous Git
  // child after earlier files; fresh-process execution retains the same assertions.
  "ci-workflows/structure-ssot.test.ts",
  // Synchronous injection subprocesses can wedge the long-lived macOS isolate
  // parent while reaping a history Worker; contain them in a fresh bounded lane.
  "codex-integration/codex-inject-write-lock.test.ts",
  // Its management API import stalled the long-lived macOS isolate pool before
  // any case ran; the complete file finishes in under a second in a fresh process.
  "routing/subagent-roster-retention.test.ts",
  // Linux run 36610213506 stalled this file after its WebSocket admission case
  // in a multi-file process; all 11 cases completed in the attribution process.
  // Keep its real listener lifecycle in a fresh process on every platform.
  "codex-integration/active-registry-admission.test.ts",
  "update/update-stop-first.test.ts",
  // The 50 MiB relay can exceed its 15s deadline when it shares a worker pool.
  "server/server-live.test.ts",
  // Its delayed-response cases measure a 2.5 s delivery against a deadline. One failed once in a Linux
  // batch with four workers and passed in every run alone, so neighbours must not share its time.
  "server/replay-refusal-parity.test.ts",
  // These exercise the default-home service authority, shared by parallel Bun workers.
  // A fresh process/home prevents another file's authority from becoming this fixture's input.
  "service/service-ownership-state.test.ts",
  "service/service-sqlite-home.test.ts",
  "service/service.test.ts",
  "service/service-claim.test.ts",
  "service/service-wsl-home-ownership.test.ts",
  "service/launchd-repair.test.ts",
  "cli/cli-update-restart-home.test.ts",
  "codex-integration/native-codex-toggle.test.ts",
  "codex-integration/native-grok-toggle.test.ts",
  // Keep these subprocess-heavy Link stop groups in fresh processes. Separate duration
  // rows let the hosted planner spread them across shards under the default batch deadline.
  "clients/client-link-stop.test.ts",
  "clients/client-link-stop-recovery.test.ts",
  "clients/client-link-stop-sibling.test.ts",
  // Real processes that wait 25 to 60 s for locks of an older version. Together they outlast one batch.
  "oauth/credential-protocol-kill.test.ts",
  "oauth/credential-protocol-kill-older.test.ts",
  "oauth/credential-protocol-kill-relogin.test.ts",
  "oauth/credential-protocol-kill-native.test.ts",
  "oauth/credential-protocol-kill-rollback.test.ts",
  // Each compiles native/ocx-child (without, then with the link-ws-test-gate feature) and runs one Cargo
  // test set; a cold build can take a minute, so each runs alone rather than inside a 12-file batch.
  "clients/link-ocx-child-ws-gate.test.ts",
  "clients/link-ocx-child-ws-feature.test.ts",
  // The same cold build, for the conformance target; it is the only Cargo run of ocx-child on Windows (dev run
  // 43483630535 cut it at 90 s while it was still compiling inside a shared batch).
  "clients/link-ocx-child-conformance.test.ts",
  // Compiles and invokes native/ocx-contracts against native/target/.
  "lib/ocx-contracts.test.ts",
] as const;

type SerialLaneBasename = (typeof SERIAL_FULL_SUITE_FILES)[number] extends infer P
  ? P extends `${string}/${infer B}` ? B : P
  : never;
/**
 * The ocx-child conformance case's two Cargo bounds (tests/clients/link-ocx-child-conformance.test.ts): a cold build of
 * the crate, then the conformance run. Its serial lane is derived from them, so a build that uses its whole bound still
 * leaves the run its own. The hosted batch runner also uses this override, keeping a longer platform default.
 */
export const OCX_CHILD_CONFORMANCE_BUILD_MS = 180_000;
export const OCX_CHILD_CONFORMANCE_RUN_MS = 90_000;
const SERIAL_LANE_TIMEOUT_MS: Partial<Record<SerialLaneBasename, number>> = {
  // This file intentionally exercises 33 complete release-script subprocess trees.
  // It is ~90s on an idle machine and measured at ~170s under unrelated host load.
  "release-helper.test.ts": 5 * 60 * 1000,
  // Both Cargo bounds plus 30 s for Bun startup and the file's other cases.
  "link-ocx-child-conformance.test.ts": OCX_CHILD_CONFORMANCE_BUILD_MS + OCX_CHILD_CONFORMANCE_RUN_MS + 30_000,
};

function serialLaneTimeoutMs(file: (typeof SERIAL_FULL_SUITE_FILES)[number]): number | undefined {
  return SERIAL_LANE_TIMEOUT_MS[basename(file) as SerialLaneBasename];
}

/** Hosted manifest rows carry an optional process deadline in seconds. */
export function serialFullSuiteBatchManifest(): string {
  return SERIAL_FULL_SUITE_FILES.map(file => {
    const timeoutMs = serialLaneTimeoutMs(file);
    return timeoutMs === undefined ? file : `${file}\t${Math.ceil(timeoutMs / 1000)}`;
  }).join("\n");
}

export interface BunTestLane {
  label: string;
  args: string[];
  timeoutMs: number;
}

function withoutParallelOverride(requested: string[]): string[] {
  return requested.filter(arg => arg !== "--parallel" && !arg.startsWith("--parallel="));
}

function canUseSerialLanes(requested: string[]): boolean {
  if (!isFullSuiteRun(requested)) return false;
  return !["--changed", "--shard", "--reporter-outfile", "--update-timings"].some(flag => hasCliFlag(requested, flag));
}

/** Build the default full-suite plan: one bounded main lane plus isolated risky files. */
export function resolveBunTestPlan(
  requested: string[], comparisonCommit?: string,
  env: Record<string, string | undefined> = process.env,
): BunTestLane[] {
  const rawTimeout = env.OCX_TEST_MAIN_TIMEOUT_MS;
  const mainTimeout = rawTimeout === undefined ? 900_000 : Number(rawTimeout);
  if (rawTimeout !== undefined && (!/^\d+$/.test(rawTimeout)
    || !Number.isSafeInteger(mainTimeout) || mainTimeout < 60_000 || mainTimeout > 3_600_000)) {
    throw new Error("OCX_TEST_MAIN_TIMEOUT_MS must be an integer between 60000 and 3600000");
  }
  if (!canUseSerialLanes(requested)) {
    return [{ label: "suite", args: resolveBunTestArgs(requested, comparisonCommit), timeoutMs: mainTimeout }];
  }

  const mainArgs = resolveBunTestArgs(requested, comparisonCommit);
  const rootIndex = mainArgs.lastIndexOf("./tests/");
  const ignores = SERIAL_FULL_SUITE_FILES.flatMap(file => ["--path-ignore-patterns", `**/${basename(file)}`]);
  mainArgs.splice(rootIndex === -1 ? mainArgs.length : rootIndex, 0, ...ignores);
  const serialRequested = withoutParallelOverride(requested);
  return [
    { label: "parallel suite", args: mainArgs, timeoutMs: mainTimeout },
    ...SERIAL_FULL_SUITE_FILES.map(file => ({
      label: basename(file),
      args: resolveBunTestArgs(["--parallel=1", ...serialRequested, `./tests/${file}`]),
      timeoutMs: serialLaneTimeoutMs(file) ?? 3 * 60 * 1000,
    })),
  ];
}
