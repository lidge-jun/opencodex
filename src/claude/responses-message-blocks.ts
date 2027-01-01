import type { TranslatorBudget } from "../lib/translator-budget";
import { decodeReasoningEnvelope, encodeReasoningEnvelope, isFutureReasoningEnvelope } from "../responses/reasoning-envelope";
import { createEmptyReasoningGuard } from "./empty-reasoning-guard";
import {
  anthropicUsage, boundedReasoningIdentity, isClaudeWebSearchToolName, isRec, messageSnapshot,
  nativeEncryptedReasoning, parseToolArguments, sanitizeWebSearchInput, uuid, webSearchPairFromItem, type Rec,
} from "./outbound-wire";
import { appendBufferedText } from "./responses-frame-decoder";

interface ThinkingBlock {
  kind: "thinking";
  text: string;
  bytes: number;
  partKey?: string;
  itemKey?: string;
  signature?: string;
  native?: { enc: string; id?: string };
}

interface ToolBlock {
  kind: "tool_use";
  index: number;
  callId: string;
  bufferedArgs?: { text: string; bytes: number };
  emitted: boolean;
}

type OpenBlock = ThinkingBlock | ToolBlock | { kind: "text"; index: number };

const REFUSAL_ENTRY_BYTES = 64;

export interface MessageBlockOptions {
  translatorBudget: TranslatorBudget;
  /** Prompt measurement for message_start when the upstream supplied no confirmed usage. */
  inputTokenFloor?: number;
  nativeReasoningTagFor?: (blob: string) => string | undefined;
  /** Called once per visible text delta enqueued for the client, without the text. */
  onTextDelta?: () => void;
}

export class ResponsesMessageBlocks {
  private readonly guard = createEmptyReasoningGuard();
  private readonly budget: TranslatorBudget;
  private open?: OpenBlock;
  private nextIndex = 0;
  private earlyUsage?: Rec;
  private progressMirrorId?: string;
  started = false;
  sawToolUse = false;
  sawRefusal = false;
  private readonly refusals = new Map<string, { text: string; bytes: number }>();
  webSearchRequests = 0;

  constructor(
    private readonly model: string,
    private readonly opts: MessageBlockOptions,
    private readonly emit: (name: string, data: Rec) => void,
  ) {
    this.budget = opts.translatorBudget;
  }

  observeUsage(response: Rec) {
    const usage = isRec(response.usage) ? response.usage : undefined;
    if (!this.started && usage && typeof usage.input_tokens === "number") this.earlyUsage = anthropicUsage(usage);
  }

  ensureStarted() {
    if (this.started) return;
    this.started = true;
    this.emit("message_start", {
      type: "message_start",
      message: messageSnapshot(this.model, this.earlyUsage, this.opts.inputTokenFloor),
    });
    this.emit("ping", { type: "ping" });
  }

  isMirror(name: string, data: Rec) {
    const id = this.progressMirrorId;
    if (!id || (data.item_id !== id && (!isRec(data.item) || data.item.id !== id))) return false;
    if (name === "response.output_item.done") this.progressMirrorId = undefined;
    return true;
  }

  private startBlock(content_block: Rec) {
    const index = this.nextIndex++;
    this.emit("content_block_start", { type: "content_block_start", index, content_block });
    return index;
  }

  private delta(index: number, delta: Rec) {
    this.emit("content_block_delta", { type: "content_block_delta", index, delta });
  }

  private stopBlock(index: number) {
    this.emit("content_block_stop", { type: "content_block_stop", index });
  }

  releaseThinking() {
    if (this.open?.kind !== "thinking") return;
    this.budget.releaseRetained(this.open.bytes, { kind: "reasoning" });
    this.open.bytes = 0;
  }

  discard() {
    this.releaseThinking();
    if (this.open?.kind === "tool_use" && this.open.callId) this.budget.closeCall(this.open.callId);
    this.open = undefined;
  }

  close(ending = false) {
    const block = this.open;
    if (!block) return;
    if (block.kind === "thinking") {
      this.emitThinking(block, ending);
    } else {
      if (block.kind === "tool_use" && block.bufferedArgs && !block.emitted) {
        this.emitSearchArguments(block, block.bufferedArgs.text);
      }
      this.stopBlock(block.index);
    }
    this.discard();
  }

  private emitThinking(block: ThinkingBlock, ending: boolean) {
    const native = block.native;
    const tag = native && this.opts.nativeReasoningTagFor?.(native.enc);
    if (!block.text && !block.signature && !tag) return;
    if (block.text.trim()) this.guard.progress();
    else if (!ending) this.guard.emptyBlock();
    // Delay the index until closure so redactions precede the signed text.
    const index = this.startBlock({ type: "thinking", thinking: "", signature: "" });
    if (block.text) this.delta(index, { type: "thinking_delta", thinking: block.text });
    const signature = block.signature ?? encodeReasoningEnvelope({
      txt: block.text,
      ...(tag ? { nat: { ...native, model: this.model, tag } } : {}),
    }, this.budget);
    this.delta(index, { type: "signature_delta", signature });
    this.stopBlock(index);
  }

