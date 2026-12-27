import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../../src/config";
import { clearKeyCooldowns, forgetApiKeyRotationCursor, getKeyCooldownUntil } from "../../src/providers/key-failover";
import { CLIENT_ERROR_CONTRACTS, CLAUDE_CONTEXT_OVERFLOW_MESSAGE } from "../../src/lib/client-error-body";
import { consumeComboFailure } from "../../src/server/responses/core-combo-failure";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { startServer } from "../../src/server";
import { clearRequestLogsForTests, getRequestLogEntries, type RequestLogContext } from "../../src/server/request-log";
import {
  REPLAY_REFUSAL_NO_RETRY_HEADER,
  REPLAY_REFUSAL_NO_RETRY_VALUE,
  REPLAY_REFUSAL_MESSAGE,
  REPLAY_REFUSED_STATUS,
  UPSTREAM_RESET_REPLAY_REFUSED_CODE,
  isNonReplayableResponse,
  isReplayRefusalResponse,
  replayRefusalResponse,
  requireClientReplayVeto,
} from "../../src/lib/upstream-retry";
import { DEFAULT_RETRYABLE_429_RETRY_AFTER_SEC } from "../../src/lib/retry-after";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS, removeTreeAfterBackgroundWork } from "../helpers/remove-tree";
import { OPENAI_PROVIDER_TIER_VERSION, type OcxConfig } from "../../src/types";
import { HOME_INITIATED_LINK_TUNNEL, relayLinkDataRequest } from "../../src/client/link-relay";
import { handleResponses } from "../../src/server/responses";
import { deliverPassthroughResponse } from "../../src/server/responses/passthrough-delivery";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { expandPreviousResponseInput, previousResponseReplayFailure } from "../../src/responses/state";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { getAccountSet, saveCredential } from "../../src/oauth/store";
import * as oauth from "../../src/oauth";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { cachedDeniedCodexAccountIdsForModel, resetCodexModelEntitlementCacheForTests } from "../../src/codex/model-entitlements";
import { clearAccountQuota, updateAccountQuota } from "../../src/codex/auth-api";
import { clearCodexUpstreamHealth } from "../../src/codex/routing";
import { clearGenericFailoverHealth, eligibleFailoverAccounts, genericFailoverRetryAfterSeconds } from "../../src/oauth/generic-account-failover";

/**
 * The acceptance unit for the ambiguous-resend refusal is not the shape of one response: it is
 * how many times the turn physically reaches upstream when a real client is allowed to retry.
 * A single `fetch` cannot see that, because a client with retries enabled is the thing that
 * resends -- the proxy answered correctly and the duplicate inference happened anyway.
 *
 * So these cases run the proxy over a real socket, count the sends at the upstream boundary,
 * and drive it with a client that retries the way the published SDKs do. The four surfaces
 * are asserted against one expectation because a client cannot tell them apart: it sent one
 * turn and the turn may already have executed, whichever endpoint carried it.
 */
const UPSTREAM_HOST = "replay-refusal-parity.example.test";
const originalFetch = globalThis.fetch;
const terminalEventTypes = new Set(["error", "response.completed", "response.done", "response.failed", "response.incomplete", "response.cancelled", "response.canceled"]);

function onlyTerminal(body: string, expectedType: string) {
  const events = body.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
  const terminals = events.filter(event => terminalEventTypes.has(event.type));
  expect(terminals.map(event => event.type)).toEqual([expectedType]);
  return terminals[0];
}
let testDir = "";
let previousHome: string | undefined;
let isolatedCodexHome: IsolatedCodexHome | null = null;

beforeEach(() => {
  clearKeyCooldowns();
  clearComboSelectionState();
  clearComboTargetCooldowns();
  clearRequestLogsForTests();
  previousHome = process.env.OPENCODEX_HOME;
  isolatedCodexHome = installIsolatedCodexHome("ocx-replay-refusal-");
  testDir = mkdtempSync(join(tmpdir(), "ocx-replay-refusal-"));
  process.env.OPENCODEX_HOME = testDir;
  globalThis.fetch = originalFetch;
});

afterEach(async () => {
  clearKeyCooldowns();
  clearComboSelectionState();
  clearComboTargetCooldowns();
  globalThis.fetch = originalFetch;
  try {
    if (testDir) await removeTreeAfterBackgroundWork(testDir);
  } finally {
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    try { isolatedCodexHome?.restore(); } finally { isolatedCodexHome = null; }
  }
}, BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS);

/**
 * The retry rule of the official clients, written as they write it.
 *
 * The header name and its two accepted values are deliberately literals here rather than the
 * constants this repository exports. This function stands in for the third party: it has to
 * keep believing what `openai` and `anthropic` believe -- an explicit verdict first, then the
 * 408/409/429/5xx table -- even if our own constant were changed to something no client reads.
 */
function sdkWouldRetry(response: Response): boolean {
  const verdict = response.headers.get("x-should-retry");
  if (verdict === "true") return true;
  if (verdict === "false") return false;
  return response.status === 408 || response.status === 409
    || response.status === 429 || response.status >= 500;
}

/** One logical request through a client whose retries are enabled. */
async function sendWithClientRetries(
  url: URL,
  body: Record<string, unknown>,
  maxRetries = 2,
): Promise<{ response: Response; attempts: number; json: { error?: { code?: string; type?: string } } }> {
  let attempts = 0;
  for (;;) {
    attempts += 1;
    const response = await originalFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (attempts > maxRetries || !sdkWouldRetry(response)) {
      return { response, attempts, json: await response.json() as { error?: { code?: string; type?: string } } };
    }
    // Release the body before the next attempt, as the SDKs do.
    await response.text();
  }
}

/**
 * Count physical upstream sends and answer each one as the fixture dictates. Everything not
 * addressed to the fixture host -- the client's own calls included -- keeps the real fetch.
 */
function countingUpstream(answer: (init?: RequestInit) => Response | Promise<Response>): () => number {
  let sends = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input
      : input instanceof URL ? input.href
        : input.url;
    if (!url.includes(UPSTREAM_HOST)) return originalFetch(input as RequestInfo, init);
    sends += 1;
    return answer(init);
  }) as typeof fetch;
  return () => sends;
}

/** A half-closed pooled socket: the request has left, and nothing comes back. */
function preHeaderReset(): never {
  throw Object.assign(
    new Error("The socket connection was closed unexpectedly."),
    { code: "ECONNRESET" },
  );
}

/** An upstream that accepts the send and never answers, so only this proxy's own deadline ends it. */
function noHeaders(init?: RequestInit): Promise<never> {
  return new Promise((_resolve, reject) => {
    init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
  });
}

function parityConfig(): OcxConfig {
  const provider = (apiKey: string, adapter: string) => ({
    adapter,
    baseUrl: `https://${UPSTREAM_HOST}/v1`,
    proxy: "direct",
    authMode: "key",
    apiKey,
    models: ["model"],
  });
  return {
    port: 0,
    openaiProviderTierVersion: OPENAI_PROVIDER_TIER_VERSION,
    defaultProvider: "native",
    providers: {
      // Native Chat keeps the caller on the Chat wire; the bridged row translates through
      // Responses and back, which is the surface that used to lose the refusal.
      native: provider("sk-native", "openai-chat"),
      bridged: provider("sk-bridged", "openai-responses"),
    },
  } as unknown as OcxConfig;
}

const CHAT_TURN = { messages: [{ role: "user", content: "ping" }] };
const CLAUDE_TURN = { max_tokens: 64, messages: [{ role: "user", content: "ping" }] };
const RESPONSES_TURN = { input: [{ role: "user", content: [{ type: "input_text", text: "ping" }] }] };

test.each([
  { lane: "translated Chat", path: "/v1/chat/completions", turn: CHAT_TURN, adapter: "openai-responses", upstreamPath: "/v1/responses", status: 503, clientStatus: 503 },
  { lane: "translated Messages", path: "/v1/messages", turn: CLAUDE_TURN, adapter: "openai-responses", upstreamPath: "/v1/responses", status: 503, clientStatus: 529 },
  { lane: "native Responses", path: "/v1/responses", turn: RESPONSES_TURN, adapter: "openai-responses", upstreamPath: "/v1/responses", status: 429, clientStatus: 429 },
] as const)("$lane vetoes client retries on an inconclusive upstream body", async fixture => {
  const config = parityConfig();
  config.protocols = { rollout: { managedMessagesNative: true } };
  const paths: string[] = [];
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    paths.push(new URL(request.url).pathname);
    return Response.json({ padding: "x".repeat(17_000), error: { message: "fixture diagnostic" } }, {
      status: fixture.status, headers: { "retry-after": "1" },
    });
  } });
  const provider = config.providers.native!;
  Object.assign(provider, {
    adapter: fixture.adapter, baseUrl: new URL("/v1", upstream.url).href, noProxy: "127.0.0.1",
    allowPrivateNetwork: true, transientRetryOn5xx: { attempts: 2 },
  });
  try {
    saveConfig(config);
    const proxy = startServer(0);
    try {
      const { response, attempts } = await sendWithClientRetries(new URL(fixture.path, proxy.url), {
        model: "native/model", stream: false, ...fixture.turn,
      });
      expect(response.status).toBe(fixture.clientStatus);
      expect(response.headers.get("x-should-retry")).toBe("false");
      expect(response.headers.get("retry-after")).toBeNull();
      expect(attempts).toBe(1);
      expect(paths).toEqual([fixture.upstreamPath]);
    } finally { await proxy.stop(true); }
  } finally { await upstream.stop(true); }
});

