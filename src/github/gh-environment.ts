import { existsSync } from "node:fs";
import { join } from "node:path";

/** Scope headless D-Bus suppression to gh; preserve configured and desktop buses. */
export function ghEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): NodeJS.ProcessEnv {
  const address = env.DBUS_SESSION_BUS_ADDRESS;
  if (platform !== "linux" || (address && address !== "autolaunch:")
    || (env.XDG_RUNTIME_DIR && exists(join(env.XDG_RUNTIME_DIR, "bus")))) return { ...env };
  // The D-Bus specification triggers autolaunch only for an unset address or
  // "autolaunch:". An unsupported transport fails without launching a bus:
  // https://dbus.freedesktop.org/doc/dbus-specification.html#message-bus-types-login
  return { ...env, DBUS_SESSION_BUS_ADDRESS: "disabled:" };
}
