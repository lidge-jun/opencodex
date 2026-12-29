#!/usr/bin/env bun
/**
 * Run the read-only `static` job checks concurrently in bounded worker lanes without short-circuiting.
 *
 * Track A holds the typecheck passes (native `bun check` plus `tsc --noEmit` invocations).
 * Track B holds the repository scanners and linters (`privacy:scan`, `structure:check`,
 * `check:arch`, `check:test-roster`, `check:i18n`, `skill:surface:check`, `check:state-registry`,
 * and optionally `lint:gui`).
 *
 * Every selected check always runs to completion so one failure never hides another, matching the
 * invariant enforced by `tests/ci-workflows/ci-static-job.test.ts`.
 *
 * Usage:
 *   bun scripts/ci/run-static-checks.ts --event <event_name> --ci-scope <true|false> --gui <true|false> [--concurrency <n>]
 */
import { appendFileSync } from "node:fs";
import { availableParallelism } from "node:os";

export type StaticTrack = "typecheck" | "scan";

export interface StaticCheckSpec {
  id: string;
  label: string;
  track: StaticTrack;
  cmd: string[];
}

export interface StaticPlanOptions {
  eventName: string;
  ciScope: boolean;
  guiChanged: boolean;
  baseRef?: string;
}

export interface StaticCheckResult {
  spec: StaticCheckSpec;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
}

export type StaticCommandRunner = (spec: StaticCheckSpec) => Promise<StaticCheckResult>;

export function planStaticChecks(options: StaticPlanOptions): StaticCheckSpec[] {
  const { eventName, ciScope, guiChanged } = options;
  const isPullRequest = eventName === "pull_request";
  const baseRef = (options.baseRef ?? "").trim() || "HEAD^1";
  const runScoped = !isPullRequest || ciScope;
  const checks: StaticCheckSpec[] = [
    { id: "privacy", label: "Privacy scan", track: "scan", cmd: ["bun", "run", "privacy:scan"] },
    { id: "structure", label: "Structure doc-map, ownership, and invariant bindings", track: "scan", cmd: ["bun", "run", "structure:check"] },
    { id: "file-size", label: "File-size ratchet", track: "scan", cmd: ["bun", "scripts/file-size-ratchet.ts"] },
  ];

  const functionBudgetsCmd = isPullRequest
    ? ["bun", "run", "check:function-budgets", "--base", baseRef]
    : ["bun", "run", "check:function-budgets"];

  if (isPullRequest) {
    checks.push(
      { id: "baseline-tamper", label: "Guard baselines and allowlists against tampering", track: "scan", cmd: ["bun", "run", "check:baseline-tamper", "--base", baseRef] },
      { id: "comments", label: "Check comment discipline", track: "scan", cmd: ["bun", "run", "check:comments", "--base", baseRef] },
    );
  }

  if (isPullRequest || runScoped) {
    checks.push(
      { id: "lint-root", label: "Root lint (oxlint)", track: "scan", cmd: ["bun", "run", "check:lint"] },
      { id: "function-budgets", label: "Check function size and branch budgets", track: "scan", cmd: functionBudgetsCmd },
      { id: "ratchets", label: "Check repository bloat ratchets", track: "scan", cmd: ["bun", "run", "check:ratchets"] },
      { id: "source-oracles", label: "Check test source-oracle allowlist", track: "scan", cmd: ["bun", "run", "check:source-oracles"] },
      { id: "test-quality", label: "Check test quality and anti-flake guards", track: "scan", cmd: ["bun", "run", "check:test-quality"] },
      { id: "vague-modules", label: "Check vague modules and wrapper re-exports", track: "scan", cmd: ["bun", "run", "check:vague-modules"] },
      { id: "unused-exports", label: "Check unused exports ratchet", track: "scan", cmd: ["bun", "run", "check:unused-exports"] },
    );
  }

  if (runScoped) {
    // Track A: read-only typecheck passes (heavy compilers first so they overlap with fast scans).
    checks.push(
      { id: "tsc-root", label: "Typecheck (tsc root)", track: "typecheck", cmd: ["bun", "x", "tsc", "--noEmit"] },
      {
        id: "tsc-doctor",
        label: "Typecheck (tsc doctor-service-memory contract)",
        track: "typecheck",
        cmd: ["bun", "x", "tsc", "--noEmit", "-p", "tests/tsconfig.doctor-service-memory-contract.json"],
      },
      { id: "typecheck-bun", label: "Typecheck (bun check)", track: "typecheck", cmd: ["bun", "run", "typecheck"] },
      {
        id: "tsc-docker",
        label: "Typecheck (tsc docker-smoke)",
        track: "typecheck",
        cmd: [
          "bun", "x", "tsc", "--ignoreConfig", "--noEmit", "--strict",
          "--target", "ESNext", "--module", "ESNext", "--moduleResolution", "bundler",
          "--types", "bun-types", "--skipLibCheck", "scripts/ci/docker-smoke.ts",
        ],
      },
    );

    // Track B: scoped repository scanners and invariant checks.
    const rosterCmd = isPullRequest
      ? ["bun", "run", "check:test-roster", "--base", baseRef]
      : ["bun", "run", "check:test-roster"];
    checks.push(
      { id: "i18n", label: "Check i18n", track: "scan", cmd: ["bun", "run", "check:i18n"] },
      { id: "test-roster", label: "No test case disappeared without a recorded reason", track: "scan", cmd: rosterCmd },
      { id: "arch", label: "Every module is reachable from a production entrypoint", track: "scan", cmd: ["bun", "run", "check:arch"] },
      { id: "state-registry", label: "Check state registry", track: "scan", cmd: ["bun", "run", "check:state-registry"] },
      { id: "skill-surface", label: "Check the generated ocx skill surface is current", track: "scan", cmd: ["bun", "run", "skill:surface:check"] },
    );
  }

  if (guiChanged) {
    checks.push({ id: "lint-gui", label: "GUI lint", track: "scan", cmd: ["bun", "run", "lint:gui"] });
  }

  return checks;
}

