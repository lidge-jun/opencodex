import { afterEach, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { downloadClientCatalog } from "../../src/client/hub-client";
import { linkBoundFetch } from "../../src/client/link-home";
import { forgetLinkHomeFeaturesForTests } from "../../src/client/link-home-features";
import { HOME_INITIATED_LINK_TUNNEL, relayLinkDataRequest } from "../../src/client/link-relay";
import { forgetLinkWebsocketAdvertisementsForTests } from "../../src/client/link-ws-advertisement";
import { createLinkRelaySessions } from "../../src/server/index/link-relay-sessions";
import { serviceApiTokenFingerprint } from "../../src/lib/service-secrets";
import { LINK_RELAY_AUTH_PATH } from "../../src/link/relay-auth";
import { LINK_REQUEST_ZSTD_FEATURE } from "../../src/link/request-compression";
import { providerPersistentMessages } from "../../src/config/provider-persistent";
import { startStandinHome, standinIdentity } from "../fixtures/link-ws-standin-home";
import { childConnection, CodexSocket, startChild } from "../helpers/link-ws-child";

const selector = "lab/claude-opus-5-6";
const declaration = "x-opencodex-link-persistent";
const proof = declaration + "-proof";
const metadata = "x-codex-turn-metadata";
const summary = { request_kind: "compaction", compaction: { implementation: "responses_compaction_v2" } };
const mode = (text: string) => ({ role: "developer", content: [{ type: "input_text", text: "<persistent_mode>\n" + text + "\n</persistent_mode>" }] });
const ours = mode("OpenCodex Persistent (proxy-managed, high effort)");
const theirs = mode("Keep working until the task is complete.");
const native = "gpt-6.3-astra";
const modelMessages = providerPersistentMessages({ effort: "medium", budgetSeconds: 1800, maxRequests: 8, maxInputBytes: 4194304, maxOutputTokens: 8192, maxContinuations: 2 });
const catalog = { models: [
  { slug: selector, model_messages: modelMessages, supported_reasoning_levels: [{ effort: "medium" }, { effort: "persistent" }] },
  { slug: native, supported_reasoning_levels: [{ effort: "high" }, { effort: "persistent" }] },
] };

type Answer = "modern" | "absent" | "duplicate" | "invalid" | "previous" | "revoked";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  forgetLinkHomeFeaturesForTests();
  forgetLinkWebsocketAdvertisementsForTests();
});

function setup() {
  const identity = standinIdentity();
  const { keyId, linkId, secret } = identity;
  const fp = serviceApiTokenFingerprint(secret);
  let mode: Answer = "modern";
  const sessions = createLinkRelaySessions({
    fingerprints: () => mode === "revoked" ? [] : [fp],
    homeFeatures: () => [LINK_REQUEST_ZSTD_FEATURE],
  });
  const calls: { text: string; internal: boolean }[] = [];
  const answers: boolean[] = [];
  let last = "";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, async fetch(req, server) {
      const url = new URL(req.url);
      const response = await sessions.dispatch(req, server, async data => {
        if (url.pathname === "/v1/catalog") return Response.json(catalog);
        const wire = new Uint8Array(await data.arrayBuffer());
        calls.push({ text: new TextDecoder().decode(data.headers.get("content-encoding") ? Bun.zstdDecompressSync(wire) : wire),
          internal: [declaration, proof, "x-opencodex-link-response-cancel"].some(h => data.headers.has(h)) });
        return Response.json({ ok: true });
      });
      if (url.pathname !== LINK_RELAY_AUTH_PATH || response.status !== 204) return response;
      const expected = createHmac("sha256", Buffer.from(fp, "hex"))
        .update(["opencodex-link-persistent-v1", keyId, linkId, url.searchParams.get("nonce")].join("\0")).digest("hex");
      answers.push(req.headers.get(declaration) === "1" && response.headers.get(proof) === expected);
      if (mode === "absent") response.headers.delete(proof);
      if (mode === "duplicate") response.headers.append(proof, expected);
      if (mode === "previous") response.headers.set(proof, last);
      if (mode === "invalid") response.headers.set(proof, "a".repeat(64));
      last = expected;
      return response;
    },
  });
  cleanups.push(async () => { sessions.abortReservations(); await server.stop(true); });
  const port = server.port!;
  const target = { tunnelPort: port, linkId, apiKeyId: keyId, admissionKey: secret };
  const fetchImpl = linkBoundFetch(childConnection(port, identity), secret);
  const download = () => downloadClientCatalog("http://127.0.0.1:" + port, secret, { fetchImpl });
  async function send(header: object | undefined, text: string, encoded = false, path = "/v1/responses", uploading?: () => void) {
    const bytes = new TextEncoder().encode(text);
    const wire = encoded ? new Uint8Array(Bun.zstdCompressSync(bytes)) : bytes;
    const chunks = [wire.subarray(0, 8), wire.subarray(8)];
    const body = uploading ? new ReadableStream({ pull(upload) {
      if (chunks.length === 1) uploading();
      upload.enqueue(chunks.shift()!);
      if (!chunks.length) upload.close();
    } }, { highWaterMark: 0 }) : wire;
    const req = new Request("http://127.0.0.1" + path, {
      method: "POST", body, headers: {
        ...(header && { [metadata]: JSON.stringify(header) }), "content-type": "application/json",
        "content-length": String(wire.byteLength), ...(encoded && { "content-encoding": "zstd" }),
        [declaration]: "1", [proof]: "a".repeat(64), "x-opencodex-link-response-cancel": "1",
      },
    });
    const response = await relayLinkDataRequest(req, target, { tunnel: HOME_INITIATED_LINK_TUNNEL });
    const answer = await response.json() as { code?: string; error?: { code: string } };
    return { status: response.status, retry: response.headers.get("x-should-retry"), code: answer.error?.code ?? answer.code };
  }
  return { calls, answers, download, send, state: (answer: Answer) => { mode = answer; } };
}

