import { allowExtendedParity, LINK_CHILD_PARITY_PATH } from "../../link/child-parity";
import { LINK_OFFER, signedLinkCapabilities, validLinkOffer } from "../../link/relay-capabilities";
import type { Server } from "bun";
import { createHash } from "node:crypto";
import { codexCompatibleUrl } from "../../codex/context-compat";
import {
  LINK_RELAY_AUTH_FAILED_CODE, LINK_RELAY_AUTH_PATH, LINK_RELAY_AUTH_TIMEOUT_MS, LINK_RELAY_AUTH_VERSION, LINK_RELAY_CONNECTION_HEADER,
  LINK_RELAY_CONNECTION_PROOF_HEADER, LINK_RELAY_PROBE_HEADER, LINK_RELAY_RESPONSE_CANCEL_HEADER, LINK_RELAY_SESSION_HEADER, linkConnectionProof,
  LINK_RELAY_PERSISTENT_HEADER, LINK_RELAY_PERSISTENT_PROOF_HEADER, linkPersistentProof,
  linkRelayProof, linkRelayProofMatches, LINK_RELAY_WS_STATE_HEADER, LINK_RELAY_WS_STATE_PROOF_HEADER, linkWebsocketStateProof,
} from "../../link/relay-auth";
import { parseLinkPeerReport, type LinkPeerObservations } from "../../link/peer-report";
import { readChildAcpQuota, type ChildAcpQuotaBook } from "../../link/child-quota-advert";
import { linkActivityCounts, type LinkActivity, type LinkHttpDeliveryOutcome } from "../../link/child-activity";
import { HOME_UNREACHABLE_CODE } from "../../client/home-unreachable";
import type { LinkSessionGrant, LinkUpgradeOutcome } from "./link-websocket";
import type { LinkTrafficBook } from "../../link/traffic";
import { LINK_HOME_FEATURES_HEADER } from "../../link/request-compression";
import { linkRelayWaitObserver } from "./link-websocket-limits";
import { LINK_TURN_HEADER, linkProjectionSource, noteCancellableLinkCatalog, noteLinkCompact, type VerifiedLinkBinding } from "../link-turn";

const RELAY_ERROR_BODY_LIMIT = 4_096;

function observeRelayError(response: Response) {
  if (response.status !== 503 || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) return;
  let bytes: Uint8Array | undefined = new Uint8Array(RELAY_ERROR_BODY_LIMIT);
  let length = 0;
  return {
    append(chunk: Uint8Array): void {
      if (!bytes) return;
      if (length + chunk.byteLength > bytes.byteLength) { bytes = undefined; return; }
      bytes.set(chunk, length);
      length += chunk.byteLength;
    },
    failed(): boolean {
      if (!bytes) return false;
      try {
        const body: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)));
        const code = body && typeof body === "object" && "code" in body ? body.code : undefined;
        return code === HOME_UNREACHABLE_CODE || code === LINK_RELAY_AUTH_FAILED_CODE;
      } catch { return false; }
    },
  };
}

export interface LinkCatalogServed { linkId: string | null; keyId: string | null; etag: string; sourceEtag?: string }

interface Session {
  peer: string;
  keyId: string;
  linkId: string;
  fingerprint: string;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
  release: () => void;
  generation: string | undefined;
  extendedReport: boolean;
  clientCancellation: boolean;
}

