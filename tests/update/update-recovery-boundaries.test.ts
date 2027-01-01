import { openLauncherActivation } from "../../src/update/launcher-update-flow.mjs";
import { openManagedActivation } from "../../src/update/managed-activation.mjs";
import { noSwap } from "../helpers/journaled-npm-update";
import { launcherServiceFunction, launcherServiceSource } from "../helpers/launcher-service-source";
import { launcherServiceBody } from "../helpers/update-guarded-io.mjs";
import { updateSourceFunction } from "../helpers/update-source-body";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { repoPath } from "../helpers/repo-root";
import { createTempHome } from "../helpers/temp-home";
import { createUpdateServiceHomePolicy, parseUpdateWorkerHome, UPDATE_PACKAGE_ONLY_EXIT_CODE, type UpdateServiceHomeAuthority } from "../../src/update/service-home-policy.mjs";
import { inspectPackageRuntimeLiveness, planUpdateRuntimeHandling, planStoppedRuntimeRecovery } from "../../src/update/runtime-ownership.mjs";
import { decidePostStopUpdate, readStopSettlement, canRecoverServiceAfterStop, stopFailedWithProxyDown, stoppedProxyGuidance } from "../../src/update/stop-decision.mjs";
import { dashboardStopMarker } from "../../src/update/update-failure-guidance.mjs";
import { npmUpdateFailureGuidance } from "../../src/update/update-failure-guidance.mjs";
import { mayLowerVersion } from "../../src/update/plain-downgrade-guard.mjs";
import { prepareWorkerUpdateHome } from "../../src/update/job-update-home";
import { createSupervisionLatch } from "../../src/service/desktop-supervision.mjs";
import { handoffWindowsTrayForUpdate, planWindowsTrayUpdate } from "../../src/update/tray-update-plan.mjs";
import { transactionalNpmUpdateAsync, launcherUsableAfterNpmUpdate } from "../../src/update/transactional-install.mjs";
import { STATE_STORE_FORMATS } from "../../src/state/formats";
import { writeStateManifest } from "../../src/state/manifest";
import { createLegacyUpdateSession } from "../../src/update/orchestrated-session.mjs";
import { createStateSnapshot } from "../../src/update/state-snapshot.mjs";

const node = readFileSync(repoPath("bin/ocx.mjs"), "utf8");
const bun = readFileSync(repoPath("src/update/index.ts"), "utf8");
const worker = readFileSync(repoPath("src/update/job.ts"), "utf8");
function section(source: string, start: string, end: string) {
  const from = source.indexOf(start), to = source.indexOf(end, from);
  expect(from).toBeGreaterThan(0); expect(to).toBeGreaterThan(from);
  return source.slice(from, to);
}
function execute(code: string, deps: object) {
  code = code.replaceAll('await import("../service")', "await moduleIo.service()")
    .replaceAll('await import("./guarded-port-reclaim")', "await moduleIo.reclaim()");
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(`async function run() { ${code} }`);
  return updateSourceFunction("deps", `with (deps) { ${js}; return run(); }`)(deps);
}
function tree(path: string, version: string) {
  mkdirSync(join(path, "bin"), { recursive: true });
  mkdirSync(join(path, "node_modules", "zod"), { recursive: true });
  writeFileSync(join(path, "package.json"), JSON.stringify({ version, dependencies: { zod: "1" } }));
  writeFileSync(join(path, "bin", "ocx.mjs"), "// fixture\n".repeat(200));
  writeFileSync(join(path, "node_modules", "zod", "package.json"), "{}");
}

