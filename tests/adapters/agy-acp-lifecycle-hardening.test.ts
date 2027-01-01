import { describe, expect, test } from "bun:test";
import { classifyFrame } from "../../src/adapters/agy-acp/acp";
import { errorCode, modelOption, OFFERED, parsed, run, script, terminal } from "../fixtures/agy-acp/harness";
import { useAgyDefaultHome } from "../helpers/agy-default-home";
import { clearKeptSessionsForTests } from "../../src/adapters/agy-acp/adapter";
import { createTurnWorkspace } from "../../src/adapters/agy-acp/process";
import { isProxyError, proxyErrorCode } from "../../src/lib/client-error-body";
import { createRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import { localAgentUnavailableResponse } from "../../src/server/responses/local-agent-failure";
import { chatUserAudioAdapter, inputMediaRefusal } from "../../src/adapters/input-media-guard";
import type { AcpToolBridge } from "../../src/adapters/acp-core/parked-mcp";
import type { OcxMessage } from "../../src/types";

useAgyDefaultHome();

describe("headless authentication", () => {
  test("sanitizes error frames and recognizes only the bounded auth prefix", () => {
    const classify = (code: number, message: string) => classifyFrame({ id: 1, error: { code, message, secret: "private" } });
    expect(classify(-32603, "No browser is available here: private")).toEqual({ kind: "response", id: 1, error: { code: -32603, signInRequired: true } });
    expect(classify(-32603, "other No browser is available here")).toEqual({ kind: "response", id: 1, error: { code: -32603 } });
    expect(classify(-32602, "No browser is available here")).toEqual({ kind: "response", id: 1, error: { code: -32602 } });
  });
  for (const phase of ["initialize", "session/new", "session/set_config_option", "session/prompt"]) {
    test(`maps headless authentication during ${phase}`, async () => {
      const h = await run(script((frame, api) => {
        if (frame.method !== phase) return;
        api.error(frame.id, -32603, "No browser is available here: private");
        return true;
      }), { ...(phase === "session/set_config_option" ? { parsed: parsed({}, "low") } : {}) });
      expect(errorCode(h)).toBe("agy_login_required");
      expect(JSON.stringify(terminal(h))).not.toContain("private");
    });
  }
  test("plain internal error remains a protocol error", async () => {
    const h = await run(script((frame, api) => { if (frame.method === "initialize") { api.error(frame.id, -32603, "private"); return true; } }));
    expect(errorCode(h)).toBe("agy_acp_protocol");
    const invalid = await run(script((frame, api) => {
      if (frame.method !== "initialize") return;
      api.error(frame.id, -32602, "Invalid params: connection reset");
      return true;
    }), { sendAccounting: { sendBudget: createRequestExecutionBudget() } });
    expect(invalid.spawned).toBe(1);
    expect(errorCode(invalid)).toBe("agy_acp_protocol");
  });
});

test("harness failure interrupts the turn without exposing stderr", async () => {
  let reaped = 0;
  const h = await run(script((frame, api) => {
    if (frame.method !== "session/prompt") return;
    api.stderr("E1234 12:34:56.789 42 server.py:12] Agent connection lost for session private\n");
    return true;
  }), { deps: { reap: async () => { reaped++; } } });
  expect(errorCode(h)).toBe("agy_acp_harness_failed");
  expect(JSON.stringify(terminal(h))).not.toContain("private");
  expect(reaped).toBe(1);
});

test("caller abort waits for the cancelled prompt to settle before reaping", async () => {
  const controller = new AbortController();
  let reapedAt = 0;
  let repliedAt = 0;
  let promptId: unknown;
  const h = await run(script((frame, api) => {
    if (frame.method === "session/prompt") { promptId = frame.id; setTimeout(() => controller.abort(), 0); return true; }
    if (frame.method === "session/cancel") { setTimeout(() => { repliedAt = Date.now(); api.reply(promptId, { stopReason: "cancelled" }); }, 30); return true; }
  }), { abort: controller, deps: { reap: async () => { reapedAt = Date.now(); } } });
  expect(h.sent.map(frame => frame.method)).toContain("session/cancel");
  expect(repliedAt).toBeGreaterThan(0);
  expect(reapedAt).toBeGreaterThanOrEqual(repliedAt);
});

test("caller abort bounds the cancellation wait when the child never replies", async () => {
  const controller = new AbortController();
  let abortedAt = 0;
  let reapedAt = 0;
  await run(script((frame) => {
    if (frame.method === "session/prompt") { setTimeout(() => { abortedAt = Date.now(); controller.abort(); }, 0); return true; }
    if (frame.method === "session/cancel") return true;
  }), { abort: controller, deps: { reap: async () => { reapedAt = Date.now(); } } });
  expect(reapedAt - abortedAt).toBeGreaterThanOrEqual(1400);
  expect(reapedAt - abortedAt).toBeLessThan(2200);
});

test("shutdown fallback kills only tracked process groups and forgets reaped children", async () => {
  const { createAgyProcessRegistry } = await import("../../src/adapters/agy-acp/shutdown");
  const killed: number[] = [];
  const registry = createAgyProcessRegistry(pid => killed.push(pid));
  const first = registry.track(101);
  registry.track(202);
  first();
  registry.killAll();
  expect(killed).toEqual([202]);
});

for (const trigger of ["internal error", "stderr", "timeout", "abort"] as const) {
  test(`poisoned retained child is not reused after ${trigger}`, async () => {
    const controller = new AbortController();
    let prompts = 0;
    let reaped = 0;
    try {
      const first = await run(script((frame, api) => {
        if (frame.method === "session/cancel") { api.exit(0); return true; }
        if (frame.method !== "session/prompt" || ++prompts === 1) return;
        if (trigger === "internal error") api.error(frame.id, -32603, "private");
        if (trigger === "stderr") api.stderr("E1234 12:34:56.789 1 server.py:1] Agent connection lost for session private\n");
        if (trigger === "abort") setTimeout(() => controller.abort(), 0);
        return true;
      }, { resume: true }));
      expect(errorCode(first)).toBeUndefined();
      const next = parsed();
      next.context.messages = [{ role: "user", content: "hi there" }, { role: "assistant", content: [{ type: "text", text: "hello" }] }, { role: "user", content: "next" }];
      const failed = await run(script(), { parsed: next, abort: controller, deps: { turnTimeoutMs: 30, reap: async () => { reaped++; } } });
      expect(failed.spawned).toBe(0);
      expect(reaped).toBe(1);
      const after = await run(script(undefined, { resume: true }), { parsed: next });
      expect(after.spawned).toBe(1);
    } finally { clearKeptSessionsForTests(); }
  });
}

test("idle harness failure reaps a retained child and forces a cold resume", async () => {
  let child: import("../fixtures/agy-acp/harness").FakeChild | undefined;
  let reaped = 0;
  try {
    await run(script(undefined, { resume: true }), { beforeRun: value => { child = value; }, deps: { reap: async () => { reaped++; } } });
    child!.stderr.write("W1234 12:34:56.789 1 server.py:1] Failed to rebuild agent for session private\n");
    expect(reaped).toBe(1);
    const next = parsed();
    next.context.messages = [{ role: "user", content: "hi there" }, { role: "assistant", content: [{ type: "text", text: "hello" }] }, { role: "user", content: "next" }];
    const after = await run(script(undefined, { resume: true }), { parsed: next });
    expect(after.spawned).toBe(1);
    expect(after.sent.map(frame => frame.method)).toContain("session/resume");
  } finally { clearKeptSessionsForTests(); }
});

test("harness failure during tool cancellation stops settlement and fails the turn", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { removeTreeWithRetry } = await import("../helpers/remove-tree");
  const home = mkdtempSync(join(tmpdir(), "agy-settle-"));
  const request = parsed();
  request.context.tools = [{ name: "read_fixture", description: "Read a fixture", parameters: { type: "object", properties: {} } }];
  const start = Date.now();
  const h = await run(script((frame, api) => {
    if (frame.method === "session/prompt") {
      api.notify({ sessionUpdate: "tool_call", toolCallId: "call-1", name: "mcp_opencodex_read_fixture", rawInput: {} });
      return true;
    }
    if (frame.method === "session/cancel") {
      setTimeout(() => api.stderr("E1234 12:34:56.789 1 server.py:1] Agent connection lost for session private\n"), 10);
      return true;
    }
  }, { resume: true }), { parsed: request, deps: { createWorkspace: () => createTurnWorkspace(home) } });
  await removeTreeWithRetry(home);
  expect(errorCode(h)).toBe("agy_acp_harness_failed");
  expect(Date.now() - start).toBeLessThan(1000);
});
test("caller abort during tool cancellation settlement tears down at once", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { removeTreeWithRetry } = await import("../helpers/remove-tree");
  const home = mkdtempSync(join(tmpdir(), "agy-settle-abort-"));
  const request = parsed();
  request.context.tools = [{ name: "read_fixture", description: "Read a fixture", parameters: { type: "object", properties: {} } }];
  const controller = new AbortController();
  let abortedAt = 0;
  let reapedAt = 0;
  const h = await run(script((frame, api) => {
    if (frame.method === "session/prompt") {
      api.notify({ sessionUpdate: "tool_call", toolCallId: "call-1", name: "mcp_opencodex_read_fixture", rawInput: {} });
      return true;
    }
    if (frame.method === "session/cancel") {
      setTimeout(() => { abortedAt = Date.now(); controller.abort(); }, 10);
      return true;
    }
  }, { resume: true }), { parsed: request, abort: controller, deps: { createWorkspace: () => createTurnWorkspace(home), reap: async () => { reapedAt = Date.now(); } } });
  await removeTreeWithRetry(home);
  expect(abortedAt).toBeGreaterThan(0);
  expect(reapedAt - abortedAt).toBeLessThan(500);
  expect(h.events.some(event => event.type === "tool_call_start")).toBe(false);
});

