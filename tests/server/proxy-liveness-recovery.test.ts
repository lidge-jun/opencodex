import { expect, test } from "bun:test";
import { findLiveProxy, observeProxyLiveness, probeEndpointLiveness, START_OWNERSHIP_LIVENESS, type LivenessIo } from "../../src/server/proxy-liveness";
import { localConnectTimeoutFetch } from "../helpers/local-connect-timeout";
import { decideStartWithLiveOwner } from "../../src/cli/dispatch";
import { createServer, type Server } from "node:net";
import { decodeWslconfig, resetWslNetworkingModeForTests, wslconfigIgnoredPortsState, wslIgnoredPortsState, wslNetworkingMode } from "../../src/lib/wsl-runtime";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const refused = () => Object.assign(new Error("connect refused"), { code: "ECONNREFUSED" });
const timeout = () => Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
const io: LivenessIo = {
  readPidFn: () => null, readRuntimeFn: () => null, verifyPidFn: pid => pid,
  configFn: () => ({ port: 10100, hostname: "127.0.0.1" }), sleepFn: async () => {}, attempts: 3,
  readCommandLineFn: () => "ocx start",
  loopbackAvailabilityFn: () => "available",
};

for (const [name, fetchFn, kind, attempts] of [
  ["refusal", async () => { throw refused(); }, "absent", 3],
  ["nested refusal", async () => { throw new Error("fetch failed", { cause: refused() }); }, "absent", 3],
  ["unanimous refusal", async () => { throw new AggregateError([refused(), refused()]); }, "absent", 3],
  ["timeout", async () => { throw timeout(); }, "unknown", 3],
  ["reset", async () => { throw Object.assign(new Error("reset"), { code: "ECONNRESET" }); }, "unknown", 3],
  ["mixed refusal and timeout", async () => { throw new AggregateError([refused(), timeout()]); }, "unknown", 3],
  ["foreign identity", async () => Response.json({ service: "foreign" }), "absent", 1],
  ["unreadable body", async () => new Response("not JSON"), "unknown", 1],
  ["HTTP 503", async () => Response.json({ service: "opencodex" }, { status: 503 }), "unknown", 1],
  ["foreign non-200", async () => Response.json({ service: "foreign" }, { status: 201 }), "unknown", 1],
] as const) {
  test(`recovery classifies ${name} without changing the retry budget`, async () => {
    let calls = 0;
    const fetchProbe = (async () => { calls++; return fetchFn(); }) as unknown as typeof fetch;
    expect(await observeProxyLiveness({ ...io, fetchFn: fetchProbe })).toEqual({ kind, live: null });
    expect(calls).toBe(attempts * 2); // Existing budget independently bounds each loopback family.
    // Legacy callers still collapse every negative into null.
    expect(await findLiveProxy({ ...io, fetchFn: fetchProbe })).toBeNull();
  });
}

test("an alive recorded PID forbids recovery even after definitive endpoint negatives", async () => {
  for (const fetchFn of [async () => { throw refused(); }, async () => Response.json({ service: "foreign" })]) {
    expect(await observeProxyLiveness({ ...io, readPidFn: () => 4242, fetchFn: fetchFn as typeof fetch }))
      .toEqual({ kind: "unknown", live: null });
  }
});

test("a runtime timeout cannot be erased by a configured-port refusal", async () => {
  const fetchFn = (async (url: string) => {
    if (url.includes(":20200/")) throw timeout();
    throw refused();
  }) as typeof fetch;
  expect(await observeProxyLiveness({ ...io, readRuntimeFn: () => ({ pid: 4242, port: 20200 }), fetchFn }))
    .toEqual({ kind: "unknown", live: null });
});

test("an opencodex PID mismatch leaves runtime ownership unknown", async () => {
  const fetchFn = (async (url: string) => {
    if (url.includes(":20200/")) return Response.json({ service: "opencodex", pid: 4343 });
    throw refused();
  }) as typeof fetch;
  expect(await observeProxyLiveness({ ...io, readRuntimeFn: () => ({ pid: 4242, port: 20200 }), fetchFn }))
    .toEqual({ kind: "unknown", live: null });
});

