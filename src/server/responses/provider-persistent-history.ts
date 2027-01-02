import { createHmac, randomBytes } from "node:crypto";
import { PERSISTENT_CHECKPOINT, PERSISTENT_EVIDENCE_RECHECK, PERSISTENT_RECHECK, PERSISTENT_RESUME, PERSISTENT_RESUME_TEXT } from "../../config/provider-persistent-prompt";
import { isProviderIssuedThinkingSignature, MAX_CHECKPOINT_RECEIPTS } from "../../responses/reasoning-envelope";
import type { OcxMessage, OcxParsedRequest, OcxProviderContinuationOwner } from "../../types";
import { anthropicReplayTag, bindPendingCheck } from "../../responses/anthropic-replay-binding";
import { thoughtSignatureReplaySalt } from "../../responses/thought-signature-replay";

export interface PersistentHistory {
  prefix?: { frame: string; count: number; hash: string };
  expected?: string;
  expectedReasoning?: string;
  expectedSignatures?: Record<string, string>;
  lastResult?: string;
  lastAttempt?: string;
  compactedResult?: string;
  progress?: string;
  repeated?: number;
  checkpoints: string[];
}
export const INITIAL_CHECK_RECEIPT = "initial";
const salt = randomBytes(32);
export function historyHash(value: unknown): string {
  return digest(value, salt, "turn");
}

// A restored transcript proof grants no running turn, tool permission or spend.
export function receiptHash(value: unknown): string {
  return digest(value, thoughtSignatureReplaySalt() ?? salt, "provider-persistent-history-v1");
}

function digest(value: unknown, key: Buffer, domain: string): string {
  return createHmac("sha256", key).update(domain).update("\0").update(JSON.stringify(value, (_k, item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
  })).digest("base64url");
}

interface Block { type: string; [key: string]: unknown }
interface WireMessage { role: string; content: string | Block[]; reasoning?: string; signatures?: Record<string, string> }

function checkBoundary(blocks: readonly { type: string; text?: unknown }[], merged = false) {
  const position = blocks.findIndex(block => block.type !== "thinking" && block.type !== "redacted_thinking");
  if (!merged && position !== blocks.length - 1) return;
  const tail = blocks[position];
  if (tail?.type !== "text" || typeof tail.text !== "string" || !tail.text.trim()) return;
  const ordinary = tail.text === PERSISTENT_CHECKPOINT ? PERSISTENT_RECHECK : PERSISTENT_EVIDENCE_RECHECK;
  return { end: position + 1, instructions: [ordinary, PERSISTENT_RESUME, PERSISTENT_RESUME_TEXT] };
}

function content(value: WireMessage["content"]) {
  if (typeof value === "string") return [{ type: "text", text: value }];
  return value.map(({ cache_control: _control, ...block }) => block);
}

function prefix(messages: WireMessage[], count: number) {
  return historyHash(messages.slice(0, count).map(m => [m.role, content(m.content)]));
}

/** An access token rotates while the login stays, so the durable account handle replaces it. */
export function persistentOwner(parsed: OcxParsedRequest): OcxProviderContinuationOwner | undefined {
  const owner = parsed._providerContinuationOwner;
  const durable = owner && owner.adapterName !== "anthropic" ? parsed._reasoningReplayScope?.current?.credentialDurableIdentity : undefined;
  return owner && durable ? { ...owner, credentialIdentity: durable } : owner;
}

export function minimumReplayBytes(body: Record<string, unknown>): number {
  const smallest = (value: WireMessage["content"]) => {
    const blocks = content(value);
    return blocks.length === 1 && blocks[0].type === "text" ? blocks[0].text : blocks;
  };
  return Buffer.byteLength(JSON.stringify({
    model: body.model, thinking: body.thinking, output_config: body.output_config,
    system: body.system ? smallest(body.system as Block[]) : undefined,
    tools: body.tools ? content(body.tools as Block[]) : undefined,
    messages: (body.messages as WireMessage[]).map(m => ({ role: m.role, content: smallest(m.content) })),
  }));
}

export const STEER_RECEIPT = "steer:";

function continuesFromSteer(appended: WireMessage[], deliveredSteer: boolean): boolean {
  return appended.length > 0 && appended.at(-1)?.role === "user"
    && appended.every(m => m.role === "user" || deliveredSteer && m.role === "assistant"
      && Array.isArray(m.content) && m.content.every(p => p.type === "thinking" || p.type === "redacted_thinking" || p.type === "text"));
}

