import { toolChoiceToolPredicate, type OcxParsedRequest } from "../../types";
import { isBareShellBridgeTool, isCodexCodeModeExecTool } from "../tool-catalog-nudge";

// Only the latest receipt counts. null rules out polling. With no receipt
// (undefined), Desktop can still supply the running ID in a developer message.
function latestReceipt(text: string): number | null | undefined {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith("{") || !line.includes('"chunk_id"')) continue;
    try {
      const receipt = JSON.parse(line);
      if (typeof receipt.chunk_id !== "string" || typeof receipt.wall_time_seconds !== "number"
        || typeof receipt.output !== "string") continue;
      return !Object.hasOwn(receipt, "exit_code") && Number.isSafeInteger(receipt.session_id)
        && receipt.session_id > 0 ? receipt.session_id : null;
    } catch {
      // Unrelated output can look like a receipt.
    }
  }
}

export function qwenExecPollHint({ context, options }: OcxParsedRequest) {
  const { messages, tools } = context;
  const index = messages.findLastIndex(message => message.role !== "developer");
  const result = messages[index];
  if (result?.role !== "toolResult" || result.toolName !== "exec" || result.toolNamespace || result.isError) return;
  const visible = tools?.filter(toolChoiceToolPredicate(options.toolChoice, tools));
  if (!visible?.some(isCodexCodeModeExecTool) || visible.some(isBareShellBridgeTool)) return;

  // A result can arrive after the user has moved on, including a second output
  // for a call that yielded. Stop at the last user message when looking up its owner.
  const owner = messages.findLast(message => message.role === "user"
    || (message.role === "assistant"
      && message.content.some(part => part.type === "toolCall" && part.id === result.toolCallId)));
  if (owner?.role !== "assistant") return;

  const output = typeof result.content === "string" ? result.content
    : result.content.map(part => part.type === "text" ? part.text : "").join("");
  let session = latestReceipt(output);
  if (session === null) return;

  // Desktop may report the running command only in a trailing developer message.
  // A newer status of none, multiple commands or a different ID is ambiguous.
  for (let i = messages.length - 1; i > index; i--) {
    const message = messages[i]!;
    if (message.role !== "developer") continue;
    const { content } = message;
    if (typeof content !== "string" && !content.every(part => part.type === "text")) continue;
    const status = (typeof content === "string" ? content : content.map(part => part.text).join("")).trim();
    if (!status.startsWith("<command_sessions>")) continue;
    const running = /^<command_sessions>running ([1-9]\d*)<\/command_sessions>$/.exec(status);
    const id = Number(running?.[1]);
    if (!Number.isSafeInteger(id) || (session !== undefined && id !== session)) return;
    session = id;
    break;
  }
  if (session === undefined) return;
  return {
    result,
    hint: "\n\n[ocx] To poll this command, call the declared exec tool with "
      + 'text(await tools.write_stdin({session_id: ' + session + ', chars: ""})) as its JavaScript input. '
      + "Keep write_stdin inside exec. Do not print a tool call as XML.",
  };
}
