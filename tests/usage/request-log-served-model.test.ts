import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addFinalRequestLog,
  addRequestLog,
  applyResponseLogMetadata,
  clearRequestLogsForTests,
  getRequestLogEntries,
  type RequestLogContext,
  type RequestLogEntry,
} from "../../src/server/request-log";
import { responseWithDeferredRequestLog } from "../../src/server/relay";
import { handleResponses } from "../../src/server/responses";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { getDefaultConfig } from "../../src/config";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { clearComboRecallForTests } from "../../src/server/responses/combo-session-recall";
import { clearKeyCooldowns } from "../../src/providers/key-failover";
import { closeRequestHistoryIndex } from "../../src/routing/history/indexer";
import {
  appendUsageEntry, normalizeUsageEntryForTest, resetUsageReadCacheForTests, usageLogPath,
  type PersistedUsageEntry,
} from "../../src/usage/log";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { log } from "../helpers/request-log-entry";

test("upstream served model persists only when it is a model id the route or catalog already knows", () => {
  const home = mkdtempSync(join(tmpdir(), "ocx-served-model-"));
  const previousHome = process.env.OPENCODEX_HOME;
  process.env.OPENCODEX_HOME = home;
  clearRequestLogsForTests();
  resetUsageReadCacheForTests();
  try {
    // A catalog model for the selected provider; anything else, however well formed, is not recorded.
    const valid = "gpt-5.5";
    // Credential-shaped but inside the identifier alphabet; built at runtime so no token-like literal is committed.
    const credentialShaped = ["eyJ" + "a".repeat(12), "b".repeat(12), "c".repeat(8)].join(".");
    const invalid = ["m".repeat(129), "model+plus", "model\ninjected", "model with space", "model\twith-tab", credentialShaped,
      "vendor/model.v2:@-_", "zq7Vb2LmN4pX9tR1sK8wD3fH6jY0cA5e"];
    for (const [index, model] of [valid, ...invalid].entries()) {
      const context: RequestLogContext = {
        model: "route-model",
        provider: "openai",
        resolvedModel: "route-model",
        preserveResolvedModelFromRoute: true,
      };
      applyResponseLogMetadata(context, { response: { model } });
      addFinalRequestLog(`response-${index}`, 1, context, 200);
    }

    // Both public ingress paths also reject a bad value even if a caller skips response inspection.
    addRequestLog(log({ requestId: "direct-request", servedModel: invalid[0], resolvedModel: invalid[0] }));
    addRequestLog(log({ requestId: "direct-request-credential", servedModel: credentialShaped, resolvedModel: credentialShaped }));
    appendUsageEntry({
      requestId: "direct-usage", timestamp: 1, provider: "openai", model: "route-model",
      status: 200, durationMs: 10, usageStatus: "unreported",
      servedModel: invalid[1], resolvedModel: invalid[1],
    });
    appendUsageEntry({
      requestId: "direct-usage-credential", timestamp: 2, provider: "openai", model: "route-model",
      status: 200, durationMs: 10, usageStatus: "unreported",
      servedModel: credentialShaped, resolvedModel: credentialShaped,
    });

    const rows = readFileSync(usageLogPath(home), "utf8").trimEnd().split("\n")
      .map(line => JSON.parse(line) as { requestId: string; servedModel?: string; resolvedModel?: string });
    expect(rows[0]).toMatchObject({ requestId: "response-0", servedModel: valid, resolvedModel: "route-model" });
    expect(getRequestLogEntries()[0]).toMatchObject({ servedModel: valid, resolvedModel: "route-model" });
    for (const row of rows.slice(1)) {
      expect(row).not.toHaveProperty("servedModel");
      expect(row.resolvedModel).toBe(row.requestId.startsWith("response-") ? "route-model" : undefined);
    }
    for (const row of getRequestLogEntries().slice(1)) {
      expect(row).not.toHaveProperty("servedModel");
    }
  } finally {
    clearRequestLogsForTests();
    resetUsageReadCacheForTests();
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    removeTreeWithRetry(home);
  }
});

