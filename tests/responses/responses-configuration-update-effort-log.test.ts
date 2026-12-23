/**
 * Regression suite for issue #9578 and CLIProxyAPI commit f545229 parity:
 * mid-thread `configuration_update` reasoning-effort logging and continuation inheritance.
 *
 * Contract:
 * - Preserve top-level `reasoning.effort` in `requestedEffort` for diagnostics.
 * - Record the latest explicit `configuration_update` reasoning effort in forwarded input
 *   (or inherited via `previous_response_id` on continuations) as `effectiveEffort`
 *   (with `reasoningWireField: "configuration_update"`) on both request and attempt rows in
 *   request logs and `usage.jsonl`.
 * - Never mutate outbound request bodies or routing, never leak updates to third-party
 *   gateways or translated routes, and never bleed updates across caller/thread scopes.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleResponses } from "../../src/server/responses";
import { createServeOptions, type ServeOptionsContext } from "../../src/server/index/serve-options";
import { createAdmittedHttpTurn } from "../../src/server/admitted-http-turn";
import type { WsData } from "../../src/server/ws-bridge";
import {
  addFinalRequestLog,
  beginRequestAttempt,
  clearRequestLogsForTests,
  nextRequestLogId,
  type RequestLogContext,
} from "../../src/server/request-log";
import { clearResponseStateForTests } from "../../src/responses/state";
import {
  bindConfigurationUpdateEffortScope,
  buildPassthroughConfigurationUpdateEffortScope,
  lookupConfigurationUpdateEffort,
  rememberConfigurationUpdateEffort,
  resetConfigurationUpdateEffortForTests,
} from "../../src/server/responses/configuration-update-effort";
import { codexWsExchange } from "../../src/server/responses/codex-ws-exchange";
import { CODEX_RESPONSES_HTTP_URL, prepareCodexWsRequest } from "../../src/server/responses/codex-ws-request";
import type { CodexWsSession } from "../../src/server/responses/codex-ws-session";
import { NativeInjectionChannel } from "../../src/server/responses/native-injection";
import { NativeSteeringChannel } from "../../src/server/responses/native-steering";
import { createNativeContinuationDispatch } from "../../src/server/responses/native-continuation-send";
import { createNativeSteeringLogObserver } from "../../src/server/responses/native-steering-log";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const originalFetch = globalThis.fetch;
const CANONICAL = "https://chatgpt.com/backend-api/codex";
const OFFICIAL_API = "https://api.openai.com/v1";

let isolated: IsolatedCodexHome;
let home: string;
let previousHome: string | undefined;
let releaseSpendHome: (() => void) | undefined;

beforeEach(() => {
  isolated = installIsolatedCodexHome("ocx-9578-codex-");
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-9578-home-"));
  process.env.OPENCODEX_HOME = home;
  releaseSpendHome = acquireOwnedSpendHome();
  clearRequestLogsForTests();
  clearResponseStateForTests();
  resetConfigurationUpdateEffortForTests();
});

afterEach(() => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  globalThis.fetch = originalFetch;
  clearRequestLogsForTests();
  clearResponseStateForTests();
  resetConfigurationUpdateEffortForTests();
  isolated.restore();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

interface WireCapture {
  url: string;
  body: Record<string, unknown>;
}

interface UsageRow {
  requestedEffort?: string;
  effectiveEffort?: string;
  reasoningWireField?: string;
  reasoningWireValue?: string | number | boolean;
  status: number;
  attempts?: Array<{
    requestedEffort?: string;
    effectiveEffort?: string;
    reasoningWireField?: string;
    reasoningWireValue?: string | number | boolean;
    status?: number;
  }>;
}

function user(text: string): Record<string, unknown> {
  return { type: "message", role: "user", content: [{ type: "input_text", text }] };
}

function assistant(text: string): Record<string, unknown> {
  return { type: "message", role: "assistant", content: [{ type: "output_text", text }] };
}

function configUpdate(effort: string): Record<string, unknown> {
  return { type: "configuration_update", reasoning: { effort } };
}

function formatOnlyUpdate(): Record<string, unknown> {
  return { type: "configuration_update", text: { format: { type: "text" } } };
}

function responsesSse(id: string, eventType: "response.completed" | "response.incomplete" = "response.completed"): string {
  const status = eventType === "response.incomplete" ? "incomplete" : "completed";
  return [
    `data: ${JSON.stringify({ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } })}`,
    `data: ${JSON.stringify({
      type: eventType,
      response: {
        id,
        object: "response",
        status,
        output: [{ id: `msg_${id}`, type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
        usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
      },
    })}`,
    "data: [DONE]",
  ].join("\n\n") + "\n\n";
}

function chatSse(): string {
  return [
    { id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] },
    { id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 } },
  ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
}

function makeConfig(provider: Partial<OcxProviderConfig>, providerName = "p"): OcxConfig {
  return {
    defaultProvider: providerName,
    openaiProviderTierVersion: 2,
    providers: {
      [providerName]: {
        adapter: "openai-responses",
        models: ["gpt-6.3-astra"],
        ...provider,
      },
    },
  } as unknown as OcxConfig;
}

const canonicalConfig = (): OcxConfig =>
  makeConfig({ authMode: "forward", codexAccountMode: "direct", baseUrl: CANONICAL });

const officialApiConfig = (): OcxConfig =>
  makeConfig({ authMode: "key", apiKey: "sk-test-9578", baseUrl: OFFICIAL_API });

function readUsageRows(): UsageRow[] {
  const text = readFileSync(join(home, "usage.jsonl"), "utf8").trim();
  if (!text) return [];
  return text.split("\n").map(line => JSON.parse(line) as UsageRow);
}

async function runTurn(
  cfg: OcxConfig,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; logCtx: RequestLogContext; row: UsageRow }> {
  const token = fakeChatGptJwt({ chatgpt_account_id: "acct-9578", exp: Math.floor(Date.now() / 1000) + 86_400 });
  const start = Date.now();
  const reqId = nextRequestLogId(start);
  const logCtx: RequestLogContext = { model: "", provider: "", inboundProtocol: "responses" };
  const response = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + token,
      "chatgpt-account-id": "acct-9578",
      "session-id": "sess-9578",
      "thread-id": "thread-9578",
      ...headers,
    },
    body: JSON.stringify(body),
  }), cfg, logCtx);
  await response.text();
  addFinalRequestLog(reqId, start, logCtx, response.status);
  const rows = readUsageRows();
  return { status: response.status, logCtx, row: rows.at(-1)! };
}

async function waitForUsageRowCount(expected: number, timeoutMs = 5_000): Promise<UsageRow[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const rows = readUsageRows();
      if (rows.length >= expected) return rows;
    } catch {
      /* usage.jsonl not created yet */
    }
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  return readUsageRows();
}

