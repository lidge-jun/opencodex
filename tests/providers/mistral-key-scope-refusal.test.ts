import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../../src/config";
import { apiKeyAccountLogLabel } from "../../src/codex/account-label";
import type { RequestLogContext } from "../../src/server/request-log";
import {
  clearKeyCooldowns,
  forgetApiKeyRotationCursor,
  getKeyCooldownUntil,
  rotateProviderTransportOn401,
  rotateProviderTransportOnMistralKeyScope,
} from "../../src/providers/key-failover";
import { providerApiKeySelectionIsCurrent, resolveCurrentProviderApiKeyTransport } from "../../src/providers/api-key-selection";
import { setKeyCooldown } from "../../src/providers/api-key-cooldowns";
import { providerRequestPacingStatus, resetProviderRequestPacingForTest, waitForProviderRequestSlot } from "../../src/providers/request-pacing";
import {
  formatMistralKeyScopeRefusalMessage,
  isMistralKeyScopeRefusal,
  mistralKeyScopeRefusalResponse,
  parseMistralKeyScopeRefusal,
} from "../../src/providers/mistral-key-scope-refusal";
import { classifyPermanentAccountRefusal, permanentAccountRefusalEvidence } from "../../src/oauth/account-auto-pause-policy";
import { deriveRequestFailureCause } from "../../src/lib/request-failure-attribution";
import { handleResponses } from "../../src/server/responses";
import { handleChatCompletions } from "../../src/server/chat-completions";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import type { RequestFailureCause } from "../../src/usage/telemetry-contract";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const MISTRAL_BASE_URL = "https://api.mistral.ai/v1";
const VIBE_SCOPE_SENTENCE = "Model zai-glm-5-4 is not available for API key with scope APIKeyScope.vibe";
const VIBE_SCOPE_JSON = JSON.stringify({ message: VIBE_SCOPE_SENTENCE });
const VIBE_SCOPE_OPENAI_JSON = JSON.stringify({ error: { message: VIBE_SCOPE_SENTENCE, type: "permission_error", code: "permission_denied" } });
const MISTRAL_PROVIDER: OcxProviderConfig = {
  adapter: "openai-chat",
  baseUrl: MISTRAL_BASE_URL,
  authMode: "key",
  apiKey: "synthetic-mistral-vibe-key",
};

const originalFetch = globalThis.fetch;
const originalHome = process.env.OPENCODEX_HOME;
let testHome: string | undefined;
let releaseSpendHome: (() => void) | undefined;

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), "ocx-mistral-scope-"));
  process.env.OPENCODEX_HOME = testHome;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearKeyCooldowns("mistral");
  clearKeyCooldowns("custom-mistral");
  clearKeyCooldowns("other-provider");
  forgetApiKeyRotationCursor("mistral");
  resetProviderRequestPacingForTest();
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  if (originalHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = originalHome;
  if (testHome) {
    removeTreeWithRetry(testHome);
    testHome = undefined;
  }
  delete process.env.SYNTHETIC_MISTRAL_VIBE_KEY;
  delete process.env.SYNTHETIC_MISTRAL_STD_KEY;
});

