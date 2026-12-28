import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { codexFastPathReason, isClaudeShimMaintenance } from "../lib/forwarded-argv.mjs";
import { createStateSnapshot, markStateSnapshotSwapped, retireStateSnapshot } from "./state-snapshot.mjs";
import { inspectStateRestore, previousVersionReadsState, restoreState } from "./state-restore.mjs";
import { SNAPSHOT_FENCE_FILENAME, SNAPSHOT_MANIFEST_FILENAME } from "./state-snapshot-registry.mjs";
import { stateRestoreRecoverySteps } from "./update-failure-guidance.mjs";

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
  } catch { /* no readable wsl.conf: the default mount root applies */ }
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
  try { version = readFileSync("/proc/version", "utf8"); } catch { /* not Linux: the environment variables below decide */ }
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
        } catch { /* another user's profile may be unreadable, and then it is no candidate */ }
      }
    } catch { /* the Windows profiles cannot be listed: the local home applies */ }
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

/** Put the user state back while the new version is still installed. Never throws. */
export function restoreNpmState({ snapshot, home, roots = currentRoots() }) {
  if (!snapshot) return { ok: false, error: "rollback state snapshot is unavailable for this update path" };
  try { return restoreState({ home, roots, snapshotDir: snapshot.path }); }
  catch (error) { return { ok: false, error: error?.message ?? String(error) }; }
}

/** Commands that start a proxy, start one when none runs, or restart the one that serves. */
const STARTS_PROXY = new Set(["start", "restart", "ensure", "gui", "sync", "disconnect", "service", "update", "claude", "codex", "opencode", "mcode", "mmx", "internal", "__tray-start", "__tray-restart", "__gui-update-worker"]);
const SERVICE_WITHOUT_START = new Set(["status", "stop", "uninstall", "remove", "claim"]);
const CLAUDE_WITHOUT_START = new Set(["desktop", "intercept", "remote", "config"]);

/** Follows parseCliHead in src/cli/root.ts: help counts before "--" only, and never for Codex or the Claude shim. */
function mayStartProxy(args) {
  const [command, first] = args;
  if (!STARTS_PROXY.has(command)) return false;
  if (command === "codex") return codexFastPathReason(args.slice(1)) === null;
  if (command === "internal") return ["claude-shim-launch", "claude-shim-prepare"].includes(first) && !isClaudeShimMaintenance(args.slice(3));
  const boundary = args.indexOf("--");
  const own = args.slice(1, boundary < 0 ? undefined : boundary);
  if (own[0] === "help" || own.includes("--help") || own.includes("-h")) return false;
  if (command === "claude") return !CLAUDE_WITHOUT_START.has(first);
  if (command === "gui") return args.length === 1;
  if (command === "update") return !own.includes("--plan");
  // With a plain first argument this command detaches one gateway client.
  if (command === "disconnect") return !own.includes("--orphaned-token") && (!first || first.startsWith("-"));
  return command !== "service" || !SERVICE_WITHOUT_START.has(own.find(arg => !arg.startsWith("-")));
}

/** Whether nothing has this name. A link without a target is still there, although reading it says ENOENT. */
function absent(path) {
  try { return !readdirSync(dirname(path)).includes(basename(path)); }
  catch (error) { return error?.code === "ENOTDIR" || error?.code === "ENOENT" && absent(dirname(path)); }
}

/** The spelling that the snapshot records and the updater prints: no link and no Windows short name (RUNNER~1). */
function canonicalHome(home) {
  try { return realpathSync.native(home); }
  catch { return home; } // a home that is not there has no backups either, and the caller finds that out
}

