import { wrapAutoCompactionGpt6LunaErrorResponse } from "../../src/server/responses/auto-compaction-error";
import { expect, test } from "bun:test";
import { validateConfigCandidate } from "../../src/config/diagnostics";
import { gptCompactionRoutingConfigError } from "../../src/config/schema/gpt-compaction-config";
import { NATIVE_GPT6_LUNA_MODEL } from "../../src/codex/catalog/native-models";
import { resolveCompactionComboId } from "../../src/server/responses/compaction-selector";
import { AUTO_COMPACTION_GPT6_LUNA_MODEL, AUTO_COMPACTION_MANUAL_REQUIRED_CODE, resolveCompactionRoutingPlan } from "../../src/server/responses/gpt-compaction-routing";
import { applyCompactionRoutingOverride } from "../../src/server/responses/compaction-routing";
import { parseAndRouteCompactRequest } from "../../src/server/responses/compact-ingress";
import { isEagerRelaySseResponse, isNativePassthroughSseResponse, markEagerRelaySseResponse, markNativePassthroughSseResponse } from "../../src/server/relay";
import { prepareResponsesRequest } from "../../src/server/responses/request-prepare";
import { finalizeAccountLease, finalizeOwnedTranslatorBudget } from "../../src/server/responses/core-lifetime";
import { createTranslatorBudget, translatorLiveBudgetCountForTests } from "../../src/lib/translator-budget";
import { wrapSessionInspectorResponse } from "../../src/session-inspector/request-log-hook";
import { isAutomaticReplayBlocked, isNonReplayableResponse, isReplayRefusalResponse, retainReplayRefusal } from "../../src/lib/upstream-retry";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import { baseConfig, autoHeaders } from "./compaction-fixture";

async function assertLateLunaFailuresRemainNonReplayableThroughRetentionAndInspector() {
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
}

async function assertKeepsAReplayRefusalWhenProjectingLunaFailures() {
  const source = retainReplayRefusal(new Response(JSON.stringify({
    error: { code: "previous_response_not_found", message: "resend full history" },
  }), { status: 400, headers: { "content-type": "application/json" } }));
  const wrapped = wrapAutoCompactionGpt6LunaErrorResponse({ autoGptFallback: true }, source);
  expect(wrapped).toBe(source);
  expect(await wrapped.text()).toContain("previous_response_not_found");
  expect(isNonReplayableResponse(wrapped)).toBe(true);
  expect(isReplayRefusalResponse(wrapped)).toBe(true);
}

async function assertRetainsRequestPreparationContinuationRefusalsThroughAutomaticCompactionWrapping() {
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
}

function assertPreservesAnUpstreamNoRetryDirectiveWhenReplacingALuna() {
  const delayed = new Response(null, { status: 503, headers: { "retry-after": "45", "content-length": "0" } });
  const projected = wrapAutoCompactionGpt6LunaErrorResponse({ autoGptFallback: true }, delayed);
  expect(projected.headers.get("retry-after")).toBe("45");
  expect(projected.headers.has("content-length")).toBe(false);
  const source = new Response(null, { status: 503, headers: { "x-should-retry": "false", "retry-after": "45" } });
  const wrapped = wrapAutoCompactionGpt6LunaErrorResponse({ autoGptFallback: true }, source);
  expect(wrapped.headers.has("retry-after")).toBe(false);
  expect(wrapped.headers.get("x-should-retry")).toBe("false");
  expect(isAutomaticReplayBlocked(wrapped)).toBe(true);
}

async function assertReleasesTheLunaSSERewriteBudgetOnEOFCancellationAnd() {
  const broken = new ReadableStream<Uint8Array>({
    pull(controller) { controller.error(new Error("interrupted JSON body")); },
  });
  const failure = wrapAutoCompactionGpt6LunaErrorResponse({ autoGptFallback: true },
    new Response(broken, { headers: { "content-type": "application/json" } }));
  expect(await failure.json()).toMatchObject({ status: "failed", error: { code: AUTO_COMPACTION_MANUAL_REQUIRED_CODE } });
  expect(isNonReplayableResponse(failure)).toBe(true);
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
    else if (end === "error") {
      const body = await wrapped.text();
      expect(body).toContain(AUTO_COMPACTION_MANUAL_REQUIRED_CODE);
      expect(body).toContain("/compact");
      expect(isNonReplayableResponse(wrapped)).toBe(true);
    }
    else await wrapped.text();
    expect(translatorLiveBudgetCountForTests()).toBe(before);
  }
}

async function assertProjectsATopLevelLunaSSEErrorToManualGuidance() {
  const raw = new Response('event: error\ndata: {"type":"error","code":"server_error","message":"failed","error":{"code":"context_length_exceeded","message":"failed"}}\n\n',
    { headers: { "content-type": "text/event-stream" } });
  const wrapped = wrapAutoCompactionGpt6LunaErrorResponse({ autoGptFallback: true }, raw);
  const event = JSON.parse((await wrapped.text()).split("data:")[1]!);
  expect(event.code).toBe(AUTO_COMPACTION_MANUAL_REQUIRED_CODE);
  expect(event.error).toMatchObject({ code: event.code, message: expect.stringContaining("/compact") });
  expect(isNonReplayableResponse(wrapped)).toBe(true);
}

async function assertProjectsAnHTTP200FailedJSONTerminalWhilePreservingSuccessful() {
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
}

