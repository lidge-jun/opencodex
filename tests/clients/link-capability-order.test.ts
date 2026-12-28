import { afterEach, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { createTempHome } from "../helpers/temp-home";
import { getDefaultConfig, saveConfig } from "../../src/config";
import { startClientRuntime } from "../../src/client/runtime";
import { writeClientLinkState } from "../../src/client/link-state";
import { createLinkAuthNegotiation, linkAuthNegotiation } from "../../src/client/link-auth-negotiation";
import { verifiedHomeConnection } from "../../src/client/link-connection";
import { createHomeInitiatedLinkReadiness, LINK_READINESS_TTL_MS, type LinkReadiness } from "../../src/client/link-readiness";
import { HOME_INITIATED_LINK_TUNNEL, relayLinkDataRequest } from "../../src/client/link-relay";
import { createLinkWebsocketRelay } from "../../src/client/link-websocket";
import { probeLinkRelayPreflight } from "../../src/client/link-relay-transport";
import { serviceApiTokenFingerprint } from "../../src/lib/service-secrets";
import { LINK_RELAY_AUTH_PATH, linkCapabilityProof, linkConnectionProof, linkRelayProof, linkWebsocketStateProof } from "../../src/link/relay-auth";
import { UNSUPPORTED_REQUIRED } from "../../src/link/relay-capabilities";

const admissionKey = "ocx_data_" + "a".repeat(40);
const fingerprint = serviceApiTokenFingerprint(admissionKey);
const apiKeyId = "test-key";
const refused = { ready: false, reason: UNSUPPORTED_REQUIRED };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

function listener(linkId: string, respond: (index: number) => Promise<"compatible" | "required" | "invalid" | "bad-caps" | "legacy">, probeOnly = true) {
  let count = 0, dispatches = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname !== LINK_RELAY_AUTH_PATH) { dispatches++; return new Response("unexpected request"); }
    if ((probeOnly && req.headers.get("x-opencodex-link-probe") !== "1")
      || req.headers.has("authorization")) return new Response(null, { status: 400 });
    const nonce = url.searchParams.get("nonce")!;
    const index = ++count;
    const generation = index === 1 ? "old:2" : "new:2";
    const result = await respond(index);
    const raw = result === "required" ? "future/1;req" : "relay-auth/2";
    return new Response(null, { status: 204, headers: {
      "x-opencodex-link-proof": result === "invalid" ? "0".repeat(64) : linkRelayProof(fingerprint, "listener", apiKeyId, linkId, nonce)!,
      "x-opencodex-link-connection": generation,
      "x-opencodex-link-connection-proof": linkConnectionProof(fingerprint, apiKeyId, linkId, nonce, generation)!,
      "x-opencodex-link-ws-state": "on",
      "x-opencodex-link-ws-proof": linkWebsocketStateProof(fingerprint, apiKeyId, linkId, nonce, "on")!,
      ...(result === "legacy" ? {} : {
        "x-opencodex-link-caps": raw,
        "x-opencodex-link-caps-proof": result === "bad-caps" ? "0".repeat(64) : linkCapabilityProof(fingerprint, apiKeyId, linkId, nonce, raw)!,
      }),
    } });
  } });
  cleanup.push(() => server.stop(true));
  return { target: { tunnelPort: server.port!, linkId, apiKeyId, admissionKey }, count: () => count, dispatches: () => dispatches };
}

test("an unanswered successor cannot hide an authenticated refusal from cached readiness or relay", async () => {
  const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const { target } = listener("lnk_0000000000000022", async index => {
    if (index === 1) return "compatible";
    if (index === 2) { first.resolve(); await second.promise; return "required"; }
    second.resolve();
    await finish.promise;
    return "compatible";
  });
  const ready = createHomeInitiatedLinkReadiness({ target, linkKey: () => admissionKey });
  expect(await ready()).toEqual({ ready: true });
  const a = probeLinkRelayPreflight(target);
  await first.promise;
  const b = probeLinkRelayPreflight(target, { timeoutMs: 500 });
  try {
    expect(await a).toBe(UNSUPPORTED_REQUIRED);
    expect(await b).toBe("unreachable");
    const response = await relayLinkDataRequest(new Request("http://localhost/v1/responses", { method: "POST", body: "{}" }),
      target, { tunnel: { ...HOME_INITIATED_LINK_TUNNEL, connected: () => ({ kind: "unavailable" }) } });
    expect([await ready(), await response.json()]).toMatchObject([refused, { code: "link_relay_auth_failed" }]);
  } finally { finish.resolve(); }
});

test("a refused newer preflight publishes its verified generation and fences a delayed older answer", async () => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const { target } = listener("lnk_0000000000000023", async index => {
    if (index === 1) { started.resolve(); await release.promise; return "compatible"; }
    return "required";
  });
  const a = probeLinkRelayPreflight(target);
  await started.promise;
  try {
    expect(await probeLinkRelayPreflight(target)).toBe(UNSUPPORTED_REQUIRED);
  } finally { release.resolve(); }
  expect(await a).toBe(UNSUPPORTED_REQUIRED);
  expect(verifiedHomeConnection(target.linkId)).toBe("new:2");
  expect(linkAuthNegotiation.refused(target.linkId, apiKeyId)).toBe(true);
});

