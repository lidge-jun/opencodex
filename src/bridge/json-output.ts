import type { TranslatorBudget } from "../lib/translator-budget";
import { anthropicProgressItems, encodeAnthropicReasoning } from "../responses/anthropic-progress";
import { escapeMemoryCitationMentions, stripCitationMarkers } from "../responses/citation-markers";
import { encodeCompactionSummary } from "../responses/compaction";
import { encodeReasoningEnvelope, type ReasoningEnvelope } from "../responses/reasoning-envelope";
import { rememberReasoningForCall } from "../responses/reasoning-replay-cache";
import type { AdapterEvent, OcxMessagePhase } from "../types";
import { appendSafeWebSearchSource, safeWebSearchSources } from "../web-search/sources";
import { emptyChunks, joinChunks, uuid, webSearchAction, webSearchCellItemId, type OutputItem } from "./internal";
import { JsonTools, type JsonToolOptions } from "./json-tools";
import { bytesOf, createOutputLedger } from "./output-ledger";
import type { MaxOutputCompletionOptions } from "./max-output-completion";

export type JsonOutputOptions = MaxOutputCompletionOptions & JsonToolOptions & {
  hideThinkingSummary?: boolean;
  /** Internal Chat delivery override for raw reasoning only; summaries keep their policy. */
  chatRawReasoningVisible?: boolean;
  /** Provider policy: suppress raw content-channel reasoning, keep provider-authored summaries. */
  hideRawReasoning?: boolean;
  /** Opt-in verbatim raw reasoning on the summary channel for Chat-to-Responses clients. */
  rawReasoningAsSummary?: boolean;
  escapeMemoryCitationTags?: boolean;
  compactionRetention?: { encode(summary: string): string; commit(): void };
  /**
   * Fold-only callers whose body never reaches the client (direct client encoders): hidden raw
   * reasoning is still handed to the replay cache, but no client-bound `ocxr1` envelope is
   * materialized. Encoding reserves roughly ten times the text against the translator budget,
   * so a block that fit live delivery could otherwise overflow here and lose the cache write.
   */
  omitHiddenReasoningEnvelope?: boolean;
};

export class JsonOutput {
  private readonly ledger;
  private readonly tools;
  private batchCompaction = emptyChunks();
  private currentText = emptyChunks();
  private currentTextPhase: OcxMessagePhase | undefined;
  private currentSummaryReasoning = emptyChunks();
  private currentRawReasoning = emptyChunks();
  private rawReasoningForNextToolCall = "";
  private batchSignature: string | undefined;
  private batchSignatureAfter: string | undefined;
  private batchSignatureBytes = 0;
  private batchRedacted: string[] = [];
  private batchRedactedBytes = 0;
  private batchKiroRedacted: string | undefined;
  private batchKiroRedactedBytes = 0;
  private pendingWebSources: { url: string; title?: string }[] = [];

  constructor(private readonly options: JsonOutputOptions, private readonly budget: TranslatorBudget) {
    this.ledger = createOutputLedger(budget);
    this.tools = new JsonTools(options, budget, this.ledger);
  }

  private flushText(inferredPhase?: OcxMessagePhase, keepSources = false) {
    const currentTextStr = joinChunks(this.currentText);
    if (!currentTextStr) return;
    const phase = this.currentTextPhase ?? inferredPhase;
    const stripped = stripCitationMarkers(currentTextStr);
    const text = this.options.escapeMemoryCitationTags === false ? stripped : escapeMemoryCitationMentions(stripped);
    const sources = keepSources ? [] : this.pendingWebSources.splice(0);
    const sourceBytes = sources.reduce((sum, source) => sum + bytesOf(JSON.stringify(source)), 0);
    const annotations = sources.map(s => ({
      type: "url_citation", url: s.url, title: s.title || s.url, start_index: 0, end_index: 0,
    }));
    const item = {
      type: "message", id: `msg_${uuid()}`, role: "assistant", status: "completed",
      content: [{ type: "output_text", text, annotations }],
      ...(phase ? { phase } : {}),
    } as OutputItem;
    this.ledger.pushOutput(item, this.currentText.bytes);
    this.budget.releaseRetained(sourceBytes, { kind: "tool_search_sources" });
    this.currentText = emptyChunks();
    this.currentTextPhase = undefined;
  }

