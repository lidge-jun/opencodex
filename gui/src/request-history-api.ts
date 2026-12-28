export type HistoryClassifierStage = "unfiltered" | "all" | "stage1" | "stage2";
export type HistoryFallbackFilter = "all" | "true" | "false";

export interface RequestHistoryFilters {
  classifierStage: HistoryClassifierStage;
  provider: string;
  model: string;
  requestedModel: string;
  status: string;
  conversationId: string;
  surface: string;
  inboundProtocol: string;
  apiKeyId: string;
  profileId: string;
  fallback: HistoryFallbackFilter;
  from: string;
  to: string;
}

export const DEFAULT_REQUEST_HISTORY_FILTERS: RequestHistoryFilters = {
  classifierStage: "unfiltered",
  provider: "",
  model: "",
  requestedModel: "",
  status: "",
  conversationId: "",
  surface: "",
  inboundProtocol: "",
  apiKeyId: "",
  profileId: "",
  fallback: "all",
  from: "",
  to: "",
};

export interface RequestHistoryEntry {
  requestId: string;
  timestamp: number;
  model: string;
  provider: string;
  status: number;
  durationMs: number;
  requestedModel?: string;
  conversationId?: string;
  surface?: string;
  inboundProtocol?: string;
  apiKeyId?: string;
  profileId?: string;
  classifierStage?: "stage1" | "stage2";
  fallback?: boolean;
  routeDecision?: Record<string, unknown> | null;
  attempts?: unknown[];
  [key: string]: unknown;
}

export interface RequestHistoryIndexView {
  schemaVersion: number;
  indexedRows: number;
  indexedOffset: number;
  sourceSize: number;
  sourceMtimeMs: number;
  builtAtMs: number;
  lastError: string | null;
}

export interface RequestHistoryPageView {
  entries: RequestHistoryEntry[];
  nextCursor: string | null;
  hasMore: boolean;
  classifierStage?: HistoryClassifierStage;
  index: RequestHistoryIndexView;
}

export interface RouteDecisionExplanation {
  requestId: string;
  routeDecision: Record<string, unknown> | null;
  affinity: { move?: string; reason?: string | null } | null;
  attemptSequence: unknown[];
  outcome: Record<string, unknown>;
  summary: Record<string, unknown>;
}

