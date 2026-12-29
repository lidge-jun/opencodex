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
import { copyUpdateRuntime } from "../helpers/update-runtime-tree";
import { updateSourceFunction } from "../helpers/update-source-body";
import { STATE_STORE_FORMATS } from "../../src/state/formats";
import { readNotes } from "../../src/update/boot-probation-probe.mjs";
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
  symlinkSync(repoPath("node_modules"), join(dir, "node_modules"));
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
  // Two minutes of watching, in three seconds.
  patch("src/update/boot-probation.mjs", "windowMs: 120_000", "windowMs: 3_000");
  patch("src/update/boot-probation.mjs", "pollMs: 5_000", "pollMs: 500");
  patch("src/update/boot-probation.mjs", "startupMs: 120_000", "startupMs: 10_000");
  const formats = Object.fromEntries(STATE_STORE_FORMATS.map(store => [store.id, store]));
  writeFileSync(join(dir, "update-contract.json"), JSON.stringify({ schema: 1, version, buildSha: "c".repeat(40), engines: ["ts"], rollbackFloor: null,
    reads: Object.fromEntries(Object.entries(formats).map(([id, store]) => [id, [store.oldestReadable, store.format]])),
    writes: Object.fromEntries(Object.entries(formats).map(([id, store]) => [id, store.format])) }));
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

  const journal = () => JSON.parse(readFileSync(join(isolated.env.OPENCODEX_HOME!, "update", "journal.json"), "utf8"));
  const journalPhase = () => journal().phase;
  const kept = () => readdirSync(scopeDir).filter(name => name.startsWith(".ocx-failed-") || name.startsWith(".ocx-lkg-"));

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
    expect(await until(() => journalPhase() === "committed"), run.output + JSON.stringify(journal(), null, 1)).toBe(true);
    const { probation, owner } = journal();
    expect(probation.verdict).toMatchObject({ result: "confirmed", reasons: [] });
    expect(probation.verdict.checks.map((check: { ok: boolean }) => check.ok)).toEqual(Array(8).fill(true));
    // Nothing served before this update, so nobody could say whether the config was in use.
    expect(probation).toMatchObject({ buildSha: "c".repeat(40), configBefore: "present", runtime: realpathSync(node) });
    expect(owner.pid).not.toBe(probation.parent.pid);
    expect(await until(() => { try { process.kill(owner.pid, 0); return false; } catch { return true; } })).toBe(true);
    expect(backups()).toEqual([]);
    expect(versionOf(join(scopeDir,".ocx-lkg-1.0.0"))).toBe("1.0.0");
    expect((await health())?.version).toBe("2.0.0");
  }, 120_000);

  test("without a Node outside the package, the new proxy judges itself by the same rules", async () => {
    writePackage(live, "1.0.0", '"absent"');
    writePackage(staged, "2.0.0", '"absent"');
    const facts = join(live, "src", "update", "boot-probation-start.mjs"), source = readFileSync(facts, "utf8");
    expect(source.split("runtime: process.execPath,")).toHaveLength(2);
    writeFileSync(facts, source.replace("runtime: process.execPath,", ""));
    const run = launch("update");
    expect(run.status, run.output).toBe(0);
    expect(await until(() => journalPhase() === "committed"), run.output + JSON.stringify(journal(), null, 1)).toBe(true);
    expect(journal().owner.pid).toBe(JSON.parse(readFileSync(join(isolated.env.OPENCODEX_HOME!, "runtime-port.json"), "utf8")).pid);
    expect(journal().probation.verdict.result).toBe("confirmed");
    // No controller was copied. The launcher only noted which proxy it spawned.
    const notes = readdirSync(join(isolated.env.OPENCODEX_HOME!, "update", "attempts", journal().attempt));
    expect(notes.filter(name => !name.startsWith("proxy-"))).toEqual([]);
  }, 120_000);

  test("a new version that answers but cannot carry a request is judged by the version before, and is not committed", async () => {
    writePackage(live, "1.0.0", '"absent"');
    writePackage(staged, "2.0.0", '"absent"');
    const mark = "\n// the controller of 1.0.0\n", controller = join(live, "src", "update", "boot-probation.mjs");
    writeFileSync(controller, readFileSync(controller, "utf8") + mark);
    // The new version may watch as well, and either controller can be first. Here only the one of 1.0.0 is left.
    for (const [file, from, to] of [
      ["boot-probation-launch.mjs", "  parseProbationRequest(request);\n  const installRoot", "  return { launched: false, reason: \"test\" };\n  const installRoot"],
      ["backup-confirmation.ts", 'if (isWatched(record) || deps.updating(home)) return "pending";', 'return "pending";'],
    ] as const) {
      const path = join(staged, "src", "update", file), text = readFileSync(path, "utf8");
      expect(text.split(from)).toHaveLength(2);
      writeFileSync(path, text.replace(from, to));
    }
    const selfCheck = join(staged, "src", "server", "management", "system-self-check.ts"), source = readFileSync(selfCheck, "utf8");
    const seam = "const events = completedEventCount(stream);";
    expect(source.split(seam)).toHaveLength(2);
    writeFileSync(selfCheck, source.replace(seam, "const events = null;"));
    expect(launch("ensure").output).toContain(String(port));
    expect(await until(async () => (await health())?.version === "1.0.0")).toBe(true);
    const old = JSON.parse(readFileSync(join(isolated.env.OPENCODEX_HOME!, "runtime-port.json"), "utf8")).pid;

    // It answers on the port, which is no success. The command says what is wrong, and the watch goes on.
    const run = launch("update");
    expect(run.status, run.output).toBe(1);
    expect(run.output).toContain("the updated proxy does not work (self_check_incomplete_stream)");
    expect(run.output).not.toContain("until the updated proxy has worked for two minutes");
    expect(await until(() => journal().probation.verdict !== undefined, 60_000), run.output + JSON.stringify(journal(), null, 1)).toBe(true);
    const { probation, service, owner, attempt } = journal();
    expect(probation.verdict).toMatchObject({ result: "failed", reasons: ["self_check_incomplete_stream"] });
    // Here the version before was running, and it said that it served the file.
    expect(probation).toMatchObject({ configBefore: "readable", stateUnprovenBefore: expect.any(Array), stateUnreadableBefore: expect.any(Array) });
    expect(probation.previous.pid).toBe(old);
    expect(service.readyBefore).toEqual(expect.any(Boolean));
    expect(owner.epoch).toBe(1);
    const folder = join(isolated.env.OPENCODEX_HOME!, "update", "attempts", attempt), copies = readdirSync(folder).filter(name => name.startsWith("controller-"));
    expect(copies).toHaveLength(1);
    // The updater held the journal when the launcher spawned the new proxy.
    const { pid: serving } = JSON.parse(readFileSync(join(isolated.env.OPENCODEX_HOME!, "runtime-port.json"), "utf8"));
    expect(readNotes(isolated.env.OPENCODEX_HOME!, attempt)).toContainEqual(expect.objectContaining({ pid: serving, start: journal().startAttempts.at(-1).id }));
    expect(readFileSync(join(folder, copies[0]!, "update", "boot-probation.mjs"), "utf8")).toEndWith(mark);
    // Moving a package is the rollback's part. Until then both versions stay, and the new one serves.
    expect(journalPhase()).toBe("probation");
    expect(kept()).toEqual([".ocx-lkg-1.0.0"]);
    expect((await health())?.version).toBe("2.0.0");

    // The launcher waits for its proxy, so it can say that this was a stop.
    const { pid } = JSON.parse(readFileSync(join(isolated.env.OPENCODEX_HOME!, "runtime-port.json"), "utf8"));
    launch("stop");
    expect(await until(() => journal().probation.lastExit !== undefined, 20_000)).toBe(true);
    expect(journal().probation.lastExit).toMatchObject({ pid, kind: "stop" });
    expect(journal().probation.crashes).toBeUndefined();
  }, 180_000);

  test.each([["works", 0], ["stops working after the first look", 12]] as const)("a remote update waits for the verdict on a version that %s", async (how, status) => {
    writePackage(live, "1.0.0", '"absent"');
    writePackage(staged, "2.0.0", '"absent"');
    if (status !== 0) {
      const selfCheck = join(staged, "src", "server", "management", "system-self-check.ts"), source = readFileSync(selfCheck, "utf8");
      const seam = "const events = completedEventCount(stream);";
      expect(source.split(seam)).toHaveLength(2);
      // It works until a controller owns the attempt. That is after the look of the updater, which holds the journal, and
      // before the first look that is judged, however fast the machine is.
      const record = JSON.stringify(join(isolated.env.OPENCODEX_HOME!, "update", "journal.json"));
      writeFileSync(selfCheck, source.replace(seam, () => 'const events = JSON.parse(require("node:fs").readFileSync(' + record + ', "utf8")).owner ? null : completedEventCount(stream);'));
    }
    expect(launch("ensure").output).toContain(String(port));
    expect(await until(async () => (await health())?.version === "1.0.0")).toBe(true);
    const run = launch("update", "--yes", "--json", "--version", "2.0.0");
    expect(run.status, run.output).toBe(status);
    expect(journal().probation.verdict?.result, how).toBe(status === 0 ? "confirmed" : "failed");
    expect(run.output).toContain('"healthy":' + (status === 0));
    expect(run.output).toContain('"applied":true');
    if (status !== 0) {
      expect(run.output).toContain('"error":"runtime-unhealthy"');
      // The update itself had found it sound, so only the wait for the verdict caught it.
      expect(run.output).toContain("until the updated proxy has worked for two minutes");
      expect(journal().probation.verdict.reasons).toEqual(["self_check_incomplete_stream"]);
    }
  }, 180_000);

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
      for (const file of ["package.json", "update-contract.json"]) {
        const path = join(live, file);
        writeFileSync(path, readFileSync(path, "utf8").replace('"version":"2.0.0"', '"version":"1.0.0"'));
      }
      expect(versionOf(live)).toBe("1.0.0");
    }
  }, 240_000);

  test("a rollback whose state cannot be restored keeps the new package and starts nothing", async () => {
    writePackage(live, "1.0.0", '"absent"');
    writePackage(staged, "2.0.0", '"absent"');
    const config = join(isolated.env.OPENCODEX_HOME!, "config.json");
    writeFileSync(join(staged, "src", "cli", "index.ts"), 'import { writeFileSync } from "node:fs"; writeFileSync(' + JSON.stringify(config) + ', "damaged"); process.exit(41);\n');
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
    const breakLive = () => rmSync(join(live, "node_modules"));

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
