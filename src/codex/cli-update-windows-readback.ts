import { win32 } from "node:path";
import type { CodexCliApplyResult } from "./cli-update-apply";
import type { CodexCliInstallProvenanceDeps, CodexCliInstallReport } from "./cli-install-provenance";
import type { openWindowsCliApplyAuthority } from "./cli-update-job-store-windows";
import type { scanCodexSessionProcesses } from "./app-server-processes";
import type { WindowsCliChild, WindowsCliChildInvocation, WindowsCliChildResult } from "./windows-cli-child";
import { windowsCodexCliPlanEvidence, windowsCodexCliSelectionMatches, windowsImageTransition } from "./cli-windows-plan-provenance";
import { matchesWindowsCodexCliLayout, type WindowsCodexArchiveLayout } from "./cli-update-windows-layout";
import { desktopLayoutFiles, installDesktopPackages, publishedPackagesMatch } from "./cli-update-windows-publish";
import { observeWindowsInstall, sameWindowsInstall, onlyWindowsImageChangeTime, sameWindowsPreservedEntries, windowsCodexOwnedPath,
  type WindowsInstallSnapshot } from "./cli-update-windows-observation";
import { measureWindowsUpdateStepAsync, recordWindowsUpdateCount } from "./cli-update-windows-timing";

type Authority = Awaited<ReturnType<typeof openWindowsCliApplyAuthority>>;
export interface WindowsReadback {
  owner: { authority: Authority; staging: string; child?: WindowsCliChild;
    pinned?: ReturnType<Authority["pinVersionImage"]>; rollback?: () => Promise<boolean> };
  first: CodexCliInstallReport;
  before: CodexCliInstallReport;
  original: WindowsInstallSnapshot;
  layout: WindowsCodexArchiveLayout;
  evidence: NonNullable<ReturnType<typeof windowsCodexCliPlanEvidence>>;
  targetVersion: string | null;
  env: WindowsCliChildInvocation["env"];
  inspect(): Promise<CodexCliInstallReport>;
  inspection(): CodexCliInstallProvenanceDeps;
  scan(): ReturnType<typeof scanCodexSessionProcesses>;
  run(invocation: WindowsCliChildInvocation): Promise<WindowsCliChildResult>;
  finish(outcome: CodexCliApplyResult["outcome"], reason: string): CodexCliApplyResult;
  cleanupPending(): boolean;
  setVersion(version: string | null): void;
  setPid(pid: number | null): void;
  preserve(value: boolean): void;
}

export const explain = (step: string, reason: string | null) => {
  if (reason) console.warn("[opencodex] Codex CLI update, " + step + " step: " + (/^[a-z0-9_]{1,64}$/.test(reason) ? reason : "other_failure"));
};

function expectedDirectories(files: readonly { relativePath: string }[], snapshot: WindowsInstallSnapshot): boolean {
  const expected = new Set<string>();
  for (const file of files) {
    const parts = file.relativePath.split("/");
    for (let i = 3; i < parts.length; i++) expected.add(parts.slice(0, i).join("/"));
  }
  const directories = snapshot.directories.filter(dir => windowsCodexOwnedPath(dir.split(":")[0]!));
  return directories.length === expected.size && [...expected].every(path =>
    directories.some(directory => directory.startsWith(path + ":")));
}

export async function publishDesktop(state: WindowsReadback, installPrefix: string) {
  return measureWindowsUpdateStepAsync("desktop_publish", () => runPublishDesktop(state, installPrefix));
}

async function runPublishDesktop(state: WindowsReadback, installPrefix: string) {
  const { owner, first, before, original, layout, evidence, inspect, inspection, finish } = state;
  const payload = await observeWindowsInstall(installPrefix, owner.authority.inspectPayload);
  if (!expectedDirectories(layout.files, payload)
    || !matchesWindowsCodexCliLayout(layout, payload.files.filter(file => windowsCodexOwnedPath(file.relativePath)))) {
    return finish("ambiguous", "installation_readback_unverified");
  }
  await owner.authority.verify();
  const ready = await inspect();
  if (JSON.stringify(windowsCodexCliPlanEvidence(ready)) !== JSON.stringify(evidence)
    || ready.installContentDigest !== before.installContentDigest
    || !sameWindowsInstall(original, await observeWindowsInstall(evidence.prefix))) {
    return finish("ambiguous", "installation_readback_unverified");
  }
  const live = state.scan();
  owner.authority.verifyIdentitySync();
  if (!windowsCodexCliSelectionMatches(ready, inspection())) {
    state.setVersion(null);
    return finish("ambiguous", "installation_readback_unverified");
  }
  if (live.kind !== "observed") return finish("not_applied", "blocked_process_state_unknown");
  if (live.processes.length) return finish("not_applied", "blocked_active_session");
  state.preserve(true);
  const swap = installDesktopPackages(evidence.prefix, owner.staging, layout, original, payload);
  if (swap === "installation_readback_limit") {
    state.preserve(false);
    return finish("not_applied", swap);
  }
  if (swap === "recovery-required") return finish("ambiguous", "installation_readback_unverified");
  const authority = owner.authority;
  const verifyRestoration = async () => {
    await authority.verify();
    const previous = await inspect();
    if (previous.installContentDigest !== first.installContentDigest || previous.packageVersion !== first.packageVersion
      || !sameWindowsInstall(original, await observeWindowsInstall(evidence.prefix))) return false;
    authority.verifyIdentitySync();
    if (!windowsCodexCliSelectionMatches(first, inspection())) return false;
    state.setVersion(previous.packageVersion);
    return true;
  };
  if (swap === "unmodified") {
    // Let finalization verify the original once. If it cannot read it, the
    // same owner can repeat only that observation, without another move.
    owner.rollback = verifyRestoration;
    return finish("ambiguous", "installation_readback_unverified");
  }
  owner.rollback = async () => {
    await authority.verify();
    const current = await observeWindowsInstall(evidence.prefix);
    if (!sameWindowsPreservedEntries(original, current)
      || !publishedPackagesMatch(payload, current, layout.nativePath, owner.pinned)) return false;
    const sessions = state.scan();
    if (sessions.kind !== "observed" || sessions.processes.length
      || !windowsCodexCliSelectionMatches(first, inspection())) return false;
    // A transient read-only refusal is retryable. Consume the capability
    // before releasing the image or attempting the first reverse move.
    if (!swap.rollback(() => {
      owner.rollback = undefined;
      authority.releaseVersionImage();
    })) return false;
    // Only a completely reversed move set can reach this phase. A transient
    // verifier failure must never replay the moves or discard their proof.
    owner.rollback = verifyRestoration;
    return verifyRestoration();
  };
}

