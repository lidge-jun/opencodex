import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { journaledNpmUpdate } from "../helpers/journaled-npm-update";
import { launcherServiceFunction } from "../helpers/launcher-service-source";
import { guardedUpdateIo } from "../helpers/update-guarded-io.mjs";
import { installDirWriteRemediation, isWindowsSystemInstallDir, probeInstallDirectoryWritable } from "../../src/update/install-dir-access.mjs";
import { detectWindowsPathShadowing } from "../../src/update/windows-path-shadow.mjs";
import { npmUpdateFailureGuidance } from "../../src/update/update-failure-guidance.mjs";
import { createOrchestratedChildSession, createOrchestratedResultChannel } from "../../src/update/orchestrated-session.mjs";
import { acquireActivationLock, beginActivationJournal, createUpdateRecord, readActivationJournal, transitionActivationJournal } from "../../src/update/activation-journal.mjs";
import { classifyOrchestratedOutcome } from "../../src/update/orchestrated-outcome.mjs";
import { orchestratedUpdateStderrLine } from "../../src/update/orchestrated-stderr.mjs";
import { createUpdateServiceHomePolicy } from "../../src/update/service-home-policy.mjs";
import { planUpdateRuntimeHandling } from "../../src/update/runtime-ownership.mjs";
import { ownImageMover } from "../../src/desktop-update/image";
import { HEADLESS_EXIT, runHeadlessDesktopUpdate, type HeadlessDeps } from "../../src/desktop-update/headless";
import { DESKTOP_UPDATE_FEED_URL, desktopInstallerUrl } from "../../src/desktop-update/trust";
import { principalLookupTimedOut, registerFreshWindowsSchedulerTask, windowsRepairAllowsUac } from "../../src/service/windows-ops";
import { repairService } from "../../src/service/repair";
import { preferredWindowsLauncherPath, windowsServiceScriptPath } from "../../src/service/state";
import { WindowsSchtasksError } from "../../src/lib/windows-elevation";
import { resolveCurrentWindowsPrincipal, setWindowsPrincipalRunnerForTests } from "../../src/lib/windows-user-principal";
import { buildWindowsTaskXmlDocument } from "../../src/service/windows-taskxml";

