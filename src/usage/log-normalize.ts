import type { ClaudeClassifierStage } from "../claude/classifier-routing";
import { normalizeJevQuotaPacingReport } from "../lib/jev-quota-pacing-report";
import { clientDeliveryField, type ClientDeliveryFacts } from "./client-delivery";
import { inferenceProviderField, type InferenceProviderFields } from "./inference-provider";
import { validProviderCost } from "./provider-cost";
import { normalizePriceReferenceSnapshot, type PersistedPriceReferenceSnapshot } from "./price-reference-snapshot";
import { attemptWireField, type AttemptWire } from "./attempt-wire";
import type { FailureDetail } from "../lib/failure-detail";
import {
  boundedModelIdentity,
  knownModelIdentity,
} from "../lib/model-identity";
import {
  daybreakProgramFields,
  type DaybreakProgramFields,
} from "./daybreak-program";
import { boundedServiceTier } from "../lib/response-service-tier";
import { isOfficialFlexModel } from "../providers/openai-flex";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { getConfigDir } from "../config";
import type {
  CodexAffinityMove,
  CodexAffinityReason,
} from "../codex/routing";
import { sanitizeLogMetadataString } from "../lib/redact";
import { usageDisplayTotalTokens } from "./totals";
import type { CacheTelemetryProvenance } from "./cache-provenance";
import {
  linkLogField,
  type LinkRequestLogCarrier,
} from "./link-log-fields";
import {
  clientNameField,
  normalizeRecordedClient,
  type UsageClient,
} from "./client";
import {
  normalizePersistedJevDecision,
  type PersistedJevDecisionV1,
} from "./jev-stats";
import { normalizeAttemptDeliverySummary } from "./attempt-delivery";
import {
  isRequestCloseReason,
  isRequestTerminalStatus,
  type RequestCloseReason,
  type RequestTerminalStatus,
} from "./request-outcome";
import type {
  AttemptTierOutcome,
  CacheAffinityLogReason,
  CacheAffinityOutcome,
  OcxUsage,
} from "../types";
import {
  normalizeRouteDecisionTrace,
  type RouteDecisionTraceV1,
} from "../routing/trace";
import {
  parseProtocolTraceV1,
  type ProtocolTraceV1,
} from "../protocols/dto";
import {
  requestBodyField,
  type RequestBodyFacts,
} from "./request-body";
import {
  ACCOUNT_LOG_LABEL_RE,
  CODEX_ACCOUNT_LOG_LABEL_RE,
} from "../codex/account-label";
import {
  claudeCompatibilityReason,
  normalizeClaudeFeatureCodes,
  type ClaudeFeatureCode,
} from "../claude/compatibility";
import type { UpstreamCondition } from "../lib/upstream-condition";
import {
  errorDetailFor,
  normalizeLogErrorCode,
} from "./error-detail";
import type {
  CodexWsStageRecord,
  CodexWsTerminalEvent,
} from "../server/responses/codex-ws-wire";
import {
  ATTEMPT_RECOVERY_KIND_ROSTER,
  ATTEMPT_RECOVERY_WITHHELD_ROSTER,
  REQUEST_FAILURE_CAUSES,
  REQUEST_FAILURE_STAGES,
  REQUEST_TRANSPORT_PHASES,
  type AttemptRecoveryKind,
  type AttemptRecoveryWithheld,
  type AttemptDeliverySummary,
  type RequestFailureCause,
  type RequestFailureStage,
  type RequestSpendTotals,
} from "./telemetry-contract";

// Re-exported so every existing importer keeps its path. The declarations moved to a leaf the
// dashboard can import without pulling node:fs and the config barrel into the browser build.
export { ATTEMPT_RECOVERY_KIND_ROSTER, ATTEMPT_RECOVERY_WITHHELD_ROSTER, REQUEST_FAILURE_CAUSES, REQUEST_FAILURE_STAGES };
export type { AttemptRecoveryKind, AttemptRecoveryWithheld, RequestFailureCause, RequestFailureStage, RequestSpendTotals };

export interface PersistedClaudeCompatibilityLog {
  decision: "shadow";
  featureCodes: ClaudeFeatureCode[];
  reason?: string;
}

/** Disk and in-memory callers share a closed-code projection; free-form reasons are discarded. */
export function normalizeClaudeCompatibilityUsageLog(value: unknown): PersistedClaudeCompatibilityLog | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (row.decision !== "shadow") return undefined;
  const featureCodes = normalizeClaudeFeatureCodes(row.featureCodes);
  const reason = claudeCompatibilityReason(featureCodes, true);
  if (!reason) return undefined;
  return { decision: "shadow", featureCodes, reason };
}

export type UsageStatus = "reported" | "unreported" | "unsupported" | "estimated";
/**
 * A persisted account label: a Codex pool account (`main`/`p<hex6>`) or a non-Codex OAuth
 * provider account (`o<hex6>`, #2699).
 *
 * The old name `CodexUsageAccountLogLabel` is kept as an alias because it is exported and used
 * across modules; the two predicates below are what callers should choose between.
 */
export type UsageAccountLogLabel = "main" | `p${string}` | `o${string}` | `k${string}`;
export type CodexUsageAccountLogLabel = UsageAccountLogLabel;

/**
 * Accepts EITHER label family. This is the predicate the persistence writers use, so widening
 * it here is what stops six separate call sites from silently dropping an `o`-label -- including
 * two in the live request path (`request-log.ts:972` and `:1187`).
 *
 * The name is unchanged deliberately: renaming it would touch every call site for no behavior,
 * and the widened contract is what every one of those sites wanted.
 */
export function isCodexUsageAccountLogLabel(value: unknown): value is UsageAccountLogLabel {
  return value === "main" || (typeof value === "string" && ACCOUNT_LOG_LABEL_RE.test(value));
}

/** Strictly a Codex pool label. Use when the Codex-only distinction actually matters. */
export function isCodexPoolAccountLogLabel(value: unknown): value is "main" | `p${string}` {
  return value === "main" || (typeof value === "string" && CODEX_ACCOUNT_LOG_LABEL_RE.test(value));
}

/** Anthropic pool account tag (#8383): exactly the `p<hex6>` label of its logged provider, nothing else. */
export function isAnthropicAccountTag(value: unknown): value is `p${string}` {
  return typeof value === "string" && CODEX_ACCOUNT_LOG_LABEL_RE.test(value);
}

/** Request-time upstream credential class, never a credential or account identifier. */
export type UsageCredentialSource = "grok-oauth" | "xai-api-key";

export { classifyCacheTelemetryProvenance, type CacheTelemetryProvenance } from "./cache-provenance";

const KNOWN_CACHE_PROVENANCE = new Set<CacheTelemetryProvenance>([
  "observed", "synthesized", "unknown",
]);

export function isKnownCacheTelemetryProvenance(value: unknown): value is CacheTelemetryProvenance {
  return typeof value === "string" && KNOWN_CACHE_PROVENANCE.has(value as CacheTelemetryProvenance);
}

/** Attempts of one target that a ledger row had no room for. */
export interface DroppedUsageAttempts {
  provider: string;
  model: string;
  count: number;
  sends: number;
  /** Some of them may have been billed, so the cost of the request is unknown. */
  costUnknown?: true;
  /** How many of them no remaining attempt stands for, so totals by target or key are incomplete. */
  missing?: number;
}

/** Attempts folded into a remaining one like them. Its usage includes theirs, its own duration does not. */
export interface FoldedUsageAttempts { attempts: number; durationMs: number }

function foldedAttemptsField(raw: unknown): { merged?: FoldedUsageAttempts } {
  if (raw === null || typeof raw !== "object") return {};
  const { attempts, durationMs } = raw as Partial<Record<keyof FoldedUsageAttempts, unknown>>;
  return Number.isSafeInteger(attempts) && (attempts as number) > 0 && isNonNegativeFiniteNumber(durationMs)
    ? { merged: { attempts: attempts as number, durationMs } } : {};
}

function normalizeDroppedAttempts(raw: unknown): DroppedUsageAttempts[] {
  if (!Array.isArray(raw)) return [];
  return (raw as unknown[]).flatMap(value => {
    if (value === null || typeof value !== "object") return [];
    const { provider, model, count, sends, costUnknown, missing } = value as Partial<Record<keyof DroppedUsageAttempts, unknown>>;
    if (typeof provider !== "string" || !provider || typeof model !== "string" || !model
      || !Number.isSafeInteger(count) || (count as number) < 1 || !Number.isSafeInteger(sends) || (sends as number) < 0) return [];
    return [{ provider, model, count: count as number, sends: sends as number, ...(costUnknown === true ? { costUnknown: true as const } : {}),
      ...(Number.isSafeInteger(missing) && (missing as number) > 0 ? { missing: Math.min(missing as number, count as number) } : {}) }];
  });
}