test("a live owner wins over an earlier runtime timeout", async () => {
  const fetchFn = (async (url: string) => {
    if (url.includes(":20200/")) throw timeout();
    return Response.json({ service: "opencodex", pid: 4343, role: "client" });
  }) as typeof fetch;
  const probeIo = { ...io, readRuntimeFn: () => ({ pid: 4242, port: 20200 }), fetchFn };
  const observation = await observeProxyLiveness(probeIo);
  expect(observation.kind).toBe("live");
  expect(observation.live).toMatchObject((await findLiveProxy(probeIo))!);
  expect(observation.live?.probeHostname).toBe("127.0.0.1");
  expect(observation.live?.role).toBe("client");
});

test("deadline exhaustion is unknown without spending another attempt", async () => {
  let calls = 0;
  expect(await observeProxyLiveness({ ...io, deadlineAt: 10, nowFn: () => 10,
    fetchFn: (async () => { calls++; throw refused(); }) as typeof fetch,
  })).toEqual({ kind: "unknown", live: null });
  expect(calls).toBe(0);
});

test("a timeout followed by refusals remains unknown within the existing attempt budget", async () => {
  let calls = 0;
  expect(await observeProxyLiveness({ ...io,
    fetchFn: (async () => { throw ++calls === 1 ? timeout() : refused(); }) as typeof fetch,
  })).toEqual({ kind: "unknown", live: null });
  expect(calls).toBe(6); // Three existing attempts in each family, with uncertainty retained.
});

test("port zero cannot name an owner, but an ambiguous runtime still blocks recovery", async () => {
  const fetchFn = (async () => { throw timeout(); }) as typeof fetch;
  const dynamicIo = { ...io, configFn: () => ({ port: 0 }), fetchFn };
  expect(await observeProxyLiveness(dynamicIo)).toEqual({ kind: "absent", live: null });
  expect(await observeProxyLiveness({ ...dynamicIo, readRuntimeFn: () => ({ pid: 4242, port: 20200 }) }))
    .toEqual({ kind: "unknown", live: null });
});

function windowsStartup(hostname: string, overrides: LivenessIo = {}): LivenessIo {
  return {
    ...io, ...START_OWNERSHIP_LIVENESS, platform: "win32", timeoutMs: 100,
    configFn: () => ({ port: 10100, hostname }),
    fetchFn: localConnectTimeoutFetch(host => host === hostname ? "timeout" : "refused"),
    ...overrides,
  };
}

test.each([["127.0.0.1", "0.0.0.0"], ["::1", "::"]])(
  "Windows startup can prove a timed-out %s endpoint absent",
  async (host, wildcard) => {
    const binds: Array<[string, number]> = [];
    const opts = windowsStartup(host, {
      bindProofFn: async (address, port) => { binds.push([address, port]); return true; },
    });
    expect(await observeProxyLiveness(opts)).toEqual({ kind: "absent", live: null, loopbackBindProven: true });
    expect(binds).toEqual([[host, 10100], [wildcard, 10100]]);
    expect(await observeProxyLiveness({ ...opts, platform: "darwin" })).toEqual({ kind: "unknown", live: null });
    expect(binds).toHaveLength(2);
  },
);

test.each(["127.0.0.1", "0.0.0.0", "error"])("Windows startup refuses when the bind at %s is unprovable", async blocked => {
  const binds: string[] = [];
  const opts = windowsStartup("127.0.0.1", { bindProofFn: async address => {
    binds.push(address);
    if (blocked === "error") throw new Error("unavailable");
    return address !== blocked;
  } });
  expect(await observeProxyLiveness(opts)).toEqual({ kind: "unknown", live: null });
  expect(binds).toEqual(blocked === "0.0.0.0" ? ["127.0.0.1", "0.0.0.0"] : ["127.0.0.1"]);
});

test.each(["deadline", "cancel"])("Windows startup discards a bind proof after %s", async stop => {
  const controller = new AbortController();
  let clock = 10;
  const binds: Array<[string, number]> = [];
  const opts = windowsStartup("127.0.0.1", {
    deadlineAt: 60, nowFn: () => clock, signal: controller.signal,
    bindProofFn: async (address, _port, budget) => {
      binds.push([address, budget]);
      if (stop === "cancel") controller.abort();
      else clock = 60;
      return true;
    },
  });
  expect(await observeProxyLiveness(opts)).toEqual({ kind: "unknown", live: null });
  expect(binds).toEqual([["127.0.0.1", 50]]);
});