function anthropicContext(): RequestLogContext {
  return {
    model: "claude-opus-5-5",
    provider: "anthropic",
    resolvedModel: "claude-opus-5-5",
    wireModel: "claude-opus-5-5",
    preserveResolvedModelFromRoute: true,
    responseModelEcho: "anthropic/claude-opus-5-5",
  };
}

test("the client selector echoed in response.model is not recorded as the served model", () => {
  const echoed = anthropicContext();
  applyResponseLogMetadata(echoed, { response: { model: "anthropic/claude-opus-5-5" } });
  expect(echoed.servedModel).toBeUndefined();
  expect(echoed.resolvedModel).toBe("claude-opus-5-5");

  // A model the upstream really answered with is still an observation.
  const rerouted = anthropicContext();
  applyResponseLogMetadata(rerouted, { response: { model: "claude-sonnet-5-5" } });
  expect(rerouted.servedModel).toBe("claude-sonnet-5-5");
  // A model the provider catalog does not know is not recorded, whatever its shape.
  const unknown = anthropicContext();
  applyResponseLogMetadata(unknown, { response: { model: "claude-opus-5-1" } });
  expect(unknown.servedModel).toBeUndefined();

  // A combo parent inherits a child's echo of the combo selector.
  const combo: RequestLogContext = {
    model: "mycombo", provider: "combo", requestedModel: "mycombo", wireModel: "claude-opus-5-5",
  };
  applyResponseLogMetadata(combo, { model: "mycombo" });
  expect(combo.servedModel).toBeUndefined();
  expect(combo.resolvedModel).toBeUndefined();
});

test("rows persisted with a selector echo lose it on read", () => {
  const row = (fields: Partial<PersistedUsageEntry>): PersistedUsageEntry => ({
    requestId: "legacy", timestamp: 1, provider: "anthropic", model: "claude-opus-5-5",
    status: 200, durationMs: 10, usageStatus: "unreported", ...fields,
  });
  const namespaced = normalizeUsageEntryForTest(row({
    wireModel: "claude-opus-5-5", resolvedModel: "claude-opus-5-5", servedModel: "anthropic/claude-opus-5-5",
    requestedModel: "anthropic/claude-opus-5-5",
  }));
  expect(namespaced).not.toHaveProperty("servedModel");
  expect(namespaced.resolvedModel).toBe("claude-opus-5-5");

  // Before the wire model was recorded, the echo also leaked into resolvedModel.
  const beforeWireModel = normalizeUsageEntryForTest(row({
    resolvedModel: "anthropic/claude-opus-5-5", servedModel: "anthropic/claude-opus-5-5",
  }));
  expect(beforeWireModel).not.toHaveProperty("servedModel");
  expect(beforeWireModel).not.toHaveProperty("resolvedModel");

  const combo = normalizeUsageEntryForTest(row({
    provider: "combo", model: "mycombo", requestedModel: "mycombo", servedModel: "mycombo", wireModel: "claude-opus-5-5",
  }));
  expect(combo).not.toHaveProperty("servedModel");

  const genuine = normalizeUsageEntryForTest(row({ wireModel: "claude-opus-5-5", servedModel: "claude-sonnet-5-5" }));
  expect(genuine.servedModel).toBe("claude-sonnet-5-5");
  const unknown = normalizeUsageEntryForTest(row({ wireModel: "claude-opus-5-5", servedModel: "claude-opus-5-1", resolvedModel: "claude-opus-5-1" }));
  expect(unknown).not.toHaveProperty("servedModel");
  expect(unknown).not.toHaveProperty("resolvedModel");
});

function modelFixtureResponse(model: string, status = 200): Response {
  return Response.json({
    id: `resp_${status}`, object: "response", status: "completed", model,
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] }],
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
  }, { status });
}

