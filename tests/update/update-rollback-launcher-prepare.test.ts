/**
 * The published launcher's pre-stop prepare, checksum, stop-abort, and re-prepare paths with real proxies.
 * Split from tests/update/update-rollback-launcher.test.ts so each file stays well inside a macOS CI batch.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NPM_STUB_SOURCE } from "../helpers/npm-registry-stub";
import { PKG, stopsIn, until, useRollbackLauncherProxy, versionOf, writePackage } from "../helpers/update-rollback-launcher";

describe.skipIf(process.platform === "win32")("with real proxies", () => {
  const ctx = useRollbackLauncherProxy();

  test("a staged version that cannot run its service check never replaces the live one", async () => {
    writePackage(ctx.live, "1.0.0", 'launcherPath.includes(".ocx-staging-") ? "unknown" : "absent"');
    writePackage(ctx.staged, "2.0.0", '"absent"');
    ctx.launch("ensure");
    expect(await until(async () => (await ctx.health())?.version === "1.0.0")).toBe(true);
    const serving = () => JSON.parse(readFileSync(join(ctx.isolated.env.OPENCODEX_HOME!, "runtime-port.json"), "utf8")).pid as number;
    const before = serving();
    const run = ctx.launch("update");
    expect(run.status, run.output).toBe(1);
    expect(run.output).not.toContain("Stopping the running proxy");
    expect(run.output).toContain("the staged version could not run its own service check");
    expect(versionOf(ctx.live)).toBe("1.0.0");
    expect(existsSync(join(ctx.live, "bin", "ocx.mjs"))).toBe(true);
    expect(readdirSync(ctx.scopeDir)).toEqual(["opencodex"]);
    expect((await ctx.health())?.version).toBe("1.0.0");
    expect(serving()).toBe(before);
    expect(() => process.kill(before, 0)).not.toThrow();
  }, 120_000);

  test("a download that does not match the published checksum leaves the same proxy serving", async () => {
    writePackage(ctx.live, "1.0.0", '"absent"');
    writePackage(ctx.staged, "2.0.0", '"absent"');
    const pid = await ctx.serve("1.0.0"), npm = join(ctx.isolated.root, "fake-bin", "npm");
    const original = readFileSync(npm, "utf8");
    const patched = original.replace(
      ' > "$prefix/node_modules/.package-lock.json"',
      ' | sed "s/sha512-[A-Za-z0-9+\\/=]*/sha512-corrupt/" > "$prefix/node_modules/.package-lock.json"',
    );
    expect(patched).not.toBe(original);
    writeFileSync(npm, patched);
    const run = ctx.launch("update");
    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain("aborted before stopping the proxy (verify): the staged package did not record the registry's verified sha512");
    expect(stopsIn(run.output)).toBe(0);
    expect(await ctx.serve("1.0.0")).toBe(pid);
    expect(readdirSync(ctx.scopeDir)).toEqual(["opencodex"]);
  }, 120_000);

  test("a tag that moves after the download is prepared again before the only stop", async () => {
    writePackage(ctx.live, "1.0.0", '"absent"');
    writePackage(ctx.staged, "2.0.0", '"absent"');
    await ctx.serve("1.0.0");
    const asked = join(ctx.isolated.root, "asked");
    writeFileSync(join(ctx.isolated.root, "fake-bin", "npm"), "#!" + ctx.node + "\n" + NPM_STUB_SOURCE + [
      "const p=require('node:path'),a=process.argv.slice(2),asked=" + JSON.stringify(asked) + ",registry=" + JSON.stringify(ctx.staged) + ";",
      "if(a[0]==='view'&&a.includes('dist.tarball')) stubFs.appendFileSync(asked,'x');",
      "const count=stubFs.existsSync(asked)?stubFs.readFileSync(asked,'utf8').length:0,named=(a[1]??'').split('@').pop();",
      "const v=/^\\d/.test(named)?named:count>1?'2.1.0':'2.0.0';",
      "if(stubRegistry(a,v)) process.exit(0);",
      "if(a[0]==='config') console.log(" + JSON.stringify(join(ctx.isolated.root, "cache")) + ");",
      "else if(a[0]==='view') console.log(a.includes('dist.integrity')?'sha512-YWJj':v);",
      "else if(a[0]==='install'){const d=p.join(stubPrefix(a),'node_modules'," + JSON.stringify(PKG) + "),f=p.join(d,'package.json');",
      "stubFs.cpSync(registry,d,{recursive:true,mode:stubFs.constants.COPYFILE_FICLONE});",
      "stubFs.writeFileSync(f,JSON.stringify({...JSON.parse(stubFs.readFileSync(f,'utf8')),version:stubVersion(a)}));stubCommitLock(a);}",
      "else process.exit(1);",
    ].join("\n"));
    const run = ctx.launch("update");
    expect(run.status, run.output).toBe(0);
    expect(run.output).toContain("Preparing again: the registry now names version 2.1.0");
    expect(stopsIn(run.output)).toBe(1);
    expect(run.output.indexOf("Preparing again")).toBeLessThan(run.output.indexOf("Stopping the running proxy"));
    expect(versionOf(ctx.live)).toBe("2.1.0");
    expect((await ctx.health())?.version).toBe("2.1.0");
    expect(readdirSync(ctx.scopeDir).filter(name => name.startsWith(".ocx-staging-"))).toEqual([]);
  }, 120_000);

  test.each([
    ["", ["update"]],
    [", also for an orchestrated update", ["update", "--yes", "--json"]],
  ] as const)("an installed package that changes after the stop is served again before the update prepares anew%s", async (_mode, args) => {
    writePackage(ctx.live, "1.0.0", '"absent"');
    writePackage(ctx.staged, "2.0.0", '"absent"');
    const launcher = join(ctx.live, "bin", "ocx.mjs"), source = readFileSync(launcher, "utf8"), seam = "const swapPrepared = async handoff => {";
    expect(source.split(seam)).toHaveLength(2);
    // Another installer writes into the package once, between the stop and the swap.
    writeFileSync(launcher, source.replace(seam, () => seam + '\n          if (!globalThis.fixtureChanged) { globalThis.fixtureChanged = true; (await import("node:fs")).writeFileSync(join(packageDir, "changed.txt"), "x"); }'));
    const pid = await ctx.serve("1.0.0");
    const run = ctx.launch(...args);
    expect(run.status, run.output).toBe(0);
    expect(run.output).toContain("restarting the previous version directly");
    expect(run.output).toContain("Preparing again: the installed package changed after the update was prepared");
    expect(stopsIn(run.output)).toBe(2);
    if (args.length > 1) expect(run.output).toContain('"applied":true');
    if (args.length > 1) expect(run.output).toContain('"restarted":true');
    expect(() => process.kill(pid, 0)).toThrow();
    expect(versionOf(ctx.live)).toBe("2.0.0");
    expect((await ctx.health())?.version).toBe("2.0.0");
    expect(await until(() => ctx.journalPhase() === "committed"), run.output).toBe(true);
    expect(existsSync(join(ctx.scopeDir, ".ocx-lkg-1.0.0", "changed.txt"))).toBe(true);
    expect(readdirSync(ctx.scopeDir).filter(name => name.startsWith(".ocx-staging-"))).toEqual([]);
  }, 180_000);

  test("a stop-abort settles update/journal.json to cancelled instead of leaving pre_snapshot", async () => {
    writePackage(ctx.live, "1.0.0", '"absent"');
    writePackage(ctx.staged, "2.0.0", '"absent"');
    const pid = await ctx.serve("1.0.0");
    // Fail the pre-update `ocx stop` child while leaving the live proxy running.
    const launcher = join(ctx.live, "bin", "ocx.mjs");
    const source = readFileSync(launcher, "utf8");
    const seam = 'const stopArgs = [launcher, "stop"];';
    expect(source.split(seam)).toHaveLength(2);
    writeFileSync(launcher, source.replace(seam, () => 'const stopArgs = ["-e", "process.exit(1)"];'));
    const run = ctx.launch("update");
    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain("could not stop the running proxy");
    const journalPath = join(ctx.isolated.env.OPENCODEX_HOME!, "update", "journal.json");
    const lockPath = join(ctx.isolated.env.OPENCODEX_HOME!, "update", "journal.lock");
    expect(existsSync(journalPath), run.output).toBe(true);
    expect(ctx.journalPhase()).toBe("cancelled");
    expect(existsSync(lockPath), run.output).toBe(false);
    expect(versionOf(ctx.live)).toBe("1.0.0");
    expect((await ctx.health())?.version).toBe("1.0.0");
    expect(() => process.kill(pid, 0)).not.toThrow();
  }, 120_000);

  test("an orchestrated update does not stop a proxy that the service manager started first", async () => {
    writePackage(ctx.live, "1.0.0", '"absent"');
    writePackage(ctx.staged, "2.0.0", '"absent"');
    const launcher = join(ctx.live, "bin", "ocx.mjs"), seam = "const swapPrepared = async handoff => {";
    const starting = "restarting the previous version directly.`);";
    let source = readFileSync(launcher, "utf8");
    expect(source.split(seam)).toHaveLength(2);
    expect(source.split(starting)).toHaveLength(2);
    source = source.replace(seam, () => seam + '\n          if (!globalThis.fixtureChanged) { globalThis.fixtureChanged = true; (await import("node:fs")).writeFileSync(join(packageDir, "changed.txt"), "x"); }');
    source = source.replace(/^import /m, () => 'import { spawn as spawnOtherProxy } from "node:child_process";\nimport ');
    // After the last question whether a proxy runs, and before this update starts one.
    source = source.replace(starting, () => starting + `
      releaseUpdateLease();
      spawnOtherProxy(process.execPath, [postUpdateLauncher, "start", "--port", String(bakePort)], {
        detached: true, stdio: "ignore", env: { ...process.env, OCX_SERVICE: "1", OCX_SERVICE_MANAGED: "1" } }).unref();
      for (let i = 0; i < 300 && currentPackageRuntimeLiveness() !== "live"; i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      console.log("fixture: other proxy " + currentPackageRuntimeLiveness());`);
    writeFileSync(launcher, source);
    await ctx.serve("1.0.0");
    const run = ctx.launch("update", "--yes", "--json");
    expect(run.output).toContain("fixture: other proxy live");
    expect(run.status, run.output).toBe(10);
    expect(run.output).toContain('"applied":false');
    expect(run.output).toContain("plan-changed");
    // Refused before the second download.
    expect(run.output.split("in .ocx-staging-").length - 1).toBe(1);
    expect(stopsIn(run.output)).toBe(1);
    expect(versionOf(ctx.live)).toBe("1.0.0");
    expect((await ctx.health())?.version).toBe("1.0.0");
    expect(readdirSync(ctx.scopeDir).filter(name => name.startsWith(".ocx-staging-"))).toEqual([]);
  }, 180_000);
});
