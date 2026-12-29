import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useRollbackProxy } from "../helpers/update-rollback-proxy";

describe.skipIf(process.platform === "win32")("with real proxies", () => {
  let scopeDir: string, live: string, staged: string, updateDir: string;
  const { writePackage, versionOf, health, until, launch, journalPhase, serve, stopsIn } = useRollbackProxy(current => {
    ({ scopeDir, live, staged } = current);
    updateDir = join(current.isolated.env.OPENCODEX_HOME!, "update");
  });

  test.each([
    ["", ["update"]],
    [", also for an orchestrated update", ["update", "--yes", "--json"]],
  ] as const)("an installed package that changes after the stop is served again before the update prepares anew%s", async (_mode, args) => {
    writePackage(live, "1.0.0", '"absent"');
    writePackage(staged, "2.0.0", '"absent"');
    const launcher = join(live, "bin", "ocx.mjs"), source = readFileSync(launcher, "utf8"), seam = "const swapPrepared = async handoff => {";
    expect(source.split(seam)).toHaveLength(2);
    // Another installer writes into the package once, between the stop and the swap.
    writeFileSync(launcher, source.replace(seam, () => seam + '\n          if (!globalThis.fixtureChanged) { globalThis.fixtureChanged = true; (await import("node:fs")).writeFileSync(join(packageDir, "changed.txt"), "x"); }'));
    const pid = await serve("1.0.0");
    const run = launch(...args);
    expect(run.status, run.output).toBe(0);
    expect(run.output).toContain("restarting the previous version directly");
    expect(run.output).toContain("Preparing again: the installed package changed after the update was prepared");
    expect(stopsIn(run.output)).toBe(2);
    if (args.length > 1) expect(run.output).toContain('"applied":true');
    if (args.length > 1) expect(run.output).toContain('"restarted":true');
    expect(() => process.kill(pid, 0)).toThrow();
    expect(versionOf(live)).toBe("2.0.0");
    expect((await health())?.version).toBe("2.0.0");
    expect(await until(() => journalPhase() === "committed"), run.output).toBe(true);
    expect(existsSync(join(scopeDir, ".ocx-lkg-1.0.0", "changed.txt"))).toBe(true);
    expect(readdirSync(scopeDir).filter(name => name.startsWith(".ocx-staging-"))).toEqual([]);
  }, 180_000);

  test("a stop-abort settles update/journal.json to cancelled instead of leaving pre_snapshot", async () => {
    writePackage(live, "1.0.0", '"absent"');
    writePackage(staged, "2.0.0", '"absent"');
    const pid = await serve("1.0.0");
    // Fail the pre-update `ocx stop` child while leaving the live proxy running.
    const launcher = join(live, "bin", "ocx.mjs");
    const source = readFileSync(launcher, "utf8");
    const seam = 'const stopArgs = [launcher, "stop"];';
    expect(source.split(seam)).toHaveLength(2);
    writeFileSync(launcher, source.replace(seam, () => 'const stopArgs = ["-e", "process.exit(1)"];'));
    const run = launch("update");
    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain("could not stop the running proxy");
    const journalPath = join(updateDir, "journal.json");
    const lockPath = join(updateDir, "journal.lock");
    expect(existsSync(journalPath), run.output).toBe(true);
    expect(journalPhase()).toBe("cancelled");
    expect(existsSync(lockPath), run.output).toBe(false);
    expect(versionOf(live)).toBe("1.0.0");
    expect((await health())?.version).toBe("1.0.0");
    expect(() => process.kill(pid, 0)).not.toThrow();
  }, 120_000);

  test("an orchestrated update does not stop a proxy that the service manager started first", async () => {
    writePackage(live, "1.0.0", '"absent"');
    writePackage(staged, "2.0.0", '"absent"');
    const launcher = join(live, "bin", "ocx.mjs"), seam = "const swapPrepared = async handoff => {";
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
    await serve("1.0.0");
    const run = launch("update", "--yes", "--json");
    expect(run.output).toContain("fixture: other proxy live");
    expect(run.status, run.output).toBe(10);
    expect(run.output).toContain('"applied":false');
    expect(run.output).toContain("plan-changed");
    // Refused before the second download.
    expect(run.output.split("in .ocx-staging-").length - 1).toBe(1);
    expect(stopsIn(run.output)).toBe(1);
    expect(versionOf(live)).toBe("1.0.0");
    expect((await health())?.version).toBe("1.0.0");
    expect(readdirSync(scopeDir).filter(name => name.startsWith(".ocx-staging-"))).toEqual([]);
  }, 180_000);
});
