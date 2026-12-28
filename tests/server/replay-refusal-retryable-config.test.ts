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

import { mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import { managementFetch, ManagementRequest } from "../helpers/management-auth";
import { handleManagementAPI } from "../../src/server/management-api";
import { ConfigWritePublishedError } from "../../src/config/persist-unlocked";
import { configRebaseDeletionKeys } from "../../src/config/rebase-provenance";
import { config as fixtureConfig } from "../helpers/management-relative-send-paths";
import { removeTreeWithRetry } from "../helpers/remove-tree";

test("dashboard toggle persists and updates the live client response without restart", async () => {
  const old = process.env.OPENCODEX_HOME;
  const home = mkdtempSync(join(tmpdir(), "ocx-replay-refusal-toggle-"));
  process.env.OPENCODEX_HOME = home;
  let server: ReturnType<typeof startServer> | undefined;
  try {
    saveConfig({ ...fixtureConfig("127.0.0.1"), replayRefusalRetryable: false });
    server = startServer(0);
    const url = new URL("/api/settings", server.url);
    const read = async () => (await (await managementFetch(url)).json()) as { replayRefusalRetryable: boolean };
    const set = (value: unknown) => managementFetch(url, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ replayRefusalRetryable: value }),
    });
    expect((await read()).replayRefusalRetryable).toBe(false);
    expect(replayRefusalResponse().status).toBe(429);
    for (const value of [true, false, true]) {
      const res = await set(value);
      expect(res.status).toBe(200);
      expect((await res.json()).replayRefusalRetryable).toBe(value);
      expect((await read()).replayRefusalRetryable).toBe(value);
      expect(loadConfig().replayRefusalRetryable).toBe(value);
      expect(replayRefusalResponse().status).toBe(value ? 502 : 429);
      expect(replayRefusalResponse().headers.get("x-should-retry")).toBe(String(value));
    }
    for (const invalid of ["true", null, 1, [], {}]) expect((await set(invalid)).status).toBe(400);
    expect(replayRefusalResponse().status).toBe(502);
  } finally {
    if (server) await server.stop(true);
    if (old === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = old;
    removeTreeWithRetry(home);
  }
});

