import { selectTarget } from "../../src/cli/access-data-client";
import { resolveBaseUrl } from "../../src/cli/account-api";
import { writePid } from "../../src/config/process-state";
import * as direct from "../../src/server/direct-local-http";
import { confirmRestartAfterUpdateForTests, finishGuiUpdateRestart, readUpdateJob, runGuiUpdateWorker, updateJobPath, type UpdateJobState } from "../../src/update/job";
import { requestBoundSystemRestart } from "../../src/cli/system-restart-client";
import { SYSTEM_RESTART_CAPABILITY_VERSION } from "../../src/lib/system-restart-contract";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { createTempHome, type TempHome } from "../helpers/temp-home";
import { getRuntimePortPath } from "../../src/config/process-state";
import { createLocalAttestationProof, createLocalAttestationSecret,
  LOCAL_ATTESTATION_CHALLENGE_HEADER, LOCAL_ATTESTATION_PROOF_HEADER } from "../../src/lib/local-management-attestation";
import { LOCAL_MANAGEMENT_NONCE_HEADER, LOCAL_MANAGEMENT_READ_PATHS } from "../../src/lib/local-management-capability";
import { CAPABILITIES_PROOF_HEADER, capabilitiesProof } from "../../src/lib/runtime-capability-proof";
import { discoverRuntimeCapabilities } from "../../src/server/runtime-discovery";
import { proxyIdentityAt } from "../../src/server/proxy-liveness";
import { ensureProxyForCodex } from "../../src/cli/codex-launcher";
import { runResolve } from "../../src/cli/resolve";
import { runtimeRequest } from "../../src/cli/runtime-api";
import future from "../fixtures/runtime-capabilities.json";

let home: TempHome;
beforeEach(() => { home = createTempHome("runtime-discovery-"); });
afterEach(() => home.remove());

async function listener(opts: {
  fenced?: boolean; legacy?: boolean; required?: string[]; optional?: string[]; status?: number; tamper?: "status" | "body" | "proof";
  loseProofAfterFirstRead?: boolean; engine?: string; buildSha?: string; version?: string;
} = {}) {
  const secret = createLocalAttestationSecret();
  const pid = process.pid;
  const paths: string[] = [];
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch(req, s) {
      const path = new URL(req.url).pathname;
      paths.push(path);
      const port = s.port!;
      const nonce = req.headers.get(LOCAL_MANAGEMENT_NONCE_HEADER) ?? req.headers.get(LOCAL_ATTESTATION_CHALLENGE_HEADER);
      const headers = new Headers();
      if (opts.loseProofAfterFirstRead && path === LOCAL_MANAGEMENT_READ_PATHS.systemCapabilities
        && paths.filter(p => p === path).length > 1) return Response.json(future);
      if (nonce) headers.set(LOCAL_ATTESTATION_PROOF_HEADER, createLocalAttestationProof(secret, nonce, pid, port)!);
      if (path === "/healthz") {
        const fenced = opts.fenced && !!nonce;
        return Response.json({ status: fenced ? "restart_required" : "ok",
          ...(fenced ? { installedVersion: future.version, error: { code: "package_tree_changed" } } : {}), service: "opencodex", pid, port, version: opts.legacy ? "2.100.0" : future.version, uptime: 10,
          ...(opts.legacy ? {} : { engine: future.engine, buildSha: null, stateSchema: 1, bootId: "one", restartCapability: SYSTEM_RESTART_CAPABILITY_VERSION }) }, { headers, status: fenced ? 503 : 200 });
      }
      if (path === "/api/system/restart") return new Response(null, { status: 202 });
      if (opts.legacy || !nonce || path !== LOCAL_MANAGEMENT_READ_PATHS.systemCapabilities) return new Response(null, { status: 401 });
      const status = opts.status ?? 200;
      const body = JSON.stringify({ ...future, optional: opts.optional ?? future.optional, required: opts.required ?? future.required,
        version: opts.version ?? future.version, engine: opts.engine ?? future.engine, buildSha: opts.buildSha ?? null });
      if (opts.tamper !== "proof") {
        headers.set(CAPABILITIES_PROOF_HEADER, capabilitiesProof(secret, nonce, pid, port, status, Buffer.from(body)));
      }
      return new Response(opts.tamper === "body" ? body + " " : body, { headers, status: opts.tamper === "status" ? 404 : status });
    },
  });
  const port = server.port!;
  writeFileSync(getRuntimePortPath(), JSON.stringify({ pid, port, attestationSecret: secret, ...(opts.legacy ? {} : { engine: future.engine }) }));
  const identity = await proxyIdentityAt(port);
  return { paths, live: { ...identity!, port, source: "runtime" as const }, stop: () => server.stop(true) };
}

