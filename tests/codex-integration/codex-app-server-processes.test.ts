import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import * as childProcess from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveTrustedWindowsPowerShellExe, setTrustedWindowsElevationExecutablesForTests } from "../../src/lib/windows-elevation";
import {
  createWindowsPowerShellFixture,
  probeWindowsPowerShellFixture,
  type WindowsPowerShellFixture,
} from "../helpers/windows-power-shell-fixture";
import * as appServerProcesses from "../../src/codex/app-server-processes";
import {
  afterCatalogWriteHandleAppServers,
  attachStaleAppServerHint,
  CATALOG_STATE_MAX_STALE_MS,
  catalogStateTtlMs,
  collectCodexAppServerCatalogState,
  collectCodexAppServerCatalogStateForRequest,
  formatStaleCodexAppServerWarning,
  isCodexAppServerCommandLine,
  isCodexSessionCommandLine,
  isWindowsCodexCandidateCommandLine,
  listCodexAppServerProcesses,
  listWindowsSnapshots,
  parseWindowsSnapshotOutput,
  resetCodexAppServerCatalogStateCache,
  restartCodexAppServers,
  scanCodexSessionProcesses,
  scanCodexSessionProcessesAsync,
  STALE_CODEX_APP_SERVER_HINT,
  warnIfStaleCodexAppServersAfterStartupWriteAsync,
  WINDOWS_CODEX_BASENAME_CANDIDATE_RE,
} from "../../src/codex/app-server-processes";
import { repoPath } from "../helpers/repo-root";

