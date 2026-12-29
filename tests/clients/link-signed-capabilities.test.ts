import { afterEach, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { rawUpgrade, startChild } from "../helpers/link-ws-child";
import { createServer } from "node:http";
import { createLinkAuthNegotiation, linkAuthNegotiation } from "../../src/client/link-auth-negotiation";
import { verifiedHomeConnection } from "../../src/client/link-connection";
import { createHomeInitiatedLinkReadiness } from "../../src/client/link-readiness";
import { linkChildReportFeatures } from "../../src/link/compatibility";
import { parseLinkPeerReport } from "../../src/link/peer-report";
import { validLinkOffer, verifiedLinkCapabilities } from "../../src/link/relay-capabilities";
import { HOME_INITIATED_LINK_TUNNEL, relayLinkDataRequest } from "../../src/client/link-relay";
import { fetchBoundLinkRelay, probeLinkRelayPreflight } from "../../src/client/link-relay-transport";
import { createLinkWebsocketRelay } from "../../src/client/link-websocket";
import { serviceApiTokenFingerprint } from "../../src/lib/service-secrets";
import { linkCapabilityProof, linkConnectionProof, linkRelayChallenge, linkRelayProof, LINK_RELAY_AUTH_PATH } from "../../src/link/relay-auth";
import { createLinkRelaySessions } from "../../src/server/index/link-relay-sessions";

const linkId = "lnk_cafecafecafecafe", apiKeyId = "key:22", admissionKey = "fixture-link-u22";
const fp = serviceApiTokenFingerprint(admissionKey);
const caps = "x-opencodex-link-caps", proof = caps + "-proof", offer = "x-opencodex-link-offer";
const zstd = "link-request-zstd/1";
const sign = (nonce: string, raw: string) => createHmac("sha256", Buffer.from(fp, "hex"))
  .update(["opencodex-link-caps-v1", apiKeyId, linkId, nonce, raw].join("\0")).digest("hex");
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

test("M05/M07 Home keeps legacy v2 and signs sorted exact bytes for bounded offers", async () => {
  const sessions = createLinkRelaySessions({ fingerprints: () => [fp], homeFeatures: () => ["relay-auth/2", zstd, "alpha;req"] });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r, s) => sessions.dispatch(r, s, async () => new Response("legacy")) });
  cleanup.push(() => server.stop(true));
  const futureOffer = "relay-auth/2,relay-auth/10000";
  for (const offered of [null, Array.from({ length: 9 }, (_, i) => "relay-auth/" + (i + 1)).join(","), "relay-auth/3,relay-auth/2", futureOffer]) {
    const { nonce, caller } = linkRelayChallenge(fp, apiKeyId, linkId);
    const url = new URL(LINK_RELAY_AUTH_PATH, server.url);
    url.search = new URLSearchParams({ version: "2", key: apiKeyId, link: linkId, nonce, proof: caller }).toString();
    const reply = await fetch(url, { headers: { "x-opencodex-link-probe": "1", ...(offered ? { [offer]: offered } : {}) } });
    expect(reply.status).toBe(204);
    const raw = "alpha;req,link-request-zstd/1,relay-auth/2";
    const modern = offered === "relay-auth/3,relay-auth/2" || offered === futureOffer;
    expect(reply.headers.get(caps)).toBe(modern ? raw : null);
    expect(reply.headers.get(proof)).toBe(modern ? sign(nonce, raw) : null);
  }
  // A future mechanism in the offer cannot suppress a requirement on the v2 answer.
  const future = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(r, s) {
    if (new URL(r.url).pathname === LINK_RELAY_AUTH_PATH) r.headers.set(offer, futureOffer);
    return sessions.dispatch(r, s, async () => new Response("unexpected dispatch"));
  } });
  cleanup.push(() => { sessions.abortReservations(); return future.stop(true); });
  const refusal = await relayLinkDataRequest(new Request(new URL("/v1/responses", future.url), { method: "POST", body: "{}" }),
    { linkId, apiKeyId, admissionKey, tunnelPort: future.port! }, { tunnel: HOME_INITIATED_LINK_TUNNEL });
  expect(refusal.status).toBe(503);
  expect(await refusal.json()).toMatchObject({ code: "link_relay_auth_failed" });
  expect(await (await fetch(server.url, { headers: { authorization: "Bearer fixture" } })).text()).toBe("legacy");
});