/** How many attempts a request made, including those its row had no room for. */
export function usageAttemptCount(entry: Pick<PersistedUsageEntry, "attempts" | "droppedAttempts">): number | undefined {
  // Some callers read rows from the file without normalizing them, and a damaged one must not stop them.
  const dropped = entry.droppedAttempts === undefined ? 0 : normalizeDroppedAttempts(entry.droppedAttempts).reduce((sum, group) => sum + group.count, 0);
  return entry.attempts || dropped > 0 ? (entry.attempts?.length ?? 0) + dropped : undefined;
}

export interface PersistedUsageAttempt extends InferenceProviderFields {
  /** Set when the ledger row had no room for every attempt. The usage then has no price of its own. */
  merged?: FoldedUsageAttempts;
  ordinal: number;
  provider: string;
  /** Absent on historic attempts and routes whose subscription attribution is unknown. */
  credentialSource?: UsageCredentialSource;
  model: string;
  /** The OpenAI virtual model (a Pro selector) a combo child chose, when `model` is its wire id. */
  selectedModel?: string;
  adapter: string;
  status: number;
  durationMs: number;
  /**
   * True only when the upstream stream died after its 200 head was committed,
   * so the row must not meter as a success the client never received.
   * Absent on ordinary attempts so old rows keep their exact shape.
   */
  streamAborted?: boolean;
  /** TTFT relative to THIS attempt's start (WP4); unset for non-streaming/tool-only. */
  firstOutputMs?: number;
  sendCount: number;
  recoveryKinds: AttemptRecoveryKind[];
  /**
   * Recoveries this attempt was eligible for and did not make. Absent on ordinary attempts so
   * old rows keep their exact shape.
   */
  recoveryWithheld?: AttemptRecoveryWithheld[];
  usageStatus: UsageStatus;
  /**
   * True when the proxy answered this turn locally and issued no upstream request. It travels on
   * the attempt itself rather than as a `finishRequestAttempt` argument because that function is
   * called from six places, and a new parameter would silently default to the wrong answer at any
   * one of them that was missed. Absent on ordinary attempts so old rows keep their exact shape.
   */
  locallyAnswered?: boolean;
  /** Stable non-PII identity for the Codex pool account that served this attempt. */
  accountLogLabel?: CodexUsageAccountLogLabel;
  /** Anthropic pool account that served this attempt: the p-label of its provider (#8383). */
  accountTag?: `p${string}`;
  inputTokenEstimate?: number;
  usage?: OcxUsage;
  totalTokens?: number;
  errorCode?: string;
  /**
   * Provenance of this attempt's cache detail. Absent on rows written before the distinction
   * existed, where `classifyCacheTelemetryProvenance` reconstructs the pre-existing reading.
   */
  cacheProvenance?: CacheTelemetryProvenance;
  /** Installation-local exact Compatibility Lab route-subject digest for this attempt. */
  labRouteSubjectId?: string;
  /** Target-specific reasoning intent and exact adapter-normalized wire parameter. */
  requestedEffort?: string;
  effectiveEffort?: string;
  reasoningWireField?: string;
  reasoningWireValue?: string | number | boolean;
  /** An effort was requested, and this send carried no reasoning control. Absent otherwise. */
  reasoningOmitted?: boolean;
  /** Adapter-produced tier fact for this physical attempt; absent on pre-B0 rows. */
  tierOutcome?: AttemptTierOutcome;
  /**
   * #4191: content-free stage record of a Codex WS upstream exchange that
   * served this attempt (frame size, counters, close code, versions). Absent
   * on HTTP-transport attempts and pre-instrumentation rows. Numbers,
   * booleans, and semver strings only — never reason text, headers, or
   * account identifiers.
   */
  codexWsStage?: CodexWsStageRecord;
  /** #9434: transport, pacing wait, time to headers or first event, and bytes of the send that served it. */
  wire?: AttemptWire;
  /**
   * What this attempt delivered, as five bounded counts (#3983). Absent on attempts whose
   * transport does not pass through the Responses bridge and on pre-instrumentation rows.
   */
  deliverySummary?: AttemptDeliverySummary;
  /**
   * How far this attempt's exchange got and why it failed, in the shared vocabulary (#2366).
   *
   * Both values are closed roster members, so the pair can be a metric label and a grouping key
   * without a masking pass. Absent on a completed attempt and on every row written before the
   * attribution existed. The resend verdict these two imply is NOT stored: it is derived at read
   * time, so a stored row can never carry a verdict the current table would no longer reach.
   */
  failureStage?: RequestFailureStage;
  failureCause?: RequestFailureCause;
  /** Frozen ingestion-time outcome of `providers.<name>.modelPriceReferences` for this attempt. */
  priceReferenceSnapshot?: PersistedPriceReferenceSnapshot;
}

/**
 * What one logical request spent upstream, and why (#4546, devlog 040 slice D).
 *
 * `sendCount` counts physical sends per ATTEMPT, which answers the wrong question: a user turn
 * that failed over twice and fanned out to three combo targets is one turn, and the number an
 * operator needs is the total that reached upstream carrying the full prompt. These fields are
 * that total, decomposed by how much of it is explained.
 */
export interface PersistedRequestSpend extends RequestSpendTotals {
  /** Budget profile that produced `reserved`, so a count can be read against the policy it obeyed. */
  policyVersion?: string;
  /**
   * Why the pool binding moved during this request. A move discards the warmed prompt-cache
   * prefix, so the reason belongs next to the send count rather than a page away from it.
   */
  moveReasons?: CodexAffinityReason[];
}

const MAX_PERSISTED_MOVE_REASONS = 8;
// Model selectors are NOT length-bound at admission: configured and discovered
// model ids reach MODEL_DISCOVERY_MAX_MODEL_ID_LENGTH, and the wire `model`
// field is raw client input. Persisting a plain prefix would merge selectors
// that share it, so over-long selectors persist as prefix + a digest of the
// FULL selector — bounded, deterministic, and still exact-matchable.
const MAX_PERSISTED_REQUESTED_MODEL_LEN = 130;
const REQUESTED_MODEL_DIGEST_HEX_LEN = 16;
const LOGICAL_REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * Persisted form of the wire model selector. Selectors within the bound persist
 * verbatim; longer selectors persist as a prefix plus a short digest of the full
 * value, so two distinct selectors that share the prefix never collapse into one
 * persisted identity. Exact-match readers (`requested_model = ?`) must encode
 * lookup input through this same function. Idempotent — encoded forms fit the
 * bound — which matters because rows are normalized again on read.
 *
 * Idempotence has one cost: a literal selector that equals another selector's
 * persisted form is indistinguishable from it, so both rows share one display
 * value and one exact-match filter. Reaching that needs the caller to send the
 * exact prefix-and-digest string; keeping them apart would need a separate
 * full-selector digest column.
 */
export function encodePersistedRequestedModel(selector: string): string {
  if (selector.length <= MAX_PERSISTED_REQUESTED_MODEL_LEN) return selector;
  const digest = createHash("sha256")
    .update(selector)
    .digest("hex")
    .slice(0, REQUESTED_MODEL_DIGEST_HEX_LEN);
  const prefixLen = MAX_PERSISTED_REQUESTED_MODEL_LEN - REQUESTED_MODEL_DIGEST_HEX_LEN - 1;
  return `${selector.slice(0, prefixLen)}~${digest}`;
}

export function isLogicalRequestId(value: unknown): value is string {
  return typeof value === "string" && LOGICAL_REQUEST_ID_RE.test(value);
}

/**
 * A spend record is trusted only when every count is a non-negative integer and the decomposition
 * holds. A hand-edited row that reports more settled spend than it sent would understate exactly
 * the quantity the record exists to expose, so the whole record is dropped instead.
 */
export function normalizeRequestSpend(value: unknown): PersistedRequestSpend | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const spend = value as Record<string, unknown>;
  const count = (raw: unknown): number | null =>
    typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : null;
  const sends = count(spend.sends);
  const settled = count(spend.settled);
  const unresolved = count(spend.unresolved);
  if (sends === null || settled === null || unresolved === null) return undefined;
  if (settled > sends) return undefined;
  const reserved = "reserved" in spend ? count(spend.reserved) : undefined;
  if (reserved === null) return undefined;
  const moveReasons = Array.isArray(spend.moveReasons)
    ? [...new Set(spend.moveReasons.filter(isKnownAffinityReason))].slice(0, MAX_PERSISTED_MOVE_REASONS)
    : [];
  return {
    sends,
    settled,
    unresolved,
    ...(reserved !== undefined ? { reserved } : {}),
    ...(typeof spend.policyVersion === "string" && spend.policyVersion
      ? { policyVersion: capMetadataString(spend.policyVersion) }
      : {}),
    ...(moveReasons.length > 0 ? { moveReasons } : {}),
  };
}

