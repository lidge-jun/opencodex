import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  RESOLVE_DEFAULT_PORT,
  RESOLVE_SCHEMA,
  buildResolveJson,
  parseResolveArgs,
  runResolve,
} from "../../src/cli/resolve";
import {
  observeProxyLiveness,
  probeEndpointLiveness,
  START_OWNERSHIP_LIVENESS,
  type LiveProxy,
} from "../../src/server/proxy-liveness";
import type { ConfigDiagnostics } from "../../src/config";
import { repoPath } from "../helpers/repo-root";
import { pinnedServiceHomeShellAssignments } from "../../src/service/definition";

const OWNERSHIP_NONE = { kind: "none", revision: 0 } as const;
const OWNERSHIP_OWNED = {
  kind: "owned",
  ownership: { owner: "desktop", installId: "install-a", consentGeneration: 3 },
  revision: 7,
} as const;
const OWNERSHIP_UNKNOWN = { kind: "unknown", reason: "a service state path could not be read" } as const;

const TAKEOVER_SUPPORTED = {
  kind: "supported",
  protocolVersion: 1,
  minimumCliVersion: "2.61.0",
  token: "deadbeef",
} as const;
const TAKEOVER_BLOCKED = {
  kind: "blocked",
  reason: "managing-cli-unsupported",
  detail: "path uses OpenCodex 2.59.0; 2.61.0 or later is required",
  minimumCliVersion: "2.61.0",
} as const;

function fakeLive(overrides: Partial<LiveProxy> = {}): LiveProxy {
  return {
    pid: 4242,
    port: 10110,
    hostname: "127.0.0.1",
    source: "runtime",
    version: "9.9.9",
    ...overrides,
  };
}

describe("parseResolveArgs", () => {
  test("accepts the bare verb and --json, rejects anything else with code 64", () => {
    expect(parseResolveArgs([])).toEqual({ ok: true, args: { json: false } });
    expect(parseResolveArgs(["--json"])).toEqual({ ok: true, args: { json: true } });
    expect(parseResolveArgs(["--json", "--json"])).toEqual({ ok: true, args: { json: true } });
    for (const argv of [["extra"], ["--wait", "5"], ["-"], ["--json", "extra"]]) {
      expect(parseResolveArgs(argv)).toEqual({ ok: false, code: 64 });
    }
  });
});

describe("buildResolveJson", () => {
  test("a live runtime-record proxy answers with its own port and identity", () => {
    const json = buildResolveJson({ port: 12345 }, fakeLive(), "/home/fixture/.opencodex", "1.2.3", OWNERSHIP_OWNED, TAKEOVER_SUPPORTED);
    expect(json).toEqual({
      schema: RESOLVE_SCHEMA,
      cliVersion: "1.2.3",
      configHome: "/home/fixture/.opencodex",
      port: { effective: 10110, configured: 12345, source: "runtime" },
      liveness: {
        status: "live",
        pid: 4242,
        port: 10110,
        hostname: "127.0.0.1",
        source: "runtime",
        version: "9.9.9",
      },
      ownership: OWNERSHIP_OWNED,
      takeover: TAKEOVER_SUPPORTED,
      versionSkew: {
        cliVersion: "1.2.3",
        proxyVersion: "9.9.9",
        skewed: true,
        relation: "proxy-newer",
        warning: expect.stringContaining("1.2.3"),
      },
    });
  });

  test("the skew names the direction, and absence omits the field", () => {
    const live = buildResolveJson({}, fakeLive({ version: "1.2.2" }), "/h", "1.2.3", OWNERSHIP_NONE, TAKEOVER_BLOCKED);
    expect(live.versionSkew?.relation).toBe("cli-newer");
    expect(live.versionSkew?.warning).toContain("the running proxy is older");
    const matching = buildResolveJson({}, fakeLive({ version: "1.2.3" }), "/h", "1.2.3", OWNERSHIP_NONE, TAKEOVER_BLOCKED);
    expect(matching.versionSkew?.relation).toBe("match");
    const unreported = buildResolveJson({}, fakeLive({ version: undefined }), "/h", "1.2.3", OWNERSHIP_NONE, TAKEOVER_BLOCKED);
    expect(unreported.versionSkew?.relation).toBe("unknown");
    expect(buildResolveJson({}, null, "/h", "1.2.3", OWNERSHIP_NONE, TAKEOVER_BLOCKED).versionSkew).toBeUndefined();
  });

  test("without a live proxy the configured port is the effective one", () => {
    const json = buildResolveJson({ port: 12345 }, null, "/home/fixture/.opencodex", "1.2.3", OWNERSHIP_NONE, TAKEOVER_BLOCKED);
    expect(json.port).toEqual({ effective: 12345, configured: 12345, source: "config" });
    expect(json.liveness).toEqual({ status: "absent-proven", pid: null, port: null, source: null });
  });

  test("an absent configured port resolves to the CLI default", () => {
    const json = buildResolveJson({}, null, "/home/fixture/.opencodex", "1.2.3", OWNERSHIP_NONE, TAKEOVER_BLOCKED);
    expect(json.port).toEqual({
      effective: RESOLVE_DEFAULT_PORT,
      configured: RESOLVE_DEFAULT_PORT,
      source: "config",
    });
  });

  test("optional liveness identity fields are omitted, never null-coerced", () => {
    const legacy = fakeLive({ version: undefined, role: undefined, hostname: undefined });
    const json = buildResolveJson({}, legacy, "/h", "1.2.3", OWNERSHIP_NONE, TAKEOVER_BLOCKED);
    expect(json.liveness).toEqual({
      status: "live",
      pid: 4242,
      port: 10110,
      source: "runtime",
    });
  });
});

