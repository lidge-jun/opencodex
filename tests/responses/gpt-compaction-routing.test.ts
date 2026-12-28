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
  isGptFamilyModelId,
  qualifyProviderModel,
  resolveCompactionComboId,
  resolveDefaultGptCompactionTarget,
} from "../../src/server/responses/gpt-compaction-routing";
import { applyCompactionRoutingOverride } from "../../src/server/responses/compaction-routing";
import { handleResponses, handleResponsesCompact } from "../../src/server/responses";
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
    const body = { model: "openai/gpt-6.1-sol", input: [{ type: "compaction_trigger" }] };
    const override = applyCompactionRoutingOverride(body, autoHeaders("manual"), config, { endpoint: "responses" });
    expect(override?.targetCombo).toBeUndefined();
    expect(body.model).toBe("custom/compact-model-fixture");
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
      const manualOverride = applyCompactionRoutingOverride(manualBody, manualHeaders, config, { endpoint: "responses" });
      expect(manualOverride?.autoCompactionAbort).toBeUndefined();
      expect(manualOverride?.autoGptFallback).toBeUndefined();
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
