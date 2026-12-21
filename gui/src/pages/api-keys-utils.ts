import type { GatewayInboundProtocol } from "../api-access-models";

/**
 * Per-key usage as the server rolls it up. A discriminated union: when two config
 * entries share an id there is no per-key total, and an optional flag beside
 * `requests7d: 7` would invite rendering the 7 anyway.
 */
export type ApiKeyUsage =
  | { ambiguous: true }
  | { ambiguous?: false; requests7d: number; totalRequests: number; lastUsedAt?: string };

export interface ApiKeyEntry {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  pendingRotation?: { id: string; createdAt: string; expiresAt: string };
  /** Always present from the server; zeroes are a real answer. Whether anything
   *  is attributable at all is the response-level `attributionSince`. */
  usage: ApiKeyUsage;
  /** Absent from a server that predates key policies; read as active. */
  status?: ApiKeyStatus;
  allowedProviders?: string[];
  allowedModels?: string[];
  allowMeteredComboTargets?: boolean;
  disabled?: boolean;
  expiresAt?: string;
  budgets?: ApiKeyBudgetStatus[];
}

export type ApiKeyStatus = "active" | "disabled" | "expired";
export type ApiKeyBudgetMetric = "usd" | "tokens" | "requests";
export type ApiKeyBudgetPeriod = "day" | "week" | "month" | "total";

/** A budget as `PATCH /api/keys` accepts it. */
export interface ApiKeyBudget {
  id?: string;
  metric: ApiKeyBudgetMetric;
  limit: number;
  period: ApiKeyBudgetPeriod;
  provider?: string;
  model?: string;
}

/** A budget as `GET /api/keys` reports it, with its consumption over the current period. */
export interface ApiKeyBudgetStatus extends ApiKeyBudget {
  id: string;
  used: number;
  unpricedRequests: number;
  periodStart: string | null;
  resetsAt: string | null;
  exhausted: boolean;
  /**
   * Usage cannot be counted: earlier usage is still being imported, storage cannot be read, or usage
   * lost in a restart is missing until the operator accepts it (`acceptMissingBudgetUsage`).
   */
  unavailable?: "importing" | "storage" | "unrecovered";
  /** Earlier usage whose logged provider is ambiguous, left out of `used`, in the budget's unit. */
  ambiguous?: number;
}

/** The policy fields a detail section edits. `null` clears a field. */
export interface ApiKeyPolicyPatch {
  allowedProviders?: string[] | null;
  allowedModels?: string[] | null;
  allowMeteredComboTargets?: boolean;
  disabled?: boolean;
  expiresAt?: string | null;
  budgets?: ApiKeyBudget[] | null;
  /** Accept that usage lost in a restart stays uncounted, reopening the budgets it closed. */
  acceptMissingBudgetUsage?: true;
}

/** Budgets one key may hold; the server's `MAX_API_KEY_BUDGETS` refuses a longer list. */
export const MAX_API_KEY_BUDGETS = 32;
/** Largest budget limit the server's budget schema accepts. */
export const MAX_API_KEY_BUDGET_LIMIT = 1e12;

/**
 * Why a policy save did not land. `rejected` is the server refusing the edit itself (HTTP 400),
 * which the same edit cannot get past by retrying; `reason` is its validation message when it
 * sent one. `failed` is the transient remainder: timeout, unreachable server, any other status.
 */
export type ApiKeyPolicySaveFailure = { kind: "rejected"; reason?: string } | { kind: "failed" };

export type ApiKeyPolicySaveResult = { ok: true } | ({ ok: false } & ApiKeyPolicySaveFailure);

/** Budgets the GUI can render; a malformed list from an unexpected server renders as none. */
export function readBudgetStatuses(value: unknown): ApiKeyBudgetStatus[] {
  if (!Array.isArray(value)) return [];
  return value.filter((budget): budget is ApiKeyBudgetStatus => !!budget && typeof budget === "object"
    && typeof (budget as ApiKeyBudgetStatus).id === "string"
    && typeof (budget as ApiKeyBudgetStatus).limit === "number"
    && typeof (budget as ApiKeyBudgetStatus).used === "number"
    && ["usd", "tokens", "requests"].includes((budget as ApiKeyBudgetStatus).metric)
    && ["day", "week", "month", "total"].includes((budget as ApiKeyBudgetStatus).period));
}