  text(value: unknown) {
    if (typeof value !== "string" || !value) return;
    this.ensureStarted();
    if (this.open?.kind !== "text") {
      this.close();
      this.open = { kind: "text", index: this.startBlock({ type: "text", text: "" }) };
    }
    this.guard.text(value);
    this.delta(this.open.index, { type: "text_delta", text: value });
    this.opts.onTextDelta?.();
  }

  private refusal(outputIndex: unknown, contentIndex: unknown, value: unknown, delta: boolean) {
    if (typeof value !== "string" || !value) return;
    // Without a position a later snapshot cannot be matched; the terminal response supplies one.
    if (!Number.isSafeInteger(outputIndex) || !Number.isSafeInteger(contentIndex)) return;
    const key = `${outputIndex}:${contentIndex}`;
    let part = this.refusals.get(key);
    if (!part) {
      this.budget.chargeRetained(REFUSAL_ENTRY_BYTES, { kind: "retained_collectors" });
      part = { text: "", bytes: 0 };
      this.refusals.set(key, part);
    }
    this.sawRefusal = true;
    // Delivered text cannot be withdrawn, so a shorter or conflicting snapshot adds nothing.
    if (!delta && !value.startsWith(part.text)) return;
    const suffix = delta ? value : value.slice(part.text.length);
    if (!suffix) return;
    appendBufferedText(part, suffix, this.budget, { kind: "retained_collectors" });
    this.text(suffix);
  }

  refusalEvent(data: Rec, delta: boolean) {
    this.refusal(data.output_index, data.content_index, delta ? data.delta : data.refusal, delta);
  }

  refusalPart(outputIndex: unknown, contentIndex: unknown, part: unknown) {
    if (isRec(part) && part.type === "refusal") this.refusal(outputIndex, contentIndex, part.refusal, false);
  }

  private refusalItem(outputIndex: unknown, item: Rec) {
    if (item.type !== "message" || !Array.isArray(item.content)) return;
    item.content.forEach((part, contentIndex) => this.refusalPart(outputIndex, contentIndex, part));
  }

  refusalSnapshot(response: Rec) {
    const output = Array.isArray(response.output) ? response.output : [];
    const parts = output.flatMap((item, outputIndex) =>
      isRec(item) && item.type === "message" && Array.isArray(item.content)
        ? item.content.flatMap((part, contentIndex) => isRec(part) && part.type === "refusal" && typeof part.refusal === "string" && part.refusal
          ? [{ outputIndex, contentIndex, key: `${outputIndex}:${contentIndex}`, text: part.refusal }] : [])
        : []);
    // A terminal response may renumber its output. Each delivered part accounts for one terminal part:
    // the same text at its own position first, then the same text elsewhere, then a longer text in place.
    const delivered = new Map(this.refusals);
    const keysByText = new Map<string, string[]>();
    for (const [key, { text }] of delivered) {
      const keys = keysByText.get(text);
      if (keys) keys.push(key);
      else keysByText.set(text, [key]);
    }
    const missing = parts
      .filter(({ key, text }) => delivered.get(key)?.text !== text || !delivered.delete(key))
      .filter(({ text }) => {
        const keys = keysByText.get(text) ?? [];
        while (keys.length > 0) if (delivered.delete(keys.pop()!)) return false;
        return true;
      });
    for (const { outputIndex, contentIndex, key, text } of missing) {
      if (delivered.has(key)) this.refusal(outputIndex, contentIndex, text, false);
      else {
        this.sawRefusal = true;
        this.text(text);
      }
    }
    this.releaseRefusals();
  }

  releaseRefusals() {
    for (const part of this.refusals.values()) {
      this.budget.releaseRetained(REFUSAL_ENTRY_BYTES + part.bytes, { kind: "retained_collectors" });
    }
    this.refusals.clear();
  }

  private ensureThinking(): ThinkingBlock {
    this.ensureStarted();
    if (this.open?.kind !== "thinking") {
      this.close();
      this.open = { kind: "thinking", text: "", bytes: 0 };
    }
    return this.open;
  }

  private matchThinking(itemId: unknown) {
    const key = boundedReasoningIdentity(itemId);
    if (this.open?.kind === "thinking" && this.open.itemKey !== key) this.close();
    return key;
  }

