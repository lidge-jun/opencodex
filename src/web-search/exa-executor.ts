import type { SidecarOutcome, SidecarSettings } from "./executor";
import { runOutsideTurnReplay } from "../lib/turn-replay-gate";
import { postSearchJson, rankedResults } from "../lib/sidecar-http";

const EXA_SEARCH_URL = "https://api.exa.ai/search";
const EXA_NUM_RESULTS = 5;
const EXA_SNIPPET_CHARS = 1000;

async function runExaWebSearchInHelperScope(
  query: string,
  apiKey: string,
  settings: SidecarSettings,
  abortSignal?: AbortSignal,
): Promise<SidecarOutcome> {
  if (!apiKey) return { text: "", sources: [], error: "exa backend selected without an exaApiKey" };
  return postSearchJson({
    name: "exa sidecar", label: "exa-web-search-sidecar", endpoint: EXA_SEARCH_URL, apiKey,
    headers: { "x-api-key": apiKey }, timeoutMs: settings.timeoutMs, abortSignal,
    body: { query, numResults: EXA_NUM_RESULTS, contents: { text: { maxCharacters: EXA_SNIPPET_CHARS } } },
    map: mapExaSearchResponse,
  });
}

export function mapExaSearchResponse(payload: unknown): SidecarOutcome {
  return rankedResults(payload, "exa sidecar", EXA_SNIPPET_CHARS);
}

/** A search sidecar is a separate request: its refusals never seal the caller's turn (src/lib/turn-replay-gate.ts). */
export function runExaWebSearch(...args: Parameters<typeof runExaWebSearchInHelperScope>): ReturnType<typeof runExaWebSearchInHelperScope> {
  return runOutsideTurnReplay(() => runExaWebSearchInHelperScope(...args));
}
