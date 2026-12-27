import { afterEach, expect, test } from "bun:test";
import { editLinkRoutes, fetchLinkOperation, fetchLinkRecovery, fetchLinkRoutes, recoverLink, resolveLinkOperation } from "../src/remote-link-parity-api";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

test("link route editor uses the exact routes endpoint and edit bodies", async () => {
  const calls: Array<{ path: string; method: string; body?: string }> = [];
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    calls.push({ path: url.pathname, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
    return new Response(JSON.stringify({ linkId: "lnk_0123456789abcdef", pin: "home", routes: ["relay", "home"] }));
  }) as typeof fetch;
  await fetchLinkRoutes("http://fixture", "lnk_0123456789abcdef");
  await editLinkRoutes("http://fixture", "lnk_0123456789abcdef", { op: "order", routes: ["home", "relay"] });
  expect(calls).toEqual([
    { path: "/api/link/lnk_0123456789abcdef/routes", method: "GET" },
    { path: "/api/link/lnk_0123456789abcdef/routes", method: "POST", body: JSON.stringify({ op: "order", routes: ["home", "relay"] }) },
  ]);
});

test("route responses must match the requested link and CLI route invariants", async () => {
  const responses = [
    { linkId: "lnk_fedcba9876543210", pin: "home", routes: ["home"] },
    { linkId: "lnk_0123456789abcdef", pin: "home", routes: [] },
    { linkId: "lnk_0123456789abcdef", pin: "home", routes: ["relay"] },
    { linkId: "lnk_0123456789abcdef", pin: "home", routes: ["home", "home"] },
  ];
  for (const response of responses) {
    globalThis.fetch = (async () => new Response(JSON.stringify(response))) as typeof fetch;
    await expect(fetchLinkRoutes("http://fixture", "lnk_0123456789abcdef")).rejects.toThrow();
  }
  globalThis.fetch = (async () => new Response(JSON.stringify({ linkId: "lnk_0123456789abcdef", pin: "home", routes: ["home"], exclusive: true }))) as typeof fetch;
  await expect(fetchLinkRoutes("http://fixture", "lnk_0123456789abcdef")).resolves.toMatchObject({ linkId: "lnk_0123456789abcdef", routes: ["home"], exclusive: true });
});

test("recovery client reads tombstones and operation history and posts one recovery selector", async () => {
  const calls: Array<{ path: string; method: string; body?: string }> = [];
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    calls.push({ path: url.pathname, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
    if (url.pathname.endsWith("/recover") && init?.method === "POST") return new Response(JSON.stringify({ linkId: "lnk_0123456789abcdef", outcome: "clean", purged: true }));
    if (url.pathname.endsWith("/recover")) return new Response(JSON.stringify({ tombstones: [{ linkId: "lnk_0123456789abcdef", alias: "home", revokedAt: "2026-12-28T00:00:00Z" }] }));
    return new Response(JSON.stringify({ operations: [{ operationId: "op-1", kind: "revoke", alias: "home", digest: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", createdAt: "2026-12-28T00:00:00Z", updatedAt: "2026-12-28T00:00:00Z", state: "unknown", linkId: "lnk_0123456789abcdef", finishedAt: "2026-12-28T00:00:00Z", effects: [] }] }));
  }) as typeof fetch;
  const view = await fetchLinkRecovery("http://fixture");
  expect(view.tombstones[0]?.linkId).toBe("lnk_0123456789abcdef");
  expect(view.operations[0]?.state).toBe("unknown");
  await recoverLink("http://fixture", { linkId: "lnk_0123456789abcdef" });
  expect(calls.at(-1)).toEqual({ path: "/api/link/recover", method: "POST", body: JSON.stringify({ linkId: "lnk_0123456789abcdef" }) });
});

test("operation diagnostics use the exact detail and resolve endpoints", async () => {
  const calls: Array<{ path: string; method: string; body?: string }> = [];
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    calls.push({ path: url.pathname, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
    return new Response(JSON.stringify({ operationId: "op-1", kind: "revoke", alias: "home", digest: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", createdAt: "2026-12-28T00:00:00Z", updatedAt: "2026-12-28T00:00:00Z", state: "residual", linkId: "lnk_0123456789abcdef", finishedAt: "2026-12-28T00:00:00Z", effects: [] }));
  }) as typeof fetch;
  await fetchLinkOperation("http://fixture", "op-1");
  await resolveLinkOperation("http://fixture", "op-1");
  expect(calls).toEqual([
    { path: "/api/link/operations/op-1", method: "GET" },
    { path: "/api/link/operations/op-1/resolve", method: "POST", body: "{}" },
  ]);
});

test("recovery parsers reject malformed records instead of hiding them", async () => {
  globalThis.fetch = (async (input) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/recover")) return new Response(JSON.stringify({ tombstones: [{ linkId: "bad", alias: "home", revokedAt: "never" }] }));
    return new Response(JSON.stringify({ operations: [{ operationId: "op-1", kind: "revoke", alias: "home", digest: "bad", createdAt: "never", updatedAt: "never", state: "bogus", effects: [] }] }));
  }) as typeof fetch;
  const view = await fetchLinkRecovery("http://fixture");
  expect(view.tombstones).toEqual([]);
  expect(view.tombstonesError).toBe(true);
  expect(view.operations).toEqual([]);
  expect(view.operationsError).toBe(true);
});

test("operation detail and recovery receipts must match the requested wire identity", async () => {
  globalThis.fetch = (async input => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/recover")) return new Response(JSON.stringify({ linkId: "lnk_0123456789abcdef", outcome: "clean", purged: true, extra: true }));
    return new Response(JSON.stringify({ operationId: "other", kind: "revoke", alias: "home", digest: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", createdAt: "2026-12-28T00:00:00Z", updatedAt: "2026-12-28T00:00:00Z", state: "unknown", linkId: "lnk_0123456789abcdef", finishedAt: "2026-12-28T00:00:00Z", effects: [] }));
  }) as typeof fetch;
  await expect(fetchLinkOperation("http://fixture", "op-1")).rejects.toThrow();
  await expect(recoverLink("http://fixture", { linkId: "lnk_0123456789abcdef" })).rejects.toThrow();
});
