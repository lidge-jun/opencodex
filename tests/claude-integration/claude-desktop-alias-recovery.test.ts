import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDesktop3pRegistry, resolveDesktop3pAlias } from "../../src/claude/desktop-3p";
import {
  DESKTOP_3P_REGISTRY_RETRY_MS,
  ensureDesktop3pRegistry,
  recoverDesktop3pAliasIfNeeded,
  resetDesktop3pRegistryRecoveryStateForTests,
} from "../../src/claude/desktop-3p-startup";
import { desktopProfileWireAlias, type DesktopProfile } from "../../src/claude/desktop-profile";
import { resolveInboundModel } from "../../src/claude/inbound-model-options";
import { DesktopModelMappingUnavailableError } from "../../src/claude/inbound-records";
import { saveConfig } from "../../src/config";
import { startServer } from "../../src/server/index";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const SLOT_A = "claude-opus-4-8-20260102";
const SLOT_B = "claude-opus-4-8-20260103";
const ALIAS_A = desktopProfileWireAlias(SLOT_A);
const ALIAS_B = desktopProfileWireAlias(SLOT_B);

const PROFILE: DesktopProfile = {
  version: 1,
  assignments: {
    "provider-a/model-a": { family: "opus", alias: SLOT_A },
    "provider-b/model-b": { family: "opus", alias: SLOT_B },
  },
  defaults: { opus: "provider-a/model-a", fable: null, sonnet: null, haiku: null },
};

const DESKTOP_HEADERS = {
  "content-type": "application/json",
  "anthropic-version": "2023-06-01",
  "anthropic-beta": "oauth-2025-04-20",
  authorization: "Bearer sk-ant-oat01-tst",
};

