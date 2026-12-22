/** ocx link override, ocx link issue --ephemeral --authless and the ?routing=1 status block (link.codex-routing/1). */
import { describe, expect, test } from "bun:test";
import { runLinkCommand } from "../../src/cli/link";
import { CAPABILITY_CONTRACTS } from "../../src/cli/capability-contracts";
import type { LinkStore } from "../../src/link/store";

type RequestCall = { url: string; init: RequestInit | undefined };
const AUTHLESS_DIGEST = "f218c3aa8219b089cd37ecdf2f9bea9c8cc67244bdc561dbfc1e4a1526c738d6";
const DEFAULT_DIGEST = "a2e1df2b0b9d56a93451ced069b94febaf10d07bd038b1b5ebacda849cea8378";
const LINK = "lnk_0123456789abcdef";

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
const deps = (fetchImpl: typeof fetch) => ({ baseUrl: "http://127.0.0.1:19101", fetchImpl, readAdminToken: () => "ocx_admin_test-token" });

describe("ocx link override", () => {
  test("PUTs the override for the named link and prints what the Home now serves it", async () => {
    const answer = { linkId: LINK, overrides: { codexDesktopAuthless: true }, codexRouting: { mode: "authless", digest: AUTHLESS_DIGEST } };
    const calls: RequestCall[] = [];
    const output = capture();
    try {
      expect(await runLinkCommand(["override", "--link-id", LINK, "--codex-desktop-authless", "on", "--json"], deps(fakeFetch(answer, calls)))).toBe(0);
      expect(JSON.parse(output.stdout.join("\n"))).toEqual(answer);
    } finally { output.restore(); }
    expect(calls.map(call => [call.init?.method, call.url])).toEqual([["PUT", "http://127.0.0.1:19101/api/link/" + LINK + "/overrides"]]);
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ codexDesktopAuthless: true });
    expect(new Headers(calls[0]!.init?.headers).get("x-opencodex-api-key")).toBe("ocx_admin_test-token");
  });

  test("off sends false and the text output names the mode and when it applies", async () => {
    const answer = { linkId: LINK, overrides: { codexDesktopAuthless: false }, codexRouting: { mode: "default", digest: DEFAULT_DIGEST } };
    const calls: RequestCall[] = [];
    const output = capture();
    try {
      expect(await runLinkCommand(["override", "--link-id", LINK, "--codex-desktop-authless", "off"], deps(fakeFetch(answer, calls)))).toBe(0);
      expect(output.stdout[0]).toBe("Link " + LINK + ": Codex routing default.");
      expect(output.stdout[1]).toContain("next sync");
    } finally { output.restore(); }
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ codexDesktopAuthless: false });
  });

  test("bad arguments are refused before any request; an answer for another link or mode is rejected", async () => {
    for (const args of [
      ["override", "--codex-desktop-authless", "on"], ["override", "--link-id", "cc-01", "--codex-desktop-authless", "on"],
      ["override", "--link-id", LINK], ["override", "--link-id", LINK, "--codex-desktop-authless", "yes"],
      ["override", "--link-id", LINK, "--codex-desktop-authless", "on", "--extra"],
    ]) {
      const calls: RequestCall[] = [];
      const output = capture();
      try { expect(await runLinkCommand(args, deps(fakeFetch({}, calls)))).toBe(2); } finally { output.restore(); }
      expect(calls).toEqual([]);
    }
    for (const answer of [
      { linkId: "lnk_ffffffffffffffff", overrides: { codexDesktopAuthless: true }, codexRouting: { mode: "authless", digest: AUTHLESS_DIGEST } },
      { linkId: LINK, overrides: { codexDesktopAuthless: true }, codexRouting: { mode: "default", digest: DEFAULT_DIGEST } },
      { linkId: LINK, overrides: { codexDesktopAuthless: true }, codexRouting: { mode: "authless", digest: "x" } },
    ]) {
      const output = capture();
      try { expect(await runLinkCommand(["override", "--link-id", LINK, "--codex-desktop-authless", "on"], deps(fakeFetch(answer, [])))).toBe(1); }
      finally { output.restore(); }
    }
  });

  test("a refusal keeps its exit code (409 override_unsupported -> 5)", async () => {
    const output = capture();
    try {
      const code = await runLinkCommand(["override", "--link-id", LINK, "--codex-desktop-authless", "on"],
        deps(fakeFetch({ error: { code: "override_unsupported", message: "Only an ocx-child link takes a per-link Codex override." } }, [], 409)));
      expect(code).toBe(5);
    } finally { output.restore(); }
  });
});

