/**
 * Thin TypeScript bridge for the pure zero-I/O Rust core (`native/ocx-core-wasm`).
 *
 * Loads the `.wasm` artifact of this build (WASI `_start` JSON-on-stdin/stdout ABI
 * or optional linear-memory ABI) inside a bounds-checked in-memory sandbox with zero
 * host filesystem, environment, or clock access, and provides a deterministic
 * TypeScript parity fallback matching `native/ocx-core-wasm` when `.wasm` is absent.
 *
 * The module bytes are read once, checked against the native set manifest (`native-set.ts`), and that
 * same buffer is compiled. A matching ABI number does not approve a module from another build.
 */

import {
  CORE_WASM_ABI, CORE_WASM_ID, NativeIntegrityError, readNativeArtifact, readNativeFile, runningNativeSet, verifyNativeArtifactBytes,
  warnNativeIntegrity, type NativeIntegrityCode, type NativeIntegrityFailure, type NativeSetSource,
} from "./native-set";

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
const MAX_WASM_IO_BYTES = 8 * 1024 * 1024;
const MAX_LABEL_CHARS = 100;
const WASI_EBADF = 8;
const WASI_EFAULT = 21;
const WASI_ENOSPC = 28;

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
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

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

// ---------------------------------------------------------------------------
// Strict serde-parity validation helpers
// ---------------------------------------------------------------------------

type DecodeResult<T> = { ok: true; value: T } | { ok: false; error: AbiError };
const decOk = <T>(value: T): DecodeResult<T> => ({ ok: true, value });
const decErr = <T = never>(code: string, message: string): DecodeResult<T> => ({ ok: false, error: { code, message } });
const invalidJson = <T = never>(message: string): DecodeResult<T> => decErr("invalid_json", message);

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v && typeof v === "object" && !Array.isArray(v));

function checkAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): AbiError | null {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return { code: "invalid_json", message: `unknown field: ${key}` };
  }
  return null;
}

const isSafeU64 = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= MAX_SAFE_JS_INTEGER;
const isU32 = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0xffff_ffff;
/** What a Rust u64 field accepts. Values above MAX_SAFE_INTEGER are refused later, as unsafe. */
const isNonNegInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 2 ** 64;

function normalizeFraction(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const clamped = Math.min(1, Math.max(0, value));
  return clamped === 0 ? 0 : clamped;
}

function okEnvelope<T>(data: T): AbiResponse<T> {
  return { ok: true, abiVersion: OCX_CORE_ABI_VERSION, data };
}
function errEnvelope<T = never>(code: string, message: string): AbiResponse<T> {
  return { ok: false, abiVersion: OCX_CORE_ABI_VERSION, error: { code, message } };
}

const QUOTA_STATUSES = new Set<QuotaStatus>(["ok", "needs_login", "not_eligible", "unavailable", "error"]);
const QUOTA_SOURCES = new Set<QuotaSource>(["agy_usage_json", "agy_print_usage"]);
const MODEL_FAMILIES = new Set<ModelFamily>(["gemini", "claude_gpt", "other"]);
const QUOTA_WINDOWS = new Set<QuotaWindow>(["five_hour", "weekly", "other"]);
const STRATEGIES = new Set<SelectionStrategy>(["sticky_cache", "round_robin", "least_used", "pinned"]);
const CIRCUIT_STATES = new Set<CircuitState>(["closed", "open", "half_open"]);
const CIRCUIT_OUTCOMES = new Set<CircuitOutcome>(["success", "failure", "probe_cancelled"]);

const CIRCUIT_CFG_KEYS = new Set(["failureThreshold", "successThreshold", "openTimeoutMs", "halfOpenMaxProbes"]);
const TARGET_KEYS = new Set(["family", "window"]);
const ACCOUNT_KEYS = new Set(["id", "quota", "cooldownUntilMs", "circuit"]);
const POOL_REQ_KEYS = new Set([
  "strategy", "nowMs", "target", "accounts", "stickyAccountId", "lastAccountId",
  "pinnedAccountId", "conversationAccountId", "attemptedAccountIds", "maxFailovers", "circuitConfig",
]);

function decodeOptU64(obj: Record<string, unknown>, key: string): DecodeResult<number | undefined> {
  const v = obj[key];
  if (v === undefined || v === null) return decOk(undefined);
  if (!isNonNegInt(v)) return invalidJson(`${key} must be a non-negative integer`);
  return decOk(v);
}

function decodeOptStr(obj: Record<string, unknown>, key: string): DecodeResult<string | undefined> {
  const v = obj[key];
  if (v === undefined || v === null) return decOk(undefined);
  if (typeof v !== "string") return invalidJson(`${key} must be a string`);
  return decOk(v);
}

function decodeCircuitConfig(raw: unknown): DecodeResult<CircuitBreakerConfig> {
  if (raw === undefined) return decOk(createDefaultCircuitConfig());
  if (!isPlainObject(raw)) return invalidJson("config must be a JSON object");
  const keyErr = checkAllowedKeys(raw, CIRCUIT_CFG_KEYS);
  if (keyErr) return { ok: false, error: keyErr };
  const failureThreshold = raw.failureThreshold === undefined ? DEFAULT_FAILURE_THRESHOLD : raw.failureThreshold;
  const successThreshold = raw.successThreshold === undefined ? DEFAULT_SUCCESS_THRESHOLD : raw.successThreshold;
  const openTimeoutMs = raw.openTimeoutMs === undefined ? DEFAULT_OPEN_TIMEOUT_MS : raw.openTimeoutMs;
  const halfOpenMaxProbes = raw.halfOpenMaxProbes === undefined ? DEFAULT_HALF_OPEN_MAX_PROBES : raw.halfOpenMaxProbes;
  if (!isU32(failureThreshold) || !isU32(successThreshold) || !isNonNegInt(openTimeoutMs) || !isU32(halfOpenMaxProbes)) {
    return invalidJson("circuitConfig contains invalid integer fields");
  }
  return decOk({ failureThreshold, successThreshold, openTimeoutMs, halfOpenMaxProbes });
}

function validateCircuitConfig(cfg: CircuitBreakerConfig): AbiError | null {
  if (!isU32(cfg.failureThreshold) || cfg.failureThreshold === 0) {
    return { code: "invalid_failure_threshold", message: "failureThreshold must be >= 1" };
  }
  if (!isU32(cfg.successThreshold) || cfg.successThreshold === 0) {
    return { code: "invalid_success_threshold", message: "successThreshold must be >= 1" };
  }
  if (!isSafeU64(cfg.openTimeoutMs) || cfg.openTimeoutMs === 0) {
    return { code: "invalid_open_timeout_ms", message: "openTimeoutMs must be in 1..=MAX_SAFE_INTEGER" };
  }
  if (!isU32(cfg.halfOpenMaxProbes) || cfg.halfOpenMaxProbes === 0) {
    return { code: "invalid_half_open_max_probes", message: "halfOpenMaxProbes must be >= 1" };
  }
  return null;
}

/** Unknown fields are ignored so a snapshot from a newer build still loads; known ones stay strict. */
function decodeCircuitSnapshot(raw: unknown): DecodeResult<CircuitBreakerSnapshot> {
  if (raw === undefined) return decOk(createDefaultCircuitSnapshot());
  if (!isPlainObject(raw)) return invalidJson("snapshot must be a JSON object");
  const state = raw.state === undefined ? "closed" : raw.state;
  if (typeof state !== "string" || !CIRCUIT_STATES.has(state as CircuitState)) {
    return invalidJson("invalid circuit state");
  }
  const consecutiveFailures = raw.consecutiveFailures === undefined ? 0 : raw.consecutiveFailures;
  const halfOpenSuccesses = raw.halfOpenSuccesses === undefined ? 0 : raw.halfOpenSuccesses;
  const halfOpenInFlight = raw.halfOpenInFlight === undefined ? 0 : raw.halfOpenInFlight;
  const generation = raw.generation === undefined ? 1 : raw.generation;
  if (!isU32(consecutiveFailures) || !isU32(halfOpenSuccesses) || !isU32(halfOpenInFlight) || !isNonNegInt(generation)) {
    return invalidJson("snapshot contains invalid numeric fields");
  }
  const openedAtMs = decodeOptU64(raw, "openedAtMs");
  if (!openedAtMs.ok) return openedAtMs;
  const openUntilMs = decodeOptU64(raw, "openUntilMs");
  if (!openUntilMs.ok) return openUntilMs;
  const lastTransitionAtMs = decodeOptU64(raw, "lastTransitionAtMs");
  if (!lastTransitionAtMs.ok) return lastTransitionAtMs;
  return decOk({
    state: state as CircuitState,
    consecutiveFailures,
    halfOpenSuccesses,
    halfOpenInFlight,
    generation,
    ...(openedAtMs.value !== undefined ? { openedAtMs: openedAtMs.value } : {}),
    ...(openUntilMs.value !== undefined ? { openUntilMs: openUntilMs.value } : {}),
    ...(lastTransitionAtMs.value !== undefined ? { lastTransitionAtMs: lastTransitionAtMs.value } : {}),
  });
}

function validateCircuitSnapshot(snap: CircuitBreakerSnapshot): AbiError | null {
  if (!isSafeU64(snap.generation) || snap.generation === 0) {
    return { code: "unsafe_integer", message: "timestamp or generation exceeds JavaScript MAX_SAFE_INTEGER" };
  }
  for (const ts of [snap.openedAtMs, snap.openUntilMs, snap.lastTransitionAtMs]) {
    if (ts !== undefined && !isSafeU64(ts)) {
      return { code: "unsafe_integer", message: "timestamp or generation exceeds JavaScript MAX_SAFE_INTEGER" };
    }
  }
  return null;
}

function decodeQuotaBucket(raw: unknown): DecodeResult<QuotaBucket> {
  if (!isPlainObject(raw)) return invalidJson("bucket must be an object");
  if (typeof raw.id !== "string") return invalidJson("bucket.id must be a string");
  if (typeof raw.window !== "string" || !QUOTA_WINDOWS.has(raw.window as QuotaWindow)) {
    return invalidJson("bucket.window is invalid");
  }
  // JSON.parse reads 1e400 as Infinity, which the Rust parser refuses.
  if (typeof raw.remainingFraction !== "number" || !Number.isFinite(raw.remainingFraction)) {
    return invalidJson("bucket.remainingFraction must be a number");
  }
  const resetAtMs = decodeOptU64(raw, "resetAtMs");
  if (!resetAtMs.ok) return resetAtMs;
  return decOk({
    id: raw.id,
    window: raw.window as QuotaWindow,
    remainingFraction: raw.remainingFraction,
    ...(resetAtMs.value !== undefined ? { resetAtMs: resetAtMs.value } : {}),
  });
}

function decodeUnifiedQuota(raw: unknown): DecodeResult<UnifiedAccountQuota> {
  if (!isPlainObject(raw)) return invalidJson("quota must be an object");
  if (typeof raw.provider !== "string") return invalidJson("quota.provider must be a string");
  if (typeof raw.status !== "string" || !QUOTA_STATUSES.has(raw.status as QuotaStatus)) {
    return invalidJson("quota.status is invalid");
  }
  let source: QuotaSource | undefined;
  if (raw.source !== undefined && raw.source !== null) {
    if (typeof raw.source !== "string" || !QUOTA_SOURCES.has(raw.source as QuotaSource)) {
      return invalidJson("quota.source is invalid");
    }
    source = raw.source as QuotaSource;
  }
  if (!isNonNegInt(raw.checkedAtMs)) return invalidJson("quota.checkedAtMs must be a non-negative integer");
  if (!Array.isArray(raw.groups)) return invalidJson("quota.groups must be an array");
  const groups: QuotaGroup[] = [];
  for (const g of raw.groups) {
    if (!isPlainObject(g)) return invalidJson("quota group must be an object");
    if (typeof g.family !== "string" || !MODEL_FAMILIES.has(g.family as ModelFamily)) {
      return invalidJson("quota group family is invalid");
    }
    if (typeof g.name !== "string") return invalidJson("quota group name must be a string");
    if (!Array.isArray(g.buckets)) return invalidJson("quota group buckets must be an array");
    const buckets: QuotaBucket[] = [];
    for (const b of g.buckets) {
      const dec = decodeQuotaBucket(b);
      if (!dec.ok) return dec;
      buckets.push(dec.value);
    }
    groups.push({ family: g.family as ModelFamily, name: g.name, buckets });
  }
  const detail = decodeOptStr(raw, "detail");
  if (!detail.ok) return detail;
  if (raw.stale !== undefined && typeof raw.stale !== "boolean") return invalidJson("quota.stale must be a boolean");
  return decOk({
    provider: raw.provider,
    status: raw.status as QuotaStatus,
    ...(source !== undefined ? { source } : {}),
    checkedAtMs: raw.checkedAtMs,
    groups,
    ...(detail.value !== undefined ? { detail: detail.value } : {}),
    ...(raw.stale === true ? { stale: true } : {}),
  });
}

