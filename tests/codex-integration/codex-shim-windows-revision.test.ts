import { samePath } from "../helpers/same-path";
/**
 * An installed Windows CMD or PowerShell wrapper from before the bypass-token fix loads the
 * service token before honoring OCX_SHIM_BYPASS. Those wrappers carry the shim marker but no
 * Windows revision, so explicit install and auto-restore must rewrite them in place over the same
 * backing launcher, never report them healthy or "already installed". No Windows shell runs here,
 * except in the one test that says so: process.platform is overridden and the wrappers are only written and read.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import { autoRestoreCodexShim, diagnoseCodexShim, installCodexShim, uninstallCodexShim } from "../../src/codex/shim";
import { createWorkerCommitWindow, createCodexCliUpdateFence, codexCliUpdateSelectionGate } from "../../src/codex/cli-update-selection-gate";
import { isCurrentShimProbe, sameFingerprint, stableShimPathProbe } from "../../src/codex/shim-fingerprint";
import { ownedWrapperFingerprint, windowsShimContent, wrapperInodeIsOurs } from "../../src/codex/shim-wrapper-write";
import { readBoundedRegularFile } from "../../src/codex/shim-state-file";
import { tryAcquireShimRestoreLock } from "../../src/codex/shim-restore-lock";
import { refreshObsoleteWindowsShim } from "../../src/codex/shim-windows-refresh";
import { legacyShimBackupPath } from "../../src/codex/shim-legacy-record";
import { buildWindowsCodexShim, buildWindowsPowerShellCodexShim, isCurrentWindowsShimText, WINDOWS_SHIM_REVISION_MARKER } from "../../src/codex/shim-templates";
import { quotePowerShell } from "../../src/lib/powershell-quote.mjs";
import { resolveTrustedWindowsPowerShellExe } from "../../src/lib/windows-elevation";
import { isolateCodexShimEnvironment } from "../helpers/codex-shim-install-fixture";
import { fixturePath } from "../helpers/repo-root";
import { removeTreeWithRetry } from "../helpers/remove-tree";

isolateCodexShimEnvironment();

test("all Windows public shim writers refuse a held Worker commit gate before preflight", () => {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  const window = createWorkerCommitWindow({ gate: codexCliUpdateSelectionGate(), fence: createCodexCliUpdateFence() });
  let enabledReads = 0;
  try {
    expect(window.tryEnter()).toBe(true);
    expect(installCodexShim()).toMatchObject({ installed: false, refused: true, message: "codex_cli_selection_busy" });
    expect(autoRestoreCodexShim({ enabled: () => { enabledReads++; return true; } }))
      .toMatchObject({ status: "deferred", message: "codex_cli_selection_busy" });
    expect(uninstallCodexShim()).toEqual({ removed: false, message: "codex_cli_selection_busy" });
    expect(enabledReads).toBe(0);
  } finally { window.exit(); Object.defineProperty(process, "platform", original); }
});

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const previousHome = process.env.OPENCODEX_HOME;
let dir = "";

beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), "ocx-win-shim-revision-"));
  process.env.OPENCODEX_HOME = dir;
});

afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(dir);
});

test("shim probe rejects adjacent NTFS-sized file identities", () => {
  const path = join(dir, "launcher");
  fs.writeFileSync(path, "launcher fixture");
  const id = 9_007_199_254_740_992n;
  const real = fs.lstatSync;
  let calls = 0;
  const stat = spyOn(fs, "lstatSync").mockImplementation(((target, options) => {
    const result = options?.bigint ? real(target, { bigint: true }) : real(target);
    if (!samePath(target, path)) return result;
    const ino = id + BigInt(calls++ > 0);
    return Object.assign(Object.create(Object.getPrototypeOf(result)), result,
      { ino: options?.bigint ? ino : Number(ino) });
  }) as typeof fs.lstatSync);
  try { expect(stableShimPathProbe(path)).toBeNull(); }
  finally { stat.mockRestore(); }
});

for (const [name, owns] of [
  ["wrapperInodeIsOurs", (path, probe, written) => wrapperInodeIsOurs(probe, written, undefined)],
  ["ownedWrapperFingerprint", (path, _probe, written) => ownedWrapperFingerprint(path, written) !== undefined],
] as const satisfies ReadonlyArray<readonly [string, (path: string, probe: NonNullable<ReturnType<typeof stableShimPathProbe>>, written: { dev: bigint; ino: bigint }) => boolean]>) test(`${name} rejects adjacent identities with equal numeric fields`, () => {
  const path = join(dir, "launcher");
  fs.writeFileSync(path, "launcher fixture");
  const id = 2n ** 53n;
  const real = fs.lstatSync;
  const stat = spyOn(fs, "lstatSync").mockImplementation(((target, options) => {
    const value = options?.bigint ? real(target, { bigint: true }) : real(target);
    return samePath(target, path) ? Object.assign(Object.create(Object.getPrototypeOf(value)), value,
      { dev: options?.bigint ? 1n : 1, ino: options?.bigint ? id : Number(id) }) : value;
  }) as typeof fs.lstatSync);
  try {
    const probe = stableShimPathProbe(path)!;
    const written = { dev: 1n, ino: id + 1n };
    expect(probe.fingerprint.ino).toBe(Number(written.ino));
    expect(owns(path, probe, written)).toBe(false);
    // A legacy numeric observation must not regain ownership after rounding.
    const legacy = { dev: 1, ino: Number(written.ino) } as unknown as typeof written;
    expect(owns(path, probe, legacy)).toBe(false);
  } finally { stat.mockRestore(); }
});

test("fingerprint comparisons fail closed when identity is missing", () => {
  const path = join(dir, "launcher");
  fs.writeFileSync(path, "launcher fixture");
  const fingerprint = stableShimPathProbe(path)!.fingerprint;
  const missing = { ...fingerprint, identity: undefined } as unknown as typeof fingerprint;
  expect(sameFingerprint(fingerprint, missing)).toBe(false);
  expect(sameFingerprint(missing, fingerprint)).toBe(false);
});

test("shim state read rejects adjacent NTFS-sized file identities", () => {
  const path = join(dir, "state.json");
  fs.writeFileSync(path, "{}");
  const id = 9_007_199_254_740_992n;
  const realLstat = fs.lstatSync, realFstat = fs.fstatSync;
  const lstat = spyOn(fs, "lstatSync").mockImplementation(((target, options) => {
    const stat = options?.bigint ? realLstat(target, { bigint: true }) : realLstat(target);
    return samePath(target, path) ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat,
      { ino: options?.bigint ? id : Number(id) }) : stat;
  }) as typeof fs.lstatSync);
  const fstat = spyOn(fs, "fstatSync").mockImplementation(((fd, options) => {
    const stat = options?.bigint ? realFstat(fd, { bigint: true }) : realFstat(fd);
    return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat,
      { ino: options?.bigint ? id + 1n : Number(id + 1n) });
  }) as typeof fs.fstatSync);
  try { expect(readBoundedRegularFile(path, 1024)).toMatchObject({ warning: expect.stringContaining("changed while being read") }); }
  finally { fstat.mockRestore(); lstat.mockRestore(); }
});

test("shim restore lock preserves an owner with an adjacent NTFS-sized identity", () => {
  const lockPath = join(dir, "codex-shim.autorestore.lock");
  const id = 9_007_199_254_740_992n;
  const realOpen = fs.openSync, realFstat = fs.fstatSync, realLstat = fs.lstatSync;
  let ownerFd: number | undefined;
  const open = spyOn(fs, "openSync").mockImplementation(((path, flags, mode) => {
    const fd = realOpen(path, flags, mode);
    if (String(path).startsWith(lockPath) && flags === "wx") ownerFd = fd;
    return fd;
  }) as typeof fs.openSync);
  const fstat = spyOn(fs, "fstatSync").mockImplementation(((fd, options) => {
    const stat = options?.bigint ? realFstat(fd, { bigint: true }) : realFstat(fd);
    return fd === ownerFd ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat,
      { ino: options?.bigint ? id : Number(id) }) : stat;
  }) as typeof fs.fstatSync);
  const lstat = spyOn(fs, "lstatSync").mockImplementation(((path, options) => {
    const stat = options?.bigint ? realLstat(path, { bigint: true }) : realLstat(path);
    return String(path).startsWith(lockPath + sep) ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat,
      { ino: options?.bigint ? id + 1n : Number(id + 1n) }) : stat;
  }) as typeof fs.lstatSync);
  try {
    const lock = tryAcquireShimRestoreLock();
    expect(lock).not.toBeNull();
    lock!.release();
    expect(fs.existsSync(lockPath)).toBe(true);
  } finally { lstat.mockRestore(); fstat.mockRestore(); open.mockRestore(); }
});

/** The pre-fix template: no Windows revision line, and the token load ahead of the bypass check. */
function previousTemplate(flavor: "cmd" | "ps1", backing: string): string {
  const current = flavor === "cmd"
    ? buildWindowsCodexShim(backing, "C:\\bun.exe", "C:\\cli.ts", "process")
    : buildWindowsPowerShellCodexShim(backing, "C:\\bun.exe", "C:\\cli.ts", "process");
  const lines = current.split("\n").filter(line => !line.includes(WINDOWS_SHIM_REVISION_MARKER));
  if (flavor === "cmd") {
    const bypass = lines.findIndex(line => line.includes('if not "%OCX_SHIM_BYPASS%"=="" goto run_codex'));
    const load = lines.findIndex(line => line.includes("set /p OPENCODEX_API_AUTH_TOKEN="));
    [lines[bypass], lines[load]] = [lines[load]!, lines[bypass]!];
    return lines.join("\n");
  }
  return lines.join("\n").replace("-not $env:OCX_SHIM_BYPASS -and ", "");
}