/** Deterministic ownership seams: the production defaults read the real state directory. */
function ioOwnership(
  ownership: typeof OWNERSHIP_NONE | typeof OWNERSHIP_OWNED | typeof OWNERSHIP_UNKNOWN = OWNERSHIP_NONE,
  managers?: ReturnType<NonNullable<Parameters<typeof runResolve>[1]>["observeManagers"]> ,) {
  return {
    inspectSupervision: () => ({ kind: "none" as const }),
    resolveOwnership: () => ownership,
    resolveState: () => ({ kind: "none", revision: 0, needsRepair: false }) as const,
    observeManagers: () => managers ?? ({
      "service-registration": { status: "absent" },
      path: { status: "absent" },
    }) as ReturnType<NonNullable<Parameters<typeof runResolve>[1]>["observeManagers"]>,
  };
}

describe("runResolve", () => {
  test("an unreadable second state read blocks takeover before manager observation", async () => {
    const lines: string[] = [];
    let observed = false;
    const code = await runResolve({ json: true }, {
      configDir: () => "/sandbox",
      readDiagnostics: () => ({ config: { port: 10100 }, source: "file", error: null } as ConfigDiagnostics),
      findLive: async () => fakeLive(),
      cliVersion: () => "2.61.0",
      inspectSupervision: () => ({ kind: "none" }),
      resolveOwnership: () => ({ kind: "none", revision: 0 }),
      resolveState: () => ({ kind: "unknown", reason: "state unreadable" }),
      observeManagers: () => {
        observed = true;
        return {
          "service-registration": { status: "absent" },
          path: { status: "observed", version: "2.61.0", identity: "path-manager" },
        };
      },
      stdout: { log: value => lines.push(value) },
    });
    expect(code).toBe(0);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      ownership: { kind: "none", revision: 0 },
      takeover: { kind: "blocked", reason: "ownership-unknown", detail: "state unreadable" },
    });
    expect(observed).toBe(false);
  });
  test("prints exactly one JSON document and exits 0 for a live proxy", async () => {
    const lines: string[] = [];
    const errors: string[] = [];
    const code = await runResolve({ json: true }, {
      configDir: () => "/home/fixture/.opencodex",
      readDiagnostics: () => ({ config: { port: 12345 }, source: "file", error: null } as ConfigDiagnostics),
      findLive: async () => fakeLive(),
      cliVersion: () => "1.2.3",
      ...ioOwnership(OWNERSHIP_OWNED),
      resolveState: () => ({ kind: "state", state: { ownershipProtocolVersion: 1 } as never, revision: 7, needsRepair: false }),
      observeManagers: () => ({
        "service-registration": { status: "observed", version: "2.61.0", identity: "registered" },
        path: { status: "observed", version: "2.61.0", identity: "path" },
      }),
      stdout: { log: value => lines.push(value) },
      stderr: { error: value => errors.push(value) },
    });
    expect(code).toBe(0);
    expect(errors).toEqual([]);
    expect(lines).toHaveLength(1);
    const document = JSON.parse(lines[0]!);
    expect(document).toMatchObject({
      schema: RESOLVE_SCHEMA,
      cliVersion: "1.2.3",
      configHome: "/home/fixture/.opencodex",
      port: { effective: 10110, configured: 12345, source: "runtime" },
      liveness: {
        status: "live",
        pid: 4242,
        port: 10110,
        hostname: "127.0.0.1",
        source: "runtime",
        version: "9.9.9",
      },
      ownership: OWNERSHIP_OWNED,
    });
    expect(document.takeover).toMatchObject({ kind: "supported", protocolVersion: 1 });
  });

  test("a proven-absent verdict is a successful answer, not a failure", async () => {
    const lines: string[] = [];
    let managerProbes = 0;
    const code = await runResolve({ json: true }, {
      configDir: () => "/h",
      readDiagnostics: () => ({ config: {}, source: "default", error: null } as ConfigDiagnostics),
      findLive: async () => null,
      readRuntime: () => null,
      probeEndpoint: () => "dead",
      cliVersion: () => "1.2.3",
      ...ioOwnership(),
      observeManagers: () => {
        managerProbes++;
        throw new Error("manager version probe must not run without a live runtime");
      },
      stdout: { log: value => lines.push(value) },
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(lines[0]!) as {
      liveness: { status: string }; port: { effective: number };
      takeover: { kind: string; reason: string };
    };
    expect(parsed.liveness.status).toBe("absent-proven");
    expect(parsed.port.effective).toBe(RESOLVE_DEFAULT_PORT);
    expect(parsed.takeover).toMatchObject({ kind: "blocked", reason: "runtime-absent" });
    expect(managerProbes).toBe(0);
  });

  test("accepts async dead probes for every candidate endpoint", async () => {
    const lines: string[] = [];
    const code = await runResolve({ json: true }, {
      configDir: () => "/h",
      readDiagnostics: () => ({ config: {}, source: "default", error: null } as ConfigDiagnostics),
      findLive: async () => null,
      readRuntime: () => ({ port: 10110, hostname: "127.0.0.1" }),
      probeEndpoint: async () => "dead",
      cliVersion: () => "1.2.3",
      ...ioOwnership(),
      stdout: { log: value => lines.push(value) },
    });
    expect(code).toBe(0);
    expect((JSON.parse(lines[0]!) as { liveness: { status: string } }).liveness.status).toBe("absent-proven");
  });

  test("an undecidable probe is unknown, and unknown is never answered as absent", async () => {
    // The launch decision keys on this verdict: a timed-out probe or a listener that
    // withholds /healthz must exit 1 rather than let the caller start a second runtime.
    for (const probeEndpoint of [() => "unknown" as const, () => { throw new Error("spawn unavailable"); }]) {
      const lines: string[] = [];
      const errors: string[] = [];
      const code = await runResolve({ json: true }, {
        configDir: () => "/h",
        readDiagnostics: () => ({ config: {}, source: "default", error: null } as ConfigDiagnostics),
        findLive: async () => null,
        readRuntime: () => null,
        probeEndpoint,
        cliVersion: () => "1.2.3",
        ...ioOwnership(),
        stdout: { log: value => lines.push(value) },
        stderr: { error: value => errors.push(value) },
      });
      expect(code).toBe(1);
      // --json still owes the caller one document on stdout (#8318): a structured refusal.
      expect(lines.map(line => JSON.parse(line))).toEqual([{
        schema: "ocx-resolve/1",
        ok: false,
        reason: "liveness_unknown",
        error: errors[0],
      }]);
      expect(errors.join("\n")).toContain("unknown");
    }
  });

  test("resolve answers unknown wherever start refuses, even with every endpoint dead (#9230)", async () => {
    // A stale record naming a PID this user cannot inspect: both endpoints refuse, yet start
    // refuses on the PID. resolve used to prove only the endpoints and answer absent-proven.
    const lines: string[] = [];
    const errors: string[] = [];
    const code = await runResolve({ json: true }, {
      configDir: () => "/h",
      readDiagnostics: () => ({ config: {}, source: "default", error: null } as ConfigDiagnostics),
      observeLiveness: async onUnknown => { onUnknown("pid-probe-failed"); return { kind: "unknown", live: null }; },
      readRuntime: () => ({ port: 10100, hostname: "127.0.0.1" }),
      probeEndpoint: () => "dead",
      cliVersion: () => "1.2.3",
      ...ioOwnership(),
      stdout: { log: value => lines.push(value) },
      stderr: { error: value => errors.push(value) },
    });
    expect(code).toBe(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ ok: false, reason: "liveness_unknown" });
    expect(errors.join("\n")).toContain("pid-probe-failed");
    // A proven absence still resolves through the same observation.
    const absent: string[] = [];
    expect(await runResolve({ json: true }, {
      configDir: () => "/h",
      readDiagnostics: () => ({ config: {}, source: "default", error: null } as ConfigDiagnostics),
      observeLiveness: async () => ({ kind: "absent", live: null }),
      readRuntime: () => null,
      probeEndpoint: () => "dead",
      cliVersion: () => "1.2.3",
      ...ioOwnership(),
      stdout: { log: value => absent.push(value) },
    })).toBe(0);
    expect((JSON.parse(absent[0]!) as { liveness: { status: string } }).liveness.status).toBe("absent-proven");
  });

  test("absence requires every endpoint dead, not just the configured one", async () => {
    // The runtime record can point at a live port while the configured port refuses;
    // answering from the configured port alone would shadow-start over the record.
    // Every candidate is probed: an unknown runtime endpoint defeats the proof even when the
    // configured endpoint is dead.
    const seen: string[] = [];
    const code = await runResolve({ json: true }, {
      configDir: () => "/h",
      readDiagnostics: () => ({ config: { port: 10100 }, source: "file", error: null } as ConfigDiagnostics),
      findLive: async () => null,
      readRuntime: () => ({ port: 10110, hostname: "127.0.0.1" }),
      probeEndpoint: endpoint => { seen.push(String(endpoint.port)); return endpoint.port === 10110 ? "unknown" : "dead"; },
      cliVersion: () => "1.2.3",
      ...ioOwnership(),
      stdout: { log: () => {} },
      stderr: { error: () => {} },
    });
    expect(code).toBe(1);
    expect(seen).toContain("10110");
  });

  test("proven absent probes both the runtime record and the configured port", async () => {
    const seen: string[] = [];
    const lines: string[] = [];
    const code = await runResolve({ json: true }, {
      configDir: () => "/h",
      readDiagnostics: () => ({ config: { port: 10100 }, source: "file", error: null } as ConfigDiagnostics),
      findLive: async () => null,
      readRuntime: () => ({ port: 10110, hostname: "127.0.0.1" }),
      probeEndpoint: endpoint => { seen.push(String(endpoint.port)); return "dead"; },
      cliVersion: () => "1.2.3",
      ...ioOwnership(),
      stdout: { log: value => lines.push(value) },
    });
    expect(code).toBe(0);
    expect(seen).toEqual(["10110", "10100"]);
    expect((JSON.parse(lines[0]!) as { liveness: { status: string } }).liveness.status).toBe("absent-proven");
  });

  test("a config read failure exits 1 with a structured failure on stdout", async () => {
    const lines: string[] = [];
    const errors: string[] = [];
    const code = await runResolve({ json: true }, {
      configDir: () => "/h",
      readDiagnostics: () => { throw new Error("config.json is not readable"); },
      findLive: async () => null,
      cliVersion: () => "1.2.3",
      ...ioOwnership(),
      stdout: { log: value => lines.push(value) },
      stderr: { error: value => errors.push(value) },
    });
    expect(code).toBe(1);
    expect(lines.map(line => JSON.parse(line))).toEqual([{ schema: "ocx-resolve/1", ok: false, reason: "config_unreadable", error: errors[0] }]);
    expect(errors.join("\n")).toContain("config.json is not readable");
  });

  test("a discovery failure is a structured refusal under --json and silent on stdout otherwise (#8318)", async () => {
    for (const json of [true, false]) {
      const lines: string[] = [];
      const errors: string[] = [];
      const code = await runResolve({ json }, {
        configDir: () => "/h",
        readDiagnostics: () => ({ config: {}, source: "default", error: null } as ConfigDiagnostics),
        findLive: async () => { throw new Error("pid file unreadable"); },
        cliVersion: () => "1.2.3",
        ...ioOwnership(),
        stdout: { log: value => lines.push(value) },
        stderr: { error: value => errors.push(value) },
      });
      expect(code).toBe(1);
      expect(errors).toEqual(["resolve failed: pid file unreadable"]);
      expect(lines.map(line => JSON.parse(line))).toEqual(json
        ? [{ schema: "ocx-resolve/1", ok: false, reason: "discovery_failed", error: errors[0] }]
        : []);
    }
  });


  test("an invalid config is refused, not repaired to defaults", async () => {
    // loadConfig repairs a broken config to factory defaults; a shell contract must not
    // answer 10100 for a config the operator pointed at another port. The diagnostics
    // surface distinguishes that case (source "fallback") so resolve can exit 1.
    const lines: string[] = [];
    const errors: string[] = [];
    let probed = false;
    const code = await runResolve({ json: true }, {
      configDir: () => "/h",
      readDiagnostics: () => ({ config: {}, source: "fallback", error: "invalid_json" } as ConfigDiagnostics),
      findLive: async () => { probed = true; return null; },
      cliVersion: () => "1.2.3",
      ...ioOwnership(),
      stdout: { log: value => lines.push(value) },
      stderr: { error: value => errors.push(value) },
    });
    expect(code).toBe(1);
    expect(lines.map(line => JSON.parse(line))).toEqual([{ schema: "ocx-resolve/1", ok: false, reason: "config_invalid", error: errors[0] }]);
    expect(errors.join("\n")).toContain("refusing to guess");
    // No liveness probe may run against a guessed port.
    expect(probed).toBe(false);
  });

  test("the production default probes with the ownership-safe budget", () => {
    // Source oracle: the verdict feeds the shell's launch decision, so it borrows the
    // start path's START_OWNERSHIP_LIVENESS budget instead of the 750ms single probe, and
    // the start path's own tri-state observation (#9230, #9340).
    const src = readFileSync(repoPath("src", "cli", "resolve.ts"), "utf8");
    expect(src).toContain("observeProxyLiveness(START_OWNERSHIP_LIVENESS, onUnknown)");
    expect(src).toContain("probeEndpointLiveness(endpoint, START_OWNERSHIP_LIVENESS)");
  });

  test("liveness_unknown names the unverified endpoint and suggests manual recovery (#9340)", async () => {
    const lines: string[] = [];
    const errors: string[] = [];
    const code = await runResolve({ json: true }, {
      configDir: () => "/h",
      readDiagnostics: () => ({ config: { port: 10100 }, source: "file", error: null } as ConfigDiagnostics),
      findLive: async () => null,
      readRuntime: () => null,
      probeEndpoint: () => "unknown",
      cliVersion: () => "1.2.3",
      ...ioOwnership(),
      stdout: { log: value => lines.push(value) },
      stderr: { error: value => errors.push(value) },
    });
    expect(code).toBe(1);
    expect(errors[0]).toContain("127.0.0.1:10100");
    expect(errors[0]).toContain("ocx start");
  });

  test("liveness_unknown from observeLiveness names endpoints and manual recovery without mocking findLive (#9340)", async () => {
    const lines: string[] = [];
    const errors: string[] = [];
    const code = await runResolve({ json: true }, {
      configDir: () => "/h",
      readDiagnostics: () => ({ config: { port: 10100 }, source: "file", error: null } as ConfigDiagnostics),
      observeLiveness: async () => ({ kind: "unknown", live: null }),
      readRuntime: () => ({ port: 10100, hostname: "::1" }),
      probeEndpoint: () => "dead",
      cliVersion: () => "1.2.3",
      ...ioOwnership(),
      stdout: { log: value => lines.push(value) },
      stderr: { error: value => errors.push(value) },
    });
    expect(code).toBe(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ ok: false, reason: "liveness_unknown" });
    expect(errors[0]).toContain("[::1]:10100");
    expect(errors[0]).toContain("127.0.0.1:10100");
    expect(errors[0]).toContain("endpoint-unverified");
    expect(errors[0]).toContain("ocx start");
  });

  test("liveness_unknown with no runtime record simulates IPv4 refusal + implicit IPv6 EACCES failed bind proof while leaving non-loopback targets unchanged (#9340)", async () => {
    const ipv4RefusedIpv6Denied = (async (input: RequestInfo | URL) => {
      if (new URL(String(input)).hostname === "[::1]") {
        throw Object.assign(new Error("connect EACCES ::1:10100"), { code: "EACCES", syscall: "connect" });
      }
      throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:10100"), { code: "ECONNREFUSED", syscall: "connect" });
    }) as typeof fetch;

    const failedBinds: string[] = [];
    const defaultLines: string[] = [];
    const defaultErrors: string[] = [];
    const windowsBaseIo = {
      ...START_OWNERSHIP_LIVENESS,
      timeoutMs: 10,
      platform: "win32" as NodeJS.Platform,
      readPidFn: () => null,
      readRuntimeFn: () => null,
      configFn: () => ({}),
      loopbackAvailabilityFn: () => "available" as const,
      sleepFn: async () => {},
      fetchFn: ipv4RefusedIpv6Denied,
    };
    const defaultCode = await runResolve({ json: true }, {
      configDir: () => "/h",
      readDiagnostics: () => ({ config: {}, source: "default", error: null } as ConfigDiagnostics),
      observeLiveness: onUnknown => observeProxyLiveness({
        ...windowsBaseIo,
        bindProofFn: async address => { failedBinds.push(address); return false; },
      }, onUnknown),
      readRuntime: () => null,
      probeEndpoint: endpoint => probeEndpointLiveness(endpoint, {
        ...windowsBaseIo,
        bindProofFn: async () => false,
      }),
      cliVersion: () => "1.2.3",
      ...ioOwnership(),
      stdout: { log: value => defaultLines.push(value) },
      stderr: { error: value => defaultErrors.push(value) },
    });
    expect(defaultCode).toBe(1);
    expect(failedBinds).toContain("::1");
    expect(JSON.parse(defaultLines[0]!)).toMatchObject({ ok: false, reason: "liveness_unknown" });
    expect(defaultErrors[0]).toContain("127.0.0.1:10100, [::1]:10100");
    expect(defaultErrors[0]).toContain("endpoint-unverified");
    expect(defaultErrors[0]).toContain("ocx start");

    // When the Windows literal + wildcard bind proof succeeds on ::1 and ::, the same
    // no-runtime-record flow proves absence instead of refusing.
    const provenBinds: string[] = [];
    const provenLines: string[] = [];
    const provenCode = await runResolve({ json: true }, {
      configDir: () => "/h",
      readDiagnostics: () => ({ config: {}, source: "default", error: null } as ConfigDiagnostics),
      observeLiveness: onUnknown => observeProxyLiveness({
        ...windowsBaseIo,
        bindProofFn: async address => { provenBinds.push(address); return true; },
      }, onUnknown),
      readRuntime: () => null,
      probeEndpoint: endpoint => probeEndpointLiveness(endpoint, {
        ...windowsBaseIo,
        bindProofFn: async address => { provenBinds.push(address); return true; },
      }),
      cliVersion: () => "1.2.3",
      ...ioOwnership(),
      stdout: { log: value => provenLines.push(value) },
    });
    expect(provenCode).toBe(0);
    expect(provenBinds).toEqual(["::1", "::", "::1", "::"]);
    expect((JSON.parse(provenLines[0]!) as { liveness: { status: string } }).liveness.status).toBe("absent-proven");

    const nonLoopbackErrors: string[] = [];
    const nonLoopbackCode = await runResolve({ json: true }, {
      configDir: () => "/h",
      readDiagnostics: () => ({ config: { port: 10100, hostname: "192.168.1.5" }, source: "file", error: null } as ConfigDiagnostics),
      observeLiveness: async () => ({ kind: "unknown", live: null }),
      readRuntime: () => null,
      probeEndpoint: () => "dead",
      cliVersion: () => "1.2.3",
      ...ioOwnership(),
      stdout: { log: () => {} },
      stderr: { error: value => nonLoopbackErrors.push(value) },
    });
    expect(nonLoopbackCode).toBe(1);
    expect(nonLoopbackErrors[0]).toContain("192.168.1.5:10100");
    expect(nonLoopbackErrors[0]).not.toContain("[::1]:10100");
    expect(nonLoopbackErrors[0]).not.toContain("127.0.0.1:10100");
  });

  test("the default output is two human lines, never JSON", async () => {
    const lines: string[] = [];
    const code = await runResolve({ json: false }, {
      configDir: () => "/home/fixture/.opencodex",
      readDiagnostics: () => ({ config: { port: 12345 }, source: "file", error: null } as ConfigDiagnostics),
      findLive: async () => fakeLive(),
      cliVersion: () => "1.2.3",
      ...ioOwnership(),
      stdout: { log: value => lines.push(value) },
    });
    expect(code).toBe(0);
    // The fifth line is the version-skew warning the same document carries on the wire;
    // a CLI older than the live proxy says so in the operator output too.
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe("Config home: /home/fixture/.opencodex");
    expect(lines[1]).toContain("Proxy live on port 10110 (PID 4242, 9.9.9)");
    expect(lines[2]).toBe("Owner: none recorded");
    expect(lines[3]).toBe("Takeover: blocked (managing-cli-unobserved: no managing OpenCodex CLI installation was observed)");
    expect(lines[4]).toContain("Version skew: CLI 1.2.3 does not match the running proxy 9.9.9");
    expect(lines.every(line => { try { JSON.parse(line); return false; } catch { return true; } })).toBe(true);
  });

  test("human output for a proven-absent verdict names the effective port", async () => {
    const lines: string[] = [];
    const code = await runResolve({ json: false }, {
      configDir: () => "/h",
      readDiagnostics: () => ({ config: {}, source: "default", error: null } as ConfigDiagnostics),
      findLive: async () => null,
      readRuntime: () => null,
      probeEndpoint: () => "dead",
      cliVersion: () => "1.2.3",
      ...ioOwnership(),
      stdout: { log: value => lines.push(value) },
    });
    expect(code).toBe(0);
    expect(lines[1]).toBe(`No live proxy (absence proven); effective port ${RESOLVE_DEFAULT_PORT} (configured).`);
  });
});

