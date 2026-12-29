/** Which installation gets a startup selector, and the Node that may run it. Leaf module, because state.ts records both. */
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { posix, win32 } from "node:path";
import { filterTransientServicePath } from "../lib/transient-service-path";
import { detectInstallFromPath } from "../update/install-detection.mjs";

/**
 * The long name of a Windows folder. The selector cannot find it out from a short one (OPENCO~1) once that folder is missing,
 * and nobody recognizes an npm installation in NODE_M~1.
 */
function longName(root: string): string {
  if (process.platform !== "win32" || !/~\d/.test(root)) return root;
  try { return realpathSync.native(root); } catch { return root; }
}

/** The package folder of an npm installation, or null. Only npm updates keep a previous version beside the package. */
export function selectorPackageRoot(cli: string | null): string | null {
  if (!cli) return null;
  // A backslash alone says nothing, because a POSIX folder name may contain one.
  const root = longName((/^(?:[A-Za-z]:[\\/]|\\\\)/.test(cli) ? win32 : posix).join(cli, "..", "..", ".."));
  return detectInstallFromPath(root) === "npm" ? root : null;
}

/** Whether every service definition can hold this path. The XML of a plist has no way to write the other control characters. */
export function fitsDefinition(path: string): boolean {
  return !/[\0-\x08\x0b\x0c\x0e-\x1f\p{Cs}\ufffe\uffff]/u.test(path);
}

function isProgram(path: string): boolean {
  try {
    if (!fitsDefinition(path) || !statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch { return false; }
}

/**
 * The last program that may run the selector, when no Bun of this installation is left. The recorded one wins over the
 * PATH of whoever repairs the service, or each other shell would rewrite the definition and restart a healthy service.
 */
export function selectorNodePath(
  recorded: string | undefined, path = process.env.PATH ?? "", platform: NodeJS.Platform = process.platform,
): string | undefined {
  const tools = platform === "win32" ? win32 : posix;
  if (recorded && tools.isAbsolute(recorded) && isProgram(recorded)) return recorded;
  const separator = platform === "win32" ? ";" : ":";
  return filterTransientServicePath(path, separator, platform).split(separator)
    .filter(entry => tools.isAbsolute(entry))
    .map(entry => tools.join(entry, platform === "win32" ? "node.exe" : "node"))
    .find(isProgram);
}
