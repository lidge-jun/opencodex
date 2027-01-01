/** Leading-output echo/routing-commentary quarantine and midstream envelope filter for Cursor turns. */
import { debugProviderDiagnostic } from "../../lib/debug";
import { ToolEnvelopeEchoFilter } from "../../lib/tool-envelope-echo-filter";
import type { AdapterEvent, OcxParsedRequest } from "../../types";
import type { ActiveCursorClientToolTraceTurn } from "./client-tool-trace";
import { cursorReplaysToolResultInRoot, isCursorExternalWireModel } from "./discovery";
import {
  CURSOR_OUTPUT_GUARD_MAX_HOLD_BYTES,
  CursorEnvelopeEchoSniffer,
  CursorMidstreamEchoObserver,
  CursorRoutingCommentaryError,
  CursorRoutingCommentarySniffer,
  CursorToolResultEchoError,
} from "./envelope-echo";
import { cursorRequestHasShellAlias, cursorRequestUsesCodeMode } from "./tool-definitions";
import { cursorUsesPlainToolWording } from "./tool-wording";
import { CursorReplyFingerprint } from "./principal-checkpoint";
import type { CursorRunRequest } from "./types";

const GUARD_EVENT_OVERHEAD_BYTES = 64;
const ECHO_SNIFF_FEED_MAX_CHARS = 512;
const ROUTING_SNIFF_FEED_MAX_CHARS = 2048;
const guardEncoder = new TextEncoder();

function projectedGuardEventBytes(event: AdapterEvent): number {
  return GUARD_EVENT_OVERHEAD_BYTES
    + (event.type === "text_delta"
      ? Buffer.byteLength(event.text, "utf8")
      : event.type === "thinking_delta"
        ? Buffer.byteLength(event.thinking, "utf8")
        : 0);
}