function verifyAssistant(history: PersistentHistory, assistant: WireMessage | undefined): asserts assistant is WireMessage {
  if (assistant?.role !== "assistant"
    || !history.expected || historyHash(content(assistant.content)) !== history.expected) {
    throw new Error("OpenCodex Persistent: the signed request prefix or assistant replay changed");
  }
  if (assistant.reasoning?.trim() && historyHash(assistant.reasoning) !== history.expectedReasoning) {
    throw new Error("OpenCodex Persistent: the replayed reasoning changed");
  }
  // A cache can lose or copy a thought signature. It never swaps one.
  for (const [call, signature] of Object.entries(assistant.signatures ?? {})) {
    const known = history.expectedSignatures?.[historyHash(call)];
    if (known && known !== historyHash(signature)) throw new Error("OpenCodex Persistent: the replayed thought signature changed");
  }
}

const SHELL_FAILURE = /^(?:Chunk ID: [^\r\n]+\n)?Wall time: \d+\.\d{4} seconds\nProcess exited with code -?[1-9]\d*\n(?:Original token count: \d+\n)?Output:(?:\n|$)/;

function recordResults(history: PersistentHistory, assistant: WireMessage, results: Block[], wireName: (name: string) => string): void {
  if (results.some(r => r.is_error || r.content === undefined)) throw new Error("OpenCodex Persistent: tool execution failed");
  const calls = content(assistant.content).filter(p => p.type === "tool_use");
  const progress = historyHash([calls.map(p => [p.name, p.input]),
    results.map(r => typeof r.content === "string" ? r.content.replace(/^Chunk ID: [^\n]+\nWall time: [^\n]+\n/, "") : r.content)]);
  history.repeated = progress === history.progress ? (history.repeated ?? 0) + 1 : 0;
  if (history.repeated >= 2) throw new Error("OpenCodex Persistent: repeated tool calls made no progress");
  history.progress = progress;
  const shells = new Set(calls.filter(p => p.name === wireName("exec_command") || p.name === wireName("write_stdin"))
    .map(p => p.id));
  const failed = results.some(r => shells.has(r.tool_use_id) && typeof r.content === "string" && SHELL_FAILURE.test(r.content));
  history.lastAttempt = historyHash(results.at(-1)!.tool_use_id);
  history.lastResult = failed ? undefined : history.lastAttempt;
}

function verifyInstruction(history: PersistentHistory, assistant: WireMessage, reply: Block[], last: boolean): void {
  const instruction = reply[0]?.text;
  const allowed = checkBoundary(content(assistant.content))?.instructions;
  const slot = history.lastResult ?? history.lastAttempt ?? (history.checkpoints.length === 1
    && instruction !== PERSISTENT_RECHECK ? INITIAL_CHECK_RECEIPT : undefined);
  if (typeof instruction !== "string" || !allowed?.includes(instruction) || !slot || history.checkpoints.at(-1) !== slot
    || !last || reply.length !== 1 || reply[0]?.type !== "text" || reply[0].text !== instruction) {
    throw new Error("OpenCodex Persistent: verification history is missing");
  }
}

export function verifyHistory(history: PersistentHistory, body: Record<string, unknown>, steering = false,
  wireName: (name: string) => string = name => name, deliveredSteer = false): void {
  const messages = body.messages as WireMessage[];
  const frame = historyHash([content((body.system ?? []) as Block[]), content((body.tools ?? []) as Block[]), body.thinking]);
  const last = history.prefix;
  if (last) {
    if (frame !== last.frame || prefix(messages, last.count) !== last.hash) {
      throw new Error("OpenCodex Persistent: the signed prefix changed");
    }
    if (steering && continuesFromSteer(messages.slice(last.count), deliveredSteer)) {
      history.lastResult = history.lastAttempt = undefined;
    } else {
      const assistant = messages[last.count];
      verifyAssistant(history, assistant);
      const result = messages[last.count + 1];
      if (result?.role !== "user") throw new Error("OpenCodex Persistent: missing tool or verification result");
      if (messages.slice(last.count + 2).some(m => m.role !== "user"
        || content(m.content).some(block => block.type === "tool_result"))) {
        throw new Error("OpenCodex Persistent: unexpected tool or assistant history");
      }
      const reply = content(result.content);
      const results = reply.filter(part => part.type === "tool_result");
      if (results.length) recordResults(history, assistant, results, wireName);
      else verifyInstruction(history, assistant, reply, messages.length === last.count + 2);
    }
  }
  history.expected = history.expectedReasoning = history.expectedSignatures = undefined;
  history.prefix = { frame, count: messages.length, hash: prefix(messages, messages.length) };
}


