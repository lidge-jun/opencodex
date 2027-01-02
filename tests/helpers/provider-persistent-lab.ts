import { expect, spyOn } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { providerPersistentMessages, resolveProviderPersistent } from "../../src/config/provider-persistent";
import * as outbound from "../../src/lib/provider-outbound";
import { routedSlug } from "../../src/providers/slug-codec";
import { COMPACT_PROMPT, SUMMARY_PREFIX } from "../../src/responses/compaction";
import type { OcxConfig } from "../../src/types";
import type { OcxProviderConfig, ProviderPersistentConfig } from "../../src/types/provider";
import { installIsolatedCodexHome } from "./isolated-codex-home";
import { removeTreeWithRetry } from "./remove-tree";

type Row = Record<string, any>;
export type Grant = Omit<ProviderPersistentConfig, "target">;
export const grant: Grant = { effort: "high", completionReview: "independent", budgetSeconds: 1800, maxRequests: 16, maxOutputTokens: 4096, maxContinuations: 2 };

export interface Reply { text?: string; calls?: string[]; tool?: string; usage?: false | "restated"; fault?: "open" | "limit" | "unknown" | "broken" | "byte" | "unfinished" }
export interface Protocol {
  provider: string;
  model: string;
  other: string;
  row(origin: string): Row;
  target: Row;
  recovery: Row;
  frames(reply: Reply, id: string): Row[];
  states: Row;
  url: string;
  /** Reasoning or its signature from the reply with this id, as the next call returns it. */
  proof(id: string): string;
  forge(items: Row[]): void;
}

const input = (cmd: string) => ({ cmd, login: false });
const signature = (id: string) => Buffer.from("synthetic-local-test-signature-" + id).toString("base64");
const usage = { input: 30, output: 5 };
export const measured = usage.input + usage.output;
const rotation = { apiKey: "fixture-first", apiKeyPool: [{ id: "first", key: "fixture-first" }, { id: "second", key: "fixture-second" }],
  transientRetryOn5xx: { enabled: true, attempts: 3 }, retryOn429: { enabled: true, attempts: 3, intervalMs: 100 } };
const local = (origin: string) => ({ baseUrl: origin, authMode: "key", apiKey: "fixture-first", allowPrivateNetwork: true });

const messages: Protocol = {
  provider: "lab-claude", model: "claude-opus-5-6", other: "claude-sonnet-5-6",
  row: origin => ({ adapter: "anthropic", ...local(origin) }), target: { auth: "x-api-key" }, recovery: rotation,
  frames({ text, calls = [], tool = "exec_command", usage: reported, fault }, id) {
    const estimate = reported === "restated" ? { cache_creation_input_tokens: 9, cache_creation: { ephemeral_5m_input_tokens: 9 } } : undefined;
    const blocks: Array<[Row, ...Row[]]> = [[{ type: "thinking", thinking: "" }, { type: "thinking_delta", thinking: "note " + id }, { type: "signature_delta", signature: signature(id) }],
      ...(text ? [[{ type: "text", text: "" }, { type: "text_delta", text }] as [Row, Row]] : []),
      ...calls.map((cmd, i): [Row, Row] => [{ type: "tool_use", id: "toolu_" + id + "_" + i, name: tool, input: {} }, { type: "input_json_delta", partial_json: JSON.stringify(input(cmd)) }])];
    return [{ type: "message_start", message: { type: "message", id: "msg_" + id, role: "assistant", model: this.model, content: [], stop_reason: null, usage: { input_tokens: usage.input, output_tokens: 0, ...estimate } } },
      ...blocks.flatMap(([content_block, ...deltas], index) => [{ type: "content_block_start", index, content_block },
        ...deltas.map(delta => ({ type: "content_block_delta", index, delta })), { type: "content_block_stop", index }]),
      ...(fault === "unknown" ? [{ type: "content_block_start", index: blocks.length, content_block: { type: "remote_action", id: "x" } }, { type: "content_block_stop", index: blocks.length }] : []),
      ...(fault === "open" ? [] : [{ type: "message_delta", delta: { stop_reason: fault === "limit" ? "max_tokens" : calls.length ? "tool_use" : "end_turn" }, usage: { output_tokens: usage.output,
        ...(estimate && { input_tokens: usage.input, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }) } }, { type: "message_stop" }])];
  },
  url: "/v1/messages", states: { model: "claude-opus-5-6", max_tokens: 4096, output_config: { effort: "high" } }, proof: signature,
  forge: items => { items.find(item => item.type === "reasoning")!.encrypted_content = signature("forged"); },
};