test("the exit fallback signals a tree only while its leader has not exited", async () => {
  const { EventEmitter } = await import("node:events");
  const { createAgyProcessRegistry, trackAgyChild } = await import("../../src/adapters/agy-acp/shutdown");
  const killed: number[] = [];
  const registry = createAgyProcessRegistry(pid => killed.push(pid));
  const live = Object.assign(new EventEmitter(), { pid: 303 });
  const exited = Object.assign(new EventEmitter(), { pid: 404 });
  trackAgyChild(live, registry);
  trackAgyChild(exited, registry);
  // An unconfirmed reap leaves the id tracked; the leader's exit is what releases it.
  exited.emit("exit", null, "SIGKILL");
  registry.killAll();
  expect(killed).toEqual([303]);
});

test("a confirmed reap stops tracking at once", async () => {
  const { EventEmitter } = await import("node:events");
  const { createAgyProcessRegistry, trackAgyChild } = await import("../../src/adapters/agy-acp/shutdown");
  const killed: number[] = [];
  const registry = createAgyProcessRegistry(pid => killed.push(pid));
  trackAgyChild(Object.assign(new EventEmitter(), { pid: 505 }), registry)();
  registry.killAll();
  expect(killed).toEqual([]);
});

test("AGY retries a transient handshake once before spending the first send", async () => {
  const sendBudget = createRequestExecutionBudget();
  let attempts = 0;
  let reaped = 0;
  const sends: number[] = [];
  const h = await run(script((frame, api) => {
    if (frame.method !== "initialize" || ++attempts > 1) return;
    api.error(frame.id, -32603, "HTTP/2 GOAWAY received");
    return true;
  }), { deps: { reap: async () => { reaped++; } }, sendAccounting: { sendBudget, onPhysicalSend: s => sends.push(s.ordinal) } });
  expect(terminal(h)).toEqual([{ type: "done" }]);
  expect([h.spawned, reaped, sendBudget.used]).toEqual([2, 2, 1]);
  expect(sends).toEqual([1]);
});

