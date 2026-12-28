import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { observeOwnedTunnel, spawnOwnedNode, type TunnelObservation } from "../runtime/owned-processes";
import type { OcxClaudeRemoteHostConfig } from "../types";

/**
 * Reverse SSH tunnel manager for host-less remote Linux/macOS Claude 1P hosts (`ocx claude remote`).
 *
 * Each configured remote host gets a dedicated `ssh -N -T -R 127.0.0.1:<remotePort>:127.0.0.1:<localProxyPort>`
 * process launched directly from an argv array (never shell interpolation) with `BatchMode=yes` and
 * `ExitOnForwardFailure=yes`. The server's shared child registry owns crash recovery.
 */

const REMOTE_SSH_HOST_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._@%+:\[\]-]{0,252}$/;

export const DEFAULT_TUNNEL_BASE_BACKOFF_MS = 1_000;
export const DEFAULT_TUNNEL_MAX_BACKOFF_MS = 30_000;
export const DEFAULT_TUNNEL_STABLE_AFTER_MS = 1_500;
export const DEFAULT_TUNNEL_STOP_GRACE_MS = 3_000;

export class ClaudeRemoteSshArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeRemoteSshArgumentError";
  }
}

/** Valid SSH host alias or user@host target. Leading "-" and shell metacharacters are refused. */
export function isValidRemoteSshHost(host: unknown): host is string {
  return typeof host === "string" && REMOTE_SSH_HOST_PATTERN.test(host);
}

export function assertValidRemoteSshHost(host: string): string {
  if (!isValidRemoteSshHost(host)) {
    throw new ClaudeRemoteSshArgumentError(`Invalid SSH host alias: ${JSON.stringify(host)}`);
  }
  return host;
}

export function assertValidTunnelPort(port: number, label: string): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ClaudeRemoteSshArgumentError(`${label} must be an integer port between 1 and 65535`);
  }
  return port;
}

export interface BuildRemoteTunnelArgvOptions {
  host: string;
  remotePort: number;
  localProxyPort: number;
}

/** Build the pure argv vector for `ssh -N -R 127.0.0.1:<remotePort>:127.0.0.1:<localProxyPort>`. */
export function buildClaudeRemoteTunnelArgv(options: BuildRemoteTunnelArgvOptions): string[] {
  const host = assertValidRemoteSshHost(options.host);
  const remotePort = assertValidTunnelPort(options.remotePort, "remotePort");
  const localProxyPort = assertValidTunnelPort(options.localProxyPort, "localProxyPort");
  return [
    "ssh",
    "-N",
    "-T",
    "-o", "BatchMode=yes",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-o", "ConnectTimeout=10",
    "-o", "ControlMaster=no",
    "-o", "ControlPath=none",
    "-o", "ForwardAgent=no",
    "-o", "ForwardX11=no",
    "-o", "PermitLocalCommand=no",
    "-o", "LogLevel=ERROR",
    "-R", `127.0.0.1:${remotePort}:127.0.0.1:${localProxyPort}`,
    "--",
    host,
  ];
}

function tunnelKey(host: string): string {
  return "claude:" + createHash("sha256").update(host).digest("hex");
}

export function observeClaudeRemoteTunnel(configDir: string, host: string): TunnelObservation {
  return observeOwnedTunnel(configDir, tunnelKey(host));
}

export interface TunnelChildProcess {
  readonly pid: number | undefined;
  kill(signal?: NodeJS.Signals): boolean;
  onExit(cb: (code: number | null, signal: NodeJS.Signals | null, stderr?: string) => void): void;
}

export type TunnelSpawnImpl = (argv: readonly string[]) => TunnelChildProcess;

function defaultTunnelSpawn(argv: readonly string[], host: string): TunnelChildProcess {
  const [command, ...args] = argv;
  const child = spawnOwnedNode("ssh", () => spawn(command!, args, {
    stdio: ["ignore", "ignore", "pipe"],
    shell: false,
  }), tunnelKey(host));
  let stderr = "";
  child.stderr?.on("data", chunk => {
    if (stderr.length < 2048) stderr += chunk.toString("utf8");
  });
  return {
    get pid() { return child.pid; },
    kill(signal: NodeJS.Signals = "SIGTERM") {
      try { return child.kill(signal); } catch { return false; }
    },
    onExit(cb) {
      let fired = false;
      const done = (code: number | null, signal: NodeJS.Signals | null) => {
        if (fired) return;
        fired = true;
        cb(code, signal, stderr.trim() || undefined);
      };
      child.once("exit", (code, signal) => done(code, signal));
      child.once("error", err => done(1, null));
    },
  };
}

