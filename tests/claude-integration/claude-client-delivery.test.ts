/**
 * Claude Messages client delivery facts (#9692): the client's stream preference, the mode the proxy
 * answered in, and visible text deltas counted where they are enqueued for an SSE client. Counters
 * and request-relative offsets only; every upstream is an in-process fixture.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import {
  clientStreamPreference,
  deferFinalRequestLogUntilTranslated,
  recordClientStreamPreference,
  startClientTextDelivery,
} from "../../src/server/client-delivery";
import {
  clearClientDeliveryLiveForTests,
  endClientDeliveryLive,
  listClientDeliveryLiveSnapshots,
  registerClientDeliveryLive,
} from "../../src/server/client-delivery-live";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import { handleManagementAPI } from "../../src/server/management-api";
import {
  addFinalRequestLog,
  getRequestLogEntries,
  interceptFinalRequestLog,
  requestLogEntryFromPersistedUsage,
  type RequestLogContext,
  type RequestLogEntry,
} from "../../src/server/request-log";
import { normalizeClientDelivery } from "../../src/usage/client-delivery";
import { normalizeClientDeliveryLiveSnapshot } from "../../src/usage/client-delivery-live";
import { readRecentUsageEntries, type PersistedUsageEntry } from "../../src/usage/log";
import type { OcxConfig } from "../../src/types";
import { ManagementRequest } from "../helpers/management-auth";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home = "";
let previousHome: string | undefined;
let releaseSpendHome: (() => void) | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-claude-client-delivery-"));
  process.env.OPENCODEX_HOME = home;
  releaseSpendHome = acquireOwnedSpendHome();
});

afterEach(() => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (home) removeTreeWithRetry(home);
});

const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "g", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/** One Chat SSE body in a single network chunk: a heartbeat, reasoning, two text deltas and the end. */
const SINGLE_CHUNK_SSE = ": keep-alive\n\n"
  + chunk({ role: "assistant", reasoning_content: "thinking" })
  + chunk({ content: "Hel" })
  + chunk({ content: "lo" })
  + chunk({}, "stop")
  + "data: [DONE]\n\n";

function config(fetch: typeof globalThis.fetch, adapter = "openai-chat"): OcxConfig {
  const value = {
    port: 0, defaultProvider: "gpt",
    providers: { gpt: { adapter, baseUrl: "https://gpt.invalid/v1", authMode: "key", apiKey: "sk-fixture", models: ["g"], fetch } },
  } as unknown as OcxConfig;
  saveConfig(value);
  return value;
}

