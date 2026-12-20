/**
 * The native ChatGPT Responses and compact endpoints. Kept in lib so transport helpers outside the
 * server can recognize them without loading the Responses dispatch modules.
 */
const CANONICAL_CODEX_RESPONSES = /^https:\/\/chatgpt\.com\/backend-api\/codex\/responses(?:\/compact)?$/;

/** True for the native ChatGPT Responses and compact endpoints, the only compressed destinations. */
export function isCanonicalCodexResponsesUrl(url: string): boolean {
  return CANONICAL_CODEX_RESPONSES.test(url);
}
