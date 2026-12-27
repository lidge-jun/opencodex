/**
 * What a provider save keeps (#5563): operator compatibility settings survive an
 * unrelated POST overwrite with the same name, and none of them, nor the stored key pool, follow
 * the provider to a new destination.
 *
 * Each survival case saves through the management API, reloads the config from disk, routes the
 * provider the way a request would, and checks the next outgoing chat body. The expected body is
 * compared with the one built without the setting, so a probe that the setting does not affect
 * fails instead of passing vacuously.
 *
 * The two reasoning lists' PATCH and dashboard-save cases live in
 * management-provider-reasoning-lists.test.ts.
 */
import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildOpenAIChatPassthroughRequest, createOpenAIChatAdapter } from "../../src/adapters/openai-chat";
import { createResponsesPassthroughAdapter } from "../../src/adapters/openai-responses";
import { planAnthropicServerTools } from "../../src/adapters/anthropic/advisor-tool";
import { videoWireFor } from "../../src/images/video-wire";
import { withTestTranslatorBudget } from "../helpers/translator-budget";
import { loadConfig, saveConfig } from "../../src/config";
import * as modelEntitlements from "../../src/codex/model-entitlements";
import * as destinationPolicy from "../../src/lib/destination-policy";
import { parseRequest } from "../../src/responses/parser";
import { clearReasoningReplayCacheForTests } from "../../src/responses/reasoning-replay-cache";
import { rateLimitRetryPolicyFor, resetReplayPolicyFor, transientRetryPolicyFor } from "../../src/providers/key-failover";
import { routeModel } from "../../src/router";
import { startServer } from "../../src/server";
import {
  PROVIDER_COMPAT_CARRY_FIELDS,
  PROVIDER_REASONING_WIRE_FORMATS,
  providerOverwriteKeepsDestination,
  sampleProviderOverwrite,
  type ProviderCompatCarryField,
} from "../../src/server/management/provider-overwrite-carry";
import type { OcxProviderConfig } from "../../src/types";
import { providerInfersMessagePhase } from "../../src/server/responses-phase-inference";
import { managementFetch as fetch } from "../helpers/management-auth";
import { config } from "../helpers/management-relative-send-paths";
import { removeTreeWithRetry } from "../helpers/remove-tree";

setDefaultTimeout(60_000);

const MODEL = "relay-thinker";
const BASE_URL = "https://relay.example/v1";
const WIRE_FORMAT = PROVIDER_REASONING_WIRE_FORMATS[0]!;

const previousHome = process.env.OPENCODEX_HOME;
let home = "";

afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (home) removeTreeWithRetry(home);
  home = "";
  clearReasoningReplayCacheForTests();
});

async function withServer(
  providers: Record<string, OcxProviderConfig>,
  run: (url: URL) => Promise<void>,
  resolveDestination: () => Promise<string | null> = async () => null,
): Promise<void> {
  home = mkdtempSync(join(tmpdir(), "ocx-provider-compat-carry-"));
  process.env.OPENCODEX_HOME = home;
  const base = config("127.0.0.1");
  saveConfig({ ...base, providers: { ...base.providers, ...providers } });
  const server = startServer(0);
  const resolved = spyOn(destinationPolicy, "providerDestinationResolvedError").mockImplementation(resolveDestination);
  try {
    await run(server.url);
  } finally {
    resolved.mockRestore();
    await server.stop(true);
  }
}

function send(url: URL, path: string, method: "PATCH" | "POST", body: unknown): Promise<Response> {
  return fetch(new URL(path, url), {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("a running server keeps working beside blocks another build made unreadable, and a deleted key is gone", async () => {
  const relay = { adapter: "openai-chat", baseUrl: BASE_URL, apiKey: "sk-relay" };
  await withServer({ relay: { ...relay, requestPacing: { enabled: true, minIntervalMs: 1 }, modelDiscovery: { skipInvalidRows: true }, retryOnReset: { enabled: true, replacements: 1 } } }, async url => {
    const path = join(home, "config.json");
    const disk = (): Record<string, any> => JSON.parse(readFileSync(path, "utf8")) as Record<string, any>;
    const created = await send(url, "/api/keys", "POST", { name: "ci" });
    expect(created.status).toBeLessThan(300);
    const { id } = await created.json() as { id: string };
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const outside = disk();
      for (const field of ["requestPacing", "modelDiscovery", "retryOnReset"]) outside.providers.relay[field].futureField = 1;
      outside.apiKeys.find((key: { id: string }) => key.id === id).budgets = [{ id: "b1", metric: "tokens", limit: 5, period: "day", futureField: 1 }];
      writeFileSync(path, JSON.stringify(outside));
      const removed = await fetch(new URL("/api/keys", url), { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) });
      expect([removed.status, (disk().apiKeys ?? []).some((key: { id: string }) => key.id === id)]).toEqual([200, false]);
      for (const note of ["one", "two"]) {
        const saved = await send(url, "/api/providers", "POST", { name: "relay", provider: { ...relay, note } });
        expect([saved.status, disk().providers.relay.note]).toEqual([200, note]);
      }
      for (const field of ["requestPacing", "modelDiscovery", "retryOnReset"]) expect(disk().providers.relay[field]).toEqual(outside.providers.relay[field]);
    } finally { warn.mockRestore(); }
  });
});

test("the Fast switch follows a renamed official Anthropic API destination", async () => {
  const official: OcxProviderConfig = { adapter: "anthropic", authMode: "key", baseUrl: "https://api.anthropic.com", liveModels: false };
  await withServer({
    "my-claude": official,
    "third-party-claude": { ...official, baseUrl: "https://anthropic-compatible.example.test" },
  }, async url => {
    async function providers() {
      const response = await fetch(new URL("/api/providers", url));
      expect(response.status).toBe(200);
      return await response.json() as { name: string; fastOptIn?: { enabled: boolean } }[];
    }
    const before = await providers();
    expect(before.find(provider => provider.name === "my-claude")?.fastOptIn).toEqual({ enabled: false });
    expect(before.find(provider => provider.name === "third-party-claude")).not.toHaveProperty("fastOptIn");
    const update = await send(url, "/api/providers?name=my-claude", "PATCH", { fastEnabled: true });
    expect(update.status).toBe(200);
    expect((await providers()).find(provider => provider.name === "my-claude")?.fastOptIn).toEqual({ enabled: true });
  });
});

function nativeBody(provider: OcxProviderConfig, raw: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(buildOpenAIChatPassthroughRequest(provider, { ...raw, model: MODEL }, MODEL, false).body) as Record<string, unknown>;
}

/** An assistant tool-call turn with no recorded reasoning, so the replay cache misses. */
function translatedAssistant(provider: OcxProviderConfig): Record<string, unknown> | undefined {
  const parsed = parseRequest({
    model: MODEL,
    stream: true,
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "inspect the repo" }] },
      { type: "function_call", id: "fc_1", call_id: "call_1", name: "ls", arguments: "{}" },
      { type: "function_call_output", call_id: "call_1", output: "README.md" },
    ],
  });
  parsed.modelId = MODEL;
  const body = JSON.parse(createOpenAIChatAdapter(provider).buildRequest(parsed).body as string) as {
    messages: Array<Record<string, unknown>>;
  };
  return body.messages.find(message => message.role === "assistant");
}