describe("resolve ownership and takeover fields", () => {
  async function resolveWith(io: Parameters<typeof runResolve>[1]) {
    const lines: string[] = [];
    const code = await runResolve({ json: true }, {
      configDir: () => "/h",
      readDiagnostics: () => ({ config: {}, source: "default", error: null } as ConfigDiagnostics),
      findLive: async () => fakeLive(),
      cliVersion: () => "1.2.3",
      stdout: { log: value => lines.push(value) },
      stderr: { error: () => {} },
      ...io,
    });
    return { code, json: JSON.parse(lines[0]!) as { ownership: unknown; takeover: { kind: string; reason?: string } } };
  }

  test("no recorded claim lands as kind none and never blocks the verdict", async () => {
    const { code, json } = await resolveWith(ioOwnership());
    expect(code).toBe(0);
    expect(json.ownership).toEqual(OWNERSHIP_NONE);
    expect(json.takeover.kind).toBe("blocked");
    expect(json.takeover.reason).toBe("managing-cli-unobserved");
  });

  test("a recorded claim is carried through with its revision", async () => {
    const { code, json } = await resolveWith({
      ...ioOwnership(OWNERSHIP_OWNED),
      resolveState: () => ({ kind: "state", state: { ownershipProtocolVersion: 1 } as never, revision: 7, needsRepair: false }),
      observeManagers: () => ({
        "service-registration": { status: "observed", version: "2.61.0", identity: "registered" },
        path: { status: "observed", version: "2.61.0", identity: "path" },
      }),
    });
    expect(code).toBe(0);
    expect(json.ownership).toEqual(OWNERSHIP_OWNED);
    expect(json.takeover).toMatchObject({ kind: "supported", protocolVersion: 1 });
  });

  test("an unreadable claim is unknown on the wire and blocks takeover without failing resolve", async () => {
    const { code, json } = await resolveWith(ioOwnership(OWNERSHIP_UNKNOWN));
    expect(code).toBe(0);
    expect(json.ownership).toEqual(OWNERSHIP_UNKNOWN);
    expect(json.takeover).toMatchObject({
      kind: "blocked",
      reason: "ownership-unknown",
      detail: "a service state path could not be read",
    });
  });

  test("a below-floor managing CLI blocks takeover with the real version", async () => {
    const { code, json } = await resolveWith({
      ...ioOwnership(),
      observeManagers: () => ({
        "service-registration": { status: "absent" },
        path: { status: "observed", version: "2.59.0", identity: "path" },
      }),
    });
    expect(code).toBe(0);
    expect(json.takeover).toMatchObject({ kind: "blocked", reason: "managing-cli-unsupported" });
  });

  test("both managers at or above the floor answer supported with a token", async () => {
    const { json } = await resolveWith({
      ...ioOwnership(),
      // An observed registration must be backed by an ownership-aware install state.
      resolveState: () => ({ kind: "state", state: { ownershipProtocolVersion: 1 } as never, revision: 0, needsRepair: false }),
      observeManagers: () => ({
        "service-registration": { status: "observed", version: "2.62.0", identity: "registered" },
        path: { status: "observed", version: "2.61.0", identity: "path" },
      }),
    });
    expect(json.takeover).toMatchObject({ kind: "supported", protocolVersion: 1, minimumCliVersion: "2.61.0" });
    expect(typeof (json.takeover as { token?: unknown }).token).toBe("string");
  });

  test("a throwing observation is managing-cli-unknown, not an exception", async () => {
    const { code, json } = await resolveWith({
      ...ioOwnership(),
      observeManagers: () => { throw new Error("probe blew up"); },
    });
    expect(code).toBe(0);
    expect(json.takeover).toMatchObject({ kind: "blocked", reason: "managing-cli-unknown", detail: "probe blew up" });
  });
});


