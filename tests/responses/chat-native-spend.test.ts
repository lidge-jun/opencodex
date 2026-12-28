import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { flushNativeMainStartupReleases } from "../../src/codex/native-profile-startup";
import { startServer } from "../../src/server";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { OPENAI_PROVIDER_TIER_VERSION } from "../../src/types";
import { DEFAULT_SUBAGENT_MODELS, SUBAGENT_MODELS_VERSION } from "../../src/config/subagent-models";
import { spendLedgerOwnerSnapshot } from "../../src/lib/spend-ledger-owner";
import { flushWindowsSecretAclReapsBeforeRemoval } from "../../src/lib/windows-secret-acl";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { resetProviderRequestPacingForTest } from "../../src/providers/request-pacing";
import { estimateTokens } from "../../src/lib/token-estimate";
import { getRequestLogEntries } from "../../src/server/request-log";
import * as stateStores from "../../src/lib/state-store-registrations";
import { translatorAggregateCurrentBytesForTests } from "../../src/lib/translator-budget";
import { configureSharedSpendLedger, spendPolicyFromConfig } from "../../src/lib/spend-reservation-ledger";
import { clearKeyCooldowns } from "../../src/providers/key-failover";
import { listWorkflowBudgetEvents, resetWorkflowBudgetsForTest, workflowBudgetSnapshot } from "../../src/lib/workflow-budget";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import * as proxyEnv from "../../src/lib/proxy-env";
import { consumeComboFailure } from "../../src/server/responses/core-combo-failure";
import { workflowRefusalResponse } from "../../src/server/workflow-refusal";
import { setTransientRetryBaseDelayMsForTests } from "../../src/lib/upstream-retry";

let previousHome: string | undefined;
let testDir = "";
let isolatedCodexHome: IsolatedCodexHome | null = null;
let activeServer: ReturnType<typeof startServer> | undefined;
let activeUpstream: ReturnType<typeof Bun.serve> | undefined;
let activeRawUpstream: ReturnType<typeof createServer> | undefined;
let stopping: Promise<void> | undefined;
function stopFixtureServers(): Promise<void> {
  // A timed-out body and its afterEach join one owner instead of racing two stops.
  return stopping ??= (async () => {
    try { await activeServer?.stop(true); }
    finally {
      await activeUpstream?.stop(true);
      if (activeRawUpstream) {
        const raw = activeRawUpstream;
        await new Promise<void>(resolve => raw.close(() => resolve()));
      }
    }
  })();
}
beforeEach(() => {
  setTransientRetryBaseDelayMsForTests(10); // retry counts and order are the subject, not the backoff length
  clearKeyCooldowns();
  activeServer = undefined;
  activeUpstream = undefined;
  activeRawUpstream = undefined;
  stopping = undefined;
  previousHome = process.env.OPENCODEX_HOME;
  isolatedCodexHome = installIsolatedCodexHome("ocx-chat-spend-");
  testDir = mkdtempSync(join(tmpdir(), "ocx-chat-spend-"));
  process.env.OPENCODEX_HOME = testDir;
});
afterEach(async () => {
  setTransientRetryBaseDelayMsForTests(null);
  await stopFixtureServers();
  // Stop background owners before removing the home they can still harden/open.
  await flushNativeMainStartupReleases();
  await flushConfigDirHardeningForTests();
  // A caller-facing ACL timeout is not evidence that its child released the path.
  await flushWindowsSecretAclReapsBeforeRemoval(testDir);
  if (isolatedCodexHome) await flushWindowsSecretAclReapsBeforeRemoval(isolatedCodexHome.path);
  expect(spendLedgerOwnerSnapshot().ownership).toBe("unheld");
  resetProviderRequestPacingForTest();
  clearKeyCooldowns();
  resetWorkflowBudgetsForTest();
  clearComboSelectionState(); clearComboTargetCooldowns();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  isolatedCodexHome?.restore();
  isolatedCodexHome = null;
  if (testDir) removeTreeWithRetry(testDir);
});