const tool = {
  type: "function",
  function: { name: "get_weather", parameters: { type: "object", properties: {} } },
};

/** Hosted search mixed with a client function tool, serialized through the Responses adapter. */
function mixedHostedToolTypes(provider: OcxProviderConfig): unknown {
  const built = withTestTranslatorBudget(createResponsesPassthroughAdapter({ ...provider, adapter: "openai-responses" })).buildRequest({
    modelId: MODEL,
    context: { messages: [] },
    stream: true,
    options: {},
    _rawBody: {
      model: MODEL,
      input: "hi",
      tools: [{ type: "web_search" }, { type: "function", name: "get_weather", parameters: { type: "object", properties: {} } }],
    },
  }, { headers: new Headers() });
  return (JSON.parse(String(built.body)) as { tools?: Array<{ type: string }> }).tools?.map(entry => entry.type);
}

interface CarryCase {
  /** The stored row besides adapter and base URL. */
  seed: Partial<OcxProviderConfig>;
  /** What the next outgoing request shows about the setting. */
  probe: (provider: OcxProviderConfig) => unknown;
}

const CASES: Record<ProviderCompatCarryField, CarryCase> = {
  singleLeadingSystemMessage: {
    seed: { singleLeadingSystemMessage: true },
    probe: provider => nativeBody(provider, {
      messages: [{ role: "user", content: "hi" }, { role: "developer", content: "be brief" }],
    }).messages,
  },
  preserveResponsesReasoningContent: {
    seed: { preserveResponsesReasoningContent: true },
    probe: provider => {
      const parsed = parseRequest({ model: MODEL, input: [{ type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: "synthetic replay" }] }] });
      parsed.modelId = MODEL;
      const built = withTestTranslatorBudget(createResponsesPassthroughAdapter({ ...provider, adapter: "openai-responses" })).buildRequest(parsed, { headers: new Headers() });
      return (JSON.parse(String(built.body)) as { input: Array<{ content: unknown }> }).input[0]!.content;
    },
  },
  promoteAdditionalTools: {
    seed: { promoteAdditionalTools: true },
    probe: provider => {
      const parsed = parseRequest({
        model: MODEL,
        input: [
          { type: "message", role: "user", content: "hi" },
          { type: "additional_tools", tools: [tool] },
        ],
      });
      parsed.modelId = MODEL;
      const built = withTestTranslatorBudget(createResponsesPassthroughAdapter({ ...provider, adapter: "openai-responses" })).buildRequest(parsed, { headers: new Headers() });
      const body = JSON.parse(String(built.body)) as { input: Array<{ type: string }>; tools?: unknown[] };
      return { inputTypes: body.input.map(i => i.type), hasTools: Array.isArray(body.tools) && body.tools.length > 0 };
    },
  },
  omitImageDetail: {
    seed: { omitImageDetail: true },
    probe: provider => (nativeBody(provider, {
      messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://relay.example/cat.png", detail: "high" } }] }],
    }).messages as Array<{ content: Array<{ image_url: unknown }> }>)[0]!.content[0]!.image_url,
  },
  foldDeveloperRoleToSystem: {
    seed: { foldDeveloperRoleToSystem: true },
    probe: provider => (nativeBody(provider, {
      messages: [{ role: "developer", content: "be brief" }, { role: "user", content: "hi" }],
    }).messages as Array<{ role: string }>)[0]!.role,
  },
  reasoningWireFormat: {
    seed: { reasoningWireFormat: WIRE_FORMAT },
    probe: provider => {
      const body = nativeBody(provider, { messages: [{ role: "user", content: "hi" }], reasoning_effort: "none" });
      return { reasoning: body.reasoning, reasoningEffort: body.reasoning_effort };
    },
  },
  omitReasoningEffortWithToolsModels: {
    seed: { omitReasoningEffortWithToolsModels: [MODEL] },
    probe: provider => Object.hasOwn(nativeBody(provider, {
      messages: [{ role: "user", content: "weather?" }],
      tools: [tool],
      reasoning_effort: "high",
    }), "reasoning_effort"),
  },
  preserveReasoningContentModels: {
    seed: { preserveReasoningContentModels: [MODEL] },
    probe: provider => translatedAssistant(provider)?.reasoning_content,
  },
  requiresReasoningPlaceholderModels: {
    // The preserve list alone implies a placeholder on a cache miss; the explicit [] opts out.
    seed: { preserveReasoningContentModels: [MODEL], requiresReasoningPlaceholderModels: [] },
    probe: provider => translatedAssistant(provider)?.reasoning_content,
  },
  retryOn429: {
    seed: { retryOn429: { enabled: true, attempts: 11 } },
    probe: provider => rateLimitRetryPolicyFor(provider),
  },
  transientRetryOn5xx: {
    seed: { transientRetryOn5xx: { enabled: true, attempts: 7 } },
    probe: provider => transientRetryPolicyFor(provider),
  },
  retryOnReset: {
    seed: { retryOnReset: { enabled: true, replacements: 1 } },
    probe: provider => resetReplayPolicyFor(provider),
  },
  unsupportedHostedTools: {
    seed: { unsupportedHostedTools: ["web_search"] },
    probe: mixedHostedToolTypes,
  },
  unsupportedHostedToolsWithClientTools: {
    seed: { unsupportedHostedToolsWithClientTools: ["web_search"] },
    probe: mixedHostedToolTypes,
  },
  forwardAdvisorTool: {
    seed: { forwardAdvisorTool: true },
    // The Anthropic adapter's server-tool plan for this (non-first-party) gateway.
    probe: provider => planAnthropicServerTools({ ...provider, adapter: "anthropic" },
      [{ type: "advisor_20260301", name: "advisor", model: "claude-opus-4-8" }], undefined, new Set(), false).declared,
  },
  videoApi: {
    seed: { videoApi: "openai" },
    // The bridge wire this row's video jobs use: the OpenAI wire finishes from /content, not a URL.
    probe: provider => videoWireFor(provider).requireUrl,
  },
  messagePhaseInference: {
    seed: { messagePhaseInference: true },
    // Whether this row's Responses passthrough streams get the phase-inference rewrite.
    probe: provider => providerInfersMessagePhase(provider),
  },
  embeddingModels: {
    seed: { embeddingModels: ["bge-m3"] },
    probe: provider => provider.embeddingModels,
  },
};

