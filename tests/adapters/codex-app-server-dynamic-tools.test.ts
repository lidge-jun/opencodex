import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { dynamicToolsFor, MIXED_INPUT_REFUSAL } from "../../src/adapters/codex-app-server/dynamic-tools";
import { buildCodexTurnPlan } from "../../src/adapters/codex-app-server/input";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { defaultAgyAcpSpawn } from "../../src/adapters/agy-acp/process";
import type { IncomingMeta } from "../../src/adapters/base";
import { createCodexAppServerAdapter } from "../../src/adapters/codex-app-server/adapter";
import { type CodexAppServerChild, createCodexAppServerWorkspace } from "../../src/adapters/codex-app-server/client";
import { ensureCodexAppServerProfile, selectCodexAppServerProfile } from "../../src/adapters/codex-app-server/profiles";
import { saveConfig } from "../../src/config";
import { resetOptionalShutdownHooksForTests, runOptionalShutdownHooks } from "../../src/lib/optional-shutdown-hooks";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { parseRequest } from "../../src/responses/parser";
import { startServer } from "../../src/server";
import { CodexToolDelivery } from "../../src/server/responses/codex-tool-delivery";
import type { AdapterEvent, OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { writeFakeCli } from "../helpers/fake-cli";
const provider = {
  adapter: "codex-app-server", baseUrl: "https://developers.openai.com/codex/app-server",
  authMode: "key", keyOptional: true, liveModels: false, models: ["gpt-5.4"],
} as OcxProviderConfig;
const png = "data:image/png;base64,iVBORw0KGgo=";
let root: string, configDir: string, spaces: string, lifetime: AbortController;
beforeEach(async () => {
  lifetime = new AbortController();
  root = mkdtempSync(join(tmpdir(), "ocx-cas-tools-"));
  configDir = join(root, "config");
  spaces = join(root, "workspaces");
  mkdirSync(configDir, { mode: 0o700 });
  mkdirSync(spaces, { mode: 0o700 });
  for (const name of ["first", "second"]) await ensureCodexAppServerProfile(name, { configDir });
  selectCodexAppServerProfile("first", { configDir });
});
afterEach(async () => {
  jest.useRealTimers();
  lifetime.abort();
  try {
    expect(await runOptionalShutdownHooks()).toBe(true);
    expect(readdirSync(spaces)).toEqual([]);
  } finally {
    resetOptionalShutdownHooksForTests();
    rmSync(root, { recursive: true, force: true });
  }
});
const call = (id: number, overrides = {}) => ({
  id, method: "item/tool/call",
  params: { threadId: "thread", turnId: "turn", callId: "private-" + id, tool: "lookup", arguments: { id }, ...overrides },
});
const terminal = (status = "completed") => ({
  method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status } },
});
const idsOf = (events: AdapterEvent[]) => events.flatMap(event => event.type === "tool_call_start" ? [event.id] : []);
const refused = (events: AdapterEvent[]) => expect(events).toMatchObject([
  { type: "error", status: 400, code: "unsupported_capability", retryable: false }]);
