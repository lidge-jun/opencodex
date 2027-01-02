import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { formatErrorResponse } from "../../src/bridge";
import { isProxyError, markProxyError } from "../../src/lib/client-error-body";
import { clearComboSelectionState, clearComboTargetCooldowns, isComboTargetInCooldown } from "../../src/combos";
import { clearResponseStateForTests, clearResponseStateMemoryForTests, responseStateMetrics, setResponseStateByteCapForTests } from "../../src/responses/state";
import { startServer } from "../../src/server";
import { consumeComboFailure } from "../../src/server/responses/core-combo-failure";
import type { OcxConfig } from "../../src/types";
import { ownedServiceHomeInspection } from "../helpers/owned-service-home-inspection";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { responseReplayFixtureApiKeys, responseReplayFixtureHeaders } from "../helpers/response-replay-owner";
import { INTERNAL_DEADLINE_MS, SERVER_BUDGET_MS } from "../helpers/test-budget";

const MISSING_ID = "resp_synthetic_combo_miss";
const LOCAL_MISS_MESSAGE = "Continuation state is unavailable or corrupt; resend the full conversation without previous_response_id.";
const previousHome = process.env.OPENCODEX_HOME;
const previousToken = process.env.OPENCODEX_API_AUTH_TOKEN;

let testHome = "";
let isolatedCodexHome: IsolatedCodexHome | null = null;

function localMiss(message = LOCAL_MISS_MESSAGE): Response {
  return markProxyError(formatErrorResponse(400, "previous_response_not_found", message));
}

describe("consumeComboFailure keeps a continuation miss intact", () => {
  test.each([
    LOCAL_MISS_MESSAGE,
    "To preserve the current instructions, resend the complete conversation without previous_response_id.",
  ])("a proxy-authored miss reaches the client unchanged: %s", async message => {
    const failure = await consumeComboFailure(localMiss(message));
    const body = await failure.response.json() as { error: Record<string, unknown> };
    expect(failure.response.status).toBe(400);
    expect(body.error).toEqual({ message, type: "invalid_request_error", code: "previous_response_not_found" });
    expect(isProxyError(failure.response)).toBe(true);
    expect(failure.upstreamCode).toBe("previous_response_not_found");
  });

  test("an upstream-authored miss keeps its code but stays framed as a provider error", async () => {
    const upstream = Response.json({ error: { type: "invalid_request_error", code: "previous_response_not_found", message: "upstream lost it" } },
      { status: 400 });
    const failure = await consumeComboFailure(upstream);
    const body = await failure.response.json() as { error: Record<string, string> };
    expect(isProxyError(failure.response)).toBe(false);
    expect(body.error.code).toBe("previous_response_not_found");
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.message.startsWith("Provider error 400:")).toBe(true);
  });

  test("a verdict read from the message outranks the continuation code", async () => {
    const overflow = Response.json({ error: { type: "invalid_request_error", code: "previous_response_not_found",
      message: "prompt is too long: the request exceeds the context window" } }, { status: 400 });
    const failure = await consumeComboFailure(overflow);
    expect((await failure.response.json() as { error: { code: string } }).error.code).toBe("context_length_exceeded");

    const cyber = Response.json({ error: { code: "cyber_policy", message: "This request was flagged for possible cybersecurity risk." } },
      { status: 400 });
    const cyberFailure = await consumeComboFailure(cyber);
    expect((await cyberFailure.response.json() as { error: { code: string } }).error.code).toBe("cyber_policy");
  });

  test("other statuses and ordinary 400s keep their previous handling", async () => {
    const server = await consumeComboFailure(Response.json({ error: { code: "previous_response_not_found", message: "boom" } }, { status: 500 }));
    expect(server.response.status).toBe(500);
    expect((await server.response.json() as { error: { code: string } }).error.code).not.toBe("previous_response_not_found");

    const ordinary = await consumeComboFailure(markProxyError(formatErrorResponse(400, "invalid_request_error", "bad field")));
    const body = await ordinary.response.json() as { error: { code: string; message: string } };
    expect(body.error.code).toBe("invalid_request_error");
    expect(body.error.message.startsWith("Provider error 400:")).toBe(true);
  });

  test("a non-400 proxy refusal is not treated as a continuation miss", async () => {
    const refusal = markProxyError(formatErrorResponse(429, "previous_response_not_found", LOCAL_MISS_MESSAGE));
    const failure = await consumeComboFailure(refusal);
    expect(failure.response.status).toBe(429);
  });

  test("formatErrorResponse preserves previous_response_not_found only when no message verdict wins", async () => {
    const preserved = formatErrorResponse(400, "upstream_error", "Provider error 400: upstream lost state", {
      code: "previous_response_not_found",
    });
    expect(await preserved.json()).toEqual({
      error: {
        message: "Provider error 400: upstream lost state",
        type: "invalid_request_error",
        code: "previous_response_not_found",
      },
    });

    const overflow = formatErrorResponse(400, "upstream_error", "prompt is too long: exceeds context window", {
      code: "previous_response_not_found",
    });
    expect((await overflow.json() as { error: { code: string } }).error.code).toBe("context_length_exceeded");

    const quota = formatErrorResponse(400, "upstream_error", "request rejected", {
      code: "previous_response_not_found",
      upstreamCode: "insufficient_quota",
    });
    expect((await quota.json() as { error: { code: string } }).error.code).toBe("insufficient_quota");
  });

  test("rawUpstream=true does not bypass provider-error framing even if proxy-marked", async () => {
    const failure = await consumeComboFailure(localMiss(), undefined, Date.now(), undefined, true);
    const body = await failure.response.json() as { error: { code: string; type: string; message: string } };
    expect(body.error.code).toBe("previous_response_not_found");
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.message.startsWith("Provider error 400:")).toBe(true);
  });

  test("proxy-authored continuation miss carrying a message verdict keeps the message verdict", async () => {
    const poisoned = markProxyError(formatErrorResponse(400, "invalid_request_error", "prompt is too long: exceeds context window", {
      code: "previous_response_not_found",
    }));
    const failure = await consumeComboFailure(poisoned);
    expect((await failure.response.json() as { error: { code: string } }).error.code).toBe("context_length_exceeded");
  });
});