  private flushSummaryReasoning() {
    const summaryText = joinChunks(this.currentSummaryReasoning);
    if (!summaryText && !this.batchSignature && this.batchRedacted.length === 0) return;
    const envelope: ReasoningEnvelope = {};
    if (this.batchSignature) envelope.sig = this.batchSignature;
    if (this.batchSignatureAfter) envelope.aft = this.batchSignatureAfter;
    if (this.batchRedacted.length > 0) envelope.red = this.batchRedacted;
    const hidden = this.options.hideThinkingSummary === true;
    if (hidden && summaryText && (envelope.sig || envelope.red)) envelope.txt = summaryText;
    const encrypted = envelope.sig || envelope.red || envelope.txt ? encodeAnthropicReasoning(envelope, this.budget, this.options.replayCacheScope, summaryText) : undefined;
    const sourceBytes = this.currentSummaryReasoning.bytes + this.batchSignatureBytes + this.batchRedactedBytes;
    this.batchSignature = undefined;
    this.batchSignatureAfter = undefined;
    this.batchSignatureBytes = 0;
    this.batchRedacted = [];
    this.batchRedactedBytes = 0;
    if (hidden && !encrypted) {
      this.budget.releaseRetained(sourceBytes, { kind: "reasoning" });
      this.currentSummaryReasoning = emptyChunks();
      return;
    }
    const item = {
      type: "reasoning", id: `rs_${uuid()}`,
      summary: !hidden && summaryText ? [{ type: "summary_text", text: summaryText }] : [],
      ...(encrypted ? { encrypted_content: encrypted } : {}),
    } as OutputItem;
    this.ledger.pushOutput(item, sourceBytes, "reasoning");
    this.currentSummaryReasoning = emptyChunks();
  }

  private flushRawReasoning() {
    const rawText = joinChunks(this.currentRawReasoning);
    if (!rawText) return;
    this.rawReasoningForNextToolCall = rawText;
    if (!(this.options.chatRawReasoningVisible ?? !this.options.hideThinkingSummary) || this.options.hideRawReasoning === true) {
      if (this.options.omitHiddenReasoningEnvelope === true) {
        this.budget.releaseRetained(this.currentRawReasoning.bytes, { kind: "reasoning" });
        this.currentRawReasoning = emptyChunks();
        return;
      }
      this.ledger.pushOutput({
        type: "reasoning", id: `rs_${uuid()}`, summary: [],
        encrypted_content: encodeReasoningEnvelope({ txt: rawText }, this.budget),
      }, this.currentRawReasoning.bytes, "reasoning");
      this.currentRawReasoning = emptyChunks();
      return;
    }
    const asSummary = this.options.rawReasoningAsSummary === true;
    this.ledger.pushOutput({
      type: "reasoning", id: `rs_${uuid()}`,
      summary: asSummary ? [{ type: "summary_text", text: rawText }] : [],
      ...(asSummary ? { encrypted_content: encodeReasoningEnvelope({ txt: rawText, rawSummary: true }, this.budget) }
        : { content: [{ type: "reasoning_text", text: rawText }] }),
    }, this.currentRawReasoning.bytes, "reasoning");
    this.currentRawReasoning = emptyChunks();
  }

  private flushContent(keepSources = false) {
    this.flushText("commentary", keepSources);
    this.flushSummaryReasoning();
    this.flushRawReasoning();
  }

  private text(e: Extract<AdapterEvent, { type: "text_delta" }>) {
    if (this.options.compaction && e.anthropicThinkingSignature) return;
    if (e.anthropicThinkingSignature) {
      this.rawReasoningForNextToolCall = "";
      this.flushContent();
      this.tools.flush();
      for (const item of anthropicProgressItems(e.text, e.anthropicThinkingSignature, this.budget, this.options.escapeMemoryCitationTags !== false, this.options.replayCacheScope)) {
        this.ledger.pushOutput(item as OutputItem);
      }
      return;
    }
    if (this.currentText.bytes > 0 && e.phase !== undefined && this.currentTextPhase !== e.phase) this.flushText("commentary");
    if (this.currentSummaryReasoning.bytes > 0) this.flushSummaryReasoning();
    if (this.currentRawReasoning.bytes > 0) this.flushRawReasoning();
    if (e.text.length > 0) this.rawReasoningForNextToolCall = "";
    this.tools.flush();
    if (this.options.compaction) {
      this.batchCompaction = this.ledger.appendString(this.batchCompaction, e.text, "retained_collectors");
    } else {
      if (e.phase !== undefined) this.currentTextPhase = e.phase;
      this.currentText = this.ledger.appendString(this.currentText, e.text, "retained_collectors");
    }
  }

  private signature(e: Extract<AdapterEvent, { type: "thinking_signature" }>) {
    this.batchSignatureBytes = this.ledger.replaceRetainedString(this.batchSignatureBytes, e.signature, "reasoning");
    this.batchSignature = e.signature;
    const lastOutput = this.ledger.output[this.ledger.output.length - 1];
    this.batchSignatureAfter = e.afterOutput && !this.currentText.bytes && !this.tools.open
      && !this.currentSummaryReasoning.bytes && lastOutput
      && (["message", "function_call", "custom_tool_call"].includes(lastOutput.type)
        || (lastOutput.type === "tool_search_call" && lastOutput.execution === "client"))
      ? lastOutput.id : undefined;
  }