export async function verifyInstallation(state: WindowsReadback) {
  return measureWindowsUpdateStepAsync("verify_installation", () => runVerifyInstallation(state));
}

async function runVerifyInstallation(state: WindowsReadback) {
  const { first, original, layout, evidence, inspect, inspection, finish, targetVersion } = state;
  const observed = await observeWindowsInstall(evidence.prefix);
  const after = await inspect(), afterEvidence = windowsCodexCliPlanEvidence(after);
  state.setVersion(after.packageVersion);
  const selectedAfter = after.managed && afterEvidence && afterEvidence.prefix === evidence.prefix
    && windowsCodexCliSelectionMatches(first, inspection())
    && afterEvidence.launcher === evidence.launcher && afterEvidence.nodeEvidence === evidence.nodeEvidence
    && afterEvidence.npmEvidence === evidence.npmEvidence;
  if (!selectedAfter) return finish("ambiguous", "installation_readback_unverified");
  if (after.packageVersion === targetVersion && sameWindowsPreservedEntries(original, observed)
    && expectedDirectories(layout.files, observed)
    && afterEvidence.backingRoot === win32.join(evidence.prefix, layout.backingRoot)
    && matchesWindowsCodexCliLayout(layout, evidence.desktopBinding
      ? desktopLayoutFiles(original, observed)
      : observed.files.filter(file => windowsCodexOwnedPath(file.relativePath)))) {
    return verifyVersion(state, after, observed);
  }
  if (after.packageVersion === first.packageVersion && after.installContentDigest === first.installContentDigest
    && sameWindowsInstall(original, observed)) return finish("not_applied", "original_install_unchanged");
  return finish("ambiguous", "installation_readback_unverified");
}

async function verifyVersion(state: WindowsReadback, after: CodexCliInstallReport, observed: WindowsInstallSnapshot) {
  return measureWindowsUpdateStepAsync("verify_version", async () => {
    const { owner, layout, evidence, inspect, inspection, finish, targetVersion, env, run } = state;
    // A freshly installed PE may receive a Windows metadata stamp on first execution.
    // Pin it across both probes. Never relax plan/recovery identity, retry npm, or
    // accept anything short of a second fully stable readback after that one change.
    const pinned = owner.pinned = owner.authority.pinVersionImage();
    let previous = after, snapshot = observed;
    let transition: ReturnType<typeof windowsImageTransition>;
    for (;;) {
      const version = await run({ executable: evidence.node, args: [win32.join(evidence.prefix, layout.mainRoot, "bin/codex.js"), "--version"],
        cwd: owner.staging, env, policy: "version" });
      state.setPid(version.terminal ? null : owner.child?.pid ?? null);
      if (!version.terminal) return finish("ambiguous", "version_process_state_unknown");
      if (state.cleanupPending()) return finish("ambiguous", "child_cleanup_unverified");
      if (!version.failed && version.exitCode !== 0) explain("version", "version_exit_" + version.exitCode);
      if (version.failed || version.overflow || version.exitCode !== 0 || version.stdout.trim() !== `codex-cli ${targetVersion}`) {
        return finish("ambiguous", "version_readback_unverified");
      }
      const final = await inspect(); await owner.authority.verify();
      if (!windowsCodexCliSelectionMatches(previous, inspection())) return finish("ambiguous", "version_readback_unverified");
      const current = await observeWindowsInstall(evidence.prefix);
      if (final.installContentDigest === previous.installContentDigest && sameWindowsInstall(snapshot, current)
        && (!transition || pinned(transition.before, transition.after))) {
        state.preserve(false);
        owner.rollback = undefined;
        return finish("applied", "verified_target");
      }
      const change = windowsImageTransition(previous, final);
      if (transition || !change || !onlyWindowsImageChangeTime(snapshot, current, change)
        || !pinned(change.before, change.after)) return finish("ambiguous", "version_readback_unverified");
      recordWindowsUpdateCount("version_retries");
      transition = change;
      previous = final;
      snapshot = current;
    }
  });
}