async function home() {
  const state = { raw: zstd as string | null, flip: false, duplicate: false, badListener: false, offline: false, data: 0, encodings: [] as unknown[], offers: [] as unknown[], keys: [] as string[] };
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://localhost");
    if (url.pathname !== LINK_RELAY_AUTH_PATH) { state.data++; state.encodings.push(req.headers["content-encoding"]); req.resume(); res.end("ok"); return; }
    if (state.offline) { req.socket.destroy(); return; }
    state.keys = [...url.searchParams.keys()];
    state.offers.push(req.headers[offer]);
    const nonce = url.searchParams.get("nonce")!;
    res.setHeader("x-opencodex-link-proof", state.badListener ? "0".repeat(64) : linkRelayProof(fp, "listener", apiKeyId, linkId, nonce)!);
    res.setHeader("x-opencodex-link-home-features", zstd);
    if (state.raw !== null) {
      const mac = sign(nonce, state.raw);
      res.setHeader(caps, state.duplicate ? [state.raw, state.raw] : state.raw);
      res.setHeader(proof, state.flip ? (parseInt(mac[0]!, 16) ^ 1).toString(16) + mac.slice(1) : mac);
    }
    res.writeHead(204).end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => { server.close(); });
  const tunnelPort = (server.address() as { port: number }).port;
  const target = { tunnelPort, admissionKey, apiKeyId, linkId };
  const url = `http://127.0.0.1:${tunnelPort}/v1/responses`;
  const send = async () => {
    let selected: readonly string[] | null = null;
    const result = await fetchBoundLinkRelay(target, url, { method: "POST" }, {
      selectBody(features) { selected = features; return { body: new Uint8Array([1]), headers: {} }; },
    });
    expect(await result.text()).toBe("ok");
    return selected as readonly string[] | null;
  };
  return { state, target, url, send };
}

test("M06–M08 authenticated body selection is per socket even with a warm unsigned hint", async () => {
  const { state, send } = await home();
  state.raw = "future/9," + zstd;
  expect(await send()).toEqual([zstd]);
  expect(state.keys).toEqual(["version", "key", "link", "nonce", "proof"]);
  expect(state.offers).toEqual(["relay-auth/2"]);
  for (const raw of [null, "", "future/9", "a,,b", "b,a", "a,a;req", "a;bad", "a, b", "a".repeat(81),
    Array.from({ length: 65 }, (_, i) => "a" + String(i).padStart(2, "0")).join(",")]) {
    state.raw = raw;
    expect(await send() ?? []).toEqual([]);
  }
  state.raw = "future/9;req," + zstd;
  state.flip = true;
  expect(await send() ?? []).toEqual([]);
  state.flip = false;
  state.duplicate = true;
  expect(await send() ?? []).toEqual([]);
});