test("persistent AGY handshake drops have fixed 503 retry advice without a send", async () => {
  const sendBudget = createRequestExecutionBudget();
  const h = await run(script((frame, api) => {
    if (frame.method !== "session/new") return;
    api.error(frame.id, -32603, "HTTP/2 GOAWAY received private");
    return true;
  }), { sendAccounting: { sendBudget } });
  expect([h.spawned, sendBudget.used]).toEqual([2, 0]);
  const failure = terminal(h)[0];
  if (failure?.type !== "error") throw new Error("Expected a startup error");
  expect(failure).toMatchObject({ status: 503, code: "agy_acp_unavailable", retryAfterSeconds: 3 });
  expect(isProxyError(failure)).toBe(true);
  expect(proxyErrorCode(failure)).toBe("agy_acp_unavailable");
  expect(failure.message).not.toContain("private");
  const response = localAgentUnavailableResponse({
    stream: (async function* () { yield failure; })(), empty: false, error: failure, replayUnsafe: false,
  }, "agy-acp", {});
  expect([response?.status, response?.headers.get("retry-after")]).toEqual([503, "3"]);
});

test("AGY abort interrupts transient startup backoff without retrying", async () => {
  const abort = new AbortController();
  const h = await run(script((frame, api) => {
    if (frame.method !== "initialize") return;
    api.error(frame.id, -32603, "HTTP/2 GOAWAY received");
    setTimeout(() => abort.abort(), 20);
    return true;
  }), { abort, sendAccounting: { sendBudget: createRequestExecutionBudget() } });
  expect(h.spawned).toBe(1);
  expect(terminal(h)).toEqual([]);
});

