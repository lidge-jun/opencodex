/**
 * Whether this ocx executable belongs to an installed Debian package (the desktop app's .deb puts the CLI at
 * /usr/bin/ocx). Such an install is updated by installing the next .deb, which needs root, so `ocx update`
 * and a Home's `ocx link update` name that command instead of reporting an unknown installer. Nothing here
 * escalates or installs anything.
 */
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";

/** Only this dpkg-query is trusted: never one found on PATH. */
export const DPKG_QUERY = "/usr/bin/dpkg-query";
const QUERY_TIMEOUT_MS = 2_000;
/** Debian policy package names, optionally with a multiarch qualifier. */
const OWNER_LINE = /^([a-z0-9][a-z0-9+.-]+)(?::[a-z0-9-]+)?: (\/.+)$/;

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

/**
 * The single installed package that owns `executable` (or its resolved path), or null: not Linux, no
 * trusted dpkg-query, an unowned or ambiguously owned path, or any query failure.
 */
export function debPackageOwning(executable: string, io: DebOwnershipIo = {}): string | null {
  if ((io.platform ?? process.platform) !== "linux") return null;
  if (!(io.exists ?? existsSync)(DPKG_QUERY)) return null;
  let resolved = executable;
  try { resolved = (io.realpath ?? realpathSync.native)(executable); } catch { /* query the given path only */ }
  const paths = [...new Set([executable, resolved])].filter(path => path.startsWith("/"));
  if (paths.length === 0) return null;
  let result: { status: number | null; stdout: string } | null;
  try { result = (io.query ?? runQuery)(["-S", "--", ...paths]); } catch { return null; }
  if (!result || result.status !== 0) return null;
  const owners = new Set<string>();
  for (const line of result.stdout.split("\n")) {
    const match = OWNER_LINE.exec(line.trim());
    if (!match) continue;
    // "pkg-a, pkg-b: /path" (a diverted or shared path) is not a single owner and does not match.
    if (paths.includes(match[2]!)) owners.add(match[1]!);
  }
  return owners.size === 1 ? [...owners][0]! : null;
}

/** The release asset a Debian install updates from; only amd64 is published. */
export function debReleaseAsset(version: string | null): string {
  return `OpenCodex-${version ?? "<version>"}-linux-amd64.deb`;
}

/** What to run, with root, to update an install owned by Debian package `pkg`. */
export function debUpdateHint(pkg: string | null, version: string | null): string {
  const asset = debReleaseAsset(version);
  return `This ocx is installed by the Debian package${pkg ? ` ${pkg}` : ""}, so update it through that package: download ${asset} from the OpenCodex release page and run sudo apt install ./${asset}`;
}

/** A Home's owner-action guidance for a Child whose ocx a Debian package installed. */
export function debChildUpdateHint(version: string | null): string {
  const asset = debReleaseAsset(version);
  return `This Child's ocx is installed by a Debian package, which needs root to update: on the Child, download ${asset} from the OpenCodex release page and run sudo apt install ./${asset}`;
}
