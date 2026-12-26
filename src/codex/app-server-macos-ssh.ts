import { execFile, execFileSync } from "node:child_process";
import { lstat, readlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { isProcessAlive } from "../lib/process-control";
import { listCodexAppServerProcesses, readProcessStartMsBatch, tokenizeCommandLine } from "./app-server-processes";
import type { CodexAppServerProcess } from "./app-server-processes";
import { validatedCodexExecInvocationAsync } from "./exec-boundary";
import type { LocalMetadataClient } from "../messaging/types";
import { getCodexHome } from "./paths";
import { release, tryAcquire } from "./prompt-lock";
import { resolveCodexRuntimeAsync } from "./runtime";

const execute = promisify(execFile);
const CHECK_TIMEOUT_MS = 2_500;
const DRAIN_TIMEOUT_MS = 5_000;
const FORCED_DRAIN_TIMEOUT_MS = 3_000;
const KILL_TIMEOUT_MS = 1_500;
const START_TIMEOUT_MS = 8_000;

export interface SshAppServerOwner {
  pid: number;
  startedAtMs: number;
  socket: string;
}

type OwnerState =
  | { kind: "absent" }
  | { kind: "unknown" }
  | { kind: "owned"; owner: SshAppServerOwner };

type RestartSignal = "SIGTERM" | "SIGKILL";

export type SshAppServerResult =
  | { kind: "absent" }
  | { kind: "unknown" }
  | { kind: "busy" | "pending" | "unreachable"; pid: number }
  /** An unattended restart found loaded threads that were not idle and sent no signal. */
  | { kind: "withheld"; pid: number }
  | { kind: "restarted"; pid: number; replacementPid: number; forced: boolean };

export interface SshAppServerIo {
  owner: () => Promise<OwnerState>;
  ready: (socket: string) => Promise<boolean>;
  idle: (socket: string) => Promise<boolean>;
  sameProcess: (owner: SshAppServerOwner) => boolean;
  stop: (owner: SshAppServerOwner, signal: RestartSignal) => void;
  start: () => Promise<void>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

/** The desktop owns its own server. Other consumers (including editors and bots) are independent. */
export function isMacDesktopCodexAppServer({ commandLine, executable }: CodexAppServerProcess): boolean {
  const [command, ...args] = tokenizeCommandLine(commandLine);
  return /\/(?:Codex|ChatGPT)\.app\/Contents\//i.test(executable ?? command ?? "")
    && args.includes("app-server") && !args.some(arg => /^(?:--listen=)?unix:\/\//.test(arg));
}

/** Keep a concurrent default SSH bootstrap out of the generic one-signal restart. */
export function usesDefaultMacSshListener({ commandLine }: CodexAppServerProcess): boolean {
  const listener = macUnixListener(commandLine);
  return listener === "unix://" || listener === `unix://${join(getCodexHome(), "app-server-control", "app-server-control.sock")}`;
}

export function usesMacUnixListener({ commandLine }: CodexAppServerProcess): boolean {
  return macUnixListener(commandLine) !== undefined;
}

function macUnixListener(commandLine: string): string | undefined {
  const [, listener] = /(?:^|\s)app-server\b.*(?:^|\s)--listen(?:=|\s+)(unix:\/\/\S*)(?=\s|$)/.exec(commandLine) ?? [];
  return listener;
}

const sameOwner = (a: SshAppServerOwner, b: SshAppServerOwner): boolean =>
  a.pid === b.pid && a.startedAtMs === b.startedAtMs && a.socket === b.socket;

async function readOwner(): Promise<OwnerState> {
  const path = join(getCodexHome(), "app-server-control", "app-server-control.sock");
  try {
    if ((await lstat(path)).isSymbolicLink()) {
      // A just-terminated daemon can leave its control link behind.
      await lstat(resolve(dirname(path), await readlink(path)));
    }
    const { trustedSocketPath } = await import("../messaging/socket");
    const socket = trustedSocketPath(path);
    const { stdout } = await execute("/usr/sbin/lsof", ["-nP", "-a", "-U", "-t", "--", socket], {
      encoding: "utf8", timeout: 1_500,
    });
    const pids = new Set(stdout.trim().split(/\s+/).map(Number));
    // Only the default listener is the SSH server this lifecycle owns; another unix listener is never rotated.
    const candidate = listCodexAppServerProcesses().filter(process =>
      pids.has(process.pid) && usesDefaultMacSshListener(process),
    );
    if (pids.size !== 1 || candidate.length !== 1) return { kind: "unknown" };
    const pid = candidate[0]!.pid;
    const startedAtMs = readProcessStartMsBatch([pid]).get(pid);
    return startedAtMs == null ? { kind: "unknown" } : { kind: "owned", owner: { pid, startedAtMs, socket } };
  } catch (error) {
    const failure = error as { code?: string | number; stdout?: string; stderr?: string };
    // lsof exits 1 with no output when the socket inode exists but has no owner.
    if (failure.code === "ENOENT" || (failure.code === 1 && failure.stdout === "" && failure.stderr === "")) {
      return { kind: "absent" };
    }
    return { kind: "unknown" };
  }
}

export async function areLoadedSshThreadsIdle(connection: LocalMetadataClient): Promise<boolean> {
  const page = await connection.loadedPage();
  if (page.nextCursor) return false;
  const { MAX_LOCAL_RPC_PENDING } = await import("../messaging/rpc");
  for (let offset = 0; offset < page.data.length; offset += MAX_LOCAL_RPC_PENDING) {
    const threads = await Promise.all(page.data.slice(offset, offset + MAX_LOCAL_RPC_PENDING).map(id => connection.readThread(id)));
    if (threads.some(thread => thread.status !== "idle" && thread.status !== "notLoaded")) return false;
  }
  return true;
}

/** A bounded, read-only initialization handshake proves the listener accepts a client. */
async function probe(socket: string, requireIdle: boolean): Promise<boolean> {
  const [{ MessageBudget }, { LocalMessageRpc }] = await Promise.all([
    import("../messaging/budget"),
    import("../messaging/rpc"),
  ]);
  const budget = new MessageBudget(CHECK_TIMEOUT_MS);
  let rpc: Awaited<ReturnType<typeof LocalMessageRpc.connect>> | undefined;
  try {
    const connection = await LocalMessageRpc.connect(`ws+unix://${socket}:/`, budget);
    rpc = connection;
    if (!requireIdle) return true;
    return await areLoadedSshThreadsIdle(connection);
  } catch {
    return false;
  } finally {
    rpc?.close();
    budget.dispose();
  }
}

function isOriginalProcessLive(owner: SshAppServerOwner): boolean {
  if (!isProcessAlive(owner.pid)) return false;
  try {
    // An exited child can be a zombie until its owner reaps it. It no longer
    // owns a listener and must not prevent the replacement from starting.
    const state = execFileSync("/bin/ps", ["-p", String(owner.pid), "-o", "state="], {
      encoding: "utf8", timeout: 750,
    }).trim();
    if (state.startsWith("Z")) return false;
  } catch {
    return isProcessAlive(owner.pid);
  }
  return (readProcessStartMsBatch([owner.pid]).get(owner.pid) ?? owner.startedAtMs) === owner.startedAtMs;
}

const defaults: SshAppServerIo = {
  owner: readOwner,
  ready: socket => probe(socket, false),
  idle: socket => probe(socket, true),
  sameProcess: isOriginalProcessLive,
  stop: (owner, signal) => {
    // Missing start-time proof is sufficient to keep waiting, never to signal.
    if (readProcessStartMsBatch([owner.pid]).get(owner.pid) !== owner.startedAtMs) {
      throw new Error("SSH Codex app-server process identity changed");
    }
    process.kill(owner.pid, signal);
  },
  start: async () => {
    const resolved = await resolveCodexRuntimeAsync({ discoverAlternatives: false, probeVersion: false });
    const invocation = await validatedCodexExecInvocationAsync(resolved.runtime.command, ["app-server", "daemon", "start"]);
    await execute(invocation.file, invocation.args, { ...invocation.options, timeout: START_TIMEOUT_MS });
  },
  now: () => performance.now(),
  sleep: ms => Bun.sleep(ms),
};

export function inspectMacSshAppServer(io: SshAppServerIo = defaults): Promise<OwnerState> {
  return io.owner();
}

export async function restartMacSshAppServer(
  owner: SshAppServerOwner,
  io?: SshAppServerIo,
  allowForce = true,
): Promise<SshAppServerResult> {
  if (io) return rotate(owner, io, allowForce);
  // The dashboard's single-flight latch is process-local. Sync commands
  // can arrive from a different process with the same Codex home.
  const lock = tryAcquire(join(getCodexHome(), "app-server-control", "opencodex-restart.lock"));
  if (!lock.ok) return { kind: "busy", pid: owner.pid };
  try {
    return await rotate(owner, defaults, allowForce);
  } finally {
    release(lock.handle);
  }
}

async function signalOriginal(owner: SshAppServerOwner, io: SshAppServerIo, signal: RestartSignal): Promise<boolean> {
  const current = await io.owner();
  if (current.kind !== "owned" || !sameOwner(owner, current.owner) || !io.sameProcess(owner)) return false;
  try {
    io.stop(owner, signal);
    return true;
  } catch {
    return false;
  }
}

async function waitForOriginalExit(owner: SshAppServerOwner, io: SshAppServerIo, timeout: number): Promise<boolean> {
  const deadline = io.now() + timeout;
  while (io.sameProcess(owner)) {
    const remaining = deadline - io.now();
    if (remaining <= 0) return false;
    await io.sleep(Math.min(150, remaining));
  }
  return true;
}

async function rotate(owner: SshAppServerOwner, io: SshAppServerIo, allowForce: boolean): Promise<SshAppServerResult> {
  const { pid } = owner;
  const current = await io.owner();
  if (current.kind !== "owned") return current;
  if (!sameOwner(owner, current.owner)) return { kind: "busy", pid: current.owner.pid };
  if (!allowForce && !await io.idle(owner.socket)) return { kind: "withheld", pid };
  if (!await signalOriginal(owner, io, "SIGTERM")) return { kind: "unknown" };

  let forced = false;
  if (!await waitForOriginalExit(owner, io, DRAIN_TIMEOUT_MS)) {
    if (!allowForce) return { kind: "pending", pid };
    // Codex treats a second TERM as a forced drain. Prefer its own cleanup
    // path before considering an OS kill, and re-prove ownership each time.
    forced = await signalOriginal(owner, io, "SIGTERM");
    if (!await waitForOriginalExit(owner, io, FORCED_DRAIN_TIMEOUT_MS)) {
      forced = await signalOriginal(owner, io, "SIGKILL") || forced;
      if (!await waitForOriginalExit(owner, io, KILL_TIMEOUT_MS)) {
        return { kind: "pending", pid };
      }
    }
  }

  // An SSH client may have reconnected already. Start via Codex's own lock only
  // when it has not: the manager and SSH bootstrap share the default socket.
  if ((await io.owner()).kind === "absent") {
    try { await io.start(); } catch { /* verify the actual socket after a concurrent reconnect */ }
  }
  const readyDeadline = io.now() + CHECK_TIMEOUT_MS;
  do {
    const replacement = await io.owner();
    if (replacement.kind === "owned" && !sameOwner(owner, replacement.owner)
      && await io.ready(replacement.owner.socket)) {
      const confirmed = await io.owner();
      if (confirmed.kind === "owned" && sameOwner(replacement.owner, confirmed.owner)) {
        return { kind: "restarted", pid, replacementPid: confirmed.owner.pid, forced };
      }
    }
    if (io.now() >= readyDeadline) break;
    await io.sleep(150);
  } while (io.now() < readyDeadline);
  return { kind: "unreachable", pid };
}