function decodePoolRequest(raw: unknown): DecodeResult<Required<Pick<PoolSelectionRequest, "strategy" | "nowMs" | "target" | "accounts" | "attemptedAccountIds" | "maxFailovers">> & Omit<PoolSelectionRequest, "strategy" | "nowMs" | "target" | "accounts" | "attemptedAccountIds" | "maxFailovers" | "circuitConfig"> & { circuitConfig?: CircuitBreakerConfig }> {
  if (!isPlainObject(raw)) return invalidJson("pool request must be a JSON object");
  const keyErr = checkAllowedKeys(raw, POOL_REQ_KEYS);
  if (keyErr) return { ok: false, error: keyErr };

  const strategy = raw.strategy === undefined ? "sticky_cache" : raw.strategy;
  if (typeof strategy !== "string" || !STRATEGIES.has(strategy as SelectionStrategy)) {
    return invalidJson("invalid selection strategy");
  }
  if (!isNonNegInt(raw.nowMs)) return invalidJson("nowMs must be a non-negative integer");

  if (!isPlainObject(raw.target)) return invalidJson("target must be an object");
  const targetKeyErr = checkAllowedKeys(raw.target, TARGET_KEYS);
  if (targetKeyErr) return { ok: false, error: targetKeyErr };
  if (typeof raw.target.family !== "string" || !MODEL_FAMILIES.has(raw.target.family as ModelFamily)) {
    return invalidJson("target.family is invalid");
  }
  let targetWindow: QuotaWindow | undefined;
  if (raw.target.window !== undefined && raw.target.window !== null) {
    if (typeof raw.target.window !== "string" || !QUOTA_WINDOWS.has(raw.target.window as QuotaWindow)) {
      return invalidJson("target.window is invalid");
    }
    targetWindow = raw.target.window as QuotaWindow;
  }
  const target: QuotaTarget = {
    family: raw.target.family as ModelFamily,
    ...(targetWindow !== undefined ? { window: targetWindow } : {}),
  };

  if (!Array.isArray(raw.accounts)) return invalidJson("accounts must be an array");
  const accounts: PoolAccount[] = [];
  for (const a of raw.accounts) {
    if (!isPlainObject(a)) return invalidJson("account must be an object");
    const accKeyErr = checkAllowedKeys(a, ACCOUNT_KEYS);
    if (accKeyErr) return { ok: false, error: accKeyErr };
    if (typeof a.id !== "string") return invalidJson("account.id must be a string");
    const cooldownUntilMs = decodeOptU64(a, "cooldownUntilMs");
    if (!cooldownUntilMs.ok) return cooldownUntilMs;
    let quota: UnifiedAccountQuota | undefined;
    if (a.quota !== undefined && a.quota !== null) {
      const q = decodeUnifiedQuota(a.quota);
      if (!q.ok) return q;
      quota = q.value;
    }
    let circuit: CircuitBreakerSnapshot | undefined;
    if (a.circuit !== undefined && a.circuit !== null) {
      const c = decodeCircuitSnapshot(a.circuit);
      if (!c.ok) return c;
      circuit = c.value;
    }
    accounts.push({
      id: a.id,
      ...(quota !== undefined ? { quota } : {}),
      ...(cooldownUntilMs.value !== undefined ? { cooldownUntilMs: cooldownUntilMs.value } : {}),
      ...(circuit !== undefined ? { circuit } : {}),
    });
  }

  const stickyAccountId = decodeOptStr(raw, "stickyAccountId");
  if (!stickyAccountId.ok) return stickyAccountId;
  const lastAccountId = decodeOptStr(raw, "lastAccountId");
  if (!lastAccountId.ok) return lastAccountId;
  const pinnedAccountId = decodeOptStr(raw, "pinnedAccountId");
  if (!pinnedAccountId.ok) return pinnedAccountId;
  const conversationAccountId = decodeOptStr(raw, "conversationAccountId");
  if (!conversationAccountId.ok) return conversationAccountId;

  let attemptedAccountIds: string[] = [];
  if (raw.attemptedAccountIds !== undefined) {
    if (!Array.isArray(raw.attemptedAccountIds) || !raw.attemptedAccountIds.every(x => typeof x === "string")) {
      return invalidJson("attemptedAccountIds must be an array of strings");
    }
    attemptedAccountIds = [...raw.attemptedAccountIds];
  }

  const maxFailovers = raw.maxFailovers === undefined ? DEFAULT_MAX_FAILOVERS : raw.maxFailovers;
  if (!isU32(maxFailovers)) return invalidJson("maxFailovers must be a u32 integer");

  let circuitConfig: CircuitBreakerConfig | undefined;
  if (raw.circuitConfig !== undefined && raw.circuitConfig !== null) {
    const cfg = decodeCircuitConfig(raw.circuitConfig);
    if (!cfg.ok) return cfg;
    circuitConfig = cfg.value;
  }

  return decOk({
    strategy: strategy as SelectionStrategy,
    nowMs: raw.nowMs,
    target,
    accounts,
    ...(stickyAccountId.value !== undefined ? { stickyAccountId: stickyAccountId.value } : {}),
    ...(lastAccountId.value !== undefined ? { lastAccountId: lastAccountId.value } : {}),
    ...(pinnedAccountId.value !== undefined ? { pinnedAccountId: pinnedAccountId.value } : {}),
    ...(conversationAccountId.value !== undefined ? { conversationAccountId: conversationAccountId.value } : {}),
    attemptedAccountIds,
    maxFailovers,
    ...(circuitConfig !== undefined ? { circuitConfig } : {}),
  });
}

// ---------------------------------------------------------------------------
// Quota parser and failure classifier
// ---------------------------------------------------------------------------

const NOT_ELIGIBLE_MARKERS = ["eligibility check failed"];
const NEEDS_LOGIN_MARKERS = [
  "please sign in",
  "authentication required",
  "authentication failed",
  "not logged into antigravity",
];

export function classifyModelFamily(text: string): ModelFamily {
  const lower = text.toLowerCase();
  if (lower.includes("gemini")) return "gemini";
  if (
    ["claude", "gpt", "opus", "sonnet"].some(name => lower.includes(name))
    || lower.split(/[^a-z0-9]+/).includes("3p")
  ) {
    return "claude_gpt";
  }
  return "other";
}

function parseFixedFields(text: string, sep: string, widths: [number, number, number]): [number, number, number] | null {
  const parts = text.split(sep);
  if (parts.length !== 3) return null;
  const out: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const part = parts[i]!;
    if (part.length !== widths[i] || !/^\d+$/.test(part)) return null;
    out[i] = Number(part);
  }
  return out;
}

export function parseStrictUtcMs(text: string): number | undefined {
  const trimmed = text.trim();
  if (!trimmed.endsWith("Z")) return undefined;
  const body = trimmed.slice(0, -1);
  const tIdx = body.indexOf("T");
  if (tIdx < 0 || body.indexOf("T", tIdx + 1) >= 0) return undefined;
  const datePart = body.slice(0, tIdx);
  const timePart = body.slice(tIdx + 1);
  const dotIdx = timePart.indexOf(".");
  const clockPart = dotIdx >= 0 ? timePart.slice(0, dotIdx) : timePart;
  const fracPart = dotIdx >= 0 ? timePart.slice(dotIdx + 1) : undefined;
  const dateFields = parseFixedFields(datePart, "-", [4, 2, 2]);
  const clockFields = parseFixedFields(clockPart, ":", [2, 2, 2]);
  if (!dateFields || !clockFields) return undefined;
  const [year, month, day] = dateFields;
  const [hour, minute, second] = clockFields;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthDays = [0, 31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month] ?? 0;
  if (year < 1970 || monthDays === 0 || day === 0 || day > monthDays || hour > 23 || minute > 59 || second > 59) {
    return undefined;
  }
  let millis = 0;
  if (fracPart !== undefined) {
    if (fracPart.length === 0 || !/^\d+$/.test(fracPart)) return undefined;
    millis = Number(fracPart.padEnd(3, "0").slice(0, 3));
  }
  const sy = month > 2 ? year : year - 1;
  const sm = (month + 9) % 12;
  const days = 365 * sy + Math.floor(sy / 4) - Math.floor(sy / 100) + Math.floor(sy / 400)
    + Math.floor((153 * sm + 2) / 5) + day - 1 - 719_468;
  const ms = (((days * 24 + hour) * 60 + minute) * 60 + second) * 1000 + millis;
  return ms > 0 && ms <= MAX_SAFE_JS_INTEGER ? ms : undefined;
}

function readLabel(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : Array.from(trimmed).slice(0, MAX_LABEL_CHARS).join("");
}

function parseBucketValue(raw: unknown): QuotaBucket | undefined {
  if (!isPlainObject(raw)) return undefined;
  const remaining = raw.remaining_fraction;
  if (typeof remaining !== "number" || !Number.isFinite(remaining)) return undefined;
  const rawWindow = readLabel(raw, "window");
  const window: QuotaWindow = rawWindow === "5h" ? "five_hour" : rawWindow === "weekly" ? "weekly" : "other";
  const id = readLabel(raw, "id") ?? rawWindow;
  if (!id) return undefined;
  const resetAtMs = typeof raw.reset_time === "string" ? parseStrictUtcMs(raw.reset_time) : undefined;
  return { id, window, remainingFraction: normalizeFraction(remaining), ...(resetAtMs !== undefined ? { resetAtMs } : {}) };
}

export function parseAntigravityUsageOutput(
  stdout: string,
  source: QuotaSource,
): AbiResponse<{ groups: QuotaGroup[] }> {
  let output: unknown;
  try { output = JSON.parse(stdout.trim()); } catch {
    return errEnvelope("not_usage", "output is not a valid usage JSON response");
  }
  if (!isPlainObject(output)) return errEnvelope("not_usage", "output is not a valid usage JSON response");
  if ("num_turns" in output) {
    const turns = output.num_turns;
    if (typeof turns !== "number" || !Number.isInteger(turns) || turns < 0) {
      return errEnvelope("not_usage", "output is not a valid usage JSON response");
    }
    if (turns > 0) return errEnvelope("model_turn", "output came from a model turn rather than a usage command");
  } else if (source !== "agy_usage_json") {
    return errEnvelope("not_usage", "output is not a valid usage JSON response");
  }
  const command = output.command;
  if (output.status !== "SUCCESS" || !isPlainObject(command) || command.name !== "usage") {
    return errEnvelope("not_usage", "output is not a valid usage JSON response");
  }
  const data = command.data;
  if (!isPlainObject(data) || !Array.isArray(data.groups)) {
    return errEnvelope("not_usage", "output is not a valid usage JSON response");
  }
  const groups: QuotaGroup[] = [];
  for (const rawGroup of data.groups) {
    if (!isPlainObject(rawGroup) || !Array.isArray(rawGroup.buckets)) continue;
    const seen = new Set<string>();
    const buckets: QuotaBucket[] = [];
    for (const rawBucket of rawGroup.buckets) {
      const bucket = parseBucketValue(rawBucket);
      if (bucket && !seen.has(bucket.id)) {
        seen.add(bucket.id);
        buckets.push(bucket);
      }
    }
    if (buckets.length === 0) continue;
    const name = readLabel(rawGroup, "name") ?? "Other";
    const family = [name, ...buckets.map(b => b.id)].map(classifyModelFamily).find(f => f !== "other") ?? "other";
    groups.push({ family, name, buckets });
  }
  return groups.length === 0
    ? errEnvelope("no_buckets", "usage response contained no readable quota buckets")
    : okEnvelope({ groups });
}

