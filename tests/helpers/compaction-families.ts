import { wrapAutoCompactionGpt6LunaErrorResponse } from "../../src/server/responses/auto-compaction-error";
import { expect } from "bun:test";
import { gptCompactionRoutingConfigError } from "../../src/config/schema/gpt-compaction-config";
import { analyzeCompactionCombo, resolveCompactionComboId } from "../../src/server/responses/compaction-selector";
import { selectorTargetsAgy } from "../../src/server/responses/compaction-agy-selector";
import { isGptFamilyModelId } from "../../src/server/responses/gpt-model-family";
import { AUTO_COMPACTION_MANUAL_REQUIRED_CODE, comboAgyCompactionPolicy } from "../../src/server/responses/gpt-compaction-routing";
import { routeComboTargetModel, routeCompactionModel } from "../../src/router";
import { TRANSLATOR_MAX_TURN_BYTES, translatorLiveBudgetCountForTests } from "../../src/lib/translator-budget";
import { isNonReplayableResponse } from "../../src/lib/upstream-retry";
import { baseConfig } from "./compaction-fixture";

function assertClassifiesGPTFamilyModelIdsIncludingPrefixesAndSyntheticSuffixes() {
  expect(isGptFamilyModelId("gpt-6-luna")).toBe(true);
  expect(isGptFamilyModelId("openai/gpt-6.1-sol--fast")).toBe(true);
  expect(isGptFamilyModelId("o3-mini--high")).toBe(true);
  expect(isGptFamilyModelId("chatgpt-4o-latest")).toBe(true);
  expect(isGptFamilyModelId("gemini-3.8-flash")).toBe(false);
  expect(isGptFamilyModelId("antigravity-acp/claude-opus-5-5")).toBe(false);
}

function assertExcludesComboMembersWhoseModelSpecificAdapterResolvesToAGY() {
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
}

function assertDetectsADirectModelLevelAGYAdapterWhenIdentifyingAutomatic() {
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
}

function assertResolvesBareComboIDsComboIdAndAliasesForCompactionRouting() {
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
}

function assertValidatesBareComboTargetsByTheNativeModelResolvedFrom() {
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

  const accountTarget = { provider: "myagy", model: "gpt-6-luna" };
  const accountConfig = baseConfig({
    codexAccountNamespaces: { myagy: "@main" },
    compactionRouting: { model: "account-compact", triggers: ["auto"] },
    combos: { "account-compact": { targets: [accountTarget] } },
  });
  expect(routeComboTargetModel(accountConfig, accountTarget)).toMatchObject({
    providerName: "openai", modelId: "gpt-6-luna", codexAccountNamespace: "myagy",
  });
  expect(gptCompactionRoutingConfigError(accountConfig)).toBeNull();
  expect(gptCompactionRoutingConfigError({ ...accountConfig, codexAccountNamespaces: {} })).toContain("cannot include Antigravity");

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
}

async function assertCancelsOversizedLunaJSONAndRequiresManualCompaction() {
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
}

async function assertCancelsAPendingLunaJSONReadAndReleasesItsUpstream() {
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
}

async function assertProjectsAnHTTP200FailedCompactionSSETerminalToManual() {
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
}

async function assertProjectsIncompleteLunaJSONAndSSETerminalsWhilePreservingCompleted() {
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
    const body = await preserved.text();
    expect(body).toContain(sse ? "event: response.completed" : "completed-json");
    expect(body).not.toContain(AUTO_COMPACTION_MANUAL_REQUIRED_CODE);
    expect(isNonReplayableResponse(preserved)).toBe(false);
  }
}

export async function assertCompactionFamilies() {
  assertClassifiesGPTFamilyModelIdsIncludingPrefixesAndSyntheticSuffixes();
  assertExcludesComboMembersWhoseModelSpecificAdapterResolvesToAGY();
  assertDetectsADirectModelLevelAGYAdapterWhenIdentifyingAutomatic();
  assertResolvesBareComboIDsComboIdAndAliasesForCompactionRouting();
  assertValidatesBareComboTargetsByTheNativeModelResolvedFrom();
  await assertCancelsOversizedLunaJSONAndRequiresManualCompaction();
  await assertCancelsAPendingLunaJSONReadAndReleasesItsUpstream();
  await assertProjectsAnHTTP200FailedCompactionSSETerminalToManual();
  await assertProjectsIncompleteLunaJSONAndSSETerminalsWhilePreservingCompleted();
}
