/**
 * Codex client tool calls and the result item the client sends back.
 *
 * Replay, search batching, reasoning backfill, and the search bridge each used
 * to copy these names. A new call type then landed in one list and not the
 * others. Hosted calls (web_search_call, mcp_call) are not client tools.
 *
 * local_shell_call is the odd pair. codex-rs emits its result as
 * function_call_output. Native steering also accepts an explicit
 * local_shell_call_output continuation stub. Both names are that call's output.
 */
export const CLIENT_TOOL_CALL_OUTPUT = {
  function_call: "function_call_output",
  custom_tool_call: "custom_tool_call_output",
  local_shell_call: "function_call_output",
  shell_call: "shell_call_output",
  computer_call: "computer_call_output",
  apply_patch_call: "apply_patch_call_output",
} as const;

export type ClientToolCallType = keyof typeof CLIENT_TOOL_CALL_OUTPUT;

/** Output name native steering asks the client to send for a local_shell_call. */
export const LOCAL_SHELL_CONTINUATION_OUTPUT = "local_shell_call_output";

/**
 * A client-executed catalog load. Its output can carry hosted tool declarations,
 * so replay checks those declarations instead of treating the output as ordinary history.
 */
export const TOOL_SEARCH_CALL = "tool_search_call";
export const TOOL_SEARCH_OUTPUT = "tool_search_output";

export const CLIENT_TOOL_CALL_TYPE_SET: ReadonlySet<string> = new Set(Object.keys(CLIENT_TOOL_CALL_OUTPUT));

/** Model tool calls plus tool_search. The search bridge holds these beside a hosted search. */
export const CLIENT_EXECUTED_CALL_TYPE_SET: ReadonlySet<string> = new Set([
  ...CLIENT_TOOL_CALL_TYPE_SET,
  TOOL_SEARCH_CALL,
]);

/** Result items that are ordinary client history. tool_search_output is excluded: it can declare hosted tools. */
export const CLIENT_REPLAY_OUTPUT_TYPE_SET: ReadonlySet<string> = new Set([
  ...Object.values(CLIENT_TOOL_CALL_OUTPUT),
  LOCAL_SHELL_CONTINUATION_OUTPUT,
]);

/** Result items that stay inside one parallel client batch, including the local-shell stub. */
export const CLIENT_BATCH_OUTPUT_TYPE_SET: ReadonlySet<string> = new Set([
  ...CLIENT_REPLAY_OUTPUT_TYPE_SET,
  TOOL_SEARCH_OUTPUT,
]);

export function isModelToolCallType(type: string): type is ClientToolCallType {
  return Object.hasOwn(CLIENT_TOOL_CALL_OUTPUT, type);
}

export function isClientExecutedCallType(type: string): boolean {
  return CLIENT_EXECUTED_CALL_TYPE_SET.has(type);
}

/** Result type codex-rs emits for this call. Undefined for anything else, including tool_search. */
export function clientToolOutputType(type: string): string | undefined {
  return isModelToolCallType(type) ? CLIENT_TOOL_CALL_OUTPUT[type] : undefined;
}

/** Result type native steering requires before it continues the same socket. */
export function steeringOutputType(type: string): string | undefined {
  if (type === "local_shell_call") return LOCAL_SHELL_CONTINUATION_OUTPUT;
  return clientToolOutputType(type);
}
