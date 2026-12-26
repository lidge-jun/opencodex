import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forcesClientMessagesTool, forcesClientTool, isOpenCode1UserAgent, withAutoMessagesToolChoice } from "../../src/protocols/forced-tool-choice";
import { activeMessagesTools } from "../../src/claude/active-tools";
import { protocolTraceForRequest } from "../../src/protocols/trace";
import { closeRequestHistoryIndex } from "../../src/routing/history/indexer";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import { nativeMessagesDeclineReason } from "../../src/server/messages-native-eligibility";
import type { RequestLogContext } from "../../src/server/request-log";
import { handleResponses } from "../../src/server/responses";
import type { OcxConfig } from "../../src/types";
import { codexHeaders, encryptedInput, recoverySse, routedConfig } from "../helpers/agent-task-recovery";
import { resetAgentTaskRecoveryState } from "../../src/server/responses/agent-task-recovery";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

// #10009: Claude models that reject a forced tool_choice. The proxy refuses before any send, and a
// setting or OpenCode 1.x gets "auto" instead, with the change recorded in the request's trace.
const OPUS = "claude-opus-5-6";
const OPENCODE_1 = "opencode/1.19.6 ai-sdk/provider-utils/4.0.23 runtime/bun/1.4.4";
let previousHome: string | undefined;
let home = "";
let releaseSpend: (() => void) | undefined;

beforeAll(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-forced-choice-"));
  process.env.OPENCODEX_HOME = home;
  releaseSpend = acquireOwnedSpendHome();
});
afterAll(() => {
  releaseSpend?.();
  closeRequestHistoryIndex();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

const sse = (frames: Record<string, unknown>[]) => new Response(
  frames.map(frame => `event: ${String(frame.type)}\ndata: ${JSON.stringify(frame)}\n\n`).join(""),
  { headers: { "content-type": "text/event-stream" } },
);
const claudeToolTurn = () => sse([
  { type: "message_start", message: { id: "msg_x", type: "message", role: "assistant", model: OPUS, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
  { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "todo", input: {} } },
  { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"op\":\"add\"}" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
]);
const chatToolTurn = () => new Response([
  { id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "todo", arguments: "{\"op\":\"add\"}" } }] }, finish_reason: null }] },
  { id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });

const claudeToolMessage = () => Response.json({ id: "msg_x", type: "message", role: "assistant", model: OPUS, stop_reason: "tool_use", stop_sequence: null,
  content: [{ type: "tool_use", id: "toolu_1", name: "todo", input: { op: "add" } }], usage: { input_tokens: 1, output_tokens: 1 } });
const chatToolMessage = () => Response.json({ id: "c", object: "chat.completion", choices: [{ index: 0, finish_reason: "tool_calls",
  message: { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "todo", arguments: "{\"op\":\"add\"}" } }] } }] });

type Protocol = "messages" | "chat" | "responses";
type Setting = "refuse" | "auto" | undefined;
interface Wire { provider: string; body: Record<string, any> }

async function send(protocol: Protocol, {
  setting, userAgent, named = true, stream = false, model = `anth/${OPUS}`, combo, native = false, direct = false, compaction = false, quotaOnly = false, chatAutoOnly = false, forwardAdvisor = false, override, headers,
}: { setting?: Setting; userAgent?: string; named?: boolean; stream?: boolean; model?: string; combo?: { provider: string; model: string }[]; native?: boolean; direct?: boolean; compaction?: boolean; quotaOnly?: boolean; chatAutoOnly?: boolean; forwardAdvisor?: boolean; override?: Record<string, unknown>; headers?: Record<string, string> } = {}) {
  const wires: Wire[] = [];
  const upstream = (provider: string, streamed: () => Response, buffered: () => Response) => (async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    wires.push({ provider, body });
    return body.stream === true ? streamed() : buffered();
  }) as typeof globalThis.fetch;
  const config = {
    port: 0, defaultProvider: "anth", claudeCode: { nativePassthrough: false }, webSearchSidecar: { enabled: false },
    protocols: { ...(setting ? { forcedToolChoice: setting } : {}), rollout: { managedMessagesNative: native, directEncoders: direct } },
    providers: {
      anth: { adapter: "anthropic", baseUrl: "https://anth.invalid", authMode: "key", apiKey: "sk-ant-fixture", models: [OPUS, "claude-opus-5", "claude-haiku-4-5"], ...(forwardAdvisor ? { forwardAdvisorTool: true } : {}), fetch: upstream("anth", claudeToolTurn, claudeToolMessage) },
      gpt: { adapter: "openai-chat", baseUrl: "https://gpt.invalid/v1", authMode: "key", apiKey: "sk-fixture", models: ["g"], ...(chatAutoOnly ? { autoToolChoiceOnlyModels: ["g"] } : {}), fetch: upstream("gpt", chatToolTurn, chatToolMessage) },
    },
    ...(combo ? { combos: { pair: { strategy: "failover", targets: combo, ...(quotaOnly ? { quotaOnlyFallback: true, allowMeteredTargets: true, capabilityPolicy: "union" } : {}) } } } : {}),
  } as unknown as OcxConfig;
  const selected = combo ? "combo/pair" : model;
  const schema = { type: "object", properties: { op: { type: "string" } } };
  const bodies: Record<Protocol, Record<string, unknown>> = {
    messages: { model: selected, max_tokens: 64, stream, messages: [{ role: "user", content: "hi" }],
      tools: [{ name: "todo", description: "t", input_schema: schema }, { name: "other", description: "o", input_schema: schema }],
      tool_choice: named ? { type: "tool", name: "todo" } : { type: "any" } },
    chat: { model: selected, stream, messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "todo", parameters: schema } }, { type: "function", function: { name: "other", parameters: schema } }],
      tool_choice: named ? { type: "function", function: { name: "todo" } } : "required" },
    responses: { model: selected, stream, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }, ...(compaction ? [{ type: "compaction_trigger" }] : [])],
      tools: [{ type: "function", name: "todo", parameters: schema }, { type: "function", name: "other", parameters: schema }],
      tool_choice: named ? { type: "function", name: "todo" } : "required" },
  };
  const path = { messages: "/v1/messages", chat: "/v1/chat/completions", responses: "/v1/responses" }[protocol];
  const req = new Request(`http://localhost${path}`, {
    method: "POST", body: JSON.stringify({ ...bodies[protocol], ...override }),
    headers: { "content-type": "application/json", ...headers, ...(userAgent === undefined ? {} : { "user-agent": userAgent }) },
  });
  const logCtx = { model: "", provider: "", inboundProtocol: protocol } as RequestLogContext;
  const response = protocol === "messages" ? await handleClaudeMessages(req, config, logCtx)
    : protocol === "chat" ? await handleChatCompletions(req, config, logCtx) : await handleResponses(req, config, logCtx);
  const text = await response.text();
  return { response, text, wires, logCtx, trace: protocolTraceForRequest(logCtx, logCtx.attempts) };
}

