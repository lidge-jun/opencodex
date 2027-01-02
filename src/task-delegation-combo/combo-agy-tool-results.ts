import { clientToolOutputType, isClientExecutedCallType, LOCAL_SHELL_CONTINUATION_OUTPUT } from "../responses/client-tool-items";

const MAX_TOOL_SUMMARY_CHARS = 1_200;
const CONFIRMED_STATUSES = new Set(["completed", "success", "succeeded", "ok"]);
const UNCONFIRMED_RESULT_RE = /(?:Process running with session ID|Script running with cell ID|no tool result was recorded|execution status unknown)/i;
const EXIT_CODE_RE = /\b(?:process exited with code|(?:process )?exit[ _]code|exit status)\s*[:=]?\s*(-?\d+)\b/ig;
const FAILED_MUTATION_RE = /\b(?:failed|failure|aborted|cancelled|canceled|permission denied|access denied|not permitted)\b|\berror:|^\s*error\b/im;
const UNCERTAIN_OUTPUT_RE = /\b(?:timed?\s*out|timeout|connection\s+(?:lost|reset|closed|aborted)|econnreset|etimedout|epipe|broken\s+pipe|exit\s+(?:code\s+)?unknown|partial\s+write|ambiguous|interrupted|killed\s+by\s+signal|sigkill|sigterm|side[\s-]effect)\b/i;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function isToolCallItem(item: Record<string, unknown>): boolean {
  return typeof item.type === "string" && isClientExecutedCallType(item.type);
}

export function isToolOutputItem(item: Record<string, unknown>): boolean {
  return typeof item.type === "string" && item.type.endsWith("_output");
}

export function isBatchContext(item: Record<string, unknown>): boolean {
  if (item.type === "reasoning") return true;
  if (item.type && item.type !== "message") return false;
  return item.role === "developer"
    || item.role === "system"
    || (item.role === "assistant" && item.phase === "commentary" && !item.tool_calls && !item.function_call);
}

function toolItemName(item: Record<string, unknown>): string {
  if (item.type === "local_shell_call" || item.type === "shell_call") return "shell";
  if (item.type === "apply_patch_call") return "apply_patch";
  if (item.type === "tool_search_call") return "tool_search";
  if (item.type === "computer_call") return "computer";
  return typeof item.name === "string" ? item.name.trim() : "";
}

function hasFailure(item: Record<string, unknown>): boolean {
  if (item.status !== undefined && (typeof item.status !== "string" || !CONFIRMED_STATUSES.has(item.status.trim().toLowerCase()))) return true;
  return item.is_error === true || item.isError === true || item.success === false || item.ok === false
    || Boolean(item.error) || item.failed === true || item.aborted === true || item.cancelled === true || item.canceled === true
    || item.timed_out === true || item.timedOut === true || item.timeout === true || item.session_id != null
    || item.type === "error" || item.partial === true || item.signal != null
    || [item.exit_code, item.exitCode].some(code => code !== undefined && code !== 0 && code !== "0");
}

function uncertainText(text: string, zeroExit = false): boolean {
  // Code Mode can finish successfully while the helper it printed failed.
  const payload = text.replace(/^Script completed\r?\n(?:Wall time[^\n]*\n)?Output:\r?\n/i, "").trim();
  if (!payload && text.trim()) return true;
  if (UNCONFIRMED_RESULT_RE.test(payload)) return true;
  if (payload.startsWith("{") || payload.startsWith("[")) {
    try {
      const value = JSON.parse(payload);
      if (Array.isArray(value) && value.some(item => Array.isArray(item) || (asRecord(item) && failedResult(item)))) return true;
      const parsed = asRecord(value);
      if (parsed) {
        if (failedResult(parsed)) return true;
        if (hasZeroExit(parsed)) return false;
      }
    } catch { /* ordinary command output */ }
  }
  if (zeroExit) return false;
  // Only an explicit zero exit lets us disregard failure words in command stdout.
  const header = payload.split(/\r?\nOutput:\r?\n/, 1)[0];
  let exited = false;
  for (const match of header.matchAll(EXIT_CODE_RE)) {
    if (Number(match[1]) !== 0) return true;
    exited = true;
  }
  const evidence = exited ? header : payload;
  return UNCONFIRMED_RESULT_RE.test(evidence) || UNCERTAIN_OUTPUT_RE.test(evidence)
    || FAILED_MUTATION_RE.test(evidence);
}

function failedResult(value: Record<string, unknown>): boolean {
  const metadata = asRecord(value.metadata);
  const outcome = asRecord(value.outcome);
  return hasFailure(value) || (metadata !== undefined && hasFailure(metadata))
    || (value.outcome !== undefined && (outcome?.type !== "exit" || outcome.exit_code !== 0));
}

function hasZeroExit(value: Record<string, unknown>): boolean {
  const metadata = asRecord(value.metadata);
  return value.exit_code === 0 || value.exitCode === 0 || metadata?.exit_code === 0 || metadata?.exitCode === 0
    || asRecord(value.outcome)?.exit_code === 0;
}

