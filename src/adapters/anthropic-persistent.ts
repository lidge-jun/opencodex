import { isTranslatorBudgetExceededError, releaseTranslatedEvent, retainTranslatedEvent, type TranslatorBudget } from "../lib/translator-budget";
import { ANTHROPIC_REASONING_EFFORTS } from "../providers/registry/model-seeds";
import { isLikelyRealAnthropicThinkingSignature } from "../responses/reasoning-envelope";
import type { AdapterEvent, OcxParsedRequest, OcxUsage } from "../types";
import { persistentThinkingBudget, usesAdaptiveThinking } from "./anthropic-model-contract";
import { isAnthropicRecord as record } from "./anthropic-wire";
import { isConformingToolCallId } from "./tool-call-id";

type Expected = NonNullable<OcxParsedRequest["_providerPersistent"]>;
type Row = Record<string, unknown>;
const nonblank = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const validId = (value: unknown): value is string => typeof value === "string" && isConformingToolCallId(value);
export const isMessagesToolName = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const validSignature = (value: unknown) => typeof value === "string" && isLikelyRealAnthropicThinkingSignature(value);
export const isDirectAnthropicCaller = (caller: unknown) => caller === undefined || record(caller) && caller.type === "direct";

function clientContent(block: unknown): boolean {
  if (!record(block)) return false;
  if (block.type === "text") return typeof block.text === "string" && block.text.length > 0;
  return (block.type === "image" || block.type === "document") && record(block.source);
}

function statesEffort(body: Row, expected: Expected): boolean {
  const { thinking, output_config: config } = body;
  if (!record(thinking) || thinking.block_binding !== undefined || !ANTHROPIC_REASONING_EFFORTS.includes(expected.effort)
    || body.reasoning !== undefined || body.reasoning_effort !== undefined) return false;
  if (usesAdaptiveThinking(expected.modelId)) return thinking.type === "adaptive" && thinking.budget_tokens === undefined
    && record(config) && config.effort === expected.effort;
  return thinking.type === "enabled" && thinking.budget_tokens === persistentThinkingBudget(expected.effort, expected.maxOutputTokens)
    && (config === undefined || record(config) && config.effort === undefined);
}

function toolListIssue(tools: unknown): string | undefined {
  if (tools === undefined) return;
  if (!Array.isArray(tools)) return "Invalid Anthropic tool list";
  const names = new Set<string>();
  for (const tool of tools) {
    if (!record(tool) || tool.type !== undefined || !isMessagesToolName(tool.name) || names.has(tool.name) || !record(tool.input_schema)
      || tool.allowed_callers !== undefined && (!Array.isArray(tool.allowed_callers) || tool.allowed_callers.length !== 1
        || tool.allowed_callers[0] !== "direct")) return "Expected distinct direct client tools";
    names.add(tool.name);
  }
}

class HistoryCheck {
  private readonly seen = new Set<string>();
  private readonly pending = new Set<string>();

  message(message: unknown): string | undefined {
    if (!record(message) || message.output_config !== undefined || message.role !== "user" && message.role !== "assistant") {
      return "Unexpected Anthropic message or effort override";
    }
    const user = message.role === "user";
    if (this.pending.size && !user) return "Missing Anthropic tool result";
    if (typeof message.content === "string") {
      return this.pending.size || !nonblank(message.content) ? "Incomplete Anthropic message" : undefined;
    }
    if (!Array.isArray(message.content) || !message.content.length) return "Invalid Anthropic message";
    for (const block of message.content) {
      const issue = !record(block) ? "Invalid Anthropic content block" : user ? this.userBlock(block) : this.assistantBlock(block);
      if (issue) return issue;
    }
    if (user && this.pending.size) return "Missing Anthropic tool result";
  }

  private userBlock(block: Row): string | undefined {
    if (block.type !== "tool_result") return this.pending.size || !clientContent(block) ? "Invalid Anthropic user history" : undefined;
    if (!validId(block.tool_use_id) || !this.pending.delete(block.tool_use_id)
      || block.is_error !== undefined && typeof block.is_error !== "boolean"
      || typeof block.content !== "string" && (!Array.isArray(block.content) || !block.content.every(clientContent))
      || block.content === "[missing tool_result for this tool_use in history]") return "Invalid Anthropic tool result";
  }

