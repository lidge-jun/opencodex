import { hasProxyErrorMessage, hasProxyIncomplete } from "../lib/client-error-body";
import { decodeServerSentEvents, type ServerSentEvent } from "../lib/sse-decoder";
import {
  isTranslatorBudgetExceededError,
  type TranslatorBudget,
  type TranslatorTransientReservation,
} from "../lib/translator-budget";
import { createChatRefusalLedger } from "./chat-refusal-ledger";
import { ChatToolCallLedger } from "./chat-tool-call-ledger";
import type { FailureVerdictSink } from "./failure-verdict";
import {
  chatCompletionsFailedResponse,
  chatCompletionsIncompleteOutcome,
  chatCompletionsStreamErrorPayload,
  isChatCompletionsStreamError,
  type ChatCompletionsStreamFailure,
} from "./outbound-errors";
import { chatCompletionsUsage, chunkBase, completionId, dataFrame, isRec, type Rec } from "./outbound-wire";
import { ChatIdleKeepalive } from "./idle-keepalive";
import { reasoningDetailEntriesForItem } from "./reasoning-details";

const INFERRED_TERMINAL_EVENTS = new Set(["response.completed", "response.incomplete", "response.failed"]);

export interface StreamOptions {
  translatorBudget: TranslatorBudget;
  failureVerdictSink?: FailureVerdictSink;
  proxyErrorContext?: object;
  /** The client set `stream_options.include_usage`: a failed terminal's usage precedes its error frame. */
  includeUsage?: boolean;
}

interface StagedFrame {
  frame: Uint8Array;
  reservation: TranslatorTransientReservation;
}

export class ResponsesChatStream {
  private readonly encoder = new TextEncoder();
  private readonly id = completionId();
  private readonly created = Math.floor(Date.now() / 1000);
  private readonly keepalive: ChatIdleKeepalive;
  private readonly upstreamAbort = new AbortController();
  private readonly queuedLiveFrameBytes: number[] = [];
  private readonly budget: TranslatorBudget;
  private readonly iterator: AsyncGenerator<ServerSentEvent>;
  private readonly refusals: ReturnType<typeof createChatRefusalLedger>;
  private readonly tools: ChatToolCallLedger;
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private terminalBatch?: StagedFrame[];
  private serviceTier?: string;
  private terminated = false;
  private cancelled = false;
  private started = false;
  private failed = false;
  private emittedFrames = 0;
  private stepping = false;
  private decoderStarted = false;
  private nextReasoningDetailIndex = 0;

  constructor(
    private readonly upstream: ReadableStream<Uint8Array>,
    private readonly model: string,
    private readonly opts: StreamOptions,
  ) {
    this.budget = opts.translatorBudget;
    this.keepalive = new ChatIdleKeepalive(this.id, model, this.created);
    this.refusals = createChatRefusalLedger(this.budget);
    this.tools = new ChatToolCallLedger(this.budget, () => this.ensureRole(), delta => this.emitDelta(delta));
    this.iterator = decodeServerSentEvents(upstream, { signal: this.upstreamAbort.signal, translatorBudget: this.budget });
  }

  start(controller: ReadableStreamDefaultController<Uint8Array>): void {
    this.controller = controller;
  }

  private enqueue(frame: Uint8Array, reservation = this.budget.reserveTransient(frame.byteLength, { kind: "live_transient" })): void {
    this.controller.enqueue(frame);
    reservation.commitRetained();
    this.queuedLiveFrameBytes.push(frame.byteLength);
    this.emittedFrames++;
  }

  private releaseDeliveredFrame(): void {
    const bytes = this.queuedLiveFrameBytes.shift();
    if (bytes !== undefined) this.budget.releaseRetained(bytes, { kind: "live_transient" });
  }

  private emit(payload: Rec | "[DONE]"): void {
    if (this.failed) return;
    if (this.serviceTier !== undefined && isRec(payload) && Array.isArray(payload.choices)) {
      payload.service_tier = this.serviceTier;
    }
    const serialized = dataFrame(payload);
    this.keepalive.noteChunk();
    if (!this.terminalBatch) {
      this.enqueue(this.encoder.encode(serialized));
      return;
    }
    const stringReservation = this.budget.reserveTransient(Buffer.byteLength(serialized), { kind: "live_transient" });
    try {
      const frame = this.encoder.encode(serialized);
      const reservation = this.budget.reserveTransient(frame.byteLength, { kind: "live_transient" });
      this.terminalBatch.push({ frame, reservation });
    } finally {
      stringReservation.release();
    }
  }