for (const wire of [
  { path: "/v1/chat/completions", adapter: "openai-chat", turn: CHAT_TURN, handle: handleChatCompletions },
  { path: "/v1/messages", adapter: "anthropic", turn: CLAUDE_TURN, handle: handleClaudeMessages },
] as const) {
  test.each([
    { sameKeyRetry: true, inconclusive: true },
    { sameKeyRetry: false, inconclusive: true },
    { sameKeyRetry: true, inconclusive: false },
    { sameKeyRetry: false, inconclusive: false },
  ])(`reset-only ${wire.path} 429 (same-key retry=$sameKeyRetry, inconclusive=$inconclusive)`, async ({ sameKeyRetry, inconclusive }) => {
    const config = parityConfig();
    config.protocols = { rollout: { managedMessagesNative: true } };
    const provider = config.providers.native!;
    const primary = provider.apiKey!;
    const backup = "sk-fixture-backup";
    provider.adapter = wire.adapter;
    provider.apiKeyPool = [{ id: "primary", key: primary }, { id: "backup", key: backup }];
    provider.retryOn429 = { enabled: sameKeyRetry, attempts: 1, intervalMs: 100, respectRetryAfter: false };
    const sends: Array<string | null> = [];
    const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      sends.push(request.headers.get("x-api-key") ?? request.headers.get("authorization")?.replace(/^Bearer /, "") ?? null);
      const ordinary = { type: "error", error: { type: "rate_limit_error", message: "fixture throttle" } };
      // The code is also past the delivery read limit, so only the probe's veto can reach the client.
      const payload = inconclusive && sends.length === 1
        ? { ...ordinary, error: { ...ordinary.error, message: "x".repeat(70_000), code: "upstream_response_refused" } }
        : ordinary;
      return Response.json(payload, { status: 429, headers: { "retry-after": "37" } });
    } });
    const release = acquireOwnedSpendHome();
    try {
      provider.baseUrl = new URL("/v1", upstream.url).href;
      provider.noProxy = "127.0.0.1";
      provider.allowPrivateNetwork = true;
      saveConfig(config);
      const request = new Request(`http://localhost${wire.path}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "native/model", stream: false, ...wire.turn }),
      });
      const response = await wire.handle(request, config, { model: "", provider: "" });
      await response.json();
      expect({
        sends, status: response.status,
        retry: response.headers.get("x-should-retry"), retryAfter: response.headers.get("retry-after"),
      }).toEqual({
        sends: inconclusive ? [primary] : sameKeyRetry ? [primary, primary, backup] : [primary, backup],
        status: 429, retry: inconclusive ? "false" : null, retryAfter: inconclusive ? null : "37",
      });
    } finally {
      release();
      await upstream.stop(true);
    }
  });
}

for (const stopAt of ["initial", "same-key", "rotated-key"] as const) {
  test.each(["coded", "inconclusive"] as const)(`routed reset-only 429 blocks recovery on the %s ${stopAt} response`, async verdict => {
    const config = parityConfig();
    const provider = config.providers.native!;
    provider.apiKeyPool = [{ id: "primary", key: provider.apiKey! }, { id: "backup", key: "sk-fixture-backup" },
      { id: "spare", key: "sk-fixture-spare" }];
    provider.transientRetryOn5xx = { enabled: false };
    provider.retryOn429 = { enabled: stopAt !== "rotated-key", attempts: 2, intervalMs: 100, maxIntervalMs: 100, respectRetryAfter: false };
    const release = acquireOwnedSpendHome();
    const sends: Array<string | null> = [];
    const refusalSend = stopAt === "initial" ? 1 : 2;
    globalThis.fetch = (async (input, init) => {
      expect(new URL(String(input)).hostname).toBe(UPSTREAM_HOST);
      sends.push(new Headers(init?.headers).get("authorization"));
      const ordinary = { error: { code: "rate_limit_exceeded", message: "fixture diagnostic" } };
      const refusal = { error: { code: "upstream_response_refused", message: "fixture diagnostic" } };
      const payload = sends.length !== refusalSend ? ordinary
        : verdict === "coded" ? refusal : { padding: "x".repeat(70_000), ...refusal };
      return Response.json(payload, { status: 429, headers: { "retry-after": "37" } });
    }) as typeof fetch;
    try {
      saveConfig(config);
      const response = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "native/model", stream: false, store: false, ...RESPONSES_TURN }),
      }), config, { model: "", provider: "" });
      const { error } = await response.json();
      expect({ sends: sends.length, status: response.status, veto: response.headers.get("x-should-retry"),
        wait: response.headers.get("retry-after") }).toEqual({ sends: refusalSend, status: 429, veto: "false", wait: null });
      expect(sends[0]).toMatch(/^Bearer /);
      if (stopAt === "same-key") expect(sends[1]).toBe(sends[0]);
      if (stopAt === "rotated-key") expect(sends[1]).not.toBe(sends[0]);
      if (verdict === "coded") expect(error).toMatchObject({ code: "upstream_response_refused", message: REPLAY_REFUSAL_MESSAGE });
      else expect(error.message).toBe("Provider error 429: upstream diagnostic withheld for a non-replayable failure");
    } finally { release(); }
  });
}

test("managed native Messages serializes a retained client replay veto", async () => {
  const config = parityConfig();
  config.protocols = { rollout: { managedMessagesNative: true } };
  config.providers.messages = { ...config.providers.native!, adapter: "anthropic" };
  saveConfig(config);
  const raw = Response.json({ type: "error", error: { type: "api_error", message: "fixture diagnostic" } }, {
    status: 503, headers: { "retry-after": "1" },
  });
  requireClientReplayVeto(raw);
  const sends = countingUpstream(() => raw);
  const proxy = startServer(0);
  try {
    const { response } = await sendWithClientRetries(new URL("/v1/messages", proxy.url),
      { model: "messages/model", stream: false, ...CLAUDE_TURN }, 0);
    expect(sends()).toBe(1);
    expect(response.status).toBe(529);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(response.headers.get("retry-after")).toBeNull();
    expect(raw.headers.get("retry-after")).toBe("1");
  } finally { await proxy.stop(true); }
});

const key401Cases = [
  { wire: "responses", carrier: "header" }, { wire: "messages", carrier: "header" },
  { wire: "responses", carrier: "body" },
  { wire: "responses", carrier: "inconclusive" }, { wire: "messages", carrier: "inconclusive" },
] as const;
for (const { wire, carrier } of key401Cases) for (const replacement of [false, true]) {
  test(`${wire} key recovery stops on a ${carrier} replay veto in a 401 (replacement ${replacement})`, async () => {
    const config = parityConfig();
    config.protocols = { rollout: { managedMessagesNative: true } };
    const provider = config.providers.native!;
    provider.adapter = wire === "messages" ? "anthropic" : "openai-chat";
    provider.apiKeyPool = [
      { id: "primary", key: "sk-native" }, { id: "backup", key: "sk-review-backup" },
      { id: "unused", key: "sk-review-unused" },
    ];
    const attempts: (string | null)[] = [];
    const code = "upstream_response_refused";
    const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
      attempts.push(request.headers.get("authorization") ?? request.headers.get("x-api-key"));
      const veto = attempts.length === (replacement ? 2 : 1);
      return Response.json({
        ...(veto && carrier === "inconclusive" ? { padding: "x".repeat(17_000) } : {}),
        error: { type: "authentication_error", message: "Fixture authentication refusal",
        code: veto && carrier === "body" ? code : "invalid_api_key",
      } }, { status: 401, headers: veto && carrier === "header" ? { "x-should-retry": "false" } : {} });
    } });
    try {
      for (const provider of Object.values(config.providers)) {
        provider.baseUrl = new URL("/v1", upstream.url).href;
        provider.noProxy = "127.0.0.1";
        provider.allowPrivateNetwork = true;
      }
      saveConfig(config);
      const release = acquireOwnedSpendHome();
      try {
        const request = new Request(`http://localhost/v1/${wire}`, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "native/model", stream: false, store: false, ...(wire === "messages" ? CLAUDE_TURN : RESPONSES_TURN) }) });
        const response = await (wire === "messages" ? handleClaudeMessages : handleResponses)(request, config, { model: "", provider: "" });
        const payload = await response.json();
        expect({ sends: attempts.length, status: response.status }).toEqual({
          sends: replacement ? 2 : 1, status: carrier === "body" ? 429 : 401,
        });
        if (replacement) expect(new Set(attempts).size).toBe(2);
        if (carrier === "body") expect(payload).toEqual({ error: {
          type: "upstream_error", code, message: REPLAY_REFUSAL_MESSAGE,
        } });
        expect(response.headers.get("x-should-retry")).toBe("false");
        expect(response.headers.get("retry-after")).toBeNull();
      } finally { release(); }
    } finally { await upstream.stop(true); }
  });
}

for (const envelope of [false, true]) for (const overflow of [false, true]) {
  test(`review: routed Messages retains explicit replay refusal (envelope ${envelope}, overflow ${overflow})`, async () => {
    const config = parityConfig();
    let sends = 0;
    const error = { code: "upstream_response_refused", type: "invalid_request_error",
      message: overflow ? "prompt is too long" : "Fixture replay refusal" };
    const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => {
      sends++;
      return envelope ? Response.json({ id: "resp_review", object: "response", status: "failed", output: [], error })
        : Response.json({ error }, { status: 400 });
    } });
    try {
      for (const provider of Object.values(config.providers)) {
        provider.baseUrl = new URL("/v1", upstream.url).href;
        provider.noProxy = "127.0.0.1";
        provider.allowPrivateNetwork = true;
      }
      saveConfig(config);
      const release = acquireOwnedSpendHome();
      try {
        const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "bridged/model", stream: false, ...CLAUDE_TURN }),
        }), config, { model: "", provider: "" });
        const json = await response.json();
        expect({ sends, status: response.status, error: json.error }).toMatchObject({ sends: 1, status: 429 });
        expect(response.status).toBe(429);
        expect(response.headers.get("x-should-retry")).toBe("false");
        expect(response.headers.get("retry-after")).toBeNull();
        expect(json.error).toMatchObject({ code: error.code, message: CLIENT_ERROR_CONTRACTS.replay_refused });
      } finally { release(); }
    } finally { await upstream.stop(true); }
  });
}

for (const replacement of [false, true]) {
  test(`review: OAuth account recovery stops on a header-only no-retry 429 (replacement ${replacement})`, async () => {
    clearGenericFailoverHealth();
    for (let index = 0; index < 3; index++) await saveCredential("nous", {
      access: `fixture-access-${index}`, refresh: "", expires: Date.now() + 3_600_000,
      accountId: `fixture-${index}`,
    }, { addAccount: true });
    let sends = 0;
    // The direct route reaches this strict in-memory fetch; an inherited SOCKS proxy must
    // never replace a test executor with a network transport to the registry's fixed host.
    globalThis.fetch = (async input => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname !== "inference-api.nousresearch.com") throw new Error("Unexpected fixture destination");
      sends++;
      return Response.json({ error: { message: "Fixture account rate limit", type: "rate_limit_error" } },
        { status: 429, headers: !replacement || sends > 1 ? { "x-should-retry": "false" } : {} });
    }) as typeof fetch;
    const config = { port: 0, defaultProvider: "nous", providers: { nous: {
      adapter: "openai-chat", authMode: "oauth", baseUrl: "https://inference-api.nousresearch.com/v1",
      proxy: "direct", models: ["model"],
    } } } as OcxConfig;
    saveConfig(config);
    const release = acquireOwnedSpendHome();
    try {
      const response = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "nous/model", stream: false, store: false, ...RESPONSES_TURN }),
      }), config, { model: "", provider: "" });
      const payload = await response.text();
      expect({ sends, status: response.status, payload }).toMatchObject({ sends: replacement ? 2 : 1, status: 429 });
      expect(response.headers.get("x-should-retry")).toBe("false");
    } finally { release(); clearGenericFailoverHealth(); }
  });
}

test.each(["header", "error", "root", "last_error", "inconclusive"] as const)("native Responses %s no-retry 401 never refreshes OAuth", async carrier => {
  await saveCredential("cursor", { access: "fixture-access", refresh: "", expires: Date.now() + 3_600_000,
    accountId: "fixture-account" });
  let sends = 0;
  globalThis.fetch = (async input => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "api2.cursor.sh") throw new Error("Unexpected fixture destination");
    sends++;
    const code = "upstream_response_refused";
    return Response.json({ ...(carrier === "inconclusive" ? { padding: "x".repeat(17_000) } : {}),
      error: { message: "Fixture authentication refusal", type: "authentication_error",
      ...(carrier === "error" ? { code } : {}) },
      ...(carrier === "root" ? { code } : {}), ...(carrier === "last_error" ? { last_error: { code } } : {}),
    }, { status: 401, headers: carrier === "header" ? { "x-should-retry": "false" } : undefined });
  }) as typeof fetch;
  const config = { port: 0, defaultProvider: "cursor", providers: { cursor: {
    adapter: "openai-responses", authMode: "oauth", baseUrl: "https://api2.cursor.sh",
    proxy: "direct", models: ["model"], modelAdapters: { model: "openai-responses" },
  } } } as OcxConfig;
  saveConfig(config);
  // A mistakenly entered refresh remains local and observable; no test contacts an auth server.
  const refresh = spyOn(oauth, "forceRefreshOAuthAccessSnapshot").mockImplementation(async snapshot => snapshot);
  try {
    const release = acquireOwnedSpendHome();
    try {
      const response = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "cursor/model", stream: false, store: false, ...RESPONSES_TURN }),
      }), config, { model: "", provider: "" });
      const payload = await response.text();
      const bodyCoded = carrier !== "header" && carrier !== "inconclusive";
      expect({ sends, status: response.status }).toEqual({ sends: 1, status: bodyCoded ? 429 : 401 });
      if (bodyCoded) expect(JSON.parse(payload).error.code).toBe("upstream_response_refused");
      expect(response.headers.get("x-should-retry")).toBe("false");
      expect(refresh).not.toHaveBeenCalled();
    } finally { release(); }
  } finally { refresh.mockRestore(); }
});

test.each([false, true])("passive evidence: native no-retry model refusal records denial without resend (marked %s)", async marked => {
  resetCodexModelEntitlementCacheForTests();
  clearAccountQuota(); clearCodexUpstreamHealth();
  const model = "gpt-6-astra";
  const accountId = "fixture-denied";
  saveCodexAccountCredential(accountId, { accessToken: "fixture-access", refreshToken: "fixture-refresh",
    expiresAt: Date.now() + 60 * 60_000, chatgptAccountId: "fixture-chatgpt" });
  updateAccountQuota(accountId, 10);
  const config = { port: 0, openaiProviderTierVersion: OPENAI_PROVIDER_TIER_VERSION, defaultProvider: "openai",
    activeCodexAccountId: accountId, autoSwitchThreshold: 0, clientIntegrations: { codex: false },
    codexAccounts: [{ id: accountId, isMain: false, email: "fixture@example.test", chatgptAccountId: "fixture-chatgpt" }],
    providers: { openai: { adapter: "openai-responses", authMode: "forward", codexAccountMode: "pool",
      baseUrl: "https://chatgpt.com/backend-api/codex", proxy: "direct", upstreamWebsocket: false,
      ...(marked ? { retryOnReset: {} } : {}) } },
  } as OcxConfig;
  let sends = 0;
  globalThis.fetch = (async input => {
    expect(String(input)).toBe("https://chatgpt.com/backend-api/codex/responses"); sends++;
    if (marked && sends === 1) preHeaderReset();
    const response = Response.json({ detail: `The '${model}' model is not supported when using Codex with a ChatGPT account.` },
      { status: 400, headers: marked ? {} : { "x-should-retry": "false" } });
    return response;
  }) as typeof fetch;
  saveConfig(config);
  const release = acquireOwnedSpendHome();
  try {
    const response = await handleResponses(new Request("http://localhost/v1/responses", { method: "POST",
      body: JSON.stringify({ model: `openai/${model}`, stream: false, store: false, ...RESPONSES_TURN }),
    }), config, { model: "", provider: "" });
    expect({ sends, status: response.status }).toEqual({ sends: marked ? 2 : 1, status: 400 });
    await response.text();
    expect([...(cachedDeniedCodexAccountIdsForModel(model) ?? [])]).toEqual([accountId]);
  } finally { release(); resetCodexModelEntitlementCacheForTests(); clearAccountQuota(); clearCodexUpstreamHealth(); }
});

