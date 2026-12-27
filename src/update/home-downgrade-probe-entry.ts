import { parseStrictSemver } from "../lib/strict-semver";
import { readHomeDowngradeGuard } from "../link/child-replant";
import { linkStorePath } from "../link/paths";
import { readLinkStore } from "../link/store";
import { HOME_DOWNGRADE_PROBE_ARG, mayLowerVersion } from "./plain-downgrade-guard.mjs";

/** The Home downgrade guard for a plain update. Unlike the orchestrated plan it may have no target version to compare. */
export function readPlainDowngradeGuard(current: string, target: string | null): { blocked: boolean; notice: string | null } {
  try {
    // Before any record is read: a damaged one must not stop an update.
    if (!mayLowerVersion(current, target)) return { blocked: false, notice: null };
    if (parseStrictSemver(current) && parseStrictSemver(target)) return readHomeDowngradeGuard(current, target!);
    if (readLinkStore(linkStorePath()).links.length === 0) return { blocked: false, notice: null };
    return { blocked: true, notice: "opencodex: could not tell whether this update installs an older version, which could leave linked Children behind. Check the connection to the package registry, then run this command again." };
  } catch (error) {
    return { blocked: true, notice: `opencodex: this update could install an older version, and this Home's record of linked Children could not be read (${error instanceof Error ? error.message : String(error)}). Make it readable, then run this command again.` };
  }
}

// A direct Bun entry for the Node launcher, which cannot load the TypeScript guard.
if (import.meta.main) {
  const [name, current, target, ...rest] = process.argv.slice(2);
  if (name !== HOME_DOWNGRADE_PROBE_ARG || current === undefined || target === undefined || rest.length > 0) process.exitCode = 1;
  else console.log(JSON.stringify({ schemaVersion: 1, ...readPlainDowngradeGuard(current, target || null) }));
}
