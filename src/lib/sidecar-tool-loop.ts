import type { AdapterEvent, OcxMessagePhase, OcxParsedRequest, OcxThinkingContent, OcxAssistantContentPart } from "../types";
import type { IterationResponse } from "./sidecar-model";
import { isTruncatedStopReason } from "../responses/truncated-stop-reason";

export const liveTypes = new Set<AdapterEvent["type"]>([
  "text_delta", "thinking_delta", "reasoning_raw_delta",
  "thinking_signature", "redacted_thinking", "kiro_redacted_reasoning",
]);

export function iterationContent(events: AdapterEvent[], mode: "image-bridge"): OcxThinkingContent[];
export function iterationContent(events: AdapterEvent[], mode: "web-search" | "runTurn", streamed: number,
  commentaryBreaks?: ReadonlySet<number>): OcxAssistantContentPart[];
export function iterationContent(events: AdapterEvent[], mode: "web-search" | "image-bridge" | "runTurn", streamed = 0,
  commentaryBreaks?: ReadonlySet<number>): OcxAssistantContentPart[] {
  const parts: OcxAssistantContentPart[] = [];
  let text = "";
  let phase: OcxMessagePhase | undefined;
  let thinking = "";
  let signature: string | undefined;
  let rawReasoning = "";
  const flushText = () => {
    if (mode === "web-search" ? text.trim() : text) parts.push({ type: "text", text });
    text = "";
    phase = undefined;
  };
  const appendThinking = (part: OcxThinkingContent) => {
    const previous = parts.at(-1);
    if (streamed > 0 && previous?.type === "thinking" && !previous.signature && !previous.redacted && !part.signature) {
      previous.thinking += "\n" + part.thinking;
    } else {
      parts.push(part);
    }
  };
  const flushVisible = () => {
    if (!thinking && !signature) return;
    appendThinking({ type: "thinking", thinking, ...(signature ? { signature } : {}) });
    thinking = "";
    signature = undefined;
  };
  const flushRaw = () => {
    if (!rawReasoning) return;
    appendThinking({ type: "thinking", thinking: rawReasoning });
    rawReasoning = "";
  };
  for (const [index, e] of events.entries()) {
    if (mode === "web-search" && signature !== undefined && e.type !== "thinking_signature" && e.type !== "heartbeat") flushVisible();
    if (e.type === "text_delta" && e.anthropicThinkingSignature) {
      flushText();
      flushVisible();
      flushRaw();
      parts.push({ type: "thinking", thinking: e.text, signature: e.anthropicThinkingSignature });
    } else if (e.type === "thinking_delta") {
      flushText();
      flushRaw();
      thinking += e.thinking;
    } else if (e.type === "reasoning_raw_delta") {
      flushText();
      flushVisible();
      rawReasoning += e.text;
    } else if (e.type === "thinking_signature") {
      signature = e.signature;
      if (mode !== "web-search") flushVisible();
    } else if (e.type === "redacted_thinking") {
      flushText();
      flushVisible();
      flushRaw();
      parts.push({ type: "thinking", thinking: "", redacted: [e.data] });
    } else if (e.type === "text_delta" && (mode === "runTurn" || index < streamed)) {
      flushVisible();
      flushRaw();
      if (index < streamed && (commentaryBreaks?.has(index) || (e.phase !== undefined && phase !== e.phase))) {
        flushText();
        phase = e.phase;
      }
      text += e.text;
    }
  }
  flushText();
  flushVisible();
  flushRaw();
  return parts;
}

export function canExecuteTools(events: AdapterEvent[]): boolean {
  return !events.some(event => event.type === "incomplete" || event.type === "error"
    || (event.type === "done" && isTruncatedStopReason(event.stopReason)));
}

export interface ToolRound {
  passthrough: AdapterEvent[];
  streamedPassthroughCount?: number;
}

export type ToolContinuation = Generator<AdapterEvent, "execute" | "retry" | "stop">;

export interface ToolLoop<Round extends ToolRound> {
  schema: (forced: boolean) => OcxParsedRequest;
  collect?: (parsed: OcxParsedRequest) => Promise<IterationResponse>;
  consume: (prepared: IterationResponse) => AsyncGenerator<AdapterEvent, Round>;
  budget: { limit: () => number; forced: (iteration: number) => boolean; eagerForced?: boolean };
  continuation: (round: Round, prepared: IterationResponse, forced: boolean, iteration: number) => ToolContinuation;
  execute: (round: Round, prepared: IterationResponse) => AsyncGenerator<AdapterEvent>;
  failure: (event: Extract<AdapterEvent, { type: "error" }>) => AdapterEvent;
  recordFailure?: (error: unknown) => void;
  onLimit?: () => AdapterEvent;
  cancel?: () => void;
  dispose: () => void;
}

interface ModelDriver {
  beforeNext: () => void;
  prepare: (parsed: OcxParsedRequest) => AsyncGenerator<AdapterEvent, IterationResponse>;
  failure: (error: unknown) => Generator<AdapterEvent>;
  detach: () => void;
}

export async function* produceToolEvents<Round extends ToolRound>(loop: ToolLoop<Round>,
  first: IterationResponse | undefined, driver: ModelDriver): AsyncGenerator<AdapterEvent> {
  try {
    for (let index = 0; index < loop.budget.limit(); index++) {
      const forced = loop.budget.forced(index);
      try {
        if (index > 0) driver.beforeNext();
        if (!first) yield { type: "heartbeat" };
        const prepared = first ?? (yield* driver.prepare(loop.schema(forced)));
        first = undefined;
        const round = yield* loop.consume(prepared);
        const decision = yield* loop.continuation(round, prepared, forced, index);
        if (decision === "stop") return;
        if (decision === "retry") continue;
        const remaining = round.streamedPassthroughCount ? round.passthrough.slice(round.streamedPassthroughCount) : round.passthrough;
        for (const event of remaining) {
          if (event.type === "text_delta" && event.anthropicThinkingSignature) yield event;
        }
        yield* loop.execute(round, prepared);
      } catch (error) {
        yield* driver.failure(error);
        return;
      }
    }
    if (loop.onLimit) yield loop.onLimit();
  } finally {
    loop.dispose();
    driver.detach();
  }
}