async function captureLoggedResponse(
  config: OcxConfig,
  body: Record<string, unknown>,
  requestId: string,
): Promise<{ entry: RequestLogEntry; status: number }> {
  const logCtx: RequestLogContext = { model: "unknown", provider: "unknown" };
  const start = Date.now();
  const response = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", session_id: "model-switch-fixture" },
    body: JSON.stringify(body),
  }), config, logCtx);
  const entries: RequestLogEntry[] = [];
  const logged = responseWithDeferredRequestLog(response, requestId, start, logCtx, entry => entries.push(entry));
  await logged.text();
  expect(entries).toHaveLength(1);
  return { entry: entries[0]!, status: logged.status };
}

async function captureLoggedChat(
  config: OcxConfig,
  body: Record<string, unknown>,
  requestId: string,
): Promise<{ entry: RequestLogEntry; status: number }> {
  const response = await handleChatCompletions(new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", session_id: "chat-model-switch-fixture" },
    body: JSON.stringify(body),
  }), config, { model: "", provider: "" }, { requestId, start: Date.now() });
  const status = response.status;
  await response.text();
  const entries = getRequestLogEntries().filter(entry => entry.requestId === requestId);
  expect(entries).toHaveLength(1);
  return { entry: entries[0]!, status };
}

async function withModelLogFixture(upstream: typeof fetch, run: () => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "ocx-model-identity-"));
  const previousHome = process.env.OPENCODEX_HOME;
  const originalFetch = globalThis.fetch;
  process.env.OPENCODEX_HOME = home;
  globalThis.fetch = upstream;
  clearRequestLogsForTests();
  resetUsageReadCacheForTests();
  clearComboSelectionState();
  clearComboTargetCooldowns();
  clearComboRecallForTests();
  clearKeyCooldowns();
  const releaseSpendHome = acquireOwnedSpendHome();
  try {
    await run();
  } finally {
    try {
      releaseSpendHome();
    } finally {
      globalThis.fetch = originalFetch;
      clearComboSelectionState();
      clearComboTargetCooldowns();
      clearComboRecallForTests();
      clearKeyCooldowns();
      clearRequestLogsForTests();
      resetUsageReadCacheForTests();
      // A policy route opens routing-history.sqlite; Windows cannot remove the home while it is open.
      closeRequestHistoryIndex();
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      removeTreeWithRetry(home);
    }
  }
}

const failingAstraUpstream = (sent: string[]): typeof fetch => (async (_input: unknown, init?: RequestInit) => {
  const body = JSON.parse(String(init?.body)) as { model: string };
  sent.push(body.model);
  return body.model === "gpt-6.2-astra"
    ? Response.json({ error: { type: "rate_limit_error", code: "usage_limit_reached", message: "usage limit reached" } },
      { status: 429, headers: { "retry-after": "1" } })
    : modelFixtureResponse(body.model);
}) as typeof fetch;

test("a combo fallback records the client selector separately from the serving wire, served model and attempts", async () => {
  const sent: string[] = [];
  await withModelLogFixture(failingAstraUpstream(sent), async () => {
    const config: OcxConfig = {
      ...getDefaultConfig(),
      defaultProvider: "native",
      providers: {
        native: {
          adapter: "openai-responses", authMode: "key", apiKey: "fixture-key",
          baseUrl: "https://fixture.example/v1",
        },
      },
      combos: {
        daily: {
          strategy: "failover",
          alias: "gpt-6.2-astra",
          targets: [
            { provider: "native", model: "gpt-6.2-astra" },
            { provider: "native", model: "gpt-6.1-sol" },
          ],
        },
      },
    };
    const { entry, status } = await captureLoggedResponse(
      config, { model: "gpt-6.2-astra", input: "hello", stream: false }, "combo-astra-sol",
    );
    expect(status).toBe(200);
    expect(sent).toEqual(["gpt-6.2-astra", "gpt-6.1-sol"]);
    expect(entry).toMatchObject({
      provider: "combo",
      model: "gpt-6.2-astra",
      requestedModel: "gpt-6.2-astra",
      resolvedModel: "gpt-6.1-sol",
      wireModel: "gpt-6.1-sol",
      servedModel: "gpt-6.1-sol",
      attempts: [
        { ordinal: 1, provider: "native", model: "gpt-6.2-astra", status: 429 },
        { ordinal: 2, provider: "native", model: "gpt-6.1-sol", status: 200 },
      ],
    });
    expect(entry).not.toHaveProperty("requestedAlias");
    expect(entry.servedModel).toBe(entry.wireModel ?? entry.model);
  });
});

