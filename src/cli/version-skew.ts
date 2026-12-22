/**
 * CLI-versus-proxy version skew (#2701, #3464).
 *
 * The reported failure: `ocx` on PATH is an older install than the running proxy, so its
 * help describes commands the proxy does not have and its output describes a different
 * build. Nothing surfaced that, because the CLI never compared the two.
 *
 * Kept in its own module rather than inside `status.ts` so `doctor` can reuse the exact
 * comparison instead of reimplementing it -- two diagnostics disagreeing about whether an
 * install is stale would be worse than neither reporting it.
 */
import { compareStrictSemver, parseStrictSemver } from "../lib/strict-semver";
import type { ClientConnectionState } from "../client/state";

/** Placeholder versions that mean "unknown", not "different". */
const PLACEHOLDERS = new Set(["unknown", "0.0.0"]);

/**
 * Which side of the comparison runs newer, so a consumer does not reparse the warning to
 * find the direction. `"match"` is a real, non-placeholder equality; placeholders and a
 * missing proxy version are `"unknown"`, and `"incomparable"` covers versions that
 * differ but do not order under strict semver. The desktop shell reads this field to
 * keep a takeover from silently downgrading a newer runtime.
 */
export type VersionRelation =
  | "match"
  | "cli-newer"
  | "proxy-newer"
  | "incomparable"
  | "unknown";

export interface VersionSkew {
  readonly cliVersion: string;
  /** Version the live proxy reported, or null when nothing is live or it reported none. */
  readonly proxyVersion: string | null;
  readonly skewed: boolean;
  readonly relation: VersionRelation;
  /** Operator-facing explanation; null when there is nothing to report. */
  readonly warning: string | null;
  /**
   * The fix a Desktop bundle names for this machine (#8938), present only beside a warning that
   * repeats it. The desktop shell refuses to attach to a skewed runtime only when it is set.
   */
  readonly remedy?: string;
}

/** Suppressed comparisons are not confirmed matches, even when both placeholders agree. */
export function isConfirmedVersionMatch(skew: VersionSkew): boolean {
  return skew.proxyVersion === skew.cliVersion && !PLACEHOLDERS.has(skew.cliVersion);
}

/**
 * Compare the running CLI against the live proxy.
 *
 * Suppressed rather than reported when either side is a placeholder. `packageVersion()`
 * answers `"unknown"` when `package.json` carries no string version, and the server's
 * `VERSION` falls back to `"0.0.0"` when it cannot resolve its own package -- comparing
 * against either would report skew that says nothing about the install. A false stale-CLI
 * warning would send an operator to reinstall a healthy setup.
 */
export function computeVersionSkew(cliVersion: string, proxyVersion: string | undefined): VersionSkew {
  const proxy = proxyVersion ?? null;
  if (proxy === null || PLACEHOLDERS.has(proxy) || PLACEHOLDERS.has(cliVersion)) {
    return { cliVersion, proxyVersion: proxy, skewed: false, relation: "unknown", warning: null };
  }
  if (proxy === cliVersion) {
    return { cliVersion, proxyVersion: proxy, skewed: false, relation: "match", warning: null };
  }
  const cliSemver = parseStrictSemver(cliVersion);
  const proxySemver = parseStrictSemver(proxy);
  const order = cliSemver && proxySemver ? compareStrictSemver(cliSemver, proxySemver) : 0;
  const relation: VersionRelation =
    order > 0 ? "cli-newer" : order < 0 ? "proxy-newer" : "incomparable";
  const advice = order > 0
    ? "the running proxy is older than this CLI. Restart the proxy using the intended current installation. "
      // `restart`, not `repair`: a version skew leaves the service DEFINITION unchanged, and
      // repair reloads only when something changed, so it would no-op and keep the old
      // process serving (#4249).
      + "For a background service, run ocx service restart (repair reloads only a changed definition)."
    : order < 0
      ? "this ocx on PATH is older than the running proxy. Upgrade the CLI or resolve PATH to the intended installation."
      : "the versions differ, but neither can be identified as older. Check which installations the CLI and proxy use.";
  return {
    cliVersion,
    proxyVersion: proxy,
    skewed: true,
    relation,
    warning: `CLI ${cliVersion} does not match the running proxy ${proxy} — ${advice}`,
  };
}