export type RemoteTunnelState = "starting" | "connected" | "reconnecting" | "stopped" | "failed";

export interface ClaudeRemoteTunnelStatus {
  host: string;
  remotePort: number;
  localProxyPort: number;
  state: RemoteTunnelState;
  pid: number | null;
  attempts: number;
  lastConnectedAt: string | null;
  lastError: string | null;
  nextRetryAt: string | null;
}

export interface ClaudeRemoteTunnelSupervisorOptions {
  spawnImpl?: TunnelSpawnImpl;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  stableAfterMs?: number;
  stopGraceMs?: number;
}

export interface ClaudeRemoteTunnelSupervisor {
  syncHosts(hosts: readonly OcxClaudeRemoteHostConfig[], localProxyPort: number): void;
  status(): ClaudeRemoteTunnelStatus[];
  hostStatus(host: string): ClaudeRemoteTunnelStatus | null;
  stop(): Promise<void>;
}

interface ManagedTunnelEntry {
  host: string;
  remotePort: number;
  localProxyPort: number;
  state: RemoteTunnelState;
  child: TunnelChildProcess | null;
  pid: number | null;
  attempts: number;
  backoffAttempt: number;
  lastConnectedAt: string | null;
  lastError: string | null;
  nextRetryAt: string | null;
  stableTimer: ReturnType<typeof setTimeout> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  stopping: boolean;
  exitResolvers: Array<() => void>;
}

