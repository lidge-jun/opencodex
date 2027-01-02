import type { OcxTool } from "../../types";
import {
  CLIENT_BATCH_OUTPUT_TYPE_SET, CLIENT_EXECUTED_CALL_TYPE_SET, CLIENT_TOOL_CALL_OUTPUT, clientToolOutputType,
  LOCAL_SHELL_CONTINUATION_OUTPUT, TOOL_SEARCH_CALL, TOOL_SEARCH_OUTPUT,
} from "../../responses/client-tool-items";
import {
  decodeCompactionSummary, encodeCompactionSummary, isCompactionItemType, OCX_COMPACTION_PREFIX, SUMMARY_PREFIX,
} from "../../responses/compaction";
import { decodeReasoningEnvelope } from "../../responses/reasoning-envelope";
import { decodeRetainedCompaction, RETAINED_COMPACTION_PREFIX } from "../../responses/retained-compaction";
import { isLocalCompactionCheckpoint } from "../../responses/compaction-history-framing";
import { historyHash, receiptHash } from "./provider-persistent-history";

type Row = Record<string, unknown>;
const record = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);

const replayedCalls = ["function_call", "custom_tool_call", "local_shell_call", "shell_call"] as const;
const replayedItems = new Set<string>([
  ...replayedCalls, ...replayedCalls.map(type => CLIENT_TOOL_CALL_OUTPUT[type]), LOCAL_SHELL_CONTINUATION_OUTPUT,
  TOOL_SEARCH_CALL, TOOL_SEARCH_OUTPUT, "additional_tools", "compaction_trigger",
]);

export function unresolvedHistoryItem(item: unknown, appended: boolean, signed = true): boolean {
  if (!record(item)) return true;
  const { type, encrypted_content: value } = item;
  if (type === undefined || type === "message") {
    return item.role !== "user" && item.role !== "assistant" && item.role !== "developer" && item.role !== "system";
  }
  if (typeof type !== "string") return true;
  if (type === "agent_message" || type === "configuration_update") return appended;
  if (type === "reasoning") {
    if (value == null || !signed) return false;
    if (typeof value !== "string") return true;
    const envelope = decodeReasoningEnvelope(value);
    return !envelope || !!envelope.krc || !!envelope.nat || !!envelope.aft;
  }
  if (!isCompactionItemType(type)) return !replayedItems.has(type);
  if (appended) return true;
  if (type === "context_compaction" && value == null) return false;
  if (typeof value !== "string") return true;
  if (value.startsWith(RETAINED_COMPACTION_PREFIX)) return !decodeRetainedCompaction(value);
  const summary = decodeCompactionSummary(value);
  return !summary?.trim() || encodeCompactionSummary(summary) !== value;
}

export interface WindowProof {
  window?: number;
  summary?: string;
  remote?: boolean;
  steeredBeforeSummary?: boolean;
  preparing?: boolean;
  users?: string[];
  rebuiltUsers?: string[];
  calendar?: Calendar;
  count?: number;
  prefix?: string;
  authority?: string;
  declarations?: string;
}

const USER_TRIGGERS = new Set<unknown>(["user", "composer", "composer_queue", "edit_user_message"]);
export const isUserTrigger = (trigger: unknown) => USER_TRIGGERS.has(trigger);

export function executionScope(input: unknown, md: Readonly<Row>): string {
  const permissions: string[] = [];
  if (Array.isArray(input)) for (const item of input) {
    if (!record(item) || item.role !== "developer" || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (record(part) && typeof part.text === "string" && part.text.includes("<permissions instructions>")) permissions.push(part.text);
    }
  }
  return receiptHash([permissions, md.sandbox, md.sandbox_mode, md.approval_policy, md.auto_review_enabled,
    md.node_repl_auto_review_required, md.node_repl_disabled, isUserTrigger(md.turn_trigger) ? "user" : md.turn_trigger]);
}

function userHistory(input: unknown[]) {
  return input.filter((item): item is Row => record(item) && item.role === "user"
    && summaryText(item) === undefined).map(item => item.content);
}

