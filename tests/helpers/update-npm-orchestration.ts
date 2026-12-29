import { expect } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, watch, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { repoPath } from "./repo-root";
import { NPM_STUB_SOURCE } from "./npm-registry-stub";
import { copyRuntimeDependencies, copyUpdateRuntime } from "./update-runtime-tree";
import { encodeOrchestratedExpect, issueOrchestratedResultCapability } from "../../src/update/orchestrated-session.mjs";
import { createUpdatePlanToken } from "../../src/update/orchestrated-token.mjs";
import { inspectUpdateMarker, inspectUpdateSyncMutex, tryAcquireUpdateSyncMutex } from "../../src/update/sync-update-mutex.mjs";
import { isUpdateInFlight } from "../../src/update/sync-update-mutex";

// These scenarios run sequentially in one disposable home. Simulate the bound
// passing only after the fixture worker and recorded installer have settled.
export function expireFixtureFence(home: string) {
  const path = join(home, "update-orchestrated.json"), marker = JSON.parse(readFileSync(path, "utf8"));
  expect(["failed", "installed", "refused"]).toContain(marker.phase);
  expect(inspectUpdateSyncMutex(home)).toBe("free");
  if (marker.fenceUntil === undefined) { expect(inspectUpdateMarker(home)).toBe("free"); return; }
  expect(inspectUpdateMarker(home, { now: () => marker.fenceUntil })).toBe("free");
  marker.fenceUntil = marker.startedAt;
  writeFileSync(path, JSON.stringify(marker));
}

export function expectSyncAdmission(pkg: string, cwd: string, env: Record<string, string | undefined>, admitted: boolean) {
  const sync = spawnSync(process.execPath, [join(pkg, "src/cli/index.ts"), "sync", "--local-only", "--expect-link", "lnk_0000000000000000"],
    { cwd, env, encoding: "utf8", timeout: 30000 });
  // A disconnected-link refusal is reached only after the update guard admits sync.
  expect({ status: sync.status, stderr: sync.stderr }).toMatchObject({ status: admitted ? 5 : 7 });
}