test.each([
  { adapter: "openai-responses", synthetic: false },
  { adapter: "openai-chat", synthetic: false },
  { adapter: "openai-chat", synthetic: true },
] as const)("passive evidence: $adapter no-retry OAuth 429 cools only the issuer (synthetic=$synthetic)", async ({ adapter, synthetic }) => {
  clearGenericFailoverHealth();
  for (let index = 0; index < 2; index++) await saveCredential("cursor", { access: `fixture-${index}`, refresh: "",
    expires: Date.now() + 3_600_000, accountId: `fixture-${index}` });
  const before = getAccountSet("cursor");
  const sends: Array<string | null> = [];
  globalThis.fetch = (async (input, init) => {
    if (new URL(String(input)).hostname !== "api2.cursor.sh") throw new Error("Unexpected fixture destination");
    sends.push(new Headers(init?.headers).get("authorization"));
    if (synthetic) return replayRefusalResponse();
    return Response.json({ error: { message: "Fixture rate limit" } },
      { status: 429, headers: { "x-should-retry": "false", "retry-after": "120" } });
  }) as typeof fetch;
  const config = { port: 0, defaultProvider: "cursor", providers: { cursor: { adapter,
    authMode: "oauth", baseUrl: "https://api2.cursor.sh", proxy: "direct", models: ["model"],
    modelAdapters: { model: adapter } } } } as OcxConfig;
  saveConfig(config);
  const release = acquireOwnedSpendHome();
  try {
    const response = await handleResponses(new Request("http://localhost/v1/responses", { method: "POST",
      body: JSON.stringify({ model: "cursor/model", stream: false, store: false, ...RESPONSES_TURN }),
    }), config, { model: "", provider: "" });
    await response.text();
    expect({ sends: sends.length, status: response.status, veto: response.headers.get("x-should-retry"),
      wait: response.headers.get("retry-after") }).toEqual({ sends: 1, status: 429, veto: "false", wait: null });
    expect(sends[0]).toMatch(/^Bearer fixture-[01]$/);
    const issuer = before!.accounts.find(account => `Bearer ${account.credential.access}` === sends[0]);
    const eligible = eligibleFailoverAccounts("cursor");
    const accountIds = before!.accounts.map(account => account.id);
    expect(issuer).toBeDefined();
    expect(eligible.sort()).toEqual(accountIds.filter(id => synthetic || id !== issuer!.id).sort());
    if (synthetic) expect(genericFailoverRetryAfterSeconds("cursor")).toBeNull();
    else expect(genericFailoverRetryAfterSeconds("cursor")).toBeGreaterThan(110);
    expect(getAccountSet("cursor")).toEqual(before);
  } finally { release(); clearGenericFailoverHealth(); }
});

test.each(["header", "root"] as const)("passive evidence: a model ladder stops on its latest %s replay veto", async carrier => {
  resetCodexModelEntitlementCacheForTests(); clearAccountQuota(); clearCodexUpstreamHealth();
  // Exercise the ordinary roster-confirmed retry ladder independently of Daybreak program admission.
  const model = "gpt-6-astra-minor", accountId = "fixture-ladder";
  saveCodexAccountCredential(accountId, { accessToken: "fixture-access", refreshToken: "fixture-refresh",
    expiresAt: Date.now() + 60 * 60_000, chatgptAccountId: "fixture-chatgpt" });
  updateAccountQuota(accountId, 10);
  const config = { port: 0, openaiProviderTierVersion: OPENAI_PROVIDER_TIER_VERSION, defaultProvider: "openai",
    activeCodexAccountId: accountId, autoSwitchThreshold: 0, clientIntegrations: { codex: false },
    codexAccounts: [{ id: accountId, isMain: false, email: "fixture@example.test", chatgptAccountId: "fixture-chatgpt" }],
    providers: { openai: { adapter: "openai-responses", authMode: "forward", codexAccountMode: "pool",
      baseUrl: "https://chatgpt.com/backend-api/codex", proxy: "direct", upstreamWebsocket: false } },
  } as OcxConfig;
  let sends = 0;
  globalThis.fetch = (async input => {
    expect(String(input)).toBe("https://chatgpt.com/backend-api/codex/responses"); sends++;
    if (sends > 2) return Response.json({ id: "unexpected-third-send", object: "response", status: "completed", output: [] });
    return Response.json({ detail: `The '${model}' model is not supported when using Codex with a ChatGPT account.`,
      ...(sends === 2 && carrier === "root" ? { code: "upstream_response_refused" } : {}),
    }, { status: 400, headers: sends === 2 && carrier === "header" ? { "x-should-retry": "false" } : {} });
  }) as typeof fetch;
  saveConfig(config);
  const release = acquireOwnedSpendHome();
  try {
    const response = await handleResponses(new Request("http://localhost/v1/responses", { method: "POST",
      body: JSON.stringify({ model: `openai/${model}`, stream: false, store: false, ...RESPONSES_TURN }),
    }), config, { model: "", provider: "" }, { resolveCodexModelEntitlements: async () => ({
      modelsByAccount: new Map([[accountId, new Set([model])]]),
      confirmedAccountIds: new Set([accountId]), credentialIdentities: new Map(),
    }) });
    expect(sends).toBe(2);
    expect(response.status).toBe(carrier === "header" ? 400 : 429);
    expect(response.headers.get("x-should-retry")).toBe("false");
    const body = await response.json();
    if (carrier === "root") expect(body.error.code).toBe("upstream_response_refused");
  } finally { release(); resetCodexModelEntitlementCacheForTests(); clearAccountQuota(); clearCodexUpstreamHealth(); }
});

test.each([
  { ended: "reset", answer: preHeaderReset, failureDetail: { code: "connection_reset" } },
  { ended: "header deadline", answer: noHeaders, failureDetail: { code: "header_timeout", value: 50 } },
])("every HTTP surface answers an ambiguous $ended with one send and no client resend", async ({ answer, failureDetail }) => {
  const config = { ...parityConfig(), connectTimeoutMs: 50, protocols: { rollout: { managedMessagesNative: true } } };
  config.providers.claude = { ...config.providers.native!, adapter: "anthropic" };
  saveConfig(config);
  const sends = countingUpstream(answer);
  const server = startServer(0);
  const surfaces = [
    { name: "native Chat", path: "/v1/chat/completions", body: { model: "native/model", ...CHAT_TURN } },
    { name: "translated Chat", path: "/v1/chat/completions", body: { model: "bridged/model", ...CHAT_TURN } },
    { name: "Responses", path: "/v1/responses", body: { model: "bridged/model", ...RESPONSES_TURN } },
    { name: "Compact", path: "/v1/responses/compact", body: { model: "bridged/model", ...RESPONSES_TURN } },
    { name: "routed Claude Messages", path: "/v1/messages", body: { model: "bridged/model", ...CLAUDE_TURN } },
    { name: "native Claude Messages", path: "/v1/messages", body: { model: "claude/model", ...CLAUDE_TURN } },
  ];
  try {
    for (const surface of surfaces) {
      const before = sends();
      const { response, attempts, json } = await sendWithClientRetries(
        new URL(surface.path, server.url),
        surface.body,
      );
      // The number this refusal exists to hold at one, per logical request.
      expect({ surface: surface.name, sends: sends() - before, attempts })
        .toEqual({ surface: surface.name, sends: 1, attempts: 1 });
      expect({ surface: surface.name, status: response.status, code: json.error?.code }).toEqual({
        surface: surface.name,
        status: REPLAY_REFUSED_STATUS,
        code: UPSTREAM_RESET_REPLAY_REFUSED_CODE,
      });
      // Both Chat surfaces type the refusal as an upstream error: the provider did not
      // throttle the turn, so a rate-limit wait would misdirect the client's backoff.
      if (surface.path === "/v1/chat/completions") {
        expect({ surface: surface.name, type: json.error?.type }).toEqual({
          surface: surface.name, type: "upstream_error",
        });
      }
      // No wait to honour, and no automatic resend of a turn that may already have run.
      expect(response.headers.get("Retry-After")).toBeNull();
      expect(response.headers.get(REPLAY_REFUSAL_NO_RETRY_HEADER)).toBe(REPLAY_REFUSAL_NO_RETRY_VALUE);
      // One wire code covers both endings, so the row is where they can be told apart.
      const row = getRequestLogEntries().at(-1)!;
      expect({ surface: surface.name, failureCause: row.failureCause, failureDetail: row.failureDetail })
        .toEqual({ surface: surface.name, failureCause: "transport-ambiguous", failureDetail });
    }
    expect(getRequestLogEntries()).toHaveLength(surfaces.length);
  } finally {
    await server.stop(true);
  }
});

test("native Chat logs a replay refusal as a transport failure", async () => {
  saveConfig(parityConfig());
  const sends = countingUpstream(preHeaderReset);
  const server = startServer(0);
  try {
    const { response, json } = await sendWithClientRetries(new URL("/v1/chat/completions", server.url), {
      model: "native/model", ...CHAT_TURN,
    });
    expect(sends()).toBe(1);
    expect(response.status).toBe(REPLAY_REFUSED_STATUS);
    expect(json.error).toMatchObject({ type: "upstream_error", code: UPSTREAM_RESET_REPLAY_REFUSED_CODE });
    expect(getRequestLogEntries()).toHaveLength(1);
    // The row says what the wire says: the proxy's own no-replay verdict on a reset it saw,
    // not a provider rate limit, and a terminal this process wrote.
    expect(getRequestLogEntries()[0]).toMatchObject({
      errorCode: UPSTREAM_RESET_REPLAY_REFUSED_CODE,
      failureCause: "transport-ambiguous",
      terminalSource: "synthetic",
    });
  } finally {
    await server.stop(true);
  }
});

test("translated Chat logs a replay refusal as a transport failure", async () => {
  saveConfig(parityConfig());
  const sends = countingUpstream(preHeaderReset);
  const server = startServer(0);
  try {
    const { response, json } = await sendWithClientRetries(new URL("/v1/chat/completions", server.url), {
      model: "bridged/model", ...CHAT_TURN,
    });
    expect(sends()).toBe(1);
    expect(response.status).toBe(429);
    expect(json.error?.code).toBe("upstream_reset_replay_refused");
    expect(getRequestLogEntries()).toHaveLength(1);
    expect(getRequestLogEntries()[0]).toMatchObject({
      errorCode: "upstream_reset_replay_refused",
      failureCause: "transport-ambiguous",
      upstreamCondition: "upstream_failed",
      terminalSource: "synthetic",
    });
  } finally {
    await server.stop(true);
  }
});

test("translated Chat classifies failed Responses replay-refusal envelopes as upstream errors", async () => {
  saveConfig(parityConfig());
  const sends = countingUpstream(() => Response.json({
    status: "failed",
    error: {
      type: "server_error",
      code: UPSTREAM_RESET_REPLAY_REFUSED_CODE,
      message: "The upstream exchange did not complete reliably.",
    },
  }));
  const server = startServer(0);
  try {
    const { response, attempts, json } = await sendWithClientRetries(
      new URL("/v1/chat/completions", server.url),
      { model: "bridged/model", ...CHAT_TURN },
    );
    expect({ sends: sends(), attempts }).toEqual({ sends: 1, attempts: 1 });
    expect(response.status).toBe(REPLAY_REFUSED_STATUS);
    expect(json.error).toMatchObject({
      type: "upstream_error",
      code: UPSTREAM_RESET_REPLAY_REFUSED_CODE,
    });
    expect(response.headers.get("Retry-After")).toBeNull();
    expect(response.headers.get(REPLAY_REFUSAL_NO_RETRY_HEADER)).toBe(REPLAY_REFUSAL_NO_RETRY_VALUE);
    expect(getRequestLogEntries()).toHaveLength(1);
    expect(getRequestLogEntries()[0]).toMatchObject({
      errorCode: UPSTREAM_RESET_REPLAY_REFUSED_CODE,
      failureCause: "transport-ambiguous",
      upstreamCondition: "upstream_failed",
    });
    // The code came from the upstream body, not from a refusal this process wrote: the row
    // records no synthetic terminal and no cause this process did not observe.
    expect(getRequestLogEntries()[0]?.terminalSource).toBeUndefined();
    expect(getRequestLogEntries()[0]?.failureDetail).toBeUndefined();
  } finally {
    await server.stop(true);
  }
});