export interface PersistedUsageEntry extends LinkRequestLogCarrier, DaybreakProgramFields, InferenceProviderFields {
  /** Explicit ingress only. Older rows and ordinary model requests have no marker. */
  requestKind?: "alpha_search";
  /** Existing Claude classifier decision; absent on unattributed traffic and older rows. */
  classifierStage?: ClaudeClassifierStage;
  requestedAlias?: string;
  requestId: string;
  /** Best-effort classified client; absent only for records predating attribution. */
  client?: UsageClient;
  /** Bounded product name of an unrecognized client; see `usageClientName`. */
  clientName?: string;
  /**
   * Identity of the ONE logical request this row belongs to (#4546), minted by
   * `createRequestExecutionBudget` at ingress. `requestId` identifies a log row; a retry layer,
   * a repair leg and a combo child are all the same logical request, and only this field says so.
   */
  logicalRequestId?: string;
  timestamp: number;
  provider: string;
  model: string;
  surface?: "claude" | "claude-desktop" | "grok";
  /** Matched configured key id; absent for environment/loopback admissions and
   *  for every row written before attribution existed. */
  apiKeyId?: string;
  admissionKind?: "configured" | "environment" | "loopback";
  /** Provider the request was routed to, unlike `provider` only for a Codex account namespace (`openai-<namespace>`
   *  routed to `openai`). Every configured key's row records it, so budgets charge it; older rows lack it. */
  routedProvider?: string;
  /** The inbound wire, not the client product — see `surface`. */
  inboundProtocol?: "responses" | "chat" | "messages";
  /** Stable non-PII identity for Codex Pool usage; absent for Direct/non-Codex traffic. */
  accountLogLabel?: CodexUsageAccountLogLabel;
  /** Anthropic pool account of the row's provider (#8383); never read by account summaries. */
  accountTag?: `p${string}`;
  /** Best-effort chat/session correlation for Logs grouping (#330). */
  conversationId?: string;
  resolvedModel?: string;
  /** Model the upstream actually served (openai-model header or response body). */
  servedModel?: string;
  /** The exact model id sent upstream when it differs from the client-facing `model`. */
  wireModel?: string;
  requestedModel?: string;
  /** Original bare helper model when the opt-in shadow-call route rewrote this request. */
  shadowCallRewrittenFrom?: string;
  /** Reasoning effort / service-tier metadata for GUI Logs after restart. */
  requestedEffort?: string;
  /** Adapter-normalized tier and exact upstream parameter emitted for this request. */
  effectiveEffort?: string;
  reasoningWireField?: string;
  reasoningWireValue?: string | number | boolean;
  /** Raw caller tier captured before routing, sanitized and bounded for durable logs. */
  callerServiceTier?: string;
  requestedServiceTier?: string;
  requestedSpeedLabel?: string;
  configuredServiceTier?: string;
  configuredSpeedLabel?: string;
  modelSupportsServiceTier?: boolean;
  responseServiceTier?: string;
  /** Summary of the final physical attempt for dashboard consumers. */
  tierOutcome?: AttemptTierOutcome;
  status: number;
  durationMs: number;
  /** TTFT relative to the request start (WP4); unset for non-streaming/tool-only. */
  firstOutputMs?: number;
  /** Request-relative generation window (#6309): first output item, last output delta. Written as a pair. */
  genStartMs?: number;
  lastOutputMs?: number;
  usageStatus: UsageStatus;
  usage?: OcxUsage;
  totalTokens?: number;
  attempts?: PersistedUsageAttempt[];
  /** A persisted attempt roster lost at least one malformed entry during normalization. */
  attemptNormalizationDropped?: boolean;
  /** Attempts left out because the row was too long for the ledger. Counters add them back. */
  droppedAttempts?: DroppedUsageAttempts[];
  /** Aggregated upstream spend for this logical request; additive, older rows omit it. */
  spend?: PersistedRequestSpend;
  /** Frozen ingestion-time outcome of `providers.<name>.modelPriceReferences` for this request. */
  priceReferenceSnapshot?: PersistedPriceReferenceSnapshot;
  /** Provenance of this row's cache detail; absent rows are reconstructed, never assumed observed. */
  cacheProvenance?: CacheTelemetryProvenance;
  // Failure diagnostics (devlog/_plan/260716_claudecode_hardening/030): persisted for
  // status>=400 or non-completed terminals so incidents survive the in-memory ring buffer.
  errorCode?: string;
  /**
   * Closed, like `closeReason` beside it has always been. It was `string` while it was only
   * rendered; it is a grouping-key slot now, and the value is assembled from an upstream
   * terminal frame, so an open type here is the one way upstream text could reach that key.
   */
  terminalStatus?: RequestTerminalStatus;
  closeReason?: RequestCloseReason;
  /**
   * Legacy input only: older rows carried upstream error text here. It is read once on load to
   * derive upstreamCondition / rateLimitResetAt and is never written or returned.
   */
  upstreamError?: string;
  /** Proxy-classified upstream condition (src/lib/upstream-condition.ts); a closed enum. */
  upstreamCondition?: UpstreamCondition;
  /** Provider quota window end in epoch ms, derived server-side and bounded (src/usage/error-detail.ts). */
  rateLimitResetAt?: number;
  /** Proxy-authored failure text (src/server/request-log-failure-detail.ts), never upstream text. */
  failureDetail?: FailureDetail;
  /** Where the terminal/failure was observed; absent on historic rows. */
  transportPhase?: "pre_headers" | "mid_stream" | "terminal_sse";
  /** Whether the terminal came from upstream or a proxy-generated tail. */
  terminalSource?: "upstream" | "synthetic";
  /**
   * What happened to this request's Codex pool binding, and why (#4546). A move discards the
   * prompt-cache prefix warmed on the previous account, so it is recorded as an event rather
   * than left to be inferred from account labels across rows. Additive; older rows omit it.
   */
  affinity?: CodexAffinityMove;
  affinityReason?: CodexAffinityReason;
  /** Provider cache-affinity outcome for key-pool routes; additive, older rows omit it. */
  cacheAffinity?: CacheAffinityOutcome;
  cacheAffinityReason?: CacheAffinityLogReason;
  /**
   * Set when this request dropped account-bound continuation after a Codex pool
   * account change. Never an account identifier.
   */
  conversationStateScrub?: "account-change";
  /**
   * Bounded route-decision trace (RI-01): why this provider/model/account was
   * selected. Additive field; old rows without it parse unchanged. Never
   * contains prompts, credentials, or hidden reasoning.
   */
  routeDecision?: RouteDecisionTraceV1;
  /** Privacy-bounded JEV selection metadata; model usage remains in attempts[]. */
  jevDecision?: PersistedJevDecisionV1;
  /** Closed Claude protocol codes only; absent on older rows. */
  claudeCompatibility?: PersistedClaudeCompatibilityLog;
  /**
   * Observed protocol path (PF-02): fixed vocabulary only. Re-validated on every read; older
   * rows and rows that fail validation carry none, and are never back-filled by guessing.
   */
  protocolTrace?: ProtocolTraceV1;
  /** The request body as received (#3023): wire bytes, Content-Encoding, decoded bytes. Absent on older rows. */
  requestBody?: RequestBodyFacts;
  /** How a Claude Messages response reached the client (#9692): counters and offsets only. */
  clientDelivery?: ClientDeliveryFacts;
  /**
   * How far this request got and why it failed (#2366). Projected from the attempt that ended
   * the request so every surface reads the answer off the same row. Absent on a completed
   * request and on rows written before the attribution existed.
   */
  failureStage?: RequestFailureStage;
  failureCause?: RequestFailureCause;
}

/**
 * Attribution for the logical request, projected from the attempt that ended it (#2366).
 *
 * Carried on the entry as well as the attempt because the three surfaces that have to agree read
 * the entry: a projection that had to reach into `attempts` to answer "why did this fail" would
 * be reading a different row from the exporter, which is the disagreement the landed terminal
 * classifier already removed once.
 */
export interface PersistedRequestFailureAttribution {
  failureStage?: RequestFailureStage;
  failureCause?: RequestFailureCause;
}

