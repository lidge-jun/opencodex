import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { clearKeyCooldowns } from "../../src/providers/key-failover";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { clearRequestLogsForTests } from "../../src/server/request-log";
import { handleResponses } from "../../src/server/responses";
import { OPENAI_PROVIDER_TIER_VERSION, type OcxConfig } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS, removeTreeAfterBackgroundWork } from "../helpers/remove-tree";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";

/**
 * One turn, one upstream dispatch after a replay seal.
 *
 * Each vetoed row answers the first Combo target with a shape that a local delivery step turns into
 * an error of its own. Whatever that error looks like, the turn already reached the upstream and the
 * upstream vetoed replay, so neither the second target nor a second key may receive it. Each allowed
 * row is a failover that must keep working because the turn never started or nothing vetoed it.
 */
const FIRST = "turn-gate-first.example.test";
const SECOND = "turn-gate-second.example.test";
const originalFetch = globalThis.fetch;
const TURN = { input: [{ role: "user", content: [{ type: "input_text", text: "ping" }] }] };
const REQUIRED_TOOL = { tool_choice: "required", tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }] };
const VETO = { "x-should-retry": "false" };
const POOL = { apiKeyPool: [{ id: "primary", key: "sk-gate-first" }, { id: "backup", key: "sk-gate-backup" }] };
const TRANSIENT = { transientRetryOn5xx: { enabled: true, attempts: 2 } };

let testDir = "";
let previousHome: string | undefined;
let isolated: IsolatedCodexHome | null = null;
beforeEach(() => {
  clearKeyCooldowns(); clearComboSelectionState(); clearComboTargetCooldowns(); clearRequestLogsForTests();
  previousHome = process.env.OPENCODEX_HOME;
  isolated = installIsolatedCodexHome("ocx-turn-gate-");
  testDir = mkdtempSync(join(tmpdir(), "ocx-turn-gate-"));
  process.env.OPENCODEX_HOME = testDir;
});
afterEach(async () => {
  clearKeyCooldowns(); clearComboSelectionState(); clearComboTargetCooldowns();
  globalThis.fetch = originalFetch;
  try { if (testDir) await removeTreeAfterBackgroundWork(testDir); }
  finally {
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previousHome;
    try { isolated?.restore(); } finally { isolated = null; }
  }
}, BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS);

function comboConfig(first: Record<string, unknown> = {}): OcxConfig {
  const provider = (host: string, apiKey: string, extra: Record<string, unknown> = {}) => ({
    adapter: "openai-responses", baseUrl: "https://" + host + "/v1", proxy: "direct", authMode: "key", apiKey, models: ["model"],
    transientRetryOn5xx: { enabled: false }, ...extra,
  });
  return {
    port: 0, openaiProviderTierVersion: OPENAI_PROVIDER_TIER_VERSION, defaultProvider: "first",
    providers: { first: provider(FIRST, "sk-gate-first", first), second: provider(SECOND, "sk-gate-second") },
    combos: { pair: { strategy: "failover", targets: [{ provider: "first", model: "model" }, { provider: "second", model: "model" }] } },
  } as unknown as OcxConfig;
}

const sse = (...events: unknown[]) => new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("") + "data: [DONE]\n\n",
  { headers: { "content-type": "text/event-stream" } });
const sseWith = (headers: Record<string, string>, ...events: unknown[]) => {
  const response = sse(...events);
  for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
  return response;
};
const created = { type: "response.created", response: { id: "resp_gate", object: "response", status: "in_progress", output: [] } };
const completed = (output: unknown[], extra: Record<string, unknown> = {}) =>
  ({ type: "response.completed", response: { id: "resp_gate", object: "response", status: "completed", output, ...extra } });
const message = (text: string) => ({ id: "msg_gate", type: "message", role: "assistant", status: "completed",
  content: [{ type: "output_text", text, annotations: [] }] });
const success = () => sse(created, completed([message("second answer")], { usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } }));

interface Row {
  name: string;
  first: (send: number, authorization: string | null) => Response | Promise<Response>;
  body?: Record<string, unknown>;
  firstProvider?: Record<string, unknown>;
  expect: { first: number; second: number };
  /** Distinct first-target keys that sent the turn. */
  keys?: number;
  streamOnly?: boolean;
}