const receipts = new Map<string, { expiry: number; checkExpiry?: number }>();
export function expireCheckpoints(now: number): void {
  for (const [proof, { expiry }] of receipts) if (now >= expiry) receipts.delete(proof);
}

export function hasCheckpointReceipts() { return receipts.size !== 0; }

function remember(proof: string, checkExpiry = receipts.get(proof)?.checkExpiry): number {
  receipts.delete(proof);
  if (receipts.size >= MAX_CHECKPOINT_RECEIPTS) receipts.delete(receipts.keys().next().value!);
  const expiry = Date.now() + 86_400_000;
  receipts.set(proof, { expiry, checkExpiry });
  return expiry;
}

export function rememberAssistantOrder(caller: string): void {
  remember("order:" + caller);
}

export function hasAssistantOrder(caller: string): boolean {
  return (receipts.get("order:" + caller)?.expiry ?? 0) > Date.now();
}

/** Later signed answers may depend on an instruction that the client never saw. */
export function resumedPrivately(caller: string): boolean {
  return receipts.get("order:" + caller)?.checkExpiry !== undefined;
}

function frameReceipt(parsed: OcxParsedRequest, caller: string) {
  const { systemPrompt, tools } = parsed.context;
  const owner = anthropicReplayTag(parsed._reasoningReplayScope, "checkpoint") ?? persistentOwner(parsed);
  return receiptHash([caller, owner, systemPrompt, tools]);
}

function extendReceipt(proof: string, message: OcxMessage, signed: boolean): string {
  if (message.role === "assistant") {
    return receiptHash([proof, message.role, message.content.filter(part => signed || part.type !== "thinking").map(part => {
      if (part.type === "thinking") {
        const signature = part.redacted?.length && !isProviderIssuedThinkingSignature(part.signature) ? undefined : part.signature;
        return [part.type, part.thinking, signature, part.redacted];
      }
      if (part.type === "toolCall") return [part.type, part.id, part.namespace, part.name, part.arguments];
      return part;
    })]);
  }
  if (message.role === "toolResult") return receiptHash([proof, message.role, message.toolCallId,
    message.toolNamespace, message.toolName, message.content, message.isError, message.containsEncryptedContent]);
  return receiptHash([proof, message.role, message.content]);
}

function checkReceipt(prefix: string, instruction: string): string {
  return instruction === PERSISTENT_RECHECK ? prefix : receiptHash(["evidence-check-v1", prefix, "developer", instruction]);
}

function checkpointProof(parsed: OcxParsedRequest, caller: string): string | undefined {
  const messages = parsed.context.messages;
  const assistant = messages.at(-2);
  const last = messages.at(-1);
  if (!parsed._providerContinuationOwner || assistant?.role !== "assistant"
    || last?.role !== "developer" || typeof last.content !== "string" || !checkBoundary(assistant.content)?.instructions.includes(last.content)) return;
  const signed = parsed._providerContinuationOwner.adapterName === "anthropic";
  return checkReceipt(messages.slice(0, -1).reduce((proof, message) => extendReceipt(proof, message, signed), frameReceipt(parsed, caller)), last.content);
}

export function rememberCheckpoint(parsed: OcxParsedRequest, caller: string): void {
  const proof = checkpointProof(parsed, caller);
  if (!proof) return;
  const expiry = remember(proof);
  remember("order:" + caller, expiry);
}

export function sealCheckpoint(parsed: OcxParsedRequest, caller: string): boolean {
  const proof = checkpointProof(parsed, caller);
  return !!proof && bindPendingCheck(parsed._reasoningReplayScope, proof);
}

function dateFragment(message: OcxMessage): boolean {
  if (message.role !== "user") return false;
  const parts = message.content;
  const text = typeof parts === "string" ? parts
    : parts.length === 1 && parts[0]?.type === "text" ? parts[0].text : undefined;
  return !!text && /^<environment_context>\n  <current_date(?:_utc)?>\d{4}-\d\d-\d\d<\//.test(text)
    && text.endsWith("</environment_context>");
}

function carriedProofs(messages: readonly OcxMessage[]): Set<string> {
  const sealed = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.content) {
      if (part.type === "thinking") for (const proof of part._anthropicReplay?.checks ?? []) sealed.add(proof);
    }
  }
  return sealed;
}

