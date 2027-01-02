import { Agent, request, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { Readable, Transform } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { serviceApiTokenFingerprint } from "../lib/service-secrets";
import { clearableDeadline } from "../lib/abort";
import { packageVersion } from "../lib/package-version";
import { linkAuthNegotiation } from "./link-auth-negotiation";
import { LINK_OFFER, SUPPORTED_AUTH, UNSUPPORTED_REQUIRED, singleLinkHeader, verifiedLinkCapabilities } from "../link/relay-capabilities";
import { linkPeerReportHeaders } from "../link/peer-report";
import { buildPeerFeatures } from "../remote/features";
import {
  LINK_RELAY_AUTH_PATH, LINK_RELAY_AUTH_TIMEOUT_MS, LINK_RELAY_AUTH_VERSION, LINK_RELAY_CONNECTION_HEADER,
  LINK_RELAY_CONNECTION_PROOF_HEADER, LINK_RELAY_PROBE_HEADER, LINK_RELAY_SESSION_HEADER, linkConnectionProof,
  LINK_RELAY_PERSISTENT_PROOF_HEADER, linkPersistentProof, linkRelayChallenge, linkRelayProofMatches,
} from "../link/relay-auth";
import { forgetVerifiedHomeConnection, recordVerifiedHomeConnection } from "./link-connection";
import { linkChildReportFeatures } from "../link/compatibility";
import { childLinkTraffic, type LinkTrafficBook, type LinkTrafficFlow } from "../link/traffic";
import { LINK_HOME_FEATURES_HEADER } from "../link/request-compression";
import { recordLinkHomeFeatures } from "./link-home-features";
import { applyLinkWebsocketAnswer, linkWebsocketAnswer, nextLinkPreflightSequence } from "./link-ws-advertisement";
import { legacyHomeUpload, missingPersistentHome, persistentChallengeHeaders, persistentRelayRoute } from "./link-persistent";
import { markOlderLinkCatalog } from "./older-link-catalog";

export interface BoundLinkRelayTarget {
  tunnelPort: number;
  admissionKey: string;
  linkId?: string;
  apiKeyId?: string;
}

export class LinkRelayAuthenticationError extends Error {
  constructor(readonly unrecognized = false, readonly unsupportedRequired = false, readonly answeredStatus?: number) {
    super(unrecognized ? "link relay authentication unavailable; upgrade the Home and Child or re-link"
      : unsupportedRequired ? "unsupported required link capability" : "link relay authentication failed");
    this.name = "LinkRelayAuthenticationError";
  }
}

/** Only the credential-free preflight deadline expired; no data request has begun. */
export class LinkRelayAuthTimeoutError extends Error {
  constructor() {
    super("link relay authentication timed out");
    this.name = "LinkRelayAuthTimeoutError";
  }
}

/**
 * One physical connection, ever. A closed keep-alive socket cannot trigger a silent reconnect.
 * Exported for the link WebSocket's upgrade (link-ws-transport.ts), which runs on the same kind of connection.
 */
export class SingleConnectionAgent extends Agent {
  socket: Socket | undefined;
  private opened = false;
  private closeFlight?: Promise<void>;
  /** Drain the socket close event before the request reports a terminal outcome. */
  close(): Promise<void> {
    if (this.closeFlight) return this.closeFlight;
    const socket = this.socket;
    this.closeFlight = !socket || socket.closed ? Promise.resolve()
      : new Promise<void>(resolve => { socket.once("close", () => resolve()); });
    this.destroy();
    return this.closeFlight;
  }
  override createConnection(...[options, callback]: Parameters<Agent["createConnection"]>): ReturnType<Agent["createConnection"]> {
    if (this.opened) {
      if (!callback) throw new LinkRelayAuthenticationError();
      callback(new LinkRelayAuthenticationError(), this.socket!);
      return undefined;
    }
    this.opened = true;
    this.socket = super.createConnection(options, callback) as Socket;
    return this.socket;
  }
}

export function requestOnConnection(
  url: URL, init: RequestInit, agent: SingleConnectionAgent, authenticatedSocket?: Socket, onSent?: (bytes: number) => void,
  onUploadSettled?: (finished: boolean) => void, onBodySettled?: () => void,
): Promise<IncomingMessage> {
  // Nothing below keeps `init`: listeners on the request live until its connection closes, and a
  // prepared body must not stay reachable through them after its write completed.
  const method = init.method ?? "GET", signal = init.signal ?? undefined, initHeaders = init.headers;
  let pendingBody = init.body;
  return new Promise((resolve, reject) => {
    // Once: true when every body write completed, false when the request or its socket closed first.
    // Response headers alone prove neither, since a Home may answer before it reads the upload, so
    // the caller's body lease (onBodySettled) is released here too.
    let uploadSettled = false;
    const settleUpload = (finished: boolean) => {
      if (uploadSettled) return;
      uploadSettled = true;
      onUploadSettled?.(finished);
      onBodySettled?.();
    };
    const headers = Object.fromEntries(new Headers(initHeaders));
    // No implicit decompression negotiation; handle an explicitly encoded response below anyway.
    headers["accept-encoding"] = "identity";
    const outgoing = request(url, {
      method, headers, agent, signal,
      maxHeaderSize: 64 * 1024,
    }, resolve);
    outgoing.on("error", reject);
    outgoing.once("close", () => settleUpload(false));
    outgoing.on("upgrade", (_response, socket) => { socket.destroy(); reject(new LinkRelayAuthenticationError()); });
    outgoing.on("socket", socket => {
      if (authenticatedSocket && socket !== authenticatedSocket) outgoing.destroy(new LinkRelayAuthenticationError());
      // Before the agent's own close listener, so a cut upload is settled before the request reports its end.
      socket.once("close", () => settleUpload(false));
    });
    void (async () => {
      const body = pendingBody;
      pendingBody = null;
      if (body instanceof ReadableStream) {
        const reader = body.getReader();
        const abort = () => { void reader.cancel(signal?.reason).catch(() => {}); };
        signal?.addEventListener("abort", abort, { once: true });
        outgoing.once("close", abort);
        try {
          for (;;) {
            signal?.throwIfAborted();
            const next = await reader.read();
            if (next.done) break;
            // Await the write callback: upstream backpressure never buffers the whole upload.
            await new Promise<void>((done, fail) => outgoing.write(next.value,
              error => error ? fail(error) : done()));
            onSent?.(next.value.byteLength);
          }
          settleUpload(true);
        } finally {
          signal?.removeEventListener("abort", abort);
          outgoing.removeListener("close", abort);
          try { await reader.cancel(); } catch { /* preserve the upload outcome */ }
          reader.releaseLock();
        }
      } else if (body != null) {
        if (typeof body === "string" || body instanceof Uint8Array) {
          // Counted once the socket took it, like each streamed chunk; a write that never completes counts
          // nothing, and the body settles with its write or with the request's close.
          const bytes = typeof body === "string" ? Buffer.byteLength(body) : body.byteLength;
          outgoing.write(body, error => {
            if (error) { settleUpload(false); return; }
            onSent?.(bytes);
            settleUpload(true);
          });
        } else throw new TypeError("unsupported link relay body");
      } else settleUpload(true);
      outgoing.end();
    })().catch(error => {
      settleUpload(false);
      outgoing.destroy(error instanceof Error ? error : new Error("link upload failed"));
      reject(error);
    });
  });
}

/**
 * A data request's flow that ends only once both halves settled: the response (through `end`) and
 * the upload (through `uploaded`). It is complete only when both finished, so a Home that answered in
 * full before reading the whole body still leaves the request incomplete and `toHomeBytes` flagged as
 * a lower bound.
 */
function untilBothSettled(flow: LinkTrafficFlow): { flow: LinkTrafficFlow; uploaded(finished: boolean): void } {
  let response: boolean | undefined, upload: boolean | undefined;
  const settle = () => { if (response !== undefined && upload !== undefined) flow.end(response && upload); };
  return {
    flow: {
      toHome: bytes => flow.toHome(bytes), fromHome: bytes => flow.fromHome(bytes), uncounted: () => flow.uncounted(),
      end(complete) { if (response === undefined) { response = complete; settle(); } },
    },
    uploaded(finished) { if (upload === undefined) { upload = finished; settle(); } },
  };
}

function responseHeaders(incoming: IncomingMessage): Headers {
  const headers = new Headers();
  for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
    headers.append(incoming.rawHeaders[i]!, incoming.rawHeaders[i + 1]!);
  }
  return headers;
}

