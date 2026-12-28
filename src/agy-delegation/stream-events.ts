/**
 * Streaming event contract for whole-task Antigravity ACP delegation.
 * Used by `src/agy-delegation/runner.ts`, `src/task-delegation-combo/agy-session-pool.ts`,
 * and MCP `notifications/progress` forwarding.
 */
import { redactSecretString } from "../lib/redact";
import type { OcxUsage } from "../types/request";

export type AgyDelegationPhase =
  | "initializing"
  | "resuming"
  | "running"
  | "cancelling"
  | "completed";

export type AgyDelegationStreamEvent =
  | {
    type: "phase";
    phase: AgyDelegationPhase;
    sessionId?: string;
    toolCallsObserved: number;
  }
  | {
    type: "text_delta";
    text: string;
  }
  | {
    type: "thought_delta";
    text: string;
  }
  | {
    type: "tool_call";
    toolCallId?: string;
    title?: string;
    kind?: string;
    status?: string;
    toolCallsObserved: number;
  }
  | {
    type: "tool_call_update";
    toolCallId?: string;
    title?: string;
    status?: string;
    toolCallsObserved: number;
  }
  | {
    type: "usage_update";
    usage: OcxUsage;
  };

const MAX_META_TEXT = 160;
const MAX_PROGRESS_PREVIEW = 120;

function sanitizeMetaText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
  if (!trimmed) return undefined;
  return redactSecretString(trimmed).slice(0, MAX_META_TEXT);
}

export interface ToolUpdateMeta {
  toolCallId?: string;
  title?: string;
  kind?: string;
  status?: string;
}

/** Extract bounded, secret-redacted metadata from an ACP `tool_call` or `tool_call_update` frame. */
export function extractToolUpdateMeta(update: Record<string, unknown>): ToolUpdateMeta {
  const toolCallId = sanitizeMetaText(update.toolCallId);
  const title = sanitizeMetaText(update.title);
  const kind = sanitizeMetaText(update.kind);
  const status = sanitizeMetaText(update.status);
  return {
    ...(toolCallId ? { toolCallId } : {}),
    ...(title ? { title } : {}),
    ...(kind ? { kind } : {}),
    ...(status ? { status } : {}),
  };
}

/** Wrap an optional streaming event callback so observer exceptions never disrupt session control or cleanup. */
export function createSafeEventDispatcher(
  onEvent?: (event: AgyDelegationStreamEvent) => void,
): (event: AgyDelegationStreamEvent) => void {
  if (!onEvent) return () => {};
  return event => {
    try {
      onEvent(event);
    } catch {
      /* ignore observer exceptions */
    }
  };
}

/** Wrap an optional progress callback so observer exceptions never disrupt session control or cleanup. */
export function createSafeProgressDispatcher(
  onProgress?: (info: { phase: string; toolCallsObserved: number }) => void,
): (info: { phase: string; toolCallsObserved: number }) => void {
  if (!onProgress) return () => {};
  return info => {
    try {
      onProgress(info);
    } catch {
      /* ignore observer exceptions */
    }
  };
}

/** Format a streaming ACP event into a concise, safe MCP `notifications/progress` message. */
export function formatStreamEventProgressMessage(event: AgyDelegationStreamEvent): string {
  switch (event.type) {
    case "phase":
      return `Antigravity ${event.phase}${event.sessionId ? ` [session ${event.sessionId.slice(0, 12)}]` : ""} (${event.toolCallsObserved} tool calls observed)`;
    case "tool_call": {
      const label = event.title ?? event.kind ?? "tool";
      return `Antigravity tool_call: ${label} (#${event.toolCallsObserved})`;
    }
    case "tool_call_update": {
      const label = event.title ?? event.toolCallId ?? "tool";
      const status = event.status ? ` [${event.status}]` : "";
      return `Antigravity tool_update: ${label}${status} (${event.toolCallsObserved} tool calls observed)`;
    }
    case "text_delta": {
      const preview = redactSecretString(event.text).replace(/\s+/g, " ").trim().slice(0, MAX_PROGRESS_PREVIEW);
      return preview ? `Antigravity output: ${preview}` : "Antigravity output streaming";
    }
    case "thought_delta":
      return "Antigravity reasoning streaming";
    case "usage_update":
      return `Antigravity usage update (in=${event.usage.inputTokens}, out=${event.usage.outputTokens})`;
  }
}
