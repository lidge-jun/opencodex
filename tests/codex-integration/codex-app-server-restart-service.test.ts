/**
 * Dashboard-driven Codex app-server restart service (#1046 follow-up).
 *
 * Every branch is driven through CodexRestartServiceIo rather than module mocks:
 * an untestable version of this code would terminate the developer's own Codex
 * app-servers when the suite runs.
 *
 * Plan: devlog/_fin/260815_gui_codex_restart/010_phase1_backend_endpoint.md
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  performCodexRestart,
  readCodexAppServerState,
  resetCodexRestartInFlightForTests,
} from "../../src/codex/app-server-restart-service";
import type { CodexRestartServiceIo } from "../../src/codex/app-server-restart-service";
import { resetCodexAppServerCatalogStateCache } from "../../src/codex/app-server-processes";
import type { CodexAppServerProcess } from "../../src/codex/app-server-processes";
import type { SshAppServerIo, SshAppServerOwner } from "../../src/codex/app-server-macos-ssh";
import { areLoadedSshThreadsIdle } from "../../src/codex/app-server-macos-ssh";
import { connectedSyncRestartReport, handleRestartScopeAfterWrite } from "../../src/cli/restart-scope";
import { isCodexRestartResponse } from "../../src/lib/codex-restart-contract";
import { MAX_LOCAL_RPC_PENDING } from "../../src/messaging/rpc";

function proc(pid: number, commandLine = `/opt/codex app-server --pid ${pid}`): CodexAppServerProcess {
  return { pid, commandLine };
}

/** Base io: nothing real runs. Each test overrides only what it drives. */
function baseIo(overrides: CodexRestartServiceIo = {}): CodexRestartServiceIo {
  return {
    syncCatalog: async () => true,
    listenPort: () => 41999,
    resetStateCache: () => {},
    collectState: () => ({ state: "not_running", processes: [], catalogMtimeMs: null }),
    listProcesses: () => [],
    restart: () => ({ requested: [], stopped: [], surviving: [], failed: [] }),
    readStartMs: pids => new Map(pids.map(pid => [pid, 1])),
    ...overrides,
  };
}

beforeEach(() => {
  resetCodexRestartInFlightForTests();
});