function summaryText(item: Row): string | undefined {
  if (item.role !== "user" || !Array.isArray(item.content) || item.content.length !== 1) return;
  const part = item.content[0];
  const prefix = SUMMARY_PREFIX + "\n";
  if (record(part) && part.type === "input_text" && typeof part.text === "string" && part.text.startsWith(prefix)) {
    return part.text.slice(prefix.length);
  }
}

interface Calendar {
  zone: string;
  next: string;
  full: string;
  delta: string;
  rebuilt: string;
  tagged: boolean;
  applied?: boolean;
}

// A user can type an environment tag or a date, so neither is proof on its own.
function environmentItem(item: unknown, turnId: unknown, tagged: boolean): item is Row & { id: string; content: unknown[] } {
  if (!record(item) || item.type !== "message" || item.role !== "user" || !Array.isArray(item.content)
    || typeof item.id !== "string" || !/^msg_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(item.id)
    || Object.keys(item).some(key => !["id", "role", "type", "content", "internal_chat_message_metadata_passthrough"].includes(key))) return false;
  const metadata = item.internal_chat_message_metadata_passthrough;
  if (!tagged) return metadata === undefined;
  return record(metadata) && typeof metadata.turn_id === "string" && !!metadata.turn_id
    && (turnId === undefined || metadata.turn_id === turnId)
    && Object.keys(metadata).every(key => key === "turn_id" || key === "content_item_kinds" || key === "create_time")
    && Array.isArray(metadata.content_item_kinds)
    && metadata.content_item_kinds.length === item.content.length
    && metadata.content_item_kinds.at(-1) === "environments.environment_context";
}

function calendarFor(input: unknown[], md: Readonly<Row>): Calendar | undefined {
  const item = input.find(row => record(row) && row.role === "user" && Array.isArray(row.content)
    && typeof row.content.at(-1)?.text === "string" && row.content.at(-1).text.startsWith("<environment_context>\n  <cwd>"));
  const tagged = record(item) && item.internal_chat_message_metadata_passthrough !== undefined;
  if (!environmentItem(item, undefined, tagged) || !environmentContent(item.content)) return;
  const part = item.content.at(-1);
  if (!record(part) || typeof part.text !== "string" || Object.keys(part).length !== 2) return;
  const match = /\n  <(current_date(?:_utc)?)>(\d{4}-\d\d-\d\d)<\/\1>\n(?:  <timezone>([A-Za-z0-9_+./-]{1,80})<\/timezone>\n)?(?:  <network[^\n]*>\n)?(?:  <filesystem>[^\n]*<\/filesystem>\n)?<\/environment_context>$/.exec(part.text);
  if (!match || typeof md.turn_started_at_unix_ms !== "number") return;
  const zone = match[1] === "current_date_utc" ? "UTC" : match[3];
  if (!zone) return;
  let clock: Intl.DateTimeFormat;
  try { clock = new Intl.DateTimeFormat("sv-SE", { timeZone: zone }); } catch { return; }
  const date = match[2]!;
  if (clock.format(md.turn_started_at_unix_ms) !== date) return;
  const next = new Date(Date.parse(date + "T00:00:00Z") + 86_400_000).toISOString().slice(0, 10);
  const suffix = match[0].replace(date, next);
  const delta = userDigest([{ type: "input_text", text: "<environment_context>" + suffix }]);
  const rebuilt = userDigest([...item.content.slice(0, -1), { ...part, text: part.text.slice(0, match.index) + suffix }]);
  return { zone: clock.resolvedOptions().timeZone, next, full: userDigest(item.content), delta, rebuilt, tagged };
}

function userDigest(content: unknown): string {
  return historyHash([content]);
}

function crossedMidnight(calendar: Calendar, deltaId?: string): boolean {
  const clock = new Intl.DateTimeFormat("sv-SE", { timeZone: calendar.zone });
  if (clock.format(Date.now()) !== calendar.next) return false;
  if (calendar.tagged || !deltaId) return true;
  return deltaId[18] === "7" && clock.format(parseInt(deltaId.slice(4, 17).replace("-", ""), 16)) === calendar.next;
}

