/**
 * Read-only live meter: generation speed, cache hit and context fill of the newest completed
 * request, overall and per client family, served on the data-plane route `GET /v1/usage/live`.
 * It is admitted like the proxy's own model requests, so the Codex desktop renderer (Codex++
 * userscript) can read it without the admin token. The projection is `src/usage/live-meter.ts`.
 *
 * The body carries numbers, model and provider names and reason codes only. A `conversation`
 * filter narrows the rows but is never echoed, and neither is any stored conversation digest.
 */
import { CODEX_ACCOUNT_LOG_LABEL_RE } from "../codex/account-label";
import { readCatalog, readCodexCatalogPath } from "../codex/catalog";
import { ANTHROPIC_INSTANCE_IDS } from "../providers/anthropic-instance-id";
import { OPENAI_CODEX_PROVIDER_ID } from "../providers/openai-tiers";
import { routedSlug } from "../providers/slug-codec";
import { liveMeterFromEntry, selectLiveMeterEntries, type LiveMeter, type MeterClientFamily } from "../usage/live-meter";
import {
  corsHeaders, isAllowedRequestOrigin, isApiAuthRequired, isLoopbackRequestHost, resolveApiAuth, withCors,
  type DataPlaneAdmission, type RequestPolicyView,
} from "./auth-cors";
import { formatErrorResponse } from "../bridge/errors";
import { markLiveRoutingObserved } from "./context-breakdown";
import { matchesLogConversationId } from "./request-log-conversation";
import { getRequestLogEntries, type RequestLogEntry } from "./request-log";
import { statSync } from "node:fs";

/** The Codex desktop renderer's page origin; it may read this one route and nothing else. */
export const LIVE_METER_APP_ORIGIN = "app://-";

export interface LiveMeterBody {
  latest: LiveMeter | null;
  byClient: Partial<Record<MeterClientFamily, LiveMeter>>;
  generatedAt: number;
}

export interface LiveMeterDeps {
  entries?: () => readonly RequestLogEntry[];
  contextLimit?: (model: string) => number | null;
  now?: () => number;
}

const FAMILIES: readonly MeterClientFamily[] = ["codex", "claude", "other"];

let catalogCache: { path: string; mtimeMs: number; size: number; limits: Map<string, number> } | null = null;

/** Window of the model as the persisted Codex catalog states it, re-read only when the file changes. */
export function catalogContextLimit(model: string, catalogPath: string = readCodexCatalogPath()): number | null {
  let stat;
  try { stat = statSync(catalogPath); } catch { return null; }
  if (!catalogCache || catalogCache.path !== catalogPath || catalogCache.mtimeMs !== stat.mtimeMs || catalogCache.size !== stat.size) {
    const limits = new Map<string, number>();
    for (const row of readCatalog(catalogPath)?.models ?? []) {
      const window = row.context_window;
      if (typeof row.slug === "string" && typeof window === "number" && Number.isFinite(window) && window > 0) {
        limits.set(row.slug, window);
      }
    }
    catalogCache = { path: catalogPath, mtimeMs: stat.mtimeMs, size: stat.size, limits };
  }
  return catalogCache.limits.get(model) ?? null;
}

export function resetLiveMeterCatalogCacheForTests(): void { catalogCache = null; }

const isNativeCatalogProvider = (provider?: string): boolean =>
  !provider || provider === "native" || provider === OPENAI_CODEX_PROVIDER_ID;

const ALIAS_COMPATIBLE_REASONS = new Set([
  "model-alias",
  "explicit-provider-namespace",
]);

function aliasCandidatesForRoute(
  provider: string | undefined,
  model: string | undefined,
  alias: string | undefined,
  routeDecision: RequestLogEntry["routeDecision"],
): string[] {
  if (!alias) return [];
  const selected = routeDecision?.selected;
  if (!selected || !ALIAS_COMPATIBLE_REASONS.has(selected.reason)) return [];
  if (selected.provider && provider && selected.provider !== provider) return [];
  if (selected.model && model && selected.model !== model) return [];
  if (isNativeCatalogProvider(provider)) {
    if (selected.reason === "explicit-provider-namespace") {
      if (provider !== OPENAI_CODEX_PROVIDER_ID || !model) return [];
      if (selected.provider !== OPENAI_CODEX_PROVIDER_ID || selected.model !== model) return [];
      if (routeDecision.requestedModel && routeDecision.requestedModel !== alias) return [];
      const canonicalSlug = routedSlug(OPENAI_CODEX_PROVIDER_ID, model);
      return alias === canonicalSlug ? [canonicalSlug] : [];
    }
    if (selected.reason !== "model-alias") return [];
    return alias.includes("/") && !alias.startsWith(`${provider}/`) ? [] : [alias];
  }
  if (alias.includes("/") && (!provider || !alias.startsWith(`${provider}/`))) return [];
  const out = [alias];
  if (provider && alias.startsWith(`${provider}/`)) {
    out.push(routedSlug(provider, alias.slice(provider.length + 1)));
  }
  return out;
}