export function classifyAntigravityUsageFailure(stdout: string, stderr: string): QuotaStatus {
  const text = `${stderr}\n${stdout}`.toLowerCase().replaceAll("proxy authentication", "");
  if (NOT_ELIGIBLE_MARKERS.some(m => text.includes(m))) return "not_eligible";
  if (NEEDS_LOGIN_MARKERS.some(m => text.includes(m))) return "needs_login";
  return "error";
}

// ---------------------------------------------------------------------------
// Circuit Breaker (exact parity with native/ocx-core-wasm/src/circuit_breaker.rs)
// ---------------------------------------------------------------------------

/** Drop the transient probe count before a snapshot is written anywhere durable. */
export function toPersistedCircuitSnapshot(snapshot: CircuitBreakerSnapshot): PersistedCircuitBreakerSnapshot {
  const { halfOpenInFlight: _transient, ...durable } = snapshot;
  return durable;
}

/**
 * Load a stored snapshot with no probe in flight, whatever the file says. A stored count would hold
 * its half-open slot forever, because the probe that owned it can no longer settle.
 */
export function restoreCircuitSnapshot(stored: unknown): AbiResponse<CircuitBreakerSnapshot> {
  const decoded = decodeCircuitSnapshot(isPlainObject(stored) ? { ...stored, halfOpenInFlight: 0 } : stored ?? null);
  if (!decoded.ok) return errEnvelope(decoded.error.code, decoded.error.message);
  const invalid = validateCircuitSnapshot(decoded.value);
  return invalid ? errEnvelope(invalid.code, invalid.message) : okEnvelope(decoded.value);
}

const nextGeneration = (current: number): number => (current >= MAX_SAFE_JS_INTEGER ? 1 : current + 1);
const boundedAddMs = (nowMs: number, deltaMs: number): number => Math.min(MAX_SAFE_JS_INTEGER, nowMs + deltaMs);

function openCircuitSnapshot(next: CircuitBreakerSnapshot, cfg: CircuitBreakerConfig, nowMs: number): void {
  next.state = "open";
  next.generation = nextGeneration(next.generation);
  next.halfOpenSuccesses = 0;
  next.halfOpenInFlight = 0;
  next.openedAtMs = nowMs;
  next.openUntilMs = boundedAddMs(nowMs, cfg.openTimeoutMs);
  next.lastTransitionAtMs = nowMs;
}

function validateCircuitInputs(
  rawSnapshot: unknown,
  rawConfig: unknown,
  nowMs: unknown,
): DecodeResult<{ snap: CircuitBreakerSnapshot; cfg: CircuitBreakerConfig; nowMs: number }> {
  const cfgDec = decodeCircuitConfig(rawConfig);
  if (!cfgDec.ok) return cfgDec;
  const snapDec = decodeCircuitSnapshot(rawSnapshot);
  if (!snapDec.ok) return snapDec;
  if (!isNonNegInt(nowMs)) return invalidJson("nowMs must be a non-negative integer");
  const cfgErr = validateCircuitConfig(cfgDec.value);
  if (cfgErr) return { ok: false, error: cfgErr };
  const snapErr = validateCircuitSnapshot(snapDec.value);
  if (snapErr) return { ok: false, error: snapErr };
  if (!isSafeU64(nowMs)) {
    return decErr("unsafe_integer", "timestamp or generation exceeds JavaScript MAX_SAFE_INTEGER");
  }
  return decOk({ snap: snapDec.value, cfg: cfgDec.value, nowMs });
}

export function peekCircuitAvailability(
  rawSnapshot: Partial<CircuitBreakerSnapshot> | undefined,
  rawConfig: Partial<CircuitBreakerConfig> | undefined,
  nowMs: number,
): AbiResponse<CircuitAvailability> {
  const v = validateCircuitInputs(rawSnapshot, rawConfig, nowMs);
  if (!v.ok) return errEnvelope(v.error.code, v.error.message);
  const { snap, cfg } = v.value;
  if (snap.state === "closed") return okEnvelope({ available: true, effectiveState: "closed" });
  if (snap.state === "open") {
    return snap.openUntilMs === undefined || v.value.nowMs >= snap.openUntilMs
      ? okEnvelope({ available: true, effectiveState: "half_open" })
      : okEnvelope({ available: false, effectiveState: "open", retryAtMs: snap.openUntilMs });
  }
  return okEnvelope({ available: snap.halfOpenInFlight < cfg.halfOpenMaxProbes, effectiveState: "half_open" });
}

export function admitCircuitRequest(
  rawSnapshot: Partial<CircuitBreakerSnapshot> | undefined,
  rawConfig: Partial<CircuitBreakerConfig> | undefined,
  nowMs: number,
): AbiResponse<CircuitAdmissionDecision> {
  const v = validateCircuitInputs(rawSnapshot, rawConfig, nowMs);
  if (!v.ok) return errEnvelope(v.error.code, v.error.message);
  const { snap, cfg } = v.value;
  const next: CircuitBreakerSnapshot = { ...snap };
  if (snap.state === "closed") {
    return okEnvelope({ allowed: true, probe: false, reason: "closed", generation: next.generation, snapshot: next });
  }
  if (snap.state === "open") {
    if (snap.openUntilMs === undefined || v.value.nowMs >= snap.openUntilMs) {
      next.state = "half_open";
      next.generation = nextGeneration(next.generation);
      next.halfOpenSuccesses = 0;
      next.halfOpenInFlight = 1;
      next.lastTransitionAtMs = v.value.nowMs;
      return okEnvelope({ allowed: true, probe: true, reason: "half_open_probe", generation: next.generation, snapshot: next });
    }
    return okEnvelope({
      allowed: false, probe: false, reason: "open_cooldown",
      generation: next.generation, retryAtMs: snap.openUntilMs, snapshot: next,
    });
  }
  if (next.halfOpenInFlight < cfg.halfOpenMaxProbes) {
    next.halfOpenInFlight += 1;
    return okEnvelope({ allowed: true, probe: true, reason: "half_open_probe", generation: next.generation, snapshot: next });
  }
  return okEnvelope({ allowed: false, probe: false, reason: "half_open_probe_limit", generation: next.generation, snapshot: next });
}

export function recordCircuitOutcome(
  rawSnapshot: Partial<CircuitBreakerSnapshot> | undefined,
  rawConfig: Partial<CircuitBreakerConfig> | undefined,
  outcome: CircuitOutcome,
  nowMs: number,
  generation?: number,
): AbiResponse<CircuitTransitionResult> {
  if (typeof outcome !== "string" || !CIRCUIT_OUTCOMES.has(outcome)) {
    return errEnvelope("invalid_json", "invalid circuit outcome");
  }
  const v = validateCircuitInputs(rawSnapshot, rawConfig, nowMs);
  if (!v.ok) return errEnvelope(v.error.code, v.error.message);
  const { snap, cfg } = v.value;
  if (generation !== undefined && generation !== null) {
    if (!isNonNegInt(generation)) return errEnvelope("invalid_json", "generation must be a non-negative integer");
    if (!isSafeU64(generation) || generation === 0) {
      return errEnvelope("unsafe_integer", "timestamp or generation exceeds JavaScript MAX_SAFE_INTEGER");
    }
    if (generation !== snap.generation) {
      return okEnvelope({
        transitioned: false, stale: true, previousState: snap.state, currentState: snap.state, snapshot: { ...snap },
      });
    }
  }
  const previousState = snap.state;
  if (previousState === "half_open" && snap.halfOpenInFlight === 0) {
    return okEnvelope({
      transitioned: false, stale: true, previousState, currentState: previousState, snapshot: { ...snap },
    });
  }
  const next: CircuitBreakerSnapshot = { ...snap };
  if (previousState === "closed") {
    if (outcome === "success") next.consecutiveFailures = 0;
    else if (outcome === "failure") {
      next.consecutiveFailures = Math.min(0xffff_ffff, next.consecutiveFailures + 1);
      if (next.consecutiveFailures >= cfg.failureThreshold) openCircuitSnapshot(next, cfg, v.value.nowMs);
    }
  } else if (previousState === "half_open") {
    next.halfOpenInFlight = Math.max(0, next.halfOpenInFlight - 1);
    if (outcome === "success") {
      next.halfOpenSuccesses = Math.min(0xffff_ffff, next.halfOpenSuccesses + 1);
      if (next.halfOpenSuccesses >= cfg.successThreshold) {
        next.state = "closed";
        next.generation = nextGeneration(next.generation);
        next.consecutiveFailures = 0;
        next.halfOpenSuccesses = 0;
        next.halfOpenInFlight = 0;
        delete next.openedAtMs;
        delete next.openUntilMs;
        next.lastTransitionAtMs = v.value.nowMs;
      }
    } else if (outcome === "failure") {
      openCircuitSnapshot(next, cfg, v.value.nowMs);
    }
  }
  return okEnvelope({
    transitioned: next.state !== previousState, stale: false, previousState, currentState: next.state, snapshot: next,
  });
}

// ---------------------------------------------------------------------------
// Account pool selector (exact parity with native/ocx-core-wasm/src/pool.rs)
// ---------------------------------------------------------------------------

/** Why the account cannot serve until a person acts, while that answer is recent enough to trust. */
function signInRefusal(account: PoolAccount, nowMs: number): "needs_login" | "not_eligible" | undefined {
  const quota = account.quota;
  if (!quota || (quota.status !== "needs_login" && quota.status !== "not_eligible")) return undefined;
  return nowMs - quota.checkedAtMs < SIGN_IN_VERDICT_TTL_MS ? quota.status : undefined;
}

/**
 * The target's buckets that still say something. When several groups share the family, a later one adds only
 * the windows that no earlier one has, because the live parser merges them that way. A window past its reset
 * has refilled since the reading, and an old reading without a reset time proves nothing.
 */
function currentBuckets(account: PoolAccount, target: QuotaTarget, nowMs: number): QuotaBucket[] {
  const quota = account.quota;
  if (!quota || quota.status === "needs_login" || quota.status === "not_eligible") return [];
  const out: QuotaBucket[] = [];
  const seen = new Set<QuotaWindow>();
  for (const group of quota.groups) {
    if (group.family !== target.family) continue;
    const earlier = new Set(seen);
    for (const bucket of group.buckets) {
      if (bucket.window !== "other" && earlier.has(bucket.window)) continue;
      seen.add(bucket.window);
      if (target.window !== undefined && bucket.window !== target.window) continue;
      if (bucket.resetAtMs === undefined ? !quota.stale : bucket.resetAtMs > nowMs) out.push(bucket);
    }
  }
  return out;
}

function accountExhaustedUntil(
  account: PoolAccount,
  target: QuotaTarget,
  nowMs: number,
): { exhausted: false } | { exhausted: true; resetAtMs?: number } {
  const buckets = currentBuckets(account, target, nowMs).filter(b => normalizeFraction(b.remainingFraction) <= 0);
  if (buckets.length === 0) return { exhausted: false };
  let resetAtMs = buckets[0]!.resetAtMs;
  for (let i = 1; i < buckets.length; i++) {
    const nextReset = buckets[i]!.resetAtMs;
    if (resetAtMs === undefined || nextReset === undefined) { resetAtMs = undefined; break; }
    resetAtMs = Math.max(resetAtMs, nextReset);
  }
  return { exhausted: true, ...(resetAtMs !== undefined ? { resetAtMs } : {}) };
}

function accountRemaining(account: PoolAccount, target: QuotaTarget, nowMs: number): number | undefined {
  const fractions = currentBuckets(account, target, nowMs).map(b => normalizeFraction(b.remainingFraction));
  return fractions.length === 0 ? undefined : fractions.reduce((min, value) => Math.min(min, value));
}

