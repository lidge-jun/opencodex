import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { ADAPTER_REGISTRY } from "../../src/adapters/registry";
import { getDefaultConfig } from "../../src/config";
import { handleResponses, handleResponsesCompact } from "../../src/server/responses";
import { compactionShrinkSizing, runWithCompactionRecovery } from "../../src/server/responses/compaction-recovery";
import { decodeCompactionSummary, encodeCompactionSummary } from "../../src/responses/compaction";
import { decodeRetainedCompaction, encodeRetainedCompaction, expandRetainedCompactionInput } from "../../src/responses/retained-compaction";
import { shrinkCompactionInputForOverflow } from "../../src/responses/compaction-overflow-shrink";
import { applyReasoningRetention } from "../../src/responses/reasoning-retention";
import { encodeReasoningEnvelope } from "../../src/responses/reasoning-envelope";
import { COMPACTION_IMAGE_NOTE } from "../../src/responses/compaction-images";
import * as visionModule from "../../src/vision";
import { createRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { isNonReplayableResponse, projectReplayRefusal, REPLAY_REFUSAL_MESSAGE, setReplayRefusalRetryable } from "../../src/lib/upstream-retry";
import { jsonUtf8Bytes } from "../../src/lib/json-byte-size";
import type { AdapterEvent, OcxConfig, OcxParsedRequest } from "../../src/types";
import type { RequestLogContext } from "../../src/server/request-log";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { installCompactionHttpMock } from "../helpers/compaction-routing-fixtures";

const originalFetch = globalThis.fetch;
const sourceError: AdapterEvent = { type: "error", status: 400, code: "invalid_argument", message: "Source rejected compact fixture" };
let sourceEvents: AdapterEvent[];
/** Events for the second and later source sends; undefined repeats {@link sourceEvents}. */
let sourceRetryEvents: AdapterEvent[] | undefined;
let sourceCalls = 0;
let fallbackEvents: AdapterEvent[];
let calls: Array<{ model: string; parsed: OcxParsedRequest; headers: Headers }>;
let releaseSpend: (() => void) | undefined;
let restoreFactory: (() => void) | undefined;
let restoreChatFactory: (() => void) | undefined;
let abortOnSource: AbortController | undefined;

function settings(): OcxConfig {
  return {
    ...getDefaultConfig(), defaultProvider: "source",
    providers: {
      source: { adapter: "devin", authMode: "key", apiKey: "fixture-only", baseUrl: "https://source.example" },
      emergency: { adapter: "devin", authMode: "key", apiKey: "fixture-only", baseUrl: "https://emergency.example" },
    },
    compactionRecovery: { enabled: true, model: "emergency/rescue", allowDevinInvalidArgument: true },
  };
}

function body(stream = false, compact = true): Record<string, unknown> {
  return {
    model: "source/swe-2", stream, store: false, max_output_tokens: 512,
    input: [
      { type: "message", role: "user", content: "Remember marker ALPHA-729." },
      { type: "message", role: "assistant", content: "Recorded." },
      { type: "message", role: "user", content: "Latest goal: finish the report, preserve the marker." },
      ...(compact ? [{ type: "compaction_trigger" }] : []),
    ],
  };
}

function request(payload = body(), path = "responses", signal?: AbortSignal): Request {
  return new Request(`http://localhost/v1/${path}`, {
    method: "POST", headers: {
      "content-type": "application/json", session_id: "recovery-fixture",
      authorization: "Bearer inbound-fixture", "chatgpt-account-id": "inbound-account-fixture",
    },
    body: JSON.stringify(payload), signal,
  });
}

beforeEach(() => {
  releaseSpend = acquireOwnedSpendHome();
  calls = [];
  sourceEvents = [sourceError];
  sourceRetryEvents = undefined;
  sourceCalls = 0;
  fallbackEvents = [
    { type: "thinking_delta", thinking: "Prepare the handoff." },
    { type: "text_delta", text: "Work is pending; resume the report." },
    { type: "done", usage: { inputTokens: 4, outputTokens: 6, totalTokens: 10 } },
  ];
  abortOnSource = undefined;
  globalThis.fetch = (async () => { throw new Error("Unexpected network request in recovery fixture"); }) as typeof fetch;
  const factory = spyOn(ADAPTER_REGISTRY.devin, "create").mockImplementation((_provider, context) => ({
    name: "devin",
    reportsPhysicalSends: true,
    buildRequest() { throw new Error("runTurn fixture must not build HTTP requests"); },
    async *parseStream() { throw new Error("runTurn fixture must not parse HTTP responses"); },
    async runTurn(parsed, incoming, emit) {
      const send = incoming.sendBudget?.reserveDispatch({ sendClass: "initial", targetKey: `${context.providerId}/${parsed.modelId}` });
      if (send && (!send.allowed || !send.permit.use())) {
        emit({ type: "error", status: 429, code: "request_send_budget_exhausted", message: "Fixture shared send allowance exhausted" });
        return;
      }
      incoming.onPhysicalSend?.({ ordinal: 1 });
      calls.push({ model: parsed.modelId, parsed: structuredClone(parsed), headers: new Headers(incoming.headers) });
      const isSource = context.providerId === "source";
      let events = fallbackEvents;
      if (isSource) {
        events = sourceCalls > 0 && sourceRetryEvents ? sourceRetryEvents : sourceEvents;
        sourceCalls += 1;
      }
      for (const event of events) emit(event);
      if (isSource) abortOnSource?.abort();
    },
  }));
  restoreFactory = () => factory.mockRestore();
});

afterEach(() => {
  releaseSpend?.();
  releaseSpend = undefined;
  restoreFactory?.();
  restoreFactory = undefined;
  restoreChatFactory?.();
  restoreChatFactory = undefined;
  globalThis.fetch = originalFetch;
});

describe("routed compaction emergency integration", () => {
  test("text-only compaction projects historical images before the strip step", async () => {
    sourceEvents = [{ type: "text_delta", text: "Keep the chart result." }, { type: "done" }];
    const config = settings();
    config.providers.source!.noVisionModels = ["swe-2"];
    const oldImage = "data:image/png;base64,OLD_STRIP_FIXTURE";
    const pendingImage = "data:image/png;base64,PENDING_STRIP_FIXTURE";
    const payload = { ...body(), input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "Original chart" }, { type: "input_image", image_url: oldImage }] },
      { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Chart total: 42." }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "New chart" }, { type: "input_image", image_url: pendingImage }] },
      { type: "compaction_trigger" },
    ] };
    const originalStrip = visionModule.stripImagesInPlace;
    const atStrip: Array<{ messages: string; raw: string }> = [];
    const strip = spyOn(visionModule, "stripImagesInPlace").mockImplementation((parsed, budget) => {
      atStrip.push({ messages: JSON.stringify(parsed.context.messages), raw: JSON.stringify(parsed._rawBody) });
      return originalStrip(parsed, budget);
    });
    try {
      const response = await handleResponses(request(payload), config, { model: "", provider: "" });
      expect(response.ok).toBe(true);
      await response.text();
      expect(atStrip).toHaveLength(1);
      expect(atStrip[0]!.messages).not.toContain(oldImage);
      expect(atStrip[0]!.messages).toContain(COMPACTION_IMAGE_NOTE);
      expect(atStrip[0]!.messages).toContain(pendingImage);
      expect(atStrip[0]!.raw).toContain(oldImage);
      expect(JSON.stringify(payload)).toContain(oldImage);
      expect(JSON.stringify(calls[0]!.parsed.context.messages)).toContain(COMPACTION_IMAGE_NOTE);
    } finally {
      strip.mockRestore();
    }
  });

  test.each(["v1", "v2", "normal"])("historical image projection is compact-only (%s)", async mode => {
    sourceEvents = [{ type: "text_delta", text: "Preserve chart total 42 and source references." }, { type: "done" }];
    const oldImage = "data:image/png;base64,OLD_FIXTURE";
    const pendingImage = "data:image/png;base64,PENDING_FIXTURE";
    const payload = { ...body(false, mode === "v2"), input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "Source /fixtures/chart.png" }, { type: "input_image", image_url: oldImage }] },
      { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Chart total: 42." }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "Pending image /fixtures/new.png" }, { type: "input_image", image_url: pendingImage }] },
      ...(mode === "v2" ? [{ type: "compaction_trigger" }] : []),
    ] };
    const response = mode === "v1"
      ? await handleResponsesCompact(request(payload, "responses/compact"), settings(), { model: "", provider: "" })
      : await handleResponses(request(payload), settings(), { model: "", provider: "" });
    expect(response.ok).toBe(true);
    await response.text();
    expect(calls).toHaveLength(1);
    const sent = JSON.stringify(calls[0]!.parsed.context.messages);
    expect(sent.includes(oldImage)).toBe(mode === "normal");
    expect(sent).toContain(pendingImage);
    expect(sent).toContain("Chart total: 42.");
    expect(sent).toContain("Source /fixtures/chart.png");
    expect(JSON.stringify(calls[0]!.parsed._rawBody)).toContain(oldImage);
  });

  test("source success and ordinary requests never use the emergency model", async () => {
    sourceEvents = [{ type: "text_delta", text: "Source summary" }, { type: "done" }];
    for (const compact of [true, false]) {
      const response = await handleResponses(request(body(false, compact)), settings(), { model: "", provider: "" });
      expect((await response.json()).status).toBe("completed");
    }
    expect(calls.map(call => call.model)).toEqual(["swe-2", "swe-2"]);
  });

  test.each(["v1", "v2"])("recovers through a physical provider named combo (%s)", async mode => {
    const config = settings();
    config.providers.combo = config.providers.emergency!;
    config.compactionRecovery!.model = "combo/rescue";
    if (mode === "v1") delete config.combos;
    else config.combos = {};
    const log: RequestLogContext = { model: "", provider: "" };
    const response = mode === "v1"
      ? await handleResponsesCompact(request(body(false, false), "responses/compact"), config, log)
      : await handleResponses(request(), config, log);
    expect(response.ok).toBe(true);
    await response.text();
    expect(calls.map(call => call.model)).toEqual(["swe-2", "rescue"]);
    expect(log.provider).toBe("combo");
  });

  test.each(["v1", "v2"])("keeps recovery history off a saved target's cross-provider redirect (%s)", async mode => {
    const config = settings();
    config.providers.other = config.providers.emergency!;
    config.blockedModelRedirects = { "emergency/rescue": "other/redirected" };
    const log: RequestLogContext = { model: "", provider: "" };
    const response = mode === "v1"
      ? await handleResponsesCompact(request(body(false, false), "responses/compact"), config, log)
      : await handleResponses(request(), config, log);
    expect(response.status).toBe(mode === "v1" ? 502 : 200);
    if (mode === "v2") expect((await response.json()).status).toBe("failed");
    expect(calls.map(call => call.model)).toEqual(["swe-2"]);
    expect(log.provider).toBe("source");
  });

  test("a same-provider model redirect remains eligible for recovery", async () => {
    const config = settings();
    config.blockedModelRedirects = { rescue: "replacement" };
    const response = await handleResponses(request(), config, { model: "", provider: "" });
    expect((await response.json()).status).toBe("completed");
    expect(calls.map(call => call.model)).toEqual(["swe-2", "replacement"]);
  });

  test.each(["v1", "v2"])("preserves the source failure when a saved recovery selector becomes a combo alias (%s)", async mode => {
    const config = settings();
    config.combos = {
      shadow: { alias: "emergency/rescue", targets: [{ provider: "source", model: "other-target" }] },
    };
    const log: RequestLogContext = { model: "", provider: "" };
    const response = mode === "v1"
      ? await handleResponsesCompact(request(body(false, false), "responses/compact"), config, log)
      : await handleResponses(request(), config, log);
    expect(response.status).toBe(mode === "v1" ? 502 : 200);
    if (mode === "v2") expect((await response.json()).status).toBe("failed");
    expect(calls.map(call => call.model)).toEqual(["swe-2"]);
    expect(log.provider).toBe("source");
  });

  test("rechecks a recovery selector after the original attempt yields", async () => {
    const config = settings();
    const response = await handleResponses(request(), config, { model: "", provider: "" }, {
      onCompactionRecoveryAdapterEvent(event) {
        if (event.type === "error") {
          config.combos = {
            shadow: { alias: "emergency/rescue", targets: [{ provider: "source", model: "other-target" }] },
          };
        }
      },
    });
    expect(response.status).toBe(400);
    expect(calls.map(call => call.model)).toEqual(["swe-2"]);
  });

  test.each([false, true])("v2 failed terminal recovers once and retains user goals (stream=%s)", async stream => {
    const config = settings();
    const before = structuredClone(config);
    const completed: string[] = [];
    const log: RequestLogContext = { model: "", provider: "" };
    const response = await handleResponses(request(body(stream)), config, log, { onResponseComplete: model => completed.push(model) });
    let summary: string | null;
    if (stream) {
      const text = await response.text();
      expect(text).not.toContain("Source rejected compact fixture");
      const terminal = text.split("\n").filter(line => line.startsWith("data: ") && line !== "data: [DONE]")
        .map(line => JSON.parse(line.slice(6))).find(event => event.type === "response.completed");
      summary = decodeCompactionSummary(terminal.response.output.find((item: { type: string }) => item.type === "compaction").encrypted_content);
      expect(terminal.response.usage.total_tokens).toBe(10);
    } else {
      const json = await response.json();
      expect(json.status).toBe("completed");
      summary = decodeCompactionSummary(json.output.find((item: { type: string }) => item.type === "compaction").encrypted_content);
    }
    expect(summary).toContain("ALPHA-729");
    expect(summary).toContain("Latest goal: finish the report");
    expect(calls.map(call => call.model)).toEqual(["swe-2", "rescue"]);
    expect(calls[1]!.headers.has("authorization")).toBe(false);
    expect(calls[1]!.headers.has("chatgpt-account-id")).toBe(false);
    expect(calls[1]!.parsed.options.maxOutputTokens).toBe(512);
    expect(calls[1]!.parsed.context.tools).toBeUndefined();
    expect(completed).toEqual(["source/swe-2"]);
    expect(log.provider).toBe("emergency");
    expect(config).toEqual(before);
  });

  test.each([false, true])("v2 recovery preserves reasoning outside the summary on repeated compaction (stream=%s)", async stream => {
    const payload = body(stream);
    (payload.input as unknown[]).unshift({ type: "reasoning", summary: [{ type: "summary_text", text: "Exact preserved option reasoning." }] });
    const config = settings();
    config.reasoningRetention = { enabled: true };
    const output = async (response: Response) => {
      if (!stream) return (await response.json()).output;
      const events = (await response.text()).split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
      return events.find(event => event.type === "response.completed").response.output;
    };
    const first = await output(await handleResponses(request(payload), config, { model: "", provider: "" }));
    const data = decodeRetainedCompaction(first[0].encrypted_content)!;
    expect(data.reasoning[0]).toContain("Exact preserved option reasoning.");
    expect(data.summary).not.toContain("Exact preserved option reasoning.");
    expect(data.summary).toContain("ALPHA-729");
    expect(calls.map(call => call.model)).toEqual(["swe-2", "rescue"]);
    expect(JSON.stringify(calls.map(call => call.parsed.context.messages))).not.toContain("Exact preserved option reasoning.");
    const second = await output(await handleResponses(request({ ...payload, input: [...first, { type: "compaction_trigger" }] }), config, { model: "", provider: "" }));
    expect(decodeRetainedCompaction(second[0].encrypted_content)?.reasoning).toEqual(data.reasoning);
    expect(calls.map(call => call.model)).toEqual(["swe-2", "rescue", "swe-2", "rescue"]);
    expect(JSON.stringify(calls.map(call => call.parsed.context.messages))).not.toContain("Exact preserved option reasoning.");
  });

  test("v2 recovery forwards normalized additional instructions once to both source and emergency models", async () => {
    const config = settings();
    config.compactionAdditionalInstructions = "Keep exact error codes.\r\nList open blockers.";
    const response = await handleResponses(request(body(false)), config, { model: "", provider: "" });
    expect((await response.json()).status).toBe("completed");
    expect(calls.map(call => call.model)).toEqual(["swe-2", "rescue"]);
    for (const call of calls) {
      const promptText = call.parsed.context.messages.map(m => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n");
      expect(promptText.split("Keep exact error codes.\nList open blockers.").length - 1).toBe(1);
      expect(promptText).not.toContain("\r");
    }
  });

  test("routed v1 returns replacement history retaining original user text once", async () => {
    const response = await handleResponsesCompact(request(body(false, false), "responses/compact"), settings(), { model: "", provider: "" });
    expect(response.status).toBe(200);
    const json = await response.json();
    const output = JSON.stringify(json.output);
    expect(output).toContain("ALPHA-729");
    expect(output).toContain("Latest goal: finish the report");
    // Retained messages belong to v1 output items; embedding them in the summary duplicates the text.
    expect(output).not.toContain("Retained original user messages");
    expect(output.split("ALPHA-729").length - 1).toBe(1);
    expect(calls.map(call => call.model)).toEqual(["swe-2", "rescue"]);
  });

  test.each(["server_error", "compaction_invalid_summary"])("a zero-output JSON upstream failure (%s) with retryable false stays private and never sends a fallback", async code => {
    const error = { type: "server_error", code, message: "fixture upstream diagnostic" };
    sourceEvents = [{ type: "error", status: 502, code: error.code, message: error.message, errorType: error.type }];
    const original = request();
    const translatorBudget = createTranslatorBudget();
    const budget = createRequestExecutionBudget();
    try {
      const response = await runWithCompactionRecovery(
        original, settings(), { model: "", provider: "" }, { translatorBudget, sendBudget: budget },
        async (sent, config, log, options) => {
          const result = await handleResponses(sent, config, log, { ...options, compactionRecoveryAttempted: true });
          if (sent !== original) return result;
          await result.body?.cancel();
          return Response.json({ status: "failed", output: [], error, retryable: false });
        },
      );
      expect(calls.map(call => call.model)).toEqual(["swe-2"]);
      expect(budget.used).toBe(1);
      expect(response.status).toBe(502);
      expect(response.headers.get("x-should-retry")).toBe("false");
      expect(response.headers.get("retry-after")).toBeNull();
      expect(await response.json()).toMatchObject({ error: { code: "upstream_server_error", message: "The provider failed to complete the request." } });
    } finally { translatorBudget.dispose(); }
  });

  test("a buffered Vertex fallback preserves its local invalid-summary verdict and veto", async () => {
    const config = settings();
    config.compactionRecovery!.model = "emergency/gemini-3-pro";
    let fallbackSends = 0;
    config.providers.emergency = {
      adapter: "google", googleMode: "vertex", project: "fixture-project", location: "global",
      baseUrl: "https://aiplatform.googleapis.com", authMode: "key", apiKey: "fixture-only", models: ["gemini-3-pro"],
    };
    installCompactionHttpMock(config, (async () => {
      fallbackSends++;
      return Response.json({ candidates: [{ content: { parts: [] }, finishReason: "STOP" }] });
    }) as typeof fetch);
    const response = await handleResponses(request(), config, { model: "", provider: "" });
    expect(calls.map(call => call.model)).toEqual(["swe-2"]);
    expect(fallbackSends).toBe(1);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(response.headers.has("retry-after")).toBe(false);
    const json = await response.json();
    expect(json).toMatchObject({ status: "failed", retryable: false, output: [], error: { code: "compaction_invalid_summary" } });
    expect(json.last_error).toEqual(json.error);
  });

  test.each([
    { code: "upstream_reset_replay_refused", veto: "none", status: 502 },
    { code: "upstream_reset_replay_refused", veto: "body", status: 429 },
    { code: "upstream_reset_replay_refused", veto: "header", status: 429 },
    { code: "upstream_reset_replay_refused", veto: "adapter", status: 429 },
    { code: "upstream_response_refused", veto: "none", status: 429 },
  ])("buffered compaction refusal projects $code with $veto veto", async ({ code, veto, status }) => {
    const translatorBudget = createTranslatorBudget();
    const budget = createRequestExecutionBudget();
    const error = { type: "upstream_error", code, message: "Private compaction diagnostic" };
    sourceEvents = [{ type: "error", code, status: 503, message: error.message, ...(veto === "adapter" ? { retryable: false } : {}) }];
    setReplayRefusalRetryable(true);
    try {
      const original = request();
      const response = await runWithCompactionRecovery(original, settings(), { model: "", provider: "" },
        { translatorBudget, sendBudget: budget }, async (sent, config, log, options) => {
          const result = await handleResponses(sent, config, log, { ...options, compactionRecoveryAttempted: true });
          if (sent !== original) return result;
          await result.body?.cancel();
          return Response.json({ status: "failed", output: [], error, ...(veto === "body" ? { retryable: false } : {}) }, {
            headers: { "retry-after": "12", ...(veto === "header" ? { "x-should-retry": "false" } : {}) },
          });
        });
      expect(calls.map(call => call.model)).toEqual(["swe-2"]);
      expect(budget.used).toBe(1);
      expect(response.status).toBe(status);
      expect(response.headers.get("x-should-retry")).toBe(String(status === 502));
      expect(response.headers.has("retry-after")).toBe(false);
      expect(isNonReplayableResponse(response)).toBe(true);
      expect((await response.json()).error).toEqual({ type: "upstream_error", code, message: REPLAY_REFUSAL_MESSAGE });
    } finally {
      setReplayRefusalRetryable(false);
      translatorBudget.dispose();
    }
  });

  test("an adapter stream veto still stops compaction fallback after HTTP projection", async () => {
    const error = { type: "server_error", code: "server_error", message: "fixture upstream diagnostic" };
    sourceEvents = [{ type: "error", status: 502, code: error.code, message: error.message,
      errorType: error.type, retryable: false }];
    const original = request();
    const translatorBudget = createTranslatorBudget();
    const budget = createRequestExecutionBudget();
    try {
      const response = await runWithCompactionRecovery(
        original, settings(), { model: "", provider: "" }, { translatorBudget, sendBudget: budget },
        async (sent, config, log, options) => {
          const result = await handleResponses(sent, config, log, { ...options, compactionRecoveryAttempted: true });
          if (sent !== original) return result;
          await result.text();
          return Response.json({ error }, { status: 502 });
        },
      );
      expect(calls.map(call => call.model)).toEqual(["swe-2"]);
      expect(budget.used).toBe(1);
      expect(response.status).toBe(502);
      expect(response.headers.get("x-should-retry")).toBe("false");
      await response.text();
    } finally { translatorBudget.dispose(); }
  });

  test("the actual fallback Request strips inbound auth and account headers", async () => {
    const original = request();
    let fallbackHeaders: Headers | undefined;
    const response = await runWithCompactionRecovery(
      original, settings(), { model: "", provider: "" },
      { translatorBudget: createTranslatorBudget(), sendBudget: createRequestExecutionBudget() },
      async (sent, config, log, options) => {
        if (sent !== original) fallbackHeaders = new Headers(sent.headers);
        return handleResponses(sent, config, log, { ...options, compactionRecoveryAttempted: true });
      },
    );
    expect((await response.json()).status).toBe("completed");
    expect(calls.map(call => call.model)).toEqual(["swe-2", "rescue"]);
    expect(fallbackHeaders).toBeDefined();
    expect(fallbackHeaders!.has("authorization")).toBe(false);
    expect(fallbackHeaders!.has("chatgpt-account-id")).toBe(false);
  });

  test.each(["redirect", "combo"])("the recovery child refuses a late %s before dispatch", async kind => {
    const original = request();
    const translatorBudget = createTranslatorBudget();
    const config = settings();
    config.providers.other = config.providers.emergency!;
    let enteredChild = false;
    try {
      const response = await runWithCompactionRecovery(
        original, config, { model: "", provider: "" },
        { translatorBudget, sendBudget: createRequestExecutionBudget() },
        async (sent, config, log, options) => {
          if (sent !== original) {
            enteredChild = true;
            if (kind === "redirect") config.blockedModelRedirects = { "emergency/rescue": "other/redirected" };
            else config.combos = {
              shadow: { alias: "emergency/rescue", targets: [{ provider: "other", model: "redirected" }] },
            };
          }
          return handleResponses(sent, config, log, { ...options, compactionRecoveryAttempted: true });
        },
      );
      expect(response.status).toBe(400);
      expect(enteredChild).toBe(true);
      expect(calls.map(call => call.model)).toEqual(["swe-2"]);
      await response.text();
    } finally { translatorBudget.dispose(); }
  });

  test.each(["text/event-stream", "Text/Event-Stream", "TEXT/EVENT-STREAM; charset=UTF-8"])(
    "recovers a failed SSE compaction with Content-Type %s", async contentType => {
      const original = request(body(true));
      const translatorBudget = createTranslatorBudget();
      try {
        const response = await runWithCompactionRecovery(
          original, settings(), { model: "", provider: "" },
          { translatorBudget, sendBudget: createRequestExecutionBudget() },
          async (sent, config, log, options) => {
            const result = await handleResponses(sent, config, log, { ...options, compactionRecoveryAttempted: true });
            if (sent === original) {
              expect(result.status).toBe(200);
              expect(result.headers.get("content-type")).toContain("text/event-stream");
              result.headers.set("content-type", contentType);
            }
            return result;
          },
        );
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).not.toContain("Source rejected compact fixture");
        const terminal = text.split("\n").filter(line => line.startsWith("data: ") && line !== "data: [DONE]")
          .map(line => JSON.parse(line.slice(6))).find(event => event.type === "response.completed");
        const compact = terminal.response.output.find((item: { type: string }) => item.type === "compaction");
        expect(decodeCompactionSummary(compact.encrypted_content)).toContain("Work is pending; resume the report.");
        expect(calls.map(call => call.model)).toEqual(["swe-2", "rescue"]);
      } finally { translatorBudget.dispose(); }
    },
  );

  test("a history with Codex agent or effort records is not sent to another provider to summarize (#9185)", async () => {
    for (const record of [
      { type: "agent_message", author: "/root", recipient: "/root/reader", content: [{ type: "input_text", text: "read it" }] },
      { type: "configuration_update", reasoning: { effort: "low" } },
    ]) {
      calls = [];
      const payload = body(false);
      (payload.input as unknown[]).splice(2, 0, record);
      await handleResponses(request(payload), settings(), { model: "", provider: "" });
      expect(calls.map(call => call.model)).toEqual(["swe-2"]);
    }
  });

  test("a failed fallback returns and logs the original failure", async () => {
    fallbackEvents = [{ type: "error", status: 503, code: "server_is_overloaded", message: "Emergency overloaded fixture" }];
    const log: RequestLogContext = { model: "", provider: "" };
    const response = await handleResponses(request(body(false)), settings(), log);
    expect(response.status).toBe(400);
    expect(calls.map(call => call.model)).toEqual(["swe-2", "rescue"]);
    // The returned failure is the source's, so the log must describe it too — not the fallback's.
    expect(log.provider).toBe("source");
    expect(log.model).toBe("swe-2");
    expect(log.requestedAlias).toBe("source/swe-2");
    expect(log.activeAttempt).toBeUndefined();
    // The fallback's own failed attempt stays recorded; its wire status was a failed 200 terminal.
    expect(log.attempts?.map(attempt => attempt.status)).toEqual([400, 200]);
  });

  for (const code of ["upstream_response_refused", "upstream_reset_replay_refused", "server_is_overloaded"] as const) for (const fixedHttp of code === "server_is_overloaded" ? [false] : [false, true]) {
    test(`replay boundary: compaction publishes a terminal fallback refusal (${code}, HTTP refusal=${fixedHttp})`, async () => {
      const blocked = code !== "server_is_overloaded";
      sourceEvents = [{ type: "error", status: 502, code: "server_error", message: "Source unavailable fixture" }];
      fallbackEvents = [{ type: "error", status: blocked ? 429 : 503, code, message: "Emergency private diagnostic" }];
      const log: RequestLogContext = { model: "", provider: "" };
      const original = request(body(false));
      const translatorBudget = createTranslatorBudget();
      let response: Response;
      try {
        response = await runWithCompactionRecovery(original, settings(), log,
          { translatorBudget, sendBudget: createRequestExecutionBudget() }, async (sent, config, ctx, options) => {
            const result = await handleResponses(sent, config, ctx, { ...options, compactionRecoveryAttempted: true });
            if (sent === original || !fixedHttp || code === "server_is_overloaded") return result;
            await result.body?.cancel();
            return projectReplayRefusal(code);
          });
      } finally { translatorBudget.dispose(); }
      expect(calls.map(call => call.model)).toEqual(["swe-2", "rescue"]);
      expect(response.status).toBe(blocked ? 429 : 502);
      expect(response.headers.get("x-should-retry")).toBe(blocked ? "false" : null);
      expect(response.headers.get("retry-after")).toBeNull();
      const json = await response.json();
      if (blocked) expect(json.error).toEqual({ type: "upstream_error", code, message: REPLAY_REFUSAL_MESSAGE });
      expect(JSON.stringify(json)).not.toContain("Emergency private diagnostic");
      expect(log.provider).toBe(blocked ? "emergency" : "source");
      expect(log.model).toBe(blocked ? "rescue" : "swe-2");
    });
  }

  test("a buffered fallback retains a nested refusal and its explicit veto", async () => {
    const original = request();
    const translatorBudget = createTranslatorBudget();
    setReplayRefusalRetryable(true);
    try {
      const response = await runWithCompactionRecovery(original, settings(), { model: "", provider: "" },
        { translatorBudget, sendBudget: createRequestExecutionBudget() }, async (sent, config, log, options) => {
          const result = await handleResponses(sent, config, log, { ...options, compactionRecoveryAttempted: true });
          if (sent === original) return result;
          await result.body?.cancel();
          return Response.json({ status: "failed", output: [], error: {
            details: { code: "upstream_reset_replay_refused", retryable: false },
          } }, { headers: { "retry-after": "12" } });
        });
      expect(calls.map(call => call.model)).toEqual(["swe-2", "rescue"]);
      expect(response.status).toBe(429);
      expect(response.headers.get("x-should-retry")).toBe("false");
      expect(response.headers.has("retry-after")).toBe(false);
      expect((await response.json()).error).toEqual({ type: "upstream_error", code: "upstream_reset_replay_refused", message: REPLAY_REFUSAL_MESSAGE });
    } finally {
      setReplayRefusalRetryable(false);
      translatorBudget.dispose();
    }
  });

  test.each([false, true])("incomplete compaction replacement preserves its veto when present (%s)", async blocked => {
    sourceEvents = [{ type: "error", status: 502, code: "server_error", message: "Source unavailable fixture" }];
    const original = request(body(false));
    const translatorBudget = createTranslatorBudget();
    const log: RequestLogContext = { model: "", provider: "" };
    try {
      const response = await runWithCompactionRecovery(original, settings(), log,
        { translatorBudget, sendBudget: createRequestExecutionBudget() }, async (sent, config, ctx, options) => {
          const result = await handleResponses(sent, config, ctx, { ...options, compactionRecoveryAttempted: true });
          if (sent === original) return result;
          await result.body?.cancel();
          return Response.json({ status: "incomplete", output: [], incomplete_details: { reason: "private fixture" } },
            { headers: blocked ? { "x-should-retry": "false" } : {} });
        });
      expect(calls.map(call => call.model)).toEqual(["swe-2", "rescue"]);
      expect(response.headers.get("x-should-retry")).toBe(blocked ? "false" : null);
      expect(log.provider).toBe(blocked ? "emergency" : "source");
      const json = await response.json();
      if (blocked) expect(json).toMatchObject({ status: "failed", output: [], retryable: false });
      expect(JSON.stringify(json)).not.toContain("private fixture");
    } finally { translatorBudget.dispose(); }
  });

  test.each([false, true])("projects a generic fallback replay veto (buffered=%s)", async buffered => {
    sourceEvents = [{ type: "error", status: 502, code: "server_error", message: "Source unavailable fixture" }];
    const original = request(body(false));
    const translatorBudget = createTranslatorBudget();
    const error = { type: "server_error", code: buffered ? "compaction_invalid_summary" : "server_error",
      message: "Emergency private diagnostic", detail: "private error detail" };
    const headers = { "retry-after": "23", "x-provider-diagnostic": "private header" };
    try {
      const response = await runWithCompactionRecovery(original, settings(), { model: "", provider: "" },
        { translatorBudget, sendBudget: createRequestExecutionBudget() }, async (sent, config, ctx, options) => {
          const result = await handleResponses(sent, config, ctx, { ...options, compactionRecoveryAttempted: true });
          if (sent === original) return result;
          await result.body?.cancel();
          return buffered
            ? Response.json({ status: "failed", retryable: false, output: [], error, diagnostic: "private field" }, { headers })
            : Response.json({ error, diagnostic: "private field" }, {
              status: 503, headers: { ...headers, "x-should-retry": "false" },
            });
        });
      expect(calls.map(call => call.model)).toEqual(["swe-2", "rescue"]);
      expect(response.status).toBe(buffered ? 200 : 503);
      expect(response.headers.get("x-should-retry")).toBe("false");
      const payload = await response.json();
      expect(JSON.stringify(payload)).not.toContain("Emergency private diagnostic");
      expect(response.headers.get("retry-after")).toBeNull();
      expect(response.headers.get("x-provider-diagnostic")).toBeNull();
      if (buffered) {
        const fixed = { type: "server_error", code: null, message: "The provider failed to complete the request." };
        expect(payload).toEqual({ status: "failed", retryable: false, output: [], error: fixed, last_error: fixed });
      } else {
        expect(payload).toEqual({ error: { type: "server_error", code: "server_error",
          message: "Provider error 503: upstream diagnostic withheld for a non-replayable failure" } });
      }
    } finally { translatorBudget.dispose(); }
  });

  test("an existing unconditional override keeps its original logical model on recovery", async () => {
    const config = settings();
    config.compactionRouting = { model: "source/swe-2" };
    const payload = { ...body(), model: "source/normal", client_metadata: {
      "x-codex-turn-metadata": JSON.stringify({ request_kind: "compaction", compaction: { trigger: "manual" } }),
    } };
    const completed: string[] = [];
    const response = await handleResponses(request(payload), config, { model: "", provider: "" }, { onResponseComplete: model => completed.push(model) });
    expect((await response.json()).model).toBe("source/normal");
    expect(calls.map(call => call.model)).toEqual(["swe-2", "rescue"]);
    expect(completed).toEqual(["source/normal"]);
  });

  test.each([false, true])("fetch adapter hidden text then failure cannot replay (stream=%s)", async stream => {
    const config = settings();
    config.providers.source = { adapter: "openai-chat", authMode: "key", apiKey: "fixture-only", baseUrl: "https://source.example/v1" };
    const events: AdapterEvent[] = [{ type: "text_delta", text: "Private partial compact text" }, { type: "error", status: 500, errorType: "upstream_error", message: "Source failed after partial text" }];
    const factory = spyOn(ADAPTER_REGISTRY["openai-chat"], "create").mockImplementation(() => ({
      name: "openai-chat", buildRequest() { return { url: "https://source.example/v1/chat/completions", method: "POST", headers: {}, body: "{}" }; },
      async *parseStream() { yield* events; }, async parseResponse() { return events; },
    }));
    restoreChatFactory = () => factory.mockRestore();
    let fetches = 0;
    globalThis.fetch = (async () => { fetches++; return Response.json({ fixture: true }); }) as typeof fetch;
    const response = await handleResponses(request(body(stream)), config, { model: "", provider: "" });
    expect(await response.text()).toContain("Source failed after partial text");
    expect(fetches).toBe(1);
    expect(calls).toHaveLength(0);
  });

  test("fetch HTTP 500 authentication type survives client formatting and forbids recovery", async () => {
    const config = settings();
    config.providers.source = { adapter: "openai-chat", authMode: "key", apiKey: "fixture-only", baseUrl: "https://source.example/v1" };
    let fetches = 0;
    globalThis.fetch = (async () => {
      fetches++;
      return Response.json({ error: { type: "authentication_error", message: "denied" } }, { status: 500 });
    }) as typeof fetch;
    const response = await handleResponses(request(), config, { model: "", provider: "" });
    expect(response.status).toBe(500);
    await response.text();
    expect(fetches).toBe(1);
    expect(calls).toHaveLength(0);
  });

  test.each([[1, false], [2, false], [2, true]] as const)("fetch source and fetch emergency share cap=%s transient=%s", async (cap, transient) => {
    const config = settings();
    config.providers.source = { adapter: "openai-chat", authMode: "key", apiKey: "fixture-only", baseUrl: "https://source.example/v1" };
    config.providers.emergency = { adapter: "openai-chat", authMode: "key", apiKey: "fixture-only", baseUrl: "https://emergency.example/v1", ...(transient ? { transientRetryOn5xx: { attempts: 3 } } : {}) };
    const requests: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      requests.push(url);
      return url.includes("source.example")
        ? Response.json({ error: { type: "invalid_request_error", code: "context_length_exceeded", message: "Source input context is full" } }, { status: 400 })
        : Response.json({ choices: [{ message: { role: "assistant", content: "Resume the report." }, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 } });
    }) as typeof fetch;
    const budget = createRequestExecutionBudget({ maxTotalModelSends: cap, baseSendAllowance: cap, finalRecoveryAllowance: 0, maxAlternateTargetSends: 1, maxTargetTransitions: 1 });
    const response = await handleResponses(request(), config, { model: "", provider: "" }, { sendBudget: budget });
    const json = await response.json();
    expect(requests).toHaveLength(cap);
    expect(budget.used).toBe(cap);
    if (cap === 2) {
      expect(json.status).toBe("completed");
      expect(decodeCompactionSummary(json.output.find((item: { type: string }) => item.type === "compaction").encrypted_content)).toContain("ALPHA-729");
    } else expect(json.error.code).toBe("context_length_exceeded");
  });

  test.each([false, true])("externally booked source settles once (transient=%s)", async transient => {
    const config = settings();
    config.providers.source = { adapter: "openai-chat", authMode: "key", apiKey: "fixture-only", baseUrl: "https://source.example/v1", ...(transient ? { transientRetryOn5xx: { attempts: 3 } } : {}) };
    let sourceRequests = 0;
    globalThis.fetch = (async () => {
      sourceRequests++;
      return Response.json({ error: { code: "context_length_exceeded", message: "Source context is full" } }, { status: 400 });
    }) as typeof fetch;
    const budget = createRequestExecutionBudget({ maxTotalModelSends: 2, baseSendAllowance: 2, finalRecoveryAllowance: 0, maxAlternateTargetSends: 1, maxTargetTransitions: 1 });
    const reservation = budget.reserveDispatch({ sendClass: "initial", targetKey: "source/swe-2", countedExternally: true });
    expect(reservation.allowed).toBe(true);
    if (!reservation.allowed) throw new Error("synthetic source reservation refused");
    const response = await handleResponses(request(), config, { model: "", provider: "" }, {
      sendBudget: budget, comboDispatchPermit: reservation.permit,
    });
    expect((await response.json()).status).toBe("completed");
    expect(sourceRequests).toBe(1);
    expect(calls.map(call => call.model)).toEqual(["rescue"]);
    expect(budget.used).toBe(2);
    expect(reservation.permit.assumeCharge()).toBe(false);
    reservation.permit.release();
    expect(budget.used).toBe(2);
  });

  test("runTurn emergency consumes its prepaid permit once rather than taking another send", async () => {
    const budget = createRequestExecutionBudget({ maxTotalModelSends: 2, baseSendAllowance: 2, finalRecoveryAllowance: 0, maxAlternateTargetSends: 1, maxTargetTransitions: 1 });
    const response = await handleResponses(request(), settings(), { model: "", provider: "" }, { sendBudget: budget });
    expect((await response.json()).status).toBe("completed");
    expect(calls.map(call => call.model)).toEqual(["swe-2", "rescue"]);
    expect(budget.used).toBe(2);
  });

  test.each(["error", "eof"])("retained v2 compaction combo stops after a replay-unsafe runTurn %s", async outcome => {
    sourceEvents = [{ type: "heartbeat", replayUnsafe: true }, ...(outcome === "error" ? [sourceError] : [])];
    const config = settings();
    config.reasoningRetention = { enabled: true };
    config.compactionRecovery = undefined;
    config.combos = { [`retained-unsafe-${outcome}`]: {
      strategy: "failover", targets: [
        { provider: "source", model: "swe-2" },
        { provider: "emergency", model: "rescue" },
      ],
    } };
    const payload: Record<string, unknown> = { ...body(true), model: `combo/retained-unsafe-${outcome}` };
    (payload.input as unknown[]).unshift({ type: "reasoning", summary: [
      { type: "summary_text", text: "Preserve the exact reasoning without replaying local side effects." },
    ] });
    const translatorBudget = createTranslatorBudget();
    try {
      const response = await handleResponses(request(payload), config, { model: "", provider: "" }, { translatorBudget });
      const text = await response.text();
      expect(calls.map(call => call.model)).toEqual(["swe-2"]);
      // Preserve the adapter's explicit rejection status; EOF has no such status.
      expect(response.status).toBe(outcome === "error" ? 400 : 502);
      expect(isNonReplayableResponse(response)).toBe(true);
      expect(text).toContain(outcome === "error" ? "Source rejected compact fixture" : "Adapter ended before producing a response");
    } finally {
      translatorBudget.dispose();
    }
  });

  test("emergency transient 5xx retry cannot exceed the shared cap", async () => {
    const config = settings();
    config.providers.emergency = { adapter: "openai-chat", authMode: "key", apiKey: "fixture-only", baseUrl: "https://emergency.example/v1", transientRetryOn5xx: { attempts: 3 } };
    let emergencyRequests = 0;
    globalThis.fetch = (async () => {
      emergencyRequests++;
      return Response.json({ error: { code: "server_error", message: "Emergency unavailable" } }, { status: 500 });
    }) as typeof fetch;
    const budget = createRequestExecutionBudget({ maxTotalModelSends: 4, baseSendAllowance: 4, finalRecoveryAllowance: 0, maxAlternateTargetSends: 1, maxTargetTransitions: 1 });
    const response = await handleResponses(request(), config, { model: "", provider: "" }, { sendBudget: budget });
    expect(await response.text()).toContain("Source rejected compact fixture");
    expect(emergencyRequests).toBe(3);
    expect(1 + emergencyRequests).toBeLessThanOrEqual(4);
    expect(budget.used).toBe(1 + emergencyRequests);
  });

  test("an emergency rejected before sending refunds the unused reservation", async () => {
    const config = settings();
    config.providers.emergency = { adapter: "openai-chat", authMode: "key", baseUrl: "https://emergency.example/v1" };
    const budget = createRequestExecutionBudget();
    const response = await handleResponses(request(), config, { model: "", provider: "" }, { sendBudget: budget });
    expect(await response.text()).toContain("Source rejected compact fixture");
    expect(calls.map(call => call.model)).toEqual(["swe-2"]);
    expect(budget.used).toBe(1);
    expect(budget.alternateTargetSends).toBe(0);
  });

  test.each(["disabled", "generic-400", "policy", "auth", "partial", "side-effect", "same-model", "opaque", "continuation"])("keeps source failure: %s", async variant => {
    const config = settings();
    const payload = body(true);
    if (variant === "disabled") config.compactionRecovery!.allowDevinInvalidArgument = false;
    if (variant === "generic-400") sourceEvents = [{ ...sourceError, code: "invalid_request_error" } as AdapterEvent];
    if (variant === "policy") sourceEvents = [{ ...sourceError, code: "cyber_policy" } as AdapterEvent];
    if (variant === "auth") sourceEvents = [{ ...sourceError, status: 403, code: "permission_denied" } as AdapterEvent];
    if (variant === "partial") sourceEvents = [{ type: "text_delta", text: "Partial source text" }, sourceError];
    if (variant === "side-effect") sourceEvents = [{ type: "heartbeat", replayUnsafe: true }, sourceError];
    if (variant === "same-model") config.compactionRecovery!.model = "source/swe-2";
    if (variant === "opaque") (payload.input as unknown[]).unshift({ type: "compaction", encrypted_content: "native-opaque-fixture" });
    if (variant === "continuation") payload.previous_response_id = "missing-fixture";
    const response = await handleResponses(request(payload), config, { model: "", provider: "" });
    await response.text();
    expect(calls.filter(call => call.model === "rescue")).toHaveLength(0);
    if (variant !== "continuation") expect(calls.map(call => call.model)).toEqual(["swe-2"]);
  });

  test.each(["error", "empty", "truncated"])("failed emergency %s preserves the source error without recursive recovery", async outcome => {
    fallbackEvents = outcome === "error" ? [{ ...sourceError, message: "Different emergency failure" } as AdapterEvent]
      : outcome === "empty" ? [{ type: "done" }]
      : [{ type: "text_delta", text: "Truncated summary" }, { type: "done", stopReason: "max_tokens" }];
    const response = await handleResponses(request(), settings(), { model: "", provider: "" });
    const text = await response.text();
    expect(text).toContain("Source rejected compact fixture");
    expect(text).not.toContain("Different emergency failure");
    expect(calls.map(call => call.model)).toEqual(["swe-2", "rescue"]);
  });

  test("cancellation after source error does not dispatch emergency", async () => {
    abortOnSource = new AbortController();
    const response = await handleResponses(request(body(), "responses", abortOnSource.signal), settings(), { model: "", provider: "" });
    await response.text();
    expect(calls.map(call => call.model)).toEqual(["swe-2"]);
  });

  test("one shared send budget blocks emergency when the source consumes the allowance", async () => {
    const sendBudget = createRequestExecutionBudget({ maxTotalModelSends: 1, baseSendAllowance: 1, finalRecoveryAllowance: 0, maxAlternateTargetSends: 0, maxTargetTransitions: 0 });
    const translatorBudget = createTranslatorBudget();
    try {
      const response = await handleResponses(request(), settings(), { model: "", provider: "" }, { sendBudget, translatorBudget });
      await response.text();
      expect(calls.map(call => call.model)).toEqual(["swe-2"]);
      expect(sendBudget.used).toBe(1);
      // The ingress-owned body observation remains until its caller disposes the shared budget;
      // the additional recovery snapshot has already released its separate retained charge.
      expect(translatorBudget.snapshot().currentBytes).toBe(jsonUtf8Bytes(body()));
    } finally { translatorBudget.dispose(); }
    expect(translatorBudget.snapshot().currentBytes).toBe(0);
  });

  test("canonical native v1 stays on its existing compact path and never invokes routed recovery", async () => {
    const config = settings();
    config.providers["openai-apikey"] = { adapter: "openai-responses", authMode: "key", baseUrl: "https://api.openai.com/v1", apiKey: "fixture-only" };
    const urls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      urls.push(String(input));
      return Response.json({ error: { code: "invalid_argument", message: "Native compact fixture failure" } }, { status: 400 });
    }) as typeof fetch;
    const response = await handleResponsesCompact(request({ ...body(false, false), model: "openai-apikey/gpt-4.1" }, "responses/compact"), config, { model: "", provider: "" });
    expect(response.status).toBe(400);
    await response.text();
    expect(urls).toEqual(["https://api.openai.com/v1/responses/compact"]);
    expect(calls).toHaveLength(0);
  });

  test("client-owned shell, computer and patch history is not forwarded to another compaction provider", async () => {
    for (const type of [
      "local_shell_call", "local_shell_call_output",
      "shell_call", "shell_call_output",
      "computer_call", "computer_call_output",
      "apply_patch_call", "apply_patch_call_output",
    ]) {
      calls = [];
      const payload = body(false);
      (payload.input as unknown[]).splice(2, 0, { type, call_id: "call_client" });
      await handleResponses(request(payload), settings(), { model: "", provider: "" });
      // Translated routes reject computer_call_output before dispatch; the other pairs reach the
      // source model and must still not be forwarded to the cross-provider compaction fallback.
      expect(calls.map(call => call.model)).toEqual(type === "computer_call_output" ? [] : ["swe-2"]);
    }
  });

  test("nameless client tool declarations are not forwarded to another compaction provider", async () => {
    for (const type of ["local_shell", "computer_use", "computer_use_preview"]) {
      calls = [];
      const payload = body(false);
      payload.tools = [{ type: "function", name: "read" }, { type }];
      await handleResponses(request(payload), settings(), { model: "", provider: "" });
      expect(calls.map(call => call.model)).toEqual(["swe-2"]);
    }
  });
});


