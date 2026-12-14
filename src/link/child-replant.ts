import { buildExecArgv, LinkSshArgumentError } from "./ssh-argv";
import { childArtifactFilename, resolveChildBinarySource, type ChildBinaryResolution, type ChildTargetTriple } from "./child-binary-source";
import { inspectRemoteChildRuntime, PLANT_HASH_TOOL_UNAVAILABLE_MARKER, POSIX_STAGE_VERIFIED_BUILD } from "./remote-plant";
import { requireRemotePlatform } from "./remote-platform";
import { SshRunnerError, type SshRunResult } from "./ssh-runner";
import { parseStrictSemver } from "../lib/strict-semver";
import type { LinkRecord } from "./store";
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

export const POSIX_REPLANT_SCRIPT = [
  ...POSIX_STAGE_VERIFIED_BUILD,
  // $3 link id, $4 "ignore" or "". The staged build verifies its own image again before it changes anything.
  "link_id=$3",
  "ignore_activity=$4",
  "set -- replant --sha256 \"$expected_sha\" --expect-link \"$link_id\" --json",
  "if [ \"$ignore_activity\" = ignore ]; then set -- \"$@\" --ignore-activity; fi",
  "\"$staged\" \"$@\"",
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
    const build = typeof v.buildVersion === "string" && v.buildVersion.length <= 128 && parseStrictSemver(v.buildVersion) ? v.buildVersion : null;
    found = {
      outcome: v.outcome as ReplantReport["outcome"],
      reason: typeof v.reason === "string" && /^[a-z0-9-]{1,48}/.test(v.reason) ? /^[a-z0-9-]{1,48}/.exec(v.reason)![0] : null,
      buildVersion: build,
      toSha256: typeof v.toSha256 === "string" && SHA256_HEX.test(v.toSha256) ? v.toSha256 : null,
    };
  }
  return found;
}

/** Map one replant run to an item outcome. Only closed tokens leave this function. */
export function classifyReplant(result: SshRunResult, expectedSha256: string, homeVersion: string): ItemOutcome {
  if (result.stderr.includes(PLANT_HASH_TOOL_UNAVAILABLE_MARKER)) return { state: "owner-action", reason: "replant:hash-tool-unavailable",
    hint: "Install sha256sum, shasum or openssl on this Child so a new ocx-child build can be verified there." };
  const report = parseReplantReport(result.stdout);
  if (!report) return { state: "failed", reason: result.code === 2 ? "replant:unsupported-build" : "replant:staging-failed" };
  const versions = { toVersion: report.buildVersion ?? homeVersion };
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
      return { state: "refused", reason: report.reason === "staged-digest-mismatch" ? "replant:staged-digest-mismatch" : "replant:refused" };
    case "rolled-back":
      return { state: "failed", reason: "replant:rolled-back" };
    default:
      return { state: "failed", reason: "replant:failed" };
  }
}

export interface ReplantDeps {
  /** The verified build for a target: the reader first, then one on-demand fetch of the running version. */
  resolveBuild(triple: ChildTargetTriple): Promise<ChildBinaryResolution>;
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
  if (ignore) console.log(`[link] replant past activity by the operator linkId=${record.id}`);
  let result: SshRunResult;
  try { result = await env.runner.run(argv, { timeoutMs: REPLANT_TIMEOUT_MS, stdin: build.artifact.bytes }); }
  catch (error) {
    if (error instanceof SshRunnerError && error.code === "spawn") return { state: "failed", reason: "ssh-spawn-failed" };
    // The Child may have finished: only a re-observe of its relay can tell.
    return { state: "uncertain", reason: error instanceof SshRunnerError && error.code === "timeout" ? "deadline-exceeded" : "ssh-runner-failed" };
  }
  const outcome = classifyReplant(result, build.artifact.sha256, env.homeVersion);
  if (outcome.state === "succeeded" || outcome.state === "up-to-date") {
    const installed = outcome.toVersion && parseStrictSemver(outcome.toVersion) ? outcome.toVersion : null;
    if (installed) env.writeObservation(record.id, { installedVersion: installed });
  }
  return outcome;
}

