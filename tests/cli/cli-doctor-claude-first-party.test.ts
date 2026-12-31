import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyDesktopFirstParty } from "../../src/claude/desktop-first-party";
import { startConnectProxy } from "../../src/claude/intercept/connect-proxy";
import { claudeInterceptCaCertPath, ensureLocalInterceptCa } from "../../src/claude/intercept/local-ca";
import { ensureClaudeInterceptProxyToken } from "../../src/claude/intercept/proxy-auth";
import { getClaudeInterceptState } from "../../src/claude/intercept/runtime";
import { getClaudeRemoteTunnelSupervisor } from "../../src/claude/remote-tunnel";
import {
  collectClaudeFirstPartyDoctorReport,
  renderClaudeFirstPartyDoctorLines,
} from "../../src/cli/claude-first-party-doctor";
import { saveConfig } from "../../src/config";
import { flushConfigDirHardeningAndReaps } from "../../src/config/paths";
import { startServer } from "../../src/server";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { INTERNAL_DEADLINE_MS, SPAWN_BUDGET_MS } from "../helpers/test-budget";

let root = "";
let claudeDir = "";
let desktopLibrary = "";
let previousDesktopEnv: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-doctor-1p-"));
  claudeDir = join(root, "claude");
  desktopLibrary = join(root, "desktop-library");
  previousDesktopEnv = process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR;
  process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = desktopLibrary;
});

afterEach(async () => {
  await flushConfigDirHardeningAndReaps(root);
  if (previousDesktopEnv === undefined) delete process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR;
  else process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = previousDesktopEnv;
  removeTreeWithRetry(root);
});

function baseConfig(extra: Partial<OcxConfig> = {}): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "openai",
    providers: {},
    claudeCode: {
      enabled: true,
      cliFirstParty: true,
      desktopMode: "first-party",
    },
    ...extra,
  } as OcxConfig;
}

test("doctor skips an unavailable default intercept port and probes only a valid override", async () => {
  const probes: number[] = [];
  const config = baseConfig({ port: 65475 });
  const run = () => collectClaudeFirstPartyDoctorReport(config, {
    configDir: root,
    claudeConfigDir: claudeDir,
    platform: "win32",
    probeIntercept: async port => {
      probes.push(port);
      return { connectListening: false, tlsListenerAlive: false };
    },
  });
  const report = await run();
  expect(probes).toEqual([]);
  expect(report.intercept).toMatchObject({ eligible: false, proxyPort: null, connectListening: false, level: "warn" });
  expect(report.intercept.hint).toContain("claudeCode.intercept.port");
  expect(renderClaudeFirstPartyDoctorLines(report).join("\n")).not.toContain("127.0.0.1:null");
  config.claudeCode!.intercept = { port: 17421 };
  expect((await run()).intercept.proxyPort).toBe(17421);
  expect(probes).toEqual([17421]);
});