async function runCombo(row: Row, stream: boolean) {
  const sends = { first: 0, second: 0 };
  const keys: Array<string | null> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === FIRST) {
      sends.first += 1;
      const authorization = new Headers(init?.headers).get("authorization");
      keys.push(authorization);
      return row.first(sends.first, authorization);
    }
    if (url.hostname === SECOND) { sends.second += 1; return success(); }
    return originalFetch(input, init);
  }) as typeof fetch;
  const release = acquireOwnedSpendHome();
  try {
    const config = comboConfig(row.firstProvider);
    saveConfig(config);
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "combo/pair", stream, store: false, ...TURN, ...row.body }),
    }), config, { model: "", provider: "" });
    const text = await response.text();
    return { sends, keys, status: response.status, text };
  } finally { release(); }
}

const vetoedRows: Row[] = [
  { name: "streamed clean completion whose only error carrier is a body veto misses a required tool",
    body: REQUIRED_TOOL, first: () => sse(created, completed([message("no tool")], { error: { retryable: false } })), expect: { first: 1, second: 0 } },
  { name: "clean completion with a header veto misses a required tool",
    body: REQUIRED_TOOL, first: () => sseWith(VETO, created, completed([message("no tool")])), expect: { first: 1, second: 0 } },
  { name: "SSE without a terminal keeps the header veto",
    first: () => sseWith(VETO, created), expect: { first: 1, second: 0 } },
  { name: "failed terminal with a body veto",
    first: () => sse(created, { type: "response.failed", response: { id: "resp_gate", status: "failed", output: [],
      error: { code: "server_error", message: "fixture diagnostic", retryable: false } } }), expect: { first: 1, second: 0 } },
  { name: "bare error frame with a body veto",
    first: () => sse({ type: "error", error: { code: "server_error", message: "fixture diagnostic", retryable: false } }), expect: { first: 1, second: 0 } },
  { name: "429 rate limit with a header veto",
    first: () => Response.json({ error: { code: "rate_limit_exceeded", message: "fixture diagnostic" } }, { status: 429, headers: VETO }),
    expect: { first: 1, second: 0 } },
  { name: "500 with a body veto",
    first: () => Response.json({ error: { code: "server_error", message: "fixture diagnostic", retryable: false } }, { status: 500 }),
    expect: { first: 1, second: 0 } },
  { name: "wire refusal code",
    first: () => Response.json({ error: { code: "upstream_reset_replay_refused", message: "fixture diagnostic" } }, { status: 502 }),
    expect: { first: 1, second: 0 } },
  { name: "pooled key 429 with a header veto rotates no key", firstProvider: POOL,
    first: () => Response.json({ error: { code: "rate_limit_exceeded", message: "fixture diagnostic" } }, { status: 429, headers: VETO }),
    expect: { first: 1, second: 0 }, keys: 1 },
  { name: "transient 503 with a body veto is not retried", firstProvider: TRANSIENT,
    first: () => Response.json({ error: { code: "server_error", message: "fixture diagnostic", retryable: false } }, { status: 503 }),
    expect: { first: 1, second: 0 } },
  { name: "incomplete terminal with a veto in incomplete_details",
    first: () => sse(created, { type: "response.incomplete", response: { id: "resp_gate", status: "incomplete", output: [],
      incomplete_details: { reason: "content_filter", retryable: false } } }), expect: { first: 1, second: 0 } },
  { name: "reset after the send with a spent operator grant", firstProvider: { retryOnReset: {} },
    first: () => { throw Object.assign(new Error("socket reset"), { code: "ECONNRESET" }); },
    expect: { first: 2, second: 0 } },
];