/** Real stdio framing, with a controllable peer so one stdout chunk and a late chunk never race. */
function peer(initial: unknown[] = [call(1)], isolation: unknown = true, beforeStart: unknown[] = [], turnTimeoutMs = 2_000) {
  const removed = Promise.withResolvers<void>();
  const stdin = new PassThrough(), stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough() });
  const frames: Array<{ id: number; method?: string; params?: any; result?: any }> = [];
  const send = (...values: unknown[]) => stdout.write(values.map(value => JSON.stringify(value) + "\n").join(""));
  let spawns = 0;
  let modelList: (id: number) => void = id => send({ id, result: { data: [] } });
  let onResult: (id: number) => void = () => {};
  stdin.on("data", line => {
    const frame = JSON.parse(line.toString());
    frames.push(frame);
    const { id, method } = frame;
    if (!method) return onResult(id);
    if (method === "initialized") return;
    if (method === "model/list") return modelList(id);
    if (method === "turn/start") return send(...beforeStart, { id, result: { turn: { id: "turn" } } }, ...initial);
    if (method === "thread/start" && isolation === "reject") return send({ id, error: { code: -32602 } });
    const result = method === "thread/start"
      ? { thread: { id: "thread" }, ...(isolation === "missing" ? {} : { isolatedDynamicTools: isolation }) }
      : method === "config/read" ? { config: {} } : method === "skills/list" ? { data: [] } : {};
    send({ id, result });
  });
  const run = async (parsed = request(lifetime), meta: Partial<IncomingMeta> = {}, observe?: (event: AdapterEvent) => void) => {
    const adapter = createCodexAppServerAdapter(provider, {
      configDir, resolveBinary: () => process.execPath, turnTimeoutMs,
      createWorkspace: async () => {
        const workspace = await createCodexAppServerWorkspace(configDir, spaces);
        return { ...workspace, remove: async () => { await workspace.remove(); removed.resolve(); } };
      },
      spawn: () => { spawns++; return child as unknown as CodexAppServerChild; },
    });
    const events: AdapterEvent[] = [];
    await adapter.runTurn!(parsed, { headers: new Headers(), translatorBudget: createTranslatorBudget(), ...meta }, event => {
      if (event.type !== "heartbeat") events.push(event);
      observe?.(event);
    });
    return events;
  };
  return {
    frames, send, run, stdin, removed: removed.promise, spawns: () => spawns,
    results: () => frames.filter(frame => !frame.method),
    interrupts: () => frames.filter(frame => frame.method === "turn/interrupt"),
    catalog: (fn: typeof modelList) => { modelList = fn; },
    reply: (fn: typeof onResult) => { onResult = fn; },
  };
}
const tool = { name: "lookup", description: "Look up a record", parameters: { type: "object", properties: {} } };
function request(lifetime: AbortController, ids: string[] = []): OcxParsedRequest {
  return {
    _acpResumeOwner: { key: "thread-a", signal: lifetime.signal },
    modelId: "gpt-5.4", stream: true, options: {},
    context: { tools: [tool], messages: [
        { role: "user", content: "look up", timestamp: 0 },
        ...ids.map(toolCallId => ({
          role: "toolResult" as const, toolCallId, toolName: tool.name, isError: false, content: "found", timestamp: 1,
        })),
    ] },
  };
}
function imageReply(ids: string[], imageUrl = png): OcxParsedRequest {
  const parsed = request(lifetime, ids);
  const result = parsed.context.messages.at(-1)!;
  if (result.role !== "toolResult") throw new Error("missing result");
  result.content = [{ type: "image", imageUrl }];
  return parsed;
}
function responses(input: unknown[]): OcxParsedRequest {
  return { ...parseRequest({ model: "gpt-5.4", input, tools: [{ type: "function", ...tool }] }),
    _acpResumeOwner: { key: "thread-a", signal: lifetime.signal } };
}
function continuation(id: string) {
  return {
    invocation: { type: "function_call", name: tool.name, call_id: id, arguments: '{"id":1}' },
    result: { type: "function_call_output", call_id: id, output: "found" },
    user: { role: "user", content: "new instructions" },
  };
}
describe("codex-app-server dynamic tools", () => {
  test("a terminal in the same stdout chunk waits for the surfaced batch and delivery", async () => {
    for (const status of ["completed", "failed"]) {
      const child = peer([call(1), terminal(status)]);
      let deliver: ((ok: boolean) => void) | undefined;
      const ids = idsOf(await child.run(undefined, { onToolResponse: (_, finish) => { deliver = finish; } }));
      expect(ids).toHaveLength(1);
      expect(deliver).toBeFunction();
      expect(child.stdin.writableEnded).toBe(false);
      refused(await child.run(request(lifetime, ids)));
      deliver!(true);
      const events = await child.run(request(lifetime, ids));
      expect(events).toMatchObject([status === "completed" ? { type: "done" } : { type: "error", status: 502 }]);
      expect(child.results().map(frame => frame.id)).toEqual([1]);
      expect(child.stdin.writableEnded).toBe(true);
    }
  });
  test("a resumed turn keeps a second call when completion shares its stdout chunk", async () => {
    const child = peer();
    const first = idsOf(await child.run());
    const resumed = await child.run(request(lifetime, first), {}, event => {
      if (event.type === "heartbeat") child.send(call(2), { method: "thread/tokenUsage/updated", params: {
        threadId: "thread", turnId: "turn", tokenUsage: { total: { inputTokens: 300, outputTokens: 60 }, last: { inputTokens: 30, outputTokens: 6 } },
      } }, terminal());
    });
    const second = idsOf(resumed);
    expect(second).toHaveLength(1);
    expect(await child.run(request(lifetime, second))).toEqual([{ type: "done", usage: { inputTokens: 300, outputTokens: 60 } }]);
    expect(child.results().map(frame => frame.id)).toEqual([1, 2]);
  });
  test("early, mismatched, undeclared and duplicate calls receive failed contentItems replies", async () => {
    const child = peer([call(1), call(2, { turnId: "other" }), call(3, { tool: "unknown" }),
      call(4, { callId: "private-1" })], true, [call(5, { turnId: "other" }), call(6)]);
    const ids = idsOf(await child.run());
    expect(ids).toHaveLength(2);
    expect(child.results()).toEqual([5, 2, 3, 4].map(id => ({ id, result: { contentItems: [], success: false } })));
    child.send(terminal());
    expect(await child.run(request(lifetime, ids))).toEqual([{ type: "done" }]);
    expect(child.results().slice(-2).map(frame => frame.id)).toEqual([6, 1]);
    const before = peer([], true, [call(7), terminal()]);
    const early = idsOf(await before.run());
    expect(early).toHaveLength(1);
    expect(await before.run(request(lifetime, early))).toEqual([{ type: "done" }]);
  });
  test("a transport failure retires a parked workspace and rejects a later claim", async () => {
    const child = peer();
    const ids = idsOf(await child.run());
    expect(readdirSync(spaces)).toHaveLength(1);
    child.stdin.emit("error", new Error("lost pipe"));
    expect(child.interrupts()).toHaveLength(1);
    const { invocation, result } = continuation(ids[0]!);
    refused(await child.run(responses([invocation, result, { role: "developer", content: "retry" }])));
    refused(await child.run(request(lifetime, ids)));
    expect(child.results()).toHaveLength(0);
    await child.removed;
    expect(readdirSync(spaces)).toEqual([]);
  });
  test("a new message following current results cannot start another child", async () => {
    const child = peer();
    const { invocation, result, user } = continuation(idsOf(await child.run())[0]!);
    const next = peer([terminal()]);
    refused(await next.run(responses([invocation, result, user])));
    expect(next.spawns()).toBe(0);
    expect(child.results()).toHaveLength(0);
    child.send(terminal());
    expect(await child.run(responses([invocation, result]))).toEqual([{ type: "done" }]);
    expect(child.results()).toHaveLength(1);
    expect(await next.run(responses([invocation, result, { role: "assistant", content: "finished" }, user]))).toEqual([{ type: "done" }]);
    expect(next.spawns()).toBe(1);
  });
  test("a consumed result immediately followed by a new user message starts a fresh turn", async () => {
    const child = peer();
    const { invocation, result, user } = continuation(idsOf(await child.run())[0]!);
    child.send(terminal());
    expect(await child.run(responses([invocation, result]))).toEqual([{ type: "done" }]);
    const developer = { ...user, role: "developer" };
    refused(await child.run(responses([result, developer])));
    refused(await child.run(responses([invocation, result])));
    refused(await child.run({ ...responses([invocation, result, developer]), _currentInputMessageStart: 1 }));
    for (const task of [user, developer]) {
      const next = peer([terminal()]);
      const history = responses([{ role: "user", content: "question".repeat(12500) }, invocation, { ...result, output: "found".repeat(40000) }, task]);
      expect(await next.run(history)).toEqual([{ type: "done" }]);
      expect(next.spawns()).toBe(1);
      const input = next.frames.find(frame => frame.method === "turn/start")!.params.input;
      expect(input[0].text).toContain("found");
      expect(input[0].text).toContain(task.content);
      if (task === developer) expect(input[0].text).toContain("question");
    }
  });
  test("a consumed image result is native image history on the next user turn", async () => {
    const child = peer();
    const { invocation, result, user } = continuation(idsOf(await child.run())[0]!);
    const output = { ...result, output: [{ type: "input_image", image_url: png }] };
    child.send(terminal());
    expect(await child.run(responses([invocation, output]))).toEqual([{ type: "done" }]);
    const history = responses([invocation, output, user]);
    const next = peer([terminal()]);
    expect(await next.run(history)).toEqual([{ type: "done" }]);
    expect(next.frames.find(frame => frame.method === "turn/start")!.params.input).toMatchObject([
      { type: "text" }, { type: "image", url: png }, { type: "text" },
    ]);
    const textOnly = peer([terminal()]);
    textOnly.catalog(id => textOnly.send({ id, result: {
      data: [{ id: "gpt-5.4", model: "gpt-5.4", inputModalities: ["text"] }],
    } }));
    expect(await textOnly.run(history)).toMatchObject([{ type: "error", status: 400, code: "unsupported_input_modality" }]);
    expect(textOnly.frames.some(frame => frame.method === "turn/start")).toBe(false);
    const foreign = responses([{ ...invocation, call_id: "old" }, { ...output, call_id: "old" }]);
    expect(buildCodexTurnPlan(foreign).params.input).toContainEqual({ type: "image", url: png });
    const invalid = responses([invocation, { ...result, output: [{ type: "input_image", image_url: "file:///photo" }] }, user]);
    expect(() => buildCodexTurnPlan(invalid)).toThrow();
  });
  test("replaying a consumed image with a promoted reply sends only the new result", async () => {
    const child = peer();
    const first = continuation(idsOf(await child.run())[0]!);
    const image = { ...first.result, output: [{ type: "input_image", image_url: png }] };
    child.send(call(2), terminal());
    const next = continuation(idsOf(await child.run(responses([first.invocation, image])))[0]!);
    const replay = responses([first.invocation, image, next.invocation, next.result]);
    expect(await child.run(replay)).toEqual([{ type: "done" }]);
    expect(child.results().map(frame => frame.id)).toEqual([1, 2]);
    expect(child.results()[1]!.result.contentItems).toEqual([{ type: "inputText", text: "found" }]);
    expect(child.frames.filter(frame => frame.method === "model/list")).toHaveLength(1);
  });
  test("live custody refuses a non-trailing pending result even without a later assistant", async () => {
    const child = peer();
    const { invocation, result, user } = continuation(idsOf(await child.run())[0]!);
    const mixed = responses([invocation, result, user]);
    expect(dynamicToolsFor(mixed)?.results.size).toBe(0);
    const next = peer([terminal()]);
    expect(await next.run(mixed)).toMatchObject([{ type: "error", status: 400, message: MIXED_INPUT_REFUSAL }]);
    expect(next.spawns()).toBe(0);
    expect(child.results()).toHaveLength(0);
    child.send(terminal());
    expect(await child.run(responses([invocation, result]))).toEqual([{ type: "done" }]);
  });
  test("conversation input between the echoed call and its result cannot consume the batch", async () => {
    const child = peer();
    const { invocation, result, user } = continuation(idsOf(await child.run())[0]!);
    child.send(terminal());
    refused(await child.run(responses([invocation, user, result])));
    refused(await child.run(responses([invocation, { role: "assistant", content: "new text" }, result])));
    expect(child.results()).toHaveLength(0);
    expect(child.spawns()).toBe(1);
    expect(await child.run(responses([{ role: "user", content: "look up" }, invocation, result])))
      .toEqual([{ type: "done" }]);
    expect(child.results()).toHaveLength(1);
  });
  test("a changed conversation prefix cannot masquerade as replayed history without an echoed call", async () => {
    const child = peer();
    const { result, user } = continuation(idsOf(await child.run())[0]!);
    child.send(terminal());
    refused(await child.run(responses([user, result])));
    expect(child.results()).toHaveLength(0);
    expect(await child.run(responses([result]))).toEqual([{ type: "done" }]);
  });
  test("admits an owned function catalog and refuses missing or revoked ownership", () => {
    const lifetime = new AbortController();
    const parsed = request(lifetime);
    expect(buildCodexTurnPlan(parsed).tools?.specs).toEqual([
      { type: "function", name: tool.name, description: tool.description, inputSchema: tool.parameters },
    ]);
    expect(() => buildCodexTurnPlan({ ...parsed, _acpResumeOwner: undefined })).toThrow();
    lifetime.abort();
    expect(() => buildCodexTurnPlan(parsed)).toThrow();
  });
  test("requires explicit CLI isolation before turn/start, including on an older CLI", async () => {
    for (const isolation of [false, "missing", "reject", "true"]) {
      const child = peer([], isolation);
      refused(await child.run());
      expect(child.frames.some(f => f.method === "turn/start")).toBe(false);
      expect(child.stdin.writableEnded).toBe(true);
      expect(readdirSync(spaces)).toEqual([]);
    }
  });
  test("checks every call before admission, keeps RPC ids private and rejects reserved declarations", async () => {
    for (const name of ["", "bad.name", "mcpThing", "MCP__x", "exec_command", "apply_patch", "image_gen", "computer_use_preview", "video_read", "x_search", "x".repeat(129)]) {
      const parsed = request(lifetime);
      parsed.context.tools = [{ ...tool, name }];
      expect(() => buildCodexTurnPlan(parsed)).toThrow();
    }
    const invalid = [
      { threadId: "other" }, { turnId: "other" }, { callId: " " }, { namespace: "tools" },
      { tool: "foreign" }, { tool: "shell" }, { tool: "mcp__host" }, { arguments: undefined },
      { arguments: { x: "한".repeat(90_000) } },
    ];
    const child = peer([...invalid.map((fields, i) => call(i + 10, fields)), call(1)]);
    const events = await child.run();
    expect(child.frames[0]?.params.capabilities.experimentalApi).toBe(true);
    expect(child.frames.find(f => f.method === "thread/start")?.params).toMatchObject({
      isolatedDynamicTools: true, environments: [], baseInstructions: "", developerInstructions: "",
      ephemeral: true, dynamicTools: [{ type: "function", name: "lookup", inputSchema: tool.parameters }],
    });
    expect(child.results()).toEqual(invalid.map((_, i) => ({
      id: i + 10, result: { success: false, contentItems: [] },
    })));
    expect(idsOf(events)).toHaveLength(1);
    expect(idsOf(events)[0]).toMatch(/^ocx_cas_[a-f0-9]{32}$/);
    expect(JSON.stringify(events)).not.toContain("private-");
    expect(events.slice(1)).toEqual([{ type: "tool_call_delta", arguments: '{"id":1}' }, { type: "tool_call_end" }, { type: "done" }]);
    child.send(call(20, { turnId: "wrong" }));
    expect(child.results().at(-1)?.result).toEqual({ contentItems: [], success: false });
    lifetime.abort();
    expect(child.interrupts()).toHaveLength(1);
  });
  test("exact batch and D8 binding survive mismatches and allow just one racing claim", async () => {
    const auth = join(selectCodexAppServerProfile("first", { configDir }).codexHome, "auth.json");
    writeFileSync(auth, JSON.stringify({ auth_mode: "chatgpt" }));
    const child = peer([call(1), call(2)]);
    const ids = idsOf(await child.run());
    expect(new Set(ids).size).toBe(2);
    const bad = "ocx_cas_" + "0".repeat(32);
    const mismatches = [[ids[0]!], [ids[0]!, ids[0]!], [ids[0]!, bad], [...ids, bad], ["foreign"]];
    for (const wrong of mismatches) refused(await child.run(request(lifetime, wrong)));
    const parsed = request(lifetime, ids);
    refused(await child.run({ ...parsed, _acpResumeOwner: { key: "other", signal: lifetime.signal } }));
    refused(await child.run({ ...parsed, _acpResumeOwner: undefined }));
    refused(await child.run({ ...parsed, modelId: "other" }));
    refused(await child.run({ ...parsed, context: { ...parsed.context, systemPrompt: ["changed"] } }));
    refused(await child.run({ ...parsed, context: { ...parsed.context, tools: [{ ...tool, description: "changed" }] } }));
    selectCodexAppServerProfile("second", { configDir });
    refused(await child.run(parsed));
    selectCodexAppServerProfile("first", { configDir });
    expect(await child.run(parsed, { policyRoute: true })).toMatchObject([{ type: "error", status: 403, retryable: false }]);
    writeFileSync(auth, JSON.stringify({ auth_mode: "apikey" }));
    refused(await child.run(parsed, { policyRoute: true }));
    writeFileSync(auth, JSON.stringify({ auth_mode: "chatgpt" }));
    expect(child.results()).toHaveLength(0);
    const note = "<recalled_memories>use the record</recalled_memories>";
    parsed.context.messages.splice(2, 0, ...[note, "next"].map(content => ({ role: "developer" as const, content, timestamp: 1 })));
    const [winner, loser] = await Promise.all([
      child.run(parsed), child.run(parsed), Promise.resolve().then(() => child.send(terminal())),
    ]);
    expect(winner).toEqual([{ type: "done" }]);
    refused(loser);
    expect(child.results()[1]!.result.contentItems).toEqual([
      { type: "inputText", text: "found" }, { type: "inputText", text: "[context note] " + note + "\nnext" },
    ]);
    refused(await child.run(parsed));
    expect(child.results().map(f => f.id)).toEqual([1, 2]);
    expect(child.spawns()).toBe(1);
    expect(readdirSync(spaces)).toEqual([]);
  });
  test("promotes queued calls before buffered completion and reparks for a second resume", async () => {
    const child = peer();
    const first = idsOf(await child.run());
    child.send(call(2), call(3), terminal());
    const second = idsOf(await child.run(request(lifetime, first)));
    expect(second).toHaveLength(2);
    expect(second).not.toContain(first[0]);
    expect(child.results().map(f => f.id)).toEqual([1]);
    refused(await child.run(request(lifetime, first)));
    expect(await child.run(request(lifetime, second.reverse()))).toEqual([{ type: "done" }]);
    expect(child.results().map(f => f.id)).toEqual([1, 2, 3]);
    expect(child.interrupts()).toHaveLength(0);
    expect(child.stdin.writableEnded).toBe(true);
  });
  test("admits reentrant stdout while claiming, then routes active stdout to the next response", async () => {
    const child = peer();
    const first = idsOf(await child.run());
    child.reply(id => { if (id === 1) child.send(call(2)); });
    const next = idsOf(await child.run(request(lifetime, first)));
    expect(next).toHaveLength(1);
    const pending = child.run(request(lifetime, next));
    child.send({ method: "item/agentMessage/delta", params: { threadId: "thread", turnId: "turn", delta: "ok" } }, terminal());
    expect(await pending).toEqual([{ type: "text_delta", text: "ok" }, { type: "done" }]);
  });
  for (const mode of ["timeout", "malformed", "disconnect"] as const) {
    test(`image preflight ${mode} reaps the process, workspace and last slot before settling`, async () => {
      await Promise.all(Array.from({ length: 15 }, () => peer().run()));
      const controller = new AbortController();
      const fixture = join(root, "catalog-child.ts");
      const interrupted = join(root, "interrupted");
      const lookup = join(root, "lookup");
      writeFileSync(fixture, `
        import { createInterface } from "node:readline";
        import { writeFileSync } from "node:fs";
        const send = value => console.log(JSON.stringify(value));
        createInterface({ input: process.stdin }).on("line", line => {
          const { method, id, params } = JSON.parse(line);
          if (method === "initialize") send({ id, result: {} });
          if (method === "config/read") send({ id, result: { config: {} } });
          if (method === "skills/list") send({ id, result: { data: [] } });
          if (method === "thread/start") send({ id, result: { thread: { id: "thread" }, isolatedDynamicTools: true } });
          if (method === "turn/start") {
            send({ id, result: { turn: { id: "turn" } } });
            send(${JSON.stringify(call(1))});
          }
          if (method === "model/list") {
            writeFileSync(${JSON.stringify(lookup)}, "started");
            if (${mode === "disconnect"}) console.error("lookup");
            if (${mode === "malformed"}) send({ id, result: { data: [{}] } });
          }
          if (method === "turn/interrupt") {
            writeFileSync(${JSON.stringify(interrupted)}, JSON.stringify(params));
            send({ id, result: {} });
          }
        });
      `);
      let pid!: number;
      let cwd!: string;
      const adapter = createCodexAppServerAdapter(provider, {
        configDir, resolveBinary: () => process.execPath, turnTimeoutMs: 2_000,
        createWorkspace: () => createCodexAppServerWorkspace(configDir, spaces),
        spawn: (bin, _args, options) => {
          const child = defaultAgyAcpSpawn(bin, [fixture], options);
          pid = child.pid!;
          cwd = options.cwd;
          if (mode === "disconnect") {
            createInterface({ input: child.stderr! }).on("line", line => {
              if (line === "lookup") controller.abort();
            });
          }
          return child;
        },
      });
      const run = async (parsed: OcxParsedRequest, abortSignal?: AbortSignal) => {
        const events: AdapterEvent[] = [];
        await adapter.runTurn!(parsed, { headers: new Headers(), translatorBudget: createTranslatorBudget(), abortSignal },
          event => { if (event.type !== "heartbeat") events.push(event); });
        return events;
      };
      const ids = idsOf(await run(request(lifetime)));
      expect(ids).toHaveLength(1);
      expect(existsSync(cwd)).toBe(true);
      const result = await run(imageReply(ids), controller.signal);
      expect(existsSync(lookup)).toBe(true);
      expect(existsSync(cwd)).toBe(false);
      expect(() => process.kill(pid, 0)).toThrow();
      expect(JSON.parse(readFileSync(interrupted, "utf8"))).toEqual({ threadId: "thread", turnId: "turn" });
      if (mode === "disconnect") expect(result).toEqual([]);
      else expect(result).toMatchObject([{ type: "error", status: 502, code: "codex_app_server_protocol" }]);
      refused(await run(request(lifetime, ids)));
      expect(idsOf(await peer().run())).toHaveLength(1);
    }, 10_000);
  }
  test("disconnecting a stale image lookup leaves a promoted batch claimable", async () => {
    const child = peer();
    const ids = idsOf(await child.run());
    const controller = new AbortController();
    let lookup: number | undefined;
    child.catalog(id => { lookup = id; });
    child.send(call(2), terminal());
    const stale = child.run(imageReply(ids), { abortSignal: controller.signal });
    expect(lookup).toBeDefined();
    refused(await child.run(request(lifetime, ids)));
    child.send({ id: lookup, result: { data: [{ id: "gpt-5.4", model: "gpt-5.4", inputModalities: ["text"] }] } });
    expect(await stale).toMatchObject([{ status: 400, code: "unsupported_input_modality" }]);
    const promoted = idsOf(await child.run(request(lifetime, ids)));
    expect(promoted).toHaveLength(1);
    controller.abort();
    child.send({ id: lookup, result: { data: [{}] } });
    expect(child.interrupts()).toHaveLength(0);
    expect(await child.run(request(lifetime, promoted))).toEqual([{ type: "done" }]);
    expect(child.results().map(frame => frame.id)).toEqual([1, 2]);
  });
  test("a text-only model refuses a result image before claim and accepts a corrected batch", async () => {
    const child = peer([call(1), call(2)]);
    const ids = idsOf(await child.run());
    child.catalog(id => child.send({ id, result: { data: [{ id: "gpt-5.4", model: "gpt-5.4", inputModalities: ["text"] }] } }));
    const parsed = imageReply(ids);
    child.send(terminal());
    const controller = new AbortController();
    expect(await child.run(parsed, { abortSignal: controller.signal }))
      .toMatchObject([{ type: "error", code: "unsupported_input_modality", status: 400 }]);
    controller.abort();
    expect(readdirSync(spaces)).toHaveLength(1);
    expect(child.results()).toHaveLength(0);
    expect(child.interrupts()).toHaveLength(0);
    expect(await child.run(request(lifetime, ids))).toEqual([{ type: "done" }]);
    expect(child.results().map(frame => frame.id)).toEqual([1, 2]);
    expect(child.frames.filter(frame => frame.method === "model/list")).toHaveLength(1);
  });
  test("a delayed image preflight cannot claim a promoted batch after a racing text resume", async () => {
    const child = peer();
    const ids = idsOf(await child.run());
    const lookups: number[] = [];
    child.catalog(id => { lookups.push(id); });
    child.send(call(2), terminal());
    const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");
    const large = "data:image/png;base64," + Buffer.concat([pixel], 3_300_000).toString("base64");
    const slow = child.run(imageReply(ids, large));
    expect(lookups).toHaveLength(1);
    refused(await child.run(request(lifetime, ids)));
    refused(await child.run(imageReply(ids)));
    expect(lookups).toHaveLength(1);
    expect(child.results()).toHaveLength(0);
    child.send({ id: lookups[0], result: { data: [] } });
    const promoted = idsOf(await slow);
    expect(promoted).toHaveLength(1);
    expect(child.results()[0]!.result.contentItems).toEqual([{ type: "inputImage", imageUrl: expect.stringMatching(/^data:image\//) }]);
    expect(child.results()[0]!.result.contentItems[0].imageUrl.length).toBeLessThan(4_194_304);
    expect(child.interrupts()).toHaveLength(0);
    expect(child.results().map(frame => frame.id)).toEqual([1]);
    expect(await child.run(request(lifetime, promoted))).toEqual([{ type: "done" }]);
    expect(child.results().map(frame => frame.id)).toEqual([1, 2]);
  });
  test("validates inline images before consuming a claim and sends exact contentItems to the original RPC", async () => {
    const child = peer();
    const parsed = request(lifetime, idsOf(await child.run()));
    const result = parsed.context.messages.at(-1)!;
    if (result.role !== "toolResult") throw new Error("missing result");
    for (const imageUrl of ["file:///bad", "https://example.test/img", png.replace("png", "jpeg")]) {
      result.content = [{ type: "image", imageUrl }];
      expect(await child.run(parsed)).toMatchObject([{ type: "error", status: 400 }]);
    }
    expect(child.results()).toHaveLength(0);
    result.content = [{ type: "text", text: "photo" }, { type: "image", imageUrl: png }];
    result.isError = true;
    child.send(terminal("failed"));
    expect(await child.run(parsed)).toMatchObject([{ type: "error", status: 502 }]);
    expect(child.results()).toEqual([{ id: 1, result: { success: false, contentItems: [
      { type: "inputText", text: "photo" }, { type: "inputImage", imageUrl: png },
    ] } }]);
  });
  test("a non-retrying error terminates only its own turn during streaming or parking", async () => {
    const failure = (turnId: string, willRetry: boolean) => ({
      method: "error", params: { threadId: "thread", turnId, willRetry, error: { message: "private detail" } },
    });
    for (const [codexErrorInfo, status, code] of [
      ["contextWindowExceeded", 400, "context_length_exceeded"], ["modelNotFound", 404, "model_not_found"],
      ["badRequest", 400, "invalid_request_error"], ["inferenceHookDenied", 403, "permission_denied"],
      [{ httpConnectionFailed: { httpStatusCode: 401 } }, 401, "codex_app_server_auth_required"],
      [{ responseStreamConnectionFailed: { httpStatusCode: 429 } }, 429, "codex_app_server_rate_limited"],
      [{ httpConnectionFailed: { httpStatusCode: 403 } }, 403, "permission_denied"],
    ]) {
      const { method, params } = failure("turn", false);
      const errors = await peer([{ method, params: { ...params, error: { ...params.error, codexErrorInfo } } }]).run();
      expect(errors).toMatchObject([{ type: "error", status, code, retryable: false }]);
      expect(JSON.stringify(errors)).not.toContain("private detail");
    }
    const active = peer([failure("turn", false)]);
    expect(await active.run()).toMatchObject([{ type: "error", status: 502, code: "codex_app_server_protocol" }]);
    const child = peer([failure("turn", true), failure("other", false), call(1)]);
    const ids = idsOf(await child.run());
    expect(ids).toHaveLength(1);
    child.send(failure("turn", false));
    const events = await child.run(request(lifetime, ids));
    expect(events).toMatchObject([{ type: "error", status: 502, code: "codex_app_server_protocol" }]);
    expect(JSON.stringify(events)).not.toContain("private detail");
    expect(readdirSync(spaces)).toEqual([]);
  });
  test("a failed result write closes the claim with 502 and cannot be replayed", async () => {
    const child = peer([call(1), call(2)]);
    const parsed = request(lifetime, idsOf(await child.run()));
    child.reply(() => child.stdin.end());
    expect(await child.run(parsed)).toMatchObject([{ type: "error", status: 502 }]);
    expect(child.results()).toHaveLength(1);
    refused(await child.run(parsed));
    expect(readdirSync(spaces)).toEqual([]);
  });
  test("a delayed pipe failure cannot promote a queued call or commit a success heartbeat", async () => {
    const child = peer();
    const first = idsOf(await child.run());
    child.send(call(2));
    const observed: AdapterEvent[] = [];
    child.stdin._write = (_chunk, _encoding, callback) => queueMicrotask(() => callback(new Error("pipe closed")));
    const result = await child.run(request(lifetime, first), {}, event => observed.push(event));
    expect(result).toMatchObject([{ type: "error", status: 502 }]);
    expect(observed).toEqual(result);
    expect(readdirSync(spaces)).toEqual([]);
  });
  test("cancellation before body delivery interrupts instead of parking, even after producer EOF", async () => {
    const child = peer();
    const delivery = new CodexToolDelivery();
    const ids = idsOf(await child.run(undefined, { onToolResponse: delivery.register }));
    const parsed = request(lifetime, ids);
    refused(await child.run(parsed));
    await delivery.track(new Response("data").body!).cancel();
    expect(child.interrupts()).toHaveLength(1);
    refused(await child.run(parsed));
  });
  test("disconnect during initial emission or after claim interrupts and closes custody", async () => {
    const child = peer();
    const controller = new AbortController();
    const events = await child.run(undefined, { abortSignal: controller.signal }, event => {
      if (event.type === "tool_call_start") controller.abort();
    });
    expect(child.interrupts()).toHaveLength(1);
    refused(await child.run(request(lifetime, idsOf(events))));
    const next = peer();
    const ids = idsOf(await next.run());
    const abort = new AbortController();
    const pending = next.run(request(lifetime, ids), { abortSignal: abort.signal });
    expect(next.results()).toHaveLength(1);
    abort.abort();
    await pending;
    expect(next.interrupts()).toHaveLength(1);
    expect(readdirSync(spaces)).toEqual([]);
  });
  test("owner revocation interrupts a parked turn and a claimed turn without another request", async () => {
    for (const claiming of [false, true]) {
      const controller = new AbortController();
      const child = peer();
      const ids = idsOf(await child.run(request(controller)));
      const parsed = request(controller, ids);
      const pending = claiming ? child.run(parsed) : undefined;
      controller.abort();
      expect(child.interrupts().map(frame => frame.params)).toEqual([{ threadId: "thread", turnId: "turn" }]);
      await pending;
      refused(await child.run(request(lifetime, ids)));
      expect(child.results()).toHaveLength(claiming ? 1 : 0);
    }
  });
  test("late calls during translation stay private until the delivered batch is claimed", async () => {
    const child = peer();
    const delivery = new CodexToolDelivery();
    const ids = idsOf(await child.run(undefined, { onToolResponse: delivery.register }));
    child.send(call(2));
    const first = request(lifetime, ids);
    refused(await child.run(first));
    delivery.translated({ output: ids.map(call_id => ({ type: "function_call", call_id })) });
    const body = delivery.track(new Response("tools").body!);
    expect(await new Response(body).text()).toBe("tools");
    const follow = idsOf(await child.run(first));
    expect(follow).toHaveLength(1);
    expect(follow[0]).not.toBe(ids[0]);
    child.send(terminal());
    expect(await child.run(request(lifetime, follow))).toEqual([{ type: "done" }]);
    expect(child.results().map(frame => frame.id)).toEqual([1, 2]);
  });
  test("restarts the 150 second timer after promotion and ignores the old response signal", async () => {
    jest.useFakeTimers();
    const child = peer([call(1)], true, [], 60_000);
    const abort = new AbortController();
    const beats: AdapterEvent[] = [];
    const first = idsOf(await child.run(undefined, { abortSignal: abort.signal }, event => beats.push(event)));
    const active = child.run(request(lifetime, first), {}, event => beats.push(event));
    await new Promise<void>(resolve => process.nextTick(resolve));
    jest.advanceTimersByTime(30_000);
    expect(beats.filter(event => event.type === "heartbeat" && !event.preflightReady)).toHaveLength(2);
    child.send(call(2));
    const middle = idsOf(await active);
    abort.abort();
    const count = beats.length;
    jest.advanceTimersByTime(149_999);
    expect(beats).toHaveLength(count);
    child.send(call(3));
    const next = idsOf(await child.run(request(lifetime, middle)));
    expect(next).toHaveLength(1);
    jest.advanceTimersByTime(149_999);
    expect(child.interrupts()).toHaveLength(0);
    jest.advanceTimersByTime(1);
    expect(child.interrupts()).toHaveLength(1);
    refused(await child.run(request(lifetime, next)));
  });
  test("bounds late calls at 32 and closes on overflow", async () => {
    const child = peer();
    const ids = idsOf(await child.run());
    for (let i = 0; i < 32; i++) child.send(call(i + 2));
    expect(child.interrupts()).toHaveLength(0);
    child.send(call(34));
    expect(child.interrupts()).toHaveLength(1);
    child.send(call(35));
    expect(child.results().at(-1)?.result).toEqual({ contentItems: [], success: false });
    refused(await child.run(request(lifetime, ids)));
  });
  test("missing turn ids cannot contribute text, reasoning, completed items or usage", async () => {
    const child = peer();
    const ids = idsOf(await child.run());
    const pending = child.run(request(lifetime, ids));
    for (const turnId of [undefined, null, "", "another"]) {
      const params = {
        threadId: "thread", turnId, delta: "wrong", item: { type: "agentMessage", text: "wrong" },
        tokenUsage: { last: { inputTokens: 100, outputTokens: 200 } },
      };
      for (const method of ["item/agentMessage/delta", "item/reasoning/textDelta", "item/completed", "thread/tokenUsage/updated"]) {
        child.send({ method, params });
      }
    }
    child.send(terminal());
    expect(await pending).toEqual([{ type: "done" }]);
  });
  test("concurrent deliveries reserve the last slot before either client can see a call", async () => {
    const parked = Array.from({ length: 15 }, () => peer());
    await Promise.all(parked.map(child => child.run()));
    const contenders = [peer(), peer()];
    const receipts = new Map<number, (ok: boolean) => void>();
    const events = await Promise.all(contenders.map((child, index) => child.run(undefined, {
      onToolResponse: (_, finish) => { receipts.set(index, finish); },
    })));
    expect(events.flatMap(idsOf)).toHaveLength(1);
    expect(receipts.size).toBe(1);
    const [winner, deliver] = [...receipts][0]!;
    expect(events[1 - winner]).toMatchObject([{ type: "error", status: 502 }]);
    expect(contenders[1 - winner]!.interrupts()).toHaveLength(1);
    const child = contenders[winner]!;
    const claim = request(lifetime, idsOf(events[winner]!));
    refused(await child.run(claim));
    deliver(true);
    expect(child.interrupts()).toHaveLength(0);
    child.send(terminal());
    expect(await child.run(claim)).toEqual([{ type: "done" }]);
    expect(child.results()).toHaveLength(1);
    expect(idsOf(await peer().run())).toHaveLength(1);
  });
  test("an aborted delivery frees its reservation without losing a promoted batch", async () => {
    const parked = Array.from({ length: 15 }, () => peer());
    await Promise.all(parked.map(child => child.run()));
    const child = peer();
    const ids = idsOf(await child.run());
    child.send(call(2));
    let finish!: (ok: boolean) => void;
    const next = await child.run(request(lifetime, ids), { onToolResponse: (_, done) => { finish = done; } });
    expect(idsOf(next)).toHaveLength(1);
    expect(await peer().run()).toMatchObject([{ type: "error", status: 502 }]);
    finish(false);
    expect(child.interrupts()).toHaveLength(1);
    expect(idsOf(await peer().run())).toHaveLength(1);
  });
  test("all JSON argument shapes honor the serialized UTF-8 size limit", async () => {
    const args = [null, false, 42, "word", [1, "two"], "x".repeat(256 * 1024 - 2)];
    const child = peer([...args.map((value, i) => call(i + 1, { arguments: value })),
      call(10, { arguments: "x".repeat(256 * 1024 - 1) })]);
    const events = await child.run();
    expect(events.flatMap(event => event.type === "tool_call_delta" ? [event.arguments] : []))
      .toEqual(args.map(value => JSON.stringify(value)));
    expect(child.results()).toEqual([{ id: 10, result: { contentItems: [], success: false } }]);
  });
  test("an early completion cannot settle an unrelated or unidentified dynamic turn", async () => {
    const early = [undefined, "", "foreign"].map(id => ({
      method: "turn/completed", params: { threadId: "thread", turn: { id, status: "completed" } },
    }));
    const child = peer([call(1)], true, early);
    const ids = idsOf(await child.run());
    expect(ids).toHaveLength(1);
    child.send(terminal());
    expect(await child.run(request(lifetime, ids))).toEqual([{ type: "done" }]);
    for (const batch of [[terminal()], [terminal(), ...early], [...early, terminal()]]) {
      expect(await peer([], true, batch).run()).toEqual([{ type: "done" }]);
    }
    expect(await peer([], true, [terminal("failed"), ...early]).run())
      .toMatchObject([{ type: "error", code: "codex_app_server_protocol" }]);
  });
  test("retains text and reasoning across delivery and parking through promotion and terminal", async () => {
    const child = peer();
    let deliver!: (delivered: boolean) => void;
    const first = idsOf(await child.run(undefined, { onToolResponse: (_, done) => { deliver = done; } }));
    const params = { threadId: "thread", turnId: "turn", itemId: "m" };
    child.send({ method: "item/agentMessage/delta", params: { ...params, delta: "late text" } });
    deliver(true);
    child.send({ method: "item/reasoning/textDelta", params: { ...params, delta: "late reasoning" } }, call(2),
      { method: "item/agentMessage/delta", params: { ...params, delta: "after call" } });
    const next = await child.run(request(lifetime, first));
    expect(next.at(-2)).toEqual({ type: "text_delta", text: "after call" });
    expect(next.slice(0, 2)).toEqual([{ type: "text_delta", text: "late text" }, { type: "thinking_delta", thinking: "late reasoning" }]);
    expect(idsOf(next)).toHaveLength(1);
    child.send({ method: "item/agentMessage/delta", params: { ...params, delta: "final" } },
      { method: "item/completed", params: { ...params, item: { id: "m", type: "agentMessage", text: "late textfinal" } } },
      terminal());
    expect(await child.run(request(lifetime, idsOf(next)))).toEqual([{ type: "text_delta", text: "final" }, { type: "done" }]);
  });
  test("global cap refuses a seventeenth park without eviction and shutdown awaits all reaps", async () => {
    const children = Array.from({ length: 16 }, () => peer());
    for (const child of children) expect(idsOf(await child.run())).toHaveLength(1);
    const overflow = peer();
    expect(await overflow.run()).toMatchObject([{ type: "error", status: 502 }]);
    expect(overflow.interrupts()).toHaveLength(1);
    expect(children.every(child => child.interrupts().length === 0)).toBe(true);
    expect(await runOptionalShutdownHooks()).toBe(true);
    expect(children.every(child => child.interrupts().length === 1 && child.stdin.writableEnded)).toBe(true);
    expect(readdirSync(spaces)).toEqual([]);
  });
});
test("keyed HTTP Responses deliver buffered and streamed calls and reap each real child after resume", async () => {
  const previous = [process.env.OPENCODEX_HOME, process.env.OPENCODEX_CODEX_APP_SERVER_BIN];
  const marker = join(root, "child.json");
  const bin = writeFakeCli(join(root, "codex.ts"), `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ pid: process.pid, cwd: process.cwd() }));
const send = frame => console.log(JSON.stringify(frame));
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, result, params } = JSON.parse(line);
  if (method === "initialize" || method === "turn/interrupt") send({ id, result: {} });
  if (method === "config/read") send({ id, result: { config: {} } });
  if (method === "skills/list") send({ id, result: { data: [] } });
  if (method === "model/list") send({ id, result: { data: [{ id: "gpt-5.4", model: "gpt-5.4", inputModalities: ["image"] }] } });
  if (method === "thread/start") send({ id, result: { thread: { id: "thread" }, isolatedDynamicTools: params.isolatedDynamicTools } });
  if (method === "turn/start") {
    send({ id, result: { turn: { id: "turn" } } });
    if (params.input.some(part => part.type === "image" && part.url === ${JSON.stringify(png)})) {
      send({ method: "item/agentMessage/delta", params: { threadId: "thread", turnId: "turn", delta: "replayed image" } });
      send(${JSON.stringify(terminal())});
      return;
    }
    send(${JSON.stringify(call(101))});
  }
  if (id === 101 && result?.contentItems?.[0]?.imageUrl === ${JSON.stringify(png)}) {
    send({ method: "item/agentMessage/delta", params: { threadId: "thread", turnId: "turn", delta: "received image" } });
    send(${JSON.stringify(terminal())});
  }
});
`);
  process.env.OPENCODEX_HOME = configDir;
  process.env.OPENCODEX_CODEX_APP_SERVER_BIN = bin;
  const apiKey = "ocx_data_casresumefixture";
  try {
    saveConfig({
      port: 0, defaultProvider: "codex-app-server", providers: { "codex-app-server": provider },
      apiKeys: [{ id: "cas", name: "cas", key: apiKey, createdAt: "2026-12-15T00:00:00.000Z" }],
    } as unknown as OcxConfig);
    const server = startServer(0);
    try {
      const post = (input: unknown, stream: boolean, thread = "thread-a") => fetch(new URL("/v1/responses", server.url), {
        method: "POST", headers: { "content-type": "application/json", "x-opencodex-api-key": apiKey, "thread-id": thread },
        body: JSON.stringify({ input, stream, model: "codex-app-server/gpt-5.4", tools: [{ type: "function", ...tool }] }),
        signal: AbortSignal.timeout(8_000),
      });
      for (const stream of [false, true, "chat", "developer"] as const) {
        const streaming = stream === true || stream === "developer";
        const first = await post("look up", streaming);
        const body = await first.text();
        expect(first.status).toBe(200);
        const callId = body.match(/ocx_cas_[a-f0-9]{32}/)?.[0];
        expect(callId).toBeDefined();
        const { pid, cwd } = JSON.parse(readFileSync(marker, "utf8"));
        expect(existsSync(cwd)).toBe(true);
        const input = [
          { type: "function_call", name: "lookup", call_id: callId, arguments: '{"id":101}' },
          { type: "function_call_output", call_id: callId, output: [{ type: "input_image", image_url: png }] },
        ];
        const note = { type: "message", role: "developer", content: "plain reminder" };
        const invalid = await post([...input, { ...note, content: [{ type: "localImage" }] }], streaming);
        expect(await invalid.text()).toContain("unsupported_input_modality");
        expect(invalid.status).toBe(400);
        const wrong = await post(input, streaming, "different");
        expect(await wrong.text()).toContain("unsupported_capability");
        expect(wrong.status).toBe(400);
        const followUp = { role: "user", content: "another task" };
        for (const mixed of [[...input, followUp], [input[0], followUp, input[1]]]) {
          const rejected = await post(mixed, streaming);
          expect(await rejected.text()).toContain("unsupported_capability");
          expect(rejected.status).toBe(400);
          expect(JSON.parse(readFileSync(marker, "utf8")).pid).toBe(pid);
        }
        const resumed = stream !== "chat" ? await post([...input, note], streaming) : await fetch(new URL("/v1/chat/completions", server.url), {
          method: "POST", headers: { "content-type": "application/json", "x-opencodex-api-key": apiKey, "thread-id": "thread-a" },
          body: JSON.stringify({ model: "codex-app-server/gpt-5.4", tools: [{ type: "function", function: tool }], messages: [
            { role: "assistant", tool_calls: [{ id: callId, type: "function", function: { name: tool.name, arguments: '{"id":101}' } }] },
            { role: "tool", tool_call_id: callId, content: [{ type: "image_url", image_url: { url: png } }] },
          ] }), signal: AbortSignal.timeout(8_000),
        });
        expect(await resumed.text()).toContain("received image");
        expect(resumed.status).toBe(200);
        expect(existsSync(cwd)).toBe(false);
        expect(() => process.kill(pid, 0)).toThrow();
        const fresh = await post([...input, stream === "developer" ? { ...followUp, role: "developer" } : followUp], streaming);
        expect(await fresh.text()).toContain("replayed image");
        expect(fresh.status).toBe(200);
        const replacement = JSON.parse(readFileSync(marker, "utf8"));
        expect(replacement.pid).not.toBe(pid);
        expect(existsSync(replacement.cwd)).toBe(false);
      }
    } finally {
      await server.stop(true);
    }
  } finally {
    for (const [i, name] of ["OPENCODEX_HOME", "OPENCODEX_CODEX_APP_SERVER_BIN"].entries()) {
      if (previous[i] === undefined) delete process.env[name];
      else process.env[name] = previous[i];
    }
  }
}, 25_000);
