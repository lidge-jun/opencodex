import { describe, expect, test } from "bun:test";
import {
  DESKTOP_SERVICE_RUNTIME_CONTRACT,
  parseInstallDirReadings,
  selectServiceRuntime,
  type DesktopRuntimeDeps,
} from "../../src/service/desktop-runtime";
import type { DurableBunRuntime } from "../../src/lib/bun-runtime";
import type { WindowsAclEntry } from "../../src/lib/windows-owner-acl";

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

  test("HKCU failing any check falls through to HKLM before keeping npm", () => {
    const e = "E:\\APP\\opencodex";
    const d = deps({
      readInstallDirs: () => [{ root: "HKCU", value: "D:\\Gone\\OpenCodex\\" }, { root: "HKLM", value: e }],
    });
    const runtime = selectServiceRuntime("scheduler", d);
    expect(runtime.path).toBe(e + "\\ocx.exe");
    const both = deps({ readInstallDirs: () => [{ root: "HKCU", value: "D:\\Gone" }, { root: "HKLM", value: "\\\\server\\share\\OpenCodex" }] });
    expect(selectServiceRuntime("scheduler", both)).toBe(NPM);
    expect(both.lines.join("\n")).toContain("HKCU");
    expect(both.lines.join("\n")).toContain("HKLM");
    expect(both.runs).toEqual([]);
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