const KNOWN_REQUEST_FAILURE_STAGES: ReadonlySet<string> = new Set(REQUEST_FAILURE_STAGES);
const KNOWN_REQUEST_FAILURE_CAUSES: ReadonlySet<string> = new Set(REQUEST_FAILURE_CAUSES);

/**
 * Same closed-set discipline as `isKnownTransportPhase`, with the set DERIVED from the roster
 * rather than restated. The recovery vocabulary was written twice once -- as a union and as the
 * read-back whitelist -- and a member present in only one of them is written to disk and dropped
 * on the next read, which loses exactly the field that says why the row failed.
 */
export function isKnownRequestFailureStage(value: unknown): value is RequestFailureStage {
  return typeof value === "string" && KNOWN_REQUEST_FAILURE_STAGES.has(value);
}

export function isKnownRequestFailureCause(value: unknown): value is RequestFailureCause {
  return typeof value === "string" && KNOWN_REQUEST_FAILURE_CAUSES.has(value);
}

/** The stage/cause pair a normalizer keeps, dropping either half that is not a roster member. */
export function normalizeRequestFailureAttribution(
  raw: { failureStage?: unknown; failureCause?: unknown },
): PersistedRequestFailureAttribution {
  return {
    ...(isKnownRequestFailureStage(raw.failureStage) ? { failureStage: raw.failureStage } : {}),
    ...(isKnownRequestFailureCause(raw.failureCause) ? { failureCause: raw.failureCause } : {}),
  };
}

/** Only observed classifier stages may enter persisted or hydrated rows. */
export function isKnownClassifierStage(value: unknown): value is ClaudeClassifierStage {
  return value === "stage1" || value === "stage2";
}

const KNOWN_USAGE_SURFACES = new Set<NonNullable<PersistedUsageEntry["surface"]>>([
  "claude",
  "claude-desktop",
  "grok",
]);

/**
 * The serializer guard for `surface`. Two failure modes shaped this: a literal
 * whitelist ("claude" | "claude-desktop" only) silently dropped every NEW surface at
 * write time, while a plain truthy spread would persist junk values from hand-edited
 * logs. Membership in this set is the middle path: adding a surface here is one edit,
 * and unknown values are still dropped.
 */
export function isKnownUsageSurface(value: unknown): value is NonNullable<PersistedUsageEntry["surface"]> {
  return typeof value === "string" && KNOWN_USAGE_SURFACES.has(value as NonNullable<PersistedUsageEntry["surface"]>);
}

const KNOWN_ADMISSION_KINDS = new Set<NonNullable<PersistedUsageEntry["admissionKind"]>>([
  "configured", "environment", "loopback",
]);

const KNOWN_INBOUND_PROTOCOLS = new Set<NonNullable<PersistedUsageEntry["inboundProtocol"]>>([
  "responses", "chat", "messages",
]);

/** Same closed-set discipline as `isKnownUsageSurface`: an old or corrupted row
 *  carrying an unexpected value drops the field instead of poisoning the enum. */
export function isKnownAdmissionKind(value: unknown): value is NonNullable<PersistedUsageEntry["admissionKind"]> {
  return typeof value === "string" && KNOWN_ADMISSION_KINDS.has(value as NonNullable<PersistedUsageEntry["admissionKind"]>);
}

export function isKnownInboundProtocol(value: unknown): value is NonNullable<PersistedUsageEntry["inboundProtocol"]> {
  return typeof value === "string" && KNOWN_INBOUND_PROTOCOLS.has(value as NonNullable<PersistedUsageEntry["inboundProtocol"]>);
}

/** Never record a raw path, query or caller-supplied label as a request kind. */
export function requestKindField(value: unknown): Pick<PersistedUsageEntry, "requestKind"> | undefined {
  return value === "alpha_search" ? { requestKind: value } : undefined;
}

const KNOWN_TRANSPORT_PHASES: ReadonlySet<string> = new Set(REQUEST_TRANSPORT_PHASES);

export function isKnownTransportPhase(value: unknown): value is NonNullable<PersistedUsageEntry["transportPhase"]> {
  return typeof value === "string" && KNOWN_TRANSPORT_PHASES.has(value);
}

const KNOWN_TERMINAL_SOURCES = new Set<NonNullable<PersistedUsageEntry["terminalSource"]>>([
  "upstream", "synthetic",
]);

export function isKnownTerminalSource(value: unknown): value is NonNullable<PersistedUsageEntry["terminalSource"]> {
  return typeof value === "string" && KNOWN_TERMINAL_SOURCES.has(value as NonNullable<PersistedUsageEntry["terminalSource"]>);
}

/**
 * The persisted entry is built by an explicit whitelist, so a field the writer sets but this
 * normalizer does not name is dropped without a word. #4592 added the affinity record at the
 * call site and it never reached disk for exactly that reason.
 */
const KNOWN_AFFINITY_MOVES = new Set<NonNullable<PersistedUsageEntry["affinity"]>>([
  "reused", "held", "detour", "rebound", "new_bind", "cleared", "unbound",
]);
const KNOWN_AFFINITY_REASONS = new Set<NonNullable<PersistedUsageEntry["affinityReason"]>>([
  "healthy", "no_conversation", "request_owned", "quota_headroom", "quota_refusal", "transient", "transient_hold_expired",
  "unusable", "paused", "plan_excluded", "credits_off", "cooldown", "quota_avoided", "generation",
  "expired", "model_lane",
]);
const KNOWN_CONVERSATION_STATE_SCRUBS = new Set<NonNullable<PersistedUsageEntry["conversationStateScrub"]>>([
  "account-change",
]);

export function isKnownAffinityMove(value: unknown): value is NonNullable<PersistedUsageEntry["affinity"]> {
  return typeof value === "string" && KNOWN_AFFINITY_MOVES.has(value as NonNullable<PersistedUsageEntry["affinity"]>);
}

export function isKnownAffinityReason(value: unknown): value is NonNullable<PersistedUsageEntry["affinityReason"]> {
  return typeof value === "string" && KNOWN_AFFINITY_REASONS.has(value as NonNullable<PersistedUsageEntry["affinityReason"]>);
}

const KNOWN_CACHE_AFFINITY = new Set<NonNullable<PersistedUsageEntry["cacheAffinity"]>>([
  "kept", "bound", "released",
]);
const KNOWN_CACHE_AFFINITY_REASONS = new Set<NonNullable<PersistedUsageEntry["cacheAffinityReason"]>>([
  "cache", "session", "turn", "continuation", "new", "quota", "auth",
]);

export function isKnownCacheAffinity(value: unknown): value is NonNullable<PersistedUsageEntry["cacheAffinity"]> {
  return typeof value === "string" && KNOWN_CACHE_AFFINITY.has(value as NonNullable<PersistedUsageEntry["cacheAffinity"]>);
}

export function isKnownCacheAffinityReason(value: unknown): value is NonNullable<PersistedUsageEntry["cacheAffinityReason"]> {
  return typeof value === "string" && KNOWN_CACHE_AFFINITY_REASONS.has(value as NonNullable<PersistedUsageEntry["cacheAffinityReason"]>);
}

export function usageLogPath(configDir?: string): string {
  return join(configDir ?? getConfigDir(), "usage.jsonl");
}

export function usageTotalTokens(usage: OcxUsage | undefined): number | undefined {
  return usageDisplayTotalTokens(usage);
}

/**
 * Providers whose adapters can only estimate usage (no authoritative per-turn frame).
 * Callers should pass the route ADAPTER when available; the name-prefix match is a
 * fallback for paths that only know the configured provider name (e.g. "cursor-mykey").
 *
 * Kiro is on the list because most of what reaches the log is a guess: a figure taken off the
 * bridged Responses wire derives its input from the context checkpoint. The adapter opts a
 * measured figure out with `upstreamReported`, set where it reads Kiro's own tokenUsage frame.
 */
function isEstimatedUsageProvider(providerOrAdapter: string): boolean {
  return providerOrAdapter === "kiro" || providerOrAdapter.startsWith("kiro-")
    || providerOrAdapter === "cursor" || providerOrAdapter.startsWith("cursor-");
}

export function usageForFinalLog(
  provider: string,
  usage: OcxUsage | undefined,
  /**
   * True when the proxy answered this turn locally and issued no upstream request. Such a turn's
   * zero counts are EXACT, so the provider-wide estimated marking must not apply: Kiro and Cursor
   * are marked estimated because their adapters can only guess a real inference's usage, and a
   * turn with no inference has nothing to guess. Without this, a no-send turn is indistinguishable
   * from a real one whose usage frame never arrived.
   */
  locallyAnswered = false,
): OcxUsage | undefined {
  if (!usage) return undefined;
  if (locallyAnswered) return usage;
  if (usage.estimated || (isEstimatedUsageProvider(provider) && !usage.upstreamReported)) {
    return { ...usage, estimated: true };
  }
  return usage;
}

