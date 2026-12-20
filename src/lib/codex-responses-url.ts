/**
 * Dependency-free destination predicate shared by the Responses transport and the
 * outbound fetch wrapper. Keeping it in `src/lib/` prevents client-side imports of
 * `proxy-env.ts` from loading `src/server/responses/`.
 */
const CANONICAL_CODEX_RESPONSES = /^https:\/\/chatgpt\.com\/backend-api\/codex\/responses(?:\/compact)?$/;

/** True for the native ChatGPT Responses and compact endpoints, the only compressed destinations. */
export function isCanonicalCodexResponsesUrl(url: string): boolean {
  return CANONICAL_CODEX_RESPONSES.test(url);
}
