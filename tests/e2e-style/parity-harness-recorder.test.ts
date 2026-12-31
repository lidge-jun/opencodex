import { expect, test } from "bun:test";
import { createServer, request, type IncomingMessage } from "node:http";
import { configuredOutboundFetch, ExplicitProxyExemptedError } from "../../src/lib/proxy-env";
import { recordSchema, type ParityRecord } from "../../native/ocx-e2e/schema";
import { saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import { createResponsesPassthroughAdapter } from "../../src/adapters/openai-responses/passthrough";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { physicalSendGuardInit, sendWithConnectionPolicy } from "../../src/server/responses/http-send";
import { bindUpstreamRequestCompressionConfig } from "../../src/server/responses/request-compression";
import type { OcxConfig } from "../../src/types";
import { ownedServiceHomeInspection } from "../helpers/owned-service-home-inspection";
import { createTempHome } from "../helpers/temp-home";
import { repoPath } from "../helpers/repo-root";
import * as api from "../../src/server/responses/pre-send";
import { checkpoints, editFingerprint, recordPreSend } from "../helpers/parity-pre-send";

const edits = ["up.edit.history", "up.edit.pairing", "up.edit.destination", "up.edit.tools", "up.edit.compaction", "up.edit.finalize"] as const;
const secrets = {
  admin: "ocx_admin_" + "A".repeat(43), primary: "planted-provider-key",
  alternate: "planted-other-key", oauth: "planted-oauth-value", cookie: "planted-session-value",
};
const identity = {
  runId: "synthetic", caseId: "formats.send", engine: "ts", platform: "linux", startedAt: "2026-12-28T00:00:00.000Z",
  commit: "a".repeat(40), dirty: false, binarySha256: null, toolchain: "bun", harnessHash: "0123456789abcdef", fixtureHash: null,
} as const;
// Injected executors are one synthetic upstream on a single fixture connection.
const peer = { upstream: "fixture", connection: "fixture-connection" };
const endpoint = "https://chatgpt.com/backend-api/codex/responses";
const reply = Object.assign(async () => new Response("ok"), { preconnect: fetch.preconnect });

/** IncomingMessage.rawHeaders alternates names and values, including repeated lines. */
function pairHeaders(raw: readonly string[]): [string, string][] {
  if (raw.length % 2 !== 0) throw new Error("Incomplete HTTP header pair");
  const pairs: [string, string][] = [];
  for (let i = 0; i < raw.length; i += 2) pairs.push([raw[i]!, raw[i + 1]!]);
  return pairs;
}

function payloads(record: ParityRecord, kind: "upstream.request" | "client.read"): Buffer[] {
  return record.flatMap(event => {
    if (event.kind !== kind) return [];
    const raw = event.kind === "client.read" ? event.bytes : event.body;
    if (!("base64" in raw)) throw new Error("expected inline bytes");
    return [Buffer.from(raw.base64, "base64")];
  });
}

test("fixed translation order and privacy-safe PH-05 fingerprints", () => {
  expect([...checkpoints]).toEqual(["in.body", "in.parsed", "route.selected", ...edits,
    "up.request", "up.events", "down.events", "usage.row", "state.diff", "end.settle"]);
  expect(editFingerprint("up.edit.tools", { tools: [{ parameters: { properties: { privateName: 4 } } }] },
    { tools: [{ parameters: { properties: { privateName: 5 } } }] }))
    .toEqual(["up.edit.tools|/tools/*/parameters/properties/?|0|0|value"]);
});

test("pre-send observation is off by default, exclusive and unavailable to an ordinary Bun entrypoint", async () => {
  expect(api.preSend).toBeUndefined();
  const run = recordPreSend(secrets, identity);
  try {
    expect(() => recordPreSend(secrets, identity)).toThrow();
  } finally { run.stop(); }
  expect(api.preSend).toBeUndefined();
  await sendWithConnectionPolicy(reply, endpoint, { method: "POST", body: "{}" });
  expect(run.finish().record.map(event => event.kind)).toEqual(["run.start", "run.end"]);
  const code = 'import { installPreSendForTests } from ' + JSON.stringify(repoPath("src/server/responses/pre-send.ts"))
    + '; installPreSendForTests({});';
  const child = Bun.spawnSync([process.execPath, "-e", code], { env: { ...process.env, NODE_ENV: "test" } });
  expect(child.exitCode).not.toBe(0);
  expect(child.stderr.toString()).toContain("requires a Bun test");
});

test("physical HTTP recording follows compression, ignores nested passes and excludes aborted sends", async () => {
  const run = recordPreSend(secrets, identity);
  const body = JSON.stringify({ input: "élan".repeat(500) });
  let sent: Buffer | undefined;
  const execute = (async (_url, init) => {
    sent = Buffer.from(init!.body as Uint8Array);
    return new Response("ok");
  }) as typeof fetch;
  const nested = ((url, init) => sendWithConnectionPolicy(execute, url, init)) as typeof fetch;
  bindUpstreamRequestCompressionConfig({ upstreamRequestCompression: "zstd" });
  try {
    await expect(sendWithConnectionPolicy(reply, endpoint, { method: "POST", body, signal: AbortSignal.abort() })).rejects.toThrow();
    await sendWithConnectionPolicy(nested, endpoint, { method: "POST", body });
    const { record } = run.finish([peer]);
    expect(sent!.subarray(0, 4).toString("hex")).toBe("28b52ffd");
    expect(payloads(record, "upstream.request")).toEqual([sent!]);
    expect(record.find(event => event.kind === "upstream.request")!.headers).toContainEqual(["content-encoding", "zstd"]);
  } finally { run.stop(); bindUpstreamRequestCompressionConfig(null); }
});

test("planted credentials never appear in output, even inside edits, encoded bytes and split SSE", async () => {
  const run = recordPreSend(secrets, identity);
  try {
    const { preSend } = api;
    preSend!.edit("up.edit.history", { input: secrets.admin });
    const body = JSON.stringify({ input: secrets.oauth, api_key: secrets.primary });
    for (const key of [secrets.primary, secrets.alternate, "unrecognized"]) {
      await sendWithConnectionPolicy(reply, endpoint + "?access_token=" + secrets.oauth, {
        method: "POST", body, headers: { authorization: "Bearer " + key, cookie: "sid=" + secrets.cookie,
          "x-api-key": secrets.primary, "x-opencodex-api-key": secrets.admin },
      });
    }
    const wire = "data: " + JSON.stringify({ delta: secrets.cookie }) + "\n\n";
    const response = preSend!.client(new Response(new ReadableStream({
      start(c) { for (const byte of Buffer.from(wire)) c.enqueue(Uint8Array.of(byte)); c.close(); },
    }), { headers: { "content-type": "text/event-stream", "set-cookie": secrets.cookie } }));
    const client = run.clientHead("HTTP/1.1 200 OK", [...response.headers]);
    const delivered = await response.text();
    expect(delivered).toBe(wire);
    client.read(Buffer.from(delivered));
    client.close("complete");
    const result = run.finish([peer, peer, peer]);
    expect(result.emissions[0]!.chunks).toEqual([]);
    const { record } = result;
    expect(recordSchema.parse(record).at(-1)).toMatchObject({ outcome: "harness-error" });
    expect(record.filter(event => event.kind === "upstream.request").map(event => event.credential))
      .toEqual(["primary", "alternate", null]);
    expect(result.builds[0]![0]!.body).toBeNull();
    expect(payloads(record, "client.read")).toEqual([]);
    const all = JSON.stringify(result) + Buffer.concat(payloads(record, "upstream.request")).toString()
      + Buffer.concat(payloads(record, "client.read")).toString();
    for (const planted of Object.values(secrets)) expect(all.includes(planted)).toBe(false);
  } finally { run.stop(); }
});

test("real Responses turns record each edit group and the exact HTTP bytes on both sides", async () => {
  const home = createTempHome();
  const received: Buffer[] = [];
  const delivered: Buffer<ArrayBuffer>[] = [];
  const reads: Buffer[] = [];
  const connections = new Map<number, string>();
  const peers: (typeof peer)[] = [];
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req, server) {
    // One listener and one loopback address. The remote port distinguishes the open peers.
    const port = server.requestIP(req)?.port;
    if (!port) throw new Error("No upstream peer");
    if (!connections.has(port)) connections.set(port, "socket-" + connections.size);
    peers.push({ upstream: "fixture", connection: connections.get(port)! });
    received.push(Buffer.from(await req.arrayBuffer()));
    const response = { id: "resp_parity", object: "response", model: "probe", status: "completed",
      output: [{ id: "msg_parity", type: "message", role: "assistant", status: "completed",
        content: [{ type: "output_text", text: "héllo", annotations: [] }] }] };
    if (!JSON.parse(received.at(-1)!.toString()).stream) return Response.json(response);
    const frame = { type: "response.completed", response };
    return new Response("event: response.completed\r\ndata: " + JSON.stringify(frame) + "\r\n\r\ndata: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } });
  } });
  let proxy: ReturnType<typeof startServer> | undefined;
  const run = recordPreSend(secrets, identity);
  try {
    saveConfig({ port: 0, defaultProvider: "fixture", clientIntegrations: { codex: false },
      providers: { fixture: { adapter: "openai-responses", authMode: "key", apiKey: secrets.primary,
        baseUrl: "http://127.0.0.1:" + upstream.port + "/v1", allowPrivateNetwork: true, proxy: "direct",
        models: ["probe"], upstreamWebsocket: false, statelessResponses: true } } } as OcxConfig);
    proxy = startServer(0, { inspectNativeCodexOwnership: ownedServiceHomeInspection("parity recorder") });
    const statusLines: string[] = [];
    for (const stream of [true, false]) {
      const url = new URL("/v1/responses", proxy.url);
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = request(url, { method: "POST", headers: { "content-type": "application/json" } }, resolve);
        req.on("error", reject);
        req.end(JSON.stringify({ model: "fixture/probe", input: "test", store: true, stream }));
      });
      expect(response.statusCode).toBe(200);
      statusLines.push(`HTTP/${response.httpVersion} ${response.statusCode} ${response.statusMessage}`);
      const client = run.clientHead(statusLines.at(-1)!, pairHeaders(response.rawHeaders));
      const chunks: Buffer[] = [];
      try {
        for await (const chunk of response) {
          client.read(chunk);
          chunks.push(chunk);
          reads.push(chunk);
        }
      } finally {
        client.close(response.complete ? "complete" : "reset");
      }
      delivered.push(Buffer.concat(chunks));
    }
    const result = run.finish(peers);
    const { record, builds } = result;
    expect(record.filter(event => event.kind === "client.head").map(event => event.statusLine)).toEqual(statusLines);
    expect(recordSchema.parse(record).at(-1)).toMatchObject({ outcome: "completed" });
    expect(result.stages).toEqual([...edits, "up.request", "down.events", ...edits, "up.request", "down.events"]);
    expect(builds.map(build => build.map(edit => edit.stage))).toEqual([[...edits], [...edits]]);
    expect(builds[0]![0]!.body).toHaveProperty("store", true);
    expect(builds[0]![1]!.body).toHaveProperty("store", false);
    expect(builds.map(build => JSON.stringify(build.at(-1)!.body))).toEqual(received.map(body => body.toString()));
    expect(received).toHaveLength(2);
    expect(record.filter(event => event.kind === "upstream.request").map(({ upstream, connection }) => ({ upstream, connection })))
      .toEqual(peers);
    expect(payloads(record, "upstream.request")).toEqual(received);
    expect(record.filter(event => event.kind === "upstream.request").map(event => event.credential)).toEqual(["primary", "primary"]);
    expect(payloads(record, "client.read")).toEqual(reads);
    expect(result.emissions.map(emission => Buffer.concat(emission.chunks.map(chunk => Buffer.from(chunk.bytes.base64, "base64")))))
      .toEqual(delivered);
    expect(record.filter(event => event.kind === "client.event").map(event => event.type)).toContain("response.completed");
    expect(JSON.stringify(result)).not.toContain(secrets.primary);
  } finally {
    run.stop();
    try { await proxy?.stop(true); } finally { await upstream.stop(true); await home.removeAfterBackgroundWork(); }
  }
});