function selectNormalizedPoolAccount(
  request: ReturnType<typeof decodePoolRequest> extends DecodeResult<infer T> ? T : never,
): AbiResponse<PoolSelectionDecision> {
  if (!isSafeU64(request.nowMs)) return errEnvelope("unsafe_integer", "timestamp exceeds JavaScript MAX_SAFE_INTEGER");
  const circuitConfig = request.circuitConfig ?? createDefaultCircuitConfig();
  if (validateCircuitConfig(circuitConfig)) {
    return errEnvelope("invalid_circuit_config", "circuitConfig or account circuit snapshot is invalid");
  }
  // Stored order decides rotation and ties, as in providers/account-pool/selector.ts.
  const candidates = request.accounts;
  if (candidates.some(a => a.id.length === 0)) return errEnvelope("empty_account_id", "an account id is empty");
  if (new Set(candidates.map(a => a.id)).size !== candidates.length) {
    return errEnvelope("duplicate_account_id", "two accounts have the same id");
  }
  for (const account of candidates) {
    if (account.cooldownUntilMs !== undefined && !isSafeU64(account.cooldownUntilMs)) {
      return errEnvelope("unsafe_integer", "timestamp exceeds JavaScript MAX_SAFE_INTEGER");
    }
    if (account.quota) {
      if (!isSafeU64(account.quota.checkedAtMs)) {
        return errEnvelope("unsafe_integer", "timestamp exceeds JavaScript MAX_SAFE_INTEGER");
      }
      for (const group of account.quota.groups) {
        for (const bucket of group.buckets) {
          if (bucket.resetAtMs !== undefined && !isSafeU64(bucket.resetAtMs)) {
            return errEnvelope("unsafe_integer", "timestamp exceeds JavaScript MAX_SAFE_INTEGER");
          }
        }
      }
    }
    if (account.circuit && validateCircuitSnapshot(account.circuit)) {
      return errEnvelope("invalid_circuit_config", "circuitConfig or account circuit snapshot is invalid");
    }
  }
  let filtered = candidates;
  if (request.strategy === "pinned") {
    if (request.pinnedAccountId === undefined) {
      return errEnvelope("missing_pinned_account_id", "the pinned strategy needs pinnedAccountId");
    }
    filtered = candidates.filter(a => a.id === request.pinnedAccountId);
    if (filtered.length === 0) return errEnvelope("unknown_pinned_account_id", "pinnedAccountId is not in accounts");
  }
  const usable: PoolAccount[] = [];
  const skipped: SkippedAccount[] = [];
  // With nothing to switch to, readings do not decide: the provider answers for that account itself.
  const only = filtered.length === 1;
  for (const account of filtered) {
    const cooldown = account.cooldownUntilMs !== undefined && account.cooldownUntilMs > request.nowMs
      ? account.cooldownUntilMs : undefined;
    let circuitState: "not_blocked" | "open_until" | "unknown_eta" = "not_blocked";
    let circuitUntil: number | undefined;
    if (account.circuit) {
      const avail = peekCircuitAvailability(account.circuit, circuitConfig, request.nowMs);
      if (!avail.ok || !avail.data) {
        return errEnvelope("invalid_circuit_config", "circuitConfig or account circuit snapshot is invalid");
      }
      if (!avail.data.available) {
        if (avail.data.effectiveState === "open" && avail.data.retryAtMs !== undefined) {
          circuitState = "open_until";
          circuitUntil = avail.data.retryAtMs;
        } else {
          circuitState = "unknown_eta";
        }
      }
    }
    const exhausted = accountExhaustedUntil(account, request.target, request.nowMs);
    const refusal = signInRefusal(account, request.nowMs);
    let reason: SkipReason | undefined;
    if (request.attemptedAccountIds.includes(account.id)) reason = "attempted";
    else if (refusal !== undefined && !only) reason = refusal;
    else if (circuitState !== "not_blocked") reason = "circuit_open";
    else if (cooldown !== undefined && !only) reason = "cooldown";
    else if (exhausted.exhausted && !only) reason = "quota_exhausted";
    if (!reason) { usable.push(account); continue; }
    let retryAtMs: number | undefined;
    if (only && reason === "circuit_open") {
      // Only the circuit blocks an only account that was not tried yet, so its other readings do not delay it.
      retryAtMs = circuitUntil;
    } else if (
      refusal === undefined
      && circuitState !== "unknown_eta"
      && !(exhausted.exhausted && exhausted.resetAtMs === undefined)
    ) {
      const bounds: number[] = [];
      if (cooldown !== undefined) bounds.push(cooldown);
      if (circuitState === "open_until" && circuitUntil !== undefined) bounds.push(circuitUntil);
      if (exhausted.exhausted && exhausted.resetAtMs !== undefined) bounds.push(exhausted.resetAtMs);
      if (bounds.length > 0) retryAtMs = Math.max(...bounds);
    }
    skipped.push({ accountId: account.id, reason, ...(retryAtMs !== undefined ? { retryAtMs } : {}) });
  }
  const limitReached = filtered.length > 1 && new Set(request.attemptedAccountIds).size > request.maxFailovers;
  const chosen = limitReached ? undefined : chooseCandidate(request, usable);
  if (chosen) return okEnvelope({ accountId: chosen.account.id, reason: chosen.reason, skipped });
  const retries = skipped.map(s => s.retryAtMs).filter((ms): ms is number => ms !== undefined);
  const earliestRetry = retries.length > 0 ? Math.min(...retries) : undefined;
  return okEnvelope({
    accountId: null,
    reason: limitReached ? "failover_limit" : "no_usable_account",
    skipped,
    ...(earliestRetry !== undefined ? { retryAtMs: earliestRetry } : {}),
  });
}

function chooseLeastUsed(request: PoolSelectionRequest, usable: PoolAccount[]): { account: PoolAccount; reason: SelectionReason } | undefined {
  if (usable.length === 0) return undefined;
  let best = usable[0]!;
  let bestRem = accountRemaining(best, request.target, request.nowMs);
  for (let i = 1; i < usable.length; i++) {
    const candidate = usable[i]!;
    const rem = accountRemaining(candidate, request.target, request.nowMs);
    if (rem !== undefined && (bestRem === undefined || rem > bestRem)) { best = candidate; bestRem = rem; }
  }
  return { account: best, reason: "least_used" };
}

function chooseCandidate(
  request: PoolSelectionRequest & { strategy: SelectionStrategy },
  usable: PoolAccount[],
): { account: PoolAccount; reason: SelectionReason } | undefined {
  if (usable.length === 0) return undefined;
  const at = (id: string | undefined): number => request.accounts.findIndex(a => a.id === id);
  /** The first usable account at or after `from` in stored order, wrapping once. */
  const nextFrom = (from: number): PoolAccount => usable.find(a => at(a.id) >= from) ?? usable[0]!;
  if (request.strategy === "sticky_cache") {
    const account = nextFrom(at(request.stickyAccountId));
    return { account, reason: account.id === request.stickyAccountId ? "sticky" : "next_in_order" };
  }
  if (request.strategy === "pinned") return { account: usable[0]!, reason: "pinned" };
  // A conversation stays where its session is, except under sticky, where the current account decides.
  const conversation = usable.find(a => a.id === request.conversationAccountId);
  if (conversation) return { account: conversation, reason: "conversation" };
  if (request.strategy === "round_robin") return { account: nextFrom(at(request.lastAccountId) + 1), reason: "round_robin" };
  return chooseLeastUsed(request, usable);
}

export function selectPoolAccount(request: PoolSelectionRequest): AbiResponse<PoolSelectionDecision> {
  const dec = decodePoolRequest(request);
  return dec.ok ? selectNormalizedPoolAccount(dec.value) : errEnvelope(dec.error.code, dec.error.message);
}

export function failOverPoolAfter429(
  request: PoolSelectionRequest,
  failedAccountId: string,
  cooldownUntilMs: number,
): AbiResponse<FailOverAfter429Result> {
  const dec = decodePoolRequest(request);
  if (!dec.ok) return errEnvelope(dec.error.code, dec.error.message);
  if (typeof failedAccountId !== "string" || !isNonNegInt(cooldownUntilMs)) {
    return errEnvelope("invalid_json", "fail_over_after_429 requires string failedAccountId and integer cooldownUntilMs");
  }
  if (!isSafeU64(cooldownUntilMs)) {
    return errEnvelope("unsafe_integer", "timestamp exceeds JavaScript MAX_SAFE_INTEGER");
  }
  const normalized = dec.value;
  const target = normalized.accounts.find(a => a.id === failedAccountId);
  if (!target) return errEnvelope("unknown_failed_account_id", "the failed account is not in accounts");
  target.cooldownUntilMs = target.cooldownUntilMs === undefined
    ? cooldownUntilMs
    : Math.max(target.cooldownUntilMs, cooldownUntilMs);
  if (!normalized.attemptedAccountIds.includes(failedAccountId)) {
    normalized.attemptedAccountIds.push(failedAccountId);
  }
  const decision = selectNormalizedPoolAccount(normalized);
  if (!decision.ok || !decision.data) {
    return errEnvelope(decision.error?.code ?? "pool_request_error", decision.error?.message ?? "selection failed");
  }
  return okEnvelope({ decision: decision.data, request: normalized });
}

// ---------------------------------------------------------------------------
// Protocol helpers (exact parity with native/ocx-protocol & ocx-core-wasm/src/protocol.rs)
// ---------------------------------------------------------------------------

const REPLAY_REFUSAL_CODES = new Set(["upstream_response_refused", "upstream_reset_replay_refused"]);
const PRE_OUTPUT_CONTROL_EVENTS = new Set([
  "response.created", "response.in_progress", "response.queued", "response.heartbeat",
]);
const CODEX_METADATA_CONTROL_EVENTS = new Set(["codex.rate_limits", "codex.response.metadata"]);
const NON_REPLAYABLE_FAILED_CODES = new Set(["required_tool_not_called"]);
const NON_REPLAYABLE_UPSTREAM_CODES = new Set([
  "upstream_no_response", "upstream_closed_before_response",
  "upstream_reset_replay_refused", "upstream_response_refused",
]);
const RETRYABLE_ZERO_OUTPUT_INCOMPLETE_REASONS = new Set([
  "adapter_eof", "missing_terminal_event", "upstream_stall_timeout", "max_output_tokens",
]);
const OUTPUT_OR_TOOL_PREFIXES = [
  "response.output_", "response.content_part.", "response.function_call", "response.custom_tool_call",
  "response.mcp_call", "response.web_search_call", "response.file_search_call",
  "response.code_interpreter_call", "response.image_generation_call", "response.computer_call",
  "response.reasoning", "response.refusal", "response.audio",
];
const MAX_REPLAY_ENVELOPE_DEPTH = 12;

const PRE_OUTPUT_EVENT_FIELDS = new Set([
  "type", "response", "sequence_number", "replayUnsafe", "error", "last_error",
  "incomplete_details", "status", "output", "item", "delta", "content", "message", "code",
]);
const PRE_OUTPUT_SNAPSHOT_FIELDS = new Set([
  "id", "object", "created_at", "completed_at", "status", "model", "output", "error", "last_error",
  "incomplete_details", "usage", "background", "instructions", "max_output_tokens", "max_tool_calls",
  "metadata", "parallel_tool_calls", "previous_response_id", "prompt", "prompt_cache_key",
  "prompt_cache_retention", "reasoning", "safety_identifier", "service_tier", "store", "temperature",
  "text", "tool_choice", "tools", "top_p", "top_logprobs", "truncation", "user", "end_turn", "replayUnsafe",
]);
const PRE_OUTPUT_STR_FIELDS = [
  "id", "object", "model", "prompt_cache_key", "prompt_cache_retention",
  "safety_identifier", "service_tier", "truncation", "user", "instructions",
];
const PRE_OUTPUT_NUM_FIELDS = ["created_at", "max_output_tokens", "max_tool_calls", "temperature", "top_p", "top_logprobs"];

const hasOnlyKeys = (obj: unknown, allowed: ReadonlySet<string>): obj is Record<string, unknown> =>
  isPlainObject(obj) && Object.keys(obj).every(k => allowed.has(k));