function expectRefusal(protocol: Protocol, result: Awaited<ReturnType<typeof send>>) {
  expect(result.response.status).toBe(400);
  expect(result.wires).toEqual([]);
  const body = JSON.parse(result.text) as { type?: string; error: { type: string; message: string } };
  if (protocol === "messages") expect(body.type).toBe("error");
  expect(body.error.type).toBe("invalid_request_error");
  expect(body.error.message).toContain(OPUS);
  expect(body.error.message).toContain('tool_choice "auto"');
  expect(body.error.message).toContain("protocols.forcedToolChoice");
  expect(result.logCtx.attempts ?? []).toEqual([]);
  expect(result.trace).toMatchObject({ mode: "blocked", reasonCodes: ["forced-tool-choice"] });
}

describe("a forced tool_choice on a Claude model that rejects it", () => {
  for (const protocol of ["messages", "chat", "responses"] as const) for (const stream of [false, true]) for (const named of [true, false]) {
    const label = `${protocol} ${stream ? "streaming" : "buffered"} ${named ? "named tool" : "any tool"}`;
    test(`${label}: refused before any send by default and with "refuse"`, async () => {
      expectRefusal(protocol, await send(protocol, { stream, named }));
      expectRefusal(protocol, await send(protocol, { stream, named, setting: "refuse" }));
    });
    test(`${label}: "auto" replaces the choice and the trace says so`, async () => {
      const { response, wires, text, trace } = await send(protocol, { stream, named, setting: "auto" });
      expect(response.status).toBe(200);
      expect(wires).toHaveLength(1);
      expect(wires[0]!.body.tool_choice).toEqual({ type: "auto" });
      expect(wires[0]!.body.tools).toHaveLength(named ? 1 : 2);
      expect(text).toContain("todo");
      expect(trace?.reasonCodes).toContain("forced-tool-choice-auto-by-setting");
    });
    test(`${label}: a Claude model that accepts it is unchanged`, async () => {
      const { response, wires, trace } = await send(protocol, { stream, named, model: "anth/claude-opus-5" });
      expect(response.status).toBe(200);
      expect(wires[0]!.body.tool_choice).toEqual(named ? { type: "tool", name: "todo" } : { type: "any" });
      expect(JSON.stringify(trace)).not.toContain("forced-tool-choice");
    });
  }

  const agents = [
    ["OpenCode 1.x", OPENCODE_1, true], ["OpenCode 2.x", "opencode/2.6.6 ai-sdk/provider-utils/4.0.23", false],
    ["a malformed version", "opencode/1x ai-sdk", false], ["no User-Agent", undefined, false],
  ] as const;
  for (const protocol of ["chat", "messages", "responses"] as const) for (const [name, userAgent, exempt] of agents) for (const setting of [undefined, "refuse", "auto"] as const) {
    test(`${protocol} from ${name} with the setting ${setting ?? "unset"}`, async () => {
      const result = await send(protocol, { userAgent, setting, named: false });
      const auto = setting === "auto" || (setting === undefined && exempt);
      if (!auto) return expectRefusal(protocol, result);
      expect(result.response.status).toBe(200);
      expect(result.wires[0]!.body.tool_choice).toEqual({ type: "auto" });
      expect(result.trace?.reasonCodes).toContain(setting === "auto" ? "forced-tool-choice-auto-by-setting" : "forced-tool-choice-auto-for-opencode-1");
    });
  }

  test("only the product and major version of the User-Agent count", () => {
    for (const agent of [OPENCODE_1, "opencode/1", "opencode/1.0.142", "opencode/1.19.6-beta.1 x"]) expect(isOpenCode1UserAgent(agent)).toBe(true);
    for (const agent of ["opencode/2.0.0", "opencode/10.1.0", "opencode/11", "opencode", "opencode/", "opencode/unknown", "opencode/1.x", "my-opencode/1.2.3", "other/1.0 opencode/1.19.6", "", null, undefined]) {
      expect(isOpenCode1UserAgent(agent)).toBe(false);
    }
  });

  for (const direct of [true, false]) test(`the direct encoders (${direct}) keep the same refusal`, async () => {
    expectRefusal("chat", await send("chat", { direct }));
    expectRefusal("messages", await send("messages", { direct }));
  });

  test("the native Messages lane leaves the decision to the bridge", async () => {
    expectRefusal("messages", await send("messages", { native: true }));
    const auto = await send("messages", { native: true, setting: "auto" });
    expect(auto.trace).toMatchObject({ mode: "native" });
    expect(auto.trace?.reasonCodes).toContain("forced-tool-choice-auto-by-setting");
    expect(auto.wires[0]!.body.tool_choice).toEqual({ type: "auto" });
    const accepted = await send("messages", { native: true, model: "anth/claude-opus-5" });
    expect(accepted.wires[0]!.body.tool_choice).toEqual({ type: "tool", name: "todo" });
  });
});

