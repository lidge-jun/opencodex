import { describe, expect, test } from "bun:test";
import {
  createGrokUpstreamEnvelopeEchoBlockRewrite,
  responsesRequestMayReplayToolOutput,
  stripGrokUpstreamEnvelopeEchoFromResponsesJson,
  type GrokUpstreamEnvelopeEchoOptions,
} from "../../src/server/grok-upstream-envelope-echo";
import { isXaiGrokCliResponsesDestination } from "../../src/providers/xai-transport";
import { repoPath } from "../helpers/repo-root";
import { relaySseWithBlockRewrite } from "../../src/server/sse-payload-rewrite";
import { ToolEnvelopeEchoFilter, stripToolEnvelopeEcho } from "../../src/lib/tool-envelope-echo-filter";
import { createTestTranslatorBudget } from "../helpers/translator-budget";
import { TranslatorBudgetExceededError } from "../../src/lib/translator-budget";
import { deliverPassthroughResponse } from "../../src/server/responses/passthrough-delivery";

const frame = (type: string, fields: Record<string, unknown>): string =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;

async function relay(
  input: string,
  onCompleted?: (response: Record<string, unknown>) => void,
  options?: GrokUpstreamEnvelopeEchoOptions,
) {
  const bytes = new TextEncoder().encode(input);
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } });
  const budget = createTestTranslatorBudget();
  const output = await new Response(relaySseWithBlockRewrite(
    body, createGrokUpstreamEnvelopeEchoBlockRewrite(budget, onCompleted, options), budget,
  )).text().finally(() => expect(budget.snapshot().currentBytes).toBe(0));
  return output.split(/\n\n/).filter(Boolean).map(block => JSON.parse(block.split("\ndata: ")[1]!) as Record<string, unknown>);
}

const snapshot = (text: string) => ({
  id: "resp_echo", status: "completed", model: "grok-4.6",
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
});

