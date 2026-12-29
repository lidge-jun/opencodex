import { describe, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { planUpdateRuntimeHandling } from "../../src/update/runtime-ownership.mjs";
import { createUpdateServiceHomePolicy } from "../../src/update/service-home-policy.mjs";
import { decidePostStopUpdate } from "../../src/update/stop-decision.mjs";
import { windowsTrayStopConfirmed } from "../../src/update/tray-update-plan.mjs";
import { repoPath } from "../helpers/repo-root";
import { updateSourceFunction } from "../helpers/update-source-body";
import { CRASH, useRollbackProxy } from "../helpers/update-rollback-proxy";

describe.skipIf(process.platform === "win32")("with real proxies", () => {
  let scopeDir: string, live: string, staged: string, port: number;
  const { writePackage, versionOf, backups, health, until, launch, snapshots, journalPhase, kept } = useRollbackProxy(current => {
    ({ scopeDir, live, staged, port } = current);
  });

  test("a new version that crashes on startup is replaced by the previous one, which serves again", async () => {
    writePackage(live, "1.0.0", '"absent"');
    writePackage(staged, "2.0.0", '"absent"');
    writeFileSync(join(staged, "src", "cli", "index.ts"), CRASH + 'console.error("fixture startup crash"); process.exit(41);\n');
    const run = launch("update");
    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain("v2.0.0 did not start. v1.0.0 was restored.");
    expect(run.output).toContain(`v1.0.0 is running again on port ${port}.`);
    expect(versionOf(live)).toBe("1.0.0");
    expect(backups()).toEqual([]);
    expect((await health())?.version).toBe("1.0.0");
    // The latest rollback stays available until the next verified commit.
    const [failed] = snapshots();
    expect(snapshots()).toHaveLength(1);
    rmSync(staged, { recursive: true });
    writePackage(staged, "2.0.0", '"absent"');
    const retry = launch("update");
    expect(retry.status, retry.output).toBe(0);
    // The updater's own check is not enough. The new proxy commits, and only then the rejected attempt goes.
    expect(await until(() => journalPhase() === "committed"), retry.output).toBe(true);
    expect(await until(() => kept().length === 1)).toBe(true);
    expect(snapshots()).toHaveLength(1);
    expect(snapshots()).not.toContain(failed);
    expect(kept()).toEqual([".ocx-lkg-1.0.0"]);
  }, 120_000);

  test("a new version that serves keeps the backup until it proved healthy, then removes it", async () => {
    writePackage(live, "1.0.0", '"absent"');
    writePackage(staged, "2.0.0", '"absent"');
    const run = launch("update");
    expect(run.status, run.output).toBe(0);
    expect(versionOf(live)).toBe("2.0.0");
    expect((await health())?.version).toBe("2.0.0");
    expect(await until(() => journalPhase() === "committed"), run.output).toBe(true);
    expect(backups()).toEqual([]);
    expect(versionOf(join(scopeDir,".ocx-lkg-1.0.0"))).toBe("1.0.0");
    expect((await health())?.version).toBe("2.0.0");
  }, 120_000);
});


const stopThroughPrevious = join("/scope/.ocx-backup-1/opencodex", "bin", "ocx.mjs") + " stop";

/** The launcher's own rollback body for a managed service; only process, service and file effects are injected. */
async function rollBackManaged(over: Record<string, unknown> = {}) {
  const source = readFileSync(repoPath("bin/ocx.mjs"), "utf8");
  const from = source.indexOf("  function stopServiceForRollback("), to = source.indexOf("  let res;\n", from);
  expect(from).toBeGreaterThan(0); expect(to).toBeGreaterThan(from);
  const events: string[] = [], messages: string[] = [];
  const say = (line: string) => { messages.push(line); };
  const run = updateSourceFunction("deps", `with (deps) { return (async () => { ${source.slice(from, to)}
    await rollBackFailedNpmStart(); return { childOutcome, failedStart, npmBackup }; })(); }`);
  let restored = false;
  const state = await run({
    authorityLauncher: "fixture", failedStart: {}, npmBackup: "/scope/.ocx-backup-1/opencodex", latestStateSnapshot: null, latest: "2.0.0", current: "1.0.0", here: "/scope/opencodex/bin",
    childOutcome: { phase: "installed", activeRoot: "/scope/opencodex" }, postUpdateLauncher: "/scope/opencodex/bin/ocx.mjs", postUpdateLauncherUsable: true,
    homePolicy: createUpdateServiceHomePolicy(() => ({ kind: "same" }), say), serviceWasInstalled: true, bakePort: 10100, bakeHostname: "127.0.0.1",
    trayBeforeUpdate: { refreshAfterReplacement: false }, process: { platform: "linux", execPath: "node", env: {} }, console: { warn: say, error: say },
    initialOwnership: { ownership: null, subjectToken: "before" }, readOwnership: () => ({ ownership: null, ownershipUnknown: false, subjectToken: "after repair" }),
    ownershipIdentity: (value: { ownership: unknown }) => JSON.stringify(value.ownership), observeSupervision: () => false, planUpdateRuntimeHandling,
    resolve, join, existsSync: () => false, readdirSync: () => [], configDir: () => "/home", hasPendingTeardownIn: () => false, decidePostStopUpdate,
    mutationChildEnvironment: () => ({}), settleFailedStart: async () => "exited",
    reacquireUpdateLease: () => events.push("lease"), releaseUpdateLease: () => events.push("release"),
    spawnSync: (_node: string, args: string[]) => { events.push(args.slice(0, 2).join(" ")); return { status: 0 }; },
    probeProxyLiveness: () => "dead", probeProxyEndpoint: () => "dead", currentPackageRuntimeLiveness: () => restored ? "live" : "dead",
    activationJournal: { rollback: (mayReplacePackage: () => boolean) => {
      if (typeof over.journalRollback === "function") return over.journalRollback({ mayReplacePackage });
      if (!mayReplacePackage()) return { ok: false, phase: "authorize", error: "not authorized" };
      events.push("swap"); restored = true; return { ok: true, phase: "done" };
    }, allowStart: () => {
      events.push("allow-start");
      if (over.startRefused) throw new Error("the record could not be written");
    } },
    windowsTrayStopConfirmed, trayInstallState: () => ({ running: false }),
    repairCodexShimIfNeeded: () => events.push("shim"), refreshBackgroundServiceOrStartDirect: () => events.push("service"),
    startProxyDirectly: () => events.push("direct"), ...over,
  });
  return { state, events, output: messages.join("\n") };
}

test("a managed service is stopped through the previous version before the swap and repaired after it", async () => {
  const { state, events, output } = await rollBackManaged();
  expect(events).toEqual(["lease", stopThroughPrevious, "swap", "shim", "release", "service", "release"]);
  expect(state).toEqual({ childOutcome: { phase: "failed", rollbackPerformed: true }, failedStart: null, npmBackup: null });
  expect(output).toContain("v1.0.0 is running again");
});

test.each([
  ["its process still runs", { settleFailedStart: async () => "running" }, "still running"],
  ["the ownership lease is held", { reacquireUpdateLease: () => { throw new Error("busy"); } }, "holds the runtime ownership"],
  ["the service does not stop", { spawnSync: () => ({ status: 1 }) }, "could not be stopped"],
  ["the Windows tray keeps running", { trayBeforeUpdate: { refreshAfterReplacement: true, running: true, installArgs: [] },
    runTrayLifecycle: () => ({ status: 0 }), trayInstallState: () => ({ running: true }) }, "could not be stopped"],
  ["a tray that was started during the update keeps running", { trayBeforeUpdate: { refreshAfterReplacement: true, running: false, installArgs: [] },
    runTrayLifecycle: () => ({ status: 1 }), trayInstallState: () => ({ running: true }) }, "could not be stopped"],
  ["the stop leaves a runtime record", { existsSync: () => true }, "could not be stopped"],
  ["a proxy still answers after the stop", { probeProxyLiveness: () => "live" }, "could not be stopped"],
] as [string, Record<string, unknown>, string][])("the new version stays and the backup is named when %s", async (_name, over, reason) => {
  const { state, events, output } = await rollBackManaged(over);
  expect(events).not.toContain("swap");
  expect(state.childOutcome.phase).toBe("installed");
  expect(output).toContain(reason);
  expect(output).toContain("/scope/.ocx-backup-1/opencodex");
});

test("logins that cannot be protected keep the new version, which is started again", async () => {
  const { state, events, output } = await rollBackManaged({ journalRollback: () => ({ ok: false, phase: "credentials", error: "recovery_required: a login is being renewed" }) });
  expect(events).toEqual(["lease", stopThroughPrevious, "allow-start", "release", "service", "release"]);
  expect(state.childOutcome.phase).toBe("installed");
  expect(output).toContain("recovery_required");
  expect(output).toContain("/scope/.ocx-backup-1/opencodex");
});

test("a start that answers after the deadline is not rolled back, and a restore that fails to serve says so", async () => {
  const late = await rollBackManaged({ settleFailedStart: async () => "live" });
  expect(late.events).toEqual([]);
  expect(late.output).toContain("answered after the recovery deadline");
  const down = await rollBackManaged({ currentPackageRuntimeLiveness: () => "dead" });
  expect(down.events).toContain("swap");
  expect(down.output).toContain("installed but not running. Run 'ocx service restart'");
});

test.each([
  ["the service already serves", { currentPackageRuntimeLiveness: () => "live" }],
  ["another service holds the port", { probeProxyEndpoint: () => "foreign" }],
  ["the endpoint cannot be judged", { currentPackageRuntimeLiveness: () => "unknown" }],
  ["another owner took the runtime", { readOwnership: () => ({ ownership: { owner: "desktop" }, ownershipUnknown: false }) }],
  ["Desktop supervises the proxy", { observeSupervision: () => true }],
  ["the service home changed", { homePolicy: createUpdateServiceHomePolicy(() => ({ kind: "unknown" }), () => {}, false, { kind: "same" }) }],
] as [string, Record<string, unknown>][])("nothing is stopped when %s", async (_name, over) => {
  const { state, events, output } = await rollBackManaged(over);
  expect(events).toEqual(["lease", "release"]);
  expect(state.childOutcome.phase).toBe("installed");
  expect(output).toContain("/scope/.ocx-backup-1/opencodex");
});

test("a refusal after the service was stopped starts it again on the installed version", async () => {
  // The endpoint is dead when the rollback begins, and taken when the swap is authorized.
  const endpoints = ["dead", "foreign"], refusedTray: string[] = [];
  const taken = await rollBackManaged({ probeProxyEndpoint: () => endpoints.shift() ?? "foreign" });
  expect(taken.events).toEqual(["lease", stopThroughPrevious, "allow-start", "release", "service", "release"]);
  expect(taken.output).toContain("not authorized");
  const locked = await rollBackManaged({ journalRollback: () => ({ ok: false, phase: "swap", error: "locked" }) });
  // The rollback is ended in the journal first, because the version that starts may write user state.
  expect(locked.events.slice(locked.events.indexOf("allow-start"))).toEqual(["allow-start", "release", "service", "release"]);
  expect(locked.state.childOutcome.phase).toBe("installed");
  const unrecorded = await rollBackManaged({ startRefused: true, journalRollback: () => ({ ok: false, phase: "swap", error: "locked" }) });
  expect(unrecorded.events).not.toContain("service");
  expect(unrecorded.output).toContain("the record could not be written");
  const stateRefused = await rollBackManaged({ journalRollback: () => ({ ok: false, phase: "state-restore", error: "authority changed" }) });
  expect(stateRefused.events).not.toContain("service");
  expect(stateRefused.events).not.toContain("shim");
  expect(stateRefused.state.childOutcome).toEqual({ phase: "failed", rollbackPerformed: false, stateRestoreFailed: true });
  expect(stateRefused.output).toContain("could not be restored (authority changed)");
  expect(stateRefused.output).toContain("/scope/.ocx-backup-1/opencodex");
  // A home refusal is final for this attempt: only the tray this updater stopped may come back.
  const homes = ["same", "same", "same"] as const;
  let reads = 0;
  const refused = await rollBackManaged({
    homePolicy: createUpdateServiceHomePolicy(() => ({ kind: homes[reads++] ?? "unknown" }), () => {}, false, { kind: "same" }),
    trayBeforeUpdate: { refreshAfterReplacement: true, installArgs: ["tray", "install"] },
    runTrayLifecycle: (_launcher: string, action: string) => { refusedTray.push(action); },
  });
  expect(refused.events).not.toContain("swap");
  expect(refusedTray).toEqual(["stop", "start"]);
  // Without a live package there is nothing to start.
  const missing = await rollBackManaged({ journalRollback: () => ({ ok: false, phase: "double-fault", error: "both renames failed" }) });
  expect(missing.events).not.toContain("service");
  expect(missing.state.childOutcome).toEqual({ phase: "failed", rollbackPerformed: false });
});