const DESKTOP_SUPERVISION = { kind: "desktop" as const, supervisorPid: 3131, runtimePid: 4242,
  app: "/fixture/opencodex-desktop", proxy: "/fixture/ocx" };

test("resolve projects only public supervision fields and only for live runtimes", () => {
  const json = buildResolveJson({}, fakeLive(), "/h", "1.2.3", OWNERSHIP_NONE, TAKEOVER_BLOCKED, DESKTOP_SUPERVISION);
  expect(json.supervisor).toEqual({ kind: "desktop", supervisorPid: 3131, runtimePid: 4242, app: DESKTOP_SUPERVISION.app });
  expect(buildResolveJson({}, null, "/h", "1.2.3", OWNERSHIP_NONE, TAKEOVER_BLOCKED, DESKTOP_SUPERVISION).supervisor).toBeUndefined();
});

test("resolve binds the probe to live PID and retains exit zero on failure or mismatch", async () => {
  for (const evidence of [DESKTOP_SUPERVISION, { kind: "unknown" as const, reason: "pid-mismatch", desktopSeen: true }, null]) {
    const lines: string[] = [];
    const code = await runResolve({ json: true }, {
      ...ioOwnership(), configDir: () => "/h", cliVersion: () => "1.2.3",
      readDiagnostics: () => ({ config: {}, source: "default", error: null } as ConfigDiagnostics),
      findLive: async () => fakeLive(), stdout: { log: value => lines.push(value) },
      inspectSupervision: input => {
        expect(input?.targetPid).toBe(4242);
        if (!evidence) throw new Error("probe failed");
        return evidence;
      },
    });
    expect(code).toBe(0);
    expect(JSON.parse(lines[0]!).supervisor).toEqual(evidence?.kind === "desktop"
      ? { kind: "desktop", supervisorPid: 3131, runtimePid: 4242, app: DESKTOP_SUPERVISION.app }
      : { kind: "unknown" });
    expect(lines[0]).not.toContain("desktopSeen");
    expect(lines[0]).not.toContain("probe failed");
  }
});

