/**
 * Passthrough response header filtering.
 *
 * relay.ts re-exports the public helpers and still owns the stream relay.
 */
import { knownModelIdentity } from "../lib/model-identity";
import { ESTIMATED_USAGE_HEADER } from "./responses/estimated-usage";

/**
 * Bun's fetch auto-decompresses the response body but leaves the upstream `content-encoding`
 * (and a now-stale `content-length`) on `response.headers`. Relaying those with the already-decoded
 * body makes the caller (Codex) double-decode / truncate → "stream error" on every gpt passthrough.
 * Drop encoding + hop-by-hop headers; relay everything else (content-type, etc.) verbatim.
 */
export const CODEX_SAFETY_BUFFERING_HEADERS = [
  "x-codex-safety-buffering-enabled",
  "x-codex-safety-buffering-faster-model",
] as const;

const CODEX_SAFETY_BUFFERING_HEADER_SET: ReadonlySet<string> = new Set(CODEX_SAFETY_BUFFERING_HEADERS);

const PASSTHROUGH_DROP_HEADERS: ReadonlySet<string> = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "set-cookie",
  "set-cookie2",
  "te",
  "trailer",
  "upgrade",
  ESTIMATED_USAGE_HEADER,
]);

export interface CodexSafetyBufferingFilterOptions {
  /**
   * Drop Codex safety-buffering hints: the `x-codex-safety-buffering-*` response
   * headers and the `safety_buffering` SSE metadata event / field. Absent and
   * `false` relay everything unchanged.
   */
  dropCodexSafetyBuffering?: boolean;
}

/** Resolve the passthrough header policy from the loaded config (absent means "forward everything"). */
export function codexSafetyBufferingFilterOptions(
  config: { dropCodexSafetyBuffering?: boolean },
): CodexSafetyBufferingFilterOptions {
  return { dropCodexSafetyBuffering: config.dropCodexSafetyBuffering === true };
}

/** Model ids a passthrough route knows, for the relayed model headers. */
export interface PassthroughHeaderOptions extends CodexSafetyBufferingFilterOptions {
  knownModels?: readonly string[];
  provider?: string;
}

// Upstream-reported model headers: relayed only as a model id the proxy already knows (the route's
// own ids, the bundled Codex catalog, or the selected provider's catalog), never as upstream bytes.
const PASSTHROUGH_MODEL_HEADERS: ReadonlySet<string> = new Set(["openai-model", "x-codex-safety-buffering-faster-model"]);

export function sanitizePassthroughHeaders(upstream: Headers, options?: PassthroughHeaderOptions): Headers {
  const dropSafetyBuffering = options?.dropCodexSafetyBuffering === true;
  const out = new Headers();
  upstream.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (PASSTHROUGH_DROP_HEADERS.has(lower)) return;
    if (dropSafetyBuffering && CODEX_SAFETY_BUFFERING_HEADER_SET.has(lower)) return;
    if (PASSTHROUGH_MODEL_HEADERS.has(lower)) {
      const known = knownModelIdentity(value.trim(), options?.knownModels, options?.provider);
      if (known) out.set(key, known);
      return;
    }
    out.set(key, value);
  });
  return out;
}