const sseFetch = (async () => new Response(SINGLE_CHUNK_SSE, { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
const jsonFetch = (async () => Response.json({
  id: "c1", object: "chat.completion", model: "g",
  choices: [{ index: 0, message: { role: "assistant", content: "Hello" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
})) as unknown as typeof fetch;
const completedResponsesJson = {
  id: "resp_1", object: "response", status: "completed", model: "g",
  output: [{ id: "msg_1", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "Hello", annotations: [] }] }],
  usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
};
const responsesJsonFetch = (async () => Response.json(completedResponsesJson)) as unknown as typeof fetch;
const responsesPlainJsonFetch = (async () => new Response(JSON.stringify(completedResponsesJson), {
  headers: { "content-type": "text/plain" },
})) as unknown as typeof fetch;
const responsesMalformedPlainFetch = (async () => new Response("not-json", {
  headers: { "content-type": "text/plain" },
})) as unknown as typeof fetch;
const responsesFailedFetch = (async () => Response.json({
  id: "resp_1", object: "response", status: "failed", model: "g", error: { message: "fixture refusal" }, output: [],
})) as unknown as typeof fetch;

async function send(cfg: OcxConfig, stream: unknown, read: (response: Response) => Promise<void> = async r => { await r.text(); }): Promise<RequestLogEntry> {
  const requestId = `client-delivery-${crypto.randomUUID()}`;
  const body: Record<string, unknown> = { model: "gpt/g", max_tokens: 64, messages: [{ role: "user", content: "hi" }] };
  if (stream !== undefined) body.stream = stream;
  const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }), cfg, { model: "", provider: "" }, { requestId, start: Date.now() });
  await read(response);
  for (let i = 0; i < 50 && !getRequestLogEntries().some(row => row.requestId === requestId); i++) await Bun.sleep(5);
  const rows = getRequestLogEntries().filter(row => row.requestId === requestId);
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

describe("Claude Messages client delivery (#9692)", () => {
  test("an SSE client gets its visible text deltas counted, after the heartbeat and reasoning, even in one upstream chunk", async () => {
    const row = await send(config(sseFetch), true);
    expect(row.status).toBe(200);
    const delivery = row.clientDelivery!;
    expect(delivery).toMatchObject({ stream: "true", mode: "sse", textDeltas: 2 });
    expect(delivery.firstTextMs).toBeGreaterThanOrEqual(0);
    expect(delivery.lastTextMs).toBeGreaterThanOrEqual(delivery.firstTextMs!);
    expect(JSON.stringify(delivery)).not.toContain("Hel");
    // The same counters reach usage.jsonl, so they survive a restart.
    expect(readRecentUsageEntries(20).find(entry => entry.requestId === row.requestId)?.clientDelivery).toEqual(delivery);
  });

  test("a collected JSON answer records the mode without a text counter", async () => {
    expect((await send(config(sseFetch), false)).clientDelivery).toEqual({ stream: "false", mode: "json" });
    expect((await send(config(jsonFetch), undefined)).clientDelivery).toEqual({ stream: "omitted", mode: "json" });
  });

  test("a streaming client answered from a collected JSON upstream records buffered_sse without text timing", async () => {
    let body = "";
    const row = await send(config(responsesJsonFetch, "openai-responses"), true, async response => {
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      body = await response.text();
    });
    expect(row.status).toBe(200);
    expect(row.clientDelivery).toEqual({ stream: "true", mode: "buffered_sse" });
    expect(body).toContain("event: message_start");
    expect(body).not.toContain("event: content_block_delta");
  });

  test("a buffered JSON body with a non-JSON content type still records buffered_sse", async () => {
    const row = await send(config(responsesPlainJsonFetch, "openai-responses"), true);
    expect(row.status).toBe(200);
    expect(row.clientDelivery).toEqual({ stream: "true", mode: "buffered_sse" });
  });

  test("a malformed buffered body with a non-JSON content type leaves delivery mode absent", async () => {
    for (const stream of [true, false] as const) {
      let status = 0;
      const row = await send(config(responsesMalformedPlainFetch, "openai-responses"), stream, async response => {
        status = response.status;
        await response.text();
      });
      expect(status).toBe(502);
      expect(row.clientDelivery).toEqual({ stream: stream ? "true" : "false" });
    }
  });

  test("a failed buffered JSON answer does not record a delivery mode the client never received", async () => {
    let status = 0;
    const row = await send(config(responsesFailedFetch, "openai-responses"), true, async response => {
      status = response.status;
      await response.text();
    });
    expect(status).toBe(502);
    expect(row.clientDelivery).toEqual({ stream: "true" });
  });

  test("a client that cancels before any text gets one row with an observed zero and no offsets", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const hanging = (async () => new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode(
          ": keep-alive\n\n"
          + chunk({ role: "assistant", reasoning_content: "thinking" })
          + chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "fixture", arguments: "{}" } }] }),
        ));
        await held;
        controller.close();
      },
    }), { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
    let liveBeforeCancel: ReturnType<typeof listClientDeliveryLiveSnapshots> = [];
    const row = await send(config(hanging), true, async response => {
      const reader = response.body!.getReader();
      await reader.read();
      liveBeforeCancel = listClientDeliveryLiveSnapshots();
      await reader.cancel("client went away");
      release();
    });
    expect(row.status).toBe(499);
    expect(row.clientDelivery).toEqual({ stream: "true", mode: "sse", textDeltas: 0 });
    expect(liveBeforeCancel).toHaveLength(1);
    expect(liveBeforeCancel[0]!.clientDelivery).toEqual({ stream: "true", mode: "sse", textDeltas: 0 });
    expect(JSON.stringify(liveBeforeCancel)).not.toContain("thinking");
    expect(JSON.stringify(liveBeforeCancel)).not.toContain("fixture");
  });

  test("a live snapshot advances downstream and upstream counters separately while the request is active", async () => {
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const upstream = (async () => new Response(new ReadableStream<Uint8Array>({
      start(value) { controller = value; },
    }), { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
    const cfg = config(upstream);
    const requestId = `client-delivery-live-${crypto.randomUUID()}`;
    const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt/g", max_tokens: 64, stream: true, messages: [{ role: "user", content: "PRIVATE_PROMPT_SHOULD_NOT_LEAK" }] }),
    }), cfg, { model: "", provider: "" }, { requestId, start: Date.now() });
    expect(response.status).toBe(200);
    const bodyPromise = response.text();
    const waitFor = async (check: (snapshot: ReturnType<typeof listClientDeliveryLiveSnapshots>[number]) => boolean) => {
      for (let i = 0; i < 100; i++) {
        const snapshot = listClientDeliveryLiveSnapshots({ requestId })[0];
        if (snapshot && check(snapshot)) return snapshot;
        await Bun.sleep(5);
      }
      throw new Error("live snapshot did not advance");
    };
    expect(listClientDeliveryLiveSnapshots({ requestId })[0]?.clientDelivery)
      .toEqual({ stream: "true", mode: "sse", textDeltas: 0 });
    // The bridge prelude has already relayed frames with zero semantic bytes: an observed zero.
    expect(listClientDeliveryLiveSnapshots({ requestId })[0]?.upstreamGeneration?.semanticBytes).toBe(0);
    const url = new URL(`http://localhost/api/logs?requestId=${encodeURIComponent(requestId)}`);
    const managementResponse = await handleManagementAPI(new ManagementRequest(url), url, cfg);
    expect(managementResponse?.status).toBe(200);
    const activeBody = await managementResponse!.json() as { active?: unknown[]; logs?: unknown[] };
    expect(activeBody.logs).toEqual([]);
    expect(activeBody.active).toHaveLength(1);
    expect(JSON.stringify(activeBody)).not.toContain("PRIVATE_PROMPT_SHOULD_NOT_LEAK");
    for (const query of [
      "provider=someone-else",
      "model=other-model",
      "account=other-account",
      "conversation=other-conversation",
      "status=5xx",
      "protocolMode=none",
    ]) {
      const scopedUrl = new URL(`http://localhost/api/logs?${query}`);
      const scopedResponse = await handleManagementAPI(new ManagementRequest(scopedUrl), scopedUrl, cfg);
      expect(scopedResponse?.status).toBe(200);
      const scopedBody = await scopedResponse!.json() as { active?: unknown[] };
      expect(scopedBody.active).toEqual([]);
    }
    const unscopedUrl = new URL("http://localhost/api/logs?limit=10");
    const unscopedResponse = await handleManagementAPI(new ManagementRequest(unscopedUrl), unscopedUrl, cfg);
    expect(unscopedResponse?.status).toBe(200);
    const unscopedBody = await unscopedResponse!.json() as { active?: unknown[] };
    expect(unscopedBody.active).toHaveLength(1);
    controller.enqueue(encoder.encode(": keep-alive\n\n" + chunk({ role: "assistant", reasoning_content: "PRIVATE_REASONING" })));
    await Bun.sleep(20);
    const prelude = listClientDeliveryLiveSnapshots({ requestId })[0]!;
    expect(prelude.clientDelivery).toEqual({ stream: "true", mode: "sse", textDeltas: 0 });
    expect(prelude.upstreamGeneration?.semanticBytes).toBe(0);
    expect(JSON.stringify(prelude)).not.toContain("PRIVATE_REASONING");
    controller.enqueue(encoder.encode(chunk({ content: "PRIVATE_TEXT_A" })));
    const first = await waitFor(snapshot => snapshot.clientDelivery?.textDeltas === 1);
    expect(first.clientDelivery?.firstTextMs).toBeGreaterThanOrEqual(0);
    expect(first.clientDelivery?.lastTextMs).toBeGreaterThanOrEqual(first.clientDelivery!.firstTextMs!);
    expect(first.upstreamGeneration!.semanticBytes).toBeGreaterThan(0);
    controller.enqueue(encoder.encode(chunk({ content: "PRIVATE_TEXT_B" })));
    const second = await waitFor(snapshot => snapshot.clientDelivery?.textDeltas === 2);
    expect(second.clientDelivery!.lastTextMs).toBeGreaterThanOrEqual(first.clientDelivery!.lastTextMs!);
    expect(second.upstreamGeneration!.semanticBytes).toBeGreaterThan(first.upstreamGeneration!.semanticBytes!);
    expect(JSON.stringify(second)).not.toContain("PRIVATE_TEXT");
    controller.enqueue(encoder.encode(chunk({}, "stop") + "data: [DONE]\n\n"));
    controller.close();
    await bodyPromise;
    for (let i = 0; i < 100 && getRequestLogEntries().some(row => row.requestId === requestId) === false; i++) await Bun.sleep(5);
    expect(getRequestLogEntries().filter(row => row.requestId === requestId)).toHaveLength(1);
    expect(listClientDeliveryLiveSnapshots({ requestId })).toEqual([]);
  });

  test("a direct-wire Messages stream stays in the live registry until its final row", async () => {
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const upstream = (async () => new Response(new ReadableStream<Uint8Array>({
      start(value) { controller = value; },
    }), { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
    const cfg = {
      port: 0, defaultProvider: "anth",
      claudeCode: { nativePassthrough: false },
      webSearchSidecar: { enabled: false },
      protocols: { rollout: { directEncoders: true } },
      providers: {
        anth: {
          adapter: "anthropic", baseUrl: "https://anth.invalid", authMode: "key", apiKey: "sk-ant-fixture",
          models: ["claude-test"], fetch: upstream,
        },
      },
    } as unknown as OcxConfig;
    saveConfig(cfg);
    const requestId = `client-delivery-direct-${crypto.randomUUID()}`;
    const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "anth/claude-test", max_tokens: 64, stream: true, messages: [{ role: "user", content: "hi" }] }),
    }), cfg, { model: "", provider: "" }, { requestId, start: Date.now() });
    expect(response.status).toBe(200);
    expect(listClientDeliveryLiveSnapshots({ requestId })).toHaveLength(1);
    const bodyPromise = response.text();
    const frames = [
      { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-test", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ];
    controller.enqueue(encoder.encode(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join("")));
    controller.close();
    await bodyPromise;
    for (let i = 0; i < 50 && !getRequestLogEntries().some(row => row.requestId === requestId); i++) await Bun.sleep(5);
    expect(getRequestLogEntries().filter(row => row.requestId === requestId)).toHaveLength(1);
    expect(listClientDeliveryLiveSnapshots({ requestId })).toEqual([]);
  });
});

