import { afterEach, expect, test } from "bun:test";
import { editLinkRoutes, fetchLinkRecovery, fetchLinkRoutes, recoverLink } from "../src/remote-link-parity-api";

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

test("recovery client reads tombstones and operation history and posts one recovery selector", async () => {
  const calls: Array<{ path: string; method: string; body?: string }> = [];
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    calls.push({ path: url.pathname, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
    if (url.pathname.endsWith("/recover") && init?.method === "POST") return new Response(JSON.stringify({ linkId: "lnk_0123456789abcdef", outcome: "clean", purged: true }));
    if (url.pathname.endsWith("/recover")) return new Response(JSON.stringify({ tombstones: [{ linkId: "lnk_0123456789abcdef", alias: "home", revokedAt: "2026-12-28T00:00:00Z" }] }));
    return new Response(JSON.stringify({ operations: [{ operationId: "op-1", kind: "revoke", alias: "home", createdAt: "2026-12-28T00:00:00Z", updatedAt: "2026-12-28T00:00:00Z", state: "unknown" }] }));
  }) as typeof fetch;
  const view = await fetchLinkRecovery("http://fixture");
  expect(view.tombstones[0]?.linkId).toBe("lnk_0123456789abcdef");
  expect(view.operations[0]?.state).toBe("unknown");
  await recoverLink("http://fixture", { linkId: "lnk_0123456789abcdef" });
  expect(calls.at(-1)).toEqual({ path: "/api/link/recover", method: "POST", body: JSON.stringify({ linkId: "lnk_0123456789abcdef" }) });
});
