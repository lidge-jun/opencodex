import { buildExecArgv, LinkSshArgumentError } from "./ssh-argv";
import { childArtifactFilename, resolveChildBinarySource, type ChildBinaryResolution, type ChildTargetTriple } from "./child-binary-source";
import { inspectRemoteChildRuntime, PLANT_HASH_TOOL_UNAVAILABLE_MARKER, POSIX_STAGE_VERIFIED_BUILD } from "./remote-plant";
import { requireRemotePlatform } from "./remote-platform";
import { SshRunnerError, type SshRunResult } from "./ssh-runner";
import { compareStrictSemver, parseStrictSemver } from "../lib/strict-semver";
import { releaseVersion } from "./child-running-version";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { withConfigMutationLockSync } from "../config/mutation-lock";
import { assertNotRealHomeUnderTest } from "../lib/test-home-guard";
import { DamagedObservationsError, damagedChildObservations, readChildObservationsStrict,
  syncReplacedFile, unsettledChildren, updateChildObservations, type ChildObservation } from "./child-observations";
import { childObservationsPath, linkStorePath } from "./paths";
import { readLinkStore, type LinkRecord } from "./store";
import type { ChildJob, ChildOpsEnv, ItemOutcome } from "./child-ops-types";

/**
 * ocx link update of an ephemeral ocx-child (manual only): the Home streams the verified build for the Child's target
 * to a staged file beside the managed plant, checks its size and SHA-256 there before anything runs it, then runs the
 * staged build as `ocx-child replant`. That command holds the Child's lifecycle lock and the plant-wide transaction
 * lock, refuses while a relayed request is in flight (decided inside the relay), swaps, restarts the relay from the
 * plant, proves the running digest, and rolls back on failure (native/ocx-child/src/replant.rs).
 */

export const REPLANT_SCHEMA = "ocx-child-replant/1";
export const REPLANT_TIMEOUT_MS = 180_000;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const MAX_BYTES = 32 * 1024 * 1024;

const NO_IDLE_RECHECK_MARKER = "ocx-replant-error:no_idle_recheck";
export const REPLANT_NO_IDLE_RECHECK_HINT = "Neither the build sent nor the one on the Child checks for a running turn at the swap; nothing was changed. Take the older build away, run ocx link update so the Child gets this Home's build, then put the older build back and update again.";

export const POSIX_REPLANT_SCRIPT = [
  ...POSIX_STAGE_VERIFIED_BUILD,
  // $3 link id, $4 "ignore" or "". The build that does the swap verifies the staged file again before it changes anything.
  "link_id=$3",
  "ignore_activity=$4",
  "set -- replant --sha256 \"$expected_sha\" --expect-link \"$link_id\" --json",
  "if [ \"$ignore_activity\" = ignore ]; then set -- \"$@\" --ignore-activity; fi",
  // An older build stops the relay and swaps without asking once more whether it is idle. When the plant knows how to,
  // the plant puts that build in place; when neither does, nothing is changed. The probe changes nothing either: a build
  // that does not know it prints its usage.
  "swap_with=$staged",
  "if \"$staged\" replant --supports-staged >/dev/null 2>&1; then :",
  "elif [ -f \"$dest\" ] && \"$dest\" replant --supports-staged >/dev/null 2>&1; then",
  "  swap_with=$dest",
  "  set -- \"$@\" --staged \"${staged##*/}\"",
  `else printf '${NO_IDLE_RECHECK_MARKER}\\n' >&2; exit 1`,
  "fi",
  "\"$swap_with\" \"$@\"",
  "rc=$?",
  "exit $rc",
].join("\n");

export function remoteReplantArgv(expectedBytes: number, expectedSha256: string, linkId: string, ignoreActivity: boolean): string[] {
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0 || expectedBytes > MAX_BYTES) throw new LinkSshArgumentError("invalid expectedBytes for ocx-child replant");
  if (!SHA256_HEX.test(expectedSha256)) throw new LinkSshArgumentError("invalid expectedSha256 for ocx-child replant");
  if (!/^lnk_[0-9a-f]{16}$/.test(linkId)) throw new LinkSshArgumentError("invalid link id for ocx-child replant");
  return ["sh", "-c", POSIX_REPLANT_SCRIPT, "ocx-replant", String(expectedBytes), expectedSha256, linkId, ignoreActivity ? "ignore" : ""];
}

export interface ReplantReport {
  readonly outcome: "replanted" | "restarted" | "up-to-date" | "refused" | "rolled-back" | "failed";
  readonly reason: string | null;
  readonly buildVersion: string | null;
  readonly toSha256: string | null;
}

