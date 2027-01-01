import { expect } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateConfigCandidate } from "../../src/config/diagnostics";
import { gptCompactionRoutingConfigError } from "../../src/config/schema/gpt-compaction-config";
import { analyzeCompactionCombo, resolveCompactionComboId } from "../../src/server/responses/compaction-selector";
import { AUTO_COMPACTION_GPT6_LUNA_MODEL, AUTO_COMPACTION_MANUAL_REQUIRED_CODE, resolveCompactionRoutingPlan } from "../../src/server/responses/gpt-compaction-routing";
import { applyCompactionRoutingOverride } from "../../src/server/responses/compaction-routing";
import { handleResponsesCompact } from "../../src/server/responses";
import { agyAcpPreflightResponse } from "../../src/server/responses/agy-acp-preflight";
import { runWithRequestPeer } from "../../src/lib/request-peer-scope";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import type { RequestLogContext } from "../../src/server/request-log";
import { baseConfig, autoHeaders } from "./compaction-fixture";

async function assertWrapsAutomaticCompactFailuresWithManualGuidanceForA() {
  for (const failure of ["missing SSE body", "non-JSON body", "transport failure"] as const) {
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
  }
}

function assertDoesNotAlterManualCompactionWhenCompactionRoutingIsAbsent() {
  const config = baseConfig();
  const body = { model: "antigravity-acp/gemini-3.8-flash", input: [{ type: "compaction_trigger" }] };
  const override = applyCompactionRoutingOverride(body, autoHeaders("manual"), config, { endpoint: "responses" });
  expect(override).toBeNull();
  expect(body.model).toBe("antigravity-acp/gemini-3.8-flash");
}

async function assertPreflightUnconditionallyRefusesAutomaticCompactionOnAgyAcp() {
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
}

function assertValidatesBareComboIDAndAutoCompactionAgyExclusionAt() {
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
}

function assertValidatesEffectiveModelAdaptersAndGivesExactCustomModelSelectors() {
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
}

function assertClassifiesQualifiedSelectorsByBlockedCrossProviderRedirectDestination() {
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
}

function assertKeepsNonAGYNamedComboRoutingIntactEvenWhenIt() {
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
}

function assertClassifiesAComboTargetByItsBlockedModelRedirectDestination() {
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
}

async function assertLeavesNonAGYComboCompactionRoutingUntouchedWhileLockingAGYSwitched() {
  const previousHome = process.env.OPENCODEX_HOME;
  const tempHome = mkdtempSync(join(tmpdir(), "agy-luna-routing-"));
  process.env.OPENCODEX_HOME = tempHome;
  const { markLaneSwitchedToAgy, resetComboAgySessionRegistryForTests } = await import("./combo-agy-registry-fixture");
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
}

async function assertPersistsAGYSwitchedLaneHistoryAcrossRegistryResetsExpiryAnd() {
  const { markLaneSwitchedToAgy, resetComboAgySessionRegistryForTests } = await import("./combo-agy-registry-fixture");
  const previousHome = process.env.OPENCODEX_HOME;
  const tempHome = mkdtempSync(join(tmpdir(), "agy-luna-history-"));
  process.env.OPENCODEX_HOME = tempHome;
  try {
    const {
      isLaneSwitchedToAgy,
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
    resetComboAgySessionRegistryForTests();
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    rmSync(tempHome, { recursive: true, force: true });
  }
}

export async function assertCompactionFailures() {
  await assertWrapsAutomaticCompactFailuresWithManualGuidanceForA();
  assertDoesNotAlterManualCompactionWhenCompactionRoutingIsAbsent();
  await assertPreflightUnconditionallyRefusesAutomaticCompactionOnAgyAcp();
  assertValidatesBareComboIDAndAutoCompactionAgyExclusionAt();
  assertValidatesEffectiveModelAdaptersAndGivesExactCustomModelSelectors();
  assertClassifiesQualifiedSelectorsByBlockedCrossProviderRedirectDestination();
  assertKeepsNonAGYNamedComboRoutingIntactEvenWhenIt();
  assertClassifiesAComboTargetByItsBlockedModelRedirectDestination();
  await assertLeavesNonAGYComboCompactionRoutingUntouchedWhileLockingAGYSwitched();
  await assertPersistsAGYSwitchedLaneHistoryAcrossRegistryResetsExpiryAnd();
}
