import { describe, expect, test } from "bun:test";
import { takeOverStaleProxy } from "../../src/cli/stale-proxy-takeover";
import type { LiveProxy } from "../../src/server/proxy-liveness";

const live: LiveProxy = { pid: 12345, port: 10100, hostname: "127.0.0.1", source: "runtime", version: "2.98.0" };
function fixture() {
  let stopped = 0;
  const io = {
    selfVersion: "2.100.27", selfPid: 42, parentPid: 41, restartParentPid: null, supervised: true, ocxService: "1",
    commandLine: () => "bun run src/cli.ts start", desktop: () => ({ kind: "none" as const }),
    proveHome: async () => "proven" as const, identity: async () => ({ pid: 12345, version: "2.98.0" }),
    startIdentity: () => "instance-a", ownershipAllows: () => true, stop: async () => { stopped++; return true; },
    alive: () => false, endpointDead: async () => true, log: () => {},
  };
  return { io, stopped: () => stopped };
}
describe("stale service takeover", () => {
  test("stops a proven older home proxy", async () => {
    const f = fixture(); expect(await takeOverStaleProxy(live, f.io)).toBe(true); expect(f.stopped()).toBe(1);
  });
  test("never stops without home proof", async () => {
    for (const proof of ["refuted", "indeterminate"] as const) {
      const f = fixture(); expect(await takeOverStaleProxy(live, { ...f.io, proveHome: async () => proof })).toBe(false); expect(f.stopped()).toBe(0);
    }
  });
  test("refuses an identity change", async () => {
    const f = fixture(); expect(await takeOverStaleProxy(live, { ...f.io, identity: async () => null })).toBe(false); expect(f.stopped()).toBe(0);
  });
});

