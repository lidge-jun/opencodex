import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forcesClientMessagesTool, forcesClientTool, isOpenCode1UserAgent } from "../../src/protocols/forced-tool-choice";
import { protocolTraceForRequest } from "../../src/protocols/trace";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import { nativeMessagesDeclineReason } from "../../src/server/messages-native-eligibility";
import type { RequestLogContext } from "../../src/server/request-log";
import { handleResponses } from "../../src/server/responses";
import type { OcxConfig } from "../../src/types";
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
  setting, userAgent, named = true, stream = false, model = `anth/${OPUS}`, combo, native = false, direct = false, compaction = false,
}: { setting?: Setting; userAgent?: string; named?: boolean; stream?: boolean; model?: string; combo?: { provider: string; model: string }[]; native?: boolean; direct?: boolean; compaction?: boolean } = {}) {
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
      anth: { adapter: "anthropic", baseUrl: "https://anth.invalid", authMode: "key", apiKey: "sk-ant-fixture", models: [OPUS, "claude-opus-5", "claude-haiku-4-5"], fetch: upstream("anth", claudeToolTurn, claudeToolMessage) },
      gpt: { adapter: "openai-chat", baseUrl: "https://gpt.invalid/v1", authMode: "key", apiKey: "sk-fixture", models: ["g"], fetch: upstream("gpt", chatToolTurn, chatToolMessage) },
    },
    ...(combo ? { combos: { pair: { strategy: "failover", targets: combo } } } : {}),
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
    method: "POST", body: JSON.stringify(bodies[protocol]),
    headers: { "content-type": "application/json", ...(userAgent === undefined ? {} : { "user-agent": userAgent }) },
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
    expect(auto.wires[0]!.body.tool_choice).toEqual({ type: "auto" });
    const accepted = await send("messages", { native: true, model: "anth/claude-opus-5" });
    expect(accepted.wires[0]!.body.tool_choice).toEqual({ type: "tool", name: "todo" });
  });
});

describe("Messages forwarded with the caller's own Anthropic credential", () => {
  const forward = async (options: { setting?: Setting; userAgent?: string; model?: string; tool_choice?: unknown; tools?: unknown[] }) => {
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
        body: JSON.stringify({ model: options.model ?? OPUS, max_tokens: 64, messages: [{ role: "user", content: "hi" }],
          tools: options.tools ?? [{ name: "todo", input_schema: { type: "object" } }, { name: "other", input_schema: { type: "object" } }],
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
  test("everything else is forwarded as sent", async () => {
    const choice = { type: "tool", name: "todo", disable_parallel_tool_use: true };
    expect((await forward({ model: "claude-opus-5" })).wires[0].tool_choice).toEqual(choice);
    const search = { type: "tool", name: "web_search" };
    expect((await forward({ tools: [{ type: "web_search_20250305", name: "web_search" }], tool_choice: search })).wires[0].tool_choice).toEqual(search);
    expect((await forward({ tool_choice: { type: "auto" } })).wires[0].tool_choice).toEqual({ type: "auto" });
  });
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
