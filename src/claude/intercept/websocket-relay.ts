import type { Server, ServerWebSocket } from "bun";

// Bound both legs: the WebSocket client API cannot pause reads, so an overloaded peer must
// see an explicit close instead of an unbounded queue or silently dropped frames.
const MAX_BUFFERED = 16 * 1024 * 1024;
const CONNECT_TIMEOUT_MS = 15_000;
type Frame = string | ArrayBuffer;
export interface RelayState {
  upstream: WebSocket;
  downstream?: ServerWebSocket<RelayState>;
  pending: Frame[];
  pendingBytes: number;
  closed?: { code: number; reason: string };
}

function closeUpstream(ws: WebSocket, code = 1000, reason = ""): void {
  if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) {
    // The client API only accepts 1000 or application close codes.
    ws.close(code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000, reason);
  }
}

function sendDownstream(state: RelayState, frame: Frame): void {
  const ws = state.downstream;
  if (ws) {
    if (ws.send(frame) === 0) { ws.close(1013, "relay backpressure"); closeUpstream(state.upstream); }
    return;
  }
  state.pendingBytes += typeof frame === "string" ? Buffer.byteLength(frame) : frame.byteLength;
  if (state.pendingBytes > MAX_BUFFERED) {
    state.closed = { code: 1013, reason: "relay backpressure" };
    closeUpstream(state.upstream);
  } else state.pending.push(frame);
}

/** The upstream WebSocket URL: the base's own path stays in front, as `relayToUpstream` keeps it for HTTP. */
export function relayUpstreamUrl(requestUrl: string, upstreamBase: string): URL {
  const original = new URL(requestUrl);
  const upstreamUrl = new URL(upstreamBase);
  upstreamUrl.pathname = upstreamUrl.pathname.replace(/\/$/, "") + original.pathname;
  upstreamUrl.search = original.search;
  upstreamUrl.protocol = upstreamUrl.protocol === "https:" ? "wss:" : "ws:";
  return upstreamUrl;
}

export async function upgradeRelay<T>(req: Request, server: Server<T>, upstreamBase: string): Promise<Response | undefined> {
  const upstreamUrl = relayUpstreamUrl(req.url, upstreamBase);
  const headers = new Headers(req.headers);
  for (const name of ["host", "connection", "upgrade", "proxy-authorization", "proxy-connection", "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions", "sec-websocket-protocol"]) headers.delete(name);
  const protocols = (req.headers.get("sec-websocket-protocol") ?? "").split(",").map(x => x.trim()).filter(Boolean);
  let upstream: WebSocket;
  try {
    upstream = new WebSocket(upstreamUrl, { headers, protocols, perMessageDeflate: false } as unknown as string[]);
  } catch {
    return new Response("WebSocket relay could not connect upstream", { status: 502 });
  }
  upstream.binaryType = "arraybuffer";
  const state: RelayState = { upstream, pending: [], pendingBytes: 0 };
  const opened = new Promise<boolean>(resolve => {
    upstream.onopen = () => resolve(true);
    upstream.onerror = () => { state.downstream?.close(1011, "upstream WebSocket error"); resolve(false); };
    upstream.onclose = event => {
      state.closed = { code: event.code, reason: event.reason };
      state.downstream?.close(event.code, event.reason);
      resolve(false);
    };
    upstream.onmessage = event => sendDownstream(state, event.data as Frame);
  });
  let timeout: ReturnType<typeof setTimeout>;
  const timedOut = new Promise<boolean>(resolve => { timeout = setTimeout(() => resolve(false), CONNECT_TIMEOUT_MS); });
  const abort = () => closeUpstream(upstream);
  req.signal.addEventListener("abort", abort, { once: true });
  const connected = await Promise.race([opened, timedOut]);
  clearTimeout(timeout!);
  req.signal.removeEventListener("abort", abort);
  if (!connected || req.signal.aborted || state.closed) {
    closeUpstream(upstream);
    return new Response("WebSocket relay could not connect upstream", { status: 502 });
  }
  const responseHeaders = upstream.protocol ? { "sec-websocket-protocol": upstream.protocol } : undefined;
  const relayServer = server as unknown as Server<RelayState>;
  if (!relayServer.upgrade(req, { data: state, headers: responseHeaders })) {
    closeUpstream(upstream);
    return new Response("WebSocket relay upgrade failed", { status: 400 });
  }
  return undefined;
}

export function relayOpen(ws: ServerWebSocket<RelayState>): void {
  const state = ws.data;
  state.downstream = ws;
  for (const frame of state.pending) sendDownstream(state, frame);
  state.pending = [];
  state.pendingBytes = 0;
  if (state.closed) ws.close(state.closed.code, state.closed.reason);
}

export function relayMessage(ws: ServerWebSocket<RelayState>, message: string | Buffer): void {
  const upstream = ws.data.upstream;
  if (upstream.readyState !== WebSocket.OPEN || upstream.bufferedAmount + (typeof message === "string" ? Buffer.byteLength(message) : message.byteLength) > MAX_BUFFERED) {
    ws.close(1013, "relay backpressure");
    closeUpstream(upstream);
    return;
  }
  upstream.send(typeof message === "string" ? message : Uint8Array.from(message));
}

export function relayClose(ws: ServerWebSocket<RelayState>, code: number, reason: string): void {
  closeUpstream(ws.data.upstream, code, reason);
}
