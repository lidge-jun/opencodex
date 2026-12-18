/**
 * Per-conversation `CommandCode-Session-Id` header derivation for Command Code's Provider API
 * (`https://api.commandcode.ai/provider/v1`, #9845).
 *
 * Starting 2026-12-23 UTC, `/provider/v1/chat/completions`, `/provider/v1/messages`, and
 * `/provider/v1/responses` require a stable per-conversation session ID (printable ASCII, <= 256
 * chars; a UUID works). Decision models (`/provider/v1/systemone`) and image endpoints are exempt.
 *
 * Hashing trusted conversation signals into a deterministic UUIDv4-shaped digest keeps the header
 * stable across turns of one conversation, distinct across conversations and authenticated
 * principals, bounded to 36 printable ASCII characters, and free of raw caller identifiers.
 */
import { createHash, randomUUID } from "node:crypto";
import type { OcxParsedRequest, OcxProviderConfig, OcxReasoningReplayScopeRef } from "../types";
import { COMMAND_CODE_API_HOST } from "./command-code-decision-models";

export const COMMAND_CODE_SESSION_ID_HEADER = "CommandCode-Session-Id";

const PROVIDER_API_PREFIX = "/provider/v1";
const EXEMPT_PROVIDER_API_SUBPATHS = [
  `${PROVIDER_API_PREFIX}/systemone`,
  `${PROVIDER_API_PREFIX}/images`,
  `${PROVIDER_API_PREFIX}/models`,
] as const;

const INBOUND_AFFINITY_HEADERS = [
  "session_id",
  "session-id",
  "x-session-affinity",
  "x-session-id",
  "x-claude-code-session-id",
  "agent-session-id",
  "x-deepseek-harness-session-id",
  "x-opencode-session",
  "x-conversation-id",
] as const;

/**
 * Inbound session-affinity headers carried onto internal Chat/Messages-to-Responses bridge
 * requests and Command Code Responses auth rebuilds when the client did not send a canonical
 * `FORWARD_HEADERS` session header. None of these belong to `FORWARD_HEADERS`, so canonical
 * OpenAI forward endpoints never receive them.
 */
export const INTERNAL_SESSION_AFFINITY_HEADERS = [
  "commandcode-session-id",
  "x-session-affinity",
  "x-session-id",
  "x-claude-code-session-id",
  "agent-session-id",
  "x-deepseek-harness-session-id",
  "x-opencode-session",
  "x-conversation-id",
] as const;

export function copyInternalSessionAffinityHeaders(target: Headers, source: Headers): void {
  for (const name of INTERNAL_SESSION_AFFINITY_HEADERS) {
    if (target.has(name)) continue;
    const value = source.get(name)?.trim();
    if (value) target.set(name, value);
  }
}

function stripTrailingSlashes(pathname: string): string {
  let end = pathname.length;
  while (end > 0 && pathname.charCodeAt(end - 1) === 47) end -= 1;
  return end === pathname.length ? pathname : pathname.slice(0, end);
}

/**
 * True when `rawUrl` targets Command Code's Provider API inference surface over HTTPS on the
 * canonical host and default port, excluding exempt decision-model, image, and catalog paths as
 * well as the OAuth CLI `/v1/generate` path, lookalike hosts, cleartext HTTP, and nonstandard ports.
 */
export function isCommandCodeProviderApiUrl(rawUrl: string | undefined): boolean {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) return false;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:") return false;
    if (url.hostname.toLowerCase() !== COMMAND_CODE_API_HOST) return false;
    if (url.port !== "" && url.port !== "443") return false;
    const path = stripTrailingSlashes(url.pathname).toLowerCase();
    if (path !== PROVIDER_API_PREFIX && !path.startsWith(`${PROVIDER_API_PREFIX}/`)) return false;
    return !EXEMPT_PROVIDER_API_SUBPATHS.some(
      exempt => path === exempt || path.startsWith(`${exempt}/`),
    );
  } catch {
    return false;
  }
}

/**
 * True when a configured provider targets Command Code's Provider API inference surface, either
 * directly via `baseUrl` (`https://api.commandcode.ai/provider/v1`) or via an explicit
 * `chatCompletionsPath` / `responsesPath` under `/provider/v1` on the canonical HTTPS host.
 */
export function isCommandCodeProviderTarget(
  provider: Pick<OcxProviderConfig, "baseUrl" | "chatCompletionsPath" | "responsesPath">,
): boolean {
  if (isCommandCodeProviderApiUrl(provider.baseUrl)) return true;
  if (typeof provider.baseUrl !== "string" || provider.baseUrl.trim().length === 0) return false;
  const base = provider.baseUrl.replace(/\/+$/, "");
  if (provider.chatCompletionsPath && isCommandCodeProviderApiUrl(`${base}${provider.chatCompletionsPath}`)) return true;
  if (provider.responsesPath && isCommandCodeProviderApiUrl(`${base}${provider.responsesPath}`)) return true;
  return false;
}

