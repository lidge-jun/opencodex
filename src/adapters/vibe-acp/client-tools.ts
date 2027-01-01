import type { AdapterEvent, OcxParsedRequest } from "../../types";
import { buildCapturedToolEvents, reduceCodeModeCatalog } from "../acp-core/client-tools";
import { acpAgentSupportsHttpMcp, openAcpToolBridge, type AcpToolBridge } from "../acp-core/parked-mcp";
import { buildCodeBuddyToolBridge, CODEBUDDY_MCP_SERVER_NAME, CODEBUDDY_MCP_TOOL_PREFIX } from "../codebuddy/tool-bridge";

export function openVibeTools(
  parsed: OcxParsedRequest,
  capabilities: unknown,
  capture: (events: AdapterEvent[]) => void,
): AcpToolBridge | undefined {
  if (parsed.options.toolChoice === "none" || !parsed.context.tools?.length) return;
  const { request } = reduceCodeModeCatalog(parsed, {
    providerLabel: "Mistral Vibe (ACP)", createError: message => new Error(message),
  });
  const catalog = buildCodeBuddyToolBridge(request);
  if (!catalog.tools.length) return;
  if (!acpAgentSupportsHttpMcp(capabilities)) throw new Error("HTTP MCP is unavailable.");
  const bridge = openAcpToolBridge({ serverName: CODEBUDDY_MCP_SERVER_NAME, tools: catalog.tools });
  bridge.setBatchHandler(calls => {
    const events = calls.flatMap(call => {
      const name = catalog.emittedNameMap.get(CODEBUDDY_MCP_TOOL_PREFIX + call.name);
      if (!name) throw new Error("Unknown client tool.");
      return buildCapturedToolEvents(name, call.arguments, call.callId).events;
    });
    capture(events);
  });
  return bridge;
}
