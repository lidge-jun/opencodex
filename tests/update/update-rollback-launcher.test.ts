/**
 * The published launcher's whole npm update, with a stub npm and a disposable home. The proxies are
 * real processes: only what npm would download and the host's service registration are replaced.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { createIsolatedTestEnvironment } from "../../scripts/test";
import { planUpdateRuntimeHandling } from "../../src/update/runtime-ownership.mjs";
import { createUpdateServiceHomePolicy } from "../../src/update/service-home-policy.mjs";
import { decidePostStopUpdate } from "../../src/update/stop-decision.mjs";
import { windowsTrayStopConfirmed } from "../../src/update/tray-update-plan.mjs";
import { repoPath } from "../helpers/repo-root";
import { NPM_STUB_SOURCE, npmStubCases, npmStubInstallCase } from "../helpers/npm-registry-stub";
import { copyRuntimeDependencies, copyUpdateRuntime } from "../helpers/update-runtime-tree";
import { updateSourceFunction } from "../helpers/update-source-body";
import { runLauncherUpdateStartup } from "../../src/update/launcher-update-flow.mjs";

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
  copyRuntimeDependencies(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ ...JSON.parse(readFileSync(repoPath("package.json"), "utf8")), version }));
  const patch = (file: string, from: string, to: string) => {
    const path = join(dir, file), source = readFileSync(path, "utf8");
    if (source.split(from).length !== 2) throw new Error(`fixture seam changed: ${file}: ${from}`);
    writeFileSync(path, source.replace(from, () => to));
  };
  // This host's real service registration must not decide the outcome.
  patch("bin/ocx.mjs", "function readNodeUpdateHome(launcherPath, requireLegacy = false) {", `function readNodeUpdateHome(launcherPath, requireLegacy = false) {\n  return { kind: ${homeKind} };`);
  patch("src/update/launcher-service-flow.mjs", "const UPDATE_RECOVERY_READY_MS = 30_000;", "const UPDATE_RECOVERY_READY_MS = 12_000;");
  patch("src/update/backup-confirmation.ts", "CONFIRMATION_INTERVAL_MS = 5_000", "CONFIRMATION_INTERVAL_MS = 500");
}

const hostControl = () => join(isolated.root, "host-control.log");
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

/** The check before the stop starts the new version with --version, so only a real start may fail. */
const CRASH = 'if (process.argv.includes("--version")) { console.log("opencodex v2.0.0"); process.exit(0); } ';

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
${npmStubCases("2.0.0")}
  config) echo '${join(root, "cache")}' ;;
${npmStubInstallCase(staged)}
  *) exit 1 ;;