const OUTCOMES = new Set(["replanted", "restarted", "up-to-date", "refused", "rolled-back", "failed"]);
/** Refusal reasons this Home reports as closed tokens; anything else from the Child is not echoed. */
const BUSY_REASONS = new Set(["relay-busy", "activity-unknown", "plant-in-use"]);
/** Failures after which this Child has no relay: the operator has to act, the next replant or a restart brings it back. */
const RELAY_DOWN_REASONS = new Set(["relay-restart-failed", "rollback-restart-failed", "rollback-relay-down"]);
export const REPLANT_RELAY_DOWN_HINT = "This Child has no running relay. Run ocx link update for it again, or run ocx-child restart on the Child.";
/** The staged build cannot read what the Child's current build recorded, so it changed nothing. */
const RECORD_REASONS = new Set(["child-state-unreadable", "child-journal-unreadable"]);
export const REPLANT_RECORDS_HINT = "The build this Home sent cannot read the Child's saved link state. The Child was not changed. Update this Home to the version that wrote the state, or repair the state on the Child.";
const SWAP_RECORD_REASON = "replant-record-unreadable";
export const REPLANT_SWAP_RECORD_HINT = "The record of an interrupted update on the Child cannot be used; nothing was changed. In ~/.cache/opencodex/bin there, make sure ocx-child works (.ocx-child.old-* is the previous build), move .ocx-child.replant-transaction away, then update again.";

/** The one ocx-child-replant/1 line on stdout, or null. Remote text: every field is checked before use. */
export function parseReplantReport(stdout: string): ReplantReport | null {
  let found: ReplantReport | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || trimmed.length > 4096) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { continue; }
    if (!parsed || typeof parsed !== "object") continue;
    const v = parsed as Record<string, unknown>;
    if (v.schema !== REPLANT_SCHEMA || typeof v.outcome !== "string" || !OUTCOMES.has(v.outcome)) continue;
    if (found) return null;
    found = {
      outcome: v.outcome as ReplantReport["outcome"],
      reason: typeof v.reason === "string" && /^[a-z0-9-]{1,48}/.test(v.reason) ? /^[a-z0-9-]{1,48}/.exec(v.reason)![0] : null,
      buildVersion: releaseVersion(v.buildVersion),
      toSha256: typeof v.toSha256 === "string" && SHA256_HEX.test(v.toSha256) ? v.toSha256 : null,
    };
  }
  return found;
}

/** Map one replant run to an item outcome. Only closed tokens leave this function. */
export function classifyReplant(result: SshRunResult, expectedSha256: string): ItemOutcome {
  if (result.stderr.includes(NO_IDLE_RECHECK_MARKER)) return { state: "refused", reason: "replant:no-idle-recheck", hint: REPLANT_NO_IDLE_RECHECK_HINT };
  if (result.stderr.includes(PLANT_HASH_TOOL_UNAVAILABLE_MARKER)) return { state: "owner-action", reason: "replant:hash-tool-unavailable",
    hint: "Install sha256sum, shasum or openssl on this Child so a new ocx-child build can be verified there." };
  const report = parseReplantReport(result.stdout);
  if (!report) return { state: "failed", reason: result.code === 2 ? "replant:unsupported-build" : "replant:staging-failed" };
  // Never the Home's own version: the build may come from the operator, and guardHomeDowngrade trusts what is recorded.
  const versions = report.buildVersion ? { toVersion: report.buildVersion } : {};
  switch (report.outcome) {
    case "replanted":
    case "restarted":
      return report.toSha256 === expectedSha256 && result.code === 0 ? { state: "succeeded", reason: null, ...versions } : { state: "failed", reason: "replant:unverified" };
    case "up-to-date":
      return result.code === 0 ? { state: "up-to-date", reason: null, ...versions } : { state: "failed", reason: "replant:unverified" };
    case "refused":
      if (report.reason === "child-link-mismatch") return { state: "refused", reason: "child-link-mismatch" };
      if (report.reason && BUSY_REASONS.has(report.reason)) return { state: "busy", reason: "replant:" + report.reason,
        ...(report.reason === "activity-unknown" ? { hint: "This Child's relay cannot report activity; run the update with --ignore-activity once it is idle." } : {}) };
      if (report.reason && RECORD_REASONS.has(report.reason)) return { state: "refused", reason: "replant:" + report.reason, hint: REPLANT_RECORDS_HINT };
      if (report.reason === SWAP_RECORD_REASON) return { state: "refused", reason: "replant:" + SWAP_RECORD_REASON, hint: REPLANT_SWAP_RECORD_HINT };
      return { state: "refused", reason: report.reason === "staged-digest-mismatch" ? "replant:staged-digest-mismatch" : "replant:refused" };
    case "rolled-back":
      return { state: "failed", reason: "replant:rolled-back" };
    default:
      if (report.reason && RELAY_DOWN_REASONS.has(report.reason)) return { state: "failed", reason: "replant:relay-down", hint: REPLANT_RELAY_DOWN_HINT };
      return { state: "failed", reason: "replant:failed" };
  }
}

