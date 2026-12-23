import type { Server, ServerWebSocket } from "bun";
import { JsonContainerCounter, jsonContainerLimitMessage } from "../../lib/json-container-count";
import { anthropicErrorResponse } from "../outbound";
import { cliCatalogKind, rewriteCliCatalogResponse, type CliCatalogKind } from "./cli-catalog";
import type { PemKeyPair } from "./local-ca";
import type { PickerModelEntry } from "./picker-bootstrap";
import { upstreamRelayUrl } from "./upstream-relay-url";
import { relayClose, relayMessage, relayOpen, upgradeRelay, type RelayState } from "./websocket-relay";

/**
 * TLS listener that terminates intercepted `api.anthropic.com` tunnels.
 *
 * The CONNECT proxy splices a Claude Code tunnel onto this socket; the client then speaks
 * HTTPS believing it reached Anthropic. Messages traffic is rewritten to a loopback URL and
 * handed to the router's own request handler, which already knows how to route mapped models
 * to providers and pass genuine Claude models through with the caller's subscription
 * credential. Every other path (usage, feedback, model listings, …) is relayed verbatim to
 * the real upstream so the client keeps behaving like a first-party install. The one exception
 * is the Claude Code CLI's own picker catalog, which `cliCatalog` may extend (cli-catalog.ts).
 */

export const CLAUDE_INTERCEPT_UPSTREAM = "https://api.anthropic.com";

const INTERCEPTED_PATHS = new Set(["/v1/messages", "/v1/messages/count_tokens"]);

const HOP_BY_HOP_HEADERS = new Set([
  "connection", "keep-alive", "transfer-encoding", "upgrade", "te", "trailer",
  "proxy-authenticate", "proxy-authorization", "proxy-connection", "host", "content-length",
  "accept-encoding",
]);

// fetch() transparently decodes the body, so the encoding headers would describe bytes the
// client never sees.
const RESPONSE_STRIP_HEADERS = new Set([
  "connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length",
]);

// Bun's server.requestIP() returns null for a newly constructed Request, so keep the
// kernel-observed peer address keyed by the rewritten Request for downstream local-only checks.
const rewrittenRequestPeers = new WeakMap<Request, string>();

/** The whole body, or null once it holds too many objects and arrays; the rest is then not read. */
async function readForModel(req: Request): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = req.body?.getReader();
  if (!reader) return new Uint8Array(0);
  // Compressed bytes are not JSON text. Their model is not readable here either.
  const encoding = (req.headers.get("content-encoding") ?? "").trim().toLowerCase();
  const containers = encoding === "" || encoding === "identity" ? new JsonContainerCounter() : undefined;
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (containers?.add(value)) {
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
    length += value.byteLength;
  }
  const body = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) { body.set(chunk, at); at += chunk.byteLength; }
  return body;
}

export function interceptedRequestPeerAddress(req: Request): string | undefined {
  return rewrittenRequestPeers.get(req);
}

export function isClaudeInterceptedPath(pathname: string, method: string): boolean {
  return method === "POST" && INTERCEPTED_PATHS.has(pathname);
}

/**
 * Rebuild the request as if the client had dialled the router directly on loopback: the
 * admission and Host checks then take the same path a plain loopback bind always has.
 */