test("AGY forwards audio only for an advertised prompt capability", async () => {
  const route = { provider: { adapter: "agy-acp", baseUrl: "https://agent.example" }, modelId: "gemini" };
  expect(chatUserAudioAdapter(route, false)).toBe("agy-acp");
  expect(chatUserAudioAdapter(route, true)).toBeUndefined();
  for (const audio of [false, true]) {
    const request = parsed();
    request._rawBody = { input: [{ role: "user", content: [{ type: "input_audio", audio_url: "data:audio/wav;base64,UklGRg==" }] }] };
    expect(inputMediaRefusal(request, "agy-acp")).toBeUndefined();
    request.context.messages = [{ role: "user", timestamp: 0, content: [{ type: "audio", format: "wav", data: "UklGRg==", text: "[audio]" }] }];
    const h = await run(script((frame, api) => {
      if (frame.method !== "initialize") return;
      api.reply(frame.id, { protocolVersion: 1, agentCapabilities: { promptCapabilities: { audio } } });
      return true;
    }), { parsed: request });
    const prompt = h.sent.find(f => f.method === "session/prompt");
    if (audio) expect(prompt?.params.prompt).toContainEqual({ type: "audio", data: "UklGRg==", mimeType: "audio/wav" });
    else {
      expect(terminal(h)).toMatchObject([{ status: 400, code: "unsupported_input_modality" }]);
      expect(prompt).toBeUndefined();
    }
  }
});

const readTool = { name: "read_fixture", description: "Read a fixture", parameters: { type: "object", properties: {} } };

function httpToolsRequest() {
  const request = parsed({ _acpResumeOwner: { key: "http-tool-owner", signal: new AbortController().signal } });
  request.context.tools = [readTool];
  return request;
}

async function callReadTools(server: AcpToolBridge["mcpServer"]) {
  const response = await fetch(server.url, {
    method: "POST",
    headers: { authorization: server.headers[0]!.value, accept: "text/event-stream", "content-type": "application/json" },
    body: JSON.stringify([1, 2].map(id => ({
      jsonrpc: "2.0", id, method: "tools/call", params: { name: readTool.name, arguments: { index: id, toolSummary: "read" } },
    }))),
  });
  const text = await response.text();
  return text.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
}