test("ocx link issue --ephemeral --authless sends the new generation's override", async () => {
  const calls: RequestCall[] = [];
  const issued = { linkId: LINK, apiKeyId: "key-link-2", key: "ocx_data_0123456789012345678901234567890123456789", listenerPort: 19100,
    lease: { instanceId: "cc-01", generation: 1, expiresAt: "2026-12-17T00:10:00.000Z" }, replacedLinkId: null };
  const output = capture();
  try {
    expect(await runLinkCommand(["issue", "--ephemeral", "--instance-id", "cc-01", "--generation", "1", "--lease-ttl", "600", "--tunnel-port", "19200", "--authless", "--json"], deps(fakeFetch(issued, calls)))).toBe(0);
  } finally { output.restore(); }
  expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ instanceId: "cc-01", generation: 1, leaseTtlSeconds: 600, tunnelPort: 19200, overrides: { codexDesktopAuthless: true } });
});

test("ocx capabilities --contracts publishes link.codex-routing/1", () => {
  expect(CAPABILITY_CONTRACTS).toContain("link.codex-routing/1");
});

describe("ocx link status codexRouting", () => {
  const row = (extra: Record<string, unknown>) => ({
    role: "home", listener: { state: "listening", port: 19100 }, child: null,
    links: [{ id: LINK, alias: "cc-01", direction: "client-initiated", state: "idle", since: "2026-12-17T00:00:00.000Z", reason: null, tunnelPort: 19200, ...extra }],
  });

  test("passes a valid block through and rejects a malformed one", async () => {
    const good = { codexRouting: { mode: "authless", digest: AUTHLESS_DIGEST, appliedCodexRoutingDigest: null } };
    let output = capture();
    try {
      expect(await runLinkCommand(["status"], deps(fakeFetch(row(good), [])))).toBe(0);
      expect(JSON.parse(output.stdout.join("\n")).links[0].codexRouting).toEqual(good.codexRouting);
    } finally { output.restore(); }
    for (const codexRouting of [
      { mode: "authless", digest: AUTHLESS_DIGEST }, { mode: "login", digest: AUTHLESS_DIGEST, appliedCodexRoutingDigest: null },
      { mode: "authless", digest: AUTHLESS_DIGEST, appliedCodexRoutingDigest: "nope" }, "authless",
    ]) {
      output = capture();
      try { expect(await runLinkCommand(["status"], deps(fakeFetch(row({ codexRouting }), [])))).toBe(1); } finally { output.restore(); }
    }
  });

  test("offline, the store's override is shown with no applied digest", async () => {
    const store: LinkStore = { version: 1, listenerPort: 19100, links: [{
      id: LINK, alias: "cc-01", direction: "client-initiated", hostKeyFingerprint: null, tunnelPort: 19200, apiKeyId: "key-cc-01",
      createdAt: "2026-12-17T00:00:00.000Z", childKind: "ephemeral", overrides: { codexDesktopAuthless: true },
    }] };
    const output = capture();
    try {
      const code = await runLinkCommand(["status"], {
        fetchImpl: (async () => { throw new Error("offline"); }) as unknown as typeof fetch,
        readStore: () => store, readConfig: () => ({ runtimeRole: "hub" }) as never, readChildStatus: () => null,
        runtimeBaseUrl: undefined, discoverRuntime: async () => null,
      } as never);
      expect(code).toBe(0);
      expect(JSON.parse(output.stdout.join("\n")).links[0].codexRouting).toEqual({ mode: "authless", digest: AUTHLESS_DIGEST, appliedCodexRoutingDigest: null });
    } finally { output.restore(); }
  });
});

