import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readRuntimePort } from "../config/process-state";
import { proxyIdentityAt } from "../server/proxy-liveness";
import { currentVersion, detectInstall } from "./index";
import { ownedArtifactRmAsync } from "./mutation-guard.mjs";
import { closeSwap, installedPackageVersion, listUpdateBackups, readSwapState, recoveryMarkerPath } from "./transactional-install.mjs";

/**
 * An npm update keeps the previous version in `.ocx-backup-*` next to the package. Complete files
 * do not show that the new version starts, so the proxy itself settles the question: once it has
 * answered its own /healthz with its own PID and version for several checks in a row, the backups
 * have done their job and are removed.
 */
export const CONFIRMATION_INTERVAL_MS = 5_000;
export const CONFIRMATION_STREAK = 3;
/** Ten minutes. A proxy that is not provably healthy by then keeps its backups until its next start. */
const CONFIRMATION_MAX_CHECKS = 120;

export interface BackupConfirmationDeps {
  installer: () => string;
  packageDir: string;
  version: () => string;
  pid: number;
  runtime: (pid: number) => { port: number; hostname?: string } | null;
  identity: (port: number, opts: { hostname?: string; expectedPid?: number }) => Promise<{ pid: number | null; version?: string } | null>;
  close: typeof closeSwap;
  remove: (path: string, options: { recursive?: boolean; force: true }) => Promise<void>;
  warn: (line: string) => void;
}

const defaults: BackupConfirmationDeps = {
  installer: detectInstall,
  packageDir: resolve(dirname(fileURLToPath(import.meta.url)), "..", ".."),
  version: currentVersion,
  pid: process.pid,
  runtime: readRuntimePort,
  identity: proxyIdentityAt,
  close: closeSwap,
  remove: ownedArtifactRmAsync,
  warn: line => console.warn(line),
};

/**
 * Snapshot the backups now and return the check that settles them, or null when there are none.
 * Only backups that existed when this process started are ever removed: a later update's backup
 * holds the tree this very process came from.
 */
export function createBackupConfirmation(deps: BackupConfirmationDeps = defaults): (() => Promise<"pending" | "confirmed" | "unsettled" | "superseded">) | null {
  if (deps.installer() !== "npm") return null;
  const names = listUpdateBackups(deps.packageDir);
  if (names.length === 0) return null;
  const version = deps.version();
  const scopeDir = dirname(deps.packageDir);
  let streak = 0;
  return async () => {
    const runtime = deps.runtime(deps.pid);
    const identity = runtime
      ? await deps.identity(runtime.port, { hostname: runtime.hostname, expectedPid: deps.pid }).catch(() => null)
      : null;
    streak = identity?.pid === deps.pid && identity.version === version ? streak + 1 : 0;
    if (streak < CONFIRMATION_STREAK) return "pending";
    // The package was replaced under this process, so its health says nothing about those files.
    if (installedPackageVersion(deps.packageDir) !== version) return "superseded";
    let kept = 0, unsettled = false;
    for (const name of names) {
      const container = join(scopeDir, name);
      if (readSwapState(container).kind === "unknown") { kept += 1; continue; } // a newer format: not ours to judge
      // Closed first. A backup that cannot be deleted below must not come back later, for example
      // when Bun goes missing from a version that was confirmed long ago.
      const closed = deps.close(container, "committed");
      try {
        // The manifest first: every restore path requires it, so a removal that stops halfway
        // leaves a remnant that can never be put back. Asynchronous, because this process serves.
        await deps.remove(join(container, "opencodex", "package.json"), { force: true });
        await deps.remove(container, { recursive: true, force: true });
      } catch (error) {
        kept += 1;
        const code = (error as NodeJS.ErrnoException | null)?.code ?? "unknown error";
        unsettled ||= !closed;
        deps.warn(closed
          ? `Could not remove the previous version's backup ${name} (${code}); the next healthy start retries.`
          : `Could not settle the previous version's backup ${name} (${code}). It could be restored if this version's files break; delete it by hand as the owner of the package folder.`);
      }
    }
    if (kept === 0) await deps.remove(recoveryMarkerPath(scopeDir), { force: true }).catch(() => {});
    return unsettled ? "unsettled" : "confirmed";
  };
}

/** Start the background checks of this proxy. The timer never keeps the process alive. */
export function startBackupConfirmation(check = createBackupConfirmation()): void {
  if (!check) return;
  let checks = 0;
  const schedule = () => {
    setTimeout(() => {
      void check().catch(() => "pending" as const).then(outcome => {
        checks += 1;
        if (outcome === "pending" && checks < CONFIRMATION_MAX_CHECKS) schedule();
      });
    }, CONFIRMATION_INTERVAL_MS).unref();
  };
  schedule();
}
