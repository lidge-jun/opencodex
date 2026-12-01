import { afterEach, expect, test } from "bun:test";
import { formatErrorResponse } from "../../src/bridge";
import { REQUIRED_TOOL_CONTRACT_CODE } from "../../src/lib/errors";
import { setLiveStateStoreConfig } from "../../src/lib/state-store-registrations";
import { formatPassthroughUpstreamError } from "../../src/server/responses/passthrough-error";
import type { OcxConfig } from "../../src/types";
import {
  applyTerminalRefusalClientHeaders,
  replayRefusalResponse,
  replayRefusedStatus,
  setReplayRefusalRetryable,
  UPSTREAM_RESET_REPLAY_REFUSED_CODE,
} from "../../src/lib/upstream-retry";

afterEach(() => setReplayRefusalRetryable(false));

test("a replay refusal stays terminal by default", async () => {
  expect(replayRefusedStatus()).toBe(429);
  const response = replayRefusalResponse();
  expect(response.status).toBe(429);
  expect(response.headers.get("x-should-retry")).toBe("false");
});

test("replayRefusalRetryable makes the refusal a retryable 502", async () => {
  setReplayRefusalRetryable(true);
  expect(replayRefusedStatus()).toBe(502);
  const response = replayRefusalResponse();
  expect(response.status).toBe(502);
  expect(response.headers.get("x-should-retry")).toBe("true");
  const passthrough = formatPassthroughUpstreamError(
    429,
    JSON.stringify({ error: { code: UPSTREAM_RESET_REPLAY_REFUSED_CODE, message: "stopped" } }),
    { replayRefusal: true },
  );
  expect(passthrough.status).toBe(502);
  expect(passthrough.headers.get("x-should-retry")).toBe("true");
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