function seed(flavor: "cmd" | "ps1"): { wrapper: string; backing: string; previous: string } {
  const wrapper = join(dir, `codex.${flavor}`), backing = legacyShimBackupPath(wrapper);
  const previous = previousTemplate(flavor, backing);
  fs.writeFileSync(wrapper, previous);
  fs.writeFileSync(backing, "native fixture launcher");
  fs.writeFileSync(join(dir, "codex-shim.json"), JSON.stringify({ platform: "win32", originalPath: wrapper, wrapperPath: wrapper, backupPath: backing }));
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  return { wrapper, backing, previous };
}

function expectCurrent(flavor: "cmd" | "ps1", wrapper: string, backing: string, native = "native fixture launcher"): void {
  const text = fs.readFileSync(wrapper, "utf8");
  expect(text).toContain(WINDOWS_SHIM_REVISION_MARKER);
  if (flavor === "cmd") {
    expect(text.indexOf("set /p OPENCODEX_API_AUTH_TOKEN=")).toBeGreaterThan(text.indexOf('if not "%OCX_SHIM_BYPASS%"=="" goto run_codex'));
  } else {
    expect(text).toContain("-not $env:OCX_SHIM_BYPASS -and -not $env:OPENCODEX_API_AUTH_TOKEN");
  }
  expect(fs.readFileSync(backing, "utf8")).toBe(native);
}

