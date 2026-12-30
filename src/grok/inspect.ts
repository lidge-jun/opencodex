import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { findManagedRegion, isDirectory, resolveGrokHome } from "./inject";

export type GrokInspection =
  /** No fence, or no config file. */
  | { kind: "absent" }
  /** A well-formed fence we own. */
  | { kind: "present" }
  /** No GROK_HOME at all. */
  | { kind: "not_installed" }
  /** Begin marker without an end marker — a disable would refuse. */
  | { kind: "orphaned_marker" }
  /** The file is there and cannot be read, so nothing is known about the fence. */
  | { kind: "unreadable" };

export function inspectGrokConfig(opts: { grokHome?: string } = {}): GrokInspection {
  const grokHome = resolveGrokHome(opts.grokHome);
  if (!isDirectory(grokHome)) return { kind: "not_installed" };
  const configPath = join(grokHome, "config.toml");
  if (!existsSync(configPath)) return { kind: "absent" };
  let content: string;
  try {
    content = readFileSync(configPath, "utf8");
  } catch {
    return { kind: "unreadable" };
  }
  const region = findManagedRegion(content);
  if (!region) return { kind: "absent" };
  return region.orphaned ? { kind: "orphaned_marker" } : { kind: "present" };
}