describe("emergency compaction provider allowance matrix", () => {
  // Independent expected counts: attempts 1/2/3 across shared caps 2/3/4.
  test.each([
    [1, 2, false, 1], [1, 3, false, 1], [1, 4, false, 1],
    [2, 2, false, 1], [2, 3, false, 2], [2, 4, false, 2],
    [3, 2, false, 1], [3, 3, false, 2], [3, 4, false, 3],
    [1, 2, true, 1], [1, 3, true, 1], [1, 4, true, 1],
    [2, 2, true, 1], [2, 3, true, 2], [2, 4, true, 2],
    [3, 2, true, 1], [3, 3, true, 2], [3, 4, true, 3],
  ] as const)("attempts=%s shared cap=%s reset policy=%s allows %s emergency sends", async (attempts, sharedCap, resetPolicy, expectedEmergencySends) => {
    const config = settings();
    config.providers.emergency = {
      adapter: "openai-chat", authMode: "key", apiKey: "fixture-only", baseUrl: "https://emergency.example/v1",
      transientRetryOn5xx: { attempts }, ...(resetPolicy ? { retryOnReset: {} } : {}),
    };
    let emergencyRequests = 0;
    globalThis.fetch = (async () => {
      emergencyRequests++;
      return Response.json({ error: { code: "server_error", message: "Emergency unavailable" } }, { status: 500 });
    }) as typeof fetch;
    const budget = createRequestExecutionBudget({ maxTotalModelSends: sharedCap, baseSendAllowance: sharedCap, finalRecoveryAllowance: 0, maxAlternateTargetSends: 1, maxTargetTransitions: 1 });
    const response = await handleResponses(request(), config, { model: "", provider: "" }, { sendBudget: budget });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Source rejected compact fixture");
    expect(calls.map(call => call.model)).toEqual(["swe-2"]);
    expect(emergencyRequests).toBe(expectedEmergencySends);
    expect(budget.used).toBe(1 + emergencyRequests);
    expect(budget.used).toBeLessThanOrEqual(sharedCap);
  });
});

