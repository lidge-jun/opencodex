import { join } from "node:path";

/**
 * Environment for a child process that must not see an opencodex service of the machine the tests run on.
 *
 * A temporary HOME alone is not enough on Linux: systemctl still reaches the user's own systemd, which can know a unit whose
 * file the temporary HOME does not have. Ownership is unproven then, and the child refuses to write.
 */
export function withoutHostService(root: string): Record<string, string> {
  return { HOME: root, XDG_CONFIG_HOME: join(root, ".config"), XDG_DATA_HOME: join(root, ".local", "share"), XDG_RUNTIME_DIR: root, DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(root, "no-bus")}` };
}