function mockChatUpstreamCapturing() {
  const captured: Array<Record<string, unknown>> = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (!url.pathname.endsWith("/chat/completions")) {
        return Response.json({ error: { message: `unexpected path ${url.pathname}` } }, { status: 404 });
      }
      try { captured.push(await req.json() as Record<string, unknown>); } catch { /* keep streaming */ }
      const frames = [
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "Hello" } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: " from mock" } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 3 } })}\n\n`,
        "data: [DONE]\n\n",
      ];
      return new Response(frames.join(""), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  activeUpstream = server;
  return { server, captured };
}

function mockConfig(baseUrl: string, providerOverrides: Partial<OcxProviderConfig> = {}): OcxConfig {
  return {
    port: 0,
    // A current config keeps these wire tests out of unrelated first-upgrade writes.
    openaiProviderTierVersion: OPENAI_PROVIDER_TIER_VERSION,
    subagentModelsVersion: SUBAGENT_MODELS_VERSION,
    subagentModels: [...DEFAULT_SUBAGENT_MODELS],
    // Provider wire tests do not sync a native Codex installation.
    clientIntegrations: { codex: false },
    defaultProvider: "mock",
    providers: {
      mock: {
        adapter: "openai-chat",
        baseUrl,
        apiKey: "k",
        allowPrivateNetwork: true,
        ...providerOverrides,
      },
    },
  } as OcxConfig;
}

function pinLoopbackUpstream() {
  const direct = proxyEnv.configuredOutboundFetch;
  const origin = activeUpstream!.url.origin;
  const outbound = spyOn(proxyEnv, "configuredOutboundFetch").mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== origin) throw new Error("unexpected fixture outbound destination");
    return direct(input, { ...init, proxy: false } as proxyEnv.ProxyCapableRequestInit);
  });
  return {
    fetch: (input: RequestInfo | URL, init?: RequestInit) => direct(input, { ...init, proxy: false } as proxyEnv.ProxyCapableRequestInit),
    restore: () => outbound.mockRestore(),
  };
}

for (const enforced of [false, true]) for (const combo of [false, true]) {
  test(`native Chat workflow admissions count each retry once (spend=${enforced}, combo=${combo})`, async () => {
    let sends = 0, backupSends = 0;
    activeUpstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
      sends++;
      if (new URL(req.url).pathname.startsWith("/backup/")) backupSends++;
      return Response.json({ error: { message: "temporary fixture refusal" } }, { status: 503, headers: { "retry-after": "0" } });
    } });
    const transport = pinLoopbackUpstream();
    try {
      const config = mockConfig(new URL("/v1", activeUpstream.url).href, { transientRetryOn5xx: { attempts: 3 }, liveModels: false, models: ["test-model"] });
      config.workflowBudget = { maxPhysicalSends: 2 };
      if (enforced) config.spend = { pool: { maxTokens: 100_000 } };
      if (combo) {
        config.protocols = { rollout: { nativeChatCombos: true } };
        config.providers.backup = { ...config.providers.mock!, baseUrl: new URL("/backup/v1", activeUpstream.url).href };
        config.combos = { fixture: { strategy: "failover", targets: [{ provider: "mock", model: "test-model" }, { provider: "backup", model: "test-model" }] } };
      }
      saveConfig(config);
      activeServer = startServer(0);
      const response = await transport.fetch(new URL("/v1/chat/completions", activeServer.url), {
        method: "POST", headers: { "content-type": "application/json", "x-codex-parent-thread-id": "native-count-root" },
        body: JSON.stringify({ model: combo ? "combo/fixture" : "mock/test-model", messages: [{ role: "user", content: "fixture" }], max_tokens: 1 }),
      });
      const body = await response.json();
      expect(sends).toBe(2);
      expect(backupSends).toBe(0);
      expect(workflowBudgetSnapshot("native-count-root")?.sends).toBe(2);
      expect(listWorkflowBudgetEvents().filter(event => event.reason === "workflow-sends-exhausted")).toHaveLength(1);
      expect(response.status).toBe(429);
      expect(response.headers.get("x-opencodex-local-refusal")).toBe("workflow_sends_exhausted");
      expect(body.error.code).toBe("rate_limit_exceeded");
      expect(body.error.message).toContain("no additional provider request was sent");
      expect(body.error.message).not.toContain("no provider was contacted");
      if (combo) expect(getRequestLogEntries().findLast(row => row.inboundProtocol === "chat")?.protocolTrace?.attempts?.[0]?.requestPath)
        .toEqual(["chat", "chat"]);
    } finally { transport.restore(); }
  }, 10_000);
}

for (const enforced of [false, true]) test(`native Chat combo still fails over after a genuine upstream 429 (spend=${enforced})`, async () => {
  const paths: string[] = [];
  activeUpstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    const path = new URL(req.url).pathname;
    paths.push(path);
    if (!path.startsWith("/backup/")) return Response.json({ error: { type: "rate_limit_error", message: "fixture upstream rate limit" } },
      { status: 429, headers: { "retry-after": "0", "x-opencodex-local-refusal": "workflow_sends_exhausted" } });
    return Response.json({ id: "chat_fixture", object: "chat.completion", model: "test-model",
      choices: [{ index: 0, message: { role: "assistant", content: "backup fixture" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  } });
  const transport = pinLoopbackUpstream();
  try {
    const config = mockConfig(new URL("/v1", activeUpstream.url).href, { liveModels: false, models: ["test-model"] });
    config.providers.backup = { ...config.providers.mock!, baseUrl: new URL("/backup/v1", activeUpstream.url).href };
    config.protocols = { rollout: { nativeChatCombos: true } };
    config.workflowBudget = { maxPhysicalSends: 3 };
    if (enforced) config.spend = { pool: { maxTokens: 100_000 } };
    config.combos = { fixture: { strategy: "failover", targets: [{ provider: "mock", model: "test-model" }, { provider: "backup", model: "test-model" }] } };
    saveConfig(config); activeServer = startServer(0);
    const response = await transport.fetch(new URL("/v1/chat/completions", activeServer.url), {
      method: "POST", headers: { "content-type": "application/json", "x-codex-parent-thread-id": "genuine-rate-root" },
      body: JSON.stringify({ model: "combo/fixture", messages: [{ role: "user", content: "fixture" }], max_tokens: 1 }),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("backup fixture");
    expect(response.headers.has("x-opencodex-local-refusal")).toBe(false);
    expect(paths).toEqual(["/v1/chat/completions", "/backup/v1/chat/completions"]);
    expect(workflowBudgetSnapshot("genuine-rate-root")?.sends).toBe(2);
  } finally { transport.restore(); }
});

for (const local of [false, true]) test(`workflow refusal projection requires local provenance (local=${local})`, async () => {
  const response = local ? workflowRefusalResponse("workflow-sends-exhausted")
    : Response.json({ error: { code: "rate_limit_exceeded", message: "fixture provider rate limit" } },
      { status: 429, headers: { "x-opencodex-local-refusal": "workflow_sends_exhausted" } });
  const failure = await consumeComboFailure(response);
  expect(failure.response.headers.get("x-opencodex-local-refusal")).toBe(local ? "workflow_sends_exhausted" : null);
  expect(failure.nonReplayable === true).toBe(local);
});

test("native Chat refuses a physical send that exceeds the configured pool spend ceiling", async () => {
  const upstream = mockChatUpstreamCapturing();
  const config = mockConfig(`${upstream.server.url.toString().replace(/\/$/, "")}/v1`);
  config.spend = { pool: { maxTokens: 1 } };
  saveConfig(config);
  const server = startServer(0);
  activeServer = server;
  try {
    const response = await fetch(new URL("/v1/chat/completions", server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock/test-model", messages: [{ role: "user", content: "hello" }] }),
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("x-opencodex-local-refusal")).toBe("workflow_spend_exhausted");
    expect(await response.text()).toContain("no provider was contacted");
    expect(upstream.captured).toHaveLength(0);
  } finally {
    await stopFixtureServers();
  }
});

test("native Chat reuses its normal seed on a stable transient retry and retains both liabilities", async () => {
  const messages = [{ role: "user", content: "hello" }];
  let upstreamSends = 0;
  const upstream = Bun.serve({
    port: 0,
    fetch() {
      upstreamSends += 1;
      return Response.json({ error: { message: "temporarily unavailable" } }, { status: 503 });
    },
  });
  activeUpstream = upstream;
  const config = mockConfig(`${upstream.url.toString().replace(/\/$/, "")}/v1`, {
    transientRetryOn5xx: { attempts: 2 },
  });
  config.spend = { pool: { maxTokens: estimateTokens(JSON.stringify(messages), "mock/test-model") + 1 } };
  saveConfig(config);
  const server = startServer(0);
  activeServer = server;
  const response = await fetch(new URL("/v1/chat/completions", server.url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "mock/test-model", messages, max_tokens: 1 }),
  });
  expect(response.status).toBe(503);
  expect(response.headers.get("x-opencodex-local-refusal")).toBeNull();
  expect(upstreamSends).toBe(2);
  expect(getRequestLogEntries().findLast(row => row.inboundProtocol === "chat")).toMatchObject({
    status: 503,
  });
});

for (const initiallyEnforced of [false, true]) test(`native Chat freezes ${initiallyEnforced ? "enforced" : "observe-only"} policy across retries`, async () => {
  let wires = 0;
  activeUpstream = Bun.serve({ port: 0, fetch() {
    if (++wires === 1) configureSharedSpendLedger(spendPolicyFromConfig(
      initiallyEnforced ? {} : { pool: { maxTokens: 1 } }, undefined, ["mock"]));
    return Response.json({ error: { message: "temporary" } }, { status: 503 });
  } });
  const config = mockConfig(new URL("/v1", activeUpstream.url).href, { transientRetryOn5xx: { attempts: 6 } });
  if (initiallyEnforced) config.spend = { pool: { maxTokens: 100_000 } };
  saveConfig(config);
  activeServer = startServer(0);
  const post = () => fetch(new URL("/v1/chat/completions", activeServer!.url), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "mock/test-model", messages: [{ role: "user", content: "hello" }], max_tokens: 1 }),
  });
  const response = await post();
  await response.text();
  expect(wires).toBe(initiallyEnforced ? 4 : 6);
  expect(response.status).toBe(initiallyEnforced ? 429 : 503);
  const records = readFileSync(join(testDir, "spend-ledger.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(records.filter(record => record.kind === "reserve")).toHaveLength(wires);
  if (!initiallyEnforced) {
    const next = await post();
    await next.text();
    expect(next.status).toBe(429);
    expect(next.headers.get("x-opencodex-local-refusal")).toBe("workflow_spend_exhausted");
    expect(wires).toBe(6);
  }
}, 20_000);

for (const change of ["disable", "raise"] as const) test(`native Chat retains its initial ceiling when ${change} occurs before key failover`, async () => {
  const messages = [{ role: "user", content: "hello" }];
  let wires = 0;
  activeUpstream = Bun.serve({ port: 0, fetch() {
    if (++wires === 1) {
      configureSharedSpendLedger(spendPolicyFromConfig(change === "disable" ? {} : { pool: { maxTokens: 100_000 } }, undefined, ["mock"]));
      return Response.json({ error: { message: "key rate limited" } }, { status: 429, headers: { "retry-after": "30" } });
    }
    return Response.json({ id: "chat_fixture", object: "chat.completion", model: "test-model",
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
  } });
  const config = mockConfig(new URL("/v1", activeUpstream.url).href, { apiKeyPool: [
    { id: "first", key: "k", addedAt: 1 }, { id: "second", key: "k2", addedAt: 2 },
  ] });
  config.spend = { pool: { maxTokens: estimateTokens(JSON.stringify(messages), "mock/test-model") + 1 } };
  saveConfig(config);
  activeServer = startServer(0);
  const post = () => fetch(new URL("/v1/chat/completions", activeServer!.url), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "mock/test-model", messages, max_tokens: 1 }),
  });
  const response = await post();
  await response.text();
  expect(response.status).toBe(429);
  expect(response.headers.get("x-opencodex-local-refusal")).toBe("workflow_spend_exhausted");
  expect(wires).toBe(1);
  const next = await post();
  await next.text();
  expect(next.status).toBe(200);
  expect(wires).toBe(2);
});

test("native Chat includes tool definitions in its pre-dispatch spend reservation", async () => {
  const upstream = mockChatUpstreamCapturing();
  const config = mockConfig(`${upstream.server.url.toString().replace(/\/$/, "")}/v1`);
  config.spend = { pool: { maxTokens: 500 } };
  saveConfig(config);
  const server = startServer(0);
  activeServer = server;
  try {
    const response = await fetch(new URL("/v1/chat/completions", server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock/test-model", messages: [{ role: "user", content: "hello" }],
        max_tokens: 1, tools: [{ type: "function", function: { name: "large_tool", description: "large schema ".repeat(2_000), parameters: { type: "object" } } }] }),
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("x-opencodex-local-refusal")).toBe("workflow_spend_exhausted");
    expect(upstream.captured).toHaveLength(0);
  } finally {
    await stopFixtureServers();
  }
});

/**
 * A raw TCP upstream, because `Bun.serve` turns a body error into a CLEAN EOF: the client would
 * read an empty 200 instead of the reset under test. Only a real socket close after the head
 * produces the `ECONNRESET` the zero-output wrapper is built for, so the fixture writes the head
 * by hand and destroys the socket before the first chunk.
 */
async function mockResettingChatUpstream(
  opts: {
    onSend?: (sendIndex: number, headers: string) => void;
    replacementFrames?: string;
    /** Replacement streams its first frame, then waits on this before finishing the body. */
    holdReplacement?: { firstFrame: string; rest: string; release: Promise<void> };
  } = {},
): Promise<{ baseUrl: string; sends: () => number }> {
  let sends = 0;
  const server = createServer(socket => {
    let buffered = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("data", chunk => {
      buffered = Buffer.concat([buffered, chunk]);
      const headerEnd = buffered.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const headers = buffered.subarray(0, headerEnd).toString("latin1");
      const declared = /content-length:\s*(\d+)/i.exec(headers);
      if (buffered.length < headerEnd + 4 + (declared ? Number(declared[1]) : 0)) return;
      sends += 1;
      opts.onSend?.(sends, headers);
      if (sends === 1) {
        // A real 200 head, chunked, then a hard close before the first chunk: the head is
        // genuine and the body never carried a byte, which is the stage under test.
        socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      const hold = opts.holdReplacement;
      if (hold) {
        const chunk = (text: string) => `${Buffer.byteLength(text).toString(16)}\r\n${text}\r\n`;
        socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n");
        socket.write(chunk(hold.firstFrame));
        void hold.release.then(() => socket.end(`${chunk(hold.rest)}0\r\n\r\n`));
        return;
      }
      const body = opts.replacementFrames ?? recoveredChatFrames();
      socket.end(`HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    });
  });
  activeRawUpstream = server;
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, sends: () => sends };
}