describe("issue #9578: mid-thread configuration_update reasoning effort logging", () => {
  test("low -> high mid-thread update and subsequent turns retaining history log base and updated effort without mutating outbound wire", async () => {
    const wire: WireCapture[] = [];
    let seq = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      wire.push({ url: String(input instanceof Request ? input.url : input), body: JSON.parse(String(init?.body)) });
      return new Response(responsesSse(`resp_lh_${++seq}`), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;

    const cfg = canonicalConfig();

    // Turn 1: initial low effort, no configuration_update.
    const t1 = await runTurn(cfg, {
      model: "p/gpt-6.3-astra",
      reasoning: { effort: "low" },
      input: [user("Reply only OK.")],
      stream: true,
      store: false,
    });
    expect(t1.status).toBe(200);
    expect(t1.row.requestedEffort).toBe("low");
    expect(t1.row.effectiveEffort).toBeUndefined();
    expect(t1.row.attempts?.[0]?.requestedEffort).toBe("low");
    expect(t1.row.attempts?.[0]?.effectiveEffort).toBeUndefined();

    // Turn 2: switch low -> high via configuration_update.
    const t2 = await runTurn(cfg, {
      model: "p/gpt-6.3-astra",
      reasoning: { effort: "low" },
      input: [user("Reply only OK."), assistant("OK"), configUpdate("high"), user("Now think hard.")],
      stream: true,
      store: false,
    });
    expect(t2.status).toBe(200);
    expect(t2.row.requestedEffort).toBe("low");
    expect(t2.row.effectiveEffort).toBe("high");
    expect(t2.row.reasoningWireField).toBe("configuration_update");
    expect(t2.row.reasoningWireValue).toBe("high");
    expect(t2.row.attempts?.[0]?.requestedEffort).toBe("low");
    expect(t2.row.attempts?.[0]?.effectiveEffort).toBe("high");
    expect(t2.row.attempts?.[0]?.reasoningWireField).toBe("configuration_update");
    expect(t2.row.attempts?.[0]?.reasoningWireValue).toBe("high");
    // Outbound body stays completely untouched.
    expect(wire[1]!.body.reasoning).toEqual({ effort: "low" });
    expect((wire[1]!.body.input as Array<Record<string, unknown>>)[2]).toEqual(configUpdate("high"));

    // Turn 3: subsequent high turn retains earlier configuration_update without appending another one.
    const t3 = await runTurn(cfg, {
      model: "p/gpt-6.3-astra",
      reasoning: { effort: "low" },
      input: [
        user("Reply only OK."),
        assistant("OK"),
        configUpdate("high"),
        user("Now think hard."),
        assistant("Done."),
        user("Keep going at high."),
      ],
      stream: true,
      store: false,
    });
    expect(t3.status).toBe(200);
    expect(t3.row.requestedEffort).toBe("low");
    expect(t3.row.effectiveEffort).toBe("high");
    expect(t3.row.attempts?.[0]?.requestedEffort).toBe("low");
    expect(t3.row.attempts?.[0]?.effectiveEffort).toBe("high");
  });

  test("high -> low reverse update, multiple updates, format-only trailing update, and invalid values", async () => {
    const wire: WireCapture[] = [];
    let seq = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      wire.push({ url: String(input instanceof Request ? input.url : input), body: JSON.parse(String(init?.body)) });
      return new Response(responsesSse(`resp_hl_${++seq}`), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;

    const cfg = canonicalConfig();

    // Reverse: high default -> low update.
    const reverse = await runTurn(cfg, {
      model: "p/gpt-6.3-astra",
      reasoning: { effort: "high" },
      input: [user("start"), assistant("ok"), configUpdate("low"), user("quick reply")],
      stream: true,
      store: false,
    });
    expect(reverse.status).toBe(200);
    expect(reverse.row.requestedEffort).toBe("high");
    expect(reverse.row.effectiveEffort).toBe("low");
    expect(reverse.row.attempts?.[0]?.requestedEffort).toBe("high");
    expect(reverse.row.attempts?.[0]?.effectiveEffort).toBe("low");
    expect(wire[0]!.body.reasoning).toEqual({ effort: "high" });

    // Multiple updates + trailing format-only update: last effort-bearing update wins.
    const multi = await runTurn(cfg, {
      model: "p/gpt-6.3-astra",
      reasoning: { effort: "low" },
      input: [
        user("1"),
        configUpdate("high"),
        user("2"),
        configUpdate("medium"),
        formatOnlyUpdate(),
        user("3"),
      ],
      stream: true,
      store: false,
    });
    expect(multi.status).toBe(200);
    expect(multi.row.requestedEffort).toBe("low");
    expect(multi.row.effectiveEffort).toBe("medium");
    expect(multi.row.attempts?.[0]?.requestedEffort).toBe("low");
    expect(multi.row.attempts?.[0]?.effectiveEffort).toBe("medium");

    // Untrusted/invalid effort values in configuration_update are ignored.
    const invalid = await runTurn(cfg, {
      model: "p/gpt-6.3-astra",
      reasoning: { effort: "low" },
      input: [
        user("1"),
        configUpdate("high"),
        { type: "configuration_update", reasoning: { effort: "not-a-valid-effort-tier" } },
        user("2"),
      ],
      stream: true,
      store: false,
    });
    expect(invalid.status).toBe(200);
    expect(invalid.row.requestedEffort).toBe("low");
    expect(invalid.row.effectiveEffort).toBe("high");
  });

  test("third-party Responses gateways that strip configuration_update and translated Chat routes do not log it", async () => {
    const wire: WireCapture[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      wire.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response(url.includes("/chat/completions") ? chatSse() : responsesSse("resp_3p"), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;

    const thirdParty = makeConfig({
      authMode: "key",
      apiKey: "gw-key",
      baseUrl: "https://gateway.example/v1",
      models: ["gw-model"],
    });
    const gw = await runTurn(thirdParty, {
      model: "p/gw-model",
      reasoning: { effort: "low" },
      input: [user("one"), configUpdate("high"), user("two")],
      stream: true,
      store: false,
    });
    expect(gw.status).toBe(200);
    expect(gw.row.requestedEffort).toBe("low");
    expect(gw.row.effectiveEffort).toBeUndefined();
    expect(gw.row.attempts?.[0]?.effectiveEffort).toBeUndefined();

    const chat = makeConfig({
      adapter: "openai-chat",
      authMode: "key",
      apiKey: "chat-key",
      baseUrl: "https://chat.example/v1",
      models: ["m"],
    });
    const chatRes = await runTurn(chat, {
      model: "p/m",
      reasoning: { effort: "low" },
      input: [user("one"), configUpdate("high"), user("two")],
      stream: true,
      store: false,
    });
    expect(chatRes.status).toBe(200);
    expect(chatRes.row.requestedEffort).toBe("low");
    expect(chatRes.row.effectiveEffort).not.toBe("high");
  });

  test("inbound WebSocket /v1/responses records low -> high and high -> low configuration_update in usage.jsonl", async () => {
    let seq = 0;
    globalThis.fetch = (async () => new Response(responsesSse(`resp_ws_${++seq}`), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    })) as typeof fetch;

    const wsCfg = {
      ...makeConfig({
        authMode: "forward",
        codexAccountMode: "direct",
        baseUrl: CANONICAL,
        upstreamWebsocket: false,
      }, "openai"),
      hostname: "127.0.0.1",
      websockets: true,
    } as unknown as OcxConfig;
    const serveOptions = createServeOptions({
      config: wsCfg,
      deps: {},
      ingressForServer: () => "public",
      packageTreeIntegrity: { status: () => ({ ok: true }) },
      managementApiDeps: {},
      inboundBodyLimitBytes: 1024 * 1024,
      runAdmittedHttpTurn: createAdmittedHttpTurn(() => 1024 * 1024, () => Response.json({ error: "busy" }, { status: 503 })),
    } as unknown as ServeOptionsContext);
    const server = Bun.serve<WsData>({ ...serveOptions, hostname: "127.0.0.1", port: 0 });
    try {
      const token = fakeChatGptJwt({ chatgpt_account_id: "acct-ws-9578", exp: Math.floor(Date.now() / 1000) + 86_400 });
      const ws = new WebSocket(new URL("/v1/responses", server.url).href.replace("http:", "ws:"), {
        headers: {
          authorization: `Bearer ${token}`,
          "chatgpt-account-id": "acct-ws-9578",
          "session-id": "sess-ws-9578",
          "thread-id": "thread-ws-9578",
        },
      } as unknown as string[]);

      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", () => reject(new Error("ws open failed")), { once: true });
      });

      const sendTurn = (frame: Record<string, unknown>) =>
        new Promise<void>((resolve, reject) => {
          const onMessage = (event: MessageEvent) => {
            const parsed = JSON.parse(String(event.data)) as { type?: string };
            if (parsed.type === "response.completed") {
              ws.removeEventListener("message", onMessage);
              resolve();
            } else if (parsed.type === "error" || parsed.type === "response.failed") {
              ws.removeEventListener("message", onMessage);
              reject(new Error(`unexpected ws error frame: ${String(event.data)}`));
            }
          };
          ws.addEventListener("message", onMessage);
          ws.send(JSON.stringify(frame));
        });

      await sendTurn({
        type: "response.create",
        model: "gpt-6.3-astra",
        reasoning: { effort: "low" },
        input: [user("hi"), assistant("OK"), configUpdate("high"), user("think hard")],
        store: false,
      });
      await sendTurn({
        type: "response.create",
        model: "gpt-6.3-astra",
        reasoning: { effort: "high" },
        input: [user("hi"), assistant("OK"), configUpdate("low"), user("quick reply")],
        store: false,
      });
      ws.close();

      const rows = await waitForUsageRowCount(2);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        requestedEffort: "low",
        effectiveEffort: "high",
        reasoningWireField: "configuration_update",
        reasoningWireValue: "high",
      });
      expect(rows[0]?.attempts?.[0]).toMatchObject({
        requestedEffort: "low",
        effectiveEffort: "high",
      });
      expect(rows[1]).toMatchObject({
        requestedEffort: "high",
        effectiveEffort: "low",
        reasoningWireField: "configuration_update",
        reasoningWireValue: "low",
      });
      expect(rows[1]?.attempts?.[0]).toMatchObject({
        requestedEffort: "high",
        effectiveEffort: "low",
      });
    } finally {
      server.stop(true);
    }
  }, 15_000);
});