test("healthy live intercept, applied settings.json, and healthy SSH remote host report ok with no hints", async () => {
  const previousClaude = process.env.CLAUDE_CONFIG_DIR;
  const previousHome = process.env.OPENCODEX_HOME;
  const config = baseConfig({
    claudeCode: {
      enabled: true,
      cliFirstParty: true,
      desktopMode: "first-party",
      intercept: { port: 10200, picker: false },
      remoteHosts: [{ host: "gpu-box", remotePort: 10200, enabled: true }],
    },
  });
  // Substitute only the SSH executable. The server owns the real child and both listeners.
  const spawn = childProcess.spawn;
  let sshPid: number | undefined;
  const ssh = spyOn(childProcess, "spawn").mockImplementation((...args) => {
    if (args[0] !== "ssh") return spawn(...args);
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], args[2]);
    sshPid = child.pid;
    return child;
  });
  let server: ReturnType<typeof startServer> | undefined;
  process.env.OPENCODEX_HOME = root;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  try {
    saveConfig(config);
    server = startServer(0, {
      startClaudeInterceptProxy: (_port, opts) => startConnectProxy(0, opts),
      inspectNativeCodexOwnership: () => ({ ownership: "owned", reason: "isolated test home" }),
    });
    const deadline = Date.now() + INTERNAL_DEADLINE_MS;
    while (!sshPid && Date.now() < deadline) await Bun.sleep(10);
    expect(sshPid).toBeGreaterThan(1);
    expect(getClaudeRemoteTunnelSupervisor()?.hostStatus("gpu-box")?.pid).toBe(sshPid);
    expect(existsSync(join(root, "claude-intercept", "remote-tunnels.json"))).toBe(false);
    const registry = readFileSync(join(root, "owned-processes.json"), "utf8");
    expect(registry).toContain("claude:" + createHash("sha256").update("gpu-box").digest("hex"));
    expect(registry).not.toContain("gpu-box");
    config.claudeCode!.intercept!.port = getClaudeInterceptState()!.proxyPort;
    const applied = applyDesktopFirstParty(config, { opencodexConfigDir: root, claudeConfigDir: claudeDir });
    expect(applied.ok).toBe(true);

    const inspect = () => collectClaudeFirstPartyDoctorReport(config, {
      configDir: root,
      claudeConfigDir: claudeDir,
      platform: "linux",
      hostEnv: {},
      inspectRemote: async ({ host, remotePort }) => ({
        ok: true,
        host,
        remotePort,
        caStatus: "match",
        settingsKind: "applied",
        tokenMatch: true,
        portMatch: true,
        noProxyCoversLoopback: true,
        portForwardReachable: true,
      }),
    });

    const report = await inspect();
    expect(report.intercept.connectListening).toBe(true);
    expect(report.intercept.tlsListenerAlive).toBe(true);
    expect(report.intercept.level).toBe("ok");
    expect(report.settings.kind).toBe("applied");
    expect(report.settings.tokenMatch).toBe(true);
    expect(report.settings.portMatch).toBe(true);
    expect(report.settings.noProxyCoversLoopback).toBe(true);
    expect(report.settings.level).toBe("ok");
    expect(report.remoteHosts).toHaveLength(1);
    expect(report.remoteHosts[0]).toMatchObject({ level: "ok", tunnelAlive: true, tunnelPid: sshPid });
    expect(report.hints).toEqual([]);

    const lines = renderClaudeFirstPartyDoctorLines(report);
    expect(lines.some(line => line.includes("CONNECT proxy"))).toBe(true);
    expect(lines.some(line => line.includes("settings.json"))).toBe(true);
    expect(lines.some(line => line.includes("gpu-box"))).toBe(true);
    // A verified current tunnel does not settle another forward from an earlier release.
    const path = join(root, "claude-intercept", "remote-tunnels.json");
    for (const evidence of [JSON.stringify([{ host: "gpu-box", remotePort: 10202, pid: process.pid }]), "{broken"]) {
      writeFileSync(path, evidence);
      const warning = await inspect();
      const remote = warning.remoteHosts[0]!;
      expect(remote).toMatchObject({
        level: "warn", tunnelAlive: true, tunnelPid: sshPid, tunnelStatus: "live", legacyPidfile: "unverified",
      });
      expect(remote.detail).toContain("forward=reachable");
      expect(remote.detail).toContain("legacy pidfile");
      expect(remote.hint).toContain("Archive");
      expect(remote.hint).toContain("every legacy forward");
      expect(warning.hints).toContain(remote.hint!);
      expect(readFileSync(path, "utf8")).toBe(evidence);
    }
    await server.stop(true);
    server = undefined;
    expect(getClaudeRemoteTunnelSupervisor()).toBeNull();
    expect(JSON.parse(readFileSync(join(root, "owned-processes.json"), "utf8")).children).toEqual([]);
    const stopped = await collectClaudeFirstPartyDoctorReport(config, {
      configDir: root, claudeConfigDir: claudeDir, platform: "linux",
      inspectRemote: async ({ host }) => ({ ok: false, host, reason: "ssh_failed", message: "offline" }),
    });
    expect(stopped.remoteHosts[0]).toMatchObject({ tunnelAlive: false, tunnelPid: null });
  } finally {
    try {
      await server?.stop(true);
    } finally {
      ssh.mockRestore();
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      if (previousClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previousClaude;
    }
  }
}, SPAWN_BUDGET_MS);

