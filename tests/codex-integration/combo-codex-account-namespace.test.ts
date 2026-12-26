import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { parseComboTargets } from "../../src/cli/combo-input";
import {
  advanceComboAfterFailure,
  clearComboSelectionState,
  clearComboTargetCooldowns,
  comboConfigIssues,
  comboExclusion,
  comboExclusionReasons,
  getCombo,
  normalizeComboConfig,
  pickComboTarget,
  pickComboTargetWithWait,
  quotaInactiveReason,
  targetKey,
} from "../../src/combos";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import { clearAccountQuota } from "../../src/codex/quota";
import { clearCodexUpstreamHealth, recordCodexUpstreamOutcome } from "../../src/codex/routing";
import { noteSubagentModelFailure, resetSubagentModelFallbackStateForTests } from "../../src/codex/subagent-model-fallback";
import { configSchema } from "../../src/config/schema/config-schema";
import { comboPickQuotaBinding } from "../../src/combos/resolve";
import type { ComboPick } from "../../src/combos";
import * as requestCapability from "../../src/combos/request-capability";
import { captureConfigGeneration } from "../../src/lib/state-store-sweeper";
import { clearResponseStateForTests, flushResponseState } from "../../src/responses/state";
import { ComboCodexAccountBindingUnavailableError, routeComboTargetModel, routeModel } from "../../src/router";
import { handleResponses } from "../../src/server/responses";
import * as coreAuth from "../../src/server/responses/core-auth";
import { clearRequestLogsForTests, getRequestLogEntries, type RequestLogContext } from "../../src/server/request-log";
import { responseWithDeferredRequestLog } from "../../src/server/relay";
import { admittedBindingSelectionConfig, captureComboTargetBindings, withComboTargetBinding } from "../../src/server/responses/combo-target-binding";
import { dispatchedComboQuotaBinding } from "../../src/server/responses/core-combo-failure";
import * as comboModelDenial from "../../src/server/responses/combo-model-denial";
import { clearComboRecallForTests, rememberComboForLane } from "../../src/server/responses/combo-session-recall";
import { comboToolLoopRouteIdentity, toolLoopPinnedPick } from "../../src/server/responses/combo-tool-loop-pin";
import { clearFallbackEventsForTests, recentFallbackEvents } from "../../src/routing/fallback-policy";
import { readUsageEntries } from "../../src/usage/log";
import type { OcxConfig } from "../../src/types";
import { responsesSuccess } from "../helpers/combo-failover-upstream";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { createTempHome, type TempHome } from "../helpers/temp-home";

const MODEL = "gpt-5.6-sol";
const ACCOUNT_A = "pool-a";
const ACCOUNT_B = "pool-b";
const NS_A = "team-a";
const NS_B = "team-b";

let temp: TempHome;
let releaseSpendHome: (() => void) | undefined;
let fetchSpy: ReturnType<typeof spyOn> | undefined;
let hits: Array<{ account: string | null; model: string }> = [];
let reply: (account: string | null, body: Record<string, unknown>) => Response;
let logSequence = 0;

function baseConfig(overrides: Partial<OcxConfig> = {}): OcxConfig {
  return {
    port: 0,
    defaultProvider: "openai",
    providers: {
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        codexAccountMode: "pool",
      },
    },
    codexAccounts: [
      { id: ACCOUNT_A, email: "a@example.test", isMain: false, logLabel: "p111111" },
      { id: ACCOUNT_B, email: "b@example.test", isMain: false, logLabel: "p222222" },
    ],
    activeCodexAccountId: ACCOUNT_A,
    codexAccountNamespaces: { [NS_A]: ACCOUNT_A, [NS_B]: ACCOUNT_B },
    combos: {
      dual: {
        strategy: "failover",
        targets: [
          { provider: NS_A, model: MODEL },
          { provider: NS_B, model: MODEL },
        ],
        cooldownMs: 60_000,
      },
    },
    ...overrides,
  } as OcxConfig;
}

function saveAccount(id: string, suffix: string): void {
  saveCodexAccountCredential(id, {
    accessToken: `fixture-access-${suffix}`,
    refreshToken: `fixture-refresh-${suffix}`,
    expiresAt: Date.now() + 3_600_000,
    chatgptAccountId: `fixture-account-${suffix}`,
  });
}

async function post(
  config: OcxConfig,
  model = "combo/dual",
): Promise<{ response: Response; text: string; requestId: string }> {
  const logCtx: RequestLogContext = { model: "", provider: "" };
  const start = Date.now();
  const response = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, input: "hello", stream: false }),
  }), config, logCtx);
  logSequence += 1;
  const requestId = `combo-namespace-${logSequence}`;
  const logged = responseWithDeferredRequestLog(response, requestId, start, logCtx);
  return { response: logged, text: await logged.text(), requestId };
}

function collapsedNamespaceConfig(): OcxConfig {
  const config = baseConfig();
  config.providers.home = {
    adapter: "openai-chat",
    baseUrl: "https://home.example.test/v1",
    apiKey: "fixture-home",
    models: ["m0"],
  };
  config.combos = {
    single: {
      strategy: "failover",
      quotaOnlyFallback: true,
      allowMeteredTargets: true,
      alias: "auto-model",
      targets: [{ provider: NS_A, model: MODEL }],
    },
  };
  config.subagentModelFallback = ["auto-model"];
  noteSubagentModelFailure("home/m0", "429", config);
  return config;
}

function spawnRequest(input: unknown, lane: string): Request {
  return new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", "x-openai-subagent": "collab_spawn", "thread-id": lane },
    body: JSON.stringify({ model: "home/m0", input, stream: false }),
  });
}