export function usageStatusForFinalLog(usage: OcxUsage | undefined): UsageStatus {
  if (!usage) return "unreported";
  return usage.estimated ? "estimated" : "reported";
}

function normalizeUsageValue(usage: OcxUsage | undefined): OcxUsage | undefined {
  if (!usage) return undefined;
  const providerCost = validProviderCost(usage.providerCost);
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    // Absolute active-context checkpoint (types.ts). Stateful providers such as Kiro report
    // per-attempt usage only, so this field is the ONLY carrier of the cumulative context
    // figure once the log records raw adapter usage instead of re-parsing the bridged wire
    // (usageFromBridge, request-log.ts). Omitting it here silently dropped Kiro's context
    // growth from every persisted row. It is deliberately NOT folded into totalTokens:
    // a checkpoint is not a per-request total and must never be summed across requests.
    ...(typeof usage.contextTotalTokens === "number" ? { contextTotalTokens: usage.contextTotalTokens } : {}),
    ...(typeof usage.totalTokens === "number" ? { totalTokens: usage.totalTokens } : {}),
    ...(typeof usage.cachedInputTokens === "number" ? { cachedInputTokens: usage.cachedInputTokens } : {}),
    ...(typeof usage.cacheReadInputTokens === "number" ? { cacheReadInputTokens: usage.cacheReadInputTokens } : {}),
    ...(typeof usage.cacheCreationInputTokens === "number" ? { cacheCreationInputTokens: usage.cacheCreationInputTokens } : {}),
    ...(typeof usage.cacheCreation1hInputTokens === "number" ? { cacheCreation1hInputTokens: usage.cacheCreation1hInputTokens } : {}),
    ...(typeof usage.reasoningOutputTokens === "number" ? { reasoningOutputTokens: usage.reasoningOutputTokens } : {}),
    // Persist invalid readings as a JSON-safe negative sentinel, so they cannot become
    // indistinguishable from a missing reading after serialization.
    ...(usage.providerCredits !== undefined ? { providerCredits: isNonNegativeFiniteNumber(usage.providerCredits) ? usage.providerCredits : -1 } : {}),
    ...(providerCost ? { providerCost } : {}),
    ...(usage.estimated ? { estimated: true } : {}),
  };
}

const ATTEMPT_RECOVERY_KINDS: ReadonlySet<AttemptRecoveryKind> = new Set(ATTEMPT_RECOVERY_KIND_ROSTER);
const ATTEMPT_RECOVERY_WITHHELD: ReadonlySet<AttemptRecoveryWithheld> = new Set(ATTEMPT_RECOVERY_WITHHELD_ROSTER);
const USAGE_STATUSES = new Set<UsageStatus>([
  "reported",
  "unreported",
  "unsupported",
  "estimated",
]);
const LAB_ROUTE_SUBJECT_ID_RE = /^[0-9a-f]{64}$/;
const FAST_OUTCOMES = new Set<AttemptTierOutcome["fastOutcome"]>([
  "not-requested", "applied", "downgraded", "unknown",
]);
const TIER_CONFIRMATIONS = new Set<AttemptTierOutcome["confirmation"]>([
  "confirmed", "assumed", "downgraded", "unknown",
]);
const FAST_DOWNGRADE_REASONS = new Set<NonNullable<AttemptTierOutcome["fastDowngradeReason"]>>([
  "route-unsupported", "wire-unavailable", "response-declined",
]);

export function isLabRouteSubjectId(value: unknown): value is string {
  return typeof value === "string" && LAB_ROUTE_SUBJECT_ID_RE.test(value);
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function normalizeAttemptUsage(raw: unknown): OcxUsage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const usage = raw as Record<string, unknown>;
  if (!isNonNegativeFiniteNumber(usage.inputTokens)
    || !isNonNegativeFiniteNumber(usage.outputTokens)) return null;
  for (const key of [
    "contextTotalTokens",
    "totalTokens",
    "cachedInputTokens",
    "cacheReadInputTokens",
    "cacheCreationInputTokens",
    "cacheCreation1hInputTokens",
    "reasoningOutputTokens",
  ] as const) {
    if (key in usage && !isNonNegativeFiniteNumber(usage[key])) return null;
  }
  if ("estimated" in usage && typeof usage.estimated !== "boolean") return null;
  return normalizeUsageValue(usage as unknown as OcxUsage) ?? null;
}

function normalizeAttemptTierOutcome(raw: unknown): AttemptTierOutcome | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const outcome = raw as Record<string, unknown>;
  if (typeof outcome.fastOutcome !== "string"
    || !FAST_OUTCOMES.has(outcome.fastOutcome as AttemptTierOutcome["fastOutcome"])
    || typeof outcome.confirmation !== "string"
    || !TIER_CONFIRMATIONS.has(outcome.confirmation as AttemptTierOutcome["confirmation"])) {
    return null;
  }
  if ("canonical" in outcome && outcome.canonical !== "priority") return null;
  if ("wireKind" in outcome
    && outcome.wireKind !== null
    && outcome.wireKind !== "service-tier"
    && outcome.wireKind !== "anthropic-speed"
    && outcome.wireKind !== "cursor-variant"
    && outcome.wireKind !== "model-variant") return null;
  if ("wireValue" in outcome && outcome.wireValue !== null && typeof outcome.wireValue !== "string") return null;
  if ("fastDowngradeReason" in outcome
    && (typeof outcome.fastDowngradeReason !== "string"
      || !FAST_DOWNGRADE_REASONS.has(outcome.fastDowngradeReason as NonNullable<AttemptTierOutcome["fastDowngradeReason"]>))) {
    return null;
  }
  if ("callerTierDropped" in outcome && typeof outcome.callerTierDropped !== "boolean") return null;
  if ("callerFastSuppressedByConfig" in outcome
    && typeof outcome.callerFastSuppressedByConfig !== "boolean") return null;
  if ("responseServiceTier" in outcome && typeof outcome.responseServiceTier !== "string") return null;
  if ("responseTierAuthoritative" in outcome && typeof outcome.responseTierAuthoritative !== "boolean") return null;
  const wireValue = sanitizeLogMetadataString(outcome.wireValue);
  const responseServiceTier = boundedServiceTier(outcome.responseServiceTier);
  const jevQuotaPacing = normalizeJevQuotaPacingReport(outcome.jevQuotaPacing);
  return {
    ...(jevQuotaPacing ? { jevQuotaPacing } : {}),
    ...(outcome.canonical === "priority" ? { canonical: "priority" as const } : {}),
    ...(outcome.wireKind === null
      || outcome.wireKind === "service-tier"
      || outcome.wireKind === "anthropic-speed"
      || outcome.wireKind === "cursor-variant"
      || outcome.wireKind === "model-variant"
      ? { wireKind: outcome.wireKind }
      : {}),
    ...(outcome.wireValue === null
      ? { wireValue: null }
      : wireValue ? { wireValue } : {}),
    fastOutcome: outcome.fastOutcome as AttemptTierOutcome["fastOutcome"],
    ...(typeof outcome.fastDowngradeReason === "string"
      ? { fastDowngradeReason: outcome.fastDowngradeReason as NonNullable<AttemptTierOutcome["fastDowngradeReason"]> }
      : {}),
    ...(typeof outcome.callerTierDropped === "boolean" ? { callerTierDropped: outcome.callerTierDropped } : {}),
    ...(typeof outcome.callerFastSuppressedByConfig === "boolean"
      ? { callerFastSuppressedByConfig: outcome.callerFastSuppressedByConfig }
      : {}),
    confirmation: outcome.confirmation as AttemptTierOutcome["confirmation"],
    ...(typeof outcome.responseTierAuthoritative === "boolean"
      ? { responseTierAuthoritative: outcome.responseTierAuthoritative }
      : {}),
    ...(responseServiceTier ? { responseServiceTier } : {}),
    ...(outcome.wireKind === "service-tier" && wireValue === "flex" && typeof outcome.firstPartyOpenAiFlexModel === "string"
      && isOfficialFlexModel(outcome.firstPartyOpenAiFlexModel) ? { firstPartyOpenAiFlexModel: outcome.firstPartyOpenAiFlexModel } : {}),
    ...(outcome.firstPartyAnthropicFast === true && outcome.wireKind === "anthropic-speed" && wireValue === "fast"
      ? { firstPartyAnthropicFast: true as const } : {}),
  };
}