describe("obsolete Windows shims are upgraded", () => {
  for (const flavor of ["cmd", "ps1"] as const) {
    test(`explicit install rewrites a previous ${flavor} wrapper`, () => {
      const { wrapper, backing, previous } = seed(flavor);
      const result = installCodexShim();
      expect(result.installed).toBe(true);
      expect(fs.readFileSync(wrapper, "utf8")).not.toBe(previous);
      expectCurrent(flavor, wrapper, backing);
      // Now current: a second install is a no-op.
      expect(installCodexShim().installed).toBe(false);
    });

    test(`auto-restore rewrites a previous ${flavor} wrapper instead of reporting it healthy`, () => {
      const { wrapper, backing } = seed(flavor);
      const previous = fs.readFileSync(wrapper, "utf8");
      try {
        // client-writers turned on during the stability wait.
        expect(autoRestoreCodexShim({ enabled: () => true, stabilitySleep: () => { process.env.OCX_DISABLE_FEATURES = "client-writers"; } }).status).toBe("deferred");
      } finally { delete process.env.OCX_DISABLE_FEATURES; }
      expect(fs.readFileSync(wrapper, "utf8")).toBe(previous);
      expect(autoRestoreCodexShim({ enabled: () => true, stabilitySleep: () => {} }).status).toBe("restored");
      expectCurrent(flavor, wrapper, backing);
      expect(autoRestoreCodexShim({ enabled: () => true, stabilitySleep: () => {} }).status).toBe("healthy");
    });
  }
});

describe("PowerShell wrappers that do not double typographic quotation marks are rewritten", () => {
  const MARK = "\u2019";
  /** The three wrappers of one npm installation as they were written before the marks were doubled. */
  function seedOld(user: string, oldCmd = false) {
    const bin = join(dir, user);
    fs.mkdirSync(bin);
    const [cmd, ps1, sh] = ["codex.cmd", "codex.ps1", "codex"].map(name => join(bin, name)) as [string, string, string];
    const wrappers = [cmd, ps1, sh].map(wrapperPath => ({ originalPath: wrapperPath, wrapperPath, backupPath: legacyShimBackupPath(wrapperPath) }));
    for (const { wrapperPath, backupPath } of wrappers) {
      fs.writeFileSync(backupPath, "native launcher of " + basename(wrapperPath));
      fs.writeFileSync(wrapperPath, oldCmd && wrapperPath === cmd ? previousTemplate("cmd", backupPath)
        : windowsShimContent(wrapperPath, backupPath).replaceAll(MARK + MARK, MARK));
    }
    expect(fs.readFileSync(ps1, "utf8")).toContain("& '" + wrappers[1]!.backupPath.replaceAll("'", "''") + "' @args");
    expect(fs.readFileSync(ps1, "utf8")).toContain(WINDOWS_SHIM_REVISION_MARKER);
    fs.writeFileSync(join(dir, "codex-shim.json"), JSON.stringify({ platform: "win32", ...wrappers[0], wrappers }));
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    const texts = () => wrappers.map(file => fs.readFileSync(file.wrapperPath, "utf8"));
    const before = texts();
    const expectRewritten = () => {
      const [cmdText, ps1Text, shText] = texts();
      expect(ps1Text).toContain("& '" + wrappers[1]!.backupPath.replace(MARK, MARK + MARK) + "' @args");
      // An older OpenCodex looks for this revision, so it does not write its own text back.
      expect(ps1Text).toContain(WINDOWS_SHIM_REVISION_MARKER);
      if (oldCmd) expectCurrent("cmd", cmd, wrappers[0]!.backupPath, "native launcher of codex.cmd");
      else expect(cmdText).toBe(before[0]!);
      expect(shText).toBe(before[2]!);
      for (const { wrapperPath, backupPath } of wrappers) expect(fs.readFileSync(backupPath, "utf8")).toBe("native launcher of " + basename(wrapperPath));
      expect(fs.readdirSync(bin).sort()).toEqual(wrappers.flatMap(file => [basename(file.wrapperPath), basename(file.backupPath)]).sort());
    };
    return { bin, wrappers, texts, before, expectRewritten };
  }
  const restore = (enabled = true) => autoRestoreCodexShim({ enabled: () => enabled, stabilitySleep: () => {} }).status;

  for (const oldCmd of [false, true]) {
    const cmdFate = oldCmd ? "with a CMD wrapper from before revision 1, which is refreshed too" : "and the CMD and Git Bash wrappers stay as they are";
    test("by an explicit install, " + cmdFate, () => {
      const { expectRewritten } = seedOld("O" + MARK + "Brien", oldCmd);
      expect(diagnoseCodexShim().healthy).toBe(false);
      expect(installCodexShim().installed).toBe(true);
      expectRewritten();
      expect(diagnoseCodexShim().healthy).toBe(true);
      expect(installCodexShim().installed).toBe(false);
    });

    test("by auto-restore, " + cmdFate, () => {
      const { expectRewritten } = seedOld("O" + MARK + "Brien", oldCmd);
      expect(restore()).toBe("restored");
      expectRewritten();
      expect(restore()).toBe("healthy");
    });
  }

  test("not when auto-restore is turned off", () => {
    const { texts, before } = seedOld("O" + MARK + "Brien");
    expect(restore(false)).toBe("disabled");
    expect(texts()).toEqual(before);
  });

  test("not when no path has such a mark: the wrapper is right and stays healthy", () => {
    const { texts, before } = seedOld("O'Brien");
    expect(diagnoseCodexShim().healthy).toBe(true);
    expect(restore()).toBe("healthy");
    expect(installCodexShim().installed).toBe(false);
    expect(texts()).toEqual(before);
  });

  test.skipIf(process.platform !== "win32")("the rewritten wrapper starts Codex with its arguments in Windows PowerShell, the old one does not", () => {
    const { wrappers } = seedOld("O" + MARK + "Brien");
    const { wrapperPath, backupPath } = wrappers[1]!;
    fs.writeFileSync(backupPath, "Write-Output ('started ' + ($args -join '|')); exit 23\r\n");
    const run = () => {
      const child = spawnSync(resolveTrustedWindowsPowerShellExe(), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", wrapperPath, "resume", "a b"],
        { encoding: "utf8", windowsHide: true, timeout: 50_000, env: { ...process.env, OCX_SHIM_BYPASS: "1" } });
      return { status: child.status, output: child.stdout.trim() };
    };
    const old = run();
    expect(old.output).not.toContain("started");
    expect(old.status).not.toBe(23);
    expect(installCodexShim().installed).toBe(true);
    expect(run()).toEqual({ status: 23, output: "started resume|a b" });
  }, 120_000);

  test("the wrappers that 2.100.32 and 2.100.33 wrote in such a folder are told apart", () => {
    // Fixed samples with their byte order mark, so that a change of the template cannot hide a mistake here.
    const written = JSON.parse(fs.readFileSync(fixturePath("codex-powershell-shims.json"), "utf8")) as Record<string, string>;
    expect(Object.fromEntries(Object.entries(written).map(([version, text]) => [version, { mark: text.charCodeAt(0), current: isCurrentWindowsShimText(text) }])))
      .toEqual({ "2.100.32": { mark: 0xfeff, current: false }, "2.100.33": { mark: 0xfeff, current: true } });
    for (const text of Object.values(written)) expect(isCurrentWindowsShimText(text.slice(1))).toBe(isCurrentWindowsShimText(text));
  });

  test("the position of the marks and other marks beside them do not matter", () => {
    const wrapper = (value: string) => "\uFEFF#!/usr/bin/env pwsh\n# " + WINDOWS_SHIM_REVISION_MARKER + "\n& " + value + " @args\n";
    const old = (path: string) => "'" + path.replaceAll("'", "''") + "'";
    const [low, high] = ["\u2018", MARK];
    for (const path of [high, "a" + high + "b", high + "a", "a" + high, low + high, high + low + high, "a" + low + high + "b", "'" + high, high + "'", "a'" + high + "'b", high + "a" + high]) {
      expect({ path, old: isCurrentWindowsShimText(wrapper(old(path))), now: isCurrentWindowsShimText(wrapper(quotePowerShell(path))) }).toEqual({ path, old: false, now: true });
    }
    for (const path of ["", "a b", "O'Brien", "'", "''"]) expect(isCurrentWindowsShimText(wrapper(old(path)))).toBe(true);
    // The one case that cannot be told apart from a doubled mark.
    expect(isCurrentWindowsShimText(wrapper(old(high + high)))).toBe(true);
  });

  test("not when the marks are doubled already, whichever of them it is", () => {
    for (const mark of ["\u2018", "\u2019", "\u201a", "\u201b"]) {
      const right = windowsShimContent(join(dir, "codex.ps1"), "C:\\O" + mark + "Brien\\codex.ps1");
      expect(right).toContain(mark + mark);
      expect(isCurrentWindowsShimText(right)).toBe(true);
      expect(isCurrentWindowsShimText(right.replace(mark + mark, mark))).toBe(false);
      // In CMD such a mark has no meaning.
      expect(isCurrentWindowsShimText(windowsShimContent(join(dir, "codex.cmd"), "C:\\O" + mark + "Brien\\codex.cmd"))).toBe(true);
    }
  });

  for (const rewriteFirst of [false, true]) {
    test("uninstall puts all three launchers back " + (rewriteFirst ? "after" : "without") + " the rewrite", () => {
      const { bin, wrappers } = seedOld("O" + MARK + "Brien");
      if (rewriteFirst) expect(installCodexShim().installed).toBe(true);
      expect(uninstallCodexShim().removed).toBe(true);
      for (const { originalPath } of wrappers) expect(fs.readFileSync(originalPath, "utf8")).toBe("native launcher of " + basename(originalPath));
      expect(fs.readdirSync(bin).sort()).toEqual(["codex", "codex.cmd", "codex.ps1"]);
      expect(fs.existsSync(join(dir, "codex-shim.json"))).toBe(false);
    });
  }
});