export async function defaultCommandRunner(spec: StaticCheckSpec): Promise<StaticCheckResult> {
  const started = performance.now();
  const proc = Bun.spawn(spec.cmd, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return {
    spec,
    exitCode,
    durationMs: Math.round(performance.now() - started),
    stdout,
    stderr,
  };
}

/**
 * Execute all planned checks concurrently across Track A (typechecks) and Track B (scanners/linters),
 * never short-circuiting on failure.
 *
 * TypeScript 7 (`tsc`) and `bun check` are natively multi-threaded and saturate 4-vCPU runners when
 * two compilers overlap. Running Track A serially (1 compiler at a time) concurrently with Track B
 * avoids compiler-vs-compiler thrashing while keeping scanners completely overlapped with compilation.
 * Results are returned in the original planned order for deterministic reporting.
 */
export async function runStaticChecks(
  specs: readonly StaticCheckSpec[],
  options: { concurrency?: number; runner?: StaticCommandRunner } = {},
): Promise<StaticCheckResult[]> {
  if (specs.length === 0) return [];
  const runner = options.runner ?? defaultCommandRunner;
  const results = new Array<StaticCheckResult>(specs.length);

  const execute = async (targetIndex: number): Promise<void> => {
    const spec = specs[targetIndex]!;
    try {
      results[targetIndex] = await runner(spec);
    } catch (error) {
      results[targetIndex] = {
        spec,
        exitCode: 1,
        durationMs: 0,
        stdout: "",
        stderr: error instanceof Error ? error.stack ?? error.message : String(error),
      };
    }
  };

  if (options.concurrency === 1) {
    for (let i = 0; i < specs.length; i += 1) await execute(i);
    return results;
  }

  const trackA: number[] = [];
  const trackB: number[] = [];
  for (let i = 0; i < specs.length; i += 1) {
    if (specs[i]!.track === "typecheck") trackA.push(i);
    else trackB.push(i);
  }

  const runQueue = async (indices: number[], workers: number): Promise<void> => {
    if (indices.length === 0) return;
    let cursor = 0;
    const workerCount = Math.max(1, Math.min(workers, indices.length));
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (cursor < indices.length) {
        const idx = indices[cursor++]!;
        await execute(idx);
      }
    }));
  };

  const scanWorkers = options.concurrency !== undefined
    ? Math.max(1, options.concurrency - 1)
    : availableParallelism() >= 4 ? 2 : 1;

  await Promise.all([
    runQueue(trackA, 1),
    runQueue(trackB, scanWorkers),
  ]);
  return results;
}