describe("Messages forwarded with the caller's own Anthropic credential", () => {
  const forward = async (options: { setting?: Setting; userAgent?: string; model?: string; tool_choice?: unknown; tools?: unknown[] | null; messages?: unknown[]; thread?: object }) => {
    const wires: Record<string, any>[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      wires.push(JSON.parse(String(init?.body)));
      return claudeToolMessage();
    }) as typeof globalThis.fetch;
    try {
      const logCtx = { model: "", provider: "", inboundProtocol: "messages" } as RequestLogContext;
      const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": "sk-ant-fixture", ...(options.userAgent ? { "user-agent": options.userAgent } : {}) },
        body: JSON.stringify({ model: options.model ?? OPUS, max_tokens: 64, messages: options.messages ?? [{ role: "user", content: "hi" }],
          thread: options.thread,
          tools: options.tools === null ? undefined : options.tools ?? [{ name: "todo", input_schema: { type: "object" } }, { name: "other", input_schema: { type: "object" } }],
          tool_choice: options.tool_choice ?? { type: "tool", name: "todo", disable_parallel_tool_use: true } }),
      }), { port: 0, defaultProvider: "anth", claudeCode: {}, providers: {}, ...(options.setting ? { protocols: { forcedToolChoice: options.setting } } : {}) } as unknown as OcxConfig, logCtx);
      return { response, text: await response.text(), wires, logCtx, trace: protocolTraceForRequest(logCtx, logCtx.attempts) } as never as Awaited<ReturnType<typeof send>> & { wires: any[] };
    } finally {
      globalThis.fetch = realFetch;
    }
  };

  test("refused by default and with refuse", async () => {
    expectRefusal("messages", await forward({}));
    expectRefusal("messages", await forward({ setting: "refuse", userAgent: OPENCODE_1 }));
  });
  test("auto and OpenCode 1.x replace the choice and record why", async () => {
    for (const [options, reason] of [[{ setting: "auto" }, "by-setting"], [{ userAgent: OPENCODE_1 }, "for-opencode-1"]] as const) {
      const { response, wires, trace } = await forward(options);
      expect(response.status).toBe(200);
      expect(wires[0].tool_choice).toEqual({ type: "auto", disable_parallel_tool_use: true });
      expect(wires[0].tools.map((tool: { name: string }) => tool.name)).toEqual(["todo"]);
      expect(trace?.reasonCodes).toContain(`forced-tool-choice-auto-${reason}`);
    }
  });
  test("automatic selection offers only the named inline tool with the caller's own credential", async () => {
    const chosen = { name: "todo", input_schema: { type: "object" } };
    const include = { type: "tool_addition", tool: { type: "tool_definition", definition: chosen } };
    const messages = [{ role: "user", content: "hi" }, { role: "system", content: [include] }];
    const { response, wires } = await forward({ setting: "auto", messages, tools: [{ name: "size", input_schema: { type: "object" } }], tool_choice: { type: "tool", name: "todo" } });
    expect(response.status).toBe(200);
    expect(wires).toHaveLength(1);
    expect(wires[0].tool_choice).toEqual({ type: "auto" });
    expect(wires[0].tools).toEqual([]);
    expect(wires[0].messages).toEqual(messages);
  });
  function expectNamedResend(result: Awaited<ReturnType<typeof forward>>) {
    expect(result.response.status).toBe(400);
    expect(result.wires).toEqual([]);
    expect(JSON.parse(result.text).error.details).toEqual({ error_code: "thread_unsupported_request" });
    expect(result.logCtx.errorCode).toBe("claude_thread_unsupported");
    expect(result.logCtx.attempts ?? []).toEqual([]);
    expect(result.trace).toMatchObject({
      inbound: "messages", mode: "blocked", requestPath: [], responsePath: [], reasonCodes: ["forced-tool-choice"],
    });
  }

  test("a named downgrade on a continued thread asks for the full turn before sending", async () => {
    const thread = { type: "continue", previous_message_id: "msg_previous" };
    const messages = [{ role: "user", content: "hi" }, { role: "system", content: [
      { type: "tool_removal", tool: { type: "tool_reference", name: "other" } },
    ] }];
    for (const tools of [null, [{ name: "todo", input_schema: { type: "object" } }]]) {
      expectNamedResend(await forward({ setting: "auto", thread, tools, messages }));
    }
    // The stateless resend has a complete catalog to narrow.
    const resend = await forward({ setting: "auto", messages });
    expect(resend.response.status).toBe(200);
    expect(resend.wires[0].tools.map((t: { name: string }) => t.name)).toEqual(["todo"]);
    expect(resend.wires[0].thread).toBeUndefined();
  });

  test("OpenCode 1.x requests a full resend only when the named choice would change", async () => {
    const thread = { type: "continue", previous_message_id: "msg_previous" };
    const options = { thread, userAgent: OPENCODE_1 };
    expectNamedResend(await forward(options));
    expectRefusal("messages", await forward({ ...options, setting: "refuse" }));

    const search = { type: "tool", name: "web_search" };
    const hosted = await forward({ ...options, tools: [{ type: "web_search_20250305", name: "web_search" }], tool_choice: search });
    expect(hosted.response.status).toBe(200);
    expect(hosted.wires).toHaveLength(1);
    expect(hosted.wires[0]).toMatchObject({ thread, tool_choice: search });
  });

  test("thread creation never persists a narrowed catalog for later turns", async () => {
    const thread = { type: "create" };
    const todo = { name: "todo", input_schema: { type: "object" } };
    const other = { ...todo, name: "other" };
    const add = (definition: typeof todo) => ({ type: "tool_addition", tool: { type: "tool_definition", definition } });
    const messages = (...content: unknown[]) => [{ role: "user", content: "hi" }, { role: "system", content }];
    const remove = { type: "tool_removal", tool: { type: "tool_reference", name: "other" } };
    for (const policy of [{ setting: "auto" }, { userAgent: OPENCODE_1 }] as const) {
      expectNamedResend(await forward({ ...policy, thread, tools: [todo, other] }));
      expectNamedResend(await forward({ ...policy, thread, tools: [other], messages: messages(add(todo)) }));
      expectNamedResend(await forward({ ...policy, thread, tools: [todo], messages: messages(add(other), remove) }));
      // With no declarations to discard, the provider can safely save the complete thread.
      const inline = messages(add(todo));
      const accepted = await forward({ ...policy, thread, tools: null, messages: inline });
      expect(accepted.response.status).toBe(200);
      expect(accepted.wires).toHaveLength(1);
      expect(accepted.wires[0]).toMatchObject({ thread, messages: inline, tool_choice: { type: "auto" } });
    }
  });

  test("first-party threads stay native when the choice needs no named downgrade", async () => {
    const thread = { type: "continue", previous_message_id: "msg_previous" };
    const choice = { type: "tool", name: "todo" };
    for (const options of [
      { model: "claude-opus-5", tool_choice: choice }, { tool_choice: { type: "auto" } },
      { tool_choice: { type: "any" } },
    ]) {
      const { wires } = await forward({ setting: "auto", thread, ...options });
      expect(wires[0].thread).toEqual(thread);
    }
    const tools = [{ name: "todo", input_schema: { type: "object" } }];
    const first = await forward({ setting: "auto", thread: { type: "create" }, tools });
    expect(first.wires[0].thread).toEqual({ type: "create" });
    expect(first.wires[0].tools).toEqual(tools);
    expect(first.wires[0].tool_choice).toEqual({ type: "auto", disable_parallel_tool_use: true });
  });

  test("everything else is forwarded as sent", async () => {
    const choice = { type: "tool", name: "todo", disable_parallel_tool_use: true };
    expect((await forward({ model: "claude-opus-5" })).wires[0].tool_choice).toEqual(choice);
    const search = { type: "tool", name: "web_search" };
    expect((await forward({ tools: [{ type: "web_search_20250305", name: "web_search" }], tool_choice: search })).wires[0].tool_choice).toEqual(search);
    expect((await forward({ tool_choice: { type: "auto" } })).wires[0].tool_choice).toEqual({ type: "auto" });
  });
});