test("M09 signed unknown requirement blocks HTTP, readiness and WS before data or fallback", async () => {
  const { state, target, url } = await home();
  const cached = createHomeInitiatedLinkReadiness({ target, linkKey: () => admissionKey });
  expect(await cached()).toEqual({ ready: true });
  state.raw = "future/9;req," + zstd;
  const tunnel = HOME_INITIATED_LINK_TUNNEL;
  const refused = await relayLinkDataRequest(new Request(url, { method: "POST", body: "{}" }), target, { tunnel });
  expect(refused.status).toBe(503);
  expect(await refused.json()).toMatchObject({ code: "link_relay_auth_failed" });
  expect(linkAuthNegotiation.refused(linkId, apiKeyId)).toBe(true);
  expect(await cached()).toEqual({ ready: false, reason: "link_required_capability_unsupported" });
  const readiness = createHomeInitiatedLinkReadiness({ target, linkKey: () => admissionKey });
  expect(await readiness()).toEqual({ ready: false, reason: "link_required_capability_unsupported" });
  const ws = createLinkWebsocketRelay({ tunnel, ready: () => true });
  const upgrade = await ws.upgrade(new Request(url), {} as never, { ...target, linkKey: () => admissionKey });
  expect(upgrade?.status).toBe(503);
  expect(await upgrade?.json()).toMatchObject({ code: "link_relay_auth_failed" });
  expect(state.data).toBe(0);
  expect(state.offers).toHaveLength(4);
  // The first ready probe cached WS off. Exercise the listener's pre-gate as well as setup.
  for (const enabled of [true, false]) {
    const child = startChild(target.tunnelPort, { keyId: apiKeyId, linkId, secret: admissionKey },
      { websocket: { ready: () => enabled } });
    cleanup.push(() => child.stop(true));
    const { socket, answer } = rawUpgrade(child.port!);
    try {
      const reply = await answer;
      expect(reply.status).toBe(503);
      expect(JSON.parse(reply.body)).toMatchObject({ code: "link_relay_auth_failed" });
    } finally { socket.destroy(); }
  }
  expect(state.data).toBe(0);
  state.offline = true;
  const failed = await relayLinkDataRequest(new Request(url, { method: "POST", body: "{}" }), target, { tunnel });
  expect(await failed.json()).toMatchObject({ code: "link_relay_auth_failed" });
  const child = startChild(target.tunnelPort, { keyId: apiKeyId, linkId, secret: admissionKey }, { websocket: { ready: () => true } });
  cleanup.push(() => child.stop(true));
  const retry = rawUpgrade(child.port!);
  try { expect((await retry.answer).status).toBe(503); } finally { retry.socket.destroy(); }
  state.offline = false;
  state.badListener = true;
  expect(await probeLinkRelayPreflight(target)).toBe("auth_failed");
  expect(state.data).toBe(0);
  state.badListener = false;
  state.raw = null;
  expect(await probeLinkRelayPreflight(target)).toBe("ok");
  expect(linkAuthNegotiation.refused(linkId, apiKeyId)).toBe(false);
  const recovered = rawUpgrade(child.port!);
  try { expect((await recovered.answer).status).toBe(426); } finally { recovered.socket.destroy(); }
});

test("TS and Rust share a proof vector and inclusive 8/64/80 limits", () => {
  const fingerprint = "aa".repeat(32), nonce = "bb".repeat(32);
  const vector = "future/1;req,relay-auth/2";
  expect(linkCapabilityProof(fingerprint, apiKeyId, linkId, nonce, vector))
    .toBe("7fd6aeacee03891a314ba10278fb5fb726a3913c4599c69c16f00dbeeae7cd2b");
  expect(validLinkOffer(Array.from({ length: 8 }, (_, i) => "relay-auth/" + (i + 1)).join(","))).toBe(true);
  const long = Array.from({ length: 8 }, (_, i) => "relay-auth/" + "9".repeat(68) + i).join(",");
  expect(validLinkOffer(long)).toBe(true);
  expect(validLinkOffer(long + ",relay-auth/2")).toBe(false);
  for (const bad of ["relay-auth/2,", "relay-auth/2,relay-auth/2", "other/2", "relay-auth/0"]) expect(validLinkOffer(bad)).toBe(false);
  const ids = Array.from({ length: 64 }, (_, i) => String(i).padStart(80, "0"));
  const raw = ids.map(id => id + ";req").join(",");
  const identity = { fingerprint: fp, keyId: apiKeyId, linkId, nonce };
  const lines = [caps, raw, proof, sign(nonce, raw)];
  expect(verifiedLinkCapabilities(identity, lines, ids)).toEqual(ids);
  for (const duplicate of [[caps.toUpperCase(), raw], [proof.toUpperCase(), lines[3]!]]) {
    expect(verifiedLinkCapabilities(identity, [...lines, ...duplicate], ids)).toBeNull();
  }
  expect(verifiedLinkCapabilities({ ...identity, nonce: "cc".repeat(32) }, lines, ids)).toBeNull();
  expect(verifiedLinkCapabilities(identity, [caps, raw], ids)).toBeNull();
});