function candidatesForRoute(
  provider: string | undefined,
  model: string | undefined,
  alias?: string,
  routeDecision?: RequestLogEntry["routeDecision"],
  aliasEvidenceProvider: string | undefined = provider,
): string[] {
  const out: string[] = [];
  if (isNativeCatalogProvider(provider)) {
    if (model) out.push(model);
    out.push(...aliasCandidatesForRoute(aliasEvidenceProvider, model, alias, routeDecision));
    return out;
  }
  if (model && provider) {
    if (model.startsWith(`${provider}/`)) {
      out.push(routedSlug(provider, model.slice(provider.length + 1)), model);
    } else {
      out.push(routedSlug(provider, model));
      if (model.includes("/")) out.push(`${provider}/${model}`);
    }
  }
  out.push(...aliasCandidatesForRoute(aliasEvidenceProvider, model, alias, routeDecision));
  return out;
}

/**
 * Native pool providers that log an account as exactly `<base>-<label>`, each with the persisted
 * row field that carries that same `p<hex6>` label. Closed list: any other base is never folded.
 *
 * - `openai`: `formatCodexProviderForLog` (src/codex/routing.ts) writes `openai-<label>` and
 *   `codexAuthContextLogLabel` (src/codex/account-label.ts) writes the same label to
 *   `accountLogLabel`; only Codex pool accounts carry `p<hex6>`, other OAuth / API-key accounts
 *   carry `o…` / `k…`.
 * - `anthropic` / `anthropic2`: `formatAnthropicProviderForLog` (src/oauth/anthropic-routing.ts,
 *   called from src/server/responses/request-transport.ts) writes `<instance>-<label>`; the row
 *   keeps that label as `accountTag` (`anthropicAccountTagField`, src/providers/label.ts), and
 *   `stampOAuthAccountLabel` never writes an `accountLogLabel` for these instances.
 */
const POOL_ACCOUNT_BASES: ReadonlyArray<readonly [base: string, label: "accountLogLabel" | "accountTag"]> = [
  [OPENAI_CODEX_PROVIDER_ID, "accountLogLabel"],
  ...ANTHROPIC_INSTANCE_IDS.map(instance => [instance, "accountTag"] as const),
];

type ProvenProviderFields = "provider" | "canonicalProvider" | "accountLogLabel" | "accountTag";

/**
 * Canonical provider the row itself proves, without the route trace. `canonicalProvider` is not
 * persisted by the usage ledger, so a restart-hydrated pool-account row is recognised from its own
 * fields instead: its provider is exactly `<base>-<label>` for a base in `POOL_ACCOUNT_BASES`,
 * with that base's label field holding the same `p<hex6>` label.
 */
function provenProviderOf(entry: Pick<RequestLogEntry, ProvenProviderFields>): string | undefined {
  if (entry.canonicalProvider) return entry.canonicalProvider;
  for (const [base, field] of POOL_ACCOUNT_BASES) {
    const label = entry[field];
    if (label && CODEX_ACCOUNT_LOG_LABEL_RE.test(label) && entry.provider === `${base}-${label}`) return base;
  }
  return undefined;
}

/**
 * The selector to verify as `requestedAlias`. The usage ledger drops `requestedAlias` but keeps the
 * row's own `requestedModel`; a restart-hydrated row may offer it only when it is exactly the
 * `<provider>/<model>` namespace selector of the provider and model the row itself records. It
 * still goes through the same trace verification as a live alias.
 */
function aliasToVerifyOf(
  entry: Pick<RequestLogEntry, ProvenProviderFields | "model" | "requestedAlias" | "requestedModel">,
): string | undefined {
  if (entry.requestedAlias) return entry.requestedAlias;
  const provider = aliasEvidenceProviderOf(entry);
  return provider && entry.model && entry.requestedModel === `${provider}/${entry.model}`
    ? entry.requestedModel
    : undefined;
}

/**
 * Provider the row itself attests for judging `requestedAlias`. It never reads the route trace:
 * the trace is the claim being verified, so it cannot vouch for itself.
 */
function aliasEvidenceProviderOf(
  entry: Pick<RequestLogEntry, ProvenProviderFields>,
): string | undefined {
  return provenProviderOf(entry) ?? entry.provider;
}

/** Route kinds whose trace is built from the final route, so `selected` names the serving provider. */
const SERVING_TRACE_KINDS = new Set(["native", "default-provider", "explicit-provider", "explicit-account"]);

