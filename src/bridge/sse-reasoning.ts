import { encodeAnthropicReasoning } from "../responses/anthropic-progress";
import { encodeReasoningEnvelope, type ReasoningEnvelope } from "../responses/reasoning-envelope";
import type { AdapterEvent } from "../types";
import { emptyChunks, joinChunks, type OutputItem, type StringChunks } from "./internal";
import { bytesOf } from "./output-ledger";
import type { SseState } from "./sse-state";

export class SseReasoning {
  currentReasoning: { itemId: string; outputIndex: number; text: StringChunks } | null = null;
  private currentRawReasoning: { itemId: string; outputIndex: number; text: StringChunks } | null = null;
  pendingSignature: string | undefined;
  private pendingSignatureAfter: string | undefined;
  pendingSignatureAfterOutput = false;
  private pendingSignatureBytes = 0;
  private pendingRedacted: string[] = [];
  private hiddenThinking = emptyChunks();
  private deferredHiddenReasoning: string[] = [];
  private deferredHiddenReasoningIndex = 0;
  private readonly deferredReasoningEntryBytes = 32; // Queue bookkeeping, in addition to each retained payload.
  hiddenRawReasoning = emptyChunks();
  rawReasoningForNextToolCall = "";
  private pendingKiroRedacted: string | undefined;
  private pendingKiroRedactedBytes = 0;

  constructor(private readonly state: SseState) {}

  private takeReasoningEnvelope(hiddenText?: string, after?: string, visibleText?: string): string | undefined {
    if (!this.pendingSignature && this.pendingRedacted.length === 0) return undefined;
    const envelope: ReasoningEnvelope = {};
    if (this.pendingSignature) envelope.sig = this.pendingSignature;
    if (after ?? this.pendingSignatureAfter) envelope.aft = after ?? this.pendingSignatureAfter;
    if (this.pendingRedacted.length > 0) envelope.red = this.pendingRedacted;
    if (hiddenText) envelope.txt = hiddenText;
    const previousBytes = this.pendingSignatureBytes
      + this.pendingRedacted.reduce((sum, value) => sum + bytesOf(value), 0)
      + (hiddenText ? this.hiddenThinking.bytes : 0);
    const encoded = encodeAnthropicReasoning(envelope, this.state.budget, this.state.replayCacheScope, visibleText);
    const reservation = this.state.budget.reserveTransient(bytesOf(encoded), { kind: "reasoning" });
    this.pendingSignature = undefined;
    this.pendingSignatureAfter = undefined;
    this.pendingSignatureAfterOutput = false;
    this.pendingSignatureBytes = 0;
    this.pendingRedacted = [];
    reservation.commitRetained();
    this.state.budget.releaseRetained(previousBytes, { kind: "reasoning" });
    return encoded;
  }

  discardDeferredHiddenReasoning() {
    for (let i = this.deferredHiddenReasoningIndex; i < this.deferredHiddenReasoning.length; i++) {
      this.state.budget.releaseRetained(bytesOf(this.deferredHiddenReasoning[i]!) + this.deferredReasoningEntryBytes, { kind: "reasoning" });
    }
    this.deferredHiddenReasoning = [];
    this.deferredHiddenReasoningIndex = 0;
  }

  private emitHiddenReasoningEnvelope(encrypted: string, queued = false): boolean {
    let transferred = false;
    try {
      if (this.state.closed) return false;
      const itemId = this.state.outputItemId("reasoning", "rs");
      const item = { type: "reasoning", id: itemId, summary: [] as never[], encrypted_content: encrypted };
      this.state.emit("response.output_item.added", { output_index: this.state.outputIndex, item });
      if (this.state.closed) return false;
      this.state.emit("response.output_item.done", { output_index: this.state.outputIndex, item });
      if (this.state.closed) return false;
      this.state.ledger.pushOutput(item as OutputItem, bytesOf(encrypted), "reasoning");
      transferred = true;
      this.state.outputIndex++;
      return true;
    } finally {
      if (!transferred && !queued) this.state.budget.releaseRetained(bytesOf(encrypted), { kind: "reasoning" });
    }
  }

  flushDeferredHiddenReasoning() {
    if (this.state.currentToolCall) return;
    while (this.deferredHiddenReasoningIndex < this.deferredHiddenReasoning.length) {
      if (!this.emitHiddenReasoningEnvelope(this.deferredHiddenReasoning[this.deferredHiddenReasoningIndex]!, true)) {
        this.discardDeferredHiddenReasoning();
        return;
      }
      this.state.budget.releaseRetained(this.deferredReasoningEntryBytes, { kind: "reasoning" });
      this.deferredHiddenReasoning[this.deferredHiddenReasoningIndex++] = "";
    }
    this.deferredHiddenReasoning = [];
    this.deferredHiddenReasoningIndex = 0;
  }

