/**
 * End-to-end dispatcher wiring for HTTP 403/429 in-flight concurrency caps (magpie bc3482a + bb24aa9):
 * - Native Chat (`chat-native.ts`), translated Responses (`adapter-dispatch.ts`), and managed
 *   native Messages (`messages-native.ts`) rotate pooled API keys on a 403 concurrency cap with
 *   the short 5s transient cooldown (never quota-spent), pass refusal body text on 429 so
 *   concurrent-limit 429s also get the 5s cooldown instead of 60s, and leave ordinary/billing
 *   403s unrotated with the original 403 body intact.
 * - Routing-profile fallback (`policy-fallback.ts`) and Combo failover (`core-combo.ts`) pass
 *   refusal body text into `fallbackTriggerForStatus`, recording `rate_limited` (not
 *   `auth_refused`) for a 403 concurrency cap while keeping `auth_refused` for permission 403s.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { getDefaultConfig, saveConfig } from "../../src/config";
import { clearKeyCooldowns, forgetApiKeyRotationCursor } from "../../src/providers/key-failover";
import { getKeyCooldownUntil, isKeyQuotaSpent } from "../../src/providers/api-key-cooldowns";
import { CONCURRENT_LIMIT_COOLDOWN_MS } from "../../src/routing/concurrent-limit";
import { clearFallbackEventsForTests, recentFallbackEvents } from "../../src/routing/fallback-policy";
import type { RouteDecisionTraceV1 } from "../../src/routing/trace";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import type { RequestLogContext } from "../../src/server/request-log";
import { handleComboResponses, handleResponses } from "../../src/server/responses/core";
import { executeComboResponses } from "../../src/server/responses/core-combo";
import { handleResponsesWithPolicyFallback } from "../../src/server/responses/policy-fallback";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { chatSuccess } from "../helpers/combo-failover-upstream";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const KIMI_CONCURRENT_403 = JSON.stringify({
  error: {
    type: "access_terminated_error",
    message: "Your account has reached the concurrent request limit. Please try again later.",
  },
});

const ORDINARY_PERMISSION_403 = JSON.stringify({
  error: {
    type: "permission_error",
    message: "Your account does not have access to this model.",
  },
});

const CONCURRENT_429 = JSON.stringify({
  error: {
    type: "rate_limit_error",
    message: "Too many concurrent requests. Please wait.",
  },
});

const originalFetch = globalThis.fetch;
let releaseSpendHome: (() => void) | undefined;
let homeDir: string;
let previousHome: string | undefined;

function resetState(): void {
  clearComboSelectionState();
  clearComboTargetCooldowns();
  clearKeyCooldowns();
  forgetApiKeyRotationCursor();
  clearFallbackEventsForTests();
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  homeDir = mkdtempSync(join(tmpdir(), "ocx-concurrent-limit-dispatch-"));
  process.env.OPENCODEX_HOME = homeDir;
  resetState();
  releaseSpendHome = acquireOwnedSpendHome();
});

afterEach(() => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  globalThis.fetch = originalFetch;
  resetState();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(homeDir);
});

function pooledChatConfig(): OcxConfig {
  const cfg = getDefaultConfig();
  cfg.defaultProvider = "kimi-pool";
  cfg.providers = {
    "kimi-pool": {
      adapter: "openai-chat",
      baseUrl: "https://api.kimi.example/v1",
      authMode: "key",
      apiKey: "sk-key-1",
      apiKeyPool: [
        { id: "k1", key: "sk-key-1" },
        { id: "k2", key: "sk-key-2" },
      ],
      models: ["kimi-k2"],
    },
  };
  saveConfig(cfg);
  return cfg;
}

function pooledAnthropicConfig(): OcxConfig {
  const cfg = getDefaultConfig();
  cfg.defaultProvider = "kimi-anthropic";
  cfg.protocols = { rollout: { managedMessagesNative: true } };
  cfg.providers = {
    "kimi-anthropic": {
      adapter: "anthropic",
      baseUrl: "https://api.kimi-anthropic.example",
      authMode: "key",
      apiKey: "sk-ant-1",
      apiKeyPool: [
        { id: "k1", key: "sk-ant-1" },
        { id: "k2", key: "sk-ant-2" },
      ],
      models: ["claude-sonnet-4-6"],
    },
  };
  saveConfig(cfg);
  return cfg;
}

function authHeader(input: string | URL | Request, init?: RequestInit): string {
  const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
  return headers.get("authorization") ?? headers.get("x-api-key") ?? "";
}

function anthropicOk(model: string): Response {
  return Response.json({
    id: "msg_ok",
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text: "ok from key 2" }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 4, output_tokens: 3 },
  });
}

describe("concurrent request limit 403/429 dispatcher wiring", () => {
  test("chat-native rotates pooled keys on 403 concurrency cap with 5s transient cooldown", async () => {
    const seenAuth: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const auth = authHeader(input, init);
      seenAuth.push(auth);
      if (auth === "Bearer sk-key-1") {
        return new Response(KIMI_CONCURRENT_403, {
          status: 403,
          headers: { "content-type": "application/json" },
        });
      }
      return chatSuccess("ok from key 2", "kimi-k2");
    }) as typeof fetch;

    const before = Date.now();
    const res = await handleChatCompletions(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "kimi-pool/kimi-k2",
          stream: false,
          messages: [{ role: "user", content: "hello" }],
        }),
      }),
      pooledChatConfig(),
      { model: "", provider: "" } as RequestLogContext,
    );

    expect(res.status).toBe(200);
    expect(seenAuth).toEqual(["Bearer sk-key-1", "Bearer sk-key-2"]);
    const cooldownUntil = getKeyCooldownUntil("kimi-pool", "k1");
    expect(cooldownUntil).not.toBeNull();
    expect(cooldownUntil! - before).toBeGreaterThanOrEqual(CONCURRENT_LIMIT_COOLDOWN_MS - 250);
    expect(cooldownUntil! - before).toBeLessThanOrEqual(CONCURRENT_LIMIT_COOLDOWN_MS + 2_000);
    expect(isKeyQuotaSpent("kimi-pool", "k1")).toBe(false);
  });

  test("chat-native does not rotate on ordinary permission 403 and preserves 403 refusal", async () => {
    const seenAuth: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seenAuth.push(authHeader(input, init));
      return new Response(ORDINARY_PERMISSION_403, {
        status: 403,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const res = await handleChatCompletions(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "kimi-pool/kimi-k2",
          stream: false,
          messages: [{ role: "user", content: "hello" }],
        }),
      }),
      pooledChatConfig(),
      { model: "", provider: "" } as RequestLogContext,
    );

    expect(res.status).toBe(403);
    expect(seenAuth).toEqual(["Bearer sk-key-1"]);
    const body = await res.json() as { error?: { type?: string; code?: string } };
    expect(body.error?.type).toBe("permission_error");
    expect(getKeyCooldownUntil("kimi-pool", "k1")).toBeNull();
  });

  test("adapter-dispatch rotates pooled keys on 403 concurrency cap and applies 5s cooldown on 429 concurrency cap", async () => {
    // 1. 403 concurrency cap rotates to key 2 with 5s transient cooldown
    const seen403Auth: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const auth = authHeader(input, init);
      seen403Auth.push(auth);
      if (auth === "Bearer sk-key-1") {
        return new Response(KIMI_CONCURRENT_403, {
          status: 403,
          headers: { "content-type": "application/json" },
        });
      }
      return chatSuccess("ok via responses", "kimi-k2");
    }) as typeof fetch;

    const before403 = Date.now();
    const res403 = await handleResponses(
      new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "kimi-pool/kimi-k2", stream: false, input: "hello" }),
      }),
      pooledChatConfig(),
      { model: "", provider: "" } as RequestLogContext,
    );
    expect(res403.status).toBe(200);
    expect(seen403Auth).toEqual(["Bearer sk-key-1", "Bearer sk-key-2"]);
    const cooldown403 = getKeyCooldownUntil("kimi-pool", "k1");
    expect(cooldown403).not.toBeNull();
    expect(cooldown403! - before403).toBeLessThanOrEqual(CONCURRENT_LIMIT_COOLDOWN_MS + 2_000);
    expect(isKeyQuotaSpent("kimi-pool", "k1")).toBe(false);

    // 2. 429 concurrency cap without Retry-After gets the 5s cooldown (not 60s)
    clearKeyCooldowns();
    const seen429Auth: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const auth = authHeader(input, init);
      seen429Auth.push(auth);
      if (auth === "Bearer sk-key-1") {
        return new Response(CONCURRENT_429, {
          status: 429,
          headers: { "content-type": "application/json" },
        });
      }
      return chatSuccess("ok after 429", "kimi-k2");
    }) as typeof fetch;

    const before429 = Date.now();
    const res429 = await handleResponses(
      new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "kimi-pool/kimi-k2", stream: false, input: "hello" }),
      }),
      pooledChatConfig(),
      { model: "", provider: "" } as RequestLogContext,
    );
    expect(res429.status).toBe(200);
    expect(seen429Auth).toEqual(["Bearer sk-key-1", "Bearer sk-key-2"]);
    const cooldown429 = getKeyCooldownUntil("kimi-pool", "k1");
    expect(cooldown429).not.toBeNull();
    expect(cooldown429! - before429).toBeGreaterThanOrEqual(CONCURRENT_LIMIT_COOLDOWN_MS - 250);
    expect(cooldown429! - before429).toBeLessThan(15_000);
    expect(isKeyQuotaSpent("kimi-pool", "k1")).toBe(false);

    // 3. Ordinary 403 permission error does not rotate and keeps the original 403
    clearKeyCooldowns();
    const seenPermAuth: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seenPermAuth.push(authHeader(input, init));
      return new Response(ORDINARY_PERMISSION_403, {
        status: 403,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const resPerm = await handleResponses(
      new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "kimi-pool/kimi-k2", stream: false, input: "hello" }),
      }),
      pooledChatConfig(),
      { model: "", provider: "" } as RequestLogContext,
    );
    expect(resPerm.status).toBe(403);
    expect(seenPermAuth).toEqual(["Bearer sk-key-1"]);
    expect(getKeyCooldownUntil("kimi-pool", "k1")).toBeNull();
  });

  test("messages-native rotates pooled keys on 403 concurrency cap and leaves ordinary 403 intact", async () => {
    const seenAuth: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const auth = authHeader(input, init);
      seenAuth.push(auth);
      if (auth === "sk-ant-1") {
        return new Response(KIMI_CONCURRENT_403, {
          status: 403,
          headers: { "content-type": "application/json" },
        });
      }
      return anthropicOk("claude-sonnet-4-6");
    }) as typeof fetch;

    const before = Date.now();
    const okRes = await handleClaudeMessages(
      new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: "kimi-anthropic/claude-sonnet-4-6",
          max_tokens: 32,
          stream: false,
          messages: [{ role: "user", content: "hello" }],
        }),
      }),
      pooledAnthropicConfig(),
      { model: "", provider: "" } as RequestLogContext,
    );
    expect(okRes.status).toBe(200);
    expect(seenAuth).toEqual(["sk-ant-1", "sk-ant-2"]);
    const cooldown = getKeyCooldownUntil("kimi-anthropic", "k1");
    expect(cooldown).not.toBeNull();
    expect(cooldown! - before).toBeLessThanOrEqual(CONCURRENT_LIMIT_COOLDOWN_MS + 2_000);
    expect(isKeyQuotaSpent("kimi-anthropic", "k1")).toBe(false);

    clearKeyCooldowns();
    const seenPerm: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seenPerm.push(authHeader(input, init));
      return new Response(ORDINARY_PERMISSION_403, {
        status: 403,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const permRes = await handleClaudeMessages(
      new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: "kimi-anthropic/claude-sonnet-4-6",
          max_tokens: 32,
          stream: false,
          messages: [{ role: "user", content: "hello" }],
        }),
      }),
      pooledAnthropicConfig(),
      { model: "", provider: "" } as RequestLogContext,
    );
    expect(permRes.status).toBe(403);
    expect(seenPerm).toEqual(["sk-ant-1"]);
    const permBody = await permRes.json() as { error?: { type?: string } };
    expect(permBody.error?.type).toBe("permission_error");
    expect(getKeyCooldownUntil("kimi-anthropic", "k1")).toBeNull();
  });

  test("policy-fallback records trigger rate_limited for 403 concurrency cap and auth_refused for ordinary 403", async () => {
    const cfg = {
      port: 0,
      defaultProvider: "provider-a",
      providers: {
        "provider-a": {
          adapter: "openai-chat", baseUrl: "https://a.example/v1", authMode: "key", apiKey: "sk-a", models: ["model-a"],
        },
        "provider-b": {
          adapter: "openai-chat", baseUrl: "https://b.example/v1", authMode: "key", apiKey: "sk-b", models: ["model-b"],
        },
      },
    } as unknown as OcxConfig;

    const decision: RouteDecisionTraceV1 = {
      version: 1, decisionId: "d-1", createdAt: 1, requestedModel: "policy/daily", routeKind: "policy",
      profile: { id: "daily", revision: "rev-1" }, requirements: [],
      candidates: [
        { provider: "provider-a", model: "model-a", eligible: true, exclusions: [], score: { total: 0.9, components: {} } },
        { provider: "provider-b", model: "model-b", eligible: true, exclusions: [], score: { total: 0.8, components: {} } },
      ],
      selected: { candidateIndex: 0, provider: "provider-a", model: "model-a", reason: "highest-score" },
    };

    for (const [body, expectedTrigger] of [
      [KIMI_CONCURRENT_403, "rate_limited"],
      [ORDINARY_PERMISSION_403, "auth_refused"],
    ] as const) {
      clearFallbackEventsForTests();
      let calls = 0;
      const res = await handleResponsesWithPolicyFallback(
        new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "policy/daily", input: "hello", stream: false }),
        }),
        cfg,
        {} as RequestLogContext,
        {},
        {
          runCore: async (req, _config, context, options) => {
            calls++;
            options.onRequestBodyParsed?.(await req.json());
            context.routeDecision = decision;
            return calls === 1
              ? new Response(body, { status: 403, headers: { "content-type": "application/json" } })
              : Response.json({ status: "completed" });
          },
        },
      );
      expect(res.status).toBe(200);
      expect(calls).toBe(2);
      expect(recentFallbackEvents()).toMatchObject([
        { site: "routing-profile", route: "policy/daily", outcome: "taken", trigger: expectedTrigger },
      ]);
    }
  });

  test("core-combo records trigger rate_limited for 403 concurrency cap and auth_refused for ordinary 403", async () => {
    const cfg = {
      defaultProvider: "primary",
      providers: {
        primary: {
          adapter: "openai-chat", baseUrl: "https://primary.example/v1", authMode: "key", apiKey: "sk-p", models: ["model-p"],
        },
        backup: {
          adapter: "openai-chat", baseUrl: "https://backup.example/v1", authMode: "key", apiKey: "sk-b", models: ["model-b"],
        },
      },
      combos: {
        fan: {
          strategy: "failover",
          targets: [
            { provider: "primary", model: "model-p" },
            { provider: "backup", model: "model-b" },
          ],
        },
      },
    } as unknown as OcxConfig;

    for (const [body, expectedTrigger] of [
      [KIMI_CONCURRENT_403, "rate_limited"],
      [ORDINARY_PERMISSION_403, "auth_refused"],
    ] as const) {
      resetState();
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.host.startsWith("primary")) {
          return new Response(body, { status: 403, headers: { "content-type": "application/json" } });
        }
        return chatSuccess("ok from backup", "model-b");
      }) as typeof fetch;

      const req = new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "combo/fan", stream: false, input: "hello" }),
      });
      const res = await executeComboResponses(
        req,
        await req.clone().json(),
        "fan",
        cfg,
        { model: "", provider: "" },
        { translatorBudget: createTranslatorBudget() },
        { handleComboResponses, handleResponses },
      );
      expect(res.status).toBe(200);
      expect(recentFallbackEvents()).toMatchObject([
        { site: "combo", route: "combo/fan", outcome: "taken", trigger: expectedTrigger },
      ]);
    }
  });

  test("native chat and messages bound key walk even when key 1 cooldown expires before key 2 refuses", async () => {
    // 1. chat-native: A returns 403 concurrency cap, cooldown expires before B returns 403 -> stops at [A, B]
    const chatAuth: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const auth = authHeader(input, init);
      chatAuth.push(auth);
      if (auth === "Bearer sk-key-2") clearKeyCooldowns(); // simulate A's 5s cooldown expiring while B was in-flight
      return new Response(KIMI_CONCURRENT_403, { status: 403, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const chatRes = await handleChatCompletions(
      new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "kimi-pool/kimi-k2", stream: false, messages: [{ role: "user", content: "hi" }] }),
      }),
      pooledChatConfig(),
      { model: "", provider: "" } as RequestLogContext,
    );
    expect(chatRes.status).toBe(403);
    expect(chatAuth).toEqual(["Bearer sk-key-1", "Bearer sk-key-2"]);

    // 2. messages-native: same bounded walk [A, B] when A's cooldown expires mid-flight
    resetState();
    const msgAuth: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const auth = authHeader(input, init);
      msgAuth.push(auth);
      if (auth === "sk-ant-2") clearKeyCooldowns();
      return new Response(KIMI_CONCURRENT_403, { status: 403, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const msgRes = await handleClaudeMessages(
      new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: "kimi-anthropic/claude-sonnet-4-6", max_tokens: 32, stream: false, messages: [{ role: "user", content: "hi" }] }),
      }),
      pooledAnthropicConfig(),
      { model: "", provider: "" } as RequestLogContext,
    );
    expect(msgRes.status).toBe(403);
    expect(msgAuth).toEqual(["sk-ant-1", "sk-ant-2"]);
  });

  test("A403 concurrency cap -> B401 -> C200 re-enters 401 credential recovery in adapter-dispatch and messages-native", async () => {
    const threeKeyChat = getDefaultConfig();
    threeKeyChat.defaultProvider = "kimi-three";
    threeKeyChat.providers = {
      "kimi-three": {
        adapter: "openai-chat",
        baseUrl: "https://api.kimi.example/v1",
        authMode: "key",
        apiKey: "sk-1",
        apiKeyPool: [
          { id: "k1", key: "sk-1" },
          { id: "k2", key: "sk-2" },
          { id: "k3", key: "sk-3" },
        ],
        models: ["kimi-k2"],
      },
    };
    saveConfig(threeKeyChat);

    const respAuth: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const auth = authHeader(input, init);
      respAuth.push(auth);
      if (auth === "Bearer sk-1") return new Response(KIMI_CONCURRENT_403, { status: 403, headers: { "content-type": "application/json" } });
      if (auth === "Bearer sk-2") return Response.json({ error: { message: "invalid api key", type: "authentication_error" } }, { status: 401 });
      return chatSuccess("ok from key 3", "kimi-k2");
    }) as typeof fetch;

    const respRes = await handleResponses(
      new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "kimi-three/kimi-k2", stream: false, input: "hello" }),
      }),
      threeKeyChat,
      { model: "", provider: "" } as RequestLogContext,
    );
    expect(respRes.status).toBe(200);
    expect(respAuth).toEqual(["Bearer sk-1", "Bearer sk-2", "Bearer sk-3"]);

    resetState();
    const threeKeyAnt = getDefaultConfig();
    threeKeyAnt.defaultProvider = "ant-three";
    threeKeyAnt.protocols = { rollout: { managedMessagesNative: true } };
    threeKeyAnt.providers = {
      "ant-three": {
        adapter: "anthropic",
        baseUrl: "https://api.kimi-anthropic.example",
        authMode: "key",
        apiKey: "sk-a1",
        apiKeyPool: [
          { id: "k1", key: "sk-a1" },
          { id: "k2", key: "sk-a2" },
          { id: "k3", key: "sk-a3" },
        ],
        models: ["claude-sonnet-4-6"],
      },
    };
    saveConfig(threeKeyAnt);

    const antAuth: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const auth = authHeader(input, init);
      antAuth.push(auth);
      if (auth === "sk-a1") return new Response(KIMI_CONCURRENT_403, { status: 403, headers: { "content-type": "application/json" } });
      if (auth === "sk-a2") return Response.json({ type: "error", error: { type: "authentication_error", message: "invalid key" } }, { status: 401 });
      return anthropicOk("claude-sonnet-4-6");
    }) as typeof fetch;

    const antRes = await handleClaudeMessages(
      new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: "ant-three/claude-sonnet-4-6", max_tokens: 32, stream: false, messages: [{ role: "user", content: "hello" }] }),
      }),
      threeKeyAnt,
      { model: "", provider: "" } as RequestLogContext,
    );
    expect(antRes.status).toBe(200);
    expect(antAuth).toEqual(["sk-a1", "sk-a2", "sk-a3"]);
  });
});
