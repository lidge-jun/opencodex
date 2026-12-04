import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type AddressInfo } from "node:net";
import { repoPath } from "../helpers/repo-root";
import { observeStandingStartupRefusal } from "../../src/cli/startup-refusal-status";
import { startupOwnershipRefusal } from "../../src/cli/start-owner-fence";
import { proxyDownRestartHint } from "../../src/cli/doctor";
import { observeProxyLiveness } from "../../src/server/proxy-liveness";

test("a PID outside the record's proven PID space reads its command line within the caller's deadline", async () => {
  const remaining: number[] = [];
  const refused = (async () => { throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" }); }) as unknown as typeof fetch;
  await observeProxyLiveness({
    readPidFn: () => process.pid, readRuntimeFn: () => null, verifyPidFn: pid => pid,
    configFn: () => ({ port: 10100, hostname: "127.0.0.1" }), loopbackAvailabilityFn: () => "available",
    attempts: 1, timeoutMs: 50, fetchFn: refused, deadlineAt: Date.now() + 60_000,
    ownProcessFn: () => ({ pid: process.pid + 1, publishedOwnership: true, scope: { host: "h".repeat(32) } }),
    readCommandLineFn: (_pid, left) => { remaining.push(left ? left() : Infinity); return "ocx start"; },
  });
  expect(remaining).toHaveLength(1);
  expect(remaining[0]).toBeLessThanOrEqual(60_000);
});

test("status reports the refusal ocx start would meet now, with the start error's own text", async () => {
  const refused = await observeStandingStartupRefusal(undefined, async onUnknown => { onUnknown("pid-probe-failed"); return { kind: "unknown" }; });
  expect(refused).toEqual({ reason: "pid-probe-failed", message: startupOwnershipRefusal("pid-probe-failed") });
  expect(refused!.message).toContain("delete");
  expect(await observeStandingStartupRefusal(undefined, async () => ({ kind: "unknown" }))).toEqual({ reason: null, message: startupOwnershipRefusal() });
});

test("no refusal is reported when the owner is absent or live, the observation fails, or only its time ran out", async () => {
  expect(await observeStandingStartupRefusal(undefined, async () => ({ kind: "absent" }))).toBeNull();
  expect(await observeStandingStartupRefusal(undefined, async () => ({ kind: "live" }))).toBeNull();
  expect(await observeStandingStartupRefusal(undefined, async () => { throw new Error("probe failed"); })).toBeNull();
  expect(await observeStandingStartupRefusal(undefined, async onUnknown => { onUnknown("probe-budget-exhausted"); return { kind: "unknown" }; })).toBeNull();
});

test("doctor names the refusal and its recovery step instead of a restart command", () => {
  const message = startupOwnershipRefusal("pid-identity-unverified");
  const hint = proxyDownRestartHint({ proxyRunning: false, port: 10100, serviceViable: true, startupRefusal: message })!;
  expect(hint).toContain(message);
  expect(hint).not.toContain("ocx service start");
  expect(proxyDownRestartHint({ proxyRunning: false, port: 10100, serviceViable: true, startupRefusal: null })).toContain("ocx service start");
  expect(proxyDownRestartHint({ proxyRunning: true, port: 10100, serviceViable: true, startupRefusal: message })).toBeNull();
});
// PID 1 belongs to root: kill(1, 0) is refused for this user, as for the reused PID in #9230.
const initRefused = (() => { try { process.kill(1, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } })();

async function allocateFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

test.skipIf(!initRefused || process.platform === "win32")("ocx status --json and the proxy line name the refusal a start would meet", async () => {
  const home = mkdtempSync(join(tmpdir(), "ocx-status-refusal-"));
  try {
    const port = await allocateFreePort();
    writeFileSync(join(home, "config.json"), JSON.stringify({ port, codexAutoStart: false }));
    writeFileSync(join(home, "runtime-port.json"), JSON.stringify({ pid: 1, port, hostname: "127.0.0.1" }));
    const run = (args: string[]) => spawnSync(process.execPath, [repoPath("src/cli/index.ts"), ...args], {
      cwd: repoPath(), env: { ...process.env, HOME: home, USERPROFILE: home, OPENCODEX_HOME: home, CODEX_HOME: join(home, "codex") }, encoding: "utf8",
    });
    const json = run(["status", "--json"]);
    expect(json.stderr).toBe("");
    const parsed = JSON.parse(json.stdout) as { proxy: { running: boolean; startupRefusal: { reason: string; message: string } | null } };
    expect(parsed.proxy.running).toBe(false);
    expect(parsed.proxy.startupRefusal).toEqual({ reason: "pid-probe-failed", message: startupOwnershipRefusal("pid-probe-failed").replaceAll(process.env.OPENCODEX_HOME ?? "\0", home) });
    const human = run(["status"]).stdout;
    expect(human).toContain("startup is refused");
    expect(human).not.toContain("Restart with 'ocx start'");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);
