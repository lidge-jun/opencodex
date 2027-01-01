import type { OcxParsedRequest } from "../../types";
import {
  MAX_ACP_LINE_BYTES, UnsupportedAcpMediaError, buildAcpPromptBlocks, buildSessionPromptFrame, type AcpMediaOptions,
} from "../acp-core/framing";
import { fitAcpImages } from "../acp-core/images";

export async function vibePromptLine(
  parsed: OcxParsedRequest, id: number, sessionId: string,
  options: AcpMediaOptions & { tools: boolean; signal?: AbortSignal },
): Promise<string> {
  const request = options.allowImages ? await fitAcpImages(parsed, options.signal) : parsed;
  const blocks = buildAcpPromptBlocks(request, {
    includeSystem: true,
    prefix: options.tools ? "Use the opencodex MCP tools for client operations. Results arrive in the next turn." : undefined,
    budgetBytes: options.budgetBytes,
    allowImages: options.allowImages === true,
    allowAudio: options.allowAudio === true,
    allowEmbeddedContext: options.allowEmbeddedContext === true,
  });
  const line = JSON.stringify(buildSessionPromptFrame(id, sessionId, blocks)) + "\n";
  if (Buffer.byteLength(line) > MAX_ACP_LINE_BYTES) throw new UnsupportedAcpMediaError("Prompt exceeds the ACP frame limit.");
  return line;
}