/** "interrupted", "unknown" when that cannot be ruled out, or null. */
function unfinishedRestore(dir) {
  try { return inspectStateRestore(dir).state === "interrupted" ? "interrupted" : null; }
  catch {
    // The attempt itself cannot be read. Its fence alone still tells whether a restore had begun.
    const fence = join(dir, SNAPSHOT_FENCE_FILENAME);
    let record;
    try { record = JSON.parse(readFileSync(fence, "utf8")); }
    // Without a fence only an attempt that never got its manifest is safe: it was given up before its first copy.
    catch (error) { return ["ENOENT", "ENOTDIR"].includes(error?.code) && absent(fence) && absent(join(dir, SNAPSHOT_MANIFEST_FILENAME)) ? null : "unknown"; }
    if (["in-progress", "failed"].includes(record?.state)) return "interrupted";
    return record?.schema === 1 && "update-" + record.attemptId === basename(dir) && ["creating", "incomplete", "complete"].includes(record.state) ? null : "unknown";
  }
}

/**
 * Whether the package from before an update may come back without a state restore. The swap record names the
 * snapshot, so this needs neither the home of the caller nor a fence that a failed rollback managed to write.
 * A snapshot folder that is gone was moved away by a person who settled the state by hand.
 */
export function previousPackageMayReturn(snapshotDir) {
  if (absent(snapshotDir)) return true;
  try { return unfinishedRestore(snapshotDir) === null && previousVersionReadsState(snapshotDir); }
  catch { return false; }
}

/**
 * Why this command may not run now, or null. While a state restore is unfinished, some stores hold the
 * state from before the update and others the state after it, so no version may start on them, and an
 * update may not take its snapshot of them. The Node launcher asks this, and src/cli/root.ts asks it
 * again for every start, also for the services and helpers that do not pass that launcher.
 */
export function interruptedRestoreRefusal(args, home) {
  if (!mayStartProxy(args)) return null;
  const backups = join(canonicalHome(home), "backups");
  let names;
  try { names = readdirSync(backups); }
  catch (error) {
    if (error?.code === "ENOTDIR" || error?.code === "ENOENT" && absent(backups)) return null;
    return `opencodex: the update backups in ${backups} cannot be read (${error?.code ?? "unknown error"}), so an unfinished state restore cannot be ruled out. Nothing was started or updated.`;
  }
  const found = names.filter(name => name.startsWith("update-")).map(name => join(backups, name))
    .map(path => ({ dir: path, state: unfinishedRestore(path) })).filter(({ state }) => state);
  const { dir, state } = found.find(entry => entry.state === "interrupted") ?? found[0] ?? {};
  if (!dir) return null;
  return stateRestoreRecoverySteps(dir, state === "unknown"
    ? "opencodex: the record of an earlier update cannot be read, so an unfinished state restore cannot be ruled out. Nothing was started or updated. First make the files in the folder below readable and start again. If that does not help, settle your files by hand. Those from before the update may be in that folder."
    : "opencodex: a failed update was putting your previous settings back and did not finish, so your files may be partly from before the update and partly from after it. Nothing was started or updated.").join("\n");
}

/**
 * An updater's authority for everything that starts a proxy, asked right before the start. An updater gives its
 * lease back before a service repair, so another one can have begun a restore since the first check, and the
 * installed launcher may be too old to know the fence.
 */
export function startAuthorizer(authorizeMutation, home) {
  return kind => {
    if (authorizeMutation(kind) !== true) return false;
    const refusal = interruptedRestoreRefusal(["restart"], home());
    if (refusal) console.error(refusal);
    return refusal === null;
  };
}

export { markStateSnapshotSwapped };

export function retireNpmStateSnapshot(snapshot) {
  try { retireStateSnapshot(snapshot); } catch { /* retention cleanup is best effort */ }
}

/** What a failed rollback means for the rest of the update. "snapshotDir" is where the state from before it is kept. */
export function npmRollbackFailure(rollback, snapshotDir) {
  // Without a live package there is nothing to start.
  if (rollback.phase === "double-fault") return { childOutcome: { phase: "failed", rollbackPerformed: false }, reason: rollback.error, restart: false };
  if (rollback.phase !== "state-restore") return { reason: rollback.error, restart: true };
  return {
    childOutcome: { phase: "failed", rollbackPerformed: false, stateRestoreFailed: true },
    reason: `the user state from before the update could not be restored (${rollback.error}), so the package was left as it is and nothing was started`,
    advice: stateRestoreRecoverySteps(snapshotDir),
    restart: false,
  };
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
