/** ocx link issue --ephemeral and ocx link renew (link.ephemeral/1). */
import { describe, expect, test } from "bun:test";
import { runLinkCommand } from "../../src/cli/link";
import { CAPABILITY_CONTRACTS } from "../../src/cli/capability-contracts";

type RequestCall = { url: string; init: RequestInit | undefined };

function capture() {
  const stdout: string[] = [], stderr: string[] = [];
  const log = console.log, error = console.error;
  console.log = (...args: unknown[]) => stdout.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => stderr.push(args.map(String).join(" "));
  return { stdout, stderr, restore: () => { console.log = log; console.error = error; } };
}

function fakeFetch(body: unknown, calls: RequestCall[], status = 200): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

const lease = { instanceId: "microvm-7", generation: 2, expiresAt: "2026-12-17T00:10:00.000Z" };
const issued = {
  linkId: "lnk_0123456789abcdef", apiKeyId: "key-link-2", key: "ocx_data_0123456789012345678901234567890123456789",
  listenerPort: 19100, lease, replacedLinkId: "lnk_fedcba9876543210",
};
const deps = (fetchImpl: typeof fetch) => ({ baseUrl: "http://127.0.0.1:19101", fetchImpl, readAdminToken: () => "ocx_admin_test-token" });

describe("ocx link issue --ephemeral", () => {
  test("posts the lease request with the admin header and prints the one-time payload once", async () => {
    const calls: RequestCall[] = [];
    const output = capture();
    try {
      const code = await runLinkCommand(["issue", "--ephemeral", "--instance-id", "microvm-7", "--generation", "2", "--lease-ttl", "600", "--tunnel-port", "19200", "--json"], deps(fakeFetch(issued, calls)));
      expect(code).toBe(0);
      expect(output.stdout).toEqual([JSON.stringify(issued)]);
      expect(output.stderr).toEqual([]);
      expect(calls.map(call => call.url)).toEqual(["http://127.0.0.1:19101/api/link/ephemeral"]);
      expect(new Headers(calls[0]!.init?.headers).get("x-opencodex-api-key")).toBe("ocx_admin_test-token");
      expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ instanceId: "microvm-7", generation: 2, leaseTtlSeconds: 600, tunnelPort: 19200 });
    } finally { output.restore(); }
  });

  test("refuses SSH-only options and missing lease fields before any request", async () => {
    for (const args of [
      ["--ephemeral", "--instance-id", "vm", "--generation", "1", "--lease-ttl", "600", "--tunnel-port", "19200", "--alias", "vm"],
      ["--ephemeral", "--instance-id", "vm", "--generation", "1", "--lease-ttl", "600", "--tunnel-port", "19200", "--clients", "codex"],
      ["--ephemeral", "--instance-id", "vm", "--generation", "1", "--tunnel-port", "19200"],
      ["--ephemeral", "--instance-id", "vm", "--lease-ttl", "600", "--tunnel-port", "19200"],
      ["--ephemeral", "--generation", "1", "--lease-ttl", "600", "--tunnel-port", "19200"],
      ["--ephemeral", "--instance-id", "vm", "--generation", "1", "--lease-ttl", "600"],
      ["--ephemeral", "--instance-id", "vm", "--generation", "0", "--lease-ttl", "600", "--tunnel-port", "19200"],
      ["--ephemeral", "--instance-id", "vm", "--generation", "1", "--lease-ttl", "29", "--tunnel-port", "19200"],
      ["--ephemeral", "--instance-id", "-vm", "--generation", "1", "--lease-ttl", "600", "--tunnel-port", "19200"],
      ["--instance-id", "vm", "--alias", "vm", "--tunnel-port", "19200"],
    ]) {
      const calls: RequestCall[] = [];
      const output = capture();
      try {
        expect(await runLinkCommand(["issue", ...args], deps(fakeFetch(issued, calls)))).toBe(2);
        expect(calls).toEqual([]);
      } finally { output.restore(); }
    }
  });

  test("a malformed answer is refused without printing its key", async () => {
    const output = capture();
    try {
      const code = await runLinkCommand(["issue", "--ephemeral", "--instance-id", "microvm-7", "--generation", "2", "--lease-ttl", "600", "--tunnel-port", "19200"], deps(fakeFetch({ ...issued, lease: { ...lease, generation: 3 } }, [])));
      expect(code).toBe(1);
      expect(output.stdout).toEqual([]);
      expect(output.stderr.join("\n")).not.toContain(issued.key);
    } finally { output.restore(); }
  });
});