test("a Windows connect timeout does not supersede live PID or runtime evidence", async () => {
  let binds = 0;
  const opts = windowsStartup("127.0.0.1", { bindProofFn: async () => { binds++; return true; } });
  expect(await observeProxyLiveness({ ...opts, readPidFn: () => process.pid })).toEqual({ kind: "unknown", live: null });
  expect(await observeProxyLiveness({ ...opts, readRuntimeFn: () => ({ pid: process.pid, port: 10100 }) }))
    .toEqual({ kind: "unknown", live: null });
  expect(binds).toBeGreaterThanOrEqual(4);
});

test("the final startup probe sees a listener that takes the port after the bind proof", async () => {
  const released = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
  const port = released.port;
  await released.stop(true);
  const opts = windowsStartup("127.0.0.1", { configFn: () => ({ port }) });
  expect(await observeProxyLiveness(opts)).toEqual({ kind: "absent", live: null, loopbackBindProven: true });

  // This is a real bind on the endpoint that the temporary proof has just released.
  const owner = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => Response.json({ service: "opencodex", pid: process.pid }) });
  try {
    const live = await findLiveProxy({ ...opts, fetchFn: undefined, timeoutMs: 1_500 });
    if (!live) throw new Error("the final probe missed the late listener");
    expect(live).toMatchObject({ pid: process.pid, port });
    expect(decideStartWithLiveOwner({ livePid: live.pid, livePort: live.port, requestedPort: undefined, ocxService: undefined })).toBe("refuse");
  } finally { await owner.stop(true); }
});

test("a response timeout or a mixed reset and connect timeout provides no bind evidence", async () => {
  let ipv4Calls = 0;
  const connected = localConnectTimeoutFetch(host => host === "127.0.0.1" ? "connected" : "refused");
  const connecting = localConnectTimeoutFetch(host => host === "127.0.0.1" ? "timeout" : "refused");
  let bindAttempts = 0;
  const bindProofFn = async () => { bindAttempts++; return true; };
  expect((await observeProxyLiveness(windowsStartup("127.0.0.1", { fetchFn: connected, bindProofFn }))).kind).toBe("unknown");
  const mixed = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(input)).hostname === "127.0.0.1" && ++ipv4Calls === 1) throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
    return connecting(input, init);
  }) as typeof fetch;
  expect((await observeProxyLiveness(windowsStartup("127.0.0.1", { fetchFn: mixed, bindProofFn }))).kind).toBe("unknown");
  expect(ipv4Calls).toBe(3);
  expect(bindAttempts).toBe(0);
});

const deniedConnect = (code = "EACCES", syscall: string | null = "connect") => (async (input: RequestInfo | URL) => {
  if (new URL(String(input)).hostname === "[::1]") throw Object.assign(new Error(`connect ${code} ::1:10100`), { code, syscall });
  throw refused();
}) as typeof fetch;

test("Windows startup can prove a ::1 endpoint absent when the connect is denied with EACCES", async () => {
  const binds: string[] = [];
  const opts = windowsStartup("::1", { fetchFn: deniedConnect(), bindProofFn: async address => { binds.push(address); return true; } });
  expect(await observeProxyLiveness(opts)).toEqual({ kind: "absent", live: null, loopbackBindProven: true });
  expect(binds).toEqual(["::1", "::"]);
  expect(await observeProxyLiveness({ ...opts, platform: "darwin" })).toEqual({ kind: "unknown", live: null });
  expect(await observeProxyLiveness({ ...opts, bindProofFn: async () => false })).toEqual({ kind: "unknown", live: null });
});

test.each([["EACCES", null], ["EACCES", "bind"], ["EPERM", "connect"]] as const)(
  "a %s failure outside connect (syscall %s) provides no bind evidence",
  async (code, syscall) => {
    let binds = 0;
    const opts = windowsStartup("::1", { fetchFn: deniedConnect(code, syscall), bindProofFn: async () => { binds++; return true; } });
    expect(await observeProxyLiveness(opts)).toEqual({ kind: "unknown", live: null });
    expect(binds).toBe(0);
  },
);