test("resolve human output names the supervisor and absence never probes it", async () => {
  for (const live of [fakeLive(), null]) {
    const lines: string[] = [];
    let probes = 0;
    expect(await runResolve({ json: false }, {
      ...ioOwnership(), configDir: () => "/h", cliVersion: () => "1.2.3",
      readDiagnostics: () => ({ config: {}, source: "default", error: null } as ConfigDiagnostics),
      findLive: async () => live, readRuntime: () => null, probeEndpoint: () => "dead",
      stdout: { log: value => lines.push(value) }, inspectSupervision: () => { probes++; return DESKTOP_SUPERVISION; },
    })).toBe(0);
    expect(probes).toBe(live ? 1 : 0);
    if (live) expect(lines[1]).toContain("supervisor: desktop (pid 3131)");
    else expect(lines.join(" ")).not.toContain("supervisor:");
  }
});

test("a Desktop bundle's resolve names the command for a skewed runtime and nothing else does (#8938)", async () => {
  const bundle = { ocx: "C:\\OpenCodex\\ocx.exe", desktop: "C:\\OpenCodex\\opencodex-desktop.exe", platform: "win32" as const };
  const npmState = {
    kind: "state", revision: 2, needsRepair: false,
    state: { version: 2, codexHome: "C:\\c", opencodexHome: "C:\\o", backend: "scheduler", bunPath: "C:\\npm\\bun.exe", cliPath: "C:\\npm\\src\\cli\\index.ts" },
  } as const;
  async function skewWith(io: Parameters<typeof runResolve>[1]) {
    const lines: string[] = [];
    const code = await runResolve({ json: true }, {
      ...ioOwnership(), configDir: () => "/h", cliVersion: () => "2.100.5",
      readDiagnostics: () => ({ config: {}, source: "default", error: null } as ConfigDiagnostics),
      findLive: async () => fakeLive({ version: "2.100.3" }), stdout: { log: value => lines.push(value) },
      resolveState: () => npmState,
      ...io,
    });
    expect(code).toBe(0);
    return JSON.parse(lines[0]!).versionSkew as { relation: string; warning: string; remedy?: string };
  }
  const desktop = await skewWith({ desktopBundle: () => bundle });
  expect(desktop.relation).toBe("cli-newer");
  // A Windows scheduler service on the npm runtime moves onto the bundled runtime.
  expect(desktop.remedy).toBe('& "C:\\OpenCodex\\ocx.exe" service install');
  expect(desktop.warning).toContain(desktop.remedy!);
  const terminal = await skewWith({ desktopBundle: () => null });
  expect(terminal.relation).toBe("cli-newer");
  expect(terminal.remedy).toBeUndefined();
  // An unreadable install state is unknown: today's warning, no remedy, so the shell still attaches.
  const unreadable = await skewWith({ desktopBundle: () => bundle, resolveState: () => { throw new Error("EACCES"); } });
  expect(unreadable.remedy).toBeUndefined();
  expect(unreadable.warning).toContain("does not match the running proxy");
});