test("translated Chat keeps the specific replay-refusal code a failed Responses envelope carries", async () => {
  saveConfig(parityConfig());
  const sends = countingUpstream(() => Response.json({
    status: "failed",
    error: { type: "server_error", code: "upstream_response_refused", message: "The upstream response was refused." },
  }));
  const server = startServer(0);
  try {
    const { response, attempts, json } = await sendWithClientRetries(
      new URL("/v1/chat/completions", server.url),
      { model: "bridged/model", ...CHAT_TURN },
    );
    expect({ sends: sends(), attempts }).toEqual({ sends: 1, attempts: 1 });
    expect(response.status).toBe(REPLAY_REFUSED_STATUS);
    expect(json.error).toMatchObject({ type: "upstream_error", code: "upstream_response_refused" });
    expect(response.headers.get("Retry-After")).toBeNull();
    expect(response.headers.get(REPLAY_REFUSAL_NO_RETRY_HEADER)).toBe(REPLAY_REFUSAL_NO_RETRY_VALUE);
    expect(getRequestLogEntries()).toHaveLength(1);
    expect(getRequestLogEntries()[0]).toMatchObject({
      errorCode: "upstream_response_refused",
      failureCause: "transport-ambiguous",
    });
    expect(getRequestLogEntries()[0]?.terminalSource).toBeUndefined();
  } finally {
    await server.stop(true);
  }
});

/**
 * The control that keeps the assertion above honest. A client double that never resends would
 * pin "one send" for any answer at all, so the same client has to be shown resending a real
 * rate limit -- the answer a refusal was indistinguishable from on the translated surfaces.
 */
test("the same client still resends an ordinary upstream rate limit", async () => {
  saveConfig(parityConfig());
  const sends = countingUpstream(() => new Response(
    JSON.stringify({ error: { message: "Too many requests", type: "rate_limit_error" } }),
    { status: 429, headers: { "content-type": "application/json" } },
  ));
  const server = startServer(0);
  try {
    const { response, attempts } = await sendWithClientRetries(
      new URL("/v1/messages", server.url),
      { model: "bridged/model", ...CLAUDE_TURN },
    );
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe(String(DEFAULT_RETRYABLE_429_RETRY_AFTER_SEC));
    expect(response.headers.get(REPLAY_REFUSAL_NO_RETRY_HEADER)).toBeNull();
    expect(attempts).toBe(3);
    expect(sends()).toBeGreaterThan(1);
  } finally {
    await server.stop(true);
  }
});

/**
 * The same refusal has to hold inside a combo. The answer to a spent replacement can keep its real
 * status (a 400 naming a context overflow) with only an in-memory marker, and the combo rebuilds a
 * failed attempt as a new response. If that dropped the marker, the combo would read the overflow
 * as target-local and send the same turn to its next target, although the first send may already
 * have run it.
 */
const COMBO_FIRST_HOST = "replay-combo-first.example.test";
const COMBO_SECOND_HOST = "replay-combo-second.example.test";

function comboReplayConfig(): OcxConfig {
  const provider = (host: string, apiKey: string, extra: Record<string, unknown> = {}) => ({
    adapter: "openai-responses",
    baseUrl: `https://${host}/v1`,
    proxy: "direct",
    authMode: "key",
    apiKey,
    models: ["model"],
    ...extra,
  });
  return {
    port: 0,
    openaiProviderTierVersion: OPENAI_PROVIDER_TIER_VERSION,
    defaultProvider: "first",
    providers: {
      // The first target opts in to one ambiguous-reset replacement; the second never should be sent.
      first: provider(COMBO_FIRST_HOST, "sk-combo-first", { retryOnReset: {} }),
      second: provider(COMBO_SECOND_HOST, "sk-combo-second"),
    },
    combos: { pair: { strategy: "failover", targets: [
      { provider: "first", model: "model" },
      { provider: "second", model: "model" },
    ] } },
  } as unknown as OcxConfig;
}

// Six sequential bodies each wait 2.5s in the delayed case, in addition to
// starting and stopping the proxy. Keep the default limit for immediate replies.
for (const { reason, nativeMessages } of [
  { reason: "response limit", nativeMessages: true }, { reason: "caller abort", nativeMessages: true },
  { reason: "response limit", nativeMessages: false }, { reason: "caller abort", nativeMessages: false },
  { reason: "delayed response limit", nativeMessages: true }, { reason: "delayed response limit", nativeMessages: false },
]) test(`a serialized relay ${reason} keeps one SDK attempt and no combo hop (native Messages ${nativeMessages})`, async () => {
  const config = { ...parityConfig(), combos: comboReplayConfig().combos, protocols: { rollout: { managedMessagesNative: nativeMessages } } };
  Object.assign(config.providers, comboReplayConfig().providers);
  config.providers.messages = { ...config.providers.native, adapter: "anthropic" };
  const backupKey = "sk-relay-unused-backup";
  for (const name of ["native", "bridged", "messages", "first"]) {
    const provider = config.providers[name]!;
    provider.retryOn429 = { enabled: true, attempts: 1, intervalMs: 100, maxIntervalMs: 100, respectRetryAfter: false };
    provider.apiKeyPool = [{ id: "primary", key: provider.apiKey! }, { id: "backup", key: backupKey }];
  }
  saveConfig(config);
  let firstSends = 0;
  let secondSends = 0;
  let backupSends = 0;
  let delayedWire: { url: URL; stop: () => Promise<void> } | undefined;
  const delayedTimers = new Set<ReturnType<typeof setTimeout>>();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes(COMBO_SECOND_HOST)) {
      secondSends += 1;
      return Response.json({ error: { code: "unexpected_second_target" } }, { status: 400 });
    }
    if (!url.includes(UPSTREAM_HOST) && !url.includes(COMBO_FIRST_HOST)) return originalFetch(input as RequestInfo, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (headers.get("authorization") === `Bearer ${backupKey}` || headers.get("x-api-key") === backupKey) backupSends += 1;
    firstSends += 1;
    const caller = new AbortController();
    const refused = await relayLinkDataRequest(new Request("http://127.0.0.1:10100/v1/responses", {
      method: "POST", body: "{}", signal: caller.signal,
    }), { tunnelPort: 12000, admissionKey: `ocx_data_${"d".repeat(40)}` }, {
      tunnel: HOME_INITIATED_LINK_TUNNEL,
      fetchImpl: (async () => {
        if (reason === "caller abort") caller.abort();
        return new Response("ok", { headers: reason !== "caller abort" ? { "x-pad": "x".repeat(100 * 1024) } : {} });
      }) as typeof fetch,
    });
    if (reason === "delayed response limit") {
      if (!delayedWire) {
        // Keep production status, headers and exact bytes; only the HTTP delivery timing changes.
        const bytes = new Uint8Array(await refused.arrayBuffer());
        expect(bytes.byteLength).toBeLessThan(4_096);
        const wire = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => {
          let timer: ReturnType<typeof setTimeout>;
          return new Response(new ReadableStream({ start(controller) {
            controller.enqueue(bytes.subarray(0, -1));
            timer = setTimeout(() => { delayedTimers.delete(timer); controller.enqueue(bytes.subarray(-1)); controller.close(); }, 2_500);
            delayedTimers.add(timer);
          }, cancel() { clearTimeout(timer); delayedTimers.delete(timer); } }), { status: refused.status, headers: refused.headers });
        } });
        delayedWire = { url: wire.url, stop: () => wire.stop(true) };
      }
      const started = performance.now();
      const response = await originalFetch(delayedWire.url, { signal: init?.signal });
      expect(performance.now() - started).toBeLessThan(1_000);
      return response;
    }
    // A wire boundary drops WeakSet provenance; only the actual relay body and headers remain.
    return new Response(await refused.text(), { status: refused.status, headers: refused.headers });
  }) as typeof fetch;
  const server = startServer(0);
  const surfaces = [
    { path: "/v1/chat/completions", body: { model: "native/model", ...CHAT_TURN } },
    { path: "/v1/chat/completions", body: { model: "bridged/model", ...CHAT_TURN } },
    { path: "/v1/responses", body: { model: "bridged/model", ...RESPONSES_TURN } },
    { path: "/v1/messages", body: { model: "bridged/model", ...CLAUDE_TURN } },
    { path: "/v1/messages", body: { model: "messages/model", ...CLAUDE_TURN } },
    { path: "/v1/responses", body: { model: "combo/pair", ...RESPONSES_TURN } },
  ];
  try {
    for (const surface of surfaces) {
      const before = firstSends;
      const { response, attempts, json } = await sendWithClientRetries(new URL(surface.path, server.url), surface.body);
      expect({ surface: surface.body.model, status: response.status, json, sends: firstSends - before, attempts }).toMatchObject({
        surface: surface.body.model, status: REPLAY_REFUSED_STATUS, json: { error: { code: "upstream_response_refused" } }, sends: 1, attempts: 1,
      });
      expect({ sends: firstSends - before, secondSends, attempts }).toEqual({ sends: 1, secondSends: 0, attempts: 1 });
      expect(backupSends).toBe(0);
      const name = surface.body.model === "combo/pair" ? "first" : surface.body.model.split("/")[0]!;
      expect(loadConfig().providers[name]?.apiKey).toBe(config.providers[name]!.apiKey);
      expect(getKeyCooldownUntil(name, "primary")).toBeNull();
      const message = (json.error as { message?: string } | undefined)?.message;
      if (surface.path !== "/v1/responses") expect(message).toBe(CLIENT_ERROR_CONTRACTS.replay_refused);
      expect(message).not.toMatch(/rate limit|retry later/i);
      expect(response.status).toBe(REPLAY_REFUSED_STATUS);
      expect(response.headers.get(REPLAY_REFUSAL_NO_RETRY_HEADER)).toBe(REPLAY_REFUSAL_NO_RETRY_VALUE);
      expect(response.headers.get("Retry-After")).toBeNull();
    }
  } finally {
    await server.stop(true);
    await delayedWire?.stop();
    for (const timer of delayedTimers) clearTimeout(timer);
  }
}, reason === "delayed response limit" ? 60_000 : undefined);

test.each([undefined, "upstream_no_response", "upstream_closed_before_response"])("header-only no-retry keeps native Messages overflow normalization (%s)", async code => {
  const config = { ...parityConfig(), protocols: { rollout: { managedMessagesNative: true } } };
  config.providers.messages = { ...config.providers.native!, adapter: "anthropic" };
  saveConfig(config);
  const sends = countingUpstream(() => Response.json({ error: {
    type: "invalid_request_error", message: "prompt is too long", ...(code ? { code } : {}),
  } }, { status: 400, headers: { "x-should-retry": "false" } }));
  const server = startServer(0);
  try {
    const { response, attempts, json } = await sendWithClientRetries(new URL("/v1/messages", server.url),
      { model: "messages/model", ...CLAUDE_TURN });
    expect({ status: response.status, sends: sends(), attempts }).toEqual({ status: 400, sends: 1, attempts: 1 });
    expect((json.error as { message?: string }).message).toBe(CLAUDE_CONTEXT_OVERFLOW_MESSAGE);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(isReplayRefusalResponse(response)).toBe(false);
  } finally { await server.stop(true); }
});

test.each(["upstream_reset_replay_refused", "upstream_response_refused"])("explicit proxy refusal %s outranks native Messages overflow wording", async code => {
  const config = { ...parityConfig(), protocols: { rollout: { managedMessagesNative: true } } };
  config.providers.messages = { ...config.providers.native!, adapter: "anthropic" };
  saveConfig(config);
  const sends = countingUpstream(() => Response.json({ error: {
    type: "invalid_request_error", code, message: "prompt is too long",
  } }, { status: 400 }));
  const server = startServer(0);
  try {
    const { response, attempts, json } = await sendWithClientRetries(new URL("/v1/messages", server.url),
      { model: "messages/model", ...CLAUDE_TURN });
    expect({ status: response.status, sends: sends(), attempts }).toEqual({ status: 429, sends: 1, attempts: 1 });
    expect(json.error).toMatchObject({ code, message: CLIENT_ERROR_CONTRACTS.replay_refused });
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(response.headers.get("retry-after")).toBeNull();
  } finally { await server.stop(true); }
});

