import { afterEach, describe, expect, test } from "bun:test";
import {
  DESKTOP_SERVICE_RUNTIME_CONTRACT,
  parseInstallDirReadings,
  selectServiceRuntime,
  type DesktopRuntimeDeps,
} from "../../src/service/desktop-runtime";
import type { DurableBunRuntime } from "../../src/lib/bun-runtime";
import { setWindowsOwnerAclRunnerForTests, type WindowsAclEntry, type WindowsPrivateEntry } from "../../src/lib/windows-owner-acl";
import { cliEntry, serviceSourceDir } from "../../src/service/state";
import { join } from "node:path";
import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import type { spawnSync } from "node:child_process";
import { admitServiceRuntime } from "../../src/lib/bun-runtime-preflight";

const NPM: DurableBunRuntime = {
  path: "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@bitkyc08\\opencodex\\node_modules\\bun\\bin\\bun.exe",
  source: "bundled",
  overrideEnv: "OPENCODEX_BUN_PATH",
};
const DIR = "C:\\Program Files\\OpenCodex";
const OCX = DIR + "\\ocx.exe";
const APP = DIR + "\\opencodex-desktop.exe";
const DIRS = new Set(["C:\\Program Files", DIR, "E:\\APP", "E:\\APP\\opencodex"]);
const FILES = new Set([OCX, APP, "E:\\APP\\opencodex\\ocx.exe", "E:\\APP\\opencodex\\opencodex-desktop.exe"]);

