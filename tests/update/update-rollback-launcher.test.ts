/**
 * The published launcher's whole npm update, with a stub npm and a disposable home. The proxies are
 * real processes: only what npm would download and the host's service registration are replaced.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { createIsolatedTestEnvironment } from "../../scripts/test";
import { planUpdateRuntimeHandling } from "../../src/update/runtime-ownership.mjs";
import { createUpdateServiceHomePolicy } from "../../src/update/service-home-policy.mjs";
import { decidePostStopUpdate } from "../../src/update/stop-decision.mjs";
import { windowsTrayStopConfirmed } from "../../src/update/tray-update-plan.mjs";
import { repoPath } from "../helpers/repo-root";
import { copyUpdateRuntime } from "../helpers/update-runtime-tree";
import { updateSourceFunction } from "../helpers/update-source-body";

const PKG = "@bitkyc08/opencodex";

const freePort = () => new Promise<number>((resolve, reject) => {
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    server.close(() => typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port")));
  });
});

let isolated: ReturnType<typeof createIsolatedTestEnvironment>;
let scopeDir: string, live: string, staged: string, port: number, node: string;

/** A runnable package tree of this checkout under another version. */
function writePackage(dir: string, version: string, homeKind: string): void {
  mkdirSync(dir, { recursive: true });
  copyUpdateRuntime(dir);
  symlinkSync(repoPath("node_modules"), join(dir, "node_modules"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ ...JSON.parse(readFileSync(repoPath("package.json"), "utf8")), version }));
  const patch = (file: string, from: string, to: string) => {
    const path = join(dir, file), source = readFileSync(path, "utf8");
    if (source.split(from).length !== 2) throw new Error(`fixture seam changed: ${file}: ${from}`);
    writeFileSync(path, source.replace(from, () => to));
  };
  // This host's real service registration must not decide the outcome.
  patch("bin/ocx.mjs", "function readNodeUpdateHome(launcherPath, requireLegacy = false) {", `function readNodeUpdateHome(launcherPath, requireLegacy = false) {\n  return { kind: ${homeKind} };`);
  patch("bin/ocx.mjs", "const UPDATE_RECOVERY_READY_MS = 30_000;", "const UPDATE_RECOVERY_READY_MS = 12_000;");
  patch("src/update/backup-confirmation.ts", "CONFIRMATION_INTERVAL_MS = 5_000", "CONFIRMATION_INTERVAL_MS = 500");
}

const versionOf = (dir: string) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
const backups = () => readdirSync(scopeDir).filter(name => name.startsWith(".ocx-backup-"));
const health = async () => {
  try { return await (await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1000) })).json() as { version?: string }; }
  catch { return null; }
};
const until = async (condition: () => boolean | Promise<boolean>, ms = 30_000) => {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await Bun.sleep(100)) if (await condition()) return true;
  return false;
};
const launch = (...args: string[]) => {
  const run = spawnSync(node, [join(live, "bin", "ocx.mjs"), ...args], {
    cwd: isolated.root, encoding: "utf8", timeout: 100_000,
    env: { ...isolated.env, PATH: `${join(isolated.root, "fake-bin")}:${isolated.env.PATH ?? ""}`, OCX_NO_DESKTOP_HANDOFF: "1", OPENCODEX_BUN_PATH: process.execPath },
  });
  return { status: run.status, output: run.stdout + run.stderr };
};

