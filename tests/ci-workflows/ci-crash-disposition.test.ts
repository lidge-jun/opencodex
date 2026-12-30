/**
 * Disposition, asserted by execution.
 *
 * Every earlier contract for this machinery read shell SOURCE TEXT: it checked that a string
 * was present in `run-bun-test-batches.sh` or in a ci.yml `run:` block. That proves nothing
 * about what the script DOES. One of those cases was called "a timeout may still recover" and
 * pinned the mask in place: the runner classified a batch timeout separately, re-ran the batch
 * one file per process, and returned success when the singletons passed. Singleton isolation
 * removes exactly the conditions that produce the failure -- batch concurrency, shared process
 * state, resource pressure -- so the sweep was always going to pass. Linux CI segfaulted twelve
 * to fourteen times per run from 2026-09-08 and reported green (run 35087572377, job
 * 104766021341, batches 11, 15, 18, 19, 22 and 26).
 *
 * So this file runs the real scripts. The classifier is executed against synthesized exit
 * statuses and log fixtures; the batch runner is executed against a fake `bun` and a fake
 * `timeout` that reproduce a crash, a hang and an assertion failure on demand. The assertion
 * in every runner case is the process exit status, which is the only thing GitHub reads.
 *
 * The two halves have different local harness reach on purpose. The classifier is portable shell,
 * so it runs wherever a POSIX shell exists. The batch runner executes in Linux and Windows CI;
 * this fake-toolchain harness runs on Linux/macOS with a synthesized `timeout` and POSIX
 * process statuses. The manual Windows matrix exercises the real Git-for-Windows Bash/coreutils
 * path. That is platform evidence matched to the actual runner rather than a local emulation.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath, repoRoot as resolveRepoRoot } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

const repoRoot = resolveRepoRoot();
const CLASSIFIER = repoPath("scripts", "ci", "bun-crash-signatures.sh");
const RUNNER = repoPath("scripts", "ci", "run-bun-test-batches.sh");
const decode = (value: Uint8Array): string => new TextDecoder().decode(value);

// Sources the real classifier and prints its verdict for one (status, log) triple.
const PROBE = [
  "set -euo pipefail",
  'source "$1"',
  'if is_bun_runtime_crash "$2" "$3"; then echo CRASH; else echo TEST; fi',
].join("\n");

const EPOLL_LOG = [
  "# Unhandled error between tests",
  "-------------------------------",
  "error: EEXIST: file already exists, epoll_ctl",
  "      at new WriteStream (internal:fs/streams:412:11)",
  "-------------------------------",
  "",
].join("\n");
// The same failure without the WriteStream frame: an ordinary EEXIST, not Bun's internal one.
const PARTIAL_EPOLL_LOG = EPOLL_LOG.split("\n")
  .filter(line => !line.includes("new WriteStream"))
  .join("\n");

function classify(status: number, log: string): string {
  const directory = mkdtempSync(join(tmpdir(), "ocx-crash-classifier-"));
  try {
    const logPath = join(directory, "bun.log");
    writeFileSync(logPath, log, "utf8");
    const result = Bun.spawnSync(
      ["bash", "--noprofile", "--norc", "-c", PROBE, "probe", CLASSIFIER, String(status), logPath],
      { cwd: repoRoot, stdout: "pipe", stderr: "pipe" },
    );
    // A probe that failed to source would print nothing and silently answer "TEST".
    expect(`exit:${result.exitCode} stderr:${decode(result.stderr)}`).toBe("exit:0 stderr:");
    return decode(result.stdout).trim();
  } finally {
    removeTreeWithRetry(directory);
  }
}

describe.skipIf(process.platform === "win32")("the shared Bun crash classifier, executed", () => {
  const cases: Array<[string, number, string, "CRASH" | "TEST"]> = [
    ["a fatal signal status is a crash whatever the log says", 139, "", "CRASH"],
    ["SIGABRT likewise", 134, "", "CRASH"],
    [
      "the banner Bun printed in run 35087572377",
      1,
      "panic(main thread): Segmentation fault at address 0x10\noh no: Bun has crashed.\n",
      "CRASH",
    ],
    // #2152 broke one lane by anchoring on the thread-numbered form; both forms are one class.
    ["the thread-numbered panic form", 1, "panic(thread 2852): Illegal instruction\n", "CRASH"],
    ["Windows exit 3 corroborated by the banner", 3, "oh no: Bun has crashed.\n", "CRASH"],
    // The whole reason 3 is not in the status list: it is an ordinary small exit code.
    ["Windows exit 3 with no banner stays a test failure", 3, "(fail) fixture > 1 fail\n", "TEST"],
    ["an ordinary assertion failure", 1, "(fail) fixture > expected true, received false\n", "TEST"],
    ["Bun's internal epoll WriteStream failure", 1, EPOLL_LOG, "CRASH"],
    ["the same EEXIST without the WriteStream frame", 1, PARTIAL_EPOLL_LOG, "TEST"],
    ["the banner in upper case", 1, "OH NO: BUN HAS CRASHED.\n", "CRASH"],
    // With --parallel Bun exits 1 when a worker dies, and an outside signal prints no banner.
    ["a killed parallel worker", 1, "✗ tests/a.test.ts (worker crashed: SIGKILL)\n", "CRASH"],
    ["a parallel worker that ended early", 1, "✗ tests/a.test.ts (worker crashed: exit code 3)\n", "CRASH"],
  ];

  test.each(cases)("%s", (_name, status, log, expected) => {
    expect(classify(status, log)).toBe(expected);
  }, SPAWN_BUDGET_MS);

  // The wording belongs to Bun, so an upgrade that changes it has to fail here. One file alone starts no worker.
  test.each([
    ["dies from a signal", 'process.kill(process.pid, "SIGKILL")', "CRASH"],
    ["ends early", "process.exit(3)", "CRASH"],
    ["reports a failed test", 'throw new Error("ordinary")', "TEST"],
  ] as const)("a real parallel worker that %s", (_name, statement, expected) => {
    const directory = mkdtempSync(join(tmpdir(), "ocx-parallel-worker-"));
    try {
      for (const name of ["one", "two", "three"]) {
        writeFileSync(join(directory, name + ".test.ts"), 'import { test } from "bun:test"; test("passes", () => {});');
      }
      writeFileSync(join(directory, "bad.test.ts"), 'import { test } from "bun:test"; test("bad", () => { ' + statement + "; });");
      const result = Bun.spawnSync([process.execPath, "test", "--isolate", "--parallel=4"], { cwd: directory, stdout: "pipe", stderr: "pipe" });
      const output = decode(result.stdout) + decode(result.stderr);
      expect(result.exitCode, output).toBe(1);
      expect(classify(1, output), output).toBe(expected);
    } finally {
      removeTreeWithRetry(directory);
    }
  }, SPAWN_BUDGET_MS);
});

// Six files at batch size three: two batches, so a failure in the first also shows whether the
// second one still runs.
const FIXTURE_FILES = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"]
  .map(name => `${name}.test.ts`);
const DEDICATED_FILE = "api-usage.test.ts";
const FIRST_BATCH = FIXTURE_FILES.slice(0, 3);
const SECOND_BATCH = FIXTURE_FILES.slice(3);

// GNU timeout, reduced to what the runner uses: flags, a duration, then the command. The runner
// also probes this shape before using it. In "timeout" mode it reports 124 for a multi-file batch
// without ever starting Bun, which is exactly what a wedged batch looks like to the runner.
const FAKE_TIMEOUT = [
  "#!/bin/sh",
  "while [ $# -gt 0 ]; do",
  '  case "$1" in',
  "    --*) shift ;;",
  "    *) break ;;",
  "  esac",
  "done",
  'seconds="$1"',
  "shift",
  'if [ "$1" != true ]; then printf "fixture deadline %s: %s\\n" "$seconds" "$*"; fi',
  "files=0",
  'for arg in "$@"; do',
  '  case "$arg" in *.test.ts) files=$((files + 1)) ;; esac',
  "done",
  'if [ "${FIXTURE_MODE:-green}" = "timeout" ] && [ "$files" -gt 1 ]; then',
  '  echo "fixture: the batch never finished"',
  "  exit 124",
  "fi",
  'exec "$@"',
  "",
].join("\n");

// A BSD-style timeout that rejects GNU options, as on macOS with a non-GNU timeout on PATH. The
// runner must fall back to its portable deadline rather than run batches unbounded.
const FAKE_NON_GNU_TIMEOUT = [
  "#!/bin/sh",
  'echo "timeout: illegal option -- -" >&2',
  "exit 125",
  "",
].join("\n");

// A single file always passes. That is the whole point: the defect being modelled is one only a
// multi-file process can have, so the attribution sweep is guaranteed to come back clean.
const FAKE_BUN = [
  "#!/bin/sh",
  // The report parser is real code under test, so it runs on the real Bun.
  'case "$1" in */batch-failures.ts) exec "$FIXTURE_REAL_BUN" "$@" ;; esac',
  'case "$1" in */windows-test-set.ts) grep -E "$FIXTURE_WINDOWS_SET"; exit "$FIXTURE_WINDOWS_STATUS" ;; esac',
  'if [ "$1" = "-e" ]; then printf "%s\\n" "$FIXTURE_ISOLATED"; exit "${FIXTURE_MANIFEST_STATUS:-0}"; fi',
  "files=0",
  'for arg in "$@"; do',
  '  case "$arg" in *.test.ts) files=$((files + 1)) ;; esac',
  "done",
  "printf '%s|%s|%s\\n' \"$files\" \"${OCX_TEST_NO_QUEUE:-}\" \"$*\" >> \"$FIXTURE_CALLS\"",
  // A JUnit report in Bun's shape whose first file failed. FIXTURE_REPORT spoils it on purpose.
  "report() {",
  '  out=""; first=""; suites=""; tests=0',
  '  for arg in "$@"; do case "$arg" in --reporter-outfile=*) out="${arg#*=}" ;; esac; done',
  '  [ "${FIXTURE_REPORT:-}" != none ] || { rm -f "$out"; return 0; }',
  '  for arg in "$@"; do case "$arg" in *.test.ts)',
  '    if [ -z "$first" ]; then first="$arg"; failed=1; body="<failure type=\\"AssertionError\\">x</failure>"; else failed=0; body=""; fi',
  '    if [ "${FIXTURE_REPORT:-}" = partial ] && [ "$failed" = 0 ]; then continue; fi',
  '    [ "${FIXTURE_REPORT:-}" != unknown ] || [ "$failed" = 1 ] || arg=tests/other.test.ts',
  '    tests=$((tests + 1))',
  '    suites="$suites<testsuite name=\\"$arg\\" file=\\"$arg\\" tests=\\"1\\" failures=\\"$failed\\"><testcase name=\\"t\\" file=\\"$arg\\">$body</testcase></testsuite>" ;;',
  "  esac; done",
  '  printf "<testsuites name=\\"bun test\\" tests=\\"%s\\" failures=\\"1\\">%s</testsuites>\\n" "$tests" "$suites" > "$out"',
  "}",
  // Counts how often this exact batch ran, so a mode can behave differently when it is repeated.
  "attempt() {",
  '  key="$FIXTURE_CALLS.$(printf "%s" "$*" | sed "s/--reporter-outfile=[^ ]*//" | cksum | cut -d " " -f 1)"',
  '  echo x >> "$key"; wc -l < "$key" | tr -d " "',
  "}",
  'if [ "${FIXTURE_MODE:-}" = "isolated-assert" ] && [ "$files" -eq 1 ]; then',
  '  case "$*" in *tests/bravo.test.ts) echo "(fail) isolated fixture"; exit 23 ;; esac',
  'fi',
  'if [ "$files" -le 1 ]; then',
  "  exit 0",
  "fi",
  'case "${FIXTURE_MODE:-green}" in',
  "  crash)",
  '    echo "panic(main thread): Segmentation fault at address 0x10"',
  '    echo "oh no: Bun has crashed."',
  "    exit 139",
  "    ;;",
  // The second batch dies instead of failing.
  "  assert-then-crash)",
  '    case "$*" in *tests/delta.test.ts*) echo "oh no: Bun has crashed."; exit 139 ;; esac',
  '    echo "(fail) fixture > expected true, received false"; report "$@"; exit 1',
  "    ;;",
  "  assert)",
  '    echo "(fail) fixture > expected true, received false"',
  '    report "$@"',
  "    exit 1",
  "    ;;",
  // What Bun does when one parallel worker dies: a complete report, exit 1. A repeat would pass.
  "  worker-crash)",
  '    if [ "$(attempt "$@")" = 1 ]; then echo "(worker crashed: SIGKILL)"; report "$@"; exit 1; fi',
  "    exit 0",
  "    ;;",
  // Fails the first time. The repeat passes, crashes, or hangs until the deadline.
  "  flaky|repeat-crash|repeat-hang)",
  '    if [ "$(attempt "$@")" = 1 ]; then',
  '      sleep "${FIXTURE_FIRST_SECONDS:-0}"',
  '      echo "(fail) fixture > expected true, received false"; report "$@"; exit 1',
  "    fi",
  '    case "$FIXTURE_MODE" in',
  '      repeat-crash) echo "oh no: Bun has crashed."; exit 139 ;;',
  "      repeat-hang) exec sleep 300 ;;",
  "    esac",
  "    exit 0",
  "    ;;",
  // A wedged batch whose child ignores TERM: the batch process itself dies at the deadline, the
  // child survives TERM and holds the output pipe until the group KILL removes it.
  "  hang)",
  "    ( trap '' TERM; exec sleep 300 ) &",
  '    echo "$!" > "$FIXTURE_CHILD_PID"',
  "    sleep 300",
  "    exit 0",
  "    ;;",
  // A wedged batch that ignores TERM itself, so only KILL ends it.
  "  hang-ignore-term)",
  "    trap '' TERM",
  "    sleep 300",
  "    exit 0",
  "    ;;",
  "esac",
  "exit 0",
  "",
].join("\n");

