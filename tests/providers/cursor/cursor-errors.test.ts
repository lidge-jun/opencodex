import { afterEach, describe, expect, test } from "bun:test";
import {
  classifyCursorError,
  CURSOR_INCOMPLETE_TOOL_CALL_MESSAGE_PREFIX,
  isCursorBenignCancelError,
  isCursorIncompleteToolCallMessage,
  isCursorInvalidArgumentError,
  safeCursorErrorMessage,
} from "../../../src/adapters/cursor/cursor-errors";
import {
  inferCursorContextWindow,
  recordObservedCursorContextWindow,
  resetObservedCursorContextWindowsForTests,
} from "../../../src/adapters/cursor/discovery";
import { createCursorProtobufEventState, finalizeTurnEvents } from "../../../src/adapters/cursor/protobuf-events";
import { emitCursorTurnError } from "../../../src/adapters/cursor/turn-recovery";
import { inferHttpStatusFromAdapterMessage } from "../../../src/lib/errors";
import type { AdapterEvent } from "../../../src/types";

describe("classifyCursorError", () => {
  test("rate limit and resource exhaustion stay distinct", () => {
    expect(classifyCursorError("resource_exhausted: tool registration too large")).toBe("Cursor resource limit exceeded");
    expect(classifyCursorError("rate limit exceeded for model")).toBe("Cursor rate limit exceeded");
  });

  test("explicit quota-cue resource_exhausted is rate limiting; bare overflow is context limit (T01)", () => {
    expect(classifyCursorError("resource_exhausted: too many requests")).toBe("Cursor rate limit exceeded");
    expect(classifyCursorError("resource_exhausted while loading tool catalog: quota exhausted")).toBe("Cursor rate limit exceeded");
    // Concurrency limits are quota shapes, not request-size overflow (a bare "limit"
    // tail must not satisfy the size patterns).
    expect(classifyCursorError("resource_exhausted: request exceeds concurrent request limit")).toBe("Cursor rate limit exceeded");
    expect(classifyCursorError("resource_exhausted: request exceeds per-user concurrent requests limit")).toBe("Cursor rate limit exceeded");
  });

  test("explicit request-size overflow keeps the too-large classification", () => {
    expect(classifyCursorError("resource_exhausted: tool catalog too large")).toBe("Cursor resource limit exceeded");
    expect(classifyCursorError("resource_exhausted: request exceeds maximum allowed size")).toBe("Cursor resource limit exceeded");
    expect(classifyCursorError("resource_exhausted: too many tools")).toBe("Cursor resource limit exceeded");
    // Explicit body/size subject keeps overflow semantics even with a "limit" tail.
    expect(classifyCursorError("resource_exhausted: request body exceeds maximum allowed limit")).toBe("Cursor resource limit exceeded");
    expect(classifyCursorError("resource_exhausted: request size exceeds maximum allowed limit")).toBe("Cursor resource limit exceeded");
  });

  test("bare resource_exhausted with no quota cue and no size phrase is payload overflow (T01)", () => {
    expect(classifyCursorError("Cursor Connect error resource_exhausted: Error")).toBe("Cursor context limit exceeded");
    expect(classifyCursorError("resource_exhausted")).toBe("Cursor context limit exceeded");
    expect(classifyCursorError("resource exhausted")).toBe("Cursor context limit exceeded");
  });

  test("explicit quota wording still maps to rate limit even without a size phrase", () => {
    expect(classifyCursorError("resource_exhausted: too many requests for this model")).toBe("Cursor rate limit exceeded");
    expect(classifyCursorError("resource_exhausted while loading tool catalog: quota exhausted")).toBe("Cursor rate limit exceeded");
  });

  test("authentication / permission denied", () => {
    expect(classifyCursorError("unauthenticated: invalid bearer token")).toBe("Cursor authentication failed");
    expect(classifyCursorError("permission_denied: account suspended")).toBe("Cursor authentication failed");
  });

  test("server overloaded / unavailable", () => {
    expect(classifyCursorError("Cursor gRPC error unavailable")).toBe("Cursor server overloaded");
    expect(classifyCursorError("server is busy, try later")).toBe("Cursor server overloaded");
  });

  test("invalid request / not found", () => {
    expect(classifyCursorError("model not found: bad-model-id")).toBe("Cursor invalid request");
    expect(classifyCursorError("invalid request: malformed tool schema")).toBe("Cursor invalid request");
  });

  test("failed_precondition is a deterministic non-retryable rejection, not overload", () => {
    // Live evidence: a plan-gated model (claude-fable-5) invoked on a plan without it
    // returns "Cursor Connect error failed_precondition: Error". gRPC FAILED_PRECONDITION
    // is non-retryable by definition; as "Cursor upstream error" (502) clients retried it
    // as overload, and the Claude inbound surfaced it as a misleading 529.
    expect(classifyCursorError("Cursor Connect error failed_precondition: Error")).toBe("Cursor invalid request");
    expect(inferHttpStatusFromAdapterMessage("Cursor invalid request: Cursor Connect error failed_precondition: Error")).toBe(400);
  });

  test("failed_precondition wins over overload keywords in the same message", () => {
    // The original arm sat AFTER the overload keywords, so the shape this branch exists
    // to catch slipped straight past it: a plan-gated rejection normally reads
    // "failed_precondition: model unavailable for this plan", which matched "unavailable"
    // first and came back "Cursor server overloaded" -> 503. Clients then retried a
    // deterministic rejection forever. The explicit gRPC status is a structured signal
    // from the backend; "unavailable" and "temporarily" here are just words near it.
    expect(classifyCursorError("failed_precondition: model unavailable for this plan"))
      .toBe("Cursor invalid request");
    expect(classifyCursorError("failed_precondition: model temporarily gated"))
      .toBe("Cursor invalid request");
    expect(inferHttpStatusFromAdapterMessage("Cursor invalid request: failed_precondition: model unavailable for this plan"))
      .toBe(400);

    // A real overload with no gRPC precondition code must still be retryable.
    expect(classifyCursorError("service temporarily unavailable")).toBe("Cursor server overloaded");
    expect(classifyCursorError("backend overloaded, retry")).toBe("Cursor server overloaded");
    expect(classifyCursorError("server is busy")).toBe("Cursor server overloaded");

    expect(classifyCursorError("failed_precondition: unauthorized token"))
      .toBe("Cursor authentication failed");
  });

  test("timeout / deadline", () => {
    expect(classifyCursorError("Cursor transport timed out before first response")).toBe("Cursor request timed out");
    expect(classifyCursorError("deadline exceeded")).toBe("Cursor request timed out");
  });

  test("connection failures", () => {
    expect(classifyCursorError("read ECONNRESET")).toBe("Cursor connection failed");
    expect(classifyCursorError("connect ECONNREFUSED 1.2.3.4:443")).toBe("Cursor connection failed");
    expect(classifyCursorError("Stream closed with GOAWAY")).toBe("Cursor connection failed");
  });

  test("client-tool suspend cancel is not a connection failure", () => {
    expect(classifyCursorError("Cursor connection failed: Stream closed with error code NGHTTP2_CANCEL")).toBe("Cursor stream suspended");
  });

  test("unknown / generic", () => {
    expect(classifyCursorError("something unexpected happened")).toBe("Cursor upstream error");
  });
});

