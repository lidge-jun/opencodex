import { afterEach, beforeEach, expect, test } from "bun:test";
import { fetchWithTransientRetry } from "../../src/lib/upstream-retry";
import { readAttemptWire } from "../../src/server/responses/attempt-wire-marks";
import { codexWsUpstreamFetch } from "../../src/server/responses/ws-upstream";
import { readCodexWsStage } from "../../src/server/responses/codex-ws-wire";
import { BOUNDED_WS_RUNTIME, streamingInit } from "../helpers/ws-upstream-fixtures";

const CODEX_URL = "https://chatgpt.com/backend-api/codex/responses";
type Listener = (event: unknown) => void;

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static script: (ws: FakeWebSocket) => void = () => {};
  readonly sent: string[] = [];
  readonly listeners = new Map<string, Listener[]>();
  closed = false;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => FakeWebSocket.script(this));
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter(value => value !== listener));
  }

  emit(type: string, event: unknown = {}): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", {});
  }
}

const realWebSocket = globalThis.WebSocket;
const realFetch = globalThis.fetch;
const proxyKeys = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"] as const;
let savedProxyEnv: Record<string, string | undefined>;

beforeEach(() => {
  savedProxyEnv = Object.fromEntries(proxyKeys.map(key => [key, process.env[key]]));
  for (const key of proxyKeys) delete process.env[key];
});

afterEach(() => {
  globalThis.WebSocket = realWebSocket;
  globalThis.fetch = realFetch;
  FakeWebSocket.instances = [];
  FakeWebSocket.script = () => {};
  for (const key of proxyKeys) delete process.env[key];
  for (const key of proxyKeys) {
    if (savedProxyEnv[key] !== undefined) process.env[key] = savedProxyEnv[key];
  }
});

async function receive(payload: Record<string, unknown>): Promise<Response> {
  FakeWebSocket.script = ws => {
    ws.emit("open", {});
    ws.emit("message", { data: JSON.stringify(payload, null, 2) });
    ws.emit("close", { code: 1000, reason: "normal" });
  };
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  let attempts = 0;
  const response = await fetchWithTransientRetry(() => {
    attempts += 1;
    return codexWsUpstreamFetch(CODEX_URL, streamingInit(), Object.assign(async () => {
      throw new Error("a sent create must not be resent over HTTP");
    }, { preconnect: realFetch.preconnect }), BOUNDED_WS_RUNTIME);
  }, {});
  expect(attempts).toBe(1);
  const ws = FakeWebSocket.instances.at(-1)!;
  expect(ws.sent).toHaveLength(1);
  expect(ws.closed).toBe(true);
  expect(readCodexWsStage(response)).toMatchObject({
    requestBytes: Buffer.byteLength(ws.sent[0]!, "utf8"),
    terminalEvent: "error",
    terminalErrorStatus: 429,
  });
  expect(readAttemptWire(response)).toMatchObject({
    transport: "wss",
    requestBytes: Buffer.byteLength(ws.sent[0]!, "utf8"),
  });
  return response;
}

test.each(["status", "status_code"])("wrapped 429 %s rejection records WS stage and wire diagnostics", async field => {
  const response = await receive({
    type: "error",
    [field]: 429,
    error: { type: "usage_limit_reached", message: "The usage limit has been reached" },
  });
  expect(response.status).toBe(429);
  expect(await response.json()).toEqual({ error: { type: "usage_limit_reached", message: "The usage limit has been reached" } });
});
