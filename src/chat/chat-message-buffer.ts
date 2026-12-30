import type { TranslatorBudget } from "../lib/translator-budget";
import { appendedUtf8Bytes, completionId, type Rec } from "./outbound-wire";

type TextField = "content" | "refusal" | "reasoning";

export class ChatMessageBuffer {
  private content = "";
  private refusal: string | null = null;
  private reasoning = "";
  private readonly details: Rec[] = [];
  private readonly bytes = { content: 0, refusal: 0, reasoning: 0, details: 0 };

  constructor(private readonly budget?: TranslatorBudget) {}

  appendPart(field: TextField, text: string): void {
    if (text) this.append(field, text);
    else if (field === "refusal") this.refusal ??= "";
  }

  append(field: TextField, fragment: string): void {
    const previous = this[field] ?? "";
    const previousBytes = this.bytes[field];
    const nextBytes = appendedUtf8Bytes(previous, previousBytes, fragment);
    const scope = { kind: "retained_collectors" as const };
    const reservation = this.budget?.reserveTransient(nextBytes, scope);
    try {
      const next = previous + fragment;
      reservation?.commitRetained();
      this.budget?.releaseRetained(previousBytes, scope);
      this.bytes[field] = nextBytes;
      this[field] = next;
    } catch (error) {
      reservation?.release();
      throw error;
    }
  }

  get detailCount(): number {
    return this.details.length;
  }

  addDetails(entries: Rec[] | Rec): void {
    if (this.budget) {
      const bytes = Buffer.byteLength(JSON.stringify(entries));
      this.budget.chargeRetained(bytes, { kind: "retained_collectors" });
      this.bytes.details += bytes;
    }
    if (Array.isArray(entries)) this.details.push(...entries);
    else this.details.push(entries);
  }

  release(): void {
    const { content, refusal, reasoning, details } = this.bytes;
    this.budget?.releaseRetained(content + refusal + reasoning + details, { kind: "retained_collectors" });
  }

  completion(model: string, finishReason: string, toolCalls: Rec[], usage: Rec, serviceTier: unknown): Rec {
    const message: Rec = {
      role: "assistant",
      content: this.content || null,
      refusal: this.refusal,
    };
    if (this.reasoning) message.reasoning_content = this.reasoning;
    if (this.details.length) message.reasoning_details = this.details;
    if (toolCalls.length) message.tool_calls = toolCalls;
    return {
      id: completionId(),
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message, finish_reason: finishReason, logprobs: null }],
      usage,
      ...(typeof serviceTier === "string" ? { service_tier: serviceTier } : {}),
    };
  }
}