test("resolve projects the registered service and whether it runs this CLI's executable (#8938)", async () => {
  const exe = "C:\\OpenCodex\\ocx.exe";
  async function serviceWith(resolveState: () => unknown, live = true) {
    const lines: string[] = [];
    await runResolve({ json: true }, {
      ...ioOwnership(), configDir: () => "/h", cliVersion: () => "2.100.5",
      readDiagnostics: () => ({ config: {}, source: "default", error: null } as ConfigDiagnostics),
      findLive: async () => (live ? fakeLive({ version: "2.100.5" }) : null), stdout: { log: value => lines.push(value) },
      resolveState: resolveState as never, execPath: () => exe,
    });
    return JSON.parse(lines[0]!).service;
  }
  const record = (bunPath: string, cliPath: string | null, backend?: string) => ({
    kind: "state", revision: 1, needsRepair: false,
    state: { version: 2, codexHome: "C:\\c", opencodexHome: "C:\\o", bunPath, cliPath, ...(backend ? { backend } : {}) },
  });
  const win = process.platform === "win32";
  expect(await serviceWith(() => record("c:\\opencodex\\OCX.EXE", null))).toEqual(
    win ? { state: "registered", backend: "scheduler", runtime: "this-cli" } : { state: "registered", runtime: "other" });
  expect(await serviceWith(() => record("C:\\npm\\bun.exe", "C:\\npm\\src\\cli\\index.ts", "native"))).toMatchObject({ state: "registered", runtime: "other" });
  expect(await serviceWith(() => ({ kind: "none", revision: 0, needsRepair: false }))).toEqual({ state: "none" });
  expect(await serviceWith(() => { throw new Error("EACCES"); })).toEqual({ state: "unknown" });
});


