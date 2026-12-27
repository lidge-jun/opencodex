import { classifyUpdatePlanProbe, remoteUpdatePlanArgv, type SshResult } from "./child-gated-ocx";
import { classifyDesktopCheck, DESKTOP_CHECK_TIMEOUT_MS, DEB_UNCHANGED, DESKTOP_OUTPUT_MAX_BYTES, DESKTOP_UNCHANGED, remoteDesktopCheckArgv } from "./child-desktop-update";
import type { PlanClassification, UpdateRoute } from "./child-update-contract";
import type { ChildObservation } from "./child-observations";
import type { LinkPeerEntry } from "./peer-report";
import type { inspectRemoteChildRuntime } from "./remote-plant";
import { buildExecArgv, LinkSshArgumentError } from "./ssh-argv";
import { SshRunnerError, type SshRunner } from "./ssh-runner";
import type { LinkRecord } from "./store";
import { parseOcxVersion } from "./sync-fanout-classify";
import { parseStrictSemver } from "../lib/strict-semver";
import { readRunningChildVersion } from "./child-running-version";

export const OBSERVE_TIMEOUT_MS = 60_000;
export const OBSERVE_MAX_OUTPUT_BYTES = 65_536;

export interface ObserveDeps {
  runner: Pick<SshRunner, "run">; knownHostsFile: string; homeVersion: string;
  peer: (linkId: string) => LinkPeerEntry; platformOf: (record: LinkRecord) => Promise<"posix" | "windows">;
  inspect: typeof inspectRemoteChildRuntime; now: () => Date;
}

/**
 * Set only for a parsed plan. childNowMs is the Child's clock from the gate; startedAt is the Home's clock when the probe
 * was sent; platform is the one observe resolved, so the wp3 update runner never probes it again.
 */
export interface ObserveProbe { classification: PlanClassification; childNowMs: number | null; startedAt: number; platform: "posix" | "windows" }

/** observation is a whole ChildObservation with every carried field null; writers strip them with withoutCarriedFields. */
export interface ObserveOutcome {
  state: "succeeded" | "owner-action" | "unsupported" | "offline" | "failed"; reason: string | null;
  observation: ChildObservation | null; probe: ObserveProbe | null;
}

type ObservedFields = Pick<ChildObservation, "source" | "installedVersion" | "installKind" | "runtimeOwner" | "updateRoute" | "updateReason"
  | "targetVersion" | "updateInFlight"> & Pick<Partial<ChildObservation>, "platform" | "homeVersion">;

function observation(fields: ObservedFields, now: Date): ChildObservation {
  return {
    observedAt: now.toISOString(), ...fields,
    catalogPulledAt: null, catalogPulledEtag: null, catalogSyncedEtag: null, lastOperation: null, suppressedTarget: null,
    autoUpdateAttempts: null, pendingUpdateRecovery: null,
  };
}

/**
 * The Home never applies an orchestrated update on Windows (runUpdateItem refuses windows-apply, D20), so the dashboard
 * must not offer one (#9172): a Windows Child with that route is told to update locally. Applied when observing and
 * again when projecting status, so an observation cached before this rule existed reads the same way. When neither the
 * link record nor the observation names the platform, a cached orchestrated route may be a Windows Child: it is
 * withheld until a fresh check records the platform (`recheck-required`).
 */
export function windowsLocalUpdateRoute(platform: "posix" | "windows" | null | undefined, updateRoute: UpdateRoute, updateReason: string | null): { updateRoute: UpdateRoute; updateReason: string | null } {
  if (updateRoute !== "orchestrated" || platform === "posix") return { updateRoute, updateReason };
  return { updateRoute: "owner-action", updateReason: platform === "windows" ? "windows-apply" : "recheck-required" };
}
const strictVersion = (value: string | null | undefined): string | null => typeof value === "string" && parseStrictSemver(value) ? value : null;
/**
 * The version the Child last reported, and when: a report can be much older than the check that reads it. One without a
 * usable time, or from the future, is no version.
 */