test("N-1 gets only health and its existing nonce challenge, no new management calls", async () => {
  const server = await listener({ legacy: true });
  try {
    expect(server.live.version).toBe("2.100.0");
    expect(await discoverRuntimeCapabilities(server.live)).toBeNull();
    expect(server.paths).toEqual(["/healthz", "/healthz"]);
  } finally { await server.stop(); }
});

test("verified 404 is baseline, while unsigned, altered, denied and mismatched identities fail closed", async () => {
  const baseline = await listener({ status: 404 });
  try { expect(await discoverRuntimeCapabilities(baseline.live)).toBeNull(); }
  finally { await baseline.stop(); }
  for (const opts of [{ tamper: "body" }, { tamper: "status" }, { tamper: "proof", status: 404 }, { status: 401 },
    { engine: "ts" }, { version: "3.0.1" }, { buildSha: "b".repeat(40) }] as const) {
    const server = await listener(opts);
    try { await expect(discoverRuntimeCapabilities(server.live)).rejects.toThrow(/capabilities/); }
    finally { await server.stop(); }
  }
});

test("unknown requirement stops a launcher, management write and Desktop resolution before operation", async () => {
  const server = await listener({ required: ["future/2"] });
  try {
    const findLiveProxy = async () => server.live;
    await expect(ensureProxyForCodex({ findLiveProxy })).rejects.toThrow(/future\/2.*Update/);
    await expect(runtimeRequest("/api/config", { method: "PUT" }, { findLiveProxy })).rejects.toThrow(/future\/2/);
    const lines: string[] = [];
    expect(await runResolve({ json: true }, { findLive: findLiveProxy,
      stdout: { log: v => lines.push(v) }, stderr: { error: () => {} } })).toBe(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ ok: false, reason: "discovery_failed" });
    expect(server.paths).toEqual(["/healthz", ...Array(3).fill("/api/system/capabilities")]);
  } finally { await server.stop(); }
});

test("Desktop resolution keeps a future engine in JSON and human output", async () => {
  const server = await listener();
  try {
    for (const json of [true, false]) {
      const lines: string[] = [];
      expect(await runResolve({ json }, {
        findLive: async () => server.live, resolveOwnership: () => ({ kind: "unknown", reason: "fixture" }),
        stdout: { log: v => lines.push(v) },
      })).toBe(0);
      if (json) expect(JSON.parse(lines[0]!).liveness.engine).toBe("rust-m1");
      else expect(lines.join("\n")).toContain("rust-m1");
    }
  } finally { await server.stop(); }
});

test("restart checks negotiated features before POST even for an exact version match", async () => {
  for (const enabled of [false, true]) {
    const server = await listener({ optional: enabled ? ["system-restart/1"] : [] });
    try {
      const outcome = await requestBoundSystemRestart(server.live, Date.now() + 5000, {
        cliVersion: future.version, findLive: async () => server.live,
      });
      expect(outcome.accepted).toBe(enabled);
      expect(server.paths.includes("/api/system/restart")).toBe(enabled);
      expect(server.paths).toContain("/api/system/capabilities");
    } finally { await server.stop(); }
  }
});

