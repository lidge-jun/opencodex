/**
 * Loopback HTTP MCP endpoint that holds an ACP agent's client-tool calls open.
 *
 * Each ACP session gets one bridge, which is a private URL plus bearer token on a shared
 * 127.0.0.1 listener. A tools/call request stays open while the client runs the tool and is answered
 * when the result arrives on a later client request. No process is started per session or per call.
 *
 * The endpoint implements the part of MCP streamable HTTP that a tool server needs. A dropped
 * connection counts as a lost call: the MCP text says a disconnect is not a cancellation, but
 * without resumable streams the result could not be delivered anyway.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readBoundedResponseBody } from "../../lib/bounded-body";
import { jsonUtf8Bytes } from "../../lib/json-byte-size";
import { didRunOptionalShutdownHooks } from "../../lib/optional-shutdown-hooks";
import { TRANSLATOR_MAX_CALL_ARGUMENT_BYTES } from "../../lib/translator-budget";
import type { OcxToolResultMessage } from "../../types";
import { featureDisabled } from "../../features/kill-switches";
import {
  ACP_METHOD_NOT_FOUND,
  UnsupportedAcpMediaError,
  buildJsonRpcResultFrame,
  buildPermissionCancelledFrame,
  buildPermissionSelectedFrame,
  classifyAcpFrame,
  mintAcpToolCallId,
  parseAcpInlineImage,
  type JsonRpcFrame,
  type JsonRpcId,
} from "./framing";

/** Newest first. The first entry answers a client that asks for a version this server does not know. */
const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
const JSON_RPC_PARSE_ERROR = -32700;
const JSON_RPC_INVALID_REQUEST = -32600;
const JSON_RPC_INVALID_PARAMS = -32602;
const HOST = "127.0.0.1";
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const MAX_BATCH_MESSAGES = 32;
const MAX_PENDING_CALLS = 32;
const MAX_SCOPE_CHARS = 128;
const ARGUMENT_SHAPE = { maxDepth: 64, maxNodes: 10_000 };
const KEEPALIVE_MS = 15_000;
const FORCE_STOP_MS = 1_000;
const DEFAULT_BATCH_QUIET_MS = 75;
const DEFAULT_BATCH_MAX_MS = 500;

export interface AcpMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** One tools/call request waiting for its result. */
export interface AcpParkedCall {
  /** Id the client sees and returns with the result. */
  callId: string;
  /** Tool name from the catalog given to the bridge. */
  name: string;
  arguments: Record<string, unknown>;
  /** Start of the agent's own request timeout, in epoch milliseconds. */
  arrivedAt: number;
}

export interface AcpMcpToolResult {
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  isError?: true;
}

export type AcpAnswerOutcome =
  | { ok: true }
  | { ok: false; callId: string; reason: "unknown" | "already_answered" };

export interface AcpToolBridgeOptions {
  serverName: string;
  tools: readonly AcpMcpTool[];
  /** Calls arriving closer together than this reach the batch handler together. */
  batchQuietMs?: number;
  /** Longest time the first call of a batch waits for siblings. */
  batchMaxMs?: number;
  now?: () => number;
}

export interface AcpToolBridge {
  /** Entry for the mcpServers list of session/new, session/resume or session/load. Holds the token. */
  readonly mcpServer: { type: "http"; name: string; url: string; headers: { name: string; value: string }[] };
  hasTool(name: string): boolean;
  /** Receives new calls in batches. Without a handler, calls stay queued for the next one. */
  setBatchHandler(handler: ((calls: readonly AcpParkedCall[]) => void) | undefined): void;
  /** Told when the agent gives up a call that a batch handler already received. */
  setLostHandler(handler: ((callId: string) => void) | undefined): void;
  isPending(callId: string): boolean;
  /** Arrival of the oldest unanswered call, queued calls included. */
  oldestPendingAt(): number | undefined;
  /** Answer exactly these calls, or none of them when one cannot be answered. */
  answer(results: ReadonlyMap<string, AcpMcpToolResult>): AcpAnswerOutcome;
  /** Answer every open call with a tool error. Returns how many there were. */
  failPending(message: string): number;
  close(): void;
}

type RouteHandler = (request: Request) => Promise<Response>;

interface Listener {
  port: number;
  routes: Map<string, RouteHandler>;
  stop(): void;
}