const allowedRows: Row[] = [
  { name: "429 rate limit without a veto hops", expect: { first: 1, second: 1 },
    first: () => Response.json({ error: { code: "rate_limit_exceeded", message: "slow down" } }, { status: 429 }) },
  { name: "required tool missing without a veto hops", body: REQUIRED_TOOL, expect: { first: 1, second: 1 }, streamOnly: true,
    first: () => sse(created, completed([message("no tool")])) },
  { name: "failed terminal before output without a veto hops", expect: { first: 1, second: 1 },
    first: () => sse(created, { type: "response.failed", response: { id: "resp_gate", status: "failed", output: [],
      error: { code: "rate_limit_exceeded", message: "slow down" } } }) },
  { name: "connection refused before the send hops", expect: { first: 1, second: 1 },
    first: () => { throw Object.assign(new TypeError("Unable to connect. Is the computer able to access the url?"), { code: "ConnectionRefused" }); } },
  { name: "pooled key 429 without a veto rotates to the next key once", firstProvider: POOL, expect: { first: 2, second: 0 }, keys: 2,
    first: send => send === 1 ? Response.json({ error: { code: "rate_limit_exceeded", message: "slow down" } }, { status: 429 }) : success() },
  // Flex capacity (#9428) keeps its own proof: tests/service/service-tier-capability.test.ts
  // "shared Flex capacity relays the original 429 and wait without rotating an API-key pool".
  { name: "transient 503 without a veto retries the same target", firstProvider: TRANSIENT, expect: { first: 2, second: 0 },
    first: send => send === 1 ? Response.json({ error: { code: "server_error", message: "busy" } }, { status: 503 }) : success() },
  { name: "reset before any answer spends the operator grant once", firstProvider: { retryOnReset: {} }, expect: { first: 2, second: 0 },
    first: send => { if (send === 1) throw Object.assign(new Error("socket reset"), { code: "ECONNRESET" }); return success(); } },
];

describe("a sealed turn reaches the upstream once", () => {
  for (const stream of [true, false]) {
    for (const row of vetoedRows) {
      if (row.streamOnly && !stream) continue;
      test(row.name + (stream ? " (stream)" : " (buffered)"), async () => {
        const result = await runCombo(row, stream);
        expect(result.sends).toEqual(row.expect);
        if (row.keys !== undefined) expect(new Set(result.keys).size).toBe(row.keys);
      });
    }
  }
});

describe("failovers that never started the turn keep working", () => {
  for (const stream of [true, false]) {
    for (const row of allowedRows) {
      if (row.streamOnly && !stream) continue;
      test(row.name + (stream ? " (stream)" : " (buffered)"), async () => {
        const result = await runCombo(row, stream);
        expect(result.sends).toEqual(row.expect);
        if (row.keys !== undefined) expect(new Set(result.keys).size).toBe(row.keys);
      });
    }
  }
});


describe("native Messages Combo", () => {
  const messagesError = (retryable: boolean) => new Response("event: error\ndata: " + JSON.stringify({ type: "error",
    error: { type: "rate_limit_error", message: "rate limited", ...(retryable ? {} : { retryable: false }) } }) + "\n\n",
  { headers: { "content-type": "text/event-stream" } });
  const messagesSuccess = () => new Response([
    { type: "message_start", message: { id: "msg_gate", type: "message", role: "assistant", model: "model", content: [], usage: { input_tokens: 2, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "second answer" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ].map(event => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join(""), { headers: { "content-type": "text/event-stream" } });

  for (const retryable of [false, true]) {
    test(retryable ? "a pre-output rate-limit error frame without a veto hops" : "an HTTP 200 error frame with a body veto stays on the first target", async () => {
      const sends = { first: 0, second: 0 };
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
        if (host === FIRST) { sends.first += 1; return messagesError(retryable); }
        if (host === SECOND) { sends.second += 1; return messagesSuccess(); }
        return originalFetch(input, init);
      }) as typeof fetch;
      const release = acquireOwnedSpendHome();
      try {
        const config = comboConfig();
        for (const name of ["first", "second"]) Object.assign(config.providers[name]!, { adapter: "anthropic", baseUrl: "https://" + (name === "first" ? FIRST : SECOND) });
        config.protocols = { rollout: { managedMessagesNative: true } };
        saveConfig(config);
        const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "combo/pair", max_tokens: 16, stream: true, messages: [{ role: "user", content: "ping" }] }),
        }), config, { model: "", provider: "" });
        await response.text();
        expect(sends).toEqual({ first: 1, second: retryable ? 1 : 0 });
      } finally { release(); }
    });
  }
});