const TEST_WINDOWS_TASK_SID = "S-1-5-21-1-2-3-1001";
setWindowsPrincipalRunnerForTests(() => ({
  success: true,
  exitCode: 0,
  timedOut: false,
  stdout: `${TEST_WINDOWS_TASK_SID}\nMACHINE\\tester\n`,
}));
resolveCurrentWindowsPrincipal(1_000);
afterAll(() => {
  setWindowsPrincipalRunnerForTests(null);
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe("Windows install-directory writability preflight", () => {
  test("real write probe succeeds on a writable folder and cleans up its probe file", () => {
    const dir = makeTempDir("ocx-write-probe-");
    const result = probeInstallDirectoryWritable(dir);
    expect(result).toEqual({ ok: true, dir });
    expect(readdirSync(dir)).toEqual([]);
  });

  test("probe uses exclusive file create/unlink directly (no false positive from Windows folder readonly attribute)", () => {
    const ops: string[] = [];
    const result = probeInstallDirectoryWritable(
      "C:\\Users\\super\\AppData\\Roaming\\npm\\node_modules\\@bitkyc08",
      { platform: "win32", nonce: () => "deadbeef1234" },
      (path, flags) => {
        ops.push(`open:${path}:${(flags & constants.O_EXCL) !== 0}`);
        return 42;
      },
      fd => { ops.push(`close:${fd}`); },
      path => { ops.push(`unlink:${path}`); },
    );
    expect(result).toEqual({ ok: true, dir: "C:\\Users\\super\\AppData\\Roaming\\npm\\node_modules\\@bitkyc08" });
    expect(ops).toEqual([
      `open:C:\\Users\\super\\AppData\\Roaming\\npm\\node_modules\\@bitkyc08\\.ocx-write-probe-${process.pid}-deadbeef1234.tmp:true`,
      "close:42",
      `unlink:C:\\Users\\super\\AppData\\Roaming\\npm\\node_modules\\@bitkyc08\\.ocx-write-probe-${process.pid}-deadbeef1234.tmp`,
    ]);
  });

  test("reports close failure and the residual probe path when cleanup fails", () => {
    const failure = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
    let removed = false;
    const closeFailure = probeInstallDirectoryWritable("/install", { nonce: () => "test" }, () => 42, failure("EIO"), () => { removed = true; });
    expect(removed).toBe(true);
    expect(closeFailure).toMatchObject({ ok: false, code: "EIO" });
    const unlinkFailure = probeInstallDirectoryWritable("/install", { nonce: () => "test" }, () => 42, () => {}, failure("EPERM"));
    expect(unlinkFailure).toMatchObject({ ok: false, code: "EPERM" });
    if (!unlinkFailure.ok) expect(unlinkFailure.message).toContain(join("/install", `.ocx-write-probe-${process.pid}-test.tmp`));
  });

  test("distinguishes protected Windows system dirs from user-owned folders on EACCES", () => {
    expect(isWindowsSystemInstallDir("C:\\Program Files\\OpenCodex")).toBe(true);
    expect(isWindowsSystemInstallDir("C:\\Program Files (x86)\\nodejs\\node_modules\\@bitkyc08")).toBe(true);
    expect(isWindowsSystemInstallDir("D:\\CustomPF\\OpenCodex", { ProgramFiles: "D:\\CustomPF" })).toBe(true);
    expect(isWindowsSystemInstallDir("C:\\Program Files Custom\\OpenCodex")).toBe(false);
    expect(isWindowsSystemInstallDir("C:\\Users\\super\\AppData\\Roaming\\npm")).toBe(false);

    const deny = (code: string) => () => { throw Object.assign(new Error(`${code}: denied`), { code }); };
    const systemFail = probeInstallDirectoryWritable(
      "C:\\Program Files\\nodejs\\node_modules\\@bitkyc08",
      { platform: "win32" },
      deny("EACCES"),
    );
    expect(systemFail).toMatchObject({ ok: false, code: "EACCES", systemDir: true });
    if (!systemFail.ok) {
      expect(systemFail.message).toContain("elevated terminal");
      expect(systemFail.message).toContain("%APPDATA%\\npm");
    }

    const userFail = probeInstallDirectoryWritable(
      "C:\\Users\\other\\AppData\\Roaming\\npm\\node_modules\\@bitkyc08",
      { platform: "win32" },
      deny("EPERM"),
    );
    expect(userFail).toMatchObject({ ok: false, code: "EPERM", systemDir: false });
    if (!userFail.ok) {
      expect(userFail.message).toContain("folder's owner");
      expect(userFail.message).toContain("folder this user owns");
    }

    const missing = probeInstallDirectoryWritable(
      "C:\\Missing\\Dir",
      { platform: "win32" },
      deny("ENOENT"),
    );
    expect(missing).toMatchObject({ ok: false, code: "ENOENT" });
    if (!missing.ok) expect(missing.message).toContain("could not be accessed (ENOENT)");
  });
});

describe("Windows PATH shadowing detection", () => {
  const existsIn = (files: readonly string[]) => {
    const normalized = new Set(files.map(file => file.replaceAll("/", "\\").toLowerCase()));
    return (path: string) => normalized.has(path.replaceAll("/", "\\").toLowerCase());
  };

  test("detects native ocx.exe shadowing npm ocx.cmd and flags when current install is shadowed", () => {
    const files = [
      "C:\\Program Files\\OpenCodex\\ocx.exe",
      "C:\\Users\\super\\AppData\\Roaming\\npm\\ocx.cmd",
      "C:\\Users\\super\\AppData\\Roaming\\npm\\ocx.ps1",
      "C:\\Users\\super\\AppData\\Roaming\\npm\\ocx",
    ];
    const result = detectWindowsPathShadowing({
      platform: "win32",
      env: { Path: '"C:\\Program Files\\OpenCodex";C:\\Users\\super\\AppData\\Roaming\\npm', PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      currentPath: "C:\\Users\\super\\AppData\\Roaming\\npm\\ocx.cmd",
      exists: existsIn(files),
      realpath: path => path,
    });
    expect(result.shadowed).toBe(true);
    expect(result.first?.path).toBe("C:\\Program Files\\OpenCodex\\ocx.exe");
    expect(result.others.map(entry => entry.path)).toEqual(["C:\\Users\\super\\AppData\\Roaming\\npm\\ocx.cmd"]);
    expect(result.currentIsShadowed).toBe(true);
    expect(result.warning).toContain("C:\\Program Files\\OpenCodex\\ocx.exe");
    expect(result.warning).toContain("C:\\Users\\super\\AppData\\Roaming\\npm\\ocx.cmd");
    expect(result.warning).toContain("shadows this installation");
  });

  test("does not falsely report companion npm shims (ocx.cmd + ocx.ps1 + ocx) in one directory as shadowing", () => {
    const files = [
      "C:\\Users\\super\\AppData\\Roaming\\npm\\ocx.cmd",
      "C:\\Users\\super\\AppData\\Roaming\\npm\\ocx.ps1",
      "C:\\Users\\super\\AppData\\Roaming\\npm\\ocx",
    ];
    const result = detectWindowsPathShadowing({
      platform: "win32",
      env: { PATH: "C:\\Users\\super\\AppData\\Roaming\\npm", PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      exists: existsIn(files),
      realpath: path => path,
    });
    expect(result.shadowed).toBe(false);
    expect(result.warning).toBeNull();
  });

  test("detects ocx.exe shadowing ocx.cmd even inside the same directory", () => {
    const files = ["C:\\Tools\\ocx.exe", "C:\\Tools\\ocx.cmd"];
    const result = detectWindowsPathShadowing({
      platform: "win32",
      env: { PATH: "C:\\Tools", PATHEXT: ".EXE;.CMD" },
      exists: existsIn(files),
      realpath: path => path,
    });
    expect(result.shadowed).toBe(true);
    expect(result.first?.path).toBe("C:\\Tools\\ocx.exe");
    expect(result.others.map(entry => entry.path)).toEqual(["C:\\Tools\\ocx.cmd"]);
  });

  test("ignores PowerShell and extensionless shims absent from PATHEXT", () => {
    const result = detectWindowsPathShadowing({ platform: "win32", env: { PATH: "C:\\First;C:\\Second", PATHEXT: ".EXE;.CMD" },
      exists: existsIn(["C:\\First\\ocx.ps1", "C:\\First\\ocx", "C:\\Second\\ocx.cmd"]), realpath: path => path });
    expect(result.shadowed).toBe(false);
    expect(result.first?.path).toBe("C:\\Second\\ocx.cmd");
  });

  test("is a no-op outside Windows", () => {
    expect(detectWindowsPathShadowing({ platform: "linux", env: { PATH: "/a:/b" }, exists: () => true })).toEqual({
      shadowed: false, first: null, others: [], currentIsShadowed: false, warning: null,
    });
  });
});

describe("Windows service refresh unattended UAC safety", () => {
  test("windowsRepairAllowsUac denies only explicit unattended signals", () => {
    expect(windowsRepairAllowsUac({}, true)).toBe(true);
    expect(windowsRepairAllowsUac({}, false)).toBe(true);
    expect(windowsRepairAllowsUac({}, undefined)).toBe(true);
    expect(windowsRepairAllowsUac({ OCX_UPDATE_NO_UAC: "1" }, true)).toBe(false);
    expect(windowsRepairAllowsUac({ OCX_SERVICE: "1" }, true)).toBe(true);
    expect(windowsRepairAllowsUac({ OCX_UPDATE_ORCHESTRATED_CHILD: "1" }, true)).toBe(true);
    expect(windowsRepairAllowsUac({ CI: "true" }, true)).toBe(false);
    expect(windowsRepairAllowsUac({ SSH_CONNECTION: "1.2.3.4 5555 5.6.7.8 22" }, true)).toBe(false);
    expect(windowsRepairAllowsUac({ SSH_CLIENT: "1" }, true)).toBe(false);
    expect(windowsRepairAllowsUac({ SSH_CLIENT: "" }, true)).toBe(false);
    expect(windowsRepairAllowsUac({ CI: "anything" }, true)).toBe(false);
    expect(windowsRepairAllowsUac({ SSH_TTY: "/dev/pts/0" }, true)).toBe(false);
  });

  test("replacement registration with allowUac=false fails fast without launching UAC", async () => {
    const dir = makeTempDir("ocx-reregister-nouac-");
    const script = windowsServiceScriptPath();
    const launcher = preferredWindowsLauncherPath("vbs");
    const nonce = "11111111-2222-3333-4444-555555555555";
    const existingXml = buildWindowsTaskXmlDocument(script, launcher, undefined, "S-1-5-21-1-2-3-1001");
    const stagedXml = buildWindowsTaskXmlDocument(script, launcher, nonce, "S-1-5-21-1-2-3-1001");
    const xmlPath = join(dir, "task.xml");
    writeFileSync(xmlPath, `\uFEFF${stagedXml}`, "utf16le");
    let elevateCalled = false;
    await expect(registerFreshWindowsSchedulerTask(xmlPath, nonce, {
      allowUac: false,
      launcherExtension: "vbs",
      readExistingXml: () => existingXml,
      create: () => { throw new WindowsSchtasksError("create", "access-denied", "Access is denied."); },
      elevate: async () => { elevateCalled = true; },
    }, existingXml)).rejects.toThrow(/non-interactive|without an interactive UAC prompt/);
    expect(elevateCalled).toBe(false);
  });

  test("repairService restarts the existing healthy task immediately when non-interactive re-registration is denied", async () => {
    const dir = makeTempDir("ocx-repair-restart-existing-");
    const script = windowsServiceScriptPath();
    const launcher = preferredWindowsLauncherPath("vbs");
    // Legacy Priority 7 triggers priorityUpgradeNeeded -> reregisterScheduler path.
    const existingXml = buildWindowsTaskXmlDocument(script, launcher, undefined, "S-1-5-21-1-2-3-1001")
      .replace(/<Priority>\d+<\/Priority>/, "<Priority>7</Priority>");
    const events: string[] = [];
    await expect(repairService({
      platform: "win32",
      configDir: () => dir,
      inspectSupervision: () => ({ kind: "none" }),
      diagnose: () => ({ supported: true, installed: true, conflict: false, backend: "scheduler", summary: "ok" } as never),
      readOwnership: () => ({ kind: "none", revision: 0 }),
      assertEnv: () => {},
      assertAuth: () => {},
      selectRuntime: () => ({ path: "C:\\bun\\bun.exe", source: "bundled" }),
      assertRuntimeWritable: () => {},
      launcherPathDiagnostic: () => null,
      readSchedulerXml: () => existingXml,
      resolveExpectedUserId: () => ["S-1-5-21-1-2-3-1001"],
      schedulerLauncher: launcher,
      snapshotSchedulerAssets: () => () => { events.push("restore-assets"); },
      stopScheduler: () => { events.push("stop"); },
      writeSchedulerAssets: () => { events.push("write-assets"); },
      reregisterScheduler: async () => {
        events.push("reregister-denied");
        throw new Error("Windows denied access to update the Task Scheduler task without an interactive UAC prompt.");
      },
      settleSchedulerRead: () => {},
      startScheduler: () => { events.push("start-existing"); },
    })).rejects.toThrow(/without an interactive UAC prompt/);
    expect(events).toEqual(["stop", "write-assets", "reregister-denied", "start-existing"]);
  });

  test("Node launcher service refresh closes stdin without a kill timeout", () => {
    const body = launcherServiceFunction("refreshBackgroundServiceOrStartDirect");
    const calls: Array<{ args: string[]; options: Record<string, unknown> }> = [];
    const warnings: string[] = [];
    const homePolicy = createUpdateServiceHomePolicy(() => ({ kind: "same" }), () => {});
    const run = new Function("deps", `const launcherState = deps; with (deps) { ${body}; return refreshBackgroundServiceOrStartDirect(); }`);
    const outcome = run({
      ...guardedUpdateIo({
        homePolicy,
        spawnSync: (_file: string, args: string[], options: Record<string, unknown>) => {
          calls.push({ args, options });
          return { status: 1 };
        },
      }),
      homePolicy,
      authorityLauncher: "old",
      postUpdateLauncher: "new",
      observeSupervision: () => ({ kind: "none" }),
      readOwnership: () => ({ ownership: null, ownershipUnknown: false }),
      planUpdateRuntimeHandling,
      serviceRefreshArgs: () => ["new", "service", "repair"],
      serviceInstallArgs: () => ["new", "service", "install"],
      readServiceInstalledFromStatus: () => true,
      restartThroughServiceManager: () => "failed",
      probeProxyEndpoint: () => "live",
      startProxyDirectly: () => { throw new Error("must not start a second proxy while endpoint is live"); },
      mutationChildEnvironment: () => ({ PATH: "C:\\npm" }),
      bakePort: 10100,
      bakeHostname: "127.0.0.1",
      console: { log() {}, warn: (line: string) => warnings.push(line), error() {} },
      process: { platform: "win32", execPath: "node.exe", stdin: { isTTY: false }, env: { OCX_BAKE_PORT: undefined, CI: "true" } },
      unsupervisedRuntimeWarning: () => "unsupervised",
    });
    expect(outcome).toBe("unsettled");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.options.timeout).toBeUndefined();
    expect(calls[0]!.options.stdio).toEqual(["ignore", "inherit", "inherit"]);
    expect((calls[0]!.options.env as Record<string, string>).OCX_UPDATE_NO_UAC).toBeUndefined();
    expect(warnings.some(line => line.includes("elevated terminal"))).toBe(true);
    expect(warnings.some(line => line.includes("already answers on port 10100"))).toBe(true);
  });
});

test("a timed-out principal lookup is told apart from an ordinary lookup failure", () => {
  expect(principalLookupTimedOut(Object.assign(new Error("spawnSync powershell.exe ETIMEDOUT"), { code: "ETIMEDOUT" }))).toBe(true);
  expect(principalLookupTimedOut(Object.assign(new Error("killed"), { signal: "SIGTERM" }))).toBe(true);
  expect(principalLookupTimedOut(Object.assign(new Error("not found"), { code: "ENOENT" }))).toBe(false);
  expect(principalLookupTimedOut(new Error("Get-LocalUser failed"))).toBe(false);
});

describe("Windows binary replacement, MSI elevation admission, and transactional EACCES handling", () => {
  test("ownImageMover retries transient AV locks on both copyFile and restoreOwnImage", () => {
    const dir = makeTempDir("ocx-image-retry-");
    const install = { dir, ocxExe: join(dir, "ocx.exe"), desktopExe: join(dir, "opencodex-desktop.exe") };
    writeFileSync(install.ocxExe, "original");
    const waits: number[] = [];
    let copyLocks = 2;
    let restoreLocks = 2;
    const busy = (code: string) => Object.assign(new Error(`${code}: locked`), { code });
    const mover = ownImageMover(install, {
      execPath: install.ocxExe,
      pid: 77,
      now: () => 5,
      join,
      deleteAtReboot: () => {},
      sleep: ms => { waits.push(ms); },
      copyFile: (from, to) => {
        if (copyLocks-- > 0) throw busy("EBUSY");
        writeFileSync(to, readFileSync(from));
      },
      rename: (from, to) => {
        if (from.endsWith(".update-old") && to === install.ocxExe && restoreLocks-- > 0) throw busy("EACCES");
        renameSync(from, to);
      },
    });
    const moved = mover.moveAsideOwnImage()!;
    expect(moved).toBe(join(dir, "ocx.exe.77-5.update-old"));
    expect(waits).toHaveLength(2);
    rmSync(install.ocxExe);
    expect(mover.restoreOwnImage(moved)).toBe(true);
    expect(readFileSync(install.ocxExe, "utf8")).toBe("original");
    expect(waits).toHaveLength(4);
  });

  test("Windows MSI updater uses real directory rights instead of classifying the path", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const raw = Buffer.from(publicKey.export({ format: "der", type: "spki" })).subarray(-32);
    const id = Buffer.from("8899aabbccddeeff", "hex");
    const pubkey = Buffer.from(`untrusted comment: fixture\n${Buffer.concat([Buffer.from("Ed"), id, raw]).toString("base64")}\n`).toString("base64");
    const msi = Buffer.concat([Buffer.from("d0cf11e0a1b11ae1", "hex"), Buffer.from("fixture")]);
    const comment = "timestamp:1\tfile:OpenCodex_2.100.30_x64_en-US.msi\tversion:2.100.30";
    const sig = sign(null, createHash("blake2b512").update(msi).digest(), privateKey);
    const globalSig = sign(null, Buffer.concat([sig, Buffer.from(comment)]), privateKey);
    const signature = Buffer.from(`untrusted comment: s\n${Buffer.concat([Buffer.from("ED"), id, sig]).toString("base64")}\ntrusted comment: ${comment}\n${globalSig.toString("base64")}\n`).toString("base64");

    const fetched: string[] = [];
    const baseDeps = (dir: string, extra: Partial<HeadlessDeps> = {}): HeadlessDeps => ({
      install: { dir, ocxExe: `${dir}\\ocx.exe`, desktopExe: `${dir}\\opencodex-desktop.exe` },
      currentVersion: "2.100.27",
      fixturePublicKey: pubkey,
      fetch: async url => {
        fetched.push(url);
        if (url === DESKTOP_UPDATE_FEED_URL) {
          return new TextEncoder().encode(JSON.stringify({
            version: "2.100.30",
            platforms: { "windows-x86_64": { url: desktopInstallerUrl("2.100.30"), signature } },
          }));
        }
        if (url === desktopInstallerUrl("2.100.30")) return msi;
        return new TextEncoder().encode(`${createHash("sha256").update(msi).digest("hex")}  OpenCodex-2.100.30-windows-x64.msi\n`);
      },
      staging: {
        create: () => "C:\\Temp\\stage",
        write: () => {},
        read: () => msi,
        join: (d, n) => `${d}\\${n}`,
        discard: () => {},
      },
      moveAsideOwnImage: () => `${dir}\\ocx.exe.1-1.update-old`,
      restoreOwnImage: () => true,
      retireMovedImages: () => {},
      msiexecPath: () => "C:\\Windows\\System32\\msiexec.exe",
      spawnInstaller: () => ({ exited: Promise.resolve(0) }),
      timers: { schedule: () => () => {} },
      readInstalledVersion: async () => "2.100.30",
      elevated: () => false,
      runtime: {
        findLive: async () => null,
        runtimeImage: () => null,
        requestRestart: async () => ({ accepted: true }),
        desktopSupervisor: () => null,
        drainRuntime: async () => ({ ok: true }),
        restartService: async () => ({ ok: true }),
        now: () => 0,
        wait: async () => {},
      },
      log: () => {},
      ...extra,
    });

    const systemResult = await runHeadlessDesktopUpdate({ check: false }, baseDeps("C:\\Program Files\\OpenCodex", {
      writableDir: dir => ({ ok: true, dir }),
    }));
    expect(systemResult).toMatchObject({ outcome: "installed-stopped", exitCode: 0,
      capability: { supported: true, elevation: "not-elevated" } });
    expect(fetched).toContain(desktopInstallerUrl("2.100.30"));

    // A user-writable install folder is NOT blocked as a system dir when unelevated, and writableDir verifies actual access.
    fetched.length = 0;
    const userUnwritable = await runHeadlessDesktopUpdate({ check: false }, baseDeps("C:\\Users\\super\\AppData\\Local\\Programs\\OpenCodex", {
      writableDir: dir => ({ ok: false, dir, code: "EACCES", systemDir: false, message: "This user cannot write the install folder (EACCES)" }),
    }));
    expect(userUnwritable).toMatchObject({
      outcome: "elevation-required",
      exitCode: HEADLESS_EXIT.elevationRequired,
    });
    expect(userUnwritable.message).toContain("EACCES");
    // The refusal comes before any artifact download, so a download failure cannot hide it.
    expect(userUnwritable.message).toContain("Nothing was downloaded.");
    expect(fetched).toEqual([DESKTOP_UPDATE_FEED_URL]);

    // Rights lost after admission are still refused before the installer runs.
    fetched.length = 0;
    let probes = 0;
    const lostRights = await runHeadlessDesktopUpdate({ check: false }, baseDeps("C:\\Program Files\\OpenCodex", {
      writableDir: dir => probes++ === 0 ? { ok: true, dir }
        : { ok: false, dir, code: "EPERM", systemDir: true, message: "This user cannot write the install folder (EPERM)" },
      spawnInstaller: () => { throw new Error("the installer must not run"); },
    }));
    expect(lostRights).toMatchObject({ outcome: "elevation-required", exitCode: HEADLESS_EXIT.elevationRequired });
    expect(probes).toBe(2);

    // --check only reads: it never probes the folder with a write.
    probes = 0;
    const checked = await runHeadlessDesktopUpdate({ check: true }, baseDeps("C:\\Program Files\\OpenCodex", {
      writableDir: dir => { probes++; return { ok: true, dir }; },
    }));
    expect(checked.outcome).toBe("available");
    expect(probes).toBe(0);

    // A probe that fails for a reason other than denied access is not reported as an elevation problem.
    fetched.length = 0;
    const diskFull = await runHeadlessDesktopUpdate({ check: false }, baseDeps("C:\\Users\\super\\AppData\\Local\\Programs\\OpenCodex", {
      writableDir: dir => ({ ok: false, dir, code: "ENOSPC", systemDir: false, message: "The install folder probe failed (ENOSPC)" }),
    }));
    expect(diskFull).toMatchObject({ outcome: "failed", exitCode: HEADLESS_EXIT.unchanged });
    expect(diskFull.message).toContain("ENOSPC");
    expect(fetched).toEqual([DESKTOP_UPDATE_FEED_URL]);

    // A probe file left behind is reported before the download, even if a second probe would succeed.
    fetched.length = 0;
    probes = 0;
    const leftover = await runHeadlessDesktopUpdate({ check: false }, baseDeps("C:\\Program Files\\OpenCodex", {
      writableDir: dir => probes++ === 0
        ? { ok: false, dir, code: "EBUSY", systemDir: true, message: "Could not remove the probe file; remove it manually: C:\\probe.tmp." }
        : { ok: true, dir },
    }));
    expect(leftover).toMatchObject({ outcome: "failed", exitCode: HEADLESS_EXIT.unchanged });
    expect(leftover.message).toContain("C:\\probe.tmp");
    expect(leftover.message).toContain("Nothing was downloaded.");
    expect(fetched).toEqual([DESKTOP_UPDATE_FEED_URL]);

    expect(installDirWriteRemediation({ code: "ENOSPC", systemDir: true, platform: "win32" })).not.toContain("Run as administrator");
    expect(installDirWriteRemediation({ code: "EPERM", systemDir: true, platform: "win32" })).toContain("Run as administrator");
  });

  test("transactionalNpmUpdate retries transient EBUSY swaps with sleep hook and surfaces EACCES stage failure guidance", () => {
    const scopeDir = realpathSync.native(makeTempDir("ocx-tx-win-"));
    const packageDir = join(scopeDir, "opencodex");
    mkdirSync(join(packageDir, "bin"), { recursive: true });
    mkdirSync(join(packageDir, "node_modules", "bun"), { recursive: true });
    mkdirSync(join(packageDir, "node_modules", "zod"), { recursive: true });
    writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name: "@bitkyc08/opencodex", version: "1.0.0", dependencies: { bun: "1", zod: "1" } }));
    writeFileSync(join(packageDir, "bin", "ocx.mjs"), "x".repeat(2048));
    writeFileSync(join(packageDir, "node_modules", "bun", "package.json"), "{}");
    writeFileSync(join(packageDir, "node_modules", "bun", "bun.exe"), Buffer.alloc(10 * 1024 * 1024 + 64));
    writeFileSync(join(packageDir, "node_modules", "zod", "package.json"), "{}");

    const eacces = journaledNpmUpdate({
      packageDir,
      stateHome: packageDir + "-home",
      pkgName: "@bitkyc08/opencodex",
      targetVersion: "2.0.0",
      tag: "latest",
      runNpm: () => ({ status: 0 }),
      deps: {
        mkdir: () => { throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }); },
      },
    });
    expect(eacces).toMatchObject({ ok: false, phase: "stage", code: "EACCES" });
    const guidance = npmUpdateFailureGuidance({ ...eacces, pkgName: "@bitkyc08/opencodex", version: "2.0.0", platform: "win32" });
    expect(guidance.previousVersionKept).toBe(true);
    expect(guidance.lines.join("\n")).toContain("elevated terminal");
    expect(guidance.lines.join("\n")).toContain("%APPDATA%\\npm");

    const waits: number[] = [];
    let transientLocks = 2;
    const swapped = journaledNpmUpdate({
      packageDir,
      stateHome: packageDir + "-home",
      pkgName: "@bitkyc08/opencodex",
      targetVersion: "2.0.0",
      tag: "latest",
      runNpm: (args: string[]) => {
        const stageRoot = args[args.indexOf("--prefix") + 1]!;
        const staged = join(stageRoot, "node_modules", "@bitkyc08", "opencodex");
        mkdirSync(join(staged, "bin"), { recursive: true });
        mkdirSync(join(staged, "node_modules", "bun"), { recursive: true });
        mkdirSync(join(staged, "node_modules", "zod"), { recursive: true });
        writeFileSync(join(staged, "package.json"), JSON.stringify({ name: "@bitkyc08/opencodex", version: "2.0.0", dependencies: { bun: "1", zod: "1" } }));
        writeFileSync(join(staged, "bin", "ocx.mjs"), "x".repeat(2048));
        writeFileSync(join(staged, "node_modules", "bun", "package.json"), "{}");
        writeFileSync(join(staged, "node_modules", "bun", "bun.exe"), Buffer.alloc(10 * 1024 * 1024 + 64));
        writeFileSync(join(staged, "node_modules", "zod", "package.json"), "{}");
        return { status: 0 };
      },
      deps: {
        sleep: (ms: number) => { waits.push(ms); },
        rename: (from: string, to: string) => {
          if (transientLocks-- > 0) throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
          renameSync(from, to);
        },
      },
    });
    expect(swapped.ok).toBe(true);
    expect(waits).toEqual([50, 100]);
    expect(JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version).toBe("2.0.0");
  });

  test("orchestrated session refuses cleanly on install-dir-not-writable with exit 10 and stderr reason", () => {
    const home = makeTempDir("ocx-orch-refuse-");
    const channel = createOrchestratedResultChannel();
    try {
      const session = createOrchestratedChildSession({
        home,
        resultPath: channel.resultPath,
        resultCapability: channel.capability,
        expect: { home, cliRoot: home, servingRoot: null, runtimePid: null, planToken: "a".repeat(43) },
        verifyIdentity: () => true,
      });
      expect(session.start()).toEqual({ ok: true });
      session.refuse("install-dir-not-writable");
      const outcome = channel.read();
      expect(outcome).toEqual({ phase: "refused", error: "install-dir-not-writable" });
      const classified = classifyOrchestratedOutcome({
        fromVersion: "2.100.27",
        toVersion: "2.100.30",
        installer: "npm",
        childExited: true,
        childExitCode: 1,
        outcome: outcome as never,
        previousVerified: true,
        targetVerified: false,
        runtimeHealthy: true,
        restarted: false,
      });
      expect(classified).toMatchObject({
        exitCode: 10,
        result: { applied: false, error: "install-dir-not-writable" },
      });
      const stderrLine = orchestratedUpdateStderrLine(classified.exitCode, classified.result);
      expect(stderrLine).toContain("install-dir-not-writable");
      expect(stderrLine).toContain("cannot write the OpenCodex install folder");
      expect(existsSync(join(home, "sync-update.mutation.lock"))).toBe(false);
    } finally {
      channel.dispose();
    }
  });

  test("orchestrated session atomicJson retries transient Windows locks and fails closed on persistent locks", async () => {
    const transient = (code: string) => Object.assign(new Error(`${code}: busy`), { code });
    const home = realpathSync.native(makeTempDir("ocx-orch-win-retry-"));
    const waits: number[] = [];
    const faults = ["EBUSY", "EPERM", "EACCES"];
    let finishRenames = 0;
    const session = createOrchestratedChildSession({
      home,
      verifyIdentity: () => true,
      io: {
        platform: "win32",
        sleep: (ms: number) => { waits.push(ms); },
        replaceFile: (from: string, to: string) => {
          if (finishRenames > 0 && faults.length > 0) throw transient(faults.shift()!);
          renameSync(from, to);
        },
      },
    });
    expect(session.start()).toEqual({ ok: true });
    expect(await session.enterMutation()).toEqual({ ok: true });
    finishRenames = 1;
    session.finish({ phase: "failed", error: "update-failed" });
    expect(waits).toEqual([20, 40, 80]);
    expect(JSON.parse(readFileSync(join(home, "update-orchestrated.json"), "utf8"))).toMatchObject({ phase: "failed" });
    expect(readdirSync(home).filter(name => name.endsWith(".tmp"))).toEqual([]);

    const persistentWaits: number[] = [];
    const stuckHome = realpathSync.native(makeTempDir("ocx-orch-win-stuck-"));
    let stuckActive = false;
    const stuck = createOrchestratedChildSession({
      home: stuckHome,
      verifyIdentity: () => true,
      io: {
        platform: "win32",
        sleep: (ms: number) => { persistentWaits.push(ms); },
        replaceFile: (from: string, to: string) => {
          if (stuckActive) throw transient("EBUSY");
          renameSync(from, to);
        },
      },
    });
    expect(stuck.start()).toEqual({ ok: true });
    expect(await stuck.enterMutation()).toEqual({ ok: true });
    stuckActive = true;
    expect(() => stuck.finish({ phase: "failed", error: "update-failed" })).toThrow(/EBUSY/);
    expect(persistentWaits).toEqual([20, 40, 80, 160, 320, 640]);
    expect(readdirSync(stuckHome).filter(name => name.endsWith(".tmp"))).toEqual([]);

    const nonWinWaits: number[] = [];
    const posixHome = realpathSync.native(makeTempDir("ocx-orch-posix-noretry-"));
    const posixSession = createOrchestratedChildSession({
      home: posixHome,
      verifyIdentity: () => true,
      io: {
        platform: "linux",
        sleep: (ms: number) => { nonWinWaits.push(ms); },
        replaceFile: () => { throw transient("EBUSY"); },
      },
    });
    expect(() => posixSession.start()).toThrow(/EBUSY/);
    expect(nonWinWaits).toEqual([]);

    const nonTransientWaits: number[] = [];
    const enoentHome = realpathSync.native(makeTempDir("ocx-orch-win-enoent-"));
    const enoentSession = createOrchestratedChildSession({
      home: enoentHome,
      verifyIdentity: () => true,
      io: {
        platform: "win32",
        sleep: (ms: number) => { nonTransientWaits.push(ms); },
        replaceFile: () => { throw transient("ENOENT"); },
      },
    });
    expect(() => enoentSession.start()).toThrow(/ENOENT/);
    expect(nonTransientWaits).toEqual([]);
  });

  test("activation journal durableWrite and lock.release retry transient Windows locks and fail closed when persistent", () => {
    const transient = (code: string) => Object.assign(new Error(`${code}: busy`), { code });
    const home = realpathSync.native(makeTempDir("ocx-journal-win-retry-"));
    const scopeRoot = realpathSync.native(makeTempDir("ocx-journal-scope-"));
    const liveRoot = join(scopeRoot, "opencodex");
    mkdirSync(liveRoot, { recursive: true });
    const renameWaits: number[] = [];
    const releaseWaits: number[] = [];
    const renameFaults = ["EBUSY", "EPERM", "EACCES"];
    let releaseFaults = 2;
    const lock = acquireActivationLock({
      home,
      fs: {
        platform: "win32",
        sleep: (ms: number) => { releaseWaits.push(ms); },
        unlinkSync: (path: string) => {
          if (path.endsWith("journal.lock") && releaseFaults > 0) {
            releaseFaults -= 1;
            if (releaseFaults === 0) unlinkSync(path);
            throw transient(releaseFaults === 1 ? "EBUSY" : "EPERM");
          }
          unlinkSync(path);
        },
      },
    } as never);
    const base = beginActivationJournal({
      home,
      lock,
      scopeRoot,
      record: createUpdateRecord({
        manager: "bun",
        phase: "pre_snapshot",
        snapshotPolicy: "not-required",
        from: { root: liveRoot, version: "1.0.0", identity: "1:1" },
        to: { root: liveRoot, version: "2.0.0" },
      }),
    });
    const cancelled = transitionActivationJournal({
      home,
      lock,
      scopeRoot,
      expectedAttempt: base.attempt,
      expectedRevision: base.revision,
      patch: { phase: "cancelled" },
      fs: {
        platform: "win32",
        sleep: (ms: number) => { renameWaits.push(ms); },
        renameSync: (from: string, to: string) => {
          if (renameFaults.length > 0) throw transient(renameFaults.shift()!);
          renameSync(from, to);
        },
      },
    } as never);
    expect(cancelled.phase).toBe("cancelled");
    expect(renameWaits).toEqual([20, 40, 80]);
    expect(readActivationJournal({ home, scopeRoot })).toMatchObject({ status: "known", value: { phase: "cancelled" } });
    lock.release();
    expect(releaseWaits).toEqual([20, 40]);
    expect(existsSync(join(home, "update", "journal.lock"))).toBe(false);

    const persistentWaits: number[] = [];
    const lock2 = acquireActivationLock({ home });
    try {
      const prior = beginActivationJournal({
        home,
        lock: lock2,
        scopeRoot,
        record: createUpdateRecord({
          manager: "bun",
          phase: "pre_snapshot",
          snapshotPolicy: "not-required",
          from: { root: liveRoot, version: "1.0.0", identity: "1:1" },
          to: { root: liveRoot, version: "2.0.0" },
        }),
      });
      expect(() => transitionActivationJournal({
        home,
        lock: lock2,
        scopeRoot,
        expectedAttempt: prior.attempt,
        expectedRevision: prior.revision,
        patch: { phase: "cancelled" },
        fs: {
          platform: "win32",
          sleep: (ms: number) => { persistentWaits.push(ms); },
          renameSync: () => { throw transient("EACCES"); },
        },
      } as never)).toThrow(/EACCES/);
      expect(persistentWaits).toEqual([20, 40, 80, 160, 320, 640]);
      expect(readActivationJournal({ home, scopeRoot })).toMatchObject({ status: "known", value: { phase: "pre_snapshot" } });
      expect(readdirSync(join(home, "update")).filter(name => name.endsWith(".tmp"))).toEqual([]);

      const linuxWaits: number[] = [];
      expect(() => transitionActivationJournal({
        home,
        lock: lock2,
        scopeRoot,
        expectedAttempt: prior.attempt,
        expectedRevision: prior.revision,
        patch: { phase: "cancelled" },
        fs: {
          platform: "linux",
          sleep: (ms: number) => { linuxWaits.push(ms); },
          renameSync: () => { throw transient("EBUSY"); },
        },
      } as never)).toThrow(/EBUSY/);
      expect(linuxWaits).toEqual([]);
    } finally {
      lock2.release();
    }
  });
});