test("the updater refuses a healthy replacement with an incompatible required capability", async () => {
  const server = await listener({ required: ["future/2"] });
  try {
    const now = new Date().toISOString();
    await expect(confirmRestartAfterUpdateForTests({
      id: "incompatible", status: "restarting", startedAt: now, updatedAt: now, currentVersion: "2.0.0",
      latestVersion: future.version, channel: "latest", installer: "npm", restart: true, command: "", log: [], releaseNotesUrl: "",
    }, { port: server.live.port, hostname: "127.0.0.1" }, { healthTimeoutMs: 1 })).rejects.toThrow(/future\/2/);
    expect(server.paths.at(-1)).toBe("/api/system/capabilities");
  } finally { await server.stop(); }
});

test("a modern record on the same port cannot be downgraded to an incomplete legacy identity", async () => {
  const server = await listener();
  try {
    await expect(discoverRuntimeCapabilities({ port: server.live.port, pid: null, source: "config" })).rejects.toThrow(/verify/);
    await expect(discoverRuntimeCapabilities({ ...server.live, role: "client" })).rejects.toThrow(/verify/);
  } finally { await server.stop(); }
});

test("account discovery refuses unknown requirements before returning a management destination", async () => {
  const server = await listener({ required: ["future/2"] });
  try {
    writePid(process.pid);
    await expect(resolveBaseUrl({})).rejects.toThrow(/future\/2/);
    expect(server.paths.at(-1)).toBe("/api/system/capabilities");
  } finally { await server.stop(); }
});

test("explicit data-key selection needs no management capability or local record", async () => {
  const server = await listener();
  try {
    const select = () => selectTarget({
      findLiveProxy: async () => server.live, readClientConnectionState: () => ({ kind: "disconnected" }),
    }, new AbortController().signal);
    await select();
    writeFileSync(getRuntimePortPath(), "{}");
    await select();
    expect(server.paths).toEqual(["/healthz"]);
  } finally { await server.stop(); }
});

test("fenced modern restart and authenticated 404 cannot bypass feature negotiation", async () => {
  for (const opts of [{ fenced: true, required: ["future/2"] }, { status: 404 }]) {
    const server = await listener(opts);
    try {
      const outcome = await requestBoundSystemRestart(server.live, Date.now() + 5000, {
        cliVersion: future.version, findLive: async () => server.live,
      });
      expect(outcome.accepted).toBe(false);
      expect(server.paths).toContain("/api/system/capabilities");
      expect(server.paths).not.toContain("/api/system/restart");
    } finally { await server.stop(); }
  }
});

test("updater stability requires a fresh proof even when all public markers repeat", async () => {
  const server = await listener({ loseProofAfterFirstRead: true });
  try {
    let elapsed = 0;
    const now = new Date().toISOString();
    await expect(confirmRestartAfterUpdateForTests({
      id: "replacement", status: "restarting", startedAt: now, updatedAt: now, currentVersion: "2.0.0",
      latestVersion: future.version, channel: "latest", installer: "bun", restart: true, command: "", log: [], releaseNotesUrl: "",
    }, { port: server.live.port, hostname: "127.0.0.1" }, {
      now: () => elapsed, sleepMs: async ms => { elapsed += ms; },
    })).rejects.toThrow(/verify/);
    expect(server.paths.filter(path => path === "/api/system/capabilities")).toHaveLength(2);
  } finally { await server.stop(); }
});

