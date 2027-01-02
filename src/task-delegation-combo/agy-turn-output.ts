import { mapAcpUsageUpdate } from "../adapters/agy-acp/acp";
import { AcpInvalidArgumentGate } from "../adapters/agy-acp/error-envelope";
import { AcpTurnOutput } from "../adapters/agy-acp/output-redaction";
import { AcpQuotaBannerGate } from "../adapters/agy-acp/quota-banner";
import { MAX_OUTPUT_CHARS } from "../agy-delegation/prompt";
import {
  createSafeEventDispatcher,
  createSafeProgressDispatcher,
  extractToolUpdateMeta,
  type AgyDelegationStreamEvent,
} from "../agy-delegation/stream-events";
import type { OcxUsage } from "../types/request";

export class PoolTurnOutput {
  outputText = "";
  outputTruncated = false;
  toolCallsObserved = 0;
  provisionalUsage?: OcxUsage;
  readonly emitEvent;
  readonly emitProgress;

  constructor(onEvent?: (event: AgyDelegationStreamEvent) => void, onProgress?: (info: { phase: string; toolCallsObserved: number }) => void) {
    this.emitEvent = createSafeEventDispatcher(onEvent);
    this.emitProgress = createSafeProgressDispatcher(onProgress);
  }

  private appendOutput(text: string): void {
    if (!text || this.outputTruncated) return;
    if (this.outputText.length + text.length > MAX_OUTPUT_CHARS) {
      this.outputText += text.slice(0, MAX_OUTPUT_CHARS - this.outputText.length);
      this.outputTruncated = true;
      return;
    }
    this.outputText += text;
  }

  private readonly output = new AcpTurnOutput((type, text) => {
    if (type === "text_delta") {
      this.appendOutput(text);
      this.emitEvent({ type: "text_delta", text });
    } else if (type === "thinking_delta") {
      this.emitEvent({ type: "thought_delta", text });
    }
  });
  readonly quotaBanner = new AcpQuotaBannerGate(text => this.output.push("text_delta", text));
  readonly invalidEnvelope = new AcpInvalidArgumentGate(text => this.quotaBanner.pushText(text));

  flush() {
    this.invalidEnvelope.flush();
    this.quotaBanner.flush();
    this.output.flush();
  }

  onUpdate(update: Record<string, unknown>): void {
    const kind = update.sessionUpdate;
    if (kind === "usage_update") {
      const nextUsage = mapAcpUsageUpdate(update, this.provisionalUsage);
      if (nextUsage) {
        this.provisionalUsage = nextUsage;
        this.emitEvent({ type: "usage_update", usage: nextUsage });
      }
      this.emitProgress({ phase: "running", toolCallsObserved: this.toolCallsObserved });
      return;
    }
    if (kind === "tool_call") {
      this.toolCallsObserved++;
      this.invalidEnvelope.flush();
      this.quotaBanner.onNonTextActivity();
      const meta = extractToolUpdateMeta(update);
      this.emitProgress({ phase: "tool_call", toolCallsObserved: this.toolCallsObserved });
      this.emitEvent({ type: "tool_call", ...meta, toolCallsObserved: this.toolCallsObserved });
      return;
    }
    if (kind === "tool_call_update") {
      this.invalidEnvelope.flush();
      this.quotaBanner.onNonTextActivity();
      const meta = extractToolUpdateMeta(update);
      this.emitProgress({ phase: "tool_update", toolCallsObserved: this.toolCallsObserved });
      this.emitEvent({ type: "tool_call_update", ...meta, toolCallsObserved: this.toolCallsObserved });
      return;
    }
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const content = update.content;
      const text = typeof content === "string"
        ? content
        : content && typeof content === "object" && typeof (content as { text?: unknown }).text === "string"
          ? (content as { text: string }).text
          : "";
      if (kind === "agent_message_chunk") {
        if (text) this.invalidEnvelope.pushText(text);
      } else {
        this.invalidEnvelope.flush();
        this.quotaBanner.onNonTextActivity();
        if (text) this.output.push("thinking_delta", text);
      }
    }
  }
}
