/**
 * Process and private-workspace lifetime for `cursor-agent acp` turns and probes.
 *
 * Each session runs in a private directory outside the OpenCodex home (`0o700` on POSIX, private
 * NTFS ACL on Windows). POSIX signals the detached process group (`-pid`) and confirms both leader
 * exit and group disappearance (`ESRCH`); Windows terminates the tree via `System32\taskkill.exe
 * /PID <pid> /T /F` and confirms leader closure.
 */
import { spawnOwnedNode } from "../../runtime/owned-processes";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { forgetEphemeralSecretDir, hardenSecretDirAsync, windowsSecretAclApplies } from "../../lib/windows-secret-acl";

export interface CursorTurnWorkspace {
  dir: string;
  tmp: string;
  remove(): Promise<void>;
}

export class CursorAcpCleanupError extends Error {}

export class CursorAcpWorkspaceCleanupError extends CursorAcpCleanupError {
  constructor() {
    super("Cursor ACP could not remove its private workspace.");
  }
}

export class CursorAcpTreeCleanupError extends CursorAcpCleanupError {
  constructor(readonly platform = process.platform) {
    super(
      platform === "win32"
        ? "Cursor ACP could not confirm Windows process tree cleanup."
        : "Cursor ACP could not confirm POSIX process tree cleanup.",
    );
  }
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Create a fresh private workspace outside `home`; throws if the temp root resolves inside it. */
export async function createCursorTurnWorkspace(home: string, tempRoot = tmpdir()): Promise<CursorTurnWorkspace> {
  const root = await realpath(tempRoot);
  let homeReal = home;
  try { homeReal = await realpath(home); } catch { /* a missing home cannot contain the workspace */ }
  if (isInside(root, homeReal)) throw new Error("cursor-acp workspace would be inside the OpenCodex home");
  const created = await mkdtemp(join(root, "ocx-cursor-acp-"));
  let aclDir: string | undefined;
  const remove = async (): Promise<void> => {
    try {
      await rm(created, { recursive: true, force: true, maxRetries: 2 });
    } catch {
      const error = new CursorAcpWorkspaceCleanupError();
      console.warn(error.message);
      throw error;
    }
    if (aclDir) forgetEphemeralSecretDir(aclDir);
  };
  try {
    const dir = await realpath(created);
    if (isInside(dir, homeReal)) throw new Error("cursor-acp workspace would be inside the OpenCodex home");
    if (windowsSecretAclApplies()) {
      aclDir = dir;
      const acl = await hardenSecretDirAsync(dir, { required: true });
      if (!acl.ok) throw new Error("cursor-acp could not harden the workspace ACL");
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

export type CursorAcpChild = Pick<
  ChildProcess,
  "stdin" | "stdout" | "stderr" | "pid" | "exitCode" | "signalCode" | "kill" | "on" | "once" | "off"
>;

export type CursorAcpSpawn = (
  binary: string,
  args: string[],
  options: { cwd: string; env: Record<string, string> },
) => CursorAcpChild;

const NO_PROCESS_SPAWN_ERRORS = new Set([
  "ENOENT", "EACCES", "EPERM", "ENOEXEC", "EMFILE", "ENFILE", "EAGAIN", "ENOMEM",
]);

/** True when a spawn error occurred before the OS assigned a PID. */
export function cursorSpawnCreatedNoProcess(child: CursorAcpChild, error: NodeJS.ErrnoException): boolean {
  return child.pid === undefined && error.code !== undefined && NO_PROCESS_SPAWN_ERRORS.has(error.code);
}

export const defaultCursorAcpSpawn: CursorAcpSpawn = (binary, args, options) => spawnOwnedNode("acp", () => spawn(binary, args, {
  ...options,
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
  shell: false,
  detached: process.platform !== "win32",
}));

export interface CursorReapOptions {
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
export function reapCursorProcessTree(child: CursorAcpChild, options: CursorReapOptions): Promise<void> {
  const set = options.setTimeout ?? setTimeout;
  const clear = options.clearTimeout ?? clearTimeout;
  const platform = options.platform ?? process.platform;
  const pid = child.pid;
  const signalGroup = options.signalGroup ?? ((target: number, signal: NodeJS.Signals | 0) => process.kill(-target, signal));
  const signalLeader = (sig: NodeJS.Signals): void => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try { child.kill(sig); } catch { /* best effort */ }
  };
  const unconfirmed = (): CursorAcpTreeCleanupError => {
    const error = new CursorAcpTreeCleanupError(platform);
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
      try { signalGroup(pid, 0); } catch (error) { return finish(noSuchGroup(error)); }
      pollTimer = set(pollGroup, GROUP_POLL_MS);
    };
    const killGroup = (): void => {
      if (settled) return;
      if (!groupSignalled) {
        try { signalGroup(pid, "SIGKILL"); } catch (error) {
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
      try { signalGroup(pid, "SIGTERM"); } catch { signalLeader("SIGTERM"); }
    }
  });
}
