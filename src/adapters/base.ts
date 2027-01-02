import type { AdapterEvent, OcxParsedRequest } from "../types";
import type { TranslatorBudget } from "../lib/translator-budget";
import type { RequestExecutionBudget } from "../lib/request-execution-budget";
import type { AttemptRecoveryKind, AttemptRecoveryWithheld } from "../usage/log";
import type { AdapterTierMetadata } from "../providers/fastwire";
import type { OutboundBodyFacts } from "../responses/outbound-body-facts";
import type { ProviderRequestSlot } from "../providers/request-pacing";

/** Metadata about the caller's incoming request, for auth-forwarding adapters. */
export interface IncomingMeta {
  headers: Headers;
  /** Client ingress transport, carried from the Responses bridge. */
  inboundTransport?: "websocket";
  /** Internal ACP refusal signal from the original HTTP turn. */
  agyAcpUnattendedHttpTurn?: boolean;
  /** Canonical routed provider identity for provider-specific wire fields. */
  providerName?: string;
  /** Trusted caller has durable structural replay ownership for earlier completed tools. */
  completedToolBlocks?: boolean;
  translatorBudget: TranslatorBudget;
  abortSignal?: AbortSignal;
  /** Settle custody of tool calls only when their response body ends or is cancelled. */
  onToolResponse?: (ids: readonly string[], finish: (delivered: boolean) => void) => void;
  /** Lease acquired before the response is committed; the physical send transfers it to its body. */
  pacingSlot?: ProviderRequestSlot;
  /** Internal queued rebuild already owns the outer provider fetch admission. */
  dispatchPacingHeld?: boolean;
  /** Combo children must surface a pre-output refusal so the selector can try the next target. */
  comboAttempt?: boolean;
  /** Subagent fallback selected this route (request-prepare records the decision). */
  subagentFallback?: boolean;
  /** A combo's internal decision call (JEV) dispatched this turn. */
  internalDecisionCall?: boolean;
  policyRoute?: boolean;
  /** Provider-scoped fetch prepared by the Responses router. */
  providerFetch?: typeof globalThis.fetch;
  /** Synchronous selection fence for adapter-owned sends; call after async setup, before dispatch. */
  beforePhysicalSend?: () => void;
  /** Recheck credential authority without recording a physical dispatch. */
  beforeCredentialSend?: () => void;
  /** Router-owned receipt at the guarded provider executor's physical dispatch boundary. */
  onGuardedDispatch?: () => void;
  /** Image-normalization ladder bias for upstream-413 tightened retries: every image starts one tier lower. */
  imageTierBias?: number;
  /** The enclosing request's send budget, for adapters that own their upstream transport. */
  sendBudget?: RequestExecutionBudget;
  /** Physical-send observations for runTurn adapters. */
  onPhysicalSend?: (send: { ordinal: number; recovery?: AttemptRecoveryKind }) => void;
  /** Buffered until physical dispatch for adapters that report their own sends. */
  onReasoningLog?: (log: AdapterReasoningLog | undefined) => void;
  /** Recovery refusals for runTurn adapters. */
  onRecoveryWithheld?: (withheld: { reason: AttemptRecoveryWithheld }) => void;
}

export interface AdapterStreamContext {
  providerPersistent?: OcxParsedRequest["_providerPersistent"];
  /** Per-exchange authority: this parser feeds a bridge with signed structural output IDs. */
  completedToolBlocks?: boolean;
}

export interface ProviderAdapter {
  name: string;

  /** This adapter reports every physical inference send, including its first, through `IncomingMeta.onPhysicalSend`. */
  reportsPhysicalSends?: boolean;

  /** Upper bound on physical sends for one hosted-tool model iteration. */
  hostedIterationSendLimit?: number;

  // Convert an already-read provider HTTP error into client-safe text. This hook must be pure and return
  // fully redacted output: callers may pass untrusted provider headers and payload text.
  formatErrorBody?(status: number, headers: Headers, payloadText: string): string;

  // Build the upstream request. May be async: adapters that resolve a short-lived credential (e.g. Vertex
  // AI ADC token) return a Promise.
  buildRequest(parsed: OcxParsedRequest, incoming: IncomingMeta): AdapterRequest | Promise<AdapterRequest>;

  /** Decide, BEFORE any request is built or sent, that this turn has nothing to ask upstream. */
  localTerminal?(parsed: OcxParsedRequest): AdapterLocalTerminal | undefined;

  fetchResponse?(request: AdapterRequest, ctx?: AdapterFetchContext): Promise<Response>;

  parseStream(
    response: Response,
    budget: TranslatorBudget,
    tierMetadata?: AdapterTierMetadata,
    streamContext?: AdapterStreamContext,
  ): AsyncGenerator<AdapterEvent>;
  parseResponse?(
    response: Response,
    budget: TranslatorBudget,
    tierMetadata?: AdapterTierMetadata,
  ): Promise<AdapterEvent[]>;
  runTurn?(
    parsed: OcxParsedRequest,
    incoming: IncomingMeta,
    emit: (event: AdapterEvent) => void,
  ): Promise<void>;

