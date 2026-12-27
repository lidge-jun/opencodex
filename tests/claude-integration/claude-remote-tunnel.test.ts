import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startConnectProxy } from "../../src/claude/intercept/connect-proxy";
import { createLocalInterceptCa, ensureLocalInterceptCa } from "../../src/claude/intercept/local-ca";
import { claudeInterceptProxyTokenPath, ensureClaudeInterceptProxyToken } from "../../src/claude/intercept/proxy-auth";
import {
  ensureClaudeRemoteProxy,
  getClaudeRemoteProxyPort,
  startClaudeIntercept,
} from "../../src/claude/intercept/runtime";
import {
  assertPublicCaPemOnly,
  buildRemoteSshExecArgv,
  deprovisionRemoteHost,
  inspectRemoteHost,
  provisionRemoteHost,
  type RemoteSshRunner,
} from "../../src/claude/remote-provision";
import {
  buildClaudeRemoteTunnelArgv,
  createClaudeRemoteTunnelSupervisor,
  isValidRemoteSshHost,
  readRemoteTunnelPids,
  reapOrphanRemoteTunnels,
  remoteTunnelsPidFilePath,
  setClaudeRemoteTunnelSupervisor,
  type TunnelChildProcess,
} from "../../src/claude/remote-tunnel";
import { handleClaudeRemoteCommand } from "../../src/cli/claude-remote";
import { getConfigPath, loadConfig, saveConfig } from "../../src/config";
import { flushConfigDirHardeningAndReaps } from "../../src/config/paths";
import { handleManagementAPI } from "../../src/server/management-api";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let root = "";
let remoteHome = "";
let previousHome: string | undefined;
let previousClaudeConfigDir: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-claude-remote-"));
  remoteHome = join(root, "remote-home");
  mkdirSync(remoteHome, { recursive: true });
  previousHome = process.env.OPENCODEX_HOME;
  previousClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.OPENCODEX_HOME = root;
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude-home");
  const base: OcxConfig = {
    port: 10100,
    defaultProvider: "openai",
    providers: {
      openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "direct" },
    },
    claudeCode: { enabled: true, cliFirstParty: true },
  } as OcxConfig;
  saveConfig(base);
});