function normalizeUsageAttempt(raw: unknown): PersistedUsageAttempt | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const attempt = raw as Record<string, unknown>;
  if (typeof attempt.ordinal !== "number" || !Number.isInteger(attempt.ordinal)
    || attempt.ordinal < 1
    || typeof attempt.provider !== "string" || !attempt.provider
    || typeof attempt.model !== "string" || !attempt.model
    || typeof attempt.adapter !== "string" || !attempt.adapter
    || typeof attempt.status !== "number" || !Number.isInteger(attempt.status)
    || attempt.status < 100 || attempt.status > 599
    || typeof attempt.durationMs !== "number" || !Number.isFinite(attempt.durationMs)
    || attempt.durationMs < 0
    || typeof attempt.sendCount !== "number" || !Number.isInteger(attempt.sendCount)
    || attempt.sendCount < 0
    || typeof attempt.usageStatus !== "string"
    || !USAGE_STATUSES.has(attempt.usageStatus as UsageStatus)) {
    return null;
  }
  if ("inputTokenEstimate" in attempt
    && !isNonNegativeFiniteNumber(attempt.inputTokenEstimate)) return null;
  if ("firstOutputMs" in attempt
    && !isNonNegativeFiniteNumber(attempt.firstOutputMs)) return null;
  if ("totalTokens" in attempt
    && !isNonNegativeFiniteNumber(attempt.totalTokens)) return null;
  const usage = "usage" in attempt ? normalizeAttemptUsage(attempt.usage) : undefined;
  if ("usage" in attempt && usage === null) return null;
  const tierOutcome = "tierOutcome" in attempt
    ? normalizeAttemptTierOutcome(attempt.tierOutcome)
    : undefined;
  const codexWsStage = "codexWsStage" in attempt
    ? normalizeCodexWsStageRecord(attempt.codexWsStage)
    : undefined;
  const deliverySummary = "deliverySummary" in attempt
    ? normalizeAttemptDeliverySummary(attempt.deliverySummary)
    : undefined;
  const recoveryKinds = Array.isArray(attempt.recoveryKinds)
    ? [...new Set(attempt.recoveryKinds.filter(
      (value): value is AttemptRecoveryKind => typeof value === "string"
        && ATTEMPT_RECOVERY_KINDS.has(value as AttemptRecoveryKind),
    ))]
    : [];
  // Same shape as `recoveryKinds`: unknown values are dropped rather than failing the row, so a
  // log written by a newer build stays readable by an older one.
  const recoveryWithheld = Array.isArray(attempt.recoveryWithheld)
    ? [...new Set(attempt.recoveryWithheld.filter(
      (value): value is AttemptRecoveryWithheld => typeof value === "string"
        && ATTEMPT_RECOVERY_WITHHELD.has(value as AttemptRecoveryWithheld),
    ))]
    : [];
  const attemptErrorCode = normalizeLogErrorCode(attempt.errorCode, attempt.status as number);
  return {
    ordinal: attempt.ordinal as number,
    provider: attempt.provider,
    ...(attempt.provider === "xai"
      && (attempt.credentialSource === "grok-oauth" || attempt.credentialSource === "xai-api-key")
      ? { credentialSource: attempt.credentialSource }
      : {}),
    model: attempt.model,
    ...(typeof attempt.selectedModel === "string" && attempt.selectedModel
      ? { selectedModel: capMetadataString(attempt.selectedModel) }
      : {}),
    adapter: attempt.adapter,
    status: attempt.status,
    durationMs: attempt.durationMs,
    // Absent by default; only the literal `true` marker survives the round trip.
    ...(attempt.streamAborted === true ? { streamAborted: true } : {}),
    ...(attempt.locallyAnswered === true ? { locallyAnswered: true } : {}),
    ...(isNonNegativeFiniteNumber(attempt.firstOutputMs)
      ? { firstOutputMs: attempt.firstOutputMs }
      : {}),
    sendCount: attempt.sendCount as number,
    recoveryKinds,
    ...(recoveryWithheld.length ? { recoveryWithheld } : {}),
    usageStatus: attempt.usageStatus as UsageStatus,
    ...(isCodexUsageAccountLogLabel(attempt.accountLogLabel)
      ? { accountLogLabel: attempt.accountLogLabel }
      : {}),
    ...(isAnthropicAccountTag(attempt.accountTag) ? { accountTag: attempt.accountTag } : {}),
    ...(isNonNegativeFiniteNumber(attempt.inputTokenEstimate)
      ? { inputTokenEstimate: attempt.inputTokenEstimate }
      : {}),
    ...(usage ? { usage } : {}),
    ...(isNonNegativeFiniteNumber(attempt.totalTokens)
      ? { totalTokens: attempt.totalTokens }
      : {}),
    ...(attemptErrorCode ? { errorCode: attemptErrorCode } : {}),
    ...(isKnownCacheTelemetryProvenance(attempt.cacheProvenance)
      ? { cacheProvenance: attempt.cacheProvenance }
      : {}),
    ...(isLabRouteSubjectId(attempt.labRouteSubjectId)
      ? { labRouteSubjectId: attempt.labRouteSubjectId }
      : {}),
    ...(typeof attempt.requestedEffort === "string" && attempt.requestedEffort
      ? { requestedEffort: capMetadataString(attempt.requestedEffort) }
      : {}),
    ...(typeof attempt.effectiveEffort === "string" && attempt.effectiveEffort
      ? { effectiveEffort: capMetadataString(attempt.effectiveEffort) }
      : {}),
    ...(typeof attempt.reasoningWireField === "string" && attempt.reasoningWireField
      ? { reasoningWireField: capMetadataString(attempt.reasoningWireField) }
      : {}),
    ...(isValidReasoningWireValue(attempt.reasoningWireField, attempt.reasoningWireValue)
      ? typeof attempt.reasoningWireValue === "string"
        ? { reasoningWireValue: capMetadataString(attempt.reasoningWireValue) }
        : { reasoningWireValue: attempt.reasoningWireValue }
      : {}),
    ...(attempt.reasoningOmitted === true ? { reasoningOmitted: true } : {}),
    ...(tierOutcome ? { tierOutcome } : {}),
    ...(codexWsStage ? { codexWsStage } : {}),
    ...attemptWireField(attempt.wire),
    ...inferenceProviderField(attempt),
    ...(deliverySummary ? { deliverySummary } : {}),
    ...normalizeRequestFailureAttribution(attempt),
    ...foldedAttemptsField(attempt.merged),
    ...(normalizePriceReferenceSnapshot(attempt.priceReferenceSnapshot)
      ? { priceReferenceSnapshot: normalizePriceReferenceSnapshot(attempt.priceReferenceSnapshot)! }
      : {}),
  };
}

/**
 * #4191: a persisted stage record is trusted only when every field matches the
 * exchange's own shapes. Anything else — a hand-edited number as a string, an
 * injected free-form field — drops the whole record rather than passing
 * attacker text into the DTO.
 */
// Total over the terminal union by `satisfies`; a type-only import keeps the WS transport out of
// this module's runtime graph.
const CODEX_WS_TERMINAL_EVENT_NAMES = {
  "response.completed": true,
  "response.failed": true,
  "response.incomplete": true,
  error: true,
} as const satisfies Record<CodexWsTerminalEvent, true>;

