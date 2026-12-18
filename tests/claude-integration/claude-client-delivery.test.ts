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
import { handleClaudeMessages } from "../../src/server/claude-messages";
import {
  addFinalRequestLog,
  getRequestLogEntries,
  interceptFinalRequestLog,
  requestLogEntryFromPersistedUsage,
  type RequestLogContext,
  type RequestLogEntry,
} from "../../src/server/request-log";
import { normalizeClientDelivery } from "../../src/usage/client-delivery";
import { readRecentUsageEntries, type PersistedUsageEntry } from "../../src/usage/log";
import type { OcxConfig } from "../../src/types";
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

function config(fetch: typeof globalThis.fetch): OcxConfig {
  const value = {
    port: 0, defaultProvider: "gpt",
    providers: { gpt: { adapter: "openai-chat", baseUrl: "https://gpt.invalid/v1", authMode: "key", apiKey: "sk-fixture", models: ["g"], fetch } },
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

  test("a client that cancels before any text gets one row with an observed zero and no offsets", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const hanging = (async () => new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode(": keep-alive\n\n" + chunk({ role: "assistant" })));
        await held;
        controller.close();
      },
    }), { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
    const row = await send(config(hanging), true, async response => {
      const reader = response.body!.getReader();
      await reader.read();
      await reader.cancel("client went away");
      release();
    });
    expect(row.status).toBe(499);
    expect(row.clientDelivery).toEqual({ stream: "true", mode: "sse", textDeltas: 0 });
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