describe("isCursorBenignCancelError", () => {
  test("recognizes NGHTTP2_CANCEL and suspension markers", () => {
    expect(isCursorBenignCancelError(Object.assign(new Error("Stream closed with error code NGHTTP2_CANCEL"), { code: "ERR_HTTP2_STREAM_ERROR" }))).toBe(true);
    expect(isCursorBenignCancelError("Cursor stream suspended after client tools")).toBe(true);
    expect(isCursorBenignCancelError(new Error("read ECONNRESET"))).toBe(false);
  });
});

describe("safeCursorErrorMessage", () => {
  test("redacts Bearer tokens", () => {
    // Placeholder token shape is constrained by scripts/privacy-scan.ts's tests/ allowlist.
    const msg = safeCursorErrorMessage("unauthenticated: Bearer access-token-value-testonly123");
    expect(msg).toContain("Cursor authentication failed");
    expect(msg).not.toContain("access-token-value-testonly123");
    expect(msg).toContain("[REDACTED]");
  });

  test("redacts absolute paths", () => {
    const msg = safeCursorErrorMessage("config error in /Users/example/.cursor/settings.json");
    expect(msg).not.toContain("/Users/example/");
    expect(msg).toContain("[REDACTED_PATH]");
  });

  test("truncates very long messages", () => {
    const long = "x".repeat(1000);
    expect(safeCursorErrorMessage(long).length).toBeLessThanOrEqual(530);
  });

  test("does not present resource exhaustion as a billing or quota rate limit", () => {
    const msg = safeCursorErrorMessage("resource_exhausted: tool catalog too large");
    expect(msg).toContain("Cursor resource limit exceeded");
    expect(msg).not.toContain("resource_exhausted");
    expect(msg).not.toContain("rate limit");
  });

  test("end-to-end: bare resource_exhausted carries the overflow prefix; explicit quota carries the rate-limit prefix", () => {
    // Bare resource_exhausted is payload overflow (T01): the 400-class prefix lets Codex compact.
    expect(safeCursorErrorMessage("Cursor Connect error resource_exhausted: Error"))
      .toContain("Cursor context limit exceeded");
    expect(safeCursorErrorMessage("resource_exhausted: too many requests"))
      .toContain("Cursor rate limit exceeded");
    expect(safeCursorErrorMessage("resource_exhausted while loading tool catalog: quota exhausted"))
      .toContain("Cursor rate limit exceeded");
    expect(safeCursorErrorMessage("resource_exhausted: request exceeds maximum allowed size"))
      .toContain("Cursor resource limit exceeded");
  });
});