function chatOk(content = "OK", stream = false): Response {
  if (stream) {
    const chunk1 = {
      id: "synthetic-chat-ok",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model: "zai-glm-5-4",
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
    };
    const chunk2 = {
      id: "synthetic-chat-ok",
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model: "zai-glm-5-4",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    };
    return new Response(`data: ${JSON.stringify(chunk1)}\n\ndata: ${JSON.stringify(chunk2)}\n\ndata: [DONE]\n\n`, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }
  return Response.json({
    id: "synthetic-chat-ok",
    object: "chat.completion",
    created: 1_700_000_000,
    model: "zai-glm-5-4",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
  });
}

describe("Mistral APIKeyScope.* 403 refusal parsing & guards", () => {
  test("recognizes Mistral model-scope 403 across supported body envelopes", () => {
    for (const body of [
      VIBE_SCOPE_JSON,
      VIBE_SCOPE_OPENAI_JSON,
      JSON.stringify({ detail: `${VIBE_SCOPE_SENTENCE}.` }),
      JSON.stringify({ error: VIBE_SCOPE_SENTENCE }),
      VIBE_SCOPE_SENTENCE,
      `Provider error 403: ${VIBE_SCOPE_JSON}`,
      "model zai-glm-5-4 IS NOT AVAILABLE for api key with scope APIKeyScope.vibe",
    ]) {
      expect(parseMistralKeyScopeRefusal(403, body)).toEqual({
        model: "zai-glm-5-4",
        scope: "APIKeyScope.vibe",
      });
      expect(isMistralKeyScopeRefusal(MISTRAL_PROVIDER, 403, body)).toBe(true);
    }
  });

  test("rejects non-403 statuses, ordinary 403s, auth envelopes, trailing text, and oversized bodies", () => {
    for (const status of [200, 400, 401, 402, 429, 500]) {
      expect(parseMistralKeyScopeRefusal(status, VIBE_SCOPE_JSON)).toBeNull();
    }
    for (const body of [
      JSON.stringify({ message: "Forbidden" }),
      JSON.stringify({ error: { message: "Invalid API key", type: "authentication_error", code: "invalid_api_key" } }),
      JSON.stringify({ error: { message: VIBE_SCOPE_SENTENCE, type: "authentication_error" } }),
      JSON.stringify({ error: { message: VIBE_SCOPE_SENTENCE, code: "invalid_api_key" } }),
      JSON.stringify({ message: "Model zai-glm-5-4 is not available" }),
      JSON.stringify({ message: "Model zai-glm-5-4 is not available for API key with scope sk-secret123" }),
      JSON.stringify({ message: `${VIBE_SCOPE_SENTENCE}. Extra suffix` }),
      "x".repeat(9 * 1024),
      "",
    ]) {
      expect(parseMistralKeyScopeRefusal(403, body)).toBeNull();
      expect(isMistralKeyScopeRefusal(MISTRAL_PROVIDER, 403, body)).toBe(false);
    }
  });

  test("enforces canonical Mistral Chat host and auth guard", () => {
    for (const url of [
      "https://api.mistral.ai/v1",
      "https://api.mistral.ai/v1/",
      "https://API.MISTRAL.AI:443/v1",
    ]) {
      expect(isMistralKeyScopeRefusal({ ...MISTRAL_PROVIDER, baseUrl: url }, 403, VIBE_SCOPE_JSON)).toBe(true);
    }
    for (const bad of [
      { ...MISTRAL_PROVIDER, baseUrl: "https://api.openai.com/v1" },
      { ...MISTRAL_PROVIDER, baseUrl: "https://api.mistral.ai.evil.test/v1" },
      { ...MISTRAL_PROVIDER, baseUrl: "http://api.mistral.ai/v1" },
      { ...MISTRAL_PROVIDER, baseUrl: "https://api.mistral.ai/v1?x=1" },
      { ...MISTRAL_PROVIDER, adapter: "openai-responses" },
      { ...MISTRAL_PROVIDER, authMode: "oauth" as const },
      { ...MISTRAL_PROVIDER, authMode: "forward" as const },
    ]) {
      expect(isMistralKeyScopeRefusal(bad, 403, VIBE_SCOPE_JSON)).toBe(false);
    }
  });

  test("formats a clear, secret-free hint and avoids credential-rejected cause", async () => {
    const logCtx: { causeHint?: RequestFailureCause } = {};
    const result = mistralKeyScopeRefusalResponse(MISTRAL_PROVIDER, 403, VIBE_SCOPE_JSON, logCtx);
    expect(result).toBeDefined();
    expect(result!.response.status).toBe(403);
    expect(logCtx.causeHint).toBe("policy-refusal");
    expect(deriveRequestFailureCause({ status: 403, causeHint: logCtx.causeHint })).toBe("policy-refusal");
    const json = await result!.response.json() as { error: { message: string; type: string; code: string } };
    expect(json.error.type).toBe("permission_error");
    expect(json.error.code).toBe("permission_denied");
    expect(json.error.message).toContain("zai-glm-5-4");
    expect(json.error.message).toContain("APIKeyScope.vibe");
    expect(json.error.message).toContain("standard Mistral API key");
    expect(json.error.message).not.toContain("synthetic-mistral-vibe-key");
    expect(json.error.message).toBe(formatMistralKeyScopeRefusalMessage({ model: "zai-glm-5-4", scope: "APIKeyScope.vibe" }));
  });

  test("never qualifies as a permanent account refusal for auto-pause", async () => {
    expect(classifyPermanentAccountRefusal(403, JSON.parse(VIBE_SCOPE_JSON))).toBeUndefined();
    expect(classifyPermanentAccountRefusal(403, JSON.parse(VIBE_SCOPE_OPENAI_JSON))).toBeUndefined();
    expect(await permanentAccountRefusalEvidence(new Response(VIBE_SCOPE_OPENAI_JSON, { status: 403 }))).toBeUndefined();
  });
});

describe("Mistral APIKeyScope.* request-local key-pool failover", () => {
  test("unit: walks sibling keys without mutating saved active key or cooling Vibe key", () => {
    process.env.SYNTHETIC_MISTRAL_VIBE_KEY = "resolved-vibe-key";
    process.env.SYNTHETIC_MISTRAL_STD_KEY = "resolved-std-key";
    const config = {
      providers: {
        mistral: {
          adapter: "openai-chat",
          baseUrl: MISTRAL_BASE_URL,
          authMode: "key",
          cacheAffinity: "off",
          apiKey: "${SYNTHETIC_MISTRAL_VIBE_KEY}",
          apiKeySelectionRevision: "rev-1",
          apiKeyPool: [
            { id: "vibe-id", key: "${SYNTHETIC_MISTRAL_VIBE_KEY}" },
            { id: "paused-id", key: "paused-key", disabled: true },
            { id: "std-id", key: "${SYNTHETIC_MISTRAL_STD_KEY}" },
          ],
        },
      },
    } as unknown as OcxConfig;
    const routed: OcxProviderConfig = {
      ...config.providers.mistral!,
      apiKey: "resolved-vibe-key",
      _apiKeyAttempt: { entryId: "vibe-id", reference: "${SYNTHETIC_MISTRAL_VIBE_KEY}", revision: "rev-1" },
    };
    const now = 1_700_000_000_000;
    const tried = new Set<string>(["resolved-vibe-key"]);
    const next = rotateProviderTransportOnMistralKeyScope(config, "mistral", routed, 403, VIBE_SCOPE_JSON, {
      now,
      attemptedKey: routed.apiKey,
      excludedKeys: tried,
    });
    expect(next).not.toBeNull();
    expect(next!.apiKey).toBe("resolved-std-key");
    expect(next!._apiKeyAttempt).toMatchObject({ entryId: "std-id", reference: "${SYNTHETIC_MISTRAL_STD_KEY}", revision: "rev-1", requestLocal: true });
    // Saved active key and cooldown state remain untouched so Vibe models still use vibe-id.
    expect(config.providers.mistral!.apiKey).toBe("${SYNTHETIC_MISTRAL_VIBE_KEY}");
    expect(getKeyCooldownUntil("mistral", "vibe-id", now)).toBeNull();
    expect(providerApiKeySelectionIsCurrent(config, "mistral", next!)).toBe(true);

    // Manual selection revision bump invalidates the request-local selection immediately.
    config.providers.mistral!.apiKeySelectionRevision = "rev-2";
    expect(providerApiKeySelectionIsCurrent(config, "mistral", next!)).toBe(false);

    // Once std-id is also in excludedKeys, no further rotation occurs (bounded walk).
    config.providers.mistral!.apiKeySelectionRevision = "rev-1";
    tried.add("resolved-std-key");
    expect(rotateProviderTransportOnMistralKeyScope(config, "mistral", next!, 403, VIBE_SCOPE_JSON, {
      now,
      attemptedKey: next!.apiKey,
      excludedKeys: tried,
    })).toBeNull();
  });

  test("unit: a request-local 401 on the saved key cools it without publishing the replacement", () => {
    const pool = ["scoped", "saved", "other"].map(id => ({ id, key: `synthetic-${id}` }));
    const provider = {
      ...MISTRAL_PROVIDER, apiKey: pool[1]!.key, apiKeyPool: pool, apiKeySelectionRevision: "rev-pool",
    };
    const config = { port: 0, defaultProvider: "mistral", providers: { mistral: provider } } as OcxConfig;
    saveConfig(config);
    const routed = {
      ...provider,
      _apiKeyAttempt: { entryId: "saved", reference: provider.apiKey, revision: "rev-pool", requestLocal: true },
    };
    const next = rotateProviderTransportOn401(config, "mistral", routed, {
      attemptedKey: routed.apiKey, excludedKeys: new Set([pool[0]!.key, routed.apiKey]),
    });
    expect(config.providers.mistral!.apiKey).toBe(pool[1]!.key);
    expect(loadConfig().providers.mistral!.apiKey).toBe(pool[1]!.key);
    expect(config.providers.mistral!.apiKeySelectionRevision).toBe("rev-pool");
    expect(getKeyCooldownUntil("mistral", "saved")).not.toBeNull();
    expect(next?._apiKeyAttempt).toMatchObject({ entryId: "other", requestLocal: true });
  });

  test("unit: requestLocal fails closed when entryId or reference is missing/empty (no active-key fallback)", () => {
    const config = {
      providers: {
        mistral: {
          adapter: "openai-chat",
          baseUrl: MISTRAL_BASE_URL,
          authMode: "key",
          apiKey: "synthetic-vibe-key",
          apiKeySelectionRevision: "rev-1",
          apiKeyPool: [
            { id: "vibe-id", key: "synthetic-vibe-key" },
            { id: "", key: "synthetic-nameless-key" },
          ],
        },
      },
    } as unknown as OcxConfig;
    const malformedSelection: OcxProviderConfig = {
      ...config.providers.mistral!,
      apiKey: "synthetic-nameless-key",
      _apiKeyAttempt: { entryId: "", reference: "synthetic-nameless-key", revision: "rev-1", requestLocal: true },
    };
    expect(providerApiKeySelectionIsCurrent(config, "mistral", malformedSelection)).toBe(false);
    expect(resolveCurrentProviderApiKeyTransport(config, "mistral", malformedSelection)).toBeNull();

    const missingRef: OcxProviderConfig = {
      ...config.providers.mistral!,
      apiKey: "synthetic-nameless-key",
      _apiKeyAttempt: { entryId: "vibe-id", reference: "", revision: "rev-1", requestLocal: true },
    };
    expect(resolveCurrentProviderApiKeyTransport(config, "mistral", missingRef)).toBeNull();

    // Rotator skips pool entries with empty id or key so a malformed entry cannot trigger a loop.
    const routedVibe: OcxProviderConfig = {
      ...config.providers.mistral!,
      _apiKeyAttempt: { entryId: "vibe-id", reference: "synthetic-vibe-key", revision: "rev-1" },
    };
    expect(rotateProviderTransportOnMistralKeyScope(config, "mistral", routedVibe, 403, VIBE_SCOPE_JSON, {
      attemptedKey: "synthetic-vibe-key",
      excludedKeys: new Set(["synthetic-vibe-key"]),
    })).toBeNull();
  });

  for (const lane of ["chat", "responses"] as const) {
    test(`${lane}: rotates past Vibe key to standard key for zai-glm-5-4 and keeps Vibe key warm for Vibe models`, async () => {
      releaseSpendHome = acquireOwnedSpendHome();
      const sent: Array<{ model: string; auth: string | null }> = [];
      globalThis.fetch = (async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
        const auth = new Headers(init?.headers).get("authorization");
        sent.push({ model: body.model ?? "", auth });
        if (body.model === "zai-glm-5-4" && auth === "Bearer synthetic-vibe-key") {
          return new Response(VIBE_SCOPE_JSON, { status: 403, headers: { "content-type": "application/json" } });
        }
        return chatOk(`${body.model}:${auth}`);
      }) as typeof fetch;

      const config = {
        port: 0,
        defaultProvider: "mistral",
        providers: {
          mistral: {
            adapter: "openai-chat",
            baseUrl: MISTRAL_BASE_URL,
            authMode: "key",
            cacheAffinity: "off",
            apiKey: "synthetic-vibe-key",
            apiKeySelectionRevision: "rev-initial",
            accountAutoPause: { enabled: true, consecutiveFailures: 1 },
            apiKeyPool: [
              { id: "vibe-1", key: "synthetic-vibe-key" },
              { id: "std-1", key: "synthetic-std-key" },
            ],
          },
        },
      } as unknown as OcxConfig;
      saveConfig(config);

      const sendRequest = (model: string) => {
        const logCtx: Record<string, unknown> = {};
        return lane === "chat"
          ? handleChatCompletions(new Request("http://localhost/v1/chat/completions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: `mistral/${model}`, messages: [{ role: "user", content: "hi" }], stream: false }),
          }), config, logCtx as never)
          : handleResponses(new Request("http://localhost/v1/responses", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: `mistral/${model}`, input: "hi", stream: false }),
          }), config, logCtx as never);
      };

      const glmResponse = await sendRequest("zai-glm-5-4");
      expect(glmResponse.status).toBe(200);
      expect(sent).toEqual([
        { model: "zai-glm-5-4", auth: "Bearer synthetic-vibe-key" },
        { model: "zai-glm-5-4", auth: "Bearer synthetic-std-key" },
      ]);
      // Vibe key stays active, uncooled, and unpaused!
      expect(config.providers.mistral!.apiKey).toBe("synthetic-vibe-key");
      expect(config.providers.mistral!.apiKeyPool![0]!.disabled).toBeFalsy();
      expect(getKeyCooldownUntil("mistral", "vibe-1")).toBeNull();

      // Next request for a Vibe model uses the Vibe key directly on attempt 1.
      const vibeResponse = await sendRequest("codestral-latest");
      expect(vibeResponse.status).toBe(200);
      expect(sent[2]).toEqual({ model: "codestral-latest", auth: "Bearer synthetic-vibe-key" });
    });

    test(`${lane}: walks past multiple Vibe keys in a 3-key pool to reach a standard key`, async () => {
      releaseSpendHome = acquireOwnedSpendHome();
      const auths: (string | null)[] = [];
      globalThis.fetch = (async (_input, init) => {
        const auth = new Headers(init?.headers).get("authorization");
        auths.push(auth);
        if (auth === "Bearer synthetic-std-3") return chatOk("ok-from-std-3");
        return new Response(VIBE_SCOPE_JSON, { status: 403, headers: { "content-type": "application/json" } });
      }) as typeof fetch;

      const config = {
        port: 0,
        defaultProvider: "mistral",
        providers: {
          mistral: {
            adapter: "openai-chat",
            baseUrl: MISTRAL_BASE_URL,
            authMode: "key",
            apiKey: "synthetic-vibe-1",
            apiKeySelectionRevision: "rev-3key",
            apiKeyPool: [
              { id: "vibe-1", key: "synthetic-vibe-1" },
              { id: "vibe-2", key: "synthetic-vibe-2" },
              { id: "std-3", key: "synthetic-std-3" },
            ],
          },
        },
      } as unknown as OcxConfig;
      saveConfig(config);

      const logCtx: Record<string, unknown> = {};
      const res = lane === "chat"
        ? await handleChatCompletions(new Request("http://localhost/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "mistral/zai-glm-5-4", messages: [{ role: "user", content: "hi" }], stream: false }),
        }), config, logCtx as never)
        : await handleResponses(new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "mistral/zai-glm-5-4", input: "hi", stream: false }),
        }), config, logCtx as never);

      expect(res.status).toBe(200);
      expect(auths).toEqual(["Bearer synthetic-vibe-1", "Bearer synthetic-vibe-2", "Bearer synthetic-std-3"]);
      expect(config.providers.mistral!.apiKey).toBe("synthetic-vibe-1");
      expect(getKeyCooldownUntil("mistral", "vibe-1")).toBeNull();
      expect(getKeyCooldownUntil("mistral", "vibe-2")).toBeNull();
    });

    test.each([
      [429, 3, "static"], [401, 3, "static"], [401, 2, "static"], [401, 3, "distributed"],
      [401, 3, "removed"], [429, 3, "removed"],
    ] as const)(
      `${lane}: scope refusal then %i with %i keys (%s) visits only eligible keys`, async (status, size, mode) => {
      releaseSpendHome = acquireOwnedSpendHome();
      const keyA = `synthetic-vibe-a-${lane}`;
      // The Mistral pacer keeps a refused key on hold for its whole Retry-After, across cases in this
      // process. A key shared by two cases would make the second one wait out the first one's 30 s.
      const keyB = `synthetic-std-b-${lane}-${status}-${size}-${mode}`;
      const keyC = `synthetic-std-c-${lane}`;
      const auths: (string | null)[] = [];
      globalThis.fetch = (async (_input, init) => {
        const auth = new Headers(init?.headers).get("authorization");
        auths.push(auth);
        if (auth === `Bearer ${keyA}`) {
          return new Response(VIBE_SCOPE_JSON, { status: 403, headers: { "content-type": "application/json" } });
        }
        if (auth === `Bearer ${keyB}`) {
          // The in-flight request still has the old snapshot when the provider disappears.
          if (mode === "removed") saveConfig({ ...config, defaultProvider: "other", providers: { other: MISTRAL_PROVIDER } });
          return new Response(JSON.stringify({ message: status === 401 ? "Unauthorized" : "Rate limit exceeded" }), {
            status,
            headers: { "content-type": "application/json", ...(status === 429 ? { "retry-after": mode === "removed" ? "1" : "30" } : {}) },
          });
        }
        return chatOk("ok-from-std-c");
      }) as typeof fetch;

      const config = {
        port: 0,
        defaultProvider: "mistral",
        providers: {
          mistral: {
            adapter: "openai-chat",
            baseUrl: MISTRAL_BASE_URL,
            authMode: "key",
            cacheAffinity: "off",
            apiKey: keyA,
            apiKeySelectionRevision: `rev-mixed-403-${status}-${lane}`,
            ...(mode === "removed" ? { retryOn429: { enabled: false } } : {}),
            ...(mode === "distributed" ? { requestPacing: { enabled: true, keySelection: "round-robin" } } : {}),
            apiKeyPool: [
              { id: "vibe-a", key: keyA },
              { id: "std-b", key: keyB },
              { id: "std-c", key: keyC },
            ].slice(0, size),
          },
        },
      } as unknown as OcxConfig;
      saveConfig(config);

      const logCtx: Record<string, unknown> = {};
      const res = lane === "chat"
        ? await handleChatCompletions(new Request("http://localhost/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "mistral/zai-glm-5-4", messages: [{ role: "user", content: "hi" }], stream: false }),
        }), config, logCtx as never)
        : await handleResponses(new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "mistral/zai-glm-5-4", input: "hi", stream: false }),
        }), config, logCtx as never);

      const canContinue = size === 3 && mode !== "removed";
      expect(auths).toEqual([`Bearer ${keyA}`, `Bearer ${keyB}`, `Bearer ${keyC}`].slice(0, canContinue ? 3 : 2));
      expect(res.status).toBe(canContinue ? 200 : status);
      expect(config.providers.mistral!.apiKeySelectionRevision).toBe(`rev-mixed-403-${status}-${lane}`);
      expect(config.providers.mistral!.apiKey).toBe(keyA);
      expect(getKeyCooldownUntil("mistral", "vibe-a")).toBeNull();
      if (mode === "removed") {
        const saved = loadConfig();
        expect(saved.defaultProvider).toBe("other");
        expect(saved.providers.mistral).toBeUndefined();
        expect(getKeyCooldownUntil("mistral", "std-b")).toBeNull();
      } else expect(getKeyCooldownUntil("mistral", "std-b")).not.toBeNull();
      expect(getKeyCooldownUntil("mistral", "std-c")).toBeNull();
    });

    test.each(["cool", "distributed", "exhaust", "exhaust403", "exhaust429", "reselect", "cancel", "network"] as const)(
      `${lane}: queued scope hop respects exclusions on %s`, async mode => {
      releaseSpendHome = acquireOwnedSpendHome();
      const exhausted = mode.startsWith("exhaust");
      const status = mode === "exhaust403" ? 403 : mode === "exhaust429" ? 429 : 401;
      const pool = ["scoped", "rejected", "queued", "last"].slice(0, exhausted ? 3 : 4)
        .map(id => ({ id, key: `synthetic-${lane}-${mode}-${id}` }));
      const [a, b, c, d] = pool;
      const provider: OcxProviderConfig = {
        ...MISTRAL_PROVIDER, apiKey: a!.key, apiKeyPool: pool, apiKeySelectionRevision: "initial", cacheAffinity: "off",
        retryOn429: { enabled: false },
        requestPacing: { enabled: true, keys: { maxConcurrentRequests: 1 },
          ...(mode === "distributed" ? { keySelection: "round-robin" as const } : {}) },
      };
      const config = { port: 0, defaultProvider: "mistral", providers: { mistral: provider } } as OcxConfig;
      saveConfig(config);
      const seen: string[] = [];
      globalThis.fetch = (async (_input, init) => {
        const auth = new Headers(init?.headers).get("authorization");
        const id = pool.find(entry => auth === `Bearer ${entry.key}`)?.id;
        seen.push(id ?? "unknown");
        if (seen.length === 1) return new Response(VIBE_SCOPE_JSON, { status: 403 });
        if (seen.length === 2) {
          if (status === 403) return new Response(VIBE_SCOPE_JSON.replace(".vibe", ".second"), { status });
          if (status === 429) return Response.json({ message: "Rate limit exceeded" }, { status, headers: { "retry-after": "7" } });
          return Response.json({ message: "Unauthorized" }, { status });
        }
        if (mode === "network") throw new Error("synthetic dispatch failure");
        return chatOk();
      }) as typeof fetch;
      const lease = await waitForProviderRequestSlot("mistral", { ...provider, apiKey: c!.key });
      const controller = new AbortController();
      const request = new Request(`http://localhost/v1/${lane === "chat" ? "chat/completions" : "responses"}`, {
        method: "POST", signal: controller.signal, headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "mistral/zai-glm-5-4", stream: false,
          ...(lane === "chat" ? { messages: [{ role: "user", content: "hi" }] } : { input: "hi" }) }),
      });
      const log = {} as RequestLogContext;
      const pending = (lane === "chat" ? handleChatCompletions : handleResponses)(request, config, log);
      const pacing = () => providerRequestPacingStatus("mistral", provider);
      try {
        const deadline = Date.now() + 5000;
        while (!pacing().queued && Date.now() < deadline) await Bun.sleep(5);
        expect(pacing().keys?.find(row => row.id === c!.id)?.queued).toBe(1);
        expect(seen).toEqual([a!.id, b!.id]);
        if (mode === "cancel") controller.abort();
        else if (mode === "reselect") {
          config.providers.mistral = { ...provider, apiKey: d!.key, apiKeySelectionRevision: "manual" };
          saveConfig(config);
        } else setKeyCooldown("mistral", c!.id, Date.now() + 60_000);
        lease.release();
        const response = await pending;
        const replaced = mode === "cool" || mode === "distributed" || mode === "network";
        expect(seen).toEqual(replaced ? [a!.id, b!.id, d!.id] : [a!.id, b!.id]);
        expect(response.status).toBe(exhausted ? status : mode === "cancel" ? 499 : mode === "reselect" || mode === "network" ? 502 : 200);
        if (exhausted) {
          const body = await response.json() as { error: { message: string; type: string } };
          expect(body.error.message).toBeTruthy();
          if (status === 401 && lane === "chat") expect(body.error.type).toBe("authentication_error");
          if (status === 401 && lane === "responses") expect(body.error.message).toContain("Unauthorized");
          if (status === 403) expect(body.error.message).toContain("APIKeyScope.second");
          if (status === 429) expect(response.headers.get("retry-after")).toBe("7");
          expect(log.accountLogLabel).toBe(apiKeyAccountLogLabel("mistral", { entryId: b!.id, reference: b!.key }));
          expect(log.attempts?.map(attempt => attempt.sendCount)).toEqual([1, 1]);
        }
        expect(pacing().keys?.find(row => row.id === "last")?.starts ?? 0).toBe(replaced ? 1 : 0);
        expect(pacing().inFlight).toBe(0);
        expect(loadConfig().providers.mistral!.apiKey).toBe(mode === "reselect" ? d!.key : a!.key);
        expect(getKeyCooldownUntil("mistral", a!.id)).toBeNull();
      } finally {
        controller.abort();
        lease.release();
        await pending.catch(() => {});
      }
    });

    test(`${lane}: empty-id pool entry fails closed without looping and returns 403 scope hint`, async () => {
      releaseSpendHome = acquireOwnedSpendHome();
      let calls = 0;
      globalThis.fetch = (async () => {
        calls += 1;
        return new Response(VIBE_SCOPE_JSON, { status: 403, headers: { "content-type": "application/json" } });
      }) as typeof fetch;

      const config = {
        port: 0,
        defaultProvider: "mistral",
        providers: {
          mistral: {
            adapter: "openai-chat",
            baseUrl: MISTRAL_BASE_URL,
            authMode: "key",
            apiKey: "synthetic-vibe-key",
            apiKeySelectionRevision: "rev-empty-id",
            apiKeyPool: [
              { id: "vibe-1", key: "synthetic-vibe-key" },
              { id: "", key: "synthetic-nameless-key" },
            ],
          },
        },
      } as unknown as OcxConfig;
      saveConfig(config);

      const logCtx: { causeHint?: RequestFailureCause } = {};
      const res = lane === "chat"
        ? await handleChatCompletions(new Request("http://localhost/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "mistral/zai-glm-5-4", messages: [{ role: "user", content: "hi" }], stream: false }),
        }), config, logCtx as never)
        : await handleResponses(new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "mistral/zai-glm-5-4", input: "hi", stream: false }),
        }), config, logCtx as never);

      expect(res.status).toBe(403);
      expect(calls).toBe(1);
      expect(logCtx.causeHint).toBe("policy-refusal");
    });

    test(`${lane}: distributed round-robin pool rotates past Vibe key to standard key without cooling Vibe key`, async () => {
      releaseSpendHome = acquireOwnedSpendHome();
      const auths: (string | null)[] = [];
      globalThis.fetch = (async (_input, init) => {
        const auth = new Headers(init?.headers).get("authorization");
        auths.push(auth);
        if (auth === "Bearer synthetic-rr-std") return chatOk("ok-rr-std");
        return new Response(VIBE_SCOPE_JSON, { status: 403, headers: { "content-type": "application/json" } });
      }) as typeof fetch;

      const config = {
        port: 0,
        defaultProvider: "mistral",
        providers: {
          mistral: {
            adapter: "openai-chat",
            baseUrl: MISTRAL_BASE_URL,
            authMode: "key",
            cacheAffinity: "off",
            apiKey: "synthetic-rr-vibe",
            apiKeySelectionRevision: "rev-rr",
            requestPacing: { enabled: true, keySelection: "round-robin" },
            apiKeyPool: [
              { id: "rr-vibe", key: "synthetic-rr-vibe" },
              { id: "rr-std", key: "synthetic-rr-std" },
            ],
          },
        },
      } as unknown as OcxConfig;
      saveConfig(config);

      const logCtx: Record<string, unknown> = {};
      const res = lane === "chat"
        ? await handleChatCompletions(new Request("http://localhost/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "mistral/zai-glm-5-4", messages: [{ role: "user", content: "hi" }], stream: false }),
        }), config, logCtx as never)
        : await handleResponses(new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "mistral/zai-glm-5-4", input: "hi", stream: false }),
        }), config, logCtx as never);

      expect(res.status).toBe(200);
      expect(auths).toEqual(["Bearer synthetic-rr-vibe", "Bearer synthetic-rr-std"]);
      expect(config.providers.mistral!.apiKey).toBe("synthetic-rr-vibe");
      expect(getKeyCooldownUntil("mistral", "rr-vibe")).toBeNull();
    });

    test(`${lane}: combo hops past Mistral APIKeyScope 403 to backup target, and terminal combo returns scope hint + policy-refusal`, async () => {
      releaseSpendHome = acquireOwnedSpendHome();
      const hosts: string[] = [];
      globalThis.fetch = (async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean };
        hosts.push(new URL(url).hostname);
        if (url.includes("api.mistral.ai")) {
          return new Response(VIBE_SCOPE_JSON, { status: 403, headers: { "content-type": "application/json" } });
        }
        return chatOk("backup-ok", body.stream === true);
      }) as typeof fetch;

      const hopComboId = `mistral-scope-hop-${lane}`;
      const terminalComboId = `mistral-scope-terminal-${lane}`;
      const config = {
        port: 0,
        providers: {
          mistral: {
            adapter: "openai-chat",
            baseUrl: MISTRAL_BASE_URL,
            authMode: "key",
            apiKey: "synthetic-combo-vibe",
          },
          backup: {
            adapter: "openai-chat",
            baseUrl: "https://backup.example.test/v1",
            authMode: "key",
            apiKey: "synthetic-backup-key",
          },
        },
        combos: {
          [hopComboId]: {
            strategy: "failover",
            targets: [
              { provider: "mistral", model: "zai-glm-5-4" },
              { provider: "backup", model: "zai-glm-5-4" },
            ],
          },
          [terminalComboId]: {
            strategy: "failover",
            targets: [{ provider: "mistral", model: "zai-glm-5-4" }],
          },
        },
      } as unknown as OcxConfig;
      saveConfig(config);

      const sendCombo = (comboId: string, logCtx: Record<string, unknown>) => lane === "chat"
        ? handleChatCompletions(new Request("http://localhost/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: `combo/${comboId}`, messages: [{ role: "user", content: "hi" }], stream: false }),
        }), config, logCtx as never)
        : handleResponses(new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: `combo/${comboId}`, input: "hi", stream: false }),
        }), config, logCtx as never);

      const hopRes = await sendCombo(hopComboId, {});
      expect(hopRes.status).toBe(200);
      expect(hosts).toEqual(["api.mistral.ai", "backup.example.test"]);

      const terminalLogCtx: { causeHint?: RequestFailureCause } = {};
      const terminalRes = await sendCombo(terminalComboId, terminalLogCtx as Record<string, unknown>);
      expect(terminalRes.status).toBe(403);
      expect(terminalLogCtx.causeHint).toBe("policy-refusal");
      const terminalBody = await terminalRes.json() as { error: { message: string; type: string; code: string } };
      expect(terminalBody.error.message).toContain("APIKeyScope.vibe");
      expect(terminalBody.error.message).toContain("standard Mistral API key");
    });

    test(`${lane}: single Vibe key returns 403 scope hint without misclassifying as credential-rejected`, async () => {
      releaseSpendHome = acquireOwnedSpendHome();
      let calls = 0;
      globalThis.fetch = (async () => {
        calls += 1;
        return new Response(VIBE_SCOPE_JSON, { status: 403, headers: { "content-type": "application/json" } });
      }) as typeof fetch;

      const config = {
        port: 0,
        defaultProvider: "mistral",
        providers: {
          mistral: {
            adapter: "openai-chat",
            baseUrl: MISTRAL_BASE_URL,
            authMode: "key",
            apiKey: "synthetic-single-vibe-key",
            accountAutoPause: { enabled: true, consecutiveFailures: 1 },
          },
        },
      } as unknown as OcxConfig;
      saveConfig(config);

      const logCtx: { causeHint?: RequestFailureCause } = {};
      const res = lane === "chat"
        ? await handleChatCompletions(new Request("http://localhost/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "mistral/zai-glm-5-4", messages: [{ role: "user", content: "hi" }], stream: false }),
        }), config, logCtx as never)
        : await handleResponses(new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "mistral/zai-glm-5-4", input: "hi", stream: false }),
        }), config, logCtx as never);

      expect(res.status).toBe(403);
      expect(calls).toBe(1);
      expect(logCtx.causeHint).toBe("policy-refusal");
      const body = await res.json() as { error: { message: string; type: string; code: string } };
      expect(body.error.type).toBe("permission_error");
      expect(body.error.message).toContain("APIKeyScope.vibe");
      expect(body.error.message).toContain("standard Mistral API key");
      expect(body.error.message).not.toContain("synthetic-single-vibe-key");
    });

    test(`${lane}: all keys scope-refused stops cleanly without looping and returns 403 scope hint`, async () => {
      releaseSpendHome = acquireOwnedSpendHome();
      const auths: (string | null)[] = [];
      globalThis.fetch = (async (_input, init) => {
        auths.push(new Headers(init?.headers).get("authorization"));
        return new Response(VIBE_SCOPE_JSON, { status: 403, headers: { "content-type": "application/json" } });
      }) as typeof fetch;

      const config = {
        port: 0,
        defaultProvider: "mistral",
        providers: {
          mistral: {
            adapter: "openai-chat",
            baseUrl: MISTRAL_BASE_URL,
            authMode: "key",
            apiKey: "synthetic-vibe-key-1",
            apiKeySelectionRevision: "rev-all-vibe",
            accountAutoPause: { enabled: true, consecutiveFailures: 1 },
            apiKeyPool: [
              { id: "vibe-1", key: "synthetic-vibe-key-1" },
              { id: "vibe-2", key: "synthetic-vibe-key-2" },
            ],
          },
        },
      } as unknown as OcxConfig;
      saveConfig(config);

      const logCtx: { causeHint?: RequestFailureCause } = {};
      const res = lane === "chat"
        ? await handleChatCompletions(new Request("http://localhost/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "mistral/zai-glm-5-4", messages: [{ role: "user", content: "hi" }], stream: false }),
        }), config, logCtx as never)
        : await handleResponses(new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "mistral/zai-glm-5-4", input: "hi", stream: false }),
        }), config, logCtx as never);

      expect(res.status).toBe(403);
      expect(logCtx.causeHint).toBe("policy-refusal");
      expect(auths).toEqual(["Bearer synthetic-vibe-key-1", "Bearer synthetic-vibe-key-2"]);
      const body = await res.json() as { error: { message: string; type: string; code: string } };
      expect(body.error.type).toBe("permission_error");
      expect(body.error.message).toContain("APIKeyScope.vibe");
      expect(body.error.message).toContain("standard Mistral API key");
      expect(body.error.message).not.toContain("synthetic-vibe-key");
      expect(config.providers.mistral!.apiKey).toBe("synthetic-vibe-key-1");
      expect(config.providers.mistral!.apiKeyPool!.every(entry => !entry.disabled)).toBe(true);
      expect(getKeyCooldownUntil("mistral", "vibe-1")).toBeNull();
      expect(getKeyCooldownUntil("mistral", "vibe-2")).toBeNull();
    });

    test(`${lane}: ordinary 403 and non-Mistral host 403 never trigger scope rotation or rewrite`, async () => {
      releaseSpendHome = acquireOwnedSpendHome();
      let calls = 0;
      globalThis.fetch = (async (input) => {
        calls += 1;
        const url = String(input);
        const body = url.includes("api.mistral.ai")
          ? JSON.stringify({ error: { message: "Forbidden", type: "permission_error" } })
          : VIBE_SCOPE_JSON;
        return new Response(body, { status: 403, headers: { "content-type": "application/json" } });
      }) as typeof fetch;

      const config = {
        port: 0,
        providers: {
          mistral: {
            adapter: "openai-chat",
            baseUrl: MISTRAL_BASE_URL,
            authMode: "key",
            apiKey: "synthetic-key-1",
            apiKeyPool: [
              { id: "k1", key: "synthetic-key-1" },
              { id: "k2", key: "synthetic-key-2" },
            ],
          },
          "other-provider": {
            adapter: "openai-chat",
            baseUrl: "https://api.example.test/v1",
            authMode: "key",
            apiKey: "synthetic-other-1",
            apiKeyPool: [
              { id: "o1", key: "synthetic-other-1" },
              { id: "o2", key: "synthetic-other-2" },
            ],
          },
        },
      } as unknown as OcxConfig;
      saveConfig(config);

      for (const target of ["mistral/zai-glm-5-4", "other-provider/zai-glm-5-4"]) {
        calls = 0;
        const logCtx: Record<string, unknown> = {};
        const res = lane === "chat"
          ? await handleChatCompletions(new Request("http://localhost/v1/chat/completions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: target, messages: [{ role: "user", content: "hi" }], stream: false }),
          }), config, logCtx as never)
          : await handleResponses(new Request("http://localhost/v1/responses", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: target, input: "hi", stream: false }),
          }), config, logCtx as never);
        expect(res.status).toBe(403);
        expect(calls).toBe(1);
        const json = await res.json() as { error: { message: string } };
        expect(json.error.message).not.toContain("standard Mistral API key");
      }
    });
  }
});