function told(deps: ObserveDeps, record: LinkRecord): { version: string | null; at: Date } {
  const now = deps.now(), report = deps.peer(record.id).observed, at = new Date(report?.observedAt ?? NaN);
  const version = strictVersion(report?.version);
  return version !== null && at.getTime() <= now.getTime() ? { version, at } : { version: null, at: now };
}
const outcome = (state: ObserveOutcome["state"], reason: string | null, value: ChildObservation | null = null): ObserveOutcome =>
  ({ state, reason, observation: value, probe: null });

/**
 * The version that ocx-child --version and the peer report give is a protocol constant (D10), so the one stored is what
 * the running relay says of its build. Unknown is stored as unknown, never as what was known before, also when the
 * Child does not answer: the plant can be shared, so another link may have changed it.
 */
async function ephemeral(record: LinkRecord, deps: ObserveDeps, platform: "posix" | "windows" | null): Promise<ObserveOutcome> {
  let installedVersion: string | null = null, failure: ObserveOutcome | null = platform ? null : outcome("offline", "platform-unknown");
  if (platform === "posix") {
    try { installedVersion = await readRunningChildVersion(deps.runner, record, deps.knownHostsFile); } catch (error) {
      failure = error instanceof LinkSshArgumentError ? outcome("failed", "ssh-argument-invalid") : runnerFailure(error);
    }
  }
  return outcome(failure?.state ?? "succeeded", failure?.reason ?? null, observation({ source: "peer", installedVersion, installKind: "ocx-child", runtimeOwner: null,
    updateRoute: "replant", updateReason: "ocx-child", targetVersion: null, updateInFlight: null }, deps.now()));
}

function runnerFailure(error: unknown): ObserveOutcome {
  if (error instanceof SshRunnerError && error.code === "output_limit") return outcome("failed", "ssh-output-limit");
  if (error instanceof SshRunnerError && error.code === "decode") return outcome("failed", "ssh-output-decode");
  return outcome("offline", "ssh-error");
}

/**
 * #9395: a POSIX plan that says only "the Desktop app owns this install" is followed by the Child's own read-only
 * `update --desktop --check --json --version <home>`, which says whether this install can take a Home-requested update.
 * A failed or unreadable check leaves the plan's row (owner-action, desktop-app-owned).
 */
async function desktopRoute(record: LinkRecord, deps: ObserveDeps, classification: PlanClassification): Promise<PlanClassification> {
  // A Debian-package Desktop install reads as deb-managed (an unknown installer at /usr/bin/ocx) or, while the app owns
  // the runtime, as desktop-app-owned; its own check says whether non-interactive root can install the Home's version.
  const unchanged = classification.updateReason === "deb-managed" ? DEB_UNCHANGED : DESKTOP_UNCHANGED;
  if (classification.updateRoute !== "owner-action" || classification.updateReason !== unchanged.updateReason) return classification;
  let result: SshResult | null;
  try {
    const argv = buildExecArgv({ alias: record.alias, knownHostsFile: deps.knownHostsFile, argv: remoteDesktopCheckArgv(deps.homeVersion), route: record.explicitRoute ?? null });
    result = await deps.runner.run(argv, { timeoutMs: DESKTOP_CHECK_TIMEOUT_MS, maxOutputBytes: DESKTOP_OUTPUT_MAX_BYTES });
  } catch { result = null; }
  const route = result ? classifyDesktopCheck(result, deps.homeVersion, unchanged) : unchanged;
  return { ...classification, ...route };
}

/**
 * The observe operation (D3): one gated `ocx update --plan` over the link's pinned SSH channel, reduced to closed
 * tokens. It never changes an install. Client-initiated links never reach SSH; an ocx-child answers one read-only
 * status call instead (POSIX); a pre-2.97 POSIX Child costs one more SSH call to read its version. No remote text is
 * returned.
 */
