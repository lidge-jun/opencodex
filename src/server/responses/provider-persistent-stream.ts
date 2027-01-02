import { PERSISTENT_MODEL_MISMATCH, PERSISTENT_PROTOCOL_ERROR } from "../../adapters/anthropic-persistent";
import { PERSISTENT_CHECKPOINT, PERSISTENT_EVIDENCE_RECHECK, PERSISTENT_RECHECK, PERSISTENT_RESUME, PERSISTENT_RESUME_TEXT } from "../../config/provider-persistent-prompt";
import { escapeMemoryCitationMentions, stripCitationMarkers } from "../../responses/citation-markers";
import { maskProse } from "./provider-persistent-evidence";
import { buildReviewRequest, decisionFromReview, MAX_VERDICT_CHARS, type ReviewDecision } from "./provider-persistent-review";
import { requestsPause } from "./provider-persistent-checks";
import { asksUser, needsUser } from "./provider-persistent-questions";
import { isTranslatorBudgetExceededError, type TranslatorBudget } from "../../lib/translator-budget";
import type { AdapterEvent, OcxParsedRequest, OcxUsage } from "../../types";
import { mergeUsage } from "./empty-completion-guard";
import { buildContinuationRequest } from "./terminal-guard";
import type { PersistentStep } from "./provider-persistent-step";
import { historyHash, rememberAssistantOrder, rememberCheckpoint, sealCheckpoint } from "./provider-persistent-history";

function stopped(message: string, usage?: OcxUsage): Extract<AdapterEvent, { type: "error" }> {
  return { type: "error", code: "provider_persistent_stopped", status: 400, errorType: "invalid_request_error", retryable: false,
    message: "OpenCodex Persistent: " + message, usage };
}

function withdrawn(reason: string, usage?: OcxUsage) {
  return { ...stopped(reason, usage), discardPendingOutput: true as const };
}

/** A revoked leg gets a bounded chance to report usage. An unread receipt is never a zero charge. */
async function* authorizedEvents(source: AsyncIterable<AdapterEvent>, step: PersistentStep, abortRead: () => void) {
  let denied: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let batch: ReturnType<typeof setImmediate> | undefined;
  let kind: AdapterEvent["type"] | undefined;
  let remaining = 0;
  const revoke = (reason: string) => {
    denied = reason;
    timer = setTimeout(abortRead, 250);
    timer.unref();
  };
  const watch = setInterval(() => {
    if (denied || step.signal.aborted) { clearInterval(watch); return; }
    const reason = step.authorityFailure();
    if (reason) revoke(reason);
  }, 500);
  watch.unref();
  try {
    for await (const event of source) {
      if (step.signal.aborted) return;
      const end = event.type === "done" || event.type === "error" || event.type === "incomplete";
      if (!denied) {
        // Link and OAuth checks read their stores, so at most 16 matching deltas share one check.
        const delta = event.type === "text_delta" || event.type === "thinking_delta" || event.type === "tool_call_delta";
        const same = delta && batch && kind === event.type && remaining > 0;
        const reason = same ? step.inactiveReason() : step.authorityFailure();
        if (reason) revoke(reason);
        else if (same) remaining--;
        else {
          kind = event.type;
          remaining = 15;
          if (!batch && delta) {
            batch = setImmediate(() => { batch = undefined; });
            batch.unref();
          }
        }
      }
      if (denied) {
        if (end) { yield withdrawn(denied, event.usage); return; }
        continue;
      }
      yield event;
      if (end) return;
    }
    denied ??= step.authorityFailure();
  } catch (error) {
    denied ??= step.authorityFailure();
    if (!denied) throw error;
  } finally {
    clearInterval(watch);
    if (timer) clearTimeout(timer);
    if (batch) clearImmediate(batch);
  }
  if (denied && !step.signal.aborted) yield withdrawn(denied);
}

