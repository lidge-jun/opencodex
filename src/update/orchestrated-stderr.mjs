/**
 * One sentence per orchestrated update code, for stderr. The JSON on stdout stays the machine
 * contract; this line is what a person or an orchestrator log shows when apply does not succeed.
 */
const REASONS = {
  "desktop-app-owned": "OpenCodex Desktop owns this installation; update it from the Desktop app, or headlessly with ocx update --desktop (ocx update --desktop --check --json reports whether this host can).",
  "source-checkout": "this is a source checkout; update it with git pull and bun install.",
  "mise-managed": "mise owns this installation; update it with mise.",
  "installer-unknown": "no supported package manager could be identified as the owner of this installation; update it the way it was installed.",
  "plan-unavailable": "the update plan could not be observed (for example, the package's Bun runtime is missing).",
  "serving-install-unknown": "the serving runtime's installation could not be confirmed from this home's runtime record and endpoint; run ocx status to inspect it.",
  "cli-not-serving-install": "the running proxy is served by a different installation than this ocx.",
  "runtime-ownership-refused": "the runtime's owner does not permit replacing the package now, or the owner could not be determined.",
  "target-unresolved": "the requested version could not be resolved (it is not published, or the registry or package manager is unavailable).",
  "state-restore-unfinished": "an earlier update did not finish putting the previous settings back. Run 'ocx start' to see which folder to check.",
  "downgrade-refused": "the requested version is older than the installed version.",
  "plan-changed": "the installation or runtime changed since the plan; plan again.",
  "deadline-passed": "the --not-after deadline has passed.",
  "probation-unverified": "the new version is installed and answers, but its two minutes of checks ended without a result.",
  "update-in-flight": "another update is in progress.",
  "sync-in-progress": "a sync is in progress; retry when it finishes.",
  "install-dir-not-writable": "this user cannot write the OpenCodex install folder; update it as that folder's owner (or from an elevated terminal), or reinstall it in a folder this user owns.",
};

const OUTCOMES = {
  10: ["refused", "nothing was changed."],
  11: ["failed", "the previous version is verified active."],
  12: ["unverified", "the outcome could not be verified; the update may still be running."],
};

/** The stderr line for a non-zero orchestrated apply exit, or null for success. */
export function orchestratedUpdateStderrLine(exitCode, result) {
  const outcome = OUTCOMES[exitCode];
  if (!outcome) return null;
  const code = result && typeof result.error === "string" && result.error ? result.error : null;
  const reason = code && Object.hasOwn(REASONS, code) ? REASONS[code] : null;
  const tail = outcome[1][0].toUpperCase() + outcome[1].slice(1);
  const detail = reason ? `${reason} ${tail}` : tail;
  return `opencodex: update ${outcome[0]}${code ? ` (${code})` : ""}: ${detail}`;
}