describe("obsolete Windows refresh transaction never clobbers a concurrent replacement", () => {
  const leftovers = (wrapper: string) => fs.readdirSync(dir).filter(name => name.startsWith(`${basename(wrapper)}.ocx-`));

  test("publishes the rendered wrapper and leaves no staging files", () => {
    const wrapper = join(dir, "codex.cmd");
    fs.writeFileSync(wrapper, "@echo off\r\nrem obsolete\r\n");
    const observed = stableShimPathProbe(wrapper)!;
    expect(refreshObsoleteWindowsShim(wrapper, observed, () => "current wrapper")).toBe(true);
    expect(fs.readFileSync(wrapper, "utf8")).toBe("current wrapper");
    expect(leftovers(wrapper)).toEqual([]);
  });

  test("a replacement published after the probe is put back untouched and nothing is rendered", () => {
    const wrapper = join(dir, "codex.cmd");
    fs.writeFileSync(wrapper, "@echo off\r\nrem obsolete\r\n");
    const observed = stableShimPathProbe(wrapper)!;
    fs.unlinkSync(wrapper);
    fs.writeFileSync(wrapper, "replacement native launcher from a concurrent installer");
    let rendered = false;
    expect(refreshObsoleteWindowsShim(wrapper, observed, () => { rendered = true; return "current wrapper"; })).toBe(false);
    expect(rendered).toBe(false);
    expect(fs.readFileSync(wrapper, "utf8")).toBe("replacement native launcher from a concurrent installer");
    expect(leftovers(wrapper)).toEqual([]);
  });

  test("a launcher published while staging keeps the path; only our obsolete copy is discarded", () => {
    const wrapper = join(dir, "codex.ps1");
    fs.writeFileSync(wrapper, "# obsolete");
    const observed = stableShimPathProbe(wrapper)!;
    expect(refreshObsoleteWindowsShim(wrapper, observed, () => {
      fs.writeFileSync(wrapper, "replacement published mid-refresh");
      return "current wrapper";
    })).toBe(false);
    expect(fs.readFileSync(wrapper, "utf8")).toBe("replacement published mid-refresh");
    expect(leftovers(wrapper)).toEqual([]);
  });

  test.skipIf(process.platform === "win32")("a link planted at the stage path is never written through", () => {
    const wrapper = join(dir, "codex.cmd");
    fs.writeFileSync(wrapper, "@echo off\r\nrem obsolete\r\n");
    const victim = join(dir, "unrelated-launcher");
    fs.writeFileSync(victim, "unrelated launcher bytes");
    const staged = `${wrapper}.ocx-refresh-planted.cmd`;
    fs.symlinkSync(victim, staged);
    const observed = stableShimPathProbe(wrapper)!;
    expect(refreshObsoleteWindowsShim(wrapper, observed, () => "current wrapper", staged)).toBe(false);
    expect(fs.readFileSync(victim, "utf8")).toBe("unrelated launcher bytes");
    expect(fs.lstatSync(staged).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(wrapper, "utf8")).toBe("@echo off\r\nrem obsolete\r\n");
  });

  test("a partial sibling upgrade resumes automatically instead of deferring forever", () => {
    const cmd = join(dir, "codex.cmd"), ps1 = join(dir, "codex.ps1");
    const wrappers = [cmd, ps1].map(wrapperPath => ({ originalPath: wrapperPath, wrapperPath, backupPath: legacyShimBackupPath(wrapperPath) }));
    for (const file of wrappers) fs.writeFileSync(file.backupPath, "native fixture launcher");
    fs.writeFileSync(cmd, buildWindowsCodexShim(wrappers[0]!.backupPath, "C:\\bun.exe", "C:\\cli.ts", "process"));
    fs.writeFileSync(ps1, previousTemplate("ps1", wrappers[1]!.backupPath));
    fs.writeFileSync(join(dir, "codex-shim.json"), JSON.stringify({ platform: "win32", ...wrappers[0], wrappers }));
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    expect(autoRestoreCodexShim({ enabled: () => true, stabilitySleep: () => {} }).status).toBe("restored");
    expectCurrent("ps1", ps1, wrappers[1]!.backupPath);
    expect(autoRestoreCodexShim({ enabled: () => true, stabilitySleep: () => {} }).status).toBe("healthy");
  });
});