function recoveredChatFrames(): string {
  return [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "Recovered" } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");
}

async function postStreamingChat(
  server: ReturnType<typeof startServer>,
  extra: Record<string, unknown> = {},
): Promise<{ status: number; text: string }> {
  const response = await fetch(new URL("/v1/chat/completions", server.url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "mock/test-model",
      messages: [{ role: "user", content: "hello" }],
      stream: true,
      ...extra,
    }),
  });
  return { status: response.status, text: await response.text() };
}

test("native Chat replaces a zero-output mid-stream reset exactly once under the operator opt-in", async () => {
  const upstream = await mockResettingChatUpstream();
  saveConfig(mockConfig(upstream.baseUrl, { retryOnReset: {} }));
  const server = startServer(0);
  activeServer = server;
  try {
    const { status, text } = await postStreamingChat(server);
    expect(status).toBe(200);
    expect(text).toContain("Recovered");
    // The allowance buys ONE replacement send, not one more retry ladder.
    expect(upstream.sends()).toBe(2);
  } finally {
    await stopFixtureServers();
  }
});

test("native Chat leaves a zero-output mid-stream reset alone without the operator opt-in", async () => {
  const upstream = await mockResettingChatUpstream();
  saveConfig(mockConfig(upstream.baseUrl));
  const server = startServer(0);
  activeServer = server;
  try {
    const { text } = await postStreamingChat(server);
    expect(upstream.sends()).toBe(1);
    expect(text).not.toContain("Recovered");
  } finally {
    await stopFixtureServers();
  }
});