afterEach(async () => {
  setClaudeRemoteTunnelSupervisor(null);
  await flushConfigDirHardeningAndReaps(root);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (previousClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousClaudeConfigDir;
  removeTreeWithRetry(root);
});

/** Runs the generated POSIX sh script directly against an isolated temp HOME directory. */
function createLocalShRunner(homeDir: string, recordedArgvs: string[][] = []): RemoteSshRunner {
  return async (argv, stdin, timeoutMs) => {
    recordedArgvs.push([...argv]);
    return new Promise((resolve, reject) => {
      const child = spawn("sh", [], {
        env: { HOME: homeDir, PATH: process.env.PATH ?? "/usr/bin:/bin" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);
      child.stdout.on("data", chunk => { stdout += chunk.toString("utf8"); });
      child.stderr.on("data", chunk => { stderr += chunk.toString("utf8"); });
      child.on("error", err => { clearTimeout(timer); reject(err); });
      child.on("close", code => {
        clearTimeout(timer);
        resolve({ exitCode: code ?? 1, stdout, stderr, timedOut });
      });
      child.stdin.end(stdin, "utf8");
    });
  };
}

test("host alias validation and reverse tunnel argv builder reject injection and build safe argv", () => {
  expect(isValidRemoteSshHost("gpu-box")).toBe(true);
  expect(isValidRemoteSshHost("ubuntu@10.0.0.5")).toBe(true);
  expect(isValidRemoteSshHost("dev_01.internal")).toBe(true);
  expect(isValidRemoteSshHost("-oProxyCommand=id")).toBe(false);
  expect(isValidRemoteSshHost("-J")).toBe(false);
  expect(isValidRemoteSshHost("box;rm -rf /")).toBe(false);
  expect(isValidRemoteSshHost("box\nwhoami")).toBe(false);
  expect(isValidRemoteSshHost("")).toBe(false);

  const argv = buildClaudeRemoteTunnelArgv({ host: "gpu-box", remotePort: 10200, localProxyPort: 10200 });
  expect(argv[0]).toBe("ssh");
  expect(argv).toContain("-N");
  expect(argv).toContain("BatchMode=yes");
  expect(argv).toContain("ExitOnForwardFailure=yes");
  expect(argv).toContain("127.0.0.1:10200:127.0.0.1:10200");
  expect(argv.slice(-2)).toEqual(["--", "gpu-box"]);

  expect(() => buildClaudeRemoteTunnelArgv({ host: "-oBad=1", remotePort: 10200, localProxyPort: 10200 })).toThrow();
  expect(() => buildClaudeRemoteTunnelArgv({ host: "gpu-box", remotePort: 70000, localProxyPort: 10200 })).toThrow();

  const execArgv = buildRemoteSshExecArgv("gpu-box");
  expect(execArgv).toContain("BatchMode=yes");
  expect(execArgv.slice(-3)).toEqual(["--", "gpu-box", "sh"]);
});

test("assertPublicCaPemOnly rejects any private key material", () => {
  const ca = createLocalInterceptCa();
  expect(assertPublicCaPemOnly(ca.certPem)).toContain("BEGIN CERTIFICATE");
  expect(() => assertPublicCaPemOnly(ca.keyPem)).toThrow(/private key/i);
  expect(() => assertPublicCaPemOnly(`${ca.certPem}\n${ca.keyPem}`)).toThrow(/private key/i);
  expect(() => assertPublicCaPemOnly("not-a-cert")).toThrow();
});

test("remote tunnels get a separate exact-target proxy while local Claude keeps blind relay", async () => {
  const policies: Array<readonly string[] | undefined> = [];
  const closed: number[] = [];
  let nextPort = 41000;
  const handle = await startClaudeIntercept({
    config: loadConfig(),
    configDir: root,
    publicPort: 10100,
    pickerPlatform: "linux",
    dispatch: async () => new Response("ok"),
    startProxy: async (_port, options) => {
      policies.push(options.allowedTargets);
      const port = nextPort++;
      return { port, close: async () => { closed.push(port); } };
    },
  });
  expect(handle).not.toBeNull();
  try {
    expect(policies).toEqual([undefined]);
    expect(getClaudeRemoteProxyPort()).toBeNull();
    expect(await ensureClaudeRemoteProxy()).toBe(41001);
    expect(policies).toEqual([undefined, ["api.anthropic.com:443"]]);
    expect(await ensureClaudeRemoteProxy()).toBe(41001);
    expect(policies).toHaveLength(2);
    expect(getClaudeRemoteProxyPort()).toBe(41001);
  } finally {
    await handle?.stop();
  }
  expect(getClaudeRemoteProxyPort()).toBeNull();
  expect(closed).toEqual([41001, 41000]);
});

/** First response line of one CONNECT exchange; the socket is closed as soon as it answers. */
function connectStatus(port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port }, () => socket.write(payload));
    let out = "";
    socket.on("data", chunk => {
      out += chunk.toString("latin1");
      if (out.includes("\r\n")) {
        resolve(out.slice(0, out.indexOf("\r\n")));
        socket.destroy();
      }
    });
    socket.on("close", () => resolve(out));
    socket.on("error", reject);
  });
}