test("a routing-profile fallback keeps the client selector instead of the fallback target alias", async () => {
  const sent: string[] = [];
  await withModelLogFixture(failingAstraUpstream(sent), async () => {
    const config: OcxConfig = {
      ...getDefaultConfig(),
      defaultProvider: "native",
      providers: {
        native: {
          adapter: "openai-responses", authMode: "key", apiKey: "fixture-key",
          baseUrl: "https://fixture.example/v1",
        },
      },
      routingProfiles: {
        daily: {
          candidates: [
            { provider: "native", model: "gpt-6.2-astra" },
            { provider: "native", model: "gpt-6.1-sol" },
          ],
        },
      },
    };
    const { entry, status } = await captureLoggedResponse(
      config, { model: "policy/daily", input: "hello", stream: false }, "policy-astra-sol",
    );
    expect(status).toBe(200);
    expect(sent).toEqual(["gpt-6.2-astra", "gpt-6.1-sol"]);
    expect(entry).toMatchObject({
      provider: "native",
      model: "gpt-6.1-sol",
      requestedModel: "policy/daily",
      requestedAlias: "policy/daily",
      resolvedModel: "gpt-6.1-sol",
      servedModel: "gpt-6.1-sol",
      routeDecision: {
        requestedModel: "policy/daily",
        routeKind: "policy",
        selected: { provider: "native", model: "gpt-6.2-astra" },
      },
      attempts: [
        { ordinal: 1, provider: "native", model: "gpt-6.2-astra", status: 429 },
        { ordinal: 2, provider: "native", model: "gpt-6.1-sol", status: 200 },
      ],
    });
    expect(entry).not.toHaveProperty("wireModel");
    expect(entry.servedModel).toBe(entry.wireModel ?? entry.model);
  });
});

test("a native Chat combo alias records the resolved wire model like its direct target", async () => {
  const sent: string[] = [];
  await withModelLogFixture((async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    sent.push(body.model);
    return Response.json({
      id: "chatcmpl-model-identity",
      object: "chat.completion",
      model: body.model,
      choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
  }) as typeof fetch, async () => {
    const config: OcxConfig = {
      ...getDefaultConfig(),
      defaultProvider: "native",
      providers: {
        native: {
          adapter: "openai-chat", authMode: "key", apiKey: "fixture-key",
          baseUrl: "https://fixture.example/v1", models: ["gpt-6.2-native"],
          modelAliases: { "gpt-6.2-native": "gpt-6.2-astra" },
        },
      },
      combos: {
        daily: {
          strategy: "failover",
          targets: [{ provider: "native", model: "gpt-6.2-astra" }],
        },
      },
      protocols: { rollout: { nativeChatCombos: true } },
    };
    const messages = [{ role: "user", content: "hello" }];
    const combo = await captureLoggedChat(
      config, { model: "combo/daily", messages, stream: false }, "chat-combo-alias",
    );
    const direct = await captureLoggedChat(
      config, { model: "native/gpt-6.2-astra", messages, stream: false }, "chat-direct-alias",
    );
    expect(sent).toEqual(["gpt-6.2-native", "gpt-6.2-native"]);
    expect(combo.status).toBe(200);
    expect(direct.status).toBe(200);
    expect(direct.entry).toMatchObject({
      provider: "native",
      model: "gpt-6.2-native",
      requestedModel: "native/gpt-6.2-astra",
      requestedAlias: "native/gpt-6.2-astra",
    });
    expect(direct.entry).not.toHaveProperty("wireModel");
    const directWireModel = direct.entry.wireModel ?? direct.entry.model;
    expect(combo.entry).toMatchObject({
      provider: "combo",
      model: "combo/daily",
      requestedModel: "combo/daily",
      requestedAlias: "combo/daily",
      resolvedModel: directWireModel,
      attempts: [{ ordinal: 1, provider: "native", model: directWireModel, status: 200 }],
    });
    expect(combo.entry.wireModel).toBe(directWireModel);
    expect(combo.entry).not.toHaveProperty("comboFailureRoute");
  });
});

test("a routing-profile fallback recomputes the bracket-stripped wire model for its serving candidate", async () => {
  const sent: string[] = [];
  await withModelLogFixture((async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    sent.push(body.model);
    return body.model === "gpt-6.2-astra"
      ? Response.json({ error: { type: "rate_limit_error", code: "usage_limit_reached", message: "usage limit reached" } },
        { status: 429, headers: { "retry-after": "1" } })
      : modelFixtureResponse(body.model);
  }) as typeof fetch, async () => {
    const config: OcxConfig = {
      ...getDefaultConfig(),
      defaultProvider: "native",
      providers: {
        native: {
          adapter: "openai-responses", authMode: "key", apiKey: "fixture-key",
          baseUrl: "https://fixture.example/v1",
          models: ["gpt-6.2-astra[1m]", "gpt-6.1-sol[1m]"],
          modelSuffixBracketStrip: true,
        },
      },
      routingProfiles: {
        daily: {
          candidates: [
            { provider: "native", model: "gpt-6.2-astra[1m]" },
            { provider: "native", model: "gpt-6.1-sol[1m]" },
          ],
        },
      },
    };
    const { entry, status } = await captureLoggedResponse(
      config, { model: "policy/daily", input: "hello", stream: false }, "policy-bracket-fallback",
    );
    expect(status).toBe(200);
    expect(sent).toEqual(["gpt-6.2-astra", "gpt-6.1-sol"]);
    expect(entry).toMatchObject({
      provider: "native",
      model: "gpt-6.1-sol[1m]",
      requestedModel: "policy/daily",
      requestedAlias: "policy/daily",
      wireModel: "gpt-6.1-sol",
      attempts: [
        { ordinal: 1, provider: "native", model: "gpt-6.2-astra[1m]", status: 429 },
        { ordinal: 2, provider: "native", model: "gpt-6.1-sol[1m]", status: 200 },
      ],
    });
  });
});

