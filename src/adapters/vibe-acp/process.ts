/**
 * Private workspace and process tree for one `vibe-acp` turn.
 *
 * Each turn runs in a fresh directory outside the OpenCodex home (mode 0700 on POSIX, a private ACL
 * on Windows) that is both the spawn cwd and the ACP session cwd, so Vibe's own tools see an empty
 * project. Spawning and tree cleanup reuse the generic helpers of the Antigravity ACP adapter.
 */
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { forgetEphemeralSecretDir, hardenSecretDirAsync, windowsSecretAclApplies } from "../../lib/windows-secret-acl";
import { reapProcessTree, type AgyAcpChild } from "../agy-acp/process";

export { agySpawnCreatedNoProcess as vibeSpawnCreatedNoProcess, defaultAgyAcpSpawn as defaultVibeAcpSpawn } from "../agy-acp/process";
export type { AgyAcpChild as VibeAcpChild, AgyAcpSpawn as VibeAcpSpawn } from "../agy-acp/process";

export interface VibeTurnWorkspace { dir: string; tmp: string; remove(): Promise<void> }

export class VibeAcpCleanupError extends Error {}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export async function createVibeTurnWorkspace(home: string, tempRoot = tmpdir()): Promise<VibeTurnWorkspace> {
  const root = await realpath(tempRoot);
  let homeReal = home;
  try { homeReal = await realpath(home); } catch { /* a missing home cannot contain the workspace */ }
  if (isInside(root, homeReal)) throw new Error("vibe-acp workspace would be inside the OpenCodex home");
  const created = await mkdtemp(join(root, "ocx-vibe-acp-"));
  let aclDir: string | undefined;
  const remove = async (): Promise<void> => {
    try { await rm(created, { recursive: true, force: true, maxRetries: 2 }); } catch {
      throw new VibeAcpCleanupError("Mistral Vibe (ACP) could not remove its private workspace.");
    }
    if (aclDir) forgetEphemeralSecretDir(aclDir);
  };
  try {
    const dir = await realpath(created);
    if (isInside(dir, homeReal)) throw new Error("vibe-acp workspace would be inside the OpenCodex home");
    if (windowsSecretAclApplies()) {
      aclDir = dir;
      const acl = await hardenSecretDirAsync(dir, { required: true });
      if (!acl.ok) throw new Error("vibe-acp could not harden the workspace ACL");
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

/** Reap the owned tree; a failure is reported with Vibe's own wording. */
export async function reapVibeProcessTree(child: AgyAcpChild, graceMs: number, reapTimeoutMs: number): Promise<void> {
  try {
    await reapProcessTree(child, { graceMs, reapTimeoutMs, warnTreeFailure: () => {} });
  } catch {
    throw new VibeAcpCleanupError("Mistral Vibe (ACP) could not confirm process tree cleanup.");
  }
}