describe("collectCodexAppServerCatalogState (#857)", () => {
const APP_SERVER_CMD = "/usr/local/bin/codex app-server";

let stallingFakePowerShell: WindowsPowerShellFixture;
beforeAll(async () => {
  stallingFakePowerShell = await createWindowsPowerShellFixture();
});
afterAll(() => stallingFakePowerShell?.cleanup());

  // Both #1852 cases below reach the collector through the real execFile path, and
  // the collector maps any exec failure to `state: "unknown"` with no processes.
  // So a fixture that cannot run produces exactly the assertion failures a
  // synchronous implementation would, and the Windows leg reported the design
  // regression it does not have. This names the real condition instead.
  test("the PowerShell fixture the #1852 cases depend on actually executes", async () => {
    const probe = await probeWindowsPowerShellFixture(stallingFakePowerShell);
    expect(probe.ok, `fake PowerShell fixture at ${stallingFakePowerShell.executable} did not run: ${probe.detail}`).toBe(true);
  });

  test("a hung PowerShell fixture probe is killed at its local deadline", async () => {
    const startedAt = Date.now();
    const probe = await probeWindowsPowerShellFixture(stallingFakePowerShell, 25);
    expect(probe.ok).toBe(false);
    expect(probe.detail).toContain("timed out after 25ms");
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  test("not_running when no app-server process exists", () => {
    const status = collectCodexAppServerCatalogState({
      listSnapshots: () => [],
      catalogMtimeMs: () => 1_000,
    });
    expect(status.state).toBe("not_running");
    expect(status.processes).toEqual([]);
  });

  test("fresh when every app-server started after the catalog changed", () => {
    const status = collectCodexAppServerCatalogState({
      listSnapshots: () => [{ pid: 42, commandLine: APP_SERVER_CMD }],
      readStartMs: () => 2_000,
      catalogMtimeMs: () => 1_000,
    });
    expect(status.state).toBe("fresh");
  });

  test("stale when any app-server predates the catalog mtime", () => {
    const status = collectCodexAppServerCatalogState({
      listSnapshots: () => [
        { pid: 42, commandLine: APP_SERVER_CMD },
        { pid: 43, commandLine: APP_SERVER_CMD },
      ],
      readStartMs: pid => (pid === 42 ? 500 : 3_000),
      catalogMtimeMs: () => 1_000,
    });
    expect(status.state).toBe("stale");
    expect(status.processes).toEqual([
      { pid: 42, startedAtMs: 500 },
      { pid: 43, startedAtMs: 3_000 },
    ]);
  });

  test("unknown when a start time is unreadable, and when the catalog is unreadable", () => {
    const noStart = collectCodexAppServerCatalogState({
      listSnapshots: () => [{ pid: 42, commandLine: APP_SERVER_CMD }],
      readStartMs: () => null,
      catalogMtimeMs: () => 1_000,
    });
    expect(noStart.state).toBe("unknown");

    const noCatalog = collectCodexAppServerCatalogState({
      listSnapshots: () => [{ pid: 42, commandLine: APP_SERVER_CMD }],
      readStartMs: () => 500,
      catalogMtimeMs: () => null,
    });
    expect(noCatalog.state).toBe("unknown");
  });

  test("Windows request collection yields to the event loop while CIM enumeration is slow (#1852)", async () => {
    let releaseSnapshots: ((snapshots: Array<{ pid: number; commandLine: string }>) => void) | undefined;
    const snapshots = new Promise<Array<{ pid: number; commandLine: string }>>(resolve => {
      releaseSnapshots = resolve;
    });
    const collection = collectCodexAppServerCatalogStateForRequest({
      platform: "win32",
      listSnapshotsAsync: () => snapshots,
      readStartMsBatchAsync: async pids => new Map(pids.map(pid => [pid, 2_000])),
      catalogMtimeMs: () => 1_000,
    });

    const first = await Promise.race([
      collection.then(() => "collection"),
      new Promise<"timer">(resolve => setTimeout(() => resolve("timer"), 10)),
    ]);
    expect(first).toBe("timer");

    releaseSnapshots?.([{ pid: 42, commandLine: APP_SERVER_CMD }]);
    await expect(collection).resolves.toMatchObject({ state: "fresh" });
  });

  // The test above injects an ALREADY-async seam, so it stays green whether or not the
  // production default is async: reverting the default to `execFileSync` leaves every
  // assertion in it passing. It describes the intended design without guarding it.
  //
  // The one below guards it. It replaces the *executable* rather than the code under
  // test, so BOTH default PowerShell calls — process enumeration and start-time
  // discovery — run for real through their production wiring. A synchronous
  // implementation parks the event loop for the script's whole duration; an
  // asynchronous one does not. That difference is the entire content of #1852.
  test("the default Windows request path keeps the event loop alive through both PowerShell calls (#1852)", async () => {
    resetCodexAppServerCatalogStateCache();
    setTrustedWindowsElevationExecutablesForTests({ powershell: stallingFakePowerShell.executable });

    // Phase signal instead of a timer count. A callback tally has to pick a threshold
    // between "sync" and "async" observations, and `setInterval` makes no catch-up
    // guarantee — on a loaded runner a correct implementation can dip under any midpoint.
    // This asks a binary question instead: did event-loop work make progress WHILE the
    // child was running? A synchronous exec parks the loop, so the flag stays false no
    // matter how slow or fast the machine is.
    let loopRanDuringExec = false;
    const beat = setInterval(() => { loopRanDuringExec = true; }, 5);
    let status: Awaited<ReturnType<typeof collectCodexAppServerCatalogStateForRequest>>;
    try {
      status = await collectCodexAppServerCatalogStateForRequest({
        platform: "win32",
        catalogMtimeMs: () => 1_000,
        // Only the enumeration is exercised here; the start-time half has its own test.
        readStartMsBatchAsync: async pids => new Map(pids.map(pid => [pid, 2_000])),
      });
    } finally {
      clearInterval(beat);
      setTrustedWindowsElevationExecutablesForTests(null);
      resetCodexAppServerCatalogStateCache();
    }

    // Without this a failed exec ("not_running") would look identical to a fast one.
    expect(status.processes.map(proc => proc.pid)).toEqual([42]);
    expect(loopRanDuringExec).toBe(true);
  });

  // The request path makes TWO PowerShell calls. The test above injects
  // `readStartMsBatchAsync` so it isolates the first one — which means reverting the
  // SECOND to a synchronous read slips past it. That second call is up to five seconds of
  // blocking when an app-server exists, so it needs its own oracle.
  test("the default Windows start-time discovery keeps the event loop alive (#1852)", async () => {
    resetCodexAppServerCatalogStateCache();
    setTrustedWindowsElevationExecutablesForTests({ powershell: stallingFakePowerShell.executable });

    let loopRanDuringExec = false;
    const beat = setInterval(() => { loopRanDuringExec = true; }, 5);
    let status: Awaited<ReturnType<typeof collectCodexAppServerCatalogStateForRequest>>;
    try {
      // No readStartMsBatchAsync override: the default start-time path must run for real.
      status = await collectCodexAppServerCatalogStateForRequest({
        platform: "win32",
        listSnapshotsAsync: async () => [{ pid: 42, commandLine: APP_SERVER_CMD }],
        catalogMtimeMs: () => 1_000,
      });
    } finally {
      clearInterval(beat);
      setTrustedWindowsElevationExecutablesForTests(null);
      resetCodexAppServerCatalogStateCache();
    }

    expect(loopRanDuringExec).toBe(true);
    expect(status).toMatchObject({
      state: "stale",
      processes: [{ pid: 42, startedAtMs: 500 }],
    });
  });

  test("Windows request collection shares one in-flight refresh and its short cache (#1852)", async () => {
    resetCodexAppServerCatalogStateCache();
    let calls = 0;
    let now = 1_000;
    const io = {
      platform: "win32" as const,
      now: () => now,
      listSnapshotsAsync: async () => {
        calls += 1;
        await Bun.sleep(10);
        return [{ pid: 42, commandLine: APP_SERVER_CMD }];
      },
      readStartMsBatchAsync: async (pids: readonly number[]) => new Map(pids.map(pid => [pid, 2_000])),
      catalogMtimeMs: () => 1_000,
    };

    const [first, joined] = await Promise.all([
      collectCodexAppServerCatalogStateForRequest(io),
      collectCodexAppServerCatalogStateForRequest(io),
    ]);
    expect(first.state).toBe("fresh");
    expect(joined).toBe(first);
    expect(calls).toBe(1);

    now += 4_999;
    expect((await collectCodexAppServerCatalogStateForRequest(io)).state).toBe("fresh");
    expect(calls).toBe(1);

    now += 2;
    expect((await collectCodexAppServerCatalogStateForRequest(io)).state).toBe("fresh");
    expect(calls).toBe(2);
    resetCodexAppServerCatalogStateCache();
  });

  test("cache invalidation cannot be undone by an older in-flight Windows refresh (#1852)", async () => {
    resetCodexAppServerCatalogStateCache();
    let calls = 0;
    let releaseFirst: ((snapshots: Array<{ pid: number; commandLine: string }>) => void) | undefined;
    const firstSnapshots = new Promise<Array<{ pid: number; commandLine: string }>>(resolve => {
      releaseFirst = resolve;
    });
    const io = {
      platform: "win32" as const,
      listSnapshotsAsync: async () => {
        calls += 1;
        if (calls === 1) return firstSnapshots;
        return [];
      },
      readStartMsBatchAsync: async (pids: readonly number[]) => new Map(pids.map(pid => [pid, 2_000])),
      catalogMtimeMs: () => 1_000,
    };

    const staleFlight = collectCodexAppServerCatalogStateForRequest(io);
    resetCodexAppServerCatalogStateCache();
    releaseFirst?.([{ pid: 42, commandLine: APP_SERVER_CMD }]);
    // The awaiting request must NOT receive the pre-write `fresh`. It was true
    // before the invalidating write and is false after it, and `fresh` is the one
    // state that authorizes positive model guidance — so handing it back trades the
    // original hang for a wrong answer. `unknown` is what an invalidated
    // observation actually knows, and the guidance path already stays silent on it.
    await expect(staleFlight).resolves.toMatchObject({ state: "unknown" });

    await expect(collectCodexAppServerCatalogStateForRequest(io)).resolves.toMatchObject({
      state: "not_running",
    });
    expect(calls).toBe(2);
    resetCodexAppServerCatalogStateCache();
  });

  test("an invalidated in-flight refresh does not poison the next request (#1852)", async () => {
    // Companion to the case above: degrading the obsolete result to `unknown` must
    // not also suppress the NEXT observation, which is made after the write and is
    // therefore the one the caller should trust.
    resetCodexAppServerCatalogStateCache();
    let calls = 0;
    let releaseFirst: ((snapshots: Array<{ pid: number; commandLine: string }>) => void) | undefined;
    const firstSnapshots = new Promise<Array<{ pid: number; commandLine: string }>>(resolve => {
      releaseFirst = resolve;
    });
    const io = {
      platform: "win32" as const,
      listSnapshotsAsync: async () => {
        calls += 1;
        if (calls === 1) return firstSnapshots;
        return [{ pid: 43, commandLine: APP_SERVER_CMD }];
      },
      readStartMsBatchAsync: async (pids: readonly number[]) => new Map(pids.map(pid => [pid, 2_000])),
      catalogMtimeMs: () => 1_000,
    };

    const obsolete = collectCodexAppServerCatalogStateForRequest(io);
    resetCodexAppServerCatalogStateCache();
    releaseFirst?.([{ pid: 42, commandLine: APP_SERVER_CMD }]);
    await expect(obsolete).resolves.toMatchObject({ state: "unknown" });

    await expect(collectCodexAppServerCatalogStateForRequest(io)).resolves.toMatchObject({
      state: "fresh",
    });
    expect(calls).toBe(2);
    resetCodexAppServerCatalogStateCache();
  });

  test("Windows request collection briefly caches failed CIM enumeration (#1852)", async () => {
    resetCodexAppServerCatalogStateCache();
    let calls = 0;
    let now = 1_000;
    const io = {
      platform: "win32" as const,
      now: () => now,
      listSnapshotsAsync: async () => {
        calls += 1;
        throw new Error("windows_enum_incomplete");
      },
      catalogMtimeMs: () => 1_000,
    };

    await expect(collectCodexAppServerCatalogStateForRequest(io)).resolves.toMatchObject({
      state: "unknown",
    });
    now += 10;
    await expect(collectCodexAppServerCatalogStateForRequest(io)).resolves.toMatchObject({
      state: "unknown",
    });
    // Failure is advisory and fail-closed, but caching it briefly prevents a
    // broken CIM provider from spawning one PowerShell process per request.
    expect(calls).toBe(1);

    now += 241;
    await expect(collectCodexAppServerCatalogStateForRequest(io)).resolves.toMatchObject({
      state: "unknown",
    });
    expect(calls).toBe(2);
    resetCodexAppServerCatalogStateCache();
  });

  test("unrelated processes never enter the comparison", () => {
    const status = collectCodexAppServerCatalogState({
      listSnapshots: () => [
        { pid: 7, commandLine: "node worker.js codex app-server" },
        { pid: 8, commandLine: "/usr/bin/hermes-codex-bridge-mcp" },
      ],
      catalogMtimeMs: () => 1_000,
    });
    expect(status.state).toBe("not_running");
  });

  // The extraction that made the sentinel testable also silently dropped `owner` on
  // its first pass, and nothing failed — the field feeds ownership decisions elsewhere,
  // not the two states these tests assert. Pin the whole parsed row so a refactor of the
  // parse loop cannot quietly lose a field again.
  test("parsed rows keep every field the enumeration reports", () => {
    const rows = parseWindowsSnapshotOutput([
      "4321\tC:\\Program Files\\codex\\codex.exe app-server\tCONTOSO\\jun",
      "",
      "1\tinit\tCONTOSO\\jun",
      "9999\tcodex app-server\t",
    ].join("\r\n"));
    expect(rows).toEqual([
      { pid: 4321, commandLine: "C:\\Program Files\\codex\\codex.exe app-server", owner: "CONTOSO\\jun" },
    ]);
  });

  test("enumeration failure reports unknown, never not_running", () => {
    // On macOS the win32 enumeration path has no powershell.exe → it throws,
    // which must surface as unknown rather than "nothing is running".
    const status = collectCodexAppServerCatalogState({
      platform: process.platform === "win32" ? "linux" : "win32",
      catalogMtimeMs: () => 1_000,
    });
    if (process.platform === "win32") {
      // linux /proc is absent on Windows → same unknown outcome
      expect(status.state).toBe("unknown");
    } else {
      expect(status.state).toBe("unknown");
    }
  });

  test("equal start time and catalog mtime is conservatively stale", () => {
    const status = collectCodexAppServerCatalogState({
      listSnapshots: () => [{ pid: 42, commandLine: APP_SERVER_CMD }],
      readStartMs: () => 1_000,
      catalogMtimeMs: () => 1_000,
    });
    expect(status.state).toBe("stale");
  });
});

describe("Codex app-server process matching (#476)", () => {
  test("matches Codex app-server and code-mode-host command lines", () => {
    expect(isCodexAppServerCommandLine("codex app-server --listen unix:///tmp/codex.sock")).toBe(true);
    expect(isCodexAppServerCommandLine("/usr/local/bin/codex app-server proxy")).toBe(true);
    expect(isCodexAppServerCommandLine("C:\\Users\\a\\AppData\\codex.exe app-server --listen pipe")).toBe(true);
    expect(isCodexAppServerCommandLine("\"C:\\Program Files\\nodejs\\codex.exe\" app-server")).toBe(true);
    expect(isCodexAppServerCommandLine("\"C:\\Program Files\\nodejs\\codex.cmd\" app-server --listen pipe")).toBe(true);
    expect(isCodexAppServerCommandLine("codex --verbose app-server")).toBe(true);
    expect(isCodexAppServerCommandLine("codex-code-mode-host --session 1")).toBe(true);
    expect(isCodexAppServerCommandLine("node /opt/codex-code-mode-host --session 1")).toBe(true);
  });

  /**
   * Reported by a contributor in #2884 with `ps` output from an affected host: once the
   * autostart shim renames the original launcher to `codex.opencodex-real`,
   * `--restart-codex` matched nothing and left app-servers alive on stale catalogs.
   */
  test("matches the .opencodex-real launcher backups the shim creates", () => {
    expect(isCodexAppServerCommandLine("/home/ubuntu/.local/bin/codex.opencodex-real app-server proxy")).toBe(true);
    // The exact command line from the report.
    expect(isCodexAppServerCommandLine(
      "/home/ubuntu/.local/bin/codex.opencodex-real -c features.code_mode_host=true app-server --listen unix://",
    )).toBe(true);
    expect(isCodexAppServerCommandLine("\"C:\\Program Files\\nodejs\\codex.opencodex-real.cmd\" app-server")).toBe(true);
    // findWindowsCodexTargets shims codex.ps1 alongside codex.cmd, so its backup runs too.
    expect(isCodexAppServerCommandLine("\"C:\\Program Files\\nodejs\\codex.opencodex-real.ps1\" app-server")).toBe(true);
    expect(isCodexAppServerCommandLine("node /usr/local/bin/codex.opencodex-real app-server proxy")).toBe(true);

    // Still narrow: the suffix does not turn a subcommand or an argument into a match.
    expect(isCodexAppServerCommandLine("codex.opencodex-real exec 'hello'")).toBe(false);
    expect(isCodexAppServerCommandLine("node worker.js codex.opencodex-real app-server")).toBe(false);
    // A backup name must not be normalised into the target-triple pattern. Stripping the
    // suffix before that test would make this unrelated binary a kill target.
    expect(isCodexAppServerCommandLine("/opt/tools/codex-report-generator-worker.opencodex-real app-server")).toBe(false);
    // No shim installation can produce a .exe backup: Windows refuses to rename a native
    // codex.exe. Matching a name nothing writes only widens what SIGTERM can reach.
    expect(isCodexAppServerCommandLine("C:\\tools\\codex.opencodex-real.exe app-server")).toBe(false);
  });

  /**
   * `--` ends option parsing, so the next word is a TUI prompt rather than a subcommand.
   * `codex -- app-server` opens an interactive session whose first prompt word happens to
   * be "app-server"; matching it sent SIGTERM to a live session. Predates the shim-backup
   * work and applies to every launcher name.
   */
  test("a prompt after -- is not the app-server subcommand", () => {
    expect(isCodexAppServerCommandLine("codex -- app-server")).toBe(false);
    expect(isCodexAppServerCommandLine("/usr/local/bin/codex -- app-server --listen unix://")).toBe(false);
    expect(isCodexAppServerCommandLine("codex.opencodex-real -- app-server")).toBe(false);
    expect(isCodexAppServerCommandLine("codex -c features.x=true -- app-server")).toBe(false);
    expect(isCodexAppServerCommandLine("node /usr/local/bin/codex -- app-server")).toBe(false);
    // The real invocations still match: a global option before the subcommand is ordinary.
    expect(isCodexAppServerCommandLine("codex app-server")).toBe(true);
    expect(isCodexAppServerCommandLine("codex -c features.x=true app-server")).toBe(true);
  });


  test("matches the npm wrapper that supervises the native app-server", () => {
    // The shape that made `ocx sync --restart-codex` report a survivor on Linux. An
    // npm-installed Codex runs as a PAIR: `node /usr/local/bin/codex app-server` and
    // the vendored native binary it spawns. Only the child matched, so SIGTERM went to
    // the child while its supervisor kept the socket. Both halves have to match.
    expect(isCodexAppServerCommandLine("node /usr/local/bin/codex app-server proxy")).toBe(true);
    expect(isCodexAppServerCommandLine(
      "node /usr/local/bin/codex -c features.code_mode_host=true app-server --listen unix://",
    )).toBe(true);
    expect(isCodexAppServerCommandLine("bun /usr/local/bin/codex app-server")).toBe(true);
    // Vite+ runs Bun from a binary named bun.native.
    expect(isCodexAppServerCommandLine("/opt/vite-plus/bun.native /usr/local/bin/codex app-server")).toBe(true);
    expect(isCodexAppServerCommandLine("bun.native /usr/local/bin/codex-code-mode-host")).toBe(true);
    expect(isCodexAppServerCommandLine("bun.native worker.js codex app-server")).toBe(false);

    // The interpreter pair only forms when the codex-shaped token is IMMEDIATELY next.
    // `worker.js` is not codex-shaped, so this stays the unrelated process it always was.
    expect(isCodexAppServerCommandLine("node worker.js codex app-server")).toBe(false);
    // Subcommand discipline survives the slice: `exec` is not `app-server`.
    expect(isCodexAppServerCommandLine("node /usr/local/bin/codex exec 'hello'")).toBe(false);
    // `run` is an npm-script indirection, not the executable.
    expect(isCodexAppServerCommandLine("bun run codex app-server")).toBe(false);
    // Interpreter FLAGS are deliberately unsupported: skipping them generically would
    // mistake an option VALUE for the entrypoint (`node --require codex app-server x.js`).
    expect(isCodexAppServerCommandLine("node --inspect /usr/local/bin/codex app-server")).toBe(false);
  });

  test("matches official platform-baked Codex target-triple basenames", () => {
    expect(isCodexAppServerCommandLine(
      "/opt/codex/codex-x86_64-unknown-linux-musl app-server --listen unix:///tmp/c.sock",
    )).toBe(true);
    expect(isCodexAppServerCommandLine(
      "/Applications/Codex.app/Contents/Resources/codex-aarch64-apple-darwin app-server",
    )).toBe(true);
    expect(isCodexAppServerCommandLine(
      "C:\\Users\\a\\.codex\\bin\\codex-x86_64-pc-windows-msvc.exe app-server --listen pipe",
    )).toBe(true);
    expect(isCodexAppServerCommandLine(
      "\"C:\\Program Files\\Codex\\codex-aarch64-pc-windows-msvc.exe\" app-server",
    )).toBe(true);
    expect(isCodexAppServerCommandLine(
      "codex-x86_64-apple-darwin --profile prod app-server",
    )).toBe(true);
  });

  test("matches app-server after value-taking Codex global options", () => {
    expect(isCodexAppServerCommandLine("codex --enable js_repl app-server")).toBe(true);
    expect(isCodexAppServerCommandLine("codex --enable=js_repl app-server")).toBe(true);
    expect(isCodexAppServerCommandLine("codex --disable multi_agent_v2 app-server --listen unix://x")).toBe(true);
    expect(isCodexAppServerCommandLine("codex --config model=gpt-5.4 app-server")).toBe(true);
    expect(isCodexAppServerCommandLine("codex -c model=gpt-5.4 app-server")).toBe(true);
    expect(isCodexAppServerCommandLine("codex --profile production app-server")).toBe(true);
    expect(isCodexAppServerCommandLine("codex -p production app-server")).toBe(true);
    expect(isCodexAppServerCommandLine("codex -a never app-server")).toBe(true);
    expect(isCodexAppServerCommandLine("codex --ask-for-approval on-request app-server")).toBe(true);
    expect(isCodexAppServerCommandLine("codex --oss --local-provider ollama app-server")).toBe(true);
    expect(isCodexAppServerCommandLine("codex --add-dir /tmp app-server")).toBe(true);
    expect(isCodexAppServerCommandLine(
      "codex --enable js_repl --profile prod -c model=gpt-5.4 app-server --listen stdio://",
    )).toBe(true);
  });

  test("rejects unrelated processes and app-server / code-mode-host only in later arguments", () => {
    expect(isCodexAppServerCommandLine("hermes-codex-bridge-mcp --port 9")).toBe(false);
    expect(isCodexAppServerCommandLine("hermes-codex-x86_64-unknown-linux-gnu app-server")).toBe(false);
    expect(isCodexAppServerCommandLine("node ./opencodex/src/cli/index.ts start")).toBe(false);
    expect(isCodexAppServerCommandLine("opencodex app-server")).toBe(false);
    expect(isCodexAppServerCommandLine("/usr/bin/opencodex app-server")).toBe(false);
    // Broad codex-* tools without a Rust target-triple shape must stay unmatched.
    expect(isCodexAppServerCommandLine("codex-bridge app-server")).toBe(false);
    expect(isCodexAppServerCommandLine("codex-helper-tool app-server")).toBe(false);
    expect(isCodexAppServerCommandLine("codex exec 'hello'")).toBe(false);
    expect(isCodexAppServerCommandLine("codex exec \"debug app-server behavior\"")).toBe(false);
    expect(isCodexAppServerCommandLine("codex exec debug app-server behavior")).toBe(false);
    expect(isCodexAppServerCommandLine("codex exec app-server")).toBe(false);
    expect(isCodexAppServerCommandLine("node worker.js codex app-server")).toBe(false);
    expect(isCodexAppServerCommandLine("something-app-server-without-codex-bin")).toBe(false);
    expect(isCodexAppServerCommandLine("node worker.js codex-code-mode-host")).toBe(false);
    expect(isCodexAppServerCommandLine("bash -c codex-code-mode-host")).toBe(false);
  });

  test("Windows candidate pre-filter matches quoted Install-path executables", () => {
    expect(isWindowsCodexCandidateCommandLine(
      "\"C:\\Program Files\\nodejs\\codex.exe\" app-server",
    )).toBe(true);
    expect(isWindowsCodexCandidateCommandLine(
      "\"C:\\Program Files\\nodejs\\codex.cmd\" app-server --listen pipe",
    )).toBe(true);
    // Closing quote immediately after the executable basename.
    expect(isWindowsCodexCandidateCommandLine("codex.exe\" app-server")).toBe(true);
    expect(isWindowsCodexCandidateCommandLine("codex.cmd' app-server")).toBe(true);
    expect(isWindowsCodexCandidateCommandLine("codex app-server")).toBe(true);
    expect(isWindowsCodexCandidateCommandLine(
      "\"C:\\Program Files\\Codex\\codex-x86_64-pc-windows-msvc.exe\" app-server",
    )).toBe(true);
    expect(isWindowsCodexCandidateCommandLine(
      "C:\\Users\\a\\.codex\\bin\\codex-aarch64-pc-windows-msvc.exe app-server",
    )).toBe(true);
    // Stay narrow: incidental "opencodex" paths must not pay GetOwner.
    expect(isWindowsCodexCandidateCommandLine(
      "node C:\\Users\\a\\opencodex\\src\\cli\\index.ts start",
    )).toBe(false);
    // Shim backups reach GetOwner, in the shape backupPathFor actually writes: the
    // suffix goes after the stem and before the extension.
    expect(isWindowsCodexCandidateCommandLine(
      "\"C:\\Program Files\\nodejs\\codex.opencodex-real.cmd\" app-server",
    )).toBe(true);
    expect(isWindowsCodexCandidateCommandLine(
      "\"C:\\Program Files\\nodejs\\codex.opencodex-real.ps1\" app-server",
    )).toBe(true);
    expect(isWindowsCodexCandidateCommandLine(
      "C:\\Users\\a\\.local\\bin\\codex.opencodex-real app-server",
    )).toBe(true);
    // The reverse ordering is a name nothing produces. Admitting it would pay GetOwner
    // on a process that cannot be a shim backup.
    expect(isWindowsCodexCandidateCommandLine(
      "C:\\x\\codex.opencodex-real-x86_64-pc-windows-msvc.exe app-server",
    )).toBe(false);
    expect(isWindowsCodexCandidateCommandLine("opencodex app-server")).toBe(false);
    expect(isWindowsCodexCandidateCommandLine("hermes-codex-bridge-mcp")).toBe(false);
    expect(isWindowsCodexCandidateCommandLine("hermes-codex-x86_64-pc-windows-msvc.exe")).toBe(false);
    expect(isWindowsCodexCandidateCommandLine("codex-bridge app-server")).toBe(false);
  });

  test("listCodexAppServerProcesses filters injected snapshots", () => {
    const matched = listCodexAppServerProcesses({
      listSnapshots: () => [
        { pid: 11, commandLine: "hermes-codex-bridge-mcp" },
        { pid: 22, commandLine: "codex app-server --listen unix://x" },
        { pid: 22, commandLine: "codex app-server --listen unix://x" },
        { pid: 33, commandLine: "codex-code-mode-host" },
        { pid: 44, commandLine: "codex exec hi" },
        { pid: 55, commandLine: "codex exec \"debug app-server behavior\"" },
        { pid: 66, commandLine: "node worker.js codex-code-mode-host" },
      ],
    });
    expect(matched.map(process => process.pid)).toEqual([22, 33]);
  });

  test("restartCodexAppServers signals all first, shared wait deadline, no SIGKILL", () => {
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const waits: number[] = [];
    const alive = new Set([100, 200]);
    const snapshots = [
      { pid: 100, commandLine: "codex app-server" },
      { pid: 200, commandLine: "codex-code-mode-host" },
    ];
    let now = 1_000;
    const result = restartCodexAppServers(
      snapshots,
      {
        listSnapshots: () => snapshots,
        kill: (pid, signal) => {
          signals.push({ pid, signal });
          if (pid === 100) alive.delete(100);
        },
        isAlive: pid => alive.has(pid),
        waitExit: (pid, timeoutMs) => {
          waits.push(timeoutMs);
          now += 500;
          return !alive.has(pid);
        },
        now: () => now,
      },
    );
    expect(signals).toEqual([
      { pid: 100, signal: "SIGTERM" },
      { pid: 200, signal: "SIGTERM" },
    ]);
    // Shared deadline: second wait gets the remaining budget, not another full 2s.
    expect(waits).toEqual([2_000, 1_500]);
    expect(result.stopped).toEqual([100]);
    expect(result.surviving).toEqual([200]);
    expect(result.failed).toEqual([]);
  });

  test("restartCodexAppServers treats kill-throw on already-dead pid as stopped", () => {
    const result = restartCodexAppServers(
      [{ pid: 9, commandLine: "codex app-server" }],
      {
        listSnapshots: () => [{ pid: 9, commandLine: "codex app-server" }],
        kill: () => {
          throw new Error("ESRCH");
        },
        isAlive: () => false,
        waitExit: () => true,
      },
    );
    expect(result.stopped).toEqual([9]);
    expect(result.failed).toEqual([]);
    expect(result.surviving).toEqual([]);
  });

  test("restartCodexAppServers skips PIDs whose identity changed before signal", () => {
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const result = restartCodexAppServers(
      [{ pid: 42, commandLine: "codex app-server" }],
      {
        listSnapshots: () => [{ pid: 42, commandLine: "vim README.md" }],
        kill: (pid, signal) => {
          signals.push({ pid, signal });
        },
        isAlive: () => true,
        waitExit: () => false,
      },
    );
    expect(signals).toEqual([]);
    expect(result.stopped).toEqual([]);
    expect(result.surviving).toEqual([]);
    expect(result.failed).toEqual([]);
  });

  test("restartCodexAppServers skips recycled PID that matches a different Codex process", () => {
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const result = restartCodexAppServers(
      [{ pid: 42, commandLine: "codex app-server --listen unix://old" }],
      {
        // Same PID, still Codex-shaped, but a different process identity.
        listSnapshots: () => [{ pid: 42, commandLine: "codex-code-mode-host --session 9" }],
        kill: (pid, signal) => {
          signals.push({ pid, signal });
        },
        isAlive: () => true,
        waitExit: () => false,
      },
    );
    expect(signals).toEqual([]);
    expect(result.stopped).toEqual([]);
    expect(result.surviving).toEqual([]);
    expect(result.failed).toEqual([]);
  });

  test("afterCatalogWriteHandleAppServers warns by default and restarts when requested", () => {
    const errors: string[] = [];
    const logs: string[] = [];
    const snapshots = [{ pid: 7, commandLine: "codex app-server --listen unix://x" }];
    const io = {
      listSnapshots: () => snapshots,
      readStartMs: () => 1_000,
      catalogMtimeMs: () => 2_000,
      kill: () => {},
      isAlive: () => false,
      waitExit: () => true,
    };

    const warned = afterCatalogWriteHandleAppServers({
      restart: false,
      log: { log: line => logs.push(String(line)), error: line => errors.push(String(line)) },
      io,
    });
    expect(warned.warned).toBe(true);
    expect(errors[0]).toContain(formatStaleCodexAppServerWarning(warned.processes));
    expect(errors[0]).toContain("ocx sync --restart-codex");

    const restarted = afterCatalogWriteHandleAppServers({
      restart: true,
      log: { log: line => logs.push(String(line)), error: line => errors.push(String(line)) },
      io,
    });
    expect(restarted.warned).toBe(false);
    expect(restarted.restart?.stopped).toEqual([7]);
    expect(logs.some(line => line.includes("Stopping Codex app-server"))).toBe(true);
  });

  test("afterCatalogWriteHandleAppServers warns only for processes proven stale", () => {
    const errors: string[] = [];
    const snapshots = [
      { pid: 7, commandLine: "codex app-server --listen unix://stale" },
      { pid: 8, commandLine: "codex app-server --listen unix://fresh" },
    ];
    const result = afterCatalogWriteHandleAppServers({
      restart: false,
      log: { log: () => {}, error: line => errors.push(String(line)) },
      io: {
        listSnapshots: () => snapshots,
        readStartMs: pid => pid === 7 ? 1_000 : 3_000,
        catalogMtimeMs: () => 2_000,
      },
    });
    expect(result.warned).toBe(true);
    expect(result.processes.map(process => process.pid)).toEqual([7]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("PID: 7");
    expect(errors[0]).not.toContain("8");
  });

  test("afterCatalogWriteHandleAppServers stays quiet for fresh and unknown observations", () => {
    const errors: string[] = [];
    const base = {
      restart: false,
      log: { log: () => {}, error: line => errors.push(String(line)) },
    } as const;
    const fresh = afterCatalogWriteHandleAppServers({
      ...base,
      io: {
        listSnapshots: () => [{ pid: 7, commandLine: "codex app-server --listen unix://fresh" }],
        readStartMs: () => 3_000,
        catalogMtimeMs: () => 2_000,
      },
    });
    const unknown = afterCatalogWriteHandleAppServers({
      ...base,
      io: {
        listSnapshots: () => [{ pid: 8, commandLine: "codex app-server --listen unix://unknown" }],
        readStartMs: () => null,
        catalogMtimeMs: () => 2_000,
      },
    });
    expect(fresh.warned).toBe(false);
    expect(unknown.warned).toBe(false);
    expect(errors).toEqual([]);
  });
});

describe("Codex session process matching (#2811)", () => {
  test("any live codex session counts, regardless of the subcommand", () => {
    expect(isCodexSessionCommandLine("codex")).toBe(true);
    expect(isCodexSessionCommandLine("codex resume --last")).toBe(true);
    expect(isCodexSessionCommandLine("codex exec \"debug app-server behavior\"")).toBe(true);
    // "--" ends option parsing, but the prompt after it is still a live TUI session.
    expect(isCodexSessionCommandLine("codex -- app-server")).toBe(true);
    expect(isCodexSessionCommandLine("codex login")).toBe(true);
    expect(isCodexSessionCommandLine("/usr/local/bin/codex --profile prod")).toBe(true);
    expect(isCodexSessionCommandLine("codex-x86_64-unknown-linux-musl")).toBe(true);
    expect(isCodexSessionCommandLine("codex-code-mode-host --session 1")).toBe(true);
  });

  test("matches the npm wrapper pair and the shim backup sessions", () => {
    expect(isCodexSessionCommandLine("node /usr/local/bin/codex")).toBe(true);
    expect(isCodexSessionCommandLine("bun /usr/local/bin/codex exec hi")).toBe(true);
    expect(isCodexSessionCommandLine("bun.native /usr/local/bin/codex exec hi")).toBe(true);
    expect(isCodexSessionCommandLine("/home/ubuntu/.local/bin/codex.opencodex-real")).toBe(true);
    // A snapshot that reports the executable separately still identifies the session.
    expect(isCodexSessionCommandLine("codex resume --last", "/usr/local/bin/codex")).toBe(true);
  });

  test("codex-shaped names in arguments or unrelated binaries stay unmatched", () => {
    expect(isCodexSessionCommandLine("node worker.js codex")).toBe(false);
    expect(isCodexSessionCommandLine("bash -c codex")).toBe(false);
    expect(isCodexSessionCommandLine("opencodex")).toBe(false);
    expect(isCodexSessionCommandLine("codex-bridge serve")).toBe(false);
    expect(isCodexSessionCommandLine("hermes-codex-x86_64-unknown-linux-gnu")).toBe(false);
    expect(isCodexSessionCommandLine("")).toBe(false);
  });

  function withDarwinProcessFixture(check: (uid: number) => void) {
    const uid = process.getuid!();
    const ps = spyOn(childProcess, "execFileSync").mockImplementation((file, args) => {
      expect(file).toBe("/bin/ps");
      const argv = Array.isArray(args) ? args : [];
      const scoped = argv.includes("-u");
      if (scoped) expect(argv[1]).toBe(String(uid));
      const executable = argv.includes("pid=,comm=");
      if (executable) return (scoped
        ? "321 /usr/local/bin/codex\n"
        : "321 /usr/local/bin/codex\n322 /usr/local/bin/codex\n") as never;
      return (scoped ? "321 /usr/local/bin/codex app-server\n"
        : `321 ${uid} /usr/local/bin/codex app-server\n322 ${uid + 1} /usr/local/bin/codex exec fixture\n`) as never;
    });
    try { check(uid); } finally { ps.mockRestore(); }
  }

  test.skipIf(typeof process.getuid !== "function")("read-only session scan includes other readable users by default", () => {
    withDarwinProcessFixture(() => {
      for (const io of [{ platform: "darwin" as const }, { platform: "darwin" as const, getuid: undefined }]) {
        const scan = scanCodexSessionProcesses(io);
        expect(scan.kind).toBe("observed");
        if (scan.kind === "observed") expect(scan.processes.map(item => item.pid)).toEqual([321, 322]);
      }
    });
  });

  test.skipIf(typeof process.getuid !== "function")("explicit uid scan and kill-path enumeration retain their user boundary", () => {
    withDarwinProcessFixture(uid => {
      const scan = scanCodexSessionProcesses({ platform: "darwin", getuid: () => uid });
      expect(scan.kind).toBe("observed");
      if (scan.kind === "observed") expect(scan.processes.map(item => item.pid)).toEqual([321]);
      expect(listCodexAppServerProcesses({ platform: "darwin" }).map(item => item.pid)).toEqual([321]);
    });
  });

  test("scanCodexSessionProcesses fails closed and dedupes", () => {
    const unavailable = scanCodexSessionProcesses({
      platform: "linux",
      listSnapshots: () => { throw new Error("procfs unreadable"); },
    });
    expect(unavailable.kind).toBe("unavailable");
    const scan = scanCodexSessionProcesses({
      platform: "linux",
      listSnapshots: () => [
        { pid: 11, commandLine: "vim notes.txt" },
        { pid: 12, commandLine: "codex" },
        { pid: 12, commandLine: "codex" },
        { pid: 13, commandLine: "codex app-server" },
      ],
    });
    expect(scan.kind).toBe("observed");
    if (scan.kind === "observed") {
      expect(scan.processes.map(process => process.pid)).toEqual([12, 13]);
    }
  });

  test("scanCodexSessionProcessesAsync prefers the async seam and keeps the fail-closed contract", async () => {
    // The request-path scan must wait on an injected async source rather than a
    // synchronous enumeration, so a stalled process-table read cannot park the loop.
    const unavailable = await scanCodexSessionProcessesAsync({
      platform: "linux",
      listSnapshots: () => [{ pid: 12, commandLine: "codex" }],
      listSnapshotsAsync: async () => { throw new Error("procfs unreadable"); },
    });
    expect(unavailable.kind).toBe("unavailable");
    const scan = await scanCodexSessionProcessesAsync({
      platform: "linux",
      listSnapshots: () => [{ pid: 99, commandLine: "codex" }],
      listSnapshotsAsync: async () => [
        { pid: 11, commandLine: "vim notes.txt" },
        { pid: 12, commandLine: "codex" },
        { pid: 12, commandLine: "codex" },
        { pid: 13, commandLine: "codex exec --json" },
      ],
    });
    expect(scan.kind).toBe("observed");
    if (scan.kind === "observed") {
      // The async source answered (pid 99 was the sync-only decoy) and dedupe holds.
      expect(scan.processes.map(process => process.pid)).toEqual([12, 13]);
    }
  });

  test("scanCodexSessionProcessesAsync falls back to the injected sync seam", async () => {
    const scan = await scanCodexSessionProcessesAsync({
      platform: "linux",
      listSnapshots: () => [{ pid: 21, commandLine: "codex app-server" }],
    });
    expect(scan.kind).toBe("observed");
    if (scan.kind === "observed") expect(scan.processes.map(process => process.pid)).toEqual([21]);
  });
});

describe("CLI /api sync wiring for stale app-servers (#476)", () => {
  const dispatchSource = readFileSync(repoPath("src", "cli", "dispatch.ts"), "utf8");
  const syncSource = readFileSync(repoPath("src", "cli", "sync-command.ts"), "utf8");
  const configRoutesSource = readFileSync(
    repoPath("src", "server", "management", "config-action-routes.ts"),
    "utf8",
  );

  test("ocx sync only handles app-servers after a catalog/cache write and forwards --restart-codex", () => {
    const syncCase = syncSource.slice(syncSource.indexOf("export async function runSyncCommand"), syncSource.indexOf("async function handleConnectedSyncCatalogWrite"));
    expect(syncCase).toContain("readRestartScope(syncArgs");
    expect(syncCase).toContain("synced.catalogWritten || synced.cacheSynced");
    expect(syncCase).toContain("handleRestartScopeAfterWrite");
    expect(syncCase).toContain("handleRestartScopeAfterWrite(restartScope");
    expect(syncCase.indexOf("catalogWritten || synced.cacheSynced"))
      .toBeLessThan(syncCase.indexOf("handleRestartScopeAfterWrite"));
    // No-write path must not call the handler outside the gate.
    const gatedBlock = syncCase.slice(syncCase.indexOf("if (synced.catalogWritten"));
    expect(gatedBlock).toContain("handleRestartScopeAfterWrite");
    expect(syncCase.replace(gatedBlock, "")).not.toContain("handleRestartScopeAfterWrite");
  });

  test("--restart-codex restarts the desktop app on every platform (#2292 follow-up)", () => {
    // This assertion is the inverse of the one it replaces, and deliberately so. The
    // original encoded a consent decision - quitting the app ends live conversations, so
    // --restart-codex promised app-server-only scope and the desktop restart was a
    // separate Windows-only opt-in. That decision was superseded by an explicit
    // maintainer instruction, and the narrow scope did not disappear: it moved to
    // --restart-app-server-only, which is what this now pins.
    for (const [source, name, endMarker] of [[syncSource, "export async function runSyncCommand", "async function handleConnectedSyncCatalogWrite"], [dispatchSource, '"sync-cache": async', "gui: async"]] as const) {
      const handler = source.slice(source.indexOf(name), source.indexOf(endMarker));
      // One reader for every command, so the same flag cannot mean different things in
      // sync, sync-cache and catalog pull.
      expect(handler).toContain("readRestartScope(");
      expect(handler).toContain("handleRestartScopeAfterWrite(restartScope");
      // The app-server pass and the desktop restart are no longer two independent
      // decisions at the call site; they are one scope computed once.
      expect(handler).not.toContain('includes("--restart-desktop-app")');
      // Still gated behind a real catalog or cache write.
      const gateAt = Math.min(
        ...[handler.indexOf("synced.catalogWritten"), handler.indexOf("invalidated.kind")]
          .filter(index => index >= 0),
      );
      expect(gateAt).toBeGreaterThanOrEqual(0);
      expect(gateAt).toBeLessThan(handler.indexOf("handleRestartScopeAfterWrite(restartScope"));
    }
  });

  test("only --restart-app-server-only leaves the desktop app running", () => {
    const scopeSource = readFileSync(repoPath("src", "cli", "restart-scope.ts"), "utf-8");
    // The narrow scope wins a conflict. Losing live conversations is unrecoverable and a
    // stale model picker is not, so a user who asked for app-server-only keeps them even
    // if another flag says otherwise.
    expect(scopeSource).toContain('includes("--restart-app-server-only")');
    expect(scopeSource).toMatch(/if \(appServerOnly\) return \{ appServers: true, desktopApp: false \}/);
    expect(scopeSource).toMatch(/if \(restartCodex \|\| legacyDesktop\) return \{ appServers: true, desktopApp: true \}/);
    // The deprecated alias still works and says so.
    expect(scopeSource).toContain("--restart-desktop-app is deprecated");
  });

  test("ocx sync-cache only handles app-servers after a successful models_cache write", () => {
    const syncCacheCase = dispatchSource.slice(
      dispatchSource.indexOf('"sync-cache": async'),
      dispatchSource.indexOf("gui: async"),
    );
    // The cache write now happens under the catalog serialization lock K, so the
    // gate reads the permitted writer's outcome instead of a bare boolean call.
    // The property under test is unchanged: app-servers are touched only after a
    // write actually landed, never on a refused/failed serialization attempt.
    expect(syncCacheCase).toContain("withCatalogWriteSerialization");
    // #1931: explicit sync-cache refreshes even when injection is OFF (side profiles).
    expect(syncCacheCase).toContain("invalidateCodexModelsCacheWithPermitOutcome(permit, owningCodexHome, { allowWhenDesiredDisabled: true })");
    const gate = 'if (invalidated.kind === "completed" && invalidated.value === "written")';
    expect(syncCacheCase).toContain(gate);
    expect(syncCacheCase).toContain("handleRestartScopeAfterWrite");
    expect(syncCacheCase.indexOf(gate))
      .toBeLessThan(syncCacheCase.indexOf("handleRestartScopeAfterWrite"));
    const gatedBlock = syncCacheCase.slice(syncCacheCase.indexOf(gate));
    expect(gatedBlock).toContain("handleRestartScopeAfterWrite");
    expect(syncCacheCase.replace(gatedBlock, "")).not.toContain("afterCatalogWriteHandleAppServers");
  });

  test("POST /api/sync attaches staleAppServerHint only after a write and never enumerates processes", () => {
    const syncHandler = configRoutesSource.slice(
      configRoutesSource.indexOf('url.pathname === "/api/sync"'),
      configRoutesSource.indexOf('url.pathname === "/api/update/run"'),
    );
    expect(syncHandler).toContain("attachStaleAppServerHint(result)");
    expect(syncHandler).not.toContain("listCodexAppServerProcesses");
    expect(syncHandler).not.toContain("afterCatalogWriteHandleAppServers");
    expect(STALE_CODEX_APP_SERVER_HINT).toContain("ocx sync --restart-codex");
  });

  test("no-write sync responses omit staleAppServerHint", () => {
    const omitted = attachStaleAppServerHint({
      ok: true,
      catalogWritten: false,
      cacheSynced: false,
      message: "noop",
    });
    expect(omitted).toEqual({
      ok: true,
      catalogWritten: false,
      cacheSynced: false,
      message: "noop",
    });
    expect("staleAppServerHint" in omitted).toBe(false);
  });

  test("successful catalog or cache writes include the shared staleAppServerHint", () => {
    expect(attachStaleAppServerHint({
      ok: true,
      catalogWritten: true,
      cacheSynced: false,
    }).staleAppServerHint).toBe(STALE_CODEX_APP_SERVER_HINT);

    expect(attachStaleAppServerHint({
      ok: true,
      catalogWritten: false,
      cacheSynced: true,
    }).staleAppServerHint).toBe(STALE_CODEX_APP_SERVER_HINT);

    expect(attachStaleAppServerHint({
      ok: true,
      catalogWritten: true,
      cacheSynced: true,
    }).staleAppServerHint).toBe(STALE_CODEX_APP_SERVER_HINT);
  });
});

describe("process utility invocation source guards", () => {
  const processSource = readFileSync(
    repoPath("src", "codex", "app-server-processes.ts"),
    "utf8",
  );

  test("pins every Darwin ps invocation to the system binary", () => {
    expect(processSource.match(/execFileSync\(\s*["']\/bin\/ps["']/g) ?? []).toHaveLength(6);
    expect(processSource).not.toMatch(/execFileSync\(\s*["']ps["']/);
  });
});

describe("Windows Win32_Process owner enumeration (#476)", () => {
  const processSource = readFileSync(
    repoPath("src", "codex", "app-server-processes.ts"),
    "utf8",
  );

  test("PowerShell uses Invoke-CimMethod GetOwner and fails closed on ReturnValue", () => {
    expect(processSource).toContain(
      "Invoke-CimMethod -InputObject $_ -MethodName GetOwner -ErrorAction Stop",
    );
    expect(processSource).toContain("$o.ReturnValue -ne 0");
    expect(processSource).toContain(".join(\"\\n\")");
    expect(processSource).not.toMatch(/\$o=\$_\.GetOwner\(\)/);
    // Shared candidate regex (optional closing quote after basename) drives -match.
    expect(processSource).toContain("WINDOWS_CODEX_BASENAME_CANDIDATE_RE.source");
    expect(processSource).toContain("powerShellSingleQuotedIgnoreCaseMatch");
    expect(WINDOWS_CODEX_BASENAME_CANDIDATE_RE.source).toContain("['\"]?");
  });

  // The top-level Get-CimInstance sits under `$ErrorActionPreference='SilentlyContinue'`.
  // If it fails without `-ErrorAction Stop` and an outer catch, it emits nothing at all —
  // which is byte-identical to a healthy machine running no Codex process. The existing
  // coverage drives a *throwing* enumerator (by swapping `platform` so the real one fails
  // on a missing binary); the path below is the one that returns cleanly empty, and it is
  // the one that used to launder "we could not look" into "nothing is running".
  test("a top-level CIM failure emits the sentinel, so an empty read is never not_running", () => {
    const psCommand = { value: "" };
    expect(() => listWindowsSnapshots((command) => {
      psCommand.value = command;
      // What PowerShell actually prints when the outer catch fires.
      return "__OCX_ENUM_INCOMPLETE__\n";
    })).toThrow("windows_enum_incomplete");

    // The guard has to be on the top-level query itself, not only per-process.
    expect(psCommand.value).toContain("Get-CimInstance Win32_Process -ErrorAction Stop");
    expect(psCommand.value).toContain("} catch { \"__OCX_ENUM_INCOMPLETE__\" }");

    // And the collector must turn that throw into unknown, never not_running.
    const status = collectCodexAppServerCatalogState({
      listSnapshots: () => listWindowsSnapshots(() => "__OCX_ENUM_INCOMPLETE__\n"),
      catalogMtimeMs: () => 1_000,
    });
    expect(status.state).toBe("unknown");
  });

  test("shared token SID fragments build in-memory P/Invoke, bind creation time, and close handles", () => {
    const tokenType = appServerProcesses.WINDOWS_TOKEN_TYPE_POWERSHELL;
    const tokenSid = appServerProcesses.WINDOWS_TOKEN_SID_POWERSHELL;
    expect(typeof tokenType).toBe("string");
    expect(typeof tokenSid).toBe("string");
    expect(tokenType).toContain("DefineDynamicAssembly");
    expect(tokenType).toContain("DefinePInvokeMethod");
    expect(tokenType).not.toContain("Add-Type");
    expect(tokenType).toContain("OpenProcess");
    expect(tokenType).toContain("OpenProcessToken");
    expect(tokenType).toContain("GetProcessTimes");
    expect(tokenType).toContain("CloseHandle");
    expect(tokenSid).toMatch(/OpenProcess\(0x1000\s*,\s*\$false/);
    expect(tokenSid).toMatch(/OpenProcessToken\([^)]*,\s*8\s*,/);
    expect(tokenSid).toContain("GetProcessTimes");
    expect(tokenSid).toContain("CreationDate");
    expect(tokenSid).toContain("$reused");
    expect(tokenSid).toContain("finally");
    expect(tokenSid).toContain("FreeHGlobal");
    expect(tokenSid).toContain("CloseHandle");
    expect(tokenSid).toContain("WindowsIdentity");
  });

  test("app-server snapshot script uses the shared token SID fast path with unchanged GetOwner fallback", () => {
    let psCommand = "";
    listWindowsSnapshots(command => { psCommand = command; return ""; });
    const tokenType = appServerProcesses.WINDOWS_TOKEN_TYPE_POWERSHELL;
    const tokenSid = appServerProcesses.WINDOWS_TOKEN_SID_POWERSHELL;
    expect(psCommand).toContain(tokenType);
    expect(psCommand).toContain(tokenSid);
    expect(psCommand).toMatch(/\$mySid\s*=\s*\$id\.User\.Value/);
    expect(psCommand).toContain("$sid -ne $mySid");
    expect(psCommand).toContain("$owner=$me");
    expect(psCommand).toContain("if($reused){return}");
    expect(psCommand).toContain("Invoke-CimMethod -InputObject $_ -MethodName GetOwner -ErrorAction Stop");
    expect(psCommand).toContain("if($null -eq $o -or $o.ReturnValue -ne 0 -or [string]::IsNullOrWhiteSpace($o.User)){\"__OCX_ENUM_INCOMPLETE__\"; return}");
    expect(psCommand).toContain("Get-CimInstance Win32_Process -ErrorAction Stop");
    expect(psCommand).toContain("} catch { \"__OCX_ENUM_INCOMPLETE__\" }");
    expect(psCommand).not.toContain("Add-Type");
    // Windows PowerShell command lines must stay inside the 8191-character cmd limit.
    expect(psCommand.length).toBeLessThanOrEqual(8_191);
  });

  test("a clean empty read still means not_running", () => {
    // The other half of the contract: no sentinel, no rows, nothing wrong — the
    // sentinel must not make every quiet machine look unreadable.
    expect(listWindowsSnapshots(() => "")).toEqual([]);
    expect(parseWindowsSnapshotOutput("")).toEqual([]);
    const status = collectCodexAppServerCatalogState({
      listSnapshots: () => listWindowsSnapshots(() => ""),
      catalogMtimeMs: () => 1_000,
    });
    expect(status.state).toBe("not_running");
  });

  function withCodexIntegrationChild(run: (pid: number) => void): void {
    // Keep a live process whose CommandLine contains a Codex basename token.
    const child = spawn(
      resolveTrustedWindowsPowerShellExe(),
      [
        "-NoProfile", "-NoLogo", "-NonInteractive",
        "-Command",
        "Start-Sleep -Seconds 90 # codex app-server integration-probe",
      ],
      { stdio: "ignore", windowsHide: true },
    );
    try {
      expect(child.pid).toBeGreaterThan(1);
      run(child.pid!);
    } finally {
      try {
        child.kill();
      } catch {
        /* already exited */
      }
    }
  }

  function runRealWindowsSnapshotScript(
    pid: number,
    transform: (script: string) => string,
    deadline: number,
  ): ReturnType<typeof listWindowsSnapshots> {
    return listWindowsSnapshots(psCommand => {
      const query = "Get-CimInstance Win32_Process -ErrorAction Stop";
      expect(psCommand).toContain(query);
      const fixtureCommand = transform(psCommand.replace(query,
        `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction Stop`));
      const executable = resolveTrustedWindowsPowerShellExe();
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) throw new Error("native enumeration fixture deadline expired");
      return execFileSync(
        executable,
        ["-NoProfile", "-NoLogo", "-NonInteractive", "-Command", fixtureCommand],
        { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: Math.min(45_000, remaining), windowsHide: true },
      );
    });
  }

  function enumerateIntegrationChild(
    pid: number,
    deadline: number,
    transform: (script: string) => string = script => script,
  ): ReturnType<typeof listWindowsSnapshots> {
    const enumerate = () => runRealWindowsSnapshotScript(pid, transform, deadline);
    const snapshots = enumerate();
    if (snapshots.some(snapshot => snapshot.pid === pid) || performance.now() >= deadline) return snapshots;
    // Only a successful scan missing this PID is retried; errors propagate.
    // Both scans and the visibility delay share the same monotonic budget.
    Bun.sleepSync(Math.min(250, Math.max(0, Math.floor(deadline - performance.now()))));
    return performance.now() < deadline ? enumerate() : snapshots;
  }

  test.skipIf(process.platform !== "win32")(
    "listWindowsSnapshots returns a current-user Codex-shaped process via real PowerShell enumeration",
    () => {
      // This verifies native enumeration, not the product's 8s latency bound.
      // Limit the native query to this fixture; host job count must not set its cost.
      // Keep the trusted executable, owner/candidate checks and parser unchanged;
      // the fixture's explicit finally owns its lifetime, and lookup errors propagate.
      withCodexIntegrationChild(pid => {
        const deadline = performance.now() + 55_000;
        const snapshots = enumerateIntegrationChild(pid, deadline);
        const match = snapshots.find(snapshot => snapshot.pid === pid);
        expect(match).toBeDefined();
        expect(match!.owner).toMatch(/\\/);
        expect(match!.commandLine.toLowerCase()).toContain("codex app-server");
        expect(snapshots.every(snapshot => (snapshot.owner?.trim().length ?? 0) > 0)).toBe(true);
      });
    },
    { timeout: 60_000 },
  );

  test.skipIf(process.platform !== "win32")(
    "real PowerShell admits a live same-SID token without GetOwner, forces both fallback paths, and rejects foreign/reused PIDs",
    () => {
      withCodexIntegrationChild(pid => {
        const deadline = performance.now() + 55_000;
        const forbidGetOwner = (script: string) =>
          "function Invoke-CimMethod { throw 'GetOwner must not run on the readable token path' }\n" + script;

        // Token path alone: a readable same-SID token admits the live PID and GetOwner fails hard if called.
        const tokenOnly = enumerateIntegrationChild(pid, deadline, forbidGetOwner);
        expect(tokenOnly.some(snapshot => snapshot.pid === pid)).toBe(true);

        // GetOwner fallback alone: the in-memory type never builds, so only Invoke-CimMethod can answer.
        const fallbackOnly = enumerateIntegrationChild(pid, deadline, script =>
          script.replace(appServerProcesses.WINDOWS_TOKEN_TYPE_POWERSHELL, "$tok=$null"));
        expect(fallbackOnly.some(snapshot => snapshot.pid === pid)).toBe(true);

        // A readable foreign SID is excluded and never falls back to GetOwner.
        const foreign = enumerateIntegrationChild(pid, deadline, script =>
          forbidGetOwner(script.replace(/\$mySid\s*=\s*\$id\.User\.Value/, "$mySid='S-1-5-21-0-0-0-0'")));
        expect(foreign.some(snapshot => snapshot.pid === pid)).toBe(false);

        // A token opened for a reused PID whose creation time disagrees with the CIM row is skipped.
        const reused = enumerateIntegrationChild(pid, deadline, script => {
          const synthetic = `@([pscustomobject]@{ ProcessId=${pid}; CreationDate=[datetime]'2000-01-01T00:00:00Z'; CommandLine='codex app-server reused-pid' })`;
          return forbidGetOwner(script.replace(
            "Get-CimInstance Win32_Process -ErrorAction Stop",
            synthetic,
          ).replace(
            `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction Stop`,
            synthetic,
          ));
        });
        expect(reused.some(snapshot => snapshot.pid === pid)).toBe(false);

        // Dual failure still emits the incomplete sentinel, never a silent empty/partial result.
        expect(() => runRealWindowsSnapshotScript(pid, script =>
          forbidGetOwner(script.replace(appServerProcesses.WINDOWS_TOKEN_TYPE_POWERSHELL, "$tok=$null")), deadline))
          .toThrow("windows_enum_incomplete");
      });
    },
    { timeout: 90_000 },
  );
});

/*
 * #1046. Service startup rewrites the catalog and the models cache while an
 * app-server that booted earlier keeps its own in-memory model list, so the
 * picker shows a roster that no longer exists on disk. The startup path warns;
 * it must never signal, because a boot is not a user consenting to have an
 * in-flight turn interrupted.
 */
describe("Codex app-server startup warning (#1046)", () => {
  const APP_SERVER_CMD = "/usr/local/bin/codex app-server";
  const collectErrors = () => {
    const errors: string[] = [];
    return { log: { error: (m?: unknown) => { errors.push(String(m)); } }, errors };
  };

  test("startup awaits the asynchronous warning after a catalog or cache write", () => {
    const cli = readFileSync(repoPath("src/cli/index.ts"), "utf8");
    const gate = cli.indexOf("if (consumeStartupCacheInvalidationWrite()");
    expect(gate).toBeGreaterThan(-1);
    expect(cli.slice(gate, cli.indexOf("\n  }", gate))).toContain("await warnIfStaleCodexAppServersAfterStartupWriteAsync(");
  });

  test("Windows startup yields during discovery and warns once for a newly stale app-server", async () => {
    const { log, errors } = collectErrors();
    const snapshots = [{ pid: 4242, commandLine: APP_SERVER_CMD }];
    const pending = Promise.withResolvers<typeof snapshots>();
    let written = false;
    const signals: number[] = [];
    const io = {
      platform: "win32" as const,
      listSnapshots: () => { throw new Error("synchronous scan"); },
      listSnapshotsAsync: async () => written ? pending.promise : snapshots,
      readStartMsBatchAsync: async (pids: readonly number[]) => new Map(pids.map(pid => [pid, 1_000])),
      catalogMtimeMs: () => written ? 2_000 : 500,
      kill: (pid: number) => { signals.push(pid); },
    };
    expect((await collectCodexAppServerCatalogStateForRequest(io)).state).toBe("fresh");
    written = true;
    const warning = warnIfStaleCodexAppServersAfterStartupWriteAsync({ log, io });
    expect(await Promise.race([warning, Bun.sleep(0).then(() => "timer")])).toBe("timer");
    pending.resolve(snapshots);
    expect(await warning).toEqual({ warned: true });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("4242");
    expect(signals).toEqual([]);
  });

  test("warns when an app-server predates the catalog write", async () => {
    const { log, errors } = collectErrors();
    const result = await warnIfStaleCodexAppServersAfterStartupWriteAsync({
      log,
      io: {
        listSnapshots: () => [{ pid: 4242, commandLine: APP_SERVER_CMD }],
        readStartMs: () => 1_000,
        catalogMtimeMs: () => 2_000,
      },
    });
    expect(result.warned).toBe(true);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("4242");
  });

  test("stays quiet for fresh, not_running, and unknown", async () => {
    const fresh = collectErrors();
    await expect(warnIfStaleCodexAppServersAfterStartupWriteAsync({
      log: fresh.log,
      io: {
        listSnapshots: () => [{ pid: 1, commandLine: APP_SERVER_CMD }],
        readStartMs: () => 3_000,
        catalogMtimeMs: () => 1_000,
      },
    })).resolves.toEqual({ warned: false });

    const none = collectErrors();
    await expect(warnIfStaleCodexAppServersAfterStartupWriteAsync({
      log: none.log,
      io: { listSnapshots: () => [], catalogMtimeMs: () => 1_000 },
    })).resolves.toEqual({ warned: false });

    const unknown = collectErrors();
    await expect(warnIfStaleCodexAppServersAfterStartupWriteAsync({
      log: unknown.log,
      io: {
        listSnapshots: () => [{ pid: 2, commandLine: APP_SERVER_CMD }],
        readStartMs: () => null,
        catalogMtimeMs: () => 1_000,
      },
    })).resolves.toEqual({ warned: false });

    expect([...fresh.errors, ...none.errors, ...unknown.errors]).toEqual([]);
  });

  test("a defaulted read is memoized, and invalidation is what clears it", async () => {
    const realDateNow = Date.now;
    Date.now = () => 1_000;
    try {
      resetCodexAppServerCatalogStateCache();
      const first = collectCodexAppServerCatalogState();
      const second = collectCodexAppServerCatalogState();
      // Same object identity: the second call served the memo rather than recomputing.
      expect(second).toBe(first);

      // Injected discovery bypasses the default memo. Only startup's invalidation can clear it.
      await warnIfStaleCodexAppServersAfterStartupWriteAsync({ io: { listSnapshots: () => [] } });
      expect(collectCodexAppServerCatalogState()).not.toBe(first);
    } finally {
      Date.now = realDateNow;
      resetCodexAppServerCatalogStateCache();
    }
  });

  /*
   * An `unknown` reading is a failure to observe, not an observation. Serving it for
   * the full window means one transient enumeration failure suppresses guidance for
   * every call in that window and the retry that would have succeeded never runs.
   *
   * The default collector and the asynchronous Windows collector share this policy.
   */
  test("an unknown reading is cached far more briefly than a real one", () => {
    expect(catalogStateTtlMs("unknown")).toBeLessThan(catalogStateTtlMs("fresh"));
    expect(catalogStateTtlMs("unknown")).toBeLessThan(catalogStateTtlMs("not_running"));
    expect(catalogStateTtlMs("fresh")).toBe(catalogStateTtlMs("stale"));
    expect(catalogStateTtlMs("unknown")).toBeGreaterThan(0);
  });

  /*
   * The assertion that would catch a future refactor pointing startup at
   * `afterCatalogWriteHandleAppServers({ restart: true })`, which SIGTERMs matching
   * processes and says so in its own log line.
   */
  test("never signals a process", async () => {
    const killed: number[] = [];
    const result = await warnIfStaleCodexAppServersAfterStartupWriteAsync({
      io: {
        listSnapshots: () => [{ pid: 999, commandLine: APP_SERVER_CMD }],
        readStartMs: () => 1_000,
        catalogMtimeMs: () => 2_000,
        kill: pid => { killed.push(pid); },
      },
    });
    expect(result.warned).toBe(true);
    expect(killed).toEqual([]);
  });

  test("a discovery failure is swallowed so startup still comes up", async () => {
    const { log, errors } = collectErrors();
    await expect(warnIfStaleCodexAppServersAfterStartupWriteAsync({
      log,
      io: { listSnapshots: () => { throw new Error("ps unavailable"); } },
    })).resolves.toEqual({ warned: false });
    await expect(warnIfStaleCodexAppServersAfterStartupWriteAsync({
      log,
      io: { platform: "win32", listSnapshotsAsync: async () => { throw new Error("PowerShell unavailable"); } },
    })).resolves.toEqual({ warned: false });
    expect(errors).toEqual([]);
  });
});

describe("platform termination ladder", () => {
  const target = { pid: 4242, commandLine: "/opt/codex app-server" };
  const snapshots = () => [{ pid: 4242, commandLine: "/opt/codex app-server" }];

  // The Windows branch is driven by an injected platform, so the resolver cannot
  // assert a real System32 path on this host. Override it exactly as the
  // elevation suite does rather than loosening the production resolver.
  beforeEach(() => {
    setTrustedWindowsElevationExecutablesForTests({
      taskkill: "C:\\Windows\\System32\\taskkill.exe",
    });
  });
  afterEach(() => setTrustedWindowsElevationExecutablesForTests(null));

  test("Windows uses taskkill /T /F and never falls through to a signal", () => {
    // process.kill(SIGTERM) on Windows is already an unconditional terminate of
    // one process; /T adds the child cleanup it lacks.
    const execCalls: Array<{ file: string; args: readonly string[] }> = [];
    const signals: number[] = [];
    restartCodexAppServers([target], {
      platform: "win32",
      listSnapshots: snapshots,
      execFile: (file, args) => { execCalls.push({ file, args }); },
      processKill: pid => { signals.push(pid); },
      isAlive: () => false,
      waitExit: () => true,
    });

    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]!.args).toEqual(["/PID", "4242", "/T", "/F"]);
    expect(execCalls[0]!.file.toLowerCase()).toContain("taskkill");
    expect(signals).toEqual([]);
  });

  test("a failing taskkill falls back to the previous behavior", () => {
    // The branch that keeps a Windows regression from being worse than the code
    // it replaced.
    const signals: Array<{ pid: number; signal: string }> = [];
    restartCodexAppServers([target], {
      platform: "win32",
      listSnapshots: snapshots,
      execFile: () => { throw new Error("taskkill unavailable"); },
      processKill: (pid, signal) => { signals.push({ pid, signal }); },
      isAlive: () => false,
      waitExit: () => true,
    });

    expect(signals).toEqual([{ pid: 4242, signal: "SIGTERM" }]);
  });

  test("Linux keeps SIGTERM only, with no exec and no SIGKILL", () => {
    // procfs enumeration is the Linux path; termination must stay unchanged
    // there, because a second harder signal asks a consent a click did not give.
    const execCalls: string[] = [];
    const signals: Array<{ pid: number; signal: string }> = [];
    restartCodexAppServers([target], {
      platform: "linux",
      listSnapshots: snapshots,
      execFile: file => { execCalls.push(file); },
      processKill: (pid, signal) => { signals.push({ pid, signal }); },
      isAlive: () => false,
      waitExit: () => true,
    });

    expect(execCalls).toEqual([]);
    expect(signals).toEqual([{ pid: 4242, signal: "SIGTERM" }]);
    expect(signals.some(entry => entry.signal === "SIGKILL")).toBe(false);
  });

  test("macOS behaves like Linux", () => {
    const execCalls: string[] = [];
    const signals: Array<{ pid: number; signal: string }> = [];
    restartCodexAppServers([target], {
      platform: "darwin",
      listSnapshots: snapshots,
      execFile: file => { execCalls.push(file); },
      processKill: (pid, signal) => { signals.push({ pid, signal }); },
      isAlive: () => false,
      waitExit: () => true,
    });

    expect(execCalls).toEqual([]);
    expect(signals).toEqual([{ pid: 4242, signal: "SIGTERM" }]);
  });
});

describe("request-path catalog state serves stale while revalidating (#2499)", () => {
  // The suite's other command-line fixture is scoped to its own describe block.
  const APP_SERVER_COMMAND_LINE = "/usr/local/bin/codex app-server";
  const APP_SERVER = [{ pid: 42, commandLine: APP_SERVER_COMMAND_LINE }];

  /**
   * A probe that never settles on its own. Every test here needs to observe what a
   * caller gets back WHILE an enumeration is still running, which is the whole point:
   * on Windows this probe costs ~0.4s per candidate process and routinely outlives
   * the 5s TTL, so before this change one turn per window paid for it on the request
   * path.
   */
  function makeIo(clock: { ms: number }) {
    const releases: Array<(snapshots: Array<{ pid: number; commandLine: string }>) => void> = [];
    const io = {
      platform: "win32" as const,
      now: () => clock.ms,
      listSnapshotsAsync: () =>
        new Promise<Array<{ pid: number; commandLine: string }>>(resolve => {
          releases.push(resolve);
        }),
      readStartMsBatchAsync: async (pids: number[]) => new Map(pids.map(pid => [pid, 2_000] as const)),
      catalogMtimeMs: () => 1_000,
    };
    return { io, releases, enumerations: () => releases.length };
  }

  /**
   * Yield until the released refresh has stored its result, or give up loudly.
   *
   * A fixed sleep would be a bet on how many turns the refresh's continuation
   * needs, and losing that bet on a slow runner looks like a product bug rather
   * than a slow machine. This waits for the condition instead of for a duration.
   */
  async function drainUntil(predicate: () => boolean, what: string) {
    for (let attempt = 0; attempt < 1_000; attempt += 1) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    throw new Error(`timed out waiting for ${what}`);
  }
  /** Did *promise* settle without the pending probe being released? */
  async function settledWithoutTheProbe<T>(promise: Promise<T> | T): Promise<T | "waited"> {
    return Promise.race([
      Promise.resolve(promise),
      new Promise<"waited">(resolve => setTimeout(() => resolve("waited"), 25)),
    ]);
  }

  beforeEach(() => {
    resetCodexAppServerCatalogStateCache();
  });

  test("the first turn waits, later turns do not, and N turns cost one enumeration", async () => {
    const clock = { ms: 1_000_000 };
    const { io, releases, enumerations } = makeIo(clock);

    // Cold: nothing cached, so this one has to wait for the probe.
    const cold = collectCodexAppServerCatalogStateForRequest(io);
    expect(await settledWithoutTheProbe(cold)).toBe("waited");
    releases[0]([...APP_SERVER]);
    await expect(cold).resolves.toMatchObject({ state: "fresh" });
    expect(enumerations()).toBe(1);

    // Past the TTL. The reading is expired, and the refresh it triggers is still
    // running -- the caller must get the previous reading now, not wait for it.
    clock.ms += catalogStateTtlMs("fresh") + 1;
    const warm = collectCodexAppServerCatalogStateForRequest(io);
    expect(await settledWithoutTheProbe(warm)).toMatchObject({ state: "fresh" });
    expect(enumerations()).toBe(2);

    // Three more turns while that refresh is still in flight: still served, and the
    // in-flight dedup means none of them starts another enumeration.
    for (let turn = 0; turn < 3; turn += 1) {
      clock.ms += 10;
      const next = collectCodexAppServerCatalogStateForRequest(io);
      expect(await settledWithoutTheProbe(next)).toMatchObject({ state: "fresh" });
    }
    expect(enumerations()).toBe(2);
  });

  test("the refresh it triggers is what makes the next reading current", async () => {
    const clock = { ms: 2_000_000 };
    const { io, releases } = makeIo(clock);

    const cold = collectCodexAppServerCatalogStateForRequest(io);
    releases[0]([...APP_SERVER]);
    await expect(cold).resolves.toMatchObject({ state: "fresh" });

    clock.ms += catalogStateTtlMs("fresh") + 1;
    // Served from the expired entry, and the refresh that call started is what the
    // rest of this test is about.
    const served = collectCodexAppServerCatalogStateForRequest(io);
    expect(await settledWithoutTheProbe(served)).toMatchObject({ state: "fresh" });

    // The background refresh finds the machine empty now.
    let refreshed = false;
    served.then(() => {}).catch(() => {});
    releases[1]([]);
    // The refresh has landed once a read at the same instant reports the new
    // state; before that it still answers from the entry it is replacing.
    await drainUntil(() => {
      void collectCodexAppServerCatalogStateForRequest(io).then(seen => {
        if (seen.state === "not_running") refreshed = true;
      });
      return refreshed;
    }, "the background refresh to store not_running");

    // Served from the refreshed entry, still without waiting.
    clock.ms += 1;
    const after = collectCodexAppServerCatalogStateForRequest(io);
    expect(await settledWithoutTheProbe(after)).toMatchObject({ state: "not_running" });
  });

  test("a reading older than the bound is not served -- the caller waits for a real one", async () => {
    const clock = { ms: 3_000_000 };
    const { io, releases } = makeIo(clock);

    const cold = collectCodexAppServerCatalogStateForRequest(io);
    releases[0]([...APP_SERVER]);
    await expect(cold).resolves.toMatchObject({ state: "fresh" });

    // One tick inside the bound, which runs from expiry rather than from when the
    // reading was taken: still served, still without waiting.
    clock.ms += catalogStateTtlMs("fresh") + CATALOG_STATE_MAX_STALE_MS - 1;
    const last = collectCodexAppServerCatalogStateForRequest(io);
    expect(await settledWithoutTheProbe(last)).toMatchObject({ state: "fresh" });

    // One tick past it, where the reading stops being evidence about the machine.
    // That call joins the refresh the previous one started rather than waiting on a
    // second enumeration, so releasing that one probe is what settles it.
    clock.ms += 1;
    const tooOld = collectCodexAppServerCatalogStateForRequest(io);
    expect(await settledWithoutTheProbe(tooOld)).toBe("waited");
    releases[1]([...APP_SERVER]);
    await expect(tooOld).resolves.toMatchObject({ state: "fresh" });
  });

  test("a failed refresh does not evict the reading it was refreshing", async () => {
    const clock = { ms: 5_000_000 };
    const releases: Array<(snapshots: Array<{ pid: number; commandLine: string }>) => void> = [];
    const rejects: Array<(reason: Error) => void> = [];
    const io = {
      platform: "win32" as const,
      now: () => clock.ms,
      listSnapshotsAsync: () =>
        new Promise<Array<{ pid: number; commandLine: string }>>((resolve, reject) => {
          releases.push(resolve);
          rejects.push(reject);
        }),
      readStartMsBatchAsync: async (pids: number[]) => new Map(pids.map(pid => [pid, 2_000] as const)),
      catalogMtimeMs: () => 1_000,
    };

    const cold = collectCodexAppServerCatalogStateForRequest(io);
    releases[0]([{ pid: 42, commandLine: APP_SERVER_COMMAND_LINE }]);
    await expect(cold).resolves.toMatchObject({ state: "fresh" });

    // Expire it, take the stale answer, and let the refresh it started fail.
    clock.ms += catalogStateTtlMs("fresh") + 1;
    const served = collectCodexAppServerCatalogStateForRequest(io);
    expect(await settledWithoutTheProbe(served)).toMatchObject({ state: "fresh" });
    rejects[1](new Error("windows_enum_incomplete"));
    await drainUntil(() => rejects.length === 2, "the failing refresh to be started");
    await new Promise(resolve => setTimeout(resolve, 0));

    // The transient failure must not have replaced the observation. Caching
    // `unknown` over it would take the answer away from the next caller: `unknown`
    // is not servable, so that caller would wait for a probe instead of being
    // handed the reading it would otherwise have had.
    clock.ms += 1;
    const after = collectCodexAppServerCatalogStateForRequest(io);
    expect(await settledWithoutTheProbe(after)).toMatchObject({ state: "fresh" });
  });

  test("`unknown` is never served stale -- a failure to observe is not an observation", async () => {
    const clock = { ms: 4_000_000 };
    const releases: Array<(value: never[]) => void> = [];
    const rejects: Array<(reason: Error) => void> = [];
    const io = {
      platform: "win32" as const,
      now: () => clock.ms,
      listSnapshotsAsync: () =>
        new Promise<never[]>((resolve, reject) => {
          releases.push(resolve);
          rejects.push(reject);
        }),
      readStartMsBatchAsync: async (pids: number[]) => new Map(pids.map(pid => [pid, 2_000] as const)),
      catalogMtimeMs: () => 1_000,
    };

    const cold = collectCodexAppServerCatalogStateForRequest(io);
    rejects[0](new Error("windows_enum_incomplete"));
    await expect(cold).resolves.toMatchObject({ state: "unknown" });

    // Its own short window has passed. Handing `unknown` back again would keep
    // guidance suppressed on the strength of a reading that never observed anything.
    clock.ms += catalogStateTtlMs("unknown") + 1;
    const next = collectCodexAppServerCatalogStateForRequest(io);
    expect(await settledWithoutTheProbe(next)).toBe("waited");
    releases[1]([]);
    await expect(next).resolves.toMatchObject({ state: "not_running" });
  });
});
