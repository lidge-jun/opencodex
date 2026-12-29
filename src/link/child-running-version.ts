import { parseStrictSemver } from "../lib/strict-semver";
import { buildExecArgv } from "./ssh-argv";
import type { SshRunner } from "./ssh-runner";
import type { LinkRecord } from "./store";

export const CHILD_STATUS_TIMEOUT_MS = 30_000;
const CHILD_STATUS_MAX_BYTES = 65_536;

/** A release version an ocx-child gave, or null. A source build gives its crate's version, which names no release. */
export function releaseVersion(value: unknown): string | null {
  return typeof value === "string" && value.length <= 128 && parseStrictSemver(value) && !value.endsWith("+source") ? value : null;
}

const STATUS_AGAIN = "ocx-child-status:again";
/**
 * Read-only: the installed ocx-child (the managed plant first) reports itself and the relay that runs, twice. In between,
 * no replant may be unsettled: until one is, the relay can be a build that is about to be rolled back. A rollback starts
 * another relay, so one that ran and ended around this check makes the two answers differ.
 */
export const POSIX_CHILD_STATUS_SCRIPT = [
  "export PATH=\"$PATH:$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin\"",
  "case \"$(uname -s 2>/dev/null)\" in Windows*|MSYS*|MINGW*|CYGWIN*) exit 125;; esac",
  "child=",
  "for candidate in \"$HOME/.cache/opencodex/bin/ocx-child\" \"$HOME/.local/bin/ocx-child\"; do",
  "  if [ -x \"$candidate\" ]; then child=$candidate; break; fi",
  "done",
  "if [ -z \"$child\" ]; then child=$(command -v ocx-child) || exit 1; fi",
  "\"$child\" status --json || exit 1",
  "record=\"${child%/*}/.ocx-child.replant-transaction\"",
  "if [ -e \"$record\" ] || [ -L \"$record\" ]; then exit 1; fi",
  `printf '%s\\n' '${STATUS_AGAIN}'`,
  "\"$child\" status --json",
].join("\n");

interface ChildStatus {
  proxy?: { running?: unknown; pid?: unknown; buildVersion?: unknown; binarySha256?: unknown; exeReplaced?: unknown } | null;
  build?: { binarySha256?: unknown } | null;
  connection?: { link?: { linkId?: unknown } | null } | null;
  runtimeStartedAt?: unknown;
}

/**
 * One status --json: the relay runs, state.json of this link names it (runtimeStartedAt is only given then), and it runs
 * the installed build. The digest is what makes the version right: whichever relay answers, this link starts the
 * installed build next, so a relay that only looks like this link's (a reused PID on the same port) gives the same one.
 */
function provenRelay(text: string, linkId: string): { pid: number; sha256: string; version: string } | null {
  let status: ChildStatus | null;
  try { status = JSON.parse(text); } catch { return null; }
  const proxy = status?.proxy, sha256 = proxy?.binarySha256;
  if (!proxy || proxy.running !== true || typeof proxy.pid !== "number" || proxy.exeReplaced !== false) return null;
  if (typeof status?.runtimeStartedAt !== "number" || status.connection?.link?.linkId !== linkId) return null;
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256) || status.build?.binarySha256 !== sha256) return null;
  const version = releaseVersion(proxy.buildVersion);
  return version ? { pid: proxy.pid, sha256, version } : null;
}

/** The version this link's relay runs and starts with next time, or null when the two answers do not prove one. */
export function parseRunningChildVersion(stdout: string, linkId: string): string | null {
  const answers = stdout.split(STATUS_AGAIN + "\n").map(text => provenRelay(text, linkId));
  const [first, second] = answers;
  if (answers.length !== 2 || !first || !second) return null;
  return first.pid === second.pid && first.sha256 === second.sha256 && first.version === second.version ? first.version : null;
}

/** Asks a POSIX ocx-child over the link's pinned SSH channel. A runner failure throws; any other answer is no proof. */
export async function readRunningChildVersion(runner: Pick<SshRunner, "run">, record: LinkRecord, knownHostsFile: string): Promise<string | null> {
  const argv = buildExecArgv({ alias: record.alias, knownHostsFile, route: record.explicitRoute ?? null, argv: ["sh", "-c", POSIX_CHILD_STATUS_SCRIPT, "ocx-child-status"] });
  const result = await runner.run(argv, { timeoutMs: CHILD_STATUS_TIMEOUT_MS, maxOutputBytes: CHILD_STATUS_MAX_BYTES });
  return result.code === 0 ? parseRunningChildVersion(result.stdout, record.id) : null;
}