async function* meteredHistory(source: AsyncIterable<AdapterEvent>, budget: TranslatorBudget, step: PersistentStep) {
  const scope = { kind: "retained_collectors" } as const;
  let held = 0;
  let blockedTool: string | undefined;
  try {
    for await (const event of source) {
      const terminal = event.type === "done" || event.type === "error" || event.type === "incomplete";
      if (event.type === "tool_call_start") blockedTool ??= step.compact ? "compaction cannot run tools" : step.toolRefusal();
      if (blockedTool) {
        if (!terminal) continue;
        if (event.type === "done") {
          const invalid = step.compact || step.authorityFailure();
          step.close(step.expired() ? "expired" : invalid ? "failed" : "exhausted", blockedTool);
          yield { event: stopped(blockedTool + " before another tool could be verified", event.usage), bytes: 0 };
          return;
        }
      }
      const bytes = terminal || event.type === "heartbeat" ? 0 : Buffer.byteLength(JSON.stringify(event));
      if (bytes) {
        budget.chargeRetained(bytes, scope);
        held += bytes;
      }
      yield { event, bytes };
    }
  } catch (error) {
    if (step.signal.aborted) return;
    if (!isTranslatorBudgetExceededError(error)) throw error;
    const event: AdapterEvent = { ...stopped("translation budget reached"), code: "translation_buffer_limit" };
    yield { event, bytes: 0 };
  } finally {
    budget.releaseRetained(held, scope);
  }
}

function observedBlocks(toWireName: (name: string) => string) {
  const blocks: Record<string, unknown>[] = [];
  let text = "";
  let thinking = "";
  let call: { id: string; name: string; args: string } | undefined;
  const flush = () => {
    if (text) blocks.push({ type: "text", text });
    text = "";
  };
  return {
    add(event: AdapterEvent) {
      switch (event.type) {
        case "assistant_boundary": flush(); break;
        case "text_delta":
          if (event.anthropicThinkingSignature) {
            flush();
            blocks.push({ type: "thinking", thinking: event.text, signature: event.anthropicThinkingSignature });
          } else text += event.text;
          break;
        case "thinking_delta": flush(); thinking += event.thinking; break;
        case "thinking_signature": flush(); blocks.push({ type: "thinking", thinking, signature: event.signature }); thinking = ""; break;
        case "redacted_thinking": flush(); blocks.push({ type: "redacted_thinking", data: event.data }); break;
        case "tool_call_start": flush(); call = { id: event.id, name: toWireName(event.name), args: "" }; break;
        case "tool_call_delta": if (call) call.args += event.arguments; break;
        case "tool_call_end":
          if (!call || event.incomplete) throw new Error("Incomplete tool call");
          blocks.push({ type: "tool_use", id: call.id, name: call.name, input: JSON.parse(call.args || "{}") });
          call = undefined;
      }
    },
    finish() { flush(); return { expected: historyHash(blocks) }; },
  };
}

function observedAnswer() {
  const calls: Record<string, unknown>[] = [];
  const signatures: Record<string, string> = {};
  let text = "";
  let reasoning = "";
  let call: { id: string; name: string; args: string } | undefined;
  return {
    add(event: AdapterEvent) {
      if (event.type === "text_delta") text += event.text;
      else if (event.type === "reasoning_raw_delta") reasoning += event.text;
      else if (event.type === "tool_call_start") {
        call = { id: event.id, name: event.name, args: "" };
        const signature = event.providerMetadata?.google?.thoughtSignature;
        if (signature) signatures[historyHash(event.id)] = historyHash(signature);
      } else if (event.type === "tool_call_delta" && call) call.args += event.arguments;
      else if (event.type === "tool_call_end") {
        if (!call || event.incomplete) throw new Error("Incomplete tool call");
        calls.push({ type: "tool_use", id: call.id, name: call.name, input: JSON.parse(call.args || "{}") });
        call = undefined;
      }
    },
    finish() {
      return { expected: historyHash([...(text.trim() ? [{ type: "text", text }] : []), ...calls]),
        expectedReasoning: reasoning.trim() ? historyHash(reasoning) : undefined,
        expectedSignatures: Object.keys(signatures).length ? signatures : undefined };
    },
  };
}