test("probeEndpointLiveness honors Windows loopback bind proof for connect timeout and EACCES (#9340)", async () => {
  const binds: string[] = [];
  const timeoutAndDenied = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(input)).hostname === "[::1]") {
      throw Object.assign(new Error("connect EACCES ::1:10100"), { code: "EACCES", syscall: "connect" });
    }
    return localConnectTimeoutFetch(() => "timeout")(input, init);
  }) as typeof fetch;
  const io = {
    ...START_OWNERSHIP_LIVENESS,
    timeoutMs: 10,
    platform: "win32" as NodeJS.Platform,
    fetchFn: timeoutAndDenied,
    bindProofFn: async (address: string) => { binds.push(address); return true; },
  };
  expect(await probeEndpointLiveness({ port: 10100 }, io)).toBe("dead");
  expect(binds).toEqual(["127.0.0.1", "0.0.0.0", "::1", "::"]);
  // Without windowsLoopbackBindProof or on non-Windows, loopback stays unknown.
  expect(await probeEndpointLiveness({ port: 10100 }, { ...io, windowsLoopbackBindProof: false })).toBe("unknown");
  expect(await probeEndpointLiveness({ port: 10100 }, { ...io, platform: "darwin" })).toBe("unknown");
  // When any exclusive bind fails, duplicate-runtime safeguard keeps verdict unknown.
  expect(await probeEndpointLiveness({ port: 10100 }, { ...io, bindProofFn: async address => address !== "0.0.0.0" })).toBe("unknown");
});

// WSL2 reports "linux". With mirrored networking a connect to a vacant IPv4 loopback port can time out,
// and Linux shares its port space with Windows, so the Windows bind proof applies (#9416).
function wslStartup(hostname: string, mode: string | undefined, overrides: LivenessIo = {}): LivenessIo {
  return windowsStartup(hostname, {
    platform: "linux", wslRuntimeFn: () => true, wslNetworkingModeFn: async () => mode, wslIgnoredPortsFn: async () => "clear",
    ...overrides,
  });
}

test.each([["127.0.0.1", "0.0.0.0"], ["::1", "::"]])(
  "mirrored WSL startup can prove a timed-out %s endpoint absent with literal and wildcard binds (#9416)",
  async (host, wildcard) => {
    const binds: Array<[string, number]> = [];
    const opts = wslStartup(host, "mirrored", {
      bindProofFn: async (address, port) => { binds.push([address, port]); return true; },
    });
    expect(await observeProxyLiveness(opts)).toEqual({ kind: "absent", live: null, loopbackBindProven: true });
    expect(binds).toEqual([[host, 10100], [wildcard, 10100]]);
  },
);

test.each(["127.0.0.1", "::1"])("mirrored WSL keeps the DNS port unknown after a timeout on %s", async hostname => {
  const binds: string[] = [];
  const opts = wslStartup(hostname, "mirrored", {
    configFn: () => ({ port: 53, hostname }),
    bindProofFn: async address => { binds.push(address); return true; },
  });
  expect(await observeProxyLiveness(opts)).toEqual({ kind: "unknown", live: null });
  expect(binds).toEqual([]);
});

test("mirrored WSL startup accepts the reporter's split: ::1 refused, 127.0.0.1 connect timeout (#9416)", async () => {
  const binds: string[] = [];
  const opts = wslStartup("127.0.0.1", "mirrored", {
    fetchFn: localConnectTimeoutFetch(host => host === "127.0.0.1" ? "timeout" : "refused"),
    bindProofFn: async address => { binds.push(address); return true; },
  });
  expect(await observeProxyLiveness(opts)).toEqual({ kind: "absent", live: null, loopbackBindProven: true });
  expect(binds).toEqual(["127.0.0.1", "0.0.0.0"]);
});

test("mirrored WSL startup treats a connect EACCES like a timeout (#9416)", async () => {
  const binds: string[] = [];
  const opts = wslStartup("::1", "mirrored", { fetchFn: deniedConnect(), bindProofFn: async address => { binds.push(address); return true; } });
  expect(await observeProxyLiveness(opts)).toEqual({ kind: "absent", live: null, loopbackBindProven: true });
  expect(binds).toEqual(["::1", "::"]);
});