type RunnerResult = { status: number | null; output: string; summary: string; calls: string[]; childPid?: number };

type RunnerOptions = {
  isolated?: string[];
  manifestStatus?: number;
  shard?: string;
  parallel?: string;
  additionalFiles?: string[];
  batchSize?: string;
  timeoutTool?: "gnu" | "non-gnu";
  batchTimeoutSeconds?: string;
  killGraceSeconds?: string;
  report?: "none" | "partial" | "unknown";
  shardLimitSeconds?: string;
  firstSeconds?: string;
  windowsSet?: string;
  windowsStatus?: string;
};

function runBatches(
  mode: "green" | "crash" | "timeout" | "assert" | "isolated-assert" | "hang" | "hang-ignore-term"
    | "flaky" | "worker-crash" | "repeat-crash" | "repeat-hang" | "assert-then-crash",
  fileScope: "general" | "all" | "windows" = "general",
  options: RunnerOptions = {},
): RunnerResult {
  const directory = mkdtempSync(join(tmpdir(), "ocx-batch-disposition-"));
  try {
    const binDirectory = join(directory, "bin");
    mkdirSync(binDirectory);
    mkdirSync(join(directory, "tmp"));
    mkdirSync(join(directory, "tests"));
    for (const file of FIXTURE_FILES) writeFileSync(join(directory, "tests", file), "");
    writeFileSync(join(directory, "tests", DEDICATED_FILE), "");
    for (const file of options.additionalFiles ?? []) writeFileSync(join(directory, "tests", file), "");
    // Pin the weights the runner shards and batches by. Without this every fixture file weighs the
    // median of the committed scripts/ci/test-durations.tsv, and the 1-second cases' 500 ms batch
    // budget would move with each refresh of that table (#6982).
    const durations = join(directory, "durations.tsv");
    writeFileSync(durations, FIXTURE_FILES.map(file => `100\ttests/${file}\n`).join(""));
    writeFileSync(
      join(binDirectory, "timeout"),
      options.timeoutTool === "non-gnu" ? FAKE_NON_GNU_TIMEOUT : FAKE_TIMEOUT,
      { mode: 0o755 },
    );
    writeFileSync(join(binDirectory, "bun"), FAKE_BUN, { mode: 0o755 });
    const calls = join(directory, "calls.log");
    writeFileSync(calls, "");
    const childPidFile = join(directory, "child.pid");
    const summary = join(directory, "summary.md");
    writeFileSync(summary, "");

    const result = Bun.spawnSync(["bash", RUNNER, options.shard ?? "1/1"], {
      cwd: directory,
      env: {
        PATH: `${binDirectory}${delimiter}${process.env.PATH ?? ""}`,
        HOME: directory,
        TMPDIR: join(directory, "tmp"),
        CI: "true",
        BUN_TEST_BATCH_SIZE: options.batchSize ?? "3",
        ...(options.batchTimeoutSeconds === undefined ? {} : { BUN_TEST_BATCH_TIMEOUT_SECONDS: options.batchTimeoutSeconds }),
        ...(options.killGraceSeconds === undefined ? {} : { BUN_TEST_BATCH_KILL_GRACE_SECONDS: options.killGraceSeconds }),
        BUN_TEST_FILE_SCOPE: fileScope,
        BUN_TEST_DURATIONS_FILE: durations,
        ...(options.parallel === undefined ? {} : { BUN_TEST_PARALLEL: options.parallel }),
        OCX_TEST_NO_QUEUE: "1",
        OPENCODEX_BUN_PATH: join(binDirectory, "bun"),
        FIXTURE_MODE: mode,
        FIXTURE_CALLS: calls,
        FIXTURE_ISOLATED: (options.isolated ?? [DEDICATED_FILE]).join("\n"),
        FIXTURE_MANIFEST_STATUS: String(options.manifestStatus ?? 0),
        FIXTURE_CHILD_PID: childPidFile,
        FIXTURE_REAL_BUN: process.execPath,
        FIXTURE_REPORT: options.report ?? "",
        FIXTURE_WINDOWS_SET: options.windowsSet ?? ".",
        FIXTURE_WINDOWS_STATUS: options.windowsStatus ?? "0",
        FIXTURE_FIRST_SECONDS: options.firstSeconds ?? "0",
        GITHUB_STEP_SUMMARY: summary,
        ...(options.shardLimitSeconds === undefined ? {} : { BUN_TEST_SHARD_LIMIT_SECONDS: options.shardLimitSeconds }),
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    return {
      status: result.exitCode,
      output: `${decode(result.stdout)}${decode(result.stderr)}`,
      summary: readFileSync(summary, "utf8"),
      calls: readFileSync(calls, "utf8").split("\n").filter(Boolean),
      ...(existsSync(childPidFile) ? { childPid: Number(readFileSync(childPidFile, "utf8").trim()) } : {}),
    };
  } finally {
    removeTreeWithRetry(directory);
  }
}

/** True once the process is gone, or only a zombie waiting for its new parent to reap it. */
function processGone(pid: number): boolean {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const state = decode(Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout).trim();
    if (state === "" || state.startsWith("Z")) return true;
    Bun.sleepSync(100);
  }
  return false;
}

const batchCalls = (result: RunnerResult): string[] =>
  result.calls.filter(call => !call.startsWith("1|"));
const filesOf = (call: string): string[] => call.split("|")[2]!.split(" ").filter(arg => arg.endsWith(".test.ts"));
const singletonCalls = (result: RunnerResult): string[] =>
  result.calls.filter(call => call.startsWith("1|"));
const noQueueFlags = (result: RunnerResult): string[] =>
  result.calls.map(call => call.split("|")[1] ?? "");

describe.skipIf(process.platform === "win32")("the hosted batch runner, executed", () => {
  test("a clean run is green and runs each batch exactly once", () => {
    const run = runBatches("green");
    expect(`status:${run.status}`, run.output).toBe("status:0");
    expect(batchCalls(run)).toHaveLength(2);
    expect(singletonCalls(run)).toEqual([]);
    expect(noQueueFlags(run)).toEqual(["1", "1"]);
    expect(run.calls.some(call => call.includes(DEDICATED_FILE))).toBe(false);
  }, SPAWN_BUDGET_MS);

  test("all scope preserves the dedicated families in the Windows suite", () => {
    const run = runBatches("green", "all");
    expect(`status:${run.status}`, run.output).toBe("status:0");
    // The isolated entry keeps its sorted position; every other file is still batched.
    expect(run.calls.map(call => Number(call.split("|", 1)[0]))).toEqual([1, 1, 3, 2]);
    expect(run.output).toContain("7 files in 4 primary Bun processes (scope all");
    expect(run.calls.some(call => call.includes(DEDICATED_FILE))).toBe(true);
  }, SPAWN_BUDGET_MS);

  test("windows scope runs exactly the listed files, dedicated families included", () => {
    const run = runBatches("green", "windows", { windowsSet: "bravo|echo|" + DEDICATED_FILE });
    expect(run.status, run.output).toBe(0);
    expect(run.calls.flatMap(filesOf).sort()).toEqual(["bravo.test.ts", "echo.test.ts", DEDICATED_FILE].map(file => "tests/" + file).sort());
  }, SPAWN_BUDGET_MS);

  test("an empty or failed Windows selection stops the shard before any test", () => {
    for (const options of [{ windowsSet: "no-such-file" }, { windowsStatus: "3" }]) {
      const run = runBatches("green", "windows", options);
      expect(run.status, run.output).not.toBe(0);
      expect(run.calls).toEqual([]);
    }
  }, SPAWN_BUDGET_MS);

  test("unsharded single-worker control selects every file and dedicated family exactly once", () => {
    const storage = ["api-storage-policy-already-running", "api-storage-policy-mutation-busy",
      "api-storage-policy-put-race", "api-storage-policy-run", "api-storage-policy", "api-storage"]
      .map(name => `${name}.test.ts`);
    const run = runBatches("green", "all", {
      shard: "1/1", parallel: "1", batchSize: "12", isolated: ["bravo.test.ts"], additionalFiles: storage,
    });
    expect(run.status, run.output).toBe(0);
    const paths = (call: string) => call.split("|")[2]!.split(" ").filter(arg => arg.endsWith(".test.ts"));
    const files = run.calls.flatMap(paths);
    expect(files).toEqual([...FIXTURE_FILES, DEDICATED_FILE, ...storage].map(file => `tests/${file}`).sort());
    for (const call of run.calls) {
      expect(call).toContain("--parallel=1");
      expect(call).toContain("--isolate");
      expect(call).toContain("--timeout 60000");
      expect(paths(call).length).toBeLessThanOrEqual(12);
    }
    for (const file of [DEDICATED_FILE, ...storage, "bravo.test.ts"]) {
      const calls = run.calls.filter(call => paths(call).includes(`tests/${file}`));
      expect(calls).toHaveLength(1);
      expect(paths(calls[0]!)).toEqual([`tests/${file}`]);
    }
  }, SPAWN_BUDGET_MS);

  test.each([["assert", 1], ["timeout", 124], ["crash", 139]] as const)("single-worker control keeps %s failures red", (mode, status) => {
    const run = runBatches(mode, "all", { shard: "1/1", parallel: "1" });
    expect(run.status, run.output).toBe(status);
    // Sorted singleton api-usage splits alpha from the failing bravo/charlie/delta batch. Only a
    // crash or a timeout keeps the last batch from running.
    for (const file of ["echo.test.ts", "foxtrot.test.ts"]) expect(run.calls.some(call => call.includes(file))).toBe(mode === "assert");
    if (mode === "assert") expect(run.output).not.toContain("Attribution:");
    else expect(run.output).toContain("every file passed alone");
  }, SPAWN_BUDGET_MS);

  test("invalid parallelism refuses before a primary process starts", () => {
    const run = runBatches("green", "all", { parallel: "0" });
    expect(run.status).toBe(64);
    expect(run.calls).toEqual([]);
  }, SPAWN_BUDGET_MS);

  test("isolated entries run once alone without changing shard membership or order", () => {
    const isolated = ["bravo.test.ts", "delta.test.ts"];
    const files = (run: RunnerResult) => run.calls.flatMap(call =>
      call.split("|")[2]!.split(" ").filter(arg => arg.endsWith(".test.ts")));
    const whole = runBatches("green", "general", { isolated });
    expect(whole.status, whole.output).toBe(0);
    expect(files(whole)).toEqual(FIXTURE_FILES.map(file => `tests/${file}`));
    for (const file of isolated) {
      const calls = whole.calls.filter(call => call.includes(`tests/${file}`));
      expect(calls).toHaveLength(1);
      expect(calls[0]).toStartWith("1|");
    }
    for (const index of [1, 2]) {
      const shard = runBatches("green", "general", { isolated, shard: `${index}/2` });
      expect(shard.status, shard.output).toBe(0);
      expect(files(shard)).toEqual(FIXTURE_FILES.filter((_, i) => i % 2 === index - 1).map(file => `tests/${file}`));
    }
  }, SPAWN_BUDGET_MS);

  test.each([["120", "300"], ["480", "480"]] as const)("a serial override with a %ss batch deadline uses %ss", (defaultSeconds, serialSeconds) => {
    const run = runBatches("green", "general", {
      ...(defaultSeconds === "480" ? { batchTimeoutSeconds: defaultSeconds } : {}),
      isolated: ["bravo.test.ts\t300", "foxtrot.test.ts"],
    });
    expect(run.status, run.output).toBe(0);
    const deadlines = run.output.split("\n").flatMap(line => {
      const match = /^fixture deadline (\d+)s: .+\/bun test --isolate --reporter=junit --reporter-outfile=\S+ --timeout 60000 (.+)$/.exec(line);
      return match ? [[match[1], match[2]]] : [];
    });
    expect(deadlines, run.output).toEqual([
      [defaultSeconds, "tests/alpha.test.ts"],
      [serialSeconds, "tests/bravo.test.ts"],
      [defaultSeconds, "tests/charlie.test.ts tests/delta.test.ts tests/echo.test.ts"],
      [defaultSeconds, "tests/foxtrot.test.ts"],
    ]);
  }, SPAWN_BUDGET_MS);

  test("a failing isolated process with an unusual status stays red and is not repeated", () => {
    const run = runBatches("isolated-assert", "general", { isolated: ["bravo.test.ts"] });
    expect(run.status, run.output).toBe(23);
    expect(run.calls.filter(call => call.includes("tests/bravo.test.ts"))).toHaveLength(1);
    // Later files still run, so one failure no longer hides the rest of the shard.
    expect(run.calls.some(call => call.includes("tests/foxtrot.test.ts"))).toBe(true);
    expect(run.output).not.toContain("Attribution:");
  }, SPAWN_BUDGET_MS);

  test("failed or invalid manifests cannot silently drop isolation", () => {
    for (const options of [
      { manifestStatus: 23 }, { isolated: [] }, { isolated: ["../outside.test.ts"] },
      { isolated: ["missing.test.ts"] }, { isolated: ["bravo.test.ts", "bravo.test.ts"] },
      { isolated: ["bravo.test.ts\t0"] }, { isolated: ["bravo.test.ts\t300\t120"] },
    ]) {
      const run = runBatches("green", "general", options);
      expect(run.status, run.output).not.toBe(0);
      expect(run.calls).toEqual([]);
    }
  }, SPAWN_BUDGET_MS);

  test("a runtime crash fails the shard even though every file passes alone", () => {
    const run = runBatches("crash");
    // 139 is the crash's own status, propagated rather than laundered into 0.
    expect(`status:${run.status}`, run.output).toBe("status:139");
    // The sweep still happens, so a human still learns what was in the batch.
    expect(singletonCalls(run)).toHaveLength(FIRST_BATCH.length);
    expect(run.output).toContain("every file passed alone");
    // And it is reported as attribution, not as a recovery that continued the shard.
    expect(run.output).not.toContain("continuing");
    // The shard stopped: batch 2 never ran under a disposition it could no longer change.
    for (const file of SECOND_BATCH) {
      expect(`${file}:${run.calls.some(call => call.includes(file))}`).toBe(`${file}:false`);
    }
  }, SPAWN_BUDGET_MS);

  test("a batch timeout fails the shard even though every file passes alone", () => {
    const run = runBatches("timeout");
    // This is the exact case the deleted "a timeout may still recover" contract pinned green.
    expect(`status:${run.status}`, run.output).toBe("status:124");
    expect(singletonCalls(run)).toHaveLength(FIRST_BATCH.length);
    // The bypass reaches both the primary process and every attribution process;
    // otherwise a survivor from the failed process can queue the diagnostic sweep too.
    expect(new Set(noQueueFlags(run))).toEqual(new Set(["1"]));
    expect(run.output).toContain("every file passed alone");
    expect(run.output).not.toContain("continuing");
  }, SPAWN_BUDGET_MS);

  test("a batch that fails again stays red, after every batch ran once", () => {
    const run = runBatches("assert");
    expect(`status:${run.status}`, run.output).toBe("status:1");
    // Both batches fail in this mode. Each runs once, then each is repeated with the same files in
    // the same order.
    expect(batchCalls(run).map(filesOf)).toEqual([FIRST_BATCH, SECOND_BATCH, FIRST_BATCH, SECOND_BATCH]
      .map(files => files.map(file => `tests/${file}`)));
    expect(run.output).toContain("failed again when it was repeated");
  }, SPAWN_BUDGET_MS);

  test("a file that fails only beside its neighbours is never turned green by running alone", () => {
    const run = runBatches("assert");
    // The failing file passes alone in this fixture, and the shard is still red.
    expect(singletonCalls(run).map(filesOf)).toEqual([["tests/alpha.test.ts"], ["tests/delta.test.ts"]]);
    expect(run.summary).toContain("`tests/alpha.test.ts` fails only together with other files of batch 1");
    expect(run.status).toBe(1);
  }, SPAWN_BUDGET_MS);

  test("a batch that passes when repeated is green and names the flaky file", () => {
    const run = runBatches("flaky");
    expect(`status:${run.status}`, run.output).toBe("status:0");
    expect(batchCalls(run)).toHaveLength(4);
    expect(singletonCalls(run)).toEqual([]);
    expect(run.output).toContain("::warning title=Flaky test::tests/alpha.test.ts failed once and passed");
    expect(run.summary).toContain("2 of 2 batches failed");
    expect(run.summary).toContain("- flaky: `tests/delta.test.ts` passed when batch 2 was repeated");
  }, SPAWN_BUDGET_MS);

  test("a flaky file with a space in its name is reported as one file", () => {
    const run = runBatches("flaky", "general", { additionalFiles: ["a file.test.ts"] });
    expect(run.status, run.output).toBe(0);
    expect(run.summary).toContain("- batch 1: tests/a file.test.ts\n");
    expect(run.summary).toContain("- flaky: `tests/a file.test.ts` passed when batch 1 was repeated");
    expect(run.summary.match(/^- flaky: /gm)).toHaveLength(run.summary.match(/^- batch /gm)!.length);
  }, SPAWN_BUDGET_MS);

  test("more than three failed batches are not repeated", () => {
    const additionalFiles = ["golf", "hotel", "india", "juliet"].map(name => `${name}.test.ts`);
    const run = runBatches("flaky", "general", { batchSize: "2", additionalFiles });
    expect(`status:${run.status}`, run.output).toBe("status:1");
    expect(batchCalls(run)).toHaveLength(5);
    expect(run.output).toContain("more than 3 batches failed, so none is repeated");
  }, SPAWN_BUDGET_MS);

  test.each(["none", "partial", "unknown"] as const)("a failure with a %s report is not repeated", report => {
    const run = runBatches("flaky", "general", { report });
    expect(`status:${run.status}`, run.output).toBe("status:1");
    expect(batchCalls(run)).toHaveLength(2);
    expect(run.output).toContain("report does not account for every file");
    expect(run.output).not.toContain("Flaky test");
  }, SPAWN_BUDGET_MS);

  test("a dead parallel worker stops the shard and is never repeated", () => {
    const run = runBatches("worker-crash", "general", { parallel: "4" });
    expect(`status:${run.status}`, run.output).toBe("status:1");
    expect(batchCalls(run)).toHaveLength(1);
    expect(run.output).toContain("Bun runtime crash");
    expect(run.output).not.toContain("Flaky test");
    expect(run.summary).toContain("- batch 1 stopped the shard: runtime (exit 1)");
  }, SPAWN_BUDGET_MS);

  test("a crash while a batch is repeated keeps the shard red", () => {
    const run = runBatches("repeat-crash");
    expect(`status:${run.status}`, run.output).toBe("status:139");
    expect(run.output).toContain("every file passed alone");
    expect(run.output).not.toContain("Flaky test");
  }, SPAWN_BUDGET_MS);

  test("a repeat gets only the time that is left, and running out of it is a timeout", () => {
    const run = runBatches("repeat-hang", "general", { timeoutTool: "non-gnu", killGraceSeconds: "1", shardLimitSeconds: "8" });
    expect(`status:${run.status}`, run.output).toBe("status:124");
    expect(run.output).toMatch(/timed out after [1-8]s/);
    // The sweep that names a cause has no time left either, and it must not claim a result.
    expect(singletonCalls(run)).toEqual([]);
    expect(run.output).toContain("no time is left to run its files alone");
    expect(run.output).not.toContain("every file passed alone");
    expect(run.summary).toContain("- batch 1 stopped the shard: timeout (exit 124)");
  }, SPAWN_BUDGET_MS);

  test("a crash is in the summary, together with the batches that failed before it", () => {
    const first = runBatches("crash");
    expect(first.summary).toContain("- batch 1 stopped the shard: runtime (exit 139)");
    const run = runBatches("assert-then-crash");
    expect(`status:${run.status}`, run.output).toBe("status:139");
    expect(run.summary).toContain("- batch 1: tests/alpha.test.ts");
    expect(run.summary).toContain("- batch 2 stopped the shard: runtime (exit 139)");
  }, SPAWN_BUDGET_MS);

  test("every job that runs the batches sets a limit below its own", () => {
    const workflow = Bun.YAML.parse(readFileSync(repoPath(".github", "workflows", "ci.yml"), "utf8")) as {
      jobs: Record<string, { "timeout-minutes": number; steps?: { run?: string; env?: Record<string, string> }[] }>;
    };
    const limits = Object.entries(workflow.jobs).flatMap(([name, job]) => (job.steps ?? [])
      .filter(step => step.run?.includes("run-bun-test-batches.sh"))
      .map(step => [name, job["timeout-minutes"] * 60 - Number(step.env?.BUN_TEST_SHARD_LIMIT_SECONDS)] as const));
    expect(limits.map(([name]) => name)).toEqual(["test", "platform-macos", "macos-control", "platform-windows"]);
    for (const [name, margin] of limits) expect(`${name}:${margin >= 180}`).toBe(`${name}:true`);
  });

  test("the macOS and Windows shards have their approved limits and unchanged batches", () => {
    const workflow = Bun.YAML.parse(readFileSync(repoPath(".github", "workflows", "ci.yml"), "utf8")) as {
      jobs: Record<string, { "timeout-minutes": number; steps?: { run?: string; env?: Record<string, string> }[] }>;
    };
    const approved = [
      { name: "platform-macos", minutes: 45, seconds: "2460", scope: "all", size: "12", batchSeconds: "300" },
      { name: "platform-windows", minutes: 60, seconds: "3240", scope: "windows", size: "6", batchSeconds: "480" },
    ];
    for (const { name, minutes, seconds, scope, size, batchSeconds } of approved) {
      const job = workflow.jobs[name];
      const steps = (job?.steps ?? []).filter(step => step.run?.includes("run-bun-test-batches.sh"));
      expect(steps, name).toHaveLength(1);
      expect(job?.["timeout-minutes"], name).toBe(minutes);
      expect(steps[0]?.env, name).toMatchObject({
        BUN_TEST_SHARD_LIMIT_SECONDS: seconds,
        BUN_TEST_FILE_SCOPE: scope,
        BUN_TEST_BATCH_SIZE: size,
        BUN_TEST_BATCH_TIMEOUT_SECONDS: batchSeconds,
      });
      expect(minutes * 60 - Number(steps[0]?.env?.BUN_TEST_SHARD_LIMIT_SECONDS), name).toBeGreaterThanOrEqual(180);
    }
  });

  test("a shard without time for a repeat stays red and says so", () => {
    const run = runBatches("flaky", "general", { firstSeconds: "1", shardLimitSeconds: "2" });
    expect(`status:${run.status}`, run.output).toBe("status:1");
    expect(batchCalls(run)).toHaveLength(2);
    expect(run.output).toContain("so there is no time to repeat it");
  }, SPAWN_BUDGET_MS);

  test("an invalid shard limit refuses before a primary process starts", () => {
    const run = runBatches("green", "general", { shardLimitSeconds: "soon" });
    expect(run.status).toBe(64);
    expect(run.calls).toEqual([]);
  }, SPAWN_BUDGET_MS);

  // macOS ships no GNU timeout. The fallback must keep the same per-batch ceiling and the same
  // statuses GNU reports, or a wedged batch there runs until the job's wall clock.
  test("without GNU timeout a clean run is green under the portable deadline", () => {
    const run = runBatches("green", "general", { timeoutTool: "non-gnu" });
    expect(`status:${run.status}`, run.output).toBe("status:0");
    expect(batchCalls(run)).toHaveLength(2);
    expect(singletonCalls(run)).toEqual([]);
    expect(run.output).toContain("GNU timeout is unavailable");
  }, SPAWN_BUDGET_MS);

  test("without GNU timeout a hung batch stops at its deadline with 124 and its children are killed", () => {
    const run = runBatches("hang", "general", { timeoutTool: "non-gnu", batchTimeoutSeconds: "1", killGraceSeconds: "1" });
    // The batch process died on TERM, which GNU timeout reports as 124.
    expect(`status:${run.status}`, run.output).toBe("status:124");
    expect(run.output).toContain("timed out after 1s");
    expect(singletonCalls(run)).toHaveLength(FIRST_BATCH.length);
    // Its child ignored TERM; the group KILL after the grace period removed it anyway, which is
    // also why this run returned at all: the child held the output pipe open.
    expect(run.childPid).toBeGreaterThan(0);
    expect(processGone(run.childPid!)).toBe(true);
  }, SPAWN_BUDGET_MS);

  test("without GNU timeout a batch that ignores TERM is killed and reports 137, as GNU does", () => {
    const run = runBatches("hang-ignore-term", "general", { timeoutTool: "non-gnu", batchTimeoutSeconds: "1", killGraceSeconds: "1" });
    // GNU timeout signals its own process group, so a KILL after the grace period ends it with
    // 137; the disposition reads that as a runtime crash and still sweeps the batch.
    expect(`status:${run.status}`, run.output).toBe("status:137");
    expect(run.output).toContain("Bun runtime crash");
    expect(singletonCalls(run)).toHaveLength(FIRST_BATCH.length);
  }, SPAWN_BUDGET_MS);
});
