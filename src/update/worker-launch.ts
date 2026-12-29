import { detachedCommand, systemdPlacement, type WorkerLaunchContext } from "./systemd-scope.mjs";

export {
  isTrustedSystemdRunFile, resetSystemdRunProbeForTests, resolveSystemdRun, resolveSystemdRunAsync, SYSTEMD_SCOPE_ARGS,
} from "./systemd-scope.mjs";
export type { WorkerLaunchContext } from "./systemd-scope.mjs";

export interface DashboardRestartContext {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** The resolved scope launcher, or undefined when none is usable. */
  systemdRun: string | undefined;
  /** The OpenCodex-managed user unit (`TASK` in src/service/state.ts) without `.service`. */
  unitName: string;
  readCgroup?: () => string;
}

/**
 * Why a dashboard update must not run against this proxy, or null when it may (#7967).
 *
 * A dashboard update stops the proxy before it replaces the package, with or without a requested
 * restart, and the worker survives that stop only from its own transient scope. Only OpenCodex's
 * own user unit is restarted by the updater. A proxy inside any systemd service -- detected from
 * `INVOCATION_ID` or from a `.service` cgroup, so a unit that unsets the variable is still seen
 * -- is therefore refused unless the scope launcher works and the cgroup places it in
 * `<unitName>.service` under a per-user manager (a delegated child cgroup below it is fine). A
 * custom system unit with `User=` would lose the worker with its cgroup, and the restart would aim
 * at an unrelated, possibly inactive user unit. Outside systemd nothing changes.
 */
export function dashboardRestartRefusal(context: DashboardRestartContext): string | null {
  const platform = context.platform ?? process.platform;
  const env = context.env ?? process.env;
  if (platform !== "linux") return null;
  const { inService, units } = systemdPlacement({ env, readCgroup: context.readCgroup });
  if (!inService) return null;
  const manual = "Stop the service with its own manager, update the package from a shell (for example `ocx update`), then start the service again.";
  if (!context.systemdRun || !env.INVOCATION_ID) {
    return `Dashboard update is unavailable: this proxy runs inside a systemd service, and the update worker cannot leave the service's cgroup (no usable \`systemd-run --user --scope\`), so stopping the proxy for the update would stop the update too. ${manual}`;
  }
  const ownUnit = `${context.unitName}.service`;
  const managedByOwnUnit = units.some((found): boolean => found !== null && found.unit === ownUnit
    && found.parts.slice(0, found.index).some((part: string) => part.startsWith("user@") && part.endsWith(".service")));
  if (!managedByOwnUnit) {
    return `Dashboard update is unavailable: this proxy runs under a systemd unit that is not OpenCodex's own \`${context.unitName}.service\` user unit, so the updater can neither keep its worker alive nor restart that unit safely. ${manual}`;
  }
  return null;
}

/**
 * How to launch the dashboard update worker on POSIX. The updater stops the service it was started from,
 * so under systemd the worker needs its own scope (src/update/systemd-scope.mjs). Outside a
 * systemd-started process, or without a usable systemd-run, the plain detached spawn is unchanged.
 */
export function guiUpdateWorkerCommand(
  execPath: string,
  args: readonly string[],
  context: WorkerLaunchContext = {},
): { command: string; argv: string[] } {
  const { command, argv } = detachedCommand(execPath, args, context);
  return { command, argv };
}