test("native Chat refuses the replacement when the tool catalog cannot be replayed", async () => {
  const upstream = await mockResettingChatUpstream();
  saveConfig(mockConfig(upstream.baseUrl, { retryOnReset: {} }));
  const server = startServer(0);
  activeServer = server;
  try {
    // A malformed catalog still routes native -- eligibility judges only the Responses-only
    // fields -- so this is the case that actually reaches selfContainedChatBody.
    const { text } = await postStreamingChat(server, { tools: "not a list" });
    expect(upstream.sends()).toBe(1);
    expect(text).not.toContain("Recovered");
  } finally {
    await stopFixtureServers();
  }
});

test("native Chat refuses the replacement when the body asks for hosted search", async () => {
  const upstream = await mockResettingChatUpstream();
  saveConfig(mockConfig(upstream.baseUrl, { retryOnReset: {} }));
  const server = startServer(0);
  activeServer = server;
  try {
    const { text } = await postStreamingChat(server, { web_search_options: {} });
    expect(upstream.sends()).toBe(1);
    expect(text).not.toContain("Recovered");
  } finally {
    await stopFixtureServers();
  }
});

test("a store-enabled turn leaves the native lane, so its reset is not replaced", async () => {
  const upstream = await mockResettingChatUpstream();
  saveConfig(mockConfig(upstream.baseUrl, { retryOnReset: {} }));
  const server = startServer(0);
  activeServer = server;
  try {
    // `store: true` is a Responses-only feature, so eligibility declines the native lane before
    // selfContainedChatBody is consulted. The replacement is the native lane's, so none is made.
    const { text } = await postStreamingChat(server, { store: true });
    expect(upstream.sends()).toBe(1);
    expect(text).not.toContain("Recovered");
  } finally {
    await stopFixtureServers();
  }
});