function environmentContent(value: unknown) {
  if (!Array.isArray(value) || (value.length !== 1 && value.length !== 2)) return false;
  const last = value.at(-1);
  if (!record(last) || last.type !== "input_text" || typeof last.text !== "string"
    || !last.text.startsWith("<environment_context>\n") || !last.text.endsWith("</environment_context>")) return false;
  const first = value[0];
  return value.length === 1 || (record(first) && first.type === "input_text" && typeof first.text === "string"
    && /^# AGENTS\.md instructions(?: for [^\r\n]+)?\n\n<INSTRUCTIONS>\n/.test(first.text)
    && first.text.endsWith("\n</INSTRUCTIONS>"));
}

export function isInitialProjectContext(item: unknown, turnId: unknown): boolean {
  const tagged = record(item) && item.internal_chat_message_metadata_passthrough !== undefined;
  if (!environmentItem(item, turnId, tagged) || !environmentContent(item.content)) return false;
  const last = item.content.at(-1);
  if (!record(last) || typeof last.text !== "string" || !last.text.startsWith("<environment_context>\n  <cwd>")) return false;
  const meta = item.internal_chat_message_metadata_passthrough;
  return !tagged || item.content.length === 1 || (record(meta) && Array.isArray(meta.content_item_kinds)
    && meta.content_item_kinds[0] === "agents_md.instructions");
}

function compactUserProofs(input: unknown[], window: WindowProof): void {
  const users = userHistory(input.slice(0, -1));
  const index = users.findIndex(environmentContent);
  const hashes = users.map(userDigest);
  function positions(ids: string[], unique: boolean) {
    const proofs = [historyHash(ids)];
    if (unique && index >= 0 && index < ids.length - 2) {
      const moved = ids.slice();
      moved.splice(index, 1);
      moved.splice(moved.length - 1, 0, ids[index]!);
      proofs.push(historyHash(moved));
    }
    return proofs;
  }
  window.users = positions(hashes, index === users.findLastIndex(environmentContent));
  delete window.rebuiltUsers;
  const calendar = window.calendar;
  if (!calendar || hashes[index] !== calendar.full) return;
  const delta = hashes.indexOf(calendar.delta);
  if (calendar.applied) {
    if (delta <= index || delta !== hashes.lastIndexOf(calendar.delta)) return;
    hashes.splice(delta, 1);
    users.splice(delta, 1);
  }
  if (index !== users.findLastIndex(environmentContent)) return;
  hashes[index] = calendar.rebuilt;
  window.rebuiltUsers = positions(hashes, true);
}

export function remoteSummary(body: Row, meta: Row, declarations: string | undefined): boolean {
  if (meta.implementation !== "responses_compaction_v2" || meta.strategy !== "memento"
    || !Array.isArray(body.input) || !Array.isArray(body.tools) || !body.tools.length
    || body.tool_choice !== "auto" || body.parallel_tool_calls !== true
    || historyHash([body.tools, body.tool_choice, body.parallel_tool_calls]) !== declarations) return false;
  const last = body.input.at(-1);
  return record(last) && last.type === "compaction_trigger" && Object.keys(last).length === 1
    && body.input.findIndex(item => record(item) && item.type === "compaction_trigger") === body.input.length - 1;
}

export function sameWindowAuthority(body: Row, compact: boolean, window: WindowProof, md: Readonly<Row>): boolean {
  const authority = historyHash(body.instructions ?? "");
  if (window.authority && window.authority !== authority) return false;
  if (compact) {
    if (!window.authority || !window.declarations || !Array.isArray(body.input)) return false;
    window.remote = body.input.at(-1)?.type === "compaction_trigger";
    if (!window.remote && !isLocalCompactionCheckpoint(body.input)) return false;
    window.steeredBeforeSummary = carriesUserSteer(body.input.slice(0, -1), window, md);
    compactUserProofs(body.input, window);
    return true;
  }
  const declarations = historyHash([body.tools ?? [], body.tool_choice ?? "auto", body.parallel_tool_calls]);
  if (window.declarations && window.declarations !== declarations) return false;
  if ((window.count === undefined || window.preparing) && Array.isArray(body.input)) window.calendar = calendarFor(body.input, md);
  window.authority = authority;
  window.declarations = declarations;
  return true;
}