/**
 * Node HTTP compatibility is confined here; the relay continues to expose a Web Response/stream.
 * `flow` counts the response body as it arrives on the socket, before any decoding, and ends
 * complete when the body reached its end, incomplete on a cancel or an error.
 */
async function responseOnConnection(
  incoming: IncomingMessage, agent: SingleConnectionAgent, method: string, flow?: LinkTrafficFlow,
): Promise<Response> {
  const headers = responseHeaders(incoming);
  const status = incoming.statusCode ?? 502;
  if (method === "HEAD" || status === 204 || status === 205 || status === 304) {
    for await (const chunk of incoming) flow?.fromHome((chunk as Buffer).byteLength);
    await agent.close();
    flow?.end(true);
    return new Response(null, { status, headers });
  }
  let source: Readable = incoming;
  const encoding = headers.get("content-encoding")?.trim().toLowerCase();
  const decoder = encoding === "gzip" ? createGunzip() : encoding === "deflate" ? createInflate()
    : encoding === "br" ? createBrotliDecompress() : undefined;
  if (encoding && encoding !== "identity" && !decoder) {
    throw new Error("unsupported link response encoding");
  }
  // Counted as the bytes leave the socket's stream, before any adapter queue or decoder, so a
  // cancel after they were read still counts them; pipe() keeps the caller's backpressure.
  const counter = flow ? new Transform({
    transform(chunk: Buffer, _encoding, done) { flow.fromHome(chunk.byteLength); done(null, chunk); },
  }) : undefined;
  if (counter) {
    incoming.on("error", error => counter.destroy(error));
    source = incoming.pipe(counter);
  }
  if (decoder) {
    const upstream = source;
    upstream.on("error", error => decoder.destroy(error));
    source = upstream.pipe(decoder);
  }
  const reader = (Readable.toWeb(source) as unknown as ReadableStream<Uint8Array>).getReader();
  let finished = false;
  const finish = async () => {
    if (finished) return agent.close();
    finished = true;
    if (source !== incoming) source.destroy();
    counter?.destroy();
    await agent.close();
    try { reader.releaseLock(); } catch { /* a cancelled read may still be settling */ }
  };
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) { flow?.end(true); await finish(); controller.close(); }
        else controller.enqueue(next.value);
      } catch (error) { flow?.end(false); await finish(); controller.error(error); }
    },
    async cancel(reason) {
      flow?.end(false);
      try { await reader.cancel(reason); } finally { await finish(); }
    },
  }, { highWaterMark: 0 }), { status, headers });
}

