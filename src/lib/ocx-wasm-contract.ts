import { CORE_WASM_ABI, type NativeSetSource } from "./native-set";
import type {
  CatalogBuildEntriesRequest,
  CatalogDeriveEntryRequest,
  CatalogEffortRequest,
  CatalogMergeEntriesRequest,
  CatalogNativeMetadataRequest,
  CatalogPriorityRequest,
  CatalogVisibilityRequest,
} from "./ocx-wasm-catalog";

export const OCX_CORE_ABI_VERSION = CORE_WASM_ABI;
export const MAX_SAFE_JS_INTEGER = Number.MAX_SAFE_INTEGER;
export const DEFAULT_FAILURE_THRESHOLD = 5;
export const DEFAULT_SUCCESS_THRESHOLD = 2;
export const DEFAULT_OPEN_TIMEOUT_MS = 30_000;
export const DEFAULT_HALF_OPEN_MAX_PROBES = 1;
/** Accounts one turn may move on to after its first one: six in total, as in providers/account-pool/selector.ts. */
export const DEFAULT_MAX_FAILOVERS = 5;
/** A signed-out or ineligible answer is trusted this long, so a new sign-in is noticed without a refresh. */
export const SIGN_IN_VERDICT_TTL_MS = 5 * 60_000;
export const DEFAULT_MAX_SSE_EVENT_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_SSE_FRAME_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_BUFFERED_CHUNKS = Math.max(1, Math.ceil(DEFAULT_MAX_SSE_FRAME_BYTES / 1024));
export const MAX_WASM_IO_BYTES = 8 * 1024 * 1024;
export const MAX_LABEL_CHARS = 100;
export const WASI_EBADF = 8;
export const WASI_EFAULT = 21;
export const WASI_ENOSPC = 28;

export type QuotaStatus = "ok" | "needs_login" | "not_eligible" | "unavailable" | "error";
export type QuotaSource = "agy_usage_json" | "agy_print_usage";
export type ModelFamily = "gemini" | "claude_gpt" | "other";
export type QuotaWindow = "five_hour" | "weekly" | "other";
export type SelectionStrategy = "sticky_cache" | "round_robin" | "least_used" | "pinned";
export type SelectionReason =
  | "sticky" | "next_in_order" | "conversation" | "round_robin" | "least_used" | "pinned" | "no_usable_account" | "failover_limit";
export type SkipReason = "attempted" | "needs_login" | "not_eligible" | "circuit_open" | "cooldown" | "quota_exhausted";
export type CircuitState = "closed" | "open" | "half_open";
export type CircuitOutcome = "success" | "failure" | "probe_cancelled";
export type CircuitAdmissionReason = "closed" | "half_open_probe" | "open_cooldown" | "half_open_probe_limit";

export interface QuotaBucket { id: string; window: QuotaWindow; remainingFraction: number; resetAtMs?: number; }
export interface QuotaGroup { family: ModelFamily; name: string; buckets: QuotaBucket[]; }
export interface UnifiedAccountQuota {
  provider: string; status: QuotaStatus; source?: QuotaSource; checkedAtMs: number; groups: QuotaGroup[]; detail?: string;
  /** The reading is old or a newer attempt failed. Absent means current. */
  stale?: boolean;
}
export interface QuotaTarget { family: ModelFamily; window?: QuotaWindow; }
export interface CircuitBreakerConfig { failureThreshold: number; successThreshold: number; openTimeoutMs: number; halfOpenMaxProbes: number; }
export interface CircuitBreakerSnapshot {
  state: CircuitState; consecutiveFailures: number; halfOpenSuccesses: number; halfOpenInFlight: number;
  generation: number; openedAtMs?: number; openUntilMs?: number; lastTransitionAtMs?: number;
}
/** The storable form. A probe dies with the process that sent it, so its count is never written. */
export type PersistedCircuitBreakerSnapshot = Omit<CircuitBreakerSnapshot, "halfOpenInFlight">;
export interface CircuitAdmissionDecision {
  allowed: boolean; probe: boolean; reason: CircuitAdmissionReason; generation: number;
  retryAtMs?: number; snapshot: CircuitBreakerSnapshot;
}
export interface CircuitTransitionResult {
  transitioned: boolean; stale: boolean; previousState: CircuitState; currentState: CircuitState;
  snapshot: CircuitBreakerSnapshot;
}
export interface CircuitAvailability { available: boolean; effectiveState: CircuitState; retryAtMs?: number; }
export interface PoolAccount { id: string; quota?: UnifiedAccountQuota; cooldownUntilMs?: number; circuit?: CircuitBreakerSnapshot; }
export interface PoolSelectionRequest {
  strategy?: SelectionStrategy; nowMs: number; target: QuotaTarget; accounts: PoolAccount[];
  stickyAccountId?: string; lastAccountId?: string; pinnedAccountId?: string; conversationAccountId?: string;
  attemptedAccountIds?: string[]; maxFailovers?: number; circuitConfig?: Partial<CircuitBreakerConfig>;
}
export interface SkippedAccount { accountId: string; reason: SkipReason; retryAtMs?: number; }
export interface PoolSelectionDecision { accountId: string | null; reason: SelectionReason; skipped: SkippedAccount[]; retryAtMs?: number; }
export interface FailOverAfter429Result { decision: PoolSelectionDecision; request: PoolSelectionRequest; }
export type ProtocolSseRecord = { kind: "event"; event?: string; data: string } | { kind: "comment"; comment: string };
export interface ProtocolDecodeSseRequest { chunks: string[]; includeComments?: boolean; maxEventBytes?: number; }
export interface ProtocolDecodeSseResponse { records: ProtocolSseRecord[]; }
export interface ProtocolTurnEventInput { event?: string; data: string; rawBytes?: number; }
export interface ProtocolEvaluateTurnRequest {
  shouldRetryHeader?: string; events?: ProtocolTurnEventInput[]; sealNonReplayable?: boolean;
  maxBufferedBytes?: number; maxBufferedChunks?: number;
}
export type ProtocolSealReason = "header_veto" | "body_veto" | "non_replayable" | "committed_output";
export type ProtocolTerminalKind = "completed" | "failed" | "incomplete";
export type ProtocolCommitReason =
  | { code: "output_event"; eventType: string } | { code: "replay_unsafe" } | { code: "opaque_or_unknown" }
  | { code: "buffer_limit_exceeded"; maxBytes: number; actualBytes: number }
  | { code: "chunk_limit_exceeded"; maxChunks: number; actualChunks: number };
