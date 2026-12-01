import { afterEach, expect, test } from "bun:test";
import { formatErrorResponse } from "../../src/bridge";
import { formatUpstreamFailureResponse } from "../../src/bridge/errors";
import { REQUIRED_TOOL_CONTRACT_CODE } from "../../src/lib/errors";
import { setLiveStateStoreConfig } from "../../src/lib/state-store-registrations";
import { formatPassthroughUpstreamError } from "../../src/server/responses/passthrough-error";
import { consumeComboFailure } from "../../src/server/responses/core-combo-failure";
import { rewriteNonRetryableFailurePayload } from "../../src/server/responses/non-replayable-error";
import type { OcxConfig } from "../../src/types";
import {
  applyTerminalRefusalClientHeaders,
  carryReplayRefusalToClient,
  hasExplicitClientReplayVeto,
  hasUpstreamReplayRefusal,
  isAutomaticReplayBlocked,
  isReplayRefusalResponse,
  observedReplayRefusalCode,
  projectReplayRefusal,
  replayRefusalEvent,
  replayRefusalResponse,
  replayRefusedStatus,
  setReplayRefusalRetryable,
  UPSTREAM_RESET_REPLAY_REFUSED_CODE,
  UPSTREAM_RESPONSE_REFUSED_CODE,
} from "../../src/lib/upstream-retry";

afterEach(() => setReplayRefusalRetryable(false));

test.each([
  { code: UPSTREAM_RESET_REPLAY_REFUSED_CODE, veto: false, status: 502 },
  { code: UPSTREAM_RESET_REPLAY_REFUSED_CODE, veto: true, status: 429 },
  { code: UPSTREAM_RESPONSE_REFUSED_CODE, veto: false, status: 429 },
])("buffered Responses agrees with the client's HTTP verdict for $code (veto=$veto)", ({ code, veto, status }) => {
  setReplayRefusalRetryable(true);
  const source = new Response(null, { headers: veto ? { "x-should-retry": "false" } : {} });
  const headers = new Headers({ "retry-after": "10" });
  let projectedStatus: number | undefined;
  const payload = rewriteNonRetryableFailurePayload(
    JSON.stringify({ type: "response.failed", response: { status: "failed", error: { code } } }),
    true, undefined, { status: 200, onProjection(edits) { projectedStatus = edits.status; edits.applyHeaders(headers); } }, source,
  );
  expect(projectedStatus).toBe(status);
  expect(JSON.parse(payload).response.retryable).toBe(status === 502);
  expect(headers.get("x-should-retry")).toBe(String(status === 502));
  expect(headers.has("retry-after")).toBe(false);
});

test("a replay refusal stays terminal by default", async () => {
  expect(replayRefusedStatus()).toBe(429);
  const response = replayRefusalResponse();
  expect(response.status).toBe(429);
  expect(response.headers.get("x-should-retry")).toBe("false");
});

test.each(["header", "body"])("combo preserves the %s veto while projecting a reset refusal", async veto => {
  setReplayRefusalRetryable(true);
  const raw = Response.json({ error: { code: UPSTREAM_RESET_REPLAY_REFUSED_CODE,
    ...(veto === "body" ? { details: { retryable: false } } : {}) } }, {
    status: 503, headers: { "retry-after": "12", ...(veto === "header" ? { "x-should-retry": "false" } : {}) },
  });
  const { response, nonReplayable } = await consumeComboFailure(raw, new AbortController().signal, Date.now());
  expect(nonReplayable).toBe(true);
  expect(response.status).toBe(429);
  expect(response.headers.get("x-should-retry")).toBe("false");
  expect(response.headers.has("retry-after")).toBe(false);
  expect((await response.json()).error.code).toBe(UPSTREAM_RESET_REPLAY_REFUSED_CODE);
});

test("replayRefusalRetryable makes the refusal a retryable 502", async () => {
  setReplayRefusalRetryable(true);
  expect(replayRefusedStatus()).toBe(502);
  const response = replayRefusalResponse();
  expect(response.status).toBe(502);
  expect(response.headers.get("x-should-retry")).toBe("true");
  expect(isAutomaticReplayBlocked(response)).toBe(true);
  expect(isReplayRefusalResponse(response)).toBe(true);
  const passthrough = formatPassthroughUpstreamError(
    429,
    JSON.stringify({ error: { code: UPSTREAM_RESET_REPLAY_REFUSED_CODE, message: "stopped" } }),
    { replayRefusal: true },
  );
  expect(passthrough.status).toBe(502);
  expect(passthrough.headers.get("x-should-retry")).toBe("true");
});

