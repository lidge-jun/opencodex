import { detachJson } from "../lib/detached-json";
import { isPlainObject } from "../lib/plain-data";

const OPAQUE_INPUT_TYPES = new Set<unknown>(["reasoning", "compaction", "compaction_summary", "context_compaction"]);
export const FUNCTION_OUTPUT_TYPES = new Set<unknown>(["function_call_output", "custom_tool_call_output"]);
/** Input item types that declare tools; the tool scope keeps these and drops every other input item. */
const TOOL_SCOPE_INPUT_TYPES = new Set<unknown>(["additional_tools", "tool_search_output"]);

/** What response handling needs to know about a serialized Responses request, without keeping or re-parsing it. */
export interface OutboundBodyFacts {
  /** The tool catalog, tool selection, parallel flag and the input items that declare tools (#8601). */
  toolScope: Record<string, unknown> | undefined;
  carriesEncryptedFunctionOutput: boolean;
  carriesOpaqueBlob: boolean;
}

const hasCiphertext = (value: Record<string, unknown>): boolean =>
  typeof value.encrypted_content === "string" && value.encrypted_content.length > 0;

function hasEncryptedPart(parts: unknown): boolean {
  return Array.isArray(parts) && parts.some(part => isPlainObject(part) && part.type === "encrypted_content" && hasCiphertext(part));
}

// Codex app subagent results replay as agent_message items. The ChatGPT backend decrypts their parts in its
// function-output path, so a cross-identity replay is refused the same way as an encrypted function output.
const hasEncryptedFunctionOutput = (item: Record<string, unknown>): boolean =>
  (FUNCTION_OUTPUT_TYPES.has(item.type) && hasEncryptedPart(item.output))
  || (item.type === "agent_message" && hasEncryptedPart(item.content));

export function outboundBodyFacts(body: unknown): OutboundBodyFacts {
  if (!isPlainObject(body)) return { toolScope: undefined, carriesEncryptedFunctionOutput: false, carriesOpaqueBlob: false };
  const scope: Record<string, unknown> = {};
  for (const key of ["tools", "tool_choice", "parallel_tool_calls"]) if (Object.hasOwn(body, key)) scope[key] = body[key];
  const items = Array.isArray(body.input) ? body.input.filter(isPlainObject) : [];
  if (Array.isArray(body.input)) scope.input = items.filter(item => TOOL_SCOPE_INPUT_TYPES.has(item.type));
  const carriesEncryptedFunctionOutput = items.some(hasEncryptedFunctionOutput);
  return {
    toolScope: detachJson(scope),
    carriesEncryptedFunctionOutput,
    carriesOpaqueBlob: carriesEncryptedFunctionOutput || items.some(item => OPAQUE_INPUT_TYPES.has(item.type) && hasCiphertext(item)),
  };
}

/** Bind the facts to the exact serialized text, so an edited body is never described by the facts of the one it replaced. */
export function captureOutboundBodyFacts(text: string, body: unknown): (sent: string) => OutboundBodyFacts | undefined {
  const facts = outboundBodyFacts(body);
  return sent => sent === text ? facts : undefined;
}
