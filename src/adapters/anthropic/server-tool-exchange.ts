import type { AdapterEvent, OcxProviderConfig } from "../../types";
import { serverToolInput } from "../anthropic-wire";
import { advisorServerExchange, advisorServerToolDestination } from "./advisor-tool";

export interface ServerToolCall { id: string; name: string; json: string; streaming: boolean }
type ResultBlock = { type: string; tool_use_id?: unknown; content?: unknown };

/** Keeps both blocks verbatim for a replayable client copy, and drops the exchange without a matching call. */
export function serverToolExchange(block: ResultBlock, call: ServerToolCall | undefined, provider: OcxProviderConfig): AdapterEvent[] | undefined {
  if (block.type === "advisor_tool_result") return advisorExchange(block, call, provider);
  if ((block.type === "web_search_tool_result" || block.type === "web_fetch_tool_result") && typeof block.tool_use_id === "string") {
    return webExchange(block, block.tool_use_id, call);
  }
}

function advisorExchange(block: ResultBlock, call: ServerToolCall | undefined, provider: OcxProviderConfig): AdapterEvent[] | undefined {
  // The Advisor rides the same lane: both blocks verbatim, keyed by the upstream srvtoolu_ id.
  // Only a destination that receives the Advisor may surface one, so a gateway never sent
  // it cannot plant an exchange that a later first-party turn would replay.
  const exchange = advisorServerToolDestination(provider)
    ? advisorServerExchange(call, block as Record<string, unknown>) : undefined;
  if (!exchange) return;
  const id = exchange.blocks.use.id as string;
  return [
    { type: "web_search_call_begin", id },
    { type: "web_search_call_end", id, queries: [],
      status: exchange.completed ? "completed" : "failed", anthropic: exchange.blocks },
  ];
}

function webExchange(block: ResultBlock, id: string, call: ServerToolCall | undefined): AdapterEvent[] | undefined {
  const fetch = block.type === "web_fetch_tool_result";
  const input = call?.id === id ? serverToolInput(call.json) : undefined;
  if (!input) return;
  const hits = Array.isArray(block.content) ? block.content as Array<{ url?: unknown; title?: unknown }> : undefined;
  return [
    { type: "web_search_call_begin", id },
    {
      type: "web_search_call_end",
      id,
      queries: typeof input.query === "string" && input.query.length > 0 ? [input.query] : [],
      // A failed call carries one error object instead of the hit list / fetched page.
      status: (fetch ? (block.content as { type?: unknown } | undefined)?.type === "web_fetch_result" : hits) ? "completed" : "failed",
      sources: (hits ?? []).flatMap(h => typeof h.url === "string"
        ? [{ url: h.url, ...(typeof h.title === "string" ? { title: h.title } : {}) }] : []),
      anthropic: {
        use: { type: "server_tool_use", id, name: fetch ? "web_fetch" : "web_search", input },
        result: block as Record<string, unknown>,
      },
    },
  ];
}