const optStrOrNull = (obj: Record<string, unknown>, k: string): boolean =>
  obj[k] === undefined || obj[k] === null || typeof obj[k] === "string";
const outputFieldIsEmpty = (v: unknown): boolean => v === undefined || (Array.isArray(v) && v.length === 0);
const nonblank = (s: unknown): string | undefined => {
  if (typeof s !== "string") return undefined;
  const t = s.trim();
  return t.length > 0 ? t : undefined;
};

function safeSnapshotTools(value: unknown, rem: { n: number }, depth: number): boolean {
  if (depth > 4 || !Array.isArray(value)) return false;
  for (const tool of value) {
    if (rem.n === 0 || !isPlainObject(tool)) return false;
    rem.n -= 1;
    const t = tool.type;
    if (t === "function") {
      if (
        !hasOnlyKeys(tool, new Set(["type", "name", "description", "parameters", "strict"]))
        || typeof tool.name !== "string" || !optStrOrNull(tool, "description")
        || (tool.parameters !== undefined && tool.parameters !== null && !isPlainObject(tool.parameters))
        || (tool.strict !== undefined && tool.strict !== null && typeof tool.strict !== "boolean")
      ) return false;
    } else if (t === "custom") {
      if (
        !hasOnlyKeys(tool, new Set(["type", "name", "description", "format"]))
        || typeof tool.name !== "string" || !optStrOrNull(tool, "description")
      ) return false;
      if (tool.format !== undefined && tool.format !== null) {
        if (
          !hasOnlyKeys(tool.format, new Set(["type", "syntax", "definition"]))
          || (tool.format.type !== "text" && tool.format.type !== "grammar")
          || !optStrOrNull(tool.format, "syntax") || !optStrOrNull(tool.format, "definition")
        ) return false;
      }
    } else if (t === "tool_search") {
      if (
        !hasOnlyKeys(tool, new Set(["type", "execution", "description"]))
        || tool.execution !== "client" || !optStrOrNull(tool, "description")
      ) return false;
    } else if (t === "namespace") {
      if (
        !hasOnlyKeys(tool, new Set(["type", "name", "description", "tools"]))
        || typeof tool.name !== "string" || !optStrOrNull(tool, "description")
        || !safeSnapshotTools(tool.tools, rem, depth + 1)
      ) return false;
    } else return false;
  }
  return true;
}

function preOutputSnapshotIsSafe(s: unknown): boolean {
  if (!hasOnlyKeys(s, PRE_OUTPUT_SNAPSHOT_FIELDS)) return false;
  if (!outputFieldIsEmpty(s.output)) return false;
  if (s.status !== undefined && s.status !== null && s.status !== "queued" && s.status !== "in_progress") return false;
  for (const f of ["error", "last_error", "incomplete_details", "completed_at", "previous_response_id"]) {
    if (s[f] !== undefined && s[f] !== null) return false;
  }
  for (const f of ["end_turn", "background", "store"]) {
    if (s[f] !== undefined && s[f] !== null && s[f] !== false) return false;
  }
  if (s.object !== undefined && s.object !== null && s.object !== "response") return false;
  if (PRE_OUTPUT_STR_FIELDS.some(k => !optStrOrNull(s, k))) return false;
  for (const k of PRE_OUTPUT_NUM_FIELDS) {
    if (s[k] !== undefined && s[k] !== null && (typeof s[k] !== "number" || !Number.isFinite(s[k]))) return false;
  }
  if (s.parallel_tool_calls !== undefined && s.parallel_tool_calls !== null && typeof s.parallel_tool_calls !== "boolean") return false;
  if (s.tools !== undefined && s.tools !== null && !safeSnapshotTools(s.tools, { n: 4096 }, 0)) return false;
  if (s.prompt !== undefined && s.prompt !== null) {
    if (!hasOnlyKeys(s.prompt, new Set(["id", "version", "variables"])) || typeof s.prompt.id !== "string" || !optStrOrNull(s.prompt, "version")) return false;
    if (s.prompt.variables !== undefined && s.prompt.variables !== null && (!isPlainObject(s.prompt.variables) || Object.values(s.prompt.variables).some(v => typeof v !== "string"))) return false;
  }
  if (s.tool_choice !== undefined && s.tool_choice !== null) {
    if (typeof s.tool_choice === "string") {
      if (s.tool_choice !== "none" && s.tool_choice !== "auto" && s.tool_choice !== "required") return false;
    } else {
      if (
        !hasOnlyKeys(s.tool_choice, new Set(["type", "name", "namespace", "function"]))
        || (s.tool_choice.type !== "function" && s.tool_choice.type !== "custom" && s.tool_choice.type !== "tool_search")
        || !optStrOrNull(s.tool_choice, "name") || !optStrOrNull(s.tool_choice, "namespace")
      ) return false;
      if (s.tool_choice.function !== undefined && s.tool_choice.function !== null && (!hasOnlyKeys(s.tool_choice.function, new Set(["name"])) || typeof s.tool_choice.function.name !== "string")) return false;
    }
  }
  if (s.metadata !== undefined && s.metadata !== null && (!isPlainObject(s.metadata) || Object.values(s.metadata).some(v => typeof v !== "string"))) return false;
  if (s.usage !== undefined && s.usage !== null) {
    if (!hasOnlyKeys(s.usage, new Set(["input_tokens", "output_tokens", "total_tokens", "input_tokens_details", "output_tokens_details"]))) return false;
    for (const k of ["input_tokens", "output_tokens", "total_tokens"]) {
      const v = s.usage[k];
      if (v !== undefined && v !== null && (typeof v !== "number" || !Number.isFinite(v) || v < 0)) return false;
    }
    for (const [k, sub] of [["input_tokens_details", "cached_tokens"], ["output_tokens_details", "reasoning_tokens"]] as const) {
      const d = s.usage[k];
      if (d !== undefined && d !== null && (!isPlainObject(d) || Object.entries(d).some(([fk, fv]) => fk !== sub || typeof fv !== "number" || !Number.isFinite(fv) || fv < 0))) return false;
    }
  }
  if (s.reasoning !== undefined && s.reasoning !== null) {
    const efforts = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
    const summaries = new Set(["auto", "concise", "detailed"]);
    if (!isPlainObject(s.reasoning)) return false;
    for (const [k, v] of Object.entries(s.reasoning)) {
      if (k !== "effort" && k !== "summary" && k !== "generate_summary") return false;
      if (v !== null && (typeof v !== "string" || (k === "effort" ? !efforts.has(v) : !summaries.has(v)))) return false;
    }
  }
  if (s.text !== undefined && s.text !== null) {
    if (!hasOnlyKeys(s.text, new Set(["format", "verbosity"])) || !optStrOrNull(s.text, "verbosity")) return false;
    if (s.text.format !== undefined && s.text.format !== null) {
      const f = s.text.format;
      if (
        !hasOnlyKeys(f, new Set(["type", "name", "description", "schema", "strict"]))
        || (f.type !== "text" && f.type !== "json_object" && f.type !== "json_schema")
        || !optStrOrNull(f, "name") || !optStrOrNull(f, "description")
        || (f.schema !== undefined && f.schema !== null && !isPlainObject(f.schema))
        || (f.strict !== undefined && f.strict !== null && typeof f.strict !== "boolean")
      ) return false;
    }
  }
  return true;
}

function preOutputControlIsSafe(payload: Record<string, unknown>): boolean {
  if (!hasOnlyKeys(payload, PRE_OUTPUT_EVENT_FIELDS)) return false;
  if (payload.sequence_number !== undefined && !isSafeU64(payload.sequence_number)) return false;
  for (const f of ["error", "last_error", "incomplete_details", "item", "delta", "content", "message", "code"]) {
    if (payload[f] !== undefined && payload[f] !== null) return false;
  }
  if (payload.status !== undefined && payload.status !== null && payload.status !== "queued" && payload.status !== "in_progress") return false;
  if (!outputFieldIsEmpty(payload.output)) return false;
  return payload.response === undefined || payload.response === null || preOutputSnapshotIsSafe(payload.response);
}

function visitReplayCarrier(value: unknown, depth: number, inDetails: boolean, includeExplicitVeto: boolean): boolean {
  if (depth > MAX_REPLAY_ENVELOPE_DEPTH) return false;
  if (inDetails && Array.isArray(value)) {
    return value.some(item => visitReplayCarrier(item, depth + 1, true, includeExplicitVeto));
  }
  if (!isPlainObject(value)) return false;
  if (includeExplicitVeto && value.retryable === false) return true;
  if (typeof value.code === "string" && REPLAY_REFUSAL_CODES.has(value.code)) return true;
  if ("cause" in value && visitReplayCarrier(value.cause, depth + 1, false, includeExplicitVeto)) return true;
  if ("details" in value && visitReplayCarrier(value.details, depth + 1, true, includeExplicitVeto)) return true;
  return false;
}

function isBodyReplayVetoObject(root: Record<string, unknown>, includeExplicitVeto: boolean): boolean {
  const response = isPlainObject(root.response) ? root.response : undefined;
  const errObj = isPlainObject(root.error) ? root.error : undefined;
  const roots: Array<[unknown, number]> = [
    [root, 0],
    [root.error, 1],
    [root.last_error, 1],
    ...(includeExplicitVeto ? [[errObj?.last_error, 1] as [unknown, number]] : []),
    [root.incomplete_details, 1],
    [response, 1],
    [response?.error, 2],
    [response?.last_error, 2],
    [response?.incomplete_details, 2],
  ];
  return roots.some(([carrier, depth]) => visitReplayCarrier(carrier, depth, false, includeExplicitVeto));
}

export function inspectBodyReplayVetoFallback(payload: string): boolean {
  let parsed: unknown;
  try { parsed = JSON.parse(payload); } catch { return false; }
  return isPlainObject(parsed) && isBodyReplayVetoObject(parsed, true);
}