/**
 * Provider for the plain catalog lookup of the served model: the row's serving provider, with the
 * trace's selected provider standing in only where the trace proves it is that same destination.
 *
 * - The provider the row itself proves (`provenProviderOf`) always wins.
 * - Rows that carry `requestedAlias`, or whose trace says an alias or provider namespace chose the
 *   route, use the alias evidence provider, so an unverified trace never steers any of their lookups.
 * - Native, default-provider, explicit-provider and explicit-account traces (redirects included)
 *   are built from the final route and name the serving provider.
 * - A policy trace records the initial pick and a fallback may serve elsewhere, so it is never used.
 * - Combo and trace-less rows use the row's provider.
 */
function lookupProviderOf(
  entry: Pick<RequestLogEntry, ProvenProviderFields | "requestedAlias" | "routeDecision">,
): string | undefined {
  const proven = provenProviderOf(entry);
  if (proven) return proven;
  const trace = entry.routeDecision;
  const selected = trace?.selected;
  if (entry.requestedAlias || (selected && ALIAS_COMPATIBLE_REASONS.has(selected.reason))) return entry.provider;
  if (trace && selected?.provider && SERVING_TRACE_KINDS.has(trace.routeKind)) return selected.provider;
  return entry.provider;
}

/**
 * A row folded only through `accountTag` still offers its own unfolded `<provider>/<model>` first.
 * That tag is derived from the provider name itself, so a configured provider whose name merely
 * matches the pool format keeps its own window; a real pool account, which has no catalog entry of
 * its own, falls through to the folded instance. `accountLogLabel` is written independently of the
 * name (src/server/responses/request-prepare.ts), so the `openai` fold needs no such guard.
 */
function ownSlugBeforeFold(entry: Pick<RequestLogEntry, ProvenProviderFields | "model">): string[] {
  if (entry.canonicalProvider || !entry.provider || !entry.model) return [];
  const tagFolded = POOL_ACCOUNT_BASES.some(([base, field]) => (
    field === "accountTag" && entry.accountTag && entry.provider === `${base}-${entry.accountTag}`
  ));
  return tagFolded && provenProviderOf(entry) !== entry.provider ? [`${entry.provider}/${entry.model}`] : [];
}

function dedupeCandidates(raw: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidate of raw) {
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      out.push(candidate);
    }
  }
  return out;
}

/** Ordered catalog slug candidates for a request row without matching routed models against bare native ids. */
export function catalogLimitCandidates(
  entry: Pick<
    RequestLogEntry,
    ProvenProviderFields | "model" | "requestedAlias" | "requestedModel" | "routeDecision" | "attempts"
  >,
): string[] {
  const lastAttempt = entry.attempts?.at(-1);
  const raw = entry.provider === "combo"
    ? [
      ...(entry.model ? [entry.model] : []),
      ...(lastAttempt
        ? candidatesForRoute(
          entry.attempts?.length === 1 ? entry.routeDecision?.selected.provider ?? lastAttempt.provider : lastAttempt.provider,
          lastAttempt.model,
        )
        : []),
    ]
    : [
      ...ownSlugBeforeFold(entry),
      ...candidatesForRoute(
        lookupProviderOf(entry),
        entry.model,
        aliasToVerifyOf(entry),
        entry.routeDecision,
        aliasEvidenceProviderOf(entry),
      ),
    ];
  return dedupeCandidates(raw);
}

export type LiveMeterResult = { status: 200; body: LiveMeterBody } | { status: 400; code: string; message: string };

/**
 * Rows the caller may see. A configured data key sees only the requests it sent, like `/v1/usage`
 * (hub-usage.ts), so rows of other keys and keyless rows stay hidden from it. Loopback and the
 * environment token are the operator and see every row.
 */
export function liveMeterRowVisible(admission: DataPlaneAdmission | undefined): (entry: RequestLogEntry) => boolean {
  if (admission?.kind !== "configured") return () => true;
  const keyId = admission.keyId;
  return entry => entry.apiKeyId === keyId;
}

