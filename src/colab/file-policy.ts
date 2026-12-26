/** Internal to the local proxy and MCP process. This helper never opens a Colab credential. */
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "../config/config-dir";

export function getColabStatePath(dir = getConfigDir()): string {
  return join(dir, "colab.json");
}

/**
 * Follow the same regular-file targets as the settings and account readers.
 * OpenCodex replaces them atomically. Neither paths nor credentials cross the protocol.
 */
export function colabPolicySnapshot(dir = getConfigDir()): { settings: string; revision: string } | undefined {
  try {
    const home = statSync(dir, { bigint: true });
    if (!home.isDirectory() || !home.ino) return undefined;
    const identity = [home.dev, home.ino];
    const include = (path: string) => {
      const file = statSync(path, { bigint: true });
      if (!file.isFile() || !file.ino) return undefined;
      identity.push(file.dev, file.ino, file.birthtimeNs, file.mtimeNs, file.size);
      return createHash("sha256").update(identity.join("/")).digest("hex");
    };
    const settings = include(getColabStatePath(dir));
    const revision = include(join(dir, "auth.json"));
    return settings && revision ? { settings, revision } : undefined;
  } catch {
    return undefined;
  }
}

export function colabPolicyRevision(dir = getConfigDir()): string | undefined {
  return colabPolicySnapshot(dir)?.revision;
}