test("a no-retry quota stops a combo without claiming proxy provenance", async () => {
  const failure = await consumeComboFailure(Response.json({ error: { code: "rate_limit_exceeded", type: "rate_limit_error", message: "Too many requests" } },
    { status: 429, headers: { "x-should-retry": "false" } }));
  expect(failure.nonReplayable).toBe(true);
  expect(isReplayRefusalResponse(failure.response)).toBe(false);
  expect(failure.response.headers.get("x-should-retry")).toBe("false");
  expect(failure.response.headers.get("retry-after")).toBeNull();
  expect((await failure.response.json()).error.code).toBe("rate_limit_exceeded");
});

test.each([false, true])("ordinary quota respects its retry directive (no-retry %s)", async noRetry => {
  const config = parityConfig(), provider = config.providers.native!;
  provider.retryOn429 = { enabled: true, attempts: 1, intervalMs: 100, maxIntervalMs: 100, respectRetryAfter: false };
  provider.apiKeyPool = [{ id: "primary", key: provider.apiKey! }, { id: "backup", key: "sk-ordinary-backup" }];
  saveConfig(config);
  const keys: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.includes(UPSTREAM_HOST)) return originalFetch(input as RequestInfo, init);
    const key = new Headers(init?.headers).get("authorization")!;
    keys.push(key);
    if (key !== "Bearer sk-ordinary-backup") return Response.json({ error: { code: "rate_limit_exceeded", type: "rate_limit_error", message: "Too many requests" } },
      { status: 429, headers: noRetry ? { "x-should-retry": "false" } : {} });
    return Response.json({ id: "chatcmpl-control", object: "chat.completion", model: "model",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] });
  }) as typeof fetch;
  const server = startServer(0);
  try {
    const { response, attempts, json } = await sendWithClientRetries(new URL("/v1/chat/completions", server.url), { model: "native/model", ...CHAT_TURN });
    expect(response.status).toBe(noRetry ? 429 : 200);
    expect(attempts).toBe(1);
    expect(keys).toEqual(noRetry ? ["Bearer sk-native"] : ["Bearer sk-native", "Bearer sk-native", "Bearer sk-ordinary-backup"]);
    expect(loadConfig().providers.native?.apiKey).toBe(noRetry ? "sk-native" : "sk-ordinary-backup");
    if (noRetry) {
      expect(getKeyCooldownUntil("native", "primary")).toBeNull();
      expect(json.error?.code).toBe("rate_limit_exceeded");
      expect(response.headers.get("x-should-retry")).toBe("false");
    } else expect(getKeyCooldownUntil("native", "primary")).not.toBeNull();
  } finally { await server.stop(true); }
});

test("a combo refuses replay after a spent replacement's zero-output stream failure", async () => {
  saveConfig(comboReplayConfig());
  let firstSends = 0;
  let secondSends = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes(COMBO_FIRST_HOST)) {
      firstSends += 1;
      if (firstSends === 1) preHeaderReset();
      const failure = { type: "response.failed", response: {
        id: "resp_failed", object: "response", status: "failed", output: [],
        error: { code: "server_is_overloaded", message: "Server is overloaded" },
      } };
      return new Response(`event: response.failed\ndata: ${JSON.stringify(failure)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (url.includes(COMBO_SECOND_HOST)) {
      secondSends += 1;
      return Response.json({ error: { code: "unexpected_second_target" } }, { status: 400 });
    }
    return originalFetch(input as RequestInfo, init);
  }) as typeof fetch;
  const server = startServer(0);
  try {
    const { response, attempts, json } = await sendWithClientRetries(new URL("/v1/responses", server.url), {
      model: "combo/pair", store: false, stream: true, ...RESPONSES_TURN,
    });
    expect({ firstSends, secondSends, attempts }).toEqual({ firstSends: 2, secondSends: 0, attempts: 1 });
    expect(response.status).toBe(REPLAY_REFUSED_STATUS);
    expect(json.error?.code).toBe(UPSTREAM_RESET_REPLAY_REFUSED_CODE);
    expect(response.headers.get(REPLAY_REFUSAL_NO_RETRY_HEADER)).toBe(REPLAY_REFUSAL_NO_RETRY_VALUE);
  } finally {
    await server.stop(true);
  }
});

test("a combo keeps a spent replacement's zero-output context overflow", async () => {
  saveConfig(comboReplayConfig());
  let firstSends = 0;
  let secondSends = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes(COMBO_FIRST_HOST)) {
      firstSends += 1;
      if (firstSends === 1) preHeaderReset();
      const failure = { type: "response.failed", response: {
        id: "resp_overflow", object: "response", status: "failed", output: [],
        error: { type: "invalid_request_error", code: "context_length_exceeded",
          message: "Input exceeds the model context window." },
      } };
      return new Response(`event: response.failed\ndata: ${JSON.stringify(failure)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (url.includes(COMBO_SECOND_HOST)) {
      secondSends += 1;
      return Response.json({ error: { code: "unexpected_second_target" } }, { status: 400 });
    }
    return originalFetch(input as RequestInfo, init);
  }) as typeof fetch;
  const server = startServer(0);
  try {
    const { response, attempts, json } = await sendWithClientRetries(new URL("/v1/responses", server.url), {
      model: "combo/pair", store: false, stream: true, ...RESPONSES_TURN,
    });
    expect({ firstSends, secondSends, attempts }).toEqual({ firstSends: 2, secondSends: 0, attempts: 1 });
    expect(response.status).toBe(400);
    expect(json.error?.code).toBe("context_length_exceeded");
    expect(JSON.stringify(json)).toContain("Input exceeds the model context window.");
  } finally {
    await server.stop(true);
  }
});

test("the direct path refuses replay after a spent replacement's decrypt failure", async () => {
  const config = parityConfig();
  config.providers.bridged.retryOnReset = {};
  saveConfig(config);
  let upstreamSends = 0;
  const sends = countingUpstream(() => {
    upstreamSends += 1;
    if (upstreamSends === 1) preHeaderReset();
    const failure = { type: "response.failed", response: {
      id: "resp_decrypt_failed", status: "failed",
      error: { type: "server_error", code: "upstream_server_error",
        message: "Encrypted function output content could not be decrypted or decoded." },
    } };
    return new Response(`event: response.failed\ndata: ${JSON.stringify(failure)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  // Canonical key-independent Fernet structure, as in the opaque-blob recovery fixtures.
  const encryptedContent = `${Buffer.concat([
    Buffer.from([0x80]), Buffer.alloc(8), Buffer.alloc(16), Buffer.alloc(16), Buffer.alloc(32),
  ]).toString("base64url")}==`;
  const server = startServer(0);
  try {
    const response = await originalFetch(new URL("/v1/responses", server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "bridged/model", store: false, stream: true,
        input: [
          { type: "function_call", call_id: "call-encrypted-output", name: "browser_capture", arguments: "{}" },
          { type: "function_call_output", call_id: "call-encrypted-output", output: [
            { type: "encrypted_content", encrypted_content: encryptedContent },
            { type: "input_text", text: "visible tool output" },
            { type: "input_image", image_url: "data:image/png;base64,AAAA", detail: "high" },
          ] },
          { role: "user", content: [{ type: "input_text", text: "continue" }] },
        ],
      }),
    });
    expect(sends()).toBe(2);
    expect(response.status).toBe(REPLAY_REFUSED_STATUS);
    expect((await response.json()).error.code).toBe(UPSTREAM_RESET_REPLAY_REFUSED_CODE);
    expect(response.headers.get(REPLAY_REFUSAL_NO_RETRY_HEADER)).toBe(REPLAY_REFUSAL_NO_RETRY_VALUE);
  } finally {
    await server.stop(true);
  }
});

test.each([
  { name: "a context overflow", status: 400, expectedStatus: 400 },
  { name: "a 413", status: 413, expectedStatus: REPLAY_REFUSED_STATUS },
])("a combo never sends a spent replacement's $name to its next target", async ({ status, expectedStatus }) => {
  saveConfig(comboReplayConfig());
  let firstSends = 0;
  let secondSends = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes(COMBO_FIRST_HOST)) {
      firstSends += 1;
      // The first send leaves and resets before any header; the granted replacement is answered.
      if (firstSends === 1) preHeaderReset();
      return new Response(JSON.stringify({ error: {
        message: "context_length_exceeded", type: "invalid_request_error", code: "context_length_exceeded",
      } }), { status, headers: { "content-type": "application/json" } });
    }
    if (url.includes(COMBO_SECOND_HOST)) {
      secondSends += 1;
      return Response.json({
        id: "resp_second", object: "response", status: "completed", model: "model",
        output: [{ type: "message", id: "msg_second", role: "assistant", status: "completed",
          content: [{ type: "output_text", text: "duplicate", annotations: [] }] }],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      });
    }
    return originalFetch(input as RequestInfo, init);
  }) as typeof fetch;
  const server = startServer(0);
  try {
    const { response, attempts } = await sendWithClientRetries(new URL("/v1/responses", server.url), {
      model: "combo/pair", store: false, stream: false, ...RESPONSES_TURN,
    });
    expect({ firstSends, secondSends, attempts }).toEqual({ firstSends: 2, secondSends: 0, attempts: 1 });
    expect(response.status).toBe(expectedStatus);
  } finally {
    await server.stop(true);
  }
});

test.each([
  { provider: "bridged", lane: "native" },
  { provider: "native", lane: "translated" },
])("round 5: $lane Responses projects a header-only 503 after a spent pre-header replacement", async ({ provider }) => {
  const config = parityConfig();
  config.providers[provider]!.retryOnReset = {};
  let sends = 0;
  globalThis.fetch = (async () => {
    if (++sends === 1) preHeaderReset();
    return Response.json({ error: { message: "fixture upstream diagnostic" } }, {
      status: 503, headers: { "x-should-retry": "false", "retry-after": "7" },
    });
  }) as typeof fetch;
  const release = acquireOwnedSpendHome();
  try {
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", body: JSON.stringify({ model: `${provider}/model`, stream: false, store: false, ...RESPONSES_TURN }),
    }), config, { model: "", provider: "" });
    expect(sends).toBe(2);
    expect(response.status).toBe(REPLAY_REFUSED_STATUS);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(response.headers.get("retry-after")).toBeNull();
    expect(await response.json()).toEqual({ error: {
      type: "upstream_error", code: UPSTREAM_RESET_REPLAY_REFUSED_CODE,
      message: CLIENT_ERROR_CONTRACTS.replay_refused,
    } });
  } finally { release(); }
});

test.each([{ abort: false }, { abort: true }])("native Responses keeps the probed post-header refusal when its body fails (caller abort=$abort)", async ({ abort }) => {
  const config = parityConfig();
  config.providers.bridged.retryOnReset = {};
  const caller = new AbortController();
  const code = "upstream_response_refused";
  let sends = 0;
  let rereads = 0;
  const replacement = new Response(new ReadableStream({
    pull(controller) {
      rereads++;
      if (abort) caller.abort(new Error("private cancellation reason"));
      controller.error(new Error("fixture replacement body failed"));
    },
  }, { highWaterMark: 0 }), { status: 503 });
  // The bounded probe's clone can return the verdict even though delivery's later read fails.
  const probe = spyOn(replacement, "clone").mockImplementation(() =>
    Response.json({ error: { code, message: "fixture upstream diagnostic" } }, { status: 503 }));
  globalThis.fetch = (async () => {
    if (++sends === 1) return new Response(new ReadableStream({
      pull() { preHeaderReset(); },
    }), { headers: { "content-type": "text/event-stream" } });
    return replacement;
  }) as typeof fetch;
  const release = acquireOwnedSpendHome();
  try {
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", signal: caller.signal, headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "bridged/model", stream: true, store: false, ...RESPONSES_TURN }),
    }), config, { model: "", provider: "" });
    expect(sends).toBe(2);
    expect(probe).toHaveBeenCalled();
    expect(rereads).toBe(1);
    if (abort) {
      expect(response.status).toBe(499);
      expect(await response.json()).toEqual({ error: {
        type: "client_cancelled", code: "client_cancelled", message: "Client cancelled request",
      } });
    } else {
      expect({
        status: response.status,
        shouldRetry: response.headers.get("x-should-retry"),
        retryAfter: response.headers.get("retry-after"),
        body: await response.json(),
      }).toEqual({
        status: REPLAY_REFUSED_STATUS, shouldRetry: "false", retryAfter: null,
        body: { error: { type: "upstream_error", code, message: CLIENT_ERROR_CONTRACTS.replay_refused } },
      });
      expect(isReplayRefusalResponse(response)).toBe(false);
    }
  } finally { release(); probe.mockRestore(); }
});

test("round 5: direct native Responses SSE projects a coded replacement refusal", async () => {
  const config = parityConfig();
  config.providers.bridged.retryOnReset = {};
  let sends = 0;
  const error = { code: "upstream_response_refused", message: "fixture upstream stream diagnostic" };
  const terminal = { type: "response.failed", response: {
    id: "resp_refused", object: "response", status: "failed", output: [], error, retryable: false,
  } };
  globalThis.fetch = (async () => {
    if (++sends === 1) preHeaderReset();
    return new Response(`event: response.failed\ndata: ${JSON.stringify(terminal)}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;
  const release = acquireOwnedSpendHome();
  try {
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "bridged/model", stream: true, store: false, ...RESPONSES_TURN }),
    }), config, { model: "", provider: "" });
    const body = await response.text();
    expect({ sends, status: response.status }).toEqual({ sends: 2, status: 200 });
    expect(onlyTerminal(body, "response.failed")).toMatchObject({
      response: { status: "failed", output: [], retryable: false,
        error: { code: error.code, message: CLIENT_ERROR_CONTRACTS.replay_refused } },
    });
    expect(body).not.toContain(error.message);
  } finally { release(); }
});

