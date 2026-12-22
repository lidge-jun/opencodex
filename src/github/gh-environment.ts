import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";

/** Scope headless D-Bus suppression to gh; preserve configured and desktop buses. */
export function ghEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
  uid: number | undefined = process.getuid?.(),
  readText: (path: string) => string = path => readFileSync(path, "utf8"),
): NodeJS.ProcessEnv {
  const address = env.DBUS_SESSION_BUS_ADDRESS;
  if (platform !== "linux" || (address && address !== "autolaunch:")) return { ...env };
  // An existing session bus is handed to gh explicitly, in the order gh's D-Bus library discovers
  // one: /run/user/<uid>/bus, then the address recorded in /run/user/<uid>/dbus-session
  // (https://github.com/godbus/dbus/blob/v5.2.2/conn_other.go). SSH sessions often lack
  // XDG_RUNTIME_DIR but still have these. A bus under another XDG_RUNTIME_DIR comes last, where gh
  // would otherwise have autolaunched a new bus.
  const defaultDir = uid === undefined ? undefined : `/run/user/${uid}`;
  const found = socketAddress(defaultDir, exists)
    ?? recordedSessionAddress(defaultDir, readText)
    ?? socketAddress(env.XDG_RUNTIME_DIR, exists);
  if (found) return { ...env, DBUS_SESSION_BUS_ADDRESS: found };
  // The D-Bus specification triggers autolaunch only for an unset address or
  // "autolaunch:". An unsupported transport fails without launching a bus:
  // https://dbus.freedesktop.org/doc/dbus-specification.html#message-bus-types-login
  return { ...env, DBUS_SESSION_BUS_ADDRESS: "disabled:" };
}

function socketAddress(dir: string | undefined, exists: (path: string) => boolean): string | undefined {
  const bus = dir ? posix.join(dir, "bus") : undefined;
  return bus && exists(bus) ? `unix:path=${escapeDbusAddressValue(bus)}` : undefined;
}

/** The address in a `dbus-session` file; a missing or malformed file, or one asking for autolaunch, has none. */
function recordedSessionAddress(dir: string | undefined, readText: (path: string) => string): string | undefined {
  if (!dir) return undefined;
  let text: string;
  try { text = readText(posix.join(dir, "dbus-session")); } catch { return undefined; }
  const address = /^DBUS_SESSION_BUS_ADDRESS=([a-z]+:[^\s\0]+)[\r\n]*$/.exec(text)?.[1];
  return address?.startsWith("autolaunch:") ? undefined : address;
}

/**
 * Escape a D-Bus address value. Bytes outside [-0-9A-Za-z_/.\*] must be written as %XX, or a
 * path with a comma, semicolon or equals sign would split the address.
 * https://dbus.freedesktop.org/doc/dbus-specification.html#addresses
 */
export function escapeDbusAddressValue(value: string): string {
  let out = "";
  for (const byte of new TextEncoder().encode(value)) {
    const char = String.fromCharCode(byte);
    out += /[-0-9A-Za-z_/.\*]/.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}