/** Test seam: the response half alone, over any readable that looks like an IncomingMessage. */
export const linkResponseOnConnectionForTests = (incoming: IncomingMessage, close: () => Promise<void>, method: string, flow?: LinkTrafficFlow) =>
  responseOnConnection(incoming, { close } as SingleConnectionAgent, method, flow);

let peerReport: Record<string, string> | undefined;

/**
 * The credential-free challenge for one connection; the proof binds this nonce to the link key. It
 * takes its preflight number when it starts, which orders the Home's WebSocket advertisement.
 */
export function relayChallenge(target: BoundLinkRelayTarget, origin: URL) {
  const preflight = nextLinkPreflightSequence();
  const challenge = linkRelayChallenge(serviceApiTokenFingerprint(target.admissionKey), target.apiKeyId!, target.linkId!);
  const probe = new URL(LINK_RELAY_AUTH_PATH, origin);
  probe.search = new URLSearchParams({ version: LINK_RELAY_AUTH_VERSION, key: target.apiKeyId!,
    link: target.linkId!, nonce: challenge.nonce, proof: challenge.caller }).toString();
  // The challenge also carries this Child's version and features for the Home's link status.
  peerReport ??= linkPeerReportHeaders(packageVersion("0.0.0"), linkChildReportFeatures(buildPeerFeatures()));
  return { challenge, probe, headers: { ...peerReport, [LINK_OFFER]: SUPPORTED_AUTH.join(",") }, preflight,
    negotiate: linkAuthNegotiation.begin(target.linkId!, target.apiKeyId!) };
}

