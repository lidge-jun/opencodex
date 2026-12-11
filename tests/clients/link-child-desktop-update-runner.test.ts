import { describe, expect, test } from "bun:test";
import { observeChild, type ObserveDeps, type ObserveOutcome } from "../../src/link/child-observe";
import { runUpdateItem } from "../../src/link/child-ops-runners";
import type { ChildOpsEnv } from "../../src/link/child-ops-types";
import type { ChildObservation } from "../../src/link/child-observations";
import type { LinkPeerEntry } from "../../src/link/peer-report";
import { SshRunnerError, type SshRunResult } from "../../src/link/ssh-runner";
import type { LinkRecord } from "../../src/link/store";

// #9395: a macOS Desktop Child updated from its Home through the Child's own pinned ocx update --desktop.
const LINK = "lnk_0123456789abcdef";
const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz012345_-";
const HOME = "2.100.0";
const NOW = Date.parse("2026-11-11T00:00:00.000Z");
const SHA = "ab".repeat(32);
const posix = test.skipIf(process.platform === "win32");

type Kind = "plan" | "desktop-check" | "desktop-apply" | "sync" | "apply";
type Answer = SshRunResult | Error;
interface Call { kind: Kind; remote: string; timeoutMs: number | undefined }

function classify(remote: string): Kind {
  if (remote.includes("powershell")) return "plan";      // only a plan is ever built for Windows
  if (remote.includes("'--desktop' '--check'")) return "desktop-check";
  if (remote.includes("'--desktop'")) return "desktop-apply";
  if (remote.includes("'--plan'")) return "plan";
  if (remote.includes("'--yes'")) return "apply";
  if (remote.includes("'sync'")) return "sync";
  throw new Error("unclassified remote command");
}
function fakeSsh(script: Partial<Record<Kind, Answer[]>>) {
  const calls: Call[] = [];
  const queues = new Map(Object.entries(script).map(([kind, answers]) => [kind, [...answers!]]));
  return {
    calls, kinds: () => calls.map(call => call.kind),
    runner: { async run(argv: string[], options?: { timeoutMs?: number }) {
      const remote = argv.at(-1)!;
      const kind = classify(remote);
      calls.push({ kind, remote, timeoutMs: options?.timeoutMs });
      const queue = queues.get(kind);
      if (!queue || queue.length === 0) throw new Error("no scripted answer for " + kind);
      const answer = queue.length > 1 ? queue.shift()! : queue[0]!;
      if (answer instanceof Error) throw answer;
      return answer;
    } },
  };
}

const ran = (code: number, payload: unknown, selected = "2.100.4"): SshRunResult => ({ code,
  stdout: "ocx-fanout:stdout-begin\n" + (typeof payload === "string" ? payload : JSON.stringify(payload)) + "\n",
  stderr: "ocx-fanout:selected:" + selected + "\nocx-fanout:entry:pair\nocx-fanout:child-now:1762819200000\n" });
const SYNCED: SshRunResult = { code: 0, stdout: "ocx-fanout:stdout-begin\nRemote Link Home catalog synchronized.\n", stderr: "ocx-fanout:selected:2.100.4\n" };
const desktopPlan = (overrides: Record<string, unknown> = {}) => ({ schema: "ocx.update.plan/1", currentVersion: "2.99.0", targetVersion: HOME,
  installer: "desktop-app", runtimeOwner: "unmanaged", servingPath: "/Applications/OpenCodex.app/Contents/MacOS/ocx",
  cliPath: "/Applications/OpenCodex.app/Contents/MacOS/ocx", canApply: false, reason: "desktop-app-owned", restartRequired: true,
  planToken: TOKEN, updateInFlight: false, mutationBoundMs: 900_000, ...overrides });