test("withholding a compressed body alone prevents a successful parity result", async () => {
  const run = recordPreSend(secrets, identity);
  bindUpstreamRequestCompressionConfig({ upstreamRequestCompression: "zstd" });
  try {
    await sendWithConnectionPolicy(reply, endpoint, {
      method: "POST", body: JSON.stringify({ input: secrets.oauth.repeat(100) }),
    });
    const { record } = run.finish([peer]);
    expect(record.at(-1)).toMatchObject({ outcome: "harness-error" });
    expect(payloads(record, "upstream.request")).toEqual([Buffer.alloc(0)]);
  } finally { run.stop(); bindUpstreamRequestCompressionConfig(null); }
});

test("client observation preserves split UTF-8 reads, offsets, cancellation and errors", async () => {
  const run = recordPreSend(secrets, identity);
  const headers = { "content-type": "text/event-stream" };
  const bytes = Buffer.from('event: response.output_text.delta\ndata: {"delta":"雪"}\n\ndata: [DONE]\n\n');
  const split = bytes.indexOf("雪") + 1;
  const chunks = [bytes.subarray(0, split), bytes.subarray(split)];
  try {
    const tapped = api.preSend!.client(new Response(new ReadableStream({
      start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close(); },
    }), { headers }));
    const first = run.clientHead("HTTP/1.1 200 OK", [...tapped.headers]);
    const received = Buffer.from(await tapped.arrayBuffer());
    expect(received).toEqual(bytes);
    first.read(received.subarray(0, split));
    first.read(received.subarray(split));
    first.close("complete");
    let cancelled: unknown;
    const waiting = api.preSend!.client(new Response(new ReadableStream({
      cancel(reason) { cancelled = reason; },
    }), { headers }));
    const second = run.clientHead("HTTP/1.1 200 OK", [...waiting.headers]);
    await waiting.body!.cancel("stop");
    second.close("client-abort");
    expect(cancelled).toBe("stop");
    const failed = api.preSend!.client(new Response(new ReadableStream({
      pull(controller) { controller.error(new Error("interrupted")); },
    }), { headers }));
    const third = run.clientHead("HTTP/1.1 200 OK", [...failed.headers]);
    await expect(failed.text()).rejects.toThrow("interrupted");
    third.close("reset");
    const { record } = run.finish();
    expect(payloads(record, "client.read")).toEqual(chunks);
    expect(record.filter(event => event.kind === "client.read").map(event => event.offset)).toEqual([0, split]);
    expect(record.filter(event => event.kind === "client.closed").map(event => event.reason))
      .toEqual(["complete", "client-abort", "reset"]);
    expect(record.at(-1)).toMatchObject({ outcome: "harness-error" });
  } finally { run.stop(); }
});