async function* assess(
  step: PersistentStep, parsed: OcxParsedRequest, candidate: string, preceding: string | undefined,
  continuation: (next: OcxParsedRequest) => AsyncIterable<AdapterEvent>, budget: TranslatorBudget, abortRead: () => void,
): AsyncGenerator<AdapterEvent, { decision?: ReviewDecision; usage?: OcxUsage; issue?: string; unclear?: boolean }> {
  const review = step.turn.review!;
  const payload = review.payload(parsed, step.task, candidate, preceding);
  if (!payload || !step.task) return { issue: "cannot verify the complete task and results" };
  const scope = { kind: "retained_collectors" } as const;
  const bytes = Buffer.byteLength(payload);
  try { budget.chargeRetained(bytes, scope); }
  catch { return { issue: "review input exceeds the translation budget" }; }
  try {
    const next = buildReviewRequest(parsed, payload);
    const issue = step.authorizeReview(next);
    if (issue) return { issue };
    let verdict = "";
    let invalid = false;
    const events = authorizedEvents(continuation(next), step, abortRead);
    for await (const event of events) {
      if (event.type === "heartbeat") { yield event; continue; }
      if (event.type === "error" || event.type === "incomplete") {
        return { issue: step.stopReason() ?? "independent review failed", usage: event.usage,
          unclear: event.type === "incomplete" || event.code === PERSISTENT_PROTOCOL_ERROR };
      }
      if (event.type === "done") {
        const decision = !invalid && event.stopReason === "end_turn" && (event.usage || !step.signed)
          ? decisionFromReview(verdict, maskProse(candidate), step.task, review.hasEvidence, !step.signed) : undefined;
        const revoked = step.authorityFailure();
        return { decision, issue: revoked ?? (decision ? undefined : "invalid independent review"), usage: event.usage, unclear: !revoked && !decision };
      }
      if (event.type === "text_delta" && !event.anthropicThinkingSignature) {
        if (verdict.length + event.text.length <= (step.signed ? 128 : MAX_VERDICT_CHARS)) verdict += event.text;
        else invalid = true;
      } else if (event.type !== "thinking_delta" && event.type !== "thinking_signature"
        && event.type !== "redacted_thinking" && event.type !== "text_delta" && event.type !== "reasoning_raw_delta") invalid = true;
    }
    return { issue: step.stopReason() ?? "interrupted independent review" };
  } catch {
    return { issue: step.stopReason() ?? "independent review unavailable" };
  } finally {
    budget.releaseRetained(bytes, scope);
  }
}

export async function* providerPersistentStream(
  step: PersistentStep,
  parsed: OcxParsedRequest,
  source: AsyncIterable<AdapterEvent>,
  continuation: (next: OcxParsedRequest) => AsyncIterable<AdapterEvent>,
  replayAllowed: boolean,
  onHiddenUsage: (usage: OcxUsage) => void,
  translatorBudget: TranslatorBudget,
  abortRead: () => void,
): AsyncGenerator<AdapterEvent> {
  const run = new PersistentRun(step, parsed, source, continuation, replayAllowed, onHiddenUsage, translatorBudget, abortRead);
  for await (const event of run.events()) {
    if (event.type === "error" || event.type === "incomplete") step.close();
    yield event;
  }
}

type DoneEvent = Extract<AdapterEvent, { type: "done" }>;
type StreamArgs = Parameters<typeof providerPersistentStream>;

interface Leg {
  first: boolean;
  output: ReturnType<typeof observedBlocks> | ReturnType<typeof observedAnswer>;
  replay: AdapterEvent[];
  text: string;
  bytes: number;
  tool: boolean;
}

/** Enough for a full answer at the largest output limit, even when every token is its own event. */
const MAX_REPLAY_BYTES = 8 * 1024 * 1024;

/** Providers can stream one token per event. Joined, a long answer stays a few events. */
function keepForReplay(replay: AdapterEvent[], event: AdapterEvent): void {
  const last = replay.at(-1);
  if (last?.type === "thinking_delta" && event.type === "thinking_delta") {
    replay[replay.length - 1] = { ...last, thinking: last.thinking + event.thinking };
  } else if (last?.type === "text_delta" && event.type === "text_delta" && last.phase === event.phase
    && !last.anthropicThinkingSignature && !event.anthropicThinkingSignature) {
    replay[replay.length - 1] = { ...last, text: last.text + event.text };
  } else replay.push(event);
}

class PersistentRun {
  private hidden?: OcxUsage;
  private sentCheck?: OcxParsedRequest;
  private preceding?: string;
  private textOnly = false;
  private source: AsyncIterable<AdapterEvent>;
  private readonly checks: PersistentStep["turn"]["checks"];
  private readonly review: PersistentStep["turn"]["review"];

  constructor(private readonly step: PersistentStep, private readonly parsed: OcxParsedRequest, source: AsyncIterable<AdapterEvent>,
    private readonly continuation: StreamArgs[3], private readonly replayAllowed: boolean, private readonly onHiddenUsage: StreamArgs[5],
    private readonly budget: TranslatorBudget, private readonly abortRead: () => void) {
    this.source = source;
    this.checks = step.compact || step.turn.checks?.status === "inactive" ? undefined : step.turn.checks;
    this.review = step.compact || this.checks?.status === "pending" ? undefined : step.turn.review;
  }