  private deliverHiddenReasoningEnvelope(encrypted: string, afterOutput = false) {
    if (this.state.currentToolCall) {
      try {
        this.state.budget.chargeRetained(this.deferredReasoningEntryBytes, { kind: "reasoning" });
        this.deferredHiddenReasoning.push(encrypted);
      } catch (error) {
        this.state.budget.releaseRetained(bytesOf(encrypted), { kind: "reasoning" });
        throw error;
      }
      return;
    }
    if (afterOutput) this.emitHiddenReasoningEnvelope(encrypted);
    this.flushDeferredHiddenReasoning();
    if (!afterOutput) this.emitHiddenReasoningEnvelope(encrypted);
  }

  flushHiddenReasoningEnvelope(after?: string) {
    if (this.state.currentToolCall && this.pendingSignatureAfterOutput) return;
    const hiddenText = joinChunks(this.hiddenThinking);
    const afterOutput = this.pendingSignatureAfterOutput;
    const encrypted = this.takeReasoningEnvelope(hiddenText || undefined, after);
    this.hiddenThinking = emptyChunks();
    if (encrypted) this.deliverHiddenReasoningEnvelope(encrypted, afterOutput);
    else this.flushDeferredHiddenReasoning();
  }

  flushHiddenRawReasoning() {
    const hiddenRawText = joinChunks(this.hiddenRawReasoning);
    if (!hiddenRawText) return;
    this.rawReasoningForNextToolCall = hiddenRawText;
    const previousBytes = this.hiddenRawReasoning.bytes;
    const encrypted = encodeReasoningEnvelope({ txt: hiddenRawText }, this.state.budget);
    const reservation = this.state.budget.reserveTransient(bytesOf(encrypted), { kind: "reasoning" });
    this.hiddenRawReasoning = emptyChunks();
    reservation.commitRetained();
    this.state.budget.releaseRetained(previousBytes, { kind: "reasoning" });
    this.deliverHiddenReasoningEnvelope(encrypted);
  }

  flushKiroRedactedReasoning() {
    if (!this.pendingKiroRedacted) return;
    const previousBytes = this.pendingKiroRedactedBytes;
    const encrypted = encodeReasoningEnvelope({ krc: this.pendingKiroRedacted }, this.state.budget);
    const reservation = this.state.budget.reserveTransient(bytesOf(encrypted), { kind: "reasoning" });
    this.pendingKiroRedacted = undefined;
    this.pendingKiroRedactedBytes = 0;
    reservation.commitRetained();
    this.state.budget.releaseRetained(previousBytes, { kind: "reasoning" });
    const itemId = this.state.outputItemId("reasoning", "rs");
    const item = { type: "reasoning", id: itemId, summary: [] as never[], encrypted_content: encrypted };
    this.state.emit("response.output_item.added", { output_index: this.state.outputIndex, item });
    this.state.emit("response.output_item.done", { output_index: this.state.outputIndex, item });
    this.state.ledger.pushOutput(item as OutputItem, bytesOf(encrypted), "reasoning");
    this.state.outputIndex++;
  }

  closeCurrentReasoning() {
    if (!this.currentReasoning) return;
    const reasoningText = joinChunks(this.currentReasoning.text);
    this.state.emit("response.reasoning_summary_text.done", {
      item_id: this.currentReasoning.itemId, output_index: this.currentReasoning.outputIndex, summary_index: 0, text: reasoningText,
    });
    this.state.emit("response.reasoning_summary_part.done", {
      item_id: this.currentReasoning.itemId, output_index: this.currentReasoning.outputIndex, summary_index: 0,
      part: { type: "summary_text", text: reasoningText },
    });
    const encrypted = this.takeReasoningEnvelope(undefined, undefined, reasoningText);
    const item = {
      type: "reasoning", id: this.currentReasoning.itemId,
      summary: [{ type: "summary_text", text: reasoningText }],
      ...(encrypted ? { encrypted_content: encrypted } : {}),
    };
    this.state.emit("response.output_item.done", { output_index: this.currentReasoning.outputIndex, item });
    this.state.ledger.pushOutput(item as OutputItem, this.currentReasoning.text.bytes + bytesOf(encrypted ?? ""), "reasoning");
    this.state.outputIndex++;
    this.currentReasoning = null;
  }

  closeCurrentRawReasoning() {
    if (!this.currentRawReasoning) return;
    const rawText = joinChunks(this.currentRawReasoning.text);
    this.rawReasoningForNextToolCall = rawText;
    const asSummary = this.state.options.rawReasoningAsSummary === true;
    const indices = { item_id: this.currentRawReasoning.itemId, output_index: this.currentRawReasoning.outputIndex,
      ...(asSummary ? { summary_index: 0 } : { content_index: 0 }) };
    this.state.emit(asSummary ? "response.reasoning_summary_text.done" : "response.reasoning_text.done", {
      ...indices, text: rawText,
    });
    if (asSummary) this.state.emit("response.reasoning_summary_part.done", {
      ...indices, part: { type: "summary_text", text: rawText },
    });
    const encrypted = asSummary ? encodeReasoningEnvelope({ txt: rawText, rawSummary: true }, this.state.budget) : undefined;
    const item = {
      type: "reasoning", id: this.currentRawReasoning.itemId,
      summary: asSummary ? [{ type: "summary_text", text: rawText }] : [],
      ...(asSummary ? { encrypted_content: encrypted } : { content: [{ type: "reasoning_text", text: rawText }] }),
    };
    this.state.emit("response.output_item.done", { output_index: this.currentRawReasoning.outputIndex, item });
    this.state.ledger.pushOutput(item as OutputItem, this.currentRawReasoning.text.bytes, "reasoning");
    this.state.outputIndex++;
    this.currentRawReasoning = null;
  }

