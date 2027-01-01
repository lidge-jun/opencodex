import { CLIENT_ERROR_CONTRACTS, hasProxyIncomplete } from "../lib/client-error-body";
import type { UpstreamConditionEvidence } from "../lib/upstream-condition";
import { isTranslatorBudgetExceededError, type TranslatorBudget } from "../lib/translator-budget";
import { EMPTY_REASONING_LOOP_CODE, EmptyReasoningLoopError } from "./empty-reasoning-guard";
import { admitMessagesFailure, messagesTerminalReplay, type MessagesTerminalReplay, type MessagesFailureVerdictSink } from "./failure-verdict";
import { anthropicIncompleteOutcome, anthropicUsage, isRec, sseFrame, type Rec } from "./outbound-wire";
import { ResponsesFrameDecoder } from "./responses-frame-decoder";
import { ResponsesMessageBlocks, type MessageBlockOptions } from "./responses-message-blocks";

export interface ResponsesMessageOptions extends MessageBlockOptions {
  pingIntervalMs?: number;
  failureVerdictSink?: MessagesFailureVerdictSink;
  proxyErrorContext?: object;
  /** Called once on upstream end, failure, or client cancellation. */
  onSettled?: () => void;
  /** Called before cancelling a turn that streamed only empty reasoning. */
  onEmptyReasoningLoop?: () => void;
}

export interface StreamFailure {
  status: number;
  message: string;
  upstreamDerived?: boolean;
  code?: string;
  local?: boolean;
  contract?: "stream_incomplete" | "transport_failed" | "structured_output_not_conforming" | typeof EMPTY_REASONING_LOOP_CODE;
  evidence?: UpstreamConditionEvidence;
  replay?: MessagesTerminalReplay;
}

interface ErrorPolicy {
  failed(response: Rec, proxyContext?: object): StreamFailure;
  project(failure: StreamFailure, proxyContext?: object): { payload: Rec; legacy: Rec };
}

export class ResponsesMessageStream implements UnderlyingDefaultSource<Uint8Array> {
  private readonly encoder = new TextEncoder();
  private readonly queuedBytes: number[] = [];
  private readonly budget: TranslatorBudget;
  private readonly blocks: ResponsesMessageBlocks;
  private readonly decoder: ResponsesFrameDecoder;
  private readonly pingIntervalMs: number;
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private reader!: ReadableStreamDefaultReader<Uint8Array>;
  private pingTimer?: ReturnType<typeof setInterval>;
  private settled = false;
  private cancelled = false;
  private terminated = false;
  private terminalDelivered = false;

  constructor(
    private readonly upstream: ReadableStream<Uint8Array>,
    model: string,
    private readonly opts: ResponsesMessageOptions,
    private readonly policy: ErrorPolicy,
  ) {
    this.budget = opts.translatorBudget;
    this.pingIntervalMs = opts.pingIntervalMs ?? 20_000;
    this.blocks = new ResponsesMessageBlocks(model, opts, (name, data) => this.emit(name, data));
    this.decoder = new ResponsesFrameDecoder(this.budget, (name, data) => this.handleFrame(name, data));
  }

  start(controller: ReadableStreamDefaultController<Uint8Array>) {
    this.controller = controller;
    if (this.pingIntervalMs > 0) {
      this.pingTimer = setInterval(() => {
        if (this.terminated) return;
        try { this.ping(); } catch { /* controller torn down */ }
      }, this.pingIntervalMs);
    }
    this.reader = this.upstream.getReader();
    void this.read();
  }

  pull() {
    const bytes = this.queuedBytes.shift();
    if (bytes !== undefined) this.budget.releaseRetained(bytes, { kind: "live_transient" });
  }

  cancel(reason: unknown) {
    this.cancelled = true;
    while (this.queuedBytes.length > 0) this.pull();
    this.blocks.discard();
    this.blocks.releaseRefusals();
    if (this.pingTimer !== undefined) clearInterval(this.pingTimer);
    this.reportSettled();
    return this.reader.cancel(reason);
  }

  private reportSettled() {
    if (this.settled) return;
    this.settled = true;
    try { this.opts.onSettled?.(); } catch { /* an observer never breaks the stream */ }
  }

  private ping() {
    if ((this.controller.desiredSize ?? 0) > 0) this.emit("ping", { type: "ping" });
  }

  private emit(name: string, data: Rec, admissionData: Rec = data) {
    const frame = this.encoder.encode(sseFrame(name, data));
    const admittedBytes = admissionData === data ? frame.byteLength : Buffer.byteLength(sseFrame(name, admissionData));
    const reservation = this.budget.reserveTransient(admittedBytes, { kind: "live_transient" });
    this.controller.enqueue(frame);
    reservation.commitRetained();
    this.queuedBytes.push(admittedBytes);
  }

  private finish(stopReason: string, usage: unknown) {
    if (this.terminated) return;
    this.terminated = true;
    this.blocks.ensureStarted();
    this.blocks.close(true);
    this.emit("message_delta", {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: anthropicUsage(usage, this.blocks.webSearchRequests),
    });
    this.emit("message_stop", { type: "message_stop" });
    this.terminalDelivered = true;
  }