export type ProtocolCommitDecision =
  | { kind: "hold" }
  | { kind: "committed"; reason: ProtocolCommitReason }
  | { kind: "accepted_terminal"; terminal: ProtocolTerminalKind };
export interface ProtocolEvaluateTurnResponse {
  sealed: boolean; sealReason?: ProtocolSealReason; outputCommitted: boolean; canReplay: boolean;
  decisions: ProtocolCommitDecision[];
}
export type WasmUsageStatus = "reported" | "estimated" | "unreported" | "unsupported";
export type WasmPromptLengthComparison = "gt" | "gte";
export type WasmConfirmedPriorityRelation = "exclusive" | "lower-bound" | "stack";
export type WasmPriceEntrySource = "user" | "catalog";
export type WasmUnpricedReason =
  | "unmeasured_usage" | "invalid_usage" | "tokens_out_of_bounds" | "missing_price"
  | "invalid_price" | "credit_unrepresentable" | "overflow";
export interface WasmCost4 { input: number; output: number; cacheRead: number; cacheWrite: number; }
export interface WasmExtraTokenRates {
  reasoning?: number; audioInput?: number; audioOutput?: number; imageInput?: number; imageOutput?: number;
}
export interface WasmUsageTokenCounts {
  inputTokens: number; outputTokens: number; cachedInputTokens?: number; cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number; cacheCreation1hInputTokens?: number; reasoningOutputTokens?: number;
  audioInputTokens?: number; audioOutputTokens?: number; imageInputTokens?: number; imageOutputTokens?: number;
  providerCredits?: number;
}
export interface WasmCostTokens {
  input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h?: number;
  reasoning?: number; audioInput?: number; audioOutput?: number; imageInput?: number; imageOutput?: number;
}
export interface WasmCostBreakdown {
  input: number; output: number; cacheRead: number; cacheWrite: number;
  reasoning?: number; audio?: number; image?: number; total: number;
}
export type WasmPromptLengthPricing =
  | { mode: "automatic" }
  | { mode: "flat" }
  | { mode: "custom"; thresholdTokens: number; comparison: WasmPromptLengthComparison; rates: WasmCost4 };