// Entire launcher + real transaction. Only registry, installer, home and process I/O change.
for (const platform of ["win32", "linux"] as const) {
  for (const changed of ["stable", "home", "owner", "supervision", "liveness", "liveness-home", "package-only-stable", "package-only-changed", "state-format", "resumed", "resumed-owner", "resumed-dead", "resumed-then-stopped", "resumed-tray-started", "resumed-tray-closed", "idle-tray", "idle-tray-owner", "idle-tray-stuck", "idle-tray-down", "resumed-stuck"] as const) {
    // Only Windows has a tray that can fail to start.
    if (changed === "idle-tray-down" && platform !== "win32") continue;
    test(`production ${platform} npm swap rechecks ${changed} after installer completion`, async () => {
      const temp = createTempHome("ocx-swap-authority-");
      try {
        const live = temp.path("scope", "opencodex"); tree(live, "1.0.0");
        // A newer build raised the config format of this home. The staged fixture ships no contract.
        if (changed === "state-format") writeStateManifest({ version: "3.0.0", configDir: temp.root,
          stores: STATE_STORE_FORMATS.map(store => store.id === "config" ? { ...store, format: 3, minReader: 3 } : store) });
        const packageOnly = changed.startsWith("package-only");
        const success = changed === "stable" || changed === "package-only-stable" || ["resumed", "resumed-then-stopped", "resumed-tray-started", "resumed-tray-closed", "idle-tray"].includes(changed);
        // The update brought the old version back once, and the service repair behind that rewrote its record.
        const resumes = changed.startsWith("resumed");
        let resumed = false, serving = false;
        let installed = false, home: UpdateServiceHomeAuthority = { kind: packageOnly ? "unknown" : "absent" };
        const exits: number[] = [], logs: string[] = [];
        const launcher = repoPath("bin/ocx.mjs");
        // A running proxy that the update stops, starts again, and that the user then stops.
        const pidFile = temp.path("ocx.pid");
        if (changed === "resumed-then-stopped" || changed === "resumed-stuck") writeFileSync(pidFile, "1");
        // The disk refuses to close the attempt: its record cannot be written, or its lock cannot be removed. Or the tray stays down.
        const stuck = changed.endsWith("-stuck") || changed === "idle-tray-down";
        const blocker = changed === "resumed-stuck" ? "fixture disk full" : changed === "idle-tray-stuck" ? "fixture lock error" : "the Windows tray did not start again; run 'ocx tray start'";
        let full = false;
        const openActivation: typeof openLauncherActivation = options => {
          const open = openLauncherActivation(changed !== "resumed-stuck" ? options : { ...options,
            io: { renameSync(from: string, to: string) { if (full) throw new Error("fixture disk full"); renameSync(from, to); } } });
          return changed === "idle-tray-stuck" ? Object.create(open, { release: { value() { open.release(); throw new Error("fixture lock error"); } } }) as typeof open : open;
        };
        let stops = 0;
        // The user starts or closes the Windows tray while the update downloads once more.
        const idle = changed.startsWith("idle-tray");
        const tray = { installed: idle || changed.startsWith("resumed-tray"), running: idle || changed === "resumed-tray-closed" }, trayTrace: string[] = [];
        const command = { bin: "fixture-bun", args: ["add", "-g", "@bitkyc08/opencodex@2.0.0"], display: "fixture" };
        if (packageOnly) {
          // The Bun worker's real caller delegates restricted installs to the guarded launcher.
          expect(prepareWorkerUpdateHome(command, "bun", launcher, "fixture-node", "latest", () => {}, () => home, () => true)).not.toBeNull();
          expect(command.args).toContain("--update-package-only");
          expect(command.args).toContain("--update-worker-home");
        }
        const body = launcherServiceBody(launcherServiceSource) + section(node, "async function runPackageManagerSelfUpdate(manager, child) {", "function bunBinDir(")
          .replaceAll("import.meta.url", JSON.stringify(new URL("../../bin/ocx.mjs", import.meta.url).href))
          .replace("let acceptOwnRestart = _startedPid => {};", "let acceptOwnRestart = () => { rebound(); };");
        expect(body).toContain("rebound();");
        let rebinds = 0, leases = 0;
        const stage = (args: string[]) => {
          tree(join(args[args.indexOf("--prefix") + 1]!, "node_modules", "@bitkyc08", "opencodex"), "2.0.0");
          installed = true;
          if (changed === "home") home = { kind: "unknown" };
          if (changed === "package-only-changed") home = { kind: "same" };
          return { status: 0, processTreeExited: true };
        };
        // A real exit ends the process, and nothing of the launcher runs after it.
        const ended = Promise.withResolvers<void>();
        await Promise.race([ended.promise, execute(body + 'return runPackageManagerSelfUpdate("npm");', {
          process: { argv: packageOnly ? [process.execPath, ...command.args] : [process.execPath, launcher, "update"], env: {}, execPath: process.execPath, platform, once: () => {},
            exit: (code: number) => { exits.push(code); throw code; } },
          createLegacyUpdateSession, openLauncherActivation: openActivation, rebound: () => { rebinds++; },
          console: { log: (line: string) => logs.push(line), warn: (line: string) => logs.push(line), error: (line: string) => logs.push(line) },
          PKG: "@bitkyc08/opencodex", here: join(live, "bin"), dirname, join, resolve, fileURLToPath,
          currentPackageVersion: () => "1.0.0", updateTag: () => "latest",
          mayLowerVersion,
          npmInvocation: (args: string[]) => ({ file: "fixture-npm", args }),
          ownershipMutationLeaseChildEnvironment: (env: object) => env, historyRestoreIncomplete: () => false, dashboardStopToken: undefined,
          decidePostStopUpdate, readStopSettlement, canRecoverServiceAfterStop, stopFailedWithProxyDown, stoppedProxyGuidance, dashboardStopMarker,
          spawnSync: (_bin: string, args: string[]) => args[1] === "tray" ? (trayTrace.push(args.slice(1).join(" ")), { status: 0 }) : args[1] === "stop" ? (stops++, rmSync(pidFile), { status: 0, stdout: "" }) : args[0] === "view" ? { status: 0, stdout: "2.0.0\n" } : stage(args),
          checkRegistryPackageIntegrity: () => ({ ok: true, integrity: "sha512-fixture" }),
          resolveNpmCachePath: () => ({ ok: true, path: temp.root }), runNpmCachePreflight: () => ({ ok: true }),
          probeInstallDirectoryWritable: (dir: string) => ({ ok: true, dir }),
          detectWindowsPathShadowing: () => ({ shadowed: false, first: null, others: [], currentIsShadowed: false, warning: null }),
          unprivilegedOwnershipMutationEnvironment: (env: object) => env,
          serviceStateFilesFor: () => [], configDir: () => temp.root, homedir: () => temp.root,
          createUpdateServiceHomePolicy, parseUpdateWorkerHome, UPDATE_PACKAGE_ONLY_EXIT_CODE,
          readNodeUpdateHome: () => home, supportsUpdateHomeProbe: () => true, existsSync, readFileSync, readdirSync,
          probeProxyEndpoint: () => serving ? "live" : "dead",
          selectAuthoritativeServiceState: () => resumed && changed === "resumed" ? { kind: "none", revision: 1 } : (installed && changed === "owner") || (resumed && ["resumed-owner", "idle-tray-owner"].includes(changed))
            ? { kind: "state", revision: 1, state: { ownership: { owner: "desktop", installId: "other" } } }
            : { kind: "none", revision: 0 },
          inspectInstallStateBytes: () => ({ kind: "absent" }),
          createSupervisionLatch: () => ({ observe: (value: boolean) => value }),
          inspectDesktopSupervision: () => installed && changed === "supervision",
          planUpdateRuntimeHandling, planStoppedRuntimeRecovery, inspectPackageRuntimeLiveness, handoffWindowsTrayForUpdate, planWindowsTrayUpdate,
          trayInstallState: () => ({ ...tray }),
          runTrayLifecycle: (_launcher: string, action: string) => { trayTrace.push(action); tray.running = action === "start" && changed !== "idle-tray-down"; return { status: tray.running === (action === "start") ? 0 : 1 }; },
          probeProxyLiveness: () => {
            if (installed && changed === "liveness-home") home = { kind: "unknown" };
            return serving || (installed && changed === "liveness") ? "live" : "dead";
          }, hasPendingTeardownIn: () => false,
          acquireOwnershipMutationLease: () => { leases++; return { token: "fixture", release() { leases--; } }; },
          spawn: (_bin: string, args: string[]) => {
            serving = true;
            writeFileSync(temp.path("runtime-port.json"), JSON.stringify({ pid: 4242, port: Number(args[args.indexOf("--port") + 1]) }));
            return { pid: 4242, on() {}, once() {}, unref() {} };
          },
          transactionalNpmUpdateAsync,
          // The preparation has tests of its own. Here the package arrives after the stop, and with it the change.
          npmPrepareEnvironment: (env: object) => env, releaseOpenStages() {}, prepareNpmUpdate: async () => ({ ok: true, prepared: {} }),
          transactionAdapter: () => ({ runNpm: stage, mayReplacePackage: () => true, deps: {} }),
          activatePreparedNpmUpdate: async ({ stopRuntime, resumeRuntime, standDown, swap }: { standDown: () => { blocked?: string }; stopRuntime: (call: object) => Promise<object>; resumeRuntime: (cause: object) => { ok: boolean; blocked?: string }; swap: (handoff: object) => Promise<{ ok: boolean }> }) => {
            await stopRuntime({ stops: 0, version: "2.0.0", live: { version: "1.0.0" } });
            if (idle) {
              // The Windows tray ran without a proxy. During the next download it runs, and nothing is held.
              const settled = standDown();
              expect(tray.running).toBe(changed !== "idle-tray-down");
              expect(leases).toBe(0);
              expect(JSON.parse(readFileSync(temp.path("update", "journal.json"), "utf8")).phase).toBe("cancelled");
              if (stuck) {
                expect(settled.blocked).toBe(blocker);
                return { ok: false, runtime: "not-running", phase: "stale", reason: "attempt-not-closed", error: "fixture" };
              }
              resumed = true;
              try { await stopRuntime({ stops: 1, version: "2.0.0", live: { version: "1.0.0" } }); }
              catch (error) { expect(error).toBe(1); ended.resolve(); return new Promise<never>(() => {}); }
            }
            if (resumes) {
              resumed = true;
              serving = changed !== "resumed-dead" && !stuck;
              full = changed === "resumed-stuck";
              const answer = resumeRuntime({});
              full = false;
              // The old version must not serve beside an attempt that is still open.
              if (!stuck) expect(JSON.parse(readFileSync(temp.path("update", "journal.json"), "utf8")).phase).toBe("cancelled");
              if (stuck) {
                // The real recovery started the old version, although the step before it had failed.
                expect(serving).toBe(true);
                expect(leases).toBe(0);
                expect(answer).toEqual({ ok: true, blocked: blocker });
                return { ok: false, runtime: "resumed", phase: "stale", reason: "attempt-not-closed", error: "fixture" };
              }
              if (!answer.ok) return { ok: false, runtime: "stopped", phase: "resume", reason: "resume-failed", error: "fixture resume refused" };
              serving = false;
              if (tray.installed) { trayTrace.push("user"); tray.running = changed === "resumed-tray-started"; }
              await stopRuntime({ stops: 1, version: "2.0.0", live: { version: "1.0.0" } });
            }
            const result = await swap({});
            return { ok: result.ok, runtime: "stopped", phase: "swap", swap: result };
          },
          runNpmInstall: async (invocation: { args: string[] }) => { await Promise.resolve(); return stage(invocation.args); },
          runPosixInstallerSync: ({ args }: { args: string[] }) => ({ ...stage(args), groupExited: true, groupKilled: false }),
          launcherUsableAfterNpmUpdate, npmUpdateFailureGuidance, createStateSnapshot, repairCodexShimIfNeeded() {}, launcherStartHint: () => "fixture start",
        }).catch((error: unknown) => { if (typeof error !== "number") throw error; })]);
        expect(installed).toBe(!stuck && !["resumed-owner", "resumed-dead", "idle-tray-owner"].includes(changed));
        expect(exits).toEqual([success ? packageOnly ? UPDATE_PACKAGE_ONLY_EXIT_CODE : 0 : 1]);
        expect(JSON.parse(readFileSync(join(live, "package.json"), "utf8")).version).toBe(success ? "2.0.0" : "1.0.0");
        expect(readdirSync(dirname(live)).filter(name => name.startsWith(".ocx-staging-"))).toEqual([]);
        if (!success) expect(readdirSync(dirname(live)).filter(name => name.startsWith(".ocx-backup-"))).toEqual([]);
        expect(stops).toBe(changed === "resumed-then-stopped" || changed === "resumed-stuck" ? 1 : 0);
        // In all others somebody else had the proxy running again first, so an orchestrated plan may not move to it.
        expect(rebinds).toBe(changed === "resumed-stuck" ? 1 : 0);
        if (idle) {
          expect(trayTrace).toEqual(platform !== "win32" ? [] : changed === "idle-tray" ? ["stop", "start", "stop", "tray install"] : changed === "idle-tray-down" ? ["stop", "start", "start"] : ["stop", "start"]);
          expect(leases).toBe(0);
        } else if (tray.installed) expect(trayTrace).toEqual(platform !== "win32" ? ["user"]
          : changed === "resumed-tray-started" ? ["user", "stop", "tray install"] : ["stop", "start", "user", "tray install --no-start"]);
        if (changed === "resumed-then-stopped") {
          expect(logs.join("\n")).not.toContain("Attempting to restart the proxy");
          expect(logs.join("\n")).toContain("Restart the proxy:  fixture start");
        }
        if (changed === "state-format") {
          expect(logs.join("\n")).toContain("aborted before touching the live install (compatibility): version 2.0.0 cannot read the data in this OpenCodex home: config is format 3 here");
          expect(logs.join("\n")).not.toContain("npm install -g");
        }
      } finally { temp.remove(); }
    });
  }
}

test("npm authorization refusal preserves the usable launcher and previous-version guidance", () => {
  const failure = { ok: false, phase: "authorize" };
  expect(launcherUsableAfterNpmUpdate(failure)).toBe(true);
  expect(npmUpdateFailureGuidance({ ...failure, pkgName: "@fixture/opencodex", tag: "latest" }).previousVersionKept).toBe(true);
});

for (const outcome of ["false", "throw", "promise"] as const) test(`async transaction fails closed on ${outcome} authorization`, async () => {
  const temp = createTempHome("ocx-swap-refusal-");
  try {
    const live = temp.path("scope", "opencodex"); tree(live, "1.0.0");
    const result = await transactionalNpmUpdateAsync({ activation: noSwap, packageDir: live, stateHome: live + "-home", pkgName: "@fixture/opencodex", tag: "latest",
      mayReplacePackage: (() => {
        if (outcome === "throw") throw new Error("private authority detail");
        return outcome === "promise" ? Promise.resolve(true) : false;
      }) as () => boolean,
      runNpm: async args => {
        tree(join(args[args.indexOf("--prefix") + 1]!, "node_modules", "@fixture", "opencodex"), "2.0.0");
        return { status: 0, processTreeExited: true };
      },
    });
    expect(result).toMatchObject({ ok: false, phase: "authorize" });
    expect(JSON.stringify(result)).not.toContain("private authority detail");
    expect(JSON.parse(readFileSync(join(live, "package.json"), "utf8")).version).toBe("1.0.0");
    expect(readdirSync(dirname(live))).toEqual(["opencodex"]);
  } finally { temp.remove(); }
});

