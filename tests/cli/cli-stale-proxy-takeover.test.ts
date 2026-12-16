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
    startIdentity: () => "instance-a", stop: async () => { stopped++; return true; },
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
  test("does not force when start identity cannot be read", async () => {
    const f = fixture(); let fallback: boolean | undefined;
    await takeOverStaleProxy(live, { ...f.io, startIdentity: () => undefined,
      stop: async (_pid, opts) => { fallback = opts.allowForcedFallback; return false; }, alive: () => true });
    expect(fallback).toBe(false);
  });
  test("requires both exit and an empty endpoint", async () => {
    for (const override of [{ alive: () => true }, { endpointDead: async () => false }]) {
      const f = fixture(); expect(await takeOverStaleProxy(live, { ...f.io, ...override })).toBe(false);
    }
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
  test("reports other refusals without restarting", async () => {
    const { finishUpdateRestartFailure } = await import("../../src/cli/stale-proxy-takeover");
    const before = process.exitCode; let reports = 0; let restarts = 0;
    try {
      const deps = { ownership: () => ({ kind: "none" as const, revision: 0 }), installation: () => ({ state: "installed" as const }), report: () => { reports++; } };
      expect(await finishUpdateRestartFailure({ ok: false, code: "refused", reason: "service" }, async () => { restarts++; }, deps)).toBe(false);
      expect(await finishUpdateRestartFailure({ ok: false, code: "refused", reason: "desktop" }, async () => { restarts++; }, deps)).toBe(false);
      expect(reports).toBe(2); expect(restarts).toBe(0); expect(process.exitCode).toBe(1);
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