describe("Anthropic-defined tools beside a client tool", () => {
  const bash = { type: "bash_20250124", name: "bash" };
  const mixed = { tools: [bash, { name: "todo", input_schema: { type: "object" } }], tool_choice: { type: "any" } };
  const claude = [{ provider: "anth", model: OPUS }];

  for (const combo of [undefined, claude]) test(`auto keeps them on the native lane (${combo ? "combo" : "direct"})`, async () => {
    const result = await send("messages", { native: true, setting: "auto", combo, override: mixed });
    expect(result.response.status).toBe(200);
    expect(result.wires).toHaveLength(1);
    expect(result.wires[0]!.body.tool_choice).toEqual({ type: "auto" });
    expect(result.wires[0]!.body.tools.map((tool: { name: string }) => tool.name)).toEqual(["bash", "todo"]);
    expect(result.trace?.reasonCodes).toContain("forced-tool-choice-auto-by-setting");
  });
  test("a forced Anthropic-defined tool that the client runs follows the same rule", async () => {
    const override = { ...mixed, tool_choice: { type: "tool", name: "bash" } };
    expectRefusal("messages", await send("messages", { native: true, override }));
    const auto = await send("messages", { native: true, userAgent: OPENCODE_1, override });
    expect(auto.wires[0]!.body.tool_choice).toEqual({ type: "auto" });
    expect(auto.wires[0]!.body.tools).toEqual([bash]);
  });
});

describe("a named Messages choice with automatic selection", () => {
  const definition = (name: string, version: number) => ({ name, description: String(version), input_schema: { type: "object" } });
  const add = (name: string, version = 1) => ({ type: "tool_addition", tool: { type: "tool_definition", definition: definition(name, version) } });
  const ref = (type: string, name: string) => ({ type, tool: { type: "tool_reference", name } });
  const user = { role: "user", content: "hi" };
  const note = { type: "text", text: "Keep the note" };
  const system = (...content: unknown[]) => ({ role: "system", content });
  const select = (name: string) => ({ type: "tool", name, disable_parallel_tool_use: true });

  for (const combo of [undefined, [{ provider: "anth", model: OPUS }]]) {
    test(`the native ${combo ? "combo" : "direct"} route keeps the named option where it was declared`, async () => {
      for (const inline of [false, true]) {
        const tools = [definition("size", 1), ...(inline ? [] : [definition("todo", 1)])];
        const messages = [user, system(add(inline ? "todo" : "color"), note, add("width")), system(add("shape"))];
        const { response, wires, trace } = await send("messages", {
          native: true, combo, userAgent: OPENCODE_1, override: { tools, messages, tool_choice: select("todo") },
        });
        expect(response.status).toBe(200);
        expect(wires).toHaveLength(1);
        const body = wires[0]!.body;
        expect(body.tool_choice).toEqual({ type: "auto", disable_parallel_tool_use: true });
        expect(activeMessagesTools(body).map(t => t.name)).toEqual(["todo"]);
        expect(body.messages).toEqual([user, inline ? system(add("todo"), note) : system(note)]);
        expect(trace?.reasonCodes).toContain("forced-tool-choice-auto-for-opencode-1");
      }
    });
  }

  test("replacements, withdrawals and references keep their order without rewriting history", () => {
    const history = { role: "assistant", content: [{ type: "text", text: "Previously selected size" }] };
    const remove = ref("tool_removal", "color"), restore = ref("tool_addition", "color");
    const mixed = { ...system(add("size"), add("color", 2), ref("tool_removal", "size"), remove, note), clear_at: "never" };
    const body = {
      tools: [definition("color", 1), definition("size", 1)],
      messages: [user, history, mixed, system(restore, ref("tool_addition", "size"))],
      tool_choice: select("color"),
    };
    const original = structuredClone(body);
    const copy = withAutoMessagesToolChoice(body);
    expect(copy.messages).toEqual([user, history, { ...system(add("color", 2), remove, note), clear_at: "never" }, system(restore)]);
    expect(activeMessagesTools(copy)).toEqual([definition("color", 2)]);
    expect(activeMessagesTools(withAutoMessagesToolChoice({ ...body, messages: [user, mixed] }))).toEqual([]);
    expect(activeMessagesTools(withAutoMessagesToolChoice({ ...body, tool_choice: select("missing") }))).toEqual([]);
    const any = withAutoMessagesToolChoice({ ...body, tool_choice: { type: "any" } });
    expect(any.messages).toBe(body.messages);
    expect(any.tools).toBe(body.tools);
    expect(body).toEqual(original);
  });
});

