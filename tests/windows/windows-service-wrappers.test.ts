/**
 * The scheduler-wrapper killer must terminate THIS installation's wrappers and
 * nothing else.
 *
 * Two copies of this logic existed. src/service.ts matched canonical full paths
 * as complete command-line tokens; src/update/job.ts matched the bare filenames
 * with -like '*name*'. On a machine with two OpenCodex homes under one account,
 * a dashboard update for home A could force-terminate home B's wrapper, and any
 * unrelated process whose command line contained either filename matched too.
 *
 * The killer spawns PowerShell and reports nothing, so the generated script is
 * the only observable surface. Asserting that the script merely *contains*
 * IndexOf/before/after would pass for a broken matcher that kept those tokens,
 * so these cases port the rule to JS and run real command lines through it. The
 * port is pinned to the shipped script by `matchRuleMatchesScript` below: if
 * the PowerShell changes shape, that test fails and this file must be revisited.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { windowsWrapperKillScript } from "../../src/lib/windows-service-wrappers";
import { repoPath } from "../helpers/repo-root";

const read = (rel: string) => readFileSync(repoPath(rel), "utf8");

const HOME_A = "C:\\Users\\ocx\\.opencodex";
const HOME_B = "C:\\Users\\ocx\\other-home\\.opencodex";
const script = (home: string) => join(home, "opencodex-service.cmd");
const launcher = (home: string) => join(home, "opencodex-service-launcher.vbs");

/**
 * The shipped rule, in JS: find the pattern case-insensitively, then require the
 * characters on both sides to be whitespace or a quote (start/end of the line
 * counts as whitespace). Mirrors the PowerShell at
 * src/lib/windows-service-wrappers.ts.
 */