function normalizeCodexWsStageRecord(value: unknown): CodexWsStageRecord | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const stage = value as Record<string, unknown>;
  for (const key of ["upstreamFrames", "controlFrames", "relayedEvents", "pings", "pongs"] as const) {
    if (!isNonNegativeFiniteNumber(stage[key])) return undefined;
  }
  if (!(stage.requestBytes === null || isNonNegativeFiniteNumber(stage.requestBytes))) return undefined;
  if (!(stage.firstFrameMs === null || isNonNegativeFiniteNumber(stage.firstFrameMs))) return undefined;
  // Records written before firstResponseMs existed omit it; read them as unmeasured.
  const firstResponseMs = stage.firstResponseMs === undefined ? null : stage.firstResponseMs;
  if (!(firstResponseMs === null || isNonNegativeFiniteNumber(firstResponseMs))) return undefined;
  if (!(stage.elapsedMs === null || isNonNegativeFiniteNumber(stage.elapsedMs))) return undefined;
  if (!(stage.closeCode === null || (typeof stage.closeCode === "number"
    && Number.isInteger(stage.closeCode) && stage.closeCode >= 1000 && stage.closeCode <= 4999))) {
    return undefined;
  }
  if (typeof stage.sent !== "boolean" || typeof stage.reused !== "boolean") return undefined;
  if (typeof stage.ocxVersion !== "string" || !stage.ocxVersion || stage.ocxVersion.length > 32) return undefined;
  if (typeof stage.bunVersion !== "string" || !stage.bunVersion || stage.bunVersion.length > 32) return undefined;
  return {
    requestBytes: stage.requestBytes as number | null,
    sent: stage.sent,
    upstreamFrames: stage.upstreamFrames as number,
    controlFrames: stage.controlFrames as number,
    relayedEvents: stage.relayedEvents as number,
    firstFrameMs: stage.firstFrameMs as number | null,
    firstResponseMs: firstResponseMs as number | null,
    elapsedMs: stage.elapsedMs as number | null,
    pings: stage.pings as number,
    pongs: stage.pongs as number,
    closeCode: stage.closeCode as number | null,
    reused: stage.reused,
    ocxVersion: stage.ocxVersion,
    bunVersion: stage.bunVersion,
    // #6740 fields are newer than the record: absent or malformed values read as unobserved
    // rather than costing the row the rest of its stage evidence.
    terminalEvent: typeof stage.terminalEvent === "string" && Object.hasOwn(CODEX_WS_TERMINAL_EVENT_NAMES, stage.terminalEvent)
      ? stage.terminalEvent as CodexWsTerminalEvent
      : null,
    terminalErrorStatus: typeof stage.terminalErrorStatus === "number" && Number.isInteger(stage.terminalErrorStatus)
      && stage.terminalErrorStatus >= 100 && stage.terminalErrorStatus <= 599
      ? stage.terminalErrorStatus
      : null,
  };
}

/**
 * Pairing rule for reasoning diagnostics, shared with the live request-log capture path:
 * a non-empty string, a non-negative finite number, or a boolean only for
 * `reasoning.enabled`. The field name itself is validated separately at capture time;
 * persisted rows may carry legacy field names, so this checks only the value shape.
 */
export function isValidReasoningWireValue(
  wireField: unknown,
  wireValue: unknown,
): wireValue is string | number | boolean {
  return (typeof wireValue === "string" && wireValue.length > 0)
    || (typeof wireValue === "number" && Number.isFinite(wireValue) && wireValue >= 0)
    || (wireField === "reasoning.enabled" && typeof wireValue === "boolean");
}

export function normalizedAttempts(raw: unknown): PersistedUsageAttempt[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(normalizeUsageAttempt)
    .filter((attempt): attempt is PersistedUsageAttempt => attempt !== null);
}

const MAX_METADATA_STRING_LEN = 64;
function capMetadataString(s: string): string {
  return s.length > MAX_METADATA_STRING_LEN ? s.slice(0, MAX_METADATA_STRING_LEN) : s;
}

/** Served and resolved models on a row use the shared model-identity bound (src/lib/model-identity.ts). */
export function sanitizeServedModel(value: unknown): string | undefined {
  return boundedModelIdentity(value);
}

/** The identity fields that decide whether a response model is ocx's own echo. */
export interface ServedModelEchoSource {
  provider?: string;
  model?: string;
  wireModel?: string;
  requestedAlias?: string;
  requestedModel?: string;
  /** Client-facing selector this proxy wrote into `response.model` (Anthropic routes keep it). */
  responseModelEcho?: string;
}

/**
 * True when `served` is the client's own selector echoed back rather than a model the upstream
 * reported. Anthropic routes answer with the Codex-facing selector (`anthropic/claude-opus-5-5`),
 * and recording that as the served model painted every such row as rerouted. A value equal to
 * the wire model is never an echo. On adapter paths the upstream's real model is not observable
 * at all, so this only removes a false signal; passthrough `openai-model` observations are kept.
 */
export function isClientSelectorEcho(source: ServedModelEchoSource, served: string | undefined): boolean {
  if (served === undefined) return false;
  const wire = source.wireModel ?? source.model;
  if (served === wire) return false;
  return served === source.responseModelEcho
    || served === source.requestedAlias
    || served === source.requestedModel
    || (source.provider !== undefined && wire !== undefined && served === `${source.provider}/${wire}`);
}

/** Record a response-body model as the served model when it is a real upstream observation. */
export function recordObservedServedModel(
  target: ServedModelEchoSource & { servedModel?: string; resolvedModel?: string; preserveResolvedModelFromRoute?: boolean; attempts?: unknown },
  value: unknown,
): void {
  const servedModel = knownModelIdentity(value, routeKnownModels(target), target.provider);
  if (!servedModel || isClientSelectorEcho(target, servedModel)) return;
  target.servedModel = servedModel;
  if (!target.preserveResolvedModelFromRoute) target.resolvedModel = servedModel;
}

/**
 * Model ids a row's own route already names, which an upstream-reported served or resolved model
 * must equal to be recorded: the routed model (also without its provider prefix), the wire model,
 * the requested model and alias, and each attempt's target. The bundled Codex catalog is checked
 * by {@link knownModelIdentity} itself.
 */
export function routeKnownModels(source: ServedModelEchoSource & { attempts?: unknown }): string[] {
  const known: string[] = [];
  const add = (value: unknown) => { if (typeof value === "string" && value) known.push(value); };
  add(source.model);
  if (typeof source.model === "string" && source.model.includes("/")) add(source.model.slice(source.model.indexOf("/") + 1));
  add(source.wireModel);
  add(source.requestedModel);
  add(source.requestedAlias);
  if (Array.isArray(source.attempts)) {
    for (const attempt of source.attempts as unknown[]) {
      if (attempt && typeof attempt === "object") {
        add((attempt as { model?: unknown }).model);
        add((attempt as { wireModel?: unknown }).wireModel);
      }
    }
  }
  return known;
}

/**
 * Model identity fields for a log row. The served model is sanitized, and a resolvedModel that
 * only echoed a dropped served model is dropped with it, so the rejected value cannot survive
 * under the other name. A client-selector echo is dropped the same way, which also repairs
 * rows persisted before the echo was filtered at capture. Both are kept only when they equal a
 * model id the row's route already names (or the bundled catalog pins); see {@link knownModelIdentity}.
 */
export function modelIdentityLogFields(source: ServedModelEchoSource & { resolvedModel?: string; servedModel?: unknown; attempts?: unknown }): {
  resolvedModel?: string; servedModel?: string; wireModel?: string;
} {
  const known = routeKnownModels(source);
  const sanitized = knownModelIdentity(source.servedModel, known, source.provider);
  const servedModel = isClientSelectorEcho(source, sanitized) ? undefined : sanitized;
  // The resolved model passes the same validator on its own; it also leaves with a dropped served echo.
  const resolvedModel = source.servedModel !== undefined && source.resolvedModel === source.servedModel && !servedModel
    ? undefined : knownModelIdentity(source.resolvedModel, known, source.provider);
  return {
    ...(resolvedModel ? { resolvedModel } : {}),
    ...(servedModel ? { servedModel } : {}),
    ...(source.wireModel ? { wireModel: source.wireModel } : {}),
  };
}

/** Test seam: the normalization branch old rows take is worth asserting directly. */
export function normalizeUsageEntryForTest(entry: PersistedUsageEntry): PersistedUsageEntry {
  return normalizeUsageEntry(entry);
}

