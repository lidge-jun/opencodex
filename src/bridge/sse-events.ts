import { rememberReasoningForCall } from "../responses/reasoning-replay-cache";
import type { AdapterEvent, OcxMessagePhase } from "../types";
import { SseMessages } from "./sse-messages";
import { SseReasoning } from "./sse-reasoning";
import type { SseState } from "./sse-state";
import { SseTools } from "./sse-tools";
import type { ToolCatalog } from "./tool-input";

export class SseEvents {
  private readonly messages;
  private readonly reasoning;
  private readonly tools;

  constructor(private readonly state: SseState, catalog: ToolCatalog) {
    this.reasoning = new SseReasoning(state);
    this.messages = new SseMessages(state, this.reasoning);
    this.tools = new SseTools(state, this.reasoning, catalog);
  }

  private closeContent(phase?: OcxMessagePhase) {
    this.messages.closeCurrentMessage(phase);
    this.reasoning.closeCurrentReasoning();
    this.reasoning.closeCurrentRawReasoning();
    this.reasoning.flushHiddenRawReasoning();
  }

  finish(complete = false) {
    this.closeContent(complete ? "final_answer" : undefined);
    this.tools.close(complete ? "completed" : "incomplete");
    this.messages.closeCurrentWebSearch(complete ? "completed" : "failed", []);
    this.messages.releasePendingWebSources();
    this.reasoning.flushHiddenReasoningEnvelope();
  }

  finishDone(truncated: boolean) {
    this.finish(!truncated);
    this.reasoning.flushKiroRedactedReasoning();
  }

  cancel() {
    this.messages.releasePendingWebSources();
    this.reasoning.discardDeferredHiddenReasoning();
  }

  overflow() {
    this.reasoning.discardDeferredHiddenReasoning();
    this.tools.abort();
    this.messages.discardSearch();
  }

  private flushSignature(event: AdapterEvent) {
    const { reasoning, state } = this;
    if (reasoning.pendingSignature === undefined || event.type === "thinking_signature"
      || event.type === "heartbeat" || event.type === "tool_call_end") return;
    if (reasoning.currentReasoning) reasoning.closeCurrentReasoning();
    else if (!reasoning.pendingSignatureAfterOutput) {
      this.messages.closeCurrentMessage("commentary");
      if (!state.options.hideThinkingSummary) this.tools.close();
      reasoning.flushHiddenReasoningEnvelope();
    } else if (!state.currentMsg && !state.currentToolCall) reasoning.flushHiddenReasoningEnvelope();
  }

  private text(event: Extract<AdapterEvent, { type: "text_delta" }>) {
    const { reasoning, messages } = this;
    if (event.anthropicThinkingSignature) {
      reasoning.rawReasoningForNextToolCall = "";
      this.closeContent("commentary");
      reasoning.flushHiddenReasoningEnvelope();
      this.tools.close();
      messages.progress(event, event.anthropicThinkingSignature);
      return;
    }
    reasoning.closeCurrentReasoning();
    reasoning.closeCurrentRawReasoning();
    if (this.state.currentMsg && reasoning.hiddenRawReasoning.bytes > 0) messages.closeCurrentMessage("commentary");
    reasoning.flushHiddenRawReasoning();
    if (event.text.length > 0) reasoning.rawReasoningForNextToolCall = "";
    this.tools.close();
    messages.text(event);
  }

  private thinking(event: Extract<AdapterEvent, { type: "thinking_delta" }>) {
    const { reasoning } = this;
    this.messages.closeCurrentMessage("commentary");
    if (this.state.options.hideThinkingSummary) return reasoning.hiddenSummary(event);
    reasoning.closeCurrentRawReasoning();
    reasoning.flushHiddenRawReasoning();
    if (event.thinking.length > 0) reasoning.rawReasoningForNextToolCall = "";
    this.tools.close();
    reasoning.summary(event);
  }

  private raw(event: Extract<AdapterEvent, { type: "reasoning_raw_delta" }>) {
    const { options } = this.state;
    if (!(options.chatRawReasoningVisible ?? !options.hideThinkingSummary) || options.hideRawReasoning) {
      return this.reasoning.hiddenRaw(event);
    }
    this.messages.closeCurrentMessage("commentary");
    this.reasoning.closeCurrentReasoning();
    this.tools.close();
    this.reasoning.raw(event);
  }

  handle(event: Exclude<AdapterEvent, { type: "done" | "error" | "incomplete" }>): boolean {
    const { state, reasoning, tools, messages } = this;
    if (state.options.compaction) {
      if (event.type === "text_delta" && !event.anthropicThinkingSignature) {
        state.compaction = state.ledger.appendString(state.compaction, event.text, "retained_collectors");
      }
      return false;
    }
    this.flushSignature(event);
    switch (event.type) {
      case "assistant_boundary":
        this.messages.closeCurrentMessage("commentary", event.keepSources);
        reasoning.closeCurrentReasoning();
        reasoning.closeCurrentRawReasoning();
        reasoning.flushHiddenRawReasoning();
        reasoning.rawReasoningForNextToolCall = "";
        tools.close();
        reasoning.flushHiddenReasoningEnvelope();
        break;
      case "text_delta":
        this.text(event);
        break;
      case "thinking_delta":
        this.thinking(event);
        break;
      case "thinking_signature":
        reasoning.signature(event);
        break;
      case "redacted_thinking":
        this.closeContent("commentary");
        if (!state.options.hideThinkingSummary) tools.close();
        reasoning.redacted(event);
        break;
      case "kiro_redacted_reasoning":
        reasoning.kiro(event);
        break;
      case "reasoning_raw_delta":
        this.raw(event);
        break;
      case "tool_call_start":
        this.closeContent("commentary");
        if (reasoning.rawReasoningForNextToolCall) {
          rememberReasoningForCall(event.id, reasoning.rawReasoningForNextToolCall, state.replayCacheScope);
        }
        tools.close();
        return tools.start(event);
      case "tool_call_delta":
        tools.delta(event);
        break;
      case "tool_call_end":
        return tools.end(event);
      case "web_search_call_begin":
        this.closeContent("commentary");
        tools.close();
        messages.beginSearch(event);
        break;
      case "web_search_call_end":
        messages.endSearch(event);
        break;
    }
    return false;
  }
}