export interface ReplantDeps {
  /** The verified build for a target: the reader first, then one on-demand fetch of the running version. */
  resolveBuild(triple: ChildTargetTriple): Promise<ChildBinaryResolution>;
  /** Clear the build on record. Throws unless the cleared record is on disk. */
  forgetBuild?: ChildOpsEnv["forgetChildBuild"];
}

/**
 * The default forgetBuild. Unlike ChildOpsEnv.writeObservation it reports a failure, it refuses a file it cannot fully
 * read instead of replacing every Child's record with an empty one, and it returns only once the change would survive a
 * power loss. All of it, the look at a version that is already gone included, happens under the config lock: every
 * writer reads and replaces the file under that lock, so none can bring back what it read before.
 */
export function forgetRecordedBuild(linkId: string, sync: (path: string) => void = syncReplacedFile): void {
  const path = childObservationsPath(), configDir = dirname(dirname(path));
  assertNotRealHomeUnderTest(configDir);
  withConfigMutationLockSync(() => {
    const recorded = readChildObservationsStrict(), child = recorded.children[linkId];
    if (child && child.installedVersion !== null) updateChildObservations(file => {
      // Only the version goes; observedAt still says when the other facts were read.
      Object.assign(file, recorded, { children: { ...recorded.children, [linkId]: { ...child, installedVersion: null } } });
    });
    // Also when it was cleared before: that write may not be on disk yet.
    if (existsSync(path)) sync(path);
  }, configDir);
}
/** The config lock never waits, so a write that met another one is tried again. */
const FORGET_ATTEMPTS = 3, FORGET_RETRY_MS = 200;

/**
 * The rule that keeps guardHomeDowngrade honest: before this Home asks a Child for its version, or changes it, the
 * version on record is gone from disk. A later write that is lost then leaves it unknown, which blocks. False: nothing
 * may be asked or sent. A damaged file is refused too unless replaceDamaged: a check is what sets it aside and writes a
 * valid one again. A Child that connects on its own keeps its version, because for such a Child unknown does not block; a
 * check marks it instead (markChildUnsettled).
 */
export async function forgetBuild(record: LinkRecord, env: ChildOpsEnv, options: ForgetOptions = {}): Promise<boolean> {
  for (let attempt = 1; !tryForgetBuild(record, env, options); attempt++) {
    if (attempt >= FORGET_ATTEMPTS) return false;
    await env.sleep(FORGET_RETRY_MS);
  }
  return true;
}
export interface ForgetOptions { readonly replaceDamaged?: boolean; readonly forget?: ChildOpsEnv["forgetChildBuild"] }

export function tryForgetBuild(record: LinkRecord, env: ChildOpsEnv, options: ForgetOptions = {}): boolean {
  if (record.direction === "client-initiated") return true;
  try { (options.forget ?? env.forgetChildBuild ?? forgetRecordedBuild)(record.id); return true; } catch (error) {
    if (options.replaceDamaged && error instanceof DamagedObservationsError) return true;
    console.warn(`[link] recorded Child version not cleared linkId=${record.id} error=${error instanceof Error ? error.name : "unknown"}`);
    return false;
  }
}

export const REPLANT_BUILD_HINT = "No verified ocx-child build for this Child's platform is on this Home; see ocx link add --plant for where to put one.";
export const REPLANT_WINDOWS_HINT = "A Windows ocx-child is updated by planting a new build: run ocx link revoke --purge for this Child, then ocx link add <alias> --plant.";

/** The default resolver: a cached or operator-placed build, else one on-demand fetch, then the reader again. */
export async function resolveBuildWithFetch(triple: ChildTargetTriple): Promise<ChildBinaryResolution> {
  const first = resolveChildBinarySource(triple);
  if (first.ok || first.reason !== "artifact_not_found") return first;
  const { fetchChildBuildOnDemand } = await import("./child-binary-cache-start");
  try { await fetchChildBuildOnDemand(childArtifactFilename(triple)); } catch { return first; }
  return resolveChildBinarySource(triple);
}