function boundedSniffText(text: string, maxChars: number): string {
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

interface CursorTurnOutputGuardOptions {
  parsed: OcxParsedRequest;
  activeRequest: CursorRunRequest;
  emit: (event: AdapterEvent) => void;
  traceTurn?: ActiveCursorClientToolTraceTurn;
  onEmittedOutput: () => void;
  onMidstreamEcho: () => void;
}

export class CursorTurnOutputGuard {
  private readonly echoSniffer?: CursorEnvelopeEchoSniffer;
  private readonly midstreamObserver?: CursorMidstreamEchoObserver;
  private readonly midstreamFilter?: ToolEnvelopeEchoFilter;
  private readonly routingCommentarySniffer?: CursorRoutingCommentarySniffer;
  private guardHeld: AdapterEvent[] = [];
  private guardHeldBytes = 0;
  private readonly reply = new CursorReplyFingerprint();

  constructor(private readonly options: CursorTurnOutputGuardOptions) {
    const { parsed, activeRequest } = options;
    const replaysToolResult = (parsed.context.messages ?? []).some(message => message.role === "toolResult");
    if (isCursorExternalWireModel(activeRequest.modelId) && replaysToolResult) {
      this.echoSniffer = new CursorEnvelopeEchoSniffer();
    }
    if (cursorReplaysToolResultInRoot(activeRequest.modelId) && replaysToolResult) {
      this.midstreamObserver = new CursorMidstreamEchoObserver();
      this.midstreamFilter = new ToolEnvelopeEchoFilter();
    }
    if (
      isCursorExternalWireModel(activeRequest.modelId)
      && !cursorUsesPlainToolWording(activeRequest.modelId)
      && (cursorRequestUsesCodeMode(activeRequest.tools, activeRequest.toolChoice)
        || cursorRequestHasShellAlias(activeRequest.tools))
    ) {
      this.routingCommentarySniffer = new CursorRoutingCommentarySniffer();
    }
  }

  private guardsSettled(): boolean {
    return (!this.echoSniffer || this.echoSniffer.settled)
      && (!this.routingCommentarySniffer || this.routingCommentarySniffer.settled);
  }

  private emitObserved(event: AdapterEvent): void {
    const { emit, traceTurn } = this.options;
    if (event.type === "tool_call_start") {
      traceTurn?.noteRelayedTool(event.name, event.id);
      this.reply.noteToolCall(event.id);
      emit(event);
      return;
    }
    if (event.type !== "text_delta") { emit(event); return; }
    this.midstreamObserver?.feed(event.text);
    const text = this.midstreamFilter?.feed(event.text) ?? event.text;
    if (this.midstreamFilter?.matched) this.options.onMidstreamEcho();
    if (text) {
      traceTurn?.noteRelayedText();
      this.reply.noteText(text);
      emit({ ...event, text });
    }
  }

  private releaseGuardHeld(): void {
    for (const held of this.guardHeld) {
      if (held.type !== "heartbeat") this.options.onEmittedOutput();
      this.emitObserved(held);
    }
    this.guardHeld = [];
    this.guardHeldBytes = 0;
  }

  private holdGuardEvent(event: AdapterEvent): boolean {
    if (this.guardHeldBytes + projectedGuardEventBytes(event) > CURSOR_OUTPUT_GUARD_MAX_HOLD_BYTES) {
      this.echoSniffer?.finish();
      this.routingCommentarySniffer?.finish();
      this.releaseGuardHeld();
      if (event.type !== "heartbeat") this.options.onEmittedOutput();
      this.emitObserved(event);
      return false;
    }
    this.guardHeld.push(event);
    this.guardHeldBytes += guardEncoder.encode(JSON.stringify(event)).byteLength;
    if (this.guardHeldBytes <= CURSOR_OUTPUT_GUARD_MAX_HOLD_BYTES) return true;
    this.echoSniffer?.finish();
    this.routingCommentarySniffer?.finish();
    this.releaseGuardHeld();
    return false;
  }

  private feedTextDeltaWhileArmed(event: Extract<AdapterEvent, { type: "text_delta" }>): void {
    // Classify before the aggregate hold cap so an oversized first delta cannot disarm the sniffers.
    if (this.echoSniffer && !this.echoSniffer.settled) {
      const decision = this.echoSniffer.feed(boundedSniffText(event.text, ECHO_SNIFF_FEED_MAX_CHARS));
      if (decision.kind === "echo") {
        this.guardHeld = [];
        throw new CursorToolResultEchoError(decision.marker);
      }
    }
    if (this.routingCommentarySniffer && !this.routingCommentarySniffer.settled) {
      const decision = this.routingCommentarySniffer.feed(boundedSniffText(event.text, ROUTING_SNIFF_FEED_MAX_CHARS));
      if (decision.kind === "hallucination") {
        this.guardHeld = [];
        throw new CursorRoutingCommentaryError();
      }
    }
    if (this.holdGuardEvent(event) && this.guardsSettled()) this.releaseGuardHeld();
  }

  /** Feed one mapped event; returns true (narrowed to `done`) when ready for terminal finalization. */
  handleEvent(event: AdapterEvent): event is Extract<AdapterEvent, { type: "done" }> {
    if (!this.guardsSettled()) {
      if (event.type === "text_delta") { this.feedTextDeltaWhileArmed(event); return false; }
      if (event.type === "thinking_delta") { this.holdGuardEvent(event); return false; }
      if (event.type !== "heartbeat") {
        this.echoSniffer?.finish();
        const routingDecision = this.routingCommentarySniffer?.finish();
        if (routingDecision?.kind === "hallucination") {
          this.guardHeld = [];
          throw new CursorRoutingCommentaryError();
        }
        this.releaseGuardHeld();
      }
    }
    if (event.type !== "heartbeat") this.options.onEmittedOutput();
    if (event.type === "done") return true;
    this.emitObserved(event);
    return false;
  }

  flushBeforeDone(): void {
    const { activeRequest, emit, traceTurn } = this.options;
    const suffix = this.midstreamFilter?.finish();
    if (this.midstreamFilter?.matched || this.midstreamFilter?.unverifiedMarker) {
      this.options.onMidstreamEcho();
    }
    if (suffix) {
      traceTurn?.noteRelayedText();
      this.reply.noteText(suffix);
      emit({ type: "text_delta", text: suffix });
    }
    activeRequest._replyFingerprint = this.reply.value();
    for (const finding of this.midstreamObserver?.findings() ?? []) {
      debugProviderDiagnostic("cursor", "midstream-envelope-echo", {
        wireModel: activeRequest.modelId,
        conversationHash: activeRequest.conversationId.slice(0, 16),
        marker: finding.marker,
        offset: finding.offset,
        callIdCorrupt: finding.callIdCorrupt,
      });
    }
  }
}
