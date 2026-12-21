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
  // An existing session bus is handed to gh explicitly. gh's D-Bus library may only look at
  // /run/user/<uid>/bus, so a bus under another XDG_RUNTIME_DIR would otherwise be missed and
  // autolaunched again; SSH sessions often lack XDG_RUNTIME_DIR but still have the default socket.
  const runtimeDirs = [env.XDG_RUNTIME_DIR, uid === undefined ? undefined : `/run/user/${uid}`];
  for (const dir of runtimeDirs) {
    const bus = dir ? posix.join(dir, "bus") : undefined;
    if (bus && exists(bus)) return { ...env, DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus}` };
  }
  // The D-Bus specification triggers autolaunch only for an unset address or
  // "autolaunch:". An unsupported transport fails without launching a bus:
  // https://dbus.freedesktop.org/doc/dbus-specification.html#message-bus-types-login
  return { ...env, DBUS_SESSION_BUS_ADDRESS: "disabled:" };
}