describe("CLIProxyAPI f545229 parity: previous_response_id continuation effort inheritance and branching", () => {
  test("tracks explicit updates by response id across continuations, branches, format-only updates, retries, failures, incomplete terminals, and scope boundaries", async () => {
    let nextMode: "ok" | "incomplete" | "json" | "retry-500-once" | "fail-400" = "ok";
    let seq = 0;
    const wire: WireCapture[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      wire.push({ url: String(input instanceof Request ? input.url : input), body: JSON.parse(String(init?.body)) });
      if (nextMode === "retry-500-once") {
        nextMode = "ok";
        return new Response(JSON.stringify({ error: { type: "server_error", message: "transient" } }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      if (nextMode === "fail-400") {
        nextMode = "ok";
        return new Response(JSON.stringify({ error: { type: "invalid_request_error", message: "bad request" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      const id = `r${seq++}`;
      if (nextMode === "json") {
        nextMode = "ok";
        return new Response(JSON.stringify({
          id,
          object: "response",
          status: "completed",
          output: [{ id: `msg_${id}`, type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
          usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      const eventType = nextMode === "incomplete" ? "response.incomplete" : "response.completed";
      nextMode = "ok";
      return new Response(responsesSse(id, eventType), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;

    const cfg = officialApiConfig();
    const turns: Array<{
      parent?: string;
      baseline: string;
      update?: Record<string, unknown>;
      wantRequested: string;
      wantEffective: string | undefined;
    }> = [
      { baseline: "xhigh", wantRequested: "xhigh", wantEffective: undefined },                           // r0
      { parent: "r0", baseline: "xhigh", update: configUpdate("high"), wantRequested: "xhigh", wantEffective: "high" }, // r1
      { parent: "r1", baseline: "xhigh", wantRequested: "xhigh", wantEffective: "high" },                // r2
      { parent: "r2", baseline: "xhigh", update: configUpdate("low"), wantRequested: "xhigh", wantEffective: "low" },   // r3
      { parent: "r3", baseline: "xhigh", wantRequested: "xhigh", wantEffective: "low" },                 // r4
      { parent: "r4", baseline: "xhigh", update: configUpdate("high"), wantRequested: "xhigh", wantEffective: "high" }, // r5
      { parent: "r4", baseline: "xhigh", update: formatOnlyUpdate(), wantRequested: "xhigh", wantEffective: "low" },    // r6
      { parent: "r6", baseline: "xhigh", wantRequested: "xhigh", wantEffective: "low" },                 // r7
      { parent: "r0", baseline: "medium", wantRequested: "medium", wantEffective: undefined },           // r8
      { parent: "r5", baseline: "xhigh", wantRequested: "xhigh", wantEffective: "high" },                // r9
      { baseline: "xhigh", wantRequested: "xhigh", wantEffective: undefined },                           // r10
      { parent: "missing", baseline: "medium", wantRequested: "medium", wantEffective: undefined },      // r11
    ];
    for (let i = 0; i < 17; i++) {
      turns.push({ parent: "r5", baseline: "xhigh", wantRequested: "xhigh", wantEffective: "high" });
    }
    turns.push({ parent: "r3", baseline: "xhigh", wantRequested: "xhigh", wantEffective: "low" });

    for (const [index, turn] of turns.entries()) {
      clearResponseStateForTests();
      const input = turn.update ? [turn.update, user(`turn ${index}`)] : [user(`turn ${index}`)];
      const { status, row } = await runTurn(cfg, {
        model: "p/gpt-6.3-astra",
        ...(turn.parent ? { previous_response_id: turn.parent } : {}),
        reasoning: { effort: turn.baseline },
        input,
        stream: true,
        store: true,
      });
      expect(status).toBe(200);
      expect(row.requestedEffort).toBe(turn.wantRequested);
      expect(row.effectiveEffort).toBe(turn.wantEffective);
      expect(row.attempts?.[0]?.requestedEffort).toBe(turn.wantRequested);
      expect(row.attempts?.[0]?.effectiveEffort).toBe(turn.wantEffective);
      const sent = wire.at(-1)!.body;
      expect(sent.reasoning).toEqual({ effort: turn.baseline });
      expect(sent.previous_response_id).toBe(turn.parent);
    }

    // Transient 500 retry -> 200 recomputes/preserves inherited effectiveEffort.
    clearResponseStateForTests();
    nextMode = "retry-500-once";
    const retried = await runTurn(cfg, {
      model: "p/gpt-6.3-astra",
      previous_response_id: "r5",
      reasoning: { effort: "xhigh" },
      input: [user("transient retry")],
      stream: true,
      store: true,
    });
    expect(retried.status).toBe(200);
    expect(retried.row.requestedEffort).toBe("xhigh");
    expect(retried.row.effectiveEffort).toBe("high");
    expect(retried.row.attempts?.[0]?.effectiveEffort).toBe("high");

    // Non-retryable 400 failure continuing from r5 STILL records inherited effectiveEffort: "high".
    clearResponseStateForTests();
    nextMode = "fail-400";
    const failed = await runTurn(cfg, {
      model: "p/gpt-6.3-astra",
      previous_response_id: "r5",
      reasoning: { effort: "xhigh" },
      input: [user("terminal refusal")],
      stream: true,
      store: true,
    });
    expect(failed.status).toBe(400);
    expect(failed.row.requestedEffort).toBe("xhigh");
    expect(failed.row.effectiveEffort).toBe("high");
    expect(failed.row.attempts?.[0]?.effectiveEffort).toBe("high");

    // response.incomplete terminal remembers explicit configuration_update for subsequent continuations.
    clearResponseStateForTests();
    nextMode = "incomplete";
    const incompleteId = `r${seq}`;
    const incomplete = await runTurn(cfg, {
      model: "p/gpt-6.3-astra",
      reasoning: { effort: "low" },
      input: [configUpdate("medium"), user("truncated turn")],
      stream: true,
      store: true,
    });
    expect(incomplete.status).toBe(200);
    expect(incomplete.row.effectiveEffort).toBe("medium");

    clearResponseStateForTests();
    const afterIncomplete = await runTurn(cfg, {
      model: "p/gpt-6.3-astra",
      previous_response_id: incompleteId,
      reasoning: { effort: "low" },
      input: [user("continue after incomplete")],
      stream: true,
      store: true,
    });
    expect(afterIncomplete.status).toBe(200);
    expect(afterIncomplete.row.requestedEffort).toBe("low");
    expect(afterIncomplete.row.effectiveEffort).toBe("medium");

    // Buffered JSON response (stream: false) also remembers explicit configuration_update.
    clearResponseStateForTests();
    nextMode = "json";
    const jsonId = `r${seq}`;
    const buffered = await runTurn(cfg, {
      model: "p/gpt-6.3-astra",
      reasoning: { effort: "high" },
      input: [configUpdate("low"), user("json turn")],
      stream: false,
      store: true,
    });
    expect(buffered.status).toBe(200);
    expect(buffered.row.requestedEffort).toBe("high");
    expect(buffered.row.effectiveEffort).toBe("low");

    clearResponseStateForTests();
    const afterJson = await runTurn(cfg, {
      model: "p/gpt-6.3-astra",
      previous_response_id: jsonId,
      reasoning: { effort: "high" },
      input: [user("continue after json")],
      stream: true,
      store: true,
    });
    expect(afterJson.status).toBe(200);
    expect(afterJson.row.requestedEffort).toBe("high");
    expect(afterJson.row.effectiveEffort).toBe("low");

    // Different thread scope cannot inherit r5's update.
    clearResponseStateForTests();
    const foreign = await runTurn(cfg, {
      model: "p/gpt-6.3-astra",
      previous_response_id: "r5",
      reasoning: { effort: "xhigh" },
      input: [user("foreign thread")],
      stream: true,
      store: true,
    }, { "thread-id": "thread-foreign", "session-id": "sess-foreign" });
    expect(foreign.status).toBe(200);
    expect(foreign.row.requestedEffort).toBe("xhigh");
    expect(foreign.row.effectiveEffort).toBeUndefined();
  }, 20_000);

  test("native steering continuation and observer update and remember configuration_update effort without clobbering on base-only frames", () => {
    const scope = { providerName: "openai", clientThreadId: "thread-steer-9578" };
    const attempt = beginRequestAttempt(1, "openai", "gpt-6.3-astra", "openai-responses");
    attempt.requestedEffort = "low";
    const logCtx: RequestLogContext = {
      model: "gpt-6.3-astra",
      provider: "openai",
      requestedEffort: "low",
      activeAttempt: attempt,
    };
    bindConfigurationUpdateEffortScope(logCtx, scope);

    const dispatch = createNativeContinuationDispatch({
      continuationSendReporter: () => Object.assign(() => {}, { beforeSend: () => true }),
      workflowRootId: undefined,
    }, logCtx);

    // 1. Continuation carrying configuration_update updates logCtx & activeAttempt.
    dispatch({
      body: {
        previous_response_id: "resp_s0",
        reasoning: { effort: "low" },
        input: [configUpdate("high"), user("steer high")],
      },
      text: "{}",
      explicitReasoningOverride: false,
    });
    expect(logCtx.requestedEffort).toBe("low");
    expect(logCtx.effectiveEffort).toBe("high");
    expect(logCtx.reasoningWireField).toBe("configuration_update");
    expect(attempt.effectiveEffort).toBe("high");

    // 2. Observer remembers completed/steered-successor response IDs for later turns.
    const observe = createNativeSteeringLogObserver(logCtx);
    observe(JSON.stringify({
      type: "response.incomplete",
      response: {
        id: "resp_s1",
        incomplete_details: { reason: "steered" },
        usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
      },
    }));
    observe(JSON.stringify({
      type: "response.completed",
      response: {
        id: "resp_s2",
        usage: { input_tokens: 8, output_tokens: 3, total_tokens: 11 },
      },
    }));
    expect(lookupConfigurationUpdateEffort(scope, "resp_s1")).toBe("high");
    expect(lookupConfigurationUpdateEffort(scope, "resp_s2")).toBe("high");

    // 3. Subsequent continuation with NO configuration_update and NO explicit reasoning override
    //    (still carrying base reasoning.effort: "low" from continuationBase) keeps "high".
    dispatch({
      body: {
        previous_response_id: "resp_s2",
        reasoning: { effort: "low" },
        input: [user("follow up without override")],
      },
      text: "{}",
      explicitReasoningOverride: false,
    });
    expect(logCtx.effectiveEffort).toBe("high");
    expect(attempt.effectiveEffort).toBe("high");

    // 4. Explicit reasoning override on steering continuation updates effectiveEffort with wireField "reasoning.effort".
    dispatch({
      body: {
        previous_response_id: "resp_s2",
        reasoning: { effort: "medium" },
        input: [user("explicit reasoning override")],
      },
      text: "{}",
      explicitReasoningOverride: true,
    });
    expect(logCtx.effectiveEffort).toBe("medium");
    expect(logCtx.reasoningWireField).toBe("reasoning.effort");
    expect(attempt.effectiveEffort).toBe("medium");

    // 5. response.done with status: "failed" never populates the continuation effort cache.
    logCtx.effectiveEffort = "high";
    logCtx.reasoningWireField = "configuration_update";
    observe(JSON.stringify({
      type: "response.done",
      response: { id: "resp_done_failed", status: "failed" },
    }));
    expect(lookupConfigurationUpdateEffort(scope, "resp_done_failed")).toBeUndefined();
  });

  test("cross-caller isolation under default non-strict config, null replayOwnerKey, and anonymous thread-less callers fail closed", async () => {
    let seq = 0;
    globalThis.fetch = (async () => new Response(responsesSse(`iso_${++seq}`), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    })) as typeof fetch;

    // Default non-strict config (plaintextV2AgentMessages unset) with two distinct API-key principals.
    const cfg = {
      ...officialApiConfig(),
      apiKeys: [
        { id: "caller-a", name: "Caller A", key: "ocx-test-caller-a-key" },
        { id: "caller-b", name: "Caller B", key: "ocx-test-caller-b-key" },
      ],
    } as unknown as OcxConfig;

    const runAsCaller = async (
      callerKey: string | undefined,
      admission: { kind: "configured"; keyId: string; source: "x-opencodex-api-key" } | { kind: "loopback"; source: "loopback" },
      body: Record<string, unknown>,
      extraHeaders: Record<string, string> = {},
    ) => {
      const start = Date.now();
      const reqId = nextRequestLogId(start);
      const logCtx: RequestLogContext = { model: "", provider: "", inboundProtocol: "responses" };
      const headers: Record<string, string> = { "content-type": "application/json", ...extraHeaders };
      if (callerKey) headers["x-opencodex-api-key"] = callerKey;
      const res = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }), cfg, logCtx, { admission });
      await res.text();
      addFinalRequestLog(reqId, start, logCtx, res.status);
      return readUsageRows().at(-1)!;
    };

    // Caller A updates effort without any thread/session headers.
    const a1 = await runAsCaller("ocx-test-caller-a-key", { kind: "configured", keyId: "caller-a", source: "x-opencodex-api-key" }, {
      model: "p/gpt-6.3-astra",
      reasoning: { effort: "low" },
      input: [configUpdate("high"), user("a1")],
      stream: true,
      store: true,
    });
    expect(a1.effectiveEffort).toBe("high");

    // Caller A's own continuation inherits "high".
    clearResponseStateForTests();
    const a2 = await runAsCaller("ocx-test-caller-a-key", { kind: "configured", keyId: "caller-a", source: "x-opencodex-api-key" }, {
      model: "p/gpt-6.3-astra",
      previous_response_id: "iso_1",
      reasoning: { effort: "low" },
      input: [user("a2")],
      stream: true,
      store: true,
    });
    expect(a2.effectiveEffort).toBe("high");

    // Caller B omitting thread headers CANNOT inherit Caller A's iso_1.
    clearResponseStateForTests();
    const b1 = await runAsCaller("ocx-test-caller-b-key", { kind: "configured", keyId: "caller-b", source: "x-opencodex-api-key" }, {
      model: "p/gpt-6.3-astra",
      previous_response_id: "iso_1",
      reasoning: { effort: "low" },
      input: [user("b1")],
      stream: true,
      store: true,
    });
    expect(b1.effectiveEffort).toBeUndefined();

    // Even if Caller A and Caller B send the SAME client-supplied thread-id, Caller B stays isolated.
    clearResponseStateForTests();
    const aShared = await runAsCaller("ocx-test-caller-a-key", { kind: "configured", keyId: "caller-a", source: "x-opencodex-api-key" }, {
      model: "p/gpt-6.3-astra",
      reasoning: { effort: "low" },
      input: [configUpdate("xhigh"), user("a-shared")],
      stream: true,
      store: true,
    }, { "thread-id": "shared-thread" });
    expect(aShared.effectiveEffort).toBe("xhigh");

    clearResponseStateForTests();
    const bShared = await runAsCaller("ocx-test-caller-b-key", { kind: "configured", keyId: "caller-b", source: "x-opencodex-api-key" }, {
      model: "p/gpt-6.3-astra",
      previous_response_id: "iso_4",
      reasoning: { effort: "low" },
      input: [user("b-shared")],
      stream: true,
      store: true,
    }, { "thread-id": "shared-thread" });
    expect(bShared.effectiveEffort).toBeUndefined();

    // Anonymous thread-less loopback callers fail closed (never share an empty bucket).
    clearResponseStateForTests();
    const anon1 = await runAsCaller(undefined, { kind: "loopback", source: "loopback" }, {
      model: "p/gpt-6.3-astra",
      reasoning: { effort: "low" },
      input: [configUpdate("high"), user("anon1")],
      stream: true,
      store: true,
    });
    expect(anon1.effectiveEffort).toBe("high");

    clearResponseStateForTests();
    const anon2 = await runAsCaller(undefined, { kind: "loopback", source: "loopback" }, {
      model: "p/gpt-6.3-astra",
      previous_response_id: "iso_6",
      reasoning: { effort: "low" },
      input: [user("anon2")],
      stream: true,
      store: true,
    });
    expect(anon2.effectiveEffort).toBeUndefined();

    // Direct unit check: replayOwnerKey === null without a live connectionScope fails closed.
    const nullScope = buildPassthroughConfigurationUpdateEffortScope({
      openAiOperated: true,
      providerName: "p",
      stateOptions: { replayOwnerKey: null, clientThreadId: "thread-x" },
      ownThreadId: "thread-x",
    });
    expect(nullScope).toBeUndefined();
    rememberConfigurationUpdateEffort({ providerName: "p", replayOwnerKey: null, clientThreadId: "thread-x" }, "resp_null", "high");
    expect(lookupConfigurationUpdateEffort({ providerName: "p", replayOwnerKey: null, clientThreadId: "thread-x" }, "resp_null")).toBeUndefined();
  });

  test("trailing response.completed after response.failed never populates effort cache, and combo child propagates effort", async () => {
    let mode: "failed-then-completed" | "normal" = "failed-then-completed";
    globalThis.fetch = (async () => {
      if (mode === "failed-then-completed") {
        mode = "normal";
        const poisonedSse = [
          `data: ${JSON.stringify({ type: "response.created", response: { id: "resp_poison", status: "in_progress", output: [] } })}`,
          `data: ${JSON.stringify({ type: "response.failed", response: { id: "resp_poison", status: "failed", error: { code: "server_error", message: "failed" }, output: [] } })}`,
          `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_poison", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 } } })}`,
          "data: [DONE]",
        ].join("\n\n") + "\n\n";
        return new Response(poisonedSse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response(responsesSse("resp_after_poison"), { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const cfg = officialApiConfig();
    await runTurn(cfg, {
      model: "p/gpt-6.3-astra",
      reasoning: { effort: "low" },
      input: [configUpdate("high"), user("fail then bogus complete")],
      stream: true,
      store: true,
    });
    clearResponseStateForTests();
    const afterPoison = await runTurn(cfg, {
      model: "p/gpt-6.3-astra",
      previous_response_id: "resp_poison",
      reasoning: { effort: "low" },
      input: [user("should not inherit from failed response")],
      stream: true,
      store: true,
    });
    expect(afterPoison.row.effectiveEffort).toBeUndefined();

    // Combo child targeting an OpenAI-operated Responses provider propagates requestedEffort and effectiveEffort.
    const comboCfg = {
      defaultProvider: "p",
      openaiProviderTierVersion: 2,
      providers: {
        p: {
          adapter: "openai-responses",
          authMode: "key",
          apiKey: "sk-test-combo",
          baseUrl: OFFICIAL_API,
          models: ["gpt-6.3-astra"],
        },
      },
      combos: {
        "astra-combo": {
          strategy: "fallback",
          targets: [{ provider: "p", model: "gpt-6.3-astra" }],
        },
      },
    } as unknown as OcxConfig;

    const comboRes = await runTurn(comboCfg, {
      model: "combo/astra-combo",
      reasoning: { effort: "low" },
      input: [user("hello"), configUpdate("high"), user("think hard")],
      stream: true,
      store: false,
    });
    expect(comboRes.status).toBe(200);
    expect(comboRes.row.requestedEffort).toBe("low");
    expect(comboRes.row.effectiveEffort).toBe("high");
    expect(comboRes.row.reasoningWireField).toBe("configuration_update");
    expect(comboRes.row.attempts?.[0]).toMatchObject({
      requestedEffort: "low",
      effectiveEffort: "high",
      reasoningWireField: "configuration_update",
    });
  });

  test("codexWsExchange + NativeSteeringChannel and NativeInjectionChannel preserve configuration_update when continuations repeat baseline reasoning", async () => {
    class MockWs extends EventTarget {
      readyState = WebSocket.OPEN;
      readonly sentFrames: Array<Record<string, unknown>> = [];
      send(data: string): void {
        this.sentFrames.push(JSON.parse(data) as Record<string, unknown>);
      }
      emit(frame: Record<string, unknown>): void {
        this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
      }
      close(): void { this.readyState = WebSocket.CLOSED; }
    }

    const makeSession = (socket: MockWs): CodexWsSession => ({
      socket: socket as unknown as WebSocket,
      opened: true,
      closed: false,
      busy: true,
      reused: false,
      hasCompleted: () => false,
      upgradeHeaders: () => new Headers(),
      advertisedMessageLimit: () => undefined,
      bindOwner: () => () => {},
      release: () => {},
      dispose: () => { socket.close(); },
    } as unknown as CodexWsSession);

    const runChannelScenario = async (mode: "steering" | "injection") => {
      const socket = new MockWs();
      const baseFrame: Record<string, unknown> = {
        type: "response.create",
        model: "gpt-6.3-astra",
        reasoning: { effort: "low" },
        ...(mode === "injection" ? { multi_agent: { enabled: true } } : {}),
        input: [configUpdate("high"), user("start")],
      };
      const channel = mode === "injection"
        ? new NativeInjectionChannel(baseFrame, 60_000)
        : new NativeSteeringChannel(baseFrame, 60_000);
      const scope = { providerName: "openai", clientThreadId: `thread-${mode}-9578` };
      const attempt = beginRequestAttempt(1, "openai", "gpt-6.3-astra", "openai-responses");
      attempt.requestedEffort = "low";
      attempt.effectiveEffort = "high";
      attempt.reasoningWireField = "configuration_update";
      attempt.reasoningWireValue = "high";
      const logCtx: RequestLogContext = {
        model: "gpt-6.3-astra",
        provider: "openai",
        requestedEffort: "low",
        effectiveEffort: "high",
        reasoningWireField: "configuration_update",
        reasoningWireValue: "high",
        activeAttempt: attempt,
      };
      bindConfigurationUpdateEffortScope(logCtx, scope);

      const initBody = JSON.stringify({ ...baseFrame, stream: true });
      const prepared = prepareCodexWsRequest(CODEX_RESPONSES_HTTP_URL, { method: "POST", body: initBody })!;
      const observeLog = createNativeSteeringLogObserver(logCtx);
      const onContinuationDispatch = createNativeContinuationDispatch({
        continuationSendReporter: () => Object.assign(() => {}, { beforeSend: () => true }),
        workflowRootId: undefined,
      }, logCtx);

      const responsePromise = codexWsExchange({
        session: makeSession(socket),
        url: CODEX_RESPONSES_HTTP_URL,
        init: { method: "POST", body: initBody },
        prepared,
        sseFallback: () => Promise.reject(new Error("must not fallback")),
        nativeControl: channel,
        onContinuationDispatch,
      });

      const callId = `call_${mode}_1`;
      const callItem = { type: "function_call", call_id: callId, name: "shell", arguments: "{}" };
      const emitObserved = (frame: Record<string, unknown>) => {
        socket.emit(frame);
        observeLog(JSON.stringify(frame));
      };
      emitObserved({ type: "response.created", response: { id: `resp_${mode}_1`, status: "in_progress", output: [] } });
      const response = await responsePromise;
      const drain = response.text();
      emitObserved({ type: "response.output_item.done", output_index: 0, item: callItem });
      if (mode === "steering") {
        channel.steer({ type: "response.steer", previous_response_id: `resp_${mode}_1`, input: "keep going" });
        emitObserved({ type: "response.steer.accepted", steer: { id: "st_1", previous_response_id: `resp_${mode}_1` } });
      }
      emitObserved({
        type: "response.completed",
        response: { id: `resp_${mode}_1`, status: "completed", output: [callItem], usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } },
      });
      if (mode === "steering") {
        emitObserved({
          type: "response.steer.pending",
          steer: { id: "st_1", previous_response_id: `resp_${mode}_1` },
          reason: "waiting_for_required_input",
          required_input: [{ type: "function_call_output", call_id: callId }],
        });
      }

      // Continuation repeats the opening baseline `reasoning: { effort: "low" }` (mandatory in injection, default in Codex WS).
      expect(channel.continue({
        type: "response.create",
        model: "gpt-6.3-astra",
        previous_response_id: `resp_${mode}_1`,
        reasoning: { effort: "low" },
        ...(mode === "injection" ? { multi_agent: { enabled: true } } : {}),
        input: [{ type: "function_call_output", call_id: callId, output: "ok" }],
      })).toBe(true);

      // Wait for continuation microtask dispatch to send the continuation response.create frame.
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(socket.sentFrames.filter(frame => frame.type === "response.create")).toHaveLength(2);
      // Repeated baseline reasoning must NOT clobber the active configuration_update effort!
      expect(logCtx.requestedEffort).toBe("low");
      expect(logCtx.effectiveEffort).toBe("high");
      expect(logCtx.reasoningWireField).toBe("configuration_update");
      expect(attempt.effectiveEffort).toBe("high");

      emitObserved({ type: "response.created", response: { id: `resp_${mode}_2`, previous_response_id: `resp_${mode}_1`, status: "in_progress", output: [] } });
      emitObserved({
        type: "response.completed",
        response: { id: `resp_${mode}_2`, status: "completed", output: [], usage: { input_tokens: 6, output_tokens: 1, total_tokens: 7 } },
      });
      await drain;
      expect(lookupConfigurationUpdateEffort(scope, `resp_${mode}_2`)).toBe("high");
    };

    await runChannelScenario("steering");
    await runChannelScenario("injection");
  });
});