  private search(e: Extract<AdapterEvent, { type: "web_search_call_end" }>) {
    this.flushContent();
    this.tools.flush();
    const safeSources = safeWebSearchSources(e.sources);
    this.ledger.pushOutput({
      type: "web_search_call", id: webSearchCellItemId(e.itemId), status: e.status ?? "completed",
      action: webSearchAction(e.queries, e.anthropic),
      ...(safeSources.length > 0 ? { sources: safeSources } : {}),
      ...(e.anthropic ? { anthropic_blocks: e.anthropic } : {}),
    });
    if (safeSources.length > 0) {
      for (const source of safeSources) {
        if (appendSafeWebSearchSource(this.pendingWebSources, source)) {
          this.budget.chargeRetained(bytesOf(JSON.stringify(source)), { kind: "tool_search_sources" });
        }
      }
    }
  }

  handle(e: AdapterEvent): Extract<AdapterEvent, { type: "error" }> | undefined {
    if (this.batchSignature !== undefined && e.type !== "thinking_signature" && e.type !== "heartbeat") {
      this.flushSummaryReasoning();
    }
    switch (e.type) {
      case "assistant_boundary":
        this.flushContent(e.keepSources);
        this.rawReasoningForNextToolCall = "";
        this.tools.flush();
        break;
      case "text_delta":
        this.text(e);
        break;
      case "thinking_delta":
        if (this.currentText.bytes > 0) this.flushText("commentary");
        if (this.currentRawReasoning.bytes > 0) this.flushRawReasoning();
        if (e.thinking.length > 0) this.rawReasoningForNextToolCall = "";
        this.tools.flush();
        this.currentSummaryReasoning = this.ledger.appendString(this.currentSummaryReasoning, e.thinking, "reasoning");
        break;
      case "thinking_signature":
        this.signature(e);
        break;
      case "redacted_thinking": {
        this.flushContent();
        this.tools.flush();
        const dataBytes = bytesOf(e.data);
        this.budget.chargeRetained(dataBytes, { kind: "reasoning" });
        this.batchRedactedBytes += dataBytes;
        this.batchRedacted.push(e.data);
        this.flushSummaryReasoning();
        break;
      }
      case "kiro_redacted_reasoning": {
        const dataBytes = bytesOf(e.data);
        this.budget.chargeRetained(dataBytes, { kind: "reasoning" });
        if (this.batchKiroRedactedBytes > 0) this.budget.releaseRetained(this.batchKiroRedactedBytes, { kind: "reasoning" });
        this.batchKiroRedactedBytes = dataBytes;
        this.batchKiroRedacted = e.data;
        break;
      }
      case "reasoning_raw_delta":
        if (this.currentText.bytes > 0) this.flushText("commentary");
        if (this.currentSummaryReasoning.bytes > 0) this.flushSummaryReasoning();
        this.tools.flush();
        this.currentRawReasoning = this.ledger.appendString(this.currentRawReasoning, e.text, "reasoning");
        break;
      case "tool_call_start":
        this.flushContent();
        if (this.rawReasoningForNextToolCall) {
          rememberReasoningForCall(e.id, this.rawReasoningForNextToolCall, this.options.replayCacheScope);
        }
        this.tools.flush();
        return this.tools.start(e);
      case "tool_call_delta":
        this.tools.delta(e.arguments);
        break;
      case "tool_call_end":
        return this.tools.end(e);
      case "web_search_call_end":
        this.search(e);
        break;
    }
  }

  finish(complete: boolean, compactionEncryptedContent?: string) {
    this.flushText(complete ? "final_answer" : undefined);
    if (this.pendingWebSources.length > 0) {
      const sourceBytes = this.pendingWebSources.reduce((sum, source) => sum + bytesOf(JSON.stringify(source)), 0);
      this.pendingWebSources = [];
      this.budget.releaseRetained(sourceBytes, { kind: "tool_search_sources" });
    }
    this.flushSummaryReasoning();
    this.flushRawReasoning();
    this.tools.flush(complete ? "completed" : "incomplete");
    if (this.batchKiroRedacted) {
      this.ledger.pushOutput({
        type: "reasoning", id: `rs_${uuid()}`, summary: [],
        encrypted_content: encodeReasoningEnvelope({ krc: this.batchKiroRedacted }, this.budget),
      }, this.batchKiroRedactedBytes, "reasoning");
    }
    if (this.options.compaction && complete) {
      const item = {
        type: "compaction", id: `cmp_${uuid()}`,
        encrypted_content: compactionEncryptedContent ?? (this.options.compactionRetention?.encode(joinChunks(this.batchCompaction)) ?? encodeCompactionSummary(joinChunks(this.batchCompaction))),
      };
      this.ledger.pushOutput(item, compactionEncryptedContent ? 0 : this.batchCompaction.bytes);
    }
    return { output: this.ledger.output, undeclaredToolMessage: this.tools.undeclaredToolMessage };
  }
}