test("native Chat combo and direct targets record the serialized bracket-stripped wire model", async () => {
  const sent: string[] = [];
  await withModelLogFixture((async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    sent.push(body.model);
    return Response.json({
      id: "chatcmpl-bracket-native",
      object: "chat.completion",
      model: body.model,
      choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
  }) as typeof fetch, async () => {
    const config: OcxConfig = {
      ...getDefaultConfig(),
      defaultProvider: "native",
      providers: {
        native: {
          adapter: "openai-chat", authMode: "key", apiKey: "fixture-key",
          baseUrl: "https://fixture.example/v1",
          models: ["gpt-6.2-native[1m]"],
          modelAliases: { "gpt-6.2-native[1m]": "gpt-6.2-astra" },
          modelSuffixBracketStrip: true,
        },
      },
      combos: {
        daily: {
          strategy: "failover",
          targets: [{ provider: "native", model: "gpt-6.2-astra" }],
        },
      },
      protocols: { rollout: { nativeChatCombos: true } },
    };
    const messages = [{ role: "user", content: "hello" }];
    const combo = await captureLoggedChat(
      config, { model: "combo/daily", messages, stream: false }, "chat-combo-bracket",
    );
    const direct = await captureLoggedChat(
      config, { model: "native/gpt-6.2-astra", messages, stream: false }, "chat-direct-bracket",
    );
    expect(sent).toEqual(["gpt-6.2-native", "gpt-6.2-native"]);
    expect(combo.entry).toMatchObject({
      provider: "combo",
      model: "combo/daily",
      wireModel: "gpt-6.2-native",
      attempts: [{ ordinal: 1, provider: "native", model: "gpt-6.2-native[1m]", status: 200 }],
    });
    expect(direct.entry).toMatchObject({
      provider: "native",
      model: "gpt-6.2-native[1m]",
      requestedAlias: "native/gpt-6.2-astra",
      wireModel: "gpt-6.2-native",
    });
    expect(combo.entry.wireModel).toBe(direct.entry.wireModel);
  });
});

test("bridge combo and direct targets record the serialized bracket-stripped wire model", async () => {
  const sent: string[] = [];
  await withModelLogFixture((async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    sent.push(body.model);
    return modelFixtureResponse(body.model);
  }) as typeof fetch, async () => {
    const config: OcxConfig = {
      ...getDefaultConfig(),
      defaultProvider: "native",
      providers: {
        native: {
          adapter: "openai-responses", authMode: "key", apiKey: "fixture-key",
          baseUrl: "https://fixture.example/v1",
          models: ["gpt-6.2-native[1m]"],
          modelAliases: { "gpt-6.2-native[1m]": "gpt-6.2-astra" },
          modelSuffixBracketStrip: true,
        },
      },
      combos: {
        daily: {
          strategy: "failover",
          targets: [{ provider: "native", model: "gpt-6.2-astra" }],
        },
      },
    };
    const combo = await captureLoggedResponse(
      config, { model: "combo/daily", input: "hello", stream: false }, "responses-combo-bracket",
    );
    const direct = await captureLoggedResponse(
      config, { model: "native/gpt-6.2-astra", input: "hello", stream: false }, "responses-direct-bracket",
    );
    expect(sent).toEqual(["gpt-6.2-native", "gpt-6.2-native"]);
    expect(combo.entry).toMatchObject({
      provider: "combo",
      model: "combo/daily",
      wireModel: "gpt-6.2-native",
      attempts: [{ ordinal: 1, provider: "native", model: "gpt-6.2-native[1m]", status: 200 }],
    });
    expect(direct.entry).toMatchObject({
      provider: "native",
      model: "gpt-6.2-native[1m]",
      requestedAlias: "native/gpt-6.2-astra",
      wireModel: "gpt-6.2-native",
    });
    expect(combo.entry.wireModel).toBe(direct.entry.wireModel);
  });
});

