import type {
  AdapterEvent,
  OcxConfig,
  OcxMessage,
  OcxParsedRequest,
  OcxProviderConfig,
  OcxProviderOpaqueToolCallMetadata,
  OcxAssistantContentPart,
  OcxAssistantMessage,
  OcxToolCall,
} from "../types";
import { cloneProviderOpaqueToolCallMetadata } from "../responses/provider-opaque-metadata";
import { runWebSearch, type SidecarOutcome, type SidecarOutcomeRecorder, type SidecarSettings } from "../web-search/executor";
import { runAnthropicWebSearch } from "../web-search/anthropic-executor";
import type { AuxiliaryModelSend } from "./request-execution-budget";
import { runXaiWebSearch, type XaiSearchOptions } from "../web-search/xai-executor";
import { runGeminiWebSearch } from "../web-search/gemini-executor";
import { contextDevKey, runContextDevWebSearch } from "../web-search/context-dev-executor";
import { runExaWebSearch } from "../web-search/exa-executor";
import type { WebSearchBackendId } from "../web-search/index";
import { redactSecretString } from "./redact";
import { formatWebSearchResults } from "../web-search/format-result";
import { WEB_SEARCH_TOOL_NAME } from "../web-search/synthetic-tool";
import { newSidecarSearchCellId, rememberSidecarSearch } from "../web-search/sidecar-search-replay";
import { LoopError } from "../server/responses/sidecar-loop-error";
import { ADVISOR_TOOL_NAME } from "../server/responses/advisor-slot";

export interface SearchCall {
  id: string;
  kind?: "advisor" | "staleAdvisor";
  question?: string;
  queries: string[];
  providerMetadata?: OcxProviderOpaqueToolCallMetadata;
}

export interface SearchConfig {
  backend?: WebSearchBackendId;
  forwardProvider?: OcxProviderConfig;
  anthropicSidecar?: { providerName: string; provider: OcxProviderConfig; config: OcxConfig };
  dispatchSidecarSend?: AuxiliaryModelSend;
  xaiSidecar?: { providerName: string; provider: OcxProviderConfig };
  geminiSidecar?: { providerName: string; provider: OcxProviderConfig };
  exaApiKey?: string;
  xaiSearchOptions?: XaiSearchOptions;
  hostedTool: Record<string, unknown>;
  settings: SidecarSettings;
  maxSearches: number;
  recordSidecarOutcome?: SidecarOutcomeRecorder;
  beforeSidecarDispatch?: () => void;
  forwardHeaders?: Headers;
}

function normalizeQuery(q: string): string {
  return q.trim().toLowerCase().replace(/\s+/g, " ");
}

export function forcedAnswerNudge(): OcxMessage {
  return {
    role: "developer",
    content:
      "Answer the user's question now using the web search results already gathered above. " +
      "Ground your answer in what those results actually say, and reference the relevant sources " +
      "when they are available. Do not claim you lack information that the results contain, and do " +
      "not invent sources that were not returned.",
    timestamp: Date.now(),
  };
}

export function forcedAnswerRetryNudge(): OcxMessage {
  return {
    role: "developer",
    content:
      "Your previous response contained no usable answer. Web search has finished for this turn and " +
      "no tools are available for this response. Answer the user's question now in assistant text, " +
      "using the web search results already gathered above. If those results are insufficient, say " +
      "what is missing instead of returning an empty response.",
    timestamp: Date.now(),
  };
}