export function rewriteInterceptedRequest(req: Request, loopbackOrigin: string): Request {
  const url = new URL(req.url);
  const headers = new Headers(req.headers);
  headers.set("host", loopbackOrigin.replace(/^https?:\/\//, ""));
  return new Request(`${loopbackOrigin}${url.pathname}${url.search}`, {
    method: req.method,
    headers,
    body: req.body,
    signal: req.signal,
    redirect: "manual",
    // @ts-expect-error -- streaming request bodies require half duplex under the fetch spec.
    duplex: "half",
  });
}

export function forwardHeadersForUpstream(source: Headers): Headers {
  const headers = new Headers();
  source.forEach((value, name) => {
    if (!HOP_BY_HOP_HEADERS.has(name.toLowerCase())) headers.append(name, value);
  });
  return headers;
}

export async function relayToUpstream(req: Request, upstreamBase: string, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  let upstream: Response;
  try {
    const target = upstreamRelayUrl(upstreamBase, req.url).href;
    upstream = await fetchImpl(target, {
      method: req.method,
      headers: forwardHeadersForUpstream(req.headers),
      body: hasBody ? req.body : undefined,
      signal: req.signal,
      redirect: "manual",
      // @ts-expect-error -- streaming request bodies require half duplex under the fetch spec.
      duplex: "half",
    });
  } catch (error) {
    return Response.json(
      { type: "error", error: { type: "api_error", message: `intercept relay failed: ${error instanceof Error ? error.message : String(error)}` } },
      { status: 502 },
    );
  }
  const headers = new Headers();
  upstream.headers.forEach((value, name) => {
    if (!RESPONSE_STRIP_HEADERS.has(name.toLowerCase())) headers.append(name, value);
  });
  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
}

export interface ClaudeInterceptListenerOptions<T = undefined> {
  leaf: PemKeyPair;
  /** Router request handler; receives the loopback-rewritten request and the intercept server. */
  dispatch: (req: Request, server: Server<T>) => Promise<Response>;
  /** Per-request decision for every path; absent preserves the existing path split. */
  route?: (req: Request) => "router" | "relay-native";
  /**
   * Async per-request route decision with lazy body `model` peeking. Calling `peekModel()`
   * buffers the request body once and reconstructs the Request transparently for downstream
   * dispatch or upstream relay; leaving it uncalled preserves streaming zero-copy behavior.
   */
  routeRequest?: (req: Request, peekModel: () => Promise<string | null>) => Promise<"router" | "relay-native"> | "router" | "relay-native";
  /**
   * Rows to merge into a relayed Claude Code CLI picker catalog, or null to relay it unchanged.
   * Consulted for every catalog GET, including ones `route` sends to the native upstream.
   */
  cliCatalog?: (req: Request, kind: CliCatalogKind) => Promise<readonly PickerModelEntry[] | null>;
  upstreamBase?: string;
  maxRequestBodySize?: number;
  idleTimeout?: number;
  fetchImpl?: typeof fetch;
  /** Test seam: bind a fixed port instead of an ephemeral one. */
  port?: number;
}

/** Bind the intercept TLS listener on an ephemeral loopback port. */
export function startClaudeInterceptListener<T = undefined>(options: ClaudeInterceptListenerOptions<T>): Server<T> {
  const upstreamBase = options.upstreamBase ?? CLAUDE_INTERCEPT_UPSTREAM;
  let loopbackOrigin = "";
  const server = Bun.serve<T>({
    port: options.port ?? 0,
    hostname: "127.0.0.1",
    tls: { cert: options.leaf.certPem, key: options.leaf.keyPem },
    idleTimeout: options.idleTimeout ?? 255,
    ...(options.maxRequestBodySize !== undefined ? { maxRequestBodySize: options.maxRequestBodySize } : {}),
    websocket: {
      idleTimeout: 0,
      open: ws => relayOpen(ws as unknown as ServerWebSocket<RelayState>),
      message: (ws, message) => relayMessage(ws as unknown as ServerWebSocket<RelayState>, message),
      close: (ws, code, reason) => relayClose(ws as unknown as ServerWebSocket<RelayState>, code, reason),
    },
    async fetch(req, requestServer) {
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        // An upgrade carries no body, so the async decision sees no model.
        const decision = options.routeRequest ? await options.routeRequest(req, async () => null) : options.route?.(req);
        return upgradeRelay(req, requestServer, decision === "relay-native" ? CLAUDE_INTERCEPT_UPSTREAM : upstreamBase);
      }
      const url = new URL(req.url);
      const intercepted = isClaudeInterceptedPath(url.pathname, req.method);
      let activeReq = req;
      let native: boolean;
      if (options.routeRequest) {
        let bufferedBody: Uint8Array<ArrayBuffer> | null = null;
        let tooManyContainers = false;
        const peekModel = async (): Promise<string | null> => {
          if (!intercepted || tooManyContainers) return null;
          if (bufferedBody === null) {
            const read = await readForModel(req);
            if (read === null) { tooManyContainers = true; return null; }
            bufferedBody = read;
          }
          try {
            const parsed = JSON.parse(new TextDecoder().decode(bufferedBody)) as { model?: unknown };
            return typeof parsed?.model === "string" ? parsed.model : null;
          } catch {
            return null;
          }
        };
        native = (await options.routeRequest(req, peekModel)) === "relay-native";
        // Its model was not read, so neither destination is known to be the right one.
        if (tooManyContainers) return anthropicErrorResponse(413, jsonContainerLimitMessage(), "request_too_large", "inbound_body_too_large");
        if (bufferedBody !== null) {
          activeReq = new Request(req.url, {
            method: req.method,
            headers: new Headers(req.headers),
            body: bufferedBody,
            signal: req.signal,
            redirect: "manual",
          });
        }
      } else {
        native = options.route?.(req) === "relay-native";
      }
      if (!native && intercepted) {
        const rewritten = rewriteInterceptedRequest(activeReq, loopbackOrigin);
        const peerAddress = requestServer.requestIP?.(req)?.address;
        if (peerAddress) rewrittenRequestPeers.set(rewritten, peerAddress);
        return options.dispatch(rewritten, requestServer);
      }
      const upstream = native ? CLAUDE_INTERCEPT_UPSTREAM : upstreamBase;
      const catalog = options.cliCatalog ? cliCatalogKind(activeReq.method, url.pathname) : null;
      if (catalog) {
        let models: readonly PickerModelEntry[] | null = null;
        try { models = await options.cliCatalog!(activeReq, catalog); } catch { /* Fail open: relay unchanged. */ }
        if (models && models.length > 0) {
          return rewriteCliCatalogResponse(await relayToUpstream(activeReq, upstream, options.fetchImpl), catalog, models);
        }
      }
      return relayToUpstream(activeReq, upstream, options.fetchImpl);
    },
  });
  loopbackOrigin = `http://127.0.0.1:${server.port}`;
  return server;
}