test("refusal order follows authenticated answers per key while only the newest attempt can publish auth", () => {
  const v2 = "relay-auth/2", both = ["relay-auth/3", v2];
  const book = createLinkAuthNegotiation(both);
  const a = book.begin("link", "k"), b = book.begin("link", "k");
  b("g", both);
  a("g", UNSUPPORTED_REQUIRED);
  expect(book.refused("link", "k")).toBe(false);
  const c = book.begin("link", "k");
  book.begin("link", "k");
  c("g", UNSUPPORTED_REQUIRED);
  book.begin("link", "other")("g", both);
  expect(book.refused("link", "k")).toBe(true);
  expect(book.refused("link", "other")).toBe(false);
  const recovery = book.begin("link", "k");
  book.begin("link", "k");
  expect(recovery("g", both)).toBe(v2);
  expect(book.refused("link", "k")).toBe(false);
  expect(book.begin("link", "k")("g", both)).toBe(v2);
});

test("Child-owned tunnel readiness rechecks a refusal without a data request and survives failed proof", async () => {
  const home = createTempHome("link-refusal-ready-");
  const recovery = Promise.withResolvers<void>();
  const { target, count } = listener("lnk_0000000000000024", async index => {
    if (index === 1) return "required";
    if (index === 2) return "invalid";
    await recovery.promise;
    return "compatible";
  });
  const port = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const config = getDefaultConfig();
  config.port = port.port!;
  await port.stop(true);
  config.runtimeRole = "client";
  const { linkId, tunnelPort } = target;
  const url = "http://127.0.0.1:" + tunnelPort;
  config.client = { transport: "link", link: { linkId, tunnelPort }, serverUrl: url, managementUrl: url,
    managementTransport: "direct", selectedClients: ["codex"], tokenEnv: "OPENCODEX_API_AUTH_TOKEN",
    apiKeyId, tokenFingerprint: fingerprint, protocolVersion: 1, connectedAt: "2026-09-25T00:00:00.000Z" };
  let now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  try {
    saveConfig(config);
    writeFileSync(home.path("service-api-token"), admissionKey);
    writeClientLinkState({ linkId, tunnelPort, alias: "fixture", peerListenerPort: 34569, hubHostKeyFingerprint: "SHA256:" + "A".repeat(43) });
    let owned = false;
    let check!: () => LinkReadiness | Promise<LinkReadiness>;
    // Capture the production readiness closure before activation starts SSH or periodic reports.
    await expect(startClientRuntime({ block: false }, { startListener: (_port, deps) => {
      Object.assign(deps!.linkTunnel!, { status: () => ({ kind: "tunnel", linkId, state: { kind: "connected", since: 1 }, pid: 7 }),
        connected: async () => ({ kind: owned ? "match" : "unavailable" }) });
      check = deps!.linkReadiness!;
      throw new Error("captured readiness");
    } })).rejects.toThrow("captured readiness");
    expect(await check()).toEqual({ ready: true });
    expect(count()).toBe(0);
    expect(await probeLinkRelayPreflight(target)).toBe(UNSUPPORTED_REQUIRED);
    expect(await check()).toEqual(refused);
    expect(count()).toBe(1); // no challenge until the supervisor confirms ownership
    owned = true;
    now += LINK_READINESS_TTL_MS + 1;
    expect(await Promise.all([check(), check()])).toEqual([refused, refused]);
    expect(count()).toBe(2); // one shared challenge, invalid listener proof
    expect(await check()).toEqual(refused);
    now += LINK_READINESS_TTL_MS + 1;
    // The bounded readiness wait expires before the shared recheck has answered.
    expect(await check()).toEqual(refused);
    expect(count()).toBe(3);
    recovery.resolve();
    expect(await check()).toEqual({ ready: true });
    expect(count()).toBe(3);
    expect(linkAuthNegotiation.refused(linkId, apiKeyId)).toBe(false);
  } finally { recovery.resolve(); clock.mockRestore(); home.remove(); }
});

test("invalid signed extensions preserve refusal while a genuine v2-only rollback recovers", async () => {
  const { target } = listener("lnk_0000000000000025", async index =>
    index === 1 ? "required" : index === 2 ? "bad-caps" : "legacy");
  expect(await probeLinkRelayPreflight(target)).toBe(UNSUPPORTED_REQUIRED);
  expect(await probeLinkRelayPreflight(target)).toBe(UNSUPPORTED_REQUIRED);
  expect(linkAuthNegotiation.refused(target.linkId, apiKeyId)).toBe(true);
  expect(await probeLinkRelayPreflight(target)).toBe("ok");
  expect(linkAuthNegotiation.refused(target.linkId, apiKeyId)).toBe(false);
});

test("a newer authenticated refusal blocks older HTTP and WebSocket attempts before dispatch", async () => {
  const results = [];
  for (const ws of [false, true]) {
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const { target, dispatches } = listener(ws ? "lnk_0000000000000027" : "lnk_0000000000000026", async index => {
      if (index === 1) { started.resolve(); await release.promise; return "compatible"; }
      return "required";
    }, false);
    const tunnel = HOME_INITIATED_LINK_TUNNEL;
    const url = "http://localhost/v1/responses";
    const older = ws
      ? createLinkWebsocketRelay({ tunnel, ready: () => true }).upgrade(new Request(url), {} as never, { ...target, linkKey: () => admissionKey })
      : relayLinkDataRequest(new Request(url, { method: "POST", body: "{}" }), target, { tunnel });
    await started.promise;
    try { expect(await probeLinkRelayPreflight(target)).toBe(UNSUPPORTED_REQUIRED); }
    finally { release.resolve(); }
    const result = await older;
    results.push([result?.status, dispatches()]);
    await result?.body?.cancel();
  }
  expect(results).toEqual([[503, 0], [503, 0]]);
});