  async *events(): AsyncGenerator<AdapterEvent> {
    const { step } = this;
    for (const first of [true, false]) {
      const leg: Leg = { first, output: step.signed ? observedBlocks(step.toWireName) : observedAnswer(), replay: [], text: "", bytes: 0, tool: false };
      const end = yield* this.read(leg);
      if (end === "delivered") return;
      if (end === "resumed") continue;
      yield step.signal.aborted ? withdrawn(step.stopReason() ?? "cancelled", this.hidden) : stopped("incomplete upstream stream", this.hidden);
      return;
    }
  }

  private async *read(leg: Leg): AsyncGenerator<AdapterEvent, "delivered" | "resumed" | "cut off"> {
    const { step } = this;
    const authorized = authorizedEvents(this.source, step, this.abortRead);
    for await (const { event, bytes } of meteredHistory(authorized, this.budget, step)) {
      if (step.signal.aborted) { yield withdrawn(step.stopReason() ?? "cancelled", this.hidden); return "delivered"; }
      if (event.type === "heartbeat") { yield event; continue; }
      if (event.type === "error" || event.type === "incomplete") {
        noteCause(step, event);
        const reason = step.stopReason();
        const usage = mergeUsage(this.hidden, event.usage);
        yield reason ? withdrawn(reason, usage) : { ...event, retryable: false, usage };
        return "delivered";
      }
      if (event.type === "done") return yield* this.finish(leg, event);
      this.retain(leg, event, bytes);
      yield event;
    }
    return "cut off";
  }

  private retain(leg: Leg, event: AdapterEvent, eventBytes: number): void {
    if (event.type === "tool_call_start") leg.tool = true;
    if (event.type === "text_delta" && !event.anthropicThinkingSignature) leg.text += event.text;
    if (!leg.tool && leg.first && leg.bytes <= MAX_REPLAY_BYTES
      && (this.review || this.checks?.status === "pending" || PERSISTENT_CHECKPOINT.startsWith(leg.text))) {
      leg.bytes += eventBytes;
      if (leg.bytes <= MAX_REPLAY_BYTES) keepForReplay(leg.replay, event.type === "reasoning_raw_delta" ? { type: "thinking_delta", thinking: event.text } : event);
      else { leg.bytes = Infinity; leg.replay.length = 0; }
    } else leg.replay.length = 0;
    leg.output.add(event);
  }

  private async *finish(leg: Leg, event: DoneEvent): AsyncGenerator<AdapterEvent, "delivered" | "resumed"> {
    const { step, review, checks } = this;
    const { text, tool } = leg;
    const revoked = step.authorityFailure();
    if (revoked) { yield withdrawn(revoked, mergeUsage(this.hidden, event.usage)); return "delivered"; }
    if (step.compact) {
      const limit = !step.summaryOnly && step.budgetFailure();
      if (limit || tool || !text.trim() || text === PERSISTENT_CHECKPOINT || event.stopReason !== "end_turn") {
        if (limit) step.close("exhausted", limit);
        yield stopped(limit || "unusable compaction checkpoint", event.usage);
        return "delivered";
      }
      if (!step.turn.window.remote) step.turn.window.summary = historyHash(text);
    }
    Object.assign(step.turn.history, leg.output.finish());
    const ordinaryEnd = !tool && event.stopReason === "end_turn";
    const explicit = text === PERSISTENT_CHECKPOINT;
    const pending = checks?.status === "pending";
    if (pending && !tool && event.stopReason === "stop_sequence") {
      yield stopped("stopped before verification", mergeUsage(this.hidden, event.usage));
      return "delivered";
    }
    const replayable = leg.first && this.replayAllowed && leg.replay.length > 0
      && !leg.replay.some(e => e.type === "assistant_boundary")
      && escapeMemoryCitationMentions(stripCitationMarkers(text)) === text;
    let instruction: string | undefined;
    if (review && !tool) {
      const verdict = yield* this.judge(review, leg, event, ordinaryEnd, replayable);
      if (verdict.stop) { yield verdict.stop; return "delivered"; }
      instruction = verdict.instruction;
    } else if (ordinaryEnd && (explicit || (pending && !requestsPause(text)))) {
      instruction = explicit ? PERSISTENT_RECHECK : PERSISTENT_EVIDENCE_RECHECK;
    }
    if (instruction) return yield* this.resume(leg, event, instruction, replayable, explicit);
    if (!step.compact) rememberAssistantOrder(step.turn.caller);
    if (this.sentCheck) rememberCheckpoint(this.sentCheck, step.turn.caller);
    if (ordinaryEnd && (!this.sentCheck || review?.decision === "COMPLETE")) step.noteOrdinaryAnswer();
    if (this.hidden) this.onHiddenUsage(this.hidden);
    yield event;
    return "delivered";
  }