describe("xAI Responses upstream tool-envelope echoes", () => {
  test.each([false, true])("stream text shares the request budget until disposal (cumulative=%s)", cumulative => {
    const maxTurnBytes = 256;
    const budget = createTestTranslatorBudget({ maxTurnBytes });
    const sibling = { kind: "retained_collectors" } as const;
    budget.chargeRetained(8, sibling);
    const rewrite = createGrokUpstreamEnvelopeEchoBlockRewrite(budget, undefined, { collapseCumulativeDeltas: cumulative });
    const send = (delta: string) => rewrite(frame("response.output_text.delta", { delta }).trimEnd());
    send("Hi");
    const before = budget.snapshot().currentBytes;
    send(cumulative ? "Hi하" : "하");
    expect(budget.snapshot().currentBytes - before).toBe(Buffer.byteLength("하") * (cumulative ? 2 : 1));
    const remaining = maxTurnBytes - budget.snapshot().currentBytes;
    budget.chargeRetained(remaining, sibling);
    expect(() => send("!")).toThrow(TranslatorBudgetExceededError);
    rewrite.dispose?.();
    rewrite.dispose?.();
    expect(budget.snapshot().currentBytes).toBe(8 + remaining);
  });

  test("a settled echo releases its cursor and ignores subsequent text", () => {
    const budget = createTestTranslatorBudget();
    const rewrite = createGrokUpstreamEnvelopeEchoBlockRewrite(budget, undefined, { collapseCumulativeDeltas: true });
    const send = (delta: string) => rewrite(frame("response.output_text.delta", { delta }).trimEnd());
    send("Greeting.\n");
    const before = budget.snapshot().currentBytes;
    send("Greeting.\n[Tool Result]\n");
    const settled = budget.snapshot().currentBytes;
    expect(settled).toBeLessThan(before);
    expect(send("sample tool output")).toEqual([]);
    expect(budget.snapshot().currentBytes).toBe(settled);
    rewrite.dispose?.();
    expect(budget.snapshot().currentBytes).toBe(0);
  });

  test("cancelling a relay releases held text without disposing the request budget", async () => {
    const budget = createTestTranslatorBudget();
    budget.chargeRetained(8, { kind: "retained_collectors" });
    const input = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode(frame("response.output_text.delta", { delta: "Hi\n[Too" })));
    } });
    const reader = relaySseWithBlockRewrite(input, createGrokUpstreamEnvelopeEchoBlockRewrite(budget), budget).getReader();
    expect((await reader.read()).done).toBe(false);
    expect(budget.snapshot().currentBytes).toBeGreaterThan(8);
    await reader.cancel();
    expect(budget.snapshot().currentBytes).toBe(8);
  });

  test.each([true, false])("JSON delivery refuses overflow only for armed requests (armed=%s)", async armed => {
    const raw = `[Tool Result]${" ".repeat(64 * 1024)}\nprivate-fixture`;
    const request = new Request("http://127.0.0.1/v1/responses", { method: "POST" });
    const budget = createTestTranslatorBudget();
    let remembered = 0;
    type Args = Parameters<typeof deliverPassthroughResponse>;
    try {
      const result = await deliverPassthroughResponse(
        { req: request, config: { providers: {} }, logCtx: { model: "", provider: "" }, options: {} } as Args[0],
        { authCtx: { kind: "none" } } as Args[1],
        { parsed: { stream: false, modelId: "grok-4.6", _rawBody: armed ? { previous_response_id: "fixture_previous" } : {} },
          clientRequestedStream: false, translatorBudget: budget, route: {
            provider: { adapter: "openai-responses", baseUrl: "https://api.x.ai/v1" },
            providerName: "fixture", modelId: "grok-4.6", staticPolicy: { model: {} },
          } } as Args[2],
        { requestBindings: new Map() } as Args[3], {},
        { plaintextV2AgentMessageToolNames: new Set(), plaintextV2AgentMessageAliasedToolNames: new Set(),
          routedMuseToolNameAliases: new Map(), routedNamespaceToolAliases: new Map(),
          commitReasoningReplayServingRoute() {}, recordTerminalOutcomes: false,
        } as Args[5],
        { upstreamResponse: Response.json(snapshot(raw)), upstream: new AbortController(), request, connectMs: 0,
          imageGenCallAliases: new Map(), selfNamedNamespaceScrubAuthorization: new Set(), authorizedBareNamespaceToolAliases: new Map(),
          routedCustomToolNames: new Set(), routedCustomToolRepairNames: new Set(), declaredWireToolNames: new Set(),
          routedToolSearchNames: new Set(), functionRepairSchemas: new Map(), declaredNamelessClientCallTypes: new Set(),
          providerExecutedCallTypes: new Set(), declaredBareWireToolNames: new Set(), recoverableBareCustomWireToolNames: new Set(),
          undeclaredToolGuardActive: true, rememberPassthroughResponse: true, rememberPassthroughResponseChecked() { remembered++; },
          noteInspectedPayload() {}, normalizeFunctionCompletionJson: (value: string) => value, outboundRequestBody: "{}",
        } as Args[6],
      );
      expect(result.status).toBe(armed ? 502 : 200);
      const body = await result.json();
      if (armed) {
        expect(body).toMatchObject({ error: { type: "upstream_error", code: "translation_buffer_limit" } });
        expect(JSON.stringify(body)).not.toContain("private-fixture");
      } else expect(body).toEqual(snapshot(raw));
      expect(remembered).toBe(armed ? 0 : 1);
    } finally { budget.dispose(); }
  });

  test("pending-marker overflow fails the relay before a completed snapshot can be stored", async () => {
    const raw = `[Tool Result]${"\u2003".repeat(64 * 1024)}\nprivate-fixture`;
    let cached: Record<string, unknown> | undefined;
    await expect(relay([
      frame("response.output_text.delta", { delta: "[Tool Result]" }),
      frame("response.output_text.delta", { delta: raw.slice("[Tool Result]".length) }),
      frame("response.completed", { response: snapshot(raw) }),
    ].join(""), response => { cached = response; })).rejects.toThrow(TranslatorBudgetExceededError);
    expect(cached).toBeUndefined();
  });

  test("split marker after prose is withheld from deltas, done, terminal and continuation", async () => {
    const raw = "Done.\n  [Tool Result]\nsecret\n";
    let cached: Record<string, unknown> | undefined;
    const events = await relay([
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "Done.\n  [Tool " }),
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "Result]\nsecret\n" }),
      frame("response.output_text.done", { output_index: 0, content_index: 0, text: raw }),
      frame("response.completed", { response: snapshot(raw) }),
    ].join(""), response => { cached = response; });
    const deltas = events.filter(event => event.type === "response.output_text.delta").map(event => event.delta).join("");
    expect(deltas).toBe("Done.\n");
    expect(events.find(event => event.type === "response.output_text.done")?.text).toBe(deltas);
    const completed = events.find(event => event.type === "response.completed")?.response;
    expect(completed).toEqual(snapshot(deltas));
    expect(cached).toEqual(snapshot(deltas));
  });

  test("false prefixes are emitted as prose and a harmless EOF suffix is flushed", async () => {
    const text = "[Tool usage] is documentation.\n[Tool ordinary prose\n[Too";
    const events = await relay([
      frame("response.output_text.delta", { delta: "[Tool" }),
      frame("response.output_text.delta", { delta: " usage] is documentation.\n[Tool" }),
      frame("response.output_text.delta", { delta: " ordinary prose\n[Too" }),
      frame("response.completed", { response: snapshot(text) }),
    ].join(""));
    expect(events.filter(event => event.type === "response.output_text.delta").map(event => event.delta).join(""))
      .toBe(text);
    expect(events.find(event => event.type === "response.completed")?.response).toEqual(snapshot(text));
  });

  // A marker inside a fenced code block is an example the model is showing, not an echo. Before
  // the fence was tracked, this whole answer was cut after its second line.
  test("markers inside a fenced code block are kept and an echo after the fence is still removed", async () => {
    const kept = "Here is the markdown:\n```text\n[Tool Result]\nvalid code\n```\n~~~\n[tool_result]\n~~~\n";
    const raw = `${kept}[Tool Result]\nsecret\n`;
    const events = await relay([
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "Here is the markdown:\n``" }),
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "`text\n[Tool Res" }),
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: raw.slice("Here is the markdown:\n```text\n[Tool Res".length) }),
      frame("response.completed", { response: snapshot(raw) }),
    ].join(""));
    const deltas = events.filter(event => event.type === "response.output_text.delta").map(event => event.delta).join("");
    expect(deltas).toBe(kept);
    expect(events.find(event => event.type === "response.completed")?.response).toEqual(snapshot(kept));
  });

  test("truncated marker at EOF is removed from non-streaming JSON", () => {
    const result = JSON.parse(stripGrokUpstreamEnvelopeEchoFromResponsesJson(
      JSON.stringify(snapshot("Safe.\n[Tool Result")),
    ));
    expect(result).toEqual(snapshot("Safe.\n"));
  });

  test("a terminal [DONE] flushes a harmless partial prefix", () => {
    const rewrite = createGrokUpstreamEnvelopeEchoBlockRewrite(createTestTranslatorBudget());
    expect(rewrite(frame("response.output_text.delta", { delta: "[Too" }).trimEnd())).toEqual([]);
    const flushed = rewrite("data: [DONE]");
    expect(flushed).toHaveLength(2);
    expect(JSON.parse(flushed[0]!.split("\ndata: ")[1]!).delta).toBe("[Too");
    expect(flushed[1]).toBe("data: [DONE]");
  });

  test("public incremental streams preserve repeated tokens like 'ha' + 'ha'", async () => {
    const remembered: Record<string, unknown>[] = [];
    const events = await relay([
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "ha" }),
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "ha" }),
      frame("response.output_text.done", { output_index: 0, content_index: 0, text: "haha" }),
      frame("response.output_item.done", {
        output_index: 0,
        item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "haha" }] },
      }),
      frame("response.completed", { response: snapshot("haha") }),
    ].join(""), response => remembered.push(response));
    expect(events.filter(event => event.type === "response.output_text.delta").map(event => event.delta))
      .toEqual(["ha", "ha"]);
    expect(events.find(event => event.type === "response.output_text.done")?.text).toBe("haha");
    const item = events.find(event => event.type === "response.output_item.done")?.item as { content: { text: string }[] };
    expect(item.content[0]?.text).toBe("haha");
    expect(events.find(event => event.type === "response.completed")?.response).toEqual(snapshot("haha"));
    expect(remembered).toEqual([snapshot("haha")]);
  });

  test("a repeated full-text delta is kept once in the stream and the terminal snapshot", async () => {
    const paragraph = "公开基线还没有总览所需的页面和接口。\n\n\n";
    const repeated = paragraph.repeat(12);
    const events = await relay([
      ...Array.from({ length: 12 }, () => frame("response.output_text.delta", {
        output_index: 0, content_index: 0, delta: paragraph,
      })),
      frame("response.output_text.done", { output_index: 0, content_index: 0, text: repeated }),
      frame("response.output_item.done", {
        output_index: 0,
        item: { type: "message", role: "assistant", content: [{ type: "output_text", text: repeated }] },
      }),
      frame("response.completed", { response: snapshot(repeated) }),
    ].join(""), undefined, { collapseCumulativeDeltas: true });
    const deltas = events.filter(event => event.type === "response.output_text.delta").map(event => event.delta);
    expect(deltas).toEqual([paragraph]);
    expect(events.find(event => event.type === "response.output_text.done")?.text).toBe(paragraph);
    const item = events.find(event => event.type === "response.output_item.done")?.item as { content: { text: string }[] };
    expect(item.content[0]?.text).toBe(paragraph);
    expect(events.find(event => event.type === "response.completed")?.response).toEqual(snapshot(paragraph));
  });

  test("a cumulative snapshot contributes only the unseen suffix", async () => {
    const full = "公开基线还没有总览所需的页面和接口。";
    const events = await relay([
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: full.slice(0, 4) }),
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: full.slice(0, 9) }),
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: full }),
      frame("response.output_text.done", { output_index: 0, content_index: 0, text: full.repeat(3) }),
      frame("response.completed", { response: snapshot(full.repeat(3)) }),
    ].join(""), undefined, { collapseCumulativeDeltas: true });
    expect(events.filter(event => event.type === "response.output_text.delta").map(event => event.delta).join(""))
      .toBe(full);
    expect(events.find(event => event.type === "response.output_text.done")?.text).toBe(full);
    expect(events.find(event => event.type === "response.completed")?.response).toEqual(snapshot(full));
  });

  test("an incremental copy of an earlier sentence survives after other text", async () => {
    const sentence = "保持不推送。";
    const middle = "下一步只跑检查。";
    const events = await relay([
      frame("response.output_text.delta", { delta: sentence }),
      frame("response.output_text.delta", { delta: middle }),
      frame("response.output_text.delta", { delta: sentence }),
      frame("response.completed", { response: snapshot(sentence + middle + sentence) }),
    ].join(""), undefined, { collapseCumulativeDeltas: true });
    expect(events.filter(event => event.type === "response.output_text.delta").map(event => event.delta).join(""))
      .toBe(sentence + middle + sentence);
  });

  test("separate output parts do not share the snapshot cursor", async () => {
    const events = await relay([
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "甲" }),
      frame("response.output_text.delta", { output_index: 1, content_index: 0, delta: "甲" }),
    ].join(""), undefined, { collapseCumulativeDeltas: true });
    expect(events.filter(event => event.type === "response.output_text.delta").map(event => event.delta))
      .toEqual(["甲", "甲"]);
  });

  test("a cumulative snapshot still strips a tool envelope without repeating the prose", async () => {
    const raw = "Done.\n  [Tool Result]\nsecret\n";
    const events = await relay([
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: "Done.\n  [Tool " }),
      frame("response.output_text.delta", { output_index: 0, content_index: 0, delta: raw }),
      frame("response.completed", { response: snapshot(raw) }),
    ].join(""), undefined, { collapseCumulativeDeltas: true });
    expect(events.filter(event => event.type === "response.output_text.delta").map(event => event.delta).join(""))
      .toBe("Done.\n");
    expect(events.find(event => event.type === "response.completed")?.response).toEqual(snapshot("Done.\n"));
  });
});