export class RequestHistoryApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message?: string) {
    super(message ?? code);
    this.name = "RequestHistoryApiError";
    this.code = code;
    this.status = status;
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseEntry(value: unknown): RequestHistoryEntry {
  if (!record(value)
    || typeof value.requestId !== "string"
    || typeof value.timestamp !== "number"
    || !Number.isFinite(value.timestamp)
    || typeof value.model !== "string"
    || typeof value.provider !== "string"
    || typeof value.status !== "number"
    || !Number.isInteger(value.status)
    || typeof value.durationMs !== "number" || !Number.isFinite(value.durationMs)
    || (value.requestedModel !== undefined && typeof value.requestedModel !== "string")
    || (value.conversationId !== undefined && typeof value.conversationId !== "string")
    || (value.surface !== undefined && typeof value.surface !== "string")
    || (value.inboundProtocol !== undefined && typeof value.inboundProtocol !== "string")
    || (value.apiKeyId !== undefined && typeof value.apiKeyId !== "string")
    || (value.profileId !== undefined && typeof value.profileId !== "string")
    || (value.classifierStage !== undefined && value.classifierStage !== "stage1" && value.classifierStage !== "stage2")
    || (value.fallback !== undefined && typeof value.fallback !== "boolean")
    || (value.routeDecision !== undefined && value.routeDecision !== null && !record(value.routeDecision))
    || (value.attempts !== undefined && !Array.isArray(value.attempts))) throw new RequestHistoryApiError("invalid_body", 200);
  return value as RequestHistoryEntry;
}

function parseIndex(value: unknown): RequestHistoryIndexView {
  if (!record(value)) throw new RequestHistoryApiError("invalid_body", 200);
  const numbers = ["schemaVersion", "indexedRows", "indexedOffset", "sourceSize", "sourceMtimeMs", "builtAtMs"];
  if (!numbers.every(key => typeof value[key] === "number" && Number.isFinite(value[key]))) throw new RequestHistoryApiError("invalid_body", 200);
  return {
    schemaVersion: value.schemaVersion as number,
    indexedRows: value.indexedRows as number,
    indexedOffset: value.indexedOffset as number,
    sourceSize: value.sourceSize as number,
    sourceMtimeMs: value.sourceMtimeMs as number,
    builtAtMs: value.builtAtMs as number,
    lastError: typeof value.lastError === "string" ? value.lastError : null,
  };
}

export function parseRequestHistoryPage(value: unknown): RequestHistoryPageView {
  if (!record(value) || !Array.isArray(value.entries) || typeof value.hasMore !== "boolean") throw new RequestHistoryApiError("invalid_body", 200);
  return {
    entries: value.entries.map(parseEntry),
    nextCursor: typeof value.nextCursor === "string" && value.nextCursor.length > 0 ? value.nextCursor : null,
    hasMore: value.hasMore,
    classifierStage: value.classifierStage === "all" || value.classifierStage === "stage1" || value.classifierStage === "stage2" ? value.classifierStage : undefined,
    index: parseIndex(value.index),
  };
}

export function parseRouteDecisionExplanation(value: unknown): RouteDecisionExplanation {
  if (!record(value) || typeof value.requestId !== "string" || !Array.isArray(value.attemptSequence)
    || value.requestId.length === 0 || !record(value.outcome) || !record(value.summary) || (value.routeDecision !== null && !record(value.routeDecision))
    || (value.affinity !== undefined && value.affinity !== null && !record(value.affinity))) {
    throw new RequestHistoryApiError("invalid_body", 200);
  }
  return {
    requestId: value.requestId,
    routeDecision: value.routeDecision as Record<string, unknown> | null,
    affinity: record(value.affinity) ? { move: typeof value.affinity.move === "string" ? value.affinity.move : undefined, reason: typeof value.affinity.reason === "string" ? value.affinity.reason : null } : null,
    attemptSequence: value.attemptSequence,
    outcome: value.outcome,
    summary: value.summary,
  };
}

function setIfPresent(params: URLSearchParams, key: string, value: string): void {
  const trimmed = value.trim();
  if (trimmed) params.set(key, trimmed);
}

export function requestHistoryQuery(filters: RequestHistoryFilters, cursor?: string | null, limit = 50): string {
  const params = new URLSearchParams();
  if (filters.classifierStage !== "unfiltered") params.set("classifierStage", filters.classifierStage);
  setIfPresent(params, "provider", filters.provider);
  setIfPresent(params, "model", filters.model);
  setIfPresent(params, "requestedModel", filters.requestedModel);
  setIfPresent(params, "status", filters.status);
  setIfPresent(params, "conversationId", filters.conversationId);
  setIfPresent(params, "surface", filters.surface);
  setIfPresent(params, "inboundProtocol", filters.inboundProtocol);
  setIfPresent(params, "apiKeyId", filters.apiKeyId);
  setIfPresent(params, "profileId", filters.profileId);
  if (filters.fallback !== "all") params.set("fallback", filters.fallback);
  setIfPresent(params, "from", filters.from);
  setIfPresent(params, "to", filters.to);
  params.set("limit", String(limit));
  if (cursor) params.set("cursor", cursor);
  return params.toString();
}

async function readHistoryJson<T>(response: Response, parse: (value: unknown) => T): Promise<T> {
  let body: unknown;
  try { body = await response.json(); } catch { body = null; }
  if (!response.ok) {
    const error = record(body) && record(body.error) ? body.error : null;
    throw new RequestHistoryApiError(
      error && typeof error.code === "string" ? error.code : "unknown",
      response.status,
      error && typeof error.message === "string" ? error.message : undefined,
    );
  }
  return parse(body);
}

export async function fetchRequestHistory(apiBase: string, filters: RequestHistoryFilters, cursor?: string | null, signal?: AbortSignal): Promise<RequestHistoryPageView> {
  const response = await fetch(`${apiBase}/api/request-history?${requestHistoryQuery(filters, cursor)}`, { signal, cache: "no-store" });
  const page = await readHistoryJson(response, parseRequestHistoryPage);
  if ((filters.classifierStage === "unfiltered" && page.classifierStage !== undefined) || (filters.classifierStage !== "unfiltered" && page.classifierStage !== filters.classifierStage)) throw new RequestHistoryApiError("invalid_body", response.status);
  return page;
}

export async function fetchRequestHistoryEntry(apiBase: string, requestId: string, signal?: AbortSignal): Promise<RequestHistoryEntry> {
  const response = await fetch(`${apiBase}/api/request-history/${encodeURIComponent(requestId)}`, { signal, cache: "no-store" });
  const entry = await readHistoryJson(response, parseEntry);
  if (entry.requestId !== requestId) throw new RequestHistoryApiError("invalid_body", response.status);
  return entry;
}

export async function fetchRouteDecisionExplanation(apiBase: string, requestId: string, signal?: AbortSignal): Promise<RouteDecisionExplanation> {
  const response = await fetch(`${apiBase}/api/request-history/${encodeURIComponent(requestId)}/route-decision`, { signal, cache: "no-store" });
  const explanation = await readHistoryJson(response, parseRouteDecisionExplanation);
  if (explanation.requestId !== requestId) throw new RequestHistoryApiError("invalid_body", response.status);
  return explanation;
}
