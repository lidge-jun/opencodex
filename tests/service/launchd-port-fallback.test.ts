import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig } from "../../src/config";
import { resolveServiceListenPort } from "../../src/service/definition";
import { installedServiceListenPort } from "../../src/service/health";
import {
  expectedLaunchdCommand,
  launchdListenPort,
  probeLaunchdLoadState,
  startLaunchd,
} from "../../src/service/launchd";
import { plistPath } from "../../src/service/state";
import { systemdListenPort, unitPath } from "../../src/service/systemd";

const foreignPort = 18221;
const configuredPort = 18222;
const plistPort = 18223;
const previousHome = process.env.OPENCODEX_HOME;
const previousBakedPort = process.env.OCX_BAKE_PORT;
let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(join(tmpdir(), "ocx-launchd-port-"));
  process.env.OPENCODEX_HOME = home;
  delete process.env.OCX_BAKE_PORT;
  fs.writeFileSync(join(home, "config.json"), JSON.stringify({ ...getDefaultConfig(), port: configuredPort }));
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (previousBakedPort === undefined) delete process.env.OCX_BAKE_PORT;
  else process.env.OCX_BAKE_PORT = previousBakedPort;
  fs.rmSync(home, { recursive: true, force: true });
});

/**
 * Synthetic reads at the production artifact paths, never real service files. Using
 * HOME alone cannot isolate these paths on every platform. The missing-plist case
 * also proves the old generic fallback selects the foreign unit, so restoring it in
 * either caller makes the regression fail. Manager calls use the existing seams.
 */
function withArtifacts(plist: string | null, body: () => void, parsedPort: number | null): void {
  const launchdPath = plistPath();
  const systemdPath = unitPath();
  const original = fs.readFileSync;
  const read = spyOn(fs, "readFileSync").mockImplementation(((path: any, ...args: any[]) => {
    if (path === launchdPath) {
      if (plist === null) throw Object.assign(new Error("missing fixture plist"), { code: "ENOENT" });
      return plist;
    }
    if (path === systemdPath) return `ExecStart=/fixture/ocx start --port ${foreignPort}\n`;
    return original(path, ...args);
  }) as typeof fs.readFileSync);
  try {
    expect(systemdListenPort()).toBe(foreignPort);
    expect(resolveServiceListenPort()).toBe(configuredPort);
    expect(launchdListenPort()).toBe(parsedPort);
    expect(installedServiceListenPort()).toBe(parsedPort ?? foreignPort);
    body();
  } finally {
    read.mockRestore();
  }
}

test("an unreadable plist cannot be accepted by a matching live job", () => {
  let reads = 0;
  const commands: string[] = [];
  expect(() => startLaunchd({
    launchctl: () => ({ ok: false, stdout: "", stderr: "Load failed: 5", status: 5 }),
    readPlist: () => {
      reads += 1;
      throw Object.assign(new Error("unreadable fixture plist"), { code: "EACCES" });
    },
    matches: command => {
      commands.push(command);
      return { loaded: true, matchesPlist: true };
    },
  })).toThrow(/missing or unreadable.*service repair/);
  expect(reads).toBe(1);
  expect(commands).toEqual([expectedLaunchdCommand(configuredPort)]);
});

for (const fixture of [
  { name: "missing plist ignores the foreign systemd port", plist: null, parsedPort: null, expectedPort: configuredPort },
  { name: "readable plist without a parseable port ignores the foreign systemd port", plist: "<string>exec '/fixture/ocx' start --port invalid</string>", parsedPort: null, expectedPort: configuredPort },
  { name: "installed plist takes precedence over config and foreign systemd", plist: `<string>exec '/fixture/ocx' start --port ${plistPort}</string>`, parsedPort: plistPort, expectedPort: plistPort },
]) {
  describe(fixture.name, () => {
    test("the default load-state probe expects the launchd port", () => {
      withArtifacts(fixture.plist, () => {
        const expected = expectedLaunchdCommand(fixture.expectedPort);
        expect(expected).toEndWith(`start --port ${fixture.expectedPort}`);
        const calls: string[][] = [];
        const verdict = probeLaunchdLoadState({
          uid: 501,
          launchctl: args => {
            calls.push(args);
            return { ok: true, stdout: expected, stderr: "", status: 0 };
          },
        });
        expect(verdict).toEqual({ state: "loaded-current", domain: "gui/501" });
        expect(calls).toEqual([["print", "gui/501/com.opencodex.proxy"]]);
      }, fixture.parsedPort);
    });

    test("an already-loaded start requires a readable plist and checks the launchd port", () => {
      withArtifacts(fixture.plist, () => {
        const commands: string[] = [];
        const calls: string[][] = [];
        const start = () => startLaunchd({
          launchctl: args => {
            calls.push(args);
            return { ok: false, stdout: "", stderr: "Load failed: 5", status: 5 };
          },
          matches: command => {
            commands.push(command);
            return { loaded: true, matchesPlist: true };
          },
        });
        if (fixture.plist === null) expect(start).toThrow(/service repair/);
        else expect(start).not.toThrow();
        expect(commands).toEqual([expectedLaunchdCommand(fixture.expectedPort)]);
        expect(commands[0]).toEndWith(`start --port ${fixture.expectedPort}`);
        expect(calls).toEqual([["load", "-w", plistPath()]]);
      }, fixture.parsedPort);
    });
  });
}

