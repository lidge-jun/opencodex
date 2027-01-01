import { afterEach, expect, test } from "bun:test";
import { loadGatewayClientOverview, loadGatewayClients, runGatewayClientAction } from "../src/pages/integrations/gateway-clients-api";

/** The action client reads a refusal's code but never parses a body it has no contract for. */
const previousFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = previousFetch; });

function answer(response: Response): void {
  globalThis.fetch = (async () => response) as unknown as typeof fetch;
}

test("a 409 refusal is reached and carries its code", async () => {
  answer(new Response(JSON.stringify({ ok: false, code: "io-error", message: "Could not update the client files." }), { status: 409 }));
  expect(await runGatewayClientAction("", "antigravity", "connect")).toEqual({
    reached: true, ok: false, code: "io-error", message: "Could not update the client files.", profilePath: null, changed: false, restore: null,
  });
});

test("a 5xx answer is reached but not parsed", async () => {
  answer(new Response("<html>bad gateway</html>", { status: 502 }));
  expect(await runGatewayClientAction("", "antigravity", "connect")).toEqual({
    reached: true, ok: false, code: null, message: null, profilePath: null, changed: false, restore: null,
  });
});

test("a gateway summary keeps a valid state, rejects duplicates and does not retain wire details", async () => {
  answer(Response.json({ clients: [
    null,
    { id: "antigravity", state: "connected", overrides: [], notes: [] },
    { id: "antigravity", state: "???", overrides: [], notes: [] },
    { id: "antigravity", state: "connected", overrides: [], notes: [] },
    { id: "unrecognized", state: "connected", overrides: [], notes: [] },
    { id: "agy", state: "drifted", files: [{ path: "/private/.bashrc" }], overrides: [{ code: "env-gateway", detail: "private detail" }], notes: [] },
  ] }));
  expect(await loadGatewayClientOverview("")).toEqual({ agy: { state: "modified", overridden: true } });
});

test.each([
  ["agy", "connected", ["env-gateway"], false],
  ["agy", "connected", ["admin-gateway", "env-gateway"], true],
  ["agy", "disconnected", ["env-gateway"], true],
  ["agy", "drifted", ["env-gateway"], true],
  ["antigravity", "connected", ["env-gateway"], true],
] as const)("%s %s with %j reports overridden=%p", async (id, state, codes, overridden) => {
  answer(Response.json({ clients: [{ id, state, overrides: codes.map(code => ({ code })), notes: [] }] }));
  const unified = state === "connected" ? "on" : state === "drifted" ? "modified" : "off";
  expect(await loadGatewayClientOverview("")).toEqual({ [id]: { state: unified, overridden } });
});

test("admin-unreadable is unknown unless a confirmed override is also present", async () => {
  answer(Response.json({ clients: [{ id: "agy", state: "connected", overrides: [{ code: "admin-unreadable" }], notes: [] }] }));
  expect(await loadGatewayClientOverview("")).toEqual({});
  answer(Response.json({ clients: [{ id: "antigravity", state: "connected", overrides: [{ code: "admin-unreadable" }, { code: "env-gateway" }], notes: [] }] }));
  expect(await loadGatewayClientOverview("")).toEqual({ antigravity: { state: "on", overridden: true } });
});

test("a malformed or absent gateway row never defaults to connected, disconnected or overridden", async () => {
  for (const row of [
    { id: "agy", state: "connected", overrides: {}, notes: [] },
    { id: "antigravity", state: "disconnected", overrides: [] },
    { id: "antigravity", state: "disconnected", overrides: [], notes: {} },
    { id: "antigravity", state: "disconnected", overrides: [], notes: [{}] },
    { id: "agy", state: "drifted", overrides: [{ detail: "missing code" }], notes: [] },
    { id: "agy", state: "drifted", overrides: [{ code: "unknown-override" }], notes: [] },
  ]) {
    answer(Response.json({ clients: [row] }));
    expect(await loadGatewayClientOverview("")).toEqual({});
  }
  answer(Response.json({ clients: {} }));
  await expect(loadGatewayClientOverview("")).rejects.toThrow("gateway client status unavailable");
});

test.each(["settings-not-json", "settings-not-utf8", "settings-not-object"])("%s is unknown unless a confirmed override is present", async code => {
  const row = { id: "antigravity", state: "disconnected", notes: [{ code }] };
  answer(Response.json({ clients: [{ ...row, overrides: [] }] }));
  expect(await loadGatewayClientOverview("")).toEqual({});
  answer(Response.json({ clients: [{ ...row, overrides: [{ code: "admin-unreadable" }] }] }));
  expect(await loadGatewayClientOverview("")).toEqual({});
  answer(Response.json({ clients: [{ ...row, overrides: [{ code: "admin-gateway" }] }] }));
  expect(await loadGatewayClientOverview("")).toEqual({ antigravity: { state: "off", overridden: true } });
});

test("aborted gateway requests reject with the abort error instead of unavailable", async () => {
  const preAborted = new AbortController();
  const reason = new DOMException("cancelled", "AbortError");
  preAborted.abort(reason);
  let called = false;
  globalThis.fetch = (async () => {
    called = true;
    return Response.json({ clients: [] });
  }) as unknown as typeof fetch;
  await expect(loadGatewayClients("", preAborted.signal)).rejects.toBe(reason);
  await expect(loadGatewayClientOverview("", preAborted.signal)).rejects.toBe(reason);
  expect(called).toBe(false);

  const inFlight = new AbortController();
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    inFlight.abort();
    throw init?.signal?.reason ?? new DOMException("Aborted", "AbortError");
  }) as unknown as typeof fetch;
  await expect(loadGatewayClientOverview("", inFlight.signal)).rejects.toMatchObject({ name: "AbortError" });
});