function isCyberPolicyMessage(text: string): boolean {
  const lower = text.toLowerCase();
  if (
    /"code"\s*:\s*"cyber_policy"/.test(lower)
    || /\bcode\s*[:=]\s*["']?cyber_policy\b/.test(lower)
    || lower.includes("high-risk cybersecurity")
    || lower.includes("high-risk cyber activity")
    || lower.includes("high-risk cyber ")
    || lower.includes("possible cybersecurity risk")
  ) return true;
  return lower.includes("flagged") && (lower.includes("cybersecurity") || lower.includes("cyber activity"));
}

function hasCyberPolicyTerminalError(payload: Record<string, unknown>): boolean {
  const resp = isPlainObject(payload.response) ? payload.response : undefined;
  for (const cand of [payload.error, payload.last_error, resp?.error, resp?.incomplete_details, payload, resp]) {
    if (!isPlainObject(cand)) continue;
    if (nonblank(cand.code) === "cyber_policy") return true;
    const msg = nonblank(cand.message);
    if (msg && isCyberPolicyMessage(msg)) return true;
  }
  return false;
}

function completionHasEmbeddedError(payload: Record<string, unknown>): boolean {
  if (isBodyReplayVetoObject(payload, false)) return true;
  const resp = isPlainObject(payload.response) ? payload.response : undefined;
  for (const cand of [payload.error, payload.last_error, resp?.error, resp?.last_error]) {
    if (typeof cand === "string" && nonblank(cand)) return true;
    if (isPlainObject(cand) && (nonblank(cand.type) || nonblank(cand.code) || nonblank(cand.message))) return true;
  }
  return false;
}

function hasNonReplayableUpstreamCode(payload: Record<string, unknown>): boolean {
  if (typeof payload.code === "string" && NON_REPLAYABLE_UPSTREAM_CODES.has(payload.code)) return true;
  const resp = isPlainObject(payload.response) ? payload.response : undefined;
  for (const c of [resp?.error, payload.error, resp?.last_error, payload.last_error]) {
    if (isPlainObject(c) && typeof c.code === "string" && NON_REPLAYABLE_UPSTREAM_CODES.has(c.code)) return true;
  }
  return false;
}

function failedCodeIsNonReplayable(payload: Record<string, unknown>): boolean {
  const resp = isPlainObject(payload.response) ? payload.response : undefined;
  for (const c of [resp?.error, payload.error, resp?.last_error, payload.last_error]) {
    if (isPlainObject(c) && typeof c.code === "string" && NON_REPLAYABLE_FAILED_CODES.has(c.code)) return true;
  }
  return false;
}

function incompleteCarriersVetoReplay(payload: Record<string, unknown>): boolean {
  const resp = isPlainObject(payload.response) ? payload.response : undefined;
  if (payload.end_turn === false || resp?.end_turn === false) return true;
  for (const details of [payload.incomplete_details, resp?.incomplete_details]) {
    if (!isPlainObject(details) || !("reason" in details)) continue;
    if (typeof details.reason !== "string" || !RETRYABLE_ZERO_OUTPUT_INCOMPLETE_REASONS.has(details.reason)) return true;
  }
  return false;
}

function classifyEventPayload(eventType: string, payload: Record<string, unknown>): ProtocolCommitDecision {
  if (PRE_OUTPUT_CONTROL_EVENTS.has(eventType)) {
    return preOutputControlIsSafe(payload)
      ? { kind: "hold" }
      : { kind: "committed", reason: { code: "opaque_or_unknown" } };
  }
  if (CODEX_METADATA_CONTROL_EVENTS.has(eventType)) return { kind: "hold" };
  if (eventType === "keepalive" && Object.keys(payload).length === 1 && "type" in payload) return { kind: "hold" };
  if (eventType === "response.output_text.delta") {
    return payload.delta === undefined || payload.delta === ""
      ? { kind: "hold" }
      : { kind: "committed", reason: { code: "output_event", eventType } };
  }
  const resp = isPlainObject(payload.response) ? payload.response : undefined;
  const rootEmpty = outputFieldIsEmpty(payload.output);
  const nestedEmpty = resp ? outputFieldIsEmpty(resp.output) : true;
  if (eventType === "response.completed") {
    if (!rootEmpty || !nestedEmpty) return { kind: "committed", reason: { code: "output_event", eventType } };
    return { kind: "accepted_terminal", terminal: completionHasEmbeddedError(payload) ? "failed" : "completed" };
  }
  if (eventType === "response.incomplete") {
    if (!rootEmpty || !nestedEmpty) return { kind: "committed", reason: { code: "output_event", eventType } };
    if (hasCyberPolicyTerminalError(payload)) return { kind: "accepted_terminal", terminal: "failed" };
    return incompleteCarriersVetoReplay(payload) || hasNonReplayableUpstreamCode(payload) || isBodyReplayVetoObject(payload, true)
      ? { kind: "accepted_terminal", terminal: "incomplete" }
      : { kind: "hold" };
  }
  if (eventType === "response.failed") {
    if (!rootEmpty || !nestedEmpty) return { kind: "committed", reason: { code: "output_event", eventType } };
    return failedCodeIsNonReplayable(payload) || hasNonReplayableUpstreamCode(payload) || isBodyReplayVetoObject(payload, true)
      ? { kind: "accepted_terminal", terminal: "failed" }
      : { kind: "hold" };
  }
  if (OUTPUT_OR_TOOL_PREFIXES.some(prefix => eventType.startsWith(prefix))) {
    return { kind: "committed", reason: { code: "output_event", eventType } };
  }
  return { kind: "committed", reason: { code: "opaque_or_unknown" } };
}

export function decodeSseChunksFallback(request: ProtocolDecodeSseRequest): AbiResponse<ProtocolDecodeSseResponse> {
  if (!isPlainObject(request)) return errEnvelope("invalid_json", "request must be an object");
  const keyErr = checkAllowedKeys(request, new Set(["chunks", "includeComments", "maxEventBytes"]));
  if (keyErr) return errEnvelope(keyErr.code, keyErr.message);
  if (!Array.isArray(request.chunks) || !request.chunks.every(c => typeof c === "string")) {
    return errEnvelope("invalid_json", "chunks must be an array of strings");
  }
  if (request.includeComments !== undefined && typeof request.includeComments !== "boolean") {
    return errEnvelope("invalid_json", "includeComments must be a boolean");
  }
  const maxEventBytes = request.maxEventBytes === undefined || request.maxEventBytes === null
    ? DEFAULT_MAX_SSE_EVENT_BYTES
    : request.maxEventBytes;
  if (!isNonNegInt(maxEventBytes)) return errEnvelope("invalid_json", "maxEventBytes must be a non-negative integer");

  const includeComments = request.includeComments ?? false;
  const records: ProtocolSseRecord[] = [];
  let line = "";
  let skipLf = false;
  let strippedBom = false;
  let eventName: string | undefined;
  let dataLines: string[] = [];
  let eventBytes = 0;

  const flushEvent = () => {
    if (dataLines.length > 0) {
      records.push({ kind: "event", ...(eventName !== undefined ? { event: eventName } : {}), data: dataLines.join("\n") });
    }
    eventName = undefined;
    dataLines = [];
    eventBytes = 0;
  };

  const processLine = (rawLine: string): AbiError | undefined => {
    let current = rawLine;
    if (!strippedBom) {
      strippedBom = true;
      if (current.startsWith("\uFEFF")) current = current.slice(1);
    }
    if (current.length === 0) { flushEvent(); return undefined; }
    if (current.startsWith(":")) {
      if (includeComments) {
        const rest = current.slice(1);
        records.push({ kind: "comment", comment: rest.startsWith(" ") ? rest.slice(1) : rest });
      }
      return undefined;
    }
    const colon = current.indexOf(":");
    const field = colon >= 0 ? current.slice(0, colon) : current;
    const rawValue = colon >= 0 ? current.slice(colon + 1) : "";
    const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
    if (field === "event") eventName = value.length > 0 ? value : undefined;
    else if (field === "data") {
      eventBytes += utf8Encoder.encode(value).length + (dataLines.length > 0 ? 1 : 0);
      if (eventBytes > maxEventBytes) {
        return { code: "sse_decode_error", message: `SSE event exceeded max_event_bytes (${eventBytes} > ${maxEventBytes})` };
      }
      dataLines.push(value);
    }
    return undefined;
  };

  for (const chunk of request.chunks) {
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i]!;
      if (skipLf && ch === "\n") { skipLf = false; continue; }
      skipLf = false;
      if (ch === "\r" || ch === "\n") {
        const err = processLine(line);
        if (err) return errEnvelope(err.code, err.message);
        line = "";
        if (ch === "\r") skipLf = true;
      } else line += ch;
    }
  }
  if (line.length > 0) {
    const err = processLine(line);
    if (err) return errEnvelope(err.code, err.message);
  }
  flushEvent();
  return okEnvelope({ records });
}

export function evaluateTurnSequenceFallback(request: ProtocolEvaluateTurnRequest): ProtocolEvaluateTurnResponse {
  const maxBufferedBytes = request.maxBufferedBytes ?? DEFAULT_MAX_SSE_FRAME_BYTES;
  const maxBufferedChunks = request.maxBufferedChunks ?? DEFAULT_MAX_BUFFERED_CHUNKS;
  let sealReason: ProtocolSealReason | undefined;
  let committed: ProtocolCommitReason | undefined;
  let terminalAccepted: ProtocolTerminalKind | undefined;
  let bufferedBytes = 0;
  let bufferedChunks = 0;

  const seal = (reason: ProtocolSealReason) => { sealReason ??= reason; };
  const settledDecision = (): ProtocolCommitDecision | undefined => {
    if (committed) return { kind: "committed", reason: committed };
    if (terminalAccepted) return { kind: "accepted_terminal", terminal: terminalAccepted };
    return undefined;
  };

  if (request.shouldRetryHeader && request.shouldRetryHeader.trim().toLowerCase() === "false") {
    seal("header_veto");
  }

  const decisions: ProtocolCommitDecision[] = [];
  for (const ev of request.events ?? []) {
    const existing = settledDecision();
    if (existing && sealReason !== undefined) { decisions.push(existing); continue; }
    const rawBytes = ev.rawBytes ?? utf8Encoder.encode(ev.data).length;
    if (!existing) {
      bufferedChunks += 1;
      bufferedBytes += rawBytes;
      if (bufferedBytes > maxBufferedBytes) {
        committed = { code: "buffer_limit_exceeded", maxBytes: maxBufferedBytes, actualBytes: bufferedBytes };
      } else if (bufferedChunks > maxBufferedChunks) {
        committed = { code: "chunk_limit_exceeded", maxChunks: maxBufferedChunks, actualChunks: bufferedChunks };
      }
    }
    const byteSettled = settledDecision();
    if (byteSettled) {
      seal(byteSettled.kind === "committed" ? "committed_output" : "non_replayable");
      decisions.push(byteSettled);
      continue;
    }

    let parsed: unknown;
    try { parsed = JSON.parse(ev.data); } catch { parsed = undefined; }
    if (isPlainObject(parsed) && isBodyReplayVetoObject(parsed, true)) seal("body_veto");

    let decision: ProtocolCommitDecision;
    if (!isPlainObject(parsed)) {
      committed = { code: "opaque_or_unknown" };
      decision = { kind: "committed", reason: committed };
    } else {
      const resp = isPlainObject(parsed.response) ? parsed.response : undefined;
      const replayUnsafe =
        (parsed.replayUnsafe !== undefined && parsed.replayUnsafe !== false)
        || (resp?.replayUnsafe !== undefined && resp.replayUnsafe !== false);
      if (replayUnsafe) {
        committed = { code: "replay_unsafe" };
        decision = { kind: "committed", reason: committed };
      } else if (typeof parsed.type !== "string" || (ev.event && ev.event !== parsed.type)) {
        committed = { code: "opaque_or_unknown" };
        decision = { kind: "committed", reason: committed };
      } else {
        decision = classifyEventPayload(parsed.type, parsed);
        if (decision.kind === "committed") committed = decision.reason;
        else if (decision.kind === "accepted_terminal") terminalAccepted = decision.terminal;
      }
    }
    if (decision.kind === "committed") seal("committed_output");
    else if (decision.kind === "accepted_terminal") seal("non_replayable");
    decisions.push(decision);
  }

  if (request.sealNonReplayable) seal("non_replayable");
  return {
    sealed: sealReason !== undefined,
    ...(sealReason !== undefined ? { sealReason } : {}),
    outputCommitted: committed !== undefined,
    canReplay: sealReason === undefined && committed === undefined && terminalAccepted === undefined,
    decisions,
  };
}

function decodeEvaluateTurnRequest(raw: unknown): DecodeResult<ProtocolEvaluateTurnRequest> {
  if (!isPlainObject(raw)) return invalidJson("turn request must be an object");
  const keyErr = checkAllowedKeys(
    raw,
    new Set(["shouldRetryHeader", "events", "sealNonReplayable", "maxBufferedBytes", "maxBufferedChunks"]),
  );
  if (keyErr) return { ok: false, error: keyErr };
  const shouldRetryHeader = decodeOptStr(raw, "shouldRetryHeader");
  if (!shouldRetryHeader.ok) return shouldRetryHeader;
  const maxBufferedBytes = decodeOptU64(raw, "maxBufferedBytes");
  if (!maxBufferedBytes.ok) return maxBufferedBytes;
  const maxBufferedChunks = decodeOptU64(raw, "maxBufferedChunks");
  if (!maxBufferedChunks.ok) return maxBufferedChunks;
  if (raw.sealNonReplayable !== undefined && typeof raw.sealNonReplayable !== "boolean") {
    return invalidJson("sealNonReplayable must be a boolean");
  }
  const events: ProtocolTurnEventInput[] = [];
  if (raw.events !== undefined) {
    if (!Array.isArray(raw.events)) return invalidJson("events must be an array");
    for (const ev of raw.events) {
      if (!isPlainObject(ev)) return invalidJson("event must be an object");
      const evKeyErr = checkAllowedKeys(ev, new Set(["event", "data", "rawBytes"]));
      if (evKeyErr) return { ok: false, error: evKeyErr };
      const event = decodeOptStr(ev, "event");
      if (!event.ok) return event;
      if (typeof ev.data !== "string") return invalidJson("event.data must be a string");
      const rawBytes = decodeOptU64(ev, "rawBytes");
      if (!rawBytes.ok) return rawBytes;
      events.push({
        ...(event.value !== undefined ? { event: event.value } : {}),
        data: ev.data,
        ...(rawBytes.value !== undefined ? { rawBytes: rawBytes.value } : {}),
      });
    }
  }
  return decOk({
    ...(shouldRetryHeader.value !== undefined ? { shouldRetryHeader: shouldRetryHeader.value } : {}),
    events,
    sealNonReplayable: raw.sealNonReplayable ?? false,
    ...(maxBufferedBytes.value !== undefined ? { maxBufferedBytes: maxBufferedBytes.value } : {}),
    ...(maxBufferedChunks.value !== undefined ? { maxBufferedChunks: maxBufferedChunks.value } : {}),
  });
}

