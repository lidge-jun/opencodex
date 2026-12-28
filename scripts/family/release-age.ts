/** Whether a pending patch has outlived a stable OpenCodex release. */
import type { Git } from "./git";
import { FamilyError, STABLE_VERSION, type Pending } from "./lock";

export const LAST_STABLE_ENV = "OCX_FAMILY_LAST_STABLE";

export function parseStable(value: string): string {
  const version = value.trim().replace(/^v/, "");
  if (!STABLE_VERSION.test(version)) throw new FamilyError("not a stable release version: " + JSON.stringify(value));
  return version;
}
export function compareVersions(a: string, b: string): number {
  const [left, right] = [a.split(".").map(Number), b.split(".").map(Number)];
  return left[0]! - right[0]! || left[1]! - right[1]! || left[2]! - right[2]!;
}

/** The newest stable release: the one given, or the newest vX.Y.Z tag here, which can be out of date. */
export function lastStable(git: Git, option?: string): string | null {
  const given = givenStable(option);
  if (given) return given;
  const tags = git.text(["tag", "--list", "v*"]).split("\n").map(tag => tag.slice(1)).filter(tag => STABLE_VERSION.test(tag));
  return tags.sort(compareVersions).at(-1) ?? null;
}

export function givenStable(option?: string): string | null {
  const given = option ?? process.env[LAST_STABLE_ENV];
  return given ? parseStable(given) : null;
}
/** A patch cannot come from a release that does not exist. Such a value would never grow old. */
export function futurePatches(pending: readonly Pending[], stable: string): string[] {
  return pending.filter(item => compareVersions(item.since, stable) > 0).map(item =>
    "patches/" + item.patch + " names release " + item.since + ", and the last stable one is " + stable);
}
export function stalePatches(pending: readonly Pending[], stable: string): string[] {
  return pending.filter(item => compareVersions(item.since, stable) < 0).map(item =>
    "patches/" + item.patch + " was written at release " + item.since + ", and " + stable + " has been released since. Send it upstream, then run family:import");
}