export function buildLiveMeter(params: URLSearchParams, deps: LiveMeterDeps = {}, admission?: DataPlaneAdmission): LiveMeterResult {
  const bad = (message: string): LiveMeterResult => ({ status: 400, code: "live_meter_query_invalid", message });
  for (const key of params.keys()) {
    if ((key !== "client" && key !== "conversation") || params.getAll(key).length !== 1) return bad("Unknown or repeated option");
  }
  const client = params.get("client");
  if (client !== null && !(FAMILIES as readonly string[]).includes(client)) return bad("client must be codex, claude or other");
  const conversation = params.get("conversation");
  if (conversation !== null && !conversation.trim()) return bad("conversation must not be empty");
  const limitOf = deps.contextLimit ?? ((model: string) => catalogContextLimit(model));
  const visible = liveMeterRowVisible(admission);
  const selection = selectLiveMeterEntries(
    (deps.entries ?? getRequestLogEntries)(),
    conversation === null ? visible : entry => visible(entry) && matchesLogConversationId(entry.conversationId, conversation),
  );
  const trustedLoggedWindow = (entry: RequestLogEntry): number | null => (
    entry.contextWindowSource !== "estimated"
    && typeof entry.contextWindow === "number"
    && Number.isFinite(entry.contextWindow)
    && entry.contextWindow > 0
      ? entry.contextWindow
      : null
  );
  const firstCatalogLimit = (slugs: readonly string[]): number | null => {
    for (const slug of slugs) {
      const limit = limitOf(slug);
      if (limit !== null && Number.isFinite(limit) && limit > 0) return limit;
    }
    return null;
  };
  const limitForEntry = (entry: RequestLogEntry): number | null => {
    if (entry.provider === "combo") {
      const lastAttempt = entry.attempts?.at(-1);
      const targetProvider = entry.attempts?.length === 1
        ? entry.routeDecision?.selected.provider ?? lastAttempt?.provider
        : lastAttempt?.provider;
      const targetLimit = lastAttempt
        ? firstCatalogLimit(dedupeCandidates(candidatesForRoute(targetProvider, lastAttempt.model)))
        : null;
      return targetLimit ?? trustedLoggedWindow(entry) ?? (entry.model ? firstCatalogLimit([entry.model]) : null);
    }
    return firstCatalogLimit(catalogLimitCandidates(entry)) ?? trustedLoggedWindow(entry);
  };
  const project = (entry: RequestLogEntry): LiveMeter => liveMeterFromEntry(entry, limitForEntry(entry));
  const byClient: LiveMeterBody["byClient"] = {};
  for (const family of FAMILIES) {
    const entry = selection.byFamily[family];
    if (entry) byClient[family] = project(entry);
  }
  const filtered = client === null ? selection.overall : selection.byFamily[client as MeterClientFamily] ?? null;
  return { status: 200, body: {
    latest: filtered ? project(filtered) : null,
    byClient: client === null ? byClient : (byClient[client as MeterClientFamily] ? { [client]: byClient[client as MeterClientFamily] } : {}),
    generatedAt: (deps.now ?? Date.now)(),
  } };
}

export function liveMeterResponse(params: URLSearchParams, deps?: LiveMeterDeps, admission?: DataPlaneAdmission): Response {
  const result = buildLiveMeter(params, deps, admission);
  const headers = { "cache-control": "no-store" };
  return result.status === 200
    ? Response.json(result.body, { headers })
    : Response.json({ error: { type: "invalid_request_error", code: result.code, message: result.message } }, { status: 400, headers });
}

/** `GET /v1/usage/live`: same admission as the proxy's model requests; never the admin token. */
export async function handleLiveMeterData(req: Request, config: RequestPolicyView, deps?: LiveMeterDeps): Promise<Response> {
  const appRenderer = req.headers.get("Origin") === LIVE_METER_APP_ORIGIN;
  const reply = (response: Response, admittedOrigin = false): Response => {
    const out = withCors(response, req, config);
    if (admittedOrigin) out.headers.set("Access-Control-Allow-Origin", LIVE_METER_APP_ORIGIN);
    return out;
  };
  const admission = resolveApiAuth(req, config);
  if (!admission) return reply(formatErrorResponse(401, "authentication_error", "opencodex API key required"));
  // The renderer is not loopback-by-origin; the loopback Host gate still binds it when no key is required.
  const originOk = appRenderer
    ? isApiAuthRequired(config) || isLoopbackRequestHost(req.headers.get("Host"))
    : isAllowedRequestOrigin(req, config);
  if (!originOk) return reply(formatErrorResponse(403, "origin_rejected", "cross-origin data-plane request blocked"));
  const response = liveMeterResponse(new URL(req.url).searchParams, deps, admission);
  if (response.status === 200) markLiveRoutingObserved();
  return reply(response, appRenderer);
}

/**
 * Preflight for the renderer's cross-origin read of `/v1/usage/live` (a key header makes it non-simple).
 * `null` for every other origin, so the data-plane preflight policy is untouched.
 */
export function liveMeterPreflight(req: Request, config: RequestPolicyView): Response | null {
  if (req.headers.get("Origin") !== LIVE_METER_APP_ORIGIN) return null;
  if (!isApiAuthRequired(config) && !isLoopbackRequestHost(req.headers.get("Host"))) return null;
  const headers = corsHeaders(req, config);
  headers["Access-Control-Allow-Origin"] = LIVE_METER_APP_ORIGIN;
  headers["Access-Control-Allow-Methods"] = "GET, OPTIONS";
  return new Response(null, { status: 204, headers });
}
