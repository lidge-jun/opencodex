/**
 * Private workspace lifetime and process-exit shutdown hooks for `codex-app-server`.
 *
 * Each app-server session runs in a fresh private directory outside the OpenCodex home
 * (`0o700` on POSIX, private NTFS ACL on Windows). Spawned child PIDs stay tracked until their
 * leader actually exits or reap settles, and active clients stay registered until `close()`
 * finishes reaping so a concurrent `runOptionalShutdownHooks()` always awaits full teardown.
 */
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { getConfigDir } from "../../config/paths";
import {
  didRunOptionalShutdownHooks,
  registerAsyncOptionalShutdownHook,
} from "../../lib/optional-shutdown-hooks";
import { forgetEphemeralSecretDir, hardenSecretDirAsync, windowsSecretAclApplies } from "../../lib/windows-secret-acl";

export interface CodexTurnWorkspace {
  readonly dir: string;
  readonly tmp: string;
  remove(): Promise<void>;
}

export class CodexAppServerCleanupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodexAppServerCleanupError";
  }
}

interface ClosableClient {
  shutdown?(): Promise<void>;
  close(): Promise<void>;
}

const SHUTDOWN_HOOK_KEY = "codex-app-server-processes";
const trackedPids = new Set<number>();
const activeClients = new Set<ClosableClient>();
let exitListenerInstalled = false;

function killPidSync(pid: number): void {
  try {
    if (process.platform === "win32") {
      const taskkill = `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\taskkill.exe`;
      execFileSync(taskkill, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 1_000, stdio: "ignore" });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    /* best effort at process exit */
  }
}

function killAllTrackedPidsSync(): void {
  for (const pid of trackedPids) killPidSync(pid);
  trackedPids.clear();
}

export function isShutdownInProgress(): boolean {
  return didRunOptionalShutdownHooks();
}

export function registerCodexAppServerClient(client: ClosableClient, pid: number | undefined): () => void {
  if (!exitListenerInstalled) {
    exitListenerInstalled = true;
    process.once("exit", killAllTrackedPidsSync);
  }
  registerAsyncOptionalShutdownHook(
    SHUTDOWN_HOOK_KEY,
    async () => {
      await Promise.allSettled([...activeClients].map(item => item.shutdown?.() ?? item.close()));
    },
    killAllTrackedPidsSync,
  );
  activeClients.add(client);
  if (pid !== undefined) trackedPids.add(pid);
  return () => {
    activeClients.delete(client);
  };
}

export function releaseTrackedCodexPid(pid: number | undefined): void {
  if (pid !== undefined) trackedPids.delete(pid);
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Create a fresh private workspace outside the OpenCodex home for one app-server session. */
export async function createCodexAppServerWorkspace(
  configDir = getConfigDir(),
  tempRoot = tmpdir(),
): Promise<CodexTurnWorkspace> {
  const root = await realpath(tempRoot);
  let homeReal = configDir;
  try {
    homeReal = await realpath(configDir);
  } catch {
    /* missing configDir cannot contain the workspace */
  }
  if (isInside(root, homeReal)) {
    throw new Error("codex-app-server workspace would be inside the OpenCodex home");
  }
  const created = await mkdtemp(join(root, "ocx-codex-app-server-"));
  let aclDir: string | undefined;
  const remove = async (): Promise<void> => {
    try {
      await rm(created, { recursive: true, force: true, maxRetries: 2 });
    } catch {
      throw new CodexAppServerCleanupError("Codex (App Server) could not remove its private workspace.");
    }
    if (aclDir) forgetEphemeralSecretDir(aclDir);
  };
  try {
    const dir = await realpath(created);
    if (isInside(dir, homeReal)) {
      throw new Error("codex-app-server workspace would be inside the OpenCodex home");
    }
    if (windowsSecretAclApplies()) {
      aclDir = dir;
      const acl = await hardenSecretDirAsync(dir, { required: true });
      if (!acl.ok) throw new Error("codex-app-server could not harden workspace ACL");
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