const otherTaskTools = new Set([
  "spawn_agent", "spawn_agents_on_csv", "send_input", "resume_agent", "followup_task", "interrupt_agent", "close_agent",
  "start_delegated_task", "continue_delegated_task", "deliver_delegated_message",
  "send_message", "create_thread", "send_message_to_thread", "create_goal",
]);
export function permitsPersistentTool(tool: OcxTool): boolean {
  if (tool.webSearch || tool.imageGeneration || tool.videoGeneration || tool.advisor) return false;
  return tool.namespace?.startsWith("mcp__") || !otherTaskTools.has(tool.name);
}

function clientDeclaration(item: unknown): boolean {
  if (!record(item)) return false;
  if (item.type === "function" || item.type === "custom") return typeof item.name === "string" && item.function === undefined;
  if (item.type === "tool_search") return item.execution === "client";
  return item.type === "namespace" && typeof item.name === "string" && !!item.name.trim() && Array.isArray(item.tools)
    && item.tools.every(t => record(t) && (t.type === "function" || t.type === "custom") && clientDeclaration(t));
}

/** A required hosted tool must not silently acquire a different executor. */
export function restrictPersistentTools(body: Row, input: unknown[]): boolean {
  if (body.tool_choice !== undefined && body.tool_choice !== "auto" && body.tool_choice !== "none") return false;
  for (const item of input) {
    if (!record(item)) continue;
    if (item.type === "tool_search_call" && item.execution !== "client") return false;
    if (item.type === "tool_search_output" || item.type === "additional_tools") {
      if (item.type === "tool_search_output" && (item.execution !== "client"
        || (item.status !== "completed" && item.status !== "success"))) return false;
      if (!Array.isArray(item.tools) || !item.tools.every(clientDeclaration)) return false;
    }
  }
  if (body.tools === undefined) return true;
  if (!Array.isArray(body.tools)) return false;
  const client = body.tools.filter(item => !record(item) || !["image_generation", "image_gen", "web_search", "web_search_preview"].includes(String(item.type)));
  if (!client.every(clientDeclaration)) return false;
  body.tools = client;
  return true;
}

export function carriesUserSteer(input: unknown[], window: WindowProof, md: Readonly<Row>, restored = false): boolean {
  const from = restored ? checkpointIndex(input) + 1 : window.count;
  if (from === undefined) return false;
  const tail = input.slice(from);
  const users = tail.filter(item => record(item) && item.role === "user");
  if (!users.length) return false;
  const day = window.calendar;
  if (users.length !== 1 || tail.at(-1) !== users[0] || !day || day.applied || !environmentItem(users[0], md.turn_id, day.tagged)
    || userDigest(users[0].content) !== day.delta || !crossedMidnight(day, users[0].id)
    || !input.slice(0, from).some(item => record(item) && item.role === "user" && userDigest(item.content) === day.full)
    || (!restored && (historyHash(input.slice(0, from)) !== window.prefix
      || !tail.some(item => record(item) && typeof item.type === "string" && CLIENT_BATCH_OUTPUT_TYPE_SET.has(item.type))))) return true;
  window.calendar = { ...day, applied: true };
  return false;
}

export function newUserInput(item: unknown): item is Row {
  if (!record(item) || item.role !== "user") return false;
  if (!environmentContent(item.content)) return true;
  const meta = item.internal_chat_message_metadata_passthrough;
  return record(meta) && Array.isArray(meta.content_item_kinds) && meta.content_item_kinds.includes("user.text");
}

