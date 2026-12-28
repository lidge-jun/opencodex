/** Digests that decide whether a kept or parked ACP session still matches an incoming request. */
import { createHash } from "node:crypto";
import type { OcxMessage, OcxParsedRequest } from "../../types";
import { acpSystemPromptText } from "./framing";

const TOOL_KEY_MAX_DEPTH = 64;
const TOOL_KEY_MAX_NODES = 100_000;

export class AcpToolDigestError extends Error {}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function canonicalJsonBounded(value: unknown, depth = 0, budget = { nodes: 0 }): string {
  if (depth > TOOL_KEY_MAX_DEPTH) {
    throw new AcpToolDigestError("ACP canonical digest exceeded maximum nesting depth.");
  }
  if (++budget.nodes > TOOL_KEY_MAX_NODES) {
    throw new AcpToolDigestError("ACP canonical digest exceeded maximum node count.");
  }
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(v => canonicalJsonBounded(v, depth + 1, budget)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJsonBounded(v, depth + 1, budget)}`).join(",")}}`;
}

function canonicalizeMessage(message: OcxMessage): unknown {
  if (message.role === "toolResult") {
    const parts: unknown[] = typeof message.content === "string"
      ? (message.content.length > 0 ? [["text", message.content]] : [])
      : Array.isArray(message.content)
        ? message.content.flatMap(part =>
            part.type === "text"
              ? (part.text.length > 0 ? [["text", part.text]] : [])
              : [[part.type, sha256(canonicalJsonBounded(part))]],
          )
        : [["raw", canonicalJsonBounded(message.content ?? "")]];
    return {
      role: "toolResult",
      toolCallId: message.toolCallId,
      isError: Boolean(message.isError),
      parts,
    };
  }
  if (typeof message.content === "string") {
    return { role: message.role, parts: message.content.length > 0 ? [["text", message.content]] : [] };
  }
  const parts: unknown[] = [];
  for (const part of message.content) {
    if (part.type === "thinking") continue;
    if (part.type === "text") {
      if (part.text.length > 0) parts.push(["text", part.text]);
    } else if (part.type === "toolCall") {
      parts.push(["toolCall", part.id, part.name, canonicalJsonBounded(part.arguments ?? {})]);
    } else {
      parts.push([part.type, sha256(canonicalJsonBounded(part))]);
    }
  }
  return { role: message.role, parts };
}

/** Deterministic SHA-256 hash of a message prefix (including tool calls, tool results, and whitespace). */
export function canonicalHistoryPrefixHash(messages: readonly OcxMessage[]): string {
  return sha256(canonicalJsonBounded(messages.map(canonicalizeMessage)));
}

/** Deterministic SHA-256 hash of the request's system instructions. */
export function canonicalSystemPromptHash(parsed: OcxParsedRequest): string {
  return sha256(acpSystemPromptText(parsed));
}

/** Deterministic SHA-256 hash of the declared tool catalog + `toolChoice`. */
export function canonicalToolsDigest(parsed: OcxParsedRequest): string {
  const choice = parsed.options.toolChoice ?? null;
  if (choice === "none") {
    return sha256('{"toolChoice":"none","tools":[]}');
  }
  const tools = (parsed.context.tools ?? []).map(tool => ({
    name: tool.name,
    namespace: tool.namespace ?? null,
    description: tool.description ?? "",
    freeform: tool.freeform === true,
    parameters: tool.parameters ?? {},
  }));
  return sha256(canonicalJsonBounded({ tools, toolChoice: choice }));
}