/** One ocx.desktop.headless-update/1 document as the Child prints it. */
const headless = (overrides: Record<string, unknown> = {}) => ({ schema: "ocx.desktop.headless-update/1", outcome: "available", exitCode: 0,
  platform: "macos", installKind: "app-bundle", installedVersion: "2.99.0", targetVersion: HOME, artifact: null,
  capability: { supported: true, elevation: "not-required", reason: null }, pendingRecovery: [], runtime: { pid: 7, port: 10100, version: "2.99.0" },
  installer: null, backup: null, reason: null, message: "OpenCodex Desktop 2.100.0 is available (installed: 2.99.0).", ...overrides });
const headlessRun = (overrides: Record<string, unknown> = {}) => { const doc = headless(overrides); return ran(doc.exitCode as number, doc); };
const UPDATED = { outcome: "updated", artifact: { name: "OpenCodex-2.100.0-macos.app.tar.gz", sha256: SHA },
  runtime: { pid: 8, port: 10100, version: HOME }, message: "OpenCodex Desktop 2.100.0 is installed and the proxy on port 10100 serves 2.100.0." };

const record = (overrides: Partial<LinkRecord> = {}): LinkRecord => ({ id: LINK, alias: "mac-child", direction: "hub-initiated",
  hostKeyFingerprint: "SHA256:abcdefghijklmnopqrstuvwxyz012345", tunnelPort: 41000, apiKeyId: "key-a", createdAt: "2026-11-01T00:00:00.000Z",
  remotePlatform: "posix", ...overrides });
const peer = (features: string[] | null = null): LinkPeerEntry => ({
  observed: { reported: true, version: "2.99.0", features, relayAuth: "2", observedAt: new Date(NOW).toISOString() }, refused: null });
function observeDeps(ssh: ReturnType<typeof fakeSsh>, overrides: Partial<ObserveDeps> = {}): ObserveDeps {
  return { runner: ssh.runner, knownHostsFile: "/tmp/ocx-test-known-hosts", homeVersion: HOME, peer: () => peer(),
    platformOf: async () => "posix", inspect: async () => null, now: () => new Date(NOW), ...overrides };
}