  private emitDelta(delta: Rec): void {
    const frame = chunkBase(this.id, this.model, this.created);
    frame.choices = [{ index: 0, delta, finish_reason: null }];
    this.emit(frame);
  }

  private ensureRole(): void {
    if (this.started) return;
    this.started = true;
    this.emitDelta({ role: "assistant", content: "" });
  }

  private textDelta(field: "content" | "reasoning_content", text: unknown): void {
    if (typeof text !== "string" || !text) return;
    this.ensureRole();
    this.emitDelta({ [field]: text });
  }

  private emitReasoningDetails(item: Rec): void {
    const entries = reasoningDetailEntriesForItem(item, this.nextReasoningDetailIndex, this.budget);
    if (!entries.length) return;
    this.nextReasoningDetailIndex += entries.length;
    this.ensureRole();
    this.emitDelta({ reasoning_details: entries });
  }

  private finish(finishReason: string, response: Rec): void {
    if (this.terminated) return;
    this.refusals.snapshotRefusals(response);
    // Admit the entire terminal batch before exposing any of its frames.
    // Serialization and encoded bytes coexist and both count.
    const batch: StagedFrame[] = [];
    this.terminalBatch = batch;
    try {
      this.tools.flush();
      this.ensureRole();
      this.refusals.flush(refusal => this.emitDelta({ refusal }));
      const frame = chunkBase(this.id, this.model, this.created);
      frame.choices = [{ index: 0, delta: {}, finish_reason: finishReason }];
      if (response.usage) frame.usage = chatCompletionsUsage(response.usage);
      this.emit(frame);
      this.emit("[DONE]");
    } catch (error) {
      for (const staged of batch) staged.reservation.release();
      throw error;
    } finally {
      this.terminalBatch = undefined;
    }
    for (const staged of batch) this.enqueue(staged.frame, staged.reservation);
    this.terminated = true;
    this.refusals.release();
  }

  private fail(message: string, details?: ChatCompletionsStreamFailure, usage?: unknown): void {
    if (this.terminated) return;
    if (this.opts.includeUsage && isRec(usage)) {
      try {
        const frame = chunkBase(this.id, this.model, this.created);
        frame.usage = chatCompletionsUsage(usage);
        this.emit(frame);
      } catch { /* the error frame below still ends the stream */ }
    }
    this.terminated = true;
    this.failed = true;
    this.refusals.release();
    this.tools.close();
    this.upstreamAbort.abort(new Error("upstream chat translation failed"));
    try { void this.iterator.return(undefined).catch(() => {}); } catch { /* already closed */ }
    const { payload, bounded, verdict } = chatCompletionsStreamErrorPayload(message, details);
    try {
      const frame = this.encoder.encode(dataFrame(payload));
      // Fixed, bounded failures must survive even when decoder input fills the budget.
      if (bounded) {
        this.controller.enqueue(frame);
        this.emittedFrames++;
      } else this.enqueue(frame);
      const sink = this.opts.failureVerdictSink;
      if (sink) {
        sink.verdict = verdict;
        sink.contract = details?.contract;
        sink.proxyAuthored = details?.proxyAuthored;
        sink.replayVeto = details?.replayVeto;
      }
    } catch { /* controller may already be closed */ }
    // controller.error() can discard the already enqueued error frame.
    try { this.controller.close(); } catch { /* already closed */ }
  }

  private incomplete(response: Rec): void {
    const details = isRec(response.incomplete_details) ? response.incomplete_details : {};
    const outcome = chatCompletionsIncompleteOutcome(details.reason, details.message);
    if ("finishReason" in outcome) return this.finish(outcome.finishReason, response);
    const explicitVeto = response.retryable === false || details.retryable === false;
    this.fail(outcome.originalFailMessage, {
      contract: outcome.contract ?? "stream_incomplete",
      ...(outcome.code ? { code: outcome.code } : {}),
      ...(outcome.type ? { type: outcome.type } : {}),
      ...(outcome.status ? { status: outcome.status } : {}),
      ...(explicitVeto ? { replayVeto: "preserve_error" as const } : {}),
      proxyAuthored: hasProxyIncomplete(this.opts.proxyErrorContext ?? this.upstream, details.reason, details.message),
    }, response.usage);
  }