  private assistantBlock(block: Row): string | undefined {
    if (block.type === "tool_use") {
      if (!validId(block.id) || this.seen.has(block.id) || !isDirectAnthropicCaller(block.caller)
        || !isMessagesToolName(block.name) || !record(block.input)) return "Invalid Anthropic tool call";
      this.seen.add(block.id);
      this.pending.add(block.id);
    } else if (block.type === "thinking") {
      if (typeof block.thinking !== "string" || !validSignature(block.signature)) return "Invalid Anthropic thinking signature";
    } else if (block.type === "redacted_thinking") {
      if (!nonblank(block.data)) return "Invalid Anthropic redacted thinking";
    } else if (block.type !== "text" || typeof block.text !== "string") return "Invalid Anthropic assistant history";
  }
}

export function checkPersistentAnthropicRequest(body: unknown, expected: Expected): string | undefined {
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { return "Invalid Anthropic request"; }
  }
  if (!record(body) || body.model !== expected.modelId) return "Unexpected Anthropic model";
  if (body.stream !== true || !Number.isSafeInteger(expected.maxOutputTokens) || expected.maxOutputTokens <= 0
    || body.max_tokens !== expected.maxOutputTokens) return "Unexpected Anthropic output limit or stream mode";
  if (!statesEffort(body, expected)) return "Unexpected Anthropic thinking or effort";
  if (body.mcp_servers !== undefined || body.container !== undefined) return "Only client tools are supported";
  const toolIssue = toolListIssue(body.tools);
  if (toolIssue) return toolIssue;
  if (!Array.isArray(body.messages) || !body.messages.length
    || body.messages[0]?.role !== "user" || body.messages.at(-1)?.role !== "user") return "Incomplete Anthropic history";
  const history = new HistoryCheck();
  for (const message of body.messages) {
    const issue = history.message(message);
    if (issue) return issue;
  }
}

export const PERSISTENT_PROTOCOL_ERROR = "provider_persistent_protocol_error";
export const PERSISTENT_MODEL_MISMATCH = "Missing or substituted Anthropic model";
export function persistentProtocolError(message: string, usage?: OcxUsage): Extract<AdapterEvent, { type: "error" }> {
  return { type: "error", status: 502, errorType: "upstream_error", code: PERSISTENT_PROTOCOL_ERROR,
    message, retryable: false, usage };
}

/** Codex can run a call as soon as its item is complete, so the batch waits for the terminal. */
export async function* confirmedPersistentTools(source: AsyncIterable<AdapterEvent>, budget: TranslatorBudget,
  toolFailure?: Expected["toolFailure"]): AsyncGenerator<AdapterEvent> {
  const pending: AdapterEvent[] = [];
  let transferred = 0;
  let visibleText = false;
  let prose: string | undefined = "";
  let retained = 0;
  const scope = { kind: "retained_collectors" } as const;
  try {
    for await (const event of source) {
      if (event.type === "text_delta" && !event.anthropicThinkingSignature) {
        if (event.text.trim()) visibleText = true;
        if (toolFailure && prose !== undefined) {
          if (prose.length + event.text.length > 32_768) prose = undefined;
          else {
            const bytes = Buffer.byteLength(event.text);
            budget.chargeRetained(bytes, scope);
            retained += bytes;
            prose += event.text;
          }
        }
      }
      if (event.type === "error" || event.type === "incomplete" || event.type === "done") {
        if (event.type === "done" && event.stopReason === "tool_use") {
          const failure = toolFailure?.(pending, visibleText, prose);
          if (failure) {
            yield { type: "error", code: "provider_persistent_stopped", status: 400, errorType: "invalid_request_error",
              message: "OpenCodex Persistent: " + failure, usage: event.usage, retryable: false, discardPendingOutput: true };
            return;
          }
          while (transferred < pending.length) {
            const held = pending[transferred];
            delete pending[transferred++];
            releaseTranslatedEvent(held, budget);
            yield held;
          }
        }
        yield event;
        return;
      }
      if (event.type === "heartbeat" || pending.length === 0 && event.type !== "tool_call_start") yield event;
      else {
        retainTranslatedEvent(event, budget, pending.at(-1));
        pending.push(event);
      }
    }
  } catch (error) {
    if ((error as { code?: unknown } | undefined)?.code === "ERR_ENCODING_INVALID_ENCODED_DATA") {
      yield persistentProtocolError("Invalid UTF-8 in the provider stream");
      return;
    }
    if (!isTranslatorBudgetExceededError(error)) throw error;
    yield { ...persistentProtocolError("The provider stream exceeded the translation limit"), code: "translation_buffer_limit" };
  } finally {
    budget.releaseRetained(retained, scope);
    while (transferred < pending.length) releaseTranslatedEvent(pending[transferred++], budget);
  }
}