test("a client-switched model and a native Astra turn keep their own identities without rewrite markers", async () => {
  const sent: string[] = [];
  await withModelLogFixture((async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    sent.push(body.model);
    return modelFixtureResponse(body.model);
  }) as typeof fetch, async () => {
    const config: OcxConfig = {
      ...getDefaultConfig(),
      defaultProvider: "native",
      providers: {
        native: {
          adapter: "openai-responses", authMode: "key", apiKey: "fixture-key",
          baseUrl: "https://fixture.example/v1", liveModels: false,
          models: ["gpt-6.2-astra", "gpt-6.1-sol"],
        },
      },
    };
    const astra = await captureLoggedResponse(
      config, { model: "native/gpt-6.2-astra", input: "hello", stream: false }, "native-astra",
    );
    const sol = await captureLoggedResponse(
      config, { model: "native/gpt-6.1-sol", input: "hello", stream: false }, "client-sol",
    );
    expect(sent).toEqual(["gpt-6.2-astra", "gpt-6.1-sol"]);
    expect(astra).toMatchObject({
      status: 200,
      entry: {
        provider: "native",
        model: "gpt-6.2-astra",
        requestedModel: "native/gpt-6.2-astra",
        requestedAlias: "native/gpt-6.2-astra",
        resolvedModel: "gpt-6.2-astra",
        servedModel: "gpt-6.2-astra",
        routeDecision: {
          requestedModel: "native/gpt-6.2-astra",
          routeKind: "explicit-provider",
          selected: { provider: "native", model: "gpt-6.2-astra" },
        },
        attempts: [{ ordinal: 1, provider: "native", model: "gpt-6.2-astra", status: 200 }],
      },
    });
    expect(astra.entry).not.toHaveProperty("wireModel");
    expect(astra.entry).not.toHaveProperty("shadowCallRewrittenFrom");
    expect(astra.entry.servedModel).toBe(astra.entry.wireModel ?? astra.entry.model);

    expect(sol).toMatchObject({
      status: 200,
      entry: {
        provider: "native",
        model: "gpt-6.1-sol",
        requestedModel: "native/gpt-6.1-sol",
        requestedAlias: "native/gpt-6.1-sol",
        resolvedModel: "gpt-6.1-sol",
        servedModel: "gpt-6.1-sol",
        routeDecision: {
          requestedModel: "native/gpt-6.1-sol",
          routeKind: "explicit-provider",
          selected: { provider: "native", model: "gpt-6.1-sol" },
        },
        attempts: [{ ordinal: 1, provider: "native", model: "gpt-6.1-sol", status: 200 }],
      },
    });
    expect(sol.entry).not.toHaveProperty("wireModel");
    expect(sol.entry).not.toHaveProperty("shadowCallRewrittenFrom");
    expect(sol.entry.servedModel).toBe(sol.entry.wireModel ?? sol.entry.model);
  });
});