test("the restricted remote listener refuses loopback, link-local, metadata, private and off-target CONNECTs", async () => {
  let blindDials = 0;
  const handle = await startClaudeIntercept({
    config: loadConfig(),
    configDir: root,
    publicPort: 10100,
    pickerPlatform: "linux",
    dispatch: async () => new Response("ok"),
    // The ordinary proxy is stubbed; the remote listener is the real primitive with the
    // exact options the runtime builds, plus a dial counter that must never fire.
    startProxy: async (port, options) => options.allowedTargets
      ? startConnectProxy(port, { ...options, dialUpstream: (host, targetPort) => { blindDials++; return connect({ host, port: targetPort }); } })
      : { port: 1, close: async () => {} },
  });
  expect(handle).not.toBeNull();
  try {
    const port = await ensureClaudeRemoteProxy();
    expect(port).not.toBeNull();
    const auth = `Proxy-Authorization: Basic ${Buffer.from(`opencodex:${ensureClaudeInterceptProxyToken(root)}`).toString("base64")}\r\n`;
    for (const authority of [
      "127.0.0.1:443", "localhost:443", "[::1]:443", "0.0.0.0:443", "127.1:443",
      "169.254.169.254:80", "169.254.169.254:443", "[fd00:ec2::254]:80", "metadata.google.internal:80",
      "[fe80::1]:443", "10.0.0.1:443", "172.16.0.1:443", "192.168.1.1:443", "[fc00::1]:443",
      "api.anthropic.com:80", "api.anthropic.com:8443", "console.anthropic.com:443",
      "api.anthropic.com.evil.example:443", "example.com:443",
      // Forms the loopback refusal alone does not catch: IPv4-mapped IPv6, userinfo, percent-encoding.
      "[::ffff:169.254.169.254]:80", "[::ffff:10.0.0.1]:443", "[::ffff:a9fe:a9fe]:80",
      // Userinfo authorities are joined at runtime so they do not read as e-mail addresses.
      ["user", "api.anthropic.com:443"].join("@"), ["api.anthropic.com", "169.254.169.254:80"].join("@"), "api%2eanthropic.com:443",
    ]) {
      expect(await connectStatus(port!, `CONNECT ${authority} HTTP/1.1\r\n${auth}\r\n`)).toBe("HTTP/1.1 403 Forbidden");
    }
    // Absolute-form is not a CONNECT authority at all.
    expect(await connectStatus(port!, `CONNECT https://api.anthropic.com:443 HTTP/1.1\r\n${auth}\r\n`)).toBe("HTTP/1.1 405 Method Not Allowed");
    expect(await connectStatus(port!, "CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\n")).toBe("HTTP/1.1 407 Proxy Authentication Required");
    // The one admitted authority is spliced onto the local TLS intercept, never dialed upstream.
    expect(await connectStatus(port!, `CONNECT API.Anthropic.com.:443 HTTP/1.1\r\n${auth}\r\n`)).toBe("HTTP/1.1 200 Connection Established");
    // A credential that can no longer be read fails closed, even for the admitted authority.
    rmSync(claudeInterceptProxyTokenPath(root));
    expect(await connectStatus(port!, `CONNECT api.anthropic.com:443 HTTP/1.1\r\n${auth}\r\n`)).toBe("HTTP/1.1 407 Proxy Authentication Required");
    expect(blindDials).toBe(0);
  } finally {
    await handle?.stop();
  }
});

test("a failed restricted remote bind degrades to unavailable instead of throwing", async () => {
  let nextPort = 42000;
  const handle = await startClaudeIntercept({
    config: loadConfig(),
    configDir: root,
    publicPort: 10100,
    pickerPlatform: "linux",
    dispatch: async () => new Response("ok"),
    startProxy: async (_port, options) => {
      if (options.allowedTargets) throw new Error("EADDRINUSE");
      const port = nextPort++;
      return { port, close: async () => {} };
    },
  });
  expect(handle).not.toBeNull();
  try {
    expect(await ensureClaudeRemoteProxy()).toBeNull();
    expect(getClaudeRemoteProxyPort()).toBeNull();
  } finally {
    await handle?.stop();
  }
  expect(await ensureClaudeRemoteProxy()).toBeNull();
});