test("a refused upstream response stays terminal after formatting with the reset opt-in", async () => {
  setReplayRefusalRetryable(true);
  const formatted = formatErrorResponse(502, "upstream_error", "relay refused the response", {
    code: UPSTREAM_RESPONSE_REFUSED_CODE, retryAfter: "20",
  });
  expect(formatted.status).toBe(429);
  expect(formatted.headers.get("x-should-retry")).toBe("false");
  expect(formatted.headers.has("retry-after")).toBe(false);
  expect((await formatted.json()).error.code).toBe(UPSTREAM_RESPONSE_REFUSED_CODE);
  expect(isAutomaticReplayBlocked(formatted)).toBe(true);
  expect(isReplayRefusalResponse(formatted)).toBe(false);
});

test("translated events and HTTP projections agree on each client retry decision", async () => {
  for (const optIn of [false, true]) {
    setReplayRefusalRetryable(optIn);
    for (const code of [UPSTREAM_RESET_REPLAY_REFUSED_CODE, UPSTREAM_RESPONSE_REFUSED_CODE] as const) {
      for (const explicitVeto of [false, true]) {
        const retryable = optIn && code === UPSTREAM_RESET_REPLAY_REFUSED_CODE && !explicitVeto;
        const response = projectReplayRefusal(code, explicitVeto);
        const event = replayRefusalEvent(code, explicitVeto);
        expect(event).toEqual({
          type: "error", errorType: "upstream_error", code, message: (await response.json()).error.message,
          status: retryable ? 502 : 429, retryable,
        });
        expect(response.status).toBe(event.status);
        expect(response.headers.get("x-should-retry")).toBe(String(event.retryable));
        expect(isAutomaticReplayBlocked(response)).toBe(true);
        expect(isReplayRefusalResponse(response)).toBe(false);
      }
    }
  }
});

test("a body veto alongside a reset code survives observation and formatting", async () => {
  setReplayRefusalRetryable(true);
  const raw = Response.json({ error: {
    code: UPSTREAM_RESET_REPLAY_REFUSED_CODE, last_error: { retryable: false },
  } }, { status: 503, headers: { "retry-after": "15" } });
  expect(await hasUpstreamReplayRefusal(raw)).toBe(true);
  expect(observedReplayRefusalCode(raw)).toBe(UPSTREAM_RESET_REPLAY_REFUSED_CODE);
  expect(hasExplicitClientReplayVeto(raw)).toBe(true);
  expect(raw.headers.get("retry-after")).toBe("15");

  const formatted = formatUpstreamFailureResponse(raw, UPSTREAM_RESET_REPLAY_REFUSED_CODE,
    503, "upstream_error", "diagnostic", { code: UPSTREAM_RESET_REPLAY_REFUSED_CODE });
  expect(formatted.status).toBe(429);
  expect(formatted.headers.get("x-should-retry")).toBe("false");
  expect((await formatted.json()).error.code).toBe(UPSTREAM_RESET_REPLAY_REFUSED_CODE);
  expect(isReplayRefusalResponse(formatted)).toBe(false);
});

test("a propagated hard veto suppresses client retries and preserves its upstream origin", () => {
  setReplayRefusalRetryable(true);
  const source = new Response(null, { status: 429, headers: { "x-should-retry": "false" } });
  const wrapped = carryReplayRefusalToClient(source, new Response(null, {
    status: 429, headers: { "x-should-retry": "true", "retry-after": "20" },
  }));
  expect(wrapped.headers.get("x-should-retry")).toBe("false");
  expect(wrapped.headers.has("retry-after")).toBe(false);
  expect(isReplayRefusalResponse(wrapped)).toBe(false);
});

test("deterministic contract errors stay terminal when retryable refusals are enabled", () => {
  setReplayRefusalRetryable(true);
  const headers = new Headers();
  applyTerminalRefusalClientHeaders(headers);
  expect(headers.get("x-should-retry")).toBe("false");
  const formatted = formatErrorResponse(400, "invalid_request_error", "missing required tool", {
    code: REQUIRED_TOOL_CONTRACT_CODE,
  });
  expect(formatted.status).toBe(400);
  expect(formatted.headers.get("x-should-retry")).toBe("false");
});

test("the server's installed config sets the refusal status", () => {
  setLiveStateStoreConfig({ providers: {}, replayRefusalRetryable: true } as unknown as OcxConfig);
  expect(replayRefusalResponse().status).toBe(502);
  setLiveStateStoreConfig({ providers: {} } as unknown as OcxConfig);
  expect(replayRefusalResponse().status).toBe(429);
});