function killsCommandLine(commandLine: string, patterns: readonly string[]): boolean {
  const boundary = /[\s"']/;
  for (const pattern of patterns) {
    let at = 0;
    while (at < commandLine.length) {
      at = commandLine.toLowerCase().indexOf(pattern.toLowerCase(), at);
      if (at < 0) break;
      const before = at > 0 ? commandLine[at - 1]! : " ";
      const end = at + pattern.length;
      const after = end < commandLine.length ? commandLine[end]! : " ";
      if (boundary.test(before) && boundary.test(after)) return true;
      at += 1;
    }
  }
  return false;
}

const patterns = [script(HOME_A), launcher(HOME_A)];

describe("which command lines the wrapper killer stops", () => {
  test("this installation's own wrappers are killed", () => {
    expect(killsCommandLine(`cmd.exe /c "${script(HOME_A)}"`, patterns)).toBe(true);
    expect(killsCommandLine(`wscript.exe "${launcher(HOME_A)}" //B`, patterns)).toBe(true);
    // Unquoted, as Task Scheduler may present it.
    expect(killsCommandLine(`cmd.exe /c ${script(HOME_A)}`, patterns)).toBe(true);
  });

  test("another OpenCodex home under the same account survives", () => {
    // The defect this replaces: -like '*opencodex-service.cmd*' matched here.
    expect(killsCommandLine(`cmd.exe /c "${script(HOME_B)}"`, patterns)).toBe(false);
    expect(killsCommandLine(`wscript.exe "${launcher(HOME_B)}" //B`, patterns)).toBe(false);
  });

  test("a longer path that merely ends with our path is not a token", () => {
    expect(killsCommandLine(`cmd.exe /c "C:\\backup\\${script(HOME_A)}"`, patterns)).toBe(false);
  });

  test("a path that merely starts with ours is not a token", () => {
    expect(killsCommandLine(`cmd.exe /c "${script(HOME_A)}.bak"`, patterns)).toBe(false);
  });

  test("an unrelated process merely naming the file is not killed", () => {
    expect(killsCommandLine("notepad.exe opencodex-service.cmd", patterns)).toBe(false);
    expect(killsCommandLine('findstr /c:"opencodex-service-launcher.vbs" log.txt', patterns)).toBe(false);
  });

  test("a native WinSW command line is not treated as a scheduler wrapper", () => {
    expect(killsCommandLine('"C:\\pkg\\bun.exe" "C:\\pkg\\src\\cli\\index.ts" start --port 10100', patterns)).toBe(false);
  });

  test("matching is case-insensitive, as Windows paths are", () => {
    expect(killsCommandLine(`cmd.exe /c "${script(HOME_A).toUpperCase()}"`, patterns)).toBe(true);
  });
});

test("a look-alike prefix does not hide the real token behind it", () => {
  // A first occurrence that is only a glued suffix must not end the scan: the
  // genuine wrapper path later in the same command line is still a kill match.
  expect(killsCommandLine("cmd.exe /c " + script(HOME_A) + ".bak ^& " + script(HOME_A), patterns)).toBe(true);
  expect(killsCommandLine("cmd.exe /c " + script(HOME_A) + ".bak", patterns)).toBe(false);
});

describe("the generated script still implements that rule", () => {
  test("matchRuleMatchesScript", () => {
    // Pins the JS port above to the shipped PowerShell. If the script stops
    // using ordinal-insensitive IndexOf plus both boundary checks, the port is
    // no longer a faithful model and the cases above prove nothing.
    const ps = windowsWrapperKillScript(patterns);
    expect(ps).toContain("IndexOf($p, $i, [System.StringComparison]::OrdinalIgnoreCase)");
    expect(ps).toContain("$before = if ($i -gt 0)");
    expect(ps).toContain("$after = if ($end -lt $c.Length)");
    expect(ps).toContain("if ($before -match");
    expect(ps).toContain("-and $after -match");
    expect(ps).not.toContain("-like");
  });

  test("the script carries this home's canonical paths, not bare filenames", () => {
    const ps = windowsWrapperKillScript(patterns);
    expect(ps).toContain(script(HOME_A));
    expect(ps).toContain(launcher(HOME_A));
    expect(ps).not.toContain(script(HOME_B));
    expect(ps).not.toContain("@('opencodex-service.cmd'");
  });

  test("the caller's own process is always excluded", () => {
    expect(windowsWrapperKillScript(patterns)).toContain("$_.ProcessId -eq $PID");
  });

  test("a path containing a quote is escaped, not injected", () => {
    const odd = "C:\\Users\\o'brien\\.opencodex\\opencodex-service.cmd";
    expect(windowsWrapperKillScript([odd])).toContain("C:\\Users\\o''brien\\.opencodex\\opencodex-service.cmd");
  });
});

describe("every teardown path ends wrappers through the checked stop (#7771)", () => {
  test("no stop path keeps a private matcher or the best-effort sweep", () => {
    for (const rel of ["src/service/windows-ops.ts", "src/service/orchestration.ts", "src/update/job-windows-restart.ts", "src/update/guarded-runtime-ops.ts"]) {
      const src = read(rel);
      expect(src).not.toContain("killWindowsSchedulerWrappers");
      expect(src).not.toContain("killWindowsServiceWrapperProcesses");
      expect(src).not.toContain("-like ('*' + $p + '*')");
      expect(src).not.toContain("$pats = @('opencodex-service.cmd'");
    }
    // The one matcher is the binding rule; the service stop and the updater reach it through Part A.
    expect(read("src/service/orchestration.ts")).toContain("runWindowsServiceStopPartA(request)");
    expect(read("src/update/guarded-runtime-ops.ts")).toContain("runWindowsServiceStopPartA({ authorize: mutationGate(authorize, \"service\"), allowUnderOwnWrapper: true })");
  });
});


describe("scheduler child exit contract", () => {
  test("zero and failure exits reach the cooldown; only explicit stay-out terminates", async () => {
    const { buildWindowsServiceScript } = await import("../../src/service/windows-taskxml");
    for (const cli of ["C:\\ocx\\cli.ts", null]) {
      const batch = buildWindowsServiceScript({ bun: "C:\\ocx\\bun.exe", bunRuntimeSource: "bundled", cli }, 10100, []);
      const tail = batch.slice(batch.indexOf(' start --port 10100')).split("\r\n").slice(1);
      expect(tail.slice(0, 6)).toEqual([
        'if "%ERRORLEVEL%"=="42" goto stopped',
        '>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] child exited with code %ERRORLEVEL%; restarting in 5s',
        'ping -n 6 127.0.0.1 >nul',
        'goto loop',
        ':stopped',
        'endlocal',
      ]);
      expect(batch).toContain('set "OCX_WINDOWS_WRAPPER_PROTOCOL=1"');
      expect(batch).toContain('set "ERRORLEVEL="');
      expect(batch).toContain('exit /b 0');
    }
  });
});


test("stay-out exit code is opt-in for new wrappers, preserving legacy services", async () => {
  const { serviceStayOutExitCode } = await import("../../src/service/windows-wrapper-exit");
  expect(serviceStayOutExitCode({})).toBe(0);
  expect(serviceStayOutExitCode({ OCX_SERVICE: "1" })).toBe(0);
  expect(serviceStayOutExitCode({ OCX_WINDOWS_WRAPPER_PROTOCOL: "1" })).toBe(0);
  expect(serviceStayOutExitCode({ OCX_SERVICE: "1", OCX_WINDOWS_WRAPPER_PROTOCOL: "1" })).toBe(42);
  expect(serviceStayOutExitCode({ OCX_SERVICE: "1", OCX_WINDOWS_WRAPPER_PROTOCOL: "2" })).toBe(0);
  const cli = read("src/cli/index.ts");
  const branches = [...cli.matchAll(/if \(decision === "service-stay-out"\) \{([\s\S]*?)\n\s*\}/g)];
  expect(branches).toHaveLength(3);
  for (const branch of branches) expect(branch[1]).toContain("serviceStayOutExitCode()");
});

test.skipIf(process.platform !== "win32")("cmd restarts zero/crash exits and stops on explicit stay-out", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { spawnSync } = await import("node:child_process");
  const { buildWindowsServiceScript } = await import("../../src/service/windows-taskxml");
  const dir = mkdtempSync(join(tmpdir(), "ocx-wrapper-exit-"));
  try {
    const batch = buildWindowsServiceScript({ bun: "bun.exe", bunRuntimeSource: "bundled", cli: null }, 10100, []);
    const tail = batch.slice(batch.indexOf(' start --port 10100')).split("\r\n").slice(1).join("\r\n").split(":restore_backup")[0];
    for (const code of [0, 1, 42, 43, -1073741510]) {
      const file = join(dir, "exit.cmd");
      // Exercise the generated control flow; replace only the cooldown to keep this fast.
      writeFileSync(file, '@echo off\r\nsetlocal EnableExtensions DisableDelayedExpansion\r\nset "ERRORLEVEL="\r\nset "OCX_SERVICE_LOG=NUL"\r\n'
        + `cmd /d /c exit ${code}\r\n` + tail.replace("ping -n 6 127.0.0.1 >nul", "rem skip cooldown")
        + '\r\n:loop\r\nexit /b 99\r\n');
      const result = spawnSync("cmd.exe", ["/d", "/c", file], { timeout: 5000, env: { ...process.env, ERRORLEVEL: "42" } });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(code === 42 ? 0 : 99);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform !== "win32")("the wrapper and a kept previous version", () => {
  const PKG_NAME = "@bitkyc08/opencodex";
  const setup = async () => {
    const { copyFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { copyUpdateRuntime } = await import("../helpers/update-runtime-tree");
    const { openLauncherActivation } = await import("../../src/update/launcher-update-flow.mjs");
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-wrapper-kept-")));
    const scope = join(dir, "scope (test)!"), pkg = join(scope, "opencodex"), home = join(dir, "home (test)!");
    mkdirSync(home);
    const tree = (root: string, version: string) => {
      mkdirSync(join(root, "node_modules", "bun", "bin"), { recursive: true });
      mkdirSync(join(root, "node_modules", "zod"), { recursive: true });
      copyUpdateRuntime(root);
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: PKG_NAME, version, dependencies: { bun: "1", zod: "1" } }));
      writeFileSync(join(root, "node_modules", "zod", "package.json"), "{}");
      writeFileSync(join(root, "node_modules", "bun", "package.json"), "{}");
      copyFileSync(process.execPath, join(root, "node_modules", "bun", "bin", "bun.exe"));
    };
    tree(pkg, "1.0.0");
    const staged = join(dir, "staged");
    tree(staged, "2.0.0");
    const active = openLauncherActivation({ home, packageDir: pkg, currentVersion: "1.0.0", targetVersion: "2.0.0", snapshotRequired: false });
    try {
      active.beforeSpawn();
      expect(active.swap({ stagedPackage: staged, beforeActivate() {}, mayReplacePackage: () => true }).ok).toBe(true);
    } finally { active.release(); }
    // The layout of an updater that died between the two renames.
    const kept = join(scope, ".ocx-lkg-1.0.0");
    renameSync(pkg, join(dir, "displaced"));
    const mark = (name: string) => writeFileSync(join(scope, ".ocx-restore"), name + "\r\n");
    return { dir, scope, pkg, home, kept, mark };
  };
  const restore = async (box: { dir: string; pkg: string; home: string }) => {
    const { writeFileSync } = await import("node:fs");
    const { spawnSync } = await import("node:child_process");
    const { buildWindowsServiceScript } = await import("../../src/service/windows-taskxml");
    const log = join(box.dir, "service.log"), file = join(box.dir, "restore.cmd");
    const batch = buildWindowsServiceScript({ bun: join(box.pkg, "bun.cmd"), bunRuntimeSource: "bundled", cli: join(box.pkg, "src", "cli", "index.ts") }, 10100, []);
    writeFileSync(file, ["@echo off", "setlocal EnableExtensions DisableDelayedExpansion", 'set "OCX_PKG_DIR=' + box.pkg + '"', 'set "OPENCODEX_HOME=' + box.home + '"',
      'set "OCX_SERVICE_LOG=' + log + '"', "call :restore_backup", "exit /b 0", batch.slice(batch.indexOf("\r\n:restore_backup\r\n") + 2)].join("\r\n"));
    const result = spawnSync("cmd.exe", ["/d", "/c", file], { timeout: 30_000, encoding: "utf8", cwd: box.dir });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const lines = readFileSync(log, "utf8");
    rmSync(log);
    return lines;
  };
  const version = (root: string) => { try { return JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version as string; } catch { return null; } };
  const { existsSync, mkdirSync, rmSync, writeFileSync } = require("node:fs") as typeof import("node:fs");

  test("puts back the named version without running it, and never an older backup", async () => {
    const box = await setup();
    try {
      const stale = join(box.scope, ".ocx-backup-2026-12-01T00-00-00-000Z", "opencodex");
      mkdirSync(stale, { recursive: true });
      writeFileSync(join(stale, "package.json"), JSON.stringify({ name: PKG_NAME, version: "0.5.0" }));
      // An older version has no code that could answer the wrapper, and a damaged one must not be asked.
      rmSync(join(box.kept, "node_modules", "bun"), { recursive: true });
      box.mark(".ocx-lkg-1.0.0");
      expect(await restore(box)).toContain("restored previous install");
      expect(version(box.pkg)).toBe("1.0.0");
      expect(version(stale)).toBe("0.5.0");
      expect(existsSync(join(box.scope, ".ocx-restore"))).toBe(false);
    } finally { rmSync(box.dir, { recursive: true, force: true }); }
  }, 120_000);

  test("moves nothing without the exact name, or while a package folder exists", async () => {
    const box = await setup();
    try {
      const stale = join(box.scope, ".ocx-backup-2026-12-01T00-00-00-000Z", "opencodex");
      mkdirSync(stale, { recursive: true });
      writeFileSync(join(stale, "package.json"), JSON.stringify({ name: PKG_NAME, version: "0.5.0" }));
      // Without the mark the journal says that nothing was interrupted, for example after an uninstall.
      expect(await restore(box)).toContain("no restorable backup found");
      for (const name of [".ocx-lkg-1", "x.ocx-lkg-1.0.0", ".ocx-lkg-*", ".ocx-lkg-9.9.9", '.ocx-lkg-1.0.0" & mkdir pwned & rem "']) {
        box.mark(name);
        expect(await restore(box), name).toContain("no restorable backup found");
      }
      expect([version(box.pkg), version(box.kept), version(stale)]).toEqual([null, "1.0.0", "0.5.0"]);
      box.mark(".ocx-lkg-1.0.0");
      mkdirSync(box.pkg);
      expect(await restore(box)).toContain("no restorable backup found");
      expect([version(box.pkg), version(box.kept)]).toEqual([null, "1.0.0"]);
    } finally { rmSync(box.dir, { recursive: true, force: true }); }
  }, 180_000);
});

for (const date of ["Wed 09/30/2026", "2026-09-30(수)", "2026/09/30 (水)"]) {
  for (const scenario of ["healthy", "missing bun", "missing cli", "restore bun", "restore cli", "incomplete folder", "empty backup", "standalone healthy", "standalone missing"] as const) {
    test.skipIf(process.platform !== "win32")(`cmd prelaunch with ${date}: ${scenario}`, async () => {
      const { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { spawnSync } = await import("node:child_process");
      const { buildWindowsServiceScript } = await import("../../src/service/windows-taskxml");
      const dir = mkdtempSync(join(tmpdir(), "ocx-wrapper-locale-"));
      try {
        // Every path used by recovery is disposable, including the live package.
        const pkg = join(dir, "package (test)!");
        const bun = join(pkg, "bun.cmd");
        const cli = join(pkg, "src", "cli", "index.ts");
        const log = join(dir, "service.log");
        const backup = join(dir, ".ocx-backup-20260930 (test)!", "opencodex");
        // Pad past the real-Bun size gate with lines cmd never reaches after `exit /b`.
        const child = '@echo off\r\necho FAKE-CHILD-STARTED\r\nexit /b 42\r\n' + "rem pad past the real-Bun size gate\r\n".repeat(40_000);
        // An interrupted swap leaves no package folder. An incomplete one belongs to an install that still runs.
        const restores = scenario.startsWith("restore");
        if (!restores) mkdirSync(join(pkg, "src", "cli"), { recursive: true });
        if (!restores && !["missing bun", "incomplete folder", "empty backup", "standalone missing"].includes(scenario)) writeFileSync(bun, child);
        if (!restores && scenario !== "missing cli") writeFileSync(cli, "fixture");
        if (restores || scenario === "incomplete folder" || scenario === "empty backup") {
          mkdirSync(join(backup, "src", "cli"), { recursive: true });
          if (scenario !== "empty backup") {
            writeFileSync(join(backup, "package.json"), "{}");
            writeFileSync(join(backup, "bun.cmd"), child);
            writeFileSync(join(backup, "src", "cli", "index.ts"), "fixture");
          }
        }
        const batch = buildWindowsServiceScript({ bun, bunRuntimeSource: "bundled", cli: scenario.startsWith("standalone") ? null : cli }, 10100, []);
        // Keep the complete generated loop, prelaunch guards and recovery. Replace
        // environment setup with isolated paths; CALL lets our fake .cmd child
        // return to the wrapper just as the real Bun executable would.
        const body = batch.slice(batch.indexOf(":loop\r\n"))
          .replace(/^"%OCX_BUN%" /m, 'call "%OCX_BUN%" ');
        const file = join(dir, "wrapper.cmd");
        writeFileSync(file, ["@echo off", "setlocal EnableExtensions DisableDelayedExpansion", 'set "ERRORLEVEL="',
          `set "OCX_BUN=${bun}"`, `set "OCX_CLI=${cli}"`, `set "OCX_PKG_DIR=${pkg}"`,
          `set "OCX_SERVICE_LOG=${log}"`, 'set "OCX_API_TOKEN_FILE=fixture"', body].join("\r\n"));
        const result = spawnSync("cmd.exe", ["/d", "/c", file], {
          timeout: 5000, encoding: "utf8", env: { ...process.env, DATE: date, TIME: "12:16:55.17", ERRORLEVEL: "42" },
        });
        expect(result.error).toBeUndefined();
        const started = scenario === "healthy" || scenario === "standalone healthy" || scenario.startsWith("restore");
        expect(result.status).toBe(started ? 0 : 3);
        const output = existsSync(log) ? readFileSync(log, "utf8") : "";
        expect(output.includes("FAKE-CHILD-STARTED")).toBe(started);
        if (!started) expect(output).toContain(`installation is incomplete: ${scenario === "missing cli" ? "CLI entry" : "bundled Bun"} is missing`);
        if (scenario.startsWith("restore")) {
          expect(output).toContain("restored previous install from transactional-update backup");
          expect(existsSync(join(pkg, "package.json"))).toBe(true);
        }
        if (scenario === "empty backup" || scenario === "incomplete folder") expect(output).toContain("no restorable backup found");
        if (scenario === "incomplete folder") {
          expect(existsSync(cli)).toBe(true);
          expect(existsSync(join(backup, "package.json"))).toBe(true);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
}

test.skipIf(process.platform !== "win32")("cmd waits out the npm Bun placeholder instead of executing it", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { spawnSync } = await import("node:child_process");
  const { buildWindowsServiceScript } = await import("../../src/service/windows-taskxml");
  const dir = mkdtempSync(join(tmpdir(), "ocx-wrapper-placeholder-"));
  try {
    const pkg = join(dir, "package");
    const bun = join(pkg, "bun.cmd");
    const cli = join(pkg, "src", "cli", "index.ts");
    const log = join(dir, "service.log");
    mkdirSync(join(pkg, "src", "cli"), { recursive: true });
    writeFileSync(cli, "fixture");
    // An in-place npm install extracts bun/bin/bun.exe as a small placeholder that bun's
    // postinstall replaces later; executing it exits 216 behind a modal 16-bit dialog.
    writeFileSync(bun, "@echo off\r\necho PLACEHOLDER-EXECUTED\r\nexit /b 216\r\n");
    writeFileSync(`${bun}.real`, '@echo off\r\necho FAKE-CHILD-STARTED\r\nexit /b 42\r\n' + "rem pad past the real-Bun size gate\r\n".repeat(40_000));
    const batch = buildWindowsServiceScript({ bun, bunRuntimeSource: "bundled", cli }, 10100, []);
    // The cooldown stands in for the postinstall finishing while the wrapper waits.
    const body = batch.slice(batch.indexOf(":loop\r\n"))
      .replace(/^"%OCX_BUN%" /m, 'call "%OCX_BUN%" ')
      .replaceAll("ping -n 6 127.0.0.1 >nul", 'if exist "%OCX_BUN%.real" move /y "%OCX_BUN%.real" "%OCX_BUN%" >nul');
    const file = join(dir, "wrapper.cmd");
    writeFileSync(file, ["@echo off", "setlocal EnableExtensions DisableDelayedExpansion", 'set "ERRORLEVEL="',
      `set "OCX_BUN=${bun}"`, `set "OCX_CLI=${cli}"`, `set "OCX_PKG_DIR=${pkg}"`,
      `set "OCX_SERVICE_LOG=${log}"`, 'set "OCX_API_TOKEN_FILE=fixture"', body].join("\r\n"));
    const result = spawnSync("cmd.exe", ["/d", "/c", file], { timeout: 10000, encoding: "utf8", env: { ...process.env, ERRORLEVEL: "42" } });
    expect(result.error).toBeUndefined();
    const output = readFileSync(log, "utf8");
    expect(output).not.toContain("PLACEHOLDER-EXECUTED");
    expect(output).toContain("bundled Bun is not ready (");
    expect(output).toContain("FAKE-CHILD-STARTED");
    expect(result.status).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "win32")("cmd waits when Bun disappears between the exist check and the size read", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { spawnSync } = await import("node:child_process");
  const { buildWindowsServiceScript } = await import("../../src/service/windows-taskxml");
  const dir = mkdtempSync(join(tmpdir(), "ocx-wrapper-vanish-"));
  try {
    const pkg = join(dir, "package");
    const bun = join(pkg, "bun.cmd");
    const cli = join(pkg, "src", "cli", "index.ts");
    const log = join(dir, "service.log");
    mkdirSync(join(pkg, "src", "cli"), { recursive: true });
    writeFileSync(cli, "fixture");
    writeFileSync(`${bun}.real`, '@echo off\r\necho FAKE-CHILD-STARTED\r\nexit /b 42\r\n' + "rem pad past the real-Bun size gate\r\n".repeat(40_000));
    const batch = buildWindowsServiceScript({ bun, bunRuntimeSource: "bundled", cli }, 10100, []);
    // Neutralise the Bun exist guards so the size read itself meets the missing file, as it
    // does when npm removes the package between those two lines.
    const body = batch.slice(batch.indexOf(":loop\r\n"))
      .replace('if not exist "%OCX_BUN%" (', "if 1==0 (")
      .replace('if not exist "%OCX_BUN%" goto bun_missing', "rem exist guard removed")
      .replace(/^"%OCX_BUN%" /m, 'call "%OCX_BUN%" ')
      .replaceAll("ping -n 6 127.0.0.1 >nul", 'if exist "%OCX_BUN%.real" move /y "%OCX_BUN%.real" "%OCX_BUN%" >nul');
    const file = join(dir, "wrapper.cmd");
    writeFileSync(file, ["@echo off", "setlocal EnableExtensions DisableDelayedExpansion", 'set "ERRORLEVEL="',
      `set "OCX_BUN=${bun}"`, `set "OCX_CLI=${cli}"`, `set "OCX_PKG_DIR=${pkg}"`,
      `set "OCX_SERVICE_LOG=${log}"`, 'set "OCX_API_TOKEN_FILE=fixture"', body].join("\r\n"));
    const result = spawnSync("cmd.exe", ["/d", "/c", file], { timeout: 10000, encoding: "utf8", env: { ...process.env, ERRORLEVEL: "42" } });
    expect(result.error).toBeUndefined();
    const output = readFileSync(log, "utf8");
    expect(output).toContain("bundled Bun is not ready ( bytes");
    expect(output).toContain("FAKE-CHILD-STARTED");
    expect(result.status).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bun readiness guard precedes launch and preserves its retry block", async () => {
  const { buildWindowsServiceScript } = await import("../../src/service/windows-taskxml");
  const { REAL_BUN_MIN_BYTES } = await import("../../src/lib/bun-binary-validator.mjs");
  const guard = [
    'set "OCX_BUN_BYTES="',
    'for %%F in ("%OCX_BUN%") do set "OCX_BUN_BYTES=%%~zF"',
    'if not defined OCX_BUN_BYTES goto bun_not_ready',
    `if %OCX_BUN_BYTES% LSS ${REAL_BUN_MIN_BYTES} goto bun_not_ready`,
  ];
  // Render and inspect strings only: no generated command or service is executed.
  for (const cli of ["C:\\ocx\\src\\cli\\index.ts", null]) {
    const lines = buildWindowsServiceScript({ bun: "C:\\ocx\\bun.exe", bunRuntimeSource: "bundled", cli }, 10100, []).split("\r\n");
    const launch = cli
      ? '"%OCX_BUN%" "%OCX_CLI%" start --port 10100 >>"%OCX_SERVICE_LOG%" 2>&1'
      : '"%OCX_BUN%" start --port 10100 >>"%OCX_SERVICE_LOG%" 2>&1';
    const guardAt = lines.indexOf(guard[0]!);
    const launchAt = lines.indexOf(launch);
    expect(guardAt).toBeGreaterThan(0);
    expect(lines.filter(line => line === guard[0])).toHaveLength(1);
    expect(lines.slice(guardAt, guardAt + guard.length)).toEqual(guard);
    expect(launchAt).toBeGreaterThan(guardAt + guard.length - 1);
    const retryAt = lines.indexOf(":bun_not_ready");
    expect(retryAt).toBeGreaterThan(launchAt);
    expect(lines.slice(retryAt, retryAt + 4)).toEqual([
      ':bun_not_ready',
      '>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] bundled Bun is not ready (%OCX_BUN_BYTES% bytes, npm placeholder or mid-install); waiting for its postinstall, retrying in 5s - if this persists, reinstall opencodex with bun scripts allowed',
      'ping -n 6 127.0.0.1 >nul',
      'goto loop',
    ]);
  }
});

test("no backup ever replaces a package folder that is there", async () => {
  const { buildWindowsServiceScript } = await import("../../src/service/windows-taskxml");
  const batch = buildWindowsServiceScript({ bun: "C:\\bun.exe", bunRuntimeSource: "bundled", cli: "C:\\p\\src\\cli\\index.ts" }, 10100, []);
  const restore = batch.slice(batch.indexOf("\r\n:restore_backup\r\n"));
  const guard = restore.indexOf('if exist "%OCX_PKG_DIR%" goto no_backup');
  expect(guard).toBeGreaterThan(-1);
  expect(guard).toBeLessThan(restore.indexOf("move "));
  expect(guard).toBeLessThan(restore.indexOf("goto restore_kept"));
  expect(restore).not.toContain("rmdir");
});

test("backup success logging never expands a filesystem-derived backup name", async () => {
  const { buildWindowsServiceScript } = await import("../../src/service/windows-taskxml");
  const batch = buildWindowsServiceScript({ bun: "C:\\ocx\\bun.exe", bunRuntimeSource: "bundled", cli: "C:\\ocx\\src\\cli\\index.ts" }, 10100, []);
  expect(batch).toContain('setlocal EnableExtensions DisableDelayedExpansion');
  expect(batch).not.toContain("OCX_RESTORED_BACKUP");
  expect(batch.split(":backup_restored\r\n")[1]).toBe(
    '>>"%OCX_SERVICE_LOG%" echo [%DATE% %TIME%] restored previous install from transactional-update backup\r\ngoto :eof\r\n',
  );
});

for (const name of [
  ".ocx-backup-999999 & echo OCX_CMD_INJECTION_CONFIRMED & rem",
  ".ocx-backup-999999 (test)! & echo OCX_CMD_INJECTION_CONFIRMED & rem",
]) {
  test.skipIf(process.platform !== "win32")(`cmd restores a backup with metacharacters without executing its name: ${name}`, async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { spawnSync } = await import("node:child_process");
    const { buildWindowsServiceScript } = await import("../../src/service/windows-taskxml");
    const dir = mkdtempSync(join(tmpdir(), "ocx-wrapper-backup-name-"));
    try {
      const pkg = join(dir, "opencodex");
      const backup = join(dir, name, "opencodex");
      const log = join(dir, "service.log");
      mkdirSync(backup, { recursive: true });
      writeFileSync(join(backup, "package.json"), '{"fixture":"preserved"}');
      const batch = buildWindowsServiceScript({ bun: join(pkg, "bun.exe"), bunRuntimeSource: "bundled", cli: join(pkg, "src", "cli", "index.ts") }, 10100, []);
      const file = join(dir, "restore.cmd");
      // Run the complete generated recovery subroutine against disposable paths.
      // No restored executable is launched by this harness.
      writeFileSync(file, ["@echo off", "setlocal EnableExtensions DisableDelayedExpansion",
        `set "OCX_PKG_DIR=${pkg}"`, `set "OCX_SERVICE_LOG=${log}"`,
        "call :restore_backup", "exit /b 0", batch.slice(batch.indexOf("\r\n:restore_backup\r\n") + 2),
      ].join("\r\n"));
      const result = spawnSync("cmd.exe", ["/d", "/c", file], {
        timeout: 5000, encoding: "utf8", env: { ...process.env, DATE: "2026-09-30(test)", TIME: "12:16:55.17" },
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(`${result.stdout}${result.stderr}`).not.toContain("OCX_CMD_INJECTION_CONFIRMED");
      expect(readFileSync(join(pkg, "package.json"), "utf8")).toBe('{"fixture":"preserved"}');
      expect(existsSync(backup)).toBe(false);
      const output = readFileSync(log, "utf8");
      expect(output).toContain("restored previous install from transactional-update backup");
      expect(output).not.toContain("OCX_CMD_INJECTION_CONFIRMED");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
