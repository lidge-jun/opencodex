import { describe, expect, test } from "bun:test";
import {
  normalizeUsageEntryForTest,
  type PersistedUsageEntry,
} from "../../src/usage/log";
import type { CodexWsStageRecord } from "../../src/server/responses/codex-ws-wire";
import { ATTEMPT_WIRE_MAX_BYTES, ATTEMPT_WIRE_MAX_MS, type AttemptWire } from "../../src/usage/attempt-wire";
import { adoptAttemptWire, markAttemptWire } from "../../src/server/responses/attempt-wire-marks";
import { beginRequestAttempt, finishRequestAttempt, noteProviderAttemptSend, type RequestLogContext } from "../../src/server/request-log";

/**
 * #4191: the WS stage record must survive the usage.jsonl write/read round
 * trip — every serializer on that path is an explicit field copy, so a stage
 * that is not named there is silently dropped on write and on restart
 * hydrate. Corrupt rows (hand-edited or partially written) must lose the
 * stage, never pass strings through into the DTO.
 */

const validStage: CodexWsStageRecord = {
  requestBytes: 512,
  sent: true,
  upstreamFrames: 2,
  controlFrames: 1,
  relayedEvents: 1,
  firstFrameMs: 40,
  firstResponseMs: 90,
  elapsedMs: 900,
  pings: 0,
  pongs: 0,
  closeCode: 1006,
  reused: true,
  ocxVersion: "2.52.0",
  bunVersion: "1.4.0",
  terminalEvent: "error",
  terminalErrorStatus: 503,
};

function entryWithStage(stage: unknown): PersistedUsageEntry {
  return {
    requestId: "req-ws-stage",
    timestamp: 1,
    provider: "openai",
    model: "gpt-5.5",
    status: 502,
    durationMs: 1000,
    usageStatus: "unreported",
    attempts: [{
      ordinal: 1,
      provider: "openai",
      model: "gpt-5.5",
      adapter: "openai-responses",
      status: 502,
      durationMs: 1000,
      sendCount: 1,
      recoveryKinds: [],
      usageStatus: "unreported",
      ...(stage !== undefined ? { codexWsStage: stage as CodexWsStageRecord } : {}),
    }],
  } as PersistedUsageEntry;
}

describe("usage log persists the codex ws stage record (#4191)", () => {
  test("a valid stage survives the normalize round trip", () => {
    const roundTripped = normalizeUsageEntryForTest(entryWithStage(validStage));
    expect(roundTripped.attempts?.[0]?.codexWsStage).toEqual(validStage);
  });

  test("a success-shaped stage keeps requestBytes null", () => {
    const stage = { ...validStage, requestBytes: null, closeCode: null };
    const roundTripped = normalizeUsageEntryForTest(entryWithStage(stage));
    expect(roundTripped.attempts?.[0]?.codexWsStage?.requestBytes).toBeNull();
    expect(roundTripped.attempts?.[0]?.codexWsStage?.closeCode).toBeNull();
  });

  test("a stage persisted before firstResponseMs existed still hydrates", () => {
    const { firstResponseMs: _omitted, ...legacy } = validStage;
    const roundTripped = normalizeUsageEntryForTest(entryWithStage(legacy));
    expect(roundTripped.attempts?.[0]?.codexWsStage).toEqual({ ...validStage, firstResponseMs: null });
  });

  test("a stage persisted before the terminal fields existed reads them as unobserved (#6740)", () => {
    const { terminalEvent: _event, terminalErrorStatus: _status, ...legacy } = validStage;
    const roundTripped = normalizeUsageEntryForTest(entryWithStage(legacy));
    expect(roundTripped.attempts?.[0]?.codexWsStage).toEqual({ ...validStage, terminalEvent: null, terminalErrorStatus: null });
  });

  test("malformed terminal fields become null without dropping the stage (#6740)", () => {
    const malformed = { ...validStage, terminalEvent: "upstream said things", terminalErrorStatus: "503" };
    const roundTripped = normalizeUsageEntryForTest(entryWithStage(malformed));
    expect(roundTripped.attempts?.[0]?.codexWsStage).toEqual({ ...validStage, terminalEvent: null, terminalErrorStatus: null });
    expect(JSON.stringify(roundTripped)).not.toContain("upstream said things");
    for (const status of [99, 600, 503.5]) {
      const stage = normalizeUsageEntryForTest(entryWithStage({ ...validStage, terminalErrorStatus: status })).attempts?.[0]?.codexWsStage;
      expect(stage?.terminalErrorStatus).toBeNull();
    }
  });

  test("corrupt stage shapes are dropped, not passed through", () => {
    const corrupt = { ...validStage, closeCode: "1006", upstreamFrames: "many" };
    const roundTripped = normalizeUsageEntryForTest(entryWithStage(corrupt));
    expect(roundTripped.attempts?.[0]?.codexWsStage).toBeUndefined();
  });

  test("a stage carrying free-form strings is dropped whole", () => {
    const poisoned = { ...validStage, reason: "upstream said things", ocxVersion: 252 };
    const roundTripped = normalizeUsageEntryForTest(entryWithStage(poisoned));
    expect(roundTripped.attempts?.[0]?.codexWsStage).toBeUndefined();
    expect(JSON.stringify(roundTripped)).not.toContain("upstream said things");
  });
});