test("auth upgrade waits for another verified socket and cannot cross a key, restart, reconnect or late reply", () => {
  const v2 = "relay-auth/2", v3 = "relay-auth/3", both = [v3, v2];
  const book = createLinkAuthNegotiation(both);
  const begin = (key = apiKeyId) => book.begin(linkId, key);
  expect(begin()("home:1", both)).toBe(v2);
  expect(begin()("home:1", both)).toBe(v3);
  const delayed = begin();
  expect(begin()("swap:1", both)).toBe(v2);
  expect(delayed("home:1", both)).toBe(v2);
  expect(begin()("swap:1", both)).toBe(v3);
  expect(begin()("swap:2", both)).toBe(v2);
  expect(begin()(undefined, both)).toBe(v2);
  expect(begin()("swap:2", both)).toBe(v2);
  expect(begin("rotated")("swap:2", both)).toBe(v2);
  expect(begin("rotated")("swap:2", null)).toBe(v2);
  expect(begin("rotated")("swap:2", both)).toBe(v2);
  begin("rotated"); // rejected challenge never reaches its continuation
  expect(begin("rotated")("swap:2", both)).toBe(v2);
  expect(begin("rotated")("swap:2", [v2])).toBe(v2);
  expect(begin("rotated")("swap:2", both)).toBe(v2);
});

test("legacy peer self-report omits new optional IDs and unknown fields cannot replace known facts", () => {
  expect(linkChildReportFeatures([zstd, "relay-auth/2", "future/1"])).toEqual(["relay-auth/2"]);
  const headers = new Headers({ "x-opencodex-link-peer-version": "4.0.0", "x-opencodex-link-peer-features": "relay-auth/2",
    "x-opencodex-link-peer-next": "future" });
  expect(parseLinkPeerReport(headers)).toEqual({ reported: true, version: "4.0.0", features: ["relay-auth/2"] });
  headers.set("x-opencodex-link-peer-version", "invalid");
  expect(parseLinkPeerReport(headers).version).toBeNull();
});

test("Home swap during overlapping preflights cannot restore an earlier generation", async () => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let count = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const nonce = new URL(req.url).searchParams.get("nonce")!;
    const generation = ++count === 1 ? "old:1" : "new:1";
    if (generation === "old:1") { started.resolve(); await release.promise; }
    return new Response(null, { status: 204, headers: {
      "x-opencodex-link-proof": linkRelayProof(fp, "listener", apiKeyId, linkId, nonce)!,
      "x-opencodex-link-connection": generation,
      "x-opencodex-link-connection-proof": linkConnectionProof(fp, apiKeyId, linkId, nonce, generation)!,
      [caps]: zstd, [proof]: sign(nonce, zstd),
    } });
  } });
  cleanup.push(() => server.stop(true));
  const target = { tunnelPort: server.port!, admissionKey, apiKeyId, linkId };
  const first = probeLinkRelayPreflight(target);
  try {
    await started.promise;
    expect(await probeLinkRelayPreflight(target)).toBe("ok");
  } finally { release.resolve(); }
  expect(await first).toBe("ok");
  expect(verifiedHomeConnection(linkId)).toBe("new:1");
});

test("a warm zstd hint never sends coded bytes on an unsigned or tampered connection", async () => {
  const { state, target, url } = await home();
  expect(await probeLinkRelayPreflight(target)).toBe("ok");
  const body = JSON.stringify({ input: "restart while sending a turn ".repeat(175) });
  for (const raw of [zstd, null, zstd]) {
    state.raw = raw;
    state.flip = state.data === 2;
    const response = await relayLinkDataRequest(new Request(url, { method: "POST", body,
      headers: { "content-type": "application/json", "content-length": String(body.length) } }), target, { tunnel: HOME_INITIATED_LINK_TUNNEL });
    expect(await response.text()).toBe("ok");
  }
  expect(state.encodings).toEqual(["zstd", undefined, undefined]);
});
