import { isProxyError, rememberProxyIncomplete, rememberPausedTurn } from "../lib/client-error-body";
import { classifyError, isTerminalRefusalCode } from "../lib/errors";
import { redactSecretString } from "../lib/redact";
import { encodeCompactionSummary, releaseCompactionCiphertextLease } from "../responses/compaction";
import { isTruncatedStopReason, truncationReasonFor } from "../responses/truncated-stop-reason";
import type { AdapterEvent } from "../types";
import { adapterFailureFromEvent, joinChunks, responsesUsage, uuid, type OutputItem } from "./internal";
import type { SseEvents } from "./sse-events";
import type { SseState } from "./sse-state";
import { terminalRefusalFailure } from "./terminal-refusal";

export class SseTerminal {
  constructor(private readonly state: SseState, private readonly events: SseEvents) {}

  prepare(event: Extract<AdapterEvent, { type: "done" | "incomplete" | "error" }>) {
    switch (event.type) {
      case "done": return this.done(event);
      case "incomplete": return this.incomplete(event);
      case "error": return this.error(event);
    }
  }

  private done(event: Extract<AdapterEvent, { type: "done" }>) {
    this.events.finishDone(isTruncatedStopReason(event.stopReason));
    if (this.state.options.compaction && !isTruncatedStopReason(event.stopReason)) {
      const item = {
        type: "compaction", id: `cmp_${uuid()}`,
        encrypted_content: event.compactionEncryptedContent ?? (this.state.options.compactionRetention?.encode(joinChunks(this.state.compaction)) ?? encodeCompactionSummary(joinChunks(this.state.compaction))),
      };
      this.state.emit("response.output_item.done", { output_index: this.state.outputIndex, item });
      this.state.ledger.pushOutput(item as OutputItem, event.compactionEncryptedContent ? 0 : this.state.compaction.bytes);
      releaseCompactionCiphertextLease(event, this.state.budget);
      this.state.outputIndex++;
    }
    const truncated = truncationReasonFor(event.stopReason) && !this.state.maxOutputCompletion.completed;
    if (truncated) {
      if (event.stopReason?.trim().toLowerCase() === "pause_turn") rememberPausedTurn(this.state.proxyIncompleteContext);
    }
    return () => {
      if (truncated) {
        const response = {
          ...this.state.responseSnapshot("incomplete", this.state.ledger.output, event.endTurn),
          usage: responsesUsage(event.usage),
          incomplete_details: {
            reason: truncationReasonFor(event.stopReason) ?? "content_filter",
          },
        };
        this.state.options.onCompletedResponse?.(response, event.providerState);
        this.state.options.onUsage?.(event.usage);
        this.state.emit("response.incomplete", { response });
        this.state.reportTerminal("incomplete");
      } else {
        const response = { ...this.state.responseSnapshot("completed", this.state.ledger.output, event.endTurn), usage: responsesUsage(event.usage) };
        this.state.options.onCompletedResponse?.(response, event.providerState);
        this.state.options.onUsage?.(event.usage);
        this.state.emit("response.completed", {
          response,
        });
        if (!this.state.closed && !this.state.terminated && this.state.options.compaction && !event.compactionEncryptedContent) this.state.options.compactionRetention?.commit();
        this.state.reportTerminal("completed");
      }
    };
  }