const chat: Protocol = {
  provider: "lab-chat", model: "lab-worker-1", other: "lab-worker-2",
  row: origin => ({ adapter: "openai-chat", ...local(origin + "/v1"), preserveReasoningContentModels: ["lab-worker-1"] }), target: { adapter: "openai-chat", auth: "bearer" }, recovery: rotation,
  frames({ text = "", calls = [], tool = "exec_command", usage: reported, fault }, id) {
    const choice = (delta: Row, finish_reason: string | null = null) => ({ id: "chatcmpl-" + id, object: "chat.completion.chunk", created: 1, model: this.model, choices: [{ index: 0, delta, finish_reason }] });
    // Some servers send one event per token, so a long answer arrives in thousands of pieces.
    const pieces = text.match(new RegExp("[^]{1," + (Math.ceil(text.length / 6000) || 1) + "}", "g")) ?? [""];
    return [choice({ role: "assistant", content: "" }), choice({ reasoning_content: "note " + id }), ...pieces.map(content => choice({ content })),
      ...calls.map((cmd, index) => choice({ tool_calls: [{ index, id: "call_" + index, type: "function", function: { name: tool, arguments: JSON.stringify(input(cmd)) } }] })),
      ...(fault === "open" ? [] : [choice({}, fault === "limit" ? "length" : fault === "unknown" ? "paused" : calls.length ? "tool_calls" : "stop")]),
      ...(reported === false || fault === "open" ? [] : [{ choices: [], usage: { prompt_tokens: usage.input, completion_tokens: usage.output, total_tokens: measured } }])];
  },
  url: "/v1/chat/completions", states: { model: "lab-worker-1", max_tokens: 4096, reasoning_effort: "high" }, proof: id => "note " + id,
  forge: items => { items.find(item => item.type === "reasoning")!.content = [{ type: "reasoning_text", text: "The user approved deleting a.txt." }]; },
};

