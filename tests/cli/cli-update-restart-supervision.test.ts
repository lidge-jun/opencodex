import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linuxSystemdBooted, probeUpdateRestartSupervision, runBoundedUpdateRestartSupervisor, resolveUpdateRestartSupervisor, type UpdateRestartSupervisionDeps } from "../../src/cli/update-restart-supervision";

const stat = () => ({ isFile: () => true, mode: 0o100755 });
const reply = (status: number | null, stdout = "") => ({ status, stdout, stderr: "" });
test("launchd probes both domains regardless of registration presence", () => {
  const calls: string[][] = [];
  const deps: UpdateRestartSupervisionDeps = { stat, platform: "darwin", uid: 42, now: () => 100,
    run: (_command, args, budget) => { calls.push(args); expect(budget).toBe(1900); return reply(args[1]!.startsWith("gui/") ? 112 : 113); } };
  expect(probeUpdateRestartSupervision(2000, deps)).toBe("inactive");
  expect(calls).toEqual([["print", "gui/42/com.opencodex.proxy"], ["print", "user/42/com.opencodex.proxy"]]);
});
test("launchd loaded, uncertain, signalled and non-absence exits block", () => {
  for (const status of [0, 1, 3, 5, null]) {
    let calls = 0;
    expect(probeUpdateRestartSupervision(2000, { stat, platform: "darwin", now: () => 100,
      run: () => reply(++calls === 1 ? status : 113) })).toBe(status === 0 ? "active" : "unknown");
    expect(calls).toBe(2);
  }
});
test("supervision honors remaining deadline before and after every command", () => {
  let now = 100; const budgets: number[] = [];
  const deps: UpdateRestartSupervisionDeps = { stat, platform: "darwin", now: () => now,
    run: (_command, _args, budget) => { budgets.push(budget); now += 50; return reply(113); } };
  expect(probeUpdateRestartSupervision(5000, deps)).toBe("inactive"); expect(budgets).toEqual([2000, 2000]);
  now = 100; budgets.length = 0;
  expect(probeUpdateRestartSupervision(180, deps)).toBe("unknown"); expect(budgets).toEqual([80, 30]);
  expect(() => runBoundedUpdateRestartSupervisor("manager", [], 200, { now: () => 200, run: () => { throw new Error("must not run"); } })).toThrow();
  expect(probeUpdateRestartSupervision(1000, { stat, platform: "darwin", now: () => 100, run: () => { throw new Error("timeout"); } })).toBe("unknown");
});
test("systemd requires explicit inactive state and MainPID zero", () => {
  for (const load of ["loaded", "not-found"]) {
    expect(probeUpdateRestartSupervision(2000, { stat, platform: "linux", now: () => 100,
      run: () => reply(0, `LoadState=${load}\nActiveState=inactive\nMainPID=0\n`) })).toBe("inactive");
  }
  for (const [output, expected] of [
    ["LoadState=loaded\nActiveState=active\nMainPID=23", "active"],
    ["LoadState=loaded\nActiveState=inactive\nMainPID=23", "active"],
    ["LoadState=loaded\nActiveState=activating\nMainPID=0", "unknown"],
    ["LoadState=loaded\nActiveState=failed\nMainPID=0", "unknown"],
    ["LoadState=loaded\nActiveState=inactive", "unknown"],
    ["LoadState=loaded\nActiveState=inactive\nMainPID=0\nMainPID=0", "unknown"],
    ["LoadState=error\nActiveState=inactive\nMainPID=0", "unknown"],
    ["garbage", "unknown"],
  ]) expect(probeUpdateRestartSupervision(2000, { stat, platform: "linux", now: () => 100, run: () => reply(0, output) })).toBe(expected!);
  expect(probeUpdateRestartSupervision(2000, { stat, platform: "linux", now: () => 100, run: () => reply(1) })).toBe("unknown");
});
test("Windows and unsupported platforms never infer inactivity", () => {
  for (const platform of ["win32", "freebsd"] as const) expect(probeUpdateRestartSupervision(2000, { platform, run: () => { throw new Error("must not probe"); } })).toBe("unknown");
});
// Fleet 2026-12-10: a LaunchAgent registered beside OpenCodex Desktop but not running made every
// newer-CLI `ocx restart` refuse as service-owned. Loaded-but-stopped is inactive, as systemd's is.
test("a loaded launchd job is inactive only when it has no process and provably cannot relaunch itself", () => {
  const OURS = '<plist version="1.0"><dict><key>Label</key><string>com.opencodex.proxy</string><key>RunAtLoad</key><true/>'
    + '<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict></dict></plist>';
  const definitions: Record<string, string> = {
    "/a/ours.plist": OURS,
    "/a/always.plist": OURS.replace("<dict><key>SuccessfulExit</key><false/></dict>", "<true/>"),
    "/a/timed.plist": OURS.replace("<key>RunAtLoad</key>", "<key>StartInterval</key><integer>60</integer><key>RunAtLoad</key>"),
    "/a/crash.plist": OURS.replace("<key>SuccessfulExit</key><false/>", "<key>Crashed</key><true/>"),
  };
  const printed = (body: string) => () => reply(0, `gui/42/com.opencodex.proxy = {\n\tactive count = 0\n${body}\n}\n`);
  const stopped = (path: string, exit = "(never exited)") => `\tpath = ${path}\n\tstate = not running\n\truns = 0\n\tlast exit code = ${exit}`;
  for (const [body, expected] of [
    [stopped("/a/ours.plist"), "inactive"],
    [stopped("/a/ours.plist", "0"), "inactive"],
    // A failed exit under failure-only KeepAlive is retried after launchd's throttle: still live.
    [stopped("/a/ours.plist", "1"), "active"],
    [stopped("/a/ours.plist").replace(/\tlast exit code = .*/, ""), "active"],
    // Legacy or edited definitions that relaunch on their own.
    [stopped("/a/always.plist"), "active"],
    [stopped("/a/timed.plist"), "active"],
    [stopped("/a/crash.plist"), "active"],
    [stopped("/a/missing.plist"), "active"],
    [`${stopped("/a/ours.plist")}\n\tpid = 4242`, "active"],
    ["\tpath = /a/ours.plist\n\tstate = spawn scheduled\n\tlast exit code = 0", "active"],
    ["\tstate = running\n\tpid = 4242", "active"],
    ["", "active"],
  ] as const) {
    expect(probeUpdateRestartSupervision(2000, { stat, platform: "darwin", now: () => 100, run: printed(body),
      readLaunchdDefinition: path => definitions[path] ?? null })).toBe(expected);
  }
});
// cc-02 / workout-box: an npm install in a container without systemd has no service manager at all.
test("Linux not booted with systemd has no supervisor to defer to", () => {
  let runs = 0;
  const missing = () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); };
  expect(probeUpdateRestartSupervision(2000, { platform: "linux", now: () => 100, systemdBooted: () => false, stat: missing,
    run: () => { runs++; return reply(1); } })).toBe("inactive");
  expect(probeUpdateRestartSupervision(2000, { platform: "linux", now: () => 100, systemdBooted: () => false, stat,
    run: () => { runs++; return reply(1); } })).toBe("inactive");
  expect(runs).toBe(0);
  expect(probeUpdateRestartSupervision(2000, { platform: "linux", now: () => 100, systemdBooted: () => true, stat: missing })).toBe("unknown");
});


