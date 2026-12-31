import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig } from "../../src/config/proxy-env";
import { validateConfigCandidate } from "../../src/config/diagnostics";
import { gptCompactionRoutingConfigError } from "../../src/config/schema/gpt-compaction-config";
import { NATIVE_GPT6_LUNA_MODEL } from "../../src/codex/catalog/native-models";
import {
  AUTO_COMPACTION_GPT6_LUNA_MODEL,
  AUTO_COMPACTION_MANUAL_REQUIRED_CODE,
  analyzeCompactionCombo,
  comboAgyCompactionPolicy,
  isAutoCompactionGpt6LunaAvailable,
  isGptFamilyModelId,
  qualifyProviderModel,
  resolveCompactionComboId,
  resolveCompactionRoutingPlan,
  resolveDefaultGptCompactionTarget,
  selectorTargetsAgy,
} from "../../src/server/responses/gpt-compaction-routing";
import { applyCompactionRoutingOverride, compactionRerouteOverride } from "../../src/server/responses/compaction-routing";
import { wrapAutoCompactionGpt6LunaErrorResponse } from "../../src/server/responses/gpt-compaction-routing";
import { routeComboTargetModel, routeCompactionModel } from "../../src/router";
import { isEagerRelaySseResponse, isNativePassthroughSseResponse, markEagerRelaySseResponse, markNativePassthroughSseResponse } from "../../src/server/relay";
import { handleResponses, handleResponsesCompact } from "../../src/server/responses";
import { prepareResponsesRequest } from "../../src/server/responses/request-prepare";
import { finalizeAccountLease, finalizeOwnedTranslatorBudget } from "../../src/server/responses/core-lifetime";
import { TRANSLATOR_MAX_TURN_BYTES, createTranslatorBudget, translatorLiveBudgetCountForTests } from "../../src/lib/translator-budget";
import { wrapSessionInspectorResponse } from "../../src/session-inspector/request-log-hook";
import { isAutomaticReplayBlocked, isNonReplayableResponse, isReplayRefusalResponse, retainReplayRefusal } from "../../src/lib/upstream-retry";
import { agyAcpPreflightResponse } from "../../src/server/responses/agy-acp-preflight";
import { runWithRequestPeer } from "../../src/lib/request-peer-scope";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import type { OcxConfig } from "../../src/types";
import type { RequestLogContext } from "../../src/server/request-log";

function baseConfig(overrides: Partial<OcxConfig> = {}): OcxConfig {
  const defaults = getDefaultConfig();
  return {
    ...defaults,
    defaultProvider: "openai",
    providers: {
      openai: {
        adapter: "openai-responses",
        authMode: "forward",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        models: ["gpt-6-luna", "gpt-6.1-sol"],
      },
      "antigravity-acp": {
        adapter: "agy-acp",
        baseUrl: "https://antigravity.google/docs/cli/acp",
        models: ["gemini-3.8-flash", "gemini-4-neon"],
      },
      "agy-alias": {
        adapter: "agy-acp",
        alias: "myagy",
        baseUrl: "https://antigravity.google/docs/cli/acp",
        models: ["gemini-3.8-flash"],
      },
    },
    ...overrides,
  };
}

function autoHeaders(trigger: "auto" | "manual" = "auto"): Headers {
  return new Headers({
    "x-codex-turn-metadata": JSON.stringify({
      request_kind: "compaction",
      compaction: { trigger, implementation: "responses" },
    }),
  });
}

