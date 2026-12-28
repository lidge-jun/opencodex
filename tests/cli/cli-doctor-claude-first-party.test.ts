import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyDesktopFirstParty } from "../../src/claude/desktop-first-party";
import { startConnectProxy } from "../../src/claude/intercept/connect-proxy";
import { claudeInterceptCaCertPath, ensureLocalInterceptCa } from "../../src/claude/intercept/local-ca";
import { ensureClaudeInterceptProxyToken } from "../../src/claude/intercept/proxy-auth";
import { startClaudeIntercept } from "../../src/claude/intercept/runtime";
import { remoteTunnelsPidFilePath } from "../../src/claude/remote-tunnel";
import {
  collectClaudeFirstPartyDoctorReport,
  renderClaudeFirstPartyDoctorLines,
} from "../../src/cli/claude-first-party-doctor";
import { flushConfigDirHardeningAndReaps } from "../../src/config/paths";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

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
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  const config = baseConfig({
    claudeCode: {
      enabled: true,
      cliFirstParty: true,
      desktopMode: "first-party",
      remoteHosts: [{ host: "gpu-box", remotePort: 10200, enabled: true }],
    },
  });
  let handle: Awaited<ReturnType<typeof startClaudeIntercept>> = null;
  try {
    handle = await startClaudeIntercept({
      config,
      publicPort: 10100,
      configDir: root,
      pickerPlatform: "linux",
      startProxy: (_port, opts) => startConnectProxy(0, opts),
      dispatch: async () => new Response("ok"),
    });
    expect(handle).not.toBeNull();
    config.claudeCode!.intercept = { port: handle!.proxyPort };
    const applied = applyDesktopFirstParty(config, { opencodexConfigDir: root, claudeConfigDir: claudeDir });
    expect(applied.ok).toBe(true);

    // Record live PID (current process) for tunnel liveness.
    writeFileSync(remoteTunnelsPidFilePath(root), JSON.stringify([
      { host: "gpu-box", pid: process.pid, remotePort: 10200, localProxyPort: handle!.proxyPort, startedAt: "2026-12-07T00:00:00Z" },
    ]));

    const report = await collectClaudeFirstPartyDoctorReport(config, {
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

    expect(report.intercept.connectListening).toBe(true);
    expect(report.intercept.tlsListenerAlive).toBe(true);
    expect(report.intercept.level).toBe("ok");
    expect(report.settings.kind).toBe("applied");
    expect(report.settings.tokenMatch).toBe(true);
    expect(report.settings.portMatch).toBe(true);
    expect(report.settings.noProxyCoversLoopback).toBe(true);
    expect(report.settings.level).toBe("ok");
    expect(report.remoteHosts).toHaveLength(1);
    expect(report.remoteHosts[0]!.level).toBe("ok");
    expect(report.hints).toEqual([]);

    const lines = renderClaudeFirstPartyDoctorLines(report);
    expect(lines.some(line => line.includes("CONNECT proxy"))).toBe(true);
    expect(lines.some(line => line.includes("settings.json"))).toBe(true);
    expect(lines.some(line => line.includes("gpu-box"))).toBe(true);
  } finally {
    await handle?.stop();
    if (previousClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousClaude;
  }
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
  expect(hostA.detail).toContain("CA drift");
  expect(hostA.detail).toContain("forward unreachable");
  expect(hostA.hint).toContain("ocx claude remote add gpu-a");

  const hostB = report.remoteHosts.find(item => item.host === "gpu-b")!;
  expect(hostB.level).toBe("warn");
  expect(hostB.detail).toContain("Permission denied");

  const lines = renderClaudeFirstPartyDoctorLines(report);
  expect(lines.some(line => line.includes("gpu-a"))).toBe(true);
  expect(lines.some(line => line.includes("gpu-b"))).toBe(true);
  expect(lines.some(line => line.includes("picker"))).toBe(true);
});