// ---------------------------------------------------------------------------
// Unified JSON ABI dispatcher (strict serde-parity fallback)
// ---------------------------------------------------------------------------

function requireObj(raw: unknown, allowed: ReadonlySet<string>): DecodeResult<Record<string, unknown>> {
  if (!isPlainObject(raw)) return invalidJson("payload must be a JSON object");
  const ke = checkAllowedKeys(raw, allowed);
  return ke ? { ok: false, error: ke } : decOk(raw);
}

/** serde_json reads at most this many nested lists and objects. */
const MAX_JSON_DEPTH = 127;

/** Whether the Rust parser reads a document JSON.parse accepted: no overflowed number, half surrogate pair or deep nesting. */
function rustCanRead(value: unknown, depth = 1): boolean {
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return value.isWellFormed();
  if (value === null || typeof value !== "object") return true;
  return depth <= MAX_JSON_DEPTH
    && Object.entries(value).every(([key, field]) => key.isWellFormed() && rustCanRead(field, depth + 1));
}

export function dispatchCoreJsonFallback(rawJson: string): string {
  try {
    let parsed: unknown;
    try { parsed = JSON.parse(rawJson); } catch {
      return JSON.stringify(errEnvelope("invalid_json", "invalid JSON input"));
    }
    if (!rustCanRead(parsed)) return JSON.stringify(errEnvelope("invalid_json", "JSON input the core cannot read"));
    const env = requireObj(parsed, new Set(["op", "payload"]));
    if (!env.ok) return JSON.stringify(errEnvelope(env.error.code, env.error.message));
    const { op, payload } = env.value;
    if (typeof op !== "string" || payload === undefined) {
      return JSON.stringify(errEnvelope("invalid_json", "envelope requires string op and payload"));
    }
    const j = (res: AbiResponse<unknown>) => JSON.stringify(res);
    switch (op) {
      case "parse_quota": {
        const p = requireObj(payload, new Set(["stdout", "source"]));
        if (!p.ok) return j(errEnvelope(p.error.code, p.error.message));
        if (typeof p.value.stdout !== "string" || typeof p.value.source !== "string" || !QUOTA_SOURCES.has(p.value.source as QuotaSource)) {
          return j(errEnvelope("invalid_json", "parse_quota requires stdout and valid source"));
        }
        return j(parseAntigravityUsageOutput(p.value.stdout, p.value.source as QuotaSource));
      }
      case "classify_usage_failure": {
        const p = requireObj(payload, new Set(["stdout", "stderr"]));
        if (!p.ok) return j(errEnvelope(p.error.code, p.error.message));
        if (typeof p.value.stdout !== "string" || typeof p.value.stderr !== "string") {
          return j(errEnvelope("invalid_json", "classify_usage_failure requires stdout and stderr"));
        }
        return j(okEnvelope({ status: classifyAntigravityUsageFailure(p.value.stdout, p.value.stderr) }));
      }
      case "select_account": {
        const dec = decodePoolRequest(payload);
        return j(dec.ok ? selectNormalizedPoolAccount(dec.value) : errEnvelope(dec.error.code, dec.error.message));
      }
      case "fail_over_after_429": {
        const p = requireObj(payload, new Set(["request", "failedAccountId", "cooldownUntilMs"]));
        if (!p.ok) return j(errEnvelope(p.error.code, p.error.message));
        return j(failOverPoolAfter429(p.value.request as PoolSelectionRequest, p.value.failedAccountId as string, p.value.cooldownUntilMs as number));
      }
      case "circuit_peek":
      case "circuit_admit": {
        const p = requireObj(payload, new Set(["snapshot", "config", "nowMs"]));
        if (!p.ok) return j(errEnvelope(p.error.code, p.error.message));
        const snap = p.value.snapshot as Partial<CircuitBreakerSnapshot> | undefined;
        const cfg = p.value.config as Partial<CircuitBreakerConfig> | undefined;
        const nowMs = p.value.nowMs as number;
        return j(op === "circuit_peek" ? peekCircuitAvailability(snap, cfg, nowMs) : admitCircuitRequest(snap, cfg, nowMs));
      }
      case "circuit_record": {
        const p = requireObj(payload, new Set(["snapshot", "config", "outcome", "nowMs", "generation"]));
        if (!p.ok) return j(errEnvelope(p.error.code, p.error.message));
        const gen = decodeOptU64(p.value, "generation");
        if (!gen.ok) return j(errEnvelope(gen.error.code, gen.error.message));
        return j(recordCircuitOutcome(
          p.value.snapshot as Partial<CircuitBreakerSnapshot> | undefined,
          p.value.config as Partial<CircuitBreakerConfig> | undefined,
          p.value.outcome as CircuitOutcome,
          p.value.nowMs as number,
          gen.value,
        ));
      }
      case "protocol_decode_sse":
        return j(decodeSseChunksFallback(payload as ProtocolDecodeSseRequest));
      case "protocol_inspect_body_veto": {
        const p = requireObj(payload, new Set(["payload"]));
        if (!p.ok) return j(errEnvelope(p.error.code, p.error.message));
        if (typeof p.value.payload !== "string") return j(errEnvelope("invalid_json", "protocol_inspect_body_veto requires string payload"));
        return j(okEnvelope({ veto: inspectBodyReplayVetoFallback(p.value.payload) }));
      }
      case "protocol_evaluate_turn": {
        const dec = decodeEvaluateTurnRequest(payload);
        return j(dec.ok ? okEnvelope(evaluateTurnSequenceFallback(dec.value)) : errEnvelope(dec.error.code, dec.error.message));
      }
      default:
        return j(errEnvelope("unknown_op", "unsupported ABI operation"));
    }
  } catch {
    return JSON.stringify(errEnvelope("invalid_json", "malformed JSON request"));
  }
}

// ---------------------------------------------------------------------------
// Bounds-checked WASM sandboxes (WASI `_start` and optional linear-memory ABI)
// ---------------------------------------------------------------------------

class WasiExitSignal {
  constructor(readonly code: number) {}
}

function inMemoryBounds(memLen: number, ptr: number, len: number): boolean {
  return ptr >= 0 && len >= 0 && ptr + len <= memLen;
}

function invokeWasiModule(module: WebAssembly.Module, rawJson: string): string {
  const inputBytes = utf8Encoder.encode(rawJson);
  if (inputBytes.byteLength > MAX_WASM_IO_BYTES) {
    return JSON.stringify(errEnvelope("payload_too_large", "request exceeded WASM I/O cap"));
  }
  let stdinOffset = 0;
  const stdoutChunks: Uint8Array[] = [];
  let stdoutTotal = 0;
  let memory: WebAssembly.Memory | undefined;

  const currentMem = (): { dv: DataView; bytes: Uint8Array; len: number } => {
    if (!memory) throw new Error("WASI module did not export memory");
    const buf = memory.buffer;
    return { dv: new DataView(buf), bytes: new Uint8Array(buf), len: buf.byteLength };
  };

  const wasiImports = {
    wasi_snapshot_preview1: {
      args_sizes_get(argcPtrRaw: number, argvBufSizePtrRaw: number): number {
        const { dv, len } = currentMem();
        const argcPtr = argcPtrRaw >>> 0;
        const bufPtr = argvBufSizePtrRaw >>> 0;
        if (!inMemoryBounds(len, argcPtr, 4) || !inMemoryBounds(len, bufPtr, 4)) return WASI_EFAULT;
        dv.setUint32(argcPtr, 0, true);
        dv.setUint32(bufPtr, 0, true);
        return 0;
      },
      args_get(): number { return 0; },
      environ_sizes_get(countPtrRaw: number, bufSizePtrRaw: number): number {
        const { dv, len } = currentMem();
        const countPtr = countPtrRaw >>> 0;
        const bufPtr = bufSizePtrRaw >>> 0;
        if (!inMemoryBounds(len, countPtr, 4) || !inMemoryBounds(len, bufPtr, 4)) return WASI_EFAULT;
        dv.setUint32(countPtr, 0, true);
        dv.setUint32(bufPtr, 0, true);
        return 0;
      },
      environ_get(): number { return 0; },
      clock_time_get(_clockId: number, _precision: bigint, timePtrRaw: number): number {
        const { dv, len } = currentMem();
        const timePtr = timePtrRaw >>> 0;
        if (!inMemoryBounds(len, timePtr, 8)) return WASI_EFAULT;
        dv.setBigUint64(timePtr, 0n, true);
        return 0;
      },
      fd_prestat_get(): number { return WASI_EBADF; },
      fd_prestat_dir_name(): number { return WASI_EBADF; },
      fd_fdstat_get(fd: number, statPtrRaw: number): number {
        if (fd !== 0 && fd !== 1 && fd !== 2) return WASI_EBADF;
        const { bytes, len } = currentMem();
        const statPtr = statPtrRaw >>> 0;
        if (!inMemoryBounds(len, statPtr, 24)) return WASI_EFAULT;
        bytes.fill(0, statPtr, statPtr + 24);
        bytes[statPtr] = 2; // CHARACTER_DEVICE
        return 0;
      },
      fd_close(): number { return 0; },
      fd_read(fd: number, iovsPtrRaw: number, iovsLenRaw: number, nreadPtrRaw: number): number {
        if (fd !== 0) return WASI_EBADF;
        const { dv, bytes, len } = currentMem();
        const iovsPtr = iovsPtrRaw >>> 0;
        const iovsLen = iovsLenRaw >>> 0;
        const nreadPtr = nreadPtrRaw >>> 0;
        if (!inMemoryBounds(len, iovsPtr, iovsLen * 8) || !inMemoryBounds(len, nreadPtr, 4)) return WASI_EFAULT;
        const slices: Array<{ ptr: number; bufLen: number }> = [];
        for (let i = 0; i < iovsLen; i++) {
          const ptr = dv.getUint32(iovsPtr + i * 8, true);
          const bufLen = dv.getUint32(iovsPtr + i * 8 + 4, true);
          if (!inMemoryBounds(len, ptr, bufLen)) return WASI_EFAULT;
          slices.push({ ptr, bufLen });
        }
        let totalRead = 0;
        for (const { ptr, bufLen } of slices) {
          if (stdinOffset >= inputBytes.length) break;
          const toCopy = Math.min(bufLen, inputBytes.length - stdinOffset);
          bytes.set(inputBytes.subarray(stdinOffset, stdinOffset + toCopy), ptr);
          stdinOffset += toCopy;
          totalRead += toCopy;
        }
        dv.setUint32(nreadPtr, totalRead, true);
        return 0;
      },
      fd_write(fd: number, iovsPtrRaw: number, iovsLenRaw: number, nwrittenPtrRaw: number): number {
        if (fd !== 1 && fd !== 2) return WASI_EBADF;
        const { dv, bytes, len } = currentMem();
        const iovsPtr = iovsPtrRaw >>> 0;
        const iovsLen = iovsLenRaw >>> 0;
        const nwrittenPtr = nwrittenPtrRaw >>> 0;
        if (!inMemoryBounds(len, iovsPtr, iovsLen * 8) || !inMemoryBounds(len, nwrittenPtr, 4)) return WASI_EFAULT;
        const slices: Array<{ ptr: number; bufLen: number }> = [];
        let pendingStdout = 0;
        for (let i = 0; i < iovsLen; i++) {
          const ptr = dv.getUint32(iovsPtr + i * 8, true);
          const bufLen = dv.getUint32(iovsPtr + i * 8 + 4, true);
          if (!inMemoryBounds(len, ptr, bufLen)) return WASI_EFAULT;
          if (fd === 1) {
            pendingStdout += bufLen;
            if (stdoutTotal + pendingStdout > MAX_WASM_IO_BYTES) return WASI_ENOSPC;
          }
          slices.push({ ptr, bufLen });
        }
        let totalWritten = 0;
        for (const { ptr, bufLen } of slices) {
          if (fd === 1 && bufLen > 0) {
            stdoutChunks.push(bytes.slice(ptr, ptr + bufLen));
            stdoutTotal += bufLen;
          }
          totalWritten += bufLen;
        }
        dv.setUint32(nwrittenPtr, totalWritten, true);
        return 0;
      },
      proc_exit(code: number): never { throw new WasiExitSignal(code >>> 0); },
      // Deterministic zero-byte fill so Rust HashMap seeding never traps in wasm32-wasip1.
      random_get(bufPtrRaw: number, bufLenRaw: number): number {
        const { bytes, len } = currentMem();
        const bufPtr = bufPtrRaw >>> 0;
        const bufLen = bufLenRaw >>> 0;
        if (!inMemoryBounds(len, bufPtr, bufLen)) return WASI_EFAULT;
        bytes.fill(0, bufPtr, bufPtr + bufLen);
        return 0;
      },
    },
  };

  const instance = new WebAssembly.Instance(module, wasiImports);
  const exportsObj = instance.exports as { memory?: WebAssembly.Memory; _start?: () => void };
  if (!(exportsObj.memory instanceof WebAssembly.Memory) || typeof exportsObj._start !== "function") {
    throw new Error("WASI module must export memory and _start");
  }
  memory = exportsObj.memory;

  let exitCode = 0;
  try {
    exportsObj._start();
  } catch (err) {
    if (err instanceof WasiExitSignal) exitCode = err.code;
    else throw err;
  }

  const combined = new Uint8Array(stdoutTotal);
  let offset = 0;
  for (const chunk of stdoutChunks) { combined.set(chunk, offset); offset += chunk.length; }
  const text = utf8Decoder.decode(combined).trim();
  if (!text) {
    return JSON.stringify(errEnvelope("wasm_empty_output", `WASI module exited (${exitCode}) without stdout JSON`));
  }
  if (exitCode !== 0) {
    try {
      const parsed = JSON.parse(text) as { ok?: unknown };
      if (isPlainObject(parsed) && parsed.ok === false) return text;
    } catch { /* fall through to nonzero exit rejection */ }
    return JSON.stringify(errEnvelope("wasm_nonzero_exit", `WASI module exited with status ${exitCode}`));
  }
  return text;
}