  private incomplete(event: Extract<AdapterEvent, { type: "incomplete" }>) {
    if (isProxyError(event) && event.reason === "adapter_eof") rememberProxyIncomplete(this.state.proxyIncompleteContext, "adapter_eof");
    if (event.reason?.trim().toLowerCase() === "pause_turn") rememberPausedTurn(this.state.proxyIncompleteContext);
    this.events.finish();
    this.state.options.onUsage?.(event.usage);
    return () => {
      if (this.state.maxOutputCompletion.completed) {
        const response = { ...this.state.responseSnapshot("completed", this.state.ledger.output, event.endTurn), usage: responsesUsage(event.usage) };
        this.state.options.onCompletedResponse?.(response, event.providerState);
        this.state.emit("response.completed", { response });
        this.state.reportTerminal("completed");
        return;
      }
      const refusal = this.state.options.terminalRefusalAsFailed ? terminalRefusalFailure(event) : undefined;
      if (refusal) {
        this.state.emit("response.failed", {
          response: {
            ...this.state.responseSnapshot("failed", this.state.ledger.output, event.endTurn),
            usage: responsesUsage(event.usage),
            ...refusal,
          },
        });
        this.state.reportTerminal("failed");
        return;
      }
      this.state.emit("response.incomplete", {
        response: {
          ...this.state.responseSnapshot("incomplete", this.state.ledger.output, event.endTurn),
          usage: responsesUsage(event.usage),
          incomplete_details: {
            reason: truncationReasonFor(event.reason) ?? event.reason,
            ...(event.message ? { message: event.message } : {}),
            ...(event.retryable !== undefined ? { retryable: event.retryable } : {}),
          },
        },
      });
      this.state.reportTerminal("incomplete");
    };
  }

  private error(event: Extract<AdapterEvent, { type: "error" }>) {
    // A revoked grant keeps delivered items and must not flush held text or signatures.
    if (event.discardPendingOutput) this.events.cancel();
    else this.events.finish();
    const failure = adapterFailureFromEvent(event, this.state.options.proxyErrorContext);
    if (event.usage) this.state.options.onUsage?.(event.usage);
    return () => {
      this.state.emit("response.failed", {
        response: {
          ...this.state.responseSnapshot("failed", this.state.ledger.output),
          ...(event.usage ? { usage: responsesUsage(event.usage) } : {}),
          error: failure.error,
          last_error: failure.error,
          ...(isTerminalRefusalCode(failure.error.code)
            ? { retryable: false }
            : event.retryable !== undefined ? { retryable: event.retryable } : {}),
        },
      });
      this.state.reportTerminal("failed");
    };
  }

  exception(err: unknown) {
    const failure = classifyError(
      500,
      "proxy_error",
      redactSecretString(err instanceof Error ? err.message : String(err)),
    );
    this.state.emit("response.failed", {
      response: {
        ...this.state.responseSnapshot("failed", this.state.ledger.output),
        error: failure,
        last_error: failure,
        ...(isTerminalRefusalCode(failure.code) ? { retryable: false } : {}),
      },
    });
    this.state.reportTerminal("failed");
  }

  eof() {
    rememberProxyIncomplete(this.state.proxyIncompleteContext, "adapter_eof");
    this.state.emit("response.incomplete", {
      response: {
        ...this.state.responseSnapshot("incomplete", this.state.ledger.output),
        usage: responsesUsage(undefined),
        incomplete_details: { reason: "adapter_eof" },
      },
    });
    this.state.reportTerminal("incomplete");
  }

  stall() {
    rememberProxyIncomplete(this.state.proxyIncompleteContext, "upstream_stall_timeout");
    this.state.emit("response.incomplete", {
      response: {
        ...this.state.responseSnapshot("incomplete", this.state.ledger.output),
        incomplete_details: { reason: "upstream_stall_timeout" },
      },
    });
    this.state.reportTerminal("incomplete");
  }

  overflow(error: unknown) {
    const usage = (error as AdapterEvent | null | undefined)?.type === "error"
      ? (error as Extract<AdapterEvent, { type: "error" }>).usage : undefined;
    if (usage) this.state.options.onUsage?.(usage);
    this.events.overflow();
    const failure = adapterFailureFromEvent({
      type: "error",
      status: 502,
      errorType: "upstream_error",
      code: "translation_buffer_limit",
      message: "upstream translation buffer exceeded the safe limit",
    }).error;
    this.state.emitOverflow({
      ...this.state.responseSnapshot("failed", this.state.ledger.output),
      ...(usage ? { usage: responsesUsage(usage) } : {}),
      error: failure,
      last_error: failure,
    });
    this.state.reportTerminal("failed");
  }
}