/**
 * Who started a Remote Link, by this Child's own link records. "unknown" when they cannot say:
 * `ocx disconnect --expect-link` refuses with invalid_state while either record is unreadable, so
 * neither disconnect order can be named as one that works. "child-manual-revoke" is a Child-started
 * link whose sidecar no longer names it: the plain disconnect still works, but it reaches the Home
 * only through the sidecar's alias, so the Home record and key stay until revoked there.
 */
export type LinkOwner = "child" | "child-manual-revoke" | "home" | "unknown";

/**
 * #9359: a Task Scheduler `ocx service restart` refuses while this machine is a Child connected over
 * a Remote Link (`LINK_CHILD_RESTART_REFUSAL`, src/service/orchestration.ts), so the cli-newer advice
 * above names a command that refuses in that same state. Name the order that does work. Who started
 * the link decides the disconnect: a Child-initiated link refuses `--expect-link` and its plain
 * disconnect also revokes it on the Home (a separate Home step when the sidecar is gone), while a
 * Home-initiated one keeps its Home record after a Child-side disconnect, so it is removed on the
 * Home first. When the owner is unknown, it names
 * only where to look, since both disconnect orders can refuse. A skew that already carries a Desktop
 * remedy (src/cli/desktop-runtime-skew.ts) is left alone: that advice wins.
 */
export function withLinkChildSkewAdvice(
  skew: VersionSkew,
  link: { linkId?: string; owner: LinkOwner } | null,
): VersionSkew {
  if (!link || skew.relation !== "cli-newer" || skew.remedy) return skew;
  const id = link.linkId;
  let steps: string;
  if (link.owner === "child") {
    steps = "Run ocx disconnect here (it also revokes the link on the Home), then ocx service restart, then connect this Child to the Home again.";
  } else if (link.owner === "child-manual-revoke" && id) {
    // Reconnecting while the Home still holds this alias's record answers link_exists.
    steps = `Run ocx disconnect here, then ocx link revoke --link-id ${id} on the Home, because this Child's client-link.json `
      + "no longer names the link and the disconnect cannot revoke it there, then ocx service restart here, then connect this Child to the Home again.";
  } else if (link.owner === "home" && id) {
    steps = `Remove the link on the Home first with ocx link revoke --link-id ${id}, which also disconnects this Child, `
      + "then run ocx service restart here and add the link again from the Home. "
      + `If the Home no longer lists the link, run ocx disconnect --expect-link ${id} here instead of the revoke.`;
  } else {
    steps = "This Child's link records cannot show whether it or the Home started the link, so no disconnect step is named here. "
      + `Check ${id ? `link ${id}` : "the link"} with ocx connect status --json here and ocx link status on the Home first.`;
  }
  return {
    ...skew,
    warning: `CLI ${skew.cliVersion} does not match the running proxy ${skew.proxyVersion} — the running proxy is older than this CLI. `
      + `This Child is connected over a Remote Link, so ocx service restart refuses here. ${steps}`,
  };
}

/**
 * The link a scheduler restart would refuse for, or null. Same inputs as the guard: an installed
 * Task Scheduler service, which only Windows reports (WinSW has no such refusal), and a connection
 * over a Remote Link. `linkOwner` reads this machine's own link records; a link with no id cannot
 * be checked, so its owner is unknown.
 */
export function schedulerRestartRefusedLink(input: {
  serviceBackend: string | null;
  connection: ClientConnectionState;
  linkOwner: (linkId: string) => LinkOwner;
}): { linkId?: string; owner: LinkOwner } | null {
  if (input.serviceBackend !== "scheduler") return null;
  const { connection } = input;
  if (connection.kind !== "connected" || connection.value.transport !== "link") return null;
  const linkId = connection.value.link?.linkId;
  return linkId ? { linkId, owner: input.linkOwner(linkId) } : { owner: "unknown" };
}
