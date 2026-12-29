/**
 * Start a process outside the cgroup of the systemd service that starts it.
 *
 * A child of the systemd user service stays in that service's cgroup even when detached, and the
 * generated unit keeps the default KillMode=control-group, so stopping the service kills the child with
 * it (#5750). "systemd-run --user --scope" moves the command into its own transient scope first and
 * execs it in place, so the returned PID is still the command's.
 *
 * Plain ESM: the dashboard update worker is launched from Bun (src/update/worker-launch.ts), and the
 * boot probation controller also from the Node launcher.
 */
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { probeSpawn, probeSpawnSync } from "./mutation-guard.mjs";

export const SYSTEMD_SCOPE_ARGS = Object.freeze(["--user", "--scope", "--quiet", "--collect", "--"]);

// Absolute install paths only — PATH is never consulted, so a caller-controlled entry cannot
// redirect the launch. `/usr/local/bin` is where systemd lands when built or stowed outside the
// distro layout, and `/run/current-system/sw/bin` is the NixOS layout, where the binary lives
// nowhere else even though the user bus works. A candidate only counts when the binary and its
// directory are root-owned and not group/world-writable, so a lower-trust local actor cannot
// plant the launcher the scope probe execs.
const TRUSTED_SYSTEMD_RUN_PATHS = [
  "/usr/bin/systemd-run", "/bin/systemd-run", "/usr/local/bin/systemd-run",
  "/run/current-system/sw/bin/systemd-run",
];

const GROUP_OR_WORLD_WRITE = 0o022;

// stat (follow) rather than lstat: a root-owned symlink to a user-writable directory must fail
// on the target's mode, not pass on the symlink's (mirrors isTrustedSystemPath in
// src/codex/desktop-app/linux.ts).
function rootOnlyWritable(path, stat = statSync) {
  try {
    const st = stat(path);
    return st.uid === 0 && (st.mode & GROUP_OR_WORLD_WRITE) === 0;
  } catch {
    return false;
  }
}