export function normalizeUsageEntry(entry: PersistedUsageEntry): PersistedUsageEntry {
  const attempts = normalizedAttempts(entry.attempts);
  const droppedAttempts = normalizeDroppedAttempts(entry.droppedAttempts);
  const tierOutcome = entry.tierOutcome ? normalizeAttemptTierOutcome(entry.tierOutcome) : undefined;
  const callerServiceTier = sanitizeLogMetadataString(entry.callerServiceTier);
  const responseServiceTier = boundedServiceTier(entry.responseServiceTier);
  const shadowCallRewrittenFrom = sanitizeLogMetadataString(entry.shadowCallRewrittenFrom);
  const { servedModel, resolvedModel } = modelIdentityLogFields(entry);
  const claudeCompatibility = normalizeClaudeCompatibilityUsageLog(entry.claudeCompatibility);
  const transportPhase = isKnownTransportPhase(entry.transportPhase) ? entry.transportPhase : undefined;
  const terminalSource = isKnownTerminalSource(entry.terminalSource) ? entry.terminalSource : undefined;
  const affinity = isKnownAffinityMove(entry.affinity) ? entry.affinity : undefined;
  // A reason without a move describes nothing, so it is only kept alongside one.
  const affinityReason = affinity !== undefined && isKnownAffinityReason(entry.affinityReason)
    ? entry.affinityReason
    : undefined;
  const cacheAffinity = isKnownCacheAffinity(entry.cacheAffinity) ? entry.cacheAffinity : undefined;
  const cacheAffinityReason = cacheAffinity !== undefined && isKnownCacheAffinityReason(entry.cacheAffinityReason)
    ? entry.cacheAffinityReason
    : undefined;
  const conversationStateScrub = typeof entry.conversationStateScrub === "string"
    && KNOWN_CONVERSATION_STATE_SCRUBS.has(entry.conversationStateScrub)
    ? entry.conversationStateScrub
    : undefined;
  const routeDecision = entry.routeDecision
    ? normalizeRouteDecisionTrace(entry.routeDecision)
    : undefined;
  const jevDecision = normalizePersistedJevDecision(entry.jevDecision);
  const spend = normalizeRequestSpend(entry.spend);
  const priceReferenceSnapshot = normalizePriceReferenceSnapshot(entry.priceReferenceSnapshot);
  const protocolTrace = parseProtocolTraceV1(entry.protocolTrace);
  const normalized: PersistedUsageEntry = {
    requestId: entry.requestId,
    ...requestKindField(entry.requestKind),
    ...(isKnownClassifierStage(entry.classifierStage) ? { classifierStage: entry.classifierStage } : {}),
    ...(Object.hasOwn(entry, "client") ? { client: normalizeRecordedClient(entry.client) ?? "unknown" } : {}), ...clientNameField(entry.clientName),
    ...(isLogicalRequestId(entry.logicalRequestId) ? { logicalRequestId: entry.logicalRequestId } : {}),
    timestamp: entry.timestamp,
    provider: entry.provider,
    model: entry.model,
    ...(isKnownUsageSurface(entry.surface) ? { surface: entry.surface } : {}),
    ...(typeof entry.apiKeyId === "string" && entry.apiKeyId.trim()
      // Deliberately NOT capped. `capMetadataString` protects free-form metadata
      // from unbounded growth, but this is a lookup key: truncating it makes the
      // persisted id stop matching the configured one, and the rollup silently
      // reports zero for a key that is very much in use.
      ? { apiKeyId: entry.apiKeyId }
      : {}),
    ...(isKnownAdmissionKind(entry.admissionKind) ? { admissionKind: entry.admissionKind } : {}),
    ...(typeof entry.routedProvider === "string" && entry.routedProvider ? { routedProvider: entry.routedProvider } : {}),
    ...(isKnownInboundProtocol(entry.inboundProtocol) ? { inboundProtocol: entry.inboundProtocol } : {}),
    ...linkLogField(entry.link),
    ...(isCodexUsageAccountLogLabel(entry.accountLogLabel)
      ? { accountLogLabel: entry.accountLogLabel }
      : {}),
    ...(isAnthropicAccountTag(entry.accountTag) ? { accountTag: entry.accountTag } : {}),
    ...(typeof entry.conversationId === "string" && entry.conversationId.trim()
      ? { conversationId: entry.conversationId.trim().slice(0, 128) }
      : {}),
    ...(resolvedModel ? { resolvedModel } : {}),
    ...(servedModel ? { servedModel } : {}),
    ...(entry.wireModel ? { wireModel: entry.wireModel } : {}),
    ...daybreakProgramFields(entry),
    ...(typeof entry.requestedModel === "string" && entry.requestedModel
      ? { requestedModel: encodePersistedRequestedModel(entry.requestedModel) }
      : {}),
    ...(shadowCallRewrittenFrom ? { shadowCallRewrittenFrom } : {}),
    ...(typeof entry.requestedEffort === "string" && entry.requestedEffort
      ? { requestedEffort: capMetadataString(entry.requestedEffort) }
      : {}),
    ...(typeof entry.effectiveEffort === "string" && entry.effectiveEffort
      ? { effectiveEffort: capMetadataString(entry.effectiveEffort) }
      : {}),
    ...(typeof entry.reasoningWireField === "string" && entry.reasoningWireField
      ? { reasoningWireField: capMetadataString(entry.reasoningWireField) }
      : {}),
    ...(isValidReasoningWireValue(entry.reasoningWireField, entry.reasoningWireValue)
      ? typeof entry.reasoningWireValue === "string"
        ? { reasoningWireValue: capMetadataString(entry.reasoningWireValue) }
        : { reasoningWireValue: entry.reasoningWireValue }
      : {}),
    ...(callerServiceTier ? { callerServiceTier } : {}),
    ...(typeof entry.requestedServiceTier === "string" && entry.requestedServiceTier
      ? { requestedServiceTier: capMetadataString(entry.requestedServiceTier) }
      : {}),
    ...(typeof entry.requestedSpeedLabel === "string" && entry.requestedSpeedLabel
      ? { requestedSpeedLabel: capMetadataString(entry.requestedSpeedLabel) }
      : {}),
    ...(typeof entry.configuredServiceTier === "string" && entry.configuredServiceTier
      ? { configuredServiceTier: capMetadataString(entry.configuredServiceTier) }
      : {}),
    ...(typeof entry.configuredSpeedLabel === "string" && entry.configuredSpeedLabel
      ? { configuredSpeedLabel: capMetadataString(entry.configuredSpeedLabel) }
      : {}),
    ...(typeof entry.modelSupportsServiceTier === "boolean"
      ? { modelSupportsServiceTier: entry.modelSupportsServiceTier }
      : {}),
    ...(responseServiceTier ? { responseServiceTier } : {}),
    ...(tierOutcome ? { tierOutcome } : {}),
    ...inferenceProviderField(entry),
    status: entry.status,
    durationMs: entry.durationMs,
    ...(isNonNegativeFiniteNumber(entry.firstOutputMs)
      ? { firstOutputMs: entry.firstOutputMs }
      : {}),
    ...(isNonNegativeFiniteNumber(entry.genStartMs) && isNonNegativeFiniteNumber(entry.lastOutputMs)
      && entry.lastOutputMs >= entry.genStartMs
      ? { genStartMs: entry.genStartMs, lastOutputMs: entry.lastOutputMs }
      : {}),
    usageStatus: entry.usageStatus,
    ...(entry.usage ? { usage: normalizeUsageValue(entry.usage) } : {}),
    ...(typeof entry.totalTokens === "number" ? { totalTokens: entry.totalTokens } : {}),
    ...(Array.isArray(entry.attempts) ? { attempts } : {}),
    ...(droppedAttempts.length ? { droppedAttempts } : {}),
    ...(entry.attemptNormalizationDropped === true
      && Object.prototype.propertyIsEnumerable.call(entry, "attemptNormalizationDropped")
      ? { attemptNormalizationDropped: true } : {}),
    ...(spend ? { spend } : {}),
    ...(priceReferenceSnapshot ? { priceReferenceSnapshot } : {}),
    ...(isKnownCacheTelemetryProvenance(entry.cacheProvenance)
      ? { cacheProvenance: entry.cacheProvenance }
      : {}),
    ...(transportPhase ? { transportPhase } : {}),
    ...(terminalSource ? { terminalSource } : {}),
    ...(affinity ? { affinity } : {}),
    ...(affinityReason ? { affinityReason } : {}),
    ...(cacheAffinity ? { cacheAffinity } : {}),
    ...(cacheAffinityReason ? { cacheAffinityReason } : {}),
    ...(conversationStateScrub ? { conversationStateScrub } : {}),
    // Closed code, classified condition and numeric reset only; upstream text is never kept.
    ...errorDetailFor(entry),
    // Validated rather than copied on truthiness, like the inbound protocol and transport phase
    // above. Harmless while these were only rendered; not harmless once the terminal status is
    // a grouping-key slot, because the string is assembled from an upstream frame.
    ...(isRequestTerminalStatus(entry.terminalStatus) ? { terminalStatus: entry.terminalStatus } : {}),
    ...(isRequestCloseReason(entry.closeReason) ? { closeReason: entry.closeReason } : {}),
    ...(routeDecision ? { routeDecision } : {}),
    ...(jevDecision ? { jevDecision } : {}),
    ...(claudeCompatibility ? { claudeCompatibility } : {}),
    ...(protocolTrace ? { protocolTrace } : {}),
    ...requestBodyField(entry.requestBody), ...clientDeliveryField(entry.clientDelivery),
    ...normalizeRequestFailureAttribution(entry),
  };
  if (normalized.attemptNormalizationDropped !== true && (entry.attemptNormalizationDropped === true
    || (Array.isArray(entry.attempts) && attempts.length < entry.attempts.length))) {
    // Preserve the read-time loss signal without changing legacy ledger serialization.
    Object.defineProperty(normalized, "attemptNormalizationDropped", { value: true, enumerable: false });
  }
  return normalized;
}

// Bound hot-path filesystem hardening to once per second while ensuring an external mode
// widening cannot suppress write-triggered repair for the lifetime of the process.