describe("Messages choices are judged on the original body", () => {
  const typed = (type: string, name: string) => ({ type, name });
  const cases: [string, Record<string, unknown>][] = [
    ["any with only a tool the translation drops", { tools: [typed("bash_20250124", "bash")], tool_choice: { type: "any" } }],
    ["a named tool the translation drops", { tools: [typed("text_editor_20250728", "str_replace_based_edit_tool")], tool_choice: { type: "tool", name: "str_replace_based_edit_tool" } }],
    ["a client tool named like a hosted one", { tools: [typed("web_search_20250305", "web_search"), { name: "web_search", input_schema: { type: "object" } }], tool_choice: { type: "tool", name: "web_search" } }],
  ];
  for (const [label, override] of cases) for (const native of [true, false]) for (const combo of [undefined, [{ provider: "anth", model: OPUS }]]) {
    test(`${label} is refused (native=${native}, ${combo ? "combo" : "direct"})`, async () => {
      expectRefusal("messages", await send("messages", { native, combo, override }));
    });
  }
  for (const combo of [undefined, [{ provider: "anth", model: OPUS }]]) test(`OpenCode 1.x gets auto on the native lane (${combo ? "combo" : "direct"})`, async () => {
    const { wires, trace } = await send("messages", { native: true, combo, userAgent: OPENCODE_1, override: { tools: [typed("bash_20250124", "bash")], tool_choice: { type: "any" } } });
    expect(wires.map(wire => [wire.body.tool_choice, wire.body.tools])).toEqual([[{ type: "auto" }, [typed("bash_20250124", "bash")]]]);
    expect(trace?.reasonCodes).toContain("forced-tool-choice-auto-for-opencode-1");
  });
  const inline = { tools: [], messages: [{ role: "user", content: "hi" }, { role: "system", content: [
    { type: "tool_addition", tool: { type: "tool_definition", definition: { name: "lookup", input_schema: { type: "object" } } } }] }] };
  for (const [label, tool_choice] of [["any", { type: "any" }], ["named", { type: "tool", name: "lookup" }]] as const) for (const native of [true, false]) {
    test(`${label} with a tool declared inline is refused (native=${native})`, async () => {
      expectRefusal("messages", await send("messages", { native, override: { ...inline, tool_choice } }));
    });
  }
  test("auto keeps an inline declaration on the native lane", async () => {
    const { wires } = await send("messages", { native: true, setting: "auto", override: { ...inline, tool_choice: { type: "tool", name: "lookup" } } });
    expect(wires[0]!.body.tool_choice).toEqual({ type: "auto" });
    expect(JSON.stringify(wires[0]!.body.messages)).toContain("tool_definition");
  });
  test("the declared type decides for every pair of tools, at top level and inline", () => {
    const client = [{ name: "todo" }, { type: "custom", name: "web_search" }, { name: "advisor" }, typed("bash_20250124", "bash"), typed("memory_20250818", "memory")];
    const hosted = [typed("web_search_20250305", "web_search"), typed("web_fetch_20250910", "web_fetch"), typed("code_execution_20250825", "code_execution"), typed("advisor_20260301", "advisor"), { type: "mcp_toolset", mcp_server_name: "docs" }];
    const all: Record<string, unknown>[] = [...client, ...hosted];
    const declare = (entries: { tool: Record<string, unknown>; place: string }[]) => ({
      tools: entries.filter(entry => entry.place === "top").map(entry => entry.tool),
      messages: [{ role: "user", content: "hi" }, { role: "system", content: entries.filter(entry => entry.place === "inline")
        .map(entry => ({ type: "tool_addition", tool: { type: "tool_definition", definition: entry.tool } })) }],
    });
    const wrong: string[] = [];
    let checked = 0;
    for (const first of all) for (const second of all) for (const placeOne of ["top", "inline"]) for (const placeTwo of ["top", "inline"]) {
      const body = declare([{ tool: first, place: placeOne }, { tool: second, place: placeTwo }]);
      // An inline declaration replaces whatever had its name before.
      let active = [first, second].filter((_, index) => [placeOne, placeTwo][index] === "top");
      for (const tool of [first, second].filter((_, index) => [placeOne, placeTwo][index] === "inline")) {
        active = [...active.filter(entry => entry.name === undefined || entry.name !== tool.name), tool];
      }
      const isClient = (tool: Record<string, unknown>) => (client as Record<string, unknown>[]).includes(tool);
      const cases: [Record<string, unknown>, boolean][] = [[{ type: "any" }, active.some(isClient)]];
      if (first.name !== undefined) cases.push([{ type: "tool", name: first.name }, active.some(tool => tool.name === first.name && isClient(tool))]);
      for (const [tool_choice, expected] of cases) {
        checked++;
        if (forcesClientMessagesTool({ ...body, tool_choice }) !== expected) wrong.push(JSON.stringify({ ...body, tool_choice, expected }));
      }
    }
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThan(700);
  });
  test("a tool withdrawn or replaced inside a system message no longer counts", async () => {
    const lookup = { name: "lookup", input_schema: { type: "object" } };
    const advisor = typed("advisor_20260301", "advisor");
    const clientAdvisor = { name: "advisor", input_schema: { type: "object" } };
    const system = (type: string, tool: Record<string, unknown>, clear_at?: string) => ({ role: "system", content: [{ type, tool }], ...(clear_at ? { clear_at } : {}) });
    const reference = (name: string) => ({ type: "tool_reference", name });
    const define = (definition: Record<string, unknown>) => ({ type: "tool_definition", definition });
    const any = { type: "any" };
    const named = { type: "tool", name: "advisor" };
    const removed = system("tool_removal", reference("lookup"));
    const cases: [string, Record<string, unknown>[], Record<string, unknown>[], Record<string, unknown>, boolean][] = [
      ["withdrawn", [lookup, typed("web_search_20250305", "web_search")], [removed], any, false],
      ["withdrawn for one turn only", [lookup], [system("tool_removal", reference("lookup"), "next_user_message")], any, true],
      ["withdrawn and offered again", [lookup], [removed, system("tool_addition", reference("lookup"))], any, true],
      ["client tool replaced by the hosted advisor", [clientAdvisor], [system("tool_addition", define(advisor))], named, false],
      ["hosted advisor replaced by a client tool", [advisor], [system("tool_addition", define(clientAdvisor))], named, true],
    ];
    for (const [label, tools, changes, tool_choice, refused] of cases) {
      const override = { tools, messages: [{ role: "user", content: "hi" }, ...changes], tool_choice };
      expect([label, forcesClientMessagesTool(override)]).toEqual([label, refused]);
      for (const native of [true, false]) if (refused) expectRefusal("messages", await send("messages", { native, forwardAdvisor: true, override }));
        else expect((await send("messages", { native, forwardAdvisor: true, override })).wires).toHaveLength(1);
    }
  });
  test("an inline client tool beside an MCP server is refused, an inline hosted advisor is not", async () => {
    const add = (definition: Record<string, unknown>) => [{ role: "user", content: "hi" }, { role: "system", content: [{ type: "tool_addition", tool: { type: "tool_definition", definition } }] }];
    for (const native of [true, false]) {
      expectRefusal("messages", await send("messages", { native, override: { tools: [{ type: "mcp_toolset", mcp_server_name: "docs" }],
        messages: add({ name: "lookup", input_schema: { type: "object" } }), tool_choice: { type: "tool", name: "lookup" } } }));
      expect((await send("messages", { native, override: { tools: [], messages: add({ type: "advisor_20260301", name: "advisor", model: OPUS }), tool_choice: { type: "any" } } })).wires).toHaveLength(1);
    }
  });
  test("a withdrawn inline tool, a withheld hosted advisor and an MCP tool are not client tools", () => {
    const [user, added] = inline.messages;
    const withdrawn = { role: "system", content: [{ type: "tool_removal", tool: { type: "tool_reference", name: "lookup" } }] };
    expect(forcesClientMessagesTool({ messages: [user, added], tool_choice: { type: "any" } })).toBe(true);
    expect(forcesClientMessagesTool({ messages: [user, added, withdrawn], tool_choice: { type: "any" } })).toBe(false);
    expect(forcesClientMessagesTool({ tools: [{ name: "todo" }], tool_choice: { type: "tool", name: "advisor" } })).toBe(false);
    expect(forcesClientMessagesTool({ tools: [{ type: "mcp_toolset", mcp_server_name: "docs" }], tool_choice: { type: "tool", name: "docs_search" } })).toBe(false);
    expect(forcesClientMessagesTool({ tools: [{ name: "todo" }], tool_choice: { type: "tool", name: "missing" } })).toBe(true);
  });
  for (const [type, name] of [["web_search_20250305", "web_search"], ["web_fetch_20250910", "web_fetch"], ["code_execution_20250825", "code_execution"]] as const) {
    test(`a forced hosted ${name} is still sent`, async () => {
      const override = { tools: [typed(type, name)], tool_choice: { type: "tool", name } };
      for (const native of [true, false]) expect((await send("messages", { native, override })).wires).toHaveLength(1);
    });
  }
});

