import { createTranslatorBudget, isTranslatorBudgetExceededError, type TranslatorBudget } from "../lib/translator-budget";
import { escapeMemoryCitationMentions, type CitationMarkerFilter, type MemoryCitationEscaper } from "../responses/citation-markers";
import type { ProgressiveFreeformInputReader } from "../responses/progressive-freeform-input";
import type {
  AdapterEvent, OcxMessagePhase, OcxProviderContinuationState, OcxProviderOpaqueToolCallMetadata,
  OcxReasoningReplayScopeRef, OcxUsage,
} from "../types";
import { attemptDeliveryRecorder, classifyRelayedResponseEvent } from "../usage/attempt-delivery";
import { emptyChunks, ownedBudgetAbandonedMs, uuid, type OutputItem, type StringChunks } from "./internal";
import { createMaxOutputCompletion, type MaxOutputCompletionOptions } from "./max-output-completion";
import { bytesOf, createOutputLedger } from "./output-ledger";

function sseEvent(name: string, data: Record<string, unknown>): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

export type ResponsesTerminalStatus = "completed" | "failed" | "incomplete";

type OutputKind = "message" | "reasoning" | "function_call" | "custom_tool_call" | "tool_search_call";

export type SseOptions = MaxOutputCompletionOptions & {
  responseId?: string;
  proxyErrorContext?: object;
  /** Trusted structural grouping only; never provider state or execution authority. */
  outputItemIds?: { next(kind: OutputKind): string };

  stallTimeoutSec?: number;
  /**
   * The upstream is local infrastructure (loopback / private / `.local` / `.lan`); an unset
   * `stallTimeoutSec` then resolves to disabled so a slow local model is not cut mid-turn.
   * Wire keep-alives still re-arm the client's idle clock either way.
   */
  localUpstream?: boolean;
  hideThinkingSummary?: boolean;
  /** Internal Chat delivery override for raw reasoning only; summaries keep their policy. */
  chatRawReasoningVisible?: boolean;
  /** Provider policy: suppress raw content-channel reasoning, keep provider-authored summaries. */
  hideRawReasoning?: boolean;
  /** Opt-in verbatim raw reasoning on the summary channel for Chat-to-Responses clients. */
  rawReasoningAsSummary?: boolean;
  /**
   * Remote compaction v2 turn: accumulate all assistant text and, on done, emit ONE synthetic
   * `{type:"compaction", encrypted_content:"ocx1:"+base64(text)}` output item before
   * response.completed — codex-rs collect_compaction_output requires exactly one.
   */
  compaction?: boolean;
  compactionRetention?: { encode(summary: string): string; commit(): void };
  /** One-shot: first non-empty text/thinking/raw-reasoning/tool-input delta observed. */
  onFirstOutput?: () => void;
  onDeliveredItem?: (item: unknown) => void;
  onTerminal?: (status: ResponsesTerminalStatus) => void;
  onCompletedResponse?: (response: Record<string, unknown>, providerState?: OcxProviderContinuationState) => void;
  /** Report original usage so synthetic zero defaults on the wire never count as measured usage. */
  onUsage?: (usage: OcxUsage | undefined) => void;
  /** Request-visible tool names. Required for client calls when enforcement is explicitly enabled. */
  declaredToolNames?: ReadonlySet<string>;
  /** Bare custom declarations; unlike freeformToolNames, excludes foreign namespace children. */
  bareCustomToolNames?: ReadonlySet<string>;
  /**
   * Enforce by default with a catalog. Explicit true also refuses calls without a catalog.
   * Chat and Anthropic disable enforcement but still need the catalog to normalize names.
   */
  enforceDeclaredToolNames?: boolean;
  comboAttempt?: boolean;
  /**
   * Escape a quoted `<oai-mem-citation>` tag in visible text (default true). The Codex client
   * parses the tag and hides the rest of the answer; Chat Completions and Messages deliveries,
   * whose clients never parse it, pass false so their text stays byte-for-byte.
   */
  escapeMemoryCitationTags?: boolean;
  /**
   * Deliver a non-retryable upstream refusal as `response.failed` with a terminal-refusal code
   * instead of `response.incomplete` (see `./terminal-refusal`). Set only for the Responses
   * inbound wire: the chat and Anthropic encoders read the incomplete to report a filter stop.
   */
  terminalRefusalAsFailed?: boolean;
  /** Declared parameter schema per tool name; repairs integral-float integer args. */
  toolParameterSchemas?: ReadonlyMap<string, Record<string, unknown>>;
  /**
   * Codex resets its idle timer on typed events only. Strict clients that reject
   * unknown event types can opt into comment heartbeats for byte-level timers.
   */
  heartbeatStyle?: "typed" | "comment";
  translatorBudget?: TranslatorBudget;
  /** Scope provider call IDs to one conversation. */
  replayCacheScope?: OcxReasoningReplayScopeRef;
  /**
   * Test seam for the wire/stall beat loop. Production omits this and uses the
   * global timers; injecting here must not change scheduling semantics.
   */
  timers?: {
    setInterval: (handler: () => void, ms: number) => unknown;
    clearInterval: (id: unknown) => void;
  };
};