const turn = (model: string, effort: string) => ({ request_kind: "turn", model, reasoning_effort: effort === "disabled" ? "persistent" : effort });
const task = (model: string, effort: string, input = [ours]) => ({ type: "response.create", model, reasoning: { effort }, input });
const refused = { status: 400, retry: "false", code: "provider_persistent_stopped" };

test("a Home without a fresh support proof gets no Persistent turn or summary, and a fixed effort still passes unchanged", async () => {
  for (const state of ["absent", "duplicate", "invalid", "previous"] as const) {
    const h = setup();
    const persistent = JSON.stringify(task(selector, "disabled"));
    expect((await h.send(turn(selector, "disabled"), persistent)).status, state).toBe(200);
    h.state(state);
    expect(await h.send(turn(selector, "disabled"), persistent), state).toEqual(refused);
    expect(await h.send(turn("kimi/kimi-k2.7", "persistent"), JSON.stringify(task("kimi/kimi-k2.7", "persistent")), true), state).toEqual(refused);
    expect(await h.send(summary, persistent), state).toEqual(refused);
    expect(h.calls, state).toHaveLength(1);
    const fixed = JSON.stringify(task(selector, "high"));
    const moved = JSON.stringify(task(native, "disabled", [ours, theirs]));
    expect((await h.send(turn(selector, "high"), fixed)).status, state).toBe(200);
    expect((await h.send(turn(native, "disabled"), moved)).status, state).toBe(200);
    h.state("modern");
    expect((await h.send(summary, persistent, true)).status, state).toBe(200);
    expect(h.calls, state).toEqual([persistent, fixed, moved, persistent].map(text => ({ text, internal: false })));
    expect(h.answers, state).not.toContain(false);
  }
  const slow = setup();
  slow.state("absent");
  const moved = JSON.stringify(task(native, "disabled", [ours, theirs]));
  const clocks = [spyOn(performance, "now"), spyOn(Date, "now")];
  const later = clocks.map(clock => clock() + 6_000);
  try {
    expect((await slow.send(turn(native, "disabled"), moved, false, "/v1/responses", () => {
      expect(slow.answers).toEqual([true]);
      clocks.forEach((clock, index) => clock.mockReturnValue(later[index]!));
    })).status).toBe(200);
  } finally { for (const clock of clocks) clock.mockRestore(); }
  expect(slow.answers).toEqual([true, true]);
  expect(slow.calls).toEqual([{ text: moved, internal: false }]);
});

test("an unreadable body is refused only for a turn whose own header selects Persistent on a routed model", async () => {
  const h = setup();
  h.state("absent");
  const stale = JSON.stringify(task(selector, "disabled"));
  const broken = stale.slice(0, -1);
  expect(await h.send(turn(selector, "persistent"), stale, true)).toEqual(refused);
  expect(await h.send(turn(selector, "persistent"), broken)).toEqual(refused);
  expect(h.calls).toHaveLength(0);
  for (const [header, text] of [[turn(selector, "medium"), stale], [turn(native, "persistent"), stale], [summary, stale], [summary, broken]] as const) {
    expect((await h.send(header, text, text === stale)).status).toBe(200);
  }
  expect((await h.send(undefined, stale, true, "/v1/responses/compact")).status).toBe(200);
  expect(h.calls).toHaveLength(5);
});

test("installing a catalog drops only our offer without a fresh proof, and a revoked link is an error", async () => {
  const h = setup();
  for (const state of ["modern", "absent", "previous", "modern"] as const) {
    h.state(state);
    const [routed, own] = JSON.parse((await h.download()).body).models;
    expect(own).toEqual(catalog.models[1]);
    expect(routed).toEqual(state === "modern" ? catalog.models[0] : { slug: selector, supported_reasoning_levels: [{ effort: "medium" }] });
  }
  h.state("revoked");
  await expect(h.download()).rejects.toMatchObject({ code: "catalog_unauthorized", status: 401 });
});

test("an older WebSocket Home sees fixed, native and cancel frames but no Persistent turn", async () => {
  const identity = standinIdentity();
  const home = await startStandinHome({ identity });
  cleanups.push(() => home.stop());
  const child = startChild(home.port, identity, { websocket: { ready: () => true } });
  cleanups.push(async () => { await child.stop(true); });
  const client = await CodexSocket.open(child.port!);
  cleanups.push(() => client.ws.close());
  const remote = home.sockets[0]!;
  const passed = [task(selector, "medium"), task(native, "disabled", [ours, theirs]), { ...task(selector, "disabled"), type: "response.cancel" }];
  for (const wire of passed.map(frame => JSON.stringify(frame))) {
    client.ws.send(wire);
    expect(await remote.until(frame => frame.type === "text" && frame.data === wire)).toEqual({ type: "text", data: wire });
  }
  client.ws.send(JSON.stringify(task(selector, "disabled")));
  expect((await remote.until(frame => frame.type === "close" || frame.type === "text" && !passed.some(sent => JSON.stringify(sent) === frame.data)))?.type).toBe("close");
  expect((await client.closed()).code).toBe(1008);
  expect(remote.frames.filter(frame => frame.type === "text")).toHaveLength(passed.length);
});