let sharedListener: Listener | undefined;

function startListener(): Listener {
  const routes = new Map<string, RouteHandler>();
  const server = Bun.serve({
    hostname: HOST,
    port: 0,
    // The default closes a silent connection after 10 s, long before a tool result arrives.
    idleTimeout: 0,
    maxRequestBodySize: MAX_REQUEST_BYTES,
    fetch(request) {
      // A browser page reaches loopback with an Origin, or with a foreign Host after DNS rebinding.
      if (request.headers.get("host") !== HOST + ":" + server.port || request.headers.has("origin")) {
        return new Response(null, { status: 403 });
      }
      const route = routes.get(new URL(request.url).pathname);
      return route ? route(request) : new Response(null, { status: 401 });
    },
    error: () => new Response(null, { status: 500 }),
  });
  server.unref();
  return {
    port: server.port!,
    routes,
    stop() {
      // Let the last answers leave, then drop idle keep-alive connections.
      void server.stop(false).catch(() => {});
      const force = setTimeout(() => void server.stop(true).catch(() => {}), FORCE_STOP_MS);
      force.unref?.();
    },
  };
}

/** Publish one route. The first starts the listener and the last to leave stops it. */
function leaseRoute(path: string, handler: RouteHandler): { port: number; release: () => void } {
  const listener = sharedListener ??= startListener();
  listener.routes.set(path, handler);
  return {
    port: listener.port,
    release() {
      if (!listener.routes.delete(path) || listener.routes.size > 0) return;
      // Clear the reference in the same step, so the next bridge never joins a stopping listener.
      if (sharedListener === listener) sharedListener = undefined;
      listener.stop();
    },
  };
}

const digest = (text: string): Buffer => createHash("sha256").update(text).digest();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const rpcError = (id: JsonRpcId | null, code: number, message: string): JsonRpcFrame =>
  ({ jsonrpc: "2.0", id, error: { code, message } });

const toolError = (message: string): AcpMcpToolResult =>
  ({ content: [{ type: "text", text: message }], isError: true });

const toolResultFrame = (id: JsonRpcId, result: AcpMcpToolResult): JsonRpcFrame =>
  buildJsonRpcResultFrame(id, { ...result });

interface OpenCall {
  call: AcpParkedCall;
  rpcId: JsonRpcId;
  rpcKey: string;
  /** Set once a batch handler received the call. */
  surfaced: boolean;
  /** Write the reply, or end the wait without one when the agent gave the call up. */
  finish: (reply?: JsonRpcFrame) => void;
}