beforeEach(() => {
  temp = createTempHome("ocx-combo-account-namespace-");
  releaseSpendHome = acquireOwnedSpendHome();
  clearCodexUpstreamHealth();
  clearComboSelectionState();
  clearComboRecallForTests();
  resetSubagentModelFallbackStateForTests();
  clearComboTargetCooldowns();
  clearAccountQuota();
  clearAccountNeedsReauth(ACCOUNT_A);
  clearAccountNeedsReauth(ACCOUNT_B);
  clearRequestLogsForTests();
  clearResponseStateForTests();
  clearFallbackEventsForTests();
  saveAccount(ACCOUNT_A, "a");
  saveAccount(ACCOUNT_B, "b");
  hits = [];
  reply = (_account, body) => Response.json(responsesSuccess("served", String(body.model ?? MODEL)));
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const headers = new Headers(init?.headers ?? request.headers);
    const url = new URL(request.url);
    if (!url.pathname.endsWith("/responses")) throw new Error(`unexpected fixture request: ${url.pathname}`);
    const rawBody = typeof init?.body === "string" ? init.body : request.body ? await request.clone().text() : "{}";
    const body = JSON.parse(rawBody) as Record<string, unknown>;
    const account = headers.get("chatgpt-account-id");
    hits.push({ account, model: String(body.model ?? "") });
    return reply(account, body);
  }) as typeof fetch);
});

afterEach(async () => {
  fetchSpy?.mockRestore();
  fetchSpy = undefined;
  await flushResponseState();
  clearResponseStateForTests();
  clearCodexUpstreamHealth();
  clearComboSelectionState();
  clearComboRecallForTests();
  resetSubagentModelFallbackStateForTests();
  clearComboTargetCooldowns();
  clearAccountQuota();
  clearRequestLogsForTests();
  clearAccountNeedsReauth(ACCOUNT_A);
  clearAccountNeedsReauth(ACCOUNT_B);
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  await temp.removeAfterBackgroundWork();
});