test("tunnel supervisor tracks PIDs, reaps orphans safely, reconnects with bounded backoff, and tears down cleanly", async () => {
  // Seed an orphan PID record and verify reapOrphanRemoteTunnels kills only verified tunnel PIDs.
  mkdirSync(join(root, "claude-intercept"), { recursive: true });
  writeFileSync(remoteTunnelsPidFilePath(root), JSON.stringify([
    { host: "old-box", pid: 44444, remotePort: 10200, localProxyPort: 10200, startedAt: "2026-12-07T00:00:00Z" },
    { host: "reused-pid", pid: 55555, remotePort: 10201, localProxyPort: 10200, startedAt: "2026-12-07T00:00:00Z" },
  ]));
  const killed: Array<{ pid: number; signal: NodeJS.Signals }> = [];
  const reaped = reapOrphanRemoteTunnels(root, {
    isPidAlive: pid => pid === 44444 || pid === 55555,
    isOurTunnelPid: pid => pid === 44444,
    kill: (pid, signal) => { killed.push({ pid, signal }); },
  });
  expect(reaped).toBe(1);
  expect(killed).toEqual([{ pid: 44444, signal: "SIGTERM" }]);
  expect(readRemoteTunnelPids(root)).toEqual([]);

  // Now exercise live supervisor lifecycle with mock child processes.
  const spawned: Array<{ argv: string[]; proc: TunnelChildProcess; emitExit: (code: number | null) => void; signals: string[] }> = [];
  let nextPid = 9001;
  const supervisor = createClaudeRemoteTunnelSupervisor({
    configDir: root,
    baseBackoffMs: 15,
    maxBackoffMs: 40,
    stableAfterMs: 25,
    stopGraceMs: 100,
    spawnImpl: argv => {
      const pid = nextPid++;
      const signals: string[] = [];
      let exitCb: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = null;
      const proc: TunnelChildProcess = {
        pid,
        kill(signal = "SIGTERM") {
          signals.push(signal);
          setTimeout(() => exitCb?.(0, signal), 5);
          return true;
        },
        onExit(cb) { exitCb = cb; },
      };
      const entry = { argv: [...argv], proc, emitExit: (code: number | null) => exitCb?.(code, null), signals };
      spawned.push(entry);
      return proc;
    },
  });

  supervisor.syncHosts([{ host: "gpu-box", remotePort: 10200, enabled: true }], 10200);
  expect(spawned).toHaveLength(1);
  expect(readRemoteTunnelPids(root)).toHaveLength(1);
  expect(readRemoteTunnelPids(root)[0]!.pid).toBe(9001);

  // Wait for stability window -> connected.
  await Bun.sleep(45);
  expect(supervisor.hostStatus("gpu-box")?.state).toBe("connected");

  // Simulate unexpected tunnel drop -> transitions to reconnecting and respawns after backoff.
  spawned[0]!.emitExit(255);
  expect(supervisor.hostStatus("gpu-box")?.state).toBe("reconnecting");
  await Bun.sleep(50);
  expect(spawned).toHaveLength(2);
  expect(readRemoteTunnelPids(root)[0]!.pid).toBe(9002);

  // Stop tears down cleanly and removes PID file entries.
  await supervisor.stop();
  expect(spawned[1]!.signals).toContain("SIGTERM");
  expect(supervisor.hostStatus("gpu-box")?.state).toBe("stopped");
  expect(readRemoteTunnelPids(root)).toEqual([]);
});