describe("isCursorInvalidArgumentError", () => {
  test("matches Connect invalid_argument code and message", () => {
    expect(isCursorInvalidArgumentError({ code: "invalid_argument", message: "Cursor invalid request" })).toBe(true);
    expect(isCursorInvalidArgumentError(new Error("Cursor invalid request: Cursor Connect error invalid_argument: Error"))).toBe(true);
    expect(isCursorInvalidArgumentError(new Error("Cursor connection failed"))).toBe(false);
  });
});

describe("bare resource_exhausted size prior (devlog 260)", () => {
  const BARE = "Cursor Connect error resource_exhausted: Error";

  test("a provably small request keeps the 429 class (plan-gated model, live probe 210)", () => {
    expect(classifyCursorError(BARE, { estimatedInputTokens: 20, contextWindow: 200_000 }))
      .toBe("Cursor rate limit exceeded");
  });

  test("a plausibly large request still classifies as context overflow", () => {
    expect(classifyCursorError(BARE, { estimatedInputTokens: 150_000, contextWindow: 200_000 }))
      .toBe("Cursor context limit exceeded");
  });

  test("unknown estimate or window keeps today's overflow mapping (prior only removes provable false overflows)", () => {
    expect(classifyCursorError(BARE)).toBe("Cursor context limit exceeded");
    expect(classifyCursorError(BARE, {})).toBe("Cursor context limit exceeded");
    expect(classifyCursorError(BARE, { estimatedInputTokens: 20 })).toBe("Cursor context limit exceeded");
    expect(classifyCursorError(BARE, { contextWindow: 200_000 })).toBe("Cursor context limit exceeded");
  });

  test("explicit quota cues stay 429 regardless of size context", () => {
    expect(classifyCursorError("resource_exhausted: quota exhausted", { estimatedInputTokens: 150_000, contextWindow: 200_000 }))
      .toBe("Cursor rate limit exceeded");
  });

  test("explicit size phrases stay resource-limit regardless of size context", () => {
    expect(classifyCursorError("resource_exhausted: request body exceeds maximum allowed size", { estimatedInputTokens: 20, contextWindow: 200_000 }))
      .toBe("Cursor resource limit exceeded");
  });

  describe("observed checkpoint maxTokens feeds the size prior", () => {
    afterEach(() => {
      resetObservedCursorContextWindowsForTests();
    });

    test("a 20-token request against an observed 32k ceiling stays 429", () => {
      const options = { identityScope: "account-a" };
      recordObservedCursorContextWindow("claude-4.6-sonnet", 32_000, options);
      expect(inferCursorContextWindow("claude-4.6-sonnet", options)).toBe(32_000);
      expect(classifyCursorError(BARE, {
        estimatedInputTokens: 20,
        contextWindow: inferCursorContextWindow("claude-4.6-sonnet", options),
      })).toBe("Cursor rate limit exceeded");
    });

    test("a request that is large relative to the observed ceiling stays overflow", () => {
      const options = { identityScope: "account-a" };
      recordObservedCursorContextWindow("claude-4.6-sonnet", 32_000, options);
      expect(classifyCursorError(BARE, {
        estimatedInputTokens: 20_000,
        contextWindow: inferCursorContextWindow("claude-4.6-sonnet", options),
      })).toBe("Cursor context limit exceeded");
    });
  });
});

