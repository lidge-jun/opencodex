/** Codex may compact before it sends the next user input, without profile or deadline. */
import { persistentProtocol } from "../../adapters/persistent-protocol";
import { codexVersionSupportsPersistent } from "../../codex/runtime";
import { COMPACT_PROMPT } from "../../responses/compaction";
import type { OcxProviderContinuationOwner, OcxParsedRequest } from "../../types";
import { historyHash, persistentOwner } from "./provider-persistent-history";
import { acceptsSummary, carriesSummarySteer, remoteSummary, restrictPersistentTools, type WindowProof } from "./provider-persistent-context";

type Row = Record<string, unknown>;
const record = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
const maxBytes = 4 * 1024 * 1024;
const maxRows = 512;
let bytes = 0;

export interface SummarySource {
  caller: string;
  turn: string;
  turnId: string;
  provider: string;
  model: string;
  window: number;
  authority: string;
  declarations: string;
  count: number;
  prefix: string;
  tools?: string;
  size: number;
  proxyHistory: boolean;
}

interface Frame extends SummarySource {
  expires: number;
  owner: string;
  output: string;
  length: number;
  calls: string[];
  manual?: WindowProof;
}

export interface SummaryReplay {
  frame: Frame;
  phase: "pre_turn" | "standalone_turn" | "mid_turn";
  proof: WindowProof;
  tools?: unknown[];
  fixed: boolean;
}

// Never retain prompts, output, arguments, signing material or credentials.
const recent = new Map<string, Frame>();
function forget(frame: Frame) {
  if (recent.get(frame.caller) !== frame) return;
  bytes -= frame.size;
  recent.delete(frame.caller);
}

export function hasSummarySource(caller: string, allowFixedHistory: boolean): boolean {
  const frame = recent.get(caller);
  return !!frame && (allowFixedHistory || frame.proxyHistory) && frame.expires > Date.now();
}

export function expireSummarySources(now: number) {
  for (const frame of recent.values()) if (frame.expires <= now) forget(frame);
  return recent.size > 0;
}

export function summarySource(body: Row, md: Row, caller: string, turn: string,
  provider: string, model: string, proxyHistory: boolean): SummarySource | undefined {
  if (!Array.isArray(body.input) || !body.input.length || !Array.isArray(body.tools) || !body.tools.length
    || typeof md.window_number !== "number" || !Number.isSafeInteger(md.window_number) || md.window_number < 0
    || body.stream !== true || body.store === true || body.background || body.previous_response_id || body.service_tier) return;
  const client = { ...body };
  if (!restrictPersistentTools(client, body.input) || !Array.isArray(client.tools) || !client.tools.length) return;
  const tools = JSON.stringify(client.tools);
  const size = Buffer.byteLength(tools);
  const cached = size <= 512 * 1024 ? tools : undefined;
  return { caller, turn, turnId: historyHash(md.turn_id), provider, model, window: md.window_number, proxyHistory,
    tools: cached, size: cached ? size : 0,
    authority: historyHash(body.instructions ?? ""),
    declarations: historyHash([body.tools, body.tool_choice ?? "auto", body.parallel_tool_calls]),
    count: body.input.length, prefix: historyHash(body.input) };
}

export function outputHash(items: unknown[]): string {
  return historyHash(items.map(item => {
    if (!record(item) || item.type !== "reasoning") return item;
    const { encrypted_content: opaque, ...rest } = item;
    return { ...rest, content: item.content ?? null, ...opaque == null ? {} : { encrypted_content: opaque } };
  }));
}

export function replayItem(item: unknown, turnId: string): unknown {
  if (!record(item)) return item;
  const { internal_chat_message_metadata_passthrough: metadata, ...rest } = item;
  if (!record(metadata) || typeof metadata.turn_id !== "string" || historyHash(metadata.turn_id) !== turnId) return item;
  for (const key of Object.keys(metadata)) {
    if (key === "turn_id") continue;
    if (key === "content_item_kinds" && item.type === "message" && Array.isArray(metadata[key])
      && metadata[key].length === 1 && metadata[key][0] === "unknown") continue;
    if (key === "create_time" && item.type === "function_call_output" && typeof metadata[key] === "number") continue;
    return item;
  }
  return rest;
}

export function rememberSummarySource(source: SummarySource, parsed: OcxParsedRequest, response: Row): boolean {
  const owner = persistentOwner(parsed);
  if (!owner || owner.modelId !== source.model || owner.providerName !== source.provider
    || !persistentProtocol(owner.adapterName)
    || response.status !== "completed" || !Array.isArray(response.output) || !response.output.length
    || !response.output.every(item => record(item) && (item.type === "reasoning"
      || item.type === "message" && item.role === "assistant"
      || (item.type === "function_call" || item.type === "custom_tool_call") && typeof item.call_id === "string"))) return false;
  const calls = response.output.flatMap(item => item.type === "function_call" || item.type === "custom_tool_call"
    ? [historyHash([item.type + "_output", item.call_id])] : []);
  const frame: Frame = { ...source, calls, output: outputHash(response.output), length: response.output.length,
    owner: historyHash(owner), expires: Date.now() + 60 * 60 * 1000 };
  store(frame);
  return true;
}