/** Open a tool endpoint for one ACP session. Close it when that session's agent process is gone. */
export function openAcpToolBridge(options: AcpToolBridgeOptions): AcpToolBridge {
  if (didRunOptionalShutdownHooks()) throw new Error("The proxy is shutting down.");
  // acpAgentSupportsHttpMcp already said no. This stops an adapter that did not ask.
  if (featureDisabled("parked-mcp")) throw new Error("Parked MCP tool calls are turned off (parked-mcp).");
  const now = options.now ?? Date.now;
  const quietMs = options.batchQuietMs ?? DEFAULT_BATCH_QUIET_MS;
  const maxBatchMs = options.batchMaxMs ?? DEFAULT_BATCH_MAX_MS;
  const tools = options.tools.map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }));
  const toolNames = new Set(tools.map(tool => tool.name));
  const path = "/mcp/" + randomBytes(16).toString("hex");
  const token = randomBytes(32).toString("hex");
  const expectedAuthorization = digest("Bearer " + token);

  const open = new Map<string, OpenCall>();
  const callIdByRpcKey = new Map<string, string>();
  const answered = new Set<string>();
  let batchHandler: ((calls: readonly AcpParkedCall[]) => void) | undefined;
  let lostHandler: ((callId: string) => void) | undefined;
  let batchTimer: ReturnType<typeof setTimeout> | undefined;
  let batchStartedAt: number | undefined;
  let closed = false;

  const queued = (): OpenCall[] => Array.from(open.values()).filter(entry => !entry.surfaced);

  const cancelBatch = (): void => {
    clearTimeout(batchTimer);
    batchTimer = undefined;
    batchStartedAt = undefined;
  };

  const scheduleBatch = (): void => {
    if (!batchHandler) return;
    const time = now();
    batchStartedAt ??= time;
    clearTimeout(batchTimer);
    batchTimer = setTimeout(() => {
      cancelBatch();
      const batch = queued();
      if (!batchHandler || batch.length === 0) return;
      for (const entry of batch) entry.surfaced = true;
      try {
        batchHandler(batch.map(entry => entry.call));
      } catch {
        console.warn("An ACP tool call handler failed. Its calls were answered with an error.");
        for (const entry of batch) settle(entry, toolResultFrame(entry.rpcId, toolError("The tool call could not be handled.")));
      }
    }, Math.max(0, Math.min(quietMs, batchStartedAt + maxBatchMs - time)));
  };

  const settle = (entry: OpenCall, reply?: JsonRpcFrame): void => {
    if (!open.delete(entry.call.callId)) return;
    callIdByRpcKey.delete(entry.rpcKey);
    answered.add(entry.call.callId);
    entry.finish(reply);
  };

  const lose = (entry: OpenCall): void => {
    if (!open.has(entry.call.callId)) return;
    settle(entry);
    if (entry.surfaced) lostHandler?.(entry.call.callId);
  };

  const rpcKeyOf = (scope: string, id: JsonRpcId): string => JSON.stringify([scope, id]);

  /** The reply when the call cannot wait, otherwise its name and arguments. */
  const admitCall = (id: JsonRpcId, params: unknown, scope: string, waiting: number):
    { reply: JsonRpcFrame } | { name: string; args: Record<string, unknown> } => {
    const name = isRecord(params) ? params.name : undefined;
    const args = isRecord(params) ? params.arguments ?? {} : undefined;
    if (typeof name !== "string" || !toolNames.has(name)) {
      return { reply: rpcError(id, JSON_RPC_INVALID_PARAMS, "Unknown tool") };
    }
    if (!isRecord(args)) return { reply: rpcError(id, JSON_RPC_INVALID_PARAMS, "Tool arguments must be an object") };
    try {
      jsonUtf8Bytes(args, TRANSLATOR_MAX_CALL_ARGUMENT_BYTES, ARGUMENT_SHAPE);
    } catch {
      return { reply: rpcError(id, JSON_RPC_INVALID_PARAMS, "Tool arguments are too large") };
    }
    if (callIdByRpcKey.has(rpcKeyOf(scope, id))) {
      return { reply: rpcError(id, JSON_RPC_INVALID_REQUEST, "Request id is already in use") };
    }
    if (open.size + waiting >= MAX_PENDING_CALLS) {
      return { reply: toolResultFrame(id, toolError("Too many tool calls are waiting for a result.")) };
    }
    return { name, args };
  };

  /** Hold the response open until every call in it is answered or given up. */
  const waitForCalls = (
    request: Request,
    scope: string,
    ready: readonly JsonRpcFrame[],
    calls: readonly { id: JsonRpcId; name: string; args: Record<string, unknown> }[],
  ): Response => {
    const encoder = new TextEncoder();
    const mine: OpenCall[] = [];
    let remaining = calls.length;
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    const write = (text: string): void => {
      try {
        controller?.enqueue(encoder.encode(text));
      } catch {
        /* The connection is already gone, and its abort reports the lost calls. */
      }
    };
    const writeFrame = (frame: JsonRpcFrame): void => write("event: message\ndata: " + JSON.stringify(frame) + "\n\n");
    const keepalive = setInterval(() => write(": waiting\n\n"), KEEPALIVE_MS);
    keepalive.unref?.();
    const onDisconnect = (): void => {
      for (const entry of mine) lose(entry);
    };
    const stream = new ReadableStream<Uint8Array>({
      start(created) {
        controller = created;
      },
      cancel: onDisconnect,
    });
    // Sent at once, so the agent's HTTP client has its response headers before the wait begins.
    write(": waiting\n\n");
    for (const frame of ready) writeFrame(frame);

    const arrivedAt = now();
    for (const { id, name, args } of calls) {
      const rpcKey = rpcKeyOf(scope, id);
      const entry: OpenCall = {
        call: { callId: mintAcpToolCallId(), name, arguments: args, arrivedAt },
        rpcId: id,
        rpcKey,
        surfaced: false,
        finish(reply) {
          if (reply) writeFrame(reply);
          if (--remaining > 0) return;
          clearInterval(keepalive);
          request.signal.removeEventListener("abort", onDisconnect);
          try {
            controller?.close();
          } catch {
            /* The connection is already gone. */
          }
        },
      };
      mine.push(entry);
      open.set(entry.call.callId, entry);
      callIdByRpcKey.set(rpcKey, entry.call.callId);
    }
    request.signal.addEventListener("abort", onDisconnect, { once: true });
    if (request.signal.aborted) onDisconnect();
    else scheduleBatch();
    return new Response(stream, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform" },
    });
  };

  const answerRequest = (id: JsonRpcId, method: string, params: unknown): JsonRpcFrame => {
    if (method === "initialize") {
      const wanted = isRecord(params) ? params.protocolVersion : undefined;
      return buildJsonRpcResultFrame(id, {
        protocolVersion: MCP_PROTOCOL_VERSIONS.find(version => version === wanted) ?? MCP_PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: options.serverName, version: "1.0.0" },
      });
    }
    if (method === "ping") return buildJsonRpcResultFrame(id, {});
    if (method === "tools/list") return buildJsonRpcResultFrame(id, { tools });
    return rpcError(id, ACP_METHOD_NOT_FOUND, "Method not found");
  };

  const handle: RouteHandler = async request => {
    if (!timingSafeEqual(digest(request.headers.get("authorization") ?? ""), expectedAuthorization)) {
      return new Response(null, { status: 401 });
    }
    // No server-initiated stream and no client-ended session: both methods are optional in MCP.
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    const version = request.headers.get("mcp-protocol-version");
    if (version !== null && !MCP_PROTOCOL_VERSIONS.some(known => known === version)) {
      return Response.json(rpcError(null, JSON_RPC_INVALID_REQUEST, "Unsupported protocol version"), { status: 400 });
    }
    let body: unknown;
    try {
      const read = await readBoundedResponseBody(new Response(request.body), { maxBytes: MAX_REQUEST_BYTES, signal: request.signal });
      if (read.oversized) return new Response(null, { status: 413 });
      body = JSON.parse(read.text);
    } catch {
      return Response.json(rpcError(null, JSON_RPC_PARSE_ERROR, "Parse error"), { status: 400 });
    }
    if (closed) return new Response(null, { status: 401 });
    const messages = Array.isArray(body) ? body : [body];
    if (messages.length === 0 || messages.length > MAX_BATCH_MESSAGES) {
      return Response.json(rpcError(null, JSON_RPC_INVALID_REQUEST, "Invalid batch size"), { status: 400 });
    }

    // The session id only separates JSON-RPC ids of parallel MCP connections. The token is the credential.
    const scope = (request.headers.get("mcp-session-id") ?? "").slice(0, MAX_SCOPE_CHARS);
    const ready: JsonRpcFrame[] = [];
    const calls: { id: JsonRpcId; name: string; args: Record<string, unknown> }[] = [];
    let initialized = false;
    for (const message of messages) {
      const frame = classifyAcpFrame(message);
      if (frame.kind === "invalid") {
        ready.push(rpcError(null, JSON_RPC_INVALID_REQUEST, "Invalid request"));
      } else if (frame.kind === "notification") {
        const cancelledId = frame.method === "notifications/cancelled" && isRecord(frame.params) ? frame.params.requestId : undefined;
        if (typeof cancelledId === "string" || typeof cancelledId === "number") {
          const entry = open.get(callIdByRpcKey.get(rpcKeyOf(scope, cancelledId)) ?? "");
          if (entry) lose(entry);
        }
      } else if (frame.kind === "request" && frame.method === "tools/call") {
        const admitted = admitCall(frame.id, frame.params, scope, calls.length);
        if ("reply" in admitted) ready.push(admitted.reply);
        else if (calls.some(call => call.id === frame.id)) {
          ready.push(rpcError(frame.id, JSON_RPC_INVALID_REQUEST, "Request id is already in use"));
        } else calls.push({ id: frame.id, ...admitted });
      } else if (frame.kind === "request") {
        initialized ||= frame.method === "initialize";
        ready.push(answerRequest(frame.id, frame.method, frame.params));
      }
    }

    if (calls.length > 0) {
      if (!(request.headers.get("accept") ?? "").includes("text/event-stream")) {
        return Response.json(rpcError(null, JSON_RPC_INVALID_REQUEST, "The client must accept text/event-stream"), { status: 406 });
      }
      return waitForCalls(request, scope, ready, calls);
    }
    if (ready.length === 0) return new Response(null, { status: 202 });
    return Response.json(Array.isArray(body) ? ready : ready[0], {
      headers: initialized ? { "mcp-session-id": randomBytes(16).toString("hex") } : {},
    });
  };

  const lease = leaseRoute(path, handle);

  const failPending = (message: string): number => {
    const entries = Array.from(open.values());
    for (const entry of entries) settle(entry, toolResultFrame(entry.rpcId, toolError(message)));
    return entries.length;
  };

  return {
    mcpServer: {
      type: "http",
      name: options.serverName,
      url: "http://" + HOST + ":" + lease.port + path,
      headers: [{ name: "Authorization", value: "Bearer " + token }],
    },
    hasTool: name => toolNames.has(name),
    setBatchHandler(handler) {
      batchHandler = handler;
      if (!handler) cancelBatch();
      else if (queued().length > 0) scheduleBatch();
    },
    setLostHandler(handler) {
      lostHandler = handler;
    },
    isPending: callId => open.has(callId),
    oldestPendingAt() {
      let oldest: number | undefined;
      for (const { call } of open.values()) {
        if (oldest === undefined || call.arrivedAt < oldest) oldest = call.arrivedAt;
      }
      return oldest;
    },
    answer(results) {
      const entries: { entry: OpenCall; result: AcpMcpToolResult }[] = [];
      for (const [callId, result] of results) {
        const entry = open.get(callId);
        if (!entry) return { ok: false, callId, reason: answered.has(callId) ? "already_answered" : "unknown" };
        entries.push({ entry, result });
      }
      for (const { entry, result } of entries) settle(entry, toolResultFrame(entry.rpcId, result));
      return { ok: true };
    },
    failPending,
    close() {
      if (closed) return;
      closed = true;
      batchHandler = undefined;
      lostHandler = undefined;
      cancelBatch();
      failPending("The tool session was closed.");
      lease.release();
    },
  };
}