  private failedResponse(response: Rec): void {
    const error = isRec(response.error) ? response.error : {};
    const failure = chatCompletionsFailedResponse(error, response.retryable, undefined, this.opts.proxyErrorContext);
    this.fail(failure.message, {
      ...failure.details,
      proxyAuthored: hasProxyErrorMessage(this.opts.proxyErrorContext, failure.message, failure.details),
    }, response.usage);
  }

  private outputItem(data: Rec, done: boolean): void {
    const item = data.item;
    if (!isRec(item)) return;
    if (done || item.type === "message") this.refusals.outputItem(data, item);
    if (done && item.type === "reasoning") this.emitReasoningDetails(item);
    if (item.type !== "function_call") return;
    if (done) this.tools.done(item);
    else this.tools.added(item);
  }

  private handleFrame(eventName: string, data: Rec): void {
    const response = isRec(data.response) ? data.response : {};
    if (typeof response.service_tier === "string") this.serviceTier = response.service_tier;
    switch (eventName) {
      case "response.created":
        return this.ensureRole();
      case "response.heartbeat":
        return this.enqueue(this.encoder.encode(this.keepalive.beat()));
      case "response.output_text.delta":
        return this.textDelta("content", data.delta);
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta":
        return this.textDelta("reasoning_content", data.delta);
      case "response.refusal.delta":
      case "response.refusal.done":
        return this.refusals.refusal(data, eventName === "response.refusal.delta");
      case "response.content_part.added":
      case "response.content_part.done":
        return this.refusals.contentPart(data);
      case "response.output_item.added":
      case "response.output_item.done":
        return this.outputItem(data, eventName === "response.output_item.done");
      case "response.function_call_arguments.delta":
        this.tools.argumentDelta(data);
        return this.keepalive.relayIdleChunk(chunk => this.enqueue(this.encoder.encode(chunk)));
      case "response.function_call_arguments.done":
        return this.tools.argumentsDone(data);
      case "response.completed":
        return this.finish(this.tools.sawToolUse ? "tool_calls" : "stop", response);
      case "response.incomplete":
        return this.incomplete(response);
      case "response.failed":
        return this.failedResponse(response);
    }
  }

  private accept(record: ServerSentEvent): void {
    const dataLine = record.data.trim();
    if (!dataLine) return;
    let data: unknown;
    try { data = JSON.parse(dataLine); } catch { return; }
    if (!isRec(data)) return;
    const eventName = record.event || (typeof data.type === "string" ? data.type : "");
    if (!eventName || this.terminated) return;
    // An inferred terminal must carry its response object. Otherwise EOF fails closed.
    if (!record.event && INFERRED_TERMINAL_EVENTS.has(eventName) && !isRec(data.response)) return;
    this.handleFrame(eventName, data);
  }

  async pull(): Promise<void> {
    this.releaseDeliveredFrame();
    if (this.stepping || this.cancelled) return;
    this.stepping = true;
    const emittedAtStart = this.emittedFrames;
    try {
      while (!this.cancelled && this.emittedFrames === emittedAtStart) {
        this.decoderStarted = true;
        const next = await this.iterator.next();
        if (this.cancelled) break;
        if (next.done) {
          if (!this.terminated) this.fail("upstream stream ended before a terminal frame (truncated response)");
          if (this.terminated && !this.failed) {
            try { this.controller.close(); } catch { /* already closed */ }
          }
          break;
        }
        this.accept(next.value);
      }
    } catch (err) {
      if (isTranslatorBudgetExceededError(err)) {
        this.upstreamAbort.abort(err);
        this.tools.close();
        this.fail(err.message, { status: 502, type: "upstream_error", code: err.code });
      } else if (isChatCompletionsStreamError(err)) {
        this.fail(err.message, { status: err.status, type: err.type, code: err.code });
      } else {
        this.fail(err instanceof Error ? err.message : String(err));
      }
    } finally {
      this.stepping = false;
    }
  }

  cancel(reason: unknown): Promise<void> {
    this.cancelled = true;
    this.refusals.release();
    while (this.queuedLiveFrameBytes.length) this.releaseDeliveredFrame();
    this.tools.close();
    // Abort the underlying read before returning the generator to avoid waiting on an idle upstream.
    this.upstreamAbort.abort(reason);
    if (!this.decoderStarted) return this.upstream.cancel(reason).then(() => undefined, () => undefined);
    return this.iterator.return(undefined).then(() => undefined, () => undefined);
  }
}
