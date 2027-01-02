import { anthropicProgressItems } from "../responses/anthropic-progress";
import {
  createCitationMarkerFilter, createMemoryCitationEscaper, passthroughMemoryCitationEscaper, stripCitationMarkers,
} from "../responses/citation-markers";
import type { AdapterEvent, AnthropicServerBlocks, OcxMessagePhase } from "../types";
import { appendSafeWebSearchSource, safeWebSearchSources } from "../web-search/sources";
import { emptyChunks, joinChunks, webSearchAction, webSearchCellItemId, type OutputItem } from "./internal";
import { bytesOf } from "./output-ledger";
import type { SseReasoning } from "./sse-reasoning";
import type { SseState } from "./sse-state";

export class SseMessages {
  private currentWebSearch: { itemId: string; eventId: string; outputIndex: number } | null = null;
  private pendingWebSources: { url: string; title?: string }[] = [];
  private pendingWebSourceBytes = 0;

  constructor(private readonly state: SseState, private readonly reasoning: SseReasoning) {}

  releasePendingWebSources() {
    if (this.pendingWebSources.length === 0) return;
    this.pendingWebSources = [];
    this.state.budget.releaseRetained(this.pendingWebSourceBytes, { kind: "tool_search_sources" });
    this.pendingWebSourceBytes = 0;
  }

  private takeWebAnnotations(): { type: string; url: string; title?: string; start_index: number; end_index: number }[] {
    if (this.pendingWebSources.length === 0) return [];
    const anns = this.pendingWebSources.map(s => ({
      type: "url_citation", url: s.url, title: s.title || s.url, start_index: 0, end_index: 0,
    }));
    const annotationBytes = bytesOf(JSON.stringify(anns));
    const reservation = this.state.budget.reserveTransient(annotationBytes, { kind: "retained_collectors" });
    reservation.commitRetained();
    this.releasePendingWebSources();
    return anns;
  }

  closeCurrentMessage(inferredPhase?: OcxMessagePhase, keepSources = false) {
    if (!this.state.currentMsg) return;
    const trailing = this.state.currentMsg.citationFilter.flush();
    const escapedTrailing = trailing ? this.state.currentMsg.memoryCitationEscaper.push(trailing) : "";
    const heldTail = this.state.currentMsg.memoryCitationEscaper.pending();
    const resolvedTail = heldTail ? this.state.escapeVisibleTags(heldTail) : "";
    this.state.currentMsg.heldBytes = this.state.ledger.replaceRetainedString(this.state.currentMsg.heldBytes, "", "live_transient");
    const finalDelta = escapedTrailing + resolvedTail;
    if (finalDelta) {
      this.state.emit("response.output_text.delta", {
        item_id: this.state.currentMsg.itemId, output_index: this.state.currentMsg.outputIndex,
        content_index: 0, delta: finalDelta,
      });
    }
    const messageText = this.state.escapeVisibleTags(stripCitationMarkers(joinChunks(this.state.currentMsg.text)));
    const phase = this.state.currentMsg.phase ?? inferredPhase;
    const annotations = keepSources ? [] : this.takeWebAnnotations();
    this.state.emit("response.output_text.done", {
      item_id: this.state.currentMsg.itemId, output_index: this.state.currentMsg.outputIndex, content_index: 0, text: messageText,
    });
    this.state.emit("response.content_part.done", {
      item_id: this.state.currentMsg.itemId, output_index: this.state.currentMsg.outputIndex, content_index: 0,
      part: { type: "output_text", text: messageText, annotations },
    });
    const item = {
      type: "message", id: this.state.currentMsg.itemId, status: "completed", role: "assistant",
      content: [{ type: "output_text", text: messageText, annotations }],
      ...(phase ? { phase } : {}),
    };
    this.state.emit("response.output_item.done", { output_index: this.state.currentMsg.outputIndex, item });
    this.state.ledger.pushOutput(item as OutputItem, this.state.currentMsg.text.bytes + bytesOf(JSON.stringify(annotations)));
    this.state.outputIndex++;
    this.state.currentMsg = null;
    if (this.reasoning.pendingSignatureAfterOutput) this.reasoning.flushHiddenReasoningEnvelope(item.id);
  }

  closeCurrentWebSearch(status: "completed" | "failed", queries: string[], sources?: { url: string; title?: string }[], anthropic?: AnthropicServerBlocks) {
    if (!this.currentWebSearch) return;
    const item = {
      type: "web_search_call", id: this.currentWebSearch.itemId, status,
      action: webSearchAction(queries, anthropic),
      ...(sources && sources.length > 0 ? { sources } : {}),
      ...(anthropic ? { anthropic_blocks: anthropic } : {}),
    };
    this.state.emit("response.output_item.done", { output_index: this.currentWebSearch.outputIndex, item });
    this.state.ledger.pushOutput(item as OutputItem);
    this.state.outputIndex++;
    this.currentWebSearch = null;
  }

