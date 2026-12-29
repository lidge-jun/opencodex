/** Cursor MCP tool-call identity normalization (mirrors GOAT2 `goat2-engine-cursor/src/mcp_identity.rs`). */

const WRAPPER_KEYS = [
  "server",
  "tool",
  "arguments",
  "ServerName",
  "ToolName",
  "tool_name",
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function trimmedString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Extract fenced JSON object arguments from a `session/request_permission` `toolCall`
 * (`kind: "other"`, `"<name>: <tool>"` title, no `rawInput`, single text block).
 */
export function extractCursorPermissionArguments(tool: Record<string, unknown>): Record<string, unknown> | undefined {
  if (tool.rawInput !== undefined && tool.rawInput !== null) return undefined;
  if (tool.kind !== "other") return undefined;
  if (typeof tool.title !== "string" || !tool.title.includes(": ")) return undefined;
  if (!Array.isArray(tool.content) || tool.content.length !== 1) return undefined;
  const block = tool.content[0];
  if (!isPlainObject(block) || block.type !== "content") return undefined;
  const inner = block.content;
  if (!isPlainObject(inner) || inner.type !== "text" || typeof inner.text !== "string") return undefined;
  const text = inner.text;
  if (!text.startsWith("```json\n") || !text.endsWith("\n```")) return undefined;
  const jsonText = text.slice("```json\n".length, -"\n```".length);
  try {
    const parsed: unknown = JSON.parse(jsonText);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export interface NormalizedCursorToolCall extends Record<string, unknown> {
  rawInput?: unknown;
  _meta?: unknown;
}

/**
 * Normalize a Cursor `tool_call`, `tool_call_update`, or permission `toolCall` into the canonical
 * marked MCP wrapper (`_meta.is_mcp_tool_call`, `rawInput: { server, tool, arguments }`).
 */
export function normalizeCursorToolCall(tool: unknown): NormalizedCursorToolCall | undefined {
  if (!isPlainObject(tool)) return undefined;
  const permArgs = extractCursorPermissionArguments(tool);
  if (permArgs) {
    return { ...tool, rawInput: permArgs };
  }
  const rawInput = tool.rawInput;
  if (!isPlainObject(rawInput)) return { ...tool };
  const server = trimmedString(rawInput, "providerIdentifier");
  const toolName = trimmedString(rawInput, "toolName");
  if (!server || !toolName) return { ...tool };
  if (WRAPPER_KEYS.some(key => Object.hasOwn(rawInput, key))) return { ...tool };
  const existingMeta = tool._meta;
  if (existingMeta !== undefined && existingMeta !== null && !isPlainObject(existingMeta)) {
    return { ...tool };
  }
  const args = isPlainObject(rawInput.args) ? rawInput.args : {};
  return {
    ...tool,
    rawInput: {
      server,
      tool: toolName,
      arguments: args,
    },
    _meta: {
      ...(existingMeta ?? {}),
      is_mcp_tool_call: true,
    },
  };
}
