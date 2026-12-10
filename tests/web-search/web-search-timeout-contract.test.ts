import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import type { AdapterFetchContext, ProviderAdapter } from "../../src/adapters/base";
import { parseRequest } from "../../src/responses/parser";
import { responseWithDeferredRequestLog, type RequestLogEntry } from "../../src/server";
import type { AdapterEvent, OcxProviderConfig } from "../../src/types";
import { runWithWebSearch as runWithWebSearchProduction, type WebSearchLoopDeps } from "../../src/web-search/loop";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

function runWithWebSearch(
  deps: Omit<WebSearchLoopDeps, "incomingMeta"> & { incomingMeta?: WebSearchLoopDeps["incomingMeta"] },
): Promise<Response> {
  return runWithWebSearchProduction({
    ...deps,
    incomingMeta: deps.incomingMeta ?? {
      headers: new Headers(),
      translatorBudget: createTestTranslatorBudget(),
    },
  });
}

const originalFetch = globalThis.fetch;
let cleanupDeadlineFixture: (() => void) | undefined;

afterEach(() => {
  cleanupDeadlineFixture?.();
  cleanupDeadlineFixture = undefined;
  globalThis.fetch = originalFetch;
});

const forwardProvider: OcxProviderConfig = {
  adapter: "openai-responses",
  baseUrl: "https://chatgpt.test/v1",
  authMode: "forward",
};

function parsed() {
  return parseRequest({
    model: "routed/model",
    input: "Search current docs",
    stream: true,
    tools: [{ type: "web_search" }],
  });
}

function deps(adapter: ProviderAdapter, overrides: Record<string, unknown> = {}) {
  return {
    parsed: parsed(),
    adapter,
    forwardProvider,
    hostedTool: { type: "web_search" },
    selectedForwardHeaders: new Headers({ authorization: "Bearer forwarded" }),
    settings: { model: "gpt-5.6-luna", reasoning: "low" as const, timeoutMs: 1_000 },
    maxSearches: 1,
    ...overrides,
  };
}

function hangingFetch(ctx?: AdapterFetchContext): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = ctx?.abortSignal;
    const rejectAbort = () => reject(signal?.reason ?? new DOMException("aborted", "AbortError"));
    if (signal?.aborted) rejectAbort();
    else signal?.addEventListener("abort", rejectAbort, { once: true });
  });
}

function silentResponse(onCancel?: () => void): Response {
  return new Response(new ReadableStream<Uint8Array>({
    cancel() {
      onCancel?.();
    },
  }), { status: 200 });
}

function parseBodyThen(events: AdapterEvent[]): ProviderAdapter["parseStream"] {
  return async function* (response) {
    await response.text();
    for (const event of events) yield event;
  };
}

interface SseFrame {
  event?: string;
  data: Record<string, unknown>;
}

async function collectSse(stream: ReadableStream<Uint8Array>): Promise<SseFrame[]> {
  const text = await new Response(stream).text();
  return text.split("\n\n")
    .map(block => block.trim())
    .filter(block => block.length > 0 && block !== "data: [DONE]")
    .map(block => {
      const lines = block.split("\n");
      const event = lines.find(line => line.startsWith("event: "))?.slice(7);
      const data = lines.find(line => line.startsWith("data: "))?.slice(6) ?? "{}";
      return { event, data: JSON.parse(data) as Record<string, unknown> };
    });
}

function terminalFrames(frames: SseFrame[]): SseFrame[] {
  return frames.filter(frame => [
    "response.completed",
    "response.incomplete",
    "response.failed",
  ].includes(frame.event ?? ""));
}

function wrapForLog(response: Response, entries: RequestLogEntry[]): Response {
  return responseWithDeferredRequestLog(
    response,
    "ocx-web-search-timeout-contract",
    Date.now(),
    { model: "routed/model", provider: "routed" },
    entry => entries.push(entry),
  );
}

