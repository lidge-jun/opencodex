import { readBoundedRegularFileSync } from "../../lib/bounded-file-read";
import { parseStrictSemver } from "../../lib/strict-semver";
import { localDesktopCliManifests } from "../mac-app-bundle";
import { codexVersionSupportsCustomEfforts, codexVersionSupportsPersistent } from "../runtime-types";
import type { BundledCatalogDeps } from "./bundled";
import {
  acceptCatalogGatherSourcePath, DESKTOP_CLI_MANIFEST_LIMIT, readCatalogGatherSource,
  type CatalogFilesystemEvidenceSession,
} from "./filesystem-evidence";

function manifestText(path: string, deps: BundledCatalogDeps, session?: CatalogFilesystemEvidenceSession) {
  if (session) {
    acceptCatalogGatherSourcePath(session, "desktop-cli-manifest", path);
    const bytes = readCatalogGatherSource(session, "desktop-cli-manifest");
    return bytes && Buffer.from(bytes).toString("utf8");
  }
  try {
    return deps.readFileSync ? deps.readFileSync(path, "utf8")
      : readBoundedRegularFileSync(path, DESKTOP_CLI_MANIFEST_LIMIT).toString("utf8");
  } catch {
    return null;
  }
}

export function localCatalogEfforts(
  supported: ReadonlySet<string> | null,
  version: string | null,
  deps: BundledCatalogDeps,
  session?: CatalogFilesystemEvidenceSession,
): ReadonlySet<string> | null {
  if (!supported?.size || supported.has("persistent") || !codexVersionSupportsCustomEfforts(version)
    || !parseStrictSemver(version) || deps.commandCandidates || deps.execFileSync || deps.execFile || deps.configDir) return supported;
  for (const path of localDesktopCliManifests(deps)) {
    const text = manifestText(path, deps, session);
    if (!text) continue;
    try {
      const desktop = parseStrictSemver(JSON.parse(text)?.version);
      if (desktop && codexVersionSupportsPersistent(desktop.raw.split("+", 1)[0]!)) return new Set(supported).add("persistent");
    } catch {
      continue;
    }
  }
  return supported;
}