function completedSse(responseId: string, text: string): string {
  const item = { id: `msg_${responseId}`, type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text, annotations: [] }] };
  return [
    "event: response.output_item.done",
    `data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}`,
    "",
    "event: response.completed",
    `data: ${JSON.stringify({ type: "response.completed", response: { id: responseId, status: "completed", model: "test-model", output: [item] } })}`,
    "",
    "",
  ].join("\n");
}

const userMessage = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });

async function openResponseSocket(url: URL, headers: Record<string, string>): Promise<WebSocket> {
  const target = new URL("/v1/responses", url);
  target.protocol = "ws:";
  const socket = new WebSocket(target, { headers } as unknown as string[]);
  await new Promise<void>((resolve, reject) => {
    const signal = AbortSignal.timeout(INTERNAL_DEADLINE_MS);
    const onAbort = () => { socket.close(); reject(new Error("response socket did not open")); };
    signal.addEventListener("abort", onAbort, { once: true });
    socket.onopen = () => { signal.removeEventListener("abort", onAbort); resolve(); };
    socket.onerror = () => { signal.removeEventListener("abort", onAbort); reject(new Error("response socket failed to open")); };
  });
  return socket;
}

async function sendSocketTurn(socket: WebSocket, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const signal = AbortSignal.timeout(INTERNAL_DEADLINE_MS);
    const finish = (error?: Error, frame?: Record<string, unknown>) => {
      signal.removeEventListener("abort", onAbort);
      socket.onmessage = socket.onclose = socket.onerror = null;
      if (error) reject(error); else resolve(frame!);
    };
    const onAbort = () => finish(new Error("response socket did not reach a terminal event"));
    signal.addEventListener("abort", onAbort, { once: true });
    socket.onclose = () => finish(new Error("response socket closed before its terminal event"));
    socket.onerror = () => finish(new Error("response socket failed"));
    socket.onmessage = event => {
      const frame = JSON.parse(String(event.data));
      if (["error", "response.completed", "response.failed", "response.incomplete"].includes(frame.type)) finish(undefined, frame);
    };
    socket.send(JSON.stringify({ type: "response.create", ...body }));
  });
}

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), "ocx-combo-prev-miss-"));
  process.env.OPENCODEX_HOME = testHome;
  delete process.env.OPENCODEX_API_AUTH_TOKEN;
  clearResponseStateMemoryForTests();
  clearComboSelectionState();
  clearComboTargetCooldowns();
  isolatedCodexHome = installIsolatedCodexHome("ocx-combo-prev-miss-codex-");
});

afterEach(() => {
  clearResponseStateForTests();
  setResponseStateByteCapForTests(null);
  clearComboSelectionState();
  clearComboTargetCooldowns();
  isolatedCodexHome?.restore();
  isolatedCodexHome = null;
  if (testHome) removeTreeWithRetry(testHome);
  testHome = "";
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previousHome;
  if (previousToken === undefined) delete process.env.OPENCODEX_API_AUTH_TOKEN; else process.env.OPENCODEX_API_AUTH_TOKEN = previousToken;
});

