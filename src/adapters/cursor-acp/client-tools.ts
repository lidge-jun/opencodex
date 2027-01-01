/** Capture-only MCP client-tool bridge for Cursor ACP. */
import type { AdapterEvent, OcxParsedRequest } from "../../types";
import {
  buildCodeBuddyToolBridge,
  CODEBUDDY_MCP_SERVER_NAME,
  CODEBUDDY_MCP_TOOL_PREFIX,
} from "../codebuddy/tool-bridge";
import {
  buildCapturedToolEvents,
  reduceCodeModeCatalog,
  stageCodeBuddyMcpServer,
  type AcpMcpServerSpec,
} from "../acp-core/client-tools";
import { mintAcpToolCallId } from "../acp-core/framing";
import { AcpToolDigestError, canonicalToolsDigest } from "../acp-core/session-keys";
import { normalizeCursorToolCall } from "./mcp-identity";

export class CursorToolCatalogError extends Error {}

export { mintAcpToolCallId as mintCursorToolCallId };

/** Deterministic SHA-256 digest of the canonical tool catalog + toolChoice for session cache validation. */
export function canonicalToolsKey(parsed: OcxParsedRequest): string {
  try {
    return canonicalToolsDigest(parsed);
  } catch (error) {
    if (error instanceof AcpToolDigestError) {
      throw new CursorToolCatalogError(error.message);
    }
    throw error;
  }
}

export interface StagedCursorTools {
  servers: AcpMcpServerSpec[];
  instruction: string;
  required: boolean;
  capture(raw: unknown, sibling?: boolean): { id: string; callId: string; wireName: string; args: Record<string, unknown>; events: AdapterEvent[] } | undefined;
}

export async function stageCursorClientTools(
  parsed: OcxParsedRequest,
  tmpDir: string,
  options: { writeCatalog?: boolean; providerLabel?: string } = {},
): Promise<StagedCursorTools> {
  const { request, declared } = reduceCodeModeCatalog(parsed, {
    providerLabel: options.providerLabel ?? "Cursor CLI (ACP)",
    createError: message => new CursorToolCatalogError(message),
  });
  const bridge = buildCodeBuddyToolBridge(request);

  const byAlias = new Map(bridge.tools.map(tool => [
    tool.name,
    { wire: bridge.emittedNameMap.get(CODEBUDDY_MCP_TOOL_PREFIX + tool.name)!, schema: tool.inputSchema },
  ]));
  const byMcpName = new Map<string, { wire: string; schema: Record<string, unknown> }>();
  for (const [alias, entry] of byAlias) {
    byMcpName.set(`mcp_${CODEBUDDY_MCP_SERVER_NAME}_${alias}`, entry);
    byMcpName.set(`${CODEBUDDY_MCP_TOOL_PREFIX}${alias}`, entry);
    byMcpName.set(`${CODEBUDDY_MCP_SERVER_NAME}: ${alias}`, entry);
  }

  const servers: AcpMcpServerSpec[] = [];
  if (byAlias.size > 0 && options.writeCatalog !== false) {
    servers.push(await stageCodeBuddyMcpServer(bridge.tools, tmpDir));
  }

  function capture(raw: unknown, sibling = false) {
    const normalized = normalizeCursorToolCall(raw);
    if (!normalized) return undefined;
    const toolCallId = typeof normalized.toolCallId === "string" ? normalized.toolCallId : undefined;
    if (!toolCallId) return undefined;
    if (!sibling && (normalized.status === "failed" || normalized.status === "cancelled")) return undefined;

    const rawInput = normalized.rawInput ?? normalized.args;
    if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return undefined;
    const meta = normalized._meta && typeof normalized._meta === "object" && !Array.isArray(normalized._meta)
      ? normalized._meta as Record<string, unknown>
      : undefined;

    let entry: { wire: string; schema: Record<string, unknown> } | undefined;
    let callArgs: unknown;

    // 1. Cursor's native normalized MCP call shape: `_meta.is_mcp_tool_call` + `{ server, tool, arguments }`
    if (meta?.is_mcp_tool_call === true) {
      const env = rawInput as Record<string, unknown>;
      if (env.server !== CODEBUDDY_MCP_SERVER_NAME || typeof env.tool !== "string") return undefined;
      entry = byAlias.get(env.tool) ?? byMcpName.get(env.tool);
      callArgs = env.arguments ?? {};
    } else if (typeof normalized.name === "string") {
      entry = byMcpName.get(normalized.name);
      callArgs = rawInput;
    } else if (typeof normalized.title === "string") {
      entry = byMcpName.get(normalized.title);
      callArgs = rawInput;
    }

    if (!entry || !callArgs || typeof callArgs !== "object" || Array.isArray(callArgs)) return undefined;
    const args = { ...(callArgs as Record<string, unknown>) };
    const props = entry.schema.properties;
    const restrictsExtraProps = entry.schema.additionalProperties === false
      && !(entry.schema.patternProperties && typeof entry.schema.patternProperties === "object");
    if (restrictsExtraProps && !(props && typeof props === "object" && Object.hasOwn(props, "toolSummary"))) {
      delete args.toolSummary;
    }
    const { callId, events } = buildCapturedToolEvents(entry.wire, args);
    return { id: toolCallId, callId, wireName: entry.wire, args, events };
  }

  const instruction = byAlias.size > 0
    ? [
      `Use the tools of the "${CODEBUDDY_MCP_SERVER_NAME}" MCP server for project operations. Your own temporary directory is separate.`,
      ...(bridge.requireToolCall ? ["You must call one of the listed client tools for this request."] : []),
      "Call independent client tools together when appropriate; their results will appear in the conversation history.",
      ...(declared !== undefined
        ? [`The client declared ${declared} tools. Only its code-mode exec tool${bridge.tools.length > 1 ? " and wait" : ""} is listed here: invoke helpers via tools.<name>(...) inside exec.`]
        : []),
      "Client tool name mapping:",
      JSON.stringify(Array.from(byAlias, ([alias, entry]) => [entry.wire, `${CODEBUDDY_MCP_SERVER_NAME}: ${alias}`])),
    ].join("\n")
    : "";

  return { servers, instruction, required: bridge.requireToolCall, capture };
}