describe("combo target Codex account namespace validation", () => {
  test("accepts configured account namespaces as targets and keeps the CLI shape unchanged", () => {
    const config = baseConfig();
    expect(configSchema.safeParse(config).success).toBe(true);
    expect(comboConfigIssues("dual", config.combos!.dual, config.providers, {
      codexAccountNamespaces: config.codexAccountNamespaces,
    })).toEqual([]);
    expect(parseComboTargets([{ provider: NS_A, model: MODEL }])).toEqual([{ provider: NS_A, model: MODEL }]);
    expect(normalizeComboConfig(config.combos!.dual).targets.map(targetKey))
      .toEqual([`${NS_A}/${MODEL}`, `${NS_B}/${MODEL}`]);
  });

  test("rejects non-native models and duplicate bindings while keeping ordinary duplicate rules", () => {
    const config = baseConfig();
    const issues = comboConfigIssues("bad", {
      targets: [{ provider: NS_A, model: "claude-opus-4-6" }],
    }, config.providers, { codexAccountNamespaces: config.codexAccountNamespaces });
    expect(issues).toContainEqual(expect.objectContaining({ path: ["targets", 0, "model"] }));

    const sameAccount = comboConfigIssues("dup", {
      targets: [{ provider: NS_A, model: MODEL }, { provider: "team-alias", model: MODEL }],
    }, config.providers, { codexAccountNamespaces: { ...config.codexAccountNamespaces, "team-alias": ACCOUNT_A } });
    expect(sameAccount.some(issue => issue.message.includes("duplicate combo target"))).toBe(true);

    const repeatedOrdinary = comboConfigIssues("legacy", {
      targets: [{ provider: "openai", model: MODEL }, { provider: "openai", model: MODEL }],
    }, config.providers);
    expect(repeatedOrdinary.some(issue => issue.message.includes("duplicate combo target"))).toBe(true);
  });

  test("rejects namespace targets when openai is a noncanonical API-key provider", () => {
    const config = baseConfig();
    config.providers.openai = { adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", authMode: "key", apiKey: "fixture-key" };
    const issues = comboConfigIssues("dual", config.combos!.dual, config.providers, { codexAccountNamespaces: config.codexAccountNamespaces });
    expect(issues).toContainEqual(expect.objectContaining({ path: ["targets", 0, "provider"], message: expect.stringContaining("canonical OpenAI forward provider") }));
    expect(configSchema.safeParse(config).success).toBe(false);
  });

  test("an unknown namespace remains an unconfigured target", () => {
    const config = baseConfig();
    const issues = comboConfigIssues("bad", {
      targets: [{ provider: "missing-team", model: MODEL }],
    }, config.providers, { codexAccountNamespaces: config.codexAccountNamespaces });
    expect(issues).toContainEqual(expect.objectContaining({
      path: ["targets", 0, "provider"],
      message: 'targets[0].provider "missing-team" is not configured',
    }));
  });
});

describe("combo target Codex account namespace routing", () => {
  test("routes a namespace target through canonical openai with its fixed account", () => {
    const config = baseConfig({
      combos: { single: { targets: [{ provider: NS_A, model: MODEL }] } },
    });
    const route = routeModel(config, "combo/single");
    expect(route).toMatchObject({
      providerName: "openai",
      modelId: MODEL,
      routeKind: "combo",
      routeReason: "combo-pick",
      codexAccountMode: "pool",
      codexAccountId: ACCOUNT_A,
      codexAccountNamespace: NS_A,
    });
    expect(route.combo?.target).toMatchObject({ provider: NS_A, model: MODEL });
    expect(route.routeDecision?.selected).toMatchObject({
      provider: "openai",
      model: MODEL,
      accountRef: NS_A,
      reason: "combo-pick",
    });
  });

  test("legacy physical-provider combo targets still resolve to an unbound route", () => {
    const config = baseConfig({
      combos: { legacy: { targets: [{ provider: "openai", model: MODEL }] } },
    });
    const route = routeModel(config, "combo/legacy");
    expect(route).toMatchObject({ providerName: "openai", modelId: MODEL, routeKind: "combo" });
    expect(route.codexAccountId).toBeUndefined();
    expect(route.codexAccountNamespace).toBeUndefined();
  });

  test("selection distinguishes two accounts of the same model and skips a quota-cooled account", () => {
    const config = baseConfig();
    const first = pickComboTarget(config, "dual");
    expect(first?.target.provider).toBe(NS_A);
    recordCodexUpstreamOutcome(config, ACCOUNT_A, 429, {
      now: Date.now(),
      retryAfter: "60",
      modelId: MODEL,
      fixedAccount: true,
    });
    expect(pickComboTarget(config, "dual")?.target.provider).toBe(NS_B);
    const advanced = advanceComboAfterFailure(config, first!, { status: 429, cooldownMs: 60_000, cooldownScope: "target" });
    expect(advanced?.target.provider).toBe(NS_B);
  });

  test("catalog inactivity drops paused namespace targets and marks reset-derived quota exhaustion", () => {
    const now = Date.now();
    const paused = baseConfig({ pausedCodexAccountIds: [ACCOUNT_A] });
    expect(quotaInactiveReason(paused, [{ provider: NS_A, model: MODEL }])).toBeUndefined();
    const throttled = baseConfig({
      combos: { single: { targets: [{ provider: NS_A, model: MODEL }] } },
    });
    recordCodexUpstreamOutcome(throttled, ACCOUNT_A, 429, {
      now,
      retryAfter: "60",
      modelId: MODEL,
      fixedAccount: true,
    });
    expect(quotaInactiveReason(throttled, [{ provider: NS_A, model: MODEL }])).toBeUndefined();
    expect(comboExclusionReasons(throttled, "single", undefined, now)).toContain(": cooldown");
    expect(comboExclusionReasons(throttled, "single", undefined, now)).not.toContain("quota exhausted");
    clearCodexUpstreamHealth();
    const spent = baseConfig({
      combos: { single: { targets: [{ provider: NS_A, model: MODEL }] } },
    });
    recordCodexUpstreamOutcome(spent, ACCOUNT_A, 429, {
      now,
      resetAt: Math.floor((now + 60_000) / 1_000),
      modelId: MODEL,
      fixedAccount: true,
    });
    expect(quotaInactiveReason(spent, [{ provider: NS_A, model: MODEL }])).toBe("no_credit");
    expect(comboExclusionReasons(spent, "single", undefined, now)).toContain("quota exhausted");
  });

  test("quota-only fallback advances past scoped exhaustion during an account-wide throttle", () => {
    const now = Date.now();
    const config = baseConfig({
      combos: {
        dual: {
          strategy: "failover",
          quotaOnlyFallback: true,
          targets: [
            { provider: NS_A, model: MODEL },
            { provider: NS_B, model: MODEL },
          ],
        },
      },
    });
    recordCodexUpstreamOutcome(config, ACCOUNT_A, 429, {
      now,
      resetAt: Math.floor((now + 120_000) / 1_000),
      modelId: MODEL,
      fixedAccount: true,
    });
    recordCodexUpstreamOutcome(config, ACCOUNT_A, 429, {
      now,
      retryAfter: "60",
      modelId: MODEL,
      fixedAccount: true,
    });
    expect(pickComboTarget(config, "dual")?.target.provider).toBe(NS_B);
  });

  test("an account cooldown is classed as quota, also after a later transient failure", () => {
    const now = Date.now();
    const config = baseConfig({ combos: { single: { targets: [{ provider: NS_A, model: MODEL }] } } });
    const outcome = { now, modelId: MODEL, fixedAccount: true };
    recordCodexUpstreamOutcome(config, ACCOUNT_A, 503, outcome);
    expect(comboExclusion(config, "single", undefined, now).diagnostics.causes).toEqual({});
    recordCodexUpstreamOutcome(config, ACCOUNT_A, 429, { ...outcome, retryAfter: "30" });
    recordCodexUpstreamOutcome(config, ACCOUNT_A, 503, outcome);
    const exclusion = comboExclusion(config, "single", undefined, now);
    expect(exclusion.reasons).toContain(": cooldown");
    expect(exclusion.diagnostics).toMatchObject({ cause: "quota", causes: { quota: 1 } });
  });

  test("waitForCooldownMs waits out a bound account cooldown", async () => {
    const now = Date.now();
    const config = baseConfig({ combos: { single: { targets: [{ provider: NS_A, model: MODEL }] } } });
    recordCodexUpstreamOutcome(config, ACCOUNT_A, 429, {
      now,
      retryAfter: "5",
      modelId: MODEL,
      fixedAccount: true,
    });
    const slept: number[] = [];
    const pick = await pickComboTargetWithWait(config, "single", {
      now,
      waitForCooldownMs: 10_000,
      sleep: async ms => { slept.push(ms); },
    });
    expect(slept).toEqual([5000]);
    expect(pick?.target.provider).toBe(NS_A);
    const tooShort: number[] = [];
    expect(await pickComboTargetWithWait(config, "single", {
      now,
      waitForCooldownMs: 4000,
      sleep: async ms => { tooShort.push(ms); },
    })).toBeNull();
    expect(tooShort).toEqual([]);
  });

  test("waitForCooldownMs waits through overlapping account-wide and scoped cooldowns", async () => {
    const now = Date.now();
    const config = baseConfig({ combos: { single: { targets: [{ provider: NS_A, model: MODEL }] } } });
    recordCodexUpstreamOutcome(config, ACCOUNT_A, 429, {
      now,
      resetAt: Math.floor((now + 120_000) / 1_000),
      modelId: MODEL,
      fixedAccount: true,
    });
    recordCodexUpstreamOutcome(config, ACCOUNT_A, 429, {
      now,
      retryAfter: "60",
      modelId: MODEL,
      fixedAccount: true,
    });
    const slept: number[] = [];
    const pick = await pickComboTargetWithWait(config, "single", {
      now,
      waitForCooldownMs: 130_000,
      sleep: async ms => { slept.push(ms); },
    });
    expect(slept).toHaveLength(1);
    expect(slept[0]).toBeGreaterThanOrEqual(118_000);
    expect(slept[0]).toBeLessThanOrEqual(120_000);
    expect(pick?.target.provider).toBe(NS_A);
    const tooShort: number[] = [];
    expect(await pickComboTargetWithWait(config, "single", {
      now,
      waitForCooldownMs: 110_000,
      sleep: async ms => { tooShort.push(ms); },
    })).toBeNull();
    expect(tooShort).toEqual([]);
  });

  test("before-last-resort waits through overlapping normal-account cooldowns", async () => {
    const now = Date.now();
    const config = baseConfig({
      combos: {
        single: {
          strategy: "failover",
          cooldownWaitPolicy: "before-last-resort",
          targets: [
            { provider: NS_A, model: MODEL },
            { provider: NS_B, model: MODEL, lastResort: true },
          ],
        },
      },
    });
    recordCodexUpstreamOutcome(config, ACCOUNT_A, 429, {
      now,
      resetAt: Math.floor((now + 120_000) / 1_000),
      modelId: MODEL,
      fixedAccount: true,
    });
    recordCodexUpstreamOutcome(config, ACCOUNT_A, 429, {
      now,
      retryAfter: "60",
      modelId: MODEL,
      fixedAccount: true,
    });
    const slept: number[] = [];
    const pick = await pickComboTargetWithWait(config, "single", {
      now,
      waitForCooldownMs: 180_000,
      sleep: async ms => { slept.push(ms); },
    });
    expect(slept).toHaveLength(1);
    expect(slept[0]).toBeGreaterThanOrEqual(118_000);
    expect(slept[0]).toBeLessThanOrEqual(120_000);
    expect(pick?.target.provider).toBe(NS_A);
    const shortSlept: number[] = [];
    const shortPick = await pickComboTargetWithWait(config, "single", {
      now,
      waitForCooldownMs: 110_000,
      sleep: async ms => { shortSlept.push(ms); },
    });
    expect(shortSlept).toEqual([]);
    expect(shortPick?.target.provider).toBe(NS_B);
  });

  test.each([false, true])("oversleep uses elapsed time in cooldown loop (defer=%s)", async defer => {
    const now = Math.floor(Date.now() / 1000) * 1000;
    const config = baseConfig({ combos: { single: {
      strategy: "failover",
      ...(defer ? { cooldownWaitPolicy: "before-last-resort" as const } : {}),
      targets: [{ provider: NS_A, model: MODEL }, ...(defer ? [{ provider: NS_B, model: MODEL, lastResort: true }] : [])],
    } } });
    recordCodexUpstreamOutcome(config, ACCOUNT_A, 429, { now, resetAt: (now + 10_000) / 1000, modelId: MODEL, fixedAccount: true });
    recordCodexUpstreamOutcome(config, ACCOUNT_A, 429, { now, retryAfter: "5", modelId: MODEL, fixedAccount: true });
    let clock = now;
    const dateSpy = spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const sleeps: number[] = [];
      const pick = await pickComboTargetWithWait(config, "single", { now, waitForCooldownMs: 10_000, sleep: async ms => { sleeps.push(ms); clock += 15_000; } });
      expect(sleeps).toEqual([10_000]);
      expect(pick?.target.provider).toBe(NS_A);
    } finally { dateSpy.mockRestore(); }
  });

  test("admitted binding selection ignores a live rebind while refusing namespace removal", () => {
    const config = baseConfig({ combos: { single: { targets: [{ provider: NS_A, model: MODEL }] } } });
    const bindings = captureComboTargetBindings(config.codexAccountNamespaces, config.combos!.single!.targets!);
    const selection = admittedBindingSelectionConfig(config, bindings);
    config.codexAccountNamespaces = { [NS_A]: ACCOUNT_B };
    config.pausedCodexAccountIds = [ACCOUNT_B];
    expect(pickComboTarget(config, "single")).toBeNull();
    expect(pickComboTarget(selection, "single")?.target.provider).toBe(NS_A);
    delete config.codexAccountNamespaces[NS_A];
    expect(pickComboTarget(selection, "single")).toBeNull();
  });

  test("attaching the admitted binding preserves pick identity and quota metadata", () => {
    const config = baseConfig({
      combos: { single: { strategy: "failover", quotaOnlyFallback: true, targets: [{ provider: NS_A, model: MODEL }] } },
    });
    const bindings = captureComboTargetBindings(config.codexAccountNamespaces, config.combos!.single!.targets!);
    const route = routeComboTargetModel(config, { provider: NS_A, model: MODEL });
    const pick = pickComboTarget(config, "single");
    expect(pick).not.toBeNull();
    const quotaBinding = comboPickQuotaBinding(pick!);
    expect(quotaBinding).toBeDefined();
    expect(dispatchedComboQuotaBinding(pick!, route)).toBe(quotaBinding);
    const bound = withComboTargetBinding(bindings, pick);
    expect(bound).toBe(pick);
    expect(dispatchedComboQuotaBinding(bound!, route)).toBe(quotaBinding);

    const lane = "fixture-quota-binding-pin";
    rememberComboForLane(lane, "single", { provider: NS_A, model: MODEL }, MODEL, captureConfigGeneration(), undefined,
      comboToolLoopRouteIdentity(route), MODEL);
    const pinned = toolLoopPinnedPick({
      config,
      comboId: "single",
      lane,
      body: { input: [{ type: "function_call_output", call_id: "call_1", output: "ok" }] },
      eligible: () => true,
    });
    if (!pinned || typeof pinned === "string") throw new Error("expected a tool-loop pick");
    const pinnedPick = pinned as ComboPick;
    expect(comboPickQuotaBinding(pinnedPick)).toBeDefined();
    const boundPinned = withComboTargetBinding(bindings, pinnedPick);
    expect(boundPinned).toBe(pinnedPick);
    expect(dispatchedComboQuotaBinding(boundPinned, route)).toBe(comboPickQuotaBinding(pinnedPick));
  });

  test("refuses removed, paused and missing namespace bindings without falling back to the default account", () => {
    const single = { single: { targets: [{ provider: NS_A, model: MODEL }] } };

    const removed = baseConfig({
      codexAccounts: [baseConfig().codexAccounts![1]!],
      activeCodexAccountId: ACCOUNT_B,
      combos: single,
    });
    expect(() => routeModel(removed, "combo/single")).toThrow(/No available targets for combo/);

    const paused = baseConfig({
      pausedCodexAccountIds: [ACCOUNT_A],
      activeCodexAccountId: ACCOUNT_B,
      combos: single,
    });
    expect(() => routeModel(paused, "combo/single")).toThrow(/No available targets for combo/);

    const missingNamespace = baseConfig({
      codexAccountNamespaces: { [NS_B]: ACCOUNT_B },
      activeCodexAccountId: ACCOUNT_B,
      combos: single,
    });
    expect(() => routeModel(missingNamespace, "combo/single")).toThrow(/No available targets for combo/);
    expect(pickComboTarget(missingNamespace, "single")).toBeNull();

    const rebound = baseConfig({
      codexAccountNamespaces: { [NS_A]: ACCOUNT_B },
      combos: single,
    });
    expect(routeModel(rebound, "combo/single")).toMatchObject({
      codexAccountId: ACCOUNT_B,
      codexAccountNamespace: NS_A,
    });
  });
});