  reasoning(name: string, data: Rec) {
    if (typeof data.delta !== "string" || !data.delta) return;
    this.guard.text(data.delta);
    const itemKey = this.matchThinking(data.item_id);
    const block = this.ensureThinking();
    const partKey = name === "response.reasoning_summary_text.delta"
      ? "s" + boundedReasoningIdentity(data.summary_index)
      : "c" + boundedReasoningIdentity(data.content_index);
    const separator = block.partKey !== undefined && block.partKey !== partKey ? "\n\n" : "";
    appendBufferedText(block, separator + data.delta, this.budget, { kind: "reasoning" });
    block.itemKey = itemKey;
    block.partKey = partKey;
  }

  private finishReasoning(item: Rec) {
    const encrypted = typeof item.encrypted_content === "string" ? item.encrypted_content : "";
    const env = encrypted ? decodeReasoningEnvelope(encrypted, this.budget) : null;
    const redactions = env?.red ?? [];
    this.matchThinking(item.id);
    if (redactions.length > 0) {
      this.ensureStarted();
      if (this.open?.kind !== "thinking") this.close();
    }
    for (const data of redactions) {
      this.guard.emptyBlock();
      this.stopBlock(this.startBlock({ type: "redacted_thinking", data }));
    }
    const native = nativeEncryptedReasoning(encrypted);
    const signature = env?.sig ?? (isFutureReasoningEnvelope(encrypted) ? encrypted : undefined);
    if ((signature || native) && this.open?.kind !== "thinking") this.ensureThinking();
    const block = this.open;
    if (block?.kind !== "thinking") return;
    if (env?.upd && typeof env.txt === "string") {
      this.progressMirrorId = env.upd;
      const bytes = Buffer.byteLength(env.txt);
      this.budget.chargeRetained(bytes, { kind: "reasoning" });
      this.budget.releaseRetained(block.bytes, { kind: "reasoning" });
      block.text = env.txt;
      block.bytes = bytes;
    }
    if (signature) block.signature = signature;
    if (native) block.native = typeof item.id === "string" && item.id.length > 0 ? { enc: native, id: item.id } : { enc: native };
    this.close();
  }

  addItem(item: unknown) {
    if (!isRec(item) || item.type !== "function_call") return;
    this.ensureStarted();
    this.close();
    this.guard.progress();
    this.sawToolUse = true;
    const name = typeof item.name === "string" ? item.name : "";
    const callId = typeof item.call_id === "string" ? item.call_id : "toolu_" + uuid();
    const index = this.startBlock({ type: "tool_use", id: callId, name, input: {} });
    this.budget.openCall(callId);
    this.open = {
      kind: "tool_use", index, callId, emitted: false,
      bufferedArgs: isClaudeWebSearchToolName(name) ? { text: "", bytes: 0 } : undefined,
    };
  }

  toolArguments(value: unknown, done: boolean) {
    const block = this.open;
    if (block?.kind !== "tool_use" || typeof value !== "string" || !value) return;
    if (done && (block.bufferedArgs || block.emitted)) return;
    if (block.bufferedArgs) {
      appendBufferedText(block.bufferedArgs, value, this.budget, {
        kind: "tool_args", ...(block.callId ? { callId: block.callId } : {}),
      });
      return;
    }
    this.delta(block.index, { type: "input_json_delta", partial_json: value });
    block.emitted = true;
  }

  private emitSearchArguments(block: ToolBlock, raw: string) {
    const input = sanitizeWebSearchInput(parseToolArguments(raw));
    this.delta(block.index, { type: "input_json_delta", partial_json: JSON.stringify(input) });
    block.emitted = true;
  }

  private serverSearch(item: Rec) {
    this.ensureStarted();
    this.close();
    const pair = webSearchPairFromItem(item);
    if (!pair) return;
    const index = this.startBlock({ type: "server_tool_use", id: pair.id, name: pair.name });
    this.delta(index, { type: "input_json_delta", partial_json: JSON.stringify(pair.input) });
    this.stopBlock(index);
    this.stopBlock(this.startBlock({ type: pair.resultType, tool_use_id: pair.id, content: pair.resultContent }));
    if (pair.completed && pair.name === "web_search") this.webSearchRequests++;
  }

  finishItem(item: unknown, outputIndex: unknown) {
    if (!isRec(item)) return;
    if (item.type !== "reasoning" && item.type !== "message") this.guard.progress();
    switch (item.type) {
      case "web_search_call":
        this.serverSearch(item);
        break;
      case "function_call":
        if (this.open?.kind !== "tool_use") return;
        if (this.open.bufferedArgs && !this.open.emitted) {
          const raw = typeof item.arguments === "string" && item.arguments ? item.arguments : this.open.bufferedArgs.text;
          this.emitSearchArguments(this.open, raw);
        } else this.toolArguments(item.arguments, true);
        this.close();
        break;
      case "message":
        this.refusalItem(outputIndex, item);
        if (this.open?.kind === "text") this.close();
        break;
      case "reasoning":
        this.finishReasoning(item);
        break;
    }
  }
}