function store(frame: Frame) {
  const previous = recent.get(frame.caller);
  if (previous) forget(previous);
  while (recent.size >= maxRows || bytes + frame.size > maxBytes) forget(recent.values().next().value!);
  recent.set(frame.caller, frame);
  bytes += frame.size;
}

export function rememberStandaloneSummary(replay: SummaryReplay) {
  const { frame, proof } = replay;
  if (!proof.summary || !proof.users || recent.has(frame.caller) || frame.expires <= Date.now()) return;
  store({ ...frame, window: frame.window + 1, manual: { ...proof }, calls: [] });
}

function exactPrompt(item: unknown): boolean {
  if (!record(item) || item.type !== "message" || item.role !== "user" || !Array.isArray(item.content)
    || item.content.length !== 1 || Object.keys(item).length !== 3) return false;
  const part = item.content[0];
  return record(part) && part.type === "input_text" && Object.keys(part).length === 2
    && (part.text === COMPACT_PROMPT || part.text === COMPACT_PROMPT + "\n");
}

function supportedClient(headers: Headers): boolean {
  const version = /^[^\s/][^/]{0,63}\/(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?)/.exec(headers.get("user-agent") ?? "")?.[1];
  return codexVersionSupportsPersistent(version ?? null);
}

const manualSummary = (meta: Row) => meta.trigger === "manual" && meta.reason === "user_requested";
const automaticSummary = (meta: Row) => meta.trigger === "auto" && meta.reason === "context_limit";

function summaryPhase(meta: Row, frame: Frame, turn: string, fixed: boolean): SummaryReplay["phase"] | undefined {
  const { phase } = meta;
  if (phase === "mid_turn") return automaticSummary(meta) && fixed && frame.turn === turn && frame.calls.length ? phase : undefined;
  if (frame.turn === turn || frame.calls.length) return;
  if (phase === "standalone_turn") return manualSummary(meta) ? phase : undefined;
  return phase === "pre_turn" && automaticSummary(meta) ? phase : undefined;
}

function matchesTranscript(input: unknown[], frame: Frame, md: Row, phase: string, remote: boolean, end: number): boolean {
  const item = (row: unknown) => remote ? replayItem(row, frame.turnId) : row;
  if (frame.manual) {
    const retained = input.slice(0, -1);
    if (phase !== "pre_turn" || !acceptsSummary(retained, md, frame.manual) || carriesSummarySteer(retained)) return false;
  } else if (input.length !== end + frame.calls.length + 1 || historyHash(input.slice(0, frame.count)) !== frame.prefix
    || outputHash(input.slice(frame.count, end).map(item)) !== frame.output) return false;
  const results = new Set(frame.calls);
  return input.slice(end, -1).map(item).every(row => record(row) && results.delete(historyHash([row.type, row.call_id]))
    && typeof row.output === "string" && Object.keys(row).every(k => ["id", "type", "call_id", "output"].includes(k)));
}

export function matchSummary(body: Row, md: Row, caller: string, turn: string, fixed: boolean,
  headers: Headers): SummaryReplay | undefined {
  const frame = recent.get(caller);
  const meta = md.compaction;
  const input = body.input;
  if (!frame || frame.expires <= Date.now() || fixed && !frame.proxyHistory || !record(meta)
    || md.request_kind !== "compaction" || meta.strategy !== "memento"
    || md.reasoning_effort !== undefined || md.model !== undefined || md.window_number !== frame.window
    || !Array.isArray(input) || historyHash(body.instructions ?? "") !== frame.authority) return;
  const remote = remoteSummary(body, meta, frame.declarations);
  if (!remote && (!frame.tools || meta.implementation !== "responses" || !Array.isArray(body.tools) || body.tools.length
    || body.tool_choice !== "auto" || body.parallel_tool_calls !== false || !exactPrompt(input.at(-1)))) return;
  const phase = supportedClient(headers) ? summaryPhase(meta, frame, turn, fixed) : undefined;
  const end = frame.manual ? input.length - 1 : frame.count + frame.length;
  if (!phase || !matchesTranscript(input, frame, md, phase, remote, end)) return;
  return { frame, phase, fixed, tools: !remote && frame.tools ? JSON.parse(frame.tools) : undefined, proof: {
    window: frame.window, authority: frame.authority, declarations: frame.declarations, count: end,
  } };
}

export function consumeSummary(replay: SummaryReplay, owner: OcxProviderContinuationOwner): boolean {
  const { frame } = replay;
  if (recent.get(frame.caller) !== frame || frame.expires <= Date.now() || frame.owner !== historyHash(owner)) return false;
  forget(frame);
  return true;
}
