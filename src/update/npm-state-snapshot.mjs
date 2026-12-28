import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createStateSnapshot, markStateSnapshotSwapped, retireStateSnapshot } from "./state-snapshot.mjs";
import { restoreState } from "./state-restore.mjs";

function currentRoots() {
  return { "codex-home": effectiveCodexHome(), "user-home": homedir() };
}

export function createNpmStateSnapshot({ home, roots = currentRoots(), packageDir, readerVersion }) {
  const contractPath = join(packageDir, "update-contract.json");
  return createStateSnapshot({ home, roots, readerContractPath: existsSync(contractPath) ? contractPath : undefined, readerVersion });
}

function wslAutomountRoot() {
  try {
    let section = "";
    for (const rawLine of readFileSync("/etc/wsl.conf", "utf8").split("\n")) {
      const line = rawLine.replace(/[#;].*$/, "").trim();
      const header = line.match(/^\[(.+)\]$/);
      if (header) { section = header[1].trim().toLowerCase(); continue; }
      const root = line.match(/^root\s*=\s*(.+)$/i);
      if (section === "automount" && root) {
        const value = root[1].trim().replace(/^['"]|['"]$/g, "");
        return value.startsWith("/") ? value.replace(/\/+$/, "") || "/" : "/mnt";
      }
    }
  } catch {}
  return "/mnt";
}

export function effectiveCodexHome() {
  const explicit = process.env.CODEX_HOME?.trim();
  if (explicit) {
    const expanded = explicit === "~" ? homedir() : explicit.startsWith("~/") || explicit.startsWith("~\\") ? join(homedir(), explicit.slice(2)) : explicit;
    return resolve(expanded);
  }
  const local = join(homedir(), ".codex");
  let localDirectory = false;
  try { localDirectory = statSync(local).isDirectory(); }
  catch (error) { localDirectory = !["ENOENT", "ENOTDIR"].includes(error?.code); }
  const pathPresent = path => {
    try { statSync(path); return true; }
    catch (error) { return !["ENOENT", "ENOTDIR"].includes(error?.code); }
  };
  const inUse = localDirectory && ["config.toml", "auth.json", "sessions", "history.jsonl"].some(entry => pathPresent(join(local, entry)));
  if (localDirectory && !inUse && ["config.toml", "auth.json", "sessions", "history.jsonl"].some(entry => pathPresent(join(local, entry)))) return local;
  if (inUse) return local;
  let version = "";
  try { version = readFileSync("/proc/version", "utf8"); } catch {}
  const automount = wslAutomountRoot();
  const usersRoot = `${automount === "/" ? "" : automount}/c/Users`;
  if ((process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP || /microsoft|wsl/i.test(version)) && existsSync(usersRoot)) {
    const candidates = [];
    try {
      for (const user of readdirSync(usersRoot)) {
        if (["Default", "Default User", "Public", "All Users"].includes(user)) continue;
        const candidate = `${usersRoot}/${user}/.codex`;
        try {
          if (existsSync(join(candidate, "config.toml")) && statSync(candidate).isDirectory()) candidates.push(realpathSync(candidate));
        } catch {}
      }
    } catch {}
    const profile = process.env.USERPROFILE?.replaceAll("\\", "/").match(/^([A-Za-z]):\/Users\/([^/]+)$/)?.[2];
    const selected = profile && candidates.find(candidate => candidate.endsWith(`/${profile}/.codex`));
    if (selected) return selected;
    if (candidates.length === 1) return candidates[0];
  }
  return local;
}

export function createNpmStateSnapshotIfAllowed({ homePolicy, home, roots, packageDir, readerVersion }) {
  if (homePolicy.packageOnly || homePolicy.initial.kind === "unknown" || homePolicy.initial.kind === "foreign") return undefined;
  if (!homePolicy.authorizeMutation("package")) throw new Error("State snapshot requires verified service-home authority");
  return createNpmStateSnapshot({ home, roots, packageDir, readerVersion });
}

export function restoreNpmStateAfterRollback({ snapshot, home, roots = currentRoots() }) {
  if (!snapshot) return { keepRejected: true, result: { ok: false, error: "rollback state snapshot is unavailable for this update path" } };
  try {
    const result = restoreState({ home, roots, snapshotDir: snapshot.path });
    return { keepRejected: !result.ok, result };
  } catch (error) {
    return { keepRejected: true, result: { ok: false, error: error?.message ?? String(error) } };
  }
}

export { markStateSnapshotSwapped };

export function retireNpmStateSnapshot(snapshot) {
  try { retireStateSnapshot(snapshot); } catch { /* retention cleanup is best effort */ }
}

export function npmRollbackFailure(rollback, backup) {
  if (rollback.phase === "state-restore") return {
    childOutcome: { phase: "failed", rollbackPerformed: rollback.rollbackPerformed !== false, stateRestoreFailed: true },
    reason: "the previous package was restored but user state could not be restored; "
      + (rollback.stateRestore?.error ? rollback.stateRestore.error + "; " : "")
      + "the rejected new package was kept for inspection",
    path: rollback.rejected,
    restart: false,
  };
  return { reason: rollback.error, path: backup, restart: true };
}

/**
 * Retire the snapshot of a successful update: one that left a serving proxy, or a cold one with nothing
 * to start. A cold update that manages a service is judged by whether that service runs.
 */
export function retireNpmStateSnapshotIfHealthy(snapshot, { mayRestoreService, mayStopRuntime, stopAttempted, runtimeLiveness }) {
  if (!snapshot || snapshot.recoveryPending === true) return;
  const cold = mayStopRuntime && !mayRestoreService && !stopAttempted;
  if (cold || (mayRestoreService || mayStopRuntime) && runtimeLiveness === "live") retireNpmStateSnapshot(snapshot);
}