function withoutField(provider: OcxProviderConfig, field: ProviderCompatCarryField): OcxProviderConfig {
  const copy = { ...provider } as Record<string, unknown>;
  delete copy[field];
  return copy as unknown as OcxProviderConfig;
}

describe("an unrelated POST overwrite keeps each compatibility setting on the next request", () => {
  test("every carried field has a case", () => {
    expect(Object.keys(CASES).sort()).toEqual([...PROVIDER_COMPAT_CARRY_FIELDS].sort());
  });

  for (const field of PROVIDER_COMPAT_CARRY_FIELDS) {
    test(field, async () => {
      const { seed, probe } = CASES[field];
      const name = `relay-${field.toLowerCase()}`;
      await withServer({ [name]: { adapter: "openai-chat", baseUrl: BASE_URL, apiKey: "sk-relay", ...seed } }, async url => {
        // An unrelated edit sends none of the compatibility settings.
        const save = await send(url, "/api/providers", "POST", {
          name,
          provider: { adapter: "openai-chat", baseUrl: BASE_URL, apiKey: "sk-relay", defaultModel: MODEL },
        });
        expect(save.status).toBe(200);

        const reloaded = loadConfig();
        expect(reloaded.providers[name]?.defaultModel).toBe(MODEL);
        expect(reloaded.providers[name]?.[field]).toEqual(seed[field]);
        const route = routeModel(reloaded, `${name}/${MODEL}`);
        expect(route.providerName).toBe(name);
        const withSetting = probe(route.provider);
        expect(withSetting).not.toEqual(probe(withoutField(route.provider, field)));
        expect(withSetting).toEqual(probe({ ...withoutField(route.provider, field), ...seed } as OcxProviderConfig));
      });
    });
  }
});

