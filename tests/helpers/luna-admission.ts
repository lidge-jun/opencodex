import { expect } from "bun:test";
import { NATIVE_GPT6_LUNA_MODEL } from "../../src/codex/catalog/native-models";
import { analyzeCompactionCombo } from "../../src/server/responses/compaction-selector";
import { isAutoCompactionGpt6LunaAvailable, resolveDefaultGptCompactionTarget } from "../../src/server/responses/auto-compaction-luna";
import { AUTO_COMPACTION_GPT6_LUNA_MODEL, AUTO_COMPACTION_MANUAL_REQUIRED_CODE, qualifyProviderModel } from "../../src/server/responses/gpt-compaction-routing";
import { applyCompactionRoutingOverride, compactionRerouteOverride } from "../../src/server/responses/compaction-routing";
import { handleResponses, handleResponsesCompact } from "../../src/server/responses";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import { baseConfig, autoHeaders } from "./compaction-fixture";

function assertDoesNotClassifyABareGoogleModelAsAGYWith() {
  for (const withDefault of [false, true] as const) {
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
  }
}

function assertRejectsLunaFallbackWhenRoutingChangesItsResolvedDestination() {
  const config = baseConfig({
    blockedModelRedirects: { "gpt-6-luna": "gpt-6.1-sol" },
  });
  expect(resolveDefaultGptCompactionTarget(config)).toBeNull();
}

function assertRoutesAutoCompactionThroughABareGPTOnlyComboID() {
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
}

function assertLocksMixedComboAutoCompactionToOpenaiGpt6Luna() {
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
}

function assertFallsBackToDefaultGPTTargetWhenAutoCompactionTargets() {
  const config = baseConfig();
  const body = { model: "antigravity-acp/gemini-3.8-flash", input: [{ type: "compaction_trigger" }] };
  const override = applyCompactionRoutingOverride(body, autoHeaders("auto"), config, { endpoint: "responses" });
  expect(override).toMatchObject({
    sourceModel: "antigravity-acp/gemini-3.8-flash",
    excludeAgyTargets: true,
    autoGptFallback: true,
  });
  expect(body.model).toBe(`openai/${NATIVE_GPT6_LUNA_MODEL}`);
}

function assertPreservesTheAutomaticAGYExclusionAcrossAHardLockSide() {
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
}

function assertFallsBackToDefaultGPTTargetWhenCompactionRoutingModelItself() {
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
}

function assertLocksAGYAutoCompactionFallbackExclusivelyToOpenaiGpt6() {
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
}

function assertRejectsTheDedicatedLunaFallbackWhenItsModelAdapterResolves() {
  const config = baseConfig();
  const openai = config.providers.openai as typeof config.providers.openai & { modelAdapters?: Record<string, string> };
  openai!.modelAdapters = { [NATIVE_GPT6_LUNA_MODEL]: "agy-acp" };
  expect(isAutoCompactionGpt6LunaAvailable(config)).toMatchObject({ ok: false, reason: "unconfigured" });
}

function assertPreservesProviderPrefixInQualifyProviderModelEvenForSlashContainingModel() {
  expect(qualifyProviderModel("openai", "gpt-6-luna")).toBe("openai/gpt-6-luna");
  expect(qualifyProviderModel("openrouter", "openai/gpt-6-luna")).toBe("openrouter/openai/gpt-6-luna");
  expect(qualifyProviderModel("acct-a", "gpt-6.1-sol")).toBe("acct-a/gpt-6.1-sol");
}

function assertMatchesProviderQualifiedSourceSelectorsWithSlashContainingModelIDs() {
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
}

function assertNeverReusesCompactionRoutingWhenTriggerSourceModelsOrReasoningEffortDoNot() {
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
}

async function assertAbortsAGYAutoCompactionWithManualCompactGuidanceWhenOpenai() {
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
}

export async function assertLunaAdmission() {
  assertDoesNotClassifyABareGoogleModelAsAGYWith();
  assertRejectsLunaFallbackWhenRoutingChangesItsResolvedDestination();
  assertRoutesAutoCompactionThroughABareGPTOnlyComboID();
  assertLocksMixedComboAutoCompactionToOpenaiGpt6Luna();
  assertFallsBackToDefaultGPTTargetWhenAutoCompactionTargets();
  assertPreservesTheAutomaticAGYExclusionAcrossAHardLockSide();
  assertFallsBackToDefaultGPTTargetWhenCompactionRoutingModelItself();
  assertLocksAGYAutoCompactionFallbackExclusivelyToOpenaiGpt6();
  assertRejectsTheDedicatedLunaFallbackWhenItsModelAdapterResolves();
  assertPreservesProviderPrefixInQualifyProviderModelEvenForSlashContainingModel();
  assertMatchesProviderQualifiedSourceSelectorsWithSlashContainingModelIDs();
  assertNeverReusesCompactionRoutingWhenTriggerSourceModelsOrReasoningEffortDoNot();
  await assertAbortsAGYAutoCompactionWithManualCompactGuidanceWhenOpenai();
}