test.each([["nat"], ["none"], [undefined]])(
  "WSL with networking mode %s keeps the refusal-only rule and never binds (#9416)",
  async mode => {
    let binds = 0;
    const opts = wslStartup("127.0.0.1", mode, { bindProofFn: async () => { binds++; return true; } });
    expect(await observeProxyLiveness(opts)).toEqual({ kind: "unknown", live: null });
    expect(binds).toBe(0);
  },
);

test("plain Linux never asks for a WSL networking mode and never binds (#9416)", async () => {
  let binds = 0;
  let lookups = 0;
  const opts = wslStartup("127.0.0.1", "mirrored", {
    wslRuntimeFn: () => false,
    wslNetworkingModeFn: async () => { lookups++; return "mirrored"; },
    bindProofFn: async () => { binds++; return true; },
  });
  expect(await observeProxyLiveness(opts)).toEqual({ kind: "unknown", live: null });
  expect(await observeProxyLiveness({ ...opts, platform: "darwin", wslRuntimeFn: () => true })).toEqual({ kind: "unknown", live: null });
  expect({ binds, lookups }).toEqual({ binds: 0, lookups: 0 });
});

test.each(["listed", "unknown"] as const)(
  "mirrored WSL keeps the refusal when .wslconfig ignoredPorts is %s for the port (#9416)",
  async state => {
    let binds = 0;
    const ports: number[] = [];
    const opts = wslStartup("127.0.0.1", "mirrored", {
      wslIgnoredPortsFn: async port => { ports.push(port); return state; },
      bindProofFn: async () => { binds++; return true; },
    });
    expect(await observeProxyLiveness(opts)).toEqual({ kind: "unknown", live: null });
    expect(binds).toBe(0);
    expect(ports).toContain(10100);
  },
);

test("a .wslconfig ignoredPorts entry is matched by port, and an unparsable one is not clear (#9416)", () => {
  expect(wslconfigIgnoredPortsState("[wsl2]\nnetworkingMode=mirrored\n[experimental]\nignoredPorts=3000, 10100\n", 10100)).toBe("listed");
  expect(wslconfigIgnoredPortsState("[experimental]\r\nIgnoredPorts = \"8080,9000\"\r\n", 10100)).toBe("clear");
  expect(wslconfigIgnoredPortsState("[experimental]\n# ignoredPorts=10100\nhostAddressLoopback=true\n", 10100)).toBe("clear");
  expect(wslconfigIgnoredPortsState("[experimental]\nignoredPorts=10000-10200\n", 10100)).toBe("unknown");
  expect(wslconfigIgnoredPortsState("", 10100)).toBe("clear");
});