for (const outage of ["single reset", "record replaced", "three resets"] as const) {
  test(`updater preserves the stability window and explicit recovery after ${outage}`, async () => {
    const server = await listener();
    const request = direct.directLocalHttpFetch;
    let reads = 0, restarts = 0, elapsed = 0;
    const saved = await Bun.file(getRuntimePortPath()).text();
    const transport = spyOn(direct, "directLocalHttpFetch").mockImplementation(async (url, init, io) => {
      if (String(url).endsWith("/api/system/capabilities")) {
        reads++;
        if (reads === 2 && outage === "record replaced") {
          writeFileSync(getRuntimePortPath(), JSON.stringify({ ...JSON.parse(saved), pid: process.pid + 1 }));
        }
        if ((reads === 2 && outage === "single reset") || (outage === "three resets" && reads >= 2 && reads <= 4)) {
          throw new Error("connection reset");
        }
      }
      return request(url, init, io);
    });
    try {
      const now = new Date().toISOString();
      const job: UpdateJobState = {
        id: "restart-instability", status: "restarting", startedAt: now, updatedAt: now, currentVersion: "2.0.0",
        latestVersion: future.version, channel: "latest", installer: "npm", restart: true, command: "", log: [], releaseNotesUrl: "",
      };
      writeFileSync(updateJobPath(job.id), JSON.stringify(job));
      const result = await finishGuiUpdateRestart(job, { port: server.live.port, hostname: "127.0.0.1", oldPid: process.pid + 2 }, "npm", {
        serviceInstalledFn: () => true, scanListenPidsFn: () => ({ ok: false, error: "unavailable" }),
        now: () => elapsed, sleepMs: async ms => {
          elapsed += ms;
          if (outage === "record replaced" && elapsed === 1000) writeFileSync(getRuntimePortPath(), saved);
        },
        restartAfterUpdateFn: async () => { restarts++; },
      });
      expect(result).toBe(true);
      expect(reads).toBeGreaterThan(3);
      expect(restarts).toBe(0);
    } finally { transport.mockRestore(); await server.stop(); }
  });
}

for (const installedService of [true, false]) {
  test(`GUI update preserves the installation outcome on capability refusal ${installedService ? "before" : "after"} explicit restart`, async () => {
    const server = await listener({ required: ["unsupported-feature/2"] });
    const id = "refused-replacement";
    const events: string[] = [];
    try {
      writeFileSync(home.path("config.json"), JSON.stringify({ port: server.live.port, hostname: "127.0.0.1", providers: {} }));
      await runGuiUpdateWorker(id, "latest", true, {
        platform: "linux",
        launcherSupportsUpdateHomeFn: () => true,
        serviceHomeAuthorityFn: () => ({ kind: "absent" }),
        resolveOwnershipFn: () => ({ kind: "none", revision: 0 }),
        checkForUpdateFn: () => ({
          currentVersion: "2.100.0", latestVersion: future.version, channel: "latest", installer: "npm",
          updateAvailable: true, canUpdate: true, command: "npm update", releaseNotesUrl: "",
        }),
        integrityFn: () => ({ ok: true, integrity: "sha512-testfixturevalue000000000" }),
        cachePreflightFn: () => ({ ok: true, reason: "" }),
        runCommandFn: () => { events.push("install"); return { status: 0, signal: null }; },
        restartIo: {
          serviceInstalledFn: () => installedService,
          scanListenPidsFn: () => ({ ok: false, error: "unavailable" }),
          restartAfterUpdateFn: async () => { events.push("restart"); },
          healthTimeoutMs: 1,
        },
      });
      expect(events).toEqual(installedService ? ["install"] : ["install", "restart"]);
      expect(server.paths.at(-1)).toBe("/api/system/capabilities");
      const saved = readUpdateJob(id);
      expect(saved).toMatchObject({ status: "failed", restarted: false, latestVersion: future.version });
      expect(saved?.error).toMatch(/installed.*restart.*verif/i);
      expect(saved?.error).toContain("ocx status");
      expect(saved?.log.at(-1)).toBe(saved?.error);
      expect(JSON.stringify(saved)).not.toContain("unsupported-feature");
    } finally { await server.stop(); }
  });
}

test("pre-Phase-13 ocx-host health without a signed capability response cannot authorize Desktop attachment", async () => {
  const lines: string[] = [];
  const code = await runResolve({ json: true }, {
    findLive: async () => ({
      source: "config", pid: 123, port: 10100, engine: "rust-m1", buildSha: "a".repeat(40), version: "0.0.0",
    }),
    stdout: { log: v => lines.push(v) }, stderr: { error: () => {} },
  });
  expect(code).toBe(1);
  expect(JSON.parse(lines[0]!)).toMatchObject({ ok: false, reason: "discovery_failed" });
});