  /** Exact no-field observation for runTurn adapters, which expose no AdapterRequest object. */
  tierLogForRunTurn?(parsed: OcxParsedRequest): AdapterTierMetadata | undefined;
}

export type AdapterReasoningLog =
  | { effectiveEffort: "default"; wireField?: undefined; wireValue?: undefined }
  | { effectiveEffort: string; wireField: "reasoning.enabled"; wireValue: boolean }
  | { effectiveEffort: string; wireField: "thinking_budget"; wireValue: number }
  | {
      effectiveEffort: string;
      wireField: "reasoning_effort" | "reasoning.effort" | "thinking.type" | "output_config.effort" | "configuration_update" | "thinkingLevel" | "model" | "effort";
      wireValue: string;
    };

export interface AdapterRequest {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: string;
    /** Caller tool identities replaced by hosted tools in this exact build; empty clears prior builds. */
    hostedToolSubstitutions?: ReadonlyArray<{ name: string; namespace?: string; callType: string }>;
    /** Exact final wire model, captured before serialization for model-scoped transport gates. */
    outboundModelId?: string;
    /** The tier of this exact serialized body. Omission is Standard, an unverified body returns null. */
    outboundServiceTier?: (body: BodyInit | null | undefined) => string | undefined | null;
    /** Response-side facts of this exact serialized Responses body; undefined for any other text. */
    outboundBodyFacts?: (body: string) => OutboundBodyFacts | undefined;
    /** Exact top-level `previous_response_id` emitted on the wire, captured before serialization. */
    outboundPreviousResponseId?: string;
    /** Blue was explicit in the serialized request. This does not attest the upstream outcome. */
    outboundDaybreakBlue?: true;
    /** Final upstream wire names of custom tools lowered to functions while building this request. */
    convertedRoutedCustomToolNames?: ReadonlySet<string>;
    /** Native custom-tool wire names authorized for representation-only response repair. */
    routedCustomToolRepairNames?: ReadonlySet<string>;
    /** Client tool-search names actually lowered to upstream function calls for this request. */
    convertedRoutedToolSearchNames?: ReadonlySet<string>;
    /** Upstream-only aliases for namespace tools flattened in this request. */
    convertedRoutedNamespaceToolAliases?: ReadonlyMap<string, { namespace: string; name: string; kind: "function" | "custom" }>;
    /** Request-declared collaboration child names eligible for plaintext-v2 alias restoration. */
    plaintextV2AgentMessageToolNames?: ReadonlySet<string>;
    /** Collaboration message-tool names actually rewritten to fixed aliases in this request. */
    plaintextV2AgentMessageAliasedToolNames?: ReadonlySet<string>;
    /** Upstream-only <=64-char aliases for Meta Muse tool names rewritten in this request. */
    convertedMuseToolNameAliases?: ReadonlyMap<string, string>;
    /** Releases observation of a serialized request body after its final fetch attempt settles. */
    releaseBodyObservation?: () => void;
    /** Exact reasoning parameter emitted by the adapter, for request-log diagnostics only. */
    reasoningLog?: AdapterReasoningLog;
    /** Exact tier outcome seeded after this adapter serialized the outbound request. */
    tierLog?: AdapterTierMetadata;
    usageLog?: {
      inputTokens?: number;
      estimated?: boolean;
    };
}

export interface AdapterFetchContext {
  onReasoningLog?: IncomingMeta["onReasoningLog"];
  /** Kiro may hand a pooled refusal to the outer account rotator before same-account retry. */
  kiroPreferAccountFailover?: boolean;
  /** Remains attached to the returned response body after the response headers arrive. */
  abortSignal?: AbortSignal;
  /** Response-header deadline per attempt; non-positive disables it. Body cancellation stays linked. */
  timeoutMs?: number;
  /** Return final non-2xx responses untouched so the caller can own the error-body read. */
  returnRawErrors?: boolean;
  /** Upper bound on sends within this call. At 1 the adapter neither retries nor repairs. */
  maxAttempts?: number;
  /** Whether the upstream response will be consumed as a stream; adapters may select low-latency transport settings. */
  stream?: boolean;
  /** Custom fetch executor to use for physical upstream network requests (defaults to globalThis.fetch). */
  executor?: typeof globalThis.fetch;
  /** The logical request's send budget. */
  sendBudget?: RequestExecutionBudget;
  /** Observes every physical upstream send this adapter makes, including its own inner retries. */
  onPhysicalSend?: (send: { ordinal: number; recovery?: AttemptRecoveryKind }) => void;
  /** Observes a recovery this adapter was ready to make and did not, because the send budget refused the dispatch. */
  onRecoveryWithheld?: (withheld: { reason: AttemptRecoveryWithheld }) => void;
}

/** An adapter's decision that a turn needs no upstream inference at all. */
interface AdapterLocalTerminal {
  reason: string;
}