describe.skipIf(process.platform === "win32")("with real proxies", () => {
  beforeEach(async () => {
    isolated = createIsolatedTestEnvironment();
    const { root } = isolated, home = isolated.env.OPENCODEX_HOME!;
    scopeDir = join(root, "lib", "node_modules", "@bitkyc08");
    live = join(scopeDir, "opencodex");
    staged = join(root, "registry");
    port = await freePort();
    node = spawnSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim();
    mkdirSync(home, { recursive: true });
    mkdirSync(join(root, "fake-bin"));
    mkdirSync(join(root, "cache"));
    writeFileSync(join(home, "config.json"), JSON.stringify({ port }));
    // A stopped proxy's record: the updater then owns bringing the runtime back.
    writeFileSync(join(home, "runtime-port.json"), JSON.stringify({ port, pid: 999_999_999 }));
    writeFileSync(join(root, "fake-bin", "npm"), `#!/bin/sh
case "$1" in
  view) if [ "$3" = "dist.integrity" ]; then echo 'sha512-YWJj'; else echo '2.0.0'; fi ;;
  config) echo '${join(root, "cache")}' ;;
  install) mkdir -p "$4/lib/node_modules/@bitkyc08" && cp -R '${staged}' "$4/lib/node_modules/${PKG}" ;;
  *) exit 1 ;;
esac
`);
    chmodSync(join(root, "fake-bin", "npm"), 0o755);
  });

  afterEach(async () => {
    launch("stop");
    await until(async () => await health() === null, 10_000);
    isolated.cleanup();
  });

  const snapshots = () => {
    const dir = join(isolated.env.OPENCODEX_HOME!, "backups");
    return existsSync(dir) ? readdirSync(dir).filter(name => name.startsWith("update-")) : [];
  };

  test("a new version that crashes on startup is replaced by the previous one, which serves again", async () => {
    writePackage(live, "1.0.0", '"absent"');
    writePackage(staged, "2.0.0", '"absent"');
    writeFileSync(join(staged, "src", "cli", "index.ts"), 'console.error("fixture startup crash"); process.exit(41);\n');
    const run = launch("update");
    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain("v2.0.0 did not start. v1.0.0 was restored.");
    expect(run.output).toContain(`v1.0.0 is running again on port ${port}.`);
    expect(versionOf(live)).toBe("1.0.0");
    expect(backups()).toEqual([]);
    expect((await health())?.version).toBe("1.0.0");
    // The update failed, so its snapshot outlives a later update that succeeds.
    const [failed] = snapshots();
    expect(snapshots()).toHaveLength(1);
    rmSync(staged, { recursive: true });
    writePackage(staged, "2.0.0", '"absent"');
    const retry = launch("update");
    expect(retry.status, retry.output).toBe(0);
    expect(snapshots()).toHaveLength(2);
    expect(snapshots()).toContain(failed);
  }, 120_000);

  test("a new version that serves keeps the backup until it proved healthy, then removes it", async () => {
    writePackage(live, "1.0.0", '"absent"');
    writePackage(staged, "2.0.0", '"absent"');
    const run = launch("update");
    expect(run.status, run.output).toBe(0);
    expect(versionOf(live)).toBe("2.0.0");
    expect((await health())?.version).toBe("2.0.0");
    expect(await until(() => backups().length === 0), run.output).toBe(true);
    expect((await health())?.version).toBe("2.0.0");
  }, 120_000);

  test("four updates of a stopped proxy leave only the snapshot of the last one", () => {
    // Without a runtime record there is nothing to stop, so nothing is started after the swap either.
    rmSync(join(isolated.env.OPENCODEX_HOME!, "runtime-port.json"));
    writePackage(live, "1.0.0", '"absent"');
    writePackage(staged, "2.0.0", '"absent"');
    const seen = new Set<string>();
    for (let round = 1; round <= 4; round++) {
      const run = launch("update");
      expect(run.status, run.output).toBe(0);
      expect(run.output).not.toContain("Stopping the running proxy");
      expect(versionOf(live)).toBe("2.0.0");
      expect(snapshots(), run.output).toHaveLength(1);
      seen.add(snapshots()[0]!);
      expect(seen.size).toBe(round);
      const manifest = join(live, "package.json");
      writeFileSync(manifest, readFileSync(manifest, "utf8").replace('"version":"2.0.0"', '"version":"1.0.0"'));
      expect(versionOf(live)).toBe("1.0.0");
    }
  }, 240_000);

  describe("commands other than start", () => {
    let container: string;
    beforeEach(() => {
      container = join(scopeDir, ".ocx-backup-2026-12-27T00-00-00-000Z");
      writePackage(live, "2.0.0", '"absent"');
      writePackage(join(container, "opencodex"), "1.0.0", '"absent"');
      writeFileSync(join(container, ".ocx-swap.json"), JSON.stringify({ schema: 1, installed: "2.0.0" }));
    });
    const backupVersion = () => versionOf(join(container, "opencodex"));
    // Without its dependencies the tree fails verification, as when Bun went missing.
    const breakLive = () => rmSync(join(live, "node_modules"));

    test("status never deletes the backup", () => {
      expect(launch("status", "--json").output).toContain('"proxy"');
      expect(versionOf(live)).toBe("2.0.0");
      expect(backupVersion()).toBe("1.0.0");
    }, 60_000);

    test("a third version installed by hand cancels the swap and is left alone", () => {
      writeFileSync(join(live, "package.json"), readFileSync(join(live, "package.json"), "utf8").replace('"2.0.0"', '"2.0.1"'));
      breakLive();
      launch("status");
      expect(versionOf(live)).toBe("2.0.1");
      expect(readFileSync(join(container, ".ocx-swap-closed"), "utf8")).toBe("cancelled");
      expect(backupVersion()).toBe("1.0.0");
    }, 60_000);

    test("missing dependencies bring the previous version back only while the swap is open", () => {
      breakLive();
      writeFileSync(join(container, ".ocx-swap-closed"), "committed");
      launch("status");
      expect(versionOf(live)).toBe("2.0.0");
      rmSync(join(container, ".ocx-swap-closed"));
      expect(launch("status").output).toContain("restored the backup");
      expect(versionOf(live)).toBe("1.0.0");
    }, 60_000);
  });

  test("a staged version that cannot run its service check never replaces the live one", async () => {
    writePackage(live, "1.0.0", 'launcherPath.includes(".ocx-staging-") ? "unknown" : "absent"');
    writePackage(staged, "2.0.0", '"absent"');
    const run = launch("update");
    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain("the staged version could not run its own service check");
    expect(versionOf(live)).toBe("1.0.0");
    expect(existsSync(join(live, "bin", "ocx.mjs"))).toBe(true);
    expect(readdirSync(scopeDir)).toEqual(["opencodex"]);
    expect((await health())?.version).toBe("1.0.0");
  }, 120_000);
});