export const REPLANT_RECORD_HINT = "This Home could not update its record of the Child, so nothing was sent to it. Try again; if it repeats, run ocx link check for this Child and check that the link folder in the OpenCodex home is readable and writable.";

export async function runReplantItem(record: LinkRecord, job: Readonly<Pick<ChildJob, "trigger" | "ignoreActivity">>,
  env: ChildOpsEnv, deps: ReplantDeps = { resolveBuild: resolveBuildWithFetch }): Promise<ItemOutcome> {
  if (job.trigger !== "manual") return { state: "unsupported", reason: "ephemeral" };
  const wire = env.wireState(record.id);
  if (wire === null) return { state: "offline", reason: "link-not-in-runtime" };
  if (wire !== "connected") return { state: "offline", reason: `tunnel-${wire}` };
  let platform = record.remotePlatform ?? null;
  if (!platform) {
    try { platform = await requireRemotePlatform(env.runner, record.alias, record.explicitRoute ?? null, env.knownHostsFile); }
    catch (error) { return error instanceof SshRunnerError && error.code === "timeout" ? { state: "offline", reason: "ssh-timeout" } : { state: "failed", reason: "platform-probe-failed" }; }
  }
  if (platform === "windows") return { state: "owner-action", reason: "ocx-child", hint: REPLANT_WINDOWS_HINT };
  const ignore = job.ignoreActivity === true;
  // Home's own view first (no SSH while busy); the relay decides again, atomically, inside replant.
  if (!ignore && (env.activity(record.id)?.inFlight ?? 1) > 0) return { state: "busy", reason: "link-active" };
  let inspected;
  try { inspected = await inspectRemoteChildRuntime(env.runner, record.alias, record.explicitRoute ?? null, env.knownHostsFile, "posix"); }
  catch (error) { return error instanceof SshRunnerError && error.code === "timeout" ? { state: "offline", reason: "ssh-timeout" } : { state: "failed", reason: "ssh-runner-failed" }; }
  if (!inspected) return { state: "failed", reason: "replant:inspect-failed" };
  if (inspected.runtimeKind !== "ephemeral") return { state: "refused", reason: "replant:not-ocx-child" };
  if (!inspected.targetTriple) return { state: "unsupported", reason: "replant:unsupported-target" };
  const build = await deps.resolveBuild(inspected.targetTriple);
  if (!build.ok) return { state: "owner-action", reason: "replant:build-unavailable", hint: REPLANT_BUILD_HINT };
  let argv: string[];
  try {
    argv = buildExecArgv({ alias: record.alias, knownHostsFile: env.knownHostsFile, route: record.explicitRoute ?? null,
      argv: remoteReplantArgv(build.artifact.sizeBytes, build.artifact.sha256, record.id, ignore) });
  } catch (error) {
    if (error instanceof LinkSshArgumentError) return { state: "failed", reason: "ssh-argument-invalid" };
    throw error;
  }
  // From here the Child may change without this Home learning how, and a build recorded earlier would let the Home go
  // below it (guardHomeDowngrade), so nothing is sent until that record is gone.
  if (!await forgetBuild(record, env, { forget: deps.forgetBuild })) return { state: "busy", reason: "replant:record-not-cleared", hint: REPLANT_RECORD_HINT };
  // The inspection and an on-demand build download can take minutes. Ask again now that sending is the next step, so a
  // turn that began meanwhile keeps its relay; from here on the relay itself decides.
  const wireNow = env.wireState(record.id);
  if (wireNow !== "connected") return { state: "offline", reason: wireNow === null ? "link-not-in-runtime" : `tunnel-${wireNow}` };
  if (!ignore && (env.activity(record.id)?.inFlight ?? 1) > 0) return { state: "busy", reason: "link-active" };
  if (ignore) console.log(`[link] replant past activity by the operator linkId=${record.id}`);
  let result: SshRunResult;
  try { result = await env.runner.run(argv, { timeoutMs: REPLANT_TIMEOUT_MS, stdin: build.artifact.bytes }); }
  catch (error) {
    if (error instanceof SshRunnerError && error.code === "spawn") return { state: "failed", reason: "ssh-spawn-failed" };
    // The Child may have finished: only a re-observe of its relay can tell.
    return { state: "uncertain", reason: error instanceof SshRunnerError && error.code === "timeout" ? "deadline-exceeded" : "ssh-runner-failed" };
  }
  const outcome = classifyReplant(result, build.artifact.sha256);
  if (outcome.state === "succeeded" || outcome.state === "up-to-date") {
    const installed = outcome.toVersion && parseStrictSemver(outcome.toVersion) ? outcome.toVersion : null;
    if (installed) env.writeObservation(record.id, { installedVersion: installed });
  }
  // Any other answer proves no build, also a refusal or a rollback: which build an earlier swap or another link of a
  // shared plant left there is not known. The next check reads it.
  return outcome;
}

