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
import { configSchema } from "../../src/config/schema/config-schema";
import { clearResponseStateForTests, flushResponseState } from "../../src/responses/state";
import { routeModel } from "../../src/router";
import { handleResponses } from "../../src/server/responses";
import { clearRequestLogsForTests, getRequestLogEntries, type RequestLogContext } from "../../src/server/request-log";
import { responseWithDeferredRequestLog } from "../../src/server/relay";
import { admittedBindingSelectionConfig, captureComboTargetBindings, withComboTargetBinding } from "../../src/server/responses/combo-target-binding";
import { comboPickQuotaBinding } from "../../src/combos/resolve";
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

beforeEach(() => {
  temp = createTempHome("ocx-combo-account-namespace-");
  releaseSpendHome = acquireOwnedSpendHome();
  clearCodexUpstreamHealth();
  clearComboSelectionState();
  clearComboTargetCooldowns();
  clearAccountQuota();
  clearAccountNeedsReauth(ACCOUNT_A);
  clearAccountNeedsReauth(ACCOUNT_B);
  clearRequestLogsForTests();
  clearResponseStateForTests();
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
      waitForCooldownMs: 180_000,
      sleep: async ms => { slept.push(ms); },
    });
    expect(slept).toHaveLength(2);
    expect(slept[0]).toBe(60_000);
    expect(slept[1]).toBeGreaterThan(0);
    expect(slept[1]).toBeLessThanOrEqual(60_000);
    expect(slept[0]! + slept[1]!).toBeGreaterThanOrEqual(118_000);
    expect(slept[0]! + slept[1]!).toBeLessThanOrEqual(120_000);
    expect(pick?.target.provider).toBe(NS_A);
    const tooShort: number[] = [];
    expect(await pickComboTargetWithWait(config, "single", {
      now,
      waitForCooldownMs: 110_000,
      sleep: async ms => { tooShort.push(ms); },
    })).toBeNull();
    expect(tooShort).toEqual([60_000]);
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
    expect(slept).toHaveLength(2);
    expect(slept[0]).toBe(60_000);
    expect(slept[1]).toBeGreaterThan(0);
    expect(slept[1]).toBeLessThanOrEqual(60_000);
    expect(pick?.target.provider).toBe(NS_A);
    const shortSlept: number[] = [];
    const shortPick = await pickComboTargetWithWait(config, "single", {
      now,
      waitForCooldownMs: 110_000,
      sleep: async ms => { shortSlept.push(ms); },
    });
    expect(shortSlept).toEqual([60_000]);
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
      const pick = await pickComboTargetWithWait(config, "single", { now, waitForCooldownMs: 10_000, sleep: async ms => { sleeps.push(ms); clock += 10_000; } });
      expect(sleeps).toEqual([5000]);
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
    config.providers.jev = {
      adapter: "jev-decision",
      baseUrl: "https://api.typesafe.ai/v1/systemone",
      authMode: "key",
      apiKey: "fixture-judge",
      liveModels: false,
      fetch: (async () => {
        config.codexAccountNamespaces = { ...config.codexAccountNamespaces, [NS_A]: ACCOUNT_B };
        return Response.json({ answers: { route: { choice: `${NS_A}/${MODEL}:low`, confidence: 0.8 } } });
      }) as typeof fetch,
    };
    reply = account => Response.json(responsesSuccess(`served-${account}`, MODEL));
    const { response, text } = await post(config);
    expect(response.status, text).toBe(200);
    expect(hits).toEqual([{ account: "fixture-account-a", model: MODEL }]);
  });
});
