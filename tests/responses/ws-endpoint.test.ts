import { readFileSync } from "node:fs";
import { describe, expect, spyOn, test } from "bun:test";
import { resolveTurnStateHandle } from "../../src/server/turn-state-handles";
import {
  buildWarmupCompletionFrames,
  pumpResponsesSseToWebSocket,
  safeResponseHeaders,
  selectForwardHeaders,
  readBoundedPrefix,
  sendResponsesJsonAsEvents,
  sendResponseToWebSocket,
  type WsData,
} from "../../src/server/ws-bridge";
import {
  MAX_WEBSOCKET_IDLE_TIMEOUT_SECONDS,
  WEBSOCKET_IDLE_TIMEOUT_SECONDS,
} from "../../src/server/index/live-sideband";
import { getDefaultConfig } from "../../src/config";
import * as bridge from "../../src/server/ws-bridge";
import { createWebsocketHandler } from "../../src/server/index/websocket-handler";
import { getActiveTurnCount } from "../../src/server/lifecycle";
import { RESPONSE_TTL_MS } from "../../src/responses/state";
import type { ServerWebSocket } from "bun";
import { relaySseWithFailedTail } from "../../src/server/relay";
import { relaySseEagerBounded } from "../../src/server/relay-eager";
import { relaySseWithBlockRewrite } from "../../src/server/sse-payload-rewrite";
import { createOutboundCredentialMask, createTerminalErrorRedactionBlockRewrite } from "../../src/server/responses/terminal-error-redaction";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { buildResponsesTransport } from "../../src/adapters/openai-responses/transport";

function mockWs(sendResult = 1): { ws: ServerWebSocket<WsData>; sent: string[] } {
  const sent: string[] = [];
  const ws = {
    readyState: 1,
    data: {} as WsData,
    send: (m: string) => { sent.push(m); return sendResult; },
  } as unknown as ServerWebSocket<WsData>;
  return { ws, sent };
}

function sseStream(frames: string[], onCancel?: () => void): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const f of frames) c.enqueue(enc.encode(f));
      c.close();
    },
    cancel() {
      onCancel?.();
    },
  });
}