describe("direct and combo routes answer a continuation cache miss identically", () => {
  async function withFixture<T>(run: (ctx: { url: URL; primary: Record<string, unknown>[]; fallback: Record<string, unknown>[] }) => Promise<T>): Promise<T> {
    const primary: Record<string, unknown>[] = [];
    const fallback: Record<string, unknown>[] = [];
    const serve = (log: Record<string, unknown>[], id: string) => Bun.serve({
      port: 0,
      async fetch(request) {
        log.push(await request.json() as Record<string, unknown>);
        return new Response(completedSse(`${id}_${log.length}`, "ok"), { headers: { "content-type": "text/event-stream" } });
      },
    });
    const primaryUpstream = serve(primary, "resp_primary");
    const fallbackUpstream = serve(fallback, "resp_fallback");
    let server: ReturnType<typeof startServer> | null = null;
    try {
      saveConfig({
        port: 0, hostname: "127.0.0.1", apiKeys: responseReplayFixtureApiKeys, websockets: true, defaultProvider: "routed-test",
        providers: {
          "routed-test": { adapter: "openai-responses", baseUrl: primaryUpstream.url.toString(), allowPrivateNetwork: true,
            authMode: "key", apiKey: "synthetic-key", defaultModel: "test-model", statelessResponses: true, models: ["test-model"] },
          "routed-fallback": { adapter: "openai-responses", baseUrl: fallbackUpstream.url.toString(), allowPrivateNetwork: true,
            authMode: "key", apiKey: "synthetic-key", defaultModel: "model-b", statelessResponses: true, models: ["model-b"] },
        },
        combos: { "prev-miss": { alias: "prev-miss", strategy: "failover", waitForCooldownMs: 0, targets: [
          { provider: "routed-test", model: "test-model" }, { provider: "routed-fallback", model: "model-b" },
        ] } },
      } as OcxConfig);
      server = startServer(0, { inspectNativeCodexOwnership: ownedServiceHomeInspection("isolated combo fixture") });
      return await run({ url: server.url, primary, fallback });
    } finally {
      await server?.stop(true);
      await primaryUpstream.stop(true);
      await fallbackUpstream.stop(true);
    }
  }

  test("HTTP and WebSocket frames match between the direct and combo routes, with no upstream send or cooldown", async () => {
    await withFixture(async ({ url, primary, fallback }) => {
      const missing = (model: string) => ({ model, previous_response_id: MISSING_ID, input: [userMessage("delta")], store: false });
      const observed: Record<string, { http: unknown; ws: unknown }> = {};
      for (const [label, model] of [["direct", "routed-test/test-model"], ["combo", "combo/prev-miss"]] as const) {
        const http = await fetch(new URL("/v1/responses", url), {
          method: "POST", headers: { "content-type": "application/json", ...responseReplayFixtureHeaders() }, body: JSON.stringify(missing(model)),
        });
        expect(http.status).toBe(400);
        const httpBody = await http.json();
        const socket = await openResponseSocket(url, responseReplayFixtureHeaders());
        try {
          observed[label] = { http: httpBody, ws: await sendSocketTurn(socket, missing(model)) };
        } finally { socket.close(); }
      }
      const expected = { message: LOCAL_MISS_MESSAGE, type: "invalid_request_error", code: "previous_response_not_found" };
      expect(observed.direct!.http).toEqual({ error: expected });
      expect(observed.combo!.http).toEqual(observed.direct!.http);
      expect(observed.direct!.ws).toMatchObject({ type: "error", status: 400, error: expected, headers: {} });
      expect(observed.combo!.ws).toEqual(observed.direct!.ws);
      expect(primary).toHaveLength(0);
      expect(fallback).toHaveLength(0);
      expect(isComboTargetInCooldown("prev-miss", { provider: "routed-test", model: "test-model" })).toBe(false);
    });
  }, SERVER_BUDGET_MS);

  test("a combo client recovers by resending the full conversation after the error frame", async () => {
    await withFixture(async ({ url, primary }) => {
      const headers = responseReplayFixtureHeaders();
      let socket = await openResponseSocket(url, headers);
      try {
        const rejected = await sendSocketTurn(socket, {
          model: "combo/prev-miss", previous_response_id: MISSING_ID, input: [userMessage("delta")], store: false,
        });
        expect(rejected).toMatchObject({ type: "error", status: 400, error: { code: "previous_response_not_found" } });
        expect(primary).toHaveLength(0);

        // Codex drops the socket on this code and resends everything without previous_response_id.
        socket.close();
        socket = await openResponseSocket(url, headers);
        const recovered = await sendSocketTurn(socket, {
          model: "combo/prev-miss", input: [userMessage("full history"), userMessage("delta")], store: false,
        });
        expect(recovered.type).toBe("response.completed");
        expect(primary).toHaveLength(1);
        expect(primary[0]!.previous_response_id).toBeUndefined();
        expect(primary[0]!.input).toEqual([userMessage("full history"), userMessage("delta")]);

        const deadline = performance.now() + INTERNAL_DEADLINE_MS;
        while (performance.now() < deadline && responseStateMetrics().count < 1) {
          await Bun.sleep(0);
        }
        expect(responseStateMetrics().count).toBeGreaterThanOrEqual(1);

        const continued = await sendSocketTurn(socket, {
          model: "combo/prev-miss", previous_response_id: "resp_primary_1", input: [userMessage("follow-up")], store: false,
        });
        expect(continued.type).toBe("response.completed");
        expect(primary).toHaveLength(2);
        expect(primary[1]!.previous_response_id).toBeUndefined();
        expect(primary[1]!.input).toEqual([
          userMessage("full history"),
          userMessage("delta"),
          { type: "message", role: "assistant", status: "completed",
            content: [{ type: "output_text", text: "ok", annotations: [] }] },
          userMessage("follow-up"),
        ]);
      } finally { socket.close(); }
    });
  }, SERVER_BUDGET_MS);
});