describe("a combo with a forced tool_choice", () => {
  const claude = { provider: "anth", model: OPUS };
  for (const protocol of ["messages", "chat", "responses"] as const) {
    test(`${protocol}: a member that can honor it serves the request`, async () => {
      const { response, wires, logCtx } = await send(protocol, { combo: [claude, { provider: "gpt", model: "g" }] });
      expect(response.status).toBe(200);
      expect(wires.map(wire => wire.provider)).toEqual(["gpt"]);
      expect(wires[0]!.body.tool_choice).toEqual({ type: "function", function: { name: "todo" } });
      expect(logCtx.attempts).toHaveLength(1);
    });
    test(`${protocol}: refused only when no member can, without marking the member unhealthy`, async () => {
      expectRefusal(protocol, await send(protocol, { combo: [claude] }));
      const again = await send(protocol, { combo: [claude], setting: "auto" });
      expect(again.response.status).toBe(200);
      expect(again.trace?.reasonCodes).toContain("forced-tool-choice-auto-by-setting");
    });
  }
});

describe("refusals that another check would otherwise pre-empt", () => {
  test("a quota-only combo names the model when its tool loop continues with a forced choice", async () => {
    const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }];
    const quota = { combo: [{ provider: "anth", model: OPUS }], quotaOnly: true, headers: { "thread-id": "forced-choice-lane" } };
    const first = await send("responses", { ...quota, override: { tool_choice: "auto", store: false } });
    expect(first.response.status).toBe(200);
    const call = (JSON.parse(first.text) as { output: { type: string; call_id: string }[] }).output.find(item => item.type === "function_call")!;
    expectRefusal("responses", await send("responses", { ...quota, override: { tool_choice: "required", store: false, input: [...input,
      { type: "function_call", call_id: call.call_id, name: "todo", arguments: "{}" },
      { type: "function_call_output", call_id: call.call_id, output: "done" }] } }));
  });

  test("a pinned member that is not Claude is not blamed on another Claude member", async () => {
    const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }];
    const quota = { combo: [{ provider: "gpt", model: "g" }, { provider: "anth", model: OPUS }], quotaOnly: true, chatAutoOnly: true, headers: { "thread-id": "forced-choice-chat-lane" } };
    const first = await send("responses", { ...quota, override: { tool_choice: "auto", store: false } });
    expect(first.wires.map(wire => wire.provider)).toEqual(["gpt"]);
    const call = (JSON.parse(first.text) as { output: { type: string; call_id: string }[] }).output.find(item => item.type === "function_call")!;
    const next = await send("responses", { ...quota, override: { tool_choice: "required", store: false, input: [...input,
      { type: "function_call", call_id: call.call_id, name: "todo", arguments: "{}" },
      { type: "function_call_output", call_id: call.call_id, output: "done" }] } });
    expect(next.response.status).toBe(409);
    expect(next.text).toContain("combo_tool_target_unavailable");
    expect(next.wires).toEqual([]);
  });

  test("an encrypted agent task is not recovered for a request that is refused anyway", async () => {
    resetAgentTaskRecoveryState();
    const run = async (tool_choice: string, model = `anth/${OPUS}`) => {
      const urls: string[] = [];
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (input: unknown) => {
        urls.push(new URL(String(input)).host);
        return String(input).includes("chatgpt.com") ? new Response(recoverySse("Do the task.")) : claudeToolMessage();
      }) as typeof globalThis.fetch;
      try {
        const base = routedConfig();
        const config = { ...base, routingProfiles: { daily: { alias: "daily", candidates: [{ provider: "anth", model: OPUS }] } }, providers: { ...base.providers,
          anth: { adapter: "anthropic", baseUrl: "https://anth.invalid", authMode: "key", apiKey: "sk-ant-fixture", models: [OPUS] } } } as unknown as OcxConfig;
        const response = await handleResponses(new Request("http://localhost/v1/responses", { method: "POST",
          headers: { ...Object.fromEntries(new Headers(codexHeaders())), "content-type": "application/json" },
          body: JSON.stringify({ model, stream: false, input: encryptedInput(), tool_choice, tools: [{ type: "function", name: "todo", parameters: { type: "object" } }] }),
        }), config, { model: "", provider: "" } as RequestLogContext);
        return { status: response.status, text: await response.text(), urls };
      } finally {
        globalThis.fetch = realFetch;
      }
    };
    for (const model of [`anth/${OPUS}`, "policy/daily"]) {
      const refused = await run("required", model);
      expect(refused.status).toBe(400);
      expect(refused.text).toContain("protocols.forcedToolChoice");
      expect(refused.urls).toEqual([]);
      resetAgentTaskRecoveryState();
      expect((await run("auto", model)).urls).toEqual(["chatgpt.com", "anth.invalid"]);
      resetAgentTaskRecoveryState();
    }
  });
});