test("provision, inspect, foreign-proxy guard, drift detection, and deprovision work end-to-end via POSIX sh", async () => {
  ensureLocalInterceptCa(root);
  const token = ensureClaudeInterceptProxyToken(root);
  const recorded: string[][] = [];
  const runner = createLocalShRunner(remoteHome, recorded);

  // Pre-seed user NO_PROXY and unrelated settings keys.
  mkdirSync(join(remoteHome, ".claude"), { recursive: true });
  writeFileSync(join(remoteHome, ".claude", "settings.json"), JSON.stringify({
    theme: "dark",
    env: { USER_FLAG: "keep", NO_PROXY: "corp.internal" },
  }, null, 2));

  // 1) Provision remote host.
  const prov = await provisionRemoteHost({
    host: "gpu-box",
    remotePort: 10200,
    configDir: root,
    runner,
  });
  expect(prov.ok).toBe(true);
  expect(recorded[0]!.slice(-3)).toEqual(["--", "gpu-box", "sh"]);

  // Verify public CA only was written, never private key.
  const remoteCaPath = join(remoteHome, ".opencodex-remote", "ca.pem");
  expect(existsSync(remoteCaPath)).toBe(true);
  const remoteCa = readFileSync(remoteCaPath, "utf8");
  expect(remoteCa).toContain("BEGIN CERTIFICATE");
  expect(remoteCa).not.toContain("PRIVATE KEY");
  if (process.platform !== "win32") {
    expect(statSync(remoteCaPath).mode & 0o077).toBe(0);
  }

  // Verify remote settings.json has expected proxy, CA, merged loopback NO_PROXY, and kept user keys.
  const settings = JSON.parse(readFileSync(join(remoteHome, ".claude", "settings.json"), "utf8")) as {
    theme: string;
    env: Record<string, string>;
  };
  expect(settings.theme).toBe("dark");
  expect(settings.env.USER_FLAG).toBe("keep");
  expect(settings.env.HTTPS_PROXY).toBe(`http://opencodex:${encodeURIComponent(token)}@127.0.0.1:10200`);
  expect(settings.env.NODE_EXTRA_CA_CERTS).toBe(remoteCaPath);
  expect(settings.env.NO_PROXY).toContain("corp.internal");
  expect(settings.env.NO_PROXY).toContain("127.0.0.1");
  expect(settings.env.NO_PROXY).toContain("localhost");

  // 2) Inspect with a live local TCP server standing in for the remote port forward.
  const dummyPort = await new Promise<{ port: number; close: () => Promise<void> }>(resolve => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      resolve({ port, close: () => new Promise(r => srv.close(() => r())) });
    });
  });
  try {
    // Re-provision to dummyPort so port matches live listener.
    const reprov = await provisionRemoteHost({ host: "gpu-box", remotePort: dummyPort.port, configDir: root, runner });
    expect(reprov.ok).toBe(true);

    const inspected = await inspectRemoteHost({ host: "gpu-box", remotePort: dummyPort.port, configDir: root, runner });
    expect(inspected.ok).toBe(true);
    if (inspected.ok) {
      expect(inspected.caStatus).toBe("match");
      expect(inspected.settingsKind).toBe("applied");
      expect(inspected.tokenMatch).toBe(true);
      expect(inspected.portMatch).toBe(true);
      expect(inspected.noProxyCoversLoopback).toBe(true);
      expect(inspected.portForwardReachable).toBe(true);
    }

    // Mutate remote CA to simulate CA drift.
    writeFileSync(remoteCaPath, "-----BEGIN CERTIFICATE-----\nDRIFT\n-----END CERTIFICATE-----\n");
    const drifted = await inspectRemoteHost({ host: "gpu-box", remotePort: dummyPort.port, configDir: root, runner });
    expect(drifted.ok).toBe(true);
    if (drifted.ok) expect(drifted.caStatus).toBe("drift");
  } finally {
    await dummyPort.close();
  }

  // 3) Clean deprovision restores original NO_PROXY, removes CA & managed env, keeps unrelated keys.
  const deprov = await deprovisionRemoteHost({ host: "gpu-box", configDir: root, runner });
  expect(deprov.ok).toBe(true);
  expect(existsSync(remoteCaPath)).toBe(false);
  const afterRemove = JSON.parse(readFileSync(join(remoteHome, ".claude", "settings.json"), "utf8")) as {
    theme: string;
    env: Record<string, string>;
  };
  expect(afterRemove.theme).toBe("dark");
  expect(afterRemove.env.USER_FLAG).toBe("keep");
  expect(afterRemove.env.HTTPS_PROXY).toBeUndefined();
  expect(afterRemove.env.NODE_EXTRA_CA_CERTS).toBeUndefined();
  expect(afterRemove.env.NO_PROXY).toBe("corp.internal");

  // 4) Strict foreign-proxy guard refuses to overwrite corporate proxy.
  writeFileSync(join(remoteHome, ".claude", "settings.json"), JSON.stringify({
    env: { HTTPS_PROXY: "http://corp-proxy:3128" },
  }));
  const foreign = await provisionRemoteHost({ host: "gpu-box", remotePort: 10200, configDir: root, runner });
  expect(foreign.ok).toBe(false);
  if (!foreign.ok) expect(foreign.reason).toBe("foreign_env");
  expect(JSON.parse(readFileSync(join(remoteHome, ".claude", "settings.json"), "utf8")).env.HTTPS_PROXY).toBe("http://corp-proxy:3128");

  // 5) Corrupt settings.json is refused and preserved.
  writeFileSync(join(remoteHome, ".claude", "settings.json"), "{broken-json");
  const corrupt = await provisionRemoteHost({ host: "gpu-box", remotePort: 10200, configDir: root, runner });
  expect(corrupt.ok).toBe(false);
  if (!corrupt.ok) expect(corrupt.reason).toBe("unreadable");
  expect(readFileSync(join(remoteHome, ".claude", "settings.json"), "utf8")).toBe("{broken-json");
});