export interface LinkRelaySessionOptions {
  fingerprints: (keyId: string, linkId: string) => readonly string[];
  /** Tests can use a bounded shorter reservation; production uses five seconds. */
  reservationMs?: number;
  /** Where a verified challenge records the Child's report, and a known link's version mismatch. */
  peers?: LinkPeerObservations;
  /** Where a verified challenge records the ACP quota its ocx-child advertised; display only. */
  acpQuotas?: Pick<ChildAcpQuotaBook, "record">;
  connectionGeneration?: (linkId: string) => string | undefined;
  /** Per-link model-traffic book owned by the listener lifecycle (D5); survives rebinds. */
  activity?: LinkActivity;
  /**
   * Called after a 200 `GET /v1/catalog` body was read to the end and the stream closed. linkId comes from the relay
   * session; a legacy key admission gives null and the response's `x-opencodex-key-id`. The etag is the sha256 of the
   * bytes served, the same value as `catalogEtag(body)`. Cancel, abort, a read error and HEAD report nothing.
   */
  catalogServed?: (served: LinkCatalogServed) => void;
  upgrade?: (req: Request, server: Server<unknown>, grant: LinkSessionGrant) => LinkUpgradeOutcome;
  websocketAdvertised?: () => boolean;
  /**
   * A relayed POST /v1/responses on a verified session, before dispatch: it may return results a
   * closed link WebSocket of the same link and own thread was waiting for (link-websocket.ts holds).
   * Must not consume the request body. The returned decision is called once with true only when the
   * handler answered below 400, so a request refused before or after reading its body releases nothing.
   */
  observeResponsesRequest?: (linkId: string, req: Request, binding: VerifiedLinkBinding) => ((accepted: boolean) => void) | void;
  /**
   * Per-link body bytes of verified relay-session requests (#3023), owned by the listener lifecycle.
   * The response side is counted as it streams; the request side is its declared Content-Length,
   * because wrapping the native request would lose the identity Bun's requestIP/timeout need.
   */
  traffic?: LinkTrafficBook;
  /**
   * This Home's served peer features, named on every relay-auth answer (#3023) so a Child learns on
   * the very connection that will carry its body whether it may send it zstd. Absent = not named.
   */
  homeFeatures?: () => readonly string[];
}

function challengeAnswerHeaders(
  req: Request, options: LinkRelaySessionOptions,
  { fingerprint, keyId, linkId, nonce }: { fingerprint: string; keyId: string; linkId: string; nonce: string },
  generation: string | undefined, extendedReport: boolean,
): Record<string, string> {
  const connectionProof = generation === undefined ? null : linkConnectionProof(fingerprint, keyId, linkId, nonce, generation);
  let advertised = false;
  try { advertised = options.websocketAdvertised?.() === true; } catch { advertised = false; }
  const websocketProof = advertised ? linkWebsocketStateProof(fingerprint, keyId, linkId, nonce, "on") : null;
  const persistent = req.headers.get(LINK_RELAY_PERSISTENT_HEADER) === "1" ? linkPersistentProof(fingerprint, keyId, linkId, nonce) : null;
  const features = options.homeFeatures?.() ?? [];
  const caps = extendedReport ? signedLinkCapabilities({ fingerprint, keyId, linkId, nonce }, features) : {};
  const hints = features.filter(id => !id.endsWith(";req"));
  return {
    "x-opencodex-link-proof": linkRelayProof(fingerprint, "listener", keyId, linkId, nonce)!,
    "cache-control": "no-store",
    ...caps,
    ...(hints.length > 0 ? { [LINK_HOME_FEATURES_HEADER]: hints.join(",") } : {}),
    ...(persistent ? { [LINK_RELAY_PERSISTENT_PROOF_HEADER]: persistent } : {}),
    ...(connectionProof ? { [LINK_RELAY_CONNECTION_HEADER]: generation!, [LINK_RELAY_CONNECTION_PROOF_HEADER]: connectionProof } : {}),
    ...(websocketProof ? { [LINK_RELAY_WS_STATE_HEADER]: "on", [LINK_RELAY_WS_STATE_PROOF_HEADER]: websocketProof } : {}),
  };
}

/** Bind only this verified connection. Never retain a reservation or raw credential. */
function verifiedBinding({ keyId, linkId, fingerprint, clientCancellation }: Session, options: LinkRelaySessionOptions): VerifiedLinkBinding {
  return { linkId, keyId, clientCancellation, current: () => options.fingerprints(keyId, linkId).includes(fingerprint) };
}

function bindLinkRoute(
  req: Request, path: string, verified: Session | undefined, options: LinkRelaySessionOptions,
): { decide?: (accepted: boolean) => void } | undefined {
  if (verified?.clientCancellation && path === "/v1/catalog") noteCancellableLinkCatalog(req, verified.keyId);
  const compact = path === "/v1/responses/compact";
  if (req.method !== "POST" || (path !== "/v1/responses" && !compact)) return {};
  const binding = verified ? verifiedBinding(verified, options) : null;
  if (compact) {
    noteLinkCompact(req, binding);
    return {};
  }
  let decide: ((accepted: boolean) => void) | undefined;
  if (binding) {
    try { decide = options.observeResponsesRequest?.(binding.linkId, req, binding) ?? undefined; }
    catch { /* observation never blocks the request */ }
  }
  // Legacy admission still serves ordinary requests. The non-token survives the Request clone, then claim() strips it.
  if (!binding || !req.headers.has(LINK_TURN_HEADER)) {
    try { req.headers.set(LINK_TURN_HEADER, "unverified"); }
    catch { decide?.(false); return undefined; }
  }
  return { decide };
}