describe("an overwrite that moves the provider carries none of it", () => {
  const stored: OcxProviderConfig = {
    adapter: "openai-chat",
    baseUrl: BASE_URL,
    apiKey: "sk-old",
    apiKeyPool: [{ id: "old", key: "sk-old" }],
    ...Object.assign({}, ...Object.values(CASES).map(entry => entry.seed)),
  };

  for (const [label, moved] of [
    ["a new base URL", { adapter: "openai-chat", baseUrl: "https://other-relay.example/v1" }],
    ["a new adapter", { adapter: "openai-responses", baseUrl: BASE_URL }],
  ] as const) {
    test(label, async () => {
      await withServer({ relay: stored }, async url => {
        const save = await send(url, "/api/providers", "POST", { name: "relay", provider: { ...moved, apiKey: "sk-new" } });
        expect(save.status).toBe(200);
        const saved = loadConfig().providers.relay!;
        for (const field of PROVIDER_COMPAT_CARRY_FIELDS) expect(saved).not.toHaveProperty(field);
        expect(saved.apiKeyPool).toBeUndefined();
      });
    });
  }

  test("the same destination keeps the key pool and every setting", async () => {
    await withServer({ relay: stored }, async url => {
      const save = await send(url, "/api/providers", "POST", {
        name: "relay",
        provider: { adapter: "openai-chat", baseUrl: "https://RELAY.example/v1/", apiKey: "sk-old", defaultModel: MODEL },
      });
      expect(save.status).toBe(200);
      const saved = loadConfig().providers.relay!;
      for (const field of PROVIDER_COMPAT_CARRY_FIELDS) expect(saved[field]).toEqual(stored[field]);
      expect(saved.apiKeyPool?.some(entry => entry.id === stored.apiKeyPool![0]!.id)).toBe(true);
    });
  });

  test("POST changing only authMode drops the three retry policies", async () => {
    await withServer({ relay: { ...stored, authMode: "key" } }, async url => {
      const save = await send(url, "/api/providers", "POST", {
        name: "relay",
        provider: { adapter: "openai-chat", baseUrl: BASE_URL, authMode: "oauth", apiKey: "sk-old" },
      });
      expect(save.status).toBe(200);
      const saved = loadConfig().providers.relay!;
      expect(saved.authMode).toBe("oauth");
      expect(saved.baseUrl).toBe(BASE_URL);
      expect(saved).not.toHaveProperty("retryOn429");
      expect(saved).not.toHaveProperty("transientRetryOn5xx");
      expect(saved).not.toHaveProperty("retryOnReset");
    });
  });

  test("PATCH naming only baseUrl keeps the three retry policies", async () => {
    await withServer({ relay: stored }, async url => {
      const save = await send(url, "/api/providers?name=relay", "PATCH", { baseUrl: "https://other-relay.example/v1" });
      expect(save.status).toBe(200);
      const saved = loadConfig().providers.relay!;
      expect(saved.baseUrl).toBe("https://other-relay.example/v1");
      expect(saved.retryOn429).toEqual(stored.retryOn429);
      expect(saved.transientRetryOn5xx).toEqual(stored.transientRetryOn5xx);
      expect(saved.retryOnReset).toEqual(stored.retryOnReset);
    });
  });

  test("destination identity", () => {
    const row = { adapter: "openai-chat", baseUrl: BASE_URL } as OcxProviderConfig;
    const omitted = sampleProviderOverwrite({ adapter: "openai-chat", baseUrl: BASE_URL });
    const named = sampleProviderOverwrite({ adapter: "openai-chat", baseUrl: BASE_URL, authMode: "forward" });
    expect(providerOverwriteKeepsDestination({ ...row, baseUrl: `${BASE_URL}//` }, row, omitted)).toBe(true);
    expect(providerOverwriteKeepsDestination({ ...row, baseUrl: "https://relay.example/v2" }, row, omitted)).toBe(false);
    // An omitted auth mode is not a move; a named one that differs is.
    expect(providerOverwriteKeepsDestination({ ...row, authMode: undefined }, { ...row, authMode: "forward" }, omitted)).toBe(true);
    expect(providerOverwriteKeepsDestination({ ...row, authMode: "forward" }, row, named)).toBe(false);
    expect(providerOverwriteKeepsDestination({ ...row, authMode: "key" }, row, named)).toBe(true);
    expect(providerOverwriteKeepsDestination(row, undefined, omitted)).toBe(false);
  });
});

