/** Internal to the local proxy and MCP process. This helper never opens a Colab credential. */
import { createHash } from "node:crypto";
import { lstatSync, statSync } from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "../config/config-dir";

export function getColabStatePath(dir = getConfigDir()): string {
  return join(dir, "colab.json");
}

/**
 * OpenCodex replaces colab.json atomically. Bind a proxy decision to that exact
 * settings file and home, without sending the path or reading the client secret.
 */
export function colabPolicyRevision(dir = getConfigDir()): string | undefined {
  try {
    const home = statSync(dir, { bigint: true });
    const file = lstatSync(getColabStatePath(dir), { bigint: true });
    if (!home.isDirectory() || !file.isFile() || !home.ino || !file.ino) return undefined;
    const identity = [home.dev, home.ino, file.dev, file.ino, file.birthtimeNs, file.mtimeNs, file.size];
    return createHash("sha256").update(identity.join("/")).digest("hex");
  } catch {
    return undefined;
  }
}