describe("ToolEnvelopeEchoFilter fenced code", () => {
  const fence = "\x60\x60\x60";
  const bothWays = (text: string): string => {
    const whole = stripToolEnvelopeEcho(text);
    const filter = new ToolEnvelopeEchoFilter();
    let split = "";
    for (const char of text) split += filter.feed(char);
    split += filter.finish();
    expect(split).toBe(whole);
    return whole;
  };

  test("a longer opener is closed only by a matching run, not by an inner shorter fence", () => {
    const text = "x\n\x60\x60\x60\x60md\n" + fence + "\n[Tool Result]\ncode\n" + fence + "\n\x60\x60\x60\x60\nafter";
    expect(bothWays(text)).toBe(text);
  });

  test("a fence line with an info string does not close the open block", () => {
    const text = "x\n" + fence + "\n" + fence + "js\n[Tool Result]\ncode\n" + fence + "\nafter";
    expect(bothWays(text)).toBe(text);
  });

  test("an echo pasted into a block that never closes is dropped from the marker line", () => {
    expect(bothWays(fence + "ts\nconst a = 1;\n[Tool Result]\nsecret")).toBe(fence + "ts\nconst a = 1;\n");
    expect(bothWays(fence + "ts\nconst a = 1;\n")).toBe(fence + "ts\nconst a = 1;\n");
  });

  test("an echo after a closed block is still removed", () => {
    expect(bothWays("a\n" + fence + "\ncode\n" + fence + "\n[Tool Result]\nsecret")).toBe("a\n" + fence + "\ncode\n" + fence + "\n");
  });

  test("a closing fence that ends the stream without a newline releases the held code", () => {
    const text = "Intro\n" + fence + "text\n[Tool Result]\nvalid code\n" + fence;
    expect(bothWays(text)).toBe(text);
  });

  test("a closed block settles an overflow even when the closer is what overflows the hold", () => {
    for (const filler of [65_519, 65_520, 65_521, 70_000]) {
      const text = fence + "\n[Tool Result]\n" + "x".repeat(filler) + "\n" + fence + "\n";
      const filter = new ToolEnvelopeEchoFilter();
      expect(filter.feed(text) + filter.finish()).toBe(text);
      expect(filter.unverifiedMarker).toBe(false);
    }
  });

  test("the hold inside a block is bounded and releases a long block as code", () => {
    const text = fence + "\n[Tool Result]\n" + "x".repeat(70_000) + "\n";
    const filter = new ToolEnvelopeEchoFilter();
    expect(filter.feed(text)).toBe(text);
    expect(filter.finish()).toBe("");
    expect(filter.matched).toBe(false);
    expect(filter.unverifiedMarker).toBe(true);
  });
});

