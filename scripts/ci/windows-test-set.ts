#!/usr/bin/env bun
/**
 * The tests that block a release on Windows (`lane=all`, and the ci:windows label).
 *
 * Usage: bun scripts/ci/windows-test-set.ts < paths        prints the paths that belong to the set
 *        bun scripts/ci/windows-test-set.ts --left <base>  warns about files that left it since <base>
 *
 * A test belongs to the set when its result can differ on Windows, or when it covers a core path from
 * end to end. The complete suite runs there too, in windows-full.yml, without blocking a release.
 * .github/scripts/release-evidence-policy.json pins this file, so a changed rule needs a reviewed entry.
 */
import { existsSync, readFileSync } from "node:fs";
import { withoutGitRepositoryEnv } from "../git-repository-env";
import { withoutComments } from "./affected-tests";

/** Directories whose tests always belong to the set. */
export const WINDOWS_DIRECTORIES = [
  "windows", "update", "service", "tray", "clients", // where Windows has its own code
  "config", "e2e-style", // core paths: the user's settings, and whole programs
] as const;

const DIRECTORY = new RegExp(`^tests/(?:${WINDOWS_DIRECTORIES.join("|")})/`);
/** Core paths by name: a real server, whole requests through each API, starting and stopping. */
const CORE_NAME = /(?:e2e|endpoint|inbound|startup|shutdown|restart|lifecycle)[^/]*\.test\.tsx?$/;
const TEST = /^tests\/.+\.test\.tsx?$/;
const MARKERS = [
  /win32|icacls|powershell|pwsh|schtasks|taskkill|cmd\.exe|LOCALAPPDATA/i,
  /IcaclsRunner|windows-secret-acl|AclHarden|settle\w*Persistence|removeTreeAfterBackgroundWork/i, // permissions
  /realpath/i, // Windows spells one path in several ways
];
const CONDITION = /\b(skipIf|todoIf|runIf)\((?:[^()\n]|\([^()\n]*\))*\)/g;

/** Without the conditions that keep a test off Windows. One that selects Windows stays, as a reason to run there. */
function withoutExclusions(code: string): string {
  return code.replace(CONDITION, (condition: string, kind: string) =>
    (kind === "runIf" ? /!==? ?"win32"/ : /(?<!!)={2,3} ?"win32"/).test(condition) ? "" : condition);
}

export function isWindowsSensitive(path: string, source: string): boolean {
  if (!TEST.test(path)) return false;
  if (DIRECTORY.test(path) || CORE_NAME.test(path)) return true;
  const code = withoutExclusions(withoutComments(path, source));
  return MARKERS.some(marker => marker.test(code));
}

function git(args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { env: withoutGitRepositoryEnv(process.env), stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.toString().trim()}`);
  return result.stdout.toString();
}

/** Files of the set at `base` that are no longer in it. A renamed file counts as gone from its old path. */
export function leftTheSet(base: string): string[] {
  const changed = git(["diff", "--name-only", "--no-renames", "--diff-filter=MD", "-z", base, "HEAD", "--", "tests"]).split("\0");
  return changed.filter(path => TEST.test(path)
    && isWindowsSensitive(path, git(["show", `${base}:${path}`]))
    && !(existsSync(path) && isWindowsSensitive(path, readFileSync(path, "utf8"))));
}

if (import.meta.main) {
  const [flag, base, ...rest] = process.argv.slice(2);
  if (flag === undefined) {
    const paths = (await Bun.stdin.text()).split("\n").filter(Boolean);
    const set = paths.filter(path => isWindowsSensitive(path, readFileSync(path, "utf8")));
    if (set.length === 0) throw new Error("no path belongs to the Windows set");
    console.log(set.join("\n"));
  } else if (flag === "--left" && base && !base.startsWith("-") && rest.length === 0) {
    const left = leftTheSet(git(["rev-parse", "--verify", `${base}^{commit}`]).trim());
    for (const path of left) {
      console.log(`::warning title=Left the Windows release set::${path} no longer runs on Windows before a release. Check that this is intended.`);
    }
    console.log(`${left.length} test files left the Windows release set.`);
  } else {
    console.error("usage: windows-test-set.ts [--left <base>]");
    process.exit(64);
  }
}
