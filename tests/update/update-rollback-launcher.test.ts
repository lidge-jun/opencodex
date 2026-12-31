/**
 * The published launcher's whole npm update, with a stub npm and a disposable home. The proxies are
 * real processes: only what npm would download and the host's service registration are replaced.
 * Pre-stop prepare, stop-abort, and re-prepare cases live in update-rollback-launcher-prepare.test.ts.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { planUpdateRuntimeHandling } from "../../src/update/runtime-ownership.mjs";
import { createUpdateServiceHomePolicy } from "../../src/update/service-home-policy.mjs";
import { decidePostStopUpdate } from "../../src/update/stop-decision.mjs";
import { windowsTrayStopConfirmed } from "../../src/update/tray-update-plan.mjs";
import { repoPath } from "../helpers/repo-root";
import { CRASH, until, useRollbackLauncherProxy, versionOf, writePackage } from "../helpers/update-rollback-launcher";
import { updateSourceFunction } from "../helpers/update-source-body";
import { runLauncherUpdateStartup } from "../../src/update/launcher-update-flow.mjs";

describe.skipIf(process.platform === "win32")("with real proxies", () => {
  const ctx = useRollbackLauncherProxy();

  test("a new version that crashes on startup is replaced by the previous one, which serves again", async () => {
    writePackage(ctx.live, "1.0.0", '"absent"');
    writePackage(ctx.staged, "2.0.0", '"absent"');
    writeFileSync(join(ctx.staged, "src", "cli", "index.ts"), CRASH + 'console.error("fixture startup crash"); process.exit(41);\n');
    const run = ctx.launch("update");
    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain("v2.0.0 did not start. v1.0.0 was restored.");
    expect(run.output).toContain(`v1.0.0 is running again on port ${ctx.port}.`);
    expect(versionOf(ctx.live)).toBe("1.0.0");
    expect(ctx.backups()).toEqual([]);
    expect((await ctx.health())?.version).toBe("1.0.0");
    // The latest rollback stays available until the next verified commit.
    const [failed] = ctx.snapshots();
    expect(ctx.snapshots()).toHaveLength(1);
    rmSync(ctx.staged, { recursive: true });
    writePackage(ctx.staged, "2.0.0", '"absent"');
    const retry = ctx.launch("update");
    expect(retry.status, retry.output).toBe(0);
    // The updater's own check is not enough. The new proxy commits, and only then the rejected attempt goes.
    expect(await until(() => ctx.journalPhase() === "committed"), retry.output).toBe(true);
    expect(await until(() => ctx.kept().length === 1)).toBe(true);
    expect(ctx.snapshots()).toHaveLength(1);
    expect(ctx.snapshots()).not.toContain(failed);
    expect(ctx.kept()).toEqual([".ocx-lkg-1.0.0"]);
  }, 120_000);

  test("a new version that serves keeps the backup until it proved healthy, then removes it", async () => {
    writePackage(ctx.live, "1.0.0", '"absent"');
    writePackage(ctx.staged, "2.0.0", '"absent"');
    const run = ctx.launch("update");
    expect(run.status, run.output).toBe(0);
    expect(versionOf(ctx.live)).toBe("2.0.0");
    expect((await ctx.health())?.version).toBe("2.0.0");
    expect(await until(() => ctx.journalPhase() === "committed"), run.output).toBe(true);
    expect(ctx.backups()).toEqual([]);
    expect(versionOf(join(ctx.scopeDir, ".ocx-lkg-1.0.0"))).toBe("1.0.0");
    expect((await ctx.health())?.version).toBe("2.0.0");
  }, 120_000);

  test("four updates of a stopped proxy leave only the snapshot of the last one", () => {
    // Without a runtime record there is nothing to stop, so nothing is started after the swap either.
    rmSync(join(ctx.isolated.env.OPENCODEX_HOME!, "runtime-port.json"));
    writePackage(ctx.live, "1.0.0", '"absent"');
    writePackage(ctx.staged, "2.0.0", '"absent"');
    const seen = new Set<string>();
    for (let round = 1; round <= 4; round++) {
      const run = ctx.launch("update");
      expect(run.status, run.output).toBe(0);
      expect(run.output).not.toContain("Stopping the running proxy");
      expect(versionOf(ctx.live)).toBe("2.0.0");
      expect(ctx.snapshots(), run.output).toHaveLength(1);
      seen.add(ctx.snapshots()[0]!);
      expect(seen.size).toBe(round);
      const manifest = join(ctx.live, "package.json");
      writeFileSync(manifest, readFileSync(manifest, "utf8").replace('"version":"2.0.0"', '"version":"1.0.0"'));
      expect(versionOf(ctx.live)).toBe("1.0.0");
    }
  }, 240_000);

  test("a rollback whose state cannot be restored keeps the new package and starts nothing", async () => {
    writePackage(ctx.live, "1.0.0", '"absent"');
    writePackage(ctx.staged, "2.0.0", '"absent"');
    const config = join(ctx.isolated.env.OPENCODEX_HOME!, "config.json");
    writeFileSync(join(ctx.staged, "src", "cli", "index.ts"), 'import { writeFileSync } from "node:fs"; ' + CRASH + 'writeFileSync(' + JSON.stringify(config) + ', "damaged"); process.exit(41);\n');
    const run = ctx.launch("update");
    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain("could not be restored");
    expect(run.output).toContain("They are saved in this folder: " + realpathSync.native(join(ctx.isolated.env.OPENCODEX_HOME!, "backups", ctx.snapshots()[0]!)));
    expect(run.output.slice(run.output.indexOf("v2.0.0 did not start"))).not.toContain("ocx start");
    expect(versionOf(ctx.live)).toBe("2.0.0");
    expect(versionOf(join(ctx.scopeDir, ".ocx-lkg-1.0.0"))).toBe("1.0.0");
    expect(readFileSync(config, "utf8")).toBe("damaged");
    expect(await ctx.health()).toBeNull();
    const refused = ctx.launch("start", "--port", String(ctx.port));
    expect(refused.status, refused.output).toBe(10);
    expect(refused.output).toContain("They are saved in this folder: ");
    expect(refused.output).not.toContain("Run 'ocx stop' and start again");
    writeFileSync(config, JSON.stringify({ port: ctx.port }));
  }, 120_000);

  test("the launcher starts nothing while a state restore is unfinished", async () => {
    writePackage(ctx.live, "2.0.0", '"absent"');
    const attempt = join(ctx.isolated.env.OPENCODEX_HOME!, "backups", "update-attempt-0001");
    mkdirSync(attempt, { recursive: true });
    writeFileSync(join(attempt, "update-snapshot-fence.json"), JSON.stringify({ schema: 1, attemptId: "attempt-0001", state: "in-progress" }));
    for (const args of [["start", "--port", String(ctx.port)], ["restart"], ["service", "start"]]) {
      const run = ctx.launch(...args);
      expect(run.status, run.output).toBe(10);
      expect(run.output).toContain("Nothing was started");
      expect(run.output).toContain(realpathSync.native(attempt));
    }
    expect(await ctx.health()).toBeNull();
    expect(ctx.launch("status", "--json").output).toContain('"proxy"');
    // systemd and launchd may run this launcher, and they repeat a failed start within seconds.
    const service = spawnSync(ctx.node, [join(ctx.live, "bin", "ocx.mjs"), "start", "--port", String(ctx.port)], { cwd: ctx.isolated.root, encoding: "utf8", timeout: 40_000,
      env: { ...ctx.isolated.env, PATH: join(ctx.isolated.root, "fake-bin") + ":" + (ctx.isolated.env.PATH ?? ""), OCX_SERVICE: "1", OCX_NO_DESKTOP_HANDOFF: "1", OPENCODEX_BUN_PATH: process.execPath } });
    expect(service.status, service.stdout + service.stderr).toBe(10);
    expect(service.stderr).toContain("waiting 5s before exiting");
  }, 60_000);

  test("a home that only a project .env names is checked as well", async () => {
    writePackage(ctx.live, "2.0.0", '"absent"');
    const project = join(ctx.isolated.root, "project"), home = join(ctx.isolated.root, "fenced-home"), attempt = join(home, "backups", "update-attempt-0001");
    mkdirSync(project);
    mkdirSync(attempt, { recursive: true });
    writeFileSync(join(home, "config.json"), JSON.stringify({ port: ctx.port }));
    writeFileSync(join(attempt, "update-snapshot-fence.json"), JSON.stringify({ schema: 1, attemptId: "attempt-0001", state: "in-progress" }));
    writeFileSync(join(project, ".env"), "OPENCODEX_HOME=" + home + "\n");
    const { OPENCODEX_HOME: _unset, ...env } = ctx.isolated.env;
    const run = spawnSync(ctx.node, [join(ctx.live, "bin", "ocx.mjs"), "start", "--port", String(ctx.port)], { cwd: project, encoding: "utf8", timeout: 40_000,
      env: { ...env, PATH: `${join(ctx.isolated.root, "fake-bin")}:${env.PATH ?? ""}`, OCX_NO_DESKTOP_HANDOFF: "1", OPENCODEX_BUN_PATH: process.execPath } });
    expect(run.stderr).toContain(realpathSync.native(attempt));
    expect(run.status, run.stdout + run.stderr).toBe(1);
    expect(await ctx.health()).toBeNull();
  }, 60_000);

  test.each(["before the update began", "while the update looked up the new version"])("an update changes nothing and leaves the proxy running if a state restore was cut off %s", async when => {
    writePackage(ctx.live, "1.0.0", '"absent"');
    writePackage(ctx.staged, "2.0.0", '"absent"');
    expect(ctx.launch("ensure").output).toContain(String(ctx.port));
    expect(await until(async () => (await ctx.health())?.version === "1.0.0")).toBe(true);
    const attempt = join(ctx.isolated.env.OPENCODEX_HOME!, "backups", "update-attempt-0001");
    mkdirSync(attempt, { recursive: true });
    const fence = join(attempt, "update-snapshot-fence.json"), failed = JSON.stringify({ schema: 1, attemptId: "attempt-0001", state: "failed" });
    if (when.startsWith("before")) writeFileSync(fence, failed);
    else {
      const npm = join(ctx.isolated.root, "fake-bin", "npm");
      writeFileSync(npm, readFileSync(npm, "utf8").replace("view) ", () => "view) echo '" + failed + "' > '" + fence + "'; "));
    }
    const run = ctx.launch("update");
    expect(run.status, run.output).toBe(when.startsWith("before") ? 10 : 1);
    expect(run.output).toContain("Nothing was started or updated");
    expect(versionOf(ctx.live)).toBe("1.0.0");
    expect(ctx.snapshots()).toEqual(["update-attempt-0001"]);
    expect((await ctx.health())?.version).toBe("1.0.0");
  }, 120_000);

  describe("commands other than start", () => {
    let container: string;
    beforeEach(() => {
      // An updater unpacks the new package before it makes this folder.
      container = join(ctx.scopeDir, ".ocx-backup-" + new Date(Date.now() + 60_000).toISOString().replace(/[:.]/g, "-"));
      writePackage(ctx.live, "2.0.0", '"absent"');
      writePackage(join(container, "opencodex"), "1.0.0", '"absent"');
      writeFileSync(join(container, ".ocx-swap.json"), JSON.stringify({ schema: 1, installed: "2.0.0" }));
    });
    const backupVersion = () => versionOf(join(container, "opencodex"));
    // Without its dependencies the tree fails verification, as when Bun went missing.
    const breakLive = () => rmSync(join(ctx.live, "node_modules"), { recursive: true });

    // The installed launcher decides this for a start. Starting a real proxy or service is not needed for it.
    const recover = () => runLauncherUpdateStartup({ home: ctx.isolated.env.OPENCODEX_HOME!, packageDir: ctx.live, argv: [ctx.node, "ocx", "start"], warn() {} });

    test("status never deletes the backup", () => {
      expect(ctx.launch("status", "--json").output).toContain('"proxy"');
      expect(versionOf(ctx.live)).toBe("2.0.0");
      expect(backupVersion()).toBe("1.0.0");
    }, 60_000);

    test("a third version installed by hand cancels the swap and is left alone", () => {
      writeFileSync(join(ctx.live, "package.json"), readFileSync(join(ctx.live, "package.json"), "utf8").replace('"2.0.0"', '"2.0.1"'));
      breakLive();
      expect(recover().action).toBe("retained");
      expect(versionOf(ctx.live)).toBe("2.0.1");
      expect(readFileSync(join(container, ".ocx-swap-closed"), "utf8")).toBe("cancelled");
      expect(backupVersion()).toBe("1.0.0");
    }, 60_000);

    test("missing dependencies do not bring the previous version back while a state restore is unfinished", () => {
      const attempt = join(ctx.isolated.env.OPENCODEX_HOME!, "backups", "update-attempt-0001");
      mkdirSync(attempt, { recursive: true });
      writeFileSync(join(attempt, "update-snapshot-fence.json"), JSON.stringify({ schema: 1, attemptId: "attempt-0001", state: "failed" }));
      breakLive();
      expect(recover()).toEqual({ action: "fenced", reason: "state-restore-unreadable" });
      expect(versionOf(ctx.live)).toBe("2.0.0");
      expect(backupVersion()).toBe("1.0.0");
      rmSync(attempt, { recursive: true });
      expect(recover().action).toBe("restored");
      expect(versionOf(ctx.live)).toBe("1.0.0");
    }, 60_000);

    test("missing dependencies bring the previous version back only while the swap is open", () => {
      breakLive();
      writeFileSync(join(container, ".ocx-swap-closed"), "committed");
      expect(recover().action).toBe("retained");
      expect(versionOf(ctx.live)).toBe("2.0.0");
      rmSync(join(container, ".ocx-swap-closed"));
      ctx.launch("status");
      expect(versionOf(ctx.live)).toBe("2.0.0");
      expect(recover().action).toBe("restored");
      expect(versionOf(ctx.live)).toBe("1.0.0");
    }, 60_000);
  });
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