/** Each case owns a fresh npm installation, its update lease and the original child deadline. */
export async function runNpmOrchestration(scenario: "child admission" | "parent apply" | "parent uncertainty"): Promise<void> {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-node-pin-")));
  const home = join(root, "home"), pkg = join(root, "lib/node_modules/@bitkyc08/opencodex"), path = join(root, "path");
  const result = join(root, "result.json"), log = join(root, "npm.log"), cache = join(root, "cache");
  mkdirSync(home); mkdirSync(path); mkdirSync(cache); mkdirSync(pkg, { recursive: true });
  try {
    copyUpdateRuntime(pkg);
    const launcher = join(pkg, "bin/ocx.mjs");
    const originalLauncher = readFileSync(launcher, "utf8");
    writeFileSync(launcher, originalLauncher.replace("#!/usr/bin/env node\n", `#!/usr/bin/env node\nif (process.env.OCX_UPDATE_ORCHESTRATED_CHILD === '1' && process.env.OCX_FIXTURE_EXIT_EFFECT) {\n  const once = process.once.bind(process);\n  process.once = function(event, listener) {\n    const result = once(event, listener);\n    if (event === 'exit') once('exit', () => {\n      const fs = requireFixtureFs;\n      const output = process.argv[process.argv.indexOf('--orchestrated-result') + 1];\n      if (process.env.OCX_FIXTURE_EXIT_EFFECT === 'missing') fs.unlinkSync(output);\n      if (process.env.OCX_FIXTURE_EXIT_EFFECT === 'damage') fs.unlinkSync(process.env.OCX_FIXTURE_PKG + '/src/cli/index.ts');\n    });\n    return result;\n  };\n}\nimport * as requireFixtureFs from 'node:fs';\n`));
    const timedLauncher = readFileSync(launcher, "utf8").replace("import * as requireFixtureFs from 'node:fs';", `import * as requireFixtureFs from 'node:fs';
if (process.env.OCX_FIXTURE_OVERRUN === '1' && process.argv.includes('--yes')) {
  const start = globalThis.setTimeout, clear = globalThis.clearTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms < 800000) return start(fn, ms, ...args);
    const state = { watcher: null, timer: null };
    state.watcher = requireFixtureFs.watch(process.env.OPENCODEX_HOME, () => {
      try {
        const marker = JSON.parse(requireFixtureFs.readFileSync(process.env.OPENCODEX_HOME + '/update-orchestrated.json'));
        if (marker.phase === 'mutating') { state.watcher.close(); clear(state.timer); fn(...args); }
      } catch (error) {
        // The marker is published by atomic rename: only absence or a not-yet-JSON read is expected here.
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
      }
    });
    state.timer = start(() => { state.watcher.close(); fn(...args); }, 15000);
    return state;
  };
  globalThis.clearTimeout = handle => {
    if (handle && handle.watcher) { handle.watcher.close(); clear(handle.timer); }
    else clear(handle);
  };
}`);
    const supervisedLauncher = timedLauncher.replace('markerPath: join(configDir(), "update-orchestrated.json"), authorizeMutation:',
      'markerPath: join(configDir(), "update-orchestrated.json"), timeoutMs: process.env.OCX_FIXTURE_TIMEOUT ? 1000 : 180000, authorizeMutation:');
    if (supervisedLauncher === timedLauncher) throw new Error("installer timeout injection point missing");
    // A new version that turns out incomplete once it is in place has to be rolled back.
    const breakingLauncher = supervisedLauncher.replace("deps: adapter.deps,", `deps: { rename(from, to) {
              adapter.deps.rename(from, to);
              if (process.env.OCX_FIXTURE_ROLLBACK === "1" && to === packageDir && from.includes(".ocx-staging-")) requireFixtureFs.unlinkSync(join(to, "bin/ocx.mjs"));
            } },`);
    if (breakingLauncher === supervisedLauncher) throw new Error("rollback injection point missing");
    // The staged package changes between the two moves, so the swap is undone. The next question then gets a no.
    const driftingLauncher = breakingLauncher.replace("deps: { rename(from, to) {", `deps: { ...adapter.deps, rename(from, to) {
              if (process.env.OCX_FIXTURE_DRIFT === "1" && !globalThis.fixtureDrifted && to === packageDir) { globalThis.fixtureDrifted = true; requireFixtureFs.appendFileSync(join(from, "README-drift"), "x"); }`)
      .replace("const observed = observeIdentity();", "if (globalThis.fixtureDrifted) return false;\n          const observed = observeIdentity();");
    if (driftingLauncher.split("fixtureDrifted").length !== 4) throw new Error("drift injection point missing");
    writeFileSync(launcher, driftingLauncher);
    const manifest = JSON.parse(readFileSync(repoPath("package.json"), "utf8")); manifest.version = "2.0.0";
    writeFileSync(join(pkg, "package.json"), JSON.stringify(manifest));
    copyRuntimeDependencies(pkg);
    writeFileSync(join(home, "config.json"), JSON.stringify({ port: 1 }));
    const executable = Bun.which("node"); if (!executable) throw new Error("Node required");
    const node = spawnSync(executable, ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim();
    if (!node || !node.startsWith("/")) throw new Error("Node executable is not an absolute path");
    writeFileSync(join(path, "npm"), `#!${node}\n${NPM_STUB_SOURCE}const fs=require('node:fs'), p=require('node:path'), a=process.argv.slice(2);\nfs.appendFileSync(process.env.OCX_FIXTURE_LOG,JSON.stringify({args:a,capability:process.env.OCX_UPDATE_RESULT_CAPABILITY??null,outcome:JSON.parse(fs.readFileSync(process.env.OCX_FIXTURE_RESULT))})+'\\n');\nif(stubRegistry(a,'2.1.0')) process.exit(0);\nif(a[0]==='config') console.log(process.env.OCX_FIXTURE_CACHE);\nelse if(a[0]==='view') console.log(a.includes('dist.integrity')?'sha512-YWJj':(process.env.OCX_FIXTURE_MOVED==='1' && a.some(x=>x.endsWith('@2.1.0'))?'2.2.0':'2.1.0'));\nelse if(a[0]==='install'){while(Date.now()<=Number(process.env.OCX_FIXTURE_WAIT_UNTIL??0))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50);const s=stubPrefix(a),d=p.join(s,'node_modules/@bitkyc08/opencodex');fs.cpSync(process.env.OCX_FIXTURE_PKG,d,{recursive:true,mode:fs.constants.COPYFILE_FICLONE});const m=JSON.parse(fs.readFileSync(p.join(d,'package.json')));m.version='2.1.0';fs.writeFileSync(p.join(d,'package.json'),JSON.stringify(m));stubCommitLock(a);}\nelse process.exit(90);\n`);
    chmodSync(join(path, "npm"), 0o755);
    const npmScript = join(path, "npm"), npmSource = readFileSync(npmScript, "utf8");
    const npmTimed = npmSource.replace("const s=stubPrefix(a)", "if(process.env.OCX_FIXTURE_TIMEOUT==='1'){const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(process.env.OCX_FIXTURE_DESCENDANT,String(c.pid));setInterval(()=>{},1000);return;}const s=stubPrefix(a)");
    if (npmTimed === npmSource) throw new Error("installer fixture injection point missing");
    writeFileSync(npmScript, npmTimed);
    const token = createUpdatePlanToken({ currentVersion: "2.0.0", targetVersion: "2.1.0", installer: "npm", cliRoot: pkg, servingRoot: null, runtimeOwner: "none", runtime: null });
    const env = { ...process.env, HOME: root, USERPROFILE: root, OPENCODEX_HOME: home, CODEX_HOME: join(root, "codex"),
      OCX_TEST_HOME_GUARD: "1", OCX_REAL_HOME: process.env.OCX_REAL_HOME ?? homedir(), OCX_UPDATE_ORCHESTRATED_CHILD: "1",
      OPENCODEX_BUN_PATH: process.execPath, PATH: path, OCX_FIXTURE_LOG: log, OCX_FIXTURE_CACHE: cache, OCX_FIXTURE_PKG: pkg, OCX_FIXTURE_RESULT: result };
    const backup = join(root, "lib/node_modules/@bitkyc08/.ocx-backup-sync/opencodex");
    mkdirSync(backup, { recursive: true });
    writeFileSync(join(backup, "package.json"), JSON.stringify({ version: "1.9.0" }));
    const update = tryAcquireUpdateSyncMutex(home, "update");
    if (update.kind !== "acquired") throw new Error("fixture update mutex unavailable");
    try {
      const blockedSync = spawnSync(node, [launcher, "sync", "--local-only"], { cwd: root, env, encoding: "utf8", timeout: 30000 });
      expect({ status: blockedSync.status, stderr: blockedSync.stderr }).toMatchObject({ status: 7, stderr: expect.stringContaining("update-in-flight") });
      expect(existsSync(join(backup, "package.json"))).toBe(true);
      expect(JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version).toBe("2.0.0");
    } finally { update.release(); }
    if (scenario !== "child admission") {
      rmSync(backup, { recursive: true });
      // The fake npm logger reads this even during the parent’s pre-child plan.
      writeFileSync(result, JSON.stringify({ phase: "preflight" }));
    }
    const run = (planToken: string, deadline?: number, rollback = false, extra: Record<string, string> = {}) => {
      const encoded = encodeOrchestratedExpect({ home, cliRoot: pkg, servingRoot: null, runtimePid: null, planToken });
      const args = [join(pkg, "bin/ocx.mjs"), "update", "--version", "2.1.0", "--orchestrated-expect", encoded, "--orchestrated-result", result];
      if (deadline) args.push("--not-after", String(deadline));
      rmSync(result, { force: true });
      const { capability } = issueOrchestratedResultCapability(result);
      return spawnSync(node, args, { cwd: root, env: { ...env, OCX_UPDATE_RESULT_CAPABILITY: capability, OCX_FIXTURE_ROLLBACK: rollback ? "1" : "0", OCX_FIXTURE_WAIT_UNTIL: String(deadline ?? 0), ...extra }, encoding: "utf8", timeout: 30000 });
    };
    const encoded = encodeOrchestratedExpect({ home, cliRoot: pkg, servingRoot: null, runtimePid: null, planToken: token });
    const descendant = join(root, "installer-descendant");
    const parentArgs = [join(pkg, "bin/ocx.mjs"), "update", "--yes", "--json", "--tag", "preview"];
    const parentEnv = { ...env, OCX_UPDATE_ORCHESTRATED_CHILD: "0" };
    const parent = (extraEnv = {}) => spawnSync(node, parentArgs, { cwd: root, env: { ...parentEnv, ...extraEnv }, encoding: "utf8", timeout: 30000 });
    if (scenario === "child admission") {
      const { capability } = issueOrchestratedResultCapability(result);
      const timeout = spawnSync(node, [launcher, "update", "--version", "2.1.0", "--orchestrated-expect", encoded, "--orchestrated-result", result], {
        cwd: root, env: { ...env, OCX_UPDATE_RESULT_CAPABILITY: capability, OCX_FIXTURE_TIMEOUT: "1", OCX_FIXTURE_DESCENDANT: descendant }, encoding: "utf8", timeout: 30000,
      });
      expect({ status: timeout.status, stderr: timeout.stderr }).toMatchObject({ status: 1 });
      expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject({ phase: "failed", terminationConfirmed: false });
      expect(() => process.kill(Number(readFileSync(descendant, "utf8")), 0)).toThrow();
      expect(isUpdateInFlight(home)).toBe(true);
      expectSyncAdmission(pkg, root, env, false);
      expireFixtureFence(home);
      rmSync(result); rmSync(log);
      const unauthorized = spawnSync(node, [join(pkg, "bin/ocx.mjs"), "update", "--version", "2.1.0", "--orchestrated-expect", encoded, "--orchestrated-result", result], {
        cwd: root, env: { ...env, OCX_UPDATE_ORCHESTRATED_CHILD: "0" }, encoding: "utf8", timeout: 30000,
      });
      expect(unauthorized.status).toBe(64); expect(existsSync(result)).toBe(false); expect(existsSync(log)).toBe(false);
      const holder = tryAcquireUpdateSyncMutex(home, "sync");
      expect(holder.kind).toBe("acquired");
      try { expect(run(token).status).toBe(10); expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject({ phase: "refused", error: "sync-in-progress" }); }
      finally { if (holder.kind === "acquired") holder.release(); }
      const deadline = run(token, 1);
      expect({ status: deadline.status, stderr: deadline.stderr }).toMatchObject({ status: 10 });
      expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject({ phase: "refused", error: "deadline-passed" });
      const changed = run("a".repeat(43));
      expect({ status: changed.status, stderr: changed.stderr }).toMatchObject({ status: 10 });
      expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject({ phase: "refused", error: "plan-changed" });
      expect(JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version).toBe("2.0.0");
      expect(readFileSync(log, "utf8")).not.toContain('"install"');
      // The deadline passes during the download. The question before the stop then ends the update and removes its stage.
      const stages = () => readdirSync(join(pkg, "..")).filter(name => name.startsWith(".ocx-staging-"));
      // The installer that was killed above could not be confirmed gone, so its folder stays.
      const kept = stages();
      expect(kept).toHaveLength(1);
      const overtaken = run(token, Date.now() + 8_000);
      expect({ status: overtaken.status, stderr: overtaken.stderr }).toMatchObject({ status: 10, stderr: expect.not.stringContaining("outcome write failed") });
      expect(readFileSync(log, "utf8")).toContain('"install"');
      expect(JSON.parse(readFileSync(result, "utf8"))).toMatchObject({ phase: "refused", error: "deadline-passed" });
      expect(JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version).toBe("2.0.0");
      expect(stages()).toEqual(kept);
      expect(isUpdateInFlight(home)).toBe(false);
      const undone = run(token, undefined, false, { OCX_FIXTURE_DRIFT: "1" });
      expect({ status: undone.status, stderr: undone.stderr }).toMatchObject({ status: 10 });
      expect(undone.stdout).toContain("Preparing again");
      expect(JSON.parse(readFileSync(result, "utf8"))).toEqual({ phase: "refused", error: "plan-changed", rollbackPerformed: true });
      expect(JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version).toBe("2.0.0");
      expect(stages()).toEqual(kept);
      const rolledBack = run(token, undefined, true);
      expect({ status: rolledBack.status, stdout: rolledBack.stdout, stderr: rolledBack.stderr }).toMatchObject({ status: 1 });
      expect(JSON.parse(readFileSync(result, "utf8"))).toEqual({ phase: "failed", rollbackPerformed: true });
      expect(JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version).toBe("2.0.0");
      expireFixtureFence(home);
      const updated = run(token);
      expect({ status: updated.status, stdout: updated.stdout, stderr: updated.stderr }).toMatchObject({ status: 0 });
      // Nothing ran, so nothing has served yet. The first proxy that does commits the attempt.
      const committed = JSON.parse(readFileSync(join(home, "update", "journal.json"), "utf8"));
      expect(committed).toMatchObject({ phase: "swapped", manager: "npm", to: { root: pkg, version: "2.1.0" } });
      expect(existsSync(join(committed.from.root, "package.json"))).toBe(true);
      expect(JSON.parse(readFileSync(result, "utf8"))).toEqual({ phase: "installed", activeRoot: pkg, attempt: committed.attempt });
      const finalMarker = JSON.parse(readFileSync(join(home, "update-orchestrated.json"), "utf8"));
      expect(finalMarker.fenceUntil).toBeUndefined();
      expect(finalMarker.installerPid).toBeUndefined();
      expect(finalMarker.installerStartTime).toBeUndefined();
      expect(finalMarker.installerPgid).toBeUndefined();
      expect(isUpdateInFlight(home)).toBe(false);
      expectSyncAdmission(pkg, root, env, true);
      expect(JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version).toBe("2.1.0");
      expect(readFileSync(log, "utf8")).toContain("@bitkyc08/opencodex@2.1.0");
      const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
      // The child takes the result capability out of its environment before any probe or installer runs.
      expect(calls.length).toBeGreaterThan(0); expect(calls.filter(call => call.capability !== null)).toEqual([]);
      expect(calls.find(call => call.args[0] === "view").outcome.phase).toBe("preflight");
      expect(calls.some(call => call.args[0] === "view" && call.args.includes("dist.integrity") && call.args.includes("@bitkyc08/opencodex@2.1.0"))).toBe(true);
      expect(calls.find(call => call.args[0] === "install").outcome.phase).toBe("mutating");
      // The view resolves the exact version and the shallow install uses the pinned stage lockfile directly (no npm pack).
      expect(calls.some(call => call.args[0] === "view" && call.args.includes("dist.tarball") && call.args.includes("@bitkyc08/opencodex@2.1.0"))).toBe(true);
      expect(calls.some(call => call.args[0] === "pack")).toBe(false);
      expect(calls.find(call => call.args[0] === "install").args).toEqual(expect.arrayContaining(["--install-strategy=shallow", "--package-lock", "--ignore-scripts", "--no-strict-allow-scripts"]));
      expect(calls.find(call => call.args[0] === "rebuild").args).toEqual(expect.arrayContaining(["rebuild", "bun", "--no-ignore-scripts", "--no-strict-allow-scripts"]));
      const installs = calls.filter(call => call.args[0] === "install").length;
      expireFixtureFence(home);
      const current = run(token);
      expect({ status: current.status, stderr: current.stderr }).toMatchObject({ status: 0 });
      expect(JSON.parse(readFileSync(result, "utf8"))).toEqual({ phase: "preflight" });
      expect(readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(call => call.args[0] === "install")).toHaveLength(installs);
    }
    if (scenario === "parent apply") {
      const parentTimeout = parent({ OCX_FIXTURE_TIMEOUT: "1", OCX_FIXTURE_DESCENDANT: descendant });
      expect({ status: parentTimeout.status, stderr: parentTimeout.stderr }).toMatchObject({ status: 12 });
      expect(JSON.parse(parentTimeout.stdout)).toMatchObject({ applied: false, error: "installer-termination-unconfirmed" });
      expect(isUpdateInFlight(home)).toBe(true);
      expireFixtureFence(home);
      const sync = tryAcquireUpdateSyncMutex(home, "sync");
      expect(sync.kind).toBe("acquired");
      try { const blocked = parent(); expect(blocked.status).toBe(10); expect(JSON.parse(blocked.stdout).error).toBe("sync-in-progress"); }
      finally { if (sync.kind === "acquired") sync.release(); }
      const parentRollback = parent({ OCX_FIXTURE_ROLLBACK: "1" });
      expect({ status: parentRollback.status, stderr: parentRollback.stderr }).toMatchObject({ status: 11 });
      expect(JSON.parse(parentRollback.stdout)).toMatchObject({ rolledBack: true, applied: false });
      expireFixtureFence(home);
      const parentApplied = parent({ OCX_FIXTURE_MOVED: "1" });
      expect({ status: parentApplied.status, stderr: parentApplied.stderr }).toMatchObject({ status: 0 });
      expect(JSON.parse(parentApplied.stdout)).toMatchObject({ applied: true, toVersion: "2.1.0" });
      expect(readFileSync(log, "utf8")).toContain("@bitkyc08/opencodex@2.1.0");
      expect(readFileSync(log, "utf8")).toContain("@bitkyc08/opencodex@preview");
      expect(readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(call => call.capability !== null)).toEqual([]);
      expireFixtureFence(home);
    }
    if (scenario === "parent uncertainty") {
      const resetVersion = () => {
        const m = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")); m.version = "2.0.0";
        writeFileSync(join(pkg, "package.json"), JSON.stringify(m));
      };
      resetVersion();
      const overrun = spawnSync(node, parentArgs, { cwd: root, env: { ...parentEnv, OCX_FIXTURE_OVERRUN: "1" },
        encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "ignore"] });
      expect(overrun.status).toBe(12);
      expect(JSON.parse(overrun.stdout).error).toBe("overrun");
      const marker = JSON.parse(readFileSync(join(home, "update-orchestrated.json"), "utf8"));
      expect(marker.phase).toBe("mutating");
      expect(() => process.kill(marker.pid, 0)).not.toThrow();
      expect(isUpdateInFlight(home)).toBe(true);
      await new Promise<void>((resolveDone, rejectDone) => {
        const timer = setTimeout(() => { observer.close(); rejectDone(new Error("fixture child did not finish")); }, 30000);
        const check = () => {
          const current = JSON.parse(readFileSync(join(home, "update-orchestrated.json"), "utf8"));
          if (["installed", "failed", "refused"].includes(current.phase) && inspectUpdateSyncMutex(home) === "free") {
            clearTimeout(timer); observer.close(); resolveDone();
          }
        };
        const observer = watch(home, check);
        check();
      });
      expireFixtureFence(home);
      resetVersion();
      const missing = parent({ OCX_FIXTURE_EXIT_EFFECT: "missing" });
      expect({ status: missing.status, stderr: missing.stderr }).toMatchObject({ status: 12 });
      expect(JSON.parse(missing.stdout).error).toBe("outcome-unverified");
      expireFixtureFence(home);
      resetVersion();
      const damaged = parent({ OCX_FIXTURE_EXIT_EFFECT: "damage" });
      expect({ status: damaged.status, stderr: damaged.stderr }).toMatchObject({ status: 12 });
      expect(JSON.parse(damaged.stdout)).toMatchObject({ error: "install-unverified", applied: false });
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}