export interface CommandCodeProviderSessionInput {
  parsed?: Pick<
    OcxParsedRequest,
    | "_codexOwnThreadId"
    | "_clientThreadId"
    | "_reasoningReplayScope"
    | "_promptCacheKeyIsSharedCohort"
    | "_admissionPrincipalId"
    | "options"
  >;
  incomingHeaders?: Headers | null;
  replayScope?: Pick<OcxReasoningReplayScopeRef, "clientThreadId" | "clientPrincipalId"> | null;
  clientPrincipalId?: string | null;
  sessionKey?: string | null;
  probeKey?: string | null;
}

function trimmedNonEmpty(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function firstInboundAffinityHeader(headers: Headers | null | undefined): string | undefined {
  if (!headers) return undefined;
  for (const name of INBOUND_AFFINITY_HEADERS) {
    const value = trimmedNonEmpty(headers.get(name));
    if (value) return value;
  }
  return undefined;
}

function deterministicSessionUuid(kind: string, value: string, principal?: string): string {
  const scopePrefix = principal ? `principal:${principal}\0` : "";
  const hex = createHash("sha256")
    .update(`command-code-provider:${scopePrefix}${kind}\0${value}`)
    .digest("hex");
  // Set RFC 4122 v4 version/variant nibbles; skipping the replaced nibbles is intentional.
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Derive a stable, printable-ASCII UUIDv4-shaped `CommandCode-Session-Id` from trusted
 * per-conversation signals. Shared or unclassified prompt-cache cohorts never collapse unrelated
 * conversations; requests with no conversation identity receive a fresh random UUID.
 */
export function resolveCommandCodeProviderSessionId(input?: CommandCodeProviderSessionInput): string {
  const parsed = input?.parsed;
  const headers = input?.incomingHeaders;
  const principal = trimmedNonEmpty(
    input?.clientPrincipalId
      ?? parsed?._reasoningReplayScope?.clientPrincipalId
      ?? parsed?._admissionPrincipalId
      ?? input?.replayScope?.clientPrincipalId,
  );

  const ownThread = trimmedNonEmpty(parsed?._codexOwnThreadId) ?? trimmedNonEmpty(headers?.get("thread-id"));
  if (ownThread) return deterministicSessionUuid("own", ownThread, principal);

  const explicitHeader = trimmedNonEmpty(headers?.get("commandcode-session-id"));
  if (explicitHeader) return deterministicSessionUuid("header", explicitHeader, principal);

  const clientThread = trimmedNonEmpty(parsed?._clientThreadId)
    ?? trimmedNonEmpty(headers?.get("x-codex-parent-thread-id"));
  if (clientThread) return deterministicSessionUuid("thread", clientThread, principal);

  const replayId = trimmedNonEmpty(parsed?._reasoningReplayScope?.clientThreadId)
    ?? trimmedNonEmpty(input?.replayScope?.clientThreadId);
  if (replayId) return deterministicSessionUuid("replay", replayId, principal);

  const affinity = firstInboundAffinityHeader(headers);
  if (affinity) return deterministicSessionUuid("affinity", affinity, principal);

  const sessionKey = trimmedNonEmpty(input?.sessionKey);
  if (sessionKey) return deterministicSessionUuid("session", sessionKey, principal);

  const cacheKey = parsed?._promptCacheKeyIsSharedCohort === false
    ? trimmedNonEmpty(parsed.options.promptCacheKey)
    : undefined;
  if (cacheKey) return deterministicSessionUuid("cache", cacheKey, principal);

  const probeKey = trimmedNonEmpty(input?.probeKey);
  if (probeKey) return deterministicSessionUuid("probe", probeKey, principal);

  return randomUUID();
}

/**
 * Attach `CommandCode-Session-Id` on outbound Command Code Provider API inference requests unless
 * the operator already configured a non-empty `CommandCode-Session-Id` header (any casing).
 */
export function applyCommandCodeProviderSessionHeader(
  headers: Record<string, string>,
  url: string,
  input?: CommandCodeProviderSessionInput,
): void {
  if (!isCommandCodeProviderApiUrl(url)) return;
  const targetLower = COMMAND_CODE_SESSION_ID_HEADER.toLowerCase();
  let hasExplicit = false;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== targetLower) continue;
    if (!hasExplicit && trimmedNonEmpty(headers[key])) {
      hasExplicit = true;
    } else {
      delete headers[key];
    }
  }
  if (hasExplicit) return;
  headers[COMMAND_CODE_SESSION_ID_HEADER] = resolveCommandCodeProviderSessionId(input);
}
