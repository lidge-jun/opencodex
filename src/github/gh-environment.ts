import { existsSync } from "node:fs";
import { posix } from "node:path";

/** Scope headless D-Bus suppression to gh; preserve configured and desktop buses. */
export function ghEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
  uid: number | undefined = process.getuid?.(),
): NodeJS.ProcessEnv {
  const address = env.DBUS_SESSION_BUS_ADDRESS;
  if (platform !== "linux" || (address && address !== "autolaunch:")) return { ...env };
  // godbus also finds the systemd user bus at /run/user/<uid>/bus without XDG_RUNTIME_DIR
  // (SSH sessions often lack it), so an existing default socket is left to gh as well.
  const runtimeDir = env.XDG_RUNTIME_DIR || (uid === undefined ? undefined : `/run/user/${uid}`);
  if (runtimeDir && exists(posix.join(runtimeDir, "bus"))) return { ...env };
  // The D-Bus specification triggers autolaunch only for an unset address or
  // "autolaunch:". An unsupported transport fails without launching a bus:
  // https://dbus.freedesktop.org/doc/dbus-specification.html#message-bus-types-login
  return { ...env, DBUS_SESSION_BUS_ADDRESS: "disabled:" };
}