describe("PATCH and POST validate the settings they name", () => {
  test("canonical OpenAI POST accepts timeout overrides and validates each before saving", async () => {
    const provider = {
      adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward", codexAccountMode: "direct",
    } as const;
    await withServer({ openai: provider }, async url => {
      for (const overrides of [
        { connectTimeoutMs: 0, stallTimeoutSec: 600 },
        { connectTimeoutMs: 420_000, stallTimeoutSec: 0 },
      ]) {
        const response = await send(url, "/api/providers", "POST", { name: "openai", provider: { ...provider, ...overrides } });
        expect(response.status).toBe(200);
        expect(loadConfig().providers.openai).toMatchObject({ ...provider, ...overrides });
      }
      for (const field of ["connectTimeoutMs", "stallTimeoutSec"] as const) {
        const response = await send(url, "/api/providers", "POST", { name: "openai", provider: { ...provider, [field]: -1 } });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: expect.stringContaining(field) });
        expect(loadConfig().providers.openai).toMatchObject({ connectTimeoutMs: 420_000, stallTimeoutSec: 0 });
      }
    });
  });

  test("canonical OpenAI POST reports invalid timeout overrides before a seed mismatch", async () => {
    const provider = {
      adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward", codexAccountMode: "direct",
    } as const;
    await withServer({ openai: provider }, async url => {
      const noncanonical = { ...provider, baseUrl: BASE_URL };
      const timeoutFields = ["connectTimeoutMs", "stallTimeoutSec"] as const;
      const errors = [];
      for (const field of timeoutFields) {
        const response = await send(url, "/api/providers", "POST", { name: "openai", provider: { ...noncanonical, [field]: -1 } });
        expect(response.status).toBe(400);
        errors.push(await response.json());
      }
      expect(errors).toEqual(timeoutFields.map(field => ({ error: expect.stringContaining(field) })));
      const response = await send(url, "/api/providers", "POST", {
        name: "openai", provider: { ...noncanonical, connectTimeoutMs: 0, stallTimeoutSec: 600 },
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: expect.stringContaining("canonical built-in provider seed") });
      expect(loadConfig().providers.openai?.baseUrl).toBe(provider.baseUrl);
    });
  });

  test("POST retains omitted provider timeout overrides and honors an explicit replacement", async () => {
    const provider = { adapter: "openai-chat", baseUrl: BASE_URL, apiKey: "sk-relay" } as const;
    await withServer({ relay: { ...provider, connectTimeoutMs: 0, stallTimeoutSec: 600, turnTimeoutMs: 0 } }, async url => {
      const save = await send(url, "/api/providers", "POST", {
        name: "relay",
        provider: { ...provider, defaultModel: MODEL },
      });
      expect(save.status).toBe(200);
      expect(loadConfig().providers.relay).toMatchObject({ defaultModel: MODEL, connectTimeoutMs: 0, stallTimeoutSec: 600, turnTimeoutMs: 0 });

      const replace = await send(url, "/api/providers", "POST", {
        name: "relay",
        provider: { ...provider, connectTimeoutMs: 420_000 },
      });
      expect(replace.status).toBe(200);
      expect(loadConfig().providers.relay).toMatchObject({ connectTimeoutMs: 420_000, stallTimeoutSec: 600, turnTimeoutMs: 0 });
    });
  });

  for (const [field, positive, max, otherField] of [
    ["connectTimeoutMs", 420_000, 2_147_483_647, "stallTimeoutSec"],
    ["stallTimeoutSec", 600, 2_147_483, "connectTimeoutMs"],
    ["turnTimeoutMs", 1_800_000, 2_147_483_647, "stallTimeoutSec"],
  ] as const) {
    test(`PATCH sets provider timeout override ${field} independently`, async () => {
      await withServer({ relay: { adapter: "openai-chat", baseUrl: BASE_URL, [otherField]: 123 } }, async url => {
        for (const value of [positive, max, 0]) {
          const set = await send(url, "/api/providers?name=relay", "PATCH", { [field]: value });
          expect(set.status).toBe(200);
          expect(loadConfig().providers.relay).toMatchObject({ [field]: value, [otherField]: 123 });
        }
      });
    });

    test(`PATCH clears provider timeout override ${field} independently`, async () => {
      await withServer({ relay: { adapter: "openai-chat", baseUrl: BASE_URL, [field]: positive, [otherField]: 123 } }, async url => {
        const clear = await send(url, "/api/providers?name=relay", "PATCH", { [field]: null });
        expect(clear.status).toBe(200);
        expect(loadConfig().providers.relay).not.toHaveProperty(field);
        expect(loadConfig().providers.relay?.[otherField]).toBe(123);
      });
    });

    test(`PATCH rejects invalid provider timeout override ${field} without saving other edits`, async () => {
      await withServer({ relay: { adapter: "openai-chat", baseUrl: BASE_URL, [field]: positive } }, async url => {
        for (const value of [-1, 1.5, String(positive), max + 1]) {
          const bad = await send(url, "/api/providers?name=relay", "PATCH", {
            [field]: value,
            defaultModel: MODEL,
          });
          expect(bad.status).toBe(400);
          expect(await bad.json()).toEqual({ error: `${field} must be an integer from 0 to ${max}` });
          expect(loadConfig().providers.relay?.[field]).toBe(positive);
          expect(loadConfig().providers.relay?.defaultModel).toBeUndefined();
        }
      });
    });
  }

  test("PATCH writes and clears promoteAdditionalTools", async () => {
    await withServer({ relay: { adapter: "openai-responses", baseUrl: BASE_URL } }, async url => {
      const set = await send(url, "/api/providers?name=relay", "PATCH", { promoteAdditionalTools: true });
      expect(set.status).toBe(200);
      expect(loadConfig().providers.relay?.promoteAdditionalTools).toBe(true);

      const disable = await send(url, "/api/providers?name=relay", "PATCH", { promoteAdditionalTools: false });
      expect(disable.status).toBe(200);
      expect(loadConfig().providers.relay?.promoteAdditionalTools).toBe(false);

      const bad = await send(url, "/api/providers?name=relay", "PATCH", { promoteAdditionalTools: "yes" });
      expect(bad.status).toBe(400);

      const clear = await send(url, "/api/providers?name=relay", "PATCH", { promoteAdditionalTools: null });
      expect(clear.status).toBe(200);
      expect(loadConfig().providers.relay).not.toHaveProperty("promoteAdditionalTools");
    });
  });

  test("PATCH writes and clears foldDeveloperRoleToSystem and reasoningWireFormat", async () => {
    await withServer({ relay: { adapter: "openai-chat", baseUrl: BASE_URL } }, async url => {
      const set = await send(url, "/api/providers?name=relay", "PATCH", {
        foldDeveloperRoleToSystem: false,
        reasoningWireFormat: WIRE_FORMAT,
      });
      expect(set.status).toBe(200);
      expect(loadConfig().providers.relay).toMatchObject({ foldDeveloperRoleToSystem: false, reasoningWireFormat: WIRE_FORMAT });

      const badFold = await send(url, "/api/providers?name=relay", "PATCH", { foldDeveloperRoleToSystem: "yes" });
      expect(badFold.status).toBe(400);
      const badWire = await send(url, "/api/providers?name=relay", "PATCH", { reasoningWireFormat: "flat" });
      expect(badWire.status).toBe(400);

      const clear = await send(url, "/api/providers?name=relay", "PATCH", { foldDeveloperRoleToSystem: null, reasoningWireFormat: null });
      expect(clear.status).toBe(200);
      const cleared = loadConfig().providers.relay!;
      expect(cleared).not.toHaveProperty("foldDeveloperRoleToSystem");
      expect(cleared).not.toHaveProperty("reasoningWireFormat");
    });
  });

  test("PATCH writes, normalizes, and clears unsupportedHostedToolsWithClientTools; GET returns it", async () => {
    await withServer({ relay: { adapter: "openai-responses", baseUrl: BASE_URL, apiKey: "sk-relay" } }, async url => {
      const set = await send(url, "/api/providers?name=relay", "PATCH", {
        unsupportedHostedToolsWithClientTools: [" web_search ", "web_search"],
      });
      expect(set.status).toBe(200);
      expect(loadConfig().providers.relay?.unsupportedHostedToolsWithClientTools).toEqual(["web_search"]);

      const listed = await (await fetch(new URL("/api/providers", url))).json() as Array<Record<string, unknown>>;
      expect(listed.find(row => row.name === "relay")?.unsupportedHostedToolsWithClientTools).toEqual(["web_search"]);

      for (const value of [["web_serch"], "web_search", [42], {}]) {
        const bad = await send(url, "/api/providers?name=relay", "PATCH", { unsupportedHostedToolsWithClientTools: value });
        expect(bad.status).toBe(400);
        expect(((await bad.json()) as { error: string }).error).toContain("unsupportedHostedToolsWithClientTools");
        expect(loadConfig().providers.relay?.unsupportedHostedToolsWithClientTools).toEqual(["web_search"]);
      }

      // An unrelated PATCH leaves it alone.
      const unrelated = await send(url, "/api/providers?name=relay", "PATCH", { promoteAdditionalTools: true });
      expect(unrelated.status).toBe(200);
      expect(loadConfig().providers.relay?.unsupportedHostedToolsWithClientTools).toEqual(["web_search"]);

      const clear = await send(url, "/api/providers?name=relay", "PATCH", { unsupportedHostedToolsWithClientTools: null });
      expect(clear.status).toBe(200);
      expect(loadConfig().providers.relay).not.toHaveProperty("unsupportedHostedToolsWithClientTools");

      const empty = await send(url, "/api/providers?name=relay", "PATCH", { unsupportedHostedToolsWithClientTools: [] });
      expect(empty.status).toBe(200);
      expect(loadConfig().providers.relay).not.toHaveProperty("unsupportedHostedToolsWithClientTools");
    });
  });

  test("POST accepts a valid unsupportedHostedToolsWithClientTools and refuses a misspelling", async () => {
    await withServer({}, async url => {
      const bad = await send(url, "/api/providers", "POST", {
        name: "relay",
        provider: { adapter: "openai-responses", baseUrl: BASE_URL, unsupportedHostedToolsWithClientTools: ["web_serch"] },
      });
      expect(bad.status).toBe(400);
      expect(loadConfig().providers.relay).toBeUndefined();

      const good = await send(url, "/api/providers", "POST", {
        name: "relay",
        provider: { adapter: "openai-responses", baseUrl: BASE_URL, unsupportedHostedToolsWithClientTools: ["web_search_preview"] },
      });
      expect(good.status).toBe(200);
      expect(loadConfig().providers.relay?.unsupportedHostedToolsWithClientTools).toEqual(["web_search_preview"]);
    });
  });

  test("Daybreak model selection persists on Codex login and clears to automatic", async () => {
    const login = { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex", codexAccountMode: "direct" } as const;
    await withServer({ openai: login, relay: { adapter: "openai-responses", baseUrl: BASE_URL } }, async url => {
      const path = "/api/providers?name=openai";
      const update = (model: unknown) => send(url, path, "PATCH", { codexDaybreakModel: model });
      expect((await update("gpt-6-sol")).status).toBe(200);
      const refresh = spyOn(modelEntitlements, "ensureCodexEntitlementFreshness").mockResolvedValue(undefined);
      try {
        const rows = await (await fetch(new URL("/api/providers", url))).json() as Array<Record<string, unknown>>;
        expect(rows.find(row => row.name === "openai")).toMatchObject({ codexDaybreakModel: "gpt-6-sol", supportsCodexDaybreakModelSelection: true });
        expect(rows.find(row => row.name === "relay")).not.toHaveProperty("supportsCodexDaybreakModelSelection");
        expect(refresh).not.toHaveBeenCalled();
        const choices = await fetch(new URL("/api/providers/daybreak-models", url));
        expect(choices.status).toBe(200);
        expect(await choices.json()).toEqual({ models: [] });
        expect(refresh.mock.calls.map(([config]) => config.codexAccounts)).toEqual([[]]);
      } finally {
        refresh.mockRestore();
      }
      expect((await send(url, "/api/providers", "POST", { name: "openai", provider: login })).status).toBe(200);
      for (const invalid of ["gpt-daybreak-blue-latest", "other/gpt-6-sol", "", 6]) expect((await update(invalid)).status).toBe(400);
      expect((await send(url, "/api/providers?name=relay", "PATCH", { codexDaybreakModel: "gpt-6-sol" })).status).toBe(400);
      expect(loadConfig().providers.openai?.codexDaybreakModel).toBe("gpt-6-sol");
      expect((await update(null)).status).toBe(200);
      expect(loadConfig().providers.openai?.codexDaybreakModel).toBeUndefined();
    });
  });

  test("canonical ChatGPT retry settings survive a dashboard save and reload", async () => {
    await withServer({ openai: { adapter: "openai-responses", authMode: "forward",
      baseUrl: "https://chatgpt.com/backend-api/codex", codexAccountMode: "direct" } }, async url => {
      const path = "/api/providers?name=openai";
      const policy = { attempts: 6, holdMaxMs: 60_000, overloadBackoff: "extended" };
      expect((await send(url, path, "PATCH", { transientRetryOn5xx: policy })).status).toBe(200);
      expect(loadConfig().providers.openai?.transientRetryOn5xx).toEqual(policy);
      const rows = await (await fetch(new URL("/api/providers", url))).json() as Array<Record<string, unknown>>;
      expect(rows.find(row => row.name === "openai")?.transientRetryOn5xx).toEqual(policy);
      for (const invalid of [
        { attempts: 0 }, { attempts: 11 }, { attempts: 1.5 },
        { enabled: "true", attempts: 3 }, { attempts: 3, surprise: true },
        { attempts: 6, overloadBackoff: "unknown" }, { attempts: 6, overloadBackoff: null },
      ]) {
        expect((await send(url, path, "PATCH", { transientRetryOn5xx: invalid })).status).toBe(400);
        expect(loadConfig().providers.openai?.transientRetryOn5xx).toEqual(policy);
      }
      expect((await send(url, path, "PATCH", { transientRetryOn5xx: { attempts: 6 } })).status).toBe(200);
      expect(loadConfig().providers.openai?.transientRetryOn5xx).toEqual({ attempts: 6 });
      expect((await send(url, path, "PATCH", { transientRetryOn5xx: null })).status).toBe(200);
      expect(loadConfig().providers.openai?.transientRetryOn5xx).toBeUndefined();
    });
  });

  test("a dashboard count reset replays against the Pool hold at commit time", async () => {
    let suspend: (() => Promise<void>) | undefined;
    await withServer({ openai: { adapter: "openai-responses", authMode: "forward",
      baseUrl: "https://chatgpt.com/backend-api/codex", codexAccountMode: "pool" } }, async url => {
      const write = (value: unknown) => send(url, "/api/providers?name=openai", "PATCH", { transientRetryOn5xx: value });
      const saved = () => loadConfig().providers.openai!;
      // Pause only the first writer while it awaits destination validation.
      async function race(edit: unknown, concurrent: unknown) {
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        suspend = () => { suspend = undefined; entered.resolve(); return release.promise; };
        const pending = write({ edit });
        try {
          await Promise.race([entered.promise, pending.then(() => { throw new Error("edit skipped validation"); })]);
          expect((await write(concurrent)).status).toBe(200);
        } finally {
          release.resolve();
          await pending;
        }
        return (await pending).status;
      }
      expect((await write({ attempts: 3, holdMaxMs: 45_000, overloadBackoff: "extended" })).status).toBe(200);
      expect(await race({ attempts: null }, { edit: { holdMaxMs: null } })).toBe(200);
      expect(saved().transientRetryOn5xx).toBeUndefined();
      expect((await write({ attempts: 3 })).status).toBe(200);
      expect(await race({ holdMaxMs: 60_000 }, { edit: { attempts: null } })).toBe(200);
      expect(saved().transientRetryOn5xx).toEqual({ holdMaxMs: 60_000 });
      expect(transientRetryPolicyFor(saved())).toBeNull();

      // A timing edit prepared before a legacy client disabled retries is now stale.
      expect((await write({ attempts: 3 })).status).toBe(200);
      const disabled = { enabled: false, attempts: 3 };
      expect(await race({ overloadBackoff: "extended" }, disabled)).toBe(409);
      expect(saved().transientRetryOn5xx).toEqual(disabled);

      // A budget reset must not wake up a custom Pool hold disabled by the other writer.
      expect((await write({ attempts: 3 })).status).toBe(200);
      expect(await race({ attempts: null }, { ...disabled, holdMaxMs: 45_000 })).toBe(200);
      expect(saved().transientRetryOn5xx).toEqual({ enabled: false, holdMaxMs: 45_000 });
      expect(transientRetryPolicyFor(saved())).toBeNull();
    }, async () => { await suspend?.(); return null; });
  });

  test("retry edits validate the entire change and only an explicit budget reactivates Main", async () => {
    const disabled = { enabled: false, attempts: 3, overloadBackoff: "extended" } as const;
    await withServer({ openai: { adapter: "openai-responses", authMode: "forward", codexAccountMode: "direct",
      baseUrl: "https://chatgpt.com/backend-api/codex" },
      relay: { adapter: "openai-responses", baseUrl: BASE_URL } }, async url => {
      const path = "/api/providers?name=openai";
      const patch = (edit: unknown) => send(url, path, "PATCH", { transientRetryOn5xx: { edit } });
      const saved = () => loadConfig().providers.openai!.transientRetryOn5xx;
      expect((await send(url, path, "PATCH", { transientRetryOn5xx: disabled })).status).toBe(200);
      expect(saved()).toEqual(disabled);
      for (const invalid of [null, [], {}, { enabled: true }, { attempts: 0 }, { attempts: 11 },
        { holdMaxMs: 999 }, { holdMaxMs: 120_001 }, { overloadBackoff: "extended" },
        { attempts: 1, overloadBackoff: "extended" }, { attempts: 3, unknown: null }]) {
        expect((await patch(invalid)).status).toBe(400);
      }
      const mixed = { transientRetryOn5xx: { edit: { attempts: 2 }, attempts: 4 } };
      expect((await send(url, path, "PATCH", mixed)).status).toBe(400);
      expect((await send(url, "/api/providers?name=relay", "PATCH", { transientRetryOn5xx: { edit: { attempts: 2 } } })).status).toBe(400);
      expect(saved()).toEqual(disabled);
      expect((await patch({ holdMaxMs: 45_000 })).status).toBe(200);
      expect(saved()).toEqual({ ...disabled, holdMaxMs: 45_000 });
      expect((await patch({ attempts: 3 })).status).toBe(200);
      expect(saved()).toEqual({ attempts: 3, holdMaxMs: 45_000 });
      expect((await patch({ overloadBackoff: "extended" })).status).toBe(200);
      expect(saved()).toEqual({ attempts: 3, holdMaxMs: 45_000, overloadBackoff: "extended" });
      expect((await patch({ attempts: 1 })).status).toBe(200);
      expect(saved()).toEqual({ attempts: 1, holdMaxMs: 45_000 });
      expect(transientRetryPolicyFor(loadConfig().providers.openai!)?.attempts).toBe(1);
      expect((await patch({ attempts: null, holdMaxMs: 60_000 })).status).toBe(200);
      expect(saved()).toEqual({ holdMaxMs: 60_000 });
    });
  });

  test("PATCH writes and clears the three retry policies", async () => {
    await withServer({ relay: { adapter: "openai-chat", baseUrl: BASE_URL } }, async url => {
      for (const [field, value] of [
        ["retryOn429", { enabled: true, attempts: 9 }],
        ["transientRetryOn5xx", { enabled: true, attempts: 7 }],
        ["retryOnReset", { enabled: true, replacements: 2 }],
      ] as const) {
        const set = await send(url, "/api/providers?name=relay", "PATCH", { [field]: value });
        expect(set.status).toBe(200);
        expect(loadConfig().providers.relay?.[field]).toEqual(value);
      }

      // A cleared policy leaves the row entirely: the load-time schema reads an absent block as
      // "off", so deleting the key is what disables one, not storing `{ enabled: false }`.
      for (const field of PROVIDER_COMPAT_CARRY_FIELDS) {
        if (field !== "retryOn429" && field !== "transientRetryOn5xx" && field !== "retryOnReset") continue;
        const clear = await send(url, "/api/providers?name=relay", "PATCH", { [field]: null });
        expect(clear.status).toBe(200);
        expect(loadConfig().providers.relay).not.toHaveProperty(field);
      }
    });
  });

  test("PATCH writes, clears and refuses omitImageDetail", async () => {
    await withServer({ relay: { adapter: "openai-chat", baseUrl: BASE_URL, apiKey: "sk-relay" } }, async url => {
      expect((await send(url, "/api/providers?name=relay", "PATCH", { omitImageDetail: true })).status).toBe(200);
      expect(loadConfig().providers.relay?.omitImageDetail).toBe(true);
      const refused = await send(url, "/api/providers?name=relay", "PATCH", { omitImageDetail: "yes" });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: "omitImageDetail must be a boolean" });
      expect(loadConfig().providers.relay?.omitImageDetail).toBe(true);
      expect((await send(url, "/api/providers?name=relay", "PATCH", { omitImageDetail: null })).status).toBe(200);
      expect(loadConfig().providers.relay).not.toHaveProperty("omitImageDetail");
    });
  });

  // A malformed retry block must never reach disk. The config schema rejects these at load, and a
  // rejected config is replaced by the default one, so a PATCH that stored one would not corrupt a
  // single field: it would take the whole provider table down on the next load.
  test("PATCH refuses a malformed retry policy instead of storing it", async () => {
    await withServer({ relay: { adapter: "openai-chat", baseUrl: BASE_URL, apiKey: "sk-relay" } }, async url => {
      for (const [field, value] of [
        ["transientRetryOn5xx", { attempts: 99 }],
        ["transientRetryOn5xx", "nope"],
        ["transientRetryOn5xx", { enabled: true, attempts: 3, surprise: true }],
        ["retryOn429", { attempts: 99 }],
        ["retryOnReset", { replacements: 99 }],
      ] as const) {
        const res = await send(url, "/api/providers?name=relay", "PATCH", { [field]: value });
        expect(res.status).toBe(400);
        expect(loadConfig().providers.relay).not.toHaveProperty(field);
      }
      expect(loadConfig().providers.relay?.baseUrl).toBe(BASE_URL);
    });
  });

  test("POST refuses a malformed setting instead of storing it", async () => {
    await withServer({}, async url => {
      for (const provider of [
        { foldDeveloperRoleToSystem: "yes" },
        { omitImageDetail: "yes" },
        { reasoningWireFormat: "flat" },
        { preserveReasoningContentModels: "relay-thinker" },
      ]) {
        const save = await send(url, "/api/providers", "POST", {
          name: "relay",
          provider: { adapter: "openai-chat", baseUrl: BASE_URL, ...provider },
        });
        expect(save.status).toBe(400);
      }
      expect(loadConfig().providers.relay).toBeUndefined();
    });
  });

  test("POST refuses a malformed retry policy instead of storing it", async () => {
    await withServer({}, async url => {
      for (const provider of [
        { transientRetryOn5xx: { attempts: 99 } },
        { transientRetryOn5xx: "nope" },
        { retryOn429: { attempts: 99 } },
        { retryOnReset: { replacements: 99 } },
      ]) {
        const save = await send(url, "/api/providers", "POST", {
          name: "relay",
          provider: { adapter: "openai-chat", baseUrl: BASE_URL, ...provider },
        });
        expect(save.status).toBe(400);
      }
      expect(loadConfig().providers.relay).toBeUndefined();
    });
  });
});