describe("performCodexRestart", () => {
  test("stops every stale app-server and reports code=stopped", async () => {
    const signalled: number[] = [];
    const result = await performCodexRestart(baseIo({
      collectState: () => ({
        state: "stale",
        processes: [{ pid: 100, startedAtMs: 1 }, { pid: 200, startedAtMs: 2 }],
        catalogMtimeMs: 10,
      }),
      listProcesses: () => [proc(100), proc(200)],
      readStartMs: () => new Map([[100, 1], [200, 2]]),
      restart: targets => {
        for (const target of targets) signalled.push(target.pid);
        return { requested: [100, 200], stopped: [100, 200], surviving: [], failed: [] };
      },
    }));

    expect(signalled).toEqual([100, 200]);
    expect(result.code).toBe("stopped");
    expect(result.success).toBe(true);
    expect(result.stopped).toEqual([100, 200]);
    expect(result.stateBefore).toBe("stale");
  });

  test("reports nothing_running without signalling when no app-server is up", async () => {
    let restarted = false;
    const result = await performCodexRestart(baseIo({
      restart: () => {
        restarted = true;
        return { requested: [], stopped: [], surviving: [], failed: [] };
      },
    }));

    expect(result.code).toBe("nothing_running");
    expect(result.success).toBe(true);
    expect(restarted).toBe(false);
  });

  test("an unknown classifier reading signals NOTHING", async () => {
    // The branch that matters most: enumeration failure must never be read as
    // "nothing was running", and must never cause a blind kill (#857).
    let restarted = false;
    const result = await performCodexRestart(baseIo({
      collectState: () => ({ state: "unknown", processes: [], catalogMtimeMs: null }),
      restart: () => {
        restarted = true;
        return { requested: [], stopped: [], surviving: [], failed: [] };
      },
    }));

    expect(result.code).toBe("enumeration_unavailable");
    expect(result.stateBefore).toBe("unknown");
    expect(restarted).toBe(false);
    expect(result.requested).toEqual([]);
  });

  test("a survivor makes the result partially_stopped and unsuccessful", async () => {
    const result = await performCodexRestart(baseIo({
      collectState: () => ({
        state: "stale",
        processes: [{ pid: 100, startedAtMs: 1 }, { pid: 200, startedAtMs: 2 }],
        catalogMtimeMs: 10,
      }),
      listProcesses: () => [proc(100), proc(200)],
      readStartMs: () => new Map([[100, 1], [200, 2]]),
      restart: () => ({ requested: [100, 200], stopped: [100], surviving: [200], failed: [] }),
    }));

    expect(result.code).toBe("partially_stopped");
    expect(result.success).toBe(false);
    expect(result.surviving).toEqual([200]);
  });

  test("a target that exits between classification and signalling is not credited", async () => {
    // Race: the classifier saw a stale server, but it exited on its own before we
    // re-listed. Claiming "stopped" here would take credit for work we did not do.
    let restarted = false;
    const result = await performCodexRestart(baseIo({
      collectState: () => ({
        state: "stale",
        processes: [{ pid: 100, startedAtMs: 1 }],
        catalogMtimeMs: 10,
      }),
      listProcesses: () => [],
      restart: () => {
        restarted = true;
        return { requested: [], stopped: [], surviving: [], failed: [] };
      },
    }));

    expect(result.code).toBe("nothing_running");
    expect(result.success).toBe(true);
    expect(restarted).toBe(false);
  });

  test("only classified pids are signalled, and they carry a real command line", async () => {
    // The identity bridge: the classifier returns { pid, startedAtMs } with no
    // command line, so the service must re-list to get one. A live app-server the
    // classifier did not flag must not be signalled.
    let received: CodexAppServerProcess[] = [];
    await performCodexRestart(baseIo({
      collectState: () => ({
        state: "stale",
        processes: [{ pid: 100, startedAtMs: 1 }, { pid: 200, startedAtMs: 2 }],
        catalogMtimeMs: 10,
      }),
      listProcesses: () => [proc(200), proc(900)],
      readStartMs: () => new Map([[200, 2], [900, 7]]),
      restart: targets => {
        received = [...targets];
        return { requested: [200], stopped: [200], surviving: [], failed: [] };
      },
    }));

    expect(received.map(entry => entry.pid)).toEqual([200]);
    expect(received[0]?.commandLine).toContain("app-server");
  });

  test("the LIVE listen port reaches the catalog sync", async () => {
    // config.port names the preferred port; after a fallback start the bound port
    // differs, and syncing the preferred one points Codex at a dead listener.
    let syncedPort: number | undefined = -1;
    await performCodexRestart(baseIo({
      listenPort: () => 45123,
      syncCatalog: async port => {
        syncedPort = port;
        return true;
      },
    }));

    expect(syncedPort).toBe(45123);
  });

  test("a failed catalog sync still lets the restart proceed", async () => {
    const result = await performCodexRestart(baseIo({
      syncCatalog: async () => {
        throw new Error("catalog write failed");
      },
      collectState: () => ({
        state: "stale",
        processes: [{ pid: 100, startedAtMs: 1 }],
        catalogMtimeMs: 10,
      }),
      listProcesses: () => [proc(100)],
      readStartMs: () => new Map([[100, 1]]),
      restart: () => ({ requested: [100], stopped: [100], surviving: [], failed: [] }),
    }));

    expect(result.synced).toBe(false);
    expect(result.code).toBe("stopped");
  });

  test("no command line or OS error text reaches the response body", async () => {
    const result = await performCodexRestart(baseIo({
      collectState: () => ({
        state: "stale",
        processes: [{ pid: 100, startedAtMs: 1 }],
        catalogMtimeMs: 10,
      }),
      listProcesses: () => [proc(100, "/opt/private-marker/codex app-server")],
      restart: () => ({
        requested: [100],
        stopped: [],
        surviving: [100],
        failed: [{ pid: 100, error: "EPERM: /opt/private-marker/Library/private" }],
      }),
    }));

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("private-marker");
    expect(serialized).not.toContain("EPERM");
    expect(serialized).not.toContain("app-server");
    expect(result.failed).toEqual([100]);
  });

  test("a pid recycled DURING signalling is refused at the last moment", async () => {
    // The window restartCodexAppServers cannot close by itself: it compares
    // pid+command-line immediately before SIGTERM, and a replacement app-server
    // from the same install has both. Here the start time changes between the
    // service's pre-check and the signal itself, which is exactly the recycled-pid
    // case, and the guard must refuse rather than kill the replacement.
    const signalled: number[] = [];
    let startReads = 0;
    const result = await performCodexRestart({
      syncCatalog: async () => true,
      listenPort: () => 41999,
      resetStateCache: () => {},
      collectState: () => ({
        state: "stale",
        processes: [{ pid: 100, startedAtMs: 1_000 }],
        catalogMtimeMs: 5_000,
      }),
      listProcesses: () => [proc(100)],
      readStartMs: pids => {
        startReads += 1;
        // First read (the pre-check) still sees the classified process; by the
        // time the signalling loop re-reads, the pid belongs to a newer process.
        const startedAtMs = startReads === 1 ? 1_000 : 9_999;
        return new Map(pids.map(pid => [pid, startedAtMs] as const));
      },
      processIo: {
        kill: pid => {
          signalled.push(pid);
        },
        isAlive: () => true,
        waitExit: () => false,
        listSnapshots: () => [{ pid: 100, commandLine: "/opt/codex app-server --pid 100" }],
      },
    });

    // Nothing was signalled, and the refusal is reported rather than swallowed.
    expect(signalled).toEqual([]);
    expect(result.stopped).toEqual([]);
    expect(result.failed).toEqual([100]);
    expect(result.success).toBe(false);
    expect(result.code).toBe("partially_stopped");
    // The failure text never reaches the response body.
    expect(JSON.stringify(result)).not.toContain("identity changed");
  });

  test("every response satisfies the shared runtime guard", async () => {
    const result = await performCodexRestart(baseIo({
      collectState: () => ({
        state: "stale",
        processes: [{ pid: 100, startedAtMs: 1 }],
        catalogMtimeMs: 10,
      }),
      listProcesses: () => [proc(100)],
      restart: () => ({ requested: [100], stopped: [100], surviving: [], failed: [] }),
    }));

    expect(isCodexRestartResponse(JSON.parse(JSON.stringify(result)))).toBe(true);
  });
});

