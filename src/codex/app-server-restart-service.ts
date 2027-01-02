import {
  collectCodexAppServerCatalogState,
  collectCodexAppServerCatalogStateWithin,
  DASHBOARD_CATALOG_STATE_DEADLINE_MS,
  listCodexAppServerProcesses,
  readProcessStartMsBatch,
  resetCodexAppServerCatalogStateCache,
  restartCodexAppServers,
} from "./app-server-processes";
import type { CodexAppServerProcessIo } from "./app-server-processes";
import type {
  CodexAppServerStateResponse,
  CodexDesktopRestartSummary,
  CodexRestartResponse,
} from "../lib/codex-restart-contract";
import { getServerListenPort } from "../server/lifecycle";
import { inspectMacSshAppServer, isMacDesktopCodexAppServer, restartMacSshAppServer } from "./app-server-macos-ssh";
import type { SshAppServerIo, SshAppServerResult } from "./app-server-macos-ssh";
import type { DesktopPickerState } from "./desktop-app/picker-freshness";

async function defaultRestartDesktopApp(): Promise<CodexDesktopRestartSummary> {
  const { restartCodexDesktopAppAsync } = await import("./desktop-app-restart");
  const outcome = await restartCodexDesktopAppAsync({ allowHandoff: false });
  return {
    attempted: outcome.attempted,
    stopped: outcome.stopped,
    surviving: outcome.surviving,
    relaunch: outcome.relaunch,
    ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
  };
}

async function defaultDesktopPickerState(): Promise<DesktopPickerState> {
  const { readCodexDesktopPickerState } = await import("./desktop-app/picker-freshness");
  return readCodexDesktopPickerState();
}

async function defaultCatalogBinding(): Promise<string | null> {
  const { readCodexCatalogBinding } = await import("./desktop-app/picker-freshness");
  return readCodexCatalogBinding();
}

async function readBinding(io: CodexRestartServiceIo): Promise<string | null | undefined> {
  try {
    return await (io.catalogBinding ?? defaultCatalogBinding)();
  } catch {
    // Distinct from null ("binds no catalog"): an unreadable binding cannot prove sameness.
    return undefined;
  }
}

async function readPickerState(io: CodexRestartServiceIo): Promise<DesktopPickerState> {
  try {
    return await (io.desktopPickerState ?? defaultDesktopPickerState)();
  } catch {
    return "unknown";
  }
}

export interface CodexRestartServiceIo {
  /** Injected Unix socket lifecycle for macOS restart tests. */
  macSsh?: SshAppServerIo;
  /** Desktop-restart seam, so a route test cannot terminate the developer's own Codex. */
  restartDesktopApp?: () => Promise<CodexDesktopRestartSummary>;
  desktopPickerState?: () => Promise<DesktopPickerState>;
  /** The catalog config.toml binds, read before and after the sync to catch a rebinding. */
  catalogBinding?: () => Promise<string | null>;
  /** Process-layer seam, forwarded to every app-server-processes call. */
  processIo?: CodexAppServerProcessIo;
  /** Catalog refresh seam. Resolves to whether a catalog or cache write happened. */
  syncCatalog?: (port?: number) => Promise<boolean>;
  listenPort?: () => number | undefined;
  collectState?: typeof collectCodexAppServerCatalogState;
  /** Deadline for the default dashboard state read (ms). */
  stateDeadlineMs?: number;
  listProcesses?: typeof listCodexAppServerProcesses;
  restart?: typeof restartCodexAppServers;
  resetStateCache?: () => void;
  readStartMs?: (pids: readonly number[]) => Map<number, number | null>;
}

class CodexAppServerIdentityChanged extends Error {
  constructor(pid: number) {
    super(`codex app-server identity changed before signal (pid ${pid})`);
    this.name = "CodexAppServerIdentityChanged";
  }
}

let inFlight: Promise<CodexRestartResponse> | null = null;

/**
 * Read-only state for the dashboard route. The default classifier is the bounded
 * request-path read: on Windows the synchronous one runs PowerShell CIM enumeration
 * inline, which measured 4-7s per call and stalled every listener, proxy traffic
 * included, each time the Models page opened. A probe slower than the deadline answers
 * `unknown` and keeps refreshing the cache. The restart path below keeps the
 * synchronous reading because it acts on it.
 */
export async function readCodexAppServerState(
  io: CodexRestartServiceIo = {},
): Promise<CodexAppServerStateResponse> {
  const status = io.collectState
    ? io.collectState(io.processIo ?? {})
    : await collectCodexAppServerCatalogStateWithin(
      io.stateDeadlineMs ?? DASHBOARD_CATALOG_STATE_DEADLINE_MS,
      io.processIo ?? {},
    );
  return { state: status.state, runningCount: status.processes.length };
}