test("ignoredPorts is read from every readable Windows profile under the drive mount root (#9416)", async () => {
  const files: Record<string, string> = {
    "/win/c/Users/example/.wslconfig": "[experimental]\nignoredPorts=8080\n",
    "/win/c/Users/test/.wslconfig": "[experimental]\nignoredPorts=10100\n",
  };
  const denied = new Set(["/win/c/Users/x/.wslconfig"]);
  const deps = (users: string[] | null, broken = new Set<string>()) => ({
    wslConf: "[automount]\nroot = /win/\n",
    env: {} as NodeJS.ProcessEnv,
    readdir: async (path: string) => {
      expect(path).toBe("/win/c/Users");
      if (!users) throw Object.assign(new Error("not mounted"), { code: "ENOENT" });
      return users;
    },
    readFile: async (path: string) => {
      if (denied.has(path)) throw Object.assign(new Error("denied"), { code: "EACCES" });
      if (broken.has(path)) throw Object.assign(new Error("io"), { code: "EIO" });
      const content = files[path];
      if (content === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return new TextEncoder().encode(content);
    },
  });
  expect(await wslIgnoredPortsState(10100, 1_000, deps(["example", "Public", "x"]))).toBe("clear");
  expect(await wslIgnoredPortsState(10100, 1_000, deps(["example", "test"]))).toBe("listed");
  expect(await wslIgnoredPortsState(10100, 1_000, deps(null))).toBe("unknown");
  expect(await wslIgnoredPortsState(10100, 1_000, deps(["example"], new Set(["/win/c/Users/example/.wslconfig"])))).toBe("unknown");
  // USERPROFILE adds a profile the folder listing did not show.
  const withProfile = { ...deps(["example"]), env: { USERPROFILE: "C:\\Users\\test" } };
  expect(await wslIgnoredPortsState(10100, 1_000, withProfile)).toBe("listed");
  // A permission error on the launching user's own profile is not clear: WSL's service may still read it.
  expect(await wslIgnoredPortsState(10100, 1_000, { ...deps(["example", "x"]), env: { USERPROFILE: "C:\\Users\\x" } })).toBe("unknown");
  // A stalled DrvFS read cannot hold startup past its budget, its handle is closed, and an exhausted budget never reads.
  let closedStalled = 0;
  const stalled = {
    ...deps(["example"]),
    readFile: (_path: string, track: (close: () => void) => void) => {
      track(() => { closedStalled++; });
      return new Promise<Uint8Array>(() => {});
    },
  };
  const started = Date.now();
  expect(await wslIgnoredPortsState(10100, 20, stalled)).toBe("unknown");
  expect(Date.now() - started).toBeLessThan(1_000);
  expect(closedStalled).toBe(1);
  expect(await wslIgnoredPortsState(10100, 0, deps(["example"]))).toBe("unknown");
});

test("a .wslconfig is decoded the way WSL reads it, and anything undecodable is not clear (#9416)", async () => {
  const utf16le = (text: string) => new Uint8Array([0xff, 0xfe, ...new Uint8Array(Buffer.from(text, "utf16le"))]);
  expect(decodeWslconfig(utf16le("[experimental]\r\nignoredPorts=10100\r\n"))).toBe("[experimental]\r\nignoredPorts=10100\r\n");
  expect(decodeWslconfig(new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("a=1")]))).toBe("a=1");
  expect(decodeWslconfig(new Uint8Array([0xfe, 0xff, 0x00, 0x61]))).toBeUndefined();
  expect(decodeWslconfig(new Uint8Array([0x61, 0x00, 0x62, 0x00]))).toBeUndefined();
  expect(decodeWslconfig(new Uint8Array([0x61, 0xff]))).toBeUndefined();

  // The real reader: raw bytes from disk under a temporary drive mount root. A drive mount root is a
  // Linux path inside WSL; a Windows host's temporary directory is not one, so this half runs off Windows.
  if (process.platform === "win32") return;
  const root = mkdtempSync(join(tmpdir(), "ocx-wslconfig-"));
  try {
    const profile = join(root, "c", "Users", "test");
    mkdirSync(profile, { recursive: true });
    const deps = { wslConf: `[automount]\nroot = ${root}/\n`, env: {} as NodeJS.ProcessEnv };
    writeFileSync(join(profile, ".wslconfig"), utf16le("[experimental]\r\nignoredPorts=3000,10100\r\n"));
    expect(await wslIgnoredPortsState(10100, 1_000, deps)).toBe("listed");
    writeFileSync(join(profile, ".wslconfig"), utf16le("[experimental]\r\nignoredPorts=3000\r\n"));
    expect(await wslIgnoredPortsState(10100, 1_000, deps)).toBe("clear");
    writeFileSync(join(profile, ".wslconfig"), new Uint8Array([0xfe, 0xff, 0x00, 0x5b]));
    expect(await wslIgnoredPortsState(10100, 1_000, deps)).toBe("unknown");
  } finally {
    removeTreeWithRetry(root);
  }
});

test.each(["127.0.0.1", "0.0.0.0", "error"])("mirrored WSL startup refuses when the bind at %s is unprovable (#9416)", async blocked => {
  const binds: string[] = [];
  const opts = wslStartup("127.0.0.1", "mirrored", { bindProofFn: async address => {
    binds.push(address);
    if (blocked === "error") throw new Error("unavailable");
    return address !== blocked;
  } });
  expect(await observeProxyLiveness(opts)).toEqual({ kind: "unknown", live: null });
  expect(binds).toEqual(blocked === "0.0.0.0" ? ["127.0.0.1", "0.0.0.0"] : ["127.0.0.1"]);
});