test("AGY parks parallel HTTP calls, scopes permissions and continues the original prompt through a developer reminder", async () => {
  const request = httpToolsRequest();
  let server: AcpToolBridge["mcpServer"] | undefined;
  let results: Awaited<ReturnType<typeof callReadTools>> = [];
  let reaped = 0;
  const deps = { createWorkspace: () => createTurnWorkspace(process.cwd()), reap: async () => { reaped++; }, turnTimeoutMs: 2000 };
  const sends: number[] = [];
  const accounting = () => ({ sendBudget: createRequestExecutionBudget(), onPhysicalSend: (send: { ordinal: number }) => sends.push(send.ordinal) });
  try {
    const first = await run(script((frame, api) => {
      if (frame.method === "initialize") {
        api.reply(frame.id, { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, promptCapabilities: { image: true } } });
        return true;
      }
      if (frame.method === "session/new") server = frame.params.mcpServers[0];
      if (frame.method !== "session/prompt" || server?.type !== "http") return;
      const options = [{ kind: "allow_once", optionId: "once" }];
      for (const [id, name] of [[11, "mcp_opencodex_read_fixture"], [12, "read_file"], [13, "mcp_foreign_read_fixture"]] as const) {
        api.request(id, "session/request_permission", { sessionId: "s1", options, toolCall: { name, toolCallId: "id-" + id, rawInput: {} } });
      }
      api.request(14, "session/request_permission", { sessionId: "another", options, toolCall: { name: "mcp_opencodex_read_fixture" } });
      api.request(15, "session/request_permission", { sessionId: "s1", options, toolCall: { name: "call_mcp_tool", rawInput: { ServerName: "other", ToolName: readTool.name } } });
      api.notify({ sessionUpdate: "tool_call", name: "mcp_opencodex_read_fixture", toolCallId: "id-11", rawInput: {} });
      api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "before sk-abc" } });
      api.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Bearer xyz" } });
      void callReadTools(server).then(rows => {
        results = rows;
        api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "defgh " } });
        api.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "uvw12 done." } });
        api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "continued" } });
        api.reply(frame.id, { stopReason: "end_turn" });
      });
      return true;
    }), { parsed: request, deps, sendAccounting: accounting() });
    expect(server?.type).toBe("http");
    expect(terminal(first)).toMatchObject([{ type: "done", stopReason: "tool_use" }]);
    expect(first.sent.filter(f => f.result).map(f => f.result.outcome)).toEqual([
      { outcome: "selected", optionId: "once" }, ...Array.from({ length: 4 }, () => ({ outcome: "cancelled" })),
    ]);
    const calls = first.events.filter(e => e.type === "tool_call_start");
    expect(calls.map(c => c.name)).toEqual([readTool.name, readTool.name]);
    expect(first.events.filter(e => e.type === "tool_call_delta").map(e => JSON.parse(e.arguments))).toEqual([{ index: 1 }, { index: 2 }]);
    expect(reaped).toBe(0);
    const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");
    const chunk = Buffer.alloc(3_200_012, 32);
    chunk.write("tEXtNote\0", 4);
    chunk.writeUInt32BE(chunk.length - 12, 0);
    chunk.writeUInt32BE(Bun.hash.crc32(chunk.subarray(4, -4)) >>> 0, chunk.length - 4);
    const oversized = Buffer.concat([pixel.subarray(0, -12), chunk, pixel.subarray(-12)]).toString("base64");
    const result = (i: number): OcxMessage => ({
      role: "toolResult", toolCallId: calls[i]!.id, toolName: readTool.name, timestamp: 0, isError: false,
      content: i ? [{ type: "image", imageUrl: "data:image/png;base64," + oversized }] : "first result",
    });
    request.context.messages = [...request.context.messages,
      { role: "assistant", timestamp: 0, content: calls.map(({ id, name }) => ({ type: "toolCall", id, name, arguments: {} })) },
      result(0), { role: "developer", timestamp: 1, content: "<recalled_memories>keep note</recalled_memories>" }, result(1)];
    const foreign = { ...request, _acpResumeOwner: { key: request._acpResumeOwner!.key, signal: new AbortController().signal } };
    const separate = await run(script(), { parsed: foreign, deps: { ...deps, reap: async () => {} } });
    expect(separate.spawned).toBe(1);
    expect(results).toEqual([]);
    const delivery = accounting();
    const second = await run(script(), { parsed: request, deps, sendAccounting: delivery });
    expect(delivery.sendBudget.used).toBe(1);
    expect(second.spawned).toBe(0);
    expect(terminal(second)).toEqual([{ type: "done" }]);
    expect(first.events.filter(e => e.type === "text_delta").map(e => e.text).join("")).toBe("before ");
    expect(first.events.filter(e => e.type === "thinking_delta")).toHaveLength(0);
    expect(second.events.filter(e => e.type === "text_delta").map(e => e.text).join("")).toBe("[REDACTED] continued");
    expect(second.events.filter(e => e.type === "thinking_delta").map(e => e.thinking).join("")).toBe("Bearer [REDACTED] done.");
    expect(second.events).toContainEqual({ type: "text_delta", text: "continued" });
    expect(first.sent.filter(f => f.method === "session/prompt")).toHaveLength(1);
    expect(first.sent.some(f => f.method === "session/cancel")).toBe(false);
    expect(sends).toEqual([1, 1]);
    expect(results).toHaveLength(2);
    expect(results.find(r => r.id === 1).result.content[0].text).toBe("first result");
    const screenshot = results.find(r => r.id === 2).result.content[0];
    expect(screenshot).toMatchObject({ type: "image", mimeType: "image/jpeg" });
    expect(screenshot.data.length).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(Buffer.from(screenshot.data, "base64").subarray(0, 2).toString("hex")).toBe("ffd8");
    expect(JSON.stringify(results)).toContain("keep note");
    expect(reaped).toBe(1);
  } finally { clearKeptSessionsForTests(); }
});