describe("live client delivery snapshot validation", () => {
  test("an unavailable live counter stays absent while an observed zero is kept", () => {
    const base = {
      requestId: "ocx-live", timestamp: 100, model: "m", provider: "p", sampledAt: 150, elapsedMs: 50,
    };
    expect(normalizeClientDeliveryLiveSnapshot(base)).toEqual({ ...base, timestamp: 100, sampledAt: 150, elapsedMs: 50 });
    const zero = normalizeClientDeliveryLiveSnapshot({
      ...base,
      clientDelivery: { stream: "true", mode: "sse", textDeltas: 0 },
      upstreamGeneration: { semanticBytes: 0 },
    });
    expect(zero?.clientDelivery).toEqual({ stream: "true", mode: "sse", textDeltas: 0 });
    expect(zero?.upstreamGeneration).toEqual({ semanticBytes: 0 });
    expect(normalizeClientDeliveryLiveSnapshot({ ...base, elapsedMs: -1 })).toBeUndefined();
    expect(normalizeClientDeliveryLiveSnapshot({ ...base, clientDelivery: { stream: "maybe" } })?.clientDelivery)
      .toBeUndefined();
  });

  test("a registered request before any upstream frame has no upstream generation facts", () => {
    clearClientDeliveryLiveForTests();
    const logCtx: RequestLogContext = { model: "m", provider: "p" };
    recordClientStreamPreference(logCtx, { stream: true });
    registerClientDeliveryLive("ocx-live-unavailable", Date.now(), logCtx);
    try {
      const [snapshot] = listClientDeliveryLiveSnapshots();
      expect(snapshot?.clientDelivery).toEqual({ stream: "true" });
      expect(snapshot?.upstreamGeneration).toBeUndefined();
    } finally {
      endClientDeliveryLive("ocx-live-unavailable");
    }
  });
});