export function formatStaticSummary(results: readonly StaticCheckResult[], wallMs: number): string {
  const lines = [
    `### Static checks (${results.filter(result => result.exitCode === 0).length}/${results.length} passed in ${(wallMs / 1000).toFixed(1)}s)`,
    "",
    "| Check | Track | Status | Duration |",
    "|---|---|---|---:|",
  ];
  for (const result of results) {
    const status = result.exitCode === 0 ? "pass" : `FAIL (exit ${result.exitCode})`;
    lines.push(`| ${result.spec.label} | ${result.spec.track} | ${status} | ${(result.durationMs / 1000).toFixed(2)}s |`);
  }
  return `${lines.join("\n")}\n`;
}

function parseBooleanArg(name: string, value: string | undefined): boolean {
  if (value === "true") return true;
  if (value === "false") return false;
  console.error(`::error::${name} must be 'true' or 'false', got: ${JSON.stringify(value)}`);
  process.exit(64);
}

function parseCliArgs(argv: readonly string[]): {
  eventName: string;
  ciScope: boolean;
  guiChanged: boolean;
  baseRef?: string;
  concurrency?: number;
} {
  let eventName = process.env.EVENT_NAME ?? "pull_request";
  let ciScopeRaw = process.env.CI_SCOPE ?? "true";
  let guiRaw = process.env.GUI_CHANGED ?? "false";
  let baseRef = process.env.BASE_REF;
  let concurrencyRaw = process.env.STATIC_CONCURRENCY;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const take = (flag: string): string => {
      if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
      const next = argv[++i];
      if (next === undefined) {
        console.error(`::error::missing value for ${flag}`);
        process.exit(64);
      }
      return next;
    };
    if (arg === "--event" || arg.startsWith("--event=")) eventName = take("--event");
    else if (arg === "--ci-scope" || arg.startsWith("--ci-scope=")) ciScopeRaw = take("--ci-scope");
    else if (arg === "--gui" || arg.startsWith("--gui=")) guiRaw = take("--gui");
    else if (arg === "--base" || arg.startsWith("--base=")) baseRef = take("--base");
    else if (arg === "--concurrency" || arg.startsWith("--concurrency=")) concurrencyRaw = take("--concurrency");
    else {
      console.error(`::error::unknown argument: ${arg}`);
      process.exit(64);
    }
  }

  let concurrency: number | undefined;
  if (concurrencyRaw !== undefined && concurrencyRaw !== "") {
    if (!/^[1-9][0-9]*$/.test(concurrencyRaw)) {
      console.error(`::error::concurrency must be a positive integer, got: ${concurrencyRaw}`);
      process.exit(64);
    }
    concurrency = Number(concurrencyRaw);
  }

  return {
    eventName,
    ciScope: parseBooleanArg("ci-scope", ciScopeRaw),
    guiChanged: parseBooleanArg("gui", guiRaw),
    baseRef: baseRef?.trim() || undefined,
    concurrency,
  };
}

if (import.meta.main) {
  const opts = parseCliArgs(process.argv.slice(2));
  const specs = planStaticChecks(opts);
  const started = performance.now();
  const results = await runStaticChecks(specs, { concurrency: opts.concurrency });
  const wallMs = Math.round(performance.now() - started);
  const inActions = process.env.GITHUB_ACTIONS === "true";

  const failures: StaticCheckResult[] = [];
  for (const result of results) {
    const status = result.exitCode === 0 ? "PASS" : `FAIL (exit ${result.exitCode})`;
    const header = `[${status}] ${result.spec.label} (${(result.durationMs / 1000).toFixed(2)}s)`;
    if (inActions) console.log(`::group::${header}`);
    else console.log(header);
    if (result.stdout.trim()) process.stdout.write(result.stdout.endsWith("\n") ? result.stdout : `${result.stdout}\n`);
    if (result.stderr.trim()) process.stderr.write(result.stderr.endsWith("\n") ? result.stderr : `${result.stderr}\n`);
    if (inActions) console.log("::endgroup::");
    if (result.exitCode !== 0) {
      failures.push(result);
      console.error(`::error::Static check failed (${result.spec.id}, exit ${result.exitCode}): ${result.spec.cmd.join(" ")}`);
    }
  }

  const summary = formatStaticSummary(results, wallMs);
  console.log(`\n${summary}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  }

  if (failures.length > 0) {
    process.exit(failures[0]!.exitCode || 1);
  }
}