export interface WasmContextTierRule {
  thresholdInputTokens: number; inclusive: boolean; multiplier: WasmCost4;
  confirmedPriorityRelation?: WasmConfirmedPriorityRelation;
}
export interface WasmPriceTableEntry {
  provider: string; modelId: string; cost4: WasmCost4; extraRates?: WasmExtraTokenRates;
  promptLengthPricing?: WasmPromptLengthPricing; contextTier?: WasmContextTierRule; multiplier?: number;
}
export interface UsageCostRequest {
  usageStatus?: WasmUsageStatus; usage?: WasmUsageTokenCounts; tokens?: WasmCostTokens;
  provider?: string; modelId?: string; cost4?: WasmCost4; extraRates?: WasmExtraTokenRates;
  priceTable?: WasmPriceTableEntry[]; userOverlays?: WasmPriceTableEntry[];
  promptLengthPricing?: WasmPromptLengthPricing; contextTier?: WasmContextTierRule;
  confirmedFast?: boolean; priorityMultiplier?: number; ultrafastMultiplier?: number;
  creditPriceUsd?: number; reportedProviderCost?: WasmCost4; acceptReportedCost?: boolean;
  cacheObserved?: boolean; observedInputTokens?: number; cacheReadTokens?: number;
}
export interface UsageCostResponse {
  priced: boolean; unpricedReason?: WasmUnpricedReason; tokens?: WasmCostTokens; cost?: WasmCostBreakdown;
  priceSource?: WasmPriceEntrySource; contextTier?: "long"; customThresholdApplied?: boolean;
  priorityMultiplier?: number; priorityLowerBound?: boolean;
  billing?: { source: "provider-credits"; providerCredits: number; creditPriceUsd: number };
  reportedCost?: boolean; cacheHitRate?: number;
}
export interface SumProviderCostsRequest { readings: Array<WasmCost4 | null>; }
export interface SumProviderCostsResponse { cost?: WasmCost4; total?: number; }
export interface AbiError { code: string; message: string; }
export interface AbiResponse<T> { ok: boolean; abiVersion: number; data?: T; error?: AbiError; }
export type OcxCoreBackend = "wasm-wasi" | "wasm-linear" | "ts-fallback";
export interface LoadOcxCoreBridgeOptions {
  /** Bytes or a path from outside the package. Both still have to match this build's manifest entry. */
  wasmBytes?: Uint8Array | ArrayBuffer; wasmPath?: string; allowEnvPath?: boolean;
  /** Throw instead of using the TypeScript copy. An integrity failure throws a `NativeIntegrityError`. */
  requireWasm?: boolean;
  /** The native set to check against. Defaults to the running package's. */
  nativeSet?: NativeSetSource;
}
export interface OcxCoreBridge {
  readonly backend: OcxCoreBackend; readonly abiVersion: number; readonly fallbackReason?: string;
  dispatchRawJson(rawJson: string): string;
  parseQuota(stdout: string, source: QuotaSource): AbiResponse<{ groups: QuotaGroup[] }>;
  classifyUsageFailure(stdout: string, stderr: string): AbiResponse<{ status: QuotaStatus }>;
  selectAccount(request: PoolSelectionRequest): AbiResponse<PoolSelectionDecision>;
  failOverAfter429(request: PoolSelectionRequest, failedAccountId: string, cooldownUntilMs: number): AbiResponse<FailOverAfter429Result>;
  circuitPeek(snapshot: Partial<CircuitBreakerSnapshot> | undefined, config: Partial<CircuitBreakerConfig> | undefined, nowMs: number): AbiResponse<CircuitAvailability>;
  circuitAdmit(snapshot: Partial<CircuitBreakerSnapshot> | undefined, config: Partial<CircuitBreakerConfig> | undefined, nowMs: number): AbiResponse<CircuitAdmissionDecision>;
  circuitRecord(snapshot: Partial<CircuitBreakerSnapshot> | undefined, config: Partial<CircuitBreakerConfig> | undefined, outcome: CircuitOutcome, nowMs: number, generation?: number): AbiResponse<CircuitTransitionResult>;
  decodeSse(request: ProtocolDecodeSseRequest): AbiResponse<ProtocolDecodeSseResponse>;
  inspectBodyReplayVeto(payload: string): AbiResponse<{ veto: boolean }>;
  evaluateTurn(request: ProtocolEvaluateTurnRequest): AbiResponse<ProtocolEvaluateTurnResponse>;
  calculateUsageCost(request: UsageCostRequest): AbiResponse<UsageCostResponse>;
  sumProviderCosts(request: SumProviderCostsRequest): AbiResponse<SumProviderCostsResponse>;
  catalogDeriveEntry(request: CatalogDeriveEntryRequest): AbiResponse<{ entry: Record<string, unknown> }>;
  catalogBuildEntries(request: CatalogBuildEntriesRequest): AbiResponse<{ entries: Record<string, unknown>[] }>;
  catalogMergeEntries(request: CatalogMergeEntriesRequest): AbiResponse<{ entries: Record<string, unknown>[] }>;
  catalogResolveEffort(request: CatalogEffortRequest): AbiResponse<Record<string, unknown>>;
  catalogFilterVisibility(request: CatalogVisibilityRequest): AbiResponse<Record<string, unknown>>;
  catalogOrderPriority(request: CatalogPriorityRequest): AbiResponse<Record<string, unknown>>;
  catalogNativeMetadata(request: CatalogNativeMetadataRequest): AbiResponse<Record<string, unknown>>;
}