describe("readCodexAppServerState", () => {
  test("reports the classifier verdict and a running count", async () => {
    const state = await readCodexAppServerState({
      collectState: () => ({
        state: "stale",
        processes: [{ pid: 1, startedAtMs: 1 }, { pid: 2, startedAtMs: 2 }],
        catalogMtimeMs: 10,
      }),
    });

    expect(state).toEqual({ state: "stale", runningCount: 2 });
  });

  test("passes unknown through instead of guessing not_running", async () => {
    const state = await readCodexAppServerState({
      collectState: () => ({ state: "unknown", processes: [], catalogMtimeMs: null }),
    });

    expect(state).toEqual({ state: "unknown", runningCount: 0 });
  });

  test("the default classifier yields to the event loop while Windows enumeration is slow", async () => {
    // The dashboard route calls this with no collectState. The synchronous classifier
    // parked the event loop for the whole CIM walk (4-7s on Windows), stalling proxy
    // traffic every time the Models page opened.
    resetCodexAppServerCatalogStateCache();
    let releaseSnapshots: ((snapshots: CodexAppServerProcess[]) => void) | undefined;
    const snapshots = new Promise<CodexAppServerProcess[]>(resolve => {
      releaseSnapshots = resolve;
    });
    const reading = readCodexAppServerState({
      stateDeadlineMs: 60_000,
      processIo: {
        platform: "win32",
        listSnapshotsAsync: () => snapshots,
        readStartMsBatchAsync: async pids => new Map(pids.map(pid => [pid, 500])),
        catalogMtimeMs: () => 1_000,
      },
    });

    const first = await Promise.race([
      reading.then(() => "reading"),
      new Promise<"timer">(resolve => setTimeout(() => resolve("timer"), 10)),
    ]);
    expect(first).toBe("timer");

    releaseSnapshots?.([proc(42, "/usr/local/bin/codex app-server")]);
    await expect(reading).resolves.toEqual({ state: "stale", runningCount: 1 });
    resetCodexAppServerCatalogStateCache();
  });

  test("a probe slower than the deadline answers unknown, then serves the finished reading", async () => {
    resetCodexAppServerCatalogStateCache();
    let releaseSnapshots: ((snapshots: CodexAppServerProcess[]) => void) | undefined;
    const snapshots = new Promise<CodexAppServerProcess[]>(resolve => {
      releaseSnapshots = resolve;
    });
    const processIo = {
      platform: "win32" as const,
      listSnapshotsAsync: () => snapshots,
      readStartMsBatchAsync: async (pids: readonly number[]) => new Map(pids.map(pid => [pid, 500])),
      catalogMtimeMs: () => 1_000,
    };

    await expect(readCodexAppServerState({ stateDeadlineMs: 20, processIo }))
      .resolves.toEqual({ state: "unknown", runningCount: 0 });

    // The probe kept running behind the deadline; once it lands, the next read is served
    // from the cache it wrote instead of starting another walk.
    releaseSnapshots?.([proc(42, "/usr/local/bin/codex app-server")]);
    await new Promise(resolve => setTimeout(resolve, 0));
    await expect(readCodexAppServerState({ stateDeadlineMs: 20, processIo }))
      .resolves.toEqual({ state: "stale", runningCount: 1 });
    resetCodexAppServerCatalogStateCache();
  });
});

