/**
 * Shared bounded process-tree lifecycle, private turn workspace isolation, synchronous exit-time
 * process registry, and bounded CLI probe runner for ACP adapters.
 *
 * POSIX spawns children detached so the process group (`-pid`) can be signalled (`SIGTERM`, grace,
 * `SIGKILL`) and polled until `ESRCH`. Windows terminates trees via `System32\taskkill.exe /T /F`
 * and awaits leader closure. Each turn runs in a private `0o700` (or private Windows ACL) workspace
 * strictly outside the OpenCodex config home.
 */
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { forgetEphemeralSecretDir, hardenSecretDirAsync, windowsSecretAclApplies } from "../../lib/windows-secret-acl";

export interface AcpTurnWorkspace {
  dir: string;
  tmp: string;
  remove(): Promise<void>;
}

export class AcpCleanupError extends Error {}

export class AcpWorkspaceCleanupError extends AcpCleanupError {
  constructor(label: string) {
    super(`${label} could not remove its private workspace.`);
  }
}

export class AcpTreeCleanupError extends AcpCleanupError {
  constructor(label: string, readonly platform: NodeJS.Platform = process.platform) {
    super(
      platform === "win32"
        ? `${label} could not confirm Windows process tree cleanup.`
        : `${label} could not confirm POSIX process tree cleanup.`,
    );
  }
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export interface CreateWorkspaceOptions {
  home: string;
  prefix: string;
  label: string;
  tempRoot?: string;
}

/** Create a private `0o700` (or Windows ACL) turn workspace strictly outside `home`. */
export async function createPrivateTurnWorkspace(options: CreateWorkspaceOptions): Promise<AcpTurnWorkspace> {
  const { home, prefix, label, tempRoot = tmpdir() } = options;
  const root = await realpath(tempRoot);
  let homeReal = home;
  try {
    homeReal = await realpath(home);
  } catch {
    /* a missing home cannot contain the workspace */
  }
  if (isInside(root, homeReal)) {
    throw new Error(`${label} workspace would be inside the OpenCodex home`);
  }
  const created = await mkdtemp(join(root, prefix));
  let aclDir: string | undefined;
  const remove = async (): Promise<void> => {
    try {
      await rm(created, { recursive: true, force: true, maxRetries: 2 });
    } catch {
      const error = new AcpWorkspaceCleanupError(label);
      console.warn(error.message);
      throw error;
    }
    if (aclDir) forgetEphemeralSecretDir(aclDir);
  };
  try {
    const dir = await realpath(created);
    if (isInside(dir, homeReal)) {
      throw new Error(`${label} workspace would be inside the OpenCodex home`);
    }
    if (windowsSecretAclApplies()) {
      aclDir = dir;
      const acl = await hardenSecretDirAsync(dir, { required: true });
      if (!acl.ok) throw new Error(`${label} could not harden the workspace ACL`);
    } else {
      await chmod(dir, 0o700);
    }
    const tmp = join(dir, ".tmp");
    await mkdir(tmp, { mode: 0o700 });
    return { dir, tmp, remove };
  } catch (error) {
    await remove().catch(() => {});
    throw error;
  }
}

export type AcpChildProcess = Pick<
  ChildProcess,
  "stdin" | "stdout" | "stderr" | "pid" | "exitCode" | "signalCode" | "kill" | "on" | "once" | "off"
>;

export type AcpSpawnFn = (
  binary: string,
  args: string[],
  options: { cwd: string; env: Record<string, string> },
) => AcpChildProcess;

const NO_PROCESS_SPAWN_ERRORS = new Set([
  "ENOENT", "EACCES", "EPERM", "ENOEXEC", "EMFILE", "ENFILE", "EAGAIN", "ENOMEM",
]);

/** True when a spawn error failed before the OS assigned a process ID. */
export function acpSpawnCreatedNoProcess(child: AcpChildProcess, error: NodeJS.ErrnoException): boolean {
  return child.pid === undefined && error.code !== undefined && NO_PROCESS_SPAWN_ERRORS.has(error.code);
}

export const defaultAcpSpawn: AcpSpawnFn = (binary, args, options) => spawn(binary, args, {
  ...options,
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
  shell: false,
  detached: process.platform !== "win32",
});

export interface AcpReapOptions {
  label: string;
  graceMs: number;
  reapTimeoutMs: number;
  platform?: NodeJS.Platform;
  signalGroup?: (pid: number, signal: NodeJS.Signals | 0) => void;
  killWindowsTree?: (pid: number, completed: (ok: boolean) => void) => void;
  warnTreeFailure?: () => void;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
}

function defaultKillWindowsTree(pid: number, completed: (ok: boolean) => void): void {
  const taskkill = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\taskkill.exe`;
  execFile(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 5_000 }, error => completed(!error));
}

const GROUP_POLL_MS = 25;

/** Terminate and confirm reaping of the child process tree (POSIX PGID / Windows taskkill). */
export function reapAcpProcessTree(child: AcpChildProcess, options: AcpReapOptions): Promise<void> {
  const set = options.setTimeout ?? setTimeout;
  const clear = options.clearTimeout ?? clearTimeout;
  const platform = options.platform ?? process.platform;
  const pid = child.pid;
  const signalGroup = options.signalGroup ?? ((target: number, signal: NodeJS.Signals | 0) => process.kill(-target, signal));
  const signalLeader = (sig: NodeJS.Signals): void => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill(sig);
    } catch {
      /* best effort */
    }
  };
  const unconfirmed = (): AcpTreeCleanupError => {
    const error = new AcpTreeCleanupError(options.label, platform);
    if (options.warnTreeFailure) options.warnTreeFailure();
    else console.warn(error.message);
    return error;
  };
  const leaderGone = child.exitCode !== null || child.signalCode !== null;
  if (pid === undefined) return Promise.reject(unconfirmed());

  if (platform === "win32") {
    if (leaderGone) return Promise.reject(unconfirmed());
    return new Promise<void>((resolve, reject) => {
      let treeKilled = false;
      let leaderClosed = false;
      let settled = false;
      const finish = (confirmed: boolean): void => {
        if (settled) return;
        settled = true;
        clear(deadline);
        if (confirmed) return resolve();
        const error = unconfirmed();
        if (!leaderClosed) signalLeader("SIGKILL");
        reject(error);
      };
      const deadline = set(() => finish(false), options.reapTimeoutMs);
      child.once("close", () => {
        leaderClosed = true;
        if (treeKilled) finish(true);
      });
      try {
        (options.killWindowsTree ?? defaultKillWindowsTree)(pid, ok => {
          if (!ok) return finish(false);
          treeKilled = true;
          if (leaderClosed) finish(true);
        });
      } catch {
        finish(false);
      }
    });
  }

  const noSuchGroup = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
  return new Promise<void>((resolve, reject) => {
    let leaderExited = leaderGone;
    let groupSignalled = false;
    let settled = false;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (confirmed: boolean): void => {
      if (settled) return;
      settled = true;
      clear(grace);
      clear(deadline);
      if (pollTimer !== undefined) clear(pollTimer);
      if (confirmed) {
        resolve();
      } else {
        if (!leaderExited) signalLeader("SIGKILL");
        reject(unconfirmed());
      }
    };
    const pollGroup = (): void => {
      try {
        signalGroup(pid, 0);
      } catch (error) {
        return finish(noSuchGroup(error));
      }
      pollTimer = set(pollGroup, GROUP_POLL_MS);
    };
    const killGroup = (): void => {
      if (settled) return;
      if (!groupSignalled) {
        try {
          signalGroup(pid, "SIGKILL");
        } catch (error) {
          if (!noSuchGroup(error)) return finish(false);
        }
        groupSignalled = true;
      }
      if (leaderExited) pollGroup();
    };
    const onExit = (): void => {
      if (leaderExited) return;
      leaderExited = true;
      clear(grace);
      killGroup();
    };
    const grace = set(killGroup, options.graceMs);
    const deadline = set(() => finish(false), options.reapTimeoutMs);
    if (leaderExited) {
      clear(grace);
      killGroup();
    } else {
      child.once("exit", onExit);
      child.once("close", onExit);
      try {
        signalGroup(pid, "SIGTERM");
      } catch {
        signalLeader("SIGTERM");
      }
    }
  });
}

export interface AcpProcessRegistry {
  track(pid: number): () => void;
  killAll(): void;
  size(): number;
}

export function createAcpProcessRegistry(kill?: (pid: number) => void): AcpProcessRegistry {
  const killer = kill ?? ((pid: number) => {
    if (process.platform === "win32") {
      const taskkill = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\taskkill.exe`;
      execFileSync(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 1_000, stdio: "ignore" });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  });
  const pids = new Set<number>();
  return {
    track(pid: number): () => void {
      pids.add(pid);
      return () => {
        pids.delete(pid);
      };
    },
    killAll(): void {
      for (const pid of pids) {
        try {
          killer(pid);
        } catch {
          /* best effort at process exit */
        }
      }
    },
    size(): number {
      return pids.size;
    },
  };
}