// "Executable" here includes trust: the binary and its directory must be root-owned and not
// group/world-writable. /usr/local/bin is group-writable on some systems, and a planted or
// replaced systemd-run there would be exec'd by the scope probe under the service account;
// the fallback is the plain detached spawn, so nothing breaks when it is skipped.
// Exported for unit tests.
export function isTrustedSystemdRunFile(path, deps = {}) {
  try {
    if (!isAbsolute(path)) return false;
    (deps.accessSync ?? accessSync)(path, constants.X_OK);
    // The lexical path may be a symlink. Checking the link's own parent only proves
    // the *entry* is pinned; the file it resolves to — and every ancestor able to
    // substitute that resolved file — is what the scope probe will actually exec.
    const realpath = deps.realpathSync ?? realpathSync;
    const resolved = realpath(path);
    const stat = deps.statSync ?? statSync;
    const st = stat(resolved);
    if (!(st.isFile() && st.uid === 0 && (st.mode & GROUP_OR_WORLD_WRITE) === 0)) {
      return false;
    }
    for (const start of [dirname(path), dirname(resolved)]) {
      for (let dir = start, previous = ""; dir !== previous; previous = dir, dir = dirname(dir)) {
        if (!rootOnlyWritable(dir, stat)) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/** Scope discovery gets only user-bus identity, never inherited management credentials. */
function scopeProbeEnvironment() {
  const env = { PATH: "/usr/bin:/bin" };
  for (const name of ["HOME", "USER", "LOGNAME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return env;
}

const systemdRunHooks = {
  isExecutableFile: isTrustedSystemdRunFile,
  // Run a real scope with the same absolute binary as its harmless version payload.
  // Probing only the outer --version would not verify the user bus.
  probeScope: path => {
    const probe = probeSpawnSync(path, [...SYSTEMD_SCOPE_ARGS, path, "--version"], { stdio: "ignore", timeout: 5_000, env: scopeProbeEnvironment() });
    return !probe.error && probe.status === 0;
  },
  probeScopeAsync: path => new Promise(resolve => {
    const probe = probeSpawn(path, [...SYSTEMD_SCOPE_ARGS, path, "--version"], { stdio: "ignore", env: scopeProbeEnvironment() });
    probe.unref();
    const timer = setTimeout(() => {
      try { probe.kill("SIGKILL"); } catch { /* failed termination is not a successful probe */ }
      resolve(false);
    }, 5_000);
    timer.unref();
    probe.once("error", () => { clearTimeout(timer); resolve(false); });
    probe.once("close", code => { clearTimeout(timer); resolve(code === 0); });
  }),
};

let systemdRunProbe;
let systemdRunProbePending;

export function resolveSystemdRun(hooks = systemdRunHooks) {
  if (systemdRunProbe === undefined) {
    systemdRunProbe = null;
    for (const command of TRUSTED_SYSTEMD_RUN_PATHS) {
      if (!hooks.isExecutableFile(command)) continue;
      if (hooks.probeScope(command)) {
        systemdRunProbe = command;
        break;
      }
    }
  }
  return systemdRunProbe ?? undefined;
}

/**
 * Management-request path variant. The synchronous resolver blocks the shared
 * event loop for up to four sequential five-second scope probes on first use;
 * the dashboard update route awaits this instead, so probing overlaps other
 * requests. Concurrent first callers share one probe pass.
 */
export async function resolveSystemdRunAsync(hooks = systemdRunHooks) {
  if (systemdRunProbe !== undefined) return systemdRunProbe ?? undefined;
  if (!systemdRunProbePending) {
    systemdRunProbePending = (async () => {
      const probeScope = hooks.probeScopeAsync ?? (async path => hooks.probeScope(path));
      for (const command of TRUSTED_SYSTEMD_RUN_PATHS) {
        if (!hooks.isExecutableFile(command)) continue;
        if (await probeScope(command)) {
          return command;
        }
      }
      return null;
    })();
  }
  const found = await systemdRunProbePending;
  // Honor a cache the sync resolver may have filled while the probe ran — the
  // older observation wins so every caller converges on one launcher.
  if (systemdRunProbe === undefined) systemdRunProbe = found;
  return systemdRunProbe ?? undefined;
}

export function resetSystemdRunProbeForTests() {
  systemdRunProbe = undefined;
  systemdRunProbePending = undefined;
}

function cgroupPaths(cgroup) {
  const rows = cgroup.split("\n").map(line => line.split(":")).filter(parts => parts.length >= 3);
  // cgroup v2 ("0::") or the v1 systemd hierarchy name the unit; controller lines are noise.
  const unified = rows.filter(parts => parts[1] === "" || parts[1] === "name=systemd");
  return (unified.length > 0 ? unified : rows).map(parts => parts.slice(2).join(":").trim()).filter(Boolean);
}

/** The innermost systemd unit named by a cgroup path: its last `.service` or `.scope` component. */
function innermostUnit(path) {
  const parts = path.split("/");
  for (let index = parts.length - 1; index >= 0; index--) {
    const part = parts[index];
    if (part.endsWith(".service") || part.endsWith(".scope")) return { unit: part, index, parts };
  }
  return null;
}

/**
 * Whether this process sits in a systemd service, and in which units. The innermost unit decides: a
 * terminal or app scope below the per-user manager (user@<uid>.service/app.slice/vte-spawn-1.scope) is not
 * a service, a system or user service is. The observed cgroup wins over an inherited INVOCATION_ID (a shell
 * moved into its own scope keeps the variable, a unit can unset it), and without an observation the variable
 * alone fails closed. "observed" is false when nothing proves the answer, and a caller that has to outlive
 * the service may not take that for "outside". A path that names no unit, like "/", can be the view from
 * inside a service with its own cgroup namespace, so it proves something only where systemd does not run.
 */
export function systemdPlacement({
  env = process.env, readCgroup = () => readFileSync("/proc/self/cgroup", "utf8"), systemdRuns = () => existsSync("/run/systemd/system"),
} = {}) {
  let cgroup = null;
  try { cgroup = readCgroup(); } catch { /* not observable */ }
  const paths = cgroup === null ? [] : cgroupPaths(cgroup);
  const units = paths.map(innermostUnit);
  const named = units.filter(found => found !== null);
  const inService = named.length > 0
    ? named.some(found => found.unit.endsWith(".service") && !found.unit.startsWith("user@"))
    : Boolean(env.INVOCATION_ID);
  return { inService, units, observed: inService || named.length > 0 || (paths.length > 0 && !systemdRuns()) };
}

/** "systemd-run" with the arguments that run "execPath" with "args" in a scope of its own. */
export function scopedCommand(systemdRun, execPath, args) {
  return { command: systemdRun, argv: [...SYSTEMD_SCOPE_ARGS, execPath, ...args] };
}

/** The command for a child that should leave the service that started it when it can. */
export function detachedCommand(execPath, args, context = {}) {
  const platform = context.platform ?? process.platform;
  const env = context.env ?? process.env;
  const underSystemd = platform === "linux" && Boolean(env.INVOCATION_ID);
  const systemdRun = underSystemd ? (context.resolveSystemdRun ?? resolveSystemdRun)() : undefined;
  return systemdRun ? scopedCommand(systemdRun, execPath, args) : { command: execPath, argv: [...args] };
}