function confirmedOutput(item: Record<string, unknown>, shell: boolean, stripEnvelopes: (text: string) => string): string | undefined {
  if (failedResult(item)) return;
  if (item.type === "tool_search_output") {
    if (!Array.isArray(item.tools) || !item.tools.every(tool => asRecord(tool))) return;
    return item.tools.length === 0 ? "0 tool(s) returned" : undefined;
  }
  // Client-defined tool names cannot establish a read-only contract.
  const parts = Array.isArray(item.output) ? item.output : [item.output];
  const texts: string[] = [];
  for (const part of parts) {
    if (typeof part === "string") {
      if (uncertainText(part)) return;
      texts.push(part);
      continue;
    }
    const rec = asRecord(part);
    if (!rec || failedResult(rec)) return;
    if (rec.type === "input_image" || rec.type === "computer_screenshot" || rec.type === "input_file") return;
    const fields = [rec.text, rec.output, rec.content, rec.message];
    const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0;
    // Aliases may mirror either stream, but stdout and stderr are independent emissions.
    const streams = [rec.stdout, rec.stderr].filter(nonempty);
    const aliases = shell ? [...new Set(fields.filter(nonempty))] : [];
    const values = shell ? [...aliases, ...streams] : [[...fields, rec.stdout].find(value => typeof value === "string")].filter(nonempty);
    if (values.some(value => uncertainText(value, hasZeroExit(rec)))
      || (!shell && nonempty(rec.stderr) && uncertainText(rec.stderr, hasZeroExit(rec)))) return;
    if (shell && streams.length) {
      const combined = streams.join("\n");
      texts.push(...aliases.filter(value => !streams.includes(value) && value !== combined), combined);
    } else if (values.length) texts.push(...values);
    else if (rec.success === true || rec.ok === true || hasZeroExit(rec)) texts.push("(completed)");
    else return;
  }
  const summary = stripEnvelopes(texts.join("\n"));
  return summary && summary.length <= MAX_TOOL_SUMMARY_CHARS ? summary : undefined;
}

export function inspectToolBatch(input: unknown[], stripEnvelopes: (text: string) => string) {
  const reject = (reason: string) => ({ confirmed: false, reason, entries: [] });
  const outputs: Record<string, unknown>[] = [];
  const callById = new Map<string, Record<string, unknown>>();
  for (let i = input.length - 1; i >= 0; i--) {
    const item = asRecord(input[i]);
    if (!item) break;
    if (isBatchContext(item)) continue;
    if (!callById.size && isToolOutputItem(item)) {
      outputs.push(item);
      continue;
    }
    if (!isToolCallItem(item)) break;
    // Only shell and search calls support the Responses item ID as their call ID.
    const acceptsItemId = item.type === "local_shell_call" || item.type === "shell_call" || item.type === "tool_search_call";
    const id = item.call_id ?? (acceptsItemId ? item.id : undefined);
    if (typeof id !== "string" || !id || /\s/.test(id) || callById.has(id) || hasFailure(item)) {
      return reject("A tool call is unfinished or has a missing or duplicate call ID.");
    }
    callById.set(id, item);
  }

  if (!outputs.length || outputs.length !== callById.size) {
    return reject("Every tool call requires exactly one confirmed result before switching to Antigravity.");
  }
  const entries: Array<{ name: string; summary: string }> = [];
  for (const output of outputs.reverse()) {
    const id = typeof output.call_id === "string" ? output.call_id : "";
    const call = callById.get(id);
    if (!call || typeof call.type !== "string") {
      return reject("A tool result is duplicated or has no matching preceding call ID.");
    }
    callById.delete(id);
    const expected = call.type === "tool_search_call" ? "tool_search_output" : clientToolOutputType(call.type);
    const shellAlias = (call.type === "local_shell_call" && output.type === LOCAL_SHELL_CONTINUATION_OUTPUT)
      || (call.type === "shell_call" && output.type === "function_call_output");
    if (output.type !== expected && !shellAlias) {
      return reject("A tool result does not match the preceding call type.");
    }
    const name = toolItemName(call);
    const summary = confirmedOutput(output, call.type === "local_shell_call" || call.type === "shell_call", stripEnvelopes);
    if (!name || !summary) {
      return reject("A tool result is missing, failed, or ambiguous. Switching to Antigravity could repeat side effects.");
    }
    const args = call.arguments ?? call.input ?? call.action ?? call.operation;
    if (args === undefined) return reject("The completed tool action is missing its input payload.");
    let argumentSummary = "";
    if (args !== undefined) {
      try {
        const serialized = typeof args === "string" ? args : JSON.stringify(args);
        if (typeof serialized !== "string" || serialized.length > MAX_TOOL_SUMMARY_CHARS) {
          return reject("A tool action payload exceeds the safe handoff size limit.");
        }
        argumentSummary = serialized;
      } catch {
        return reject("A tool action payload cannot be represented completely for handoff.");
      }
    }
    entries.push({ name, summary: argumentSummary ? `(${argumentSummary}) ${summary}` : summary });
  }
  return { confirmed: true, entries };
}
