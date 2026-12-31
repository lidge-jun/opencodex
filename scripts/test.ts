import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { SUPERVISOR_MARKER_ENVS } from "../src/lib/supervisor-markers";
import { gitRepositoryEnvNames } from "./git-repository-env";
import { getTestRunnerBun } from "./lib/test-runner-bun";
import {
  acquireTestRunLock, resolveWrappedTestRunLockPath, TEST_RUN_ID_ENV, TEST_RUN_LOCK_PATH_ENV,
  TEST_RUN_LOCK_TOKEN_ENV,
} from "./test-run-lock";
import { createContainedTestTemp, recoverStaleTestTempArtifactsOnce, removeTestTempTree, writeTestTempOwner } from "./test-temp";
import { listQuarantinedTestTemps } from "./test-temp-lock";
import {
  hasCliFlag, DEFAULT_TEST_PARALLELISM, decodeOutput, inspectChangedRun, changedSelectionFailure,
  isFullSuiteRun, writeDefaultTestTimings, type BunTestLane, resolveBunTestPlan,
} from "./test-plan";

export {
  defaultTestParallelism, type ChangedRunPreflight, selectChangedComparisonRef, inspectChangedRun,
  changedSelectionFailure, resolveBunTestArgs, writeDefaultTestTimings, SERIAL_FULL_SUITE_FILES,
  OCX_CHILD_CONFORMANCE_BUILD_MS, OCX_CHILD_CONFORMANCE_RUN_MS, serialFullSuiteBatchManifest,
  type BunTestLane, resolveBunTestPlan,
} from "./test-plan";

export interface IsolatedTestEnvironment {
  root: string;
  env: Record<string, string | undefined>;
  cleanup(): void;
}

/**
 * Live credentials, service identity, and settings from the developer's own OpenCodex install that
 * the sandbox must not inherit. A
 * Windows install stores its data-plane token as a user environment variable, so every shell on
 * that machine carries it; a test that then builds a service definition or starts a proxy reads
 * the live token instead of its fixture and fails only on a developer machine.
 */
export const LIVE_INSTALL_ENV = [
  "OPENCODEX_API_AUTH_TOKEN",
  "OPENCODEX_ADMIN_AUTH_TOKEN",
  "OCX_API_TOKEN_FILE",
  "OCX_MANAGED_RELEASE",
  "OCX_SERVICE",
  ...SUPERVISOR_MARKER_ENVS,
] as const;

export function liveInstallEnvNames(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env).filter(name => {
    const match = process.platform === "win32" ? name.toUpperCase() : name;
    return LIVE_INSTALL_ENV.some(liveName => liveName === match);
  });
}

