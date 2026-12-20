import { afterEach, describe, expect, test } from "bun:test";
import { clearComboSelectionState, clearComboTargetCooldowns, isComboTargetInCooldown, pickComboTarget } from "../../src/combos";
import {
  comboFailureCooldownScope,
  comboFailureDecision,
  isConfirmedComboExhaustion,
  isOpenRouterWeightExceedsBudget,
} from "../../src/combos/failover";
import {
  comboAccountExhaustionCanAdvance, confirmedComboExhaustion, consumeComboFailure, readQuotaRefusal, rememberPinnedComboExhaustion,
} from "../../src/server/responses/core-combo-failure";
import { routeConcreteModel } from "../../src/router";
import { normalizeUpstreamErrorText } from "../../src/server/responses/core-errors";
import type { OcxConfig } from "../../src/types";

/**
 * OpenRouter's request-local 402 weight_exceeds_budget refusal (#9915): a quota-only combo may
 * advance past it without cooling the target, while billing and account exhaustion identities
 * keep their spent verdict and root hard stops stay terminal. Split from
 * router-combo-failover-classification.test.ts to keep that file under the size ratchet.
 */

function comboConfig(): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "a",
    providers: {
      a: { adapter: "openai-chat", baseUrl: "https://a.example/v1", apiKey: "ka", models: ["m1"] },
      b: { adapter: "openai-chat", baseUrl: "https://b.example/v1", apiKey: "kb", models: ["m2"] },
    },
    combos: {
      free: {
        strategy: "failover",
        targets: [
          { provider: "a", model: "m1" },
          { provider: "b", model: "m2" },
        ],
      },
    },
  };
}

const first = { provider: "a", model: "m1" };

afterEach(() => {
  clearComboSelectionState();
  clearComboTargetCooldowns();
});