async function executeQuery(plan: SearchConfig, runTurn: boolean, query: string, signal?: AbortSignal): Promise<SidecarOutcome> {
  try {
    switch (plan.backend) {
      case "anthropic":
        if (!runTurn && !plan.anthropicSidecar) break;
        return plan.anthropicSidecar
          ? await runAnthropicWebSearch(query, plan.anthropicSidecar.providerName, plan.anthropicSidecar.provider, plan.settings, signal, plan.anthropicSidecar.config, plan.dispatchSidecarSend)
          : { text: "", sources: [], error: "anthropic backend selected without a resolved sidecar provider" };
      case "xai":
        return plan.xaiSidecar
          ? await runXaiWebSearch(query, plan.xaiSidecar.providerName, plan.xaiSidecar.provider, plan.settings, plan.xaiSearchOptions ?? {}, signal)
          : { text: "", sources: [], error: "xai backend selected without a resolved Grok OAuth provider" };
      case "gemini":
        return plan.geminiSidecar
          ? await runGeminiWebSearch(query, plan.geminiSidecar.providerName, plan.geminiSidecar.provider, plan.settings, signal)
          : { text: "", sources: [], error: "gemini backend selected without a resolved Antigravity provider" };
      case "context-dev":
        return await runContextDevWebSearch(query, contextDevKey() ?? "", plan.settings.timeoutMs, signal);
      case "exa":
        return plan.exaApiKey
          ? await runExaWebSearch(query, plan.exaApiKey, plan.settings, signal)
          : { text: "", sources: [], error: "exa backend selected without an exaApiKey" };
      default: break;
    }
    return plan.forwardProvider || !runTurn
      ? await runWebSearch(query, plan.hostedTool, plan.forwardProvider!, plan.forwardHeaders ?? new Headers(), plan.settings, signal, plan.recordSidecarOutcome, plan.beforeSidecarDispatch)
      : { text: "", sources: [], error: "openai backend selected without a resolved forward sidecar" };
  } catch (e) {
    return { text: "", sources: [], error: `sidecar failed: ${redactSecretString(e instanceof Error ? e.message : String(e))}` };
  }
}

function searchArguments(call: SearchCall): Record<string, unknown> {
  return call.queries.length > 1 ? { queries: call.queries } : { query: call.queries[0] ?? "" };
}

function toolCallPart(call: SearchCall): OcxToolCall {
  const providerMetadata = cloneProviderOpaqueToolCallMetadata(call.providerMetadata);
  return {
    type: "toolCall",
    id: call.id,
    ...(call.kind === "advisor"
      ? { name: ADVISOR_TOOL_NAME, arguments: call.question === undefined ? {} : { question: call.question } }
      : { name: WEB_SEARCH_TOOL_NAME, arguments: searchArguments(call) }),
    ...(providerMetadata ? { providerMetadata } : {}),
  };
}

/** One search round as the parser rebuilds it on the next turn: each text ends a message, and what follows the last text joins it. */
export function searchRoundMessages(orderedContent: OcxAssistantContentPart[], calls: SearchCall[]): OcxAssistantMessage[] {
  const contents: OcxAssistantContentPart[][] = [[]];
  const lastText = orderedContent.findLastIndex(part => part.type === "text");
  for (const [index, part] of orderedContent.entries()) {
    if (index <= lastText && contents.at(-1)!.at(-1)?.type === "text") contents.push([]);
    contents.at(-1)!.push(part);
  }
  contents.at(-1)!.push(...calls.filter(call => call.kind !== "staleAdvisor").map(toolCallPart));
  return contents.map(content => ({ role: "assistant", content, timestamp: Date.now() }));
}