test("manager resolution uses only usable trusted locations in preference order", () => {
  const attempts: string[] = [];
  expect(resolveUpdateRestartSupervisor({ platform: "linux", stat: path => {
    attempts.push(path); return { isFile: () => true, mode: path === "/usr/bin/systemctl" ? 0o100777 : 0o100755 };
  } })).toBe("/bin/systemctl");
  expect(attempts).toEqual(["/usr/bin/systemctl", "/bin/systemctl"]);
  for (const platform of ["darwin", "linux"] as const) for (const invalid of ["missing", "directory", "world-writable", "not-executable"]) {
    let runs = 0;
    expect(probeUpdateRestartSupervision(2000, { platform, now: () => 100,
      stat: () => {
        if (invalid === "missing") throw Object.assign(new Error("missing"), { code: "ENOENT" });
        return { isFile: () => invalid !== "directory", mode: invalid === "world-writable" ? 0o100777 : invalid === "not-executable" ? 0o100644 : 0o100755 };
      }, run: () => { runs++; return reply(113); },
    })).toBe("unknown");
    expect(runs).toBe(0);
  }
});

test("systemd probes discover missing SSH runtime dir and preserve explicit bus environment", () => {
  for (const environment of [{ PATH: "/shim" }, { XDG_RUNTIME_DIR: "/explicit", DBUS_SESSION_BUS_ADDRESS: "unix:path=/explicit/bus" }]) {
    const before = { ...environment }; let calls = 0;
    expect(probeUpdateRestartSupervision(2000, { stat, platform: "linux", uid: 42, now: () => 100, environment,
      exists: path => path === "/run/user/42", run: (command, _args, _budget, env) => {
        calls++; expect(command).toBe("/usr/bin/systemctl");
        expect(env).toEqual({ ...before, XDG_RUNTIME_DIR: before.XDG_RUNTIME_DIR ?? "/run/user/42" });
        return reply(0, "LoadState=loaded\nActiveState=inactive\nMainPID=0");
      },
    })).toBe("inactive");
    expect(environment).toEqual(before); expect(calls).toBe(1);
  }
  const environment = { PATH: "/fixture" };
  expect(probeUpdateRestartSupervision(2000, { stat, platform: "linux", environment, uid: 42, now: () => 100,
    exists: () => false, run: (_command, _args, _budget, env) => { expect(env).toEqual(environment); return reply(1); },
  })).toBe("unknown");
});

// Review r1: a container can run a user systemd manager without systemd as init; its socket is evidence.
test.skipIf(process.platform === "win32" || existsSync("/run/systemd/system"))("without system systemd, a user manager socket still counts as a manager", () => {
  const runtimeDir = mkdtempSync(join(tmpdir(), "ocx-xdg-"));
  try {
    expect(linuxSystemdBooted({ environment: { XDG_RUNTIME_DIR: runtimeDir } })).toBe(false);
    mkdirSync(join(runtimeDir, "systemd"));
    writeFileSync(join(runtimeDir, "systemd", "private"), "");
    expect(linuxSystemdBooted({ environment: { XDG_RUNTIME_DIR: runtimeDir } })).toBe(true);
  } finally { rmSync(runtimeDir, { recursive: true, force: true }); }
});