const RESTART_BUNDLE = {
  ocx: "/Applications/OpenCodex.app/Contents/MacOS/ocx",
  desktop: "/Applications/OpenCodex.app/Contents/MacOS/opencodex-desktop",
  platform: "darwin" as const,
};
const RESTART_STATE = {
  version: 2, codexHome: "/c", opencodexHome: "/h", bunPath: RESTART_BUNDLE.ocx, cliPath: null,
} as const;
const RESTART_REGISTERED = { kind: "state", revision: 2, needsRepair: false, state: RESTART_STATE } as const;
type ResolveTestIo = NonNullable<Parameters<typeof runResolve>[1]>;

/** Run resolve against this bundle's registered LaunchAgent; report the flag, probe count and expected job command. */
async function resolveBundledRestart(overrides: ResolveTestIo) {
  const lines: string[] = [];
  const commands: string[] = [];
  const inspectManager: NonNullable<ResolveTestIo["inspectManager"]> = (pid, port, deps) => {
    expect([pid, port, deps?.platform]).toEqual([4242, 10110, "darwin"]);
    commands.push(deps!.expectedCommand!(port));
    return overrides.inspectManager?.(pid, port, deps)
      ?? { kind: "bound", backend: "launchd", managerPid: 4242, pid: 4242, childNeedsSeparateStop: false };
  };
  expect(await runResolve({ json: true }, {
    ...ioOwnership(), configDir: () => "/h", cliVersion: () => "2.100.21",
    readDiagnostics: () => ({ config: {}, source: "default", error: null } as ConfigDiagnostics),
    findLive: async () => fakeLive({ version: "2.100.17" }),
    inspectSupervision: () => ({ kind: "none" }),
    resolveOwnership: () => OWNERSHIP_NONE,
    resolveState: () => RESTART_REGISTERED,
    desktopBundle: () => RESTART_BUNDLE,
    execPath: () => RESTART_BUNDLE.ocx,
    ...overrides,
    inspectManager,
    stdout: { log: line => lines.push(line) },
  })).toBe(0);
  return { flag: JSON.parse(lines[0]!).restartBundledService as true | undefined, commands };
}