test("native Chat releases retained request bytes after key reselection on replacement send", async () => {
  let liveConfig: OcxConfig | null = null;
  const realSetLive = stateStores.setLiveStateStoreConfig;
  const liveSpy = spyOn(stateStores, "setLiveStateStoreConfig").mockImplementation(cfg => {
    liveConfig = cfg;
    return realSetLive(cfg);
  });
  const seenAuth: string[] = [];
  const largeDelta = "X".repeat(64 * 1024);
  const largeFrames = [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: largeDelta } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 100 } })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");

  const upstream = await mockResettingChatUpstream({
    onSend: (sendIndex, headers) => {
      const auth = /authorization:\s*([^\r\n]+)/i.exec(headers)?.[1]?.trim();
      if (auth) seenAuth.push(auth);
      if (sendIndex === 1 && liveConfig?.providers.mock) {
        liveConfig.providers.mock.apiKey = "k-rotated";
      }
    },
    replacementFrames: largeFrames,
  });

  saveConfig(mockConfig(upstream.baseUrl, { retryOnReset: {} }));
  const server = startServer(0);
  activeServer = server;
  try {
    const { status, text } = await postStreamingChat(server, {
      messages: [{ role: "user", content: "hello ".repeat(500) }],
    });
    expect(status).toBe(200);
    expect(text).toContain(largeDelta);
    expect(upstream.sends()).toBe(2);
    expect(seenAuth).toEqual(["Bearer k", "Bearer k-rotated"]);
  } finally {
    liveSpy.mockRestore();
    await stopFixtureServers();
  }
});