/** How recent a check of a full Child must be to let the Home go back: time to check every Child, then downgrade. */
export const DOWNGRADE_CHECK_MAX_AGE_MS = 15 * 60_000;

export interface HomeDowngradeGuard {
  /** Children known to run a newer build than the target. The Home may not go below them. */
  readonly blocking: readonly DowngradeChild[];
  /** Children whose version this Home does not know now and a check can settle. They block until they are checked. */
  readonly unchecked: readonly DowngradeChild[];
  /** Children that connect on their own and told no newer version lately. No check reaches them, so the operator is told. */
  readonly unknown: readonly string[];
}
export interface DowngradeChild { readonly linkId: string; readonly alias: string; readonly version: string | null; readonly ocxChild: boolean; readonly windows: boolean; readonly connectsItself: boolean }

/**
 * Which Children a Home downgrade to targetVersion would leave behind. A Child is moved back by its Home (an ocx-child
 * by a replant) or on its own machine, and an older Home may not understand what a newer Child sends or saved, so the
 * Children go first. A full install can update itself, and an ocx-child can share its plant with another link, so a
 * version low enough to let the Home go back must come from an answer of the Child at most DOWNGRADE_CHECK_MAX_AGE_MS
 * old.
 */
export function guardHomeDowngrade(currentVersion: string, targetVersion: string, links: readonly LinkRecord[],
  observation: (linkId: string) => ChildObservation | null, now: number, unsettled: ReadonlySet<string> = new Set()): HomeDowngradeGuard {
  const target = parseStrictSemver(targetVersion), current = parseStrictSemver(currentVersion);
  if (!target || !current) throw new Error("a Home downgrade needs two strict versions");
  if (compareStrictSemver(target, current) >= 0) return { blocking: [], unchecked: [], unknown: [] };
  const blocking: DowngradeChild[] = [], unchecked: DowngradeChild[] = [], unknown: string[] = [];
  for (const link of links) {
    const observed = observation(link.id);
    const version = observed?.installedVersion ?? null, parsed = parseStrictSemver(version);
    const child: DowngradeChild = { linkId: link.id, alias: link.alias, version, windows: link.remotePlatform === "windows", connectsItself: link.direction === "client-initiated",
      ocxChild: link.childKind === "ephemeral" || (link.childKind === undefined && observed?.installKind === "ocx-child") };
    if (parsed && compareStrictSemver(parsed, target) > 0) blocking.push(child);
    else if (unsettled.has(link.id)) unchecked.push(child);
    else if (link.direction === "client-initiated") { if (!parsed || !recentlyChecked(observed, now)) unknown.push(link.id); }
    else if (!parsed || !recentlyChecked(observed, now)) unchecked.push(child);
  }
  return { blocking, unchecked, unknown };
}

function recentlyChecked(observed: ChildObservation | null, now: number): boolean {
  const age = observed ? now - Date.parse(observed.observedAt) : NaN;
  return age >= 0 && age <= DOWNGRADE_CHECK_MAX_AGE_MS;
}

const LISTED_CHILDREN = 5;

const listChildren = (rows: readonly string[]): string[] => rows.length <= LISTED_CHILDREN ? [...rows]
  : [...rows.slice(0, LISTED_CHILDREN), `  and ${rows.length - LISTED_CHILDREN} more`];