test("AGY handles startup EOF once but never replays a dispatched prompt on child exit", async () => {
  const sendBudget = createRequestExecutionBudget();
  let attempts = 0;
  const h = await run(script((frame, api) => {
    if (frame.method === "initialize" && ++attempts === 1) { api.endStdout(); return true; }
    if (frame.method === "session/prompt") { api.exit(1); return true; }
  }), { sendAccounting: { sendBudget } });
  expect([h.spawned, sendBudget.used]).toEqual([2, 1]);
  expect(errorCode(h)).toBe("agy_acp_protocol");
});

test("AGY keeps stdio capture when HTTP is disabled and carries developer notes past a cancelled sibling", async () => {
  const request = httpToolsRequest();
  const before = process.env.OCX_DISABLE_FEATURES;
  const deps = { createWorkspace: () => createTurnWorkspace(process.cwd()), turnTimeoutMs: 2000 };
  let prompt: unknown;
  const call = { sessionUpdate: "tool_call", name: "mcp_opencodex_read_fixture", rawInput: {} };
  try {
    process.env.OCX_DISABLE_FEATURES = "parked-mcp";
    const first = await run(script((frame, api) => {
      if (frame.method === "initialize") {
        api.reply(frame.id, { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: true } } });
        return true;
      }
      if (frame.method === "session/prompt" && !prompt) {
        prompt = frame.id;
        api.notify({ ...call, toolCallId: "a" });
        return true;
      }
      if (frame.method === "session/cancel") {
        api.reply(prompt, { stopReason: "cancelled" });
        api.notify({ ...call, toolCallId: "b", status: "cancelled" });
        return true;
      }
    }), { parsed: request, deps });
    expect(first.sent.find(f => f.method === "session/new")?.params.mcpServers[0].command).toBe(process.execPath);
    const calls = first.events.filter(e => e.type === "tool_call_start");
    expect(calls).toHaveLength(2);
    request.context.messages = [...request.context.messages,
      { role: "assistant", timestamp: 0, content: calls.map(({ id, name }) => ({ type: "toolCall", id, name, arguments: {} })) },
      { role: "toolResult", toolCallId: calls[0]!.id, toolName: readTool.name, content: "first", isError: false, timestamp: 0 },
      { role: "developer", timestamp: 0, content: "<recalled_memories>stdio note</recalled_memories>" },
      { role: "toolResult", toolCallId: calls[1]!.id, toolName: readTool.name, content: "second", isError: false, timestamp: 0 }];
    const next = await run(script(), { parsed: request, deps });
    expect(terminal(next)).toEqual([{ type: "done" }]);
    expect(next.spawned).toBe(0);
    expect(JSON.stringify(first.sent.at(-1)?.params.prompt)).toContain("stdio note");
    const cold = await run(script((frame, api) => {
      if (frame.method === "session/prompt") {
        prompt = frame.id;
        api.notify({ ...call, toolCallId: "cold-a" });
        return true;
      }
      if (frame.method === "session/cancel") {
        api.reply(prompt, { stopReason: "cancelled" });
        setImmediate(() => api.notify({ ...call, toolCallId: "cold-b", status: "cancelled" }));
        return true;
      }
    }), { parsed: httpToolsRequest(), deps });
    expect(cold.events.filter(event => event.type === "tool_call_start")).toHaveLength(2);
    expect(cold.sent.filter(frame => frame.method === "session/cancel")).toHaveLength(1);
  } finally {
    if (before === undefined) delete process.env.OCX_DISABLE_FEATURES;
    else process.env.OCX_DISABLE_FEATURES = before;
    clearKeptSessionsForTests();
  }
});