describe("isCursorIncompleteToolCallMessage", () => {
  test("matches the message produced by finalizeTurnEvents", () => {
    const state = createCursorProtobufEventState();
    state.openToolCalls.set("call_from_producer", { name: "read_file", args: "" });

    const [event] = finalizeTurnEvents(state);

    expect(event?.type).toBe("error");
    if (event?.type !== "error") throw new Error("incomplete tool call must finalize as an error");
    expect(event.message.startsWith(CURSOR_INCOMPLETE_TOOL_CALL_MESSAGE_PREFIX)).toBe(true);
    expect(isCursorIncompleteToolCallMessage(event.message)).toBe(true);
  });

  test("matches streamed incomplete-tool errors and the unused truncation class", () => {
    expect(isCursorIncompleteToolCallMessage(
      "Cursor stream ended with incomplete tool call(s): call_abc. Arguments may be truncated; the call was not committed.",
    )).toBe(true);
    expect(isCursorIncompleteToolCallMessage(
      "Cursor stream ended without terminating the turn; 1 tool call(s) left incomplete (call_abc) after 3 frame(s).",
    )).toBe(true);
    expect(isCursorIncompleteToolCallMessage("Cursor rate limit exceeded")).toBe(false);
    expect(isCursorIncompleteToolCallMessage(new Error("Cursor stream ended with incomplete tool call(s): x"))).toBe(true);
  });
});

describe("emitCursorTurnError structured fields", () => {
  const emitOne = (err: unknown, sizeContext?: { estimatedInputTokens?: number; contextWindow?: number }) => {
    const events: AdapterEvent[] = [];
    emitCursorTurnError(event => { events.push(event); }, err, sizeContext);
    expect(events).toHaveLength(1);
    return events[0]!;
  };

  test("emits structured status, errorType, code, and retryable for classified Cursor errors", () => {
    expect(emitOne(new Error("Cursor Connect error resource_exhausted: Error"))).toMatchObject({
      type: "error",
      status: 400,
      errorType: "invalid_request_error",
      code: "context_length_exceeded",
      retryable: false,
    });
    expect(emitOne(new Error("resource_exhausted: tool catalog too large"))).toMatchObject({
      type: "error",
      status: 400,
      errorType: "invalid_request_error",
      code: "tool_catalog_too_large",
      retryable: false,
    });
    expect(emitOne(new Error("resource_exhausted: too many requests"))).toMatchObject({
      type: "error",
      status: 429,
      errorType: "rate_limit_error",
      code: "rate_limit_exceeded",
      retryable: true,
    });
    expect(emitOne(new Error("unauthenticated: invalid token"))).toMatchObject({
      type: "error",
      status: 401,
      errorType: "authentication_error",
      code: "invalid_api_key",
      retryable: false,
    });
    expect(emitOne(new Error("permission_denied: account suspended"))).toMatchObject({
      type: "error",
      status: 403,
      errorType: "permission_error",
      code: "permission_denied",
      retryable: false,
    });
    expect(emitOne(new Error("Cursor gRPC error unavailable"))).toMatchObject({
      type: "error",
      status: 503,
      errorType: "server_error",
      code: "server_is_overloaded",
      retryable: true,
    });
    expect(emitOne(new Error("Cursor transport timed out"))).toMatchObject({
      type: "error",
      status: 504,
      errorType: "server_error",
      retryable: true,
    });
    expect(emitOne(new Error("read ECONNRESET"))).toMatchObject({
      type: "error",
      status: 502,
      errorType: "server_error",
      retryable: true,
    });
    expect(emitOne(new Error("Cursor Connect error failed_precondition: Error"))).toMatchObject({
      type: "error",
      status: 400,
      errorType: "invalid_request_error",
      retryable: false,
    });
    expect(emitOne(Object.assign(new Error("boom"), { code: "payload_too_large", status: 413 }))).toMatchObject({
      type: "error",
      status: 413,
      code: "payload_too_large",
    });
  });
});
