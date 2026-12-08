import { afterEach, expect, spyOn, test } from "bun:test";
import { createAdvisorRuntimePlan } from "../../src/advisor/runtime";
import { createAdvisorActivityStore } from "../../src/advisor/activity";
import { createAdvisorPreflightLedger } from "../../src/advisor/state";
import {
  advisorModelMatchesWorker,
  resolveAdvisorSettings,
  resolveEffectiveAdvisorModel,
} from "../../src/advisor/settings";
import { parseAdvisorSettingsPatch } from "../../src/server/management/advisor-routes";
import { handleAdvisorCommand } from "../../src/cli/advisor";
import { parseRequest } from "../../src/responses/parser";
import type { OcxConfig } from "../../src/types";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const opus = { providerName: "anthropic", modelId: "claude-opus-5-5" };

function config(advisor: Record<string, unknown>): OcxConfig {
  return {
    port: 10100,
    providers: {},
    advisor: { enabled: true, effort: "xhigh", policy: "manual", contextSharingConsent: "v1", ...advisor },
  } as OcxConfig;
}

function plan(cfg: OcxConfig, activities = createAdvisorActivityStore()) {
  return createAdvisorRuntimePlan({
    config: cfg,
    workerIdentity: "claude-opus-5-5 (provider anthropic)",
    workerModelId: opus.modelId,
    workerProviderName: opus.providerName,
    ledger: createAdvisorPreflightLedger(),
    activities,
    baseUrlOverride: "http://advisor.test",
  });
}

function parsed() {
  const request = parseRequest({ model: "claude-opus-5-5", stream: false, input: [{ role: "user", content: "Review this change" }] });
  request._codexOwnThreadId = "same-model-thread";
  return request;
}

function loopback() {
  const models: unknown[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    models.push((JSON.parse(String(init?.body)) as Record<string, unknown>).model);
    return Response.json({ choices: [{ message: { content: "independent advice" } }] });
  }) as typeof fetch;
  return models;
}

test("bare and provider-qualified references are compared with the worker route", () => {
  expect(advisorModelMatchesWorker("anthropic/claude-opus-5-5", opus)).toBe(true);
  expect(advisorModelMatchesWorker("  Anthropic/Claude-Opus-5-5 ", opus)).toBe(true);
  expect(advisorModelMatchesWorker("claude-opus-5-5", opus)).toBe(true);
  expect(advisorModelMatchesWorker("openrouter/claude-opus-5-5", opus)).toBe(false);
  expect(advisorModelMatchesWorker("anthropic/claude-sonnet-5-5", opus)).toBe(false);
  expect(advisorModelMatchesWorker("gpt-6-astra", opus)).toBe(false);
  // An upstream id that itself contains a slash matches as a whole string.
  expect(advisorModelMatchesWorker("anthropic/claude-opus-5-5", { providerName: "openrouter", modelId: "anthropic/claude-opus-5-5" })).toBe(true);
  // Without a provider name only the bare model id can match.
  expect(advisorModelMatchesWorker("anthropic/claude-opus-5-5", { modelId: "claude-opus-5-5" })).toBe(false);
  expect(advisorModelMatchesWorker("", opus)).toBe(false);
});

test("the fallback model is used only when the primary names the worker and differs from it", () => {
  const settings = (advisor: Record<string, unknown>) => resolveAdvisorSettings(config(advisor));
  expect(resolveAdvisorSettings({}).fallbackModel).toBe("");
  expect(settings({ model: "gpt-6-astra", fallbackModel: "x/y" }).fallbackModel).toBe("x/y");
  expect(resolveEffectiveAdvisorModel(settings({ model: "gpt-6-astra", fallbackModel: "x/y" }), opus)).toBe("gpt-6-astra");
  expect(resolveEffectiveAdvisorModel(settings({ model: "anthropic/claude-opus-5-5", fallbackModel: " gpt-6-astra " }), opus)).toBe("gpt-6-astra");
  expect(resolveEffectiveAdvisorModel(settings({ model: "anthropic/claude-opus-5-5" }), opus)).toBeNull();
  expect(resolveEffectiveAdvisorModel(settings({ model: "anthropic/claude-opus-5-5", fallbackModel: "claude-opus-5-5" }), opus)).toBeNull();
  expect(resolveEffectiveAdvisorModel(settings({ model: "anthropic/claude-opus-5-5", fallbackModel: 7 }), opus)).toBeNull();
});

test("a same-model Advisor without a usable fallback stays off the request", () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(plan(config({ model: "anthropic/claude-opus-5-5" }))).toBeNull();
    expect(plan(config({ model: "claude-opus-5-5", fallbackModel: "anthropic/claude-opus-5-5" }))).toBeNull();
    expect(warn.mock.calls.map(call => String(call[0]))).toEqual([
      "[advisor] skipped same-model worker=claude-opus-5-5",
      "[advisor] skipped same-model worker=claude-opus-5-5",
    ]);
  } finally {
    warn.mockRestore();
  }
});

test("a same-model Advisor consults the fallback model and records it", async () => {
  const models = loopback();
  const activities = createAdvisorActivityStore();
  const runtime = plan(config({ model: "anthropic/claude-opus-5-5", fallbackModel: "gpt-6-astra" }), activities);
  expect(runtime).not.toBeNull();
  const outcome = await runtime!.consult(parsed(), "manual", "Is this design sound?");
  expect(outcome.ok).toBe(true);
  expect(models).toEqual(["gpt-6-astra"]);
  expect(activities.snapshot().map(entry => entry.advisorModel)).toEqual(["gpt-6-astra"]);
});

test("a live model change that makes the Advisor the worker refuses without sending", async () => {
  const models = loopback();
  const cfg = config({ model: "gpt-6-astra" });
  const runtime = plan(cfg)!;
  expect(runtime).not.toBeNull();
  cfg.advisor = { ...cfg.advisor!, model: "anthropic/claude-opus-5-5" };
  const outcome = await runtime.consult(parsed(), "manual", "Check this");
  expect(outcome.blocked).toBe("settings");
  expect(outcome.content).toContain("advisor model is the worker model");
  expect(models).toEqual([]);
  // Adding a different fallback restores consultation on the same plan.
  cfg.advisor = { ...cfg.advisor!, fallbackModel: "gpt-6-astra" };
  expect((await runtime.consult(parsed(), "manual", "Check this")).ok).toBe(true);
  expect(models).toEqual(["gpt-6-astra"]);
});

test("management and CLI accept and clear fallbackModel", async () => {
  expect(parseAdvisorSettingsPatch({ fallbackModel: " gpt-6-astra " })).toEqual({ ok: true, patch: { fallbackModel: "gpt-6-astra" } });
  expect(parseAdvisorSettingsPatch({ fallbackModel: "" })).toEqual({ ok: true, patch: { fallbackModel: "" } });
  for (const value of [null, 3, "x".repeat(201)]) {
    expect(parseAdvisorSettingsPatch({ fallbackModel: value })).toMatchObject({ ok: false, code: "invalid_fallback_model" });
  }
  const bodies: unknown[] = [];
  const deps = { baseUrl: "http://proxy.test", fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ settings: {} });
  }) as typeof fetch };
  expect(await handleAdvisorCommand(["set", "--fallback-model", "gpt-6-astra", "--json"], deps)).toBe(0);
  expect(await handleAdvisorCommand(["set", "--fallback-model", "", "--json"], deps)).toBe(0);
  expect(bodies).toEqual([{ fallbackModel: "gpt-6-astra" }, { fallbackModel: "" }]);
});