export const utf8Encoder = new TextEncoder();
export const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

export function createDefaultCircuitConfig(): CircuitBreakerConfig {
  return {
    failureThreshold: DEFAULT_FAILURE_THRESHOLD,
    successThreshold: DEFAULT_SUCCESS_THRESHOLD,
    openTimeoutMs: DEFAULT_OPEN_TIMEOUT_MS,
    halfOpenMaxProbes: DEFAULT_HALF_OPEN_MAX_PROBES,
  };
}

export function createDefaultCircuitSnapshot(): CircuitBreakerSnapshot {
  return {
    state: "closed",
    consecutiveFailures: 0,
    halfOpenSuccesses: 0,
    halfOpenInFlight: 0,
    generation: 1,
  };
}

export type DecodeResult<T> = { ok: true; value: T } | { ok: false; error: AbiError };
export const decOk = <T>(value: T): DecodeResult<T> => ({ ok: true, value });
export const decErr = <T = never>(code: string, message: string): DecodeResult<T> => ({ ok: false, error: { code, message } });
export const invalidJson = <T = never>(message: string): DecodeResult<T> => decErr("invalid_json", message);

export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === "object" && !Array.isArray(v));

export function checkAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): AbiError | null {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return { code: "invalid_json", message: `unknown field: ${key}` };
  }
  return null;
}

export function requireObj(
  raw: unknown,
  allowed: ReadonlySet<string>,
  message = "payload must be a JSON object",
): DecodeResult<Record<string, unknown>> {
  if (!isPlainObject(raw)) return invalidJson(message);
  const keyErr = checkAllowedKeys(raw, allowed);
  return keyErr ? { ok: false, error: keyErr } : decOk(raw);
}

export const isSafeU64 = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= MAX_SAFE_JS_INTEGER;
export const isU32 = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0xffff_ffff;
/** What a Rust u64 field accepts. Values above MAX_SAFE_INTEGER are refused later, as unsafe. */
export const isNonNegInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 2 ** 64;

export function normalizeFraction(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const clamped = Math.min(1, Math.max(0, value));
  return clamped === 0 ? 0 : clamped;
}

export function okEnvelope<T>(data: T): AbiResponse<T> {
  return { ok: true, abiVersion: OCX_CORE_ABI_VERSION, data };
}

export function errEnvelope<T = never>(code: string, message: string): AbiResponse<T> {
  return { ok: false, abiVersion: OCX_CORE_ABI_VERSION, error: { code, message } };
}

export const errFrom = <T = never>(error: AbiError): AbiResponse<T> => errEnvelope(error.code, error.message);

export const QUOTA_STATUSES = new Set<QuotaStatus>(["ok", "needs_login", "not_eligible", "unavailable", "error"]);
export const QUOTA_SOURCES = new Set<QuotaSource>(["agy_usage_json", "agy_print_usage"]);
export const MODEL_FAMILIES = new Set<ModelFamily>(["gemini", "claude_gpt", "other"]);
export const QUOTA_WINDOWS = new Set<QuotaWindow>(["five_hour", "weekly", "other"]);
export const STRATEGIES = new Set<SelectionStrategy>(["sticky_cache", "round_robin", "least_used", "pinned"]);
export const CIRCUIT_STATES = new Set<CircuitState>(["closed", "open", "half_open"]);
export const CIRCUIT_OUTCOMES = new Set<CircuitOutcome>(["success", "failure", "probe_cancelled"]);

export function decodeEnum<T extends string>(raw: unknown, allowed: ReadonlySet<T>, message: string): DecodeResult<T> {
  return typeof raw === "string" && allowed.has(raw as T) ? decOk(raw as T) : invalidJson(message);
}

export function decodeOptEnum<T extends string>(raw: unknown, allowed: ReadonlySet<T>, message: string): DecodeResult<T | undefined> {
  return raw === undefined || raw === null ? decOk(undefined) : decodeEnum(raw, allowed, message);
}

export function decodeOptU64(obj: Record<string, unknown>, key: string): DecodeResult<number | undefined> {
  const v = obj[key];
  if (v === undefined || v === null) return decOk(undefined);
  return isNonNegInt(v) ? decOk(v) : invalidJson(`${key} must be a non-negative integer`);
}

export function decodeOptStr(obj: Record<string, unknown>, key: string): DecodeResult<string | undefined> {
  const v = obj[key];
  if (v === undefined || v === null) return decOk(undefined);
  return typeof v === "string" ? decOk(v) : invalidJson(`${key} must be a string`);
}