export class SseState {
  private readonly encoder = new TextEncoder();
  private readonly ownsBudget: boolean;
  private readonly ownedWatchdog;
  private readonly delivery;
  private readonly responseId;
  private readonly createdAt;
  private readonly heartbeatFrame;
  private terminalReported = false;
  private firstOutputReported = false;
  private seq = 0;
  controller!: ReadableStreamDefaultController<Uint8Array>;
  closed = false;
  clientCancelled = false;
  terminated = false;
  private wireActivity = false;
  emittedFrames = 0;
  outputIndex = 0;
  compaction = emptyChunks();
  readonly budget;
  readonly ledger;
  readonly proxyIncompleteContext;
  readonly maxOutputCompletion;
  readonly escapeTags;
  readonly replayCacheScope;
  currentMsg: {
    itemId: string;
    outputIndex: number;
    text: StringChunks;
    citationFilter: CitationMarkerFilter;
    memoryCitationEscaper: MemoryCitationEscaper;
    /** Bytes the escaper currently holds, charged to the translator budget. */
    heldBytes: number;
    phase?: OcxMessagePhase;
  } | null = null;
  currentToolCall: {
    itemId: string;
    outputIndex: number;
    callId: string;
    name: string;
    args: string;
    argsBytes: number;
    namespace?: string;
    freeform?: boolean;
    toolSearch?: boolean;
    inputEmitted?: string;
    freeformReader?: ProgressiveFreeformInputReader;
    codeModeHelperName?: string;
    providerMetadata?: OcxProviderOpaqueToolCallMetadata;
  } | null = null;

  constructor(
    private readonly modelId: string,
    readonly options: SseOptions,
    private readonly terminateForTranslatorOverflow: (error: unknown) => void,
  ) {
    this.escapeTags = options.escapeMemoryCitationTags !== false;
    this.proxyIncompleteContext = options.proxyErrorContext ?? {};
    this.replayCacheScope = options.replayCacheScope;
    this.maxOutputCompletion = createMaxOutputCompletion(options);
    this.ownsBudget = !options.translatorBudget;
    this.budget = options.translatorBudget ?? createTranslatorBudget();
    this.ledger = createOutputLedger(this.budget);
    this.delivery = attemptDeliveryRecorder(options.translatorBudget);
    this.ownedWatchdog = this.ownsBudget
      ? setTimeout(() => this.disposeOwnedBudget(), ownedBudgetAbandonedMs)
      : undefined;
    this.ownedWatchdog?.unref?.();
    this.responseId = options.responseId ?? `resp_${uuid()}`;
    this.createdAt = Math.floor(Date.now() / 1000);

    this.heartbeatFrame = options.heartbeatStyle === "comment"
      ? this.encoder.encode(': opencodex heartbeat\n\n')
      : this.encoder.encode('event: response.heartbeat\ndata: {"type":"response.heartbeat"}\n\n');
  }