describe("round-4 identity bindings", () => {
  const obsoleteCmd = "@echo off\r\nrem obsolete\r\n";

  test.skipIf(process.platform === "win32")("a stage swapped for a link just before publication is withdrawn", () => {
    const wrapper = join(dir, "codex.cmd"), victim = join(dir, "unrelated-launcher.cmd");
    fs.writeFileSync(wrapper, obsoleteCmd);
    fs.writeFileSync(victim, "unrelated launcher bytes");
    const observed = stableShimPathProbe(wrapper)!;
    const link = fs.linkSync;
    let swapped = false;
    const spy = spyOn(fs, "linkSync").mockImplementation(((source: fs.PathLike, destination: fs.PathLike) => {
      if (!swapped && String(source).includes(".ocx-refresh-")) {
        fs.unlinkSync(source); fs.symlinkSync(victim, source); swapped = true;
      }
      return link(source, destination);
    }) as typeof fs.linkSync);
    try {
      expect(refreshObsoleteWindowsShim(wrapper, observed, () => "current wrapper")).toBe(false);
    } finally { spy.mockRestore(); }
    expect(swapped).toBe(true);
    expect(fs.readFileSync(victim, "utf8")).toBe("unrelated launcher bytes");
    expect(fs.lstatSync(wrapper).isSymbolicLink()).toBe(false);
    expect(fs.statSync(wrapper).ino).not.toBe(fs.statSync(victim).ino);
    expect(fs.readFileSync(wrapper, "utf8")).toBe(obsoleteCmd);
  });

  test("an aside substituted before a failed publication is never restored as the launcher", () => {
    const wrapper = join(dir, "codex.cmd");
    fs.writeFileSync(wrapper, obsoleteCmd);
    const observed = stableShimPathProbe(wrapper)!;
    const link = fs.linkSync;
    let substituted = "";
    const spy = spyOn(fs, "linkSync").mockImplementation(((source: fs.PathLike, destination: fs.PathLike) => {
      if (!substituted && String(source).includes(".ocx-refresh-")) {
        substituted = fs.readdirSync(dir).find(name => name.includes(".ocx-obsolete-"))!;
        fs.unlinkSync(join(dir, substituted));
        fs.writeFileSync(join(dir, substituted), "foreign aside bytes");
        throw Object.assign(new Error("transient sharing failure"), { code: "EACCES" });
      }
      return link(source, destination);
    }) as typeof fs.linkSync);
    try {
      expect(refreshObsoleteWindowsShim(wrapper, observed, () => "current wrapper")).toBe(false);
    } finally { spy.mockRestore(); }
    expect(substituted).not.toBe("");
    expect(fs.existsSync(wrapper)).toBe(false);
    expect(fs.readFileSync(join(dir, substituted), "utf8")).toBe("foreign aside bytes");
  });

  test("a current sibling replaced during the stability wait defers without adopting it", () => {
    const cmd = join(dir, "codex.cmd"), ps1 = join(dir, "codex.ps1");
    const wrappers = [cmd, ps1].map(wrapperPath => ({ originalPath: wrapperPath, wrapperPath, backupPath: legacyShimBackupPath(wrapperPath) }));
    for (const file of wrappers) fs.writeFileSync(file.backupPath, "native fixture launcher");
    fs.writeFileSync(cmd, buildWindowsCodexShim(wrappers[0]!.backupPath, "C:\\bun.exe", "C:\\cli.ts", "process"));
    const obsolete = previousTemplate("ps1", wrappers[1]!.backupPath);
    fs.writeFileSync(ps1, obsolete);
    fs.writeFileSync(join(dir, "codex-shim.json"), JSON.stringify({ platform: "win32", ...wrappers[0], wrappers }));
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    expect(autoRestoreCodexShim({ enabled: () => true, stabilitySleep: () => {
      fs.unlinkSync(cmd);
      fs.writeFileSync(cmd, "replacement native launcher");
    } }).status).toBe("deferred");
    expect(fs.readFileSync(cmd, "utf8")).toBe("replacement native launcher");
    expect(fs.readFileSync(wrappers[0]!.backupPath, "utf8")).toBe("native fixture launcher");
    expect(fs.readFileSync(ps1, "utf8")).toBe(obsolete);
  });
});

