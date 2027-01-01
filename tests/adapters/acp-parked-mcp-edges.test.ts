import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { request as httpRequest } from "node:http";
import { PassThrough } from "node:stream";
import {
  AcpAccountSwitchError,
  NdjsonLineDecoder,
  acpAgentSupportsHttpMcp,
  acpMcpToolResult,
  acpToolPermissionReply,
  buildPermissionSelectedFrame,
  createAcpAccountSwitchGuard,
  createAcpSessionPool,
  openAcpToolBridge,
  parkAcpTurn,
  releaseAcpLiveChild,
  type AcpLiveChildHandle,
  type AcpParkTurnOptions,
  type AcpParkedCall,
  type AcpResumeOwner,
  type AcpToolBridge,
  type AcpToolBridgeOptions,
} from "../../src/adapters/acp-core";
import { resetOptionalShutdownHooksForTests, runOptionalShutdownHooks } from "../../src/lib/optional-shutdown-hooks";
import type { AdapterEvent, OcxParsedRequest, OcxToolResultMessage } from "../../src/types";
import {
  TOOLS, callsOf, createDriver, followUp, isAlive, newOwner, requestOf, textOf, until, user,
  type AgentStep, type DriverOptions,
} from "../fixtures/acp-parked-mcp/driver";

const drivers: ReturnType<typeof createDriver>[] = [];
const bridges: AcpToolBridge[] = [];
function driver(options: DriverOptions): ReturnType<typeof createDriver> {
  const created = createDriver(options);
  drivers.push(created);
  return created;
}
function bridge(options: Partial<AcpToolBridgeOptions> = {}): AcpToolBridge {
  const created = openAcpToolBridge({ serverName: "opencodex", tools: TOOLS, batchQuietMs: 20, ...options });
  bridges.push(created);
  return created;
}

afterEach(async () => {
  for (const created of drivers.splice(0)) await created.close();
  for (const created of bridges.splice(0)) created.close();
});

function post(target: AcpToolBridge, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<Response> {
  return fetch(target.mcpServer.url, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...Object.fromEntries(target.mcpServer.headers.map(header => [header.name, header.value])),
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
    signal,
  });
}
const rpc = (id: number | string, method: string, params?: unknown) => ({ jsonrpc: "2.0", id, method, params });
const callTool = (id: number | string, name = "read") => rpc(id, "tools/call", { name, arguments: { id } });
const frames = (sse: string): any[] =>
  sse.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });

function collect(target: AcpToolBridge): AcpParkedCall[][] {
  const batches: AcpParkedCall[][] = [];
  target.setBatchHandler(calls => batches.push([...calls]));
  return batches;
}

const ask = () => requestOf([user("go")]);
const readA: AgentStep = { calls: [{ tool: "read", args: { path: "a" } }] };

