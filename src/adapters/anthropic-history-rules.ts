import { isLikelyRealAnthropicThinkingSignature, isProviderIssuedThinkingSignature } from "../responses/reasoning-envelope";
import type { OcxParsedRequest, OcxThinkingContent } from "../types";

export class AnthropicHistoryRules {
  readonly persistent: boolean;
  /** An ordinary turn repeats the managed form of the history, but repairs what it cannot carry. */
  readonly keepsToolPairs: boolean;
  private readonly calls = new Set<string>();

  constructor(private readonly parsed: OcxParsedRequest) {
    this.persistent = parsed._providerPersistent !== undefined;
    this.keepsToolPairs = this.persistent || parsed._preserveAssistantOrder === true;
  }

  checkThinking(part: OcxThinkingContent): void {
    if (this.persistent && (this.parsed._stripReasoningEncryptedContent === true
      || !isLikelyRealAnthropicThinkingSignature(part.signature)
        && (part.thinking || !part.redacted?.length || isProviderIssuedThinkingSignature(part.signature)))) {
      throw new Error("Persistent thinking state cannot be replayed");
    }
  }

  checkCall(id: string, wireId: string | undefined): void {
    if (!this.persistent) return;
    if (!wireId || wireId !== id) throw new Error("Persistent tool call identity changed");
    if (this.calls.has(wireId)) throw new Error("Persistent tool call is duplicated");
    this.calls.add(wireId);
  }

  checkReplay(kept: readonly unknown[], all: readonly unknown[]): void {
    if (this.persistent && (!kept.length || kept.length !== all.length)) throw new Error("Persistent history cannot be replayed");
  }

  refuseToolResult(problem: "duplicated or unpaired" | "missing" | "unpaired"): void {
    if (this.persistent) throw new Error("Persistent tool result is " + problem);
  }

  refuseSyntheticInput(): void {
    if (this.persistent) throw new Error("Persistent request requires real input or tool results");
  }
}