type TrackedChildLike = { pid?: number; once(event: "exit", listener: () => void): unknown };

/**
 * Track a spawned child's tree until its leader exits; releases on `exit` so a synchronous
 * exit-time `SIGKILL` can never hit a recycled PGID.
 */
export function trackAcpChild(
  child: TrackedChildLike,
  registry: AcpProcessRegistry,
): () => void {
  const pid = child.pid;
  if (pid === undefined) return () => {};
  const release = registry.track(pid);
  child.once("exit", release);
  return release;
}

export interface BoundedCliOptions {
  label: string;
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  signal?: AbortSignal;
  spawn?: AcpSpawnFn;
  reap?: (child: AcpChildProcess) => Promise<void>;
  registry?: AcpProcessRegistry;
  platform?: NodeJS.Platform;
}

export interface BoundedCliResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  overflowed: boolean;
  spawnFailed: boolean;
}

/**
 * Run a bounded one-shot CLI subcommand (`--version`, `usage --json`, etc.) with strict stdout
 * and stderr byte ceilings, timeout/abort handling, and confirmed process-tree reaping.
 */
export async function runBoundedCliCommand(
  binary: string,
  args: string[],
  options: BoundedCliOptions,
): Promise<BoundedCliResult> {
  const spawnChild = options.spawn ?? defaultAcpSpawn;
  const maxStdoutBytes = options.maxStdoutBytes ?? 512 * 1024;
  const maxStderrBytes = options.maxStderrBytes ?? 64 * 1024;
  const platform = options.platform ?? process.platform;

  let child: AcpChildProcess | undefined;
  let releaseTracking: (() => void) | undefined;
  let spawnFailed = false;
  let timedOut = false;
  let aborted = false;
  let overflowed = false;
  let closed = false;
  let stdout = "";
  let stderr = "";

  if (options.signal?.aborted) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      aborted: true,
      overflowed: false,
      spawnFailed: false,
    };
  }

  try {
    child = spawnChild(binary, args, { cwd: options.cwd, env: options.env });
    if (options.registry && child.pid !== undefined) {
      releaseTracking = trackAcpChild(child, options.registry);
    }
    const active = child;
    const exitCode = await new Promise<number | null>(resolve => {
      let settled = false;
      const outDecoder = new StringDecoder("utf8");
      const errDecoder = new StringDecoder("utf8");
      let outBytes = 0;
      let errBytes = 0;

      const finish = (code: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        stdout += outDecoder.end();
        stderr += errDecoder.end();
        resolve(code);
      };
      const onAbort = (): void => {
        aborted = true;
        finish(null);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        finish(null);
      }, Math.max(1, options.timeoutMs));

      // Attach error listener unconditionally before checking abort so async ENOENT never escapes uncaught.
      active.on("error", (error: NodeJS.ErrnoException) => {
        spawnFailed = acpSpawnCreatedNoProcess(active, error);
        finish(null);
      });
      active.once("close", (code: number | null) => {
        closed = true;
        finish(code);
      });
      active.stdin?.on("error", () => {});

      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });

      active.stdout?.on("data", (chunk: Buffer | string) => {
        if (overflowed) return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        outBytes += buf.length;
        if (outBytes > maxStdoutBytes) {
          overflowed = true;
          finish(null);
          return;
        }
        stdout += outDecoder.write(buf);
      });
      active.stderr?.on("data", (chunk: Buffer | string) => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        if (errBytes >= maxStderrBytes) return;
        const room = maxStderrBytes - errBytes;
        const slice = buf.length > room ? buf.subarray(0, room) : buf;
        errBytes += slice.length;
        stderr += errDecoder.write(slice);
      });
      active.stdin?.end();
    });

    if (!spawnFailed && child?.pid !== undefined && !(closed && platform === "win32")) {
      try {
        if (options.reap) {
          await options.reap(child);
        } else {
          await reapAcpProcessTree(child, {
            label: options.label,
            graceMs: 300,
            reapTimeoutMs: 5_000,
            platform,
          });
        }
        releaseTracking?.();
      } finally {
        try { child.stdout?.destroy(); } catch { /* ignore */ }
        try { child.stderr?.destroy(); } catch { /* ignore */ }
      }
    }

    return {
      ok: !spawnFailed && !timedOut && !aborted && !overflowed && exitCode === 0,
      exitCode,
      stdout,
      stderr,
      timedOut,
      aborted,
      overflowed,
      spawnFailed,
    };
  } catch (error) {
    if (error instanceof AcpCleanupError) throw error;
    return {
      ok: false,
      exitCode: null,
      stdout,
      stderr,
      timedOut,
      aborted,
      overflowed,
      spawnFailed: true,
    };
  }
}