describe("client delivery facts on rows", () => {
  test("classify the client's stream field without keeping its value", () => {
    expect(clientStreamPreference({ stream: true })).toBe("true");
    expect(clientStreamPreference({ stream: false })).toBe("false");
    expect(clientStreamPreference({})).toBe("omitted");
    expect(clientStreamPreference({ stream: "yes" })).toBe("unknown");
    expect(clientStreamPreference(null)).toBe("unknown");
  });

  test("an older row has none, a malformed value is dropped, and a valid one round-trips", () => {
    const base = { timestamp: 1, requestId: "r", model: "m", provider: "p", status: 200, durationMs: 5, usageStatus: "reported" } as unknown as PersistedUsageEntry;
    expect(requestLogEntryFromPersistedUsage(base).clientDelivery).toBeUndefined();
    const valid = { stream: "true", mode: "sse", textDeltas: 3, firstTextMs: 10, lastTextMs: 40 } as const;
    expect(requestLogEntryFromPersistedUsage({ ...base, clientDelivery: valid }).clientDelivery).toEqual(valid);
    expect(normalizeClientDelivery({ stream: "maybe", mode: "sse" })).toBeUndefined();
    expect(normalizeClientDelivery({ stream: "false", mode: "json", textDeltas: 4 })).toEqual({ stream: "false", mode: "json" });
    expect(normalizeClientDelivery({ stream: "true", mode: "buffered_sse", textDeltas: 4, firstTextMs: 1, lastTextMs: 2 })).toEqual({ stream: "true", mode: "buffered_sse" });
    expect(normalizeClientDelivery({ stream: "true", mode: "sse", textDeltas: 0, firstTextMs: 1, lastTextMs: 2 })).toEqual({ stream: "true", mode: "sse", textDeltas: 0 });
    expect(normalizeClientDelivery({ stream: "true", mode: "sse", textDeltas: 2, firstTextMs: 9, lastTextMs: 3 })).toEqual({ stream: "true", mode: "sse", textDeltas: 2 });
    expect(normalizeClientDelivery({ stream: "true", mode: "sse", textDeltas: -1 })).toEqual({ stream: "true", mode: "sse" });
  });
});