  private fail(failure: StreamFailure) {
    // Closing a block may exhaust the budget before its terminal frame reaches the client.
    const overflow = failure.code === "translation_buffer_limit";
    if (this.terminated && (!overflow || this.terminalDelivered)) return;
    this.terminated = true;
    const { payload, legacy } = this.policy.project(failure, this.opts.proxyErrorContext);
    if (overflow) {
      this.blocks.discard();
      this.terminalDelivered = true;
      this.controller.enqueue(this.encoder.encode(sseFrame("error", payload)));
    } else {
      if (this.blocks.started) this.blocks.close(true);
      this.emit("error", payload, legacy);
    }
    admitMessagesFailure(this.opts.failureVerdictSink, payload, legacy, failure.replay?.refusalCode, failure.replay?.vetoStatus);
    this.terminalDelivered = true;
  }

  private incomplete(response: Rec) {
    const details = isRec(response.incomplete_details) ? response.incomplete_details : {};
    const outcome = anthropicIncompleteOutcome(details.reason, details.message);
    if ("stopReason" in outcome) {
      this.blocks.refusalSnapshot(response);
      return this.finish(outcome.stopReason, response.usage);
    }
    const local = hasProxyIncomplete(this.opts.proxyErrorContext ?? this.upstream, details.reason, details.message);
    const explicitVeto = response.retryable === false || details.retryable === false;
    const status = outcome.status ?? 529;
    const replay = explicitVeto
      ? messagesTerminalReplay({ code: outcome.code, type: outcome.type, status: outcome.status },
        outcome.failMessage, true, status, local)
      : undefined;
    this.fail({
      status, message: outcome.failMessage, upstreamDerived: outcome.upstreamDerived ?? true,
      code: outcome.code, local, contract: outcome.contract ?? "stream_incomplete", replay,
    });
  }

  private handleFrame(name: string, data: Rec) {
    const { blocks } = this;
    if (this.terminated || blocks.isMirror(name, data)) return;
    const response = isRec(data.response) ? data.response : {};
    switch (name) {
      case "response.created":
      case "response.in_progress":
        return blocks.observeUsage(response);
      case "response.heartbeat":
        return this.ping();
      case "response.output_text.delta":
        return blocks.text(data.delta);
      case "response.refusal.delta":
      case "response.refusal.done":
        return blocks.refusalEvent(data, name === "response.refusal.delta");
      case "response.content_part.done":
        return blocks.refusalPart(data.output_index, data.content_index, data.part);
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta":
        return blocks.reasoning(name, data);
      case "response.output_item.added":
        return blocks.addItem(data.item);
      case "response.function_call_arguments.delta":
        return blocks.toolArguments(data.delta, false);
      case "response.function_call_arguments.done":
        return blocks.toolArguments(data.arguments, true);
      case "response.output_item.done":
        return blocks.finishItem(data.item, data.output_index);
      case "response.completed":
        if (response.end_turn === false && !blocks.sawToolUse) {
          return this.fail({ status: 529, message: "upstream turn ended without a final answer", upstreamDerived: true, local: true });
        }
        blocks.refusalSnapshot(response);
        return this.finish(blocks.sawToolUse ? "tool_use" : blocks.sawRefusal ? "refusal" : "end_turn", response.usage);
      case "response.incomplete":
        return this.incomplete(response);
      case "response.failed":
        return this.fail(this.policy.failed(response, this.opts.proxyErrorContext));
    }
  }

  private emptyReasoningLoop(err: EmptyReasoningLoopError) {
    this.blocks.discard();
    try { this.opts.onEmptyReasoningLoop?.(); } catch { /* an observer never breaks the stream */ }
    // A stalled provider must not hold the error back.
    void this.reader.cancel(err).catch(() => {});
    const message = CLIENT_ERROR_CONTRACTS[EMPTY_REASONING_LOOP_CODE];
    this.fail({
      status: 502, message, code: EMPTY_REASONING_LOOP_CODE, contract: EMPTY_REASONING_LOOP_CODE,
      replay: messagesTerminalReplay({ code: EMPTY_REASONING_LOOP_CODE }, message, true, 502, true),
    });
  }

  private async read() {
    let readingUpstream = false;
    try {
      for (;;) {
        readingUpstream = true;
        const { done, value } = await this.reader.read();
        readingUpstream = false;
        if (done) break;
        this.decoder.push(value);
      }
      if (!this.cancelled) this.fail({
        status: 502, message: "upstream stream ended before a terminal frame (truncated response)", upstreamDerived: true, local: true,
      });
    } catch (err) {
      if (this.cancelled) return;
      if (isTranslatorBudgetExceededError(err)) {
        try { await this.reader.cancel(err); } catch { /* already closed */ }
        this.fail({ status: 413, message: "upstream translation buffer exceeded the safe limit", code: "translation_buffer_limit", local: true });
      } else if (err instanceof EmptyReasoningLoopError) {
        this.emptyReasoningLoop(err);
      } else {
        this.fail({ status: 500, message: err instanceof Error ? err.message : String(err), contract: readingUpstream ? "transport_failed" : undefined });
      }
    } finally {
      this.blocks.releaseThinking();
      this.blocks.releaseRefusals();
      this.decoder.release();
      if (this.pingTimer !== undefined) clearInterval(this.pingTimer);
      this.reader.releaseLock();
      if (!this.cancelled) this.controller.close();
      this.reportSettled();
    }
  }
}