  signature(event: Extract<AdapterEvent, { type: "thinking_signature" }>) {
    this.pendingSignatureBytes = this.state.ledger.replaceRetainedString(this.pendingSignatureBytes, event.signature, "reasoning");
    this.pendingSignature = event.signature;
    const lastOutput = this.state.ledger.output[this.state.ledger.output.length - 1];
    this.pendingSignatureAfterOutput = event.afterOutput === true;
    this.pendingSignatureAfter = event.afterOutput
      ? this.state.currentMsg?.itemId ?? this.state.currentToolCall?.itemId
        ?? (!this.currentReasoning && lastOutput
          && (["message", "function_call", "custom_tool_call"].includes(lastOutput.type)
            || (lastOutput.type === "tool_search_call" && lastOutput.execution === "client")) ? lastOutput.id : undefined)
      : undefined;
  }

  redacted(event: Extract<AdapterEvent, { type: "redacted_thinking" }>) {
    this.state.budget.chargeRetained(bytesOf(event.data), { kind: "reasoning" });
    this.pendingRedacted.push(event.data);
    this.flushHiddenReasoningEnvelope();
  }

  kiro(event: Extract<AdapterEvent, { type: "kiro_redacted_reasoning" }>) {
    this.pendingKiroRedactedBytes = this.state.ledger.replaceRetainedString(this.pendingKiroRedactedBytes, event.data, "reasoning");
    this.pendingKiroRedacted = event.data;
  }

  hiddenSummary(event: Extract<AdapterEvent, { type: "thinking_delta" }>) {
    this.flushHiddenRawReasoning();
    this.rawReasoningForNextToolCall = "";
    this.hiddenThinking = this.state.ledger.appendString(
      this.hiddenThinking,
      event.thinking,
      "reasoning",
    );
  }

  summary(event: Extract<AdapterEvent, { type: "thinking_delta" }>) {
    if (!this.currentReasoning) {
      const itemId = this.state.outputItemId("reasoning", "rs");
      const item = { type: "reasoning", id: itemId, summary: [] as { type: string; text: string }[] };
      this.state.emit("response.output_item.added", { output_index: this.state.outputIndex, item });
      this.state.emit("response.reasoning_summary_part.added", {
        item_id: itemId, output_index: this.state.outputIndex, summary_index: 0,
        part: { type: "summary_text", text: "" },
      });
      this.currentReasoning = { itemId, outputIndex: this.state.outputIndex, text: emptyChunks() };
    }
    this.currentReasoning.text = this.state.ledger.appendString(
      this.currentReasoning.text,
      event.thinking,
      "reasoning",
    );
    this.state.emit("response.reasoning_summary_text.delta", {
      item_id: this.currentReasoning.itemId, output_index: this.currentReasoning.outputIndex,
      summary_index: 0, delta: event.thinking,
    });
  }

  hiddenRaw(event: Extract<AdapterEvent, { type: "reasoning_raw_delta" }>) {
    this.hiddenRawReasoning = this.state.ledger.appendString(
      this.hiddenRawReasoning,
      event.text,
      "reasoning",
    );
  }

  raw(event: Extract<AdapterEvent, { type: "reasoning_raw_delta" }>) {
    if (!this.currentRawReasoning) {
      const itemId = this.state.outputItemId("reasoning", "rs");
      const item = { type: "reasoning", id: itemId, summary: [] as { type: string; text: string }[] };
      this.state.emit("response.output_item.added", { output_index: this.state.outputIndex, item });
      if (this.state.options.rawReasoningAsSummary) this.state.emit("response.reasoning_summary_part.added", {
        item_id: itemId, output_index: this.state.outputIndex, summary_index: 0,
        part: { type: "summary_text", text: "" },
      });
      this.currentRawReasoning = { itemId, outputIndex: this.state.outputIndex, text: emptyChunks() };
    }
    this.currentRawReasoning.text = this.state.ledger.appendString(
      this.currentRawReasoning.text,
      event.text,
      "reasoning",
    );
    this.state.emit(this.state.options.rawReasoningAsSummary ? "response.reasoning_summary_text.delta" : "response.reasoning_text.delta", {
      item_id: this.currentRawReasoning.itemId, output_index: this.currentRawReasoning.outputIndex,
      ...(this.state.options.rawReasoningAsSummary ? { summary_index: 0 } : { content_index: 0 }), delta: event.text,
    });
  }
}