/**
 * Verify the v2 listener before reading extensions. Keep the connection generation when its own
 * proof binds it to this nonce and key; otherwise the connection is unknown, never the old value.
 * Its Responses WebSocket state is applied under the preflight ordering rule (link-ws-advertisement.ts)
 * and returned, so an upgrade decides from its own answer.
 */
export function noteHomeConnection(
  target: BoundLinkRelayTarget, request: ReturnType<typeof relayChallenge>, response: IncomingMessage,
) {
  const { linkId, apiKeyId: keyId } = target;
  if (!linkId || !keyId) throw new LinkRelayAuthenticationError();
  const { challenge: { nonce }, preflight, negotiate } = request;
  const { headers, rawHeaders } = response;
  if (response.statusCode !== 204
    || !linkRelayProofMatches(singleLinkHeader(rawHeaders, "x-opencodex-link-proof"), request.challenge.expected)) {
    throw new LinkRelayAuthenticationError(response.statusCode === 404, false, response.statusCode);
  }
  const fingerprint = serviceApiTokenFingerprint(target.admissionKey);
  const identity = { fingerprint, keyId, linkId, nonce };
  const features = verifiedLinkCapabilities(identity, rawHeaders, buildPeerFeatures());
  const generation = singleLinkHeader(rawHeaders, LINK_RELAY_CONNECTION_HEADER);
  const proof = singleLinkHeader(rawHeaders, LINK_RELAY_CONNECTION_PROOF_HEADER);
  const verified = generation && linkRelayProofMatches(proof, linkConnectionProof(fingerprint, keyId, linkId, nonce, generation))
    ? generation : undefined;
  const auth = negotiate(verified, features);
  // A refusal still proves the independent connection metadata and orders
  // advertisements. A delayed older answer must not replace either of them.
  const websocket = linkWebsocketAnswer(headers, identity);
  if (applyLinkWebsocketAnswer(linkId, preflight, websocket)) {
    // A hint may pay the cost of preparing zstd, never select its bytes for the wire.
    recordLinkHomeFeatures(linkId, singleLinkHeader(rawHeaders, LINK_HOME_FEATURES_HEADER));
    if (verified) recordVerifiedHomeConnection(linkId, verified);
    else forgetVerifiedHomeConnection(linkId);
  }
  if (features === UNSUPPORTED_REQUIRED || linkAuthNegotiation.refused(linkId, keyId)) {
    throw new LinkRelayAuthenticationError(false, true);
  }
  // The proof belongs to this socket only, never to cached hints or the next preflight.
  const supplied = singleLinkHeader(rawHeaders, LINK_RELAY_PERSISTENT_PROOF_HEADER);
  const persistent = supplied !== null && linkRelayProofMatches(supplied, linkPersistentProof(fingerprint, keyId, linkId, nonce));
  return { features, websocket, auth, persistent };
}

/**
 * The outcome of the credential-free preflight alone: `ok` when the Home answered with a proof
 * only the holder of the link key can make, `unrecognized` for a peer without the route (404),
 * a fixed reason for a signed unsupported requirement, `auth_failed` for other refusals,
 * and `unreachable` when nothing answered in time.
 */
export type LinkRelayPreflightResult = "ok" | "unreachable" | "auth_failed" | "unrecognized" | typeof UNSUPPORTED_REQUIRED;

/**
 * Run only the preflight a relayed request starts with, on its own connection, and close it. It
 * sends no link key, no data request and no body; the Child's readiness uses it to learn whether
 * the Home answers through the tunnel right now. It is marked probe-only, so the Home reserves no
 * session for a data request that never comes. The response body is never read.
 */