test("fields of a later build survive a form save and a PATCH, and do not follow the provider to a new address", async () => {
  const future = { mode: "later", list: [1] };
  const stored = {
    adapter: "openai-chat", baseUrl: BASE_URL, apiKey: "relay-key", models: [MODEL],
    futureProviderField: future, requestPacing: { enabled: true, minIntervalMs: 5, futurePacing: future },
  } as unknown as OcxProviderConfig;
  await withServer({ relay: { adapter: "openai-chat", baseUrl: BASE_URL, apiKey: "relay-key" } }, async url => {
    const path = join(home, "config.json");
    const disk = () => JSON.parse(readFileSync(path, "utf8")) as { providers: Record<string, Record<string, unknown>> };
    const document = disk();
    document.providers.relay = stored as unknown as Record<string, unknown>;
    writeFileSync(path, JSON.stringify(document));
    const send = async (method: string, target: string, body: unknown) => {
      const response = await fetch(new URL(target, url), { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      expect(response.status).toBe(200);
    };
    await send("PATCH", "/api/providers?name=relay", { note: "edited" });
    expect(disk().providers.relay).toMatchObject({ note: "edited", futureProviderField: future, requestPacing: { futurePacing: future } });
    await send("POST", "/api/providers", { name: "relay", provider: { adapter: "openai-chat", baseUrl: BASE_URL, models: [MODEL, "second"] } });
    expect(disk().providers.relay).toMatchObject({ models: [MODEL, "second"], futureProviderField: future });
    await send("POST", "/api/providers", { name: "relay", provider: { adapter: "openai-chat", baseUrl: "https://elsewhere.example/v1", apiKey: "other", models: [MODEL] } });
    expect(disk().providers.relay).not.toHaveProperty("futureProviderField");
  });
});
