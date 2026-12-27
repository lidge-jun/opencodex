import { expandPreviousResponseInput, previousResponseRestoredBytes } from "../../responses/state";
import { requestBodyFactsHolder } from "../request-body-facts";
import { responseReplayOwnerKey } from "../../responses/state/replay-owner";
import { connectionReplayScopeForThread, connectionReplayScopeOwnerKey } from "../../responses/state/connection-scope";
import type { HandleResponsesOptions } from "./core-options";
import { isContextPrincipalCurrent } from "../auth-cors";
import { registerLiveConfigObserver } from "../../lib/state-store-registrations";
import type { OcxConfig } from "../../types";

export function acpResumeOwner(
  principal: string | undefined,
  ownThread: string | undefined,
  connection: HandleResponsesOptions["acpResumeConnection"],
  config: Pick<OcxConfig, "apiKeys">,
) {
  if (!connection || connection.lifetime.signal.aborted) return undefined;
  const owner = connection.owner;
  let proof = owner.principal;
  if (proof) {
    if (!isContextPrincipalCurrent(proof, config)) proof = undefined;
  } else {
    proof = connectionReplayScopeOwnerKey(connectionReplayScopeForThread(owner.loopbackScope, connection.thread));
  }
  if (!proof) {
    connection.lifetime.abort();
    return undefined;
  }
  if (connection.thread !== ownThread || owner.principal !== principal) return undefined;
  const key = responseReplayOwnerKey(proof, JSON.stringify([connection.id, ownThread]));
  return key ? { key, signal: connection.lifetime.signal } : undefined;
}

const httpAcpLifetimes = new Map<string, AbortController>();
let observingHttpAcpRevocation = false;

function retireRevokedHttpAcpLifetimes(config: Pick<OcxConfig, "apiKeys">): void {
  for (const [principal, lifetime] of httpAcpLifetimes) {
    if (isContextPrincipalCurrent(principal, config)) continue;
    lifetime.abort();
    httpAcpLifetimes.delete(principal);
  }
}

function hasExplicitAcpContinuationSelector(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const record = body as Record<string, unknown>;
  return record.conversation != null || record.previous_response_id != null || Object.hasOwn(record, "stream_id");
}

export function httpAcpResumeOwner(
  principal: string | undefined,
  ownThread: string | undefined,
  config: Pick<OcxConfig, "apiKeys">,
  body?: unknown,
) {
  if (!principal || hasExplicitAcpContinuationSelector(body)) return undefined;
  if (!isContextPrincipalCurrent(principal, config)) {
    httpAcpLifetimes.get(principal)?.abort();
    httpAcpLifetimes.delete(principal);
    return undefined;
  }
  const thread = ownThread?.trim();
  if (!thread) return undefined;
  const key = responseReplayOwnerKey(principal, JSON.stringify(["http", thread]));
  if (!key) return undefined;
  let lifetime = httpAcpLifetimes.get(principal);
  if (!lifetime || lifetime.signal.aborted) {
    lifetime = new AbortController();
    httpAcpLifetimes.set(principal, lifetime);
    if (!observingHttpAcpRevocation) {
      observingHttpAcpRevocation = true;
      registerLiveConfigObserver("http-acp-resume-lifetimes", retireRevokedHttpAcpLifetimes);
    }
  }
  return { key, signal: lifetime.signal };
}

/** Direct and combo ingress use the same credential-first, connection-local replay authority. */
export function selectResponseReplayOwner(
  strict: boolean,
  principal: string | undefined,
  ownThread: string | undefined,
  options: Pick<HandleResponsesOptions, "inboundTransport" | "admission" | "replayScope">,
) {
  const credentialOwnerKey = strict ? responseReplayOwnerKey(principal, ownThread) : undefined;
  const replayConnectionScope = credentialOwnerKey === null && options.inboundTransport === "websocket"
    && options.admission?.kind === "loopback"
    ? connectionReplayScopeForThread(options.replayScope, ownThread) : undefined;
  return {
    replayOwnerKey: strict ? credentialOwnerKey ?? connectionReplayScopeOwnerKey(replayConnectionScope) ?? null : undefined,
    replayConnectionScope,
  };
}

/**
 * Expand a request's own previous_response_id, once, at its ingress. A chained turn sends a small message and gets a
 * whole image history back, so its size is noted for the reclaim after the turn ends (#10279).
 */
export function expandRequestHistory(req: Request, body: unknown, threadId: string | undefined, ownerKey: string | null | undefined): unknown {
  const expanded = expandPreviousResponseInput(body, threadId, ownerKey);
  const restored = previousResponseRestoredBytes(expanded);
  if (restored > 0) requestBodyFactsHolder(req).extraBytes = restored;
  return expanded;
}