describe("same-route compaction overflow shrink", () => {
  const overflow: AdapterEvent = {
    type: "error", status: 400, code: "context_length_exceeded", errorType: "invalid_request_error",
    message: "Prompt is too long: 65618 tokens > 65536 maximum context length",
  };
  const bigOutput = "HEAD-MARK " + "0123456789abcdef".repeat(10_000) + " TAIL-MARK";
  function bigBody(stream = false, compact = true): Record<string, unknown> {
    return {
      model: "source/swe-2", stream, store: false, max_output_tokens: 512,
      input: [
        { type: "message", role: "user", content: "Remember marker ALPHA-729." },
        { type: "function_call", call_id: "call_ls", name: "exec_command", arguments: "{\"cmd\":\"ls\"}" },
        { type: "function_call_output", call_id: "call_ls", output: bigOutput },
        { type: "message", role: "assistant", content: "Listed." },
        { type: "message", role: "user", content: "Latest goal: finish the report, preserve the marker." },
        ...(compact ? [{ type: "compaction_trigger" }] : []),
      ],
    };
  }
  function shrinkSettings(withEmergency: boolean): OcxConfig {
    const config = settings();
    config.compactionOverflowShrink = true;
    if (!withEmergency) delete config.compactionRecovery;
    return config;
  }
  const sentText = (index: number) => JSON.stringify(calls[index]!.parsed.context.messages);

  beforeEach(() => {
    sourceEvents = [overflow];
    sourceRetryEvents = [{ type: "text_delta", text: "Shrunk summary keeps ALPHA-729." }, { type: "done" }];
  });

  test.each([false, true])("v2 overflow retries its own route once with a trimmed input (emergency configured=%s)", async withEmergency => {
    const log: RequestLogContext = { model: "", provider: "" };
    const response = await handleResponses(request(bigBody()), shrinkSettings(withEmergency), log);
    const json = await response.json();
    expect(json.status).toBe("completed");
    expect(calls.map(call => call.model)).toEqual(["swe-2", "swe-2"]);
    expect(sentText(0)).not.toContain("characters omitted by OpenCodeX");
    expect(sentText(1)).toContain("characters omitted by OpenCodeX");
    expect(sentText(1)).toContain("HEAD-MARK");
    expect(sentText(1)).toContain("TAIL-MARK");
    expect(sentText(1)).toContain("Latest goal: finish the report");
    expect(sentText(1).length).toBeLessThan(sentText(0).length * 0.9);
    const summary = decodeCompactionSummary(json.output.find((item: { type: string }) => item.type === "compaction").encrypted_content);
    expect(summary).toContain("Shrunk summary keeps ALPHA-729.");
    expect(summary).toContain("OpenCodeX note: the first compaction attempt exceeded the model's context window");
    expect(summary).toContain("Latest goal: finish the report");
    expect(log.provider).toBe("source");
  });

  test("streaming v2 carries the same recovered summary", async () => {
    const response = await handleResponses(request(bigBody(true)), shrinkSettings(false), { model: "", provider: "" });
    const terminal = (await response.text()).split("\n").filter(line => line.startsWith("data: {"))
      .map(line => JSON.parse(line.slice(6))).find(event => event.type === "response.completed");
    const summary = decodeCompactionSummary(terminal.response.output.find((item: { type: string }) => item.type === "compaction").encrypted_content);
    expect(summary).toContain("OpenCodeX note");
    expect(calls.map(call => call.model)).toEqual(["swe-2", "swe-2"]);
  });

  test("routed v1 returns replacement history from the shrunk retry", async () => {
    const response = await handleResponsesCompact(request(bigBody(false, false), "responses/compact"), shrinkSettings(false), { model: "", provider: "" });
    expect(response.status).toBe(200);
    const output = JSON.stringify((await response.json()).output);
    expect(output).toContain("Shrunk summary keeps ALPHA-729.");
    expect(output).toContain("OpenCodeX note");
    expect(output).toContain("Latest goal: finish the report");
    expect(calls.map(call => call.model)).toEqual(["swe-2", "swe-2"]);
  });

  test("off by default: an overflow without the opt-in keeps the original failure", async () => {
    const config = settings();
    delete config.compactionRecovery;
    const response = await handleResponses(request(bigBody()), config, { model: "", provider: "" });
    expect((await response.json()).status).toBe("failed");
    expect(calls.map(call => call.model)).toEqual(["swe-2"]);
  });

  test("a non-overflow failure still goes to the emergency model", async () => {
    sourceEvents = [sourceError];
    const response = await handleResponses(request(bigBody()), shrinkSettings(true), { model: "", provider: "" });
    expect((await response.json()).status).toBe("completed");
    expect(calls.map(call => call.model)).toEqual(["swe-2", "rescue"]);
    expect(sentText(1)).not.toContain("characters omitted by OpenCodeX");
  });

  test("nothing to trim keeps the original failure and sends nothing more", async () => {
    const usersOnly = { ...body(), input: [
      { type: "message", role: "user", content: "Remember marker ALPHA-729." },
      { type: "message", role: "user", content: "Latest goal: finish the report, preserve the marker." },
      { type: "compaction_trigger" },
    ] };
    const response = await handleResponses(request(usersOnly), shrinkSettings(false), { model: "", provider: "" });
    expect(response.status).toBe(400);
    expect(calls.map(call => call.model)).toEqual(["swe-2"]);
  });

  test("a lone assistant turn is enough to retry once without it", async () => {
    const response = await handleResponses(request(body()), shrinkSettings(false), { model: "", provider: "" });
    expect((await response.json()).status).toBe("completed");
    expect(calls.map(call => call.model)).toEqual(["swe-2", "swe-2"]);
    expect(sentText(0)).toContain("Recorded.");
    expect(sentText(1)).not.toContain("Recorded.");
  });

  test("a retry that overflows again returns the original failure; there is no second retry", async () => {
    sourceRetryEvents = [overflow];
    const log: RequestLogContext = { model: "", provider: "" };
    const response = await handleResponses(request(bigBody()), shrinkSettings(true), log);
    expect(response.status).toBe(400);
    expect(calls.map(call => call.model)).toEqual(["swe-2", "swe-2"]);
    expect(log.provider).toBe("source");
  });

  test("partial output before the overflow is never replayed", async () => {
    sourceEvents = [{ type: "text_delta", text: "partial" }, overflow];
    await (await handleResponses(request(bigBody()), shrinkSettings(false), { model: "", provider: "" })).text();
    expect(calls.map(call => call.model)).toEqual(["swe-2"]);
  });

  test.each(["v2", "v1"] as const)("%s: a shrunk retry that still overflows with emergency configured sends twice to the source and never to the emergency model", async kind => {
    // The oversized tool result sits inside the only model round, so only trimming can help.
    sourceRetryEvents = [{ ...overflow, message: "Prompt is too long: 40100 tokens > 32768 maximum context length" }];
    const log: RequestLogContext = { model: "", provider: "" };
    const response = kind === "v2"
      ? await handleResponses(request(bigBody()), shrinkSettings(true), log)
      : await handleResponsesCompact(request(bigBody(false, false), "responses/compact"), shrinkSettings(true), log);
    const text = await response.text();
    expect(response.status).toBe(400);
    expect(text).toContain("context_length_exceeded");
    expect(text).toContain("65618 tokens > 65536");
    expect(text).not.toContain("40100 tokens");
    expect(sourceCalls).toBe(2);
    expect(calls.map(call => call.model)).toEqual(["swe-2", "swe-2"]);
    expect(sentText(0)).not.toContain("characters omitted by OpenCodeX");
    expect(sentText(1)).toContain("characters omitted by OpenCodeX");
    expect(sentText(1)).toContain("Remember marker ALPHA-729.");
    expect(sentText(1)).toContain("Latest goal: finish the report");
    expect(sentText(1).length).toBeLessThan(sentText(0).length * 0.9);
    expect(log.provider).toBe("source");
  });

  test.each(["off", "on"] as const)("history made only of protected items is never shrunk or retried on the source (emergency %s)", async emergency => {
    const withEmergency = emergency === "on";
    const seed = { type: "function_call_output", id: "seed_1", name: "spawn_agent", namespace: "multi_agent", output: "Delegated task MARKER-TASK-55." };
    const payload = { ...body(), input: [
      { type: "message", role: "system", content: "System rule MARKER-SYS-11." },
      { type: "message", role: "developer", content: "Developer rule MARKER-DEV-12." },
      seed,
      { type: "compaction", encrypted_content: encodeCompactionSummary("Earlier summary MARKER-CMP-13.") },
      { type: "message", role: "user", content: "Remember marker ALPHA-729. " + "keep ".repeat(20_000) },
      { type: "message", role: "user", content: "Latest goal: finish the report, preserve the marker." },
      { type: "compaction_trigger" },
    ] };
    const response = await handleResponses(request(payload), shrinkSettings(withEmergency), { model: "", provider: "" });
    expect(sourceCalls).toBe(1);
    expect(calls.map(call => call.model)).toEqual(withEmergency ? ["swe-2", "rescue"] : ["swe-2"]);
    if (!withEmergency) {
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("65618 tokens > 65536");
      return;
    }
    expect((await response.json()).status).toBe("completed");
    const sent = JSON.stringify(calls[1]!.parsed.context);
    expect(sent).not.toContain("characters omitted by OpenCodeX");
    for (const marker of ["MARKER-SYS-11", "MARKER-DEV-12", "MARKER-TASK-55", "MARKER-CMP-13", "Latest goal: finish the report"]) {
      expect(sent).toContain(marker);
    }
    expect(sent.split("keep ").length - 1).toBe(20_000);
  });

  test("a Codex pre-turn model-downshift compaction that overflows the smaller model is retried shrunk", async () => {
    // Switching an existing long thread to a smaller-window model makes Codex compact on the new
    // model before the turn. That compaction carries the whole history and can itself overflow.
    const metadata = JSON.stringify({
      request_kind: "compaction", thread_id: "thr_shrink_fixture", turn_id: "turn_shrink_fixture",
      compaction: { trigger: "auto", reason: "model_downshift", implementation: "responses_compaction_v2", phase: "pre_turn", strategy: "memento" },
    });
    const downshift = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", session_id: "recovery-fixture", "x-codex-turn-metadata": metadata },
      body: JSON.stringify(bigBody()),
    });
    const log: RequestLogContext = { model: "", provider: "" };
    const json = await (await handleResponses(downshift, shrinkSettings(false), log)).json();
    expect(json.status).toBe("completed");
    expect(calls.map(call => call.model)).toEqual(["swe-2", "swe-2"]);
    expect(sentText(1)).toContain("characters omitted by OpenCodeX");
    expect(log.provider).toBe("source");
  });

  test("a same-route shrink keeps one redirect hop: a -> b stays on b even when b -> c is also configured", async () => {
    const config = shrinkSettings(false);
    config.blockedModelRedirects = { "swe-2": "swe-3", "swe-3": "swe-4" };
    const response = await handleResponses(request(bigBody()), config, { model: "", provider: "" });
    expect((await response.json()).status).toBe("completed");
    expect(calls.map(call => call.model)).toEqual(["swe-3", "swe-3"]);
  });

  test("a same-route shrink re-sends the first attempt's credentials to the same destination", async () => {
    const original = request(bigBody());
    const sent: Headers[] = [];
    const response = await runWithCompactionRecovery(
      original, shrinkSettings(false), { model: "", provider: "" },
      { translatorBudget: createTranslatorBudget(), sendBudget: createRequestExecutionBudget() },
      async (child, config, log, options) => {
        sent.push(new Headers(child.headers));
        return handleResponses(child, config, log, { ...options, compactionRecoveryAttempted: true });
      },
    );
    expect((await response.json()).status).toBe("completed");
    expect(sent).toHaveLength(2);
    expect(sent[0]!.get("authorization")).toBe("Bearer inbound-fixture");
    expect(sent[1]!.get("authorization")).toBe(sent[0]!.get("authorization"));
    expect(sent[1]!.get("chatgpt-account-id")).toBe(sent[0]!.get("chatgpt-account-id"));
  });

  test("a delegated sub-agent task seed survives the shrink untouched", async () => {
    // Larger than the oversized tool output, so trimming it would be the cheapest cut if it were a tool result.
    const task = "Delegated task MARKER-TASK-55: " + "keep every constraint. ".repeat(9_000);
    const seed = { type: "function_call_output", id: "seed_1", name: "spawn_agent", namespace: "multi_agent", output: task };
    const payload = bigBody();
    (payload.input as unknown[]).unshift(seed);
    const json = await (await handleResponses(request(payload), shrinkSettings(false), { model: "", provider: "" })).json();
    expect(json.status).toBe("completed");
    expect(calls.map(call => call.model)).toEqual(["swe-2", "swe-2"]);
    expect(sentText(1)).toContain("MARKER-TASK-55");
    expect(sentText(1).split("keep every constraint.").length - 1).toBe(9_000);
    expect(sentText(1)).toContain("characters omitted by OpenCodeX");
  });

  test.each([false, true])("a source reached through a cross-provider redirect skips the shrink (emergency configured=%s)", async withEmergency => {
    const config = shrinkSettings(withEmergency);
    config.providers.relay = { ...config.providers.source! };
    config.blockedModelRedirects = { "relay/swe-2": "source/swe-2" };
    const response = await handleResponses(request({ ...bigBody(), model: "relay/swe-2" }), config, { model: "", provider: "" });
    expect(calls.map(call => call.model)).toEqual(withEmergency ? ["swe-2", "rescue"] : ["swe-2"]);
    if (withEmergency) {
      expect((await response.json()).status).toBe("completed");
      expect(sentText(1)).not.toContain("characters omitted by OpenCodeX");
    } else {
      expect(response.status).toBe(400);
      await response.text();
    }
  });

  test("reasoning held by local retention survives the shrink and reaches the retained compaction", async () => {
    // A routed v2 attempt keeps reasoning out of the summarizer request when retention is on, so
    // the shrink must neither count it nor drop it with the assistant turn it opened.
    const config = shrinkSettings(false);
    config.reasoningRetention = { enabled: true };
    const payload = { ...body(), input: [
      { type: "message", role: "user", content: "Remember marker ALPHA-729." },
      { type: "reasoning", summary: [{ type: "summary_text", text: "REASONING-MARK-31 " + "weigh the options carefully. ".repeat(1_000) }] },
      { type: "message", role: "assistant", content: "Long draft ASSISTANT-MARK. " + "draft line. ".repeat(4_000) },
      { type: "message", role: "user", content: "Latest goal: finish the report, preserve the marker." },
      { type: "compaction_trigger" },
    ] };
    const json = await (await handleResponses(request(payload), config, { model: "", provider: "" })).json();
    expect(json.status).toBe("completed");
    expect(calls.map(call => call.model)).toEqual(["swe-2", "swe-2"]);
    expect(sentText(0)).toContain("ASSISTANT-MARK");
    expect(sentText(1)).not.toContain("ASSISTANT-MARK");
    expect(sentText(0) + sentText(1)).not.toContain("REASONING-MARK-31");
    const data = decodeRetainedCompaction(json.output[0].encrypted_content);
    expect(data?.reasoning[0]).toContain("REASONING-MARK-31");
    expect(data?.summary).toContain("Shrunk summary keeps ALPHA-729.");
    expect(data?.summary).toContain("OpenCodeX note");
  });

  test("a reasoning-only round is never a shrink, so the emergency model runs", async () => {
    // Whether a route sends reasoning depends on retention, the parser and the adapter. Here the
    // translated route never sends this native ciphertext, so removing it alone would spend the one
    // retry on the same upstream input and skip the emergency model.
    const payload = { ...body(), input: [
      { type: "message", role: "user", content: "Remember marker ALPHA-729." },
      { type: "reasoning", id: "rs_native", summary: [], encrypted_content: "gAAAAB" + "0123456789abcdef".repeat(12_500) },
      { type: "message", role: "user", content: "Latest goal: finish the report, preserve the marker." },
      { type: "compaction_trigger" },
    ] };
    const response = await handleResponses(request(payload), shrinkSettings(true), { model: "", provider: "" });
    expect((await response.json()).status).toBe("completed");
    expect(calls.map(call => call.model)).toEqual(["swe-2", "rescue"]);
    expect(sentText(1)).not.toContain("characters omitted by OpenCodeX");
  });

  test.each([false, true])("an empty assistant turn is never a shrink, so the emergency model runs (empty assistant=%s)", async withEmpty => {
    // The parser builds no text from an empty assistant message and Devin omits that turn, so
    // removing it would send the same upstream history again.
    const payload = { ...body(), input: [
      { type: "message", role: "user", content: "Remember marker ALPHA-729. " + "Keep every constraint. ".repeat(4_000) },
      ...(withEmpty ? [{ type: "message", role: "assistant", content: [] }] : []),
      { type: "message", role: "user", content: "Latest goal: finish the report, preserve the marker." },
      { type: "compaction_trigger" },
    ] };
    const response = await handleResponses(request(payload), shrinkSettings(true), { model: "", provider: "" });
    expect((await response.json()).status).toBe("completed");
    expect(calls.map(call => call.model)).toEqual(["swe-2", "rescue"]);
    expect(sentText(1)).not.toContain("characters omitted by OpenCodeX");
  });

  test("the final answer that bounds an earlier image's omission is never removed, so the emergency model runs", async () => {
    const payload = { ...body(), input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "Original chart" }, { type: "input_image", image_url: "data:image/png;base64,OLD_SHRINK_FIXTURE" }] },
      { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Chart total: 42. " + "Detail line. ".repeat(4_000) }] },
      { type: "message", role: "user", content: "Latest goal: finish the report, preserve the marker." },
      { type: "compaction_trigger" },
    ] };
    const response = await handleResponses(request(payload), shrinkSettings(true), { model: "", provider: "" });
    expect((await response.json()).status).toBe("completed");
    expect(calls.map(call => call.model)).toEqual(["swe-2", "rescue"]);
    expect(sentText(0)).toContain(COMPACTION_IMAGE_NOTE);
    expect(sentText(0)).not.toContain("OLD_SHRINK_FIXTURE");
  });

  test("retention keeps reasoning in place only on a routed v2 attempt that withholds it", () => {
    const config = settings();
    const native = { type: "reasoning", summary: [], encrypted_content: "gAAAAB-native" };
    const readable = { type: "reasoning", summary: [{ type: "summary_text", text: "plan" }] };
    const localOnly = (kind: "compaction-v1" | "compaction-v2", input: unknown[] = [native, readable]) =>
      compactionShrinkSizing(config, kind, input).localOnly!;
    expect(localOnly("compaction-v2")(readable)).toBe(false);
    expect(localOnly("compaction-v2")(native)).toBe(false);
    config.reasoningRetention = { enabled: true };
    expect(localOnly("compaction-v2")(readable)).toBe(true);
    expect(localOnly("compaction-v2")(native)).toBe(true);
    expect(localOnly("compaction-v1")(readable)).toBe(false);
    // Without readable reasoning, retention leaves the body unchanged.
    expect(localOnly("compaction-v2", [native])(native)).toBe(false);
  });

  test("with retention on but no readable reasoning, a redacted reasoning block leaves with its round", () => {
    // prepareCompactionRetention leaves the body unchanged when no reasoning is readable, so a
    // redacted-only block is not held locally and leaves with the assistant turn it opened.
    const config = settings();
    config.reasoningRetention = { enabled: true };
    const redacted = { type: "reasoning", summary: [], encrypted_content: encodeReasoningEnvelope({ red: ["REDACTED-" + "r".repeat(60_000)] }) };
    const input = [
      { type: "message", role: "user", content: "Remember marker ALPHA-729." },
      redacted,
      { type: "message", role: "assistant", content: "Short draft." },
      { type: "message", role: "user", content: "Latest goal." },
      { type: "compaction_trigger" },
    ];
    const sizing = compactionShrinkSizing(config, "compaction-v2", input);
    expect(sizing.localOnly!(redacted)).toBe(false);
    const result = shrinkCompactionInputForOverflow(input, 0.5, sizing);
    expect(JSON.stringify(result.input)).not.toContain("REDACTED-");
    expect(result.droppedItems).toBe(2);
    // Readable reasoning anywhere in the history makes retention withhold every reasoning item.
    const withReadable = [{ type: "reasoning", summary: [{ type: "summary_text", text: "plan" }] }, ...input];
    expect(compactionShrinkSizing(config, "compaction-v2", withReadable).localOnly!(redacted)).toBe(true);
  });

  test("an earlier retained envelope counts at the size the provider receives and stays unchanged", () => {
    const config = settings();
    config.reasoningRetention = { enabled: true };
    const frames = applyReasoningRetention([{ type: "reasoning", summary: [{ type: "summary_text", text: "EARLIER-REASONING " + "r".repeat(120_000) }] }],
      { archiveDir: "/nonexistent-archive-dir" }).retainedReasoning!;
    const envelope = { type: "compaction", encrypted_content: encodeRetainedCompaction("Earlier summary.", frames.map(frame => frame.content[0]!.text)) };
    const tail = [
      { type: "message", role: "user", content: "Remember marker ALPHA-729." },
      { type: "function_call", call_id: "c1", name: "exec_command", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "LOG-HEAD " + "0123456789abcdef".repeat(2_500) },
      { type: "message", role: "user", content: "Latest goal." },
      { type: "compaction_trigger" },
    ];
    const run = (input: unknown[]) => shrinkCompactionInputForOverflow(input, 0.5, compactionShrinkSizing(config, "compaction-v2", input));
    const fromEnvelope = run([envelope, ...tail]);
    const fromExpanded = run([...(expandRetainedCompactionInput([envelope]) as unknown[]), ...tail]);
    for (const result of [fromEnvelope, fromExpanded]) {
      expect(result.droppedItems).toBe(0);
      expect(result.trimmedOutputs).toBe(1);
    }
    expect(fromEnvelope.beforeChars).toBe(fromExpanded.beforeChars);
    expect(fromEnvelope.input[0]).toBe(envelope);
  });

  test("a shrunk v2 retry keeps the reasoning of an earlier retained compaction", async () => {
    const config = shrinkSettings(false);
    config.reasoningRetention = { enabled: true };
    const frames = applyReasoningRetention([{ type: "reasoning", summary: [{ type: "summary_text", text: "EARLIER-REASONING-77 keep this." }] }],
      { archiveDir: "/nonexistent-archive-dir" }).retainedReasoning!;
    const payload = bigBody();
    (payload.input as unknown[]).unshift({ type: "compaction", encrypted_content: encodeRetainedCompaction("Earlier summary.", frames.map(frame => frame.content[0]!.text)) });
    const json = await (await handleResponses(request(payload), config, { model: "", provider: "" })).json();
    expect(json.status).toBe("completed");
    expect(calls.map(call => call.model)).toEqual(["swe-2", "swe-2"]);
    expect(sentText(1)).toContain("characters omitted by OpenCodeX");
    expect(sentText(1)).toContain("Earlier summary.");
    expect(sentText(0) + sentText(1)).not.toContain("EARLIER-REASONING-77");
    expect(decodeRetainedCompaction(json.output[0].encrypted_content)?.reasoning.join("\n")).toContain("EARLIER-REASONING-77");
  });
});