export function createIsolatedTestEnvironment(
  baseEnv: Record<string, string | undefined> = process.env,
): IsolatedTestEnvironment {
  const hostTemp = tmpdir();
  const recovery = recoverStaleTestTempArtifactsOnce({ tempRoot: hostTemp });
  if (recovery && (recovery.removed > 0 || recovery.errors > 0 || recovery.truncated)) {
    console.warn(
      `[test] stale TEMP recovery removed ${recovery.removed} OpenCodex test root(s)`
      + (recovery.errors > 0 ? `; ${recovery.errors} could not be reclaimed` : "")
      + (recovery.truncated ? "; the bounded scan will continue on a later run" : "")
      + ".",
    );
  }
  const root = mkdtempSync(join(hostTemp, "opencodex-test-"));
  const opencodexHome = join(root, ".opencodex");
  const codexHome = join(root, ".codex");
  const containedTemp = createContainedTestTemp(root);
  const transpilerCache = baseEnv.BUN_RUNTIME_TRANSPILER_CACHE_PATH ?? join(root, "bun-transpiler-cache");
  if (baseEnv.BUN_RUNTIME_TRANSPILER_CACHE_PATH === undefined) mkdirSync(transpilerCache, { mode: 0o700 });
  mkdirSync(opencodexHome, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  if (process.platform === "win32") {
    // A Windows sandbox has to look like a real profile, because the known-folder APIs
    // resolve relative to USERPROFILE and .NET returns an EMPTY STRING — not an error —
    // when the folder it computes does not exist. `resolveWindowsRuntimeRoot` asks
    // PowerShell for `GetFolderPath(LocalApplicationData)`, so without these directories
    // every Codex coordinator lookup refuses with "Windows effective-account lookup
    // returned an empty value" and each refusal surfaces as an unrelated assertion in
    // whichever suite happened to touch a Codex home.
    mkdirSync(join(root, "AppData", "Local"), { recursive: true });
    mkdirSync(join(root, "AppData", "Roaming"), { recursive: true });
  }
  writeTestTempOwner(root, baseEnv[TEST_RUN_ID_ENV]);
  const inherited = { ...baseEnv };
  for (const name of liveInstallEnvNames(inherited)) delete inherited[name];
  // A GIT_DIR/GIT_WORK_TREE inherited from a hook or wrapper re-points every git command the suite
  // spawns, and fixture helpers then init, configure and commit into that repository. Starting the
  // children without them also covers Bun.spawn calls that pass no env (scripts/git-repository-env.ts).
  for (const name of gitRepositoryEnvNames(inherited)) delete inherited[name];

  return {
    root,
    env: {
      ...inherited,
      // Captured BEFORE HOME is overwritten: once the child starts with a rewritten
      // HOME, `homedir()` returns the sandbox, so this hand-off is the only way the
      // real-home write guard can still know which path to protect.
      // (devlog 260730_codex_rs_upstream_v2_live_handoff/070.)
      OCX_REAL_HOME: baseEnv.OCX_REAL_HOME ?? homedir(),
      // Same hand-off for the guard's Claude entry: the child gets a sandboxed
      // CLAUDE_CONFIG_DIR below, so the developer's own value only survives here.
      OCX_REAL_CLAUDE_CONFIG_DIR: baseEnv.OCX_REAL_CLAUDE_CONFIG_DIR
        ?? (baseEnv.CLAUDE_CONFIG_DIR?.trim() || join(baseEnv.OCX_REAL_HOME ?? homedir(), ".claude")),
      // Pin git's global config to the developer's real one before HOME moves.
      //
      // git resolves ~/.gitconfig from HOME, so a sandboxed HOME makes it invisible.
      // That silently drops `safe.directory`, and on a checkout whose directory owner
      // differs from the running account -- ordinary on Windows when a tool or
      // installer created the tree -- every `git` call a test makes then fails with
      // "detected dubious ownership". The test reads that as "this is not a git
      // repository" and asserts against a fallback, which looks like a product bug in
      // whichever adapter collected the metadata. Naming the file keeps the sandbox
      // (git still writes nothing here) while leaving git's own trust decisions intact.
      GIT_CONFIG_GLOBAL: baseEnv.GIT_CONFIG_GLOBAL ?? join(homedir(), ".gitconfig"),
      // Cached JavaScript is executable input. Keep the default beneath the exclusively created
      // private root; nested sandboxes and fixture children retain this path even when HOME moves.
      // Independent runs start cold. A protected explicit cache can share across runs; "" and "0"
      // still disable caching. Never adopt, repair or reclaim the old shared host-TEMP cache.
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: transpilerCache,
      HOME: root,
      USERPROFILE: root,
      OPENCODEX_HOME: opencodexHome,
      // Run baseline ACL contracts with their shipped sequence; opt-in tests set this explicitly.
      OPENCODEX_ACL_BATCH_RESTRICTIONS: "0",
      // Pin per process for both the preload and children that inherit this environment.
      OCX_OWNER_REGISTRY_DIR: join(opencodexHome, "ocx-homes"),
      CODEX_HOME: codexHome,
      // Client homes that otherwise default to os.homedir(). Bun keeps the home it read at
      // startup, so a preload that only rewrites HOME leaves these at the developer's real
      // directories, and Claude agent sync prunes generated files there (#6775). Pin them in
      // the sandbox; never inherit a live override.
      CLAUDE_CONFIG_DIR: join(root, ".claude"),
      GROK_HOME: join(root, ".grok"),
      TEMP: containedTemp,
      TMP: containedTemp,
      TMPDIR: containedTemp,
    },
    cleanup() {
      removeTestTempTree(root);
    },
  };
}

function waitWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), timeoutMs);
    promise.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      error => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** Read continuously so a timeout can still report output received before EOF. */
