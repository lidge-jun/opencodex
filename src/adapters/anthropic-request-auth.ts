/**
 * Anthropic Messages request authentication and endpoint selection.
 *
 * anthropic-wire.ts re-exports these helpers and still builds the Messages body.
 */
import type { IncomingMeta } from "./base";
import type { OcxParsedRequest, OcxProviderConfig } from "../types";
import { ANTHROPIC_OAUTH_BETA } from "../oauth/anthropic";
import { CLAUDE_CODE_HEADERS, claudeCodeSessionId } from "./client-fingerprint";
import { CLAUDE_CLI_SDK_PACKAGE_VERSION, CLAUDE_CLI_USER_AGENT } from "../providers/claude-cli-identity";
import { anthropicMessagesUrl } from "./anthropic-wire-shape";

function anthropicKeyUsesBearer(provider: OcxProviderConfig): boolean {
  return provider.apiKeyTransport === "bearer";
}

/** The `anthropic-version` every Messages request from this proxy pins. */
export const ANTHROPIC_API_VERSION = "2023-06-01";

/**
 * The fixed headers of every Messages request this proxy builds, before credentials. Shared by
 * the adapter and the managed native lane so both pin the same version and client identity.
 */
export function anthropicBaseRequestHeaders(stream: boolean | undefined): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "anthropic-version": ANTHROPIC_API_VERSION,
    "Accept": stream ? "text/event-stream" : "application/json",
    "User-Agent": `@anthropic-ai/sdk/${CLAUDE_CLI_SDK_PACKAGE_VERSION}`,
  };
}

/** The configured credential used by the non-OAuth Messages serializer. */
export function anthropicApiKeyForRequest(provider: OcxProviderConfig): string | undefined {
  return provider.authMode !== "oauth" && typeof provider.apiKey === "string" ? provider.apiKey : undefined;
}

/** Key-auth credential placement: `x-api-key`, or a bearer when the provider asks for one. */
export function applyAnthropicKeyAuth(headers: Record<string, string>, provider: OcxProviderConfig): void {
  const apiKey = anthropicApiKeyForRequest(provider);
  if (apiKey === undefined) return;
  if (anthropicKeyUsesBearer(provider)) headers["Authorization"] = `Bearer ${apiKey}`;
  else headers["x-api-key"] = apiKey;
}

export function resolveTranslatedAnthropicSessionKey(parsed: OcxParsedRequest, incoming?: IncomingMeta): string | undefined {
  return parsed._codexOwnThreadId?.trim()
    || parsed._clientThreadId?.trim()
    || (parsed.options.promptCacheKey?.trim() || undefined)
    || incoming?.headers?.get("x-claude-code-session-id")?.trim()
    || incoming?.headers?.get("session_id")?.trim()
    || incoming?.headers?.get("session-id")?.trim()
    || incoming?.headers?.get("thread-id")?.trim()
    || undefined;
}

/**
 * OAuth (Claude Pro/Max) credential placement: the bearer, the OAuth beta pair and the Claude
 * Code client fingerprint. Shared by the adapter and the managed native lane.
 */
export function applyAnthropicOAuthAuth(headers: Record<string, string>, accessToken: string, sessionKey?: string | null): void {
  headers["Authorization"] = `Bearer ${accessToken}`;
  headers["anthropic-beta"] = ANTHROPIC_OAUTH_BETA;
  headers["User-Agent"] = CLAUDE_CLI_USER_AGENT;
  // Match the real Claude Code CLI request fingerprint: a valid OAuth token with an empty
  // header set is a non-first-party signature. (cch billing-header signing is intentionally
  // out of scope — brittle and version-coupled.)
  Object.assign(headers, CLAUDE_CODE_HEADERS);
  headers["X-Claude-Code-Session-Id"] = claudeCodeSessionId(accessToken, sessionKey);
  headers["x-client-request-id"] = crypto.randomUUID();
}

/** The provider's Messages endpoint, refusing a base URL with an unresolved `{placeholder}`. */
export function resolveAnthropicMessagesUrl(provider: Pick<OcxProviderConfig, "baseUrl">): string {
  const url = anthropicMessagesUrl(provider.baseUrl);
  // indexOf instead of a regex: \{[^}]*\} is quadratic on brace-only input (CodeQL js/polynomial-redos).
  const openBrace = url.indexOf("{");
  const closeBrace = openBrace === -1 ? -1 : url.indexOf("}", openBrace);
  const unresolvedPlaceholder = closeBrace === -1 ? undefined : url.slice(openBrace, closeBrace + 1);
  if (unresolvedPlaceholder) {
    throw new Error(`anthropic baseUrl contains unresolved ${unresolvedPlaceholder}`);
  }
  return url;
}

/** Map a Responses reasoning effort to an Anthropic extended-thinking budget (tokens, >= 1024). */
