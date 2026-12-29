import pkg from "../../package.json" with { type: "json" };

type PackageManifest = { version?: unknown; gitHead?: unknown };

export function packageVersion(fallback = "unknown"): string {
  const version = (pkg as PackageManifest).version;
  return typeof version === "string" ? version : fallback;
}

/** The commit a released package was built from. release.yml writes it, so a source checkout has none. */
export function packageCommit(): string | null {
  const commit = (pkg as PackageManifest).gitHead;
  return typeof commit === "string" && /^[0-9a-f]{40}$/.test(commit) ? commit : null;
}