test("an unavailable default intercept port stops remote add before provisioning", async () => {
  const live = { ...loadConfig(), port: 65475 };
  const url = new URL("http://127.0.0.1:65475/api/claude-remote");
  let starts = 0;
  const add = (remotePort?: number) => handleManagementAPI(
    new Request(url, { method: "POST", headers: { Host: url.host, "Content-Type": "application/json" },
      body: JSON.stringify({ host: "gpu-box", remotePort }) }),
    url, live, { ensureClaudeRemoteProxy: async () => { starts++; return null; } },
    "admin-token", undefined, { trustedLoopback: true },
  );
  const missing = await add();
  expect(missing?.status).toBe(400);
  expect(await missing!.json()).toMatchObject({ error: expect.stringContaining("claudeCode.intercept.port") });
  expect(starts).toBe(0);
  expect(loadConfig().claudeCode?.remoteHosts).toBeUndefined();
  const listed = await handleManagementAPI(new Request(url, { headers: { Host: url.host } }),
    url, live, {}, "admin-token", undefined, { trustedLoopback: true });
  const status = await listed!.json();
  expect(status).toMatchObject({ interceptPort: null, interceptLive: false, hosts: [] });
  const logs: string[] = [];
  const original = console.log;
  try {
    console.log = line => { logs.push(String(line)); };
    expect(await handleClaudeRemoteCommand(["list"], {
      baseUrl: url.origin, fetchImpl: (async () => Response.json(status)) as typeof fetch,
    })).toBe(0);
  } finally {
    console.log = original;
  }
  expect(logs.join("\n")).toContain("port unavailable");
  expect(logs.join("\n")).toContain("claudeCode.intercept.port");
  expect((await add(10250))?.status).toBe(503);
  expect(starts).toBe(1);
  live.claudeCode!.intercept = { port: 10200 };
  expect((await add())?.status).toBe(503);
  expect(starts).toBe(2);
});

test("a config file from a later build is refused before the remote host changes, and again at the save", async () => {
  const live = loadConfig();
  const url = new URL("http://127.0.0.1:10100/api/claude-remote");
  const older = readFileSync(getConfigPath(), "utf8");
  const newer = JSON.stringify({ ...JSON.parse(older), openaiProviderTierVersion: 3 });
  const synced: unknown[] = [];
  setClaudeRemoteTunnelSupervisor({ syncHosts: (...values: unknown[]) => { synced.push(values); } } as never);
  let provisioned = 0;
  let message = "";
  const add = async (duringProvision: () => void) => {
    const response = await handleManagementAPI(
      new Request(url, { method: "POST", headers: { Host: url.host, "Content-Type": "application/json" }, body: JSON.stringify({ host: "gpu-box", remotePort: 10200 }) }),
      url, live, {
        ensureClaudeRemoteProxy: async () => 12001,
        provisionRemoteHost: async ({ host }) => { provisioned++; duringProvision(); return { ok: true, host, caPath: "ca", settingsPath: "settings" } as never; },
      }, "admin-token", undefined, { trustedLoopback: true },
    );
    const answer = (await response!.json()) as { code?: string; provisioned?: boolean; error?: string };
    message = answer.error ?? "";
    return [response?.status, answer.code, answer.provisioned];
  };
  writeFileSync(getConfigPath(), newer);
  expect(await add(() => {})).toEqual([409, "CONFIG_NEWER_VERSION", undefined]);
  expect(provisioned).toBe(0);
  writeFileSync(getConfigPath(), older);
  // Too late to undo the remote host, so the answer says that it was set up.
  expect(await add(() => writeFileSync(getConfigPath(), newer))).toEqual([409, "CONFIG_NEWER_VERSION", true]);
  // The host may already have had a tunnel, and that one was left alone.
  expect(message).toContain("no new tunnel was started");
  expect(message).not.toContain("has no tunnel");
  expect(provisioned).toBe(1);
  expect(readFileSync(getConfigPath(), "utf8")).toBe(newer);
  expect(synced).toEqual([]);
  expect(live.claudeCode?.remoteHosts).toBeUndefined();
});