test("the replacement send's request copy is released before the replacement stream is relayed", async () => {
  // Rotating the key between the sends makes the replacement rebuild and re-charge the request
  // copy. The upstream then holds the replacement body after its first frame, so the live
  // translator charge is read while the stream is being relayed, not after the turn disposed it.
  let liveConfig: OcxConfig | null = null;
  const realSetLive = stateStores.setLiveStateStoreConfig;
  const liveSpy = spyOn(stateStores, "setLiveStateStoreConfig").mockImplementation(cfg => {
    liveConfig = cfg;
    return realSetLive(cfg);
  });
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  const upstream = await mockResettingChatUpstream({
    onSend: sendIndex => {
      if (sendIndex === 1 && liveConfig?.providers.mock) liveConfig.providers.mock.apiKey = "k-rotated";
    },
    holdReplacement: {
      firstFrame: `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "HeldFrame" } }] })}\n\n`,
      rest: [
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 1 } })}\n\n`,
        "data: [DONE]\n\n",
      ].join(""),
      release: released,
    },
  });
  saveConfig(mockConfig(upstream.baseUrl, { retryOnReset: {} }));
  const server = startServer(0);
  activeServer = server;
  const requestBytes = 1024 * 1024;
  try {
    const response = await fetch(new URL("/v1/chat/completions", server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock/test-model",
        messages: [{ role: "user", content: "x".repeat(requestBytes) }],
        stream: true,
      }),
    });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("HeldFrame")) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    expect(text).toContain("HeldFrame");
    expect(upstream.sends()).toBe(2);
    // The accepted inbound body stays observed for the whole turn (~1x requestBytes). Without the
    // release, the rebuilt request copy is charged on top of it for the whole relay (~2x).
    expect(translatorAggregateCurrentBytesForTests()).toBeLessThan(requestBytes * 1.5);
    release();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    expect(text).toContain("[DONE]");
  } finally {
    release();
    liveSpy.mockRestore();
    await stopFixtureServers();
  }
});
