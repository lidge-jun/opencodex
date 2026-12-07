import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWriteFile } from "../config/atomic-write";
import { getConfigDir } from "../config/paths";
import type { OcxClaudeRemoteHostConfig } from "../types";

/**
 * Reverse SSH tunnel manager for host-less remote Linux/macOS Claude 1P hosts (`ocx claude remote`).
 *
 * Each configured remote host gets a dedicated `ssh -N -T -R 127.0.0.1:<remotePort>:127.0.0.1:<localProxyPort>`
 * process launched directly from an argv array (never shell interpolation) with `BatchMode=yes` and
 * `ExitOnForwardFailure=yes`. Active PIDs are recorded under `<configDir>/claude-intercept/remote-tunnels.json`
 * so orphans left behind by an unclean crash are reaped safely on restart.
 */

const REMOTE_SSH_HOST_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._@%+:\[\]-]{0,252}$/;
const REMOTE_TUNNELS_PID_FILE = "remote-tunnels.json";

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

export interface RemoteTunnelPidRecord {
  host: string;
  pid: number;
  remotePort: number;
  localProxyPort: number;
  startedAt: string;
}

export function remoteTunnelsPidFilePath(configDir = getConfigDir()): string {
  return join(configDir, "claude-intercept", REMOTE_TUNNELS_PID_FILE);
}

export function readRemoteTunnelPids(configDir = getConfigDir()): RemoteTunnelPidRecord[] {
  try {
    const raw = readFileSync(remoteTunnelsPidFilePath(configDir), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: RemoteTunnelPidRecord[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Partial<RemoteTunnelPidRecord>;
      if (isValidRemoteSshHost(rec.host)
        && typeof rec.pid === "number" && Number.isInteger(rec.pid) && rec.pid > 1
        && typeof rec.remotePort === "number" && Number.isInteger(rec.remotePort)
        && typeof rec.localProxyPort === "number" && Number.isInteger(rec.localProxyPort)
        && typeof rec.startedAt === "string") {
        out.push({
          host: rec.host,
          pid: rec.pid,
          remotePort: rec.remotePort,
          localProxyPort: rec.localProxyPort,
          startedAt: rec.startedAt,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function persistRemoteTunnelPids(configDir: string, records: readonly RemoteTunnelPidRecord[]): void {
  const path = remoteTunnelsPidFilePath(configDir);
  if (records.length === 0) {
    try { unlinkSync(path); } catch { /* absent is clean */ }
    return;
  }
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    atomicWriteFile(path, `${JSON.stringify(records, null, 2)}\n`);
  } catch { /* best-effort persistence */ }
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function defaultIsOurTunnelPid(pid: number): boolean {
  if (process.platform === "win32") return false;
  try {
    const res = spawnSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8", timeout: 1500 });
    if (res.status !== 0) return false;
    const cmd = (res.stdout ?? "").trim();
    return /\bssh\b/.test(cmd) && cmd.includes("ExitOnForwardFailure=yes");
  } catch {
    return false;
  }
}

export interface ReapOrphanTunnelsDeps {
  isPidAlive?: (pid: number) => boolean;
  isOurTunnelPid?: (pid: number) => boolean;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
}

/**
 * Reap orphaned reverse SSH tunnel processes left behind by a prior unclean shutdown.
 * Verifies PID identity before sending SIGTERM so a recycled PID is never touched.
 */
export function reapOrphanRemoteTunnels(
  configDir = getConfigDir(),
  deps: ReapOrphanTunnelsDeps = {},
): number {
  const records = readRemoteTunnelPids(configDir);
  if (records.length === 0) return 0;
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  const isOurTunnelPid = deps.isOurTunnelPid ?? defaultIsOurTunnelPid;
  const kill = deps.kill ?? ((pid: number, signal: NodeJS.Signals) => { process.kill(pid, signal); });
  let reaped = 0;
  for (const record of records) {
    if (record.pid <= 1 || record.pid === process.pid) continue;
    if (!isPidAlive(record.pid)) continue;
    if (!isOurTunnelPid(record.pid)) continue;
    try {
      kill(record.pid, "SIGTERM");
      reaped += 1;
    } catch { /* already gone */ }
  }
  persistRemoteTunnelPids(configDir, []);
  return reaped;
}

export interface TunnelChildProcess {
  readonly pid: number | undefined;
  kill(signal?: NodeJS.Signals): boolean;
  onExit(cb: (code: number | null, signal: NodeJS.Signals | null, stderr?: string) => void): void;
}

export type TunnelSpawnImpl = (argv: readonly string[]) => TunnelChildProcess;

function defaultTunnelSpawn(argv: readonly string[]): TunnelChildProcess {
  const [command, ...args] = argv;
  const child = spawn(command!, args, {
    stdio: ["ignore", "ignore", "pipe"],
    shell: false,
  });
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
  configDir?: string;
  spawnImpl?: TunnelSpawnImpl;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  stableAfterMs?: number;
  stopGraceMs?: number;
  reapOrphansOnCreate?: boolean;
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
  startedAt: string | null;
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
  const configDir = options.configDir ?? getConfigDir();
  const spawnImpl = options.spawnImpl ?? defaultTunnelSpawn;
  const baseBackoffMs = options.baseBackoffMs ?? DEFAULT_TUNNEL_BASE_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_TUNNEL_MAX_BACKOFF_MS;
  const stableAfterMs = options.stableAfterMs ?? DEFAULT_TUNNEL_STABLE_AFTER_MS;
  const stopGraceMs = options.stopGraceMs ?? DEFAULT_TUNNEL_STOP_GRACE_MS;

  if (options.reapOrphansOnCreate) {
    reapOrphanRemoteTunnels(configDir);
  }

  const entries = new Map<string, ManagedTunnelEntry>();
  let supervisorStopped = false;

  const flushPids = (): void => {
    const records: RemoteTunnelPidRecord[] = [];
    for (const entry of entries.values()) {
      if (entry.child && entry.pid && entry.pid > 1 && entry.startedAt && !entry.stopping) {
        records.push({
          host: entry.host,
          pid: entry.pid,
          remotePort: entry.remotePort,
          localProxyPort: entry.localProxyPort,
          startedAt: entry.startedAt,
        });
      }
    }
    persistRemoteTunnelPids(configDir, records);
  };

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
      child = spawnImpl(argv);
    } catch (error) {
      entry.state = "failed";
      entry.lastError = error instanceof Error ? error.message : String(error);
      scheduleReconnect(entry);
      return;
    }

    entry.child = child;
    entry.pid = child.pid ?? null;
    entry.startedAt = new Date().toISOString();
    flushPids();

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
        entry.startedAt = null;
        flushPids();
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
      flushPids();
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
    flushPids();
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
          startedAt: null,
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
      persistRemoteTunnelPids(configDir, []);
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