describe("identity and concurrency protection", () => {
  test("a recycled pid with an identical command line is NOT signalled", async () => {
    // The reviewer's reproduction: the classified process exits and a NEW Codex
    // app-server takes its pid. Same pid, same command line — pid+cmdline is not
    // an identity, so the start time has to settle it.
    let restarted = false;
    const result = await performCodexRestart(baseIo({
      collectState: () => ({
        state: "stale",
        processes: [{ pid: 4242, startedAtMs: 1_000 }],
        catalogMtimeMs: 5_000,
      }),
      listProcesses: () => [proc(4242)],
      // Same pid, later start time: a different process wearing the same pid.
      readStartMs: () => new Map([[4242, 9_000]]),
      restart: () => {
        restarted = true;
        return { requested: [4242], stopped: [4242], surviving: [], failed: [] };
      },
    }));

    expect(restarted).toBe(false);
    expect(result.code).toBe("nothing_running");
    expect(result.requested).toEqual([]);
  });

  test("a matching start time still lets the real target through", async () => {
    let received: number[] = [];
    const result = await performCodexRestart(baseIo({
      collectState: () => ({
        state: "stale",
        processes: [{ pid: 4242, startedAtMs: 1_000 }],
        catalogMtimeMs: 5_000,
      }),
      listProcesses: () => [proc(4242)],
      readStartMs: () => new Map([[4242, 1_000]]),
      restart: targets => {
        received = targets.map(entry => entry.pid);
        return { requested: [4242], stopped: [4242], surviving: [], failed: [] };
      },
    }));

    expect(received).toEqual([4242]);
    expect(result.code).toBe("stopped");
  });

  test("an unreadable start time refuses to signal rather than guessing", async () => {
    let restarted = false;
    await performCodexRestart(baseIo({
      collectState: () => ({
        state: "stale",
        processes: [{ pid: 4242, startedAtMs: 1_000 }],
        catalogMtimeMs: 5_000,
      }),
      listProcesses: () => [proc(4242)],
      readStartMs: () => new Map([[4242, null]]),
      restart: () => {
        restarted = true;
        return { requested: [], stopped: [], surviving: [], failed: [] };
      },
    }));

    expect(restarted).toBe(false);
  });

  test("unknown WITH known processes signals nothing", async () => {
    // The classifier returns unknown-with-processes when the catalog mtime or a
    // start time is unreadable. It has not established that anything is stale, so
    // signalling would kill a possibly-current app-server on a guess.
    let restarted = false;
    const result = await performCodexRestart(baseIo({
      collectState: () => ({
        state: "unknown",
        processes: [{ pid: 100, startedAtMs: 1 }, { pid: 200, startedAtMs: null }],
        catalogMtimeMs: null,
      }),
      listProcesses: () => [proc(100), proc(200)],
      readStartMs: () => new Map([[100, 1], [200, 2]]),
      restart: () => {
        restarted = true;
        return { requested: [100, 200], stopped: [100, 200], surviving: [], failed: [] };
      },
    }));

    expect(restarted).toBe(false);
    expect(result.code).toBe("enumeration_unavailable");
    expect(result.stateBefore).toBe("unknown");
  });

  test("overlapping requests share one restart instead of signalling twice", async () => {
    let restartCalls = 0;
    let releaseSync: (() => void) | undefined;
    const gate = new Promise<void>(resolve => { releaseSync = resolve; });
    const io = baseIo({
      syncCatalog: async () => {
        await gate;
        return true;
      },
      collectState: () => ({
        state: "stale",
        processes: [{ pid: 100, startedAtMs: 1 }],
        catalogMtimeMs: 10,
      }),
      listProcesses: () => [proc(100)],
      readStartMs: () => new Map([[100, 1]]),
      restart: () => {
        restartCalls += 1;
        return { requested: [100], stopped: [100], surviving: [], failed: [] };
      },
    });

    const first = performCodexRestart(io);
    const second = performCodexRestart(io);
    releaseSync!();
    const [a, b] = await Promise.all([first, second]);

    expect(restartCalls).toBe(1);
    expect(a).toBe(b);
    expect(a.code).toBe("stopped");
  });

  test("the latch clears so a later request runs again", async () => {
    let restartCalls = 0;
    const io = baseIo({
      collectState: () => ({
        state: "stale",
        processes: [{ pid: 100, startedAtMs: 1 }],
        catalogMtimeMs: 10,
      }),
      listProcesses: () => [proc(100)],
      readStartMs: () => new Map([[100, 1]]),
      restart: () => {
        restartCalls += 1;
        return { requested: [100], stopped: [100], surviving: [], failed: [] };
      },
    });

    await performCodexRestart(io);
    await performCodexRestart(io);

    expect(restartCalls).toBe(2);
  });
});

