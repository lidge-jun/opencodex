import { ADVISOR_SERVER_TOOL_NAME, isAdvisorCallInput, isAdvisorResultContent } from "../adapters/anthropic/advisor-tool";
import { createHash } from "node:crypto";
import { CLIENT_ERROR_CONTRACTS } from "../lib/client-error-body";
import { isFutureReasoningEnvelope, OCX_REASONING_PREFIX } from "../responses/reasoning-envelope";
import { STRUCTURED_OUTPUT_NOT_CONFORMING_REASON } from "../responses/incomplete-reason";

export type Rec = Record<string, unknown>;

/** Carries the serving attempt's credential mask to the Messages translation of its refusal text. */
export interface RefusalMask { apply?: (text: string) => string }

export function isRec(v: unknown): v is Rec {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function reasoningIdentityDigest(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

/** Fixed-size identity that preserves protocol boundaries without retaining upstream strings. */
export function boundedReasoningIdentity(value: unknown): string {
  if (typeof value === "number") {
    if (Number.isSafeInteger(value) && value >= 0) return `n${value}`;
    if (Number.isFinite(value)) return `d${value}`;
    return Number.isNaN(value) ? "dnan" : value > 0 ? "dinf" : "d-inf";
  }
  if (typeof value === "string") {
    return `s${reasoningIdentityDigest(value)}`;
  }
  if (value === null) return "z";
  if (typeof value === "boolean") return value ? "b1" : "b0";
  if (Array.isArray(value)) return `a${reasoningIdentityDigest(JSON.stringify(value) ?? "[]")}`;
  // Preserve the prior String(record) category semantics without serializing untrusted trees.
  return typeof value === "object" ? "o" : "u";
}

export function uuid(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

export function anthropicUsage(usage: unknown, webSearchRequests = 0): Rec {
  const u = isRec(usage) ? usage : {};
  const details = isRec(u.input_tokens_details) ? u.input_tokens_details : {};
  const cached = typeof details.cached_tokens === "number" ? details.cached_tokens : 0;
  const cacheWrite = typeof details.cache_write_tokens === "number" ? details.cache_write_tokens : 0;
  const cacheWrite1h = typeof details.cache_write_1h_tokens === "number"
    ? Math.max(0, Math.min(details.cache_write_1h_tokens, cacheWrite)) : undefined;
  const input = typeof u.input_tokens === "number" ? u.input_tokens : 0;
  const output = typeof u.output_tokens === "number" ? u.output_tokens : 0;
  return {
    input_tokens: Math.max(0, input - cached - cacheWrite),
    output_tokens: output,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: cacheWrite,
    ...(cacheWrite1h !== undefined
      ? { cache_creation: { ephemeral_5m_input_tokens: cacheWrite - cacheWrite1h, ephemeral_1h_input_tokens: cacheWrite1h } }
      : {}),
    // Only successful searches are billed/counted (Anthropic contract; Claude Code cost accounting).
    ...(webSearchRequests > 0 ? { server_tool_use: { web_search_requests: webSearchRequests } } : {}),
  };
}

export function sseFrame(name: string, data: Rec): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function isClaudeWebSearchToolName(name: string): boolean {
  const trimmed = name.trim();
  return trimmed === "WebSearch" || /^web_search/i.test(trimmed);
}

function normalizeWebSearchDomainList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const domains = value
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map(entry => entry.trim());
  return domains.length > 0 ? domains : undefined;
}

/** Claude rejects empty or concurrent domain filters. Prefer the allow-list when both are present. */
export function sanitizeWebSearchInput(input: unknown): Rec {
  const src: Rec = isRec(input) ? { ...input } : {};
  const allowed = normalizeWebSearchDomainList(src.allowed_domains);
  const blocked = normalizeWebSearchDomainList(src.blocked_domains);
  delete src.allowed_domains;
  delete src.blocked_domains;
  if (allowed && blocked) {
    // Prefer allow-list (restrict-to) when a routed model sets both non-empty fields.
    src.allowed_domains = allowed;
  } else if (allowed) {
    src.allowed_domains = allowed;
  } else if (blocked) {
    src.blocked_domains = blocked;
  }
  return src;
}

// Preserve native server tool IDs and encrypted results so the client can replay
// web search, web fetch and Advisor exchanges on its next turn.
export function webSearchPairFromItem(item: Rec): {
  id: string; name: string; resultType: string; input: Rec; resultContent: unknown; completed: boolean;
} | undefined {
  const action = isRec(item.action) ? item.action : {};
  const completed = item.status !== "failed";
  const { use, result } = isRec(item.anthropic_blocks) ? item.anthropic_blocks : {};
  // An Advisor exchange is only ever emitted verbatim; one that fails validation is dropped rather
  // than falling through to an empty web_search below.
  if (isRec(use) && use.name === ADVISOR_SERVER_TOOL_NAME && !(isRec(result) && typeof use.id === "string"
    && isAdvisorCallInput(use.input) && isAdvisorResultContent(result.content)
    && result.tool_use_id === use.id && result.type === "advisor_tool_result")) return undefined;
  if (isRec(use) && isRec(result) && typeof use.id === "string" && isRec(use.input)
    && (use.name === "web_search" || use.name === "web_fetch"
      || (use.name === ADVISOR_SERVER_TOOL_NAME && isAdvisorCallInput(use.input) && isAdvisorResultContent(result.content)))
    && result.tool_use_id === use.id && result.type === `${use.name}_tool_result`) {
    return { id: use.id, name: use.name, resultType: result.type, input: use.input, resultContent: result.content, completed };
  }
  const id = typeof item.id === "string" && item.id.length > 0 ? item.id : `srvtoolu_${uuid()}`;
  // An item emitted before `anthropic_blocks` carried a server web_fetch as `fetch_result`.
  if (item.fetch_result !== undefined) {
    const input = { url: typeof action.url === "string" ? action.url : "" };
    return { id, name: "web_fetch", resultType: "web_fetch_tool_result", input, resultContent: item.fetch_result, completed };
  }
  const queries = Array.isArray(action.queries)
    ? action.queries.filter((q): q is string => typeof q === "string" && q.length > 0)
    : [];
  const query = typeof action.query === "string" ? action.query : "";
  const input = sanitizeWebSearchInput(
    queries.length > 1 ? { queries } : { query: queries[0] ?? query },
  );
  let resultContent: unknown;
  if (completed) {
    const hits: Rec[] = [];
    if (Array.isArray(item.sources)) {
      for (const s of item.sources) {
        if (isRec(s) && typeof s.url === "string" && s.url.length > 0) {
          hits.push({ type: "web_search_result", title: typeof s.title === "string" ? s.title : "", url: s.url });
        }
      }
    }
    resultContent = hits;
  } else {
    resultContent = { type: "web_search_tool_result_error", error_code: "unavailable" };
  }
  return { id, name: "web_search", resultType: "web_search_tool_result", input, resultContent, completed };
}

// Some clients read prompt size only at message_start. Use the forwarded prompt's
// measured floor until the upstream confirms usage in message_delta.
export function messageSnapshot(model: string, confirmedUsage?: Rec, inputTokenFloor?: number): Rec {
  const usage = confirmedUsage
    ?? (typeof inputTokenFloor === "number" && Number.isFinite(inputTokenFloor) && inputTokenFloor > 0
      ? { input_tokens: Math.trunc(inputTokenFloor), output_tokens: 0 }
      : { input_tokens: 0, output_tokens: 0 });
  return {
    id: `msg_${uuid()}`,
    type: "message",
    role: "assistant",
    content: [],
    model,
    stop_reason: null,
    stop_sequence: null,
    usage,
  };
}

/**
 * A Responses incomplete reason as the Anthropic client sees it: an output cap and a content
 * filter are real stop reasons; every other reason is a retryable overload so Claude Code backs
 * off instead of accepting a truncated turn.
 */
export function anthropicIncompleteOutcome(
  reason: unknown,
  message: unknown,
): { stopReason: "max_tokens" | "refusal" } | {
  failMessage: string;
  status?: number;
  type?: string;
  code?: string;
  upstreamDerived?: boolean;
  contract?: "structured_output_not_conforming";
} {
  if (reason === "max_output_tokens") return { stopReason: "max_tokens" };
  if (reason === "content_filter") return { stopReason: "refusal" };
  if (reason === STRUCTURED_OUTPUT_NOT_CONFORMING_REASON) {
    return {
      failMessage: CLIENT_ERROR_CONTRACTS.structured_output_not_conforming,
      status: 502,
      type: "api_error",
      code: STRUCTURED_OUTPUT_NOT_CONFORMING_REASON,
      upstreamDerived: false,
      contract: "structured_output_not_conforming",
    };
  }
  return {
    failMessage: typeof message === "string" && message.trim()
      ? message
      : `upstream response was incomplete${typeof reason === "string" ? ` (${reason})` : ""}`,
  };
}

/** A provider-minted (not `ocxr<N>`) `encrypted_content`, or `""`. */
export function nativeEncryptedReasoning(encrypted: string): string {
  return encrypted.length > 0 && !encrypted.startsWith(OCX_REASONING_PREFIX) && !isFutureReasoningEnvelope(encrypted)
    ? encrypted : "";
}

export function parseToolArguments(value: unknown): unknown {
  if (typeof value !== "string" || !value) return {};
  try { return JSON.parse(value); } catch { return {}; }
}