describe("ocx link renew", () => {
  test("posts the renewal and prints the new lease", async () => {
    const calls: RequestCall[] = [];
    const output = capture();
    const renewed = { linkId: issued.linkId, lease };
    try {
      const code = await runLinkCommand(["renew", "--instance-id", "microvm-7", "--generation", "2", "--lease-ttl", "600", "--json"], deps(fakeFetch(renewed, calls)));
      expect(code).toBe(0);
      expect(output.stdout).toEqual([JSON.stringify(renewed)]);
      expect(calls.map(call => call.url)).toEqual(["http://127.0.0.1:19101/api/link/ephemeral/renew"]);
      expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ instanceId: "microvm-7", generation: 2, leaseTtlSeconds: 600 });
    } finally { output.restore(); }
  });
});

test("ocx capabilities --contracts publishes link.ephemeral/1", () => {
  expect(CAPABILITY_CONTRACTS).toContain("link.ephemeral/1");
});

test("ocx link status asks for leases and validates them strictly", async () => {
  const row = { id: issued.linkId, alias: "microvm-7", direction: "client-initiated", state: "idle", since: "2026-12-17T00:00:00.000Z", reason: null, tunnelPort: 19200 };
  const status = (lease: unknown) => ({ role: "home", listener: { state: "listening", port: 19100 }, links: [{ ...row, lease }], child: null });
  const calls: RequestCall[] = [];
  const output = capture();
  try {
    expect(await runLinkCommand(["status", "--json"], deps(fakeFetch(status(lease), calls)))).toBe(0);
    expect(new URL(calls[0]!.url).searchParams.get("lease")).toBe("1");
    expect(JSON.parse(output.stdout[0]!).links[0].lease).toEqual(lease);
    expect(await runLinkCommand(["status", "--json"], deps(fakeFetch(status({ ...lease, keyFingerprint: "0".repeat(64) }), [])))).toBe(1);
    expect(await runLinkCommand(["status", "--json"], deps(fakeFetch(status({ ...lease, generation: 0 }), [])))).toBe(1);
  } finally { output.restore(); }
});

test("a forced revoke of a lease points at the instance, not at a tombstone recovery", async () => {
  const store = { version: 1 as const, listenerPort: 19100, links: [{
    id: issued.linkId, alias: "microvm-7", direction: "client-initiated" as const, hostKeyFingerprint: null, tunnelPort: 19200,
    apiKeyId: issued.apiKeyId, createdAt: "2026-12-17T00:00:00.000Z", childKind: "ephemeral" as const,
    lease: { ...lease, keyFingerprint: "a".repeat(64) },
  }] };
  const output = capture();
  try {
    const code = await runLinkCommand(["revoke", "--link-id", issued.linkId, "--force", "--yes", "--json"], { ...deps(fakeFetch({ linkId: issued.linkId }, [])), readStore: () => store });
    expect(code).toBe(0);
    const printed = JSON.parse(output.stdout.join("\n"));
    expect(printed.recovery).toContain("ephemeral lease");
    expect(printed.recovery).not.toContain("ocx link recover");
    expect(printed.recovery).toContain("ocx-child detach --expect-link " + issued.linkId);
  } finally { output.restore(); }
});

test("an instance id spelled like the JSON flag stays the instance id", async () => {
  const jsonLease = { ...lease, instanceId: "json" };
  for (const [args, path, body, answer] of [
    [["issue", "--ephemeral", "--instance-id", "json", "--generation", "2", "--lease-ttl", "600", "--tunnel-port", "19200", "--json"], "/api/link/ephemeral",
      { instanceId: "json", generation: 2, leaseTtlSeconds: 600, tunnelPort: 19200 }, { ...issued, lease: jsonLease }],
    [["renew", "--instance-id", "json", "--generation", "2", "--lease-ttl", "600"], "/api/link/ephemeral/renew",
      { instanceId: "json", generation: 2, leaseTtlSeconds: 600 }, { linkId: issued.linkId, lease: jsonLease }],
  ] as const) {
    const calls: RequestCall[] = [];
    const output = capture();
    try {
      expect(await runLinkCommand([...args], deps(fakeFetch(answer, calls)))).toBe(0);
      expect(new URL(calls[0]!.url).pathname).toBe(path);
      expect(JSON.parse(String(calls[0]!.init?.body))).toEqual(body);
    } finally { output.restore(); }
  }
});