  escapeVisibleTags(text: string) {
    return this.escapeTags ? escapeMemoryCitationMentions(text) : text;
  }

  outputItemId(kind: OutputKind, prefix: string) {
    return this.options.outputItemIds?.next(kind) ?? `${prefix}_${uuid()}`;
  }

  responseSnapshot(status: string, output: OutputItem[], endTurn?: boolean) {
    return {
      id: this.responseId, object: "response", created_at: this.createdAt,
      status, model: this.modelId, output, usage: null,
      ...(endTurn !== undefined ? { end_turn: endTurn } : {}),
    };
  }

  clearOwnedWatchdog() {
    if (this.ownedWatchdog !== undefined) clearTimeout(this.ownedWatchdog);
  }

  disposeOwnedBudget() {
    if (this.ownsBudget) this.budget.dispose();
  }

  reportTerminal(status: ResponsesTerminalStatus) {
    if (this.terminalReported || this.clientCancelled || this.closed) return;
    this.terminalReported = true;
    try { this.options.onTerminal?.(status); } catch { /* terminal metrics must not break the stream */ }
    this.clearOwnedWatchdog();
  }

  reportFirstOutput(event: AdapterEvent) {
    if (this.firstOutputReported) return;
    const nonEmpty = event.type === "text_delta"
      ? event.text.length > 0
      : event.type === "thinking_delta"
        ? event.thinking.length > 0
        : event.type === "reasoning_raw_delta"
          ? event.text.length > 0
          : event.type === "tool_call_delta"
            ? event.arguments.length > 0
            : false;
    if (!nonEmpty) return;
    this.firstOutputReported = true;
    try { this.options.onFirstOutput?.(); } catch { /* metrics must not break the stream */ }
  }

  private enqueue(text: string) {
    const bytes = bytesOf(text);
    const reservation = this.budget.reserveTransient(bytes, { kind: "live_transient" });
    const frame = this.encoder.encode(text);
    reservation.commitRetained();
    this.controller.enqueue(frame);
    this.budget.releaseRetained(bytes, { kind: "live_transient" });
    this.emittedFrames++;
  }

  emit(name: string, data: Record<string, unknown>) {
    if (this.closed) return;
    this.wireActivity = true;
    try {
      this.enqueue(sseEvent(name, { type: name, sequence_number: this.seq++, ...data }));
      if (name === "response.output_item.done") this.options.onDeliveredItem?.(data.item);
      this.delivery?.noteRelayedEvent(classifyRelayedResponseEvent(name, data));
    } catch (error) {
      if (isTranslatorBudgetExceededError(error)) return this.terminateForTranslatorOverflow(error);
      this.closed = true;
      this.disposeOwnedBudget();
    }
  }

  emitDone() {
    if (this.closed) return;
    try {
      this.enqueue("data: [DONE]\n\n");
    } catch (error) {
      if (isTranslatorBudgetExceededError(error)) return this.terminateForTranslatorOverflow(error);
      this.closed = true;
    }
  }

  emitOverflow(response: Record<string, unknown>) {
    const frame = sseEvent("response.failed", { type: "response.failed", sequence_number: this.seq++, response });
    try {
      this.controller.enqueue(this.encoder.encode(frame));
      this.controller.enqueue(this.encoder.encode("data: [DONE]\n\n"));
      this.emittedFrames += 2;
    } catch {
      /* client already tore down the stream */
    }
  }

  heartbeat() {
    if (this.wireActivity) {
      this.wireActivity = false;
      return;
    }
    try {
      this.controller.enqueue(this.heartbeatFrame);
      this.emittedFrames++;
    } catch {
      this.closed = true;
      this.disposeOwnedBudget();
    }
  }

  close() {
    try { this.controller.close(); } catch { /* already closed */ }
    this.closed = true;
    this.disposeOwnedBudget();
  }
}