const resumes = (instruction: string) => instruction === PERSISTENT_RESUME || instruction === PERSISTENT_RESUME_TEXT;
const isReminder = (message: OcxMessage) => message.role === "developer" && typeof message.content === "string"
  && /^<current_time_reminder>It is \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC\.<\/current_time_reminder>$/.test(message.content);

class CheckpointRestore {
  readonly out: OcxMessage[] = [];
  readonly pending: string[] = [];
  restored = 0;
  private proof: string;
  private index = 0;
  private result?: string;
  private steered = false;

  constructor(parsed: OcxParsedRequest, caller: string, private readonly signed: boolean, private readonly sealed: Set<string>,
    private readonly history?: PersistentHistory) {
    this.proof = frameReceipt(parsed, caller);
  }

  private append(message: OcxMessage): void {
    this.proof = extendReceipt(this.proof, message, this.signed);
    this.out.push(message);
  }

  add(message: OcxMessage, next: OcxMessage | undefined): boolean {
    const boundary = message.role === "assistant" ? checkBoundary(message.content, true) : undefined;
    if (message.role === "assistant" && boundary) {
      const { end, instructions } = boundary;
      const checkpoint = { ...message, content: message.content.slice(0, end) };
      const matches = this.match(extendReceipt(this.proof, checkpoint, this.signed), instructions, end === message.content.length && next?.role === "user");
      if (matches.length > 1) return false;
      if (matches[0]) {
        const { candidate, instruction } = matches[0];
        if (!this.sealed.delete(candidate)) this.pending.push(candidate);
        this.append(checkpoint);
        const rest = message.content.slice(end);
        if (rest.length || next?.role !== "developer" || next.content !== instruction) {
          this.append({ role: "developer", content: instruction, timestamp: message.timestamp });
        }
        if (rest.length) this.append({ ...message, content: rest });
        this.consume(instruction);
        return true;
      }
    }
    if (!isReminder(message) && !dateFragment(message)) {
      this.steered = message.role === "user";
      this.result = message.role === "toolResult" ? message.toolCallId : undefined;
    }
    this.append(message);
    return true;
  }

  private match(prefix: string, instructions: readonly string[], discarded: boolean) {
    return instructions.flatMap(instruction => {
      if (!this.result && instruction === PERSISTENT_RECHECK) return [];
      if (resumes(instruction) && discarded) return [];
      const candidate = checkReceipt(prefix, instruction);
      return this.sealed.has(candidate) || (receipts.get(candidate)?.expiry ?? 0) > Date.now()
        ? [{ candidate, instruction }] : [];
    });
  }

  private consume(instruction: string): void {
    const { history, index, result } = this;
    const compacted = !index && resumes(instruction) ? history?.compactedResult : undefined;
    const slot = history?.checkpoints[index];
    if (slot === (result ? historyHash(result) : compacted ?? INITIAL_CHECK_RECEIPT)
      || !result && this.steered && slot?.startsWith(STEER_RECEIPT)) this.index++;
    this.restored++;
    this.result = undefined;
  }

  complete(): boolean {
    return !this.sealed.size && (!this.history || this.index === this.history.checkpoints.length);
  }
}

/** Reinsert only a proxy boundary that was actually sent here. */
export function restoreCheckpoints(parsed: OcxParsedRequest, caller?: string, history?: PersistentHistory): boolean {
  const { messages } = parsed.context;
  const sealed = carriedProofs(messages);
  if (!caller || (!sealed.size && (receipts.get("order:" + caller)?.checkExpiry ?? 0) <= Date.now())
    || !parsed._providerContinuationOwner
    || parsed._stripReasoningEncryptedContent && parsed._providerContinuationOwner.adapterName === "anthropic") {
    return !sealed.size && !history?.checkpoints.length;
  }
  const restore = new CheckpointRestore(parsed, caller, parsed._providerContinuationOwner.adapterName === "anthropic", sealed, history);
  for (const [i, message] of messages.entries()) if (!restore.add(message, messages[i + 1])) return false;
  if (!restore.complete()) return false;
  if (parsed._reasoningReplayScope) {
    for (const candidate of restore.pending) if (!bindPendingCheck(parsed._reasoningReplayScope, candidate)) return false;
  }
  if (restore.restored) parsed.context = { ...parsed.context, messages: restore.out };
  return true;
}