describe("last-moment identity gate (through the real restart helper)", () => {
  // These cases deliberately do NOT stub `restart`. The window being closed lives
  // inside restartCodexAppServers' own signalling loop, so a test that stubs the
  // helper proves nothing about it.
  const stale = () => ({
    state: "stale" as const,
    processes: [{ pid: 4242, startedAtMs: 1_000 }],
    catalogMtimeMs: 5_000,
  });

  test("a pid recycled between the service check and the signal is NOT killed", async () => {
    const killed: number[] = [];
    let startReads = 0;
    const result = await performCodexRestart({
      syncCatalog: async () => true,
      listenPort: () => 41999,
      resetStateCache: () => {},
      collectState: stale,
      listProcesses: () => [proc(4242)],
      // First read (service-level filter) matches the classified start time; the
      // second read happens inside the helper's signalling loop, by which point a
      // replacement process holds the pid.
      readStartMs: pids => {
        startReads += 1;
        return new Map(pids.map(pid => [pid, startReads === 1 ? 1_000 : 9_000]));
      },
      processIo: {
        listSnapshots: () => [{ pid: 4242, commandLine: "/opt/codex app-server --pid 4242" }],
        kill: pid => { killed.push(pid); },
        isAlive: () => true,
        waitExit: () => false,
      },
    });

    expect(killed).toEqual([]);
    expect(result.stopped).toEqual([]);
    // Nothing was signalled and the caller is told so, rather than being handed a
    // false "stopped".
    expect(result.success).toBe(false);
    expect(result.code).toBe("partially_stopped");
    expect(result.failed).toEqual([4242]);
  });

  test("a stable pid is signalled through the same path", async () => {
    const killed: number[] = [];
    const result = await performCodexRestart({
      syncCatalog: async () => true,
      listenPort: () => 41999,
      resetStateCache: () => {},
      collectState: stale,
      listProcesses: () => [proc(4242)],
      readStartMs: pids => new Map(pids.map(pid => [pid, 1_000])),
      processIo: {
        listSnapshots: () => [{ pid: 4242, commandLine: "/opt/codex app-server --pid 4242" }],
        kill: pid => { killed.push(pid); },
        isAlive: () => false,
        waitExit: () => true,
      },
    });

    expect(killed).toEqual([4242]);
    expect(result.code).toBe("stopped");
    expect(result.success).toBe(true);
  });

  test("an unreadable start time at signal time refuses the signal", async () => {
    const killed: number[] = [];
    let startReads = 0;
    const result = await performCodexRestart({
      syncCatalog: async () => true,
      listenPort: () => 41999,
      resetStateCache: () => {},
      collectState: stale,
      listProcesses: () => [proc(4242)],
      readStartMs: pids => {
        startReads += 1;
        return new Map(pids.map(pid => [pid, startReads === 1 ? 1_000 : null]));
      },
      processIo: {
        listSnapshots: () => [{ pid: 4242, commandLine: "/opt/codex app-server --pid 4242" }],
        kill: pid => { killed.push(pid); },
        isAlive: () => true,
        waitExit: () => false,
      },
    });

    expect(killed).toEqual([]);
    expect(result.failed).toEqual([4242]);
  });

  test("the identity error never reaches the response body", async () => {
    const result = await performCodexRestart({
      syncCatalog: async () => true,
      listenPort: () => 41999,
      resetStateCache: () => {},
      collectState: stale,
      listProcesses: () => [proc(4242)],
      readStartMs: (() => {
        let reads = 0;
        return (pids: readonly number[]) => {
          reads += 1;
          return new Map(pids.map(pid => [pid, reads === 1 ? 1_000 : 9_000]));
        };
      })(),
      processIo: {
        listSnapshots: () => [{ pid: 4242, commandLine: "/opt/codex app-server --pid 4242" }],
        isAlive: () => true,
        waitExit: () => false,
      },
    });

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("identity changed");
    expect(serialized).not.toContain("CodexAppServerIdentityChanged");
    expect(result.failed).toEqual([4242]);
  });
});
describe("desktop picker freshness decides the desktop restart (#4761)", () => {
  const staleServers = {
    collectState: () => ({ state: "stale" as const, processes: [{ pid: 100, startedAtMs: 1 }], catalogMtimeMs: 10 }),
    listProcesses: () => [proc(100)],
    readStartMs: () => new Map([[100, 1]]),
    restart: () => ({ requested: [100], stopped: [100], surviving: [], failed: [] }),
    catalogBinding: async () => "/codex/opencodex-catalog.json",
  };
  const relaunched = { attempted: true, stopped: [7], surviving: [], relaunch: "started" as const };

  test("a current picker keeps the desktop app open and still restarts every app-server", async () => {
    let desktopRestarts = 0;
    const result = await performCodexRestart(baseIo({
      ...staleServers,
      desktopPickerState: async () => "current",
      restartDesktopApp: async () => { desktopRestarts += 1; return relaunched; },
    }));
    expect(desktopRestarts).toBe(0);
    expect(result.desktopApp).toEqual({
      attempted: false, stopped: [], surviving: [], relaunch: "skipped", reason: "picker_current", pickerState: "current",
    });
    expect(result.code).toBe("stopped");
    expect(result.stopped).toEqual([100]);
    expect(isCodexRestartResponse(result)).toBe(true);
  });

  test("a closed desktop app is reported as not running without a restart attempt", async () => {
    let desktopRestarts = 0;
    const result = await performCodexRestart(baseIo({
      catalogBinding: staleServers.catalogBinding,
      desktopPickerState: async () => "not_running",
      restartDesktopApp: async () => { desktopRestarts += 1; return relaunched; },
    }));
    expect(desktopRestarts).toBe(0);
    expect(result.desktopApp).toMatchObject({ reason: "no_targets", pickerState: "not_running" });
  });

  for (const [label, state, reported] of [
    ["a picker older than the catalog", async () => "stale" as const, "stale"],
    ["an unreadable picker state", async () => "unknown" as const, "unknown"],
    ["a picker probe that throws", async (): Promise<"stale"> => { throw new Error("probe failed"); }, "unknown"],
  ] as const) {
    test(`${label} falls back to the full desktop restart`, async () => {
      let desktopRestarts = 0;
      const result = await performCodexRestart(baseIo({
        ...staleServers,
        desktopPickerState: state,
        restartDesktopApp: async () => { desktopRestarts += 1; return relaunched; },
      }));
      expect(desktopRestarts).toBe(1);
      expect(result.desktopApp).toEqual({ ...relaunched, pickerState: reported });
      expect(result.stopped).toEqual([100]);
      expect(isCodexRestartResponse(result)).toBe(true);
    });
  }

  for (const [label, bindings] of [
    ["a sync that installs the catalog binding", [null, "/codex/opencodex-catalog.json"]],
    ["a sync that moves the catalog binding", ["/codex/old.json", "/codex/opencodex-catalog.json"]],
    ["an unreadable binding", ["/codex/opencodex-catalog.json", new Error("unreadable")]],
  ] as const) {
    test(`${label} restarts the desktop without trusting the mtime probe`, async () => {
      // The catalog bytes did not change, so its mtime still predates the shell; only the
      // binding the shell loaded at launch did.
      let probes = 0;
      let reads = 0;
      let desktopRestarts = 0;
      const result = await performCodexRestart(baseIo({
        ...staleServers,
        catalogBinding: async () => {
          const value = bindings[Math.min(reads++, 1)];
          if (value instanceof Error) throw value;
          return value;
        },
        desktopPickerState: async () => { probes += 1; return "current"; },
        restartDesktopApp: async () => { desktopRestarts += 1; return relaunched; },
      }));
      expect(probes).toBe(0);
      expect(desktopRestarts).toBe(1);
      expect(result.desktopApp?.pickerState).toBe("stale");
    });
  }

  test("the binding is read around the sync and the picker is judged after it", async () => {
    const order: string[] = [];
    await performCodexRestart(baseIo({
      catalogBinding: async () => { order.push("binding"); return null; },
      syncCatalog: async () => { order.push("sync"); return true; },
      desktopPickerState: async () => { order.push("picker"); return "current"; },
    }));
    expect(order).toEqual(["binding", "sync", "binding", "picker"]);
  });
});