test.each([
  { wire: "messages", rootCode: false },
  { wire: "messages", rootCode: true },
  { wire: "responses", rootCode: false },
])("round 5: native $wire records a coded 429 without another send (root code=$rootCode)", async ({ wire, rootCode }) => {
  forgetApiKeyRotationCursor("native");
  const config = parityConfig();
  config.protocols = { rollout: { managedMessagesNative: true } };
  const provider = config.providers.native!;
  provider.adapter = wire === "messages" ? "anthropic" : "openai-responses";
  provider.retryOn429 = { attempts: 1, intervalMs: 1, respectRetryAfter: false };
  provider.apiKeyPool = [{ id: "primary", key: provider.apiKey! }, { id: "backup", key: "sk-review-backup" }];
  provider.requestPacing = { enabled: true, keySelection: "round-robin", keys: { maxConcurrentRequests: 1 } };
  const paths: string[] = [];
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    paths.push(new URL(request.url).pathname);
    const code = "upstream_response_refused";
    const error = { message: "fixture quota diagnostic" };
    return Response.json(rootCode ? { code, error } : { error: { code, ...error } }, {
      status: 429, headers: { "retry-after": "45" },
    });
  } });
  try {
    provider.baseUrl = new URL("/v1", upstream.url).href;
    provider.noProxy = "127.0.0.1";
    provider.allowPrivateNetwork = true;
    const began = Date.now();
    const release = acquireOwnedSpendHome();
    try {
      saveConfig(config);
      const request = new Request(`http://localhost/v1/${wire}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "native/model", stream: false, store: false, ...(wire === "messages" ? CLAUDE_TURN : RESPONSES_TURN) }),
      });
      const response = await (wire === "messages" ? handleClaudeMessages : handleResponses)(request, config, { model: "", provider: "" });
      const payload = await response.json();
      expect(paths).toEqual([`/v1/${wire}`]);
      expect(response.status).toBe(429);
      expect(response.headers.get("x-should-retry")).toBe("false");
      expect(response.headers.get("retry-after")).toBeNull();
      expect(payload.error).toMatchObject({ code: "upstream_response_refused", message: CLIENT_ERROR_CONTRACTS.replay_refused });
      expect(isReplayRefusalResponse(response)).toBe(false);
      expect(getKeyCooldownUntil("native", "primary")).toBeGreaterThanOrEqual(began + 45_000);
      expect(getKeyCooldownUntil("native", "backup")).toBeNull();
    } finally { release(); }
  } finally { await upstream.stop(true); }
});

test("round 4: a failed native JSON replacement delivers the fixed refusal", async () => {
  const config = parityConfig();
  config.providers.bridged.retryOnReset = {};
  let sends = 0;
  globalThis.fetch = (async () => {
    if (++sends === 1) preHeaderReset();
    return Response.json({
      id: "resp_refused", object: "response", status: "failed", output: [],
      error: { code: "upstream_response_refused", message: "provider-private-detail" },
    }, { headers: { "retry-after": "7" } });
  }) as typeof fetch;
  const release = acquireOwnedSpendHome();
  try {
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "bridged/model", stream: false, store: false, ...RESPONSES_TURN }),
    }), config, { model: "", provider: "" });
    expect(sends).toBe(2);
    expect(await response.json()).toEqual({ error: {
      type: "upstream_error", code: "upstream_response_refused", message: CLIENT_ERROR_CONTRACTS.replay_refused,
    } });
    expect(response.status).toBe(429);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(response.headers.get("retry-after")).toBeNull();
    expect(isReplayRefusalResponse(response)).toBe(false);
  } finally { release(); }
});

test("an upstream refusal code selects fixed Responses output without synthetic provenance", async () => {
  const config = parityConfig();
  saveConfig(config);
  const sends = countingUpstream(() => Response.json({ error: {
    type: "upstream_error", code: "upstream_response_refused", message: "fixture diagnostic",
  } }, { status: 429, headers: { "x-should-retry": "false", "retry-after": "20", "x-fixture": "upstream header" } }));
  const response = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "native/model", ...RESPONSES_TURN }),
  }), config, { model: "", provider: "" });
  expect(sends()).toBe(1);
  expect(response.status).toBe(429);
  expect(await response.json()).toEqual({ error: {
    type: "upstream_error", code: "upstream_response_refused", message: CLIENT_ERROR_CONTRACTS.replay_refused,
  } });
  expect(response.headers.get("retry-after")).toBeNull();
  expect(response.headers.get("x-fixture")).toBeNull();
  expect(response.headers.get("x-should-retry")).toBe("false");
  expect(isReplayRefusalResponse(response)).toBe(false);
});

test("hardening: a no-retry combo 403 is sanitized even with the local scope error type", async () => {
  const config = comboReplayConfig();
  let sends = 0;
  globalThis.fetch = (async () => {
    sends++;
    return Response.json({
      error: { type: "model_not_allowed_for_key", message: "provider-private-detail", model: "private/model" },
      extra: "private extension",
    }, { status: 403, headers: { "x-should-retry": "false" } });
  }) as typeof fetch;
  const release = acquireOwnedSpendHome();
  try {
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", body: JSON.stringify({ model: "combo/pair", stream: false, store: false, ...RESPONSES_TURN }),
    }), config, { model: "", provider: "" });
    expect(sends).toBe(1);
    expect(response.status).toBe(403);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(await response.json()).toEqual({ error: {
      type: "permission_error", code: "permission_denied", message: "The provider denied access to this request.",
    } });
  } finally { release(); }
});

for (const stream of [false, true]) test.each([
  ["upstream_reset_replay_refused", "invalid_request_error"],
  ["upstream_response_refused", "upstream_error"],
])(`translated Messages retains %s with stream=${stream}`, async (code, type) => {
  const terminal = { type: "response.failed", response: {
    id: "resp_refused", status: "failed", output: [], retryable: false,
    error: { type, code, message: "prompt is too long: provider-private-detail" },
  } };
  const sends = countingUpstream(() => new Response(`event: response.failed\ndata: ${JSON.stringify(terminal)}\n\n`, {
    headers: { "content-type": "text/event-stream", "retry-after": "7" },
  }));
  const release = acquireOwnedSpendHome();
  try {
    const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "bridged/model", stream, ...CLAUDE_TURN }),
    }), parityConfig(), { model: "", provider: "" });
    expect(sends()).toBe(1);
    expect(response.status).toBe(stream ? 200 : 429);
    const expected = { type: "error", error: {
      type: "rate_limit_error", code, message: CLIENT_ERROR_CONTRACTS.replay_refused,
    } };
    if (stream) {
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      const [event, data, ...rest] = (await response.text()).trimEnd().split("\n");
      expect(event).toBe("event: error");
      expect(rest).toHaveLength(0);
      expect(data).toStartWith("data: ");
      expect(JSON.parse(data!.slice("data: ".length))).toEqual({ ...expected, retryable: false });
    } else {
      expect(response.headers.get("x-should-retry")).toBe("false");
      expect(response.headers.get("retry-after")).toBeNull();
      expect(sdkWouldRetry(response)).toBe(false);
      expect(isReplayRefusalResponse(response)).toBe(false);
      expect(await response.json()).toEqual(expected);
    }
  } finally { release(); }
});

test.each(["deadline", "cancel", "cancel after deadline", "upstream directive", "upstream code"] as const)("hardening: native Messages passthrough settles %s after one send", async mode => {
  const config = parityConfig();
  config.claudeCode = { anthropicBaseUrl: `https://${UPSTREAM_HOST}` };
  config.connectTimeoutMs = 20;
  const caller = new AbortController();
  let sends = 0;
  globalThis.fetch = (async (_input, init) => {
    sends++;
    if (mode === "upstream directive") {
      return Response.json({ type: "error", error: { type: "overloaded_error", message: "provider-private-detail" } }, {
        status: 529, headers: { "x-should-retry": "false", "retry-after": "15", "anthropic-ratelimit-requests-remaining": "3" },
      });
    }
    if (mode === "upstream code") {
      return Response.json({ type: "error", error: {
        type: "overloaded_error", code: "upstream_response_refused", message: "provider-private-detail",
      } }, { status: 503, headers: { "retry-after": "15", "anthropic-ratelimit-requests-remaining": "3" } });
    }
    const signal = init!.signal!;
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        if (mode === "cancel after deadline") caller.abort(new Error("private cancellation reason"));
        reject(signal.reason);
      }, { once: true });
      if (mode === "cancel") caller.abort(new Error("private cancellation reason"));
    });
  }) as typeof fetch;
  const response = await handleClaudeMessages(new Request("http://localhost/v1/messages", {
    method: "POST", signal: caller.signal,
    headers: { "content-type": "application/json", "x-api-key": "sk-ant-test" },
    body: JSON.stringify({ model: "claude-test", ...CLAUDE_TURN }),
  }), config, { model: "", provider: "" });
  expect(sends).toBe(1);
  const body = await response.json();
  if (mode === "cancel" || mode === "cancel after deadline") {
    expect(response.status).toBe(499);
    expect(body.error.message).toBe("client closed request during anthropic passthrough");
    return;
  }
  expect(response.headers.get("x-should-retry")).toBe("false");
  expect(response.headers.get("retry-after")).toBeNull();
  if (mode === "deadline" || mode === "upstream code") {
    expect(response.status).toBe(429);
    expect(body).toEqual({ type: "error", error: {
      type: "rate_limit_error", code: mode === "deadline" ? UPSTREAM_RESET_REPLAY_REFUSED_CODE : "upstream_response_refused",
      message: CLIENT_ERROR_CONTRACTS.replay_refused,
    } });
  } else {
    expect(response.status).toBe(529);
    expect(response.headers.get("anthropic-ratelimit-requests-remaining")).toBe("3");
    expect(body).toEqual({ type: "error", error: { type: "overloaded_error", message: "The provider is temporarily unavailable; retry later." } });
  }
});