describe("a response.create that fails before its turn runs", () => {
  const handler = createWebsocketHandler({ config: getDefaultConfig() } as Parameters<typeof createWebsocketHandler>[0]);
  const create = (clientMetadata?: Record<string, string>) =>
    JSON.stringify({ type: "response.create", model: "fixture/model", input: "hi", client_metadata: clientMetadata });

  const answer = async (frame: string) => {
    const turns = getActiveTurnCount();
    const { ws, sent } = mockWs();
    let finished = 0;
    ws.data = { lastModel: "before", responsesActivity: { touch() {}, beginTurn: () => () => { finished++; } } } as unknown as WsData;
    handler.message(ws, frame);
    const deadline = Date.now() + 5_000;
    while (sent.length === 0 && Date.now() < deadline) await Bun.sleep(5);
    expect({ frames: sent.length, turns: getActiveTurnCount(), finished, cancel: ws.data.cancel, dispatched: ws.data.hasDispatchedTurn, model: ws.data.lastModel })
      .toEqual({ frames: 1, turns, finished: 1, cancel: undefined, dispatched: false, model: "before" });
    return { text: sent[0]!, frame: JSON.parse(sent[0]!) as { type: string; status: number; error: Record<string, unknown> } };
  };

  test.each([
    ["x-codex-turn-metadata", "secret-\ud504\ub85c\uc81d\ud2b8"],
    ["x-codex-turn-state", "secret-\nline"],
    ["x-client-request-id", "secret-\u0000"],
  ])("%s that cannot be a header is refused with 400 and gives the turn back", async (key, value) => {
    const { text, frame } = await answer(create({ [key]: value }));
    expect(frame).toMatchObject({ type: "error", status: 400, error: { type: "invalid_request_error", code: "invalid_request" } });
    expect(frame.error.message).toContain("client_metadata." + key);
    expect(text).not.toContain("secret-");
  });

  test("the request after a refused first one keeps the headers of the handshake", async () => {
    const { ws, sent } = mockWs();
    ws.data = { headers: new Headers({ "x-codex-turn-state": "handshake-state", "x-client-request-id": "handshake-id" }) } as unknown as WsData;
    const build = bridge.buildWsTurnForwardHeaders;
    const built: Headers[] = [];
    const spy = spyOn(bridge, "buildWsTurnForwardHeaders").mockImplementation((...args) => {
      built.push(build(...args));
      throw new Error("fixture stops before the provider");
    });
    const received = async (count: number) => {
      const deadline = Date.now() + 5_000;
      while (sent.length < count && Date.now() < deadline) await Bun.sleep(5);
      return (JSON.parse(sent[count - 1]!) as { status: number }).status;
    };
    try {
      handler.message(ws, create({ "x-codex-turn-metadata": "a\nb" }));
      expect(await received(1)).toBe(400);
      handler.message(ws, create());
      expect(await received(2)).toBe(502);
      expect(built.map(headers => [headers.get("x-codex-turn-state"), headers.get("x-client-request-id")])).toEqual([["handshake-state", "handshake-id"]]);
    } finally { spy.mockRestore(); }
  });

  test("another error while the request is built stays a 502 and gives the turn back", async () => {
    const stringify = JSON.stringify;
    const frame = create();
    const spy = spyOn(JSON, "stringify").mockImplementation(((value: unknown, ...rest: []) => {
      if (value && typeof value === "object" && "model" in value && "stream" in value) throw new Error("fixture");
      return stringify(value, ...rest);
    }) as typeof JSON.stringify);
    try {
      expect((await answer(frame)).frame).toMatchObject({ type: "error", status: 502, error: { type: "proxy_error" } });
    } finally { spy.mockRestore(); }
  });

  test("a failure while the turn is set up gets a 502 and leaves nothing behind", () => {
    const turns = getActiveTurnCount();
    const { ws, sent } = mockWs();
    ws.data = { lastModel: "before", responsesActivity: { touch() {}, beginTurn() { throw new Error("fixture"); } } } as unknown as WsData;
    expect(() => handler.message(ws, create())).toThrow("fixture");
    expect(sent.map(frame => JSON.parse(frame))).toMatchObject([{ type: "error", status: 502, error: { type: "proxy_error" } }]);
    expect(sent.join()).not.toContain("fixture");
    expect({ turns: getActiveTurnCount(), dispatched: ws.data.hasDispatchedTurn, model: ws.data.lastModel, cancel: ws.data.cancel })
      .toEqual({ turns, dispatched: false, model: "before", cancel: undefined });
  });
});