/** The budget closest to its limit, which the key list shows as the key's headline. */
export function mostUsedBudget(budgets: readonly ApiKeyBudgetStatus[]): ApiKeyBudgetStatus | undefined {
  let best: ApiKeyBudgetStatus | undefined;
  for (const budget of budgets) {
    if (!best || budget.used / budget.limit > best.used / best.limit) best = budget;
  }
  return best;
}

/**
 * Outcome of a stored-key reveal. `denied` is the server's standing answer to a
 * dashboard session without stored-secret authority — a loopback session may
 * list masked keys but cannot disclose one until the operator pairs this
 * browser or signs in through a trusted identity. `failed` is the transient
 * remainder: timeout, unreachable server, malformed answer.
 */
export type RevealKeyResult =
  | { ok: true; key: string }
  | { ok: false; kind: "denied" | "failed" };

/**
 * A usage object the GUI can actually render. Coercing a malformed one to zeroes
 * would state "used zero times" about data we could not read — the exact false
 * confidence `attributionSince` exists to avoid.
 */
export function isApiKeyUsage(value: unknown): value is ApiKeyUsage {
  if (!value || typeof value !== "object") return false;
  const usage = value as Record<string, unknown>;
  if (usage.ambiguous === true) return true;
  if (typeof usage.requests7d !== "number" || !Number.isFinite(usage.requests7d)) return false;
  if (typeof usage.totalRequests !== "number" || !Number.isFinite(usage.totalRequests)) return false;
  if (usage.lastUsedAt !== undefined) {
    if (typeof usage.lastUsedAt !== "string" || Number.isNaN(new Date(usage.lastUsedAt).getTime())) return false;
  }
  return true;
}

export type ApiAuthDisposition = "required" | "accepted" | "rejected";

export interface ApiAuthMatrixRow {
  endpoint: string;
  bearer: ApiAuthDisposition;
  dedicated: ApiAuthDisposition;
  xApiKey: ApiAuthDisposition;
}

const DISPOSITIONS = new Set<ApiAuthDisposition>(["required", "accepted", "rejected"]);

/** The GUI must not invent auth rules; an unusable payload is a load failure. */
export function isApiAuthMatrix(value: unknown): value is ApiAuthMatrixRow[] {
  return Array.isArray(value) && value.length > 0 && value.every(row => {
    if (!row || typeof row !== "object") return false;
    const r = row as Record<string, unknown>;
    return typeof r.endpoint === "string"
      && DISPOSITIONS.has(r.bearer as ApiAuthDisposition)
      && DISPOSITIONS.has(r.dedicated as ApiAuthDisposition)
      && DISPOSITIONS.has(r.xApiKey as ApiAuthDisposition);
  });
}

/** Shared by both key-name inputs; the server rejects anything longer. */
export const API_KEY_NAME_MAX_LENGTH = 64;

/** Who decided a surface's state; mirrors `ApiSurfaceSource` in src/protocols/settings.ts. */
export type ApiSurfaceSource = "fixed" | "default" | "api-surfaces" | "claude-code-legacy" | "invalid";
export interface ApiSurfaceInfo {
  enabled: boolean;
  source: ApiSurfaceSource;
}
export type ApiSurfacesInfo = Record<GatewayInboundProtocol, ApiSurfaceInfo> & { gemini?: ApiSurfaceInfo };

const SURFACE_SOURCES = new Set<ApiSurfaceSource>(["fixed", "default", "api-surfaces", "claude-code-legacy", "invalid"]);
const SURFACE_NAMES = ["responses", "chat", "messages"] as const satisfies readonly GatewayInboundProtocol[];

/**
 * `surfaces` from the keys payload, or `undefined` when an older server sent none or the value
 * is unusable. Callers fall back to the pre-surfaces display rather than inventing a state.
 */
export function parseApiSurfaces(value: unknown): ApiSurfacesInfo | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const surfaces = {} as ApiSurfacesInfo;
  for (const name of [...SURFACE_NAMES, "gemini"] as const) {
    const surface = record[name];
    if (name === "gemini" && surface === undefined) continue;
    if (!surface || typeof surface !== "object" || Array.isArray(surface)) return undefined;
    const { enabled, source } = surface as Record<string, unknown>;
    if (typeof enabled !== "boolean" || !SURFACE_SOURCES.has(source as ApiSurfaceSource)) return undefined;
    surfaces[name] = { enabled, source: source as ApiSurfaceSource };
  }
  return surfaces;
}

