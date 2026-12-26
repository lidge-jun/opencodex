/**
 * Process-local cache diagnostic hook used while a request log is built.
 *
 * The recorder registers on a global symbol. request-log.ts re-exports the callers.
 */
import type {
  CacheDiagnosticDraft,
  CacheDiagnosticFinalFacts,
  PromptCacheKeySource,
} from "../usage/cache-diagnostic";
import type { RequestLogContext } from "./request-log";

const CACHE_DIAGNOSTIC_HOOK = Symbol.for("opencodex.cache-diagnostic.v1");
interface CacheDiagnosticHooks {
  /** Whether inbound bodies are actually recorded; the hook is registered at import either way. */
  enabled(): boolean;
  observeInbound(body: unknown, headers: Headers, source: PromptCacheKeySource, admissionPrincipal?: string): CacheDiagnosticDraft;
  rebind(body: unknown, draft: CacheDiagnosticDraft | undefined): void;
  finalize(facts: CacheDiagnosticFinalFacts): void;
}
function cacheDiagnosticHooks(): CacheDiagnosticHooks | undefined {
  return (globalThis as Record<symbol, CacheDiagnosticHooks | undefined>)[CACHE_DIAGNOSTIC_HOOK];
}

/** Whether the cache diagnostic recorder will record inbound bodies (`OPENCODEX_CACHE_DEBUG=1`). */
export function cacheDiagnosticsObserving(): boolean {
  return cacheDiagnosticHooks()?.enabled() === true;
}

export function observeCacheDiagnosticInbound(
  logCtx: RequestLogContext,
  body: unknown,
  headers: Headers,
  source: PromptCacheKeySource,
  admissionPrincipal?: string,
): void {
  const draft = cacheDiagnosticHooks()?.observeInbound(body, headers, source, admissionPrincipal);
  if (draft) logCtx.cacheDiagnosticDraft = draft;
}

/** Alias a rebuilt form of the request body to the request's diagnostic draft. */
export function rebindCacheDiagnosticBody(
  body: unknown,
  draft: CacheDiagnosticDraft | undefined,
): void {
  cacheDiagnosticHooks()?.rebind(body, draft);
}


export function finalizeCacheDiagnostic(facts: CacheDiagnosticFinalFacts): void {
  cacheDiagnosticHooks()?.finalize(facts);
}