/** The job must run this bundle's executable on the live port with the registration's homes. */
function expectBundledJobCommand(command: string | undefined): void {
  expect(command?.startsWith(pinnedServiceHomeShellAssignments("/c", "/h"))).toBe(true);
  expect(command).toContain(RESTART_BUNDLE.ocx);
  expect(command).toContain("--port 10110");
}

test("resolve authorizes automatic restart only for an older proxy bound to this macOS bundle's service", async () => {
  const authorized = await resolveBundledRestart({});
  expect(authorized.flag).toBe(true);
  expect(authorized.commands).toHaveLength(1);
  expectBundledJobCommand(authorized.commands[0]);

  const unbound = await resolveBundledRestart({ inspectManager: () => ({ kind: "unknown", reason: "job does not own proxy PID" }) });
  expect([unbound.flag, unbound.commands.length]).toEqual([undefined, 1]);

  for (const overrides of [
    { findLive: async () => fakeLive({ version: "2.100.22" }) },
    { findLive: async () => fakeLive({ version: "2.100.21" }) },
    { findLive: async () => fakeLive({ version: "2.100.17", source: "config" }) },
    { findLive: async () => fakeLive({ version: "2.100.17", role: "client" }) },
    { resolveOwnership: () => OWNERSHIP_OWNED },
    { resolveState: () => ({ ...RESTART_REGISTERED, state: { ...RESTART_STATE, opencodexHome: "/other" } }) },
    { resolveState: () => ({ ...RESTART_REGISTERED, state: { ...RESTART_STATE, bunPath: "/usr/local/bin/ocx" } }) },
    { resolveState: () => ({ ...RESTART_REGISTERED, state: { ...RESTART_STATE, launcherPath: "/opt/opencodex/bin/ocx-launcher" } }) },
    { desktopBundle: () => ({ ...RESTART_BUNDLE, platform: "linux" as const }) },
  ] satisfies ResolveTestIo[]) {
    expect(await resolveBundledRestart(overrides)).toEqual({ flag: undefined, commands: [] });
  }
});