test("production pinned caller checks current service permission inside its wrapper callback", async () => {
  const prepare = section(worker, "function preparePortForPinnedStart(", "function spawnDetachedStart(");
  // #7771: the service stop now runs right before the synchronous preparation, so its outcome can
  // abort; the service permission is still read immediately before it.
  const caller = section(worker, '    if (!homePolicy.authorizeMutation("runtime")) return false;\n    // #7771', "    const ready = await waitForGhost(");
  for (const changed of ["same", "absent", "unknown"] as const) {
    let reads = 0, wrappers = 0, cleanup = 0;
    const homePolicy = createUpdateServiceHomePolicy(() => ({ kind: ++reads < 2 ? "same" : changed }), () => {});
    const result = await execute(prepare + "const preparePort = preparePortForPinnedStart;" + caller, {
      homePolicy, reclaimGate: () => homePolicy.authorizeMutation("runtime"), job: {}, port: 19001,
      listPids: () => [], aliveFn: () => false, verifyOcx: () => null, serviceInstalled: true,
      io: { stopServiceWrappersFn: () => { wrappers++; } },
      process: { pid: 1, platform: "linux" }, readPid: () => null,
      removePid: () => { cleanup++; }, removeRuntimePort: () => { cleanup++; },
    });
    expect(wrappers).toBe(changed === "same" ? 1 : 0);
    expect(cleanup).toBe(changed === "unknown" ? 0 : 2);
    expect(result).toBe(changed === "unknown" ? false : undefined);
  }
});

for (const mutation of ["shim", "tray"] as const) test(`production Node foreground fails on home refusal during ${mutation}`, async () => {
  let kind: "absent" | "unknown" = "absent", mutations = 0;
  const exits: number[] = [], warnings: string[] = [];
  const change = () => { mutations++; kind = "unknown"; };
  const code = section(node, "  const postInstallPlan =", "\n  if (trayOwed && postUpdateLauncherUsable");
  await execute(code, {
    planUpdateRuntimeHandling, readOwnership: () => ({ ownership: null }), serviceWasInstalled: false, observeSupervision: () => false,
    res: { status: 0 }, latest: "2.0.0", authorityLauncher: "old", postUpdateLauncher: "new",
    homePolicy: createUpdateServiceHomePolicy(() => ({ kind }), line => warnings.push(line)),
    trayBeforeUpdate: { refreshAfterReplacement: mutation === "tray", installArgs: ["tray", "install"] }, postUpdateLauncherUsable: true,
    stopAttempted: true, existsSync: () => true, bakePort: 19001,
    console: { log() {}, warn() {} }, process: { argv: [], exit: (code: number) => { exits.push(code); throw code; } },
    repairCodexShimIfNeeded: mutation === "shim" ? change : () => {},
    spawnSync: () => { change(); return { status: 0 }; }, mutationChildEnvironment: () => ({}),
    releaseUpdateLease() {},
  }).catch((error: unknown) => { if (typeof error !== "number") throw error; });
  expect(mutations).toBe(1); expect(warnings).toHaveLength(1); expect(exits).toEqual([1]);
});

const callers = ["Node foreground", "Node absent entry", "Node absent after repair", "Bun foreground",
  "Bun absent after reclaim", "Bun absent before repair", "Bun absent after repair"] as const;
for (const caller of callers) for (const outcome of ["vetoed", "refused", true] as const) {
  test(`production ${caller} direct recovery ${outcome} -> ${outcome === "refused" ? 1 : 0}`, async () => {
    const isNode = caller.startsWith("Node");
    let acquiring = false, ownerReads = 0, starts = 0, repairs = 0;
    let home: UpdateServiceHomeAuthority = { kind: caller.includes("foreground") || caller.endsWith("entry") ? "absent" : "same" };
    const warnings: string[] = [];
    const homePolicy = createUpdateServiceHomePolicy(() => home, line => warnings.push(line));
    const acquire = () => { acquiring = true; if (outcome === "refused") home = { kind: "unknown" }; };
    const ownership = () => {
      ownerReads++;
      if (caller === "Bun absent before repair" && ownerReads === 2) home = { kind: "absent" };
      return { ownership: acquiring && outcome === "vetoed" ? { owner: "desktop", installId: "other" } : null, ownershipUnknown: false };
    };
    let code: string;
    if (isNode) {
      code = section(node, "  const ownershipIdentity =", "  const supervisionLatch =")
        + launcherServiceFunction("startProxyDirectly");
      if (caller === "Node foreground") {
        const from = node.indexOf("    } else if (postInstallPlan.mayStopRuntime");
        const end = node.indexOf("    guardedExit(homePolicy.authorizeMutation, \"publish\", 0);", from) + "    guardedExit(homePolicy.authorizeMutation, \"publish\", 0);".length;
        code += "if (false) {" + node.slice(from, end);
      } else code += launcherServiceFunction("refreshBackgroundServiceOrStartDirect")
        + 'const result = refreshBackgroundServiceOrStartDirect(); return result === undefined ? 0 : 1;';
    } else {
      code = section(bun, "  const sameOwner =", "  // #7043:");
      code += caller === "Bun foreground"
        ? section(bun, "    if (!homePolicy.serviceAllowed && postInstallPlan.mayStopRuntime)", "    if (postInstallPlan.mayRestoreService)")
        : section(bun, "    if (postInstallPlan.mayRestoreService) {", "    } else if (postInstallPlan.mayStopRuntime) {") + "}";
    }
    const result = await execute(code, {
      homePolicy, initialOwnership: { ownership: null }, readOwnership: ownership, resolvedRuntimeOwnership: async () => ownership(),
      observeSupervision: () => false, planUpdateRuntimeHandling,
      postInstallPlan: { mayStopRuntime: true, mayRestoreService: true }, stopAttempted: true,
      authorityLauncher: "old", postUpdateLauncher: "new", postUpdateLauncherUsable: true,
      existsSync: () => true, launcherStartHint: () => "fixture start", bakePort: 19001, bakeHostname: "127.0.0.1",
      mutation: { reacquire: acquire, release() {}, controlEnvironment: () => ({}) },
      reacquireUpdateLease: acquire, releaseUpdateLease() {}, mutationChildEnvironment: () => ({}),
      process: { env: {}, execPath: "fixture-runtime", exit: (code: number) => { throw code; } },
      console: { log() {}, warn: (line: string) => warnings.push(line), error() {} },
      capturedListen: { port: 19001, hostname: "127.0.0.1" },
      spawn: () => { starts++; return { on() {}, once() {}, unref() {} }; },
      withoutSiblingMarker: (env: object) => env, withProcessRuntimeProvenance: (env: object) => env,
      readCurrentRuntimeTarget: () => ({ kind: "target", target: { port: 19001, hostname: "127.0.0.1" } }),
      probeProxyLiveness: () => "live", UPDATE_RECOVERY_READY_MS: 1000,
      readUpdateRuntimeTarget: () => ({ kind: "target", target: { port: 19001, hostname: "127.0.0.1", pid: 200 } }),
      getRuntimePortPath: () => "fixture", proxyIdentityAt: async () => ({}),
      moduleIo: {
        service: async () => ({ serviceReinstallArgs: () => ["service", "repair"] }),
        reclaim: async () => ({ guardedReclaimListenPort: async () => {
          if (caller === "Bun absent after reclaim") home = { kind: "absent" };
          return true;
        } }),
      },
      updateChildStdio: () => "inherit", serviceRefreshArgs: () => ["service", "repair"],
      spawnSync: () => { repairs++; home = { kind: "absent" }; return { status: 0 }; },
    }).catch((error: unknown) => { if (typeof error !== "number") throw error; return error; });
    expect(acquiring).toBe(true);
    expect(result ?? 0).toBe(outcome === "refused" ? 1 : 0);
    expect(starts).toBe(outcome === true ? 1 : 0);
    expect(repairs).toBe(caller.endsWith("after repair") ? 1 : 0);
    expect(warnings.some(line => typeof line === "string" && line.includes("ocx service status"))).toBe(outcome === "refused");
  });
}