describe("web-search timeout runtime contracts", () => {
  test("an erroring non-2xx body preserves provider status without leaking its stream failure", async () => {
    let parserCalls = 0;
    let formatterCalls = 0;
    let sidecarCalls = 0;
    globalThis.fetch = (async () => {
      sidecarCalls++;
      throw new Error("sidecar must not run");
    }) as typeof fetch;

    let pullCount = 0;
    const errorBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount++;
        if (pullCount === 1) {
          controller.enqueue(new TextEncoder().encode("partial provider-secret"));
        } else {
          controller.error(new Error("provider-secret"));
        }
      },
    }, { highWaterMark: 0 });
    const adapter: ProviderAdapter = {
      name: "erroring-error-body",
      buildRequest: () => ({ url: "https://routed.test/v1", method: "POST", headers: {}, body: "{}" }),
      fetchResponse: async (_req, ctx) => {
        ctx?.onPhysicalSend?.({ ordinal: 1 });
        return new Response(errorBody, { status: 418 });
      },
      formatErrorBody: () => {
        formatterCalls++;
        return "formatter must not run";
      },
      async *parseStream() {
        parserCalls++;
        yield { type: "done" };
      },
      async parseResponse() {
        parserCalls++;
        return [{ type: "done" }];
      },
    };

    const response = await runWithWebSearch(deps(adapter));
    expect(response.status).toBe(418);
    const body = await response.json();
    expect(body).toEqual({
      error: { message: "Provider error 418", type: "upstream_error", code: null },
    });
    expect(JSON.stringify(body)).not.toContain("provider-secret");
    expect(parserCalls).toBe(0);
    expect(formatterCalls).toBe(0);
    expect(sidecarCalls).toBe(0);
  });

  test("a synchronous non-2xx body reader failure is also status-only", async () => {
    let formatterCalls = 0;
    const errorBody = new ReadableStream<Uint8Array>({
      start(controller) { controller.close(); },
    });
    const upstream = new Response(errorBody, { status: 418 });
    const clone = upstream.clone.bind(upstream);
    let readerCalls = 0;
    upstream.clone = () => {
      const diagnostic = clone();
      // Bun tees and replaces the original body when the replay probe clones it.
      Object.defineProperty(upstream.body!, "getReader", {
        value: () => {
          readerCalls++;
          throw new Error("synchronous-provider-secret");
        },
      });
      return diagnostic;
    };
    const adapter: ProviderAdapter = {
      name: "throwing-error-body-reader",
      buildRequest: () => ({ url: "https://routed.test/v1", method: "POST", headers: {}, body: "{}" }),
      fetchResponse: async (_req, ctx) => {
        ctx?.onPhysicalSend?.({ ordinal: 1 });
        return upstream;
      },
      formatErrorBody: () => {
        formatterCalls++;
        return "formatter must not run";
      },
      async *parseStream() { throw new Error("parser must not run"); },
      async parseResponse() { throw new Error("parser must not run"); },
    };

    const response = await runWithWebSearch(deps(adapter));
    expect(readerCalls).toBe(1);
    expect(response.status).toBe(418);
    const body = await response.json();
    expect(body).toEqual({
      error: { message: "Provider error 418", type: "upstream_error", code: null },
    });
    expect(JSON.stringify(body)).not.toContain("synchronous-provider-secret");
    expect(formatterCalls).toBe(0);
  });

  test("initial response-header timeout is an exact 504 JSON failure before parsing or sidecar work", async () => {
    const connectTimeoutMs = 30;
    let parserCalls = 0;
    let sidecarCalls = 0;
    globalThis.fetch = (async () => {
      sidecarCalls++;
      throw new Error("sidecar must not run");
    }) as typeof fetch;
    const adapter: ProviderAdapter = {
      name: "header-hang",
      buildRequest: () => ({ url: "https://routed.test/v1", method: "POST", headers: {}, body: "{}" }),
      fetchResponse: (_request, ctx) => hangingFetch(ctx),
      async *parseStream() {
        parserCalls++;
        yield { type: "done" };
      },
      async parseResponse() {
        parserCalls++;
        return [{ type: "done" }];
      },
    };

    const response = await runWithWebSearch(deps(adapter, { connectTimeoutMs }));
    expect(response.status).toBe(504);
    expect(parserCalls).toBe(0);
    expect(sidecarCalls).toBe(0);

    const entries: RequestLogEntry[] = [];
    const logged = wrapForLog(response, entries);
    const message = `Provider response-header timeout after ${connectTimeoutMs}ms during web-search`;
    expect(await logged.json()).toEqual({
      error: { message, type: "upstream_error", code: null },
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      status: 504,
      errorCode: "upstream_server_error",
      closeReason: "non_stream",
      failureDetail: { code: "header_timeout", value: connectTimeoutMs },
    });
    expect(entries[0].terminalStatus).toBeUndefined();
  }, 1_000);

  test("silent routed body returns HTTP 200 first, then emits one exact failed terminal and logs 504", async () => {
    const stallMs = 80;
    let sourceCancels = 0;
    let sidecarCalls = 0;
    globalThis.fetch = (async () => {
      sidecarCalls++;
      throw new Error("sidecar must not run");
    }) as typeof fetch;
    const adapter: ProviderAdapter = {
      name: "silent-body",
      buildRequest: () => ({ url: "https://routed.test/v1", method: "POST", headers: {}, body: "{}" }),
      fetchResponse: async (_req, ctx) => {
        ctx?.onPhysicalSend?.({ ordinal: 1 });
        return silentResponse(() => { sourceCancels++; });
      },
      parseStream: parseBodyThen([{ type: "done" }]),
      async parseResponse() { return [{ type: "done" }]; },
    };

    const pending = runWithWebSearch(deps(adapter, { routedModelStallTimeoutMs: stallMs }));
    const first = await Promise.race([
      pending.then(response => ({ response })),
      new Promise<{ timedOut: true }>(resolve => setTimeout(() => resolve({ timedOut: true }), 25)),
    ]);
    expect("response" in first).toBe(true);
    if (!("response" in first)) throw new Error("runWithWebSearch waited for the routed body");
    expect(first.response.status).toBe(200);

    const entries: RequestLogEntry[] = [];
    const frames = await collectSse(wrapForLog(first.response, entries).body!);
    const message = `Routed model generation timeout after ${stallMs}ms without response bytes during web-search`;
    expect(terminalFrames(frames).map(frame => frame.event)).toEqual(["response.failed"]);
    const failedResponse = terminalFrames(frames)[0]!.data.response as Record<string, unknown>;
    expect(failedResponse.error).toEqual({ message, type: "server_error", code: "upstream_server_error" });
    expect(failedResponse.last_error).toEqual({ message, type: "server_error", code: "upstream_server_error" });
    expect(sourceCancels).toBe(1);
    expect(sidecarCalls).toBe(0);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      status: 504,
      errorCode: "upstream_server_error",
      terminalStatus: "failed",
      closeReason: "terminal",
      failureDetail: { code: "generation_timeout", value: stallMs },
    });
  }, 1_000);

  test("one valid search completes once before the second routed body stalls with an exact failure", async () => {
    const stallMs = 45;
    let sidecarCalls = 0;
    globalThis.fetch = (async () => {
      sidecarCalls++;
      return new Response(
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"docs result"}\n\n'
          + 'event: response.completed\ndata: {"type":"response.completed"}\n\n',
        { headers: { "content-type": "text/event-stream" } },
      );
    }) as typeof fetch;

    let pass = 0;
    let secondSourceCancels = 0;
    const adapter: ProviderAdapter = {
      name: "search-then-stall",
      buildRequest: () => ({ url: "https://routed.test/v1", method: "POST", headers: {}, body: "{}" }),
      fetchResponse: async () => ++pass === 1
        ? new Response("first-pass", { status: 200 })
        : silentResponse(() => { secondSourceCancels++; }),
      async *parseStream(response) {
        await response.text();
        if (pass === 1) {
          yield { type: "tool_call_start", id: "search_1", name: "web_search" };
          yield { type: "tool_call_delta", arguments: JSON.stringify({ query: "current docs" }) };
          yield { type: "tool_call_end" };
        }
        yield { type: "done" };
      },
      async parseResponse() { return [{ type: "done" }]; },
    };

    const entries: RequestLogEntry[] = [];
    const response = await runWithWebSearch(deps(adapter, { routedModelStallTimeoutMs: stallMs }));
    const frames = await collectSse(wrapForLog(response, entries).body!);
    const message = `Routed model generation timeout after ${stallMs}ms without response bytes during web-search`;
    expect(sidecarCalls).toBe(1);
    expect(secondSourceCancels).toBe(1);
    expect(frames.filter(frame => frame.event === "response.output_item.added"
      && (frame.data.item as { type?: string } | undefined)?.type === "web_search_call")).toHaveLength(1);
    expect(frames.filter(frame => frame.event === "response.output_item.done"
      && (frame.data.item as { type?: string } | undefined)?.type === "web_search_call")).toHaveLength(1);
    expect(terminalFrames(frames).map(frame => frame.event)).toEqual(["response.failed"]);
    const failedResponse = terminalFrames(frames)[0]!.data.response as Record<string, unknown>;
    expect(failedResponse.error).toEqual({ message, type: "server_error", code: "upstream_server_error" });
    expect(entries[0]).toMatchObject({
      status: 504,
      terminalStatus: "failed",
      closeReason: "terminal",
      failureDetail: { code: "generation_timeout", value: stallMs },
    });
  }, 1_000);

  test("reader cancellation after headers cancels the routed source and logs a client close without a terminal", async () => {
    let sourceCancels = 0;
    const adapter: ProviderAdapter = {
      name: "client-cancel",
      buildRequest: () => ({ url: "https://routed.test/v1", method: "POST", headers: {}, body: "{}" }),
      fetchResponse: async (_req, ctx) => {
        ctx?.onPhysicalSend?.({ ordinal: 1 });
        return silentResponse(() => { sourceCancels++; });
      },
      parseStream: parseBodyThen([{ type: "done" }]),
      async parseResponse() { return [{ type: "done" }]; },
    };

    const entries: RequestLogEntry[] = [];
    const response = await runWithWebSearch(deps(adapter, { routedModelStallTimeoutMs: 500 }));
    const reader = wrapForLog(response, entries).body!.getReader();
    await reader.cancel("client left");
    await new Promise<void>(resolve => setTimeout(resolve, 0));

    expect(sourceCancels).toBe(1);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      status: 499,
      errorCode: "client_closed_request",
      closeReason: "client_cancel",
    });
    expect(entries[0].terminalStatus).toBeUndefined();
  }, 1_000);

  test("a confirmed ordinary 429 whose body cancel never settles cannot block rotation or renew the header deadline", async () => {
    jest.useFakeTimers();
    const connectTimeoutMs = 45;
    const caller = new AbortController();
    const firstSendStarted = Promise.withResolvers<void>();
    let firstSignal: AbortSignal | undefined;
    let cancelCalls = 0;
    let rotations = 0;
    let rotatedFetches = 0;
    let cloned = false;
    let cancelSettled = false;
    let releaseCancel!: () => void;
    const cancelGate = new Promise<void>(resolve => { releaseCancel = resolve; })
      .then(() => { cancelSettled = true; });
    const events: string[] = [];
    let restoreCancel = () => {};
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      caller.abort(new Error("fixture finished"));
      releaseCancel();
      restoreCancel();
      jest.useRealTimers();
    };
    cleanupDeadlineFixture = cleanup;
    globalThis.fetch = (async () => { throw new Error("fixture forbids external fetch"); }) as typeof fetch;
    const firstAdapter: ProviderAdapter = {
      name: "rate-limited-never-cancelled",
      buildRequest: () => ({ url: "https://routed.test/v1", method: "POST", headers: {}, body: "{}" }),
      fetchResponse: async (_request, ctx) => {
        firstSignal = ctx?.abortSignal;
        firstSignal!.addEventListener("abort", () => events.push("deadline-expired"), { once: true });
        firstSendStarted.resolve();
        await new Promise<void>(resolve => setTimeout(resolve, 20));
        const response = Response.json({ error: { code: "rate_limit_exceeded", message: "ordinary quota" } }, { status: 429 });
        const clone = response.clone.bind(response);
        response.clone = () => {
          cloned = true;
          const copy = clone();
          // Cloning may replace response.body. Hook the live original only after the tee,
          // leaving the complete diagnostic clone readable by the production probe.
          const body = response.body!;
          const cancel = body.cancel.bind(body);
          const cancelSpy = spyOn(body, "cancel").mockImplementation(() => {
            cancelCalls++;
            events.push("cancel-requested");
            return cancelGate;
          });
          restoreCancel = () => { cancelSpy.mockRestore(); void cancel().catch(() => {}); };
          return copy;
        };
        return response;
      },
      async *parseStream() { yield { type: "done" }; },
      async parseResponse() { return [{ type: "done" }]; },
    };
    const rotatedAdapter: ProviderAdapter = {
      name: "rotated-header-hang",
      buildRequest: () => ({ url: "https://routed.test/v1", method: "POST", headers: {}, body: "{}" }),
      fetchResponse: (_request, ctx) => {
        rotatedFetches++;
        expect(firstSignal).toBeDefined();
        expect(ctx?.abortSignal).toBe(firstSignal);
        expect(ctx?.abortSignal?.aborted).toBe(false);
        expect(cancelCalls).toBe(1);
        expect(cancelSettled).toBe(false);
        events.push("rotated-fetch");
        return hangingFetch(ctx);
      },
      async *parseStream() { yield { type: "done" }; },
      async parseResponse() { return [{ type: "done" }]; },
    };

    const pending = runWithWebSearch(deps(firstAdapter, {
      connectTimeoutMs, abortSignal: caller.signal,
      on429: () => {
        rotations++;
        return { adapter: rotatedAdapter, recoveryKind: "key-429" as const };
      },
    }));
    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });
    const drain = async () => { for (let i = 0; i < 8; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
    try {
      await firstSendStarted.promise;
      jest.advanceTimersByTime(20);
      await drain();
      expect(cloned).toBe(true);
      expect(cancelCalls).toBe(1);
      expect(cancelSettled).toBe(false);
      expect(rotations).toBe(1);
      expect(rotatedFetches).toBe(1);
      // The first send spent 20ms: the hung replacement gets the remaining 25ms,
      // even though diagnostic inspection paused the clock and cancellation is still pending.
      jest.advanceTimersByTime(24);
      await drain();
      expect(firstSignal?.aborted).toBe(false);
      expect(settled).toBe(false);
      jest.advanceTimersByTime(1);
      await drain();
      expect(settled).toBe(true);
      expect(firstSignal?.reason).toMatchObject({ name: "TimeoutError" });
      expect(events).toEqual(["cancel-requested", "rotated-fetch", "deadline-expired"]);
      const response = await pending;
      expect(response.status).toBe(504);
      expect(await response.json()).toEqual({
        error: {
          message: `Provider response-header timeout after ${connectTimeoutMs}ms during web-search`,
          type: "upstream_error",
          code: null,
        },
      });
    } finally {
      cleanup();
      await pending.catch(() => {});
      if (cleanupDeadlineFixture === cleanup) cleanupDeadlineFixture = undefined;
    }
  }, 1_000);
});