describe("requests OpenCodex shapes itself", () => {
  const post = async (body: Record<string, unknown>, path: string, run: typeof handleResponses | typeof handleClaudeMessages) => {
    const wires: Record<string, any>[] = [];
    const config = { port: 0, defaultProvider: "anth", claudeCode: { nativePassthrough: false }, webSearchSidecar: { enabled: false },
      providers: { anth: { adapter: "anthropic", baseUrl: "https://anth.invalid", authMode: "key", apiKey: "sk-ant-fixture", models: [OPUS],
        fetch: (async (_input: unknown, init?: RequestInit) => { wires.push(JSON.parse(String(init?.body))); return claudeToolTurn(); }) as typeof globalThis.fetch } },
    } as unknown as OcxConfig;
    const response = await run(new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      config, { model: "", provider: "" } as RequestLogContext);
    await response.text();
    return { status: response.status, wires };
  };

  test("a compaction turn keeps working when the session forced a tool", async () => {
    const { wires } = await post({ model: `anth/${OPUS}`, stream: true, tool_choice: "required", tools: [{ type: "function", name: "todo", parameters: { type: "object" } }],
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }, { type: "compaction_trigger" }] }, "/v1/responses", handleResponses);
    expect(wires.length).toBeGreaterThan(0);
    expect(wires[0]!.tool_choice).not.toMatchObject({ type: "any" });
  });

  test("a compaction turn on a combo keeps working too", async () => {
    const { response, wires } = await send("responses", { combo: [{ provider: "anth", model: OPUS }], stream: true, named: false, compaction: true });
    expect(response.status).toBe(200);
    expect(wires.length).toBeGreaterThan(0);
    expect(wires[0]!.body.tool_choice).not.toMatchObject({ type: "any" });
  });

  test("a forced hosted web search is not a client tool", async () => {
    const { wires } = await post({ model: `anth/${OPUS}`, max_tokens: 64, stream: true, messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "web_search_20250305", name: "web_search" }], tool_choice: { type: "tool", name: "web_search" } }, "/v1/messages", handleClaudeMessages);
    expect(wires).toHaveLength(1);
  });
});