export async function observeChild(record: LinkRecord, deps: ObserveDeps): Promise<ObserveOutcome> {
  if (record.direction === "client-initiated") {
    // An ocx-child reports a protocol constant (D10), not its version.
    const report = record.childKind === "ephemeral" ? { version: null, at: deps.now() } : told(deps, record);
    return { state: "unsupported", reason: "child-initiated", probe: null, observation: observation({ source: "peer",
      installedVersion: report.version, installKind: "unknown", runtimeOwner: null, updateRoute: "none",
      updateReason: "child-initiated", targetVersion: null, updateInFlight: null }, report.at) };
  }
  let platform: "posix" | "windows";
  try { platform = record.remotePlatform ?? await deps.platformOf(record); } catch { return record.childKind === "ephemeral" ? ephemeral(record, deps, null) : outcome("offline", "platform-unknown"); }
  if (record.childKind === "ephemeral") return ephemeral(record, deps, platform);
  let argv: string[];
  try {
    argv = buildExecArgv({ alias: record.alias, knownHostsFile: deps.knownHostsFile, argv: remoteUpdatePlanArgv(deps.homeVersion, platform), route: record.explicitRoute ?? null });
  } catch (error) {
    if (error instanceof LinkSshArgumentError && error.message === "windows-command-too-long") return outcome("failed", "windows-command-too-long");
    if (error instanceof LinkSshArgumentError && error.message === "invalid Home version") return outcome("failed", "home-version-invalid");
    return outcome("failed", "ssh-argument-invalid");
  }
  const startedAt = deps.now().getTime();
  let result: SshResult;
  try {
    result = await deps.runner.run(argv, { timeoutMs: OBSERVE_TIMEOUT_MS, maxOutputBytes: OBSERVE_MAX_OUTPUT_BYTES });
  } catch (error) { return runnerFailure(error); }
  // Always pass the platform: the Windows script prints no entry marker and only this lets the classifier infer binary.
  // desktop-request comes only from the Child's own Desktop check below, never from a peer feature (#9395).
  const verdict = classifyUpdatePlanProbe(result, { homeVersion: deps.homeVersion, desktopUpdateRequest: false, platform });
  switch (verdict.kind) {
    case "plan": {
      const classification = platform === "posix" ? await desktopRoute(record, deps, verdict.classification) : verdict.classification;
      // The probe keeps the plan's own route for the runner; the observation the dashboard reads gets the local route.
      const route = windowsLocalUpdateRoute(platform, classification.updateRoute, classification.updateReason);
      return { state: "succeeded", reason: null, probe: { classification, childNowMs: verdict.childNowMs, startedAt, platform },
        observation: observation({ source: "plan", installedVersion: strictVersion(classification.installedVersion),
          installKind: classification.installKind, runtimeOwner: classification.runtimeOwner,
          updateRoute: route.updateRoute, updateReason: route.updateReason, targetVersion: strictVersion(classification.targetVersion),
          updateInFlight: classification.updateInFlight, platform, homeVersion: deps.homeVersion }, deps.now()) };
    }
    case "ephemeral": return ephemeral(record, deps, platform);
    case "legacy": {
      let installedVersion: string | null, at = deps.now();
      let source: ChildObservation["source"];
      if (platform === "posix") {
        source = "inspect";
        try {
          const inspected = await deps.inspect(deps.runner, record.alias, record.explicitRoute ?? null, deps.knownHostsFile, "posix");
          installedVersion = parseOcxVersion(inspected?.ocxVersionLine ?? "");
        } catch { installedVersion = null; }
      } else {
        // Windows inspection does not read the served census, so the peer report is the better source.
        source = "peer";
        ({ version: installedVersion, at } = told(deps, record));
      }
      return outcome("owner-action", "legacy-ocx", observation({ source, installedVersion, installKind: "unknown", runtimeOwner: null,
        updateRoute: "owner-action", updateReason: "legacy-ocx", targetVersion: null, updateInFlight: null, homeVersion: deps.homeVersion }, at));
    }
    case "offline": return outcome("offline", "ssh-failed");
    case "failed": return outcome("failed", verdict.reason);
  }
}