function mockChatServer() {
  const captured: Array<{ url: string; model?: string }> = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = await req.json() as { model?: string };
      captured.push({ url: new URL(req.url).pathname, model: body.model });
      return new Response(
        `data: ${JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
        })}\n\ndata: ${JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 },
        })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  return { server, captured };
}

let tempHome = "";
const prevHome = process.env.OPENCODEX_HOME;

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), "ocx-desktop-alias-recovery-"));
  process.env.OPENCODEX_HOME = tempHome;
  buildDesktop3pRegistry([], []);
  resetDesktop3pRegistryRecoveryStateForTests();
});

afterEach(() => {
  buildDesktop3pRegistry([], []);
  resetDesktop3pRegistryRecoveryStateForTests();
  if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = prevHome;
  if (tempHome) removeTreeWithRetry(tempHome);
});

test("#9369: ensureDesktop3pRegistry rebuilds a partial nonempty registry missing configured profile aliases", async () => {
  const config = {
    port: 0,
    defaultProvider: "provider-a",
    providers: {
      "provider-a": { adapter: "openai-chat", baseUrl: "https://example.invalid/v1", liveModels: false, models: ["model-a"] },
      "provider-b": { adapter: "openai-chat", baseUrl: "https://example.invalid/v1", liveModels: false, models: ["model-b"] },
    },
    claudeCode: { desktopProfile: PROFILE },
  } as OcxConfig;

  // Partial snapshot retained B but omitted A.
  buildDesktop3pRegistry([], [{ provider: "provider-b", id: "model-b" }], PROFILE);
  expect(resolveDesktop3pAlias(ALIAS_B)).toBe("provider-b/model-b");
  expect(resolveDesktop3pAlias(ALIAS_A)).toBeNull();

  await ensureDesktop3pRegistry(() => config);
  expect(resolveDesktop3pAlias(ALIAS_A)).toBe("provider-a/model-a");
  expect(resolveInboundModel(ALIAS_A, config.claudeCode)).toBe("provider-a/model-a");
});

test("#9369: partial-registry recovery is single-flight, cooldown-guarded, and fails closed without rerouting when unavailable", async () => {
  const config = {
    port: 0,
    defaultProvider: "provider-b",
    providers: {
      "provider-a": { adapter: "openai-chat", baseUrl: "https://example.invalid/v1", liveModels: false, models: [] },
      "provider-b": { adapter: "openai-chat", baseUrl: "https://example.invalid/v1", liveModels: false, models: ["model-b"] },
    },
    claudeCode: { desktopProfile: PROFILE },
  } as OcxConfig;

  buildDesktop3pRegistry([], [{ provider: "provider-b", id: "model-b" }], PROFILE);
  let clock = 1_000_000;
  let reads = 0;
  const readConfig = () => {
    reads++;
    return config;
  };

  // Concurrent calls share one rebuild; provider-a has no model-a so aliasA stays unresolved.
  await Promise.all([
    ensureDesktop3pRegistry(readConfig, () => clock),
    ensureDesktop3pRegistry(readConfig, () => clock),
    ensureDesktop3pRegistry(readConfig, () => clock),
  ]);
  expect(resolveDesktop3pAlias(ALIAS_A)).toBeNull();
  expect(() => resolveInboundModel(ALIAS_A, config.claudeCode)).toThrow(DesktopModelMappingUnavailableError);

  const readsAfterFirst = reads;
  // Immediate retry within cooldown does not hammer discovery.
  clock += 1_000;
  await ensureDesktop3pRegistry(readConfig, () => clock);
  // Cooldown expired: retry runs once provider-a's model becomes available again.
  config.providers["provider-a"]!.models = ["model-a"];
  clock += DESKTOP_3P_REGISTRY_RETRY_MS + 1;
  await ensureDesktop3pRegistry(readConfig, () => clock);
  expect(reads).toBeGreaterThan(readsAfterFirst);
  expect(resolveDesktop3pAlias(ALIAS_A)).toBe("provider-a/model-a");
});

test("#9369: Messages ingress recovers missing configured profile alias and refuses unknown/unavailable aliases without rerouting", async () => {
  const upstreamA = mockChatServer();
  const upstreamB = mockChatServer();
  const makeProvider = (upstream: ReturnType<typeof mockChatServer>, models: string[]) => ({
    adapter: "openai-chat" as const,
    baseUrl: new URL("/v1", upstream.server.url).href,
    apiKey: "test-key",
    allowPrivateNetwork: true,
    liveModels: false,
    models,
  });
  saveConfig({
    port: 0,
    defaultProvider: "provider-b",
    providers: {
      "provider-a": makeProvider(upstreamA, ["model-a"]),
      "provider-b": makeProvider(upstreamB, ["model-b"]),
    },
    claudeCode: { desktopProfile: PROFILE },
  } as OcxConfig);

  const server = startServer(0);
  try {
    // Simulate a partial in-memory registry that has B but lost A.
    buildDesktop3pRegistry([], [{ provider: "provider-b", id: "model-b" }], PROFILE);
    expect(resolveDesktop3pAlias(ALIAS_A)).toBeNull();

    // 1) count_tokens recovers missing configured aliasA.
    const countRes = await fetch(new URL("/v1/messages/count_tokens", server.url), {
      method: "POST",
      headers: DESKTOP_HEADERS,
      body: JSON.stringify({ model: ALIAS_A, messages: [{ role: "user", content: "hello" }] }),
    });
    expect(countRes.status).toBe(200);
    expect(resolveDesktop3pAlias(ALIAS_A)).toBe("provider-a/model-a");

    // 2) Simulate partial registry again and test /v1/messages recovery routes strictly to provider-a.
    buildDesktop3pRegistry([], [{ provider: "provider-b", id: "model-b" }], PROFILE);
    expect(resolveDesktop3pAlias(ALIAS_A)).toBeNull();
    const msgRes = await fetch(new URL("/v1/messages", server.url), {
      method: "POST",
      headers: DESKTOP_HEADERS,
      body: JSON.stringify({ model: ALIAS_A, stream: true, max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(msgRes.status).toBe(200);
    expect(await msgRes.text()).toContain("message_stop");
    expect(upstreamA.captured.map(c => c.model)).toEqual(["model-a"]);
    expect(upstreamB.captured).toEqual([]);

    // 3) Unknown wire alias not in desktopProfile stays HTTP 400 and never routes to any provider.
    const unknownRes = await fetch(new URL("/v1/messages", server.url), {
      method: "POST",
      headers: DESKTOP_HEADERS,
      body: JSON.stringify({ model: "claude-fable-5-pzzz", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(unknownRes.status).toBe(400);
    const unknownBody = await unknownRes.json() as { error: { message: string } };
    expect(unknownBody.error.message).toContain("Unknown Claude Desktop alias");
    expect(upstreamA.captured).toHaveLength(1);
    expect(upstreamB.captured).toEqual([]);
  } finally {
    await server.stop(true);
    upstreamA.server.stop(true);
    upstreamB.server.stop(true);
  }
});

test("#9369: unavailable configured profile alias returns recoverable 503 on /v1/messages and never reroutes", async () => {
  const upstreamA = mockChatServer();
  const upstreamB = mockChatServer();
  saveConfig({
    port: 0,
    defaultProvider: "provider-b",
    providers: {
      "provider-a": {
        adapter: "openai-chat",
        baseUrl: new URL("/v1", upstreamA.server.url).href,
        apiKey: "test-key",
        allowPrivateNetwork: true,
        liveModels: false,
        models: [],
      },
      "provider-b": {
        adapter: "openai-chat",
        baseUrl: new URL("/v1", upstreamB.server.url).href,
        apiKey: "test-key",
        allowPrivateNetwork: true,
        liveModels: false,
        models: ["model-b"],
      },
    },
    claudeCode: { desktopProfile: PROFILE },
  } as OcxConfig);

  const server = startServer(0);
  try {
    buildDesktop3pRegistry([], [{ provider: "provider-b", id: "model-b" }], PROFILE);
    const res = await fetch(new URL("/v1/messages", server.url), {
      method: "POST",
      headers: DESKTOP_HEADERS,
      body: JSON.stringify({ model: ALIAS_A, max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
    });
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("1");
    const body = await res.json() as { error: { code?: string; message: string } };
    expect(body.error.code).toBe("desktop_model_mapping_unavailable");
    expect(upstreamA.captured).toEqual([]);
    expect(upstreamB.captured).toEqual([]);
  } finally {
    await server.stop(true);
    upstreamA.server.stop(true);
    upstreamB.server.stop(true);
  }
});

test("#9369: recoverDesktop3pAliasIfNeeded respects the wait bound when discovery stalls", async () => {
  const config = {
    port: 0,
    defaultProvider: "provider-a",
    providers: {
      "provider-a": { adapter: "openai-chat", baseUrl: "https://example.invalid/v1", liveModels: false, models: ["model-a"] },
      "provider-b": { adapter: "openai-chat", baseUrl: "https://example.invalid/v1", liveModels: false, models: ["model-b"] },
    },
    claudeCode: { desktopProfile: PROFILE },
  } as OcxConfig;
  buildDesktop3pRegistry([], [{ provider: "provider-b", id: "model-b" }], PROFILE);

  let releaseDiscovery!: () => void;
  const hungDiscovery = new Promise<Array<{ provider: string; id: string }>>(resolve => {
    releaseDiscovery = () => resolve([
      { provider: "provider-a", id: "model-a" },
      { provider: "provider-b", id: "model-b" },
    ]);
  });

  const startedAt = Date.now();
  await recoverDesktop3pAliasIfNeeded(ALIAS_A, config, config.claudeCode, {
    waitMs: 30,
    deps: {
      fetchAllModels: () => hungDiscovery,
      resolveEntitlements: async () => ({
        modelsByAccount: new Map(),
        clientVersionByAccount: new Map(),
        confirmedAccountIds: new Set(),
        credentialIdentities: new Map(),
      }),
      desktopNativeCandidates: () => [],
    },
  });
  expect(Date.now() - startedAt).toBeLessThan(500);
  // Alias stayed unresolved because discovery did not finish in time; never guessed.
  expect(resolveDesktop3pAlias(ALIAS_A)).toBeNull();

  // Once the shared in-flight build eventually settles, aliasA becomes decodable.
  releaseDiscovery();
  await ensureDesktop3pRegistry(() => config);
  expect(resolveDesktop3pAlias(ALIAS_A)).toBe("provider-a/model-a");
});