describe("xAI echo filter arming", () => {
  // A first turn has never seen a replayed envelope, so its text is delivered untouched.
  test("arms only for a replayed tool output or a stored-conversation continuation", () => {
    expect(responsesRequestMayReplayToolOutput({ input: "hi" })).toBe(false);
    expect(responsesRequestMayReplayToolOutput({ input: [{ type: "message", role: "user", content: "hi" }] })).toBe(false);
    expect(responsesRequestMayReplayToolOutput({
      input: [{ type: "function_call", call_id: "c1", name: "exec", arguments: "{}" }, { type: "function_call_output", call_id: "c1", output: "ok" }],
    })).toBe(true);
    expect(responsesRequestMayReplayToolOutput({ input: [{ type: "custom_tool_call_output", call_id: "c1", output: "ok" }] })).toBe(true);
    // A dangling call gets a synthetic output from the paired tool-result repair before it is sent.
    expect(responsesRequestMayReplayToolOutput({ input: [{ type: "function_call", call_id: "c1", name: "exec", arguments: "{}" }] })).toBe(true);
    expect(responsesRequestMayReplayToolOutput({ previous_response_id: "resp_1", input: "next" })).toBe(true);
    expect(responsesRequestMayReplayToolOutput(undefined)).toBe(false);
  });

  test("native passthrough delivery gates the filter on the request, not the host alone", async () => {
    const source = await Bun.file(repoPath("src/server/responses/passthrough-delivery.ts")).text();
    expect(source).toContain("isXaiResponsesDestination(route.provider)\n      && responsesRequestMayReplayToolOutput(parsed._rawBody)");
    expect(source).toContain("collapseCumulativeDeltas: isXaiGrokCliResponsesDestination(route.provider)");
  });

  test("cumulative snapshot collapsing is scoped strictly to the Grok CLI OAuth proxy host", () => {
    expect(isXaiGrokCliResponsesDestination({ baseUrl: "https://cli-chat-proxy.grok.com/v1" })).toBe(true);
    expect(isXaiGrokCliResponsesDestination({ baseUrl: "https://cli-chat-proxy.grok.com:443/v1" })).toBe(true);
    expect(isXaiGrokCliResponsesDestination({ baseUrl: "https://api.x.ai/v1" })).toBe(false);
    expect(isXaiGrokCliResponsesDestination({ baseUrl: "https://us.api.x.ai/v1" })).toBe(false);
    expect(isXaiGrokCliResponsesDestination({ baseUrl: "http://cli-chat-proxy.grok.com/v1" })).toBe(false);
    expect(isXaiGrokCliResponsesDestination({ baseUrl: "https://cli-chat-proxy.grok.com:8443/v1" })).toBe(false);
    expect(isXaiGrokCliResponsesDestination({ baseUrl: "https://cli-chat-proxy.grok.com.evil.test/v1" })).toBe(false);
  });
});
