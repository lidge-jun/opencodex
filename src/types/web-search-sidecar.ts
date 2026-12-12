import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";

export interface OcxWebSearchSidecarConfig {
  /** Use the conversation provider's native search instead of any search sidecar. */
  useProviderSearch?: boolean;
  /** Explicit Anthropic account pool; unset inherits the request's instance. */
  anthropicInstance?: AnthropicInstanceId;
  /** Master switch. Default: enabled when a forward (ChatGPT) provider exists and the caller is logged in. */
  enabled?: boolean;
  /**
   * Which backend actually runs the server-side search. "openai" replays the hosted web_search via
   * the ChatGPT forward provider (gpt-mini sidecar); "anthropic" runs web_search_20250305 on a Claude
   * model authenticated by the STORED anthropic OAuth credential. "xai" runs Grok hosted web_search
   * and optional x_search through stored Grok OAuth. "gemini" (google_search grounding via the
   * Antigravity CCA transport) and "exa" (non-LLM search JSON via an operator key) are explicit-only
   * and stay inactive until their executors ship. "routed" dispatches the hosted web_search tool to
   * the operator-NAMED keyed openai-responses provider — webSearchSidecar.model is
   * provider-namespaced ("provider/model"), and the named deployment must implement the hosted tool
   * (Azure OpenAI /openai/v1 is the reference target). Unset ALWAYS resolves to "openai"; no backend
   * is ever auto-selected from credential availability (that once sent incompatible models to the
   * Anthropic API — see resolveSidecarBackend).
   */
  backend?: "openai" | "anthropic" | "xai" | "gemini" | "exa" | "routed";
  /** Sidecar model that runs the real server-side web_search; for the "routed" backend it is provider-namespaced ("provider/model"). */
  model?: string;
  /**
   * Operator-supplied Exa API key for the "exa" backend. Management GET responses never echo it,
   * and src/lib/redact.ts strips it from any logged structure or error string.
   */
  exaApiKey?: string;
  /**
   * Opt-in X (Twitter) search for the xai backend: adds the hosted x_search tool next to
   * web_search. Limits are doc-validated at the management layer AND in the executor:
   * handles <=20 per list, allow XOR exclude, ISO-8601 dates.
   */
  xSearch?: {
    enabled?: boolean;
    allowedXHandles?: string[];
    excludedXHandles?: string[];
    fromDate?: string;
    toDate?: string;
  };
  /** Reasoning effort for the sidecar — "minimal" (non-thinking) keeps it fast/cheap. */
  reasoning?: string;
  /** Max searches executed per main-model turn (loop guard). */
  maxSearchesPerTurn?: number;
  /** Sidecar fetch timeout (ms). */
  timeoutMs?: number;
  /**
   * Config-file-only deadline (ms) for continuous routed-model response-body raw-byte inactivity
   * during a web-search turn. Default 200000. Must be an integer from 1 through 2147483647.
   */
  routedModelStallTimeoutMs?: number;
  /**
   * Stream the routed model's leading output (text/thinking deltas) live instead of buffering the
   * whole iteration. Live delivery stops at the first tool-call boundary so web_search interception
   * stays atomic. Tradeoff: text the model emits BEFORE deciding to search — which buffered mode
   * silently drops — becomes visible to the client and may partially repeat in the post-search
   * answer. Default: false (buffered, previous behavior).
  */
  streamRoutedModelOutput?: boolean;
}