describe("OpenRouter budget refusal in combo failover", () => {
  test("OpenRouter weight_exceeds_budget 402 is confirmed exhaustion that hops without cooling", () => {
    // OpenRouter prices the request up front: a prompt plus output budget whose maximum cost
    // exceeds the remaining credits is refused with 402 and metadata.reason
    // "weight_exceeds_budget" while its numeric code carries no classification. A quota-only
    // combo must still advance, but the refusal describes this request's size, so no target
    // or provider cooldown may be recorded for it.
    const message = "This request's maximum cost exceeds your available credits. Add credits, or lower max_tokens or prompt size.";
    expect(isConfirmedComboExhaustion(402, message)).toBe(true);
    expect(isConfirmedComboExhaustion(402, message, "weight_exceeds_budget")).toBe(true);
    expect(isConfirmedComboExhaustion(402, "payment required")).toBe(false);
    expect(comboFailureDecision(402, message)).toBe("hop");
    expect(comboFailureCooldownScope(402, message)).toBe("none");
    expect(comboFailureCooldownScope(402, message, { code: "weight_exceeds_budget" })).toBe("none");
  });

  test("normalizeUpstreamErrorText surfaces OpenRouter metadata.reason when the code is numeric", () => {
    const body = JSON.stringify({ error: {
      message: "This request's maximum cost exceeds your available credits.",
      code: 402,
      metadata: { reason: "weight_exceeds_budget", limit_source: "openrouter_credits" },
    } });
    const normalized = normalizeUpstreamErrorText(body, "Provider error 402");
    expect(normalized.code).toBe("weight_exceeds_budget");
    expect(normalized.message).toContain("maximum cost exceeds");
  });

  test("a padded OpenRouter 402 body carries the budget verdict past the classification cut", async () => {
    // The classification text is cut at 500 chars for display. A long leading field must not
    // hide the vendor wording from the cooldown scope: without the whole-body verdict the
    // scope falls through to "provider" and cools every same-provider target.
    const body = JSON.stringify({
      request_id: "r".repeat(600),
      error: {
        message: "This request's maximum cost exceeds your available credits. Add credits, or lower max_tokens or prompt size.",
        type: "billing_error",
      },
    });
    const failure = await consumeComboFailure(new Response(body, { status: 402 }));
    expect(failure.openRouterWeightExceedsBudget).toBe(true);
    expect(failure.classificationText).not.toContain("maximum cost exceeds");
    expect(comboFailureCooldownScope(402, failure.classificationText, { code: failure.upstreamCode })).toBe("provider");
    expect(comboFailureCooldownScope(402, failure.classificationText, {
      code: failure.upstreamCode, openRouterWeightExceedsBudget: failure.openRouterWeightExceedsBudget,
    })).toBe("none");
  });

  test("a plain-text OpenRouter 402 carries the budget verdict for the multi-key gate", async () => {
    // A non-JSON body has no structured message field, so the truncated message stays
    // undefined. The whole plain-text body is the canonical message and must still verdict.
    const failure = await consumeComboFailure(new Response(
      "This request's maximum cost exceeds your available credits. Add credits, or lower max_tokens or prompt size.",
      { status: 402 },
    ));
    expect(failure.openRouterWeightExceedsBudget).toBe(true);
    expect(confirmedComboExhaustion(failure)).toBe(true);
  });

  test("a long error.message carries the budget verdict past every truncation", async () => {
    // Both the normalized message and the classification text cut at 500 chars, so a refusal
    // stated after 600 chars of message text would stop a quota-only combo outright.
    const failure = await consumeComboFailure(new Response(JSON.stringify({ error: {
      message: `${"x".repeat(600)} This request's maximum cost exceeds your available credits.`,
      type: "billing_error",
    } }), { status: 402 }));
    expect(failure.openRouterWeightExceedsBudget).toBe(true);
    expect(confirmedComboExhaustion(failure)).toBe(true);
    expect(comboFailureCooldownScope(402, failure.classificationText, {
      openRouterWeightExceedsBudget: failure.openRouterWeightExceedsBudget,
    })).toBe("none");
  });

  test("a request-local budget refusal lets a multi-key pool advance the quota-only combo", () => {
    // No key is marked spent by this refusal, so the spent-key rule alone would park the
    // combo on this target. The request-local verdict must advance it instead.
    const config = comboConfig();
    config.providers.a = { ...config.providers.a!, apiKeyPool: [{ id: "k1", key: "k1" }, { id: "k2", key: "k2" }] };
    const route = routeConcreteModel(config, "a/m1");
    const response = new Response(null, { status: 402 });
    expect(comboAccountExhaustionCanAdvance(config, route, response, undefined, Date.now(), undefined)).toBe(false);
    expect(comboAccountExhaustionCanAdvance(config, route, response, undefined, Date.now(), undefined, true)).toBe(true);
  });

  test("a pinned tool continuation does not cool the target for a budget refusal", async () => {
    // The pinned path never consults comboFailureCooldownScope. A budget refusal recorded
    // there would cool the target for later smaller requests this provider could serve.
    const config = comboConfig();
    config.combos.free = { strategy: "failover", quotaOnlyFallback: true, allowMeteredTargets: true, targets: config.combos.free!.targets };
    const now = 20_000;
    config.providers.a = { ...config.providers.a!, baseUrl: "https://openrouter.ai/api/v1" };
    const pick = pickComboTarget(config, "free", { now })!;
    const route = routeConcreteModel(config, "a/m1");
    const budgetFailure = await consumeComboFailure(new Response(JSON.stringify({ error: {
      message: "This request's maximum cost exceeds your available credits.",
      code: 402, metadata: { reason: "weight_exceeds_budget" },
    } }), { status: 402 }));
    expect(budgetFailure.openRouterWeightExceedsBudget).toBe(true);
    rememberPinnedComboExhaustion(pick, route, budgetFailure);
    expect(isComboTargetInCooldown("free", first, now)).toBe(false);
    // Genuine account exhaustion still records the pinned cooldown.
    const spentFailure = await consumeComboFailure(new Response(JSON.stringify({ error: {
      message: "Account quota exhausted", code: "insufficient_quota",
    } }), { status: 402 }));
    rememberPinnedComboExhaustion(pick, route, spentFailure);
    expect(isComboTargetInCooldown("free", first, now)).toBe(true);
  });

  test("a root hard stop keeps a nested budget refusal terminal", async () => {
    const failure = await consumeComboFailure(new Response(JSON.stringify({
      code: "context_length_exceeded",
      error: {
        message: "This request's maximum cost exceeds your available credits.",
        code: 402, metadata: { reason: "weight_exceeds_budget" },
      },
    }), { status: 402 }));
    expect(failure.upstreamRootCode).toBe("context_length_exceeded");
    expect(failure.openRouterWeightExceedsBudget).toBeUndefined();
    expect(confirmedComboExhaustion(failure)).toBe(false);
    expect(comboFailureDecision(402, failure.classificationText, {
      code: failure.upstreamCode, rootCode: failure.upstreamRootCode,
      confirmedQuotaExhaustion: confirmedComboExhaustion(failure),
    })).toBe("stop");
  });

  test("normalizeUpstreamErrorText does not promote a descriptive metadata reason to code", () => {
    const body = JSON.stringify({ error: {
      message: "upstream trouble", code: 502,
      metadata: { reason: "upstream_reset_replay_refused" },
    } });
    expect(normalizeUpstreamErrorText(body, "Provider error 502").code).toBeUndefined();
  });

  test("unrelated JSON fields are not budget evidence through the combo fallbacks", async () => {
    const failure = await consumeComboFailure(new Response(JSON.stringify({
      error: { type: "upstream_error", code: 402 },
      request: { prompt: "exceeds your available credits" },
    }), { status: 402 }));
    expect(failure.upstreamCompleteMessage).toBeNull();
    expect(failure.openRouterWeightExceedsBudget).toBeUndefined();
    expect(confirmedComboExhaustion(failure)).toBe(false);
    expect(comboFailureCooldownScope(402, failure.classificationText, {
      code: failure.upstreamCode,
      openRouterWeightExceedsBudget: failure.openRouterWeightExceedsBudget,
      budgetVerdictAuthoritative: failure.upstreamCompleteMessage !== undefined,
    })).toBe("provider");
    const peeked = await readQuotaRefusal(new Response(JSON.stringify({
      error: { type: "upstream_error", code: 402 },
      request: { prompt: "exceeds your available credits" },
    }), { status: 402 }));
    expect(peeked.quotaExhausted).toBe(false);
  });

  test("a root hard stop keeps its veto on a body past the smaller envelope limit", async () => {
    const failure = await consumeComboFailure(new Response(JSON.stringify({
      request_id: "r".repeat(17_000),
      code: "context_length_exceeded",
      error: {
        message: "refused",
        code: 402, metadata: { reason: "weight_exceeds_budget" },
      },
    }), { status: 402 }));
    expect(failure.upstreamRootCode).toBe("context_length_exceeded");
    expect(failure.openRouterWeightExceedsBudget).toBeUndefined();
    expect(confirmedComboExhaustion(failure)).toBe(false);
  });

  test("a type-only budget identity uses one verdict for the pinned cooldown", async () => {
    const config = comboConfig();
    config.combos.free = { strategy: "failover", quotaOnlyFallback: true, allowMeteredTargets: true, targets: config.combos.free!.targets };
    const now = 20_000;
    config.providers.a = { ...config.providers.a!, baseUrl: "https://openrouter.ai/api/v1" };
    const pick = pickComboTarget(config, "free", { now })!;
    const route = routeConcreteModel(config, "a/m1");
    const failure = await consumeComboFailure(new Response(JSON.stringify({ error: {
      message: "refused", type: "weight_exceeds_budget",
    } }), { status: 402 }));
    expect(failure.openRouterWeightExceedsBudget).toBe(true);
    expect(confirmedComboExhaustion(failure)).toBe(true);
    rememberPinnedComboExhaustion(pick, route, { ...failure, openRouterWeightExceedsBudget: undefined });
    expect(isComboTargetInCooldown("free", first, now)).toBe(false);
  });

  test("a metadata-only OpenRouter 402 envelope carries the budget verdict", async () => {
    const failure = await consumeComboFailure(new Response(JSON.stringify({
      error: { code: 402, metadata: { reason: "weight_exceeds_budget" } },
    }), { status: 402 }));
    expect(failure.openRouterWeightExceedsBudget).toBe(true);
    expect(confirmedComboExhaustion(failure)).toBe(true);
    expect(comboFailureCooldownScope(402, failure.classificationText, {
      code: failure.upstreamCode, openRouterWeightExceedsBudget: failure.openRouterWeightExceedsBudget,
      budgetVerdictAuthoritative: true,
    })).toBe("none");
  });

  test("the budget identity on a 429 proves no spent quota", async () => {
    expect(isConfirmedComboExhaustion(429, "refused", "weight_exceeds_budget")).toBe(false);
    const peeked = await readQuotaRefusal(new Response(JSON.stringify({ error: {
      message: "refused", code: "weight_exceeds_budget",
    } }), { status: 429 }));
    expect(peeked.quotaExhausted).toBe(false);
    const spent = await readQuotaRefusal(new Response(JSON.stringify({ error: {
      message: "refused", type: "insufficient_balance", metadata: { reason: "weight_exceeds_budget" },
    } }), { status: 429 }));
    expect(spent.quotaExhausted).toBe(true);
  });

  test("a long 429 exhaustion wording past the cut confirms nothing through the combo path", async () => {
    const failure = await consumeComboFailure(new Response(JSON.stringify({ error: {
      message: "x".repeat(600) + " Your usage limit has been reached.", type: "rate_limit_error",
    } }), { status: 429 }));
    expect(confirmedComboExhaustion(failure)).toBe(false);
  });

  test("budget prose does not override a conflicting structured billing identity", () => {
    const prose = "maximum cost exceeds your available credits";
    expect(isOpenRouterWeightExceedsBudget(402, prose, "insufficient_balance")).toBe(false);
    expect(isOpenRouterWeightExceedsBudget(402, prose, "weight_exceeds_budget")).toBe(true);
    expect(isConfirmedComboExhaustion(402, prose, "insufficient_balance")).toBe(true);
  });

  test("a non-OpenRouter destination earns no budget exception in the combo path", async () => {
    const failure = await consumeComboFailure(new Response(JSON.stringify({ error: {
      message: "maximum cost exceeds your available credits",
      code: 402, metadata: { reason: "weight_exceeds_budget" },
    } }), { status: 402 }));
    expect(failure.openRouterWeightExceedsBudget).toBe(true);
    expect(confirmedComboExhaustion(failure, { openRouterBudgetAllowed: false })).toBe(false);
    expect(confirmedComboExhaustion(failure)).toBe(true);
  });

  test("a root billing code keeps the spent verdict over nested budget prose", async () => {
    const failure = await consumeComboFailure(new Response(JSON.stringify({
      code: "insufficient_balance",
      error: { code: 402, message: "maximum cost exceeds your available credits" },
    }), { status: 402 }));
    expect(failure.openRouterWeightExceedsBudget).toBeUndefined();
    expect(comboFailureCooldownScope(402, failure.classificationText, {
      code: failure.upstreamCode, openRouterWeightExceedsBudget: failure.openRouterWeightExceedsBudget,
      budgetVerdictAuthoritative: true,
    })).not.toBe("none");
    expect(confirmedComboExhaustion(failure)).toBe(false);
  });

  test("a nested billing type keeps the spent verdict over promoted budget metadata", async () => {
    const body = JSON.stringify({ error: {
      code: 402, type: "insufficient_balance", message: "refused",
      metadata: { reason: "weight_exceeds_budget" },
    } });
    const failure = await consumeComboFailure(new Response(body, { status: 402 }));
    expect(failure.openRouterWeightExceedsBudget).toBeUndefined();
    expect(confirmedComboExhaustion(failure)).toBe(true);
    const config = comboConfig();
    config.combos.free = { strategy: "failover", quotaOnlyFallback: true, allowMeteredTargets: true, targets: config.combos.free!.targets };
    config.providers.a = { ...config.providers.a!, baseUrl: "https://openrouter.ai/api/v1" };
    const now = 20_000;
    const pick = pickComboTarget(config, "free", { now })!;
    rememberPinnedComboExhaustion(pick, routeConcreteModel(config, "a/m1"), failure);
    expect(isComboTargetInCooldown("free", first, now)).toBe(true);
    const peeked = await readQuotaRefusal(new Response(body, { status: 402 }));
    expect(peeked.quotaExhausted).toBe(true);
  });

  test("a root billing type keeps the spent verdict over a metadata-only budget record", async () => {
    const failure = await consumeComboFailure(new Response(JSON.stringify({
      type: "insufficient_balance",
      error: { code: 402, metadata: { reason: "weight_exceeds_budget" } },
    }), { status: 402 }));
    expect(failure.openRouterWeightExceedsBudget).toBeUndefined();
    expect(confirmedComboExhaustion(failure)).toBe(true);
  });

  test("a root billing code keeps the spent verdict over a metadata-only budget record", async () => {
    const body = JSON.stringify({
      code: "insufficient_balance",
      error: { code: 402, metadata: { reason: "weight_exceeds_budget" } },
    });
    expect(normalizeUpstreamErrorText(body, "x").code).toBe("insufficient_balance");
    const failure = await consumeComboFailure(new Response(body, { status: 402 }));
    expect(failure.openRouterWeightExceedsBudget).toBeUndefined();
    expect(confirmedComboExhaustion(failure)).toBe(true);
  });

  test("a metadata-only budget record keeps the root message as exhaustion evidence", async () => {
    const root = { code: "upstream_error", message: "Your usage limit has been reached" };
    const bare = await consumeComboFailure(new Response(JSON.stringify(root), { status: 429 }));
    const nested = await consumeComboFailure(new Response(JSON.stringify({
      ...root, error: { code: 402, metadata: { reason: "weight_exceeds_budget" } },
    }), { status: 429 }));
    expect(confirmedComboExhaustion(bare)).toBe(true);
    expect(confirmedComboExhaustion(nested)).toBe(true);
    const peeked = await readQuotaRefusal(new Response(JSON.stringify({
      ...root, error: { code: 402, metadata: { reason: "weight_exceeds_budget" } },
    }), { status: 429 }));
    expect((await readQuotaRefusal(new Response(JSON.stringify(root), { status: 429 }))).quotaExhausted).toBe(true);
    expect(peeked.quotaExhausted).toBe(true);
  });

  test("a status-like root code does not hide a nested budget reason", async () => {
    const body = JSON.stringify({ code: "402", error: { code: 402, metadata: { reason: "weight_exceeds_budget" } } });
    expect(normalizeUpstreamErrorText(body, "x").code).toBe("weight_exceeds_budget");
    const failure = await consumeComboFailure(new Response(body, { status: 402 }));
    expect(failure.openRouterWeightExceedsBudget).toBe(true);
    expect(confirmedComboExhaustion(failure)).toBe(true);
  });

  test("readQuotaRefusal keeps the former bounded spent evidence for a long 429", async () => {
    const body = JSON.stringify({ error: {
      message: "x".repeat(600) + " Your usage limit has been reached.",
    } });
    const peeked = await readQuotaRefusal(new Response(body, { status: 429 }));
    expect(peeked.quotaExhausted).toBe(false);
    const budget = await readQuotaRefusal(new Response(JSON.stringify({ error: {
      message: "This request's maximum cost exceeds your available credits.",
      code: 402, metadata: { reason: "weight_exceeds_budget" },
    } }), { status: 402 }));
    expect(budget.quotaExhausted).toBe(true);
  });
});