test("hardening: a combo relays a terminal retryable-false failure without hopping", async () => {
  const config = comboReplayConfig();
  let firstSends = 0;
  let secondSends = 0;
  const error = { code: "upstream_server_error", message: "provider-private-detail" };
  const terminal = { type: "response.failed", response: {
    id: "resp_hardening", object: "response", status: "failed", output: [], error, retryable: false,
  } };
  globalThis.fetch = (async input => {
    if (String(input).includes(COMBO_SECOND_HOST)) {
      secondSends++;
      return Response.json({ error: { code: "unexpected_second_target" } }, { status: 400 });
    }
    firstSends++;
    return new Response(`event: response.failed
data: ${JSON.stringify(terminal)}

`, {
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;
  const release = acquireOwnedSpendHome();
  try {
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", body: JSON.stringify({ model: "combo/pair", stream: true, store: false, ...RESPONSES_TURN }),
    }), config, { model: "", provider: "" });
    const body = await response.text();
    expect({ firstSends, secondSends, status: response.status }).toEqual({ firstSends: 1, secondSends: 0, status: 200 });
    expect(onlyTerminal(body, "response.failed")).toMatchObject({
      response: { status: "failed", output: [], retryable: false,
        error: { code: error.code, message: "Upstream reported a non-replayable failed completion." } },
    });
    expect(body).not.toContain(error.message);
  } finally { release(); }
});

test.each([
  { model: "bridged/model", event: "response.completed", scenario: "flat-incomplete-veto" },
  { model: "bridged/model", event: "response.completed", scenario: "standalone-root-code" },
  { model: "bridged/model", event: "response.completed", scenario: "standalone-snapshot-code" },
  { model: "bridged/model", event: "response.completed", scenario: "event-string-error" },
  { model: "bridged/model", event: "response.completed", scenario: "response-string-error" },
  { model: "bridged/model", event: "response.incomplete", scenario: "string-last-error" },
  { model: "bridged/model", event: "response.completed", scenario: "empty-error" },
  { model: "bridged/model", event: "response.completed", scenario: "refusal" },
  { model: "bridged/model", event: "response.completed", scenario: "veto" },
  { model: "bridged/model", event: "response.completed", scenario: "root-code" },
  { model: "bridged/model", event: "response.completed", scenario: "cause-code" },
  { model: "bridged/model", event: "response.completed", scenario: "cause-veto" },
  { model: "bridged/model", event: "response.incomplete", scenario: "refusal" },
  { model: "bridged/model", event: "response.completed", scenario: "success" },
  { model: "combo/pair", event: "response.completed", scenario: "refusal" },
  { model: "combo/pair", event: "response.incomplete", scenario: "veto" },
  { model: "combo/pair", event: "response.completed", scenario: "success" },
])("$model projects $event with $scenario", async ({ model, event, scenario }) => {
  const config = model === "combo/pair" ? comboReplayConfig() : parityConfig();
  const diagnostic = "fixture upstream terminal diagnostic";
  const code = "fixture_provider_failure";
  const refusalCode = "upstream_response_refused";
  const terminal = {
    type: event,
    ...(scenario === "flat-incomplete-veto" ? { incomplete_details: { retryable: false, message: diagnostic } } : {}),
    ...(scenario === "standalone-root-code" ? { code: refusalCode, message: diagnostic } : {}),
    ...(scenario === "root-code" ? { code: refusalCode } : {}),
    ...(scenario === "event-string-error" ? { retryable: false, error: diagnostic } : {}),
    response: {
      id: "resp_terminal", object: "response", output: [],
      status: event === "response.incomplete" ? "incomplete" : "completed",
      ...(scenario === "success" && { error: null, last_error: null }),
      ...(scenario === "empty-error" && { error: {}, retryable: false }),
      ...(scenario === "response-string-error" && { error: diagnostic, retryable: false }),
      ...(scenario === "string-last-error" && { last_error: diagnostic, retryable: false }),
      ...(scenario === "standalone-snapshot-code" && { code: refusalCode, message: diagnostic }),
      ...(["veto", "flat-incomplete-veto"].includes(scenario) && { error: { code, message: diagnostic, retryable: scenario === "veto" ? false : undefined } }),
      ...(["root-code", "cause-code", "cause-veto"].includes(scenario) && {
        error: { code, message: diagnostic, cause: scenario === "cause-code" ? { code: refusalCode }
          : scenario === "cause-veto" ? { retryable: false } : undefined },
      }),
      ...(scenario === "refusal" && {
        error: { code, message: diagnostic },
        last_error: { code: refusalCode, message: diagnostic },
      }),
    },
  };
  let sends = 0;
  globalThis.fetch = (async () => {
    sends++;
    return new Response(`event: ${event}\ndata: ${JSON.stringify(terminal)}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  }) as typeof fetch;
  const release = acquireOwnedSpendHome();
  try {
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, stream: true, store: false, ...RESPONSES_TURN }),
    }), config, { model: "", provider: "" });
    const body = await response.text();
    expect({ sends, status: response.status }).toEqual({ sends: 1, status: 200 });
    const observed = onlyTerminal(body, event);
    if (scenario === "success" || scenario === "empty-error") {
      expect(observed).toEqual(terminal);
    } else {
      const error = scenario === "refusal" || scenario.endsWith("-code")
        ? { code: refusalCode, message: CLIENT_ERROR_CONTRACTS.replay_refused }
        : { ...(["veto", "flat-incomplete-veto"].includes(scenario) && { code }), message: "Upstream reported a non-replayable failed completion." };
      expect(observed).toMatchObject({
        response: { status: terminal.response.status, retryable: false, error, last_error: error },
      });
      expect(body).not.toContain(diagnostic);
    }
  } finally { release(); }
});

test.each([{ code: "upstream_response_refused" }, { retryable: false }])(
  "Combo preflight keeps a zero-output nested replay veto on its first target (%j)", async cause => {
    const config = comboReplayConfig();
    const diagnostic = "fixture nested-veto upstream diagnostic";
    const terminal = { type: "response.failed", response: {
      id: "resp_nested_veto", object: "response", status: "failed", output: [],
      error: { code: "server_is_overloaded", message: diagnostic, cause },
    } };
    const sends: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL(input.url);
      sends.push(url.hostname);
      return new Response(`event: response.failed\ndata: ${JSON.stringify(terminal)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;
    const release = acquireOwnedSpendHome();
    try {
      const response = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "combo/pair", stream: true, store: false, ...RESPONSES_TURN }),
      }), config, { model: "", provider: "" });
      const body = await response.text();
      expect(sends).toEqual([COMBO_FIRST_HOST]);
      expect(response.status).toBe(200);
      expect(onlyTerminal(body, "response.failed").response).toMatchObject({
        retryable: false,
        ...("code" in cause ? { error: { code: cause.code, message: CLIENT_ERROR_CONTRACTS.replay_refused } } : {}),
      });
      expect(body).not.toContain(diagnostic);
    } finally { release(); }
  },
);

const projectionCases = ["first/model", "combo/pair"].flatMap(model =>
  [true, false].flatMap(stream =>
    ["failed", "completed", "incomplete"].flatMap(status =>
      ["coded", "nested veto"].map(verdict => ({ model, stream, status, verdict })))));
const projectionControls = ["first/model", "combo/pair"].flatMap(model =>
  [true, false].flatMap(stream => [
    { model, stream, status: "completed", verdict: "clean" },
    { model, stream, status: "completed", verdict: "boolean only" },
    { model, stream, status: "incomplete", verdict: "token limit" },
    { model, stream, status: "failed", verdict: "ordinary failure" },
  ]));

test.each([...projectionCases, ...projectionControls])(
  "native terminal projection %j",
  async ({ model, stream, status, verdict }) => {
    const coded = verdict === "coded";
    const veto = coded || verdict === "nested veto";
    const diagnostic = "fixture projection diagnostic";
    const code = coded ? UPSTREAM_RESET_REPLAY_REFUSED_CODE : "invalid_value";
    const error = { code, type: "invalid_request_error", message: diagnostic,
      ...(verdict === "nested veto" ? { cause: { retryable: false } } : {}) };
    const type = `response.${status}`;
    const safeReason = status === "incomplete" && coded ? "content_filter"
      : status === "completed" && coded ? code
      : status === "failed" && coded ? "max_output_tokens" : undefined;
    const snapshot = {
      id: "resp_projection", object: "response", status, output: [],
      ...(veto ? { error, last_error: error, detail: diagnostic, incomplete_details: {
        reason: safeReason === "max_output_tokens" ? "max_tokens" : safeReason ?? diagnostic,
      } } : {}),
      ...(verdict === "ordinary failure" ? { error } : {}),
      ...(verdict === "boolean only" ? { retryable: false } : {}),
      ...(verdict === "token limit" ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
    };
    let sends = 0;
    globalThis.fetch = (async () => {
      sends++;
      const output = !veto && stream
        ? 'data: {"type":"response.output_text.delta","delta":"visible fixture"}\n\n' : "";
      return new Response(`${output}event: ${type}\ndata: ${JSON.stringify({ type, response: snapshot, ...(veto && { detail: diagnostic, incomplete_details: { reason: diagnostic } }) })}\n\n`, {
        headers: { "content-type": "text/event-stream", "retry-after": "60" },
      });
    }) as typeof fetch;
    const config = comboReplayConfig();
    for (const provider of Object.values(config.providers)) Object.assign(provider, {
      baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward",
      codexAccountMode: "direct", upstreamWebsocket: false,
    });
    const release = acquireOwnedSpendHome();
    try {
      const response = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-type": "application/json", authorization: "Bearer fixture-forward-token" },
        body: JSON.stringify({ model, stream, store: false, ...RESPONSES_TURN }),
      }), config, { model: "", provider: "" });
      const body = await response.text();
      const projected = stream
        ? onlyTerminal(body, type).response
        : JSON.parse(body);
      expect(sends).toBe(1);
      if (!veto) {
        if (verdict === "ordinary failure") expect(projected.error).toMatchObject({ code, message: diagnostic });
        else expect(projected).toMatchObject(snapshot);
        expect(response.headers.get("x-should-retry")).not.toBe("false");
        return;
      }
      expect(projected?.incomplete_details?.reason).toBe(safeReason);
      const safeError = { code, message: coded ? REPLAY_REFUSAL_MESSAGE : "Upstream reported a non-replayable failed completion." };
      expect({
        errors: [projected?.error, projected?.last_error],
        retryable: projected?.retryable,
        diagnostic: body.includes(diagnostic),
        status: response.status,
        retry: stream ? undefined : response.headers.get("x-should-retry"),
        retryAfter: stream ? undefined : response.headers.get("retry-after"),
      }).toMatchObject({
        errors: [safeError, safeError], retryable: false, diagnostic: false,
        status: stream ? 200 : coded ? 429 : status === "completed" ? 400 : 200,
        retry: stream ? undefined : "false",
        retryAfter: stream ? undefined : null,
      });
    } finally { release(); }
  },
);

test("completed native JSON refusal wins before Combo tool validation", async () => {
  const code = "upstream_response_refused";
  const hosts: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    hosts.push(new URL(input instanceof Request ? input.url : input).hostname);
    return Response.json({ id: "resp_refused_json", object: "response", status: "completed", code, output: [] });
  }) as typeof fetch;
  const release = acquireOwnedSpendHome();
  try {
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "combo/pair", stream: false, ...RESPONSES_TURN,
        tool_choice: "required", tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }] }),
    }), comboReplayConfig(), { model: "", provider: "" });
    expect(hosts).toEqual([COMBO_FIRST_HOST]);
    expect(response.status).toBe(429);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(await response.json()).toMatchObject({ error: { code, message: REPLAY_REFUSAL_MESSAGE } });
    const followUp = { previous_response_id: "resp_refused_json", input: [] };
    expandPreviousResponseInput(followUp, undefined, null);
    expect(previousResponseReplayFailure(followUp)?.reason).toBe("missing");
  } finally { release(); }
});

test.each([
  ["completed with a vetoed error", { status: "completed", error: { message: "fixture diagnostic", cause: { retryable: false } } }, {}, true],
  ["incomplete with a vetoed reason", { status: "incomplete", incomplete_details: { reason: "content_filter", retryable: false, detail: "fixture diagnostic" } }, {}, true],
  // The veto arrives only as the upstream's no-retry header, and no tool is required.
  ["failed with only a no-retry header", { status: "failed", error: { code: "server_error", message: "fixture diagnostic" } }, { "x-should-retry": "false" }, false],
] as const)("native JSON %s and no refusal code stays on the first Combo target", async (_name, terminal, vetoHeaders, requireTool) => {
  const hosts: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    hosts.push(new URL(input instanceof Request ? input.url : input).hostname);
    return Response.json({ id: "resp_vetoed_json", object: "response", output: [], ...terminal }, { headers: { "retry-after": "60", ...vetoHeaders } });
  }) as typeof fetch;
  const release = acquireOwnedSpendHome();
  try {
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "combo/pair", stream: false, ...RESPONSES_TURN,
        ...(requireTool ? { tool_choice: "required", tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }] } : {}) }),
    }), comboReplayConfig(), { model: "", provider: "" });
    const body = await response.text();
    expect(hosts).toEqual([COMBO_FIRST_HOST]);
    expect(response.headers.get("x-should-retry")).toBe("false");
    expect(response.headers.get("retry-after")).toBeNull();
    expect(body).not.toContain("fixture diagnostic");
    expect(JSON.parse(body)).toMatchObject({ retryable: false, error: { message: "Upstream reported a non-replayable failed completion." } });
    const followUp = { previous_response_id: "resp_vetoed_json", input: [] };
    expandPreviousResponseInput(followUp, undefined, null);
    expect(previousResponseReplayFailure(followUp)?.reason).toBe("missing");
  } finally { release(); }
});