describe("round-5 availability", () => {
  test("no hard-link support leaves the wrapper in place and untouched", () => {
    const wrapper = join(dir, "codex.cmd");
    fs.writeFileSync(wrapper, "@echo off\r\nrem obsolete\r\n");
    const before = fs.statSync(wrapper, { bigint: true }).ino;
    const observed = stableShimPathProbe(wrapper)!;
    const spy = spyOn(fs, "linkSync").mockImplementation((() => { throw Object.assign(new Error("no links"), { code: "EPERM" }); }) as typeof fs.linkSync);
    try {
      expect(refreshObsoleteWindowsShim(wrapper, observed, () => "current wrapper")).toBe(false);
    } finally { spy.mockRestore(); }
    expect(fs.statSync(wrapper, { bigint: true }).ino).toBe(before);
    expect(fs.readdirSync(dir).filter(name => name.includes(".ocx-"))).toEqual([]);
  });

  test("links failing after displacement still restore the launcher", () => {
    const wrapper = join(dir, "codex.cmd");
    const obsolete = "@echo off\r\nrem obsolete\r\n";
    fs.writeFileSync(wrapper, obsolete);
    const observed = stableShimPathProbe(wrapper)!;
    const link = fs.linkSync;
    const spy = spyOn(fs, "linkSync").mockImplementation(((source: fs.PathLike, destination: fs.PathLike) => {
      if (String(source).includes(".ocx-link-probe-")) return link(source, destination);
      throw Object.assign(new Error("links became unavailable"), { code: "EPERM" });
    }) as typeof fs.linkSync);
    try {
      expect(refreshObsoleteWindowsShim(wrapper, observed, () => "current wrapper")).toBe(false);
    } finally { spy.mockRestore(); }
    expect(fs.readFileSync(wrapper, "utf8")).toBe(obsolete);
    expect(fs.readdirSync(dir).filter(name => name.includes(".ocx-"))).toEqual([]);
  });
});

describe("descriptor hygiene", () => {
  test("a failing stat of the moved wrapper closes its descriptor and restores the launcher", () => {
    const wrapper = join(dir, "codex.cmd");
    const obsolete = "@echo off\r\nrem obsolete\r\n";
    fs.writeFileSync(wrapper, obsolete);
    const observed = stableShimPathProbe(wrapper)!;
    const open = fs.openSync, close = fs.closeSync, fstat = fs.fstatSync;
    const opened = new Set<number>();
    const opening = spyOn(fs, "openSync").mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
      const fd = open(...args); opened.add(fd); return fd;
    }) as typeof fs.openSync);
    const closing = spyOn(fs, "closeSync").mockImplementation(((fd: number) => { opened.delete(fd); return close(fd); }) as typeof fs.closeSync);
    let injected = false;
    const stating = spyOn(fs, "fstatSync").mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => {
      if (!injected && fs.readdirSync(dir).some(name => name.includes(".ocx-obsolete-"))) {
        injected = true;
        throw Object.assign(new Error("injected fstat failure"), { code: "EIO" });
      }
      return (fstat as (...a: unknown[]) => unknown)(...args);
    }) as typeof fs.fstatSync);
    try {
      expect(refreshObsoleteWindowsShim(wrapper, observed, () => "current wrapper")).toBe(false);
    } finally { stating.mockRestore(); closing.mockRestore(); opening.mockRestore(); }
    expect(injected).toBe(true);
    expect(opened.size).toBe(0);
    expect(fs.readFileSync(wrapper, "utf8")).toBe(obsolete);
    expect(fs.readdirSync(dir).filter(name => name.includes(".ocx-"))).toEqual([]);
  });
});

