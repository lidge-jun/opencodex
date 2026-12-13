import type { OcxMessage, OcxTool } from "../types";
import { HOSTED_WEB_SEARCH_TYPES } from "../responses/hosted-tool-policy";

/** The function name the chat model sees + the name the loop intercepts. */
export const WEB_SEARCH_TOOL_NAME = "web_search";

/** True only for the result half of a hosted search pair constructed by the parser. */
export function isReplayedSearchResult(message: OcxMessage, callIds: ReadonlySet<string>): boolean {
  return message.role === "toolResult" && message.toolName === WEB_SEARCH_TOOL_NAME && callIds.has(message.toolCallId);
}

/**
 * Find the hosted `{type:"web_search", ...}` entry in a Responses request's `tools[]` and return it
 * verbatim (so its config — external_web_access/filters/user_location/search_context_size — can be
 * replayed into the sidecar's REAL web_search tool). Returns undefined when web search isn't enabled.
 */
export function extractHostedWebSearch(tools: unknown[] | undefined): Record<string, unknown> | undefined {
  if (!Array.isArray(tools)) return undefined;
  for (const t of tools) {
    if (t && typeof t === "object" && typeof (t as { type?: unknown }).type === "string"
      && HOSTED_WEB_SEARCH_TYPES.has((t as { type: string }).type)) {
      return t as Record<string, unknown>;
    }
  }
  return undefined;
}

/**
 * The synthetic function tool exposed to a chat/anthropic model in place of the dropped hosted
 * web_search. The model calls it like any function; the proxy intercepts the call and runs the real
 * search via the sidecar (the call is never relayed to Codex). `webSearch:true` flags it for the loop.
 */
export function buildWebSearchTool(): OcxTool {
  return {
    name: WEB_SEARCH_TOOL_NAME,
    description:
      "Search the web for current, real-world, or post-training-cutoff information. " +
      "Returns a concise answer synthesized from live results, with sources. " +
      "Use it whenever the user asks about recent events, versions, prices, docs, or anything you are unsure is current.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "A single search query — a focused natural-language question or keywords." },
        queries: {
          type: "array",
          items: { type: "string" },
          description: "Optional: run several related queries together in one call. Use instead of `query` to batch independent searches.",
        },
      },
      // Either `query` or `queries` is accepted; the proxy normalizes them.
    },
    webSearch: true,
  };
}