export function createClaudeRemoteTunnelSupervisor(
  options: ClaudeRemoteTunnelSupervisorOptions = {},
): ClaudeRemoteTunnelSupervisor {
  const baseBackoffMs = options.baseBackoffMs ?? DEFAULT_TUNNEL_BASE_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_TUNNEL_MAX_BACKOFF_MS;
  const stableAfterMs = options.stableAfterMs ?? DEFAULT_TUNNEL_STABLE_AFTER_MS;
  const stopGraceMs = options.stopGraceMs ?? DEFAULT_TUNNEL_STOP_GRACE_MS;

  const entries = new Map<string, ManagedTunnelEntry>();
  let supervisorStopped = false;

  const clearTimers = (entry: ManagedTunnelEntry): void => {
    if (entry.stableTimer) { clearTimeout(entry.stableTimer); entry.stableTimer = null; }
    if (entry.retryTimer) { clearTimeout(entry.retryTimer); entry.retryTimer = null; }
  };

  const launch = (entry: ManagedTunnelEntry): void => {
    if (supervisorStopped || entry.stopping) return;
    clearTimers(entry);
    entry.nextRetryAt = null;
    entry.state = entry.attempts > 0 ? "reconnecting" : "starting";
    entry.attempts += 1;
    let argv: string[];
    try {
      argv = buildClaudeRemoteTunnelArgv({
        host: entry.host,
        remotePort: entry.remotePort,
        localProxyPort: entry.localProxyPort,
      });
    } catch (error) {
      entry.state = "failed";
      entry.lastError = error instanceof Error ? error.message : String(error);
      return;
    }

    let child: TunnelChildProcess;
    try {
      child = options.spawnImpl ? options.spawnImpl(argv) : defaultTunnelSpawn(argv, entry.host);
    } catch (error) {
      entry.state = "failed";
      entry.lastError = error instanceof Error ? error.message : String(error);
      scheduleReconnect(entry);
      return;
    }

    entry.child = child;
    entry.pid = child.pid ?? null;

    entry.stableTimer = setTimeout(() => {
      entry.stableTimer = null;
      if (!entry.stopping && entry.child === child) {
        entry.state = "connected";
        entry.backoffAttempt = 0;
        entry.lastError = null;
        entry.lastConnectedAt = new Date().toISOString();
      }
    }, stableAfterMs);

    child.onExit((code, signal, stderr) => {
      if (entry.child === child) {
        clearTimers(entry);
        entry.child = null;
        entry.pid = null;
      }
      const resolvers = entry.exitResolvers.splice(0);
      for (const resolve of resolvers) resolve();

      if (supervisorStopped || entry.stopping) {
        entry.state = "stopped";
        return;
      }
      const detail = stderr ? `: ${stderr}` : "";
      entry.lastError = signal
        ? `ssh exited with signal ${signal}${detail}`
        : `ssh exited with code ${code ?? "unknown"}${detail}`;
      scheduleReconnect(entry);
    });
  };

  const scheduleReconnect = (entry: ManagedTunnelEntry): void => {
    if (supervisorStopped || entry.stopping) return;
    const delayMs = Math.min(baseBackoffMs * (2 ** entry.backoffAttempt), maxBackoffMs);
    entry.backoffAttempt = Math.min(entry.backoffAttempt + 1, 16);
    entry.state = "reconnecting";
    entry.nextRetryAt = new Date(Date.now() + delayMs).toISOString();
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      launch(entry);
    }, delayMs);
  };

  const stopEntry = async (entry: ManagedTunnelEntry): Promise<void> => {
    entry.stopping = true;
    clearTimers(entry);
    entry.nextRetryAt = null;
    const child = entry.child;
    if (!child) {
      entry.state = "stopped";
      entry.pid = null;
      return;
    }
    const exited = new Promise<void>(resolve => { entry.exitResolvers.push(resolve); });
    child.kill("SIGTERM");
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      exited,
      new Promise<void>(resolve => {
        graceTimer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, stopGraceMs);
      }),
    ]);
    if (graceTimer) clearTimeout(graceTimer);
    entry.child = null;
    entry.pid = null;
    entry.state = "stopped";
  };

  const snapshot = (entry: ManagedTunnelEntry): ClaudeRemoteTunnelStatus => ({
    host: entry.host,
    remotePort: entry.remotePort,
    localProxyPort: entry.localProxyPort,
    state: entry.state,
    pid: entry.pid,
    attempts: entry.attempts,
    lastConnectedAt: entry.lastConnectedAt,
    lastError: entry.lastError,
    nextRetryAt: entry.nextRetryAt,
  });

  return {
    syncHosts(hosts, localProxyPort) {
      if (supervisorStopped) return;
      const desired = new Map<string, OcxClaudeRemoteHostConfig>();
      for (const item of hosts) {
        if (item.enabled === false) continue;
        if (!isValidRemoteSshHost(item.host)) continue;
        desired.set(item.host, item);
      }
      // Stop removed or changed entries.
      for (const [host, existing] of [...entries.entries()]) {
        const next = desired.get(host);
        if (!next || next.remotePort !== existing.remotePort || existing.localProxyPort !== localProxyPort) {
          entries.delete(host);
          void stopEntry(existing);
        }
      }
      // Start new entries.
      for (const [host, spec] of desired.entries()) {
        if (entries.has(host)) continue;
        const entry: ManagedTunnelEntry = {
          host,
          remotePort: spec.remotePort,
          localProxyPort,
          state: "starting",
          child: null,
          pid: null,
          attempts: 0,
          backoffAttempt: 0,
          lastConnectedAt: null,
          lastError: null,
          nextRetryAt: null,
          stableTimer: null,
          retryTimer: null,
          stopping: false,
          exitResolvers: [],
        };
        entries.set(host, entry);
        launch(entry);
      }
    },
    status() {
      return [...entries.values()].map(snapshot);
    },
    hostStatus(host) {
      const entry = entries.get(host);
      return entry ? snapshot(entry) : null;
    },
    async stop() {
      supervisorStopped = true;
      const all = [...entries.values()];
      await Promise.all(all.map(stopEntry));
    },
  };
}

let activeRemoteSupervisor: ClaudeRemoteTunnelSupervisor | null = null;

export function getClaudeRemoteTunnelSupervisor(): ClaudeRemoteTunnelSupervisor | null {
  return activeRemoteSupervisor;
}

export function setClaudeRemoteTunnelSupervisor(supervisor: ClaudeRemoteTunnelSupervisor | null): void {
  activeRemoteSupervisor = supervisor;
}