describe("takeover safety boundaries", () => {
  test("refuses unsafe candidates before stop", async () => {
    for (const candidate of [
      { ...live, pid: null }, { ...live, pid: 42 }, { ...live, pid: 41 },
      { ...live, version: "2.100.27" }, { ...live, version: "2.101.0" }, { ...live, version: undefined },
      { ...live, role: "client" }, { ...live, packageTreeFenced: true as const },
    ]) {
      const f = fixture(); expect(await takeOverStaleProxy(candidate, f.io)).toBe(false); expect(f.stopped()).toBe(0);
    }
    for (const overrides of [
      { supervised: false }, { ocxService: "0" }, { restartParentPid: 12345 },
      { commandLine: () => "node foreign-server.js" },
      { desktop: () => ({ kind: "desktop" as const, runtimePid: 12345, supervisorPid: 3, app: "app", proxy: "proxy" }) },
      { desktop: () => ({ kind: "unknown" as const, reason: "unknown", desktopSeen: true }) },
      { desktop: () => ({ kind: "unknown" as const, reason: "parent unreadable", desktopSeen: false }) },
      { desktop: () => ({ kind: "unsupported" as const }) },
      { desktop: () => { throw new Error("inspection failed"); } },
    ]) {
      const f = fixture(); expect(await takeOverStaleProxy(live, { ...f.io, ...overrides })).toBe(false); expect(f.stopped()).toBe(0);
    }
  });
  test("checks the process instance again before forced termination", async () => {
    const f = fixture(); let instance = "a"; let forced = false;
    const result = await takeOverStaleProxy(live, { ...f.io, startIdentity: () => instance,
      stop: async (_pid, opts) => { instance = "b"; forced = opts.mayTerminate?.() === true; return false; }, alive: () => true });
    expect(result).toBe(false); expect(forced).toBe(false);
  });
  test("never signals when start identity cannot be read", async () => {
    const f = fixture();
    expect(await takeOverStaleProxy(live, { ...f.io, startIdentity: () => undefined, alive: () => true })).toBe(false);
    expect(f.stopped()).toBe(0);
  });
  test("a service ownership change before the stop refuses it", async () => {
    const f = fixture();
    expect(await takeOverStaleProxy(live, { ...f.io, ownershipAllows: () => false })).toBe(false);
    expect(f.stopped()).toBe(0);
  });
  test.skipIf(process.platform === "win32")("stops only the old process: no /api/stop request reaches its service stop route", async () => {
    // The old proxy's /api/stop runs routeServiceStop, which stops the INSTALLED manager -- the unit
    // running this replacement. The takeover must reach the process through guarded signals only.
    const { stopProxy, isProcessAlive } = await import("../../src/lib/process-control");
    // Not a direct child: killProxy waits synchronously, so a child of this process could not be reaped
    // and would linger as a zombie. The shell exits at once and the sleep is reparented and reaped.
    const pid = Number(Bun.spawnSync(["sh", "-c", "sleep 30 >/dev/null 2>&1 & echo $!"]).stdout.toString().trim());
    const child = { pid, kill: (signal: NodeJS.Signals) => process.kill(pid, signal) };
    const requests: string[] = [];
    try {
      const f = fixture();
      const taken = await takeOverStaleProxy({ ...live, pid: child.pid }, { ...f.io,
        identity: async () => ({ pid: child.pid, version: "2.98.0" }),
        stop: (pid, opts) => stopProxy(pid, { ...opts, fetchFn: (async (input: string | URL | Request) => {
          requests.push(String(input)); return new Response(JSON.stringify({ success: true }), { status: 200 });
        }) as typeof fetch }),
        alive: pid => isProcessAlive(pid) });
      expect(requests).toEqual([]);
      expect(taken).toBe(true);
      expect(isProcessAlive(child.pid)).toBe(false);
    } finally { try { child.kill("SIGKILL"); } catch { /* already gone */ } }
  }, 20_000);
  test("a process that survives the signals is refused without waiting on its endpoint", async () => {
    const f = fixture(); let probes = 0;
    expect(await takeOverStaleProxy(live, { ...f.io, alive: () => true, endpointDead: async () => { probes++; return true; } })).toBe(false);
    expect(probes).toBe(0);
  });
  test("an endpoint that frees late after the exit is confirmed within the deadline", async () => {
    // A Windows ghost LISTEN row can outlive a forced kill for a while.
    const f = fixture(); let clock = 0; let probes = 0;
    const taken = await takeOverStaleProxy(live, { ...f.io, now: () => clock, sleep: async ms => { clock += ms; },
      endpointDead: async () => ++probes >= 4 });
    expect(taken).toBe(true); expect(probes).toBe(4); expect(f.stopped()).toBe(1);
  });
  test("an endpoint that never frees after the exit fails retryably, never as a live owner", async () => {
    const { StaleProxyStoppedUnconfirmedError } = await import("../../src/cli/stale-proxy-takeover");
    const f = fixture(); let clock = 0;
    await expect(takeOverStaleProxy(live, { ...f.io, now: () => clock, sleep: async ms => { clock += ms; },
      endpointDead: async () => false })).rejects.toBeInstanceOf(StaleProxyStoppedUnconfirmedError);
    expect(f.stopped()).toBe(1);
    expect(clock).toBeGreaterThanOrEqual(30_000);
  });
  test("start maps an unconfirmed stop to exit 1, not the stay-out code", async () => {
    const { readFileSync } = await import("node:fs");
    const { repoPath } = await import("../helpers/repo-root");
    const source = readFileSync(repoPath("src/cli/stale-proxy-takeover.ts"), "utf8");
    const release = source.slice(source.indexOf("export async function releaseStaleServiceOwner"), source.indexOf("export async function finishUpdateRestartFailure"));
    expect(release).toContain("error instanceof StaleProxyStoppedUnconfirmedError");
    expect(release).toContain("return exit(1);");
    expect(release).not.toContain("serviceStayOutExitCode");
  });
  test("honors proxy refusal", async () => {
    const { ProxyOwnershipRefusedError } = await import("../../src/lib/process-control");
    const f = fixture(); expect(await takeOverStaleProxy(live, { ...f.io, stop: async () => { throw new ProxyOwnershipRefusedError("refused"); } })).toBe(false);
  });
});