test("doctor reports a legacy Claude tunnel as unverified without authorizing a signal", async () => {
  const config = baseConfig({
    claudeCode: {
      enabled: true,
      cliFirstParty: true,
      desktopMode: "first-party",
      remoteHosts: [{ host: "gpu-legacy", remotePort: 10200, enabled: true }],
    },
  });
  const legacyPath = join(root, "claude-intercept", "remote-tunnels.json");
  mkdirSync(join(root, "claude-intercept"), { recursive: true });
  writeFileSync(legacyPath, JSON.stringify([
    { host: "gpu-legacy", pid: 4242, remotePort: 10200, localProxyPort: 10201, startedAt: "2026-12-07T00:00:00Z" },
  ]));
  const report = await collectClaudeFirstPartyDoctorReport(config, {
    configDir: root,
    claudeConfigDir: claudeDir,
    platform: "linux",
    probeIntercept: async () => ({ connectListening: false, tlsListenerAlive: false }),
    inspectRemote: async ({ host, remotePort }) => ({
      ok: true,
      host,
      remotePort,
      caStatus: "match",
      settingsKind: "applied",
      tokenMatch: true,
      portMatch: true,
      noProxyCoversLoopback: true,
      portForwardReachable: true,
    }),
  });

  const remote = report.remoteHosts[0]!;
  expect(remote).toMatchObject({
    tunnelAlive: false,
    tunnelPid: null,
    tunnelStatus: "unverified",
    legacyPidfile: "unverified",
    level: "warn",
  });
  expect(remote.detail).toContain("tunnel=unverified");
  expect(remote.detail).toContain("legacy pidfile (pid 4242)");
  expect(remote.detail).toContain("forward=reachable");
  expect(remote.hint).toContain("will not signal an unverified tunnel");
});

test("doctor marks a remote forward without an owned tunnel as unverified", async () => {
  const config = baseConfig({
    claudeCode: {
      enabled: true,
      cliFirstParty: true,
      desktopMode: "first-party",
      remoteHosts: [{ host: "gpu-forward", remotePort: 10200, enabled: true }],
    },
  });

  const report = await collectClaudeFirstPartyDoctorReport(config, {
    configDir: root,
    claudeConfigDir: claudeDir,
    platform: "linux",
    probeIntercept: async () => ({ connectListening: false, tlsListenerAlive: false }),
    inspectRemote: async ({ host, remotePort }) => ({
      ok: true,
      host,
      remotePort,
      caStatus: "match",
      settingsKind: "applied",
      tokenMatch: true,
      portMatch: true,
      noProxyCoversLoopback: true,
      portForwardReachable: true,
    }),
  });

  const remote = report.remoteHosts[0]!;
  expect(remote).toMatchObject({ tunnelAlive: false, tunnelPid: null, tunnelStatus: "unverified", legacyPidfile: "absent", level: "warn" });
  expect(remote.detail).toContain("local tunnel unverified");
  expect(remote.hint).toContain("confirming its command and ownership");
});

async function inspectDownForward() {
  const config = baseConfig({
    claudeCode: {
      enabled: true,
      cliFirstParty: true,
      desktopMode: "first-party",
      remoteHosts: [{ host: "gpu-stopped", remotePort: 10200, enabled: true }],
    },
  });
  const report = await collectClaudeFirstPartyDoctorReport(config, {
    configDir: root,
    claudeConfigDir: claudeDir,
    platform: "linux",
    probeIntercept: async () => ({ connectListening: false, tlsListenerAlive: false }),
    inspectRemote: async ({ host, remotePort }) => ({
      ok: true,
      host,
      remotePort,
      caStatus: "match",
      settingsKind: "applied",
      tokenMatch: true,
      portMatch: true,
      noProxyCoversLoopback: true,
      portForwardReachable: false,
    }),
  });

  return report.remoteHosts[0]!;
}