interface LinearMemoryExports {
  memory: WebAssembly.Memory;
  alloc: (len: number) => number;
  dealloc: (ptr: number, len: number) => void;
  ocx_dispatch_json: (ptr: number, len: number) => bigint;
}

function invokeLinearModule(exportsObj: LinearMemoryExports, rawJson: string): string {
  const inputBytes = utf8Encoder.encode(rawJson);
  if (inputBytes.byteLength > MAX_WASM_IO_BYTES) {
    return JSON.stringify(errEnvelope("payload_too_large", "request exceeded WASM I/O cap"));
  }
  const inPtr = exportsObj.alloc(inputBytes.byteLength) >>> 0;
  if (
    (inputBytes.byteLength > 0 && inPtr === 0)
    || !inMemoryBounds(exportsObj.memory.buffer.byteLength, inPtr, inputBytes.byteLength)
  ) {
    return JSON.stringify(errEnvelope("wasm_trap", "linear WASM alloc returned null or out-of-bounds pointer"));
  }
  let outPtr = 0;
  let outLen = 0;
  try {
    new Uint8Array(exportsObj.memory.buffer, inPtr, inputBytes.byteLength).set(inputBytes);
    const packed = exportsObj.ocx_dispatch_json(inPtr, inputBytes.byteLength);
    outPtr = Number((packed >> 32n) & 0xffff_ffffn);
    outLen = Number(packed & 0xffff_ffffn);
    if (outLen > MAX_WASM_IO_BYTES) {
      return JSON.stringify(errEnvelope("payload_too_large", "WASM response exceeded I/O cap"));
    }
    if (
      (outLen > 0 && outPtr === 0)
      || !inMemoryBounds(exportsObj.memory.buffer.byteLength, outPtr, outLen)
    ) {
      return JSON.stringify(errEnvelope("wasm_trap", "linear WASM returned null or out-of-bounds response slice"));
    }
    return utf8Decoder.decode(new Uint8Array(exportsObj.memory.buffer, outPtr, outLen));
  } finally {
    try { exportsObj.dealloc(inPtr, inputBytes.byteLength); } catch { /* never mask primary error */ }
    if (outPtr !== 0 && outLen > 0) {
      try { exportsObj.dealloc(outPtr, outLen); } catch { /* never mask primary error */ }
    }
  }
}

function buildBridge(
  backend: OcxCoreBackend,
  rawDispatch: (rawJson: string) => string,
  fallbackReason?: string,
): OcxCoreBridge {
  const dispatchRawJson = (rawJson: string): string => {
    try {
      return rawDispatch(rawJson);
    } catch (err) {
      if (backend === "ts-fallback") {
        return JSON.stringify(errEnvelope("invalid_json", "fallback dispatch failed"));
      }
      const msg = err instanceof Error ? err.message : "WASM guest trapped";
      return JSON.stringify(errEnvelope("wasm_trap", msg));
    }
  };

  const callOp = <T>(op: string, payload: unknown): AbiResponse<T> => {
    const raw = dispatchRawJson(JSON.stringify({ op, payload }));
    try {
      const parsed = JSON.parse(raw) as AbiResponse<T>;
      if (!isPlainObject(parsed) || typeof parsed.ok !== "boolean") {
        return errEnvelope("invalid_abi_response", "core bridge returned malformed ABI envelope");
      }
      return parsed;
    } catch {
      return errEnvelope("invalid_abi_response", "core bridge returned non-JSON output");
    }
  };

  return {
    backend,
    abiVersion: OCX_CORE_ABI_VERSION,
    ...(fallbackReason !== undefined ? { fallbackReason } : {}),
    dispatchRawJson,
    parseQuota: (stdout, source) => callOp("parse_quota", { stdout, source }),
    classifyUsageFailure: (stdout, stderr) => callOp("classify_usage_failure", { stdout, stderr }),
    selectAccount: request => callOp("select_account", request),
    failOverAfter429: (request, failedAccountId, cooldownUntilMs) =>
      callOp("fail_over_after_429", { request, failedAccountId, cooldownUntilMs }),
    circuitPeek: (snapshot, config, nowMs) =>
      callOp("circuit_peek", { ...(snapshot ? { snapshot } : {}), ...(config ? { config } : {}), nowMs }),
    circuitAdmit: (snapshot, config, nowMs) =>
      callOp("circuit_admit", { ...(snapshot ? { snapshot } : {}), ...(config ? { config } : {}), nowMs }),
    circuitRecord: (snapshot, config, outcome, nowMs, generation) =>
      callOp("circuit_record", {
        ...(snapshot ? { snapshot } : {}),
        ...(config ? { config } : {}),
        outcome,
        nowMs,
        ...(generation !== undefined ? { generation } : {}),
      }),
    decodeSse: request => callOp("protocol_decode_sse", request),
    inspectBodyReplayVeto: payload => callOp("protocol_inspect_body_veto", { payload }),
    evaluateTurn: request => callOp("protocol_evaluate_turn", request),
  };
}

function probeLoadedBridge(bridge: OcxCoreBridge): boolean {
  const peek = bridge.circuitPeek(undefined, undefined, 0);
  if (!peek.ok || peek.abiVersion !== OCX_CORE_ABI_VERSION) return false;
  // Also exercise protocol_evaluate_turn (which initializes HashMap / random_get in Rust).
  const turn = bridge.evaluateTurn({ events: [] });
  return turn.ok && turn.abiVersion === OCX_CORE_ABI_VERSION;
}

export function createOcxCoreFallbackBridge(fallbackReason = "ts_fallback_requested"): OcxCoreBridge {
  return buildBridge("ts-fallback", dispatchCoreJsonFallback, fallbackReason);
}

export function loadOcxCoreBridge(options: LoadOcxCoreBridgeOptions = {}): OcxCoreBridge {
  const failOrFallback = (reason: string, failure?: NativeIntegrityFailure): OcxCoreBridge => {
    const message = `ocx-core-wasm required but unavailable: ${reason}`;
    if (options.requireWasm) throw failure ? new NativeIntegrityError(failure, message) : new Error(message);
    if (failure) warnNativeIntegrity(failure);
    return buildBridge("ts-fallback", dispatchCoreJsonFallback, reason);
  };
  const fileFailure = (code: NativeIntegrityCode): NativeIntegrityFailure => ({ code, id: CORE_WASM_ID, need: "required" });

  const nativeSet = options.nativeSet ?? runningNativeSet();
  let candidate: Uint8Array | undefined;
  if (options.wasmBytes) {
    candidate = options.wasmBytes instanceof Uint8Array ? options.wasmBytes : new Uint8Array(options.wasmBytes);
  } else {
    const candidatePath = options.wasmPath ?? (options.allowEnvPath ? process.env.OCX_CORE_WASM_PATH : undefined);
    if (candidatePath) {
      const file = readNativeFile(candidatePath, nativeSet);
      if (!file.ok) {
        return file.missing
          ? failOrFallback("wasm_artifact_missing", fileFailure("artifact_missing"))
          : failOrFallback("wasm_artifact_unreadable", fileFailure("artifact_unreadable"));
      }
      candidate = file.bytes;
    }
  }
  const checked = candidate
    ? verifyNativeArtifactBytes(CORE_WASM_ID, OCX_CORE_ABI_VERSION, candidate, nativeSet)
    : readNativeArtifact(CORE_WASM_ID, OCX_CORE_ABI_VERSION, nativeSet);
  if (!checked.ok) {
    // A source checkout or standalone binary carries no native set, so there is nothing to refuse.
    if (!candidate && nativeSet.build.commit === null && checked.failure.code === "manifest_missing") {
      return failOrFallback("wasm_path_not_configured");
    }
    return failOrFallback(`native_set_${checked.failure.code}`, checked.failure);
  }

  let module: WebAssembly.Module;
  try { module = new WebAssembly.Module(checked.bytes as BufferSource); } catch {
    return failOrFallback("wasm_compile_failed");
  }

  const exportNames = new Set(WebAssembly.Module.exports(module).map(e => e.name));
  const importsList = WebAssembly.Module.imports(module);

  if (exportNames.has("_start") && exportNames.has("memory")) {
    const unsupportedImport = importsList.find(imp => imp.module !== "wasi_snapshot_preview1");
    if (unsupportedImport) return failOrFallback(`wasm_unsupported_import:${unsupportedImport.module}`);
    const bridge = buildBridge("wasm-wasi", rawJson => invokeWasiModule(module, rawJson));
    return probeLoadedBridge(bridge) ? bridge : failOrFallback("wasm_abi_probe_failed");
  }

  if (
    exportNames.has("memory")
    && exportNames.has("alloc")
    && exportNames.has("dealloc")
    && exportNames.has("ocx_dispatch_json")
  ) {
    if (importsList.length > 0) return failOrFallback("wasm_linear_imports_not_permitted");
    try {
      const instance = new WebAssembly.Instance(module, {});
      const exportsObj = instance.exports as unknown as LinearMemoryExports;
      const bridge = buildBridge("wasm-linear", rawJson => invokeLinearModule(exportsObj, rawJson));
      return probeLoadedBridge(bridge) ? bridge : failOrFallback("wasm_abi_probe_failed");
    } catch {
      return failOrFallback("wasm_instantiate_failed");
    }
  }

  return failOrFallback("wasm_abi_exports_missing");
}