/** What the operator reads on stderr: the way forward when Children block, a notice when some are unknown, else null. */
export function homeDowngradeNotice(guard: HomeDowngradeGuard, currentVersion: string, targetVersion: string): string | null {
  const unknown = guard.unknown.length === 0 ? [] : [
    `opencodex: these linked Children connect on their own and this Home does not know which version they run now; if one runs OpenCodex newer than ${targetVersion}, downgrade it on its own machine first:`,
    ...listChildren(guard.unknown.map(linkId => `  ${linkId}`))];
  if (guard.blocking.length === 0 && guard.unchecked.length === 0) return unknown.length === 0 ? null : unknown.join("\n");
  return [
    `opencodex: this Home cannot go back to ${targetVersion} yet: linked Children that run a newer build would be left behind.`,
    ...listChildren(guard.blocking.map(child => `  ${child.linkId} (${child.alias}) runs ${child.version}`)),
    ...(guard.unchecked.length > 0 ? [`Check these Children with ocx link check --link-id <id>, then run this command within ${DOWNGRADE_CHECK_MAX_AGE_MS / 60_000} minutes; what they run now is not known:`,
      ...listChildren(guard.unchecked.map(child => `  ${child.linkId} (${child.alias})`))] : []),
    ...(guard.unchecked.some(child => child.ocxChild && !child.windows && !child.connectsItself) ? ["  An ocx-child whose version stays unknown after a check runs no release build, or no relay: run ocx link update --link-id <id> --yes to give it one."] : []),
    ...(guard.unchecked.some(child => child.connectsItself) ? ["  A Child that connects on its own must be connected while it is checked: an earlier answer of it was not stored."] : []),
    ...(guard.blocking.length > 0 ? ["Downgrade the Children first, then run this command again:"] : []),
    ...(guard.blocking.some(child => child.ocxChild && !child.windows) ? [
      `  ocx-child: put the ${targetVersion} build (ocx-child-<platform>) and its SHA256SUMS in $OPENCODEX_HOME/cache/ocx-child/${currentVersion}/ on this Home, then run ocx link update --link-id <id> --yes.`,
      "  The Home uses a build of that platform from these places before that cache; replace it there if it has one: the OPENCODEX_CHILD_BIN_DIR directory, native-bin/ in the OpenCodex package, the directory of the executable that runs OpenCodex and native-bin/ in it, and native/ocx-child/target/release/ in a source checkout."] : []),
    ...(guard.blocking.some(child => !child.ocxChild) ? [
      `  full install: on that machine run ocx update --yes --json --version ${targetVersion} --allow-downgrade, then ocx link check --link-id <id> on this Home.`] : []),
    ...([...guard.blocking, ...guard.unchecked].some(child => child.ocxChild && child.windows) ? [
      "  ocx-child on Windows: no check reads its version. Run ocx link revoke --link-id <id> --purge, downgrade this Home, then run ocx link add <alias> --plant."] : []),
    "  A Child that is gone for good: ocx link revoke --link-id <id>.",
    ...unknown,
  ].join("\n");
}

/** What the operator reads when this Home's record of the Children is damaged, now or before. */
function damagedNotice(targetVersion: string, damaged: boolean, setAside: readonly string[]): string {
  return [
    `opencodex: this Home cannot go back to ${targetVersion} yet: its record of linked Children was damaged, so a Child that runs a newer build may be missing from it.`,
    ...(damaged ? ["Run ocx link check --all. It keeps the damaged file and starts a new record. Then run this command again."] : []),
    ...(setAside.length > 0 ? ["The damaged record is kept here:", ...listChildren(setAside.map(path => `  ${path}`)),
      `Look at the version on every Child that connects on its own, and downgrade those newer than ${targetVersion}. Then delete the kept record and run this command again.`] : []),
  ].join("\n");
}

/** The guard over this Home's own records. Links or observations that cannot be read throw: nothing then shows what the Children run. */
export function readHomeDowngradeGuard(currentVersion: string, targetVersion: string, now = Date.now()): { blocked: boolean; notice: string | null } {
  const links = readLinkStore(linkStorePath()).links;
  if (links.length === 0) return { blocked: false, notice: null };
  // The marks first: a check that ends in between has stored its answer before its mark goes.
  const unsettled = unsettledChildren();
  let observations: Record<string, ChildObservation>;
  try { observations = readChildObservationsStrict().children; } catch (error) {
    if (!(error instanceof DamagedObservationsError)) throw error;
    return { blocked: true, notice: damagedNotice(targetVersion, true, damagedChildObservations()) };
  }
  const guard = guardHomeDowngrade(currentVersion, targetVersion, links, linkId => observations[linkId] ?? null, now, unsettled);
  const notice = homeDowngradeNotice(guard, currentVersion, targetVersion);
  // Looked for after the read: a file that was set aside meanwhile is seen here.
  const setAside = damagedChildObservations();
  if (setAside.length > 0) return { blocked: true, notice: [damagedNotice(targetVersion, false, setAside), ...(notice ? [notice] : [])].join("\n") };
  return { blocked: guard.blocking.length > 0 || guard.unchecked.length > 0, notice };
}