test.each([
  ["a no-retry header", {}, { "x-should-retry": "false" }],
  ["a body veto", { retryable: false }, {}],
] as const)("a clean completion with %s that misses a required tool stays on the first Combo target", async (_name, veto, vetoHeaders) => {
  const hosts: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    hosts.push(new URL(input instanceof Request ? input.url : input).hostname);
    return Response.json({ id: "resp_clean_veto", object: "response", status: "completed", output: [], ...veto }, { headers: vetoHeaders });
  }) as typeof fetch;
  const release = acquireOwnedSpendHome();
  try {
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "combo/pair", stream: false, ...RESPONSES_TURN,
        tool_choice: "required", tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }] }),
    }), comboReplayConfig(), { model: "", provider: "" });
    await response.text();
    expect(hosts).toEqual([COMBO_FIRST_HOST]);
    expect(response.headers.get("x-should-retry")).toBe("false");
  } finally { release(); }
});

test("a vetoed bounded JSON answer reaches a streaming client as its terminal event", async () => {
  const req = new Request("http://127.0.0.1:10100/v1/responses");
  const vetoed = { id: "resp_vetoed_sse", object: "response", status: "incomplete", output: [],
    incomplete_details: { reason: "content_filter", retryable: false, detail: "fixture diagnostic" } };
  const remembered: unknown[] = [];
  const native = {
    upstreamResponse: Response.json(vetoed, { headers: { "retry-after": "60" } }), upstream: new AbortController(), request: req, connectMs: 1,
    imageGenCallAliases: new Map(), selfNamedNamespaceScrubAuthorization: new Set(), authorizedBareNamespaceToolAliases: new Map(),
    routedCustomToolNames: new Set(), routedCustomToolRepairNames: new Set(), declaredWireToolNames: new Set(),
    routedToolSearchNames: new Set(), functionRepairSchemas: new Map(), declaredNamelessClientCallTypes: new Set(),
    providerExecutedCallTypes: new Set(), declaredBareWireToolNames: new Set(), undeclaredToolGuardActive: false,
    rememberPassthroughResponse: true, rememberPassthroughResponseChecked: (value: unknown) => { remembered.push(value); },
    normalizeFunctionCompletionJson: (value: string) => value, outboundRequestBody: "{}",
  };
  const result = await deliverPassthroughResponse(
    { req, config: { providers: {}, streamMode: "auto" }, logCtx: {}, options: {} } as any,
    { authCtx: { kind: "none" } } as any,
    { parsed: { stream: false, modelId: "fixture", _rawBody: {} }, clientRequestedStream: true, translatorBudget: createTranslatorBudget(),
      route: { provider: { adapter: "openai-responses" }, providerName: "fixture", modelId: "fixture", staticPolicy: { model: { responsesUpstreamStreaming: false } } } } as any,
    { requestBindings: new Map() } as any,
    {} as any,
    { plaintextV2AgentMessageToolNames: new Set(), plaintextV2AgentMessageAliasedToolNames: new Set(), routedMuseToolNameAliases: new Map(),
      routedNamespaceToolAliases: new Map(), commitReasoningReplayServingRoute: () => {}, recordTerminalOutcomes: false } as any,
    native as any,
  );
  expect(result.headers.get("content-type")).toContain("text/event-stream");
  expect(result.headers.get("x-should-retry")).toBe("false");
  expect(result.headers.get("retry-after")).toBeNull();
  expect(isNonReplayableResponse(result)).toBe(true);
  const body = await result.text();
  expect(body).not.toContain("fixture diagnostic");
  const terminal = body.split("\n").filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)))
    .find(event => event.type === "response.incomplete");
  expect(terminal?.response).toMatchObject({ status: "incomplete", retryable: false,
    error: { message: "Upstream reported a non-replayable failed completion." } });
  expect(remembered).toEqual([]);
});

const IMAGE_ITEM = { id: "ig_veto", type: "image_generation_call", status: "failed", result: null };
const CODEX_FORWARD = { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex" };
const sseFrames = (...events: unknown[]) => events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("") + "data: [DONE]\n\n";

/** Deliver one upstream answer the way the passthrough does, then judge it as a Combo would. */
async function deliverVetoed(input: {
  body: string; contentType: string; vetoHeader?: boolean; clientRequestedStream?: boolean; comboAttempt?: boolean;
  provider?: Record<string, unknown>; localImageClient?: boolean; staticModel?: Record<string, unknown>;
  plaintextV2?: boolean; rawBody?: Record<string, unknown>;
}) {
  const req = new Request("http://127.0.0.1:10100/v1/responses", { headers: input.localImageClient ? { originator: "Codex Desktop" } : {} });
  const native = {
    upstreamResponse: new Response(input.body, { headers: { "content-type": input.contentType, ...(input.vetoHeader ? { "x-should-retry": "false" } : {}) } }),
    upstream: new AbortController(), request: req, connectMs: 1,
    imageGenCallAliases: new Map(), selfNamedNamespaceScrubAuthorization: new Set(), authorizedBareNamespaceToolAliases: new Map(),
    routedCustomToolNames: new Set(), routedCustomToolRepairNames: new Set(), declaredWireToolNames: new Set(),
    routedToolSearchNames: new Set(), functionRepairSchemas: new Map(), declaredNamelessClientCallTypes: new Set(),
    providerExecutedCallTypes: new Set(), declaredBareWireToolNames: new Set(), undeclaredToolGuardActive: false,
    rememberPassthroughResponse: true, rememberPassthroughResponseChecked: () => {},
    normalizeFunctionCompletionJson: (value: string) => value, outboundRequestBody: "{}",
  };
  const response = await deliverPassthroughResponse(
    { req, config: { providers: {}, streamMode: "auto" }, logCtx: {},
      options: { comboAttempt: input.comboAttempt === true, admission: { kind: "loopback", source: "loopback" } } } as any,
    { authCtx: { kind: "none" } } as any,
    { parsed: { stream: false, modelId: "fixture", _rawBody: input.rawBody ?? {} }, clientRequestedStream: input.clientRequestedStream === true,
      translatorBudget: createTranslatorBudget(),
      route: { provider: input.provider ?? { adapter: "openai-responses" }, providerName: "fixture", modelId: "fixture",
        staticPolicy: { model: input.staticModel ?? {} } } } as any,
    { requestBindings: new Map() } as any,
    {} as any,
    { plaintextV2AgentMessageToolNames: new Set(input.plaintextV2 ? ["synthetic_agent"] : []), plaintextV2AgentMessageAliasedToolNames: new Set(),
      routedMuseToolNameAliases: new Map(), routedNamespaceToolAliases: new Map(), commitReasoningReplayServingRoute: () => {},
      recordTerminalOutcomes: false } as any,
    native as any,
  );
  const status = response.status;
  const retry = response.headers.get("x-should-retry");
  const failure = await consumeComboFailure(response);
  return { status, retry, nonReplayable: failure.nonReplayable };
}

describe("a vetoed answer stays non-replayable through every local delivery error", () => {
  const created = { type: "response.created", response: { id: "resp_veto", object: "response", status: "in_progress", output: [] } };
  const completed = (output: unknown[], extra: Record<string, unknown> = {}) =>
    ({ type: "response.completed", response: { id: "resp_veto", object: "response", status: "completed", output, ...extra } });
  const requiredTool = { tool_choice: "required", tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }] };

  test("buffered SSE without a terminal keeps a header veto", async () => {
    expect(await deliverVetoed({ provider: CODEX_FORWARD, contentType: "text/event-stream", vetoHeader: true, body: sseFrames(created) }))
      .toMatchObject({ status: 502, retry: "false", nonReplayable: true });
  });

  test("buffered SSE clean completion that misses a required tool keeps a body veto", async () => {
    expect(await deliverVetoed({ provider: CODEX_FORWARD, contentType: "text/event-stream", comboAttempt: true, rawBody: requiredTool,
      body: sseFrames(created, completed([], { retryable: false })) }))
      .toMatchObject({ retry: "false", nonReplayable: true });
  });

  test("buffered SSE hosted-image display overflow keeps a header veto", async () => {
    expect(await deliverVetoed({ provider: CODEX_FORWARD, contentType: "text/event-stream", comboAttempt: true, localImageClient: true, vetoHeader: true,
      body: sseFrames(created, completed(Array.from({ length: 129 }, (_, i) => ({ ...IMAGE_ITEM, id: "ig_veto_" + i })))) }))
      .toMatchObject({ status: 502, retry: "false", nonReplayable: true });
  });

  test("native JSON hosted-image display overflow keeps a header veto", async () => {
    expect(await deliverVetoed({ contentType: "application/json", localImageClient: true, vetoHeader: true,
      body: JSON.stringify(completed(Array.from({ length: 129 }, (_, i) => ({ ...IMAGE_ITEM, id: "ig_veto_" + i }))).response) }))
      .toMatchObject({ status: 502, retry: "false", nonReplayable: true });
  });

  test("native JSON over the synthesized SSE item limit keeps a header veto", async () => {
    const message = (i: number) => ({ id: "msg_veto_" + i, type: "message", role: "assistant", status: "completed", content: [] });
    expect(await deliverVetoed({ contentType: "application/json", vetoHeader: true, clientRequestedStream: true,
      staticModel: { responsesUpstreamStreaming: false },
      body: JSON.stringify(completed(Array.from({ length: 10_001 }, (_, i) => message(i))).response) }))
      .toMatchObject({ status: 502, retry: "false", nonReplayable: true });
  });

  test("plaintext V2 answer with an unsupported content type keeps a header veto", async () => {
    expect(await deliverVetoed({ contentType: "text/plain", vetoHeader: true, plaintextV2: true, body: "plain text" }))
      .toMatchObject({ status: 502, retry: "false", nonReplayable: true });
  });
});

const sparseReplayCases = ["bare code", "bare veto", "flat incomplete", "nested incomplete"].flatMap(kind =>
  ["first/model", "combo/pair"].flatMap(model => [true, false].map(stream => ({ kind, model, stream }))));

test.each(sparseReplayCases)("sparse native replay verdict %j", async ({ kind, model, stream }) => {
  const bare = kind.startsWith("bare");
  const coded = kind === "bare code";
  const code = "upstream_response_refused";
  const diagnostic = "fixture diagnostic";
  const details = { reason: "content_filter", retryable: false, detail: diagnostic };
  const frame = bare
    ? { type: "error", error: { message: diagnostic, ...(coded && { code: "server_is_overloaded" }), cause: coded ? { code } : { retryable: false } } }
    : { type: "response.incomplete", ...(kind === "flat incomplete" ? { incomplete_details: details } : {}),
      response: { id: "resp_incomplete", object: "response", status: "incomplete", output: [],
        ...(kind === "nested incomplete" ? { incomplete_details: details } : {}) } };
  let sends = 0;
  globalThis.fetch = (async () => {
    sends++;
    return new Response(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`, {
      headers: { "content-type": "text/event-stream", "retry-after": "60" },
    });
  }) as typeof fetch;
  const config = comboReplayConfig();
  for (const provider of Object.values(config.providers)) Object.assign(provider, {
    baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward",
    codexAccountMode: "direct", upstreamWebsocket: false,
  });
  const log: RequestLogContext = { model: "", provider: "" };
  const release = acquireOwnedSpendHome();
  try {
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer fixture-forward-token" },
      body: JSON.stringify({ model, stream, store: false, ...RESPONSES_TURN }),
    }), config, log);
    const body = await response.text();
    expect(sends).toBe(1);
    expect(body).not.toContain(diagnostic);
    let snapshot;
    if (stream) {
      snapshot = onlyTerminal(body, bare ? "response.failed" : "response.incomplete").response;
    } else {
      snapshot = JSON.parse(body);
      expect(response.headers.get("x-should-retry")).toBe("false");
      expect(response.headers.get("retry-after")).toBeNull();
    }
    expect(response.status).toBe(stream ? 200 : coded ? 429 : bare ? 502 : 200);
    expect(snapshot.retryable).toBe(false);
    expect(snapshot.error).toEqual(snapshot.last_error);
    expect(snapshot.error.message).toBe(coded ? REPLAY_REFUSAL_MESSAGE : "Upstream reported a non-replayable failed completion.");
    if (coded) {
      expect(snapshot.error.code).toBe(code);
      if (!stream && model === "first/model") expect(log).toMatchObject({ terminalHttpStatus: 503, upstreamErrorCode: "server_is_overloaded" });
    }
    if (!bare) expect(snapshot.incomplete_details).toEqual({ reason: "content_filter" });
  } finally { release(); }
});