describe("the final row waits for the translator, not the client", () => {
  const rowsFor = (requestId: string) => getRequestLogEntries().filter(row => row.requestId === requestId);
  const ids = (name: string) => ({ requestId: `client-delivery-${name}-${crypto.randomUUID()}`, start: Date.now() });

  test("text enqueued after the core saw the upstream terminal is still in the one row", () => {
    const logCtx: RequestLogContext = { model: "m", provider: "p" };
    const row = ids("defer");
    recordClientStreamPreference(logCtx, { stream: true });
    const onText = startClientTextDelivery(logCtx, row.start);
    const settle = deferFinalRequestLogUntilTranslated(row, logCtx);
    onText();
    addFinalRequestLog(row.requestId, row.start, logCtx, 200, { terminalStatus: "completed", closeReason: "terminal" });
    expect(rowsFor(row.requestId)).toHaveLength(0);
    onText();
    settle();
    settle();
    const rows = rowsFor(row.requestId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe(200);
    expect(rows[0]!.clientDelivery).toMatchObject({ stream: "true", mode: "sse", textDeltas: 2 });
  });

  test("a translator that settles first (a client cancel) lets the core's request write immediately", () => {
    const logCtx: RequestLogContext = { model: "m", provider: "p" };
    const row = ids("settled-first");
    startClientTextDelivery(logCtx, row.start);
    deferFinalRequestLogUntilTranslated(row, logCtx)();
    addFinalRequestLog(row.requestId, row.start, logCtx, 499, { closeReason: "client_cancel" });
    const rows = rowsFor(row.requestId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe(499);
    expect(rows[0]!.clientDelivery).toEqual({ stream: "unknown", mode: "sse", textDeltas: 0 });
  });

  test("the deferred write is the ordinary one, so a client-closed failure still reads as a cancel", () => {
    const logCtx: RequestLogContext = { model: "m", provider: "p", upstreamError: "client closed request" } as RequestLogContext;
    const row = ids("client-closed");
    const settle = deferFinalRequestLogUntilTranslated(row, logCtx);
    addFinalRequestLog(row.requestId, row.start, logCtx, 502, { terminalStatus: "failed", closeReason: "terminal" });
    settle();
    const rows = rowsFor(row.requestId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe(499);
    expect(rows[0]!.closeReason).toBe("client_cancel");
  });

  test("an outer owner that already intercepts the row keeps it", () => {
    const logCtx: RequestLogContext = { model: "m", provider: "p" };
    const seen: number[] = [];
    interceptFinalRequestLog(logCtx, status => { seen.push(status); });
    deferFinalRequestLogUntilTranslated({ requestId: "outer", start: Date.now() }, logCtx)();
    addFinalRequestLog("outer", Date.now(), logCtx, 200);
    expect(seen).toEqual([200]);
  });
});