for (const service of [true, false]) {
  for (const outage of ["once", "persistent", "deadline", "refused", "health timeout"] as const) {
    test(`final update identity after ${service ? "service self-update" : "explicit restart"} handles ${outage} without another start`, async () => {
      const server = await listener();
      const request = direct.directLocalHttpFetch;
      let elapsed = 0, restarts = 0, confirmations = 0;
      const transport = spyOn(direct, "directLocalHttpFetch").mockImplementation(async (url, init, io) => {
        if (elapsed >= 15_000 && outage === "health timeout" && String(url).endsWith("/healthz")) {
          confirmations++;
          throw new DOMException("health timeout", "TimeoutError");
        }
        if (elapsed >= 15_000 && String(url).endsWith("/api/system/capabilities")) {
          confirmations++;
          if (outage === "refused") return Response.json(future); // No response proof.
          if (outage === "deadline") elapsed += 2_000;
          if (outage === "persistent" || confirmations === 1) throw new Error("connection reset");
        }
        return request(url, init, io);
      });
      try {
        writeFileSync(home.path("config.json"), JSON.stringify({ port: server.live.port, hostname: "127.0.0.1", providers: {} }));
        const id = "final-confirmation";
        await runGuiUpdateWorker(id, "latest", true, {
          platform: "linux", launcherSupportsUpdateHomeFn: () => true,
          serviceHomeAuthorityFn: () => ({ kind: "absent" }),
          resolveOwnershipFn: () => ({ kind: "none", revision: 0 }),
          checkForUpdateFn: () => ({
            currentVersion: "2.100.0", latestVersion: future.version, channel: "latest", installer: "npm",
            updateAvailable: true, canUpdate: true, command: "npm update", releaseNotesUrl: "",
          }),
          integrityFn: () => ({ ok: true, integrity: "sha512-testfixturevalue000000000" }),
          cachePreflightFn: () => ({ ok: true, reason: "" }),
          runCommandFn: () => ({ status: 0, signal: null }),
          restartIo: {
            serviceInstalledFn: () => service, scanListenPidsFn: () => ({ ok: false, error: "unavailable" }),
            now: () => elapsed, sleepMs: async ms => { elapsed += ms; },
            restartAfterUpdateFn: async () => { restarts++; },
          },
        });
        expect(restarts).toBe(service ? 0 : 1);
        const expectedReads = { once: 2, persistent: 3, deadline: 1, refused: 1, "health timeout": 3 };
        expect(confirmations).toBe(expectedReads[outage]);
        expect(elapsed).toBeLessThanOrEqual(17_000);
        const saved = readUpdateJob(id);
        if (outage === "once") {
          expect(saved).toMatchObject({ status: "succeeded", restarted: true });
        } else {
          expect(saved).toMatchObject({ status: "failed", restarted: false });
          expect(saved?.error).toMatch(/installed.*restart.*verified.*ocx status/i);
          expect(saved?.log.at(-1)).toBe(saved?.error);
          expect(JSON.stringify(saved)).not.toContain("connection reset");
        }
      } finally { transport.mockRestore(); await server.stop(); }
    });
  }
}