interface CodexRestartOptions {
  port?: number;
}

export function performCodexRestart(
  io: CodexRestartServiceIo = {},
  options: CodexRestartOptions = {},
): Promise<CodexRestartResponse> {
  if (inFlight) return inFlight;
  const hasLifecycleOverride = Object.entries(io).some(
    ([key, value]) => key !== "listenPort" && value !== undefined,
  );
  const useMacLifecycle = io.macSsh !== undefined || (process.platform === "darwin" && !hasLifecycleOverride);
  const effectiveIo: CodexRestartServiceIo = options.port !== undefined && io.listenPort === undefined
    ? { ...io, listenPort: () => options.port }
    : io;
  const run = (useMacLifecycle ? runMacCodexRestart(effectiveIo) : runCodexRestart(effectiveIo)).finally(() => {
    inFlight = null;
  });
  inFlight = run;
  return run;
}

/** Test hook: drop the single-flight latch between cases. */
export function resetCodexRestartInFlightForTests(): void {
  inFlight = null;
}

function combineMacRestart(local: CodexRestartResponse, ssh: SshAppServerResult): CodexRestartResponse {
  if (ssh.kind === "absent") return local;
  if (ssh.kind === "unknown") {
    return {
      ...local, sshAppServer: "unverified",
      code: local.code === "nothing_running" ? "enumeration_unavailable" : local.code,
    };
  }
  const { pid } = ssh;
  if (ssh.kind === "restarted") {
    return {
      ...local,
      requested: [pid, ...local.requested],
      stopped: [pid, ...local.stopped],
      code: local.code === "nothing_running" ? "stopped" : local.code,
      sshAppServer: "restarted",
      sshAppServerPid: pid,
      ...(ssh.forced ? { sshAppServerForced: true } : {}),
    };
  }
  const stopped = ssh.kind === "unreachable";
  return {
    ...local, success: false,
    requested: ssh.kind === "busy" || ssh.kind === "withheld" ? local.requested : [pid, ...local.requested],
    stopped: stopped ? [pid, ...local.stopped] : local.stopped,
    surviving: stopped ? local.surviving : [pid, ...local.surviving],
    failed: stopped ? [pid, ...local.failed] : local.failed,
    code: "partially_stopped",
    sshAppServer: stopped ? "replacement_unverified" : ssh.kind === "busy" || ssh.kind === "withheld" ? "busy" : "unverified",
    sshAppServerPid: pid,
  };
}

async function runMacCodexRestart(io: CodexRestartServiceIo): Promise<CodexRestartResponse> {
  const shared = await inspectMacSshAppServer(io.macSsh);
  let rotation: SshAppServerResult = shared.kind === "owned" ? { kind: "absent" } : shared;
  const list = io.listProcesses ?? listCodexAppServerProcesses;
  // Desktop children are restarted by their desktop parent when it relaunches.
  // Never signal code-mode workers or unrelated stdio consumers (editors, bots).
  const macIo: CodexRestartServiceIo = {
    ...io,
    listProcesses: processIo => list(processIo).filter(isMacDesktopCodexAppServer),
  };
  const outcome = await runCodexRestart(macIo, async () => {
    if (shared.kind === "owned") rotation = await restartMacSshAppServer(shared.owner, io.macSsh);
  });
  return combineMacRestart(outcome, rotation);
}