describe("macOS dashboard restart of the SSH control socket", () => {
  const noLocalServers = { platform: "darwin", listSnapshots: () => [] } as const;

  function fixture() {
    const owner: SshAppServerOwner = { pid: 41, startedAtMs: 100, socket: "/tmp/control.sock" };
    const replacement: SshAppServerOwner = { ...owner, pid: 42, startedAtMs: 200 };
    let current: SshAppServerOwner | null = owner;
    let now = 1_000;
    const events: string[] = [];
    const ssh: SshAppServerIo = {
      owner: async () => current ? { kind: "owned", owner: current } : { kind: "absent" },
      ready: async () => { events.push("ready"); return true; },
      idle: async () => true,
      sameProcess: candidate => current?.startedAtMs === candidate.startedAtMs,
      stop: ({ pid }, signal) => { events.push(`stop:${pid}:${signal}`); current = null; },
      start: async () => { events.push("start"); current = replacement; },
      now: () => now,
      sleep: async ms => { now += ms; },
    };
    const io = baseIo({
      macSsh: ssh,
      syncCatalog: async () => { events.push("sync"); return true; },
      catalogBinding: async () => "/tmp/catalog.json",
      desktopPickerState: async () => "not_running",
      collectState: () => ({ state: "fresh", catalogMtimeMs: 1, processes: [
        { pid: 41, startedAtMs: 100 }, { pid: 60, startedAtMs: 1 }, { pid: 61, startedAtMs: 1 },
      ] }),
      listProcesses: () => [
        proc(41, "codex app-server --listen unix://"),
        proc(60, "/tmp/openclaw/codex app-server --listen stdio://"),
        proc(61, "/tmp/codex-code-mode-host --listen grpc+stdio://"),
      ],
      restart: () => { throw new Error("must not signal unrelated or already managed processes"); },
    });
    return { owner, replacement, ssh, io, events, now: () => now, setOwner: (candidate: SshAppServerOwner | null) => { current = candidate; } };
  }

  test("CLI post-write restart continues locally when SSH ownership is unknown", async () => {
    const { ssh, events } = fixture();
    ssh.owner = async () => ({ kind: "unknown" });
    const messages: string[] = [];
    const result = await handleRestartScopeAfterWrite({ appServers: true, desktopApp: true }, {
      log: value => messages.push(String(value)), error: value => messages.push(String(value)),
    }, ssh, {
      platform: "darwin", getuid: () => 501,
      listSnapshots: () => [
        { pid: 41, uid: 501, commandLine: "/tmp/codex app-server --listen unix:///tmp/control.sock" },
        { pid: 60, uid: 501, commandLine: "/usr/local/bin/codex app-server --listen stdio://" },
      ],
      kill: (pid, signal) => events.push(`stop:${pid}:${signal}`),
      isAlive: () => true, waitExit: () => true,
    });
    expect(events).toEqual(["stop:60:SIGTERM"]);
    expect(result.restartIncomplete).toBe(true);
    expect(result.appServers?.restart?.stopped).toEqual([60]);
    expect(result.desktopApp).toBeDefined();
    expect(messages.join(" ")).toContain("could not be verified");
  });

  test("checks more idle SSH threads than the transport allows in flight at once", async () => {
    const ids = ["1", "2", "3", "4", "5", "6"];
    const checked: string[] = [];
    let inFlight = 0;
    const connection = {
      loadedPage: async () => ({ data: ids, nextCursor: null }),
      readThread: async (id: string) => {
        expect(++inFlight).toBeLessThanOrEqual(MAX_LOCAL_RPC_PENDING);
        await Promise.resolve();
        inFlight -= 1;
        checked.push(id);
        return { id, name: null, status: "idle" as const };
      },
    };
    expect(await areLoadedSshThreadsIdle(connection)).toBe(true);
    expect(checked).toEqual(ids);
  });

  test("syncs before replacing the idle SSH server and waits for readiness", async () => {
    const { io, events } = fixture();
    io.collectState = () => {
      events.push("classify");
      return { state: "stale", catalogMtimeMs: 120, processes: [{ pid: 41, startedAtMs: 100 }] };
    };
    const result = await performCodexRestart(io);
    expect(events).toEqual(["sync", "classify", "stop:41:SIGTERM", "start", "ready"]);
    expect(result.stateBefore).toBe("stale");
    expect(result.success).toBe(true);
    expect(result.stopped).toEqual([41]);
    expect(result.sshAppServer).toBe("restarted");
    expect(result.sshAppServerForced).toBeUndefined();
    expect(isCodexRestartResponse(result)).toBe(true);
  });

  test("does not signal an owner that changed during catalog sync", async () => {
    const { io, replacement, events, setOwner } = fixture();
    io.syncCatalog = async () => { setOwner(replacement); return true; };
    const result = await performCodexRestart(io);
    expect(events).toEqual([]);
    expect(result.success).toBe(false);
    expect(result.surviving).toEqual([42]);
  });

  test("waits five seconds before forcing Codex to finish its drain", async () => {
    const { ssh, io, events, now, setOwner } = fixture();
    const signals: number[] = [];
    ssh.stop = ({ pid }, signal) => {
      events.push(`stop:${pid}:${signal}`);
      signals.push(now());
      if (signals.length === 2) setOwner(null);
    };
    const result = await performCodexRestart(io);
    expect(events).toEqual(["sync", "stop:41:SIGTERM", "stop:41:SIGTERM", "start", "ready"]);
    expect(signals).toEqual([1_000, 6_000]);
    expect(result.sshAppServerForced).toBe(true);
    expect(isCodexRestartResponse(result)).toBe(true);
  });

  test("uses SIGKILL only after both waits and verifies a replacement", async () => {
    const { ssh, io, events, now, setOwner } = fixture();
    const signals: number[] = [];
    ssh.stop = ({ pid }, signal) => {
      events.push(`stop:${pid}:${signal}`);
      signals.push(now());
      if (signal === "SIGKILL") setOwner(null);
    };
    const result = await performCodexRestart(io);
    expect(events).toEqual(["sync", "stop:41:SIGTERM", "stop:41:SIGTERM", "stop:41:SIGKILL", "start", "ready"]);
    expect(signals).toEqual([1_000, 6_000, 9_000]);
    expect(result.success).toBe(true);
    expect(result.sshAppServerForced).toBe(true);
  });

  test("does not escalate or spawn a replacement if the socket owner changes and the old server is still alive", async () => {
    const { ssh, io, events, now, replacement, setOwner } = fixture();
    ssh.stop = ({ pid }, signal) => { events.push(`stop:${pid}:${signal}`); };
    ssh.sameProcess = () => true;
    const sleep = ssh.sleep;
    ssh.sleep = async ms => {
      await sleep(ms);
      if (now() >= 6_000) setOwner(replacement);
    };
    const result = await performCodexRestart(io);
    expect(events).toEqual(["sync", "stop:41:SIGTERM"]);
    expect(result.success).toBe(false);
    expect(result.surviving).toEqual([41]);
  });

  test("reports a survivor and does not start a duplicate if even SIGKILL cannot verify exit", async () => {
    const { ssh, io, events, now } = fixture();
    ssh.stop = ({ pid }, signal) => { events.push(`stop:${pid}:${signal}`); };
    const result = await performCodexRestart(io);
    expect(events).toEqual(["sync", "stop:41:SIGTERM", "stop:41:SIGTERM", "stop:41:SIGKILL"]);
    expect(now()).toBe(10_500);
    expect(result.success).toBe(false);
    expect(result.surviving).toEqual([41]);
  });

  test("a scheduled link restart never signals a server that cannot be confirmed idle", async () => {
    const { ssh, events } = fixture();
    ssh.idle = async () => false;
    const result = await handleRestartScopeAfterWrite({ appServers: true, desktopApp: false, allowForce: false }, {
      log() {}, error() {},
    }, ssh, noLocalServers);
    expect(events).toEqual([]);
    expect(result.restartIncomplete).toBe(true);
    expect(result.restartWithheld).toBe(true);
    // A pinned sync reports that refusal to its Home; the interactive CLI still fails.
    expect(connectedSyncRestartReport(result, true)).toBe("withheld");
    expect(connectedSyncRestartReport(result, false)).toBe("incomplete");
  });

  test("an owner change or an unverified outcome is never reported as an idle refusal", async () => {
    const changed = fixture();
    const other: SshAppServerOwner = { pid: 77, startedAtMs: 300, socket: "/tmp/control.sock" };
    let reads = 0;
    const original = changed.ssh.owner;
    // The first read selects the owner; the rotation's own read then sees another server on the socket.
    changed.ssh.owner = async () => reads++ === 0 ? original() : { kind: "owned", owner: other };
    const busy = await handleRestartScopeAfterWrite({ appServers: true, desktopApp: false, allowForce: false }, { log() {}, error() {} }, changed.ssh, noLocalServers);
    expect(changed.events).toEqual([]);
    expect([busy.restartIncomplete, busy.restartWithheld]).toEqual([true, undefined]);
    expect(connectedSyncRestartReport(busy, true)).toBe("incomplete");

    const timedOut = fixture();
    timedOut.ssh.stop = ({ pid }, signal) => { timedOut.events.push(`stop:${pid}:${signal}`); };
    const pending = await handleRestartScopeAfterWrite({ appServers: true, desktopApp: false, allowForce: false }, { log() {}, error() {} }, timedOut.ssh, noLocalServers);
    expect(connectedSyncRestartReport(pending, true)).toBe("incomplete");
    expect(connectedSyncRestartReport({}, true)).toBe("complete");
  });

  test("a scheduled link restart never escalates after an idle server times out", async () => {
    const { ssh, events, now } = fixture();
    ssh.stop = ({ pid }, signal) => { events.push(`stop:${pid}:${signal}`); };
    const result = await handleRestartScopeAfterWrite({ appServers: true, desktopApp: false, allowForce: false }, {
      log() {}, error() {},
    }, ssh, noLocalServers);
    expect(events).toEqual(["stop:41:SIGTERM"]);
    expect(now()).toBe(6_000);
    expect(result.restartIncomplete).toBe(true);
  });

  test("does not claim success if the replacement is unreachable", async () => {
    const { ssh, io, events } = fixture();
    ssh.ready = async () => false;
    io.desktopPickerState = async () => "stale";
    io.restartDesktopApp = async () => {
      events.push("desktop");
      return { attempted: true, relaunch: "started", stopped: [60], surviving: [] };
    };
    const result = await performCodexRestart(io);
    expect(result.success).toBe(false);
    expect(result.sshAppServer).toBe("replacement_unverified");
    expect(result.desktopApp?.relaunch).toBe("started");
    expect(events.at(-1)).toBe("desktop");
    expect(result.failed).toEqual([41]);
    expect(isCodexRestartResponse(result)).toBe(true);
  });

  test("retains unknown local enumeration alongside a verified SSH replacement", async () => {
    const { io } = fixture();
    io.collectState = () => ({ state: "unknown", catalogMtimeMs: null, processes: [] });
    const result = await performCodexRestart(io);
    expect(result.stateBefore).toBe("unknown");
    expect(result.code).toBe("enumeration_unavailable");
    expect(result.stopped).toEqual([41]);
    expect(result.sshAppServer).toBe("restarted");
    expect(isCodexRestartResponse(result)).toBe(true);
  });

  test("still syncs and restarts an independent stale desktop when SSH ownership is unknown", async () => {
    const { ssh, io, events } = fixture();
    ssh.owner = async () => ({ kind: "unknown" });
    io.desktopPickerState = async () => "stale";
    io.restartDesktopApp = async () => {
      events.push("desktop");
      return { attempted: true, relaunch: "started", stopped: [60], surviving: [] };
    };
    const result = await performCodexRestart(io);
    expect(events).toEqual(["sync", "desktop"]);
    expect(result.sshAppServer).toBe("unverified");
    expect(result.desktopApp?.relaunch).toBe("started");
  });

  test("uses the executable from process discovery for a desktop bundle in a path with spaces", async () => {
    const { io } = fixture();
    const executable = "/Volumes/My Disk/Applications/Codex.app/Contents/Resources/codex";
    io.listProcesses = () => [{ ...proc(60, `${executable} app-server --listen stdio://`), executable }];
    io.readStartMs = () => new Map([[60, 1]]);
    io.restart = targets => ({ requested: targets.map(p => p.pid), stopped: targets.map(p => p.pid), surviving: [], failed: [] });
    const result = await performCodexRestart(io);
    expect(result.stopped).toEqual([41, 60]);
    expect(result.sshAppServerPid).toBe(41);
  });

  test("explicit CLI sync preserves non-bundle app-server targets and excludes the new SSH listener", async () => {
    const { ssh, events } = fixture();
    const result = await handleRestartScopeAfterWrite({ appServers: true, desktopApp: false }, {
      log() {}, error() {},
    }, ssh, {
      platform: "darwin", getuid: () => 501,
      listSnapshots: () => [
        { pid: 42, uid: 501, commandLine: "/tmp/codex app-server --listen unix://" },
        { pid: 60, uid: 501, commandLine: "/usr/local/bin/node /usr/local/bin/codex app-server" },
      ],
      kill: (pid, signal) => events.push(`stop:${pid}:${signal}`),
      isAlive: () => true, waitExit: () => true,
    });
    expect(result.sshAppServerRestarted).toBe(true);
    expect(result.appServers?.restart?.stopped).toEqual([60]);
    expect(events).toEqual(["stop:41:SIGTERM", "start", "ready", "stop:60:SIGTERM"]);
  });

  test("reuses a replacement started by an SSH client during reconnect", async () => {
    const { ssh, io, events, replacement, setOwner } = fixture();
    ssh.stop = ({ pid }, signal) => { events.push(`stop:${pid}:${signal}`); setOwner(replacement); };
    const result = await performCodexRestart(io);
    expect(events).toEqual(["sync", "stop:41:SIGTERM", "ready"]);
    expect(result.success).toBe(true);
  });
});