  private async *judge(review: NonNullable<PersistentStep["turn"]["review"]>, { text, first }: Leg, event: DoneEvent, ordinaryEnd: boolean, replayable: boolean):
    AsyncGenerator<AdapterEvent, { instruction?: string; stop?: AdapterEvent }> {
    const { step } = this;
    const asks = asksUser(text) || review.awaitingUser;
    const usersTurn = asks && (review.answerOnly || review.awaitingUser || !step.task || needsUser(text, step.task.join("\n")));
    if (!ordinaryEnd || review.halt) {
      review.decision = "BLOCKED";
      return {};
    }
    if (!this.replayAllowed || step.signed && !event.usage || (!first && text.trim() === this.preceding?.trim())) {
      return { stop: stopped("independent review needs new evidence or a revised answer", mergeUsage(this.hidden, event.usage)) };
    }
    const result = yield* assess(step, this.parsed, text, this.preceding, this.continuation, this.budget, this.abortRead);
    this.hidden = mergeUsage(this.hidden, result.usage);
    const usage = () => mergeUsage(this.hidden, event.usage);
    const unavailable = !result.decision || result.issue !== undefined;
    const resumes = result.decision === "CONTINUE" || result.decision === "TEXT_ONLY";
    const unclear = !step.signed && (result.unclear || result.decision === "UNKNOWN");
    const handBack = (asks || review.attended || unclear) && !(resumes && !usersTurn && step.canResume(replayable, result.decision === "TEXT_ONLY"))
      && !step.signal.aborted && !step.stopReason() && !step.authorityFailure()
      && step.turn.cause === undefined;
    if (unavailable && !handBack || step.signal.aborted) {
      step.noteMissingCheck();
      return { stop: withdrawn(result.issue ?? "cancelled review", usage()) };
    }
    review.decision = unavailable || handBack && result.decision !== "COMPLETE" ? "BLOCKED" : result.decision;
    if (handBack || review.decision === "COMPLETE") return {};
    if (review.decision === "BLOCKED") {
      step.turn.cause ??= "the completion check found a blocker or a decision for you";
      return { stop: stopped("independent review stopped for a blocker or user decision", usage()) };
    }
    if (review.decision === "UNKNOWN") {
      step.turn.cause ??= "the completion check was not sure";
      return { stop: stopped("independent review could not establish completion", usage()) };
    }
    this.textOnly = review.decision === "TEXT_ONLY";
    this.preceding = text;
    return { instruction: this.textOnly ? PERSISTENT_RESUME_TEXT : PERSISTENT_RESUME };
  }

  private async *resume(leg: Leg, event: DoneEvent, instruction: string, replayable: boolean, explicit: boolean): AsyncGenerator<AdapterEvent, "delivered" | "resumed"> {
    const { step, review, textOnly } = this;
    const issue = review ? step.claimResume(replayable, textOnly) : step.claimRecheck(replayable, !explicit);
    if (issue) {
      yield stopped(issue, mergeUsage(this.hidden, event.usage));
      return "delivered";
    }
    this.hidden = mergeUsage(this.hidden, event.usage);
    const next = this.sentCheck = buildContinuationRequest(this.parsed, leg.replay, instruction);
    if (review && !textOnly) next.options = { ...next.options, parallelToolCalls: false };
    if (textOnly) {
      next.options = { ...next.options, toolChoice: "none" };
      next._summaryProhibitsToolCalls = true;
    }
    yield { type: "assistant_boundary" };
    if (!sealCheckpoint(next, step.turn.caller)) {
      yield stopped("cannot retain the verification boundary", this.hidden);
      return "delivered";
    }
    this.source = this.continuation(next);
    return "resumed";
  }
}

function noteCause(step: PersistentStep, event: Extract<AdapterEvent, { type: "error" | "incomplete" }>): void {
  if (event.type === "incomplete") step.turn.cause ??= "incomplete response";
  else if (event.code === PERSISTENT_PROTOCOL_ERROR) {
    step.turn.cause ??= event.message === PERSISTENT_MODEL_MISMATCH ? "model mismatch" : "invalid provider stream";
  } else if (event.code === "upstream_stall_timeout") step.turn.cause ??= "timeout";
}