describe("service restart handoff", () => {
  test("uses an installed CLI-owned service and returns its outcome", async () => {
    const { finishUpdateRestartFailure } = await import("../../src/cli/stale-proxy-takeover");
    const before = process.exitCode;
    try {
      const deps = {
        ownership: () => ({ kind: "owned" as const, revision: 1, ownership: { owner: "cli" as const, installId: "test", consentGeneration: 1 } }),
        installation: () => ({ state: "installed" as const }), report: () => { throw new Error("unexpected report"); },
      };
      let called = 0;
      expect(await finishUpdateRestartFailure({ ok: false, code: "refused", reason: "service" }, async () => { called++; process.exitCode = 0; }, deps)).toBe(true);
      expect(called).toBe(1); expect(process.exitCode).toBe(0);
      expect(await finishUpdateRestartFailure({ ok: false, code: "refused", reason: "service" }, async () => { process.exitCode = 1; }, deps)).toBe(false);
      expect(process.exitCode).toBe(1);
    } finally { process.exitCode = before ?? 0; }
  });
  test("a plain installed service with no recorded owner takes the restart", async () => {
    const { finishUpdateRestartFailure } = await import("../../src/cli/stale-proxy-takeover");
    const before = process.exitCode; let restarts = 0;
    try {
      // `ocx service install` records no owner: resolveServiceOwnership() answers kind "none".
      const deps = { ownership: () => ({ kind: "none" as const, revision: 0 }), installation: () => ({ state: "installed" as const }),
        report: () => { throw new Error("unexpected report"); } };
      expect(await finishUpdateRestartFailure({ ok: false, code: "refused", reason: "service" }, async () => { restarts++; process.exitCode = 0; }, deps)).toBe(true);
      expect(restarts).toBe(1); expect(process.exitCode).toBe(0);
    } finally { process.exitCode = before ?? 0; }
  });
  test("reports other refusals without restarting", async () => {
    const { finishUpdateRestartFailure } = await import("../../src/cli/stale-proxy-takeover");
    const before = process.exitCode; let reports = 0; let restarts = 0;
    try {
      const installed = () => ({ state: "installed" as const });
      const cases = [
        { ownership: () => ({ kind: "unknown", reason: "unreadable" }), installation: installed, reason: "service" },
        { ownership: () => ({ kind: "owned", revision: 1, ownership: { owner: "desktop", installId: "d", consentGeneration: 1 } }), installation: installed, reason: "service" },
        { ownership: () => ({ kind: "none", revision: 0 }), installation: () => ({ state: "absent" as const }), reason: "service" },
        { ownership: () => ({ kind: "none", revision: 0 }), installation: installed, reason: "desktop" },
      ] as const;
      for (const c of cases) {
        const deps = { ownership: c.ownership, installation: c.installation, report: () => { reports++; } } as unknown as Parameters<typeof finishUpdateRestartFailure>[2];
        expect(await finishUpdateRestartFailure({ ok: false, code: "refused", reason: c.reason }, async () => { restarts++; }, deps)).toBe(false);
      }
      expect(reports).toBe(cases.length); expect(restarts).toBe(0); expect(process.exitCode).toBe(1);
    } finally { process.exitCode = before ?? 0; }
  });
});

test("start delegates takeover only after selecting service stay-out", async () => {
  const { readFileSync } = await import("node:fs");
  const { repoPath } = await import("../helpers/repo-root");
  const start = readFileSync(repoPath("src/cli/index.ts"), "utf8");
  const takeover = readFileSync(repoPath("src/cli/stale-proxy-takeover.ts"), "utf8");
  expect(start).toContain("owner.live = await releaseStaleServiceOwner(owner.live");
  expect(takeover).toContain('decideStartWithLiveOwner({ livePort: live.port, livePid: live.pid, ...context }) !== "service-stay-out"');
});