async function assertPreservesSuccessfulAutoCompactionSSEAndPropagatesDownstreamCancellation() {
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
}

async function assertPreservesPassthroughAndEagerRelayIdentityThroughLunaSSEWrapping() {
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
}

function assertKeepsAnExactBareProviderModelAheadOfACombo() {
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
}

function assertExactProviderNamePrecedesAgyAlias() {
  const config = baseConfig({
    defaultProvider: "gateway",
    compactionRouting: { model: "compact", triggers: ["auto"] },
    combos: { compact: { targets: [{ provider: "gateway", model: "gpt-6-luna" }] } },
    providers: {
      gateway: { adapter: "openai-responses", baseUrl: "https://example.invalid/v1", models: ["gpt-6-luna"] },
      acp: { adapter: "agy-acp", alias: "gateway", baseUrl: "https://example.invalid", models: ["gemini-3.8-flash"] },
    },
  });
  expect(validateConfigCandidate(config).ok).toBe(true);
  expect(gptCompactionRoutingConfigError(config)).toBeNull();
}

function assertKeepsAnExactCustomModelsSelectorAheadOfAComboWith() {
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
}

function assertIgnoresAnUnroutableCustomOverrideWhenItsTriggerDoesNot() {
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
}

function assertUsesTheCarriedAutomaticCompactionFlagAfterChatTranslationDrops() {
  const config = baseConfig();
  const plan = resolveCompactionRoutingPlan(
    { model: "antigravity-acp/gemini-3.8-flash", input: [{ type: "message", role: "user", content: [] }] },
    new Headers(), config, { endpoint: "responses", autoCompactionHttpTurn: true },
  );
  expect(plan?.autoGptFallback).toBe(true);
  expect(plan?.sourceModel).toBe("antigravity-acp/gemini-3.8-flash");
}

function assertGivesAPublicComboAliasPrecedenceOverAnExactConcrete() {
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
}

async function assertDedicatedLunaFallbackBypassesACollidingComboAlias(inboundWire: "responses" | "chat" | "compact") {
  const config = baseConfig({
    combos: {
      collision: {
        alias: AUTO_COMPACTION_GPT6_LUNA_MODEL,
        targets: [{ provider: "antigravity-acp", model: "gemini-3.8-flash" }],
      },
    },
  });
  if (inboundWire === "compact") {
    const ingress = await parseAndRouteCompactRequest(new Request("http://localhost/v1/responses/compact", {
      method: "POST",
      headers: autoHeaders("auto"),
      body: JSON.stringify({ model: "antigravity-acp/gemini-3.8-flash", input: [] }),
    }), config, { model: "", provider: "" }, undefined, {});
    if (ingress instanceof Response) throw new Error(await ingress.text());
    expect(ingress.route).toMatchObject({ providerName: "openai", modelId: NATIVE_GPT6_LUNA_MODEL });
    return;
  }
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
          ...(inboundWire === "responses" && { "x-codex-turn-metadata": autoHeaders("auto").get("x-codex-turn-metadata")! }),
        },
        body: JSON.stringify({ model: "antigravity-acp/gemini-3.8-flash", input: inboundWire === "chat"
          ? [{ role: "user", content: "Summarize the conversation" }] : [{ type: "compaction_trigger" }] }),
      }),
      config,
      logCtx: { model: "", provider: "" },
      options: { translatorBudget, inboundWire, agyAcpAutoCompactionHttpTurn: inboundWire === "chat",
        callerDirectAuth: { authorization, chatgptAccountId: "fixture-account" } },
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
}

function assertClassifiesASourceThroughItsPublicComboAliasBeforeIts() {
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
}

export async function assertCompactionSelectors() {
  await assertLateLunaFailuresRemainNonReplayableThroughRetentionAndInspector();
  await assertKeepsAReplayRefusalWhenProjectingLunaFailures();
  await assertRetainsRequestPreparationContinuationRefusalsThroughAutomaticCompactionWrapping();
  assertPreservesAnUpstreamNoRetryDirectiveWhenReplacingALuna();
  await assertReleasesTheLunaSSERewriteBudgetOnEOFCancellationAnd();
  await assertProjectsATopLevelLunaSSEErrorToManualGuidance();
  await assertProjectsAnHTTP200FailedJSONTerminalWhilePreservingSuccessful();
  await assertPreservesSuccessfulAutoCompactionSSEAndPropagatesDownstreamCancellation();
  await assertPreservesPassthroughAndEagerRelayIdentityThroughLunaSSEWrapping();
  assertKeepsAnExactBareProviderModelAheadOfACombo();
  assertExactProviderNamePrecedesAgyAlias();
  assertKeepsAnExactCustomModelsSelectorAheadOfAComboWith();
  assertIgnoresAnUnroutableCustomOverrideWhenItsTriggerDoesNot();
  assertUsesTheCarriedAutomaticCompactionFlagAfterChatTranslationDrops();
  assertGivesAPublicComboAliasPrecedenceOverAnExactConcrete();
  await assertDedicatedLunaFallbackBypassesACollidingComboAlias("responses");
  await assertDedicatedLunaFallbackBypassesACollidingComboAlias("chat");
  await assertDedicatedLunaFallbackBypassesACollidingComboAlias("compact");
  assertClassifiesASourceThroughItsPublicComboAliasBeforeIts();
}