describe("Windows codex.cmd self-overwrite protection (#10128)", () => {
  // The short-lived revision-1 template launched Codex inside the ensure block as well.
  function groupedCmd(current: string): string {
    return current.replace(":ensure_ocx\r\nsetlocal", ":ensure_ocx\r\n(\r\nsetlocal")
      .replace("endlocal\r\n:run_codex", 'endlocal\r\n"%OCX_REAL_CODEX%" %*\r\nexit /b\r\n)\r\n:run_codex');
  }

  test("install replaces a grouped revision-1 CMD wrapper once and keeps the backing launcher", () => {
    const { wrapper, backing } = seed("cmd");
    const grouped = groupedCmd(windowsShimContent(wrapper, backing));
    expect(grouped).toContain(':ensure_ocx\r\n(\r\nsetlocal\r\nset "OCX_CODEX_CMD_SHIM=1"');
    fs.writeFileSync(wrapper, grouped);
    expect(diagnoseCodexShim().healthy).toBe(false);
    expect(installCodexShim().installed).toBe(true);
    expectCurrent("cmd", wrapper, backing);
    expect(fs.readFileSync(wrapper, "utf8")).toContain("endlocal\r\n:run_codex\r\n");
    expect(diagnoseCodexShim().healthy).toBe(true);
    expect(installCodexShim().installed).toBe(false);
  });

  test("auto-restore waits for a grouped revision-1 CMD wrapper to finish before upgrading it", () => {
    const { wrapper, backing } = seed("cmd");
    const grouped = groupedCmd(buildWindowsCodexShim(backing, "C:\\Tools\\ocx.exe", "", "standalone"));
    fs.writeFileSync(wrapper, grouped);
    const restore = (env = {}) => autoRestoreCodexShim({ enabled: () => true, stabilitySleep: () => {}, env }).status;
    expect(restore({ OCX_CODEX_CMD_SHIM: "1" })).toBe("deferred");
    expect(fs.readFileSync(wrapper, "utf8")).toBe(grouped);
    expect(restore()).toBe("restored");
    expectCurrent("cmd", wrapper, backing);
    expect(fs.readFileSync(wrapper, "utf8")).toContain("endlocal\r\n:run_codex\r\n");
    expect(restore()).toBe("healthy");
  });

  test("a grouped CMD launch beyond the header is refreshed while both top-level variants stay untouched", () => {
    const { wrapper, backing } = seed("cmd");
    const restore = () => autoRestoreCodexShim({ enabled: () => true, stabilitySleep: () => {}, env: {} }).status;
    for (const path of ["tools-within-a-deep-tree\\".repeat(190), "자료\\".repeat(1250)]) {
      const base = "C:\\" + path;
      const current = buildWindowsCodexShim(backing, base + "bun.exe", base + "cli.ts", "process", base + "token.txt");
      const old = groupedCmd(current);
      expect(Buffer.byteLength(old.slice(0, old.indexOf(":ensure_ocx")))).toBeGreaterThan(16 * 1024);
      for (const text of [current, current.replace('set "OCX_CODEX_CMD_SHIM=1"\r\n', "")]) {
        fs.writeFileSync(wrapper, text);
        const before = fs.statSync(wrapper, { bigint: true });
        expect(restore()).toBe("healthy");
        expect(fs.readFileSync(wrapper, "utf8")).toBe(text);
        expect(fs.statSync(wrapper, { bigint: true }).mtimeNs).toBe(before.mtimeNs);
      }
      fs.writeFileSync(wrapper, old);
      expect(restore()).toBe("restored");
      expectCurrent("cmd", wrapper, backing);
      expect(restore()).toBe("healthy");
    }
  });

  test("an unrecognized ending or a changed long CMD wrapper defers automatic repair", () => {
    const { wrapper, backing } = seed("cmd");
    const path = "C:\\" + "tools-within-a-deep-tree\\".repeat(190);
    const current = buildWindowsCodexShim(backing, path + "bun.exe", path + "cli.ts", "process", path + "token.txt");
    const old = groupedCmd(current);
    const unknown = old + "rem unrecognized ending\r\n";
    fs.writeFileSync(wrapper, unknown);
    expect(autoRestoreCodexShim({ enabled: () => true, stabilitySleep: () => {}, env: {} }).status).toBe("deferred");
    expect(fs.readFileSync(wrapper, "utf8")).toBe(unknown);
    fs.writeFileSync(wrapper, old);
    expect(autoRestoreCodexShim({
      enabled: () => true, env: {}, stabilitySleep: () => { fs.writeFileSync(wrapper, current); },
    }).status).toBe("deferred");
    expect(fs.readFileSync(wrapper, "utf8")).toBe(current);
    expect(fs.readFileSync(backing, "utf8")).toBe("native fixture launcher");
  });

  test("a short read cannot hide the grouped CMD launch or authorize repair after early EOF", () => {
    const { wrapper, backing } = seed("cmd");
    const old = groupedCmd(windowsShimContent(wrapper, backing));
    fs.writeFileSync(wrapper, old);
    const realRead = fs.readSync;
    let earlyEOF = false;
    const read = spyOn(fs, "readSync").mockImplementation(((fd: number, buffer: NodeJS.ArrayBufferView, offset: number, length: number, position: number | null) =>
      earlyEOF && offset > 0 ? 0 : realRead(fd, buffer, offset, Math.min(length, 1), position)) as typeof fs.readSync);
    try {
      const probe = stableShimPathProbe(wrapper);
      expect(probe?.prefix).toBe(old);
      expect(isCurrentShimProbe(probe!, "win32")).toBe(false);
      earlyEOF = true;
      expect(stableShimPathProbe(wrapper)).toBeNull();
    } finally { read.mockRestore(); }
    expect(fs.readFileSync(wrapper, "utf8")).toBe(old);
  });

  test("only the grouped revision-1 CMD launch needs an upgrade", () => {
    const current = buildWindowsCodexShim("C:\\Tools (test)\\codex.cmd", "C:\\bun.exe", "C:\\cli.ts", "process");
    const earlier = current.replace('set "OCX_CODEX_CMD_SHIM=1"\r\n', "");
    expect(earlier).not.toBe(current);
    for (const good of [current, earlier]) {
      expect(isCurrentWindowsShimText(good)).toBe(true);
      expect(isCurrentWindowsShimText(good.slice(0, good.indexOf(":ensure_ocx")))).toBe(true);
    }
    expect(isCurrentWindowsShimText(groupedCmd(current).replaceAll("\r\n", "\n"))).toBe(false);
  });

  test("new codex.cmd template scopes OCX_CODEX_CMD_SHIM=1 to ensure and launches codex at top-level :run_codex", () => {
    const script = buildWindowsCodexShim("C:\\Tools\\codex-real.exe", "C:\\Bun\\bun.exe", "C:\\ocx\\cli.ts", "bundled");
    const ensureBlock = script.slice(script.indexOf(":ensure_ocx"), script.indexOf(":run_codex"));
    expect(ensureBlock).toContain(":ensure_ocx\r\nsetlocal\r\n");
    expect(ensureBlock).toContain('set "OCX_CODEX_CMD_SHIM=1"');
    expect(ensureBlock).toContain('"%OCX_BUN%" "%OCX_CLI%" ensure >nul 2>nul');
    expect(ensureBlock).toEndWith("endlocal\r\n");
    expect(ensureBlock).not.toContain('"%OCX_REAL_CODEX%"');
    expect(script.slice(script.indexOf(":run_codex"))).toBe(':run_codex\r\n"%OCX_REAL_CODEX%" %*\r\n');
    // Scoped strictly to ensure (inside setlocal..endlocal), never leaked to codex.
    expect(ensureBlock.indexOf('set "OCX_CODEX_CMD_SHIM=1"')).toBeGreaterThan(ensureBlock.indexOf("setlocal"));
    expect(ensureBlock.indexOf('set "OCX_CODEX_CMD_SHIM=1"')).toBeLessThan(ensureBlock.indexOf("endlocal"));
  });

  test("codexCommandCanBypass accepts both current and pre-#10128 revision-1 codex.cmd templates", async () => {
    const { codexCommandCanBypass } = await import("../../src/cli/codex-launch-command");
    const current = buildWindowsCodexShim("C:\\Tools\\codex-real.exe", "C:\\Bun\\bun.exe", "C:\\ocx\\cli.ts", "process", "C:\\ocx\\service-api-token");
    const currentPath = join(dir, "current-codex.cmd");
    fs.writeFileSync(currentPath, current);
    expect(codexCommandCanBypass(currentPath, process.env, "win32")).toBe(true);

    const legacyRev1 = current.replace(":ensure_ocx\r\nsetlocal\r\nset \"OCX_CODEX_CMD_SHIM=1\"\r\n", ":ensure_ocx\r\nsetlocal\r\n");
    const legacyRev1Path = join(dir, "legacy-rev1-codex.cmd");
    fs.writeFileSync(legacyRev1Path, legacyRev1);
    expect(codexCommandCanBypass(legacyRev1Path, process.env, "win32")).toBe(true);

    const tampered = current.replace('if not "%OCX_SHIM_BYPASS%"=="" goto run_codex', "rem bypass removed");
    const tamperedPath = join(dir, "tampered-codex.cmd");
    fs.writeFileSync(tamperedPath, tampered);
    expect(codexCommandCanBypass(tamperedPath, process.env, "win32")).toBe(false);
  });

  test("autoRestoreCodexShim never overwrites an obsolete codex.cmd while invoked from codex.cmd", async () => {
    const { isInvokedFromWindowsCmdShim } = await import("../../src/codex/shim-windows-refresh");
    expect(isInvokedFromWindowsCmdShim({})).toBe(false);
    expect(isInvokedFromWindowsCmdShim({ OCX_BUN_RUNTIME_SOURCE: "process", OCX_BUN_RUNTIME_PATH: "C:\\bun.exe" })).toBe(false);
    expect(isInvokedFromWindowsCmdShim({ OCX_CODEX_CMD_SHIM: "1" })).toBe(true);
    expect(isInvokedFromWindowsCmdShim({ OCX_REAL_CODEX: "C:\\codex.opencodex-real.cmd", OCX_BUN: "C:\\bun.exe" })).toBe(true);
    expect(isInvokedFromWindowsCmdShim({ OCX_REAL_CODEX: "C:\\codex.opencodex-real.cmd", OCX_CLI: "C:\\cli.ts" })).toBe(true);
    expect(isInvokedFromWindowsCmdShim({ OCX_REAL_CODEX: "C:\\codex.opencodex-real.cmd", OCX_API_TOKEN_FILE: "C:\\token" })).toBe(true);

    // Seed an obsolete codex.cmd AND obsolete codex.ps1 together.
    const bin = join(dir, "npm-bin");
    fs.mkdirSync(bin);
    const cmdPath = join(bin, "codex.cmd");
    const ps1Path = join(bin, "codex.ps1");
    const cmdBackup = legacyShimBackupPath(cmdPath);
    const ps1Backup = legacyShimBackupPath(ps1Path);
    const oldCmd = previousTemplate("cmd", cmdBackup);
    const oldPs1 = previousTemplate("ps1", ps1Backup);
    fs.writeFileSync(cmdBackup, "native cmd");
    fs.writeFileSync(ps1Backup, "native ps1");
    fs.writeFileSync(cmdPath, oldCmd);
    fs.writeFileSync(ps1Path, oldPs1);
    fs.writeFileSync(join(dir, "codex-shim.json"), JSON.stringify({
      platform: "win32",
      originalPath: cmdPath,
      wrapperPath: cmdPath,
      backupPath: cmdBackup,
      wrappers: [
        { originalPath: cmdPath, wrapperPath: cmdPath, backupPath: cmdBackup },
        { originalPath: ps1Path, wrapperPath: ps1Path, backupPath: ps1Backup },
      ],
    }));
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });

    // Pre-existing old codex.cmd invocation (no OCX_CODEX_CMD_SHIM, only OCX_REAL_CODEX + OCX_CLI):
    const deferredOld = autoRestoreCodexShim({
      enabled: () => true,
      stabilitySleep: () => {},
      env: { OCX_REAL_CODEX: cmdBackup, OCX_CLI: "C:\\ocx\\cli.ts" },
    });
    expect(deferredOld.status).toBe("deferred");
    // codex.cmd MUST remain untouched while cmd.exe is executing it.
    expect(fs.readFileSync(cmdPath, "utf8")).toBe(oldCmd);
    // Sibling codex.ps1 (unaffected by cmd.exe) was safely refreshed.
    expectCurrent("ps1", ps1Path, ps1Backup, "native ps1");

    // Dedicated marker also defers codex.cmd refresh.
    const deferredNew = autoRestoreCodexShim({
      enabled: () => true,
      stabilitySleep: () => {},
      env: { OCX_CODEX_CMD_SHIM: "1" },
    });
    expect(deferredNew.status).toBe("deferred");
    expect(fs.readFileSync(cmdPath, "utf8")).toBe(oldCmd);

    // Outside codex.cmd, auto-restore upgrades codex.cmd cleanly.
    const upgraded = autoRestoreCodexShim({
      enabled: () => true,
      stabilitySleep: () => {},
      env: {},
    });
    expect(upgraded.status).toBe("restored");
    expectCurrent("cmd", cmdPath, cmdBackup, "native cmd");
    expect(fs.readFileSync(cmdPath, "utf8")).toContain('set "OCX_CODEX_CMD_SHIM=1"');
  });
});