test("AGY releases parked children on harness loss, owner abort, denied sends and unsupported results", async () => {
  for (const outcome of ["harness", "owner", "budget", "audio", "drift", "rehydrate"] as const) {
    const request = httpToolsRequest();
    const owner = new AbortController();
    request._acpResumeOwner = { key: "tool-owner", signal: owner.signal };
    let reaped = 0;
    let child: import("../fixtures/agy-acp/harness").FakeChild | undefined;
    let server: AcpToolBridge["mcpServer"] | undefined;
    let prompt: unknown;
    let pending: ReturnType<typeof callReadTools> | undefined;
    const deps = { createWorkspace: () => createTurnWorkspace(process.cwd()), reap: async () => { reaped++; }, turnTimeoutMs: 2000 };
    try {
      const first = await run(script((frame, api) => {
        if (frame.method === "initialize") {
          api.reply(frame.id, { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } });
          return true;
        }
        if (frame.method === "session/new") server = frame.params.mcpServers[0];
        if (frame.method === "session/prompt" && !prompt && server?.type === "http") {
          prompt = frame.id;
          if (outcome === "rehydrate") {
            api.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "checking repo" } });
            api.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Please confirm the change." } });
          }
          pending = callReadTools(server);
          return true;
        }
        if (frame.method === "session/cancel") { api.reply(prompt, { stopReason: "cancelled" }); return true; }
      }), { parsed: request, deps, beforeRun: value => { child = value; } });
      const starts = first.events.filter(e => e.type === "tool_call_start");
      expect(starts).toHaveLength(2);
      if (outcome === "rehydrate") expect(first.events).toContainEqual({ type: "text_delta", text: "Please confirm the change." });
      if (outcome === "harness") child!.stderr.write("E1234 12:34:56.789 1 server.py:1] Agent connection lost for session private\n");
      else if (outcome === "owner") owner.abort();
      else {
        request.context.messages = [...request.context.messages,
          { role: "assistant", timestamp: 0, content: starts.map(({ id, name }) => ({ type: "toolCall", id, name, arguments: {} })) },
          ...starts.map(({ id, name }): OcxMessage => ({
            role: "toolResult", toolCallId: id, toolName: name, timestamp: 0, isError: false,
            content: outcome === "audio" ? [{ type: "audio", format: "wav", data: "AAAA", text: "[audio]" }] : "result",
          }))];
        if (outcome === "drift") {
          for (const model of [OFFERED[1]!, request.modelId]) {
            const update = { sessionUpdate: "config_option_update", configOptions: [modelOption(model, OFFERED)] };
            child!.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update } }) + "\n");
          }
        }
        const sendBudget = createRequestExecutionBudget();
        if (outcome === "budget") sendBudget.reserveDispatch = () => ({ allowed: false, reason: "total-exhausted" });
        if (outcome === "rehydrate") request.context.messages.push({ role: "user", content: "new input", timestamp: 0 });
        const deliver = run(script(), { parsed: request, deps, sendAccounting: { sendBudget } });
        if (outcome === "budget") await expect(deliver).rejects.toThrow("budget");
        else {
          const response = await deliver;
          expect(response.spawned).toBe(0);
          if (outcome === "drift") expect(errorCode(response)).toBe("agy_acp_model_switched");
          else if (outcome === "audio") expect(terminal(response)).toMatchObject([{ status: 400, code: "unsupported_input_modality" }]);
          else {
            expect(terminal(response)).toEqual([{ type: "done" }]);
            expect(JSON.stringify(first.sent.at(-1)?.params.prompt)).toContain("new input");
            const thoughts = [...first.events, ...response.events].filter(e => e.type === "thinking_delta");
            expect(thoughts.map(e => e.thinking).join("")).toBe("checking repothinking");
          }
        }
        expect(sendBudget.used).toBe(outcome === "rehydrate" ? 1 : 0);
      }
      expect(reaped).toBe(1);
      const replies = await pending;
      expect(replies).toHaveLength(2);
      expect(replies!.every(row => row.result.isError)).toBe(true);
    } finally { clearKeptSessionsForTests(); }
  }
});