test("mirrored WSL startup stays unknown while a real wildcard listener holds the port (#9416)", async () => {
  const holder: Server = createServer(socket => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    holder.once("error", reject);
    holder.listen({ host: "0.0.0.0", port: 0, exclusive: true }, () => resolve());
  });
  try {
    const port = (holder.address() as { port: number }).port;
    // No bindProofFn: the real exclusive bind decides, and the held wildcard must fail it.
    const opts = wslStartup("127.0.0.1", "mirrored", {
      configFn: () => ({ port, hostname: "127.0.0.1" }),
      fetchFn: localConnectTimeoutFetch(host => host === "127.0.0.1" ? "timeout" : "refused"),
    });
    expect(await observeProxyLiveness(opts)).toEqual({ kind: "unknown", live: null });
  } finally {
    await new Promise<void>(resolve => holder.close(() => resolve()));
  }
});

test("probeEndpointLiveness applies the loopback bind proof only under mirrored WSL (#9416)", async () => {
  const binds: string[] = [];
  const io = {
    ...START_OWNERSHIP_LIVENESS,
    timeoutMs: 10,
    platform: "linux" as NodeJS.Platform,
    wslRuntimeFn: () => true,
    wslNetworkingModeFn: async () => "mirrored",
    wslIgnoredPortsFn: async () => "clear" as const,
    fetchFn: localConnectTimeoutFetch(host => host === "127.0.0.1" ? "timeout" : "refused"),
    bindProofFn: async (address: string) => { binds.push(address); return true; },
  };
  expect(await probeEndpointLiveness({ port: 10100 }, io)).toBe("dead");
  expect(binds).toEqual(["127.0.0.1", "0.0.0.0"]);
  expect(await probeEndpointLiveness({ port: 10100 }, { ...io, wslNetworkingModeFn: async () => "nat" })).toBe("unknown");
  expect(await probeEndpointLiveness({ port: 10100 }, { ...io, wslRuntimeFn: () => false })).toBe("unknown");
  expect(await probeEndpointLiveness({ port: 10100 }, { ...io, windowsLoopbackBindProof: false })).toBe("unknown");
  expect(binds).toHaveLength(2);
});

test("the WSL networking mode lookup is shared, budgeted, and caches only conclusive answers (#9416)", async () => {
  resetWslNetworkingModeForTests();
  try {
    // Concurrent callers share one wslinfo run, and its printed mode is cached.
    let runs = 0;
    let finish!: (stdout: string) => void;
    const run = () => { runs++; return new Promise<string>(resolve => { finish = resolve; }); };
    const first = wslNetworkingMode(1_000, run);
    const second = wslNetworkingMode(1_000, run);
    finish("Mirrored\n");
    expect(await Promise.all([first, second])).toEqual(["mirrored", "mirrored"]);
    expect(await wslNetworkingMode(1_000, async () => { runs++; return "nat"; })).toBe("mirrored");
    expect(runs).toBe(1);

    // A lookup that outlives the caller's budget reads as unknown and is not cached.
    resetWslNetworkingModeForTests();
    let late!: (stdout: string) => void;
    expect(await wslNetworkingMode(5, () => new Promise<string>(resolve => { late = resolve; }))).toBeUndefined();
    late("mirrored");
    await Bun.sleep(0);
    expect(await wslNetworkingMode(1_000, async () => "nat")).toBe("mirrored");

    // A failed run is retried; a missing wslinfo is a conclusive "no mode".
    resetWslNetworkingModeForTests();
    expect(await wslNetworkingMode(1_000, async () => { throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }); })).toBeUndefined();
    expect(await wslNetworkingMode(1_000, async () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); })).toBeUndefined();
    expect(await wslNetworkingMode(1_000, async () => "mirrored")).toBeUndefined();
    expect(await wslNetworkingMode(0, async () => "mirrored")).toBeUndefined();

    // Empty or garbled output is not conclusive and is asked again.
    resetWslNetworkingModeForTests();
    expect(await wslNetworkingMode(1_000, async () => "")).toBeUndefined();
    expect(await wslNetworkingMode(1_000, async () => "mir\u0000rored")).toBeUndefined();
    expect(await wslNetworkingMode(1_000, async () => "mirrored\n")).toBe("mirrored");
  } finally {
    resetWslNetworkingModeForTests();
  }
});