// #9273: a failed pre-update stop whose endpoint the probe proved dead says the proxy is down and
// how to recover, and starts nothing: a dead endpoint does not prove the manager will not respawn it.
const dashboardToken = "c".repeat(32);
for (const [liveness, serviceInstalled, dashboard] of [["dead", true, false], ["dead", false, false], ["unknown", true, false], ["live", true, false],
  ["dead", true, true], ["dead", false, true], ["unknown", true, true]] as const) {
  test(`production Node failed stop with the proxy ${liveness} (service ${serviceInstalled}, dashboard ${dashboard}) restarts nothing`, async () => {
    const stop = section(node, "    const stopNeeded =", "    const replacementOwnership =");
    const errors: string[] = [], logs: string[] = [], exits: number[] = [];
    let spawns = 0, recoveries = 0;
    const deps = {
      homePolicy: createUpdateServiceHomePolicy(() => ({ kind: serviceInstalled ? "same" : "absent" }), () => {}),
      serviceWasInstalled: serviceInstalled, hasRuntimeState: true, hasPendingTeardown: false, dashboardStopToken: dashboard ? dashboardToken : null,
      runtimePlan: { mayStopRuntime: true }, readOwnership: () => ({ ownership: null, ownershipUnknown: false }),
      observeSupervision: () => false, planUpdateRuntimeHandling, stopAttempted: false,
      closeActivationBestEffort() {}, releaseUpdateLease() {}, console: { log: (line: string) => logs.push(line), warn() {}, error: (line: string) => errors.push(line) },
      process: { platform: "win32", execPath: "fixture", exit: (code: number) => { exits.push(code); throw code; } },
      launcher: "fixture", mutationChildEnvironment: () => ({}),
      spawnSync: (_file: string, args: string[]) => { spawns++; expect(args).toContain("--json"); return { status: 1, signal: null, stdout: "not a stop report" }; },
      existsSync: () => false, join, configDir: () => "fixture", readdirSync: () => [], hasPendingTeardownIn: () => false,
      probeProxyLiveness: () => liveness, bakePort: 10100, bakeHostname: "127.0.0.1",
      decidePostStopUpdate, readStopSettlement, canRecoverServiceAfterStop, stopFailedWithProxyDown, stoppedProxyGuidance,
      restoreCertifiedStoppedService: () => { recoveries++; return { ok: true, version: "1.2.3" }; },
      trayBeforeUpdate: { restoreOnFailure: false }, runTrayLifecycle: () => { throw new Error("tray"); },
      dashboardStopMarker,
    };
    await execute(stop, deps).catch((error: unknown) => { if (error !== 1) throw error; });
    expect(exits).toEqual([1]);
    expect(spawns).toBe(1);
    expect(recoveries).toBe(0);
    const guidance = errors.find(line => line.includes("is no longer answering"));
    if (liveness === "dead") {
      expect(guidance).toBe("opencodex: " + stoppedProxyGuidance({ hostname: "127.0.0.1", port: 10100, serviceInstalled }));
      expect(guidance).toContain(serviceInstalled ? "Run 'ocx service restart' to serve again" : "Run 'ocx start' to serve again");
    } else expect(guidance).toBeUndefined();
    // The dashboard withholds stderr: only the token-bound marker reaches it.
    const marker = logs.find(line => line.includes("ocx-dashboard-pre-stop/1"));
    expect(marker?.trim()).toBe(dashboard && liveness === "dead"
      ? `ocx-dashboard-pre-stop/1 ${dashboardToken} unclassified proxy-down=${serviceInstalled ? "service" : "direct"}`
      : undefined);
  });
}

for (const lane of ["Node", "Bun"] as const) {
  test(`production ${lane} refused post-stop decision terminates before package replacement`, async () => {
    const source = lane === "Node" ? node : bun;
    const indent = lane === "Node" ? "      " : "    ";
    const start = source.indexOf(`${indent}const historyOnlyStop = decision.reason === "history-only";`);
    const end = source.indexOf(`${indent}if (historyOnlyStop || historyRestoreIncomplete()) {`, start);
    expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
    const events = { packageReplacements: 0, exits: [] as number[], errors: [] as string[] };
    const terminal = new Error("fixture process exit");
    const run = async (decision: { proceed: boolean; reason: string }) => {
      const code = `${source.slice(start, end)}\npackageReplacement();\nreturn "continued";`;
      return execute(code, {
        decision, trayWasRunning: false, trayBeforeUpdate: { restoreOnFailure: false },
        console: { log() {}, warn() {}, error: (line: string) => events.errors.push(line) },
        stopFailedWithProxyDown: () => true, stoppedProxyGuidance: () => "fixture guidance",
        capturedListen: { port: 19001, hostname: "127.0.0.1" }, bakePort: 19001, bakeHostname: "127.0.0.1", serviceWasInstalled: true,
        postStopLiveness: "dead", historyRestoreIncomplete: () => false,
        settlement: undefined, teardownOutstanding: false, canRecoverServiceAfterStop: () => false,
        closeActivationBestEffort() {}, releaseUpdateLease() {}, dashboardStopToken: null, dashboardStopMarker: () => null, stopRes: { status: 1 },
        process: { exit(code: number) { events.exits.push(code); throw terminal; } },
        packageReplacement: () => { events.packageReplacements++; },
      }).catch((error: unknown) => { if (error !== terminal) throw error; return "terminated"; });
    };

    expect(await run({ proceed: false, reason: "stop-failed" })).toBe(lane === "Node" ? "terminated" : 1);
    expect(events.packageReplacements).toBe(0);
    expect(events.exits).toEqual(lane === "Node" ? [1] : []);
    expect(events.errors.join("\n").toLowerCase()).toContain("could not stop the running proxy");
    expect(events.errors.join("\n")).toContain("fixture guidance");

    expect(await run({ proceed: true, reason: "ok" })).toBe("continued");
    expect(events.packageReplacements).toBe(1);
  });
}

const certifiedSettlement = {
  version: 1 as const, ownership: "verified" as const, manager: "settled" as const,
  teardown: "certified" as const, endpoint: "dead" as const,
};
function stopReportJson(status: number, settlement: unknown = certifiedSettlement) {
  return JSON.stringify({
    schema: "ocx-stop/1", ok: status === 0, outcome: status === 0 ? "stopped" : "failed",
    exitCode: status, message: "The stop failed.", ...(settlement === undefined ? {} : { settlement }),
  });
}
async function runNodeStopScenario(options: {
  status?: number;
  stdout?: string;
  liveness?: "live" | "dead" | "unknown";
  serviceInstalled?: boolean;
  dashboard?: boolean;
  hasRuntimeState?: boolean;
  runtimeStateFiles?: boolean;
  teardownOutstanding?: boolean;
  livenessAfterRestore?: "live" | "dead" | "unknown";
  restore?: () => { ok: boolean; version?: string; reason?: string };
  closeActivation?: () => void;
  restoreTray?: boolean;
} = {}) {
  const closeBestEffort = section(node, "  const closeActivationBestEffort = () => {", "\n  function recoverStoppedRuntimeAfterFailure(");
  const stop = closeBestEffort + "\n" + section(node, "    const stopNeeded =", "    const replacementOwnership =");
  const errors: string[] = [], logs: string[] = [], warnings: string[] = [], exits: number[] = [], events: string[] = [];
  let spawns = 0, recoveries = 0, livenessCalls = 0, activationCloses = 0;
  const spawnArgs: string[][] = [];
  const serviceInstalled = options.serviceInstalled ?? true;
  const deps = {
    homePolicy: createUpdateServiceHomePolicy(() => ({ kind: serviceInstalled ? "same" : "absent" }), () => {}),
    serviceWasInstalled: serviceInstalled, hasRuntimeState: options.hasRuntimeState ?? true, hasPendingTeardown: false,
    dashboardStopToken: options.dashboard ? dashboardToken : null,
    runtimePlan: { mayStopRuntime: true }, readOwnership: () => ({ ownership: null, ownershipUnknown: false }),
    observeSupervision: () => false, planUpdateRuntimeHandling, stopAttempted: false,
    closeActivation: () => {
      activationCloses++;
      events.push("closeActivation");
      options.closeActivation?.();
    },
    releaseUpdateLease() { events.push("releaseUpdateLease"); },
    console: { log: (line: string) => logs.push(line), warn: (line: string) => warnings.push(line), error: (line: string) => errors.push(line) },
    process: { platform: "win32", execPath: "fixture", env: {}, exit: (code: number) => { events.push(`exit:${code}`); exits.push(code); throw code; } },
    launcher: "fixture", mutationChildEnvironment: () => ({}),
    spawnSync: (_file: string, args: string[]) => {
      spawns++; spawnArgs.push(args);
      return { status: options.status ?? 1, signal: null, stdout: options.stdout ?? "not a stop report" };
    },
    existsSync: () => options.runtimeStateFiles ?? false, join, configDir: () => "fixture", readdirSync: () => [],
    hasPendingTeardownIn: () => options.teardownOutstanding ?? false,
    probeProxyLiveness: () => {
      livenessCalls++;
      return livenessCalls === 1
        ? (options.liveness ?? "dead")
        : (options.livenessAfterRestore ?? options.liveness ?? "dead");
    }, bakePort: 10100, bakeHostname: "127.0.0.1",
    decidePostStopUpdate, readStopSettlement, canRecoverServiceAfterStop, stopFailedWithProxyDown, stoppedProxyGuidance,
    restoreCertifiedStoppedService: () => {
      recoveries++;
      events.push("restoreCertifiedStoppedService");
      return options.restore ? options.restore() : { ok: true, version: "1.2.3" };
    },
    trayBeforeUpdate: { restoreOnFailure: options.restoreTray ?? false },
    runTrayLifecycle: (_launcher: string, action: string) => {
      if (!options.restoreTray) throw new Error("tray");
      events.push(`tray:${action}`);
    },
    dashboardStopMarker,
  };
  await execute(stop, deps).catch((error: unknown) => { if (error !== 1) throw error; });
  return { errors, logs, warnings, exits, events, spawns, spawnArgs, recoveries, activationCloses };
}