test("unverified Bun fallback retains the UNSUPERVISED warning without certifying a running proxy", async () => {
  const server = await listener({ required: ["unsupported-feature/2"] });
  let starts = 0;
  try {
    writeFileSync(home.path("config.json"), JSON.stringify({ port: server.live.port, hostname: "127.0.0.1", providers: {} }));
    const id = "unverified-direct";
    await runGuiUpdateWorker(id, "latest", true, {
      platform: "linux", serviceHomeAuthorityFn: () => ({ kind: "same" }),
      resolveOwnershipFn: () => ({ kind: "none", revision: 0 }),
      checkForUpdateFn: () => ({
        currentVersion: "2.100.0", latestVersion: future.version, channel: "latest", installer: "bun",
        updateAvailable: true, canUpdate: true, command: "bun update", releaseNotesUrl: "",
      }),
      integrityFn: () => ({ ok: true, integrity: "sha512-testfixturevalue000000000" }),
      runCommandFn: () => ({ status: 0, signal: null }),
      restartIo: {
        serviceInstalledFn: () => true,
        restartAfterUpdateFn: async () => { starts++; return "unsupervised"; },
      },
    });
    expect(starts).toBe(1);
    expect(server.paths.at(-1)).toBe("/api/system/capabilities");
    const saved = readUpdateJob(id);
    expect(saved).toMatchObject({ status: "failed", restarted: false });
    expect(saved?.error).toMatch(/installed.*restart.*verified.*ocx status/i);
    expect(saved?.error).toContain("UNSUPERVISED");
    expect(saved?.log.at(-1)).toContain("ocx service repair");
    expect(JSON.stringify(saved)).not.toContain("is running UNSUPERVISED");
    expect(JSON.stringify(saved)).not.toContain("unsupported-feature");
  } finally { await server.stop(); }
});

for (const phase of ["arrival", "stability"] as const) {
  for (const outcome of ["unverified", "down", "stale"] as const) {
    test(`service restart after ${phase} capability misses requires evidence when ${outcome}`, async () => {
      const server = await listener();
      const request = direct.directLocalHttpFetch;
      let elapsed = 0, restarts = 0, misses = 0, verified = 0, failedHealth = 0;
      const transport = spyOn(direct, "directLocalHttpFetch").mockImplementation(async (url, init, io) => {
        if (outcome === "down" && misses >= 3 && String(url).endsWith("/healthz")) {
          failedHealth++;
          return new Response(null, { status: 503 });
        }
        if (String(url).endsWith("/api/system/capabilities")) {
          if ((phase === "arrival" || verified > 0) && (outcome === "unverified" || misses < 3)) {
            misses++;
            throw new Error("connection reset");
          }
          verified++;
        }
        return request(url, init, io);
      });
      try {
        const now = new Date().toISOString();
        const job: UpdateJobState = {
          id: "service-evidence", status: "restarting", startedAt: now, updatedAt: now, currentVersion: "2.0.0",
          latestVersion: future.version, channel: "latest", installer: "pnpm", restart: true, command: "", log: [], releaseNotesUrl: "",
        };
        writeFileSync(updateJobPath(), JSON.stringify(job));
        const ok = await finishGuiUpdateRestart(job, {
          port: server.live.port, hostname: "127.0.0.1", oldPid: outcome === "stale" ? process.pid : process.pid + 1,
        }, "pnpm", {
          serviceInstalledFn: () => true, scanListenPidsFn: () => ({ ok: false, error: "unavailable" }),
          now: () => elapsed, sleepMs: async ms => { elapsed += ms; }, healthTimeoutMs: 1500,
          restartAfterUpdateFn: async () => { restarts++; return false; },
        });
        expect(ok).toBe(false);
        expect(misses).toBeGreaterThanOrEqual(3);
        expect(restarts).toBe(outcome === "unverified" ? 0 : 1);
        const saved = readUpdateJob(job.id);
        if (outcome === "unverified") {
          expect(elapsed).toBe(phase === "arrival" ? 1500 : 15_000);
          expect(saved).toMatchObject({ status: "failed", restarted: false });
          expect(saved?.error).toMatch(/installed.*restart.*verified.*ocx status/i);
          expect(saved?.log.join(" ")).not.toContain("performing explicit restart");
        } else if (outcome === "stale") {
          expect(saved?.log.join(" ")).toContain("still the pre-update PID");
        } else {
          expect(saved?.log.join(" ")).toContain("did not leave a healthy proxy");
          expect(failedHealth).toBeGreaterThanOrEqual(3);
        }
      } finally { transport.mockRestore(); await server.stop(); }
    });
  }
}