test("management API /api/claude-remote and CLI add/list/status/remove enforce auth and manage lifecycle", async () => {
  const live = loadConfig();
  const managementDeps = { ensureClaudeRemoteProxy: async () => 12001 };
  const spawned: string[][] = [];
  const supervisor = createClaudeRemoteTunnelSupervisor({
    configDir: root,
    spawnImpl: argv => {
      spawned.push([...argv]);
      let exitCb: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = null;
      return {
        pid: 7777,
        kill(signal = "SIGTERM") { setTimeout(() => exitCb?.(0, signal), 1); return true; },
        onExit(cb) { exitCb = cb; },
      };
    },
  });
  setClaudeRemoteTunnelSupervisor(supervisor);

  // Auth boundary: non-loopback or data-plane principal is refused on POST.
  const deniedUrl = new URL("http://127.0.0.1:10100/api/claude-remote");
  const denied = await handleManagementAPI(
    new Request(deniedUrl, { method: "POST", headers: { Host: deniedUrl.host, "Content-Type": "application/json" }, body: JSON.stringify({ host: "gpu-box", provision: false }) }),
    deniedUrl, live, {}, "gui-session", undefined, { trustedLoopback: false },
  );
  expect(denied?.status).toBe(403);

  const unavailable = await handleManagementAPI(
    new Request(deniedUrl, { method: "POST", headers: { Host: deniedUrl.host, "Content-Type": "application/json" }, body: JSON.stringify({ host: "gpu-box", provision: false }) }),
    deniedUrl, live, { ensureClaudeRemoteProxy: async () => null }, "admin-token", undefined, { trustedLoopback: true },
  );
  expect(unavailable?.status).toBe(503);
  expect(loadConfig().claudeCode?.remoteHosts).toBeUndefined();

  // POST adds host (provision: false for pure API test) and starts live tunnel.
  const added = await handleManagementAPI(
    new Request(deniedUrl, { method: "POST", headers: { Host: deniedUrl.host, "Content-Type": "application/json" }, body: JSON.stringify({ host: "gpu-box", remotePort: 10250, provision: false }) }),
    deniedUrl, live, managementDeps, "admin-token", undefined, { trustedLoopback: true },
  );
  expect(added?.status).toBe(200);
  expect(loadConfig().claudeCode?.remoteHosts).toEqual([
    expect.objectContaining({ host: "gpu-box", remotePort: 10250, enabled: true }),
  ]);
  expect(spawned).toHaveLength(1);
  expect(spawned[0]).toContain("127.0.0.1:10250:127.0.0.1:12001");

  // GET lists configured host + tunnel state.
  const listed = await handleManagementAPI(
    new Request(deniedUrl, { method: "GET", headers: { Host: deniedUrl.host } }),
    deniedUrl, live, {}, "admin-token", undefined, { trustedLoopback: true },
  );
  expect(listed?.status).toBe(200);
  const listJson = await listed!.json() as { hosts: Array<{ host: string; remotePort: number; tunnel: { state: string } }> };
  expect(listJson.hosts).toHaveLength(1);
  expect(listJson.hosts[0]!.host).toBe("gpu-box");

  // CLI list / status via injected fetch against local management handler.
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.join(" ")); };
  try {
    const code = await handleClaudeRemoteCommand(["list", "--json"], {
      baseUrl: "http://127.0.0.1:10100",
      fetchImpl: (async (input, init) => {
        const url = new URL(String(input));
        const res = await handleManagementAPI(
          new Request(url, { ...init, headers: { Host: url.host, ...(init?.headers ?? {}) } }),
          url, live, {}, "admin-token", undefined, { trustedLoopback: true },
        );
        return res ?? new Response("not found", { status: 404 });
      }) as typeof fetch,
    });
    expect(code).toBe(0);
    expect(JSON.parse(logs.at(-1)!).hosts[0].host).toBe("gpu-box");
  } finally {
    console.log = origLog;
  }

  // A second configured host whose tunnel runs on the same restricted listener.
  live.claudeCode!.remoteHosts = [...live.claudeCode!.remoteHosts!, { host: "gpu-box-2", remotePort: 10251, enabled: true }];
  supervisor.syncHosts(live.claudeCode!.remoteHosts, 12001);
  expect(spawned).toHaveLength(2);
  expect(spawned[1]).toContain("127.0.0.1:10251:127.0.0.1:12001");

  // DELETE removes host and stops tunnel.
  const delUrl = new URL("http://127.0.0.1:10100/api/claude-remote/gpu-box?deprovision=0");
  const deleted = await handleManagementAPI(
    new Request(delUrl, { method: "DELETE", headers: { Host: delUrl.host } }),
    delUrl, live, {}, "admin-token", undefined, { trustedLoopback: true },
  );
  expect(deleted?.status).toBe(200);
  expect(loadConfig().claudeCode?.remoteHosts).toEqual([]);
  // No restricted listener is bound in this process: the removed host's tunnel stops, and the
  // survivor is stopped too instead of being relaunched toward a port nothing here owns.
  expect(supervisor.status()).toEqual([]);
  expect(spawned).toHaveLength(2);
  await supervisor.stop();
});