/**
 * Whether a session may use the bridge. ACP requires the agent to announce HTTP MCP support. Without it, or with
 * the parked-mcp kill switch on, keep the adapter's stdio capture path.
 */
export function acpAgentSupportsHttpMcp(agentCapabilities: unknown): boolean {
  const mcp = isRecord(agentCapabilities) ? agentCapabilities.mcpCapabilities : undefined;
  return isRecord(mcp) && mcp.http === true && !featureDisabled("parked-mcp");
}

/** Convert a client tool result. Throws UnsupportedAcpMediaError for an image that is not inline. */
export function acpMcpToolResult(message: OcxToolResultMessage): AcpMcpToolResult {
  const parts = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
  const content: AcpMcpToolResult["content"] = [];
  for (const part of parts) {
    if (part.type === "text" || part.type === "document") {
      content.push({ type: "text", text: part.text });
    } else if (part.type === "image") {
      const image = parseAcpInlineImage(part.imageUrl);
      if (!image) throw new UnsupportedAcpMediaError("ACP requires inline base64 image attachments.");
      content.push({ type: "image", data: image.base64, mimeType: image.mediaType });
    }
  }
  return { content, ...(message.isError ? { isError: true } : {}) };
}

/**
 * Answer session/request_permission for a call that will wait on the bridge. The client applies its
 * own approval before it runs the tool, so allowing the call once here grants nothing by itself. The
 * adapter passes the server and tool from structured agent fields, never from a title. Anything
 * else, such as one of the agent's own file or shell tools, is cancelled.
 */
export function acpToolPermissionReply(
  id: JsonRpcId,
  params: unknown,
  bridge: AcpToolBridge,
  identity: { server: string; tool: string } | undefined,
): JsonRpcFrame {
  if (identity && identity.server === bridge.mcpServer.name && bridge.hasTool(identity.tool)) {
    const choices = isRecord(params) && Array.isArray(params.options) ? params.options : [];
    const allow = choices.find(choice => isRecord(choice) && choice.kind === "allow_once" && typeof choice.optionId === "string");
    if (allow) return buildPermissionSelectedFrame(id, allow.optionId);
  }
  return buildPermissionCancelledFrame(id);
}