esac
`);
    chmodSync(join(root, "fake-bin", "npm"), 0o755);
    // The host's service manager addresses the developer's own proxy by name, whatever HOME says.
    for (const name of ["systemctl", "launchctl", "sudo"]) {
      writeFileSync(join(root, "fake-bin", name), "#!/bin/sh\necho \"" + name + " $*\" >> '" + hostControl() + "'\nexit 1\n", { mode: 0o755 });
    }
  });

  afterEach(async () => {
    launch("stop");
    await until(async () => await health() === null, 10_000);
    const asked = existsSync(hostControl()) ? readFileSync(hostControl(), "utf8").split("\n") : [];
    isolated.cleanup();
    expect(asked.filter(line => /^sudo|\b(start|stop|restart|kill|kickstart|bootstrap|bootout|enable|disable|daemon-reload)\b/.test(line))).toEqual([]);
  });

  const snapshots = () => {
    const dir = join(isolated.env.OPENCODEX_HOME!, "backups");
    return existsSync(dir) ? readdirSync(dir).filter(name => name.startsWith("update-")) : [];
  };

  const journalPhase = () => JSON.parse(readFileSync(join(isolated.env.OPENCODEX_HOME!, "update", "journal.json"), "utf8")).phase;
  const kept = () => readdirSync(scopeDir).filter(name => name.startsWith(".ocx-failed-") || name.startsWith(".ocx-lkg-"));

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

  test("a rollback whose state cannot be restored keeps the new package and starts nothing", async () => {
    writePackage(live, "1.0.0", '"absent"');
    writePackage(staged, "2.0.0", '"absent"');
    const config = join(isolated.env.OPENCODEX_HOME!, "config.json");
    writeFileSync(join(staged, "src", "cli", "index.ts"), 'import { writeFileSync } from "node:fs"; ' + CRASH + 'writeFileSync(' + JSON.stringify(config) + ', "damaged"); process.exit(41);\n');
    const run = launch("update");
    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain("could not be restored");
    expect(run.output).toContain("They are saved in this folder: " + realpathSync.native(join(isolated.env.OPENCODEX_HOME!, "backups", snapshots()[0]!)));
    expect(run.output.slice(run.output.indexOf("v2.0.0 did not start"))).not.toContain("ocx start");
    expect(versionOf(live)).toBe("2.0.0");
    expect(versionOf(join(scopeDir, ".ocx-lkg-1.0.0"))).toBe("1.0.0");
    expect(readFileSync(config, "utf8")).toBe("damaged");
    expect(await health()).toBeNull();
    const refused = launch("start", "--port", String(port));
    expect(refused.status, refused.output).toBe(10);
    expect(refused.output).toContain("They are saved in this folder: ");
    expect(refused.output).not.toContain("Run 'ocx stop' and start again");
    writeFileSync(config, JSON.stringify({ port }));
  }, 120_000);

  test("the launcher starts nothing while a state restore is unfinished", async () => {
    writePackage(live, "2.0.0", '"absent"');
    const attempt = join(isolated.env.OPENCODEX_HOME!, "backups", "update-attempt-0001");
    mkdirSync(attempt, { recursive: true });
    writeFileSync(join(attempt, "update-snapshot-fence.json"), JSON.stringify({ schema: 1, attemptId: "attempt-0001", state: "in-progress" }));
    for (const args of [["start", "--port", String(port)], ["restart"], ["service", "start"]]) {
      const run = launch(...args);
      expect(run.status, run.output).toBe(10);
      expect(run.output).toContain("Nothing was started");
      expect(run.output).toContain(realpathSync.native(attempt));
    }
    expect(await health()).toBeNull();
    expect(launch("status", "--json").output).toContain('"proxy"');
    // systemd and launchd may run this launcher, and they repeat a failed start within seconds.
    const service = spawnSync(node, [join(live, "bin", "ocx.mjs"), "start", "--port", String(port)], { cwd: isolated.root, encoding: "utf8", timeout: 40_000,
      env: { ...isolated.env, PATH: join(isolated.root, "fake-bin") + ":" + (isolated.env.PATH ?? ""), OCX_SERVICE: "1", OCX_NO_DESKTOP_HANDOFF: "1", OPENCODEX_BUN_PATH: process.execPath } });
    expect(service.status, service.stdout + service.stderr).toBe(10);
    expect(service.stderr).toContain("waiting 5s before exiting");
  }, 60_000);

  test("a home that only a project .env names is checked as well", async () => {
    writePackage(live, "2.0.0", '"absent"');
    const project = join(isolated.root, "project"), home = join(isolated.root, "fenced-home"), attempt = join(home, "backups", "update-attempt-0001");
    mkdirSync(project);
    mkdirSync(attempt, { recursive: true });
    writeFileSync(join(home, "config.json"), JSON.stringify({ port }));
    writeFileSync(join(attempt, "update-snapshot-fence.json"), JSON.stringify({ schema: 1, attemptId: "attempt-0001", state: "in-progress" }));
    writeFileSync(join(project, ".env"), "OPENCODEX_HOME=" + home + "\n");
    const { OPENCODEX_HOME: _unset, ...env } = isolated.env;
    const run = spawnSync(node, [join(live, "bin", "ocx.mjs"), "start", "--port", String(port)], { cwd: project, encoding: "utf8", timeout: 40_000,
      env: { ...env, PATH: `${join(isolated.root, "fake-bin")}:${env.PATH ?? ""}`, OCX_NO_DESKTOP_HANDOFF: "1", OPENCODEX_BUN_PATH: process.execPath } });
    expect(run.stderr).toContain(realpathSync.native(attempt));
    expect(run.status, run.stdout + run.stderr).toBe(1);
    expect(await health()).toBeNull();
  }, 60_000);

  test.each(["before the update began", "while the update looked up the new version"])("an update changes nothing and leaves the proxy running if a state restore was cut off %s", async when => {
    writePackage(live, "1.0.0", '"absent"');
    writePackage(staged, "2.0.0", '"absent"');
    expect(launch("ensure").output).toContain(String(port));
    expect(await until(async () => (await health())?.version === "1.0.0")).toBe(true);
    const attempt = join(isolated.env.OPENCODEX_HOME!, "backups", "update-attempt-0001");
    mkdirSync(attempt, { recursive: true });
    const fence = join(attempt, "update-snapshot-fence.json"), failed = JSON.stringify({ schema: 1, attemptId: "attempt-0001", state: "failed" });
    if (when.startsWith("before")) writeFileSync(fence, failed);
    else {
      const npm = join(isolated.root, "fake-bin", "npm");
      writeFileSync(npm, readFileSync(npm, "utf8").replace("view) ", () => "view) echo '" + failed + "' > '" + fence + "'; "));
    }
    const run = launch("update");
    expect(run.status, run.output).toBe(when.startsWith("before") ? 10 : 1);
    expect(run.output).toContain("Nothing was started or updated");
    expect(versionOf(live)).toBe("1.0.0");
    expect(snapshots()).toEqual(["update-attempt-0001"]);
    expect((await health())?.version).toBe("1.0.0");
  }, 120_000);

  describe("commands other than start", () => {
    let container: string;
    beforeEach(() => {
      // An updater unpacks the new package before it makes this folder.
      container = join(scopeDir, ".ocx-backup-" + new Date(Date.now() + 60_000).toISOString().replace(/[:.]/g, "-"));
      writePackage(live, "2.0.0", '"absent"');
      writePackage(join(container, "opencodex"), "1.0.0", '"absent"');
      writeFileSync(join(container, ".ocx-swap.json"), JSON.stringify({ schema: 1, installed: "2.0.0" }));
    });
    const backupVersion = () => versionOf(join(container, "opencodex"));
    // Without its dependencies the tree fails verification, as when Bun went missing.
    const breakLive = () => rmSync(join(live, "node_modules"), { recursive: true });

    // The installed launcher decides this for a start. Starting a real proxy or service is not needed for it.
    const recover = () => runLauncherUpdateStartup({ home: isolated.env.OPENCODEX_HOME!, packageDir: live, argv: [node, "ocx", "start"], warn() {} });

    test("status never deletes the backup", () => {
      expect(launch("status", "--json").output).toContain('"proxy"');
      expect(versionOf(live)).toBe("2.0.0");
      expect(backupVersion()).toBe("1.0.0");
    }, 60_000);

    test("a third version installed by hand cancels the swap and is left alone", () => {
      writeFileSync(join(live, "package.json"), readFileSync(join(live, "package.json"), "utf8").replace('"2.0.0"', '"2.0.1"'));
      breakLive();
      expect(recover().action).toBe("retained");
      expect(versionOf(live)).toBe("2.0.1");
      expect(readFileSync(join(container, ".ocx-swap-closed"), "utf8")).toBe("cancelled");
      expect(backupVersion()).toBe("1.0.0");
    }, 60_000);

    test("missing dependencies do not bring the previous version back while a state restore is unfinished", () => {
      const attempt = join(isolated.env.OPENCODEX_HOME!, "backups", "update-attempt-0001");
      mkdirSync(attempt, { recursive: true });
      writeFileSync(join(attempt, "update-snapshot-fence.json"), JSON.stringify({ schema: 1, attemptId: "attempt-0001", state: "failed" }));
      breakLive();
      expect(recover()).toEqual({ action: "fenced", reason: "state-restore-unreadable" });
      expect(versionOf(live)).toBe("2.0.0");
      expect(backupVersion()).toBe("1.0.0");
      rmSync(attempt, { recursive: true });
      expect(recover().action).toBe("restored");
      expect(versionOf(live)).toBe("1.0.0");
    }, 60_000);

    test("missing dependencies bring the previous version back only while the swap is open", () => {
      breakLive();
      writeFileSync(join(container, ".ocx-swap-closed"), "committed");
      expect(recover().action).toBe("retained");
      expect(versionOf(live)).toBe("2.0.0");
      rmSync(join(container, ".ocx-swap-closed"));
      launch("status");
      expect(versionOf(live)).toBe("2.0.0");
      expect(recover().action).toBe("restored");
      expect(versionOf(live)).toBe("1.0.0");
    }, 60_000);
  });

  test("a staged version that cannot run its service check never replaces the live one", async () => {
    writePackage(live, "1.0.0", 'launcherPath.includes(".ocx-staging-") ? "unknown" : "absent"');
    writePackage(staged, "2.0.0", '"absent"');
    launch("ensure");
    expect(await until(async () => (await health())?.version === "1.0.0")).toBe(true);
    const serving = () => JSON.parse(readFileSync(join(isolated.env.OPENCODEX_HOME!, "runtime-port.json"), "utf8")).pid as number;
    const before = serving();
    const run = launch("update");
    expect(run.status, run.output).toBe(1);
    expect(run.output).not.toContain("Stopping the running proxy");
    expect(run.output).toContain("the staged version could not run its own service check");
    expect(versionOf(live)).toBe("1.0.0");
    expect(existsSync(join(live, "bin", "ocx.mjs"))).toBe(true);
    expect(readdirSync(scopeDir)).toEqual(["opencodex"]);
    expect((await health())?.version).toBe("1.0.0");
    expect(serving()).toBe(before);
    expect(() => process.kill(before, 0)).not.toThrow();
  }, 120_000);

  const serve = async (version: string) => {
    launch("ensure");
    expect(await until(async () => (await health())?.version === version)).toBe(true);
    return JSON.parse(readFileSync(join(isolated.env.OPENCODEX_HOME!, "runtime-port.json"), "utf8")).pid as number;
  };
  const stopsIn = (output: string) => output.split("Stopping the running proxy before updating").length - 1;

  test("a download that does not match the published checksum leaves the same proxy serving", async () => {
    writePackage(live, "1.0.0", '"absent"');
    writePackage(staged, "2.0.0", '"absent"');
    const pid = await serve("1.0.0"), npm = join(isolated.root, "fake-bin", "npm");
    const original = readFileSync(npm, "utf8");
    const patched = original.replace(
      ' > "$prefix/node_modules/.package-lock.json"',
      ' | sed "s/sha512-[A-Za-z0-9+\\/=]*/sha512-corrupt/" > "$prefix/node_modules/.package-lock.json"',
    );
    expect(patched).not.toBe(original);
    writeFileSync(npm, patched);
    const run = launch("update");
    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain("aborted before stopping the proxy (verify): the staged package did not record the registry's verified sha512");
    expect(stopsIn(run.output)).toBe(0);
    expect(await serve("1.0.0")).toBe(pid);
    expect(readdirSync(scopeDir)).toEqual(["opencodex"]);
  }, 120_000);

  test("a tag that moves after the download is prepared again before the only stop", async () => {
    writePackage(live, "1.0.0", '"absent"');
    writePackage(staged, "2.0.0", '"absent"');
    await serve("1.0.0");
    const asked = join(isolated.root, "asked");
    writeFileSync(join(isolated.root, "fake-bin", "npm"), "#!" + node + "\n" + NPM_STUB_SOURCE + [
      "const p=require('node:path'),a=process.argv.slice(2),asked=" + JSON.stringify(asked) + ",registry=" + JSON.stringify(staged) + ";",
      "if(a[0]==='view'&&a.includes('dist.tarball')) stubFs.appendFileSync(asked,'x');",
      "const count=stubFs.existsSync(asked)?stubFs.readFileSync(asked,'utf8').length:0,named=(a[1]??'').split('@').pop();",
      "const v=/^\\d/.test(named)?named:count>1?'2.1.0':'2.0.0';",
      "if(stubRegistry(a,v)) process.exit(0);",
      "if(a[0]==='config') console.log(" + JSON.stringify(join(isolated.root, "cache")) + ");",
      "else if(a[0]==='view') console.log(a.includes('dist.integrity')?'sha512-YWJj':v);",
      "else if(a[0]==='install'){const d=p.join(stubPrefix(a),'node_modules'," + JSON.stringify(PKG) + "),f=p.join(d,'package.json');",
      "stubFs.cpSync(registry,d,{recursive:true,mode:stubFs.constants.COPYFILE_FICLONE});",
      "stubFs.writeFileSync(f,JSON.stringify({...JSON.parse(stubFs.readFileSync(f,'utf8')),version:stubVersion(a)}));stubCommitLock(a);}",
      "else process.exit(1);",
    ].join("\n"));
    const run = launch("update");
    expect(run.status, run.output).toBe(0);
    expect(run.output).toContain("Preparing again: the registry now names version 2.1.0");
    expect(stopsIn(run.output)).toBe(1);
    expect(run.output.indexOf("Preparing again")).toBeLessThan(run.output.indexOf("Stopping the running proxy"));
    expect(versionOf(live)).toBe("2.1.0");
    expect((await health())?.version).toBe("2.1.0");
    expect(readdirSync(scopeDir).filter(name => name.startsWith(".ocx-staging-"))).toEqual([]);
  }, 120_000);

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
    const journalPath = join(isolated.env.OPENCODEX_HOME!, "update", "journal.json");
    const lockPath = join(isolated.env.OPENCODEX_HOME!, "update", "journal.lock");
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