/**
 * #9434: the per-send wire record. The maintainer's contract is per physical attempt, including a
 * WebSocket send that ends in HTTPS/SSE, with every measurement tied to the attempt that produced
 * it, missing values left unavailable, and nothing but numbers and closed words persisted.
 */
describe("usage log persists the attempt wire record (#9434)", () => {
  const attemptWith = (wire: unknown): PersistedUsageEntry => {
    const entry = entryWithStage(undefined);
    return { ...entry, attempts: [{ ...entry.attempts![0]!, wire: wire as AttemptWire }] };
  };

  test("every field survives the normalize round trip", () => {
    const wire: AttemptWire = { transport: "https", pacingWaitMs: 40, responseHeadersMs: 300, wsFallback: "upgrade-refused",
      requestBytes: 2_470_000, bodyEncoding: "zstd" };
    expect(normalizeUsageEntryForTest(attemptWith(wire)).attempts?.[0]?.wire).toEqual(wire);
    const ws: AttemptWire = { transport: "wss", firstEventMs: 120, wsReused: true, wsFrame: "incremental", requestBytes: 473 };
    expect(normalizeUsageEntryForTest(attemptWith(ws)).attempts?.[0]?.wire).toEqual(ws);
  });

  test("each bad field is dropped on its own, and free text never passes through", () => {
    const wire = { transport: "http/3", pacingWaitMs: -1, responseHeadersMs: 2.5, firstEventMs: ATTEMPT_WIRE_MAX_MS + 1,
      wsReused: "yes", wsFrame: "delta", wsFallback: "upstream said things", requestBytes: ATTEMPT_WIRE_MAX_BYTES + 1,
      bodyEncoding: "brotli", url: "https://chatgpt.com/backend-api/codex/responses", requestBytesKind: "ws-create" };
    const roundTripped = normalizeUsageEntryForTest(attemptWith({ ...wire, transport: "wss" }));
    expect(roundTripped.attempts?.[0]?.wire).toEqual({ transport: "wss" });
    expect(normalizeUsageEntryForTest(attemptWith(wire)).attempts?.[0]).not.toHaveProperty("wire");
    expect(JSON.stringify(roundTripped)).not.toContain("upstream said things");
    expect(JSON.stringify(roundTripped)).not.toContain("chatgpt.com");
  });

  test("two attempts keep their own record: WSS refused, then HTTPS/SSE after a WebSocket fallback", () => {
    const active = beginRequestAttempt(1, "openai", "gpt-6.2-sol", "openai-responses");
    const ctx: RequestLogContext = { provider: "openai", model: "gpt-6.2-sol", activeAttempt: active, attempts: [active] };
    const key = (reference: string) => ({ adapter: "openai-responses" as const, authMode: "key" as const,
      baseUrl: "https://example.test", _apiKeyAttempt: { reference } });
    noteProviderAttemptSend(ctx, "openai", key("synthetic-a"), undefined);
    const overWss = new Response("{}", { status: 429 });
    markAttemptWire(overWss, { transport: "wss", wsReused: true, wsFrame: "incremental", requestBytes: 473, firstEventMs: 120 });
    adoptAttemptWire(overWss, ctx);
    finishRequestAttempt(active, 429, 150);
    noteProviderAttemptSend(ctx, "openai", key("synthetic-b"), undefined, "key-429");
    const overHttps = new Response("ok");
    markAttemptWire(overHttps, { transport: "https", wsFallback: "upgrade-refused", requestBytes: 2_470_000, bodyEncoding: "zstd",
      responseHeadersMs: 300, pacingWaitMs: 40 });
    adoptAttemptWire(overHttps, ctx);
    finishRequestAttempt(ctx.activeAttempt!, 200, 1410);
    // A later write to the first response's record must not reach the attempt that was already sealed.
    markAttemptWire(overWss, { firstEventMs: 999 });

    const entry: PersistedUsageEntry = { ...entryWithStage(undefined), status: 200, attempts: ctx.attempts };
    const attempts = normalizeUsageEntryForTest(entry).attempts!;
    expect(attempts.map(attempt => [attempt.ordinal, attempt.wire])).toEqual([
      [1, { transport: "wss", wsReused: true, wsFrame: "incremental", requestBytes: 473, firstEventMs: 120 }],
      [2, { transport: "https", wsFallback: "upgrade-refused", requestBytes: 2_470_000, bodyEncoding: "zstd", responseHeadersMs: 300, pacingWaitMs: 40 }],
    ]);
  });
});