export function captureTestOutput(
  stdout: ReadableStream<Uint8Array>,
  stderr: ReadableStream<Uint8Array>,
) {
  const collect = (stream: ReadableStream<Uint8Array>) => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let reading = true;
    let complete = false;
    const done = (async () => {
      try {
        while (reading) {
          const chunk = await reader.read();
          if (!reading) break;
          if (chunk.done) {
            complete = true;
            break;
          }
          text += decoder.decode(chunk.value, { stream: true });
        }
      } catch {
        // Retain the prefix without turning a pipe error into an unhandled rejection.
      } finally {
        if (reading) text += decoder.decode();
        reading = false;
        reader.releaseLock();
      }
    })();
    return {
      done,
      snapshot: () => ({ text, complete }),
      cancel() {
        if (!reading) return;
        reading = false;
        text += decoder.decode();
        // A descendant may own a pipe, or a stream's cancellation may never settle.
        // Cancellation is best effort; neither it nor EOF may extend the drain bound.
        void reader.cancel().catch(() => {});
      },
    };
  };
  const out = collect(stdout);
  const err = collect(stderr);
  return {
    async finish(timeoutMs: number) {
      const drained = await waitWithTimeout(Promise.all([out.done, err.done]), timeoutMs);
      if (drained === null) {
        out.cancel();
        err.cancel();
      }
      const stdout = out.snapshot();
      const stderr = err.snapshot();
      return {
        stdout: stdout.text,
        stderr: stderr.text,
        complete: drained !== null && stdout.complete && stderr.complete,
      };
    },
  };
}

/**
 * Remove a sandbox root after its lane exits.
 *
 * A contained subtree that was only renamed aside (`.trash-*`) is still inside this root.
 * If that rename-aside is still locked when the root itself cannot be removed, the lane
 * fails: swallowing it would hide a hold that outlasted the whole batch. A root that cannot
 * be removed and has no quarantine left keeps the previous deferral, because a later run's
 * stale-temp recovery is what retries that case.
 */
/** A green lane does not stay green when a quarantined tree is still locked at the end of the run. */
export function exitCodeAfterTempSweep(
  exitCode: number,
  sweep: "removed" | "deferred" | "quarantine-remains",
): number {
  return sweep === "quarantine-remains" && exitCode === 0 ? 1 : exitCode;
}

export function settleIsolatedTestRoot(
  root: string,
  remove: (path: string) => void = removeTestTempTree,
): "removed" | "deferred" | "quarantine-remains" {
  try {
    remove(root);
    return "removed";
  } catch (error) {
    const remaining = listQuarantinedTestTemps(root);
    if (remaining.length === 0) {
      console.error("[test] deferred cleanup of one test root after Windows kept a handle open; a later run will retry it.");
      return "deferred";
    }
    console.error(`[test] quarantined temp still could not be deleted: ${remaining.join(", ")}`);
    console.error(error instanceof Error ? error.message : String(error));
    return "quarantine-remains";
  }
}