const stopThroughPrevious = join("/scope/.ocx-backup-1/opencodex", "bin", "ocx.mjs") + " stop";

/** The launcher's own rollback body for a managed service; only process, service and file effects are injected. */
async function rollBackManaged(over: Record<string, unknown> = {}) {
  const source = readFileSync(repoPath("bin/ocx.mjs"), "utf8");
  const from = source.indexOf("  function stopServiceForRollback("), to = source.indexOf("  let updateLease = acquireOwnershipMutationLease(", from);
  expect(from).toBeGreaterThan(0); expect(to).toBeGreaterThan(from);
  const events: string[] = [], messages: string[] = [];
  const say = (line: string) => { messages.push(line); };
  const run = updateSourceFunction("deps", `with (deps) { return (async () => { ${source.slice(from, to)}
    await rollBackFailedNpmStart(); return { childOutcome, failedStart, npmBackup }; })(); }`);
  let restored = false;
  const state = await run({
    failedStart: {}, npmBackup: "/scope/.ocx-backup-1/opencodex", latestStateSnapshot: null, latest: "2.0.0", current: "1.0.0", here: "/scope/opencodex/bin",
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
    rollbackUnhealthyUpdate: ({ mayReplacePackage }: { mayReplacePackage: () => boolean }) => {
      if (!mayReplacePackage()) return { ok: false, phase: "authorize", error: "not authorized" };
      events.push("swap"); restored = true; return { ok: true, phase: "done" };
    },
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
  expect(taken.events).toEqual(["lease", stopThroughPrevious, "release", "service", "release"]);
  expect(taken.output).toContain("not authorized");
  const locked = await rollBackManaged({ rollbackUnhealthyUpdate: () => ({ ok: false, phase: "swap", error: "locked" }) });
  expect(locked.events).toContain("service");
  expect(locked.state.childOutcome.phase).toBe("installed");
  const stateRefused = await rollBackManaged({ rollbackUnhealthyUpdate: () => ({ ok: false, phase: "state-restore", rejected: "/scope/rejected", stateRestore: { ok: false, error: "authority changed" } }) });
  expect(stateRefused.events).not.toContain("service");
  expect(stateRefused.output).toContain("state restore failed");
  expect(stateRefused.output).toContain("/scope/rejected");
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
  const missing = await rollBackManaged({ rollbackUnhealthyUpdate: () => ({ ok: false, phase: "double-fault", error: "both renames failed" }) });
  expect(missing.events).not.toContain("service");
  expect(missing.state.childOutcome).toEqual({ phase: "failed", rollbackPerformed: false });
});