export function createSearchCalls(parsed: OcxParsedRequest, plan: SearchConfig, signal: AbortSignal | undefined,
  appendMessage: (message: OcxMessage) => void, runTurn: boolean) {
  const abortSignal = runTurn ? signal : undefined;
  const failedQueries = new Set<string>();
  let searchesExecuted = 0;
  let executedSearchCount = 0;
  const loopT0 = Date.now();

  async function* runSearchCall(call: SearchCall): AsyncGenerator<AdapterEvent> {
    const results: { query: string; outcome: SidecarOutcome }[] = [];
    let beganCell = false;
    const cellItemId = newSidecarSearchCellId();
    if (call.queries.length === 0) {
      searchesExecuted++;
      results.push({ query: "", outcome: { text: "", sources: [], error: "the model called web_search with an empty query" } });
    }
    for (const query of call.queries) {
      if (abortSignal?.aborted) {
        if (beganCell) yield { type: "web_search_call_end", id: call.id, queries: call.queries, status: "failed" };
        return;
      }
      yield { type: "heartbeat" };
      if (abortSignal?.aborted) {
        if (beganCell) yield { type: "web_search_call_end", id: call.id, queries: call.queries, status: "failed" };
        return;
      }
      let outcome: SidecarOutcome;
      if (failedQueries.has(normalizeQuery(query))) {
        outcome = { text: "", sources: [], error: "this query already failed earlier in the turn — do not call web_search again for it; answer from existing context" };
      } else if (searchesExecuted >= plan.maxSearches) {
        outcome = { text: "", sources: [], error: "web search limit reached for this turn — answer from results already gathered" };
      } else {
        if (!beganCell) {
          beganCell = true;
          yield { type: "web_search_call_begin", id: call.id, itemId: cellItemId };
        }
        if (abortSignal?.aborted) {
          yield { type: "web_search_call_end", id: call.id, queries: call.queries, status: "failed" };
          return;
        }
        outcome = await executeQuery(plan, runTurn, query, signal);
        if (!runTurn && signal?.aborted) throw new LoopError(499, "client closed request during web-search");
        if (abortSignal?.aborted) {
          yield { type: "web_search_call_end", id: call.id, queries: call.queries, status: "failed" };
          return;
        }
        searchesExecuted++;
        executedSearchCount++;
        if (outcome.error) failedQueries.add(normalizeQuery(query));
      }
      results.push({ query: plan.backend === "context-dev" && outcome.error ? "[withheld]" : query, outcome });
    }
    const now = Date.now();
    const allFailed = results.every(r => !!r.outcome.error);
    const resultText = formatWebSearchResults(results, !!parsed._structuredOutput);
    appendMessage({
      role: "toolResult", toolCallId: call.id, toolName: WEB_SEARCH_TOOL_NAME,
      content: resultText,
      isError: allFailed, timestamp: now,
    });
    if (beganCell) {
      rememberSidecarSearch(parsed, cellItemId, { id: call.id, arguments: searchArguments(call) }, resultText);
      const anySuccess = results.some(r => !r.outcome.error);
      const sources: { url: string; title?: string }[] = [];
      const seenSrc = new Set<string>();
      for (const r of results) {
        for (const s of r.outcome.sources) {
          if (seenSrc.has(s.url)) continue;
          seenSrc.add(s.url);
          sources.push(s.title ? { url: s.url, title: s.title } : { url: s.url });
        }
      }
      yield {
        type: "web_search_call_end", id: call.id, itemId: cellItemId,
        queries: call.queries,
        status: anySuccess ? "completed" : "failed",
        ...(sources.length > 0 ? { sources } : {}),
      };
    }
  }

  const logDone = (iterations: number): void => {
    if (executedSearchCount === 0) return;
    const failedCount = failedQueries.size;
    console.warn(
      `[web-search-${runTurn ? "runturn" : "loop"}] done — ${executedSearchCount} search${executedSearchCount > 1 ? "es" : ""}`
      + (failedCount > 0 ? ` (${failedCount} failed)` : "")
      + `, ${iterations + 1} iteration${iterations > 0 ? "s" : ""}, ${Date.now() - loopT0}ms`,
    );
  };
  function cancel() {
    const elapsed = Date.now() - loopT0;
    if (executedSearchCount > 0 || searchesExecuted > 0) {
      console.warn(`[web-search-loop] cancelled — ${executedSearchCount} real searches, ${searchesExecuted - executedSearchCount} placeholders, ${elapsed}ms`);
    }
  }
  return { runSearchCall, logDone, cancel,
    get count() { return executedSearchCount; },
    get spent() { return searchesExecuted; },
  };
}