test("production Node stop-abort closes activation before recovery and preserves recovery if journal write fails", async () => {
  const certified = await runNodeStopScenario({ stdout: stopReportJson(1), dashboard: true, restoreTray: true });
  expect(certified.activationCloses).toBe(1);
  expect(certified.events).toEqual([
    "closeActivation",
    "tray:start",
    "restoreCertifiedStoppedService",
    "releaseUpdateLease",
    "exit:1",
  ]);

  // If closing/writing the journal fails, tray restore, certified service restore, lease release, and exit still run.
  const certifiedJournalFailed = await runNodeStopScenario({
    stdout: stopReportJson(1),
    dashboard: true,
    restoreTray: true,
    closeActivation: () => { throw new Error("EACCES: journal unwritable"); },
  });
  expect(certifiedJournalFailed.activationCloses).toBe(1);
  expect(certifiedJournalFailed.recoveries).toBe(1);
  expect(certifiedJournalFailed.events).toEqual([
    "closeActivation",
    "tray:start",
    "restoreCertifiedStoppedService",
    "releaseUpdateLease",
    "exit:1",
  ]);
  expect(certifiedJournalFailed.logs.some(line => line.includes("proxy-restored=service"))).toBe(true);
  expect(certifiedJournalFailed.warnings.some(line => line.includes("could not settle update journal"))).toBe(true);

  // Uncertified stop-abort with throwing closeActivation still releases lease, prints guidance, and emits dashboard marker.
  const uncertifiedJournalFailed = await runNodeStopScenario({
    dashboard: true,
    restoreTray: true,
    closeActivation: () => { throw new Error("ENOSPC: disk full"); },
  });
  expect(uncertifiedJournalFailed.activationCloses).toBe(1);
  expect(uncertifiedJournalFailed.events).toEqual(["closeActivation", "tray:start", "releaseUpdateLease", "exit:1"]);
  expect(uncertifiedJournalFailed.errors.some(line => line.includes("is no longer answering"))).toBe(true);
  expect(uncertifiedJournalFailed.logs.some(line => line.includes("proxy-down=service"))).toBe(true);
  expect(uncertifiedJournalFailed.warnings.some(line => line.includes("could not settle update journal"))).toBe(true);
});

test("production Node replacement refusal closes activation before runtime recovery even if journal write fails", async () => {
  const closeBestEffort = section(node, "  const closeActivationBestEffort = () => {", "\n  function recoverStoppedRuntimeAfterFailure(");
  const refusalSection = closeBestEffort + "\n" + section(node, "    const replacementOwnership =", "    } catch (error) {");
  for (const cause of ["refused", "undrained"] as const) {
    for (const failClose of [false, true]) {
      const events: string[] = [];
      const errors: string[] = [];
      const warnings: string[] = [];
      await execute(refusalSection, {
        readOwnership: () => ({ ownership: null, ownershipUnknown: false, subjectToken: cause === "refused" ? "changed" : "original" }),
        planUpdateRuntimeHandling,
        serviceWasInstalled: true,
        observeSupervision: () => false,
        currentPackageRuntimeLiveness: () => "dead",
        homePolicy: createUpdateServiceHomePolicy(() => ({ kind: "same" }), () => {}),
        admittedToken: "original",
        canRecoverDowngrade: () => true,
        mayLowerVersion,
        current: cause === "undrained" ? "2.0.0" : "1.0.0",
        latest: cause === "undrained" ? "1.0.0" : "2.0.0",
        drainCredentials: () => (cause === "undrained" ? "recovery_required: pending OAuth refresh" : null),
        closeActivation: () => {
          events.push("closeActivation");
          if (failClose) throw new Error("journal unwritable");
        },
        recoverStoppedRuntimeAfterFailure: () => { events.push("recoverStoppedRuntimeAfterFailure"); },
        releaseUpdateLease: () => { events.push("releaseUpdateLease"); },
        trayBeforeUpdate: { restoreOnFailure: true },
        launcher: "fixture",
        runTrayLifecycle: (_launcher: string, action: string) => { events.push(`tray:${action}`); },
        console: { warn: (line: string) => warnings.push(line), error: (line: string) => errors.push(line) },
        process: { exit: (code: number) => { events.push(`exit:${code}`); throw code; } },
      }).catch((error: unknown) => { if (error !== 1) throw error; });
      expect(events).toEqual([
        "closeActivation",
        "recoverStoppedRuntimeAfterFailure",
        "releaseUpdateLease",
        "tray:start",
        "exit:1",
      ]);
      expect(errors.some(line => line.includes(
        cause === "undrained" ? "recovery_required: pending OAuth refresh" : "runtime ownership or liveness changed",
      ))).toBe(true);
      expect(warnings.some(line => line.includes("could not settle update journal"))).toBe(failClose);
    }
  }
});