export async function probeLinkRelayPreflight(
  target: BoundLinkRelayTarget, options: { timeoutMs?: number } = {},
): Promise<LinkRelayPreflightResult> {
  const timeoutMs = options.timeoutMs ?? LINK_RELAY_AUTH_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError("invalid link relay preflight timeout");
  if (!target.linkId || !target.apiKeyId) return "auth_failed";
  const origin = new URL(`http://127.0.0.1:${target.tunnelPort}`);
  let request: ReturnType<typeof relayChallenge>;
  try { request = relayChallenge(target, origin); } catch { return "auth_failed"; }
  const agent = new SingleConnectionAgent({ keepAlive: false, maxSockets: 1, maxFreeSockets: 0 });
  const deadline = clearableDeadline(timeoutMs);
  try {
    const response = await requestOnConnection(request.probe, {
      method: "GET", signal: deadline.signal, headers: { ...request.headers, [LINK_RELAY_PROBE_HEADER]: "1" },
    }, agent);
    noteHomeConnection(target, request, response);
    return "ok";
  } catch (error) {
    if (error instanceof LinkRelayAuthenticationError) {
      if (error.unsupportedRequired) return UNSUPPORTED_REQUIRED;
      return error.unrecognized ? "unrecognized" : "auth_failed";
    }
    return "unreachable";
  } finally {
    deadline.clear();
    await agent.close();
  }
}

const startsInference = (route: ReturnType<typeof persistentRelayRoute>, method: string | undefined): boolean =>
  method === "POST" && (route === "turn" || route === "summary");

const SESSION_REUSE_MS = LINK_RELAY_AUTH_TIMEOUT_MS - 3_000;

async function proveHome(
  target: BoundLinkRelayTarget, url: URL, agent: SingleConnectionAgent, headers: Record<string, string>, signal: AbortSignal, reused?: Socket,
) {
  const request = relayChallenge(target, url);
  const response = await requestOnConnection(request.probe, { method: "GET", signal, headers: { ...request.headers, ...headers } }, agent, reused);
  const socket = agent.socket;
  const { features, persistent } = noteHomeConnection(target, request, response);
  // Drain the credential-free response before the Agent can reuse its socket.
  for await (const chunk of response) {
    if (chunk.length) throw new LinkRelayAuthenticationError();
  }
  signal.throwIfAborted();
  if (!socket || socket.destroyed || socket !== agent.socket) throw new LinkRelayAuthenticationError();
  return { nonce: request.challenge.nonce, features, persistent, socket };
}

/** The body is already read, so no failure here may look like a preflight that can start over. */
async function renewSession(timeoutMs: number, caller: AbortSignal | null | undefined, prove: (signal: AbortSignal) => ReturnType<typeof proveHome>) {
  const deadline = clearableDeadline(timeoutMs, caller ?? undefined);
  try {
    return await prove(deadline.signal);
  } catch (error) {
    caller?.throwIfAborted();
    throw error instanceof LinkRelayAuthenticationError ? error : new LinkRelayAuthenticationError();
  } finally { deadline.clear(); }
}

async function closeUnsent(agent: SingleConnectionAgent, body: RequestInit["body"], onBodySettled?: () => void): Promise<void> {
  if (body instanceof ReadableStream) void body.cancel().catch(() => {});
  onBodySettled?.();
  await agent.close();
}

/**
 * Authenticate and stream one request on the SAME socket, never through an ordinary fetch. LinkRelayAuthTimeoutError
 * certifies that no data request was built. Caller aborts and later failures keep their own errors. Every link body
 * is counted here (#3023), before decoding: a request once its data request starts, an upload chunk once the socket
 * took it, a response chunk as it arrives. A failed challenge or a refused connection counts nothing.
 */