describe("launchd ExitTimeOut shutdown budget", () => {
  test("rendered plist sets ExitTimeOut at least the shutdown drain budget plus margin", async () => {
    const { buildPlist } = await import("../../src/service/launchd");
    const defaultPlist = buildPlist([], { selector: null });
    const defaultMatch = /<key>ExitTimeOut<\/key><integer>(\d+)<\/integer>/.exec(defaultPlist);
    expect(defaultMatch).not.toBeNull();
    expect(Number(defaultMatch![1])).toBeGreaterThanOrEqual(20);

    const longPlist = buildPlist([], { selector: null, shutdownTimeoutMs: 30_000 });
    const longMatch = /<key>ExitTimeOut<\/key><integer>(\d+)<\/integer>/.exec(longPlist);
    expect(longMatch).not.toBeNull();
    expect(Number(longMatch![1])).toBeGreaterThanOrEqual(35);

    const extremePlist = buildPlist([], { selector: null, shutdownTimeoutMs: 1e25 });
    const extremeMatch = /<key>ExitTimeOut<\/key><integer>(\d+)<\/integer>/.exec(extremePlist);
    expect(extremeMatch).not.toBeNull();
    expect(Number(extremeMatch![1])).toBeGreaterThanOrEqual(305);
    expect(Number(extremeMatch![1])).toBeLessThanOrEqual(310);
  });

  test("installLaunchd shares one bounded recovery deadline derived from the loaded plist ExitTimeOut", async () => {
    const { buildPlist, installLaunchd } = await import("../../src/service/launchd");
    const longLoaded = buildPlist([], { selector: null, shutdownTimeoutMs: 120_000 });
    expect(longLoaded).toContain("<key>ExitTimeOut</key><integer>125</integer>");

    const plistFile = join(fs.mkdtempSync(join(tmpdir(), "ocx-launchd-budget-")), "com.opencodex.proxy.plist");
    fs.writeFileSync(plistFile, longLoaded, "utf8");
    const sleeps: number[] = [];
    let elapsedMs = 0;
    let loaded = false;
    const launchctl = ((args: string[]) => {
      const [verb, target = ""] = args;
      if (verb === "bootout") {
        return target.startsWith("gui/") && elapsedMs === 0
          ? { ok: true, stdout: "", stderr: "", status: 0 }
          : { ok: false, stdout: "", stderr: "Boot-out failed: 3: No such process", status: 3 };
      }
      if (verb === "print") {
        return target.startsWith("gui/") && elapsedMs < 60_000
          ? { ok: true, stdout: "exiting", stderr: "", status: 0 }
          : { ok: false, stdout: "", stderr: "Could not find service", status: 113 };
      }
      if (verb === "bootstrap") {
        if (elapsedMs < 120_000) return { ok: false, stdout: "", stderr: "Bootstrap failed: 5: Input/output error", status: 5 };
        loaded = true;
        return { ok: true, stdout: "", stderr: "", status: 0 };
      }
      return { ok: true, stdout: "", stderr: "", status: 0 };
    }) as never;
    const probe = (() => loaded
      ? { state: "loaded-current" as const, domain: "gui/501" }
      : { state: "loaded-stale" as const, domain: "gui/501" }) as never;

    const outcome = installLaunchd({
      launchctl,
      plistPath: plistFile,
      probe,
      sleepSync: ms => { sleeps.push(ms); elapsedMs += ms; },
    });
    expect(outcome.reloaded).toBe(true);
    expect(elapsedMs).toBe(120_000);
    expect(sleeps.length).toBeGreaterThan(300);

    const wedgedPlist = longLoaded.replace("<integer>125</integer>", "<integer>999999</integer>");
    fs.writeFileSync(plistFile, wedgedPlist, "utf8");
    let wedgedElapsedMs = 0;
    expect(() => installLaunchd({
      launchctl: ((args: string[]) => {
        if (args[0] === "bootout") return { ok: false, stdout: "", stderr: "No such process", status: 3 };
        if (args[0] === "bootstrap") return { ok: false, stdout: "", stderr: "Bootstrap failed: 5: Input/output error", status: 5 };
        return { ok: false, stdout: "", stderr: "Could not find service", status: 113 };
      }) as never,
      plistPath: plistFile,
      probe: (() => ({ state: "not-loaded" as const })) as never,
      sleepSync: ms => { wedgedElapsedMs += ms; },
    })).toThrow(/could not bootstrap/);
    expect(wedgedElapsedMs).toBeGreaterThanOrEqual(305_000);
    expect(wedgedElapsedMs).toBeLessThanOrEqual(310_000);
  });
});
