import { bunProbeFlags, probeOptions } from "./bun-probe-policy.mjs";
import { compareReleaseVersions } from "../link/child-binary-cache-fill.mjs";

/**
 * Plain `ocx update` installs whatever its tag points to, which can be older than the running version: a preview that
 * moves to `latest`, or a tag that was moved back. A Home that goes down can leave linked Children behind, so both
 * updaters ask the Home downgrade guard (src/link/child-replant.ts) first. An update never asks. Runs under plain Node.
 */
export const HOME_DOWNGRADE_PROBE_ARG = "__update-home-downgrade";

/** The longest version npm accepts. */
const MAX_VERSION_LENGTH = 256;

/** Whether installing target can lower the version. A target the registry did not name can: the tag may have been moved back.
 * @param {string} current @param {string | null | undefined} target */
export function mayLowerVersion(current, target) {
  const order = compareReleaseVersions(target, current, MAX_VERSION_LENGTH);
  return order === null || order < 0;
}

/** The guard's answer from the Bun entry. No usable answer blocks: nothing then shows what the Children run.
 * @param {(bin: string, args: string[], options: object) => { status: number | null, stdout?: unknown, error?: unknown, signal?: unknown }} run
 * @param {string | undefined} bun @param {string} entry @param {string} current @param {string | null | undefined} target
 * @param {Record<string, string | undefined>} env
 * @returns {{ blocked: boolean, notice: string | null }} */
export function probeHomeDowngrade(run, bun, entry, current, target, env) {
  const unknown = why => ({ blocked: true, notice: `opencodex: this update could install an older version, and ${why}, so linked Children that run a newer build could be left behind. Reinstall the version you run now, then run this command again.` });
  if (!bun) return unknown("the Bun runtime that reads this Home's linked Children is missing");
  try {
    const result = run(bun, [...bunProbeFlags(), entry, HOME_DOWNGRADE_PROBE_ARG, current, target ?? ""], {
      encoding: "utf8", timeout: 30_000, maxBuffer: 65_536, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], ...probeOptions(env),
    });
    if (result.status === 0 && !result.error && !result.signal && typeof result.stdout === "string") {
      const answer = JSON.parse(result.stdout);
      if (answer?.schemaVersion === 1 && typeof answer.blocked === "boolean" && (answer.notice === null || typeof answer.notice === "string")) {
        return { blocked: answer.blocked, notice: answer.notice };
      }
    }
  } catch { /* An answer that does not parse is no answer. */ }
  return unknown("the check of this Home's linked Children gave no answer");
}