test("doctor confirms a remote forward is stopped when no legacy record remains", async () => {
  const remote = await inspectDownForward();
  expect(remote).toMatchObject({ tunnelStatus: "stopped", legacyPidfile: "absent", level: "warn" });
  expect(remote.detail).toContain("tunnel=stopped (confirmed)");
  expect(remote.detail).toContain("forward unreachable");
  expect(remote.detail).not.toContain("unverified");
});

for (const evidence of ["unreadable", "unknown identity"]) {
  test(`doctor keeps a down forward unverified with ${evidence} in the child registry`, async () => {
    const path = join(root, "owned-processes.json");
    const row = {
      kind: "ssh", key: "claude:" + createHash("sha256").update("gpu-stopped").digest("hex"),
      role: "server", engine: "ts", homeId: "test-home", writerEpoch: 1, pid: process.pid,
      startId: "unobservable", ownerScope: { unprovable: true }, ownerPid: process.pid + 1, ownerStartId: "old",
    };
    const bytes = evidence === "unreadable" ? "{broken" : JSON.stringify({ schema: 1, children: [row] });
    writeFileSync(path, bytes);
    const remote = await inspectDownForward();
    expect(remote).toMatchObject({ tunnelStatus: "unverified", tunnelPid: null, level: "warn" });
    expect(remote.detail).not.toContain("stopped");
    expect(remote.detail).toContain("forward unreachable");
    expect(readFileSync(path, "utf8")).toBe(bytes);
  });
}

test("doctor considers unreadable private registries but ignores lookalike filenames", async () => {
  writeFileSync(join(root, "owned-processes.json"), JSON.stringify({ schema: 1, children: [] }));
  writeFileSync(join(root, "owned-processes-invalid.json"), "{broken");
  writeFileSync(join(root, `owned-processes-${"b".repeat(64)}.json.tmp`), "{broken");
  expect((await inspectDownForward()).tunnelStatus).toBe("stopped");
  const path = join(root, `owned-processes-${"a".repeat(64)}.json`);
  writeFileSync(path, "{broken");
  expect((await inspectDownForward()).tunnelStatus).toBe("unverified");
  expect(readFileSync(path, "utf8")).toBe("{broken");
});

test("stale settings.json reports exact token, port, and NO_PROXY loopback drift with remediation", async () => {
  ensureLocalInterceptCa(root);
  ensureClaudeInterceptProxyToken(root);
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(join(claudeDir, "settings.json"), JSON.stringify({
    env: {
      HTTPS_PROXY: "http://opencodex:stale-token@127.0.0.1:10999",
      NODE_EXTRA_CA_CERTS: claudeInterceptCaCertPath(root),
      NO_PROXY: "corp.internal",
    },
  }));

  const report = await collectClaudeFirstPartyDoctorReport(baseConfig(), {
    configDir: root,
    claudeConfigDir: claudeDir,
    platform: "darwin",
    probeIntercept: async () => ({ connectListening: false, tlsListenerAlive: false }),
  });

  expect(report.intercept.level).toBe("warn");
  expect(report.settings.kind).toBe("stale");
  expect(report.settings.tokenMatch).toBe(false);
  expect(report.settings.portMatch).toBe(false);
  expect(report.settings.noProxyCoversLoopback).toBe(false);
  expect(report.settings.level).toBe("warn");
  expect(report.settings.detail).toContain("token mismatch");
  expect(report.settings.detail).toContain("port mismatch");
  expect(report.settings.detail).toContain("NO_PROXY missing loopback");
  expect(report.hints.length).toBeGreaterThan(0);
});