describe("which choices count as forcing a client tool", () => {
  const tool = { type: "function", name: "todo" };
  const search = { type: "web_search" };
  test.each([
    [{ tools: [tool], tool_choice: "required" }, true],
    [{ tools: [tool, search], tool_choice: "required" }, true],
    [{ input: [{ type: "additional_tools", tools: [tool] }], tool_choice: "required" }, true],
    [{ tools: [tool], tool_choice: tool }, true],
    [{ tools: [tool], tool_choice: { type: "custom", name: "shell" } }, true],
    [{ tools: [tool], tool_choice: { type: "allowed_tools", mode: "required", tools: [tool] } }, true],
    [{ tools: [tool], tool_choice: { type: "allowed_tools", mode: "auto", tools: [tool] } }, false],
    [{ tools: [tool], tool_choice: "auto" }, false],
    [{ tools: [tool] }, false],
    [{ tools: [], tool_choice: "required" }, false],
    // OpenCodex runs these itself, so its own search and image turns keep working.
    [{ tools: [search], tool_choice: "required" }, false],
    [{ tools: [search], tool_choice: search }, false],
    [{ tools: [search, tool], tool_choice: { type: "function", name: "web_search" } }, false],
    [{ tools: [search, { type: "function", name: "web_search" }], tool_choice: { type: "function", name: "web_search" } }, true],
    [{ tools: [tool], tool_choice: { type: "function", name: "web_search" } }, true],
    [{ tools: [tool], tool_choice: { type: "function", name: "advisor" } }, false],
    [{ tools: [{ type: "function", name: "advisor" }], tool_choice: { type: "function", name: "advisor" } }, true],
    [{ tools: [{ type: "namespace", name: "project", tools: [{ type: "function", name: "advisor" }] }], tool_choice: { type: "function", name: "advisor" } }, true],
    [{ tools: [search], tool_choice: { type: "function", name: "web_search", namespace: "project" } }, true],
    [{ tools: [search], tool_choice: { type: "allowed_tools", mode: "required", tools: [{ type: "function", name: "web_search" }] } }, false],
    [{ tools: [search], tool_choice: { type: "allowed_tools", mode: "required", tools: [search] } }, false],
    [{ tools: [{ type: "namespace", name: "project", tools: [{ type: "function", name: "advisor" }] }], tool_choice: { type: "function", namespace: "functions", name: "advisor" } }, false],
    [{ tools: [search], tool_choice: { type: "function", namespace: "functions", name: "web_search" } }, false],
    [{ tools: [tool], tool_choice: { type: "function", namespace: "functions", name: "todo" } }, true],
    // A group is not a tool, whatever its name.
    [{ tools: [{ type: "namespace", name: "advisor", tools: [] }], tool_choice: { type: "function", name: "advisor" } }, false],
    [{ tools: [{ type: "namespace", name: "advisor", tools: [{ type: "function", name: "advisor" }] }], tool_choice: { type: "function", name: "advisor" } }, true],
    [{ tools: [{ type: "namespace", name: "web_search", tools: [] }, search], tool_choice: { type: "function", name: "web_search" } }, false],
    // The parser also takes the Chat shape of a function.
    [{ tools: [{ type: "namespace", name: "advisor", tools: [] }, { type: "function", function: { name: "advisor" } }], tool_choice: { type: "function", name: "advisor" } }, true],
    [{ tools: [{ type: "function", function: { name: "web_search" } }, search], tool_choice: { type: "function", name: "web_search" } }, true],
    // With an unusable nested name the parser reads the flat one.
    [{ tools: [{ type: "function", name: "advisor", function: { name: "" } }], tool_choice: { type: "function", name: "advisor" } }, true],
    [{ tools: [{ type: "function", name: "web_search", function: {} }, search], tool_choice: { type: "function", name: "web_search" } }, true],
    // Codex groups its ordinary tools under "functions"; they are root tools.
    ...["functions", "", undefined].flatMap(namespace => ["web_search", "advisor"].map(name => [{
      tools: [{ type: "namespace", name: "functions", tools: [{ type: "function", name }] }, search], tool_choice: { type: "function", name, ...(namespace === undefined ? {} : { namespace }) },
    }, true] as [Record<string, unknown>, boolean])),
    [{ tools: [{ type: "namespace", name: "functions", tools: [{ type: "function", name: "web_search" }] }, search], tool_choice: { type: "allowed_tools", mode: "required", tools: [{ type: "function", namespace: "functions", name: "web_search" }] } }, true],
    [{ tools: [{ type: "tool_search" }], tool_choice: { type: "tool_search" } }, true],
    [{ tools: [{ type: "mcp", server_label: "docs" }], tool_choice: "required" }, false],
    [{ tools: [{ type: "image_generation" }], tool_choice: { type: "image_generation" } }, false],
  ])("Responses body %j -> %p", (body, expected) => expect(forcesClientTool(body)).toBe(expected));

  test("a typed server tool on the native lane stays with Anthropic", () => {
    const typed = { type: "web_search_20250305", name: "web_search" };
    expect(forcesClientMessagesTool({ tools: [typed], tool_choice: { type: "tool", name: "web_search" } })).toBe(false);
    expect(forcesClientMessagesTool({ tools: [typed, { name: "todo" }], tool_choice: { type: "any" } })).toBe(true);
    const route = { providerName: "anth", modelId: OPUS, provider: { adapter: "anthropic", baseUrl: "https://anth.invalid", authMode: "key", apiKey: "k" } };
    const config = { providers: { anth: route.provider }, webSearchSidecar: { enabled: false }, protocols: { rollout: { managedMessagesNative: true } } } as unknown as OcxConfig;
    expect(nativeMessagesDeclineReason(route as never, { tools: [{ name: "todo" }], tool_choice: { type: "any" } }, config)).toBe("forced-tool-choice");
  });
});

describe("tool changes in system messages reach the translated request (#10090)", () => {
  const tool = (name: string) => ({ name, description: name, input_schema: { type: "object", properties: {} } });
  const system = (type: string, value: Record<string, unknown>) => ({ role: "system", content: [{ type, tool: value }] });
  const removeTodo = system("tool_removal", { type: "tool_reference", name: "todo" });
  const addLate = system("tool_addition", { type: "tool_definition", definition: tool("late") });
  const body = (changes: unknown[], tool_choice: unknown = { type: "auto" }) => ({
    tools: [tool("todo"), tool("other")], messages: [{ role: "user", content: "hi" }, ...changes], tool_choice,
  });
  const sent = (wires: { body: Record<string, any> }[]) => wires.map(wire => wire.body.tools.map((entry: any) => entry.function?.name ?? entry.name));

  for (const model of [`anth/${OPUS}`, "gpt/g"]) test(`${model} is offered the added tool and not the withdrawn one`, async () => {
    const { wires } = await send("messages", { model, override: body([removeTodo, addLate]) });
    expect(sent(wires)).toEqual([["other", "late"]]);
  });
  test("a request that forces a withdrawn tool is sent like one that forces an undeclared tool", async () => {
    const forced = { type: "tool", name: "todo" };
    const undeclared = await send("messages", { model: "gpt/g", override: { ...body([], forced), tools: [tool("other")] } });
    const withdrawn = await send("messages", { model: "gpt/g", override: body([removeTodo], forced) });
    expect(withdrawn.response.status).toBe(undeclared.response.status);
    expect(withdrawn.wires).toEqual(undeclared.wires);
    expect(JSON.stringify(withdrawn.wires[0]!.body.tools ?? [])).not.toContain("todo");
  });
});