function fakeStat(path: string) {
  const dir = DIRS.has(path) || /^[A-Z]:\\$/.test(path);
  if (!dir && !FILES.has(path)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  return { isDirectory: () => dir, isFile: () => !dir, isSymbolicLink: () => false };
}

function deps(overrides: Partial<DesktopRuntimeDeps> = {}): DesktopRuntimeDeps & { lines: string[]; runs: string[][]; acl: WindowsAclEntry[][] } {
  const lines: string[] = [];
  const runs: string[][] = [];
  const acl: WindowsAclEntry[][] = [];
  return {
    platform: "win32",
    standalone: false,
    env: {},
    testGuardArmed: false,
    ordinaryUser: () => true,
    durable: () => NPM,
    readInstallDirs: () => [{ root: "HKCU", value: DIR + "\\" }, { root: "HKLM", value: null }],
    lstat: fakeStat,
    realpath: path => path,
    aclTrusted: entries => { acl.push(entries); return true; },
    run: (file, args) => {
      runs.push([file, ...args]);
      if (args[0] === "capabilities") return { status: 0, stdout: "sync.home-fanout/1\n" + DESKTOP_SERVICE_RUNTIME_CONTRACT + "\n", timedOut: false };
      return { status: 0, stdout: "opencodex 2.100.5\r\n", timedOut: false };
    },
    log: line => lines.push(line),
    ...overrides,
    lines, runs, acl,
  } as DesktopRuntimeDeps & { lines: string[]; runs: string[][]; acl: WindowsAclEntry[][] };
}

describe("Windows service runtime selection (#8938)", () => {
  test("a usable Desktop installation becomes the scheduler runtime, with the npm runtime as fallback", () => {
    const d = deps();
    const runtime = selectServiceRuntime("scheduler", d);
    expect(runtime).toMatchObject({ path: OCX, source: "standalone", desktop: { dir: DIR, version: "2.100.5" }, fallback: NPM });
    expect(d.lines.join("\n")).toContain("OpenCodex Desktop 2.100.5");
    // The executable is run only after the path and ACL checks, without a shell.
    expect(d.runs).toEqual([[OCX, "capabilities", "--contracts"], [OCX, "--version"]]);
    const entries = d.acl[0]!;
    expect(entries).toContainEqual({ path: "C:\\", directory: true, policy: "trusted-ancestry" });
    expect(entries).toContainEqual({ path: "C:\\Program Files", directory: true, policy: "trusted-ancestry" });
    expect(entries).toContainEqual({ path: DIR, directory: true, policy: "write-private" });
    expect(entries).toContainEqual({ path: OCX, directory: false, policy: "write-private" });
    expect(entries).toContainEqual({ path: APP, directory: false, policy: "write-private" });
  });

  test("npm-only installs, other backends, standalone CLIs, opt-outs and overrides keep today's runtime without probing", () => {
    for (const [backend, overrides] of [
      ["scheduler", { readInstallDirs: () => [{ root: "HKCU", value: null }, { root: "HKLM", value: null }] }],
      ["native", {}],
      ["scheduler", { platform: "linux" }],
      ["scheduler", { standalone: true }],
      ["scheduler", { env: { OCX_NO_DESKTOP_HANDOFF: "1" } }],
      ["scheduler", { durable: () => ({ ...NPM, source: "override" as const }) }],
    ] as const) {
      const d = deps(overrides as Partial<DesktopRuntimeDeps>);
      const runtime = selectServiceRuntime(backend, d);
      expect(runtime.path).toBe(overrides.durable ? NPM.path : NPM.path);
      expect("desktop" in runtime).toBe(false);
      expect(d.runs).toEqual([]);
      expect(d.lines).toEqual([]);
    }
  });

  test("a test run never discovers a real Desktop unless the registry reader is injected", () => {
    let read = false;
    const d = deps({ testGuardArmed: true });
    delete (d as Partial<DesktopRuntimeDeps>).readInstallDirs;
    expect(selectServiceRuntime("scheduler", d)).toBe(NPM);
    expect(read).toBe(false);
  });

  test("HKLM is tried first; failing any check falls through to HKCU before keeping npm", () => {
    const e = "E:\\APP\\opencodex";
    const d = deps({
      readInstallDirs: () => [{ root: "HKCU", value: e }, { root: "HKLM", value: "D:\\Gone\\OpenCodex\\" }],
    });
    const runtime = selectServiceRuntime("scheduler", d);
    expect(runtime.path).toBe(e + "\\ocx.exe");
    expect(d.lines.join("\n")).not.toContain("Gone");
    const both = deps({ readInstallDirs: () => [{ root: "HKCU", value: "D:\\Gone" }, { root: "HKLM", value: "\\\\server\\share\\OpenCodex" }] });
    expect(selectServiceRuntime("scheduler", both)).toBe(NPM);
    expect(both.lines.join("\n")).toMatch(/HKLM .*; HKCU /);
    expect(both.runs).toEqual([]);
  });

  test("an HKLM installation wins over a usable HKCU one", () => {
    const d = deps({ readInstallDirs: () => [{ root: "HKCU", value: "E:\\APP\\opencodex" }, { root: "HKLM", value: DIR }] });
    expect(selectServiceRuntime("scheduler", d).path).toBe(OCX);
    expect(d.runs.every(run => run[0] === OCX)).toBe(true);
  });

  test("machine-scope selection checks every path and keeps the Desktop without a package fallback", () => {
    const d = deps({
      ordinaryUser: () => false,
      readInstallDirs: () => [{ root: "HKLM", value: DIR }],
    });
    const selected = selectServiceRuntime("scheduler", d);
    expect(selected.path).toBe(OCX);
    expect(selected.fallback).toBeUndefined();
    expect(cliEntry(selected).fallback).toBeUndefined();
    expect(d.acl).toEqual([[
      ...["C:\\", "C:\\Program Files"].map(path => ({ path, directory: true, policy: "machine-trusted-ancestry" })),
      { path: DIR, directory: true, policy: "machine-write-private" },
      { path: OCX, directory: false, policy: "machine-write-private" },
      { path: APP, directory: false, policy: "machine-write-private" },
    ]]);
    expect(d.runs).toEqual([[OCX, "capabilities", "--contracts"], [OCX, "--version"]]);
  });

  test("a machine-scope lookup keeps the invoking installation if HKLM is absent or untrusted", () => {
    for (const machineDir of [null, DIR]) {
      const d = deps({
        ordinaryUser: () => false,
        readInstallDirs: includeCurrentUser => {
          expect(includeCurrentUser).toBe(false);
          return [{ root: "HKCU", value: DIR }, { root: "HKLM", value: machineDir }];
        },
        aclTrusted: () => false,
      });
      expect(selectServiceRuntime("scheduler", d)).toBe(NPM);
      expect(d.runs).toEqual([]);
    }
  });

  test("machine Desktop admission preserves its checked path across the install copy and refuses a failed preflight", () => {
    const d = deps({ ordinaryUser: () => false, readInstallDirs: () => [{ root: "HKLM", value: DIR }] });
    const runtime = Object.freeze({ ...selectServiceRuntime("scheduler", d) });
    const root = mkdtempSync(join(tmpdir(), "ocx-machine-admission-"));
    const paths: string[] = [];
    let writable = true;
    const spawn = ((file: string) => {
      paths.push(file);
      return { status: writable ? 0 : 1, stdout: writable ? "nonce:ok" : "nonce:create" };
    }) as typeof spawnSync;
    const options = { platform: "win32" as const, nonce: () => "nonce", spawnSync: spawn };
    try {
      expect(admitServiceRuntime(runtime, root, options)).toBe(runtime);
      for (const other of [JSON.parse(JSON.stringify(runtime)), { ...runtime, path: APP }]) {
        expect(() => admitServiceRuntime(other, root, options)).toThrow("preflight: protocol");
      }
      expect(paths).toEqual([OCX]);
      writable = false;
      expect(() => admitServiceRuntime(runtime, root, options)).toThrow("preflight: create");
      expect(paths).toEqual([OCX, OCX]);
    } finally {
      rmdirSync(root);
    }
  });

  test("unsafe locations are refused before the executable runs", () => {
    const cases: [string, Partial<DesktopRuntimeDeps>, RegExp][] = [
      ["relative", { readInstallDirs: () => [{ root: "HKCU", value: "OpenCodex" }] }, /absolute/],
      ["device path", { readInstallDirs: () => [{ root: "HKCU", value: "\\\\?\\C:\\Program Files\\OpenCodex" }] }, /absolute/],
      ["dot segment", { readInstallDirs: () => [{ root: "HKCU", value: "C:\\Program Files\\..\\OpenCodex" }] }, /absolute/],
      ["junction", { lstat: path => path === DIR ? { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => true } : fakeStat(path) }, /link or junction/],
      ["not canonical", { realpath: () => "C:\\Elsewhere\\OpenCodex" }, /canonical/],
      ["missing app", { lstat: path => { if (path === APP) throw new Error("ENOENT"); return fakeStat(path); } }, /opencodex-desktop\.exe/],
      ["writable by others", { aclTrusted: () => false }, /other users/],
    ];
    for (const [name, overrides, reason] of cases) {
      const d = deps(overrides);
      expect(selectServiceRuntime("scheduler", d)).toBe(NPM);
      expect(d.runs).toEqual([]);
      expect(d.lines.join("\n"), name).toMatch(reason);
    }
  });

  test("an older Desktop without the contract, or one that cannot report its version, is not used", () => {
    const old = deps({ run: (file, args) => args[0] === "capabilities" ? { status: 0, stdout: "sync.home-fanout/1\n", timedOut: false } : { status: 0, stdout: "opencodex 2.100.3", timedOut: false } });
    expect(selectServiceRuntime("scheduler", old)).toBe(NPM);
    expect(old.lines.join("\n")).toContain(DESKTOP_SERVICE_RUNTIME_CONTRACT);
    const silent = deps({ run: (file, args) => args[0] === "capabilities" ? { status: 0, stdout: DESKTOP_SERVICE_RUNTIME_CONTRACT, timedOut: false } : { status: null, stdout: "", timedOut: true } });
    expect(selectServiceRuntime("scheduler", silent)).toBe(NPM);
    expect(silent.lines.join("\n")).toMatch(/version/);
  });
});

describe("the Desktop's own ocx (#8938)", () => {
  const NPM_CLI = "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@bitkyc08\\opencodex\\src\\cli\\index.ts";
  const SELF: DurableBunRuntime = { path: OCX, source: "standalone", overrideEnv: "OPENCODEX_BUN_PATH" };
  const record = { version: 2 as const, codexHome: "C:\\c", opencodexHome: "C:\\o", backend: "scheduler" as const, bunPath: NPM.path, cliPath: NPM_CLI };
  const file = { isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false };
  const folder = { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false };
  const packageStat = (path: string) => {
    if (path === NPM.path || path === NPM_CLI) return file;
    if ([NPM.path, NPM_CLI].some(f => f.startsWith(path + "\\"))) return folder;
    return fakeStat(path);
  };
  const base: Partial<DesktopRuntimeDeps> = {
    standalone: true, durable: () => SELF, version: () => "2.100.5", readState: () => record,
    desktopInstall: () => ({ dir: DIR, ocxExe: OCX, desktopExe: APP }),
    lstat: packageStat,
  };

  test("it carries the recorded package runtime as the wrapper fallback, after the same path and ACL checks", () => {
    const d = deps(base);
    expect(selectServiceRuntime("scheduler", d)).toEqual({
      ...SELF, desktop: { dir: DIR, version: "2.100.5" },
      fallback: { path: NPM.path, source: "bundled", overrideEnv: "OPENCODEX_BUN_PATH", cli: NPM_CLI },
    });
    expect(d.runs).toEqual([]);
    expect(d.lines).toEqual([]);
    const entries = d.acl[0]!;
    const bunDir = NPM.path.slice(0, NPM.path.lastIndexOf("\\"));
    const cliDir = NPM_CLI.slice(0, NPM_CLI.lastIndexOf("\\"));
    expect(entries).toContainEqual({ path: "C:\\", directory: true, policy: "trusted-ancestry" });
    expect(entries).toContainEqual({ path: "C:\\Users\\u\\AppData\\Roaming\\npm", directory: true, policy: "trusted-ancestry" });
    expect(entries).toContainEqual({ path: bunDir, directory: true, policy: "write-private" });
    expect(entries).toContainEqual({ path: cliDir, directory: true, policy: "write-private" });
    expect(entries).toContainEqual({ path: NPM.path, directory: false, policy: "write-private" });
    expect(entries).toContainEqual({ path: NPM_CLI, directory: false, policy: "write-private" });
    expect(new Set(entries.map(entry => entry.path.toLowerCase())).size).toBe(entries.length);
  });

  test("a machine-scope standalone invocation leaves per-user fallback state unread", () => {
    let reads = 0;
    const d = deps({ ...base, ordinaryUser: () => false, readState: () => { reads++; return record; } });
    expect(selectServiceRuntime("scheduler", d)).toEqual(SELF);
    expect(reads).toBe(0);
    expect(d.acl).toEqual([]);
  });

  test("a recorded package on another drive than the Desktop is outside it and kept as the fallback", () => {
    const e = { dir: "E:\\APP\\opencodex", ocxExe: "E:\\APP\\opencodex\\ocx.exe", desktopExe: "E:\\APP\\opencodex\\opencodex-desktop.exe" };
    const self = { ...SELF, path: e.ocxExe };
    const runtime = selectServiceRuntime("scheduler", deps({ ...base, durable: () => self, desktopInstall: () => e }));
    expect(runtime).toMatchObject({ path: e.ocxExe, fallback: { path: NPM.path, cli: NPM_CLI } });
  });

  test("without a recorded package runtime, or for another compiled ocx, it is the plain selection", () => {
    const link = { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => true };
    for (const overrides of [
      { readState: () => ({ ...record, bunPath: OCX, cliPath: null }) },
      { readState: () => ({ ...record, launcherPath: "C:\\npm\\ocx.cmd" }) },
      { readState: () => null },
      { readState: () => { throw new Error("unreadable"); } },
      { lstat: fakeStat },
      { readState: () => ({ ...record, bunPath: DIR + "\\bun.exe" }) },
      { readState: () => ({ ...record, bunPath: "C:\\Users\\u\\AppData\\..\\bun.exe" }) },
      { readState: () => ({ ...record, cliPath: "\\\\server\\share\\index.ts" }) },
      { lstat: (path: string) => (path === "C:\\Users\\u\\AppData" ? link : packageStat(path)) },
      { realpath: (path: string) => (path === NPM.path ? "D:\\elsewhere\\bun.exe" : path) },
      { aclTrusted: () => false },
      { desktopInstall: () => null },
      { env: { OCX_NO_DESKTOP_HANDOFF: "1" } },
    ] as Partial<DesktopRuntimeDeps>[]) {
      expect(selectServiceRuntime("scheduler", deps({ ...base, ...overrides })), JSON.stringify(overrides)).toEqual(SELF);
    }
    expect(selectServiceRuntime("native", deps(base))).toEqual(SELF);
  });

  test("cliEntry renders the fallback pair, using the recorded entry when there is one", () => {
    const desktop = { dir: DIR, version: "2.100.5" };
    expect(cliEntry({ ...SELF, desktop, fallback: { ...NPM, cli: NPM_CLI } })).toEqual({
      bun: OCX, bunRuntimeSource: "standalone", cli: null, fallback: { bun: NPM.path, cli: NPM_CLI },
    });
    // From the package itself, the fallback entry is this package's.
    expect(cliEntry({ ...SELF, desktop, fallback: NPM }).fallback).toEqual({ bun: NPM.path, cli: join(serviceSourceDir, "cli", "index.ts") });
    expect("fallback" in cliEntry(NPM)).toBe(false);
  });
});

describe("the real Windows ACL policy for a Desktop candidate (#8938)", () => {
  const USER = "S-1-5-21-9-9-9-1001";
  const TI = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
  const ace = (flags: number, mask: number, sid: string) => ({ flags, mask, sid });
  // The stock C:\Program Files\<app> folder ACL, as read on Windows 11: TrustedInstaller, SYSTEM and
  // Administrators full, Users read/execute, inherit-only GENERIC_ALL for CREATOR OWNER, app packages read.
  const programFilesApp = { owner: "S-1-5-32-544", aces: [
    ace(16, 2032127, TI), ace(26, 268435456, TI), ace(16, 2032127, "S-1-5-18"), ace(27, 268435456, "S-1-5-18"),
    ace(16, 2032127, "S-1-5-32-544"), ace(27, 268435456, "S-1-5-32-544"), ace(16, 1179817, "S-1-5-32-545"),
    ace(27, -1610612736, "S-1-5-32-545"), ace(27, 268435456, "S-1-3-0"), ace(16, 1179817, "S-1-15-2-1"),
    ace(27, -1610612736, "S-1-15-2-1"), ace(16, 1179817, "S-1-15-2-2"), ace(27, -1610612736, "S-1-15-2-2"),
  ] };
  const systemRoot = { owner: TI, aces: [ace(0, 2032127, TI), ace(3, 2032127, "S-1-5-18"), ace(3, 2032127, "S-1-5-32-544"), ace(3, 1179817, "S-1-5-32-545")] };
  const installedFile = { owner: "S-1-5-32-544", aces: [ace(16, 2032127, "S-1-5-18"), ace(16, 2032127, "S-1-5-32-544"), ace(16, 1179817, "S-1-5-32-545")] };
  // A custom data-drive folder that Authenticated Users may modify (the common default on a second drive).
  const sharedWrite = { owner: USER, aces: [ace(3, 2032127, USER), ace(3, 1245631, "S-1-5-11")] };
  type Acl = { owner: string; aces: { flags: number; mask: number; sid: string }[] };

  function runner(acls: (path: string) => Acl) {
    return (entries: readonly WindowsPrivateEntry[]) => {
      const lines = [`U|${USER}|${USER}|False`];
      entries.forEach((entry, i) => {
        const acl = acls(entry.path);
        lines.push(`E|${i}|${acl.owner}|33796|${acl.aces.length}`);
        for (const a of acl.aces) lines.push(`A|${i}|0|${a.flags}|${a.mask}|${a.sid}|False`);
      });
      return { success: true, timedOut: false, stdout: lines.join("\n") + "\nEND\n" };
    };
  }
  const realAcl = { aclTrusted: undefined } as Partial<DesktopRuntimeDeps>;
  afterEach(() => setWindowsOwnerAclRunnerForTests(null));

  test("a Program Files installation with the stock inherited ACL is admitted", () => {
    setWindowsOwnerAclRunnerForTests(runner(path => (path === DIR ? programFilesApp : path === OCX || path === APP ? installedFile : systemRoot)));
    const d = deps({ ...realAcl, readInstallDirs: () => [{ root: "HKLM", value: DIR }] });
    expect(selectServiceRuntime("scheduler", d).path).toBe(OCX);
  });

  test("a folder other users can modify, or that hands them write on new files, is refused before anything runs", () => {
    const e = "E:\\APP\\opencodex";
    setWindowsOwnerAclRunnerForTests(runner(path => (path === e ? sharedWrite : path.startsWith(e) ? installedFile : systemRoot)));
    const shared = deps({ ...realAcl, readInstallDirs: () => [{ root: "HKCU", value: e }] });
    expect(selectServiceRuntime("scheduler", shared)).toBe(NPM);
    expect(shared.runs).toEqual([]);
    expect(shared.lines.join("\n")).toMatch(/other users/);

    const template = { ...programFilesApp, aces: programFilesApp.aces.map(a => (a.sid === "S-1-3-0" ? { ...a, sid: "S-1-5-11" } : a)) };
    setWindowsOwnerAclRunnerForTests(runner(path => (path === DIR ? template : path === OCX || path === APP ? installedFile : systemRoot)));
    const inherited = deps({ ...realAcl, readInstallDirs: () => [{ root: "HKLM", value: DIR }] });
    expect(selectServiceRuntime("scheduler", inherited)).toBe(NPM);
    expect(inherited.runs).toEqual([]);
  });
});

describe("registry readings", () => {
  test("values come back as base64 UTF-8 per hive; absence and failure are distinct", () => {
    const value = Buffer.from("E:\\APP\\오픈코덱스\\", "utf8").toString("base64");
    expect(parseInstallDirReadings("CurrentUser|" + value + "\r\nLocalMachine|\r\n")).toEqual([
      { root: "HKCU", value: "E:\\APP\\오픈코덱스\\" },
      { root: "HKLM", value: null },
    ]);
    expect(parseInstallDirReadings("CurrentUser|!\nLocalMachine|\n")).toEqual([
      { root: "HKCU", value: null, error: "the registry value could not be read" },
      { root: "HKLM", value: null },
    ]);
    expect(parseInstallDirReadings("garbage")).toEqual([]);
  });
});