test("production Node closeActivation settles real pnpm managed activation and releases journal.lock even on write failure", async () => {
  const closeBody = section(node, "  const closeActivation = () => {", "\n  function recoverStoppedRuntimeAfterFailure(");
  const home = createTempHome("ocx-close-managed-");
  try {
    const pkgDir = home.path("global", "v11", "node_modules", "@bitkyc08", "opencodex");
    const binDir = home.path("bin");
    const storeDir = home.path("store");
    for (const dir of [join(pkgDir, "src", "cli"), join(pkgDir, "bin"), join(pkgDir, "node_modules", "bun", "bin"), join(pkgDir, "node_modules", "zod"), binDir, storeDir]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@bitkyc08/opencodex", version: "1.0.0" }));
    const owner = {
      globalRoot: home.path("global", "v11"),
      globalDir: home.path("global"),
      globalBinDir: binDir,
      packagePath: pkgDir,
      version: "1.0.0",
      globalStore: false,
      store: storeDir,
    };
    const session = createLegacyUpdateSession({ home: home.root });
    expect(session.start().ok).toBe(true);
    expect((await session.enterMutation()).ok).toBe(true);
    try {
      const journalPath = home.path("update", "journal.json");
      const lockPath = home.path("update", "journal.lock");
      const managedNormal = openManagedActivation({
        home: home.root, packageDir: pkgDir, manager: "pnpm", owner, currentVersion: "1.0.0", targetVersion: "2.0.0",
      });
      expect(JSON.parse(readFileSync(journalPath, "utf8")).phase).toBe("pre_snapshot");
      expect(existsSync(lockPath)).toBe(true);
      const afterNormal = await execute(`${closeBody}\ncloseActivation(); return { activationJournal, managed };`, {
        activationJournal: undefined as unknown, managed: managedNormal as unknown,
      }) as { activationJournal: unknown; managed: unknown };
      expect(afterNormal.managed).toBeUndefined();
      expect(JSON.parse(readFileSync(journalPath, "utf8")).phase).toBe("cancelled");
      expect(existsSync(lockPath)).toBe(false);

      // When the journal write fails inside managed.release(), closeActivation throws AND journal.lock is still released.
      const managedBroken = openManagedActivation({
        home: home.root, packageDir: pkgDir, manager: "pnpm", owner, currentVersion: "1.0.0", targetVersion: "2.0.0",
      });
      expect(existsSync(lockPath)).toBe(true);
      // Corrupt journal.json so the CAS revision read fails inside managed.release() transition("cancelled").
      writeFileSync(journalPath, "{broken");
      const brokenResult = await execute(`${closeBody}\nlet caught; try { closeActivation(); } catch (error) { caught = error; } return { caught, activationJournal, managed };`, {
        activationJournal: undefined as unknown, managed: managedBroken as unknown,
      }) as { caught: unknown; activationJournal: unknown; managed: unknown };
      expect(brokenResult.caught).toBeInstanceOf(Error);
      expect(brokenResult.managed).toBeUndefined();
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      session.finish({ phase: "failed", rollbackPerformed: false });
    }
  } finally {
    home.remove();
  }
});

test("production Node uncaught throw in stopForReplacement or pre-swap closes activation before propagating", async () => {
  const closeBestEffort = section(node, "  const closeActivationBestEffort = () => {", "\n  function recoverStoppedRuntimeAfterFailure(");
  const stopTry = closeBestEffort + "\n" + section(node, "    try {\n    if (!homePolicy.packageOnly && trayBeforeUpdate.stopBeforeReplacement)", "\n  };\n  const restoreOwedTray =");
  let stopCloses = 0;
  const stopError = await execute(stopTry, {
    homePolicy: createUpdateServiceHomePolicy(() => ({ kind: "absent" }), () => {}),
    trayBeforeUpdate: { stopBeforeReplacement: false },
    hasRuntimeState: false,
    existsSync: () => false,
    join,
    configDir: () => "fixture",
    readdirSync: () => { throw new Error("EIO: config dir unreadable"); },
    hasPendingTeardownIn: (read: () => string[]) => read(),
    closeActivation: () => { stopCloses++; },
    console: { warn() {} },
  }).catch((error: unknown) => error);
  expect(stopError).toBeInstanceOf(Error);
  expect((stopError as Error).message).toContain("EIO");
  expect(stopCloses).toBe(1);

  const preSwap = closeBestEffort + "\n" + section(node, "          let enteredTransaction = false;\n          try {", "\n        };\n        const activated = await activatePreparedNpmUpdate({");
  let swapCloses = 0;
  const swapError = await execute(preSwap, {
    homePolicy: { authorizeMutation: () => false },
    closeActivation: () => { swapCloses++; },
    console: { log() {}, warn() {} },
    selectorRepairHint: () => "",
    configDir: () => "fixture",
    transactionAdapter: () => { throw new Error("must not reach adapter"); },
    transactionalNpmUpdateAsync: async () => { throw new Error("must not reach transaction"); },
    handoff: {},
  }).catch((error: unknown) => error);
  expect(swapError).toBeInstanceOf(Error);
  expect((swapError as Error).message).toContain("Automatic package update refused");
  expect(swapCloses).toBe(1);
});

test("production Node certified failed stop restores the previous service once and verifies version", async () => {
  const run = await runNodeStopScenario({ stdout: stopReportJson(1), dashboard: true });
  expect(run.exits).toEqual([1]);
  expect(run.spawns).toBe(1);
  expect(run.spawnArgs[0]).toContain("--json");
  expect(run.recoveries).toBe(1);
  expect(run.warnings.some(line => line.includes("restored and is healthy") && line.includes("version 1.2.3"))).toBe(true);
  expect(run.errors.some(line => line.includes("is no longer answering"))).toBe(false);
  expect(run.logs.some(line => line.trim() === `ocx-dashboard-pre-stop/1 ${dashboardToken} unclassified proxy-restored=service`)).toBe(true);
});

test("production Node certified failed stop with stale runtime state still restores once", async () => {
  const run = await runNodeStopScenario({
    status: 0, stdout: stopReportJson(0), runtimeStateFiles: true,
  });
  expect(run.exits).toEqual([1]);
  expect(run.recoveries).toBe(1);
  expect(run.warnings.some(line => line.includes("restored and is healthy"))).toBe(true);
});

test("production Node failed restoration reports failure and keeps proxy-down guidance", async () => {
  const run = await runNodeStopScenario({
    stdout: stopReportJson(1), dashboard: true,
    restore: () => ({ ok: false, reason: "health-unverified" }),
  });
  expect(run.exits).toEqual([1]);
  expect(run.recoveries).toBe(1);
  expect(run.errors.some(line => line.includes("could not be restored and verified") && line.includes("health-unverified"))).toBe(true);
  expect(run.errors.some(line => line.includes("is no longer answering"))).toBe(true);
  expect(run.logs.some(line => line.includes(`ocx-dashboard-pre-stop/1 ${dashboardToken} unclassified proxy-down=service`))).toBe(true);
});

test("production Node failed restoration re-probes liveness before claiming the proxy is down", async () => {
  const run = await runNodeStopScenario({
    stdout: stopReportJson(1), dashboard: true, livenessAfterRestore: "live",
    restore: () => ({ ok: false, reason: "health-unverified" }),
  });
  expect(run.exits).toEqual([1]);
  expect(run.recoveries).toBe(1);
  expect(run.errors.some(line => line.includes("could not be restored and verified"))).toBe(true);
  expect(run.errors.some(line => line.includes("is no longer answering"))).toBe(false);
  expect(run.logs.some(line => line.includes("proxy-down=service"))).toBe(false);
});

for (const [name, options] of [
  ["unknown endpoint", { stdout: stopReportJson(1, { ...certifiedSettlement, endpoint: "unknown" }) }],
  ["live endpoint", { stdout: stopReportJson(1, { ...certifiedSettlement, endpoint: "live" }) }],
  ["foreign endpoint", { stdout: stopReportJson(1, { ...certifiedSettlement, endpoint: "foreign" }) }],
  ["outstanding teardown", { stdout: stopReportJson(1, { ...certifiedSettlement, teardown: "outstanding" }) }],
  ["unsettled manager", { stdout: stopReportJson(1, { ...certifiedSettlement, manager: "unsettled" }) }],
  ["unknown ownership", { stdout: stopReportJson(1, { ...certifiedSettlement, ownership: "unknown" }) }],
  ["outstanding receipt scan", { stdout: stopReportJson(1), teardownOutstanding: true }],
  ["direct install", { stdout: stopReportJson(1), serviceInstalled: false }],
  ["live probe", { stdout: stopReportJson(1), liveness: "live" as const }],
  ["unknown probe", { stdout: stopReportJson(1), liveness: "unknown" as const }],
] as const) {
  test(`production Node certified stop never recovers when unsafe: ${name}`, async () => {
    const run = await runNodeStopScenario(options);
    expect(run.exits).toEqual([1]);
    expect(run.recoveries).toBe(0);
    expect(run.spawns).toBe(1);
    expect(run.warnings.some(line => line.includes("restored and is healthy"))).toBe(false);
  });
}

test("production Node certified service recovery verifies healthy version and fails closed on mismatch", async () => {
  const recover = section(node, "  function restoreCertifiedStoppedService() {", "\n  const stopForReplacement = async");
  const code = recover + "\nreturn restoreCertifiedStoppedService();";
  const healthyStatus = {
    proxy: { running: true, health: { ok: true } },
    versionSkew: { proxyVersion: "1.2.3" },
    listen: { port: 10100, hostname: "127.0.0.1" },
    startup: { serviceInstalled: true, serviceRunning: true, serviceViable: true },
  };
  async function runRecovery(options: {
    serviceStatus?: number;
    statusDoc?: unknown;
    currentOwner?: { ownership: unknown; ownershipUnknown: boolean };
    launcherUsable?: boolean;
    preEndpoint?: "live" | "dead" | "foreign" | "unknown";
  } = {}) {
    const calls: Array<{ args: string[]; env: Record<string, string | undefined>; bake: string | undefined }> = [];
    let releases = 0;
    const processEnv: Record<string, string | undefined> = {};
    const deps = {
      homePolicy: createUpdateServiceHomePolicy(() => ({ kind: "same" }), () => {}),
      readOwnership: () => options.currentOwner ?? { ownership: null, ownershipUnknown: false },
      ownershipIdentity: (value: { ownership: unknown }) => JSON.stringify(value.ownership ?? null),
      stoppedOwnershipIdentity: "null",
      planUpdateRuntimeHandling, observeSupervision: () => false,
      releaseUpdateLease: () => { releases++; },
      postUpdateLauncherUsable: options.launcherUsable ?? true,
      postUpdateLauncher: "launcher", existsSync: () => true,
      process: { execPath: "fixture-runtime", env: processEnv, platform: "win32" },
      serviceRefreshArgs: () => ["launcher", "service", "repair"],
      mutationChildEnvironment: () => ({}),
      currentPackageVersion: () => "1.2.3",
      UPDATED_STATUS_PROBE_MS: 12_345, bakePort: 10100, bakeHostname: "127.0.0.1",
      probeProxyEndpoint: () => options.preEndpoint ?? "dead",
      spawnSync: (_file: string, args: string[], spawnOptions: { env?: Record<string, string | undefined>; windowsHide?: boolean }) => {
        calls.push({ args, env: spawnOptions.env ?? {}, bake: processEnv.OCX_BAKE_PORT });
        if (args[1] === "service") return { status: options.serviceStatus ?? 0 };
        return { status: 0, stdout: JSON.stringify(options.statusDoc ?? healthyStatus) };
      },
    };
    const result = await execute(code, deps);
    return { result, calls, releases, processEnv };
  }
  const healthy = await runRecovery();
  expect(healthy.result).toEqual({ ok: true, version: "1.2.3" });
  expect(healthy.calls.map(call => call.args)).toEqual([
    ["launcher", "service", "repair"],
    ["launcher", "status", "--json"],
  ]);
  expect(healthy.calls[0]!.bake).toBe("10100");
  expect(healthy.releases).toBe(1);
  expect(healthy.processEnv.OCX_BAKE_PORT).toBeUndefined();
  expect((await runRecovery({ statusDoc: { ...healthyStatus, versionSkew: { proxyVersion: "9.9.9" } } })).result)
    .toEqual({ ok: false, reason: "health-unverified" });
  expect((await runRecovery({ statusDoc: { ...healthyStatus, proxy: { running: false, health: { ok: false } } } })).result)
    .toEqual({ ok: false, reason: "health-unverified" });
  expect((await runRecovery({ statusDoc: { ...healthyStatus, listen: { port: 10101, hostname: "127.0.0.1" } } })).result)
    .toEqual({ ok: false, reason: "health-unverified" });
  expect((await runRecovery({ statusDoc: { ...healthyStatus, startup: { serviceInstalled: true, serviceRunning: true, serviceViable: false } } })).result)
    .toEqual({ ok: false, reason: "health-unverified" });
  const serviceFailed = await runRecovery({ serviceStatus: 1 });
  expect(serviceFailed.result).toEqual({ ok: false, reason: "service-restore-failed" });
  expect(serviceFailed.calls.map(call => call.args)).toEqual([["launcher", "service", "repair"]]);
  const ownershipChanged = await runRecovery({ currentOwner: { ownership: { owner: "desktop" }, ownershipUnknown: false } });
  expect(ownershipChanged.result).toEqual({ ok: false, reason: "runtime-ownership-changed" });
  expect(ownershipChanged.calls).toEqual([]);
  for (const preEndpoint of ["live", "foreign", "unknown"] as const) {
    const endpointReappeared = await runRecovery({ preEndpoint });
    expect(endpointReappeared.result).toEqual({ ok: false, reason: "endpoint-reappeared" });
    expect(endpointReappeared.calls).toEqual([]);
  }
});

async function runBunStopScenario(options: {
  stdout?: string;
  liveness?: "live" | "dead" | "unknown";
  livenessAfterRestore?: "live" | "dead" | "unknown";
  serviceInstalled?: boolean;
  teardownOutstanding?: boolean;
  restore?: () => Promise<{ ok: boolean; version?: string; reason?: string }>;
} = {}) {
  const stopBlock = section(bun, "  if (!homePolicy.packageOnly && runtimePlan.mayStopRuntime", "  const installStdio = updateChildStdio();");
  const errors: string[] = [], warnings: string[] = [];
  let stopCalls = 0, recoveries = 0, livenessCalls = 0;
  const stopArgs: string[][] = [];
  const serviceInstalled = options.serviceInstalled ?? true;
  const owner = { ownership: null, ownershipUnknown: false, subjectToken: JSON.stringify(["none", 0]) };
  const result = await execute(stopBlock, {
    homePolicy: createUpdateServiceHomePolicy(() => ({ kind: serviceInstalled ? "same" : "absent" }), () => {}),
    runtimePlan: { mayStopRuntime: true }, serviceWasInstalled: serviceInstalled,
    readPid: () => serviceInstalled ? null : 1, readRuntimePort: () => null,
    pendingTeardownOutstanding: () => options.teardownOutstanding ?? false,
    resolvedRuntimeOwnership: async () => owner, supervisionLatch: { observe: (value: boolean) => value },
    inspectDesktopSupervision: () => false, runtimeTrusted: false, livePid: null,
    planUpdateRuntimeHandling, console: { log() {}, warn: (line: string) => warnings.push(line), error: (line: string) => errors.push(line) },
    process: { execPath: "fixture-bun", platform: "win32", env: {} },
    selfLaunchArgv: (args: string[]) => args, mutation: { controlEnvironment: (env: object) => env },
    logSpawnOutput: () => {},
    spawnSync: (_file: string, args: string[]) => {
      stopCalls++; stopArgs.push(args);
      return { status: 1, signal: null, stdout: options.stdout ?? "not a stop report", stderr: "human stop output" };
    },
    proxyIdentityAt: async () => null,
    probeProxyLiveness: () => {
      livenessCalls++;
      return livenessCalls === 1
        ? (options.liveness ?? "dead")
        : (options.livenessAfterRestore ?? options.liveness ?? "dead");
    },
    decidePostStopUpdate, readStopSettlement, canRecoverServiceAfterStop, stopFailedWithProxyDown, stoppedProxyGuidance,
    restoreCertifiedStoppedService: async () => {
      recoveries++;
      return options.restore ? options.restore() : { ok: true, version: "1.2.3" };
    },
    capturedListen: { port: 10100, hostname: "127.0.0.1" }, trayWasRunning: false,
    historyRestoreIncomplete: () => false,
  }).catch((error: unknown) => { if (error !== 1) throw error; return error; });
  return { result, errors, warnings, stopCalls, stopArgs, recoveries };
}

test("production Bun certified failed stop restores the previous service once and verifies version", async () => {
  const run = await runBunStopScenario({ stdout: stopReportJson(1) });
  expect(run.result).toBe(1);
  expect(run.stopCalls).toBe(1);
  expect(run.stopArgs[0]).toEqual(["stop", "--json"]);
  expect(run.recoveries).toBe(1);
  expect(run.warnings.some(line => line.includes("restored and is healthy") && line.includes("version 1.2.3"))).toBe(true);
  expect(run.errors.some(line => line.includes("is no longer answering"))).toBe(false);
});

test("production Bun failed restoration reports failure and keeps proxy-down guidance", async () => {
  const run = await runBunStopScenario({
    stdout: stopReportJson(1), restore: async () => ({ ok: false, reason: "health-unverified" }),
  });
  expect(run.result).toBe(1);
  expect(run.recoveries).toBe(1);
  expect(run.errors.some(line => line.includes("could not be restored and verified") && line.includes("health-unverified"))).toBe(true);
  expect(run.errors.some(line => line.includes("is no longer answering"))).toBe(true);
});

test("production Bun failed restoration re-probes liveness before claiming the proxy is down", async () => {
  const run = await runBunStopScenario({
    stdout: stopReportJson(1), livenessAfterRestore: "live",
    restore: async () => ({ ok: false, reason: "health-unverified" }),
  });
  expect(run.result).toBe(1);
  expect(run.recoveries).toBe(1);
  expect(run.errors.some(line => line.includes("could not be restored and verified"))).toBe(true);
  expect(run.errors.some(line => line.includes("is no longer answering"))).toBe(false);
});

for (const [name, options] of [
  ["unknown endpoint", { stdout: stopReportJson(1, { ...certifiedSettlement, endpoint: "unknown" }) }],
  ["outstanding teardown", { stdout: stopReportJson(1, { ...certifiedSettlement, teardown: "outstanding" }) }],
  ["unsettled manager", { stdout: stopReportJson(1, { ...certifiedSettlement, manager: "unsettled" }) }],
  ["unknown ownership", { stdout: stopReportJson(1, { ...certifiedSettlement, ownership: "unknown" }) }],
  ["outstanding receipt scan", { stdout: stopReportJson(1), teardownOutstanding: true }],
  ["direct install", { stdout: stopReportJson(1), serviceInstalled: false }],
  ["live probe", { stdout: stopReportJson(1), liveness: "live" as const }],
  ["unknown probe", { stdout: stopReportJson(1), liveness: "unknown" as const }],
] as const) {
  test(`production Bun certified stop never recovers when unsafe: ${name}`, async () => {
    const run = await runBunStopScenario(options);
    expect(run.result).toBe(1);
    expect(run.recoveries).toBe(0);
    expect(run.stopCalls).toBe(1);
    expect(run.warnings.some(line => line.includes("restored and is healthy"))).toBe(false);
  });
}

test("production Bun certified service recovery verifies healthy version and fails closed on mismatch", async () => {
  const recover = section(bun, "  const restoreCertifiedStoppedService = async", "  const recoverStoppedRuntime = async");
  const code = recover + "\nreturn await restoreCertifiedStoppedService();";
  async function runRecovery(options: {
    serviceStatus?: number;
    identity?: { pid: number; version?: string } | null;
    ownershipChanged?: boolean;
    current?: string;
    preEndpoint?: "live" | "dead" | "foreign" | "unknown";
    serviceViable?: boolean;
    servicePort?: number;
  } = {}) {
    const calls: string[][] = [];
    let releases = 0, identityCalls = 0;
    const processEnv: Record<string, string | undefined> = {};
    const deps = {
      homePolicy: createUpdateServiceHomePolicy(() => ({ kind: "same" }), () => {}),
      resolvedRuntimeOwnership: async () => ({
        ownership: options.ownershipChanged ? { owner: "desktop", installId: "x", consentGeneration: 1 } : null,
        ownershipUnknown: false, subjectToken: "fixture",
      }),
      sameOwner: (owner: { ownership: { owner?: string } | null }) => owner.ownership === null,
      planUpdateRuntimeHandling, observeSupervision: () => false,
      mutation: { release: () => { releases++; }, controlEnvironment: (env: object) => env },
      postUpdateLauncherUsable: true, postUpdateLauncher: "launcher", existsSync: () => true,
      current: options.current ?? "1.2.3",
      capturedListen: { hostname: "127.0.0.1", port: 10100 },
      process: { execPath: "fixture-bun", env: processEnv },
      updateChildStdio: () => "pipe",
      probeProxyEndpoint: () => options.preEndpoint ?? "dead",
      moduleIo: { service: async () => ({
        serviceReinstallArgs: () => ["service", "repair"],
        isServiceViable: () => options.serviceViable ?? true,
        installedServiceListenPort: () => options.servicePort ?? 10100,
      }) },
      spawnSync: (_file: string, args: string[], spawnOptions: { env?: Record<string, string | undefined> }) => {
        calls.push(args);
        return { status: options.serviceStatus ?? 0, env: spawnOptions.env };
      },
      proxyIdentityAt: async () => {
        identityCalls++;
        return options.identity === undefined ? { pid: 123, version: "1.2.3" } : options.identity;
      },
    };
    const result = await execute(code, deps);
    return { result, calls, releases, identityCalls, processEnv };
  }
  const healthy = await runRecovery();
  expect(healthy.result).toEqual({ ok: true, version: "1.2.3" });
  expect(healthy.calls).toEqual([["launcher", "service", "repair"]]);
  expect(healthy.releases).toBe(1);
  expect(healthy.identityCalls).toBe(1);
  expect(healthy.processEnv.OCX_BAKE_PORT).toBeUndefined();
  expect((await runRecovery({ identity: { pid: 123, version: "9.9.9" } })).result)
    .toEqual({ ok: false, reason: "health-unverified" });
  expect((await runRecovery({ serviceStatus: 1 })).result).toEqual({ ok: false, reason: "service-restore-failed" });
  expect((await runRecovery({ serviceStatus: 1 })).identityCalls).toBe(0);
  expect((await runRecovery({ current: "unknown" })).result).toEqual({ ok: false, reason: "version-unverified" });
  const serviceUnverified = await runRecovery({ serviceViable: false });
  expect(serviceUnverified.result).toEqual({ ok: false, reason: "service-unverified" });
  expect(serviceUnverified.identityCalls).toBe(0);
  const wrongPort = await runRecovery({ servicePort: 10101 });
  expect(wrongPort.result).toEqual({ ok: false, reason: "service-unverified" });
  expect(wrongPort.identityCalls).toBe(0);
  const changed = await runRecovery({ ownershipChanged: true });
  expect(changed.result).toEqual({ ok: false, reason: "runtime-ownership-changed" });
  expect(changed.calls).toEqual([]);
  for (const preEndpoint of ["live", "foreign", "unknown"] as const) {
    const endpointReappeared = await runRecovery({ preEndpoint });
    expect(endpointReappeared.result).toEqual({ ok: false, reason: "endpoint-reappeared" });
    expect(endpointReappeared.calls).toEqual([]);
  }
});

test("production Node full stop refuses lost service permission before Windows wrapper cleanup", async () => {
  const stop = section(node, "    const stopNeeded =", "    const replacementOwnership =");
  const childStop = section(readFileSync(repoPath("src/service/orchestration.ts"), "utf8"),
    "export async function stopServiceIfInstalledReport(", "/** Delete install-state files").replaceAll("export ", "");
  const guard = section(readFileSync(repoPath("src/service/guards.ts"), "utf8"),
    "export function assertServiceEnvironmentMatchesInstall(", "/**\n * Refuse a management").replace("export ", "");
  for (const [captured, changed] of [[true, "same"], [true, "absent"], [true, "unknown"], [false, "absent"]] as const) {
    let home: UpdateServiceHomeAuthority = { kind: captured ? "same" : "absent" }, stops = 0, wrappers = 0;
    const allowed = changed === "same" || !captured;
    const warnings: string[] = [], exits: number[] = [];
    const homePolicy = createUpdateServiceHomePolicy(() => home, line => warnings.push(line));
    home = { kind: changed };
    const deps = {
      homePolicy, serviceWasInstalled: captured, hasRuntimeState: !captured, hasPendingTeardown: false,
      dashboardStopToken: null,
      runtimePlan: { mayStopRuntime: true }, readOwnership: () => ({ ownership: null, ownershipUnknown: false }),
      observeSupervision: () => false, planUpdateRuntimeHandling, stopAttempted: false,
      closeActivationBestEffort() {}, releaseUpdateLease() {}, console: { log() {}, warn: (line: string) => warnings.push(line), error() {} },
      process: { platform: "win32", execPath: "fixture", exit: (code: number) => { exits.push(code); throw code; } },
      launcher: "fixture", mutationChildEnvironment: () => ({ OCX_OWNERSHIP_MUTATION_LEASE_TOKEN: "fixture-lease" }),
      resolveServiceState: () => ({ kind: changed === "same" ? "state" : "none", state: {} }),
      currentCodexHome: () => "", serviceCodexHomeMatchesInstall: () => true,
      currentOpenCodexHome: () => "", servicePathMatchesInstall: () => true,
      // #7771: Part A of the checked stop is the Windows wrapper cleanup now; it is called
      // synchronously at the first await, so a lost permission must refuse before it.
      runWindowsServiceStopPartA: async () => { wrappers++; return { outcome: "absent" }; },
      serviceStopOutcomeFromWindows: () => "absent",
      spawnSync: (_command: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
        expect(options.env).toMatchObject({ OCX_OWNERSHIP_MUTATION_LEASE_TOKEN: "fixture-lease", OCX_WINDOWS_UPDATE_STOP: "1" });
        stops++;
        const js = new Bun.Transpiler({ loader: "ts" }).transformSync(guard + childStop);
        updateSourceFunction("deps", `with (deps) { ${js}; return stopServiceIfInstalledDetailed(); }`)(deps);
        throw "stop-observed"; // End at the real child service-stop boundary, before package I/O.
      },
    };
    await execute(stop, deps).catch((error: unknown) => { if (error !== "stop-observed" && error !== 1) throw error; });
    expect(stops).toBe(allowed ? 1 : 0);
    expect(wrappers).toBe(allowed ? 1 : 0);
    expect(exits).toEqual(allowed ? [] : [1]);
    expect(warnings.some(line => line.includes("ocx service status"))).toBe(!allowed);
  }
});

for (const lane of ["Bun entry", "Bun before repair", "Bun before manager", "Node entry", "Node before install"] as const) {
  test(`production ${lane} refresh preserves home refusal over ownership veto`, async () => {
    for (const changed of ["same", "unknown", "foreign"] as const) {
      let home: UpdateServiceHomeAuthority = { kind: "same" }, reads = 0, repairs = 0, imports = 0;
      const warnings: string[] = [];
      const homePolicy = createUpdateServiceHomePolicy(() => home, line => warnings.push(line));
      const isNode = lane.startsWith("Node");
      const vetoAt = lane.endsWith("entry") ? 1 : lane.endsWith("manager") ? 3 : 2;
      const ownership = () => {
        if (++reads !== vetoAt) return { ownership: null, ownershipUnknown: false };
        home = changed === "foreign" ? { kind: "foreign", subject: "a".repeat(64) } : { kind: changed };
        return { ownership: { owner: "desktop", installId: "other" }, ownershipUnknown: false };
      };
      const code = isNode
        ? launcherServiceFunction("refreshBackgroundServiceOrStartDirect")
          + "return refreshBackgroundServiceOrStartDirect();"
        : section(bun, "    if (postInstallPlan.mayRestoreService) {", "    } else if (postInstallPlan.mayStopRuntime) {") + "}";
      const result = await execute(code, {
        homePolicy, readOwnership: ownership, resolvedRuntimeOwnership: async () => { await Promise.resolve(); return ownership(); },
        observeSupervision: () => false, planUpdateRuntimeHandling, postInstallPlan: { mayRestoreService: true },
        console: { log() {}, warn: (line: string) => warnings.push(line), error() {} },
        process: { env: {}, execPath: "fixture" }, postUpdateLauncher: "fixture", authorityLauncher: "fixture", bakePort: 19001,
        mutation: { release() {}, controlEnvironment: () => ({}) }, mutationChildEnvironment: () => ({}),
        capturedListen: { port: 19001, hostname: "127.0.0.1" }, releaseUpdateLease() {},
        serviceRefreshArgs: () => ["service", "repair"], readServiceInstalledFromStatus: () => false,
        moduleIo: {
          service: async () => { imports++; return { serviceReinstallArgs: () => ["service", "repair"] }; },
          reclaim: async () => ({ guardedReclaimListenPort: async () => true }),
        },
        updateChildStdio: () => "inherit", spawnSync: () => { repairs++; return { status: 1 }; },
      });
      expect(reads).toBe(vetoAt);
      expect(repairs).toBe(lane.endsWith("manager") || lane.endsWith("install") ? 1 : 0);
      expect(imports).toBe(isNode || lane.endsWith("entry") ? 0 : 1);
      expect(result).toBe(changed === "same" ? undefined : isNode ? "refused" : 1);
      expect(warnings.some(line => line.includes("ocx service status"))).toBe(changed !== "same");
    }
  });
}

for (const lane of ["Bun", "Node"] as const) test(`production ${lane} final ownership veto preserves home refusal`, async () => {
  for (const changed of ["same", "unknown", "foreign"] as const) {
    let home: UpdateServiceHomeAuthority = { kind: "same" };
    const warnings: string[] = [];
    const homePolicy = createUpdateServiceHomePolicy(() => home, line => warnings.push(line));
    const ownership = () => {
      home = changed === "foreign" ? { kind: "foreign", subject: "a".repeat(64) } : { kind: changed };
      return { ownership: { owner: "desktop" }, ownershipUnknown: false };
    };
    const code = lane === "Bun"
      ? section(bun, "            const fallbackOwnership =", "            console.warn(\n              serviceRefreshed")
      : section(launcherServiceSource, "        const supervision = observeSupervision();\n        const nowOwned =", "        // #7043: the manager first.");
    const result = await execute(code + 'return "continued";', {
      homePolicy, readOwnership: ownership, resolvedRuntimeOwnership: async () => { await Promise.resolve(); return ownership(); },
      observeSupervision: () => false, planUpdateRuntimeHandling, console: { warn: (line: string) => warnings.push(line) },
    });
    expect(result).toBe(changed === "same" ? undefined : lane === "Bun" ? 1 : "refused");
    expect(warnings.some(line => line.includes("ocx service status"))).toBe(changed !== "same");
  }
});

for (const site of ["entry", "reacquire"] as const) test(`production worker ${site} ownership veto preserves home refusal`, async () => {
  const leaseSource = readFileSync(repoPath("src/update/restart-ownership.ts"), "utf8");
  const helpers = section(leaseSource, "export function updateRestartVeto(", "/**\n * The lease boundary").replace("export ", "")
    + "const REACQUIRE_WAIT_MS = 10000;"
    + leaseSource.slice(leaseSource.indexOf("export async function runUpdateRestartWithOwnershipLease<")).replace("export ", "");
  const refuse = section(worker, "    const refuseWorkerHome = () => {", "    if (!homePolicy.packageOnly &&");
  const gate = site === "entry"
    ? section(worker, '      if (outcome.kind === "veto")', "      if (!outcome.value)")
    : section(worker, "  const restartVeto = io.reacquireForDirectStartFn?.();", "  const pid = (io.readPidFn");
  for (const changed of ["same", "unknown", "foreign"] as const) {
    let home: UpdateServiceHomeAuthority = { kind: "same" }, reads = 0, status = "running", refused = false;
    const homePolicy = createUpdateServiceHomePolicy(() => home, () => { refused = true; status = "failed"; });
    const resolveOwnership = () => {
      if (site === "reacquire" && ++reads === 1) return { kind: "none" };
      home = changed === "foreign" ? { kind: "foreign", subject: "a".repeat(64) } : { kind: changed };
      return { kind: "owned", ownership: { owner: "desktop" } };
    };
    const code = site === "entry"
      ? helpers + refuse + 'const outcome = await runUpdateRestartWithOwnershipLease(resolveOwnership, async () => { throw Error("unexpected restart"); });'
        + gate
      : helpers + "return runUpdateRestartWithOwnershipLease(resolveOwnership, async lease => { const io = { reacquireForDirectStartFn: lease.reacquireForDirectStart };"
        + gate + "});";
    await execute(code, {
      homePolicy, resolveOwnership, createSupervisionLatch, planUpdateRuntimeHandling,
      inspectDesktopSupervision: () => ({ kind: "none" }),
      acquireOwnershipMutationLease: () => ({ token: "fixture", release() {} }), serviceStatePaths: () => [],
      process: { env: {} }, OWNERSHIP_MUTATION_LEASE_TOKEN_ENV: "fixtureLease", job: {},
      updateJob: (_job: object, patch: { status?: string }) => { if (patch.status) status = patch.status; },
      trayWasRunning: false, activeLauncherVerified: true, homeRefusal: "fixture refusal",
    });
    expect(refused).toBe(changed !== "same");
    expect(status).toBe(changed === "same" ? "succeeded" : "failed");
  }
});
