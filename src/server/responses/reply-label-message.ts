import { strip } from "./reply-label-history";

export type Row = Record<string, any>;
export type Find = () => string | undefined;
export const cap = 4 * 1024 * 1024;
export const decoder = new TextDecoder("utf-8", { fatal: true });
export function skipItem(item?: Row) {
  if (!item) return false;
  if (typeof item.type !== "string") return true;
  return /^(?:function_call|custom_tool_call|local_shell_call|shell_call|computer_call|apply_patch_call|tool_search_call|tool_search|mcp_call)$/.test(
    item.type,
  );
}
function complete(r: Row) {
  return r?.status === "completed" && !r.error && !r.last_error && !r.incomplete_details;
}
export function prose(item?: Row): Row | undefined {
  if (
    item?.type !== "message" ||
    item.role !== "assistant" ||
    typeof item.id !== "string" ||
    !item.id ||
    (item.status && item.status !== "completed") ||
    (item.phase && item.phase !== "final_answer") ||
    !Array.isArray(item.content) ||
    !item.content.length ||
    !item.content.every((p: Row) => p?.type === "output_text" && typeof p.text === "string" && p.text)
  )
    return;
  const text = item.content.map((p: Row) => p.text).join("");
  if (!text.trim() || strip(text) !== text) return;
  try {
    JSON.parse(text);
    return;
  } catch {
    return item.content.at(-1);
  }
}
export function snapshot(r: Row): Row | null | undefined {
  if (!complete(r) || (r.output != null && !Array.isArray(r.output))) return null;
  let found;
  for (const i of r.output || []) {
    if (!i || skipItem(i)) return null;
    if (i.type === "message" && i.phase !== "commentary") {
      if (found) return null;
      found = i;
    }
  }
  return found;
}

export function topMatches(r: Row, text: string) {
  return r.output_text === undefined || r.output_text === text;
}

export function patchTop(r: Row, text: string, suffix: string) {
  if (r.output_text === text) r.output_text += suffix;
}
// The top-level text aggregates every part of the message.
export const wholeText = (item: Row): string => item.content.map((p: Row) => p.text).join("");