test("request log model filter matches requestedModel and provider/requestedModel for rewritten requests", async () => {
  const { filterRequestLogs } = await import("../../src/server/request-log-filter");
  const rewritten = log({
    requestId: "req-rewritten", provider: "openai", model: "gpt-5.6-sol", requestedModel: "gpt-6.3-astra",
  });
  const policyRewritten = log({
    requestId: "req-policy", provider: "native", model: "gpt-6.1-sol", requestedModel: "policy/daily",
  });
  const unrelated = log({
    requestId: "req-other", provider: "anthropic", model: "claude-sonnet-5", requestedModel: "claude-sonnet-5",
  });
  const rows = [rewritten, policyRewritten, unrelated];

  expect(filterRequestLogs(rows, new URLSearchParams({ model: "gpt-6.3-astra" })).map(r => r.requestId)).toEqual(["req-rewritten"]);
  expect(filterRequestLogs(rows, new URLSearchParams({ model: "openai/gpt-6.3-astra" })).map(r => r.requestId)).toEqual(["req-rewritten"]);
  expect(filterRequestLogs(rows, new URLSearchParams({ model: "policy/daily" })).map(r => r.requestId)).toEqual(["req-policy"]);
  expect(filterRequestLogs(rows, new URLSearchParams({ model: "gpt-5.6-sol" })).map(r => r.requestId)).toEqual(["req-rewritten"]);
});

test("subagentModelFallback preserves original requestedModel on logCtx.routeDecision", async () => {
  const { noteSubagentModelFailure, resetSubagentModelFallbackStateForTests } = await import("../../src/codex/subagent-model-fallback");
  const sent: string[] = [];
  await withModelLogFixture((async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    sent.push(body.model);
    return modelFixtureResponse(body.model);
  }) as typeof fetch, async () => {
    resetSubagentModelFallbackStateForTests();
    try {
      const config: OcxConfig = {
        ...getDefaultConfig(),
        defaultProvider: "native",
        subagentModelFallback: ["native/gpt-6.1-sol"],
        providers: {
          native: {
            adapter: "openai-responses", authMode: "key", apiKey: "fixture-key",
            baseUrl: "https://fixture.example/v1", liveModels: false,
            models: ["gpt-6.3-astra", "gpt-6.1-sol"],
          },
        },
      };
      noteSubagentModelFailure("native/gpt-6.3-astra", "quota exhausted", config, null);
      const logCtx: RequestLogContext = { model: "unknown", provider: "unknown" };
      const response = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json", "x-openai-subagent": "collab_spawn" },
        body: JSON.stringify({ model: "native/gpt-6.3-astra", input: "hello", stream: false }),
      }), config, logCtx);
      const entries: RequestLogEntry[] = [];
      const logged = responseWithDeferredRequestLog(response, "subagent-fallback-route-decision", Date.now(), logCtx, entry => entries.push(entry));
      await logged.text();
      expect(logged.status).toBe(200);
      expect(sent).toEqual(["gpt-6.1-sol"]);
      expect(entries[0]).toMatchObject({
        requestedModel: "native/gpt-6.3-astra",
        model: "gpt-6.1-sol",
        routeDecision: {
          requestedModel: "native/gpt-6.3-astra",
          selected: { provider: "native", model: "gpt-6.1-sol" },
        },
      });
    } finally {
      resetSubagentModelFallbackStateForTests();
    }
  });
});