describe("compaction routing with AGY-safe GPT fallback", () => {
  test("classifies GPT-family model ids including prefixes and synthetic suffixes", () => {
    expect(isGptFamilyModelId("gpt-6-luna")).toBe(true);
    expect(isGptFamilyModelId("openai/gpt-6.1-sol--fast")).toBe(true);
    expect(isGptFamilyModelId("o3-mini--high")).toBe(true);
    expect(isGptFamilyModelId("chatgpt-4o-latest")).toBe(true);
    expect(isGptFamilyModelId("gemini-3.8-flash")).toBe(false);
    expect(isGptFamilyModelId("antigravity-acp/claude-opus-5-5")).toBe(false);
  });

  test("excludes combo members whose model-specific adapter resolves to AGY", () => {
    const config = baseConfig({
      providers: {
        ...baseConfig().providers,
        gateway: {
          adapter: "openai-responses",
          baseUrl: "https://example.invalid/v1",
          models: ["gpt-6.1-sol"],
          modelAdapters: { "gpt-6.1-sol": "agy-acp" },
        },
      },
      combos: {
        "adapter-override": { targets: [{ provider: "gateway", model: "gpt-6.1-sol" }] },
      },
    });
    const analysis = analyzeCompactionCombo(config, "adapter-override");
    expect(analysis.agyTargets).toHaveLength(1);
    expect(analysis.gptTargets).toHaveLength(0);
    expect(comboAgyCompactionPolicy(config, { excludeAgyTargets: true }, {}).agyEligibleForTurn(
      { provider: "gateway", model: "gpt-6.1-sol" },
    )).toBe(false);
  });

  test("detects a direct model-level AGY adapter when identifying automatic compaction targets", () => {
    const config = baseConfig({
      providers: {
        ...baseConfig().providers,
        gateway: {
          adapter: "openai-responses",
          baseUrl: "https://example.invalid/v1",
          models: ["gpt-6.1-sol"],
          modelAdapters: { "gpt-6.1-sol": "agy-acp" },
        },
      },
    });
    expect(routeCompactionModel(config, "gateway/gpt-6.1-sol").provider.adapter).toBe("openai-responses");
    expect(selectorTargetsAgy(config, "gateway/gpt-6.1-sol")).toBe(true);
  });

  test("resolves bare Combo IDs, combo/<id>, and aliases for compactionRouting", () => {
    const config = baseConfig({
      combos: {
        "gpt-compact": {
          targets: [
            { provider: "openai", model: "gpt-6-luna" },
            { provider: "openai", model: "gpt-6.1-sol" },
          ],
          alias: "compact-fast",
        },
      },
    });
    expect(resolveCompactionComboId(config, "gpt-compact")).toBe("gpt-compact");
    expect(resolveCompactionComboId(config, "combo/gpt-compact")).toBe("gpt-compact");
    expect(resolveCompactionComboId(config, "compact-fast")).toBe("gpt-compact");
    expect(resolveCompactionComboId(config, "nonexistent")).toBeNull();
  });

  test("validates bare combo targets by the native model resolved from a provider model alias", () => {
    const config = baseConfig({
      compactionRouting: { model: "alias-compact", triggers: ["auto"] },
      providers: {
        ...baseConfig().providers,
        openai: {
          ...baseConfig().providers.openai!,
          models: ["gpt-4.1"],
          modelAliases: { "gpt-4.1": "summary" },
        },
      },
      combos: { "alias-compact": { targets: [{ provider: "openai", model: "summary" }] } },
    });
    expect(routeComboTargetModel(config, { provider: "openai", model: "summary" }).modelId).toBe("gpt-4.1");
    expect(gptCompactionRoutingConfigError(config)).toBeNull();

    const registryAlias = { provider: "agy", model: "summary" };
    config.providers["google-antigravity"] = { ...config.providers.openai! };
    config.combos!["alias-compact"]!.targets = [registryAlias];
    expect(routeComboTargetModel(config, registryAlias).modelId).toBe("gpt-4.1");
    expect(gptCompactionRoutingConfigError(config)).toBeNull();

    const generatedAliasConfig = baseConfig({
      defaultModelAliases: true,
      compactionRouting: { model: "generated-compact", triggers: ["manual"] },
      providers: {
        ...baseConfig().providers,
        openai: { ...baseConfig().providers.openai!, alias: "oa", aliasTemplate: "sum-{modelBasename}", models: ["gpt-4.1"] },
      },
      combos: { "generated-compact": { targets: [{ provider: "openai", model: "sum-gpt-4.1" }] } },
    });
    expect(routeComboTargetModel(generatedAliasConfig, { provider: "openai", model: "sum-gpt-4.1" }).modelId).toBe("gpt-4.1");
    expect(analyzeCompactionCombo(generatedAliasConfig, "generated-compact").isGptOnly).toBe(true);
    expect(gptCompactionRoutingConfigError(generatedAliasConfig)).toBeNull();

    const gptLookingAliasConfig = baseConfig({
      defaultModelAliases: true,
      compactionRouting: { model: "gpt-looking-compact", triggers: ["manual"] },
      providers: {
        ...baseConfig().providers,
        gateway: { adapter: "openai-responses", baseUrl: "https://gateway.example/v1", alias: "gw", aliasTemplate: "chatgpt-{modelBasename}", models: ["gemini-2.5-pro"] },
      },
      combos: { "gpt-looking-compact": { targets: [{ provider: "gateway", model: "chatgpt-gemini-2.5-pro" }] } },
    });
    expect(routeComboTargetModel(gptLookingAliasConfig, { provider: "gateway", model: "chatgpt-gemini-2.5-pro" }).modelId).toBe("gemini-2.5-pro");
    expect(analyzeCompactionCombo(gptLookingAliasConfig, "gpt-looking-compact").isGptOnly).toBe(false);
    expect(gptCompactionRoutingConfigError(gptLookingAliasConfig)).toContain("only GPT-family targets");

    const catalogAliasConfig = baseConfig({
      compactionRouting: { model: "catalog-compact", triggers: ["manual"] },
      providers: {
        ...baseConfig().providers,
        openai: { ...baseConfig().providers.openai!, aliasTemplate: "sum-{modelBasename}", models: [] },
      },
      customModels: [{ id: "catalog-row", provider: "openai", modelId: "gpt-catalog" }],
      combos: { "catalog-compact": { targets: [{ provider: "openai", model: "sum-gpt-catalog" }] } },
    });
    expect(routeComboTargetModel(catalogAliasConfig, { provider: "openai", model: "sum-gpt-catalog" }).modelId).toBe("gpt-catalog");
    expect(gptCompactionRoutingConfigError(catalogAliasConfig)).toBeNull();

    const defaultModelAliasConfig = baseConfig({
      defaultModelAliases: true,
      compactionRouting: { model: "default-compact", triggers: ["manual"] },
      providers: {
        ...baseConfig().providers,
        openai: { ...baseConfig().providers.openai!, aliasTemplate: "sum-{modelBasename}", defaultModel: "gpt-4.1", models: [] },
      },
      combos: { "default-compact": { targets: [{ provider: "openai", model: "sum-gpt-4.1" }] } },
    });
    expect(routeComboTargetModel(defaultModelAliasConfig, { provider: "openai", model: "sum-gpt-4.1" }).modelId).toBe("gpt-4.1");
    expect(gptCompactionRoutingConfigError(defaultModelAliasConfig)).toBeNull();
  });

  test("cancels oversized Luna JSON and requires manual compaction", async () => {
    const before = translatorLiveBudgetCountForTests();
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(TRANSLATOR_MAX_TURN_BYTES + 1)); },
      cancel() { cancelled = true; },
    });
    const wrapped = wrapAutoCompactionGpt6LunaErrorResponse({ autoGptFallback: true },
      new Response(source, { headers: { "content-type": "application/json" } }));
    expect(await wrapped.json()).toMatchObject({
      status: "failed", error: { code: AUTO_COMPACTION_MANUAL_REQUIRED_CODE },
    });
    expect(cancelled).toBe(true);
    expect(isNonReplayableResponse(wrapped)).toBe(true);
    expect(translatorLiveBudgetCountForTests()).toBe(before);
  });

  test("cancels a pending Luna JSON read and releases its upstream reader and budget", async () => {
    const before = translatorLiveBudgetCountForTests();
    let markPullStarted!: () => void;
    const pullStarted = new Promise<void>(resolve => { markPullStarted = resolve; });
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>({
      pull() { markPullStarted(); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const wrapped = wrapAutoCompactionGpt6LunaErrorResponse({ autoGptFallback: true },
      new Response(source, { headers: { "content-type": "application/json" } }));
    const reader = wrapped.body!.getReader();
    const pendingRead = reader.read();
    await pullStarted;
    expect(source.locked).toBe(true);

    await reader.cancel("client disconnected");
    await pendingRead;

    expect(cancelled).toBe(true);
    expect(source.locked).toBe(false);
    expect(translatorLiveBudgetCountForTests()).toBe(before);
  });

  test("projects an HTTP-200 failed compaction SSE terminal to manual /compact guidance", async () => {
    const partial = "event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"partial\"}\n\n";
    const failed = "event: response.failed\ndata: " + JSON.stringify({
      type: "response.failed",
      response: { status: "failed", error: { type: "server_error", code: "upstream_error", message: "provider failed" } },
    }) + "\n\n";
    const response = wrapAutoCompactionGpt6LunaErrorResponse(
      { autoGptFallback: true },
      new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode(partial));
          controller.enqueue(encoder.encode(failed));
          controller.close();
        },
      }), { headers: { "content-type": "text/event-stream", "content-length": String(Buffer.byteLength(partial + failed)) } }),
    );
    expect(response.headers.has("content-length")).toBe(false);
    const text = await response.text();
    expect(text).toContain(partial);
    const terminal = text.split("event: response.failed\n")[1]?.split("\n\n")[0]?.replace(/^data: /, "");
    expect(JSON.parse(terminal!).response.error).toMatchObject({
      code: AUTO_COMPACTION_MANUAL_REQUIRED_CODE,
      message: expect.stringContaining("Run /compact manually"),
    });
  });

  test("projects incomplete Luna JSON and SSE terminals while preserving completed terminals", async () => {
    for (const sse of [false, true]) {
      const incomplete = sse
        ? new Response(`event: response.incomplete\ndata: ${JSON.stringify({ type: "response.incomplete", response: { status: "incomplete" } })}\n\n`,
          { headers: { "content-type": "text/event-stream" } })
        : Response.json({ id: "incomplete-json", status: "incomplete" });
      const wrapped = wrapAutoCompactionGpt6LunaErrorResponse({ autoGptFallback: true }, incomplete);
      expect(await wrapped.text()).toContain(AUTO_COMPACTION_MANUAL_REQUIRED_CODE);
      expect(isNonReplayableResponse(wrapped)).toBe(true);

      const completed = sse
        ? new Response(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { status: "completed" } })}\n\n`,
          { headers: { "content-type": "text/event-stream" } })
        : Response.json({ id: "completed-json", status: "completed" });
      const preserved = wrapAutoCompactionGpt6LunaErrorResponse({ autoGptFallback: true }, completed);
      expect(await preserved.text()).not.toContain(AUTO_COMPACTION_MANUAL_REQUIRED_CODE);
      expect(isNonReplayableResponse(preserved)).toBe(false);
    }
  });

  test("late Luna failures remain non-replayable through retention and inspector wrappers", async () => {
    const prior = process.env.OPENCODEX_SESSION_INSPECTOR;
    process.env.OPENCODEX_SESSION_INSPECTOR = "1";
    try {
      for (const status of ["failed", "completed"]) {
        for (const sse of [false, true]) {
          const response = { status };
          const raw = sse
            ? new Response(`data: ${JSON.stringify({ type: `response.${status}`, response })}\n\n`,
              { headers: { "content-type": "text/event-stream" } })
            : Response.json(response);
          const inner = wrapAutoCompactionGpt6LunaErrorResponse({ autoGptFallback: true }, raw);
          const retained = finalizeAccountLease(inner, () => {});
          const inspected = wrapSessionInspectorResponse({
            sessionInspectorTurnId: "test-luna", provider: "openai", model: "gpt-6-luna",
          }, retained, "openai-responses");
          expect(inspected).not.toBe(retained);
          const final = finalizeOwnedTranslatorBudget(inspected, createTranslatorBudget());
          const body = await final.text();
          expect(body.includes(AUTO_COMPACTION_MANUAL_REQUIRED_CODE)).toBe(status === "failed");
          for (const wrapped of [inner, retained, inspected, final]) {
            expect(isNonReplayableResponse(wrapped)).toBe(status === "failed");
          }
        }
      }
    } finally {
      if (prior === undefined) delete process.env.OPENCODEX_SESSION_INSPECTOR;
      else process.env.OPENCODEX_SESSION_INSPECTOR = prior;
    }
  });

  test("keeps a replay refusal when projecting Luna failures", async () => {
    const source = retainReplayRefusal(new Response(JSON.stringify({
      error: { code: "previous_response_not_found", message: "resend full history" },
    }), { status: 400, headers: { "content-type": "application/json" } }));
    const wrapped = wrapAutoCompactionGpt6LunaErrorResponse({ autoGptFallback: true }, source);
    expect(wrapped).toBe(source);
    expect(await wrapped.text()).toContain("previous_response_not_found");
    expect(isNonReplayableResponse(wrapped)).toBe(true);
    expect(isReplayRefusalResponse(wrapped)).toBe(true);
  });

  test("retains request-preparation continuation refusals through automatic compaction wrapping", async () => {
    const config = baseConfig();
    const translatorBudget = createTranslatorBudget();
    const options = { translatorBudget };
    try {
      const response = await prepareResponsesRequest({
        req: new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-codex-turn-metadata": autoHeaders("auto").get("x-codex-turn-metadata")!,
          },
          body: JSON.stringify({
            model: "antigravity-acp/gemini-3.8-flash",
            previous_response_id: "missing-continuation",
            input: [{ type: "compaction_trigger" }],
          }),
        }),
        config,
        logCtx: { model: "", provider: "" },
        options,
      }, { pendingHostAdmissionLease: null, authCtx: { kind: "main", accountId: null } }, {} as never);
      expect(response).toBeInstanceOf(Response);
      if (!(response instanceof Response)) throw new Error("expected a request-preparation refusal");
      const wrapped = wrapAutoCompactionGpt6LunaErrorResponse(options.compactionRoutingOverride, response);
      expect(wrapped.status).toBe(400);
      expect(isReplayRefusalResponse(wrapped)).toBe(true);
      expect(await wrapped.text()).toContain("previous_response_not_found");
    } finally {
      translatorBudget.dispose();
    }
  });

  test("preserves an upstream no-retry directive when replacing a Luna HTTP failure", () => {
    const source = new Response(null, { status: 503, headers: { "x-should-retry": "false" } });
    const wrapped = wrapAutoCompactionGpt6LunaErrorResponse({ autoGptFallback: true }, source);
    expect(wrapped.headers.get("x-should-retry")).toBe("false");
    expect(isAutomaticReplayBlocked(wrapped)).toBe(true);
  });

  test("releases the Luna SSE rewrite budget on EOF, cancellation and error", async () => {
    for (const end of ["eof", "cancel", "error"]) {
      const before = translatorLiveBudgetCountForTests();
      const source = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (end === "error") controller.error(new Error("source failed"));
          else if (end === "eof") controller.close();
        },
      });
      const wrapped = wrapAutoCompactionGpt6LunaErrorResponse({ autoGptFallback: true },
        new Response(source, { headers: { "content-type": "text/event-stream" } }));
      if (end === "cancel") await wrapped.body!.cancel();
      else if (end === "error") await expect(wrapped.text()).rejects.toThrow("source failed");
      else await wrapped.text();
      expect(translatorLiveBudgetCountForTests()).toBe(before);
    }
  });

  test("projects a top-level Luna SSE error to manual guidance", async () => {
    const raw = new Response('event: error\ndata: {"type":"error","code":"server_error","message":"failed"}\n\n',
      { headers: { "content-type": "text/event-stream" } });
    const wrapped = wrapAutoCompactionGpt6LunaErrorResponse({ autoGptFallback: true }, raw);
    expect(await wrapped.text()).toContain(AUTO_COMPACTION_MANUAL_REQUIRED_CODE);
    expect(isNonReplayableResponse(wrapped)).toBe(true);
  });

  test("projects an HTTP-200 failed JSON terminal while preserving successful JSON", async () => {
    const failed = wrapAutoCompactionGpt6LunaErrorResponse(
      { autoGptFallback: true },
      new Response(JSON.stringify({
        id: "failed-json",
        status: "failed",
        error: { type: "server_error", code: "upstream_error", message: "provider failed" },
        last_error: { type: "server_error", code: "upstream_error", message: "provider failed" },
      }), { headers: { "content-type": "application/json" } }),
    );
    const failedJson = await failed.json() as { status: string; error: { code: string; message: string }; last_error: { code: string } };
    expect(failed.status).toBe(200);
    expect(failedJson.status).toBe("failed");
    expect(failedJson.error.code).toBe(AUTO_COMPACTION_MANUAL_REQUIRED_CODE);
    expect(failedJson.last_error.code).toBe(AUTO_COMPACTION_MANUAL_REQUIRED_CODE);
    expect(failedJson.error.message).toContain("Run /compact manually");

    const successful = { id: "completed-json", status: "completed", output: [] };
    const preserved = wrapAutoCompactionGpt6LunaErrorResponse(
      { autoGptFallback: true },
      new Response(JSON.stringify(successful), { headers: { "content-type": "application/json" } }),
    );
    expect(await preserved.json()).toEqual(successful);

    for (const successfulWithNullError of [
      { id: "completed-null-error", status: "completed", error: null, output: [] },
      { id: "nested-completed-null-error", status: "completed", response: { status: "completed", error: null, output: [] } },
    ]) {
      const responseWithNullError = wrapAutoCompactionGpt6LunaErrorResponse(
        { autoGptFallback: true },
        new Response(JSON.stringify(successfulWithNullError), { headers: { "content-type": "application/json" } }),
      );
      expect(await responseWithNullError.json()).toEqual(successfulWithNullError);
    }
  });

  test("preserves successful auto-compaction SSE and propagates downstream cancellation", async () => {
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode("event: response.output_text.delta\ndata: {}\n\n")); },
      cancel() { cancelled = true; },
    });
    const response = wrapAutoCompactionGpt6LunaErrorResponse(
      { autoGptFallback: true }, new Response(source, { headers: { "content-type": "text/event-stream" } }),
    );
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("event: response.output_text.delta\ndata: {}\n\n");
    await reader.cancel();
    await Bun.sleep(0);
    expect(cancelled).toBe(true);
  });

  test("preserves passthrough and eager relay identity through Luna SSE wrapping", async () => {
    const source = new Response(new ReadableStream<Uint8Array>({ start() {} }), { headers: { "content-type": "text/event-stream" } });
    markNativePassthroughSseResponse(source);
    markEagerRelaySseResponse(source);
    const wrapped = wrapAutoCompactionGpt6LunaErrorResponse({ autoGptFallback: true }, source);
    try {
      expect(isNativePassthroughSseResponse(wrapped)).toBe(true);
      expect(isEagerRelaySseResponse(wrapped)).toBe(true);
    } finally {
      await wrapped.body?.cancel();
    }
  });

  test("keeps an exact bare provider model ahead of a Combo with the same ID", () => {
    const config = baseConfig({
      compactionRouting: { model: "compact-model-fixture", triggers: ["manual"] },
      combos: {
        "compact-model-fixture": { targets: [{ provider: "antigravity-acp", model: "gemini-3.8-flash" }] },
      },
      providers: {
        ...baseConfig().providers,
        custom: { adapter: "openai-responses", baseUrl: "https://example.invalid/v1", models: ["compact-model-fixture"] },
      },
    });
    expect(gptCompactionRoutingConfigError(config)).toBeNull();
    expect(validateConfigCandidate(config).ok).toBe(true);
    const body = { model: "openai/gpt-6.1-sol", input: [{ type: "compaction_trigger" }] };
    const override = applyCompactionRoutingOverride(body, autoHeaders("manual"), config, { endpoint: "responses" });
    expect(override?.targetCombo).toBeUndefined();
    expect(body.model).toBe("custom/compact-model-fixture");
  });

  test("keeps an exact customModels selector ahead of a Combo with the same ID", () => {
    const config = baseConfig({
      compactionRouting: { model: "compact", triggers: ["manual"] },
      combos: {
        compact: { targets: [{ provider: "antigravity-acp", model: "gemini-3.8-flash" }] },
      },
      providers: {
        ...baseConfig().providers,
        custom: { adapter: "openai-responses", baseUrl: "https://example.invalid/v1" },
      },
      customModels: [{ id: "custom-compact", provider: "custom", modelId: "compact" }],
    });
    const body = { model: "openai/gpt-6.1-sol", input: [{ type: "compaction_trigger" }] };
    const override = applyCompactionRoutingOverride(body, autoHeaders("manual"), config, { endpoint: "responses" });
    expect(override?.targetCombo).toBeUndefined();
    expect(body.model).toBe("custom/compact");
  });

  test("ignores an unroutable custom override when its trigger does not match", () => {
    const config = baseConfig({
      compactionRouting: { model: "compact", triggers: ["auto"] },
      providers: { ...baseConfig().providers, custom: { adapter: "openai-responses", baseUrl: "https://example.invalid/v1" } },
      customModels: [{ id: "custom-compact", provider: "custom", modelId: "compact" }],
      deniedModels: ["custom/compact"],
    });
    const body = { model: "openai/gpt-6.1-sol", input: [{ type: "compaction_trigger" }] };
    expect(() => resolveCompactionRoutingPlan(body, autoHeaders("manual"), config, { endpoint: "responses" })).not.toThrow();
    expect(body.model).toBe("openai/gpt-6.1-sol");
    expect(() => resolveCompactionRoutingPlan({ ...body }, autoHeaders(), config, { endpoint: "responses" })).toThrow();
  });

  test("uses the carried automatic-compaction flag after Chat translation drops metadata", () => {
    const config = baseConfig();
    const plan = resolveCompactionRoutingPlan(
      { model: "antigravity-acp/gemini-3.8-flash", input: [{ type: "message", role: "user", content: [] }] },
      new Headers(), config, { endpoint: "responses", autoCompactionHttpTurn: true },
    );
    expect(plan?.autoGptFallback).toBe(true);
    expect(plan?.sourceModel).toBe("antigravity-acp/gemini-3.8-flash");
  });

  test("gives a public Combo alias precedence over an exact concrete model for overrides", () => {
    const config = baseConfig({
      compactionRouting: { model: "shared-selector", triggers: ["manual"] },
      combos: {
        "agy-combo": {
          alias: "shared-selector",
          targets: [{ provider: "antigravity-acp", model: "gemini-3.8-flash" }],
        },
      },
      providers: {
        ...baseConfig().providers,
        custom: { adapter: "openai-responses", baseUrl: "https://example.invalid/v1", models: ["shared-selector"] },
      },
    });
    expect(resolveCompactionComboId(config, "shared-selector")).toBe("agy-combo");
    const body = { model: "openai/gpt-6.1-sol", input: [{ type: "compaction_trigger" }] };
    const override = applyCompactionRoutingOverride(body, autoHeaders("manual"), config, { endpoint: "responses" });
    expect(override?.targetCombo).toBe("agy-combo");
    expect(body.model).toBe("combo/agy-combo");
  });

  test("dedicated Luna fallback bypasses a colliding Combo alias", async () => {
    const config = baseConfig({
      combos: {
        collision: {
          alias: AUTO_COMPACTION_GPT6_LUNA_MODEL,
          targets: [{ provider: "antigravity-acp", model: "gemini-3.8-flash" }],
        },
      },
    });
    let comboDispatched = false;
    const authorization = `Bearer ${fakeChatGptJwt({ chatgpt_account_id: "fixture-account" })}`;
    const release = acquireOwnedSpendHome();
    const translatorBudget = createTranslatorBudget();
    try {
      const prepared = await prepareResponsesRequest({
        req: new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization,
            "chatgpt-account-id": "fixture-account",
            "x-codex-turn-metadata": autoHeaders("auto").get("x-codex-turn-metadata")!,
          },
          body: JSON.stringify({ model: "antigravity-acp/gemini-3.8-flash", input: [{ type: "compaction_trigger" }] }),
        }),
        config,
        logCtx: { model: "", provider: "" },
        options: { translatorBudget, callerDirectAuth: { authorization, chatgptAccountId: "fixture-account" } },
      }, { pendingHostAdmissionLease: null, authCtx: { kind: "main", accountId: null } }, {
        handleComboResponses: () => { comboDispatched = true; return new Response(null, { status: 500 }); },
      } as never);
      expect(comboDispatched).toBe(false);
      if (prepared instanceof Response) throw new Error(await prepared.text());
      expect(prepared.route.providerName).toBe("openai");
      expect(prepared.route.modelId).toBe(NATIVE_GPT6_LUNA_MODEL);
    } finally {
      release();
      translatorBudget.dispose();
    }
  });

  test("classifies a source through its public Combo alias before its exact concrete model", () => {
    const config = baseConfig({
      providers: {
        ...baseConfig().providers,
        custom: { adapter: "openai-responses", baseUrl: "https://example.invalid/v1", models: ["shared-source"] },
      },
      combos: {
        "agy-source": {
          alias: "shared-source",
          targets: [{ provider: "antigravity-acp", model: "gemini-3.8-flash" }],
        },
      },
    });
    const body = { model: "shared-source", input: [{ type: "compaction_trigger" }] };
    const override = applyCompactionRoutingOverride(body, autoHeaders("auto"), config, { endpoint: "responses" });
    expect(override).toMatchObject({ excludeAgyTargets: true, autoGptFallback: true });
    expect(body.model).toBe(AUTO_COMPACTION_GPT6_LUNA_MODEL);
  });

  test.each([false, true])("does not classify a bare Google model as AGY with default model set to %s", (withDefault) => {
    const model = "gemini-3.8-flash";
    const config = baseConfig({
      providers: {
        google: { adapter: "google", baseUrl: "https://google.example/v1", models: [model], ...(withDefault ? { defaultModel: model } : {}) },
        ...baseConfig().providers,
      },
    });
    const body = { model, input: [{ type: "compaction_trigger" }] };
    expect(applyCompactionRoutingOverride(body, autoHeaders(), config, { endpoint: "responses" })).toBeNull();
    expect(body.model).toBe(model);
  });

  test("rejects Luna fallback when routing changes its resolved destination", () => {
    const config = baseConfig({
      blockedModelRedirects: { "gpt-6-luna": "gpt-6.1-sol" },
    });
    expect(resolveDefaultGptCompactionTarget(config)).toBeNull();
  });

  test("routes auto-compaction through a bare GPT-only Combo ID", () => {
    const config = baseConfig({
      compactionRouting: {
        model: "gpt-compact",
        triggers: ["auto"],
      },
      combos: {
        "gpt-compact": {
          targets: [
            { provider: "openai", model: "gpt-6-luna" },
            { provider: "openai", model: "gpt-6.1-sol" },
          ],
        },
      },
    });
    const body = { model: "openai/gpt-6.1-sol", input: [{ type: "compaction_trigger" }] };
    const override = applyCompactionRoutingOverride(body, autoHeaders("auto"), config, { endpoint: "responses" });
    expect(override).toMatchObject({
      sourceModel: "openai/gpt-6.1-sol",
      targetCombo: "gpt-compact",
    });
    expect(body.model).toBe("combo/gpt-compact");
  });

  test("locks mixed combo auto-compaction to openai/gpt-6-luna instead of routing to the combo", () => {
    const config = baseConfig({
      compactionRouting: {
        model: "mixed-combo",
        triggers: ["auto"],
      },
      combos: {
        "mixed-combo": {
          targets: [
            { provider: "antigravity-acp", model: "gemini-3.8-flash" },
            { provider: "openai", model: "gpt-6-luna" },
          ],
        },
      },
    });
    const analysis = analyzeCompactionCombo(config, "mixed-combo");
    expect(analysis.hasAgy).toBe(true);
    expect(analysis.isGptOnly).toBe(false);
    expect(analysis.gptTargets).toHaveLength(1);

    const body = { model: "gpt-6.1-sol", input: [{ type: "compaction_trigger" }] };
    const override = applyCompactionRoutingOverride(body, autoHeaders("auto"), config, { endpoint: "responses" });
    expect(override).toMatchObject({
      excludeAgyTargets: true,
      autoGptFallback: true,
    });
    expect(body.model).toBe(AUTO_COMPACTION_GPT6_LUNA_MODEL);
  });

  test("falls back to default GPT target when auto-compaction targets agy-acp with no compactionRouting", () => {
    const config = baseConfig();
    const body = { model: "antigravity-acp/gemini-3.8-flash", input: [{ type: "compaction_trigger" }] };
    const override = applyCompactionRoutingOverride(body, autoHeaders("auto"), config, { endpoint: "responses" });
    expect(override).toMatchObject({
      sourceModel: "antigravity-acp/gemini-3.8-flash",
      excludeAgyTargets: true,
      autoGptFallback: true,
    });
    expect(body.model).toBe(`openai/${NATIVE_GPT6_LUNA_MODEL}`);
  });

  test("preserves the automatic AGY exclusion across a hard-lock side reroute", () => {
    const config = baseConfig({ combos: {
      "rerouted-combo": { targets: [
        { provider: "antigravity-acp", model: "gemini-3.8-flash" },
        { provider: "openai", model: "gpt-6.1-sol" },
      ] },
    } });
    const rerouted = compactionRerouteOverride(
      config,
      autoHeaders("auto"),
      { sourceModel: "openai/gpt-6.1-sol", excludeAgyTargets: true, autoGptFallback: true },
      "openai/gpt-6.1-sol",
      "combo/rerouted-combo",
    );
    expect(rerouted).toMatchObject({ targetCombo: "rerouted-combo", excludeAgyTargets: true, autoGptFallback: true });
  });

  test("falls back to default GPT target when compactionRouting.model itself targets agy-acp", () => {
    const config = baseConfig({
      compactionRouting: {
        model: "antigravity-acp/gemini-3.8-flash",
        triggers: ["auto"],
      },
    });
    const body = { model: "gpt-6.1-sol", input: [{ type: "compaction_trigger" }] };
    const override = applyCompactionRoutingOverride(body, autoHeaders("auto"), config, { endpoint: "responses" });
    expect(override).toMatchObject({
      excludeAgyTargets: true,
      autoGptFallback: true,
    });
    expect(body.model).toBe(`openai/${NATIVE_GPT6_LUNA_MODEL}`);
    expect(resolveDefaultGptCompactionTarget(config)?.model).toBe(`openai/${NATIVE_GPT6_LUNA_MODEL}`);
    const emptyOpenAi = baseConfig({
      providers: {
        openai: {
          adapter: "openai-responses",
          authMode: "forward",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          models: [],
        },
      },
    });
    expect(resolveDefaultGptCompactionTarget(emptyOpenAi)?.model).toBe(`openai/${NATIVE_GPT6_LUNA_MODEL}`);
  });

  test("locks AGY auto-compaction fallback exclusively to openai/gpt-6-luna", () => {
    const withOtherDefault = baseConfig({
      compactionRouting: {
        model: "openai/gpt-6.1-sol",
        triggers: ["auto"],
      },
      providers: {
        openai: {
          adapter: "openai-responses",
          authMode: "forward",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          defaultModel: "gpt-6.1-sol",
          models: ["gpt-6.1-sol"],
        },
        "antigravity-acp": {
          adapter: "agy-acp",
          baseUrl: "https://antigravity.google/docs/cli/acp",
          models: ["gemini-3.8-flash"],
        },
      },
    });
    expect(resolveDefaultGptCompactionTarget(withOtherDefault)?.model).toBe(AUTO_COMPACTION_GPT6_LUNA_MODEL);

    const body = { model: "antigravity-acp/gemini-3.8-flash", input: [{ type: "compaction_trigger" }] };
    const override = applyCompactionRoutingOverride(body, autoHeaders("auto"), withOtherDefault, { endpoint: "responses" });
    expect(override).toMatchObject({ excludeAgyTargets: true, autoGptFallback: true });
    expect(body.model).toBe(AUTO_COMPACTION_GPT6_LUNA_MODEL);

    const withNoOpenAi = baseConfig({
      providers: {
        "antigravity-acp": {
          adapter: "agy-acp",
          baseUrl: "https://antigravity.google/docs/cli/acp",
          models: ["gemini-3.8-flash"],
        },
        "custom-gpt": {
          adapter: "openai-responses",
          baseUrl: "https://example.invalid/v1",
          defaultModel: "gpt-6.1-sol",
          models: ["gpt-6.1-sol"],
        },
      },
    });
    expect(resolveDefaultGptCompactionTarget(withNoOpenAi)).toBeNull();
    const unconfBody = { model: "antigravity-acp/gemini-3.8-flash", input: [{ type: "compaction_trigger" }] };
    const unconfOverride = applyCompactionRoutingOverride(unconfBody, autoHeaders("auto"), withNoOpenAi, { endpoint: "responses" });
    expect(unconfOverride?.autoCompactionAbort).toMatchObject({
      status: 503,
      code: AUTO_COMPACTION_MANUAL_REQUIRED_CODE,
      reason: "unconfigured",
    });
    expect(unconfOverride?.autoCompactionAbort?.message).toContain("/compact");
    expect(unconfBody.model).toBe("antigravity-acp/gemini-3.8-flash");

  });

  test("rejects the dedicated Luna fallback when its model adapter resolves to AGY", () => {
    const config = baseConfig();
    const openai = config.providers.openai as typeof config.providers.openai & { modelAdapters?: Record<string, string> };
    openai!.modelAdapters = { [NATIVE_GPT6_LUNA_MODEL]: "agy-acp" };
    expect(isAutoCompactionGpt6LunaAvailable(config)).toMatchObject({ ok: false, reason: "unconfigured" });
  });

  test("preserves provider prefix in qualifyProviderModel even for slash-containing model IDs", () => {
    expect(qualifyProviderModel("openai", "gpt-6-luna")).toBe("openai/gpt-6-luna");
    expect(qualifyProviderModel("openrouter", "openai/gpt-6-luna")).toBe("openrouter/openai/gpt-6-luna");
    expect(qualifyProviderModel("acct-a", "gpt-6.1-sol")).toBe("acct-a/gpt-6.1-sol");
  });

  test("matches provider-qualified source selectors with slash-containing model IDs", () => {
    const config = baseConfig({
      compactionRouting: {
        model: "openai/gpt-6.1-sol",
        triggers: ["manual"],
        sourceModels: ["openrouter/openai/gpt-6-luna"],
      },
    });
    const body = { model: "openrouter/openai/gpt-6-luna", input: [{ type: "compaction_trigger" }] };
    expect(applyCompactionRoutingOverride(body, autoHeaders("manual"), config, { endpoint: "responses" })).not.toBeNull();
    expect(body.model).toBe("openai/gpt-6.1-sol");
  });

  test("never reuses compactionRouting when trigger, sourceModels, or reasoningEffort do not match", () => {
    const config = baseConfig({
      compactionRouting: {
        model: "openai/gpt-6.1-sol",
        triggers: ["manual"],
        sourceModels: ["openai/gpt-6-luna"],
        reasoningEffort: "low",
      },
    });

    // Wrong trigger (auto on a manual-only rule) with AGY source must NOT reuse gpt-6.1-sol.
    const autoBody = { model: "antigravity-acp/gemini-3.8-flash", input: [{ type: "compaction_trigger" }] };
    const autoOverride = applyCompactionRoutingOverride(autoBody, autoHeaders("auto"), config, { endpoint: "responses" });
    expect(autoOverride).toMatchObject({ autoGptFallback: true, excludeAgyTargets: true });
    expect(autoBody.model).toBe(AUTO_COMPACTION_GPT6_LUNA_MODEL);

    // Non-matching sourceModels must not rewrite.
    const wrongSource = { model: "openai/gpt-6.1-sol", input: [{ type: "compaction_trigger" }] };
    expect(applyCompactionRoutingOverride(wrongSource, autoHeaders("manual"), config, { endpoint: "responses" })).toBeNull();
    expect(wrongSource.model).toBe("openai/gpt-6.1-sol");

    // Invalid reasoningEffort must not reuse compactionRouting.
    const badEffortConfig = baseConfig({
      compactionRouting: {
        model: "openai/gpt-6.1-sol",
        triggers: ["auto"],
        reasoningEffort: "invalid-effort" as never,
      },
    });
    const nonAgyBody = { model: "openai/gpt-6-luna", input: [{ type: "compaction_trigger" }] };
    expect(applyCompactionRoutingOverride(nonAgyBody, autoHeaders("auto"), badEffortConfig, { endpoint: "responses" })).toBeNull();
    expect(nonAgyBody.model).toBe("openai/gpt-6-luna");
  });

  test("aborts AGY auto-compaction with manual /compact guidance when openai/gpt-6-luna quota is exhausted or errors", async () => {
    const quotaConfig = baseConfig();
    const quotaBody = { model: "antigravity-acp/gemini-3.8-flash", input: [{ type: "compaction_trigger" }] };
    const quotaOverride = applyCompactionRoutingOverride(quotaBody, autoHeaders("auto"), quotaConfig, {
      endpoint: "responses",
      quotaDeps: { isDestinationQuotaExhausted: () => true },
    });
    expect(quotaOverride?.autoCompactionAbort).toMatchObject({
      status: 429,
      code: AUTO_COMPACTION_MANUAL_REQUIRED_CODE,
      reason: "quota_exhausted",
    });
    expect(quotaOverride?.autoCompactionAbort?.message).toContain("/compact");

    // Runtime upstream error on openai/gpt-6-luna wraps into manual /compact guidance without fallback.
    const release = acquireOwnedSpendHome();
    const origFetch = globalThis.fetch;
    try {
      const seenModels: string[] = [];
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body)) as { model?: string };
        if (parsed.model) seenModels.push(parsed.model);
        return Response.json({ error: { message: "boom" } }, { status: 500 });
      }) as typeof fetch;

      const jwt = `Bearer ${fakeChatGptJwt({ chatgpt_account_id: "fixture-account" })}`;
      const req = new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: jwt,
          "chatgpt-account-id": "fixture-account",
          "x-codex-turn-metadata": autoHeaders("auto").get("x-codex-turn-metadata")!,
        },
        body: JSON.stringify({
          model: "antigravity-acp/gemini-3.8-flash",
          input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }, { type: "compaction_trigger" }],
        }),
      });
      const res = await handleResponses(req, quotaConfig, { model: "", provider: "" });
      const errJson = await res.json() as { error: { code: string; message: string } };
      expect(errJson.error.code).toBe(AUTO_COMPACTION_MANUAL_REQUIRED_CODE);
      expect(errJson.error.message).toContain("/compact");
      expect(seenModels.length).toBeGreaterThan(0);
      expect(seenModels.every(m => m === NATIVE_GPT6_LUNA_MODEL)).toBe(true);

      const requestsBeforeCompact = seenModels.length;
      const compactReq = new Request("http://localhost/v1/responses/compact", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: jwt,
          "chatgpt-account-id": "fixture-account",
          "x-codex-turn-metadata": autoHeaders("auto").get("x-codex-turn-metadata")!,
        },
        body: JSON.stringify({
          model: "antigravity-acp/gemini-3.8-flash",
          input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
        }),
      });
      const compactRes = await handleResponsesCompact(compactReq, quotaConfig, { model: "", provider: "" });
      const compactErr = await compactRes.json() as { error: { code: string; message: string } };
      expect(compactErr.error.code).toBe(AUTO_COMPACTION_MANUAL_REQUIRED_CODE);
      expect(compactErr.error.message).toContain("/compact");
      expect(seenModels.length).toBeGreaterThan(requestsBeforeCompact);
      expect(seenModels.slice(requestsBeforeCompact).every(m => m === NATIVE_GPT6_LUNA_MODEL)).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
      release();
    }
  });

  test.each(["missing SSE body", "non-JSON body", "transport failure"])("wraps automatic compact failures with manual guidance for a %s", async failure => {
    const release = acquireOwnedSpendHome();
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () => {
        if (failure === "transport failure") throw new Error("fixture transport rejection");
        return failure === "missing SSE body"
          ? new Response(null, { status: 200, headers: { "content-type": "text/event-stream" } })
          : new Response("not-json fixture", { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch;
      const jwt = `Bearer ${fakeChatGptJwt({ chatgpt_account_id: "fixture-account" })}`;
      const headers = autoHeaders("auto");
      headers.set("content-type", "application/json");
      headers.set("authorization", jwt);
      headers.set("chatgpt-account-id", "fixture-account");
      const req = new Request("http://localhost/v1/responses/compact", {
        method: "POST", headers,
        body: JSON.stringify({
          model: "antigravity-acp/gemini-3.8-flash",
          input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "fixture" }] }],
        }),
      });
      const response = await handleResponsesCompact(req, baseConfig(), { model: "", provider: "" });
      const payload = await response.json() as { error?: { code?: string; message?: string } };
      expect(response.status).toBe(502);
      expect(payload.error?.code).toBe(AUTO_COMPACTION_MANUAL_REQUIRED_CODE);
      expect(payload.error?.message).toContain("/compact");
    } finally {
      globalThis.fetch = originalFetch;
      release();
    }
  });

  test("does not alter manual compaction when compactionRouting is absent", () => {
    const config = baseConfig();
    const body = { model: "antigravity-acp/gemini-3.8-flash", input: [{ type: "compaction_trigger" }] };
    const override = applyCompactionRoutingOverride(body, autoHeaders("manual"), config, { endpoint: "responses" });
    expect(override).toBeNull();
    expect(body.model).toBe("antigravity-acp/gemini-3.8-flash");
  });

  test("preflight unconditionally refuses automatic compaction on agy-acp", async () => {
    const logCtx = {} as RequestLogContext;
    const response = runWithRequestPeer({ local: true }, () =>
      agyAcpPreflightResponse({
        provider: undefined,
        adapterName: "agy-acp",
        requestHeaders: autoHeaders("auto"),
        forwardHeaders: new Headers(),
        body: {},
        comboAttempt: false,
        internalDecisionCall: false,
        subagentFallback: false,
        logCtx,
      }),
    );
    expect(response?.status).toBe(403);
    expect(await response!.json()).toMatchObject({
      error: { type: "permission_error", code: "agy_acp_interactive_only" },
    });
  });

  test("validates bare Combo ID and auto-compaction agy exclusion at config write time", () => {
    const valid = baseConfig({
      compactionRouting: { model: "gpt-compact", triggers: ["auto"] },
      combos: {
        "gpt-compact": {
          targets: [
            { provider: "openai", model: "gpt-6-luna" },
            { provider: "openai", model: "gpt-6.1-sol" },
          ],
        },
      },
    });
    expect(gptCompactionRoutingConfigError(valid)).toBeNull();
    expect(validateConfigCandidate(valid).ok).toBe(true);

    const bareNonGpt = baseConfig({
      compactionRouting: { model: "mixed-combo", triggers: ["manual"] },
      combos: {
        "mixed-combo": {
          targets: [
            { provider: "openai", model: "gpt-6-luna" },
            { provider: "myagy", model: "gemini-3.8-flash" },
          ],
        },
      },
    });
    expect(gptCompactionRoutingConfigError(bareNonGpt)).toContain("bare combo ID");
    expect(validateConfigCandidate(bareNonGpt).ok).toBe(false);

    const autoWithAgy = baseConfig({
      compactionRouting: { model: "combo/mixed-combo", triggers: ["auto"] },
      combos: {
        "mixed-combo": {
          targets: [
            { provider: "openai", model: "gpt-6-luna" },
            { provider: "antigravity-acp", model: "gemini-3.8-flash" },
          ],
        },
      },
    });
    expect(gptCompactionRoutingConfigError(autoWithAgy)).toContain("cannot include Antigravity");
    expect(validateConfigCandidate(autoWithAgy).ok).toBe(false);

    for (const customOwner of [false, true]) {
      const disabledProviderConfig = baseConfig({
        compactionRouting: { model: "compact", triggers: ["manual"] },
        providers: {
          ...baseConfig().providers,
          disabled: {
            adapter: "openai-responses",
            baseUrl: "https://example.invalid/v1",
            disabled: true,
            models: customOwner ? [] : ["compact"],
          },
        },
        ...(customOwner ? { customModels: [{ id: "disabled-compact", provider: "disabled", modelId: "compact" }] } : {}),
        combos: { compact: { targets: [{ provider: "openai", model: "gemini-3.8-flash" }] } },
      });
      expect(gptCompactionRoutingConfigError(disabledProviderConfig)).toContain("bare combo ID");
    }
  });

  test("validates effective model adapters and gives exact custom model selectors precedence", () => {
    const config = baseConfig({
      compactionRouting: { model: "compact-combo", triggers: ["auto"] },
      providers: {
        ...baseConfig().providers,
        gateway: { adapter: "openai-responses", baseUrl: "https://gateway.example/v1", models: ["gpt-6.1-sol"],
          modelAdapters: { "gpt-6.1-sol": "agy-acp" } },
      },
      customModels: [{ id: "compact-custom", provider: "openai", modelId: "compact" }],
      combos: { "compact-combo": { targets: [{ provider: "gateway", model: "gpt-6.1-sol" }] } },
    });
    expect(gptCompactionRoutingConfigError(config)).toContain("cannot include Antigravity");
    expect(resolveCompactionComboId(config, "compact")).toBeNull();

    const bare = { ...config, compactionRouting: { model: "compact-combo", triggers: ["manual"] },
      customModels: [], providers: { ...config.providers, openai: { ...config.providers.openai!, models: [] } } };
    expect(gptCompactionRoutingConfigError(bare)).toContain("bare combo ID");
  });

  test("classifies qualified selectors by blocked cross-provider redirect destination", () => {
    const config = baseConfig({
      blockedModelRedirects: { "gpt-6.1-sol": "antigravity-acp/gemini-3.8-flash" },
      compactionRouting: { model: "openai/gpt-6.1-sol", triggers: ["auto"] },
    });
    const sourcePlan = resolveCompactionRoutingPlan(
      { model: "openai/gpt-6.1-sol", input: [{ type: "compaction_trigger" }] }, autoHeaders(),
      { ...config, compactionRouting: undefined },
    );
    expect(sourcePlan?.autoGptFallback).toBe(true);

    const overridePlan = resolveCompactionRoutingPlan(
      { model: "openai/gpt-6-luna", input: [{ type: "compaction_trigger" }] }, autoHeaders(), config,
    );
    expect(overridePlan?.autoGptFallback).toBe(true);
  });

  test("keeps non-AGY named combo routing intact even when it has non-GPT targets", () => {
    const config = baseConfig({
      compactionRouting: { model: "combo/mixed-provider", triggers: ["auto"] },
      combos: {
        "mixed-provider": {
          alias: "compact-mixed",
          targets: [
            { provider: "openai", model: "gpt-6-luna" },
            { provider: "custom", model: "claude-sonnet" },
          ],
        },
      },
      providers: {
        ...baseConfig().providers,
        custom: { adapter: "anthropic-messages", baseUrl: "https://example.invalid", models: ["claude-sonnet"] },
      },
    });
    const body = { model: "openai/gpt-6.1-sol", input: [{ type: "compaction_trigger" }] };
    const override = applyCompactionRoutingOverride(body, autoHeaders("auto"), config, { endpoint: "responses" });
    expect(override?.targetCombo).toBe("mixed-provider");
    expect(override?.autoGptFallback).toBeUndefined();
    expect(body.model).toBe("combo/mixed-provider");
  });

  test("classifies a combo target by its blocked-model redirect destination", () => {
    const defaults = baseConfig();
    const config = baseConfig({
      providers: {
        ...defaults.providers,
        "antigravity-acp": { adapter: "agy-acp", baseUrl: "https://antigravity.example/acp", models: ["gemini-3.8-flash"] },
      },
      blockedModelRedirects: { "gpt-6-luna": "antigravity-acp/gemini-3.8-flash" },
      combos: { redirected: { targets: [{ provider: "openai", model: "gpt-6-luna" }] } },
    });
    expect(analyzeCompactionCombo(config, "redirected").hasAgy).toBe(true);
  });

  test("leaves non-AGY combo compactionRouting untouched while locking AGY-switched lanes to openai/gpt-6-luna", async () => {
    const previousHome = process.env.OPENCODEX_HOME;
    const tempHome = mkdtempSync(join(tmpdir(), "agy-luna-routing-"));
    process.env.OPENCODEX_HOME = tempHome;
    const { markLaneSwitchedToAgy, resetComboAgySessionRegistryForTests } = await import("../../src/task-delegation-combo/combo-agy-session-registry");
    const { sessionLaneIdFromRequest } = await import("../../src/server/request-log-conversation");
    resetComboAgySessionRegistryForTests();
    try {
      const config = baseConfig({
        compactionRouting: { model: "openai/gpt-6.1-sol", triggers: ["auto"] },
        combos: {
          "gpt-only": { targets: [{ provider: "openai", model: "gpt-6.1-sol" }] },
        },
      });
      const normalHeaders = new Headers({
        "session-id": "non-agy-lane",
        "x-codex-turn-metadata": JSON.stringify({
          request_kind: "compaction",
          compaction: { trigger: "auto", implementation: "responses" },
        }),
      });
      const normalBody = { model: "combo/gpt-only", input: [{ type: "compaction_trigger" }] };
      const normalOverride = applyCompactionRoutingOverride(normalBody, normalHeaders, config, { endpoint: "responses" });
      expect(normalOverride?.autoGptFallback).toBeUndefined();
      expect(normalOverride?.autoCompactionAbort).toBeUndefined();
      expect(normalBody.model).toBe("openai/gpt-6.1-sol");

      const agyHeaders = new Headers({
        "session-id": "switched-agy-lane",
        "x-codex-turn-metadata": JSON.stringify({
          request_kind: "compaction",
          compaction: { trigger: "auto", implementation: "responses" },
        }),
      });
      expect(markLaneSwitchedToAgy(sessionLaneIdFromRequest(agyHeaders), "owner-1")).toBe(true);
      const switchedBody = { model: "combo/gpt-only", input: [{ type: "compaction_trigger" }] };
      const switchedOverride = applyCompactionRoutingOverride(switchedBody, agyHeaders, config, { endpoint: "responses", ownerPrincipal: "owner-1" });
      expect(switchedOverride).toMatchObject({ excludeAgyTargets: true, autoGptFallback: true });
      expect(switchedBody.model).toBe(AUTO_COMPACTION_GPT6_LUNA_MODEL);
      const otherPrincipalBody = { model: "combo/gpt-only", input: [{ type: "compaction_trigger" }] };
      const otherPrincipalOverride = applyCompactionRoutingOverride(otherPrincipalBody, agyHeaders, config, { endpoint: "responses", ownerPrincipal: "owner-2" });
      expect(otherPrincipalOverride?.autoGptFallback).toBeUndefined();
      expect(otherPrincipalBody.model).toBe("openai/gpt-6.1-sol");

      const manualHeaders = new Headers({
        "session-id": "switched-agy-lane",
        "x-codex-turn-metadata": JSON.stringify({
          request_kind: "compaction",
          compaction: { trigger: "manual", implementation: "responses" },
        }),
      });
      const manualBody = { model: "combo/gpt-only", input: [{ type: "compaction_trigger" }] };
      const manualOverride = applyCompactionRoutingOverride(manualBody, manualHeaders, config, { endpoint: "responses", ownerPrincipal: "owner-1" });
      expect(manualOverride?.autoCompactionAbort).toBeUndefined();
      expect(manualOverride?.autoGptFallback).toBeUndefined();
      expect(manualBody.model).toBe("combo/gpt-only");
    } finally {
      resetComboAgySessionRegistryForTests();
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  test("persists AGY-switched lane history across registry resets, expiry, and marker volume", async () => {
    const previousHome = process.env.OPENCODEX_HOME;
    const tempHome = mkdtempSync(join(tmpdir(), "agy-luna-history-"));
    process.env.OPENCODEX_HOME = tempHome;
    try {
      const {
        isLaneSwitchedToAgy,
        markLaneSwitchedToAgy,
        resetComboAgySessionRegistryForTests,
      } = await import("../../src/task-delegation-combo/combo-agy-session-registry");
      expect(isLaneSwitchedToAgy("missing-lane", "owner-1")).toBe(false);
      expect(existsSync(join(tempHome, "agy-switched-lanes"))).toBe(false);

      expect(markLaneSwitchedToAgy("persistent-lane", "owner-1", Date.now() - 60 * 60 * 1_000)).toBe(true);
      for (let index = 0; index < 520; index += 1) {
        expect(markLaneSwitchedToAgy(`other-lane-${index}`, "owner-1")).toBe(true);
      }
      resetComboAgySessionRegistryForTests();

      expect(isLaneSwitchedToAgy("persistent-lane", "owner-1", Date.now() + 24 * 60 * 60 * 1_000)).toBe(true);
      expect(isLaneSwitchedToAgy("persistent-lane", "owner-2")).toBe(false);
      expect(isLaneSwitchedToAgy("ordinary-lane", "owner-1")).toBe(false);
      expect(markLaneSwitchedToAgy(undefined, "owner-1")).toBe(true);
    } finally {
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      rmSync(tempHome, { recursive: true, force: true });
    }
  });
});