describe("tool endpoint", () => {
  test("accepts only its own token and Host, and no browser origin", async () => {
    const target = bridge();
    expect((await post(target, rpc(1, "ping"))).status).toBe(200);
    expect((await post(target, rpc(1, "ping"), { Authorization: "Bearer wrong" })).status).toBe(401);
    expect((await fetch(target.mcpServer.url, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await post(target, rpc(1, "ping"), { origin: "http://127.0.0.1" })).status).toBe(403);
    expect((await fetch(new URL("/mcp/other", target.mcpServer.url), { method: "POST" })).status).toBe(401);
    const url = new URL(target.mcpServer.url);
    expect(url.hostname).toBe("127.0.0.1");
    const foreignHost = await new Promise<number | undefined>((resolve, reject) => {
      const outgoing = httpRequest({ host: "127.0.0.1", port: url.port, path: url.pathname, method: "POST", headers: { host: "evil.example" } },
        response => { response.resume(); resolve(response.statusCode); });
      outgoing.on("error", reject);
      outgoing.end();
    });
    expect(foreignHost).toBe(403);
  });

  test("speaks the parts of MCP a tool server needs", async () => {
    const target = bridge();
    const opened = await post(target, rpc(0, "initialize", { protocolVersion: "2025-03-26" }));
    expect(opened.headers.get("mcp-session-id")).toMatch(/^[0-9a-f]{32}$/);
    expect(await opened.json()).toMatchObject({ id: 0, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } } });
    expect(await (await post(target, rpc(1, "initialize", { protocolVersion: "1999-01-01" }))).json())
      .toMatchObject({ result: { protocolVersion: "2025-11-25" } });
    expect((await post(target, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    expect((await post(target, rpc(2, "tools/list"), { Authorization: "Bearer wrong" })).status).toBe(401);
    expect(target.catalogRead()).toBe(false);
    expect(await (await post(target, rpc(2, "tools/list"))).json()).toMatchObject({ result: { tools: TOOLS } });
    expect(target.catalogRead()).toBe(true);
    expect(await (await post(target, rpc(3, "resources/list"))).json()).toMatchObject({ error: { code: -32601 } });
    expect(await (await post(target, callTool(4, "missing"))).json()).toMatchObject({ id: 4, error: { code: -32602 } });
    expect((await post(target, callTool(5), { accept: "application/json" })).status).toBe(406);
    expect((await post(target, rpc(6, "ping"), { "mcp-protocol-version": "2024-01-01" })).status).toBe(400);
    expect((await post(target, "{")).status).toBe(400);
    expect((await post(target, " ".repeat(4 * 1024 * 1024 + 1))).status).toBe(413);
    const headers = { [target.mcpServer.headers[0]!.name]: target.mcpServer.headers[0]!.value };
    expect((await fetch(target.mcpServer.url, { headers })).status).toBe(405);
    expect((await fetch(target.mcpServer.url, { method: "DELETE", headers })).status).toBe(405);
  });

  test("answers a JSON-RPC batch in one stream once each call has its result", async () => {
    const target = bridge();
    const batches = collect(target);
    const response = post(target, [rpc("p", "ping"), callTool("x"), callTool("y", "shell"), callTool("x")]);
    await until(() => batches.length > 0, "batch");
    expect(batches[0]!.map(call => call.name)).toEqual(["read", "shell"]);
    expect(target.answer(new Map([[batches[0]![1]!.callId, text("second")]]))).toEqual({ ok: true });
    expect(target.answer(new Map([[batches[0]![0]!.callId, text("first")]]))).toEqual({ ok: true });
    const replies = frames(await (await response).text());
    expect(replies.map(reply => [reply.id, reply.error?.code ?? reply.result?.content?.[0]?.text ?? "pong"]))
      .toEqual([["p", "pong"], ["x", -32600], ["y", "second"], ["x", "first"]]);
  });

  test("answers all of the given calls or none", async () => {
    const target = bridge();
    const batches = collect(target);
    const response = post(target, callTool(1));
    await until(() => batches.length > 0, "batch");
    const { callId } = batches[0]![0]!;
    expect(target.answer(new Map([[callId, text("a")], ["call_unknown", text("b")]])))
      .toEqual({ ok: false, callId: "call_unknown", reason: "unknown" });
    expect(target.isPending(callId)).toBe(true);
    target.answer(new Map([[callId, text("a")]]));
    expect(frames(await (await response).text())).toMatchObject([{ id: 1, result: text("a") }]);
  });

  test("separates equal request ids of two MCP connections", async () => {
    const target = bridge();
    const batches = collect(target);
    const one = post(target, callTool(1), { "mcp-session-id": "one" });
    const two = post(target, callTool(1), { "mcp-session-id": "two" });
    await until(() => batches.flat().length === 2, "both calls");
    expect(await (await post(target, callTool(1), { "mcp-session-id": "one" })).json()).toMatchObject({ error: { code: -32600 } });
    const lost: string[] = [];
    target.setLostHandler(id => lost.push(id));
    await post(target, { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }, { "mcp-session-id": "one" });
    expect(frames(await (await one).text())).toEqual([]);
    expect(lost).toHaveLength(1);
    expect(target.failPending("late")).toBe(1);
    expect(frames(await (await two).text())).toMatchObject([{ result: { isError: true } }]);
  });

  test("reports a dropped connection as a lost call", async () => {
    const target = bridge();
    const batches = collect(target);
    const lost: string[] = [];
    target.setLostHandler(id => lost.push(id));
    const client = new AbortController();
    const response = post(target, callTool(1), {}, client.signal).then(result => result.text()).catch(() => "dropped");
    await until(() => batches.length > 0, "batch");
    client.abort();
    expect(await response).toBe("dropped");
    await until(() => lost.length > 0, "lost call");
    expect(lost).toEqual([batches[0]![0]!.callId]);
    expect(target.answer(new Map([[lost[0]!, text("x")]]))).toMatchObject({ ok: false });
  });

  test("holds a silent call past the default HTTP idle timeout and sends keepalives", async () => {
    const target = bridge();
    const batches = collect(target);
    const response = post(target, callTool(1));
    await until(() => batches.length > 0, "batch");
    await new Promise(resolve => setTimeout(resolve, 16_000));
    expect(target.isPending(batches[0]![0]!.callId)).toBe(true);
    target.answer(new Map([[batches[0]![0]!.callId, text("still here")]]));
    const sse = await (await response).text();
    // One comment opens the stream, the second follows after 15 seconds.
    expect(sse.match(/^: waiting$/gm)).toHaveLength(2);
    expect(frames(sse)).toMatchObject([{ result: text("still here") }]);
  }, 25_000);

  test("a failing batch handler answers its calls with an error", async () => {
    const target = bridge();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      target.setBatchHandler(() => { throw new Error("adapter bug"); });
      expect(frames(await (await post(target, callTool(1))).text())).toMatchObject([{ result: { isError: true } }]);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  test("shares one listener and starts a new one after the last bridge closed", async () => {
    const one = bridge();
    const two = bridge();
    expect(new URL(one.mcpServer.url).port).toBe(new URL(two.mcpServer.url).port);
    one.close();
    expect((await post(one, rpc(1, "ping"))).status).toBe(401);
    expect((await post(two, rpc(1, "ping"))).status).toBe(200);
    two.close();
    const three = bridge();
    expect((await post(three, rpc(1, "ping"))).status).toBe(200);
    await expect(post(two, rpc(1, "ping")).then(response => response.status)).rejects.toThrow();
  });

  test("refuses to open once the proxy shuts down", async () => {
    await runOptionalShutdownHooks();
    try {
      expect(() => bridge()).toThrow("shutting down");
    } finally {
      resetOptionalShutdownHooksForTests();
    }
  });

  test("converts results, and allows only its own tools once", () => {
    const result = (content: OcxToolResultMessage["content"], isError = false): OcxToolResultMessage =>
      ({ role: "toolResult", toolCallId: "c", toolName: "read", content, isError, timestamp: 1 });
    expect(acpMcpToolResult(result("ok"))).toEqual(text("ok"));
    expect(acpMcpToolResult(result([{ type: "text", text: "t" }, { type: "image", imageUrl: "data:image/png;base64,AAAA" }], true)))
      .toEqual({ content: [{ type: "text", text: "t" }, { type: "image", data: "AAAA", mimeType: "image/png" }], isError: true });
    expect(() => acpMcpToolResult(result([{ type: "image", imageUrl: "https://example.test/a.png" }]))).toThrow("inline base64");

    const audio = result([{ type: "audio", data: "AAAA", format: "wav", text: "[audio]" }]);
    expect(() => acpMcpToolResult(audio)).toThrow("audio");
    expect(acpMcpToolResult(audio, { allowsAudio: true })).toEqual({ content: [{ type: "audio", data: "AAAA", mimeType: "audio/wav" }] });
    expect(() => acpMcpToolResult(result([{ type: "video", videoUrl: "data:video/mp4;base64,AAAA" }]))).toThrow("video");
    expect(() => acpMcpToolResult(result([{ type: "image", imageUrl: "data:image/png;base64,AAAA" }]), { allowsImage: false })).toThrow("image");
    expect(acpAgentSupportsHttpMcp({ mcpCapabilities: { http: true } })).toBe(true);
    expect(acpAgentSupportsHttpMcp({ mcpCapabilities: { sse: true } })).toBe(false);
    expect(acpAgentSupportsHttpMcp(undefined)).toBe(false);

    const target = bridge();
    const options = [{ optionId: "always", kind: "allow_always" }, { optionId: "once", kind: "allow_once" }];
    const cancelled = { jsonrpc: "2.0", id: 7, result: { outcome: { outcome: "cancelled" } } };
    expect(acpToolPermissionReply(7, { options }, target, { server: "opencodex", tool: "read" })).toEqual(buildPermissionSelectedFrame(7, "once"));
    expect(acpToolPermissionReply(7, { options }, target, { server: "opencodex", tool: "delete" })).toEqual(cancelled);
    expect(acpToolPermissionReply(7, { options }, target, { server: "other", tool: "read" })).toEqual(cancelled);
    expect(acpToolPermissionReply(7, { options }, target, undefined)).toEqual(cancelled);
    expect(acpToolPermissionReply(7, { options: options.slice(0, 1) }, target, { server: "opencodex", tool: "read" })).toEqual(cancelled);
  });

  test("closes the endpoint even when the child cannot be reaped", async () => {
    const target = bridge();
    const live = { toolBridge: target, release: () => Promise.reject(new Error("not reaped")) } as unknown as AcpLiveChildHandle;
    await expect(releaseAcpLiveChild(live)).rejects.toThrow("not reaped");
    expect(["refused", 401]).toContain(await post(target, rpc(1, "ping")).then(response => response.status, () => "refused"));
  });
});

describe("account switch guard", () => {
  const guard = (request?: object) => {
    const events: AdapterEvent[] = [];
    return { events, guard: createAcpAccountSwitchGuard({ emit: event => events.push(event), request }) };
  };

  test("drops the output of an attempt from the moment a switch is approved", () => {
    const { events, guard: rules } = guard();
    const a = rules.begin("a");
    a({ type: "heartbeat" });
    expect(() => rules.begin("b")).toThrow(AcpAccountSwitchError);
    expect(rules.authorizeSwitch("rate_limited")).toEqual({ allowed: true });
    a({ type: "text_delta", text: "late" });
    expect(rules.authorizeSwitch("rate_limited")).toEqual({ allowed: false, reason: "no_attempt" });
    const b = rules.begin("b");
    a({ type: "text_delta", text: "later" });
    b({ type: "text_delta", text: "b" });
    expect(events).toEqual([{ type: "heartbeat" }, { type: "text_delta", text: "b" }]);

    // An approved attempt is over, so calls it had queued cannot be parked.
    const other = guard().guard;
    other.begin("a");
    other.authorizeSwitch("rate_limited");
    expect(() => other.lock()).toThrow(AcpAccountSwitchError);
    other.begin("b");
    expect(() => rules.begin("c")).toThrow(AcpAccountSwitchError);
  });

  test.each([
    { type: "text_delta", text: "x" },
    { type: "thinking_delta", thinking: "x" },
    { type: "reasoning_raw_delta", text: "x" },
    { type: "redacted_thinking", data: "x" },
    { type: "tool_call_start", id: "c", name: "read" },
    { type: "heartbeat", replayUnsafe: true },
    { type: "done" },
  ] as AdapterEvent[])("refuses a switch after %j", event => {
    const { guard: rules } = guard();
    rules.begin("a")(event);
    expect(rules.authorizeSwitch("rate_limited")).toEqual({ allowed: false, reason: "output_emitted" });
  });

  test("remembers output between two guards of one client request", () => {
    const request = {};
    guard(request).guard.begin("a")({ type: "text_delta", text: "x" });
    const second = guard(request).guard;
    expect(() => second.begin("b")).toThrow(AcpAccountSwitchError);
    second.begin("a");
    expect(second.authorizeSwitch("rate_limited")).toEqual({ allowed: false, reason: "output_emitted" });
    const other = guard({}).guard;
    other.begin("a");
    expect(other.authorizeSwitch("rate_limited")).toEqual({ allowed: true });
  });

  test("holds a pinned request on its account until the results are delivered", () => {
    const { guard: rules } = guard();
    rules.pin("a");
    expect(() => rules.begin("b")).toThrow(AcpAccountSwitchError);
    expect(() => rules.delivered()).toThrow(AcpAccountSwitchError);
    rules.begin("a");
    expect(rules.authorizeSwitch("rate_limited")).toEqual({ allowed: false, reason: "awaiting_tool_result" });
    rules.delivered();
    expect(() => rules.begin("b")).toThrow(AcpAccountSwitchError);
    expect(rules.authorizeSwitch("rate_limited")).toEqual({ allowed: true });
    rules.begin("b");

    const released = guard().guard;
    released.pin("a");
    released.unpin();
    released.begin("b");
    expect(() => released.pin("a")).toThrow(AcpAccountSwitchError);
  });
});

/** Park on a child that is only streams and an exit state. */
function parkFake(
  target: AcpToolBridge,
  exit: { exitCode?: number },
  limits: Partial<AcpParkTurnOptions> = {},
  calls: readonly AcpParkedCall[] = [],
) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, exitCode: exit.exitCode ?? null, signalCode: null });
  const rules = createAcpAccountSwitchGuard({ emit() {} });
  rules.begin("a");
  const live = { child } as unknown as AcpLiveChildHandle;
  const turn = parkAcpTurn({
    live, bridge: target, guard: rules, sessionId: "s1", promptId: 1,
    calls, decoder: new NdjsonLineDecoder(), ...limits,
  });
  return { turn, live, stdin, stdout };
}

describe("parked turn edges", () => {
  test("a request that carries none of the results leaves the turn waiting", async () => {
    const d = driver({ accounts: { a: { prompts: [[readA]] } } });
    const { owner } = newOwner();
    const first = await d.request(owner, ask());
    const title = await d.request(owner, requestOf([user("Write a title")]));
    expect(title.resumption).toBeUndefined();
    expect(first.parked!.state()).toBe("parked");
    const second = await d.request(owner, followUp(ask(), first.events, () => "a"));
    expect(second.resumption).toBe("in_place");
    expect(second.pid).toBe(first.pid!);
  });

  test("a message next to the results cancels the prompt and reaches the same agent", async () => {
    const d = driver({ accounts: { a: { prompts: [[readA], [{ text: "ok" }]] } } });
    const { owner } = newOwner();
    const first = await d.request(owner, ask());
    const second = await d.request(owner, followUp(ask(), first.events, () => "file-a", [user("Stop after this file")]));
    expect(second.resumption).toBe("rehydrate");
    expect(second.pid).toBe(first.pid!);
    const prompt = d.entries().findLast(entry => entry.prompt)!.prompt!;
    expect(prompt).toContain("file-a");
    expect(prompt).toContain("Stop after this file");
  });

  test("partial results and an edited history start over", async () => {
    const both: AgentStep = { calls: [{ tool: "read" }, { tool: "shell" }] };
    const d = driver({ accounts: { a: { prompts: [[both]] } } });
    const { owner } = newOwner();
    const first = await d.request(owner, ask());
    const partial = await d.request(owner, followUp(ask(), first.events, name => name === "read" ? "a" : undefined));
    expect(partial.resumption).toBeUndefined();

    // The replay parked its own turn. Change the history before it.
    const edited = await d.request(owner, followUp(requestOf([user("something else")]), partial.events, () => "a"));
    expect(edited.resumption).toBeUndefined();
    expect(d.parkedReleases).toEqual(["partial_results", "request_drift"]);
    await until(() => !isAlive(first.pid!) && !isAlive(partial.pid!), "agent exit");
  });

  test("a sibling that arrives late is offered next and keeps its age", async () => {
    const maxParkMs = 1_500;
    const d = driver({
      accounts: { a: { prompts: [[{ calls: [{ tool: "read" }, { tool: "shell", delayMs: 300 }] }]] } },
      park: { clientTimeoutMs: 10_000, maxParkMs, settleGraceMs: 500 },
    });
    const { owner } = newOwner();
    const first = await d.request(owner, ask());
    expect(callsOf(first.events).map(call => call.name)).toEqual(["read"]);
    await new Promise(resolve => setTimeout(resolve, 1_000));
    const history = followUp(ask(), first.events, () => "a");
    const second = await d.request(owner, history);
    expect(second.resumption).toBe("in_place");
    expect(callsOf(second.events).map(call => call.name)).toEqual(["shell"]);
    const arrivedAt = second.bridge!.oldestPendingAt()!;
    expect(Date.now() - arrivedAt).toBeGreaterThan(500);
    await until(() => second.parked!.state() !== "parked", "deadline");
    const age = Date.now() - arrivedAt;
    expect(age).toBeGreaterThanOrEqual(maxParkMs - 20);
    expect(age).toBeLessThan(maxParkMs + 400);
  });

  test("results after the deadline are not delivered although the timer has not run", async () => {
    let skew = 0;
    const d = driver({ accounts: { a: { prompts: [[readA], [{ text: "continued" }]] } }, park: { now: () => Date.now() + skew } });
    const { owner } = newOwner();
    const first = await d.request(owner, ask());
    // The machine slept while the call waited.
    skew = 151_000;
    const second = await d.request(owner, followUp(ask(), first.events, () => "a"));
    expect(d.parkedReleases).toEqual(["handoff_failed"]);
    expect(second.pid).not.toBe(first.pid!);
    expect(d.entries().some(entry => entry.pid === first.pid && entry.result?.isError === false)).toBe(false);
    expect(d.entries().findLast(entry => entry.prompt)!.prompt).toContain("[result id=");
  });

  test("a call the agent gives up ends the wait", async () => {
    const d = driver({ accounts: { a: { prompts: [[{ calls: [{ tool: "read", giveUpMs: 300 }] }, { waitMs: 5_000 }], [{ text: "ok" }]] } } });
    const { owner } = newOwner();
    const waiting = await d.request(owner, ask());
    expect(await waiting.parked!.settled).toBe("clean");
    const next = await d.request(owner, followUp(ask(), waiting.events, () => "a"));
    expect(next.resumption).toBe("rehydrate");
    expect(next.pid).toBe(waiting.pid!);

    // The same, but the call is already gone when the turn is parked.
    const early = await d.request(newOwner().owner, ask(), {
      beforePark: target => until(() => target.oldestPendingAt() === undefined, "given up call"),
    });
    expect(await early.parked!.settled).toBe("clean");
  });

  test("an agent that has already exited is never parked, and a write to it is harmless", async () => {
    const target = bridge();
    const { turn, stdin } = parkFake(target, { exitCode: 1 });
    expect(turn.state()).toBe("lost");
    expect(await turn.settled).toBe("lost");
    expect(() => stdin.emit("error", new Error("EPIPE"))).not.toThrow();
  });

  test("output during the wait is kept for the next request, and too much of it ends the turn", async () => {
    const talk = (step: AgentStep, waitMs: number): AgentStep[] => [{ startCall: { tool: "read" } }, { waitMs: 200 }, step, { waitMs }];
    const d = driver({ accounts: { a: { prompts: [talk({ text: "meanwhile " }, 400)] }, b: { prompts: [talk({ flood: 1_100_000 }, 60_000)] } } });
    const { owner } = newOwner();
    const first = await d.request(owner, ask());
    expect(textOf(first.events)).toBe("");
    await new Promise(resolve => setTimeout(resolve, 250));
    const second = await d.request(owner, followUp(ask(), first.events, () => "a"));
    expect(textOf(second.events)).toBe("meanwhile <read:a>");

    const flooded = await d.request(newOwner().owner, ask(), { account: "b" });
    expect(await flooded.parked!.settled).toBe("lost");
    await until(() => !isAlive(flooded.pid!), "agent exit");
  });

  test("agent requests are answered during the wait, and permissions are cancelled by default", async () => {
    const steps: AgentStep[] = [{ startCall: { tool: "read" } }, { waitMs: 200 }, { request: "session/request_permission" }, { waitMs: 400 }];
    for (const [answer, outcome] of [
      [undefined, { outcome: { outcome: "cancelled" } }],
      [(frame: { id: string | number }) => buildPermissionSelectedFrame(frame.id, "yes"), { outcome: { outcome: "selected", optionId: "yes" } }],
    ] as const) {
      const d = driver({ accounts: { a: { prompts: [steps] } }, park: { answerAgentRequest: answer } });
      await d.request(newOwner().owner, ask());
      await until(() => d.entries().some(entry => entry.reply), "reply");
      expect(d.entries().find(entry => entry.reply)!.reply).toEqual(outcome);
    }
  });

  test("a turn lost after it was claimed no longer locks the account", async () => {
    const d = driver({
      accounts: {
        a: { prompts: [[{ refuse: true, whenPromptHas: "result-a" }, readA]] },
        b: { prompts: [[{ text: "from b" }]] },
      },
    });
    const { owner } = newOwner();
    const first = await d.request(owner, ask());
    const second = await d.request(owner, followUp(ask(), first.events, () => "result-a"), {
      async beforeHandoff(resumption) {
        expect(resumption?.kind).toBe("in_place");
        process.kill(first.pid!, "SIGKILL");
        await until(() => d.pool().parkedCount() === 0, "lost turn");
      },
    });
    expect(second.accounts).toEqual(["a", "b"]);
    expect(second.decisions).toEqual([{ allowed: true }]);
    expect(textOf(second.events)).toBe("from b");
  });

  test("a declined turn is released and frees the account, a delivered one cannot be declined", async () => {
    const d = driver({ accounts: { a: { prompts: [[readA]] } } });
    const resume = async (owner: AcpResumeOwner, parsed: OcxParsedRequest) => {
      const rules = createAcpAccountSwitchGuard({ emit() {} });
      const resumption = await d.pool().resumeParked({
        owner, parsed, account: "a", guard: rules, model: "m", systemKey: "sys", toolsKey: "tools", executableIdentity: "exe", profileKey: "profile:a",
      });
      if (resumption?.kind !== "in_place") throw new Error("not in place");
      return { rules, resumption };
    };
    const one = newOwner().owner;
    const declined = await d.request(one, ask());
    const first = await resume(one, followUp(ask(), declined.events, () => "x"));
    await first.resumption.release();
    expect(isAlive(declined.pid!)).toBe(false);
    first.rules.begin("b");

    const two = newOwner().owner;
    const delivered = await d.request(two, ask());
    const second = await resume(two, followUp(ask(), delivered.events, () => "x"));
    second.rules.begin("a");
    expect(second.resumption.deliver(() => {})).toBe(true);
    expect(second.resumption.deliver(() => {})).toBe(false);
    await second.resumption.release();
    expect(isAlive(delivered.pid!)).toBe(true);
    await releaseAcpLiveChild(second.resumption.live);
  });

  test("a cancelled turn is taken over only by its own account", async () => {
    const d = driver({ accounts: { a: { prompts: [[readA], [{ refuse: true }]] }, b: { prompts: [[{ text: "from b" }]] } } });
    const { owner } = newOwner();
    const first = await d.request(owner, ask());
    const next = followUp(ask(), first.events, () => "x", [user("more")]);
    const rules = createAcpAccountSwitchGuard({ emit() {} });
    const resumption = await d.pool().resumeParked({
      owner, parsed: next, account: "a", guard: rules, model: "m", systemKey: "sys", toolsKey: "tools", executableIdentity: "exe", profileKey: "profile:a",
    });
    if (resumption?.kind !== "rehydrate") throw new Error("not rehydrated");
    expect(() => rules.begin("b")).toThrow(AcpAccountSwitchError);
    await resumption.release();
    rules.begin("b");

    // Once taken over, a refusal before any output may switch.
    const again = newOwner().owner;
    const waiting = await d.request(again, ask());
    const switched = await d.request(again, followUp(ask(), waiting.events, () => "x", [user("more")]));
    expect(switched.resumption).toBe("rehydrate");
    expect(switched.accounts).toEqual(["a", "b"]);
    expect(textOf(switched.events)).toBe("from b");
  });

  test("a request that cannot be read releases the turn it claimed", async () => {
    const d = driver({ accounts: { a: { prompts: [[readA]] } } });
    const { owner } = newOwner();
    const first = await d.request(owner, ask());
    const broken = followUp(ask(), first.events, () => "x");
    (broken.context.messages.at(-1) as { content: unknown }).content = [{ type: "image" }];
    await expect(d.request(owner, broken)).rejects.toThrow();
    expect(d.parkedReleases).toEqual(["unreadable_request"]);
    await until(() => !isAlive(first.pid!), "agent exit");
  });

  test("a queued sibling does not end the first grace period, and a failing request handler ends the turn", async () => {
    const target = bridge();
    const batches = collect(target);
    const open = post(target, callTool(1)).then(response => response.text());
    await until(() => batches.length > 0, "batch");
    const { turn } = parkFake(target, {}, { settleGraceMs: 400 }, batches[0]!);
    const sibling = post(target, callTool(2)).then(response => response.text());
    await new Promise(resolve => setTimeout(resolve, 60));
    turn.settle();
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(target.isPending(batches[0]![0]!.callId)).toBe(true);
    expect(frames(await open)).toMatchObject([{ result: { isError: true } }]);
    expect(frames(await sibling)).toMatchObject([{ result: { isError: true } }]);
    turn.dispose();

    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const failing = parkFake(bridge(), {}, { answerAgentRequest() { throw new Error("adapter bug"); } });
      failing.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "fs/read_text_file", params: {} }) + "\n");
      expect(await failing.turn.settled).toBe("lost");
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  test("a disconnect while the claimed turn settles releases the agent", async () => {
    const d = driver({
      accounts: { a: { prompts: [[readA, { waitMs: 60_000 }]], onCancel: "ignore" } },
      park: { clientTimeoutMs: 60_000, settleGraceMs: 4_000 },
    });
    const { owner } = newOwner();
    const first = await d.request(owner, ask());
    const client = new AbortController();
    const second = d.request(owner, followUp(ask(), first.events, () => "a", [user("more")]), { signal: client.signal });
    await until(() => first.parked!.state() === "settling", "settling");
    client.abort();
    expect((await second).accounts).toEqual([]);
    await until(() => !isAlive(first.pid!), "agent exit");
    expect(d.parkedReleases).toEqual(["request_aborted"]);
  });

  test("the cap refuses a new turn, but not while a cancelled one can make room", async () => {
    const d = driver({
      accounts: { a: { prompts: [[readA]] } },
      pool: { maxParkedTurns: 1 },
      park: { clientTimeoutMs: 60_000, maxParkMs: 700, settleGraceMs: 1_000 },
    });
    const first = await d.request(newOwner().owner, ask());
    const refused = await d.request(newOwner().owner, ask());
    expect(refused.parked!.state()).toBe("disposed");
    expect(first.parked!.state()).toBe("parked");
    expect(await first.parked!.settled).toBe("clean");
    const third = await d.request(newOwner().owner, ask());
    expect(third.parked!.state()).toBe("parked");
    expect(first.parked!.state()).toBe("disposed");
    expect(d.pool().parkedCount()).toBe(1);
  });

  test("a cancelled turn that nobody continues is released after the idle limit", async () => {
    const d = driver({
      accounts: { a: { prompts: [[readA]] } },
      pool: { liveTtlMs: 100 },
      park: { clientTimeoutMs: 60_000, maxParkMs: 100 },
    });
    const first = await d.request(newOwner().owner, ask());
    await until(() => d.parkedReleases.length > 0, "idle release");
    expect(d.parkedReleases).toEqual(["idle_ttl"]);
    await until(() => !isAlive(first.pid!), "agent exit");
  });

  test("a call that a cancelled prompt still sends does not reach the next request", async () => {
    const target = bridge();
    const { turn, stdout } = parkFake(target, {});
    turn.settle();
    stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { stopReason: "cancelled" } }) + "\n");
    expect(await turn.settled).toBe("clean");
    const stale = post(target, callTool(1)).then(response => response.text());
    await until(() => target.oldestPendingAt() !== undefined, "stale call", 1_000);
    const batches: AcpParkedCall[][] = [];
    expect(turn.claimIdle(() => target.setBatchHandler(calls => batches.push([...calls])))).toBe(true);
    expect(frames(await stale)).toMatchObject([{ result: { isError: true } }]);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(batches).toEqual([]);
  });

  test("a turn that was lost before it reached the pool is released", async () => {
    const pool = createAcpSessionPool();
    const target = bridge();
    const { turn, live } = parkFake(target, { exitCode: 1 });
    const freed: string[] = [];
    pool.park({
      owner: newOwner().owner, turn, historyMessages: [], model: "m", systemKey: "", toolsKey: "", profileKey: "", executableIdentity: "",
      live: Object.assign(live, { toolBridge: target, release: async () => { freed.push("child"); } }),
      workspace: { dir: "", tmp: "", remove: async () => { freed.push("workspace"); } },
    });
    await until(() => freed.length === 2, "release", 1_000);
    expect(freed).toEqual(["child", "workspace"]);
    expect(pool.parkedCount()).toBe(0);
  });

  test("a park limit that would outlast the agent's MCP timeout is rejected", () => {
    const target = bridge();
    expect(() => parkFake(target, {}, { clientTimeoutMs: 1_000, maxParkMs: 900, settleGraceMs: 50 })).toThrow(RangeError);
    expect(() => parkFake(target, {}, { maxParkMs: 180_000 })).toThrow(RangeError);
    const { turn } = parkFake(target, {}, { clientTimeoutMs: 60_000 });
    turn.dispose();
  });

  test("output reaches the new consumer before the agent gets its result", async () => {
    const target = bridge();
    const batches = collect(target);
    const response = post(target, callTool(1));
    await until(() => batches.length > 0, "batch");
    const { turn, stdout } = parkFake(target, {}, {}, batches[0]!);
    const rules = createAcpAccountSwitchGuard({ emit() {} });
    rules.begin("a");
    const callId = batches[0]![0]!.callId;
    let pendingDuringAttach: boolean | undefined;
    expect(turn.deliver(new Map([[callId, text("x")]]), rules, () => {
      pendingDuringAttach = target.isPending(callId);
      expect(stdout.listenerCount("data")).toBe(0);
    })).toBe(true);
    expect(pendingDuringAttach).toBe(true);
    expect(turn.deliver(new Map([[callId, text("y")]]), rules, () => {})).toBe(false);
    expect(frames(await (await response).text())).toMatchObject([{ result: text("x") }]);
  });
});
