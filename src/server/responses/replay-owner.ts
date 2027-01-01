import { randomUUID } from "node:crypto";
import { expandPreviousResponseInput, previousResponseRestoredBytes } from "../../responses/state";
import { requestBodyFactsHolder } from "../request-body-facts";
import { responseReplayOwnerKey } from "../../responses/state/replay-owner";
import { connectionReplayScopeForThread, connectionReplayScopeOwnerKey } from "../../responses/state/connection-scope";
import type { HandleResponsesOptions } from "./core-options";
import { isContextPrincipalCurrent } from "../auth-cors";
import { principalScopedSessionId } from "../caller-session-identity";
import { currentRequestIsLocal } from "../../lib/request-peer-scope";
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
/** Process-local namespace for keyless local callers. It is not a credential and equals no principal. */
const LOOPBACK_ACP_AUTHORITY = `loopback:${randomUUID()}`;
const MAX_CLIENT_SESSION_LENGTH = 256;
/** `x-claude-code-session-id` is absent because Claude Code subagents share their parent's value. */
const CLIENT_SESSION_HEADERS = [
  "session-id", "session_id", "x-session-id", "x-session-affinity", "x-opencode-session", "x-conversation-id",
] as const;

interface HttpAcpClientScope {
  session?: string;
  loopback?: boolean;
}

function clientSession(value: unknown): string | undefined {
  const session = typeof value === "string" ? value.trim() : "";
  return session.length > 0 && session.length <= MAX_CLIENT_SESSION_LENGTH && !/[\x00-\x1f\x7f]/.test(session)
    ? session : undefined;
}

/**
 * ACP continuity for HTTP clients without a Codex thread-id or an API key. Loopback scope needs the
 * listener's own locality record, since a tunnel's remote clients also arrive from a loopback peer.
 */
export function httpAcpClientScope(
  headers: Headers,
  body: unknown,
  options: Pick<HandleResponsesOptions, "admission" | "inboundWire" | "promptCacheKeyIsSharedCohort"
    | "advisorInternal" | "internalSidecarCall" | "internalDecisionCall" | "visionDescribeTerminal">,
): HttpAcpClientScope {
  if (options.advisorInternal || options.internalSidecarCall || options.internalDecisionCall || options.visionDescribeTerminal) return {};
  const loopback = options.admission?.kind === "loopback" && currentRequestIsLocal();
  if (options.inboundWire === "anthropic" || headers.has("x-codex-parent-thread-id")) return { loopback };
  const cacheKey = options.promptCacheKeyIsSharedCohort !== true && body && typeof body === "object"
    ? clientSession((body as { prompt_cache_key?: unknown }).prompt_cache_key) : undefined;
  // Ingress writes a promoted prompt_cache_key into session_id, where it would outrank the client's own
  // headers. It is recomputed here because retries copy the headers without saying what was promoted.
  const promoted = cacheKey && options.admission ? principalScopedSessionId(cacheKey, options.admission) : undefined;
  const named = CLIENT_SESSION_HEADERS.map(name => {
    const value = clientSession(headers.get(name));
    return name === "session_id" && value === promoted ? undefined : value;
  }).find(value => value !== undefined);
  return { loopback, session: named ?? cacheKey };
}

const httpAcpAuthorityIsCurrent = (authority: string, config: Pick<OcxConfig, "apiKeys">): boolean =>
  authority === LOOPBACK_ACP_AUTHORITY || isContextPrincipalCurrent(authority, config);

function retireRevokedHttpAcpLifetimes(config: Pick<OcxConfig, "apiKeys">): void {
  for (const [principal, lifetime] of httpAcpLifetimes) {
    if (httpAcpAuthorityIsCurrent(principal, config)) continue;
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
  client: HttpAcpClientScope = {},
) {
  const authority = principal ?? (client.loopback ? LOOPBACK_ACP_AUTHORITY : undefined);
  if (!authority || hasExplicitAcpContinuationSelector(body)) return undefined;
  if (!httpAcpAuthorityIsCurrent(authority, config)) {
    httpAcpLifetimes.get(authority)?.abort();
    httpAcpLifetimes.delete(authority);
    return undefined;
  }
  const thread = ownThread?.trim();
  if (!thread && !client.session) return undefined;
  const key = responseReplayOwnerKey(authority, JSON.stringify(thread ? ["http", thread] : ["http-session", client.session]));
  if (!key) return undefined;
  let lifetime = httpAcpLifetimes.get(authority);
  if (!lifetime || lifetime.signal.aborted) {
    lifetime = new AbortController();
    httpAcpLifetimes.set(authority, lifetime);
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

export function expandRequestHistory(req: Request, body: unknown, threadId: string | undefined, ownerKey: string | null | undefined): unknown {
  const expanded = expandPreviousResponseInput(body, threadId, ownerKey);
  const restored = previousResponseRestoredBytes(expanded);
  if (restored > 0) requestBodyFactsHolder(req).extraBytes = restored;
  return expanded;
}