describe("observe: the Desktop Child's own check decides desktop-request", () => {
  posix("a macOS bundle that can take the Home's version is routed desktop-request", async () => {
    const ssh = fakeSsh({ plan: [ran(0, desktopPlan())], "desktop-check": [headlessRun()] });
    const observed = await observeChild(record(), observeDeps(ssh));
    expect(observed.observation).toMatchObject({ installKind: "desktop-app", updateRoute: "desktop-request", updateReason: "desktop-app-owned", installedVersion: "2.99.0" });
    expect(observed.probe?.classification).toMatchObject({ updateRoute: "desktop-request" });
    expect(ssh.kinds()).toEqual(["plan", "desktop-check"]);
    expect(ssh.calls[1]!.remote).toContain("'update' '--desktop' '--check' '--json' '--version' '2.100.0'");
    expect(ssh.calls[1]!.timeoutMs).toBe(60_000);
  });

  posix("an older or unreadable Child keeps owner-action desktop-app-owned", async () => {
    for (const answer of [
      ran(64, { error: "usage" }),                                                     // 2.97.0 to 2.100.3: the orchestrated parser refuses --desktop
      headlessRun({ outcome: "usage", exitCode: 64, platform: null, installKind: null, capability: null, runtime: null }),   // a headless CLI without --version
      ran(0, "not json"), { ...headlessRun(), code: 1 }, new SshRunnerError("timeout", "ssh timed out"),
      { code: 121, stdout: "", stderr: "ocx-fanout:child-ocx-version-unknown\n" },
    ]) {
      const ssh = fakeSsh({ plan: [ran(0, desktopPlan())], "desktop-check": [answer] });
      const observed = await observeChild(record(), observeDeps(ssh));
      expect(observed.state).toBe("succeeded");
      expect(observed.observation).toMatchObject({ updateRoute: "owner-action", updateReason: "desktop-app-owned" });
    }
  });

  posix("an install that cannot take a Home update keeps owner-action with its reason", async () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ outcome: "unsupported-installation", exitCode: 64, platform: null, installKind: null, capability: { supported: false, elevation: null, reason: "not-a-desktop-installation" } }, "owner-action", "desktop-headless-unsupported"],
      // A deb the account can install as root without a prompt is routed desktop-request (link-child-fleet-recognition.test.ts).
      [{ platform: "linux", installKind: "deb", capability: { supported: true, elevation: "unavailable", reason: "needs root" } }, "owner-action", "desktop-headless-unsupported"],
      [{ capability: { supported: true, elevation: "unavailable", reason: "this account cannot replace /Applications/OpenCodex.app" } }, "owner-action", "desktop-elevation-required"],
      [{ outcome: "refused", exitCode: 1, targetVersion: "2.100.1", reason: "version_mismatch" }, "none", "target-mismatch"],
      [{ outcome: "old-runtime-serving", exitCode: 2, installedVersion: HOME }, "owner-action", "desktop-runtime-stale"],
      [{ outcome: "up-to-date", installedVersion: HOME }, "none", "up-to-date"],
      [{ outcome: "failed", exitCode: 1, reason: "network" }, "owner-action", "desktop-check-failed"],
      [{ targetVersion: "2.100.1" }, "owner-action", "desktop-check-failed"],
    ];
    for (const [overrides, updateRoute, updateReason] of cases) {
      const ssh = fakeSsh({ plan: [ran(0, desktopPlan())], "desktop-check": [headlessRun(overrides)] });
      expect((await observeChild(record(), observeDeps(ssh))).observation).toMatchObject({ updateRoute, updateReason });
    }
  });

  test("a Windows Desktop Child is never checked and a peer feature never routes desktop-request", async () => {
    const ssh = fakeSsh({ plan: [ran(0, desktopPlan(), "2.100.4")] });
    const observed = await observeChild(record({ remotePlatform: "windows" }), observeDeps(ssh, { platformOf: async () => "windows", peer: () => peer(["desktop-update-request/1"]) }));
    expect(observed.observation).toMatchObject({ updateRoute: "owner-action", updateReason: "desktop-app-owned" });
    expect(ssh.kinds()).toEqual(["plan"]);
    const posixFeature = fakeSsh({ plan: [ran(0, desktopPlan())], "desktop-check": [ran(64, { error: "usage" })] });
    expect((await observeChild(record(), observeDeps(posixFeature, { peer: () => peer(["desktop-update-request/1"]) }))).observation)
      .toMatchObject({ updateRoute: "owner-action", updateReason: "desktop-app-owned" });
  });

  posix("a plan the Home can apply sends no Desktop check", async () => {
    const ssh = fakeSsh({ plan: [ran(0, desktopPlan({ installer: "bun", runtimeOwner: "service", canApply: true, reason: undefined }))] });
    expect((await observeChild(record(), observeDeps(ssh))).observation).toMatchObject({ updateRoute: "orchestrated" });
    expect(ssh.kinds()).toEqual(["plan"]);
  });
});