export interface ApiEndpointInfo {
  baseUrl: string;
  responses: string;
  chatCompletions: string;
  messages: string;
  models: string;
  geminiModels?: string;
  audio?: AudioApiInfo;
}

export interface AudioApiInfo {
  transcriptionEndpoint: string;
  dictationStreamEndpoint: string;
  liveEndpoint: string;
  realtimeCallsEndpoint: string;
  transcriptionModel: string;
  liveModel: string;
  transcriptionConfigured: boolean;
  dictationConfigured: boolean;
  liveConfigured: boolean;
}

/** Both wire and cache data must keep typed credentials on the advertised inference host. */
export function isAudioApiInfo(value: unknown, baseUrl: string): value is AudioApiInfo {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const audio = value as Record<string, unknown>;
  const fields = new Set(["transcriptionEndpoint", "dictationStreamEndpoint", "liveEndpoint", "realtimeCallsEndpoint", "transcriptionModel", "liveModel", "transcriptionConfigured", "dictationConfigured", "liveConfigured"]);
  if (Object.keys(audio).some(field => !fields.has(field))) return false;
  try {
    const base = new URL(baseUrl);
    if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) return false;
    const paths = {
      transcriptionEndpoint: ["/audio/transcriptions", false],
      dictationStreamEndpoint: ["/audio/transcriptions/stream", true],
      liveEndpoint: ["/live", true],
      realtimeCallsEndpoint: ["/realtime/calls", false],
    } as const;
    for (const [field, [suffix, socket]] of Object.entries(paths)) {
      if (typeof audio[field] !== "string") return false;
      const url = new URL(audio[field]);
      const protocol = socket ? (base.protocol === "https:" ? "wss:" : "ws:") : base.protocol;
      if (url.protocol !== protocol || url.username || url.password || url.search || url.hash) return false;
      url.protocol = base.protocol;
      if (url.origin !== base.origin || url.pathname !== `${base.pathname.replace(/\/$/, "")}${suffix}`) return false;
    }
    return audio.transcriptionModel === "gpt-4o-transcribe" && audio.liveModel === "gpt-live-1-codex"
      && [audio.transcriptionConfigured, audio.dictationConfigured, audio.liveConfigured].every(flag => typeof flag === "boolean");
  } catch { return false; }
}

export type ModelTestState = "idle" | "testing" | "ok" | "error";
export interface ModelTestResult { state: ModelTestState; detail?: string }
/** Per model, per protocol: a result belongs to the chip that produced it. */
export type ModelTests = Record<string, Partial<Record<GatewayInboundProtocol, ModelTestResult>>>;

export const DEFAULT_ENDPOINTS: ApiEndpointInfo = {
  baseUrl: "http://127.0.0.1:10100/v1",
  responses: "http://127.0.0.1:10100/v1/responses",
  chatCompletions: "http://127.0.0.1:10100/v1/chat/completions",
  messages: "http://127.0.0.1:10100/v1/messages",
  models: "http://127.0.0.1:10100/v1/models",
};

export function deriveApiEndpoints(endpoint: string): ApiEndpointInfo {
  const responses = endpoint || DEFAULT_ENDPOINTS.responses;
  const match = responses.match(/^(.*)\/v1\/responses\/?$/);
  const baseUrl = match ? `${match[1]}/v1` : responses.replace(/\/responses\/?$/, "");
  return {
    baseUrl,
    responses,
    chatCompletions: `${baseUrl}/chat/completions`,
    messages: `${baseUrl}/messages`,
    models: `${baseUrl}/models`,
  };
}

export function formatCreatedDate(iso: string, localeTag?: string): string {
  // A hand-edited config can carry a non-string createdAt, which the server
  // salvages to "" rather than discarding a working key. Rendering that as
  // "Invalid Date" states something false about the key; an em dash says the
  // one true thing, which is that we do not know when it was created.
  const parsed = new Date(iso);
  if (!iso || Number.isNaN(parsed.getTime())) return "—";
  return parsed.toLocaleDateString(localeTag);
}
/** Identity of a key's saved access. The access section remounts on a change, resetting its draft. */
export function apiKeyAccessSignature(entry: ApiKeyEntry): string {
  return JSON.stringify([entry.id, entry.allowedModels ?? [], entry.allowedProviders ?? [], entry.allowMeteredComboTargets === true]);
}