test("unrelated settings saves do not activate a direct config edit", async () => {
  const old = process.env.OPENCODEX_HOME;
  const home = mkdtempSync(join(tmpdir(), "ocx-replay-refusal-unrelated-"));
  process.env.OPENCODEX_HOME = home;
  let server: ReturnType<typeof startServer> | undefined;
  try {
    saveConfig({ ...fixtureConfig("127.0.0.1"), replayRefusalRetryable: false });
    server = startServer(0);
    const url = new URL("/api/settings", server.url);
    const put = (body: object) => managementFetch(url, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    expect((await put({ replayRefusalRetryable: false })).status).toBe(200);
    const path = join(home, "config.json");
    const disk = JSON.parse(readFileSync(path, "utf8"));
    disk.replayRefusalRetryable = true;
    writeFileSync(path, JSON.stringify(disk, null, 2));
    const response = await put({ streamMode: "auto" });
    expect(response.status).toBe(200);
    expect(loadConfig().replayRefusalRetryable).toBe(true);
    expect(replayRefusalResponse().status).toBe(429);
    expect((await response.json()).replayRefusalRetryable).toBe(false);
    expect((await (await managementFetch(url)).json()).replayRefusalRetryable).toBe(false);
  } finally {
    if (server) await server.stop(true);
    if (old === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = old;
    removeTreeWithRetry(home);
  }
});

test.each(["unrelated", "explicit"])("an unpublished %s write preserves the active policy after a disk rebase", async kind => {
  const old = process.env.OPENCODEX_HOME;
  const home = mkdtempSync(join(tmpdir(), "ocx-replay-refusal-rebase-rollback-"));
  process.env.OPENCODEX_HOME = home;
  const config: OcxConfig = { ...fixtureConfig("127.0.0.1"), replayRefusalRetryable: true };
  const failure = new Error("fixture save failed");
  try {
    saveConfig(config);
    setReplayRefusalRetryable(false);
    const url = new URL("http://127.0.0.1:10100/api/settings");
    await expect(handleManagementAPI(new ManagementRequest(url, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify(kind === "explicit" ? { replayRefusalRetryable: true } : { streamMode: "auto" }),
    }), url, config, { saveConfigPreservingClaudeCode() { throw failure; } })).rejects.toBe(failure);
    expect(replayRefusalResponse().status).toBe(429);
  } finally {
    if (old === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = old;
    removeTreeWithRetry(home);
  }
});

// The save completed before bookkeeping failed. A temporarily unavailable snapshot
// cannot roll back that committed decision or record a deletion for the next save.
test.each([false, true])("published retryable=%s remains live when the config snapshot disappears", async next => {
  const old = process.env.OPENCODEX_HOME;
  const home = mkdtempSync(join(tmpdir(), "ocx-replay-refusal-published-"));
  process.env.OPENCODEX_HOME = home;
  const config: OcxConfig = { ...fixtureConfig("127.0.0.1"), replayRefusalRetryable: !next };
  const failure = new ConfigWritePublishedError(new Error("fixture bookkeeping failure"));
  try {
    saveConfig(config);
    setReplayRefusalRetryable(!next);
    const url = new URL("http://127.0.0.1:10100/api/settings");
    const response = await handleManagementAPI(new ManagementRequest(url, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ replayRefusalRetryable: next }),
    }), url, config, {
      saveConfigPreservingClaudeCode(candidate) {
        saveConfig(candidate);
        renameSync(join(home, "config.json"), join(home, "published.json"));
        throw failure;
      },
    });
    expect(response?.status).toBe(500);
    expect(await response!.json()).toMatchObject({ published: true, bookkeepingError: { code: "config_bookkeeping_failed" } });
    const published = JSON.parse(readFileSync(join(home, "published.json"), "utf8")) as OcxConfig;
    expect(published.replayRefusalRetryable).toBe(next);
    expect(config.replayRefusalRetryable).toBe(next);
    expect(configRebaseDeletionKeys(config).has("replayRefusalRetryable")).toBe(false);
    expect(replayRefusalResponse().status).toBe(next ? 502 : 429);
    expect(replayRefusalResponse().headers.get("x-should-retry")).toBe(String(next));
  } finally {
    if (old === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = old;
    removeTreeWithRetry(home);
  }
});

test.each([undefined, false, true])("a rejected settings write restores the previous retry policy (%s)", async previous => {
  const old = process.env.OPENCODEX_HOME;
  const home = mkdtempSync(join(tmpdir(), "ocx-replay-refusal-rollback-"));
  process.env.OPENCODEX_HOME = home;
  const config: OcxConfig = { ...fixtureConfig("127.0.0.1"), ...(previous === undefined ? {} : { replayRefusalRetryable: previous }) };
  const failure = new Error("fixture save failed");
  try {
    saveConfig(config);
    setReplayRefusalRetryable(previous === true);
    const url = new URL("http://127.0.0.1:10100/api/settings");
    await expect(handleManagementAPI(new ManagementRequest(url, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ replayRefusalRetryable: previous !== true }),
    }), url, config, {
      saveConfigPreservingClaudeCode() { throw failure; },
    })).rejects.toBe(failure);
    expect(config.replayRefusalRetryable).toBe(previous);
    expect(Object.hasOwn(config, "replayRefusalRetryable")).toBe(previous !== undefined);
    expect(loadConfig().replayRefusalRetryable).toBe(previous);
    expect(configRebaseDeletionKeys(config).has("replayRefusalRetryable")).toBe(false);
    expect(replayRefusalResponse().status).toBe(previous === true ? 502 : 429);
    expect(replayRefusalResponse().headers.get("x-should-retry")).toBe(String(previous === true));
  } finally {
    if (old === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = old;
    removeTreeWithRetry(home);
  }
});