export async function runTestLane(
  lane: BunTestLane,
  runId: string,
  inheritedLock: { lockPath: string; ownerToken: string } | undefined,
  capture = false,
  writers = {
    stdout: (value: string) => { process.stdout.write(value); },
    stderr: (value: string) => { process.stderr.write(value); },
  },
  testRunner = getTestRunnerBun(),
): Promise<{ exitCode: number; output: string }> {
  const isolated = createIsolatedTestEnvironment({
    ...process.env,
    [TEST_RUN_ID_ENV]: runId,
    [TEST_RUN_LOCK_PATH_ENV]: inheritedLock?.lockPath,
    [TEST_RUN_LOCK_TOKEN_ENV]: inheritedLock?.ownerToken,
    // Lanes run many files in parallel, so a test that shortened a PRODUCT timing budget
    // (not its own test timeout) needs headroom for process startup on a busy machine.
    // See tests/helpers/ci-watchdog.ts `isolationBudgetMs`.
    OCX_TEST_FULL_SUITE: "1",
  });
  const startedAt = Date.now();
  let interrupted: NodeJS.Signals | null = null;
  const child = Bun.spawn([testRunner, "test", ...lane.args], {
    env: isolated.env,
    stdin: "inherit",
    stdout: capture ? "pipe" : "inherit",
    stderr: capture ? "pipe" : "inherit",
  });
  const captured = capture ? captureTestOutput(child.stdout!, child.stderr!) : undefined;
  const forward = (signal: NodeJS.Signals) => {
    interrupted = signal;
    try { child.kill(signal); } catch { /* child already exited */ }
  };
  const onInterrupt = () => forward("SIGINT");
  const onTerminate = () => forward("SIGTERM");
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onTerminate);

  const exited = child.exited;
  let laneResult: { exitCode: number; output: string } | undefined;
  try {
    let exitCode = await waitWithTimeout(exited, lane.timeoutMs);
    if (exitCode === null) {
      console.error(`[test] ${lane.label} exceeded ${Math.round(lane.timeoutMs / 1000)}s; terminating pid ${child.pid}.`);
      try { child.kill("SIGTERM"); } catch { /* child already exited */ }
      const graceful = await waitWithTimeout(exited, 5_000);
      if (graceful === null) {
        try { child.kill("SIGKILL"); } catch { /* child already exited */ }
        await waitWithTimeout(exited, 2_000);
      }
    }
    // Process exit does not guarantee EOF when a descendant inherited the pipe.
    const result = await captured?.finish(1_000);
    const stdout = result?.stdout ?? "";
    const stderr = result?.stderr ?? "";
    if (stdout) writers.stdout(stdout);
    if (stderr) writers.stderr(stderr);
    const output = stdout + "\n" + stderr;
    if (result && !result.complete) {
      console.error("[test] captured output is incomplete; collected output is shown above.");
      if (exitCode === 0) exitCode = 1;
    }
    if (exitCode === null) {
      laneResult = { exitCode: 124, output };
      return laneResult;
    }
    if (interrupted === "SIGINT") {
      laneResult = { exitCode: 130, output };
      return laneResult;
    }
    if (interrupted === "SIGTERM") {
      laneResult = { exitCode: 143, output };
      return laneResult;
    }
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    console.warn(`[test] ${lane.label} finished in ${seconds}s (exit ${exitCode}).`);
    laneResult = { exitCode, output };
    return laneResult;
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
    if (laneResult) {
      laneResult.exitCode = exitCodeAfterTempSweep(laneResult.exitCode, settleIsolatedTestRoot(isolated.root));
    } else {
      settleIsolatedTestRoot(isolated.root);
    }
  }
}

/**
 * `gui` is not a workspace of the root package and declares React only in `gui/package.json`, so a
 * root `bun install` never creates `gui/node_modules`. Twenty-six files under `tests/` import
 * modules from `gui/src`, which makes those tests fail on a fresh clone or worktree with
 * `Cannot find package 'react'` — reported as an "Unhandled error between tests" that names no
 * test, so the cause is not obvious from the output.
 *
 * `.github/workflows/ci.yml` already installs them explicitly for exactly this reason; the local
 * runner had no equivalent. Install on demand rather than fail, because the tests genuinely
 * require the dependency and `gui/node_modules` is a gitignored build artifact, not source.
 */