describe("WS endpoint re-framer (120/132)", () => {
  test.each(["tee", "eager"] as const)("%s delivers an untyped refusal without echoing the selected credential", async mode => {
    const secret = 'fixture"chosen\\credential';
    const headers = { authorization: `Bearer ${secret}` };
    const maskCredential = createOutboundCredentialMask(headers);
    const rewrite = createTerminalErrorRedactionBlockRewrite(headers, maskCredential);
    const source = sseStream([`data: ${JSON.stringify({ error: { code: "cyber_policy", message: `blocked ${secret}` } })}\n\n`]);
    const body = mode === "tee"
      ? relaySseWithFailedTail(relaySseWithBlockRewrite(source, rewrite, createTranslatorBudget()), new AbortController(), undefined, { maskCredential })
      : relaySseEagerBounded(source, new AbortController(), {
        inspectChunk() {}, finishInspection() {}, sawTerminal: () => false, onSynthetic() {}, onClientCancel() {}, onDone() {}, rewriteBlocks: rewrite,
      }, { maskCredential });
    const { ws, sent } = mockWs();
    await pumpResponsesSseToWebSocket(ws, body);
    const messages = sent.map(frame => JSON.parse(frame));
    expect(messages.map(frame => frame.type)).toEqual(["response.failed"]);
    expect(messages[0].response.error.code).toBe("cyber_policy");
    expect(messages[0].response.error.message).toContain("[REDACTED]");
    expect(messages[0].response.error.message).not.toContain(secret);
  });
  test.each(["tee", "eager"] as const)("%s keeps no prefix of a selected credential that contains a pattern token", async mode => {
    // A pattern rule (sk-..., Bearer ...) matching inside the credential must not split it
    // before the exact mask runs, or the unpatterned prefix survives everywhere downstream.
    const secret = `${"W".repeat(80)}-sk-abcdefgHIJK`;
    const prefix = "W".repeat(40);
    const headers = { authorization: `Bearer ${secret}` };
    const maskCredential = createOutboundCredentialMask(headers);
    const rewrite = createTerminalErrorRedactionBlockRewrite(headers, maskCredential);
    const source = sseStream([`data: ${JSON.stringify({ error: { message: `echo ${secret} tail` } })}\n\n`]);
    const body = mode === "tee"
      ? relaySseWithFailedTail(relaySseWithBlockRewrite(source, rewrite, createTranslatorBudget()), new AbortController(), undefined, { maskCredential })
      : relaySseEagerBounded(source, new AbortController(), {
        inspectChunk() {}, finishInspection() {}, sawTerminal: () => false, onSynthetic() {}, onClientCancel() {}, onDone() {}, rewriteBlocks: rewrite,
      }, { maskCredential });
    const { ws, sent } = mockWs();
    const observed: string[] = [];
    await pumpResponsesSseToWebSocket(ws, body, { untilEof: true, onSsePayload: payload => observed.push(payload) });
    expect(sent.map(frame => (JSON.parse(frame) as { type?: string }).type)).toContain("response.failed");
    expect([sent.join("\n").includes(prefix), observed.join("\n").includes(prefix)]).toEqual([false, false]);
  });
  test.each(["tee", "eager"] as const)("%s never returns a quoted selected credential through an object key", async mode => {
    const secret = 'fixture"keyed\\credential';
    const headers = { authorization: `Bearer ${secret}` };
    const maskCredential = createOutboundCredentialMask(headers);
    const rewrite = createTerminalErrorRedactionBlockRewrite(headers, maskCredential);
    const source = sseStream([`data: ${JSON.stringify({ [secret]: "kept", nested: { [secret]: 1 }, error: { code: "cyber_policy", message: "blocked" } })}\n\n`]);
    const body = mode === "tee"
      ? relaySseWithFailedTail(relaySseWithBlockRewrite(source, rewrite, createTranslatorBudget()), new AbortController(), undefined, { maskCredential })
      : relaySseEagerBounded(source, new AbortController(), {
        inspectChunk() {}, finishInspection() {}, sawTerminal: () => false, onSynthetic() {}, onClientCancel() {}, onDone() {}, rewriteBlocks: rewrite,
      }, { maskCredential });
    const { ws, sent } = mockWs();
    await pumpResponsesSseToWebSocket(ws, body);
    const messages = sent.map(frame => JSON.parse(frame) as Record<string, unknown>);
    expect(messages.map(frame => frame.type)).toEqual(["response.failed"]);
    // Parsed, so an escaped spelling in the wire text cannot hide the secret from this check.
    const keys = (value: unknown): string[] => value && typeof value === "object"
      ? Object.entries(value).flatMap(([key, item]) => [key, ...keys(item)]) : [];
    expect(keys(messages).some(key => key.includes(secret))).toBe(false);
    expect(sent.join("\n")).not.toContain(JSON.stringify(secret).slice(1, -1));
  });
  test("server config declares explicit websocket idle timeout policy", () => {
    // src/server/index.ts is a facade now. The idle-timeout constant moved to the
    // live-sideband leaf, the handler body to the websocket-handler leaf, and the wiring
    // stayed in serve-options, so read all four. The one assertion whose SHAPE changed is
    // the handler block: it used to be an inline "websocket: {" object and is now a factory
    // call, so it is pinned in its new form. The invariant is unchanged -- the serve options
    // declare an explicit websocket idle timeout rather than inheriting a default.
    const source = [
      "src/server/index.ts",
      "src/server/index/live-sideband.ts",
      "src/server/index/serve-options.ts",
      "src/server/index/websocket-handler.ts",
    ].map(rel => readFileSync(new URL("../../" + rel, import.meta.url), "utf8")).join("\n");
    expect(source).toContain("const WEBSOCKET_IDLE_TIMEOUT_SECONDS = 0;");
    expect(source).toContain("websocket: createWebsocketHandler(ctx, requestMetrics),");
    expect(source).toContain("idleTimeout: WEBSOCKET_IDLE_TIMEOUT_SECONDS,");
    expect(source).toContain("finalizeLog(httpStatusForRequestLogTerminal(status, logCtx), {");
    // The unlogged turn still closes its row with 499 for an abort and the wire status otherwise.
    expect(source).toContain("finalizeLog(turnAbort.signal.aborted ? 499 : response.status);");
  });

  test("an immortal websocket is paired with a proxy that fails closed on expired continuation state", () => {
    // codex-rs reuses its cached WebsocketSession across turns and chains previous_response_id
    // onto it, clearing that chain only when it finds the socket closed. So one of two things
    // must be true, and this test refuses the third case where neither is.
    const idleTimeout = WEBSOCKET_IDLE_TIMEOUT_SECONDS;
    if (idleTimeout > 0) {
      expect(idleTimeout).toBeLessThan(MAX_WEBSOCKET_IDLE_TIMEOUT_SECONDS);
      return;
    }
    // The socket never closes on its own, so the refusal has to come from the request path.
    const gate = readFileSync(
      new URL("../../src/server/responses/request-prepare.ts", import.meta.url),
      "utf8",
    );
    expect(gate).toContain("hasUnexpandedPreviousResponse");
    expect(gate).toContain("previous_response_not_found");
    expect(MAX_WEBSOCKET_IDLE_TIMEOUT_SECONDS).toBe(Math.floor(RESPONSE_TTL_MS / 1_000));
  });

  test("generate=false warmup completes locally without upstream and forces full next request", () => {
    const frames = buildWarmupCompletionFrames({ model: "gpt-5.5", generate: false }).map(f => JSON.parse(f));

    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatchObject({
      type: "response.created",
      sequence_number: 0,
      response: { object: "response", status: "in_progress", model: "gpt-5.5" },
    });
    expect(frames[1]).toMatchObject({
      type: "response.completed",
      sequence_number: 1,
      response: { object: "response", status: "completed", model: "gpt-5.5" },
    });
    expect(frames[1].response.id).toBe(frames[0].response.id);
    expect(frames[1].response.id).toBe("");
  });

  test("re-frames SSE data payloads as WS Text and stops at the first terminal", async () => {
    let cancelled = false;
    const { ws, sent } = mockWs();
    await pumpResponsesSseToWebSocket(ws, sseStream([
      'event: response.created\ndata: {"type":"response.created","sequence_number":0}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hi"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1"}}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"stale"}\n\n',
    ], () => { cancelled = true; }));
    expect(sent.map(f => JSON.parse(f).type)).toEqual([
      "response.created",
      "response.output_text.delta",
      "response.completed",
    ]);
    expect(cancelled).toBe(true);
  });

  test("reports failed terminal status exactly once while pumping SSE to WebSocket", async () => {
    const { ws } = mockWs();
    const terminals: string[] = [];
    await pumpResponsesSseToWebSocket(ws, sseStream([
      'event: response.created\ndata: {"type":"response.created"}\n\n',
      'event: response.failed\ndata: {"type":"response.failed","response":{"status":"failed"}}\n\n',
    ]), { onTerminal: status => terminals.push(status) });
    expect(terminals).toEqual(["failed"]);
  });

  test("observes SSE payloads while pumping to WebSocket", async () => {
    const { ws, sent } = mockWs();
    const payloads: string[] = [];
    await pumpResponsesSseToWebSocket(ws, sseStream([
      'event: response.created\ndata: {"type":"response.created"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","usage":{"input_tokens":9,"output_tokens":4}}}\n\n',
    ]), { onSsePayload: payload => payloads.push(payload) });

    expect(sent.map(f => JSON.parse(f).type)).toEqual(["response.created", "response.completed"]);
    expect(payloads.map(payload => JSON.parse(payload).type)).toEqual(["response.created", "response.completed"]);
  });

  test("reports incomplete when SSE ends before a terminal event", async () => {
    const { ws } = mockWs();
    const terminals: string[] = [];
    await pumpResponsesSseToWebSocket(ws, sseStream([
      'event: response.created\ndata: {"type":"response.created"}\n\n',
    ]), { onTerminal: status => terminals.push(status) });
    expect(terminals).toEqual(["incomplete"]);
  });

  test("does not report terminal status when WebSocket pump is cancelled", async () => {
    const { ws } = mockWs();
    const terminals: string[] = [];
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start() { /* stays open until cancelled */ },
      cancel() { cancelled = true; },
    });
    const pump = pumpResponsesSseToWebSocket(ws, stream, { onTerminal: status => terminals.push(status) });
    ws.data.cancel!();
    await pump;
    expect(cancelled).toBe(true);
    expect(terminals).toEqual([]);
  });

  test("supports CRLF, multiline data, split chunks, and unterminated final events", async () => {
    const { ws, sent } = mockWs();
    await pumpResponsesSseToWebSocket(ws, sseStream([
      'event: response.created\r\ndata: {"type":"response.created",\r\ndata: "sequence_number":0}\r\n\r\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1"}}',
    ]));
    expect(sent).toHaveLength(2);
    expect(JSON.parse(sent[0]).type).toBe("response.created");
    expect(JSON.parse(sent[1]).type).toBe("response.completed");
  });

  test("emits standalone transport error when EOF arrives before a terminal event", async () => {
    const { ws, sent } = mockWs();
    await pumpResponsesSseToWebSocket(ws, sseStream([
      'event: response.created\ndata: {"type":"response.created"}\n\n',
    ]));
    expect(JSON.parse(sent.at(-1)!).type).toBe("error");
    expect(JSON.parse(sent.at(-1)!).status).toBe(502);
  });

  test("dropped websocket sends fail instead of silently passing", async () => {
    const { ws } = mockWs(0);
    await expect(pumpResponsesSseToWebSocket(ws, sseStream([
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1"}}\n\n',
    ]))).rejects.toThrow("websocket send dropped");
  });

  test("backpressured websocket sends are accepted", async () => {
    const { ws, sent } = mockWs(-1);
    await pumpResponsesSseToWebSocket(ws, sseStream([
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1"}}\n\n',
    ]));
    expect(JSON.parse(sent[0]).type).toBe("response.completed");
  });

  test("wires a cancel hook that aborts the stream on client disconnect", async () => {
    const { ws } = mockWs();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start() { /* never enqueues or closes until cancelled */ },
      cancel() { cancelled = true; },
    });
    const pump = pumpResponsesSseToWebSocket(ws, stream);
    expect(typeof ws.data.cancel).toBe("function");
    ws.data.cancel!();
    await pump;
    expect(cancelled).toBe(true);
  });

  test("does not emit stale frames after a replacement turn invalidates the pump", async () => {
    const { ws, sent } = mockWs();
    let current = true;
    const terminals: string[] = [];
    const pump = pumpResponsesSseToWebSocket(ws, sseStream([
      'event: response.created\ndata: {"type":"response.created"}\n\n',
    ]), { isCurrent: () => current, onTerminal: status => terminals.push(status) });
    current = false;
    ws.data.cancel?.();
    await pump;
    expect(sent).toEqual([]);
    expect(terminals).toEqual([]);
  });

  test("stale pump cleanup does not erase the replacement turn cancel hook", async () => {
    const { ws } = mockWs();
    let current = false;
    const stalePump = pumpResponsesSseToWebSocket(ws, sseStream([
      'event: response.created\ndata: {"type":"response.created"}\n\n',
    ]), { isCurrent: () => current });
    const replacementCancel = () => {};
    ws.data.cancel = replacementCancel;
    await stalePump;
    expect(ws.data.cancel).toBe(replacementCancel);
  });

  test("invalid upstream SSE JSON emits one standalone protocol error and cancels", async () => {
    const { ws, sent } = mockWs();
    let cancelled = false;
    await pumpResponsesSseToWebSocket(ws, sseStream([
      "event: response.created\ndata: {not-json}\n\n",
      'event: response.completed\ndata: {"type":"response.completed"}\n\n',
    ], () => { cancelled = true; }));
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0])).toMatchObject({
      type: "error",
      status: 502,
      error: { code: "websocket_protocol_error" },
    });
    expect(cancelled).toBe(true);
  });

  test("converts successful Responses JSON into output_item.done plus response.completed frames", () => {
    const { ws, sent } = mockWs();
    sendResponsesJsonAsEvents(ws, {
      id: "resp_json",
      object: "response",
      status: "completed",
      output: [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [] }],
    });
    expect(sent.map(f => JSON.parse(f).type)).toEqual([
      "response.created",
      "response.output_item.done",
      "response.completed",
    ]);
    expect(JSON.parse(sent[2]).response.id).toBe("resp_json");
  });

  test("JSON response with status 'incomplete' emits response.incomplete event type", () => {
    const { ws, sent } = mockWs();
    sendResponsesJsonAsEvents(ws, {
      id: "resp_inc",
      object: "response",
      status: "incomplete",
      output: [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [] }],
      incomplete_details: { reason: "upstream_stall_timeout" },
    });
    const types = sent.map(f => JSON.parse(f).type);
    expect(types).toContain("response.incomplete");
    expect(types).not.toContain("response.completed");
    expect(JSON.parse(sent[sent.length - 1]).response.status).toBe("incomplete");
  });

  test("JSON response with status 'failed' emits response.failed event type", () => {
    const { ws, sent } = mockWs();
    const terminals: string[] = [];
    sendResponsesJsonAsEvents(ws, {
      id: "resp_fail",
      object: "response",
      status: "failed",
      output: [],
      error: { code: "server_error", message: "upstream died" },
    }, status => terminals.push(status));
    const types = sent.map(f => JSON.parse(f).type);
    expect(types).toContain("response.failed");
    expect(types).not.toContain("response.completed");
    expect(types).not.toContain("response.incomplete");
    expect(terminals).toEqual(["failed"]);
  });

  test.each(["key", "forward"] as const)("preserves original client identity through the WebSocket handoff to a custom %s provider", authMode => {
    const userAgent = "T3 Code/0.166.0 (Mac OS; arm64) unknown (T3 Code; 0.1.6)";
    const inbound = new Headers({
      "user-agent": userAgent,
      originator: "T3 Code",
      "x-codex-app-version": "0.1.6",
      "x-codex-window-id": "original-window",
      "x-codex-installation-id": "original-installation",
      "session-id": "original-session",
      "session_id": "original-session-underscore",
      "thread-id": "original-thread",
      authorization: "Bearer caller-secret",
      cookie: "session=caller-secret",
      "chatgpt-account-id": "caller-account",
      "x-oai-attestation": "caller-attestation",
      "x-openai-agent-assertion": "caller-assertion",
      "x-unrelated-client-header": "do-not-forward",
    });
    const selected = selectForwardHeaders(inbound);
    const incoming = new Request("http://localhost/v1/responses", {
      method: "POST", headers: selected, body: "{}",
    });
    const built = buildResponsesTransport({
      adapter: "openai-responses", baseUrl: "https://example.com/v1", apiKey: "provider-secret", authMode,
      forwardClientHeaders: ["originator", "user-agent", "x-codex-app-version", "x-codex-window-id", "x-codex-installation-id", "session-id", "session_id", "thread-id"],
    }, { headers: incoming.headers });
    const outgoing = new Headers(built.headers);
    expect(outgoing.get("user-agent")).toBe(userAgent);
    expect(outgoing.get("originator")).toBe("T3 Code");
    expect(outgoing.get("x-codex-app-version")).toBe("0.1.6");
    expect(outgoing.get("x-codex-window-id")).toBe("original-window");
    expect(outgoing.get("x-codex-installation-id")).toBe("original-installation");
    expect(outgoing.get("session-id")).toBe("original-session");
    expect(outgoing.get("session_id")).toBe("original-session-underscore");
    expect(outgoing.get("thread-id")).toBe("original-thread");
    expect(outgoing.get("authorization")).toBe(authMode === "key" ? "Bearer provider-secret" : null);
    for (const name of ["cookie", "chatgpt-account-id", "x-oai-attestation", "x-openai-agent-assertion", "x-unrelated-client-header"]) {
      expect(outgoing.has(name)).toBe(false);
    }
    const defaultTransport = buildResponsesTransport({
      adapter: "openai-responses", baseUrl: "https://example.com/v1", apiKey: "provider-secret", authMode,
    }, { headers: selected });
    const defaultHeaders = new Headers(defaultTransport.headers);
    expect(defaultHeaders.get("user-agent")).toBe(userAgent);
    expect(defaultHeaders.has("x-codex-app-version")).toBe(false);
    expect(defaultHeaders.has("x-codex-window-id")).toBe(false);
    expect(defaultHeaders.has("x-codex-installation-id")).toBe(false);
    expect(defaultHeaders.has("session-id")).toBe(false);
    expect(defaultHeaders.has("session_id")).toBe(false);
    expect(defaultHeaders.has("thread-id")).toBe(false);
    const optInIds = ["x-codex-window-id", "x-codex-installation-id", "session-id", "session_id", "thread-id"];
    for (const name of optInIds) {
      const single = buildResponsesTransport({
        adapter: "openai-responses", baseUrl: "https://other.example.com/v1", authMode,
        forwardClientHeaders: [name],
      }, { headers: selected });
      const singleHeaders = new Headers(single.headers);
      expect(singleHeaders.get(name)).toBe(inbound.get(name));
      for (const other of optInIds) {
        if (other !== name) expect(singleHeaders.has(other)).toBe(false);
      }
    }
    const absent = selectForwardHeaders(new Headers());
    expect(absent.has("user-agent")).toBe(false);
    expect(absent.has("x-codex-app-version")).toBe(false);
  });

  test("stores only allowlisted inbound headers and emits only safe response headers", () => {
    const inbound = new Headers({
      authorization: "Bearer secret",
      cookie: "session=secret",
      "openai-beta": "responses=experimental",
      "x-codex-turn-state": "turn",
    });
    const selected = selectForwardHeaders(inbound);
    expect(selected.get("authorization")).toBe("Bearer secret");
    expect(selected.get("openai-beta")).toBe("responses=experimental");
    expect(selected.get("x-codex-turn-state")).toBe("turn");
    expect(selected.get("cookie")).toBeNull();

    const outbound = safeResponseHeaders(new Headers({
      "retry-after": "2",
      "set-cookie": "secret=1",
      "x-ratelimit-remaining": "4",
      "x-codex-turn-state": "state",
      "x-codex-primary-used-percent": "100.0",
      "x-codex-primary-window-minutes": "15",
      "x-codex-secondary-primary-reset-at": "1781928000",
      "x-codex-secondary-limit-name": "Secondary",
    }));
    // Without a send binding the turn-state token is dropped; unknown families and limit labels are too.
    expect(outbound).toEqual({
      "retry-after": "2",
      "x-codex-primary-used-percent": "100",
      "x-codex-primary-window-minutes": "15",
      "x-ratelimit-remaining": "4",
    });
    const bound = safeResponseHeaders(new Headers({ "x-codex-turn-state": "state" }), { turnStateBinding: "send-a" });
    expect(resolveTurnStateHandle(bound["x-codex-turn-state"]!, "send-a")).toEqual({ value: "state" });
  });

  test("bounded sniffing replays the full body without dropping bytes", async () => {
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode("abcdef"));
        controller.close();
      },
    });
    const { prefix, stream } = await readBoundedPrefix(body, 3);
    expect(new TextDecoder().decode(prefix)).toBe("abc");
    expect(await new Response(stream).text()).toBe("abcdef");
  });

  test("classifies labelled SSE responses", async () => {
    const { ws, sent } = mockWs();
    await sendResponseToWebSocket(ws, new Response(
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"sse"}}\n\n',
      { headers: { "content-type": "text/event-stream" } },
    ), () => true);
    expect(JSON.parse(sent[0]).type).toBe("response.completed");
  });

  test("cancels a stale successful response body before pumping", async () => {
    const { ws, sent } = mockWs();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(
          'data: {"type":"response.completed","response":{"id":"stale"}}\n\n',
        ));
      },
      cancel() { cancelled = true; },
    });
    await sendResponseToWebSocket(ws, new Response(body, {
      headers: { "content-type": "text/event-stream" },
    }), () => false);
    expect(sent).toEqual([]);
    expect(cancelled).toBe(true);
  });

  test("sniffs mislabelled SSE responses", async () => {
    const { ws, sent } = mockWs();
    await sendResponseToWebSocket(ws, new Response(
      'data: {"type":"response.completed","response":{"id":"mislabelled"}}\n\n',
      { headers: { "content-type": "text/plain" } },
    ), () => true);
    expect(JSON.parse(sent[0]).response.id).toBe("mislabelled");
  });

  test("converts application/json 200 responses into event sequence", async () => {
    const { ws, sent } = mockWs();
    const terminals: string[] = [];
    const payloads: string[] = [];
    await sendResponseToWebSocket(ws, Response.json({
      id: "json",
      object: "response",
      usage: { input_tokens: 11, output_tokens: 7 },
      status: "completed",
      output: [{ type: "message", id: "msg", role: "assistant", status: "completed", content: [] }],
    }), () => true, {
      onTerminal: status => terminals.push(status),
      onSsePayload: payload => payloads.push(payload),
    });
    expect(sent.map(f => JSON.parse(f).type)).toEqual([
      "response.created",
      "response.output_item.done",
      "response.completed",
    ]);
    expect(terminals).toEqual(["completed"]);
    expect(payloads.map(payload => JSON.parse(payload).type)).toEqual([
      "response.created",
      "response.output_item.done",
      "response.completed",
    ]);
    expect(JSON.parse(payloads.at(-1)!).response.usage).toEqual({ input_tokens: 11, output_tokens: 7 });
  });

  test("unexpected successful HTML and empty 204 become standalone protocol errors", async () => {
    const html = mockWs();
    await sendResponseToWebSocket(html.ws, new Response("<html></html>", {
      headers: { "content-type": "text/html" },
    }), () => true);
    expect(JSON.parse(html.sent.at(-1)!).type).toBe("error");

    const empty = mockWs();
    await sendResponseToWebSocket(empty.ws, new Response(null, { status: 204 }), () => true);
    expect(JSON.parse(empty.sent.at(-1)!).type).toBe("error");
  });

  test("non-2xx responses use standalone error envelope with status and safe headers", async () => {
    const { ws, sent } = mockWs();
    await sendResponseToWebSocket(ws, Response.json({
      error: { type: "rate_limit_exceeded", message: "retry later" },
    }, {
      status: 429,
      headers: { "retry-after": "3", "set-cookie": "secret=1" },
    }), () => true);
    const error = JSON.parse(sent[0]);
    expect(error).toMatchObject({
      type: "error",
      status: 429,
      error: { type: "rate_limit_exceeded", message: "retry later" },
      headers: { "retry-after": "3" },
    });
    expect(error.headers["set-cookie"]).toBeUndefined();
  });
});