  progress(event: Extract<AdapterEvent, { type: "text_delta" }>, signature: string) {
    for (const item of anthropicProgressItems(event.text, signature, this.state.budget, this.state.escapeTags, this.state.replayCacheScope)) {
      this.state.emit("response.output_item.added", { output_index: this.state.outputIndex, item: { ...item, ...(item.type === "message" ? { status: "in_progress", content: [] } : {}) } });
      if (item.type === "message") {
        const part = item.content![0];
        this.state.emit("response.content_part.added", { item_id: item.id, output_index: this.state.outputIndex, content_index: 0, part: { ...part, text: "" } });
        const visibleText = this.state.escapeVisibleTags(event.text);
        this.state.emit("response.output_text.delta", { item_id: item.id, output_index: this.state.outputIndex, content_index: 0, delta: visibleText });
        this.state.emit("response.output_text.done", { item_id: item.id, output_index: this.state.outputIndex, content_index: 0, text: visibleText });
        this.state.emit("response.content_part.done", { item_id: item.id, output_index: this.state.outputIndex, content_index: 0, part });
      }
      this.state.emit("response.output_item.done", { output_index: this.state.outputIndex, item });
      this.state.ledger.pushOutput(item as OutputItem);
      this.state.outputIndex++;
    }
  }

  text(event: Extract<AdapterEvent, { type: "text_delta" }>) {
    if (this.state.currentMsg && event.phase !== undefined && this.state.currentMsg.phase !== event.phase) {
      this.closeCurrentMessage("commentary");
    }
    if (!this.state.currentMsg) {
      const itemId = this.state.outputItemId("message", "msg");
      const item = {
        type: "message", id: itemId, status: "in_progress", role: "assistant",
        content: [] as { type: string; text: string; annotations: never[] }[],
        ...(event.phase ? { phase: event.phase } : {}),
      };
      this.state.emit("response.output_item.added", { output_index: this.state.outputIndex, item });
      this.state.emit("response.content_part.added", {
        item_id: itemId, output_index: this.state.outputIndex, content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      });
      this.state.currentMsg = {
        itemId, outputIndex: this.state.outputIndex, text: emptyChunks(),
        citationFilter: createCitationMarkerFilter(),
        memoryCitationEscaper: this.state.escapeTags ? createMemoryCitationEscaper() : passthroughMemoryCitationEscaper,
        heldBytes: 0,
        ...(event.phase ? { phase: event.phase } : {}),
      };
    }
    this.state.currentMsg.text = this.state.ledger.appendString(
      this.state.currentMsg.text,
      event.text,
      "retained_collectors",
    );
    const visible = this.state.currentMsg.citationFilter.push(event.text);
    const emitted = visible ? this.state.currentMsg.memoryCitationEscaper.push(visible) : "";
    this.state.currentMsg.heldBytes = this.state.ledger.replaceRetainedString(
      this.state.currentMsg.heldBytes, this.state.currentMsg.memoryCitationEscaper.pending(), "live_transient");
    if (emitted) {
      this.state.emit("response.output_text.delta", {
        item_id: this.state.currentMsg.itemId, output_index: this.state.currentMsg.outputIndex,
        content_index: 0, delta: emitted,
      });
    }
  }

  beginSearch(event: Extract<AdapterEvent, { type: "web_search_call_begin" | "web_search_call_end" }>) {
    if (this.currentWebSearch) this.closeCurrentWebSearch("completed", []);
    const wsItemId = webSearchCellItemId(event.itemId);
    this.state.emit("response.output_item.added", {
      output_index: this.state.outputIndex,
      item: { type: "web_search_call", id: wsItemId, status: "in_progress" },
    });
    this.currentWebSearch = { itemId: wsItemId, eventId: event.id, outputIndex: this.state.outputIndex };
  }

  endSearch(event: Extract<AdapterEvent, { type: "web_search_call_end" }>) {
    if (!this.currentWebSearch || this.currentWebSearch.eventId !== event.id) this.beginSearch(event);
    const safeSources = safeWebSearchSources(event.sources);
    this.closeCurrentWebSearch(event.status ?? "completed", event.queries, safeSources, event.anthropic);
    if (safeSources.length > 0) {
      for (const source of safeSources) {
        if (appendSafeWebSearchSource(this.pendingWebSources, source)) {
          this.pendingWebSourceBytes += this.state.ledger.chargeValue(source, "tool_search_sources");
        }
      }
    }
  }

  discardSearch() {
    this.currentWebSearch = null;
    this.releasePendingWebSources();
  }
}