export function ensureGuiDependencies(io: {
  cwd?: string;
  exists?: (path: string) => boolean;
  install?: (guiDir: string) => { ok: boolean; detail: string };
  log?: (message: string) => void;
} = {}): { kind: "present" | "installed" | "absent" | "failed"; detail?: string } {
  const cwd = io.cwd ?? process.cwd();
  const exists = io.exists ?? existsSync;
  const log = io.log ?? (message => console.warn(message));
  const guiDir = join(cwd, "gui");
  if (!exists(join(guiDir, "package.json"))) return { kind: "absent" };
  if (exists(join(guiDir, "node_modules", "react", "package.json"))) return { kind: "present" };

  log("[test] gui dependencies are missing or incomplete; installing them so tests importing gui/src can resolve React.");
  const install = io.install ?? ((dir: string) => {
    const result = Bun.spawnSync(["bun", "install", "--frozen-lockfile"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      ok: result.exitCode === 0,
      detail: decodeOutput(result.stderr) || decodeOutput(result.stdout),
    };
  });
  const outcome = install(guiDir);
  if (outcome.ok) return { kind: "installed" };
  return { kind: "failed", detail: outcome.detail };
}

if (import.meta.main) {
  let testRunner: string;
  try { testRunner = getTestRunnerBun(); } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  const requestedTests = process.argv.slice(2);
  const guiDependencies = ensureGuiDependencies();
  if (guiDependencies.kind === "failed") {
    console.error(
      "[test] could not install gui/node_modules, which tests importing gui/src need to resolve React.\n"
      + "       Run it manually: cd gui && bun install --frozen-lockfile\n"
      + (guiDependencies.detail ? `       ${guiDependencies.detail.trim().split("\n").slice(-3).join("\n       ")}` : ""),
    );
    process.exitCode = 1;
  }
  let changedRun: ReturnType<typeof inspectChangedRun> = null;
  if (process.exitCode !== 1) {
    try {
      changedRun = inspectChangedRun(requestedTests);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
  if (process.exitCode !== 1) {
    if (changedRun) {
      console.warn(
        `[test] changed mode comparison ref: ${changedRun.comparisonRef}; merge base: ${changedRun.comparisonCommit}`,
      );
    }
    const runId = randomUUID();
    const lockPath = resolveWrappedTestRunLockPath({ env: process.env });
    const lock = await acquireTestRunLock({
      runId,
      lockPath,
      validatedRuntimePath: lockPath !== undefined,
      onWait: owner => console.warn(
        `[test] another Bun test run${owner ? ` (pid ${owner.pid})` : ""} holds the user lock; waiting. `
        + "Set OCX_TEST_NO_QUEUE=1 only for intentional overlap.",
      ),
      onAcquiredAfterWait: elapsedMs => console.warn(`[test] acquired the user lock after ${Math.round(elapsedMs / 1000)}s.`),
    });
    const startedAt = Date.now();
    let timingsDirectory: string | null = null;
    try {
      // A caller's own --timings wins; otherwise the committed CI durations order the run.
      let laneRequests = requestedTests;
      if (process.env.CI !== "true" && !hasCliFlag(requestedTests, "--timings")) {
        timingsDirectory = mkdtempSync(join(tmpdir(), "opencodex-test-timings-"));
        const timings = writeDefaultTestTimings(timingsDirectory);
        laneRequests = [`--timings=${timings}`, ...requestedTests];
      }
      const inheritedLock = process.platform === "win32" && lockPath && lock.owner
        ? { lockPath, ownerToken: lock.owner.token }
        : undefined;
      let exitCode = 0;
      let captured = "";
      for (const lane of resolveBunTestPlan(laneRequests, changedRun?.comparisonCommit)) {
        const result = await runTestLane(lane, runId, inheritedLock, Boolean(changedRun), undefined, testRunner);
        captured += result.output;
        if (result.exitCode !== 0 && exitCode === 0) exitCode = result.exitCode;
        if ([124, 130, 143].includes(result.exitCode)) break;
      }
      if (exitCode === 0 && changedRun) {
        const selectionFailure = changedSelectionFailure(changedRun, captured);
        if (selectionFailure) {
          console.error(selectionFailure);
          exitCode = 1;
        }
      }
      const elapsedSeconds = Math.round((Date.now() - startedAt) / 1000);
      if (isFullSuiteRun(requestedTests) && elapsedSeconds > 600) {
        console.warn(
          `[test] the suite took ${elapsedSeconds}s; with --parallel=${DEFAULT_TEST_PARALLELISM} it should finish in a few minutes on an idle machine. `
          + "Check for another test runner, a busy CPU, or a test that started polling something real.",
        );
      }
      process.exitCode = exitCode;
    } finally {
      try {
        lock.release();
      } finally {
        if (timingsDirectory) rmSync(timingsDirectory, { recursive: true, force: true });
      }
    }
  }
}