/** Codex records its own warnings as user items, so each one must be labelled as typed by the user. */
export function steerTexts(input: unknown[], from: number | undefined, turnId: unknown): string[] | undefined {
  if (from === undefined) return;
  const texts: string[] = [];
  for (const item of input.slice(from)) {
    if (!record(item)) return;
    if (item.role !== "user") continue;
    const part = Array.isArray(item.content) && item.content.length === 1 ? item.content[0] : undefined;
    if (!record(part) || part.type !== "input_text" || typeof part.text !== "string" || !part.text.trim()
      || environmentContent(item.content) || summaryText(item) !== undefined) return;
    const meta = item.internal_chat_message_metadata_passthrough;
    if (/^\s*(?:<[a-z][\w-]*[\s>]|# AGENTS\.md instructions)/i.test(part.text)
      || !record(meta) || meta.turn_id !== turnId || !Array.isArray(meta.content_item_kinds)
      || meta.content_item_kinds.length !== 1 || meta.content_item_kinds[0] !== "user.text") return;
    texts.push(part.text.trim());
  }
  return texts.length ? texts : undefined;
}

export function isUserAppend(input: unknown[], previous: WindowProof, completed = false): boolean {
  if (!previous.count || previous.count >= input.length
    || historyHash(input.slice(0, previous.count)) !== previous.prefix) return false;
  const tail = input.slice(previous.count);
  if (completed && !tail.some(newUserInput)) return false;
  return tail.some(item => record(item) && item.role === "user" && Array.isArray(item.content)
    && item.content.some(part => record(part) && part.type === "input_text" && typeof part.text === "string" && !!part.text.trim()))
    && tail.every(item => record(item) && (item.role === "user" || item.role === "developer")
      && (!item.type || item.type === "message"));
}

export function isSummaryRequest(body: Row, md: Readonly<Row>, previous: WindowProof): boolean {
  const compact = md.compaction;
  return md.request_kind === "compaction" && record(compact) && compact.trigger === "auto"
    && compact.phase === "mid_turn" && compact.reason === "context_limit"
    && md.window_number === previous.window && md.reasoning_effort === undefined && md.model === undefined
    && (remoteSummary(body, compact, previous.declarations)
      || compact.implementation === "responses" && Array.isArray(body.tools) && !body.tools.length && isLocalCompactionCheckpoint(body.input));
}

export function deliveredRemoteSummary(previous: WindowProof, items: unknown): boolean {
  const item = Array.isArray(items) && items.length === 1 ? items[0] : undefined;
  if (!previous.remote || !record(item) || item.type !== "compaction"
    || typeof item.id !== "string" || !item.id || typeof item.encrypted_content !== "string"
    || !item.encrypted_content.startsWith(OCX_COMPACTION_PREFIX)) return false;
  previous.summary = historyHash(item);
  return true;
}

function checkpointIndex(input: unknown[]): number {
  return input.findIndex(item => record(item) && (item.type === "compaction" || summaryText(item) !== undefined));
}

export function acceptsSummary(input: unknown[], md: Readonly<Row>, previous: WindowProof): boolean {
  if (!previous.summary || previous.window === undefined || md.window_number !== previous.window + 1) return false;
  const checkpoint = checkpointIndex(input);
  const item = input[checkpoint];
  if (!record(item)) return false;
  const value = previous.remote ? item.type === "compaction" ? item : undefined : summaryText(item);
  if (value === undefined || historyHash(value) !== previous.summary) return false;
  const users = historyHash(userHistory(input.slice(0, checkpoint)).map(userDigest));
  if (!previous.users?.includes(users)) {
    const day = previous.calendar;
    if (!day || !previous.rebuiltUsers?.includes(users) || !crossedMidnight(day)
      || !input.slice(0, checkpoint).some(entry => environmentItem(entry, md.turn_id, day.tagged)
        && userDigest(entry.content) === day.rebuilt)) return false;
  }
  if (!input.every((row, index) => (index === checkpoint && previous.remote)
    || record(row) && (row.role === "developer" || row.role === "user")
      && (row.type === undefined || row.type === "message"))) return false;
  return input.slice(checkpoint + 1).every(item => {
    const { role, content } = item as Row;
    if (role === "developer") return true;
    return Array.isArray(content) && content.length > 0 && content.every(part => record(part) && (
      part.type === "input_text" && typeof part.text === "string" && !!part.text.trim() && !part.text.startsWith(SUMMARY_PREFIX)
      || part.type === "input_image" && typeof part.image_url === "string" && !!part.image_url.trim()
    ));
  });
}

export const afterCheckpoint = (input: unknown[]) => checkpointIndex(input) + 1;

export function carriesSummarySteer(input: unknown[], requireTask = false): boolean {
  const checkpoint = checkpointIndex(input);
  return checkpoint >= 0 && input.slice(checkpoint + 1).some(item => requireTask ? newUserInput(item)
    : record(item) && item.role === "user");
}

/** Anthropic signs the tool definitions, which Codex omits for a local compaction. */
const catalogs = new Map<WindowProof, { json: string; size: number; expires: number }>();
let bytes = 0;
const capacity = 8 * 1024 * 1024;
export function forgetTools(window: WindowProof): void {
  const prior = catalogs.get(window);
  if (prior) {
    bytes -= prior.size;
    catalogs.delete(window);
  }
}

export function rememberTools(window: WindowProof, tools: unknown, deadline: number): void {
  forgetTools(window);
  if (!Array.isArray(tools) || !tools.length) return;
  const json = JSON.stringify(tools);
  const size = Buffer.byteLength(json);
  if (size > 512 * 1024) return;
  if (size + bytes > capacity) {
    const now = Date.now();
    for (const [key, value] of catalogs) if (value.expires <= now) forgetTools(key);
  }
  if (size + bytes <= capacity) {
    catalogs.set(window, { json, size, expires: deadline });
    bytes += size;
  }
}

export function restoreTools(window: WindowProof): unknown[] | undefined {
  const prior = catalogs.get(window);
  return prior && prior.expires > Date.now() ? JSON.parse(prior.json) : undefined;
}

export function deliveredToolKinds(output: unknown[]): Map<string, string> {
  const kinds = new Map<string, string>();
  for (const item of output) {
    if (record(item) && typeof item.type === "string" && CLIENT_EXECUTED_CALL_TYPE_SET.has(item.type)
      && typeof item.call_id === "string") kinds.set(historyHash(item.call_id), item.type);
  }
  return kinds;
}

export function matchesDeliveredTools(input: unknown[], from: number, kinds?: ReadonlyMap<string, string>): boolean {
  for (let i = from; i < input.length; i++) {
    const item = input[i];
    if (!record(item) || typeof item.type !== "string") continue;
    const result = CLIENT_BATCH_OUTPUT_TYPE_SET.has(item.type);
    if (!result && !CLIENT_EXECUTED_CALL_TYPE_SET.has(item.type)) continue;
    const kind = typeof item.call_id === "string" && kinds?.get(historyHash(item.call_id));
    if (!kind) return false;
    const expectedOutput = kind === TOOL_SEARCH_CALL ? TOOL_SEARCH_OUTPUT : clientToolOutputType(kind);
    if (item.type !== (result ? expectedOutput : kind)) return false;
  }
  return true;
}

/** Codex returns a string for a declined approval, even on a successful RPC. */
export function hasDeclinedTool(input: unknown[], from: number): boolean {
  return input.slice(from).some(item => {
    if (!record(item)) return false;
    if (typeof item.type !== "string") return false;
    if (item.type === "mcp_approval_response" && item.approve === false) return true;
    const output = CLIENT_BATCH_OUTPUT_TYPE_SET.has(item.type);
    if (!output && !CLIENT_EXECUTED_CALL_TYPE_SET.has(item.type)) return false;
    if (item.success === false || item.is_error === true || (item.status !== undefined
      && item.status !== "completed" && item.status !== "success")) return true;
    if (!output) return false;
    const parts = Array.isArray(item.output) ? item.output : [item.output];
    const texts = parts.map(part => record(part) && (part.type === "input_text" || part.type === "text" || part.type === "output_text")
      ? part.text : part).filter((text): text is string => typeof text === "string");
    if (texts.length > 1) texts.push(texts.join(""));
    return texts.some(text => {
      const output = text.trim();
      return /^Wall time: \d+(?:\.\d+)? seconds\r?\naborted by user$/i.test(output)
        || /^patch rejected: [^\r\n]*rejected by user approval settings$/i.test(output)
        || /^command denied by sandbox$/i.test(output)
        || /^[\w.-]+ failed: (?:CreateProcess \{ message: ")?Rejected\(/i.test(output)
        || /^(?:(?:tool (?:call|execution)|exec command|command|patch) )?(?:rejected|denied|cancell?ed|aborted) by user\b/i.test(output)
        || /^user (?:rejected|denied|cancell?ed|aborted) (?:the )?(?:MCP tool call|tool|command)\b/i.test(output);
    });
  });
}