async function runCodexRestart(
  io: CodexRestartServiceIo,
  restartSsh?: () => Promise<void>,
): Promise<CodexRestartResponse> {
  // Refresh the catalog FIRST. A user pressing "restart Codex" wants the new
  // roster; stopping app-servers before the write would hand the replacement the
  // same stale file it just lost.
  let synced = false;
  const bindingBefore = await readBinding(io);
  try {
    const port = (io.listenPort ?? getServerListenPort)();
    synced = await (io.syncCatalog ?? defaultSyncCatalog)(port);
  } catch {
    // A sync failure must not block the restart: an operator whose picker is stale
    // still benefits from the app-server exiting and rereading whatever is on disk.
  }

  // The classifier memoizes for 5s when every io field is defaulted, so a reading
  // taken before the write above would otherwise be replayed after it.
  (io.resetStateCache ?? resetCodexAppServerCatalogStateCache)();
  const before = (io.collectState ?? collectCodexAppServerCatalogState)(io.processIo ?? {});
  if (restartSsh) await restartSsh();

  // Decided here, before the early returns, because the model picker lives in the DESKTOP app: "no
  // app-server is running" is not a reason to leave a stale roster on screen.
  const bindingAfter = await readBinding(io);
  const rebound = bindingBefore === undefined || bindingAfter === undefined || bindingBefore !== bindingAfter;
  const picker: DesktopPickerState = rebound ? "stale" : await readPickerState(io);
  const desktop: CodexDesktopRestartSummary = picker === "current" || picker === "not_running"
    ? {
      attempted: false, stopped: [], surviving: [], relaunch: "skipped",
      reason: picker === "current" ? "picker_current" : "no_targets",
      pickerState: picker,
    }
    : { ...await (io.restartDesktopApp ?? defaultRestartDesktopApp)(), pickerState: picker };

  const nothingToDo = (): CodexRestartResponse => ({
    desktopApp: desktop,
    success: true,
    stateBefore: before.state,
    synced,
    requested: [],
    stopped: [],
    surviving: [],
    failed: [],
    // Enumeration failure reads as `unknown`, never `not_running` (#857): a failed
    // enumeration must not be reported as "nothing was running".
    code: before.state === "unknown" ? "enumeration_unavailable" : "nothing_running",
  });

  if (before.state === "unknown" || before.processes.length === 0) return nothingToDo();

  // The classifier carries { pid, startedAtMs } and no command line, but
  // restartCodexAppServers needs the full identity so it can refuse to signal a
  // recycled pid. Re-list and intersect on pid rather than reconstructing an
  // identity we never verified.
  const classifiedStarts = new Map(
    before.processes.map(entry => [entry.pid, entry.startedAtMs] as const),
  );
  const live = (io.listProcesses ?? listCodexAppServerProcesses)(io.processIo ?? {});
  const candidates = live.filter(process => classifiedStarts.has(process.pid));

  // A pid plus a command line is not an identity: a replacement app-server launched
  // by the same Codex install has both. Re-read start times and drop any candidate
  // whose process started after the reading we classified, so a recycled pid can
  // never receive a signal meant for the process that held it.
  const platform = io.processIo?.platform ?? process.platform;
  const startsNow = candidates.length > 0
    ? (io.readStartMs ?? (pids => readProcessStartMsBatch(pids, platform)))(
      candidates.map(process => process.pid),
    )
    : new Map<number, number | null>();
  const desktopStopped = new Set(desktop.stopped);
  const targets = candidates.filter(process => {
    if (desktopStopped.has(process.pid)) return false;
    const classified = classifiedStarts.get(process.pid) ?? null;
    const current = startsNow.get(process.pid) ?? null;
    // An unreadable start time on either side means we cannot prove sameness.
    if (classified === null || current === null) return false;
    return classified === current;
  });

  if (targets.length === 0) {
    return {
      success: true,
      stateBefore: before.state,
      synced,
      requested: [],
      stopped: [],
      surviving: [],
      failed: [],
      code: "nothing_running",
      desktopApp: desktop,
    };
  }

  // Final identity gate, applied at the moment of signalling rather than before it.
  //
  // restartCodexAppServers re-lists and compares pid+command-line immediately
  // before SIGTERM, but a replacement app-server launched by the same Codex
  // install has BOTH of those. The start time is the field that distinguishes
  // them, and it is not part of that comparison, so the check above (done before
  // the call) still leaves a window: the original can exit and a replacement can
  // claim its pid in between.
  //
  // Wrapping `kill` closes the window: this runs inside restartCodexAppServers'
  // own signalling loop, so the start time is re-read at the last possible moment.
  // An unreadable start time refuses the signal — on a recycled pid, guessing
  // costs the user the turn that is running right now.
  const guardedProcessIo: CodexAppServerProcessIo = {
    ...(io.processIo ?? {}),
    kill: (pid, signal) => {
      const classified = classifiedStarts.get(pid) ?? null;
      const current = (io.readStartMs ?? (pids => readProcessStartMsBatch(pids, platform)))([pid])
        .get(pid) ?? null;
      if (classified === null || current === null || classified !== current) {
        throw new CodexAppServerIdentityChanged(pid);
      }
      const send = io.processIo?.kill ?? ((target: number, sig: NodeJS.Signals) => {
        process.kill(target, sig);
      });
      send(pid, signal);
    },
  };

  const result = (io.restart ?? restartCodexAppServers)(targets, guardedProcessIo);

  const clean = result.surviving.length === 0 && result.failed.length === 0;
  return {
    desktopApp: desktop,
    success: clean,
    stateBefore: before.state,
    synced,
    requested: result.requested,
    stopped: result.stopped,
    surviving: result.surviving,
    // Project { pid, error } down to pids: an OS error message can embed a path
    // or the account name.
    failed: result.failed.map(entry => entry.pid),
    code: clean ? "stopped" : "partially_stopped",
  };
}

async function defaultSyncCatalog(port?: number): Promise<boolean> {
  const { syncModelsToCodex } = await import("./sync");
  // `undefined` config takes syncModelsToCodex's own loadConfig() default; `null`
  // log keeps this request path silent.
  const result = await syncModelsToCodex(port, undefined, null);
  return result.catalogWritten || result.cacheSynced;
}

