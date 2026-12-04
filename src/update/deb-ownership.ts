/**
 * Whether this ocx executable belongs to an installed Debian package (the desktop app's .deb installs the
 * CLI at /usr/bin/ocx). Such an install is updated by installing the next .deb, which needs root, so
 * `ocx update` and the dashboard's update check name that command instead of a reinstall hint, and a
 * Home names it for a Child whose CLI sits at that path. Nothing here escalates or installs anything.
 */
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";

/** Only this dpkg-query is trusted: never one found on PATH. */
export const DPKG_QUERY = "/usr/bin/dpkg-query";
/** Where the desktop app's Debian package installs the CLI. */
export const DEB_CLI_PATH = "/usr/bin/ocx";
const QUERY_TIMEOUT_MS = 2_000;
/** "pkg[:arch][, pkg[:arch]]...: /path", as dpkg-query -S prints it under LC_ALL=C. */
const OWNER_LINE = /^(.+?): (\/.*)$/;
const PACKAGE = /^([a-z0-9][a-z0-9+.-]+)(?::[a-z0-9-]+)?$/;

export interface DebOwnershipIo {
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
  realpath?: (path: string) => string;
  query?: (args: string[]) => { status: number | null; stdout: string } | null;
}

function runQuery(args: string[]): { status: number | null; stdout: string } | null {
  const result = spawnSync(DPKG_QUERY, args, {
    encoding: "utf8", timeout: QUERY_TIMEOUT_MS, shell: false, env: { LC_ALL: "C", PATH: "/usr/bin:/bin" }, maxBuffer: 64 * 1024,
  });
  return result.error ? null : { status: result.status, stdout: result.stdout ?? "" };
}

/** The single package owning `path`, null when unowned, or "ambiguous" for a diverted or shared path. */
function ownerOf(path: string, query: NonNullable<DebOwnershipIo["query"]>): string | null | "ambiguous" {
  let result: { status: number | null; stdout: string } | null;
  try { result = query(["-S", "--", path]); } catch { return "ambiguous"; }
  if (!result) return "ambiguous";
  // dpkg-query exits 1 for a path no package owns; any other failure is not an answer.
  if (result.status === 1) return null;
  if (result.status !== 0) return "ambiguous";
  const owners = new Set<string>();
  for (const raw of result.stdout.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("diversion by ")) return "ambiguous";
    const match = line.match(OWNER_LINE);
    if (!match || match[2] !== path) continue;
    const packages = match[1]!.split(", ");
    if (packages.length !== 1) return "ambiguous";
    const name = packages[0]!.match(PACKAGE)?.[1];
    if (!name) return "ambiguous";
    owners.add(name);
  }
  return owners.size === 1 ? [...owners][0]! : owners.size === 0 ? null : "ambiguous";
}

/**
 * The single installed package that owns `executable` or its resolved path, or null: not Linux, no trusted
 * dpkg-query, an unowned, diverted or shared path, two different owners, or any query failure. Each path
 * is asked separately, so an unowned symlink to an owned file still counts.
 */
export function debPackageOwning(executable: string, io: DebOwnershipIo = {}): string | null {
  if ((io.platform ?? process.platform) !== "linux") return null;
  if (!(io.exists ?? existsSync)(DPKG_QUERY)) return null;
  let resolved = executable;
  try { resolved = (io.realpath ?? realpathSync.native)(executable); } catch { /* the given path only */ }
  const paths = [...new Set([executable, resolved])].filter(path => path.startsWith("/"));
  const owners = new Set<string>();
  for (const path of paths) {
    const owner = ownerOf(path, io.query ?? runQuery);
    if (owner === "ambiguous") return null;
    if (owner) owners.add(owner);
  }
  return owners.size === 1 ? [...owners][0]! : null;
}

/** The published Debian asset for `version`; only x86-64 (amd64) packages are published. */
export function debReleaseAsset(version: string): string {
  return `OpenCodex-${version}-linux-amd64.deb`;
}

/** What to run, with root, to update an install owned by Debian package `pkg` on architecture `arch`. */
export function debUpdateHint(pkg: string, arch: string = process.arch): string {
  const owner = `This ocx is installed by the Debian package ${pkg}, so update it through that package, which needs root.`;
  if (arch !== "x64") return `${owner} OpenCodex publishes Debian packages for x86-64 only; install the newer package for this machine the way ${pkg} was installed.`;
  return `${owner} Download the newest OpenCodex-VERSION-linux-amd64.deb from the OpenCodex release page and run sudo apt install ./OpenCodex-VERSION-linux-amd64.deb, with VERSION replaced by the release you downloaded.`;
}

/**
 * A Home's owner-action guidance for a Child whose CLI is `/usr/bin/ocx` with an unknown installer: the
 * desktop app's Debian package puts it there. `version` is this Home's, the release the Child should match.
 */
export function debChildUpdateHint(version: string): string {
  const asset = debReleaseAsset(version);
  // Command first: a Home keeps at most 256 characters of a job hint (src/link/child-ops-engine.ts).
  return `On the Child, run sudo apt install ./${asset} with that file from the OpenCodex release page (root; the desktop app's Debian package owns ${DEB_CLI_PATH}; x86-64 only)`;
}