export async function fetchBoundLinkRelay(
  target: BoundLinkRelayTarget, destination: string, init: RequestInit,
  options: {
    authTimeoutMs?: number;
    traffic?: LinkTrafficBook;
    /**
     * Choose the request body once this connection's Home has proved itself and named its
     * features: a prepared body's zstd form only when this very answer names the capability.
     */
    selectBody?: (homeFeatures: readonly string[] | null) => { body: Uint8Array<ArrayBuffer>; headers: Record<string, string> };
    /** Called once the data request's body was flushed to the socket or the request was torn down. */
    onBodySettled?: () => void;
    /** Marks the boundary after which a transport failure may have dispatched the turn. */
    onDataRequestStarted?: () => void;
  } = {},
): Promise<Response> {
  const authTimeoutMs = options.authTimeoutMs ?? LINK_RELAY_AUTH_TIMEOUT_MS;
  if (!Number.isFinite(authTimeoutMs) || authTimeoutMs <= 0) throw new RangeError("invalid link relay auth timeout");
  if (!target.linkId || !target.apiKeyId) throw new LinkRelayAuthenticationError();
  const url = new URL(destination);
  if (url.origin !== `http://127.0.0.1:${target.tunnelPort}`) throw new LinkRelayAuthenticationError();
  const agent = new SingleConnectionAgent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
  const deadline = clearableDeadline(authTimeoutMs, init.signal ?? undefined);
  let dataRequestStarted = false;
  let flow: ReturnType<typeof untilBothSettled> | undefined;
  let releaseBody: (() => void) | undefined;
  const release = () => { releaseBody?.(); releaseBody = undefined; };
  try {
    const route = persistentRelayRoute(url.pathname);
    const offer = persistentChallengeHeaders(route, Boolean(init.signal));
    let home = await proveHome(target, url, agent, offer, deadline.signal);
    deadline.clear();
    const { socket } = home;
    const headers = new Headers(init.headers);
    let body = init.body;
    if (!home.persistent && startsInference(route, init.method)) {
      const provedAt = performance.now();
      const upload = await legacyHomeUpload(headers, body, init.signal, route === "summary");
      if (!upload) {
        await closeUnsent(agent, body, options.onBodySettled);
        if (linkAuthNegotiation.refused(target.linkId, target.apiKeyId)) throw new LinkRelayAuthenticationError(false, true);
        return missingPersistentHome();
      }
      body = upload.body;
      releaseBody = upload.release;
      init.signal?.throwIfAborted();
      if (socket.destroyed || socket !== agent.socket) throw new LinkRelayAuthenticationError();
      if (performance.now() - provedAt > SESSION_REUSE_MS) {
        home = await renewSession(authTimeoutMs, init.signal, signal => proveHome(target, url, agent, offer, signal, socket));
      }
    }
    headers.set(LINK_RELAY_SESSION_HEADER, home.nonce);
    if (options.selectBody) {
      const chosen = options.selectBody(home.features);
      body = chosen.body;
      for (const [name, value] of Object.entries(chosen.headers)) headers.set(name, value);
    }
    // Draining the response yielded to other preflights on this link.
    if (linkAuthNegotiation.refused(target.linkId, target.apiKeyId)) throw new LinkRelayAuthenticationError(false, true);
    dataRequestStarted = true;
    options.onDataRequestStarted?.();
    flow = target.linkId ? untilBothSettled((options.traffic ?? childLinkTraffic).begin(target.linkId)) : undefined;
    const incoming = await requestOnConnection(url, { ...init, headers, body }, agent, socket, bytes => flow?.flow.toHome(bytes),
      finished => flow?.uploaded(finished), () => { release(); options.onBodySettled?.(); });
    const answer = await responseOnConnection(incoming, agent, init.method ?? "GET", flow?.flow);
    if (route === "catalog" && !home.persistent) markOlderLinkCatalog(answer);
    return answer;
  } catch (error) {
    flow?.flow.end(false);
    const authDeadlineExpired = !dataRequestStarted && deadline.didExpire()
      && !(error instanceof LinkRelayAuthenticationError);
    await agent.close();
    // The connection is gone, so an upload that has not settled yet never will.
    release();
    flow?.uploaded(false);
    if (authDeadlineExpired && !init.signal?.aborted) throw new LinkRelayAuthTimeoutError();
    throw error;
  } finally { deadline.clear(); }
}