describe("update: the pinned Desktop apply", () => {
  const classification = { installKind: "desktop-app" as const, updateRoute: "desktop-request" as const, updateReason: "desktop-app-owned",
    installedVersion: "2.99.0", targetVersion: HOME, runtimeOwner: "unmanaged" as const, planToken: TOKEN, updateInFlight: false, mutationBoundMs: 900_000 };
  const observed: ObserveOutcome = { state: "succeeded", reason: null, observation: null,
    probe: { classification, childNowMs: 1_762_819_200_000, startedAt: NOW, platform: "posix" } };
  function env(ssh: ReturnType<typeof fakeSsh>, overrides: Partial<ChildOpsEnv> = {}) {
    const writes: Array<Partial<ChildObservation>> = [];
    const value: ChildOpsEnv = {
      readStore: () => ({ version: 1, listenerPort: 18181, links: [record()] }), runner: ssh.runner, knownHostsFile: "/tmp/ocx-test-known-hosts",
      wireState: () => "connected", activity: () => ({ idle: true, inFlight: 0 }), homeVersion: HOME, now: () => NOW, sleep: async () => {},
      observe: async () => observed, readObservation: () => null, writeObservation: (_id, patch) => { writes.push(patch); }, catalogEtag: () => null,
      ...overrides,
    };
    return { value, writes };
  }
  const update = (ssh: ReturnType<typeof fakeSsh>, overrides: Partial<ChildOpsEnv> = {}) => {
    const e = env(ssh, overrides);
    return runUpdateItem(record(), { op: "update", restart: "none", trigger: "manual" }, e.value).then(outcome => ({ outcome, writes: e.writes }));
  };

  posix("a capable Child: identity sync, the Home-version apply with no URL, then a sync; success carries the Child's evidence", async () => {
    const ssh = fakeSsh({ sync: [SYNCED], "desktop-apply": [headlessRun(UPDATED)] });
    const { outcome, writes } = await update(ssh);
    expect(outcome).toEqual({ state: "succeeded", reason: null, fromVersion: "2.99.0", toVersion: HOME,
      desktop: { outcome: "updated", artifactSha256: SHA, runtimeVersion: HOME }, sync: { state: "synced", reason: null } });
    expect(ssh.kinds()).toEqual(["sync", "desktop-apply", "sync"]);
    const apply = ssh.calls[1]!;
    expect(apply.remote).toContain("'update' '--desktop' '--json' '--version' '2.100.0'");
    expect(apply.remote).not.toContain("'--yes'");
    expect(apply.remote).not.toContain("https://");
    expect(apply.timeoutMs).toBe(1_860_000);
    expect(writes).toContainEqual(expect.objectContaining({ installedVersion: HOME, updateRoute: "none", updateReason: "up-to-date" }));
  });

  posix("never a success without the restarted runtime answering the Home's version", async () => {
    const unverified = await update(fakeSsh({ sync: [SYNCED], "desktop-apply": [headlessRun({ ...UPDATED, runtime: { pid: 8, port: 10100, version: "2.99.0" } })] }));
    expect(unverified.outcome).toMatchObject({ state: "uncertain", reason: "desktop-outcome-unverified" });
    expect(unverified.writes).toContainEqual(expect.objectContaining({ pendingUpdateRecovery: expect.objectContaining({ target: HOME }) }));
    const stopped = await update(fakeSsh({ sync: [SYNCED], "desktop-apply": [headlessRun({ ...UPDATED, outcome: "installed-stopped", runtime: null })] }));
    expect(stopped.outcome).toMatchObject({ state: "owner-action", reason: "desktop-runtime-not-running", hint: expect.stringContaining("open OpenCodex Desktop") });
    expect(stopped.outcome.toVersion).toBe(HOME);
    const stale = await update(fakeSsh({ sync: [SYNCED], "desktop-apply": [headlessRun({ ...UPDATED, outcome: "old-runtime-serving", exitCode: 2,
      runtime: { pid: 7, port: 10100, version: "2.99.0" }, reason: "restart-refused" })] }));
    expect(stale.outcome).toMatchObject({ state: "owner-action", reason: "desktop-runtime-stale", desktop: { outcome: "old-runtime-serving", runtimeVersion: "2.99.0" } });
  });

  posix("refusals, failures and roll-backs from the Child's document", async () => {
    const cases: Array<[Record<string, unknown>, Record<string, unknown>, boolean]> = [
      [{ outcome: "refused", exitCode: 1, targetVersion: "2.100.1", reason: "version_mismatch" }, { state: "refused", reason: "desktop-version-mismatch" }, false],
      [{ outcome: "refused", exitCode: 1, reason: "signature_invalid" }, { state: "failed", reason: "desktop-verification-refused" }, true],
      [{ outcome: "refused", exitCode: 1, reason: "signer_changed", artifact: UPDATED.artifact }, { state: "failed", reason: "desktop-verification-refused", desktop: { artifactSha256: SHA } }, true],
      [{ outcome: "refused", exitCode: 1, reason: "swap_unsupported" }, { state: "owner-action", reason: "desktop-swap-unsupported" }, false],
      [{ outcome: "refused", exitCode: 1, reason: "version_unknown" }, { state: "failed", reason: "desktop-version-unknown" }, false],
      [{ outcome: "up-to-date", exitCode: 0, installedVersion: HOME }, { state: "up-to-date", fromVersion: HOME, toVersion: HOME }, false],
      [{ outcome: "up-to-date", exitCode: 0, installedVersion: "2.100.3" }, { state: "refused", reason: "downgrade-refused" }, false],
      [{ outcome: "usage", exitCode: 64, platform: null, installKind: null, capability: null, runtime: null }, { state: "owner-action", reason: "desktop-headless-unsupported" }, false],
      [{ outcome: "rolled-back", exitCode: 1, reason: "installed_version" }, { state: "failed", reason: "rolled-back" }, true],
      [{ outcome: "rolled-back", exitCode: 1, reason: "interrupted_update_undone" }, { state: "refused", reason: "desktop-interrupted-update-undone" }, false],
      [{ outcome: "failed", exitCode: 1, reason: "network" }, { state: "failed", reason: "desktop-update-failed" }, false],
      [{ outcome: "busy", exitCode: 1, reason: "installation_busy" }, { state: "busy", reason: "update-in-flight" }, false],
      [{ outcome: "elevation-required", exitCode: 77, reason: "elevation" }, { state: "owner-action", reason: "desktop-elevation-required" }, false],
      [{ outcome: "recovery-required", exitCode: 3, reason: "pending_recovery" }, { state: "owner-action", reason: "desktop-recovery-required" }, false],
    ];
    for (const [overrides, expected, suppressed] of cases) {
      const { outcome, writes } = await update(fakeSsh({ sync: [SYNCED], "desktop-apply": [headlessRun(overrides)] }));
      expect(outcome).toMatchObject(expected);
      expect(writes.some(patch => patch.suppressedTarget === HOME)).toBe(suppressed);
    }
  });

  posix("an apply whose outcome is unknown is uncertain, recorded for recovery and never sent twice", async () => {
    for (const answer of [new SshRunnerError("timeout", "ssh timed out"), headlessRun({ ...UPDATED, exitCode: 1 }), ran(0, "garbage"),
      headlessRun({ outcome: "failed", exitCode: 3, reason: "internal" })]) {
      const ssh = fakeSsh({ sync: [SYNCED], "desktop-apply": [answer] });
      const { outcome, writes } = await update(ssh);
      expect(outcome.state).toBe("uncertain");
      expect(writes).toContainEqual(expect.objectContaining({ pendingUpdateRecovery: expect.objectContaining({ target: HOME }) }));
      expect(ssh.kinds().filter(kind => kind === "desktop-apply")).toEqual(["desktop-apply"]);
    }
  });

  posix("an owner action decided by the check carries the Home's hint and sends no apply", async () => {
    for (const updateReason of ["desktop-headless-unsupported", "desktop-elevation-required", "desktop-runtime-stale"]) {
      const ssh = fakeSsh({ sync: [SYNCED] });
      const { outcome } = await update(ssh, { observe: async () => ({ ...observed, probe: { ...observed.probe!,
        classification: { ...classification, updateRoute: "owner-action", updateReason } } }) });
      expect(outcome).toMatchObject({ state: "owner-action", reason: updateReason, hint: expect.stringContaining("OpenCodex Desktop") });
      expect(ssh.kinds()).toEqual(["sync"]);
    }
  });
});
