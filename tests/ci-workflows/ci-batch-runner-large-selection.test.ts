/**
 * Regression coverage for Windows Git Bash 5.2 (MSYS2) 64 KiB here-string pipe self-deadlocks
 * in `scripts/ci/run-bun-test-batches.sh`.
 *
 * Git Bash 5.2.37 writes a here-string (`<<<`) into an in-memory pipe in the parent shell before
 * starting the reader when the payload sits in the 65,536..65,663 byte window, causing the shell
 * to block forever on its own write (run 52425911706, where `windows_files` reached 65,573 bytes).
 * Replacing `<<<` with `< <(printf '%s\n' ...)` streams concurrently from a child subshell while
 * preserving parent-shell array mutation, exit-code detection, and Bash 3.2+ portability.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";
import { INTERNAL_DEADLINE_MS, SPAWN_BUDGET_MS } from "../helpers/test-budget";

const RUNNER = repoPath("scripts", "ci", "run-bun-test-batches.sh");
const FIXTURE_FILES = ["alpha.test.ts", "bravo.test.ts", "charlie.test.ts"];

function toShellPath(filePath: string): string {
  return process.platform === "win32" ? filePath.replaceAll("\\", "/") : filePath;
}

function probeEnv(): Record<string, string> {
  const env: Record<string, string> = { PATH: "", BASH_ENV: "", ENV: "" };
  for (const key of ["SystemRoot", "WINDIR", "TEMP", "TMP"]) {
    if (process.env[key]) env[key] = process.env[key]!;
  }
  return env;
}

/** Prefer native Git Bash on Windows (never WSL System32 bash or MSYS 1.0 bash). */
function resolveRunnerBash(): string {
  const candidates: string[] = [];
  if (process.platform === "win32") {
    const git = Bun.which("git");
    if (git) {
      candidates.push(
        join(dirname(git), "..", "bin", "bash.exe"),
        join(dirname(git), "..", "usr", "bin", "bash.exe"),
      );
    }
    for (const root of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]) {
      if (root) {
        candidates.push(
          join(root, "Git", "bin", "bash.exe"),
          join(root, "Git", "usr", "bin", "bash.exe"),
        );
      }
    }
    if (process.env.LOCALAPPDATA) {
      candidates.push(join(process.env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"));
    }
  }
  const onPath = Bun.which("bash");
  if (onPath && !/[\\/](?:system32|sysnative)[\\/]bash(?:\.exe)?$/i.test(onPath)) {
    candidates.push(onPath);
  }
  if (process.platform !== "win32") {
    candidates.push("/bin/bash");
  }
  for (const candidate of new Set(candidates)) {
    if (!existsSync(candidate)) continue;
    try {
      const probe = Bun.spawnSync([candidate, "--noprofile", "--norc", "-c", 'printf "%s" "$BASH_VERSION"'], {
        env: probeEnv(),
        timeout: 2_000,
        maxBuffer: 4096,
      });
      if (probe.exitCode === 0 && probe.stdout.toString().trim()) return candidate;
    } catch {
      // Try next bash installation.
    }
  }
  throw new Error("Unable to locate a usable bash binary for run-bun-test-batches.sh regression tests");
}

function buildRunnerPath(binDir: string, bashPath: string): string {
  if (process.platform !== "win32") {
    return `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`;
  }
  const shellDir = win32.dirname(bashPath);
  const system32 = process.env.SystemRoot ? win32.join(process.env.SystemRoot, "System32") : "";
  const dirs = [
    binDir,
    shellDir,
    win32.join(shellDir, "..", "usr", "bin"),
    win32.join(shellDir, "..", "bin"),
    ...(system32 ? [system32] : []),
  ].filter(dir => existsSync(dir));
  return [...new Set(dirs)].join(";");
}

/**
 * Builds a strictly LC_ALL=C sorted list of synthetic test paths whose joined payload
 * (without trailing newline, matching bash command substitution `$(...)`) has exact UTF-8 byte
 * length `targetBytes`.
 */
function buildExactByteWindowsList(targetBytes: number): { payload: string; files: string[] } {
  const files: string[] = [];
  let bytes = 0;
  for (let i = 0; ; i += 1) {
    const next = `tests/synthetic/file-${String(i).padStart(4, "0")}.test.ts`;
    const added = files.length === 0 ? next.length : next.length + 1;
    if (bytes + added >= targetBytes) break;
    files.push(next);
    bytes += added;
  }
  const prefix = "tests/synthetic/zzz-";
  const suffix = ".test.ts";
  const minFinal = prefix.length + 1 + suffix.length;
  while (files.length > 0 && targetBytes - (bytes + 1) < minFinal) {
    const popped = files.pop()!;
    bytes -= files.length === 0 ? popped.length : popped.length + 1;
  }
  const padLen = targetBytes - (bytes + 1) - prefix.length - suffix.length;
  expect(padLen).toBeGreaterThanOrEqual(1);
  files.push(`${prefix}${"a".repeat(padLen)}${suffix}`);
  const payload = files.join("\n");
  expect(Buffer.byteLength(payload, "utf8")).toBe(targetBytes);
  expect(files).toEqual([...files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  return { payload, files };
}

const FAKE_TIMEOUT = [
  "#!/bin/sh",
  "while [ $# -gt 0 ]; do",
  '  case "$1" in',
  "    --*) shift ;;",
  "    *) shift; break ;;",
  "  esac",
  "done",
  'exec "$@"',
  "",
].join("\n");

const FAKE_BUN = [
  "#!/bin/sh",
  'case "$1" in',
  "  */windows-test-set.ts)",
  "    cat >/dev/null",
  '    if [ -n "${FIXTURE_WINDOWS_FILE:-}" ] && [ -f "$FIXTURE_WINDOWS_FILE" ]; then',
  '      cat "$FIXTURE_WINDOWS_FILE"',
  "    fi",
  '    exit "${FIXTURE_WINDOWS_STATUS:-0}"',
  "    ;;",
  "  */batch-failures.ts)",
  '    if [ -n "${FIXTURE_FAILURES_FILE:-}" ] && [ -f "$FIXTURE_FAILURES_FILE" ]; then',
  '      cat "$FIXTURE_FAILURES_FILE"',
  "    fi",
  '    exit "${FIXTURE_FAILURES_STATUS:-0}"',
  "    ;;",
  "  -e)",
  '    if [ -n "${FIXTURE_MANIFEST_FILE:-}" ] && [ -f "$FIXTURE_MANIFEST_FILE" ]; then',
  '      cat "$FIXTURE_MANIFEST_FILE"',
  "    fi",
  '    exit "${FIXTURE_MANIFEST_STATUS:-0}"',
  "    ;;",
  "esac",
  'files=""',
  'for arg in "$@"; do',
  '  case "$arg" in',
  '    *.test.ts) files="$files $arg" ;;',
  "  esac",
  "done",
  'printf "%s\\n" "${files# }" >> "$FIXTURE_CALLS"',
  'if [ -n "${FIXTURE_FLAKY_MARKER:-}" ] && [ ! -f "$FIXTURE_FLAKY_MARKER" ]; then',
  '  printf "failed-once\\n" > "$FIXTURE_FLAKY_MARKER"',
  '  echo "(fail) fixture > expected true, received false"',
  "  exit 1",
  "fi",
  "exit 0",
  "",
].join("\n");

type RunOptions = {
  shard?: string;
  fileScope?: "general" | "all" | "windows";
  batchSize?: string;
  batchTimeoutSeconds?: string;
  windowsPayload?: string;
  windowsStatus?: number;
  manifestPayload?: string;
  manifestStatus?: number;
  failuresPayload?: string;
  failuresStatus?: number;
  flakyOnce?: boolean;
};

type RunResult = {
  exitCode: number | null;
  signalCode: string | null;
  output: string;
  summary: string;
  batches: string[][];
};

function runBatchRunner(options: RunOptions = {}): RunResult {
  const bash = resolveRunnerBash();
  const directory = mkdtempSync(join(tmpdir(), "ocx-batch-large-"));
  try {
    const binDir = join(directory, "bin");
    const tmpDir = join(directory, "tmp");
    const testsDir = join(directory, "tests");
    mkdirSync(binDir);
    mkdirSync(tmpDir);
    mkdirSync(testsDir);
    for (const file of FIXTURE_FILES) writeFileSync(join(testsDir, file), "");

    const fakeBun = join(binDir, "bun");
    const fakeTimeout = join(binDir, "timeout");
    writeFileSync(fakeBun, FAKE_BUN, { mode: 0o755 });
    writeFileSync(fakeTimeout, FAKE_TIMEOUT, { mode: 0o755 });

    const callsFile = join(directory, "calls.log");
    const summaryFile = join(directory, "summary.md");
    const manifestFile = join(directory, "manifest.txt");
    const windowsFile = join(directory, "windows.txt");
    const failuresFile = join(directory, "failures.txt");
    const flakyMarker = join(directory, "flaky.marker");
    writeFileSync(callsFile, "");
    writeFileSync(summaryFile, "");
    writeFileSync(manifestFile, options.manifestPayload ?? "alpha.test.ts\n");
    if (options.windowsPayload !== undefined) {
      writeFileSync(windowsFile, options.windowsPayload);
    }
    if (options.failuresPayload !== undefined) {
      writeFileSync(failuresFile, options.failuresPayload);
    }

    const env: Record<string, string> = {
      PATH: buildRunnerPath(binDir, bash),
      HOME: directory,
      TMPDIR: tmpDir,
      TEMP: tmpDir,
      TMP: tmpDir,
      BASH_ENV: "",
      ENV: "",
      CI: "true",
      OCX_TEST_NO_QUEUE: "1",
      BUN_TEST_FILE_SCOPE: options.fileScope ?? "general",
      BUN_TEST_BATCH_SIZE: options.batchSize ?? "64",
      BUN_TEST_BATCH_TIMEOUT_SECONDS: options.batchTimeoutSeconds ?? "10000",
      BUN_TEST_DURATIONS_FILE: toShellPath(join(directory, "no-durations.tsv")),
      OPENCODEX_BUN_PATH: toShellPath(fakeBun),
      GITHUB_STEP_SUMMARY: toShellPath(summaryFile),
      FIXTURE_CALLS: toShellPath(callsFile),
      FIXTURE_MANIFEST_FILE: toShellPath(manifestFile),
      FIXTURE_MANIFEST_STATUS: String(options.manifestStatus ?? 0),
      FIXTURE_WINDOWS_FILE: toShellPath(windowsFile),
      FIXTURE_WINDOWS_STATUS: String(options.windowsStatus ?? 0),
      FIXTURE_FAILURES_FILE: toShellPath(failuresFile),
      FIXTURE_FAILURES_STATUS: String(options.failuresStatus ?? 0),
      ...(options.flakyOnce ? { FIXTURE_FLAKY_MARKER: toShellPath(flakyMarker) } : {}),
    };
    if (process.platform === "win32") {
      for (const key of ["SystemRoot", "WINDIR"]) {
        if (process.env[key]) env[key] = process.env[key]!;
      }
    }

    const result = Bun.spawnSync([bash, "--noprofile", "--norc", toShellPath(RUNNER), options.shard ?? "1/1"], {
      cwd: directory,
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: INTERNAL_DEADLINE_MS,
      killSignal: "SIGKILL",
    });
    const output = `${result.stdout.toString()}${result.stderr.toString()}`;
    const batches = readFileSync(callsFile, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line => line.split(" ").filter(Boolean));
    return {
      exitCode: result.exitCode,
      signalCode: result.signalCode ?? null,
      output,
      summary: readFileSync(summaryFile, "utf8"),
      batches,
    };
  } finally {
    removeTreeWithRetry(directory);
  }
}

describe("run-bun-test-batches.sh large-selection & cross-platform pipe safety", () => {
  test.each([65_573, 65_600])(
    "windows scope handles a %d-byte selection inside the Git Bash 5.2 64 KiB pipe window without deadlocking",
    targetBytes => {
      const { payload, files } = buildExactByteWindowsList(targetBytes);
      const run = runBatchRunner({
        shard: "1/8",
        fileScope: "windows",
        batchSize: "64",
        batchTimeoutSeconds: "10000",
        windowsPayload: `${payload}\n`,
      });
      expect(run.signalCode, run.output).toBeNull();
      expect(run.exitCode, run.output).toBe(0);
      // With no duration table, every file has identical weight so shard 1/8 owns index % 8 === 0.
      const expectedShardFiles = files.filter((_, index) => index % 8 === 0);
      expect(run.output).toContain(`Shard 1/8: ${expectedShardFiles.length} files`);
      expect(run.batches.flat()).toEqual(expectedShardFiles);
    },
    SPAWN_BUDGET_MS,
  );

  test("windows scope stops before running tests when selection is empty or fails", () => {
    const empty = runBatchRunner({ fileScope: "windows", windowsPayload: "" });
    expect(empty.signalCode, empty.output).toBeNull();
    expect(empty.exitCode, empty.output).not.toBe(0);
    expect(empty.batches).toEqual([]);

    const failed = runBatchRunner({
      fileScope: "windows",
      windowsPayload: "tests/alpha.test.ts\n",
      windowsStatus: 3,
    });
    expect(failed.signalCode, failed.output).toBeNull();
    expect(failed.exitCode, failed.output).not.toBe(0);
    expect(failed.batches).toEqual([]);
  }, SPAWN_BUDGET_MS);

  test("isolated manifest parsing rejects producer errors and strips CRLF line endings", () => {
    const failed = runBatchRunner({ manifestPayload: "alpha.test.ts\n", manifestStatus: 19 });
    expect(failed.signalCode, failed.output).toBeNull();
    expect(failed.exitCode, failed.output).not.toBe(0);
    expect(failed.batches).toEqual([]);

    const crlf = runBatchRunner({
      fileScope: "general",
      batchSize: "12",
      manifestPayload: "alpha.test.ts\t300\r\n",
    });
    expect(crlf.signalCode, crlf.output).toBeNull();
    expect(crlf.exitCode, crlf.output).toBe(0);
    expect(crlf.batches).toEqual([["tests/alpha.test.ts"], ["tests/bravo.test.ts", "tests/charlie.test.ts"]]);
  }, SPAWN_BUDGET_MS);

  test("flaky batch repeat parses CRLF failure lists and reports every flaky file without empty entries", () => {
    const run = runBatchRunner({
      fileScope: "general",
      batchSize: "12",
      manifestPayload: "charlie.test.ts\n",
      failuresPayload: "tests/alpha.test.ts\r\n\r\ntests/bravo.test.ts\r\n",
      flakyOnce: true,
    });
    expect(run.signalCode, run.output).toBeNull();
    expect(run.exitCode, run.output).toBe(0);
    expect(run.output).toContain("::warning title=Flaky test::tests/alpha.test.ts failed once and passed");
    expect(run.output).toContain("::warning title=Flaky test::tests/bravo.test.ts failed once and passed");
    const flakyLines = run.summary.split(/\r?\n/).filter(line => line.startsWith("- flaky: "));
    expect(flakyLines).toEqual([
      "- flaky: `tests/alpha.test.ts` passed when batch 1 was repeated",
      "- flaky: `tests/bravo.test.ts` passed when batch 1 was repeated",
    ]);
  }, SPAWN_BUDGET_MS);

  test("run-bun-test-batches.sh avoids here-strings that can self-deadlock Git Bash 5.2", () => {
    const source = readFileSync(RUNNER, "utf8");
    const nonCommentLines = source
      .split(/\r?\n/)
      .filter(line => !/^\s*#/.test(line));
    expect(nonCommentLines.filter(line => line.includes("<<<"))).toEqual([]);
  });
});
