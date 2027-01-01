import type { SidecarOutcome } from "./executor";
import { postSearchJson, rankedResults } from "../lib/sidecar-http";

const OLLAMA_WEB_SEARCH_MAX_RESULTS = 5;
const OLLAMA_SNIPPET_CHARS = 1000;

export async function runOllamaWebSearch(
  query: string,
  apiKey: string,
  endpoint: string,
  timeoutMs: number,
  abortSignal?: AbortSignal,
): Promise<SidecarOutcome> {
  if (!apiKey) {
    return { text: "", sources: [], error: "ollama web-search backend selected without a provider apiKey" };
  }
  return postSearchJson({
    name: "ollama web-search", label: "ollama-web-search-bridge", endpoint, apiKey,
    headers: { Authorization: `Bearer ${apiKey}` }, timeoutMs, abortSignal,
    body: { query, max_results: OLLAMA_WEB_SEARCH_MAX_RESULTS },
    map: mapOllamaSearchResponse,
  });
}

export function mapOllamaSearchResponse(payload: unknown): SidecarOutcome {
  return rankedResults(payload, "ollama web-search", OLLAMA_SNIPPET_CHARS);
}