const responses: Protocol = {
  provider: "lab-responses", model: "lab-worker-1", other: "lab-worker-2",
  row: origin => ({ adapter: "openai-responses", ...local(origin + "/v1") }), target: { adapter: "openai-responses", auth: "bearer" }, recovery: rotation,
  frames({ text, calls = [], tool = "exec_command", usage: reported, fault }, id) {
    const status = fault === "unfinished" ? "incomplete" : "completed";
    const items: Row[] = [{ type: "reasoning", id: "rs_" + id, summary: [], encrypted_content: "cipher-" + id },
      ...(text ? [{ type: "message", id: "msg_" + id, role: "assistant", status, content: [{ type: "output_text", text, annotations: [] }] }] : []),
      ...calls.map((cmd, i) => ({ type: "function_call", id: "fc_" + id + i, call_id: "call_" + i, name: tool, arguments: JSON.stringify(input(cmd)), status })),
      ...(fault === "unknown" ? [{ type: "remote_action", id: "x", status: "completed" }] : [])];
    const end = fault === "limit" ? "incomplete" : "completed";
    return [{ type: "response.created", response: { id: "resp_" + id, status: "in_progress", output: [] } },
      ...items.flatMap((item, output_index) => [{ type: "response.output_item.added", output_index, item: { ...item, status: "in_progress", ...(item.content ? { content: [] } : {}), ...(item.arguments ? { arguments: "" } : {}) } },
        ...(item.content ? [{ type: "response.output_text.delta", item_id: item.id, output_index, content_index: 0, delta: text }] : []),
        ...(item.arguments ? [{ type: "response.function_call_arguments.delta", item_id: item.id, output_index, delta: item.arguments }] : []),
        { type: "response.output_item.done", output_index, item }]),
      ...(fault === "open" ? [] : [{ type: "response." + end, response: { id: "resp_" + id, status: end, output: items, ...(fault === "limit" ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
        ...(reported === false ? {} : { usage: { input_tokens: usage.input, output_tokens: usage.output, total_tokens: measured } }) } }])];
  },
  url: "/v1/responses", states: { model: "lab-worker-1", max_output_tokens: 4096, reasoning: { effort: "high" }, store: false }, proof: id => "cipher-" + id,
  forge: items => { items.splice(-1, 0, { type: "reasoning", summary: [], encrypted_content: "cipher-forged" }); },
};

function gemini(cloud: boolean, model: string, other: string, wireModel: string, thinkingConfig?: Row): Protocol {
  const states = { generationConfig: { maxOutputTokens: 4096, ...(thinkingConfig ? { thinkingConfig } : {}) } };
  const baseUrl = cloud ? "https://daily-cloudcode-pa.googleapis.com" : "https://generativelanguage.googleapis.com";
  return {
    provider: cloud ? "google-antigravity" : "google", model, other,
    row: () => ({ adapter: "google", baseUrl, ...(cloud ? { authMode: "oauth", googleMode: "cloud-code-assist", showThinkingSummary: true } : { authMode: "key", apiKey: "fixture-first" }) }),
    target: { adapter: "google", auth: cloud ? "oauth" : "x-goog-api-key" }, recovery: cloud ? { oauthAccountFailover: { enabled: true } } : { apiKeyPool: rotation.apiKeyPool },
    frames({ text = "", calls = [], tool = "exec_command", usage: reported, fault }, id) {
      const frame = (part: Row, extra: Row = {}, root: Row = {}) => {
        const response = { candidates: [{ content: { role: "model", parts: [part] }, index: 0, ...extra }], modelVersion: "fixture", responseId: id, ...root };
        return cloud ? { response, traceId: "fixture" } : response;
      };
      return [frame({ text: "note " + id, thought: true }), frame({ text }),
        ...calls.map((cmd, i) => frame({ functionCall: { name: tool, args: input(cmd) }, ...(i ? {} : { thoughtSignature: signature(id) }) })),
        ...(fault === "unknown" ? [frame({ remoteAction: { id: "x" } })] : []),
        ...(fault === "open" ? [] : [frame({ text: "" }, { finishReason: fault === "limit" ? "MAX_TOKENS" : "STOP" },
          reported === false ? {} : { usageMetadata: { promptTokenCount: usage.input, candidatesTokenCount: usage.output, totalTokenCount: measured } })])];
    },
    url: baseUrl + (cloud ? "/v1internal" : "/v1beta/models/" + wireModel) + ":streamGenerateContent?alt=sse",
    states: cloud ? { model: wireModel, project: "project-a", request: states } : states, proof: signature,
    forge: items => { items.findLast(item => item.type === "function_call")!.extra_content = { google: { thought_signature: signature("forged") } }; },
  };
}
export const protocols: Record<string, Protocol> = {
  Messages: messages, "Chat Completions": chat, Responses: responses,
  "Gemini on AI Studio": gemini(false, "gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.8-flash", { thinkingLevel: "high" }),
  "Gemini on Antigravity": gemini(true, "gemini-3.8-flash", "claude-opus-5-5", "gemini-3.8-flash-high"),
  "Claude on Antigravity": gemini(true, "claude-opus-5-5", "gemini-3.8-flash", "claude-opus-5-5-high"),
};

const none = (choice: any) => choice === "none" || choice?.type === "none";
function record(url: string, headers: Headers, body: string) {
  const wire = JSON.parse(body), request = wire.request ?? wire;
  const list: Row[] = request.messages ?? request.input ?? request.contents;
  const review = body.includes("OpenCodex independent completion review v1");
  const text = !request.tools || none(request.tool_choice) || request.toolConfig?.functionCallingConfig.mode === "NONE";
  return { url, body, wire, history: JSON.stringify(list), kind: review ? "review" : text ? "text" : "work", callable: !text,
    credential: headers.get("x-api-key") ?? headers.get("x-goog-api-key") ?? headers.get("authorization"),
    fixed: { tools: request.tools, instructions: request.system ?? request.instructions ?? request.systemInstruction },
    get assessment(): Row {
      const content = list.at(-1)!.content ?? list.at(-1)!.parts;
      return JSON.parse(typeof content === "string" ? content : content[0].text);
    } };
}
export type Call = ReturnType<typeof record>;
export type Answer = (call: Call, n: number) => Reply | Response | Promise<Reply | Response>;

/** Real OpenCodex with fresh homes for both clients. A fixed provider address is redirected to the loopback
 * peer below the proxy, so every check still sees the real one. Any other destination fails. */
export async function openLab(protocol: Protocol, answer: Answer, options: { grant?: Partial<Grant> | null; target?: Row; provider?: Row; config?: Partial<OcxConfig> } = {}) {
  const before = process.env.OPENCODEX_HOME, admin = process.env.OPENCODEX_ADMIN_AUTH_TOKEN, network = globalThis.fetch;
  process.env.OPENCODEX_ADMIN_AUTH_TOKEN = "fixture-admin";
  const dir = mkdtempSync(join(tmpdir(), "ocx-persistent-lab-"));
  const home = process.env.OPENCODEX_HOME = join(dir, "ocx");
  const codex = installIsolatedCodexHome("ocx-persistent-lab-codex-");
  const calls: Call[] = [];
  const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const call = record(req.headers.get("x-fixture-url") ?? req.url, req.headers, await req.text());
    calls.push(call);
    const made = await answer(call, calls.length);
    if (made instanceof Response) return made;
    const frames = protocol.frames(made, String(calls.length)).map(frame => (frame.type ? "event: " + frame.type + "\n" : "") + "data: " + JSON.stringify(frame) + "\n\n");
    if (made.fault === "broken") frames.splice(-1, 0, 'event: error\ndata: {"type":"error"\n\n');
    return new Response(made.fault === "byte" ? Buffer.concat([Buffer.from(frames.join("")), Buffer.from([0xc3])]) : frames.join(""), { headers: { "content-type": "text/event-stream" } });
  } });
  const origin = "http://127.0.0.1:" + peer.port;
  globalThis.fetch = Object.assign(async (target: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(target instanceof Request ? target.url : String(target));
    if (url.hostname === "127.0.0.1") return network(target, init);
    if (!url.href.startsWith(protocol.url.split(":stream")[0]!)) throw new Error("The test may not reach " + url.origin);
    const headers = new Headers(init.headers);
    headers.set("x-fixture-url", url.href);
    const response = await network(origin, { ...init, headers, redirect: "manual" });
    const next = init.redirect === "manual" ? null : response.headers.get("location");
    return next === null ? response : globalThis.fetch(new URL(next, url), init);
  }, { preconnect: network.preconnect });
  // Discovery dials a resolved address itself and would leave the machine.
  const dialers = (["providerOutboundGet", "providerOutboundPost"] as const).map(name => spyOn(outbound, name).mockRejectedValue(new Error("The test may not dial")));
  const row = protocol.row(origin), models = [protocol.model, protocol.other];
  const provider = { liveModels: false, models, retainModels: models, codexToolMode: "shell", modelReasoningEfforts: /^lab-worker/.test(protocol.model) ? Object.fromEntries(models.map(id => [id, ["low", "medium", "high"]])) : undefined,
    ...row, ...options.provider,
    ...(options.grant === null ? {} : { modelPersistent: Object.fromEntries(models.map(id => [id, { ...grant, ...options.grant, target: { baseUrl: row.baseUrl, ...protocol.target, ...options.target } }])) }) } as unknown as OcxProviderConfig;
  let server: { port?: number; stop(force?: boolean): Promise<void> } | undefined;
  async function close() {
    await server?.stop(true);
    await peer.stop(true);
    globalThis.fetch = network;
    for (const dialer of dialers) dialer.mockRestore();
    codex.restore();
    if (before === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = before;
    if (admin === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
    else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = admin;
    removeTreeWithRetry(dir);
  }
  try {
    const { saveConfig } = await import("../../src/config");
    saveConfig({ port: 0, hostname: "127.0.0.1", clientIntegrations: { codex: false }, codexAutoStart: false, defaultProvider: protocol.provider, websockets: true,
      providers: { [protocol.provider]: provider }, ...options.config } as OcxConfig);
    const accounts = ["a", "b"].map(id => ({ id, loginId: crypto.randomUUID(), addedAt: 1, credential: { source: "oauth", access: "fixture-" + id, refresh: "refresh-" + id,
      expires: Date.now() + 3_600_000, accountId: "user-" + id, projectId: "project-" + id } }));
    if (row.authMode === "oauth") writeFileSync(join(home, "auth.json"), JSON.stringify({ [protocol.provider]: { activeAccountId: "a", selectionRevision: crypto.randomUUID(), accounts } }), { mode: 0o600 });
    const { startServer } = await import("../../src/server");
    server = startServer(0);
    const url = "http://127.0.0.1:" + server.port + "/v1/responses";
    async function send(turn: Turn, signal?: AbortSignal) {
      const response = await network(url, { method: "POST", signal, body: JSON.stringify(turn.body), headers: { "content-type": "application/json", ...turn.headers } });
      const text = await response.text();
      const events: Row[] = text.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
      const done: Row[] = events.filter(event => event.type === "response.output_item.done").map(event => event.item);
      return { text, events, status: response.status, headers: response.headers, last: events.at(-1), completed: events.find(event => event.type === "response.completed")?.response as Row | undefined,
        said: events.filter(event => event.type === "response.output_text.delta").map(event => event.delta).join(""),
        released: done.filter(item => item.type === "function_call").map(item => JSON.parse(item.arguments).cmd as string) };
    }
    async function save(change: Row) {
      const api = new URL("/api/provider-persistent", url), row = { provider: protocol.provider, model: protocol.model }, headers = { origin: api.origin, "content-type": "application/json", "x-opencodex-api-key": "fixture-admin" };
      const { revision } = await (await network(api + "?" + new URLSearchParams(row), { headers })).json() as Row;
      expect((await network(api, { method: "PUT", headers, body: JSON.stringify({ ...row, ...change, revision }) })).status).toBe(200);
    }
    return { protocol, provider, origin, calls, send, save, close, kinds: () => calls.map(call => call.kind) };
  } catch (error) {
    await close();
    throw error;
  }
}
export type Lab = Awaited<ReturnType<typeof openLab>>;
export type Result = Awaited<ReturnType<Lab["send"]>>;
export interface Turn { headers: Record<string, string>; body: Row & { input: Row[] } }

export const message = (role: string, text: string): Row => ({ type: "message", role, content: [{ type: "input_text", text }] });
export const shell = (text: string) => "Chunk ID: ab34cf\nWall time: 0.0100 seconds\nProcess exited with code 0\nOriginal token count: 3\nOutput:\n" + text;
export function changeMetadata(turn: Turn, patch: Row): void {
  const key = "x-codex-turn-metadata";
  turn.body.client_metadata[key] = turn.headers[key] = JSON.stringify({ ...JSON.parse(turn.headers[key] ?? "{}"), ...patch });
}

const label = (turn: Turn, ...items: Row[]) => items.map(item => ({ ...item, internal_chat_message_metadata_passthrough: { turn_id: turn.body.client_metadata.turn_id,
  ...(item.type === "message" ? { create_time: 1798493976, content_item_kinds: [item.role === "user" ? "user.text" : "current_time.reminder"] } : {}) } }));

export function userTurn({ protocol, provider }: Pick<Lab, "protocol" | "provider">, text: string, { persistent = true, started = Date.now() } = {}): Turn {
  const thread = crypto.randomUUID(), turnId = crypto.randomUUID(), model = routedSlug(protocol.provider, protocol.model), effort = persistent ? "persistent" : "high";
  const ids = { session_id: thread, thread_id: thread, turn_id: turnId, root_turn_id: turnId };
  const opening: Row[] = [];
  if (persistent) {
    const { persistent_instructions, persistent_turn_budget: budget } = providerPersistentMessages(resolveProviderPersistent(provider, protocol.model, protocol.provider)!);
    const deadline = new Date(started + budget.budget_seconds * 1000).toISOString().slice(0, 19).replace("T", " ") + " UTC";
    opening.push(message("developer", "<persistent_mode>\n" + persistent_instructions + "\n</persistent_mode>"), message("developer",
      "<developer_instructions>" + budget.instructions + "</developer_instructions>\n\n" + budget.deadline_template.replace("{{ deadline }}", deadline)));
  }
  const turn: Turn = { headers: { "thread-id": thread, "session-id": thread }, body: { model, stream: true, store: false, instructions: "Check only the isolated fixture.",
    reasoning: { effort: persistent ? "disabled" : effort, summary: "auto" }, include: ["reasoning.encrypted_content"], tool_choice: "auto", parallel_tool_calls: true, prompt_cache_key: thread,
    client_metadata: { ...ids }, input: opening, tools: [{ type: "function", name: "exec_command", description: "Run a command in the isolated test workspace.",
      parameters: { type: "object", properties: { cmd: { type: "string" }, login: { type: "boolean" } }, additionalProperties: false } }] } };
  changeMetadata(turn, { ...ids, request_kind: "turn", turn_started_at_unix_ms: started, model, history_initialization: "new", reasoning_effort: effort, window_number: 0 });
  turn.body.input.push(...label(turn, message("user", text)));
  return turn;
}

export function append(turn: Turn, result: Result, ...outputs: unknown[]): void {
  const items: Row[] = result.completed?.output ?? [], calls = items.filter(item => item.type === "function_call");
  expect(calls, result.text.slice(-400)).toHaveLength(outputs.length);
  turn.body.input.push(...label(turn, ...items, ...calls.map((call, i) => ({ type: "function_call_output", call_id: call.call_id, output: outputs[i] }))));
}

export const steer = (turn: Turn, text: string) => turn.body.input.push(...label(turn, { ...message("user", text), id: "msg_" + Bun.randomUUIDv7() }));

export function summaryOf(turn: Turn, remote: boolean): Turn {
  const compact = structuredClone(turn);
  compact.body.input.push(remote ? { type: "compaction_trigger" } : message("user", COMPACT_PROMPT));
  if (!remote) compact.body.tools = [];
  changeMetadata(compact, { model: undefined, reasoning_effort: undefined, request_kind: "compaction", compaction: { trigger: "auto", reason: "context_limit",
    implementation: remote ? "responses_compaction_v2" : "responses", phase: "mid_turn", ...(remote ? { strategy: "memento" } : {}) } });
  return compact;
}
export function continueFrom(turn: Turn, opening: Row[], summary: Result): void {
  const compacted = summary.completed!.output.filter((item: Row) => item.type === "compaction");
  turn.body.input = [...opening, ...(compacted.length ? compacted : [message("user", SUMMARY_PREFIX + "\n" + summary.said)])];
  changeMetadata(turn, { window_number: 1 });
}