describe("combo target Codex account namespace dispatch", () => {
  test("first-account quota refusal fails over to the second account and attributes usage to it", async () => {
    const config = baseConfig();
    reply = account => account === "fixture-account-a"
      ? Response.json({
        error: { type: "usage_limit_reached", code: "usage_limit_reached", message: "The usage limit has been reached" },
      }, { status: 429, headers: { "retry-after": "60" } })
      : Response.json(responsesSuccess("served-by-b", MODEL));
    const { response, text, requestId } = await post(config);
    expect(response.status, text).toBe(200);
    expect(text).toContain("served-by-b");
    expect(hits).toEqual([
      { account: "fixture-account-a", model: MODEL },
      { account: "fixture-account-b", model: MODEL },
    ]);
    const entry = getRequestLogEntries().find(row => row.requestId === requestId);
    expect(entry?.status).toBe(200);
    expect(entry?.accountLogLabel).toBe("p222222");
    expect(entry?.attempts?.[0]).toMatchObject({
      provider: `openai-${NS_A}`,
      model: MODEL,
      status: 429,
      accountLogLabel: "p111111",
    });
    expect(entry?.attempts?.[1]).toMatchObject({
      provider: `openai-${NS_B}`,
      model: MODEL,
      status: 200,
      accountLogLabel: "p222222",
    });
    const usage = readUsageEntries().find(row => row.requestId === requestId);
    expect(usage?.accountLogLabel).toBe("p222222");

    hits = [];
    reply = () => Response.json(responsesSuccess("served-by-b", MODEL));
    const second = await post(config);
    expect(second.response.status, second.text).toBe(200);
    expect(hits).toEqual([{ account: "fixture-account-b", model: MODEL }]);
  });

  test("quota-only fallback advances from the spent fixed account to the next target", async () => {
    const config = baseConfig({
      combos: {
        dual: {
          strategy: "failover",
          quotaOnlyFallback: true,
          targets: [
            { provider: NS_A, model: MODEL },
            { provider: NS_B, model: MODEL },
          ],
        },
      },
    });
    reply = account => account === "fixture-account-a"
      ? Response.json({
        error: { type: "usage_limit_reached", code: "usage_limit_reached", message: "The usage limit has been reached" },
      }, { status: 429, headers: { "retry-after": "60" } })
      : Response.json(responsesSuccess("served-by-b", MODEL));
    const { response, text } = await post(config);
    expect(response.status, text).toBe(200);
    expect(hits).toEqual([
      { account: "fixture-account-a", model: MODEL },
      { account: "fixture-account-b", model: MODEL },
    ]);
  });

  test("account decoration preserves private quota evidence", () => {
    const config = baseConfig({ combos: { dual: { quotaOnlyFallback: true, targets: [{ provider: NS_A, model: MODEL }] } } });
    const pick = pickComboTarget(config, "dual")!;
    const evidence = comboPickQuotaBinding(pick);
    expect(evidence).toBeDefined();
    const decorated = withComboTargetBinding(captureComboTargetBindings(config.codexAccountNamespaces, [pick.target]), pick);
    expect(decorated.codexAccountBinding?.accountId).toBe(ACCOUNT_A);
    expect(comboPickQuotaBinding(decorated)).toBe(evidence);
    expect(JSON.stringify(decorated)).not.toContain(evidence!);
  });

  test("stale and paused bindings refuse before any upstream send", async () => {
    for (const [label, overrides] of [
      ["stale", { codexAccounts: [baseConfig().codexAccounts![1]!] }],
      ["paused", { pausedCodexAccountIds: [ACCOUNT_A] }],
    ] as const) {
      hits = [];
      const config = baseConfig({
        ...overrides,
        activeCodexAccountId: ACCOUNT_B,
        combos: { single: { targets: [{ provider: NS_A, model: MODEL }] } },
      });
      const { response, text } = await post(config, "combo/single");
      expect(response.status, `${label}: ${text}`).toBe(503);
      expect(text).toContain("combo_unavailable");
      expect(hits, label).toEqual([]);
    }
  });

  test("a replaced namespace binding uses the new account on the next request", async () => {
    const config = baseConfig({
      codexAccountNamespaces: { [NS_A]: ACCOUNT_B },
      combos: { single: { targets: [{ provider: NS_A, model: MODEL }] } },
    });
    reply = account => Response.json(responsesSuccess(`served-${account}`, MODEL));
    const { response, text } = await post(config, "combo/single");
    expect(response.status, text).toBe(200);
    expect(hits).toEqual([{ account: "fixture-account-b", model: MODEL }]);
  });

  test("a child keeps its admitted account when the namespace is rebound after selection", async () => {
    const config = baseConfig({
      codexAccountNamespaces: { [NS_A]: ACCOUNT_B },
    });
    reply = account => Response.json(responsesSuccess(`served-${account}`, MODEL));
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: `${NS_A}/${MODEL}`, input: "hello", stream: false }),
    }), config, { model: "", provider: "" }, {
      comboAttempt: true,
      comboExpectedCodexAccount: { namespace: NS_A, accountId: ACCOUNT_A },
    });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(hits).toEqual([{ account: "fixture-account-a", model: MODEL }]);
  });

  test("a child refuses when its admitted account binding is removed or unusable", async () => {
    for (const [label, overrides] of [
      ["removed", { codexAccountNamespaces: {} }],
      ["paused", { pausedCodexAccountIds: [ACCOUNT_A] }],
    ] as const) {
      hits = [];
      const config = baseConfig(overrides);
      reply = account => Response.json(responsesSuccess(`served-${account}`, MODEL));
      const response = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: `${NS_A}/${MODEL}`, input: "hello", stream: false }),
      }), config, { model: "", provider: "" }, {
        comboAttempt: true,
        comboExpectedCodexAccount: { namespace: NS_A, accountId: ACCOUNT_A },
      });
      const text = await response.text();
      expect(response.status, `${label}: ${text}`).not.toBe(200);
      expect(hits, label).toEqual([]);
    }
  });

  test("a tool-loop continuation keeps its admitted account when the namespace is rebound during admission", async () => {
    const config = baseConfig({
      combos: { single: { strategy: "failover", quotaOnlyFallback: true, targets: [{ provider: NS_A, model: MODEL }] } },
    });
    reply = account => Response.json(responsesSuccess(`served-${account}`, MODEL));
    const lane = "fixture-tool-loop-rebind";
    const makeRequest = (input: unknown) => new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "thread-id": lane },
      body: JSON.stringify({ model: "combo/single", input, stream: false }),
    });
    const first = await handleResponses(makeRequest("hello"), config, { model: "", provider: "" });
    const firstText = await first.text();
    expect(first.status, firstText).toBe(200);
    expect(hits).toEqual([{ account: "fixture-account-a", model: MODEL }]);
    hits = [];
    const originalGate = requestCapability.comboCapabilityGate;
    const gateSpy = spyOn(requestCapability, "comboCapabilityGate").mockImplementation(async (...args) => {
      config.codexAccountNamespaces = { [NS_A]: ACCOUNT_B };
      return originalGate(...args);
    });
    try {
      const continuation = await handleResponses(
        makeRequest([{ type: "function_call_output", call_id: "call_1", output: "ok" }]),
        config,
        { model: "", provider: "" },
      );
      const text = await continuation.text();
      expect(continuation.status, text).toBe(200);
      expect(gateSpy).toHaveBeenCalled();
      expect(config.codexAccountNamespaces?.[NS_A]).toBe(ACCOUNT_B);
      expect(hits).toEqual([{ account: "fixture-account-a", model: MODEL }]);
    } finally {
      gateSpy.mockRestore();
    }
  });

  test("a bound combo child refuses at send admission when its namespace is removed during preparation", async () => {
    const config = baseConfig({ codexAccountNamespaces: { [NS_A]: ACCOUNT_A } });
    reply = account => Response.json(responsesSuccess(`served-${account}`, MODEL));
    let entered!: () => void;
    const authEntered = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const authRelease = new Promise<void>(resolve => { release = resolve; });
    const originalAuth = coreAuth.resolveResponsesCodexAuth;
    const authSpy = spyOn(coreAuth, "resolveResponsesCodexAuth").mockImplementation(async (...args) => {
      const result = await originalAuth(...args);
      entered();
      await authRelease;
      return result;
    });
    try {
      const pending = handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: `${NS_A}/${MODEL}`, input: "hello", stream: false }),
      }), config, { model: "", provider: "" }, {
        comboAttempt: true,
        comboExpectedCodexAccount: { namespace: NS_A, accountId: ACCOUNT_A },
      });
      await authEntered;
      config.codexAccountNamespaces = {};
      release();
      const response = await pending;
      const text = await response.text();
      expect(response.status, text).toBe(503);
      expect(text).toContain("combo_unavailable");
      expect(hits).toEqual([]);
    } finally {
      authSpy.mockRestore();
    }
  });

  test("a collapsed combo route refuses at send admission when its namespace is removed during preparation", async () => {
    const config = collapsedNamespaceConfig();
    reply = account => Response.json(responsesSuccess(`served-${account}`, MODEL));
    let entered!: () => void;
    const authEntered = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const authRelease = new Promise<void>(resolve => { release = resolve; });
    const originalAuth = coreAuth.resolveResponsesCodexAuth;
    const authSpy = spyOn(coreAuth, "resolveResponsesCodexAuth").mockImplementation(async (...args) => {
      const result = await originalAuth(...args);
      entered();
      await authRelease;
      return result;
    });
    try {
      const pending = handleResponses(spawnRequest("hello", "collapsed-remove"), config, { model: "", provider: "" }, {
        admission: { kind: "loopback", source: "loopback" },
      });
      await authEntered;
      config.codexAccountNamespaces = {};
      release();
      const response = await pending;
      const text = await response.text();
      expect(response.status, text).toBe(503);
      expect(text).toContain("combo_unavailable");
      expect(hits).toEqual([]);
    } finally {
      authSpy.mockRestore();
    }
  });

  test("a pinned collapsed continuation keeps its admitted account when the namespace is rebound during preparation", async () => {
    const config = collapsedNamespaceConfig();
    reply = account => Response.json(responsesSuccess(`served-${account}`, MODEL));
    const lane = "collapsed-rebind";
    const options = { admission: { kind: "loopback" as const, source: "loopback" as const } };
    const first = await handleResponses(spawnRequest("hello", lane), config, { model: "", provider: "" }, options);
    const firstText = await first.text();
    expect(first.status, firstText).toBe(200);
    expect(hits).toEqual([{ account: "fixture-account-a", model: MODEL }]);
    hits = [];
    let entered!: () => void;
    const authEntered = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    const authRelease = new Promise<void>(resolve => { release = resolve; });
    const originalAuth = coreAuth.resolveResponsesCodexAuth;
    const authSpy = spyOn(coreAuth, "resolveResponsesCodexAuth").mockImplementation(async (...args) => {
      const result = await originalAuth(...args);
      entered();
      await authRelease;
      return result;
    });
    let rebinds = 0;
    try {
      const pending = handleResponses(
        spawnRequest([{ type: "function_call_output", call_id: "call_1", output: "ok" }], lane),
        config,
        { model: "", provider: "" },
        options,
      );
      await authEntered;
      rebinds += 1;
      config.codexAccountNamespaces = { [NS_A]: ACCOUNT_B };
      release();
      const response = await pending;
      const text = await response.text();
      expect(rebinds).toBe(1);
      expect(config.codexAccountNamespaces?.[NS_A]).toBe(ACCOUNT_B);
      expect(response.status, text).toBe(200);
      expect(hits).toEqual([{ account: "fixture-account-a", model: MODEL }]);
    } finally {
      authSpy.mockRestore();
    }
  });

  test("a held pick whose admitted account becomes unusable skips to a sibling target", async () => {
    const config = baseConfig();
    config.fallback = { provider: false };
    reply = account => Response.json(responsesSuccess(`served-${account}`, MODEL));
    const originalDenial = comboModelDenial.comboDenialPolicy;
    let unavailableThrown = 0;
    const denialSpy = spyOn(comboModelDenial, "comboDenialPolicy").mockImplementation((...args) => {
      const policy = originalDenial(...args);
      return {
        ...policy,
        route(provider, model) {
          if (provider === NS_A && unavailableThrown++ === 0) {
            delete config.codexAccountNamespaces![NS_A];
            throw new ComboCodexAccountBindingUnavailableError(NS_A);
          }
          return policy.route(provider, model);
        },
      };
    });
    try {
      const { response, text } = await post(config);
      expect(response.status, text).toBe(200);
      expect(unavailableThrown).toBe(1);
      expect(hits).toEqual([{ account: "fixture-account-b", model: MODEL }]);
    } finally {
      denialSpy.mockRestore();
    }
  });

  test("a held pick whose admitted account becomes unusable cannot bypass provider fallback policy", async () => {
    const config = baseConfig({
      combos: {
        dual: {
          strategy: "failover",
          targets: [
            { provider: NS_A, model: MODEL },
            { provider: "backup", model: MODEL },
          ],
          cooldownMs: 60_000,
        },
      },
      fallback: { provider: false },
    });
    config.providers.backup = {
      adapter: "openai-responses",
      baseUrl: "https://backup.example/v1",
      authMode: "key",
      apiKey: "fixture-backup",
    };
    reply = account => Response.json(responsesSuccess(`served-${account}`, MODEL));
    const originalDenial = comboModelDenial.comboDenialPolicy;
    let unavailableThrown = 0;
    const denialSpy = spyOn(comboModelDenial, "comboDenialPolicy").mockImplementation((...args) => {
      const policy = originalDenial(...args);
      return {
        ...policy,
        route(provider, model) {
          if (provider === NS_A && unavailableThrown++ === 0) {
            throw new ComboCodexAccountBindingUnavailableError(NS_A);
          }
          return policy.route(provider, model);
        },
      };
    });
    try {
      const { response, text } = await post(config);
      expect(response.status, text).toBe(503);
      expect(response.headers.get("x-opencodex-fallback")).toBe("refused");
      const body = JSON.parse(text) as { error: { code: string; fallback: Record<string, string> } };
      expect(body.error.code).toBe("fallback_refused");
      expect(body.error.fallback).toMatchObject({
        kind: "provider",
        from: `openai/${MODEL}`,
        to: `backup/${MODEL}`,
        trigger: "unavailable",
      });
      expect(unavailableThrown).toBe(1);
      expect(hits).toEqual([]);
    } finally {
      denialSpy.mockRestore();
    }
  });

  test("a quota-only combo skips a held pick whose admitted account becomes unusable", async () => {
    const config = baseConfig({
      combos: {
        dual: {
          strategy: "failover",
          quotaOnlyFallback: true,
          targets: [
            { provider: NS_A, model: MODEL },
            { provider: NS_B, model: MODEL },
          ],
          cooldownMs: 60_000,
        },
      },
    });
    reply = account => Response.json(responsesSuccess(`served-${account}`, MODEL));
    const originalDenial = comboModelDenial.comboDenialPolicy;
    let unavailableThrown = 0;
    const denialSpy = spyOn(comboModelDenial, "comboDenialPolicy").mockImplementation((...args) => {
      const policy = originalDenial(...args);
      return {
        ...policy,
        route(provider, model) {
          if (provider === NS_A && unavailableThrown++ === 0) {
            throw new ComboCodexAccountBindingUnavailableError(NS_A);
          }
          return policy.route(provider, model);
        },
      };
    });
    try {
      const { response, text } = await post(config);
      expect(response.status, text).toBe(200);
      expect(unavailableThrown).toBe(1);
      expect(hits).toEqual([{ account: "fixture-account-b", model: MODEL }]);
    } finally {
      denialSpy.mockRestore();
    }
  });

  test("a skipped replacement updates the proactive hop recorded for the first send", async () => {
    const config = baseConfig();
    config.providers.primary = {
      adapter: "openai-responses",
      baseUrl: "https://primary.example/v1",
      authMode: "key",
      apiKey: "fixture-primary",
      disabled: true,
    };
    config.providers.backup = {
      adapter: "openai-responses",
      baseUrl: "https://backup.example/v1",
      authMode: "key",
      apiKey: "fixture-backup",
    };
    config.combos = {
      dual: {
        strategy: "failover",
        targets: [
          { provider: "primary", model: MODEL },
          { provider: NS_A, model: MODEL },
          { provider: "backup", model: MODEL },
        ],
        cooldownMs: 60_000,
      },
    };
    reply = account => Response.json(responsesSuccess(`served-${account ?? "backup"}`, MODEL));
    const originalDenial = comboModelDenial.comboDenialPolicy;
    let unavailableThrown = 0;
    const denialSpy = spyOn(comboModelDenial, "comboDenialPolicy").mockImplementation((...args) => {
      const policy = originalDenial(...args);
      return {
        ...policy,
        route(provider, model) {
          if (provider === NS_A && unavailableThrown++ === 0) {
            throw new ComboCodexAccountBindingUnavailableError(NS_A);
          }
          return policy.route(provider, model);
        },
      };
    });
    try {
      const { response, text } = await post(config);
      expect(response.status, text).toBe(200);
      expect(hits).toEqual([{ account: null, model: MODEL }]);
      expect(recentFallbackEvents()).toMatchObject([{
        outcome: "taken",
        route: "combo/dual",
        kind: "provider",
        from: `primary/${MODEL}`,
        to: `backup/${MODEL}`,
      }]);
    } finally {
      denialSpy.mockRestore();
    }
  });

  test("a held pick whose admitted account becomes unusable fails closed without a sibling", async () => {
    const config = baseConfig({
      combos: { single: { strategy: "failover", targets: [{ provider: NS_A, model: MODEL }] } },
    });
    reply = account => Response.json(responsesSuccess(`served-${account}`, MODEL));
    const originalDenial = comboModelDenial.comboDenialPolicy;
    const denialSpy = spyOn(comboModelDenial, "comboDenialPolicy").mockImplementation((...args) => {
      const policy = originalDenial(...args);
      return {
        ...policy,
        route(provider, model) {
          if (provider === NS_A) throw new ComboCodexAccountBindingUnavailableError(NS_A);
          return policy.route(provider, model);
        },
      };
    });
    try {
      const { response, text } = await post(config, "combo/single");
      expect(response.status, text).toBe(503);
      expect(text).toContain("combo_unavailable");
      expect(hits).toEqual([]);
    } finally {
      denialSpy.mockRestore();
    }
  });

  test("a combo keeps its admitted account when the namespace is rebound during the JEV decision", async () => {
    const config = baseConfig({
      combos: {
        dual: {
          strategy: "jev",
          targets: [
            { provider: NS_A, model: MODEL, reasoningEfforts: ["low"] },
            { provider: NS_B, model: MODEL, reasoningEfforts: ["low"] },
          ],
        },
      },
    });
    config.providers.openai = { ...config.providers.openai!, modelReasoningEfforts: { [MODEL]: ["low", "high"] } };
    let rebinds = 0;
    config.providers.jev = {
      adapter: "jev-decision",
      baseUrl: "https://api.typesafe.ai/v1/systemone",
      authMode: "key",
      apiKey: "fixture-judge",
      liveModels: false,
      fetch: (async () => {
        rebinds += 1;
        config.codexAccountNamespaces = { ...config.codexAccountNamespaces, [NS_A]: ACCOUNT_B };
        return Response.json({ answers: { route: { choice: `${NS_A}/${MODEL}:low`, confidence: 0.8 } } });
      }) as typeof fetch,
    };
    reply = account => Response.json(responsesSuccess(`served-${account}`, MODEL));
    const { response, text } = await post(config);
    expect(response.status, text).toBe(200);
    expect(rebinds).toBe(1);
    expect(config.codexAccountNamespaces?.[NS_A]).toBe(ACCOUNT_B);
    expect(hits).toEqual([{ account: "fixture-account-a", model: MODEL }]);
  });
});