test("foreign and unreadable settings.json classify honestly with remediation", async () => {
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(join(claudeDir, "settings.json"), JSON.stringify({
    env: { HTTPS_PROXY: "http://corp-proxy:3128" },
  }));
  const foreign = await collectClaudeFirstPartyDoctorReport(baseConfig(), {
    configDir: root,
    claudeConfigDir: claudeDir,
    platform: "darwin",
    probeIntercept: async () => ({ connectListening: true, tlsListenerAlive: true }),
  });
  expect(foreign.settings.kind).toBe("foreign");
  expect(foreign.settings.level).toBe("warn");

  writeFileSync(join(claudeDir, "settings.json"), "{not-json");
  const corrupt = await collectClaudeFirstPartyDoctorReport(baseConfig(), {
    configDir: root,
    claudeConfigDir: claudeDir,
    platform: "darwin",
    probeIntercept: async () => ({ connectListening: true, tlsListenerAlive: true }),
  });
  expect(corrupt.settings.kind).toBe("unreadable");
  expect(corrupt.settings.level).toBe("fail");
});

test("remote host drift, unreachable forward, dead tunnel, and picker CA untrusted surface actionable hints", async () => {
  const config = baseConfig({
    claudeCode: {
      enabled: true,
      cliFirstParty: true,
      desktopMode: "first-party",
      remoteHosts: [
        { host: "gpu-a", remotePort: 10200, enabled: true },
        { host: "gpu-b", remotePort: 10201, enabled: true },
      ],
    },
  });

  // A valid-looking legacy record for a live, unrelated process carries no authority.
  mkdirSync(join(root, "claude-intercept"), { recursive: true });
  writeFileSync(join(root, "claude-intercept", "remote-tunnels.json"), JSON.stringify([
    { host: "gpu-a", pid: process.pid, remotePort: 10200, localProxyPort: 10200, startedAt: new Date().toISOString() },
  ]));

  const report = await collectClaudeFirstPartyDoctorReport(config, {
    configDir: root,
    claudeConfigDir: claudeDir,
    platform: "darwin",
    probeIntercept: async () => ({ connectListening: true, tlsListenerAlive: true }),
    inspectPickerTrustOverride: async () => "untrusted",
    inspectRemote: async ({ host, remotePort }) => {
      if (host === "gpu-a") {
        return {
          ok: true,
          host,
          remotePort,
          caStatus: "drift",
          settingsKind: "stale",
          tokenMatch: false,
          portMatch: true,
          noProxyCoversLoopback: false,
          portForwardReachable: false,
        };
      }
      return { ok: false, host, reason: "ssh_failed", message: "Permission denied (publickey)" };
    },
  });

  expect(report.desktop.pickerTrust).toBe("untrusted");
  expect(report.desktop.level).toBe("warn");
  expect(report.desktop.hint).toContain("ocx claude desktop picker trust");

  expect(report.remoteHosts).toHaveLength(2);
  const hostA = report.remoteHosts.find(item => item.host === "gpu-a")!;
  expect(hostA.level).toBe("warn");
  expect(hostA).toMatchObject({ tunnelAlive: false, tunnelPid: null });
  expect(hostA.detail).toContain("local tunnel unverified");
  expect(hostA.detail).not.toContain("stopped");
  expect(hostA.detail).toContain("CA drift");
  expect(hostA.detail).toContain("forward unreachable");
  expect(hostA.hint).toContain("confirming its command and ownership");

  const hostB = report.remoteHosts.find(item => item.host === "gpu-b")!;
  expect(hostB.level).toBe("warn");
  expect(hostB.detail).toContain("Permission denied");

  const lines = renderClaudeFirstPartyDoctorLines(report);
  expect(lines.some(line => line.includes("gpu-a"))).toBe(true);
  expect(lines.some(line => line.includes("gpu-b"))).toBe(true);
  expect(lines.some(line => line.includes("picker"))).toBe(true);
});