test("a transport refusal after the pre-send tap cannot yield a completed request", async () => {
  const previous = process.env.NO_PROXY;
  const run = recordPreSend(secrets, identity);
  let sent = false;
  try {
    process.env.NO_PROXY = "fixture.invalid";
    const transport = Object.assign((input: RequestInfo | URL, init?: RequestInit) =>
      configuredOutboundFetch(input, init, Object.assign(async () => {
        sent = true;
        return new Response("unexpected");
      }, { preconnect: fetch.preconnect })), { preconnect: fetch.preconnect });
    const init = { method: "POST", body: "{}", proxy: "http://proxy.invalid" };
    await expect(sendWithConnectionPolicy(transport, "https://fixture.invalid/v1/responses", init))
      .rejects.toBeInstanceOf(ExplicitProxyExemptedError);
    expect(sent).toBe(false);
    const { record } = run.finish();
    expect(record.at(-1)).toMatchObject({ outcome: "harness-error" });
    expect(payloads(record, "upstream.request")).toEqual([]);
  } finally {
    run.stop();
    if (previous === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = previous;
  }
});

test("pre-send responses require a matching status line from the client", async () => {
  for (const lines of [[], ["HTTP/1.1 201 Created"], ["HTTP/1.1 200 " + secrets.cookie], ["HTTP/1.0 200 Custom"]]) {
    const run = recordPreSend(secrets, identity);
    try {
      const response = api.preSend!.client(Response.json({ ok: true }));
      const bytes = Buffer.from(await response.arrayBuffer());
      const finish = () => {
        if (lines[0]) {
          const client = run.clientHead(lines[0], [...response.headers]);
          client.read(bytes);
          client.close("complete");
        }
        return run.finish();
      };
      if (lines[0] === "HTTP/1.0 200 Custom") {
        const { record } = finish();
        expect(record.find(event => event.kind === "client.head")!.statusLine).toBe(lines[0]!);
      } else {
        expect(finish).toThrow();
      }
    } finally { run.stop(); }
  }
});

test("a complete passthrough build refused before the send tap cannot borrow another dispatch", async () => {
  const run = recordPreSend(secrets, identity);
  const budget = createTranslatorBudget();
  try {
    const adapter = createResponsesPassthroughAdapter({
      adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward",
    });
    const built = await adapter.buildRequest({
      modelId: "probe", context: { messages: [] }, stream: true, options: {},
      _rawBody: { model: "probe", input: "guarded" },
    }, { headers: new Headers(), translatorBudget: budget });
    try {
      const guard = physicalSendGuardInit(() => { throw new Error("send refused"); });
      expect(() => sendWithConnectionPolicy(reply, built.url, { method: built.method, body: built.body, ...guard }))
        .toThrow("send refused");
      // A second sender can issue the same exact POST, without owning the refused build.
      await sendWithConnectionPolicy(reply, built.url, { method: built.method, body: built.body, headers: { ...built.headers } });
      const { record, builds } = run.finish([peer]);
      expect(builds[0]!.map(edit => edit.stage)).toEqual([...edits]);
      expect(payloads(record, "upstream.request")).toEqual([Buffer.from(built.body)]);
      expect(record.at(-1)).toMatchObject({ outcome: "harness-error" });
    } finally { built.releaseBodyObservation?.(); }
  } finally { run.stop(); budget.dispose(); }
});

test("client reads retain their timing and boundaries independently of the pre-send stream", async () => {
  const run = recordPreSend(secrets, identity);
  try {
    const first = Buffer.from('data: {"type":"response.output_text.delta","delta":"hi"}\n\n');
    const last = Buffer.from("data: [DONE]\n\n");
    const wire = Buffer.concat([first, last]);
    const response = api.preSend!.client(new Response(wire, { headers: { "content-type": "text/event-stream" } }));
    expect(Buffer.from(await response.arrayBuffer())).toEqual(wire);
    const client = run.clientHead("HTTP/1.1 200 OK", [...response.headers]);
    client.read(first);
    await sendWithConnectionPolicy(reply, endpoint, { method: "POST", body: "{}" });
    client.read(last);
    client.close("complete");
    const { record, emissions } = run.finish([peer]);
    expect(emissions[0]!.chunks).toHaveLength(1);
    expect(payloads(record, "client.read")).toEqual([first, last]);
    expect(record.map(event => event.kind)).toEqual(["run.start", "client.head", "client.read", "client.event",
      "upstream.request", "client.read", "client.event", "client.closed", "run.end"]);
    expect(record[3]).toMatchObject({ type: "response.output_text.delta" });
    expect(record[2]!.tMonoNs).toBeLessThan(record[4]!.tMonoNs);
    expect(record[4]!.tMonoNs).toBeLessThan(record[5]!.tMonoNs);
  } finally { run.stop(); }
});

test("client disconnect after server completion cannot be counted as a complete delivery", async () => {
  const run = recordPreSend(secrets, identity);
  try {
    const response = api.preSend!.client(Response.json({ ok: true }));
    await response.text();
    const client = run.clientHead("HTTP/1.1 200 OK", [...response.headers]);
    client.close("client-abort");
    const { record } = run.finish();
    expect(record.at(-2)).toMatchObject({ kind: "client.closed", reason: "client-abort" });
    expect(record.at(-1)).toMatchObject({ outcome: "harness-error" });
  } finally { run.stop(); }
});

test("divergent client bytes cannot release unsafe pre-send chunks", async () => {
  const run = recordPreSend(secrets, identity);
  try {
    const response = api.preSend!.client(Response.json({ value: secrets.admin }));
    await response.text();
    const client = run.clientHead("HTTP/1.1 200 OK", [...response.headers]);
    client.read(Buffer.from('{"value":"different"}'));
    client.close("complete");
    const result = run.finish();
    expect(result.record.at(-1)).toMatchObject({ outcome: "harness-error" });
    expect(result.emissions[0]!.chunks).toEqual([]);
    expect(payloads(result.record, "client.read")).toEqual([]);
  } finally { run.stop(); }
});

test("recorded upstream targets include safe queries and preserve connection reuse", async () => {
  const run = recordPreSend(secrets, identity);
  try {
    for (const version of ["1", "2"]) {
      await sendWithConnectionPolicy(reply, endpoint + "?version=" + version + "&part=a%2Fb#local", { method: "POST", body: "{}" });
    }
    const { record } = run.finish([peer, peer]);
    const requests = record.filter(event => event.kind === "upstream.request");
    expect(requests.map(request => request.path)).toEqual([
      "/backend-api/codex/responses?version=1&part=a%2Fb", "/backend-api/codex/responses?version=2&part=a%2Fb",
    ]);
    expect(requests.map(request => request.connection)).toEqual([peer.connection, peer.connection]);
    expect(record.at(-1)).toMatchObject({ outcome: "completed" });
  } finally { run.stop(); }
});

test("confirmed sends require observed upstream connection evidence", async () => {
  const run = recordPreSend(secrets, identity);
  try {
    await sendWithConnectionPolicy(reply, endpoint, { method: "POST", body: "{}" });
    expect(() => run.finish()).toThrow("upstream connection");
  } finally { run.stop(); }
});

test("client head preserves separate HTTP header lines and masks each credential", async () => {
  const run = recordPreSend(secrets, identity);
  const server = createServer(async (_req, res) => {
    const tapped = api.preSend!.client(Response.json({ ok: true }));
    res.setHeader("Content-Type", "application/json");
    res.setHeader("X-Example", ["a", "b"]);
    res.setHeader("Set-Cookie", ["sid=" + secrets.cookie, "other=" + secrets.oauth]);
    res.end(await tapped.text());
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP address");
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      request({ hostname: "127.0.0.1", port: address.port, agent: false }, resolve).on("error", reject).end();
    });
    const head = run.clientHead(`HTTP/${response.httpVersion} ${response.statusCode} ${response.statusMessage}`,
      pairHeaders(response.rawHeaders));
    for await (const chunk of response) head.read(chunk);
    head.close(response.complete ? "complete" : "reset");
    const { record } = run.finish();
    const pairs = record.find(event => event.kind === "client.head")!.headers;
    const values = (name: string) => pairs.filter(([key]) => key.toLowerCase() === name).map(([, value]) => value);
    expect(values("x-example")).toEqual(["a", "b"]);
    expect(values("set-cookie")).toEqual(["[REDACTED]", "[REDACTED]"]);
    expect(record.at(-1)).toMatchObject({ outcome: "completed" });
  } finally {
    run.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