export function createLinkRelaySessions(options: LinkRelaySessionOptions) {
  const sessions = new Map<string, Session>();
  const drains = new Set<() => void>();
  let closing = false;
  let active = 0;
  const reservationMs = options.reservationMs ?? LINK_RELAY_AUTH_TIMEOUT_MS;
  const refuse = () => new Response(null, { status: 404 });
  const peerOf = (req: Request, server: Server<unknown>): string | null => {
    const peer = server.requestIP(req);
    return peer ? `${peer.address}:${peer.port}` : null;
  };
  const acquire = () => {
    active += 1;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (--active === 0) { for (const resolve of drains) resolve(); drains.clear(); }
    };
  };
  const consume = (nonce: string): Session | undefined => {
    const session = sessions.get(nonce);
    if (session) { clearTimeout(session.timer); sessions.delete(nonce); }
    return session;
  };

  return {
    /** Forced process shutdown retires unused proofs before closing their sockets. */
    abortReservations(): void {
      closing = true;
      for (const nonce of [...sessions.keys()]) consume(nonce)?.release();
    },
    /** Refuse new work, but keep reservations and active bodies alive until they settle. */
    async drain(): Promise<void> {
      closing = true;
      if (active > 0) await new Promise<void>(resolve => drains.add(resolve));
    },
    async dispatch<T>(req: Request, server: Server<T>, dispatch: (req: Request, server: Server<T>) => Promise<Response>): Promise<Response> {
      const url = codexCompatibleUrl(req.url);
      if (url.pathname === LINK_RELAY_AUTH_PATH) {
        if (closing || req.method !== "GET" || sessions.size >= 256 || req.headers.has("upgrade")
          || req.headers.has("authorization") || req.headers.has("x-opencodex-api-key")) return refuse();
        const q = url.searchParams;
        if ([...q.keys()].length !== 5 || ["version", "key", "link", "nonce", "proof"].some(name => q.getAll(name).length !== 1)) return refuse();
        const keyId = q.get("key")!, linkId = q.get("link")!, nonce = q.get("nonce")!;
        if (q.get("version") !== LINK_RELAY_AUTH_VERSION) {
          // Unverifiable, but only for a link and key this Home issued: status names the mismatch.
          const version = q.get("version")!;
          if (/^[1-9]\d{0,3}$/.test(version) && options.fingerprints(keyId, linkId).length > 0) options.peers?.refuse(linkId, version);
          return refuse();
        }
        const peer = peerOf(req, server as Server<unknown>);
        if (!peer || sessions.has(nonce)) return refuse();
        const fingerprint = options.fingerprints(keyId, linkId).find(candidate =>
          linkRelayProofMatches(q.get("proof"), linkRelayProof(candidate, "caller", keyId, linkId, nonce)));
        if (!fingerprint) return refuse();
        options.peers?.observe(linkId, LINK_RELAY_AUTH_VERSION, parseLinkPeerReport(req.headers));
        // After the caller proof only. An advert that does not verify or parse is dropped alone; the answer stays the same.
        try {
          const quota = options.acpQuotas ? readChildAcpQuota(req.headers, fingerprint, keyId, linkId, nonce) : null;
          if (quota) options.acpQuotas!.record(linkId, quota);
        } catch { /* display only: a failed observation never refuses a verified challenge */ }
        let generation: string | undefined;
        try { generation = options.connectionGeneration?.(linkId); } catch { generation = undefined; }
        const extendedReport = validLinkOffer(req.headers.get(LINK_OFFER));
        const headers = challengeAnswerHeaders(req, options, { fingerprint, keyId, linkId, nonce }, generation, extendedReport);
        const answer = () => new Response(null, { status: 204, headers });
        // A readiness probe closes after this answer and sends no data request, so it reserves
        // nothing: no session to consume, no capacity and no drain lease held until expiry.
        if (req.headers.get(LINK_RELAY_PROBE_HEADER) === "1") return answer();
        const release = acquire();
        const timer = setTimeout(() => { consume(nonce)?.release(); }, reservationMs);
        const clientCancellation = req.headers.get(LINK_RELAY_RESPONSE_CANCEL_HEADER) === "1";
        sessions.set(nonce, { peer, keyId, linkId, fingerprint, release, timer, expiresAt: Date.now() + reservationMs, generation,
          extendedReport, clientCancellation });
        return answer();
      }
      const nonce = req.headers.get(LINK_RELAY_SESSION_HEADER);
      let release: () => void;
      let sessionLink: string | null = null;
      let verified: Session | undefined;
      let sessionGeneration: string | undefined;
      if (nonce !== null) {
        // A proof received on one HTTP socket never authorizes another socket, even on the same port.
        const session = consume(nonce);
        if (!session) return refuse();
        release = session.release;
        sessionLink = session.linkId;
        sessionGeneration = session.generation;
        if (session.peer !== peerOf(req, server as Server<unknown>) || Date.now() >= session.expiresAt
          || !options.fingerprints(session.keyId, session.linkId).includes(session.fingerprint)) {
          release(); return refuse();
        }
        if (session.extendedReport && url.pathname === LINK_CHILD_PARITY_PATH) allowExtendedParity(req);
        verified = session;
        // Keep the native Request identity: Bun's requestIP/timeout APIs need the original request.
        // The link turn header is ours alone (src/server/link-turn.ts): never accepted from a peer.
        try { req.headers.delete(LINK_RELAY_SESSION_HEADER); req.headers.delete(LINK_TURN_HEADER); } catch { release(); return refuse(); }
        if (options.upgrade && req.headers.has("upgrade")) {
          const outcome = options.upgrade(req, server as Server<unknown>, { keyId: session.keyId, linkId: session.linkId, fingerprint: session.fingerprint, release });
          if (outcome.handled) return outcome.response as Response;
        }
      } else {
        if (closing) return new Response(null, { status: 503 });
        // Older peers may still use the ordinary key admission. Its response also owns a drain lease.
        release = acquire();
      }
      // Wraps the release that every path below calls, and both halves are idempotent. A relay session counts once
      // it is validated. A legacy key counts only after a response below 400, so an unauthenticated or refused
      // request never touches inFlight or lastDataEndAt.
      const countsActivity = options.activity !== undefined && linkActivityCounts(url, req);
      const beginActivity = (): void => {
        const lease = release;
        const end = options.activity!.begin(sessionLink);
        release = () => { end(); lease(); };
      };
      if (countsActivity && sessionLink !== null) beginActivity();
      let endDelivery: ((outcome: LinkHttpDeliveryOutcome) => void) | undefined;
      if (countsActivity && sessionLink !== null && sessionGeneration !== undefined) {
        // Attribution is display-only. A session reserved just before a reconnect cannot move
        // the activity book back to a previous generation when its data request arrives later.
        try {
          if (sessionGeneration === options.connectionGeneration?.(sessionLink)) {
            endDelivery = options.activity!.beginHttpDelivery(sessionLink, sessionGeneration);
          }
        } catch { /* the relay proceeds even if the observation is unavailable */ }
      }
      const bound = bindLinkRoute(req, url.pathname, verified, options);
      if (!bound) { release(); return refuse(); }
      const decideObservation = bound.decide;
      let flow: ReturnType<LinkTrafficBook["begin"]> | undefined;
      // Observations never keep a lease: every path ends its flow here and goes on to release.
      const endFlow = (complete: boolean, delivery?: LinkHttpDeliveryOutcome): void => {
        if (delivery) {
          try { endDelivery?.(delivery); } catch { /* the request's own outcome is the one reported */ }
        }
        try { flow?.end(complete); } catch { /* the request's own outcome is the one reported */ }
      };
      try {
        flow = sessionLink !== null ? options.traffic?.begin(sessionLink) : undefined;
        if (flow) {
          const declared = req.headers.get("content-length");
          if (declared !== null && /^\d+$/.test(declared.trim())) flow.toHome(Number(declared.trim()));
          else if (req.body !== null) flow.uncounted();
        }
      } catch (error) {
        // Accounting that fails before dispatch still decides a pending body observation and returns the lease.
        decideObservation?.(false);
        endFlow(false); release();
        throw error;
      }
      // Cancellation before headers is terminal too, or a settling upstream could keep a dead transport's lease.
      // It also decides a pending body observation (not accepted) and drops its unclaimed turn token.
      const beforeHeadersAbort = () => { decideObservation?.(false); endFlow(false, "client_cancelled"); release(); };
      req.signal.addEventListener("abort", beforeHeadersAbort, { once: true });
      if (req.signal.aborted) beforeHeadersAbort();
      try {
        const response = await dispatch(req, server);
        decideObservation?.(response.status < 400 && !req.signal.aborted);
        req.signal.removeEventListener("abort", beforeHeadersAbort);
        if (countsActivity && sessionLink === null && response.status < 400 && !req.signal.aborted) beginActivity();
        if (!response.body || req.method === "HEAD") { endFlow(true, "observed"); release(); return response; }
        const reader = response.body.getReader();
        const relayError = endDelivery ? observeRelayError(response) : undefined;
        const catalogHash = options.catalogServed && req.method === "GET" && url.pathname === "/v1/catalog" && url.search === ""
          && response.status === 200 ? createHash("sha256") : null;
        const catalogKeyId = sessionLink === null ? response.headers.get("x-opencodex-key-id") : null;
        const reportCatalog = (): void => {
          if (!catalogHash) return;
          try {
            const etag = `"${catalogHash.digest("hex")}"`;
            const sourceEtag = linkProjectionSource(req, etag);
            options.catalogServed!({ linkId: sessionLink, keyId: catalogKeyId, etag, ...(sourceEtag && { sourceEtag }) });
          } catch (error) {
            console.warn(`[link] catalog pull record failed: ${error instanceof Error ? error.name : "unknown"}`);
          }
        };
        let ended = false;
        // A cancel resolves a pending read as done; that end is not a completed body.
        let cancelled = false;
        // Test-only stall signal (link-websocket-limits.ts): set from each chunk handed over until the reader asks again.
        const waitObserver = sessionLink !== null ? linkRelayWaitObserver() : null;
        let waiting = false;
        const tellWaiting = (value: boolean): void => { try { waitObserver?.(value); } catch { /* a test observer never breaks the relay */ } };
        const stopWaiting = (): void => { if (waiting) { waiting = false; tellWaiting(false); } };
        const finish = () => {
          if (ended) return;
          ended = true;
          stopWaiting();
          req.signal.removeEventListener("abort", aborted);
          release();
        };
        const cancel = async (reason?: unknown) => {
          cancelled = true;
          endFlow(false, "client_cancelled");
          try { await reader.cancel(reason); } finally { finish(); }
        };
        const aborted = () => { void cancel(req.signal.reason).catch(() => {}); };
        req.signal.addEventListener("abort", aborted, { once: true });
        if (req.signal.aborted) aborted();
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            stopWaiting();
            let next;
            try {
              next = await reader.read();
            } catch (error) {
              endFlow(false, cancelled || req.signal.aborted ? "client_cancelled" : "upstream_failure");
              finish(); controller.error(error);
              return;
            }
            try {
              if (next.done) {
                controller.close();
                endFlow(!cancelled, cancelled ? "client_cancelled" : relayError?.failed() ? "upstream_failure" : "observed");
                finish(); if (!cancelled) reportCatalog();
              } else {
                relayError?.append(next.value);
                catalogHash?.update(next.value); flow?.fromHome(next.value.byteLength); controller.enqueue(next.value);
                if (waitObserver && !ended) { waiting = true; tellWaiting(true); }
              }
            } catch (error) {
              endFlow(false, "client_cancelled"); finish(); controller.error(error);
            }
          },
          cancel,
        }, { highWaterMark: 0 });
        return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
      } catch (error) {
        decideObservation?.(false); req.signal.removeEventListener("abort", beforeHeadersAbort);
        endFlow(false, req.signal.aborted ? "client_cancelled" : "upstream_failure"); release();
        throw error;
      }
    },
  };
}
