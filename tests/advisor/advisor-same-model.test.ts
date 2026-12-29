import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runExternalAdvisorConsult } from "../../src/advisor/external-consult";
import { createAdvisorRuntimePlan } from "../../src/advisor/runtime";
import { createAdvisorActivityStore } from "../../src/advisor/activity";
import { createAdvisorPreflightLedger } from "../../src/advisor/state";
import { createAdvisorTaskBudget } from "../../src/advisor/budget";
import {
  advisorModelMatchesWorker,
  resolveAdvisorSettings,
  resolveEffectiveAdvisorModel,
} from "../../src/advisor/settings";
import { parseAdvisorSettingsPatch } from "../../src/server/management/advisor-routes";
import { aliasForNative, aliasForRoute, legacyAliasForRoute } from "../../src/claude/alias";
import { buildDesktop3pRegistry, desktop3pAlias, legacyDesktop3pAlias } from "../../src/claude/desktop-3p";
import { resolveAdvisorModelForReportedWorker } from "../../src/server/advisor-destination";
import { handleAdvisorCommand } from "../../src/cli/advisor";
import { parseRequest } from "../../src/responses/parser";
import { previewRouteModel } from "../../src/router";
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

function plan(cfg: OcxConfig, activities = createAdvisorActivityStore(), worker = opus) {
  return createAdvisorRuntimePlan({
    config: cfg,
    workerIdentity: `${worker.modelId} (provider ${worker.providerName})`,
    workerModelId: worker.modelId,
    workerProviderName: worker.providerName,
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

function routedConfig(advisor: Record<string, unknown>): OcxConfig {
  return {
    ...config(advisor),
    defaultProvider: "custom",
    providers: {
      custom: { adapter: "openai-chat", baseUrl: "https://custom.invalid", apiKey: "fixture", models: ["foo", "bar", "baz"] },
      other: { adapter: "openai-chat", baseUrl: "https://other.invalid", apiKey: "fixture", models: ["foo"] },
    },
  };
}

test.each(["combo", "policy", "other-provider"])("a %s selector equal to the worker id still consults its routed destination", async kind => {
  const cfg = routedConfig({ model: "foo" });
  if (kind === "combo") cfg.combos = { expert: { alias: "foo", targets: [{ provider: "custom", model: "bar" }] } };
  if (kind === "policy") cfg.routingProfiles = { expert: { alias: "foo", candidates: [{ provider: "custom", model: "bar" }] } };
  if (kind === "other-provider") cfg.providers = { other: cfg.providers.other!, custom: cfg.providers.custom! };
  const destination = previewRouteModel(cfg, "foo");
  if (kind === "other-provider") expect(destination.providerName).toBe("other");
  else expect(destination.routeKind).toBe(kind);
  const models = loopback();
  for (const advisor of [{ model: "foo" }, { model: "custom/foo", fallbackModel: "foo" }]) {
    cfg.advisor = { ...cfg.advisor, ...advisor };
    const runtime = plan(cfg, undefined, { providerName: "custom", modelId: "foo" });
    expect(runtime).not.toBeNull();
    expect((await runtime!.consult(parsed(), "manual", "Check the design")).ok).toBe(true);
  }
  expect(models).toEqual(["foo", "foo"]);
});

test("resolved aliases to the worker select the fallback or skip when the fallback is also the worker", async () => {
  const cfg = routedConfig({ model: "expert", fallbackModel: "custom/bar" });
  cfg.providers.custom!.modelAliases = { foo: "expert" };
  expect(previewRouteModel(cfg, "expert")).toMatchObject({ providerName: "custom", modelId: "foo" });
  const worker = { providerName: "custom", modelId: "foo" };
  const models = loopback();
  expect((await plan(cfg, undefined, worker)!.consult(parsed(), "manual", "Check this")).ok).toBe(true);
  expect(models).toEqual(["custom/bar"]);
  cfg.advisor = { ...cfg.advisor, model: "custom/foo", fallbackModel: "expert" };
  expect(plan(cfg, undefined, worker)).toBeNull();
});

test("a fallback failure pauses that model without suppressing the primary on another worker", async () => {
  const cfg = routedConfig({ model: "custom/foo", fallbackModel: "custom/bar", policy: "preflight" });
  const models: string[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const model = (JSON.parse(String(init?.body)) as { model: string }).model;
    models.push(model);
    return model === "custom/bar"
      ? new Response(null, { status: 429 })
      : Response.json({ choices: [{ message: { content: "independent advice" } }] });
  }) as typeof fetch;
  const make = (modelId: string) => plan(cfg, undefined, { providerName: "custom", modelId })!;
  const fallback = make("foo");
  expect((await fallback.consult(parsed(), "manual", "Check this")).blocked).toBe("cooldown");
  expect(fallback.coolingDown(parsed())).toBe(true);
  expect((await make("foo").consult(parsed(), "manual", "Retry this")).blocked).toBe("cooldown");
  const primary = make("baz");
  expect(primary.coolingDown(parsed())).toBe(false);
  const oriented = parseRequest({ model: "custom/baz", input: [
    { role: "user", content: "Review this change" },
    { type: "function_call", call_id: "read", name: "shell", arguments: "{}" },
    { type: "function_call_output", call_id: "read", output: "read complete" },
  ] });
  oriented._codexOwnThreadId = "same-model-thread";
  expect(await primary.preflightInject(oriented)).toBe(true);
  expect((await make("baz").consult(parsed(), "manual", "Check this")).ok).toBe(true);
  expect(models).toEqual(["custom/bar", "custom/foo", "custom/foo"]);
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

test("a fallback consultation that spends the last task allowance withdraws the Advisor for that task", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ocx-advisor-fallback-budget-"));
  try {
    const budget = createAdvisorTaskBudget(join(dir, "advisor-budget.sqlite"));
    const models = loopback();
    const activities = createAdvisorActivityStore();
    const cfg = config({ model: "anthropic/claude-opus-5-5", fallbackModel: "gpt-6-astra", policy: "adaptive", maxConsultationsPerTask: 1 });
    const make = () => createAdvisorRuntimePlan({
      config: cfg, workerIdentity: "claude-opus-5-5 (provider anthropic)", workerModelId: opus.modelId,
      workerProviderName: opus.providerName, ledger: createAdvisorPreflightLedger(), activities, budget,
      baseUrlOverride: "http://advisor.test",
    })!;
    const first = make();
    expect(first.coolingDown(parsed())).toBe(false);
    expect((await first.consult(parsed(), "manual", "Is this design sound?")).ok).toBe(true);
    // The fallback took the only allowance, so the same plan and a later worker request withdraw the tool.
    expect(first.coolingDown(parsed())).toBe(true);
    const later = make();
    expect(later.coolingDown(parsed())).toBe(true);
    const refused = await later.consult(parsed(), "manual", "Anything else?");
    expect(refused.blocked).toBe("budget");
    expect(models).toEqual(["gpt-6-astra"]);
    // Newest first: the refusal and the consultation both name the effective fallback model.
    expect(activities.snapshot().map(entry => [entry.advisorModel, entry.status])).toEqual([
      ["gpt-6-astra", "blocked"],
      ["gpt-6-astra", "ok"],
    ]);
    // Switching the live policy to manual makes the same plan offer the Advisor again.
    cfg.advisor = { ...cfg.advisor!, policy: "manual" };
    expect(later.coolingDown(parsed())).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("a worker that only reports its model, through MCP or the CLI", () => {
  const routes = {
    anthropic: { adapter: "anthropic", baseUrl: "https://api.anthropic.com" },
    openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" },
  };
  const consult = async (workerModel: string | undefined, advisor: Record<string, unknown> = {}) => {
    const cfg = config({ model: "anthropic/claude-opus-5-5", fallbackModel: "gpt-6-astra", ...advisor });
    cfg.providers = routes as unknown as OcxConfig["providers"];
    const asked: string[] = [];
    const { status, body } = await runExternalAdvisorConsult(cfg, { question: "Is this right?", waitMs: 1_000, ...(workerModel === undefined ? {} : { workerModel }) }, {
      consultFn: async ({ advisorModel }) => {
        asked.push(advisorModel);
        return { ok: true, advice: "Yes.", advisorModel, durationMs: 1 };
      },
    });
    expect(status).toBe(200);
    const { advisor_result: result } = JSON.parse(String(body.content)) as { advisor_result: { model: string; note?: string } };
    expect([asked, body.advisorModel, result.model]).toEqual([[asked[0]!], asked[0]!, asked[0]!]);
    return { asked: asked[0]!, note: result.note, same: body.sameModelAsWorker };
  };

  test.each(["claude-opus-5-5", "anthropic/claude-opus-5-5", " Claude-Opus-5-5 ", "claude-opus-5-5[1m]", "bedrock/claude-opus-5-5"])("%p asks the fallback", async worker => {
    expect(await consult(worker)).toEqual({ asked: "gpt-6-astra", note: undefined, same: undefined });
  });

  test.each([undefined, "", "claude-sonnet-5-5", "gpt-6-astra", "opus"])("%p asks the primary", async worker => {
    expect(await consult(worker)).toEqual({ asked: "anthropic/claude-opus-5-5", note: undefined, same: undefined });
  });

  test.each(["", "claude-opus-5-5", "anthropic/claude-opus-5-5"])("without a different fallback (%p) the primary answers and says what that is worth", async fallbackModel => {
    expect(await consult("claude-opus-5-5", { fallbackModel })).toEqual({
      asked: "anthropic/claude-opus-5-5", note: expect.stringContaining("no independent second opinion"), same: true,
    });
  });

  test("a combo or policy counts as a different model, also under the worker's name", async () => {
    const cfg = config({ model: "combo/mine", fallbackModel: "gpt-6-astra" });
    cfg.providers = routes as unknown as OcxConfig["providers"];
    cfg.combos = { mine: { strategy: "failover", targets: [{ provider: "anthropic", model: "claude-opus-5-5" }] } } as unknown as OcxConfig["combos"];
    expect(resolveAdvisorModelForReportedWorker("claude-opus-5-5", cfg, { model: "combo/mine", fallbackModel: "gpt-6-astra" })).toEqual({ model: "combo/mine", sameModel: false });
    expect(resolveAdvisorModelForReportedWorker("combo/mine", cfg, { model: "combo/mine", fallbackModel: "gpt-6-astra" })).toEqual({ model: "combo/mine", sameModel: false });
  });

  test.each([
    ["with a usable target", false],
    ["while no target can be used", true],
  ])("a combo or policy names no model, %s", (_name, disabled) => {
    const cfg = config({});
    cfg.providers = {
      ...routes, custom: { adapter: "openai-chat", baseUrl: "https://example.test/v1", models: ["mine", "claude-opus-5-5"] },
      target: { adapter: "openai-chat", baseUrl: "https://example.test/v1", models: ["m"], disabled },
    } as unknown as OcxConfig["providers"];
    cfg.combos = { mine: { strategy: "failover", targets: [{ provider: "target", model: "m" }] }, named: { alias: "claude-opus-5-5", strategy: "failover", targets: [{ provider: "target", model: "m" }] } } as unknown as OcxConfig["combos"];
    cfg.routingProfiles = { mine: { candidates: [{ provider: "target", model: "m" }] } } as unknown as OcxConfig["routingProfiles"];
    const ask = (reported: string, model: string) => resolveAdvisorModelForReportedWorker(reported, cfg, { model, fallbackModel: "gpt-6-astra" });
    for (const selector of ["combo/mine", "policy/mine", "policy/missing"]) {
      expect(ask("mine", selector)).toEqual({ model: selector, sameModel: false });
      for (const reported of [selector, `${selector}[1m]`, aliasForRoute(...selector.split("/") as [string, string])!]) {
        expect(ask(reported, "custom/mine")).toEqual({ model: "custom/mine", sameModel: false });
      }
    }
    // The client may mean the model itself and not the combo that has its name here.
    expect(ask("claude-opus-5-5", "custom/claude-opus-5-5").model).toBe("gpt-6-astra");
    // As Advisor model that name is the combo, but the fast variant of the model is none.
    expect(ask("custom/claude-opus-5-5", "claude-opus-5-5")).toEqual({ model: "claude-opus-5-5", sameModel: false });
    expect(ask("custom/claude-opus-5-5", "claude-opus-5-5--fast").model).toBe("gpt-6-astra");
  });

  test.each([
    ["with the list of Desktop names", true],
    ["while that list is missing", false],
  ])("every name a worker can report for a model matches every selector of it in the settings, %s", (_name, listed) => {
    const cfg = config({});
    const custom = { adapter: "openai-chat", baseUrl: "https://example.test/v1", models: ["claude-opus-5-5", "vendor/large~1"], modelAliases: { "claude-opus-5-5": "quick" } };
    cfg.providers = { ...routes, custom, second: { ...custom, modelAliases: { "claude-opus-5-5--fast": "swift", "claude-opus-5-5--persistent": "steady" } } } as unknown as OcxConfig["providers"];
    const asked = (reported: string, model: string) => resolveAdvisorModelForReportedWorker(reported, cfg, { model, fallbackModel: "other/expert" }).model;
    const forms = (names: (string | null)[]) => names.flatMap(name => ["", "--fast", "--persistent"].flatMap(variant => ["", "[1m]"].map(mark => `${name}${variant}${mark}`)));
    const generated = (provider: string, id: string) => [aliasForRoute(provider, id), legacyAliasForRoute(provider, id), desktop3pAlias(provider, id), legacyDesktop3pAlias(provider, id)];
    if (listed) buildDesktop3pRegistry(["gpt-6-astra"], [{ provider: "custom", id: "claude-opus-5-5" }, { provider: "second", id: "claude-opus-5-5" }]);
    else buildDesktop3pRegistry([], []);
    try {
      for (const { model, reported } of [
        { model: ["custom/claude-opus-5-5", "custom/quick", "second/swift", "second/steady"], reported: ["claude-opus-5-5", "elsewhere/claude-opus-5-5", ...generated("custom", "claude-opus-5-5"), ...generated("second", "claude-opus-5-5")] },
        { model: ["custom/vendor/large~1"], reported: [aliasForRoute("custom", "vendor/large~1"), desktop3pAlias("custom", "vendor/large~1")] },
        { model: ["gpt-6-astra", "openai/gpt-6-astra"], reported: [aliasForNative("gpt-6-astra"), desktop3pAlias("native", "gpt-6-astra")] },
      ]) {
        const missed = forms(model).flatMap(primary => forms([...model, ...reported]).filter(name => asked(name, primary) !== "other/expert").map(name => `${name} for ${primary}`));
        expect(missed).toEqual([]);
        // They stand for that model only.
        expect(forms([...model, ...reported]).filter(name => asked(name, "custom/different") !== "custom/different")).toEqual([]);
      }
    } finally {
      buildDesktop3pRegistry([], []);
    }
  });

  test("a Claude model with another destination in modelMap counts as both", () => {
    const cfg = config({});
    cfg.providers = routes as unknown as OcxConfig["providers"];
    cfg.claudeCode = { modelMap: { "claude-sonnet-5-5": "openai/gpt-6-astra", "claude-sonnet-5-5-20261001": "openai/gpt-6-dated", "claude-haiku-5-5": "" } };
    const asked = (reported: string, model: string) => resolveAdvisorModelForReportedWorker(reported, cfg, { model, fallbackModel: "other/expert" }).model;
    for (const name of ["claude-sonnet-5-5", "claude-sonnet-5-5[1m]", "claude-sonnet-5-5-20260901"]) expect([name, asked(name, "gpt-6-astra")]).toEqual([name, "other/expert"]);
    expect(asked("claude-sonnet-5-5", "anthropic/claude-sonnet-5-5")).toBe("other/expert");
    // An entry for the dated name comes first.
    expect([asked("claude-sonnet-5-5-20261001", "gpt-6-dated"), asked("claude-sonnet-5-5-20261001", "gpt-6-astra")]).toEqual(["other/expert", "gpt-6-astra"]);
    for (const name of ["claude-haiku-5-5", "claude-opus-5-5", "constructor"]) expect([name, asked(name, "gpt-6-astra")]).toEqual([name, "gpt-6-astra"]);
  });

  test("the command prints the warning beside the advice, with and without --json", async () => {
    const printed = async (body: Record<string, unknown>, ...flags: string[]) => {
      const log = spyOn(console, "log").mockImplementation(() => {});
      try {
        expect(await handleAdvisorCommand(["consult", "--question", "Right?", ...flags], {
          baseUrl: "http://127.0.0.1:14599",
          fetchImpl: (async () => Response.json({ ok: true, status: "completed", advisorModel: "expert", advice: "Yes.", ...body })) as unknown as typeof fetch,
        })).toBe(0);
        return log.mock.calls.flat().join("\n");
      } finally {
        log.mockRestore();
      }
    };
    const text = await printed({ sameModelAsWorker: true });
    expect(text).toContain("Yes.");
    expect(text).toContain("no independent second opinion");
    expect(await printed({ sameModelAsWorker: true }, "--json")).toContain('"sameModelAsWorker": true');
    expect(await printed({})).not.toContain("independent");
  });

  test("a name that is an alias here counts as itself and as its destination", () => {
    const cfg = config({});
    const provider = (alias: string, models: string[]) => ({ adapter: "openai-chat", baseUrl: "https://example.test/v1", models, modelAliases: { "claude-opus-5-5": alias } });
    cfg.providers = { fast: provider("quick", ["claude-opus-5-5"]), odd: provider("claude-sonnet-5-5", ["claude-opus-5-5"]), custom: provider("", ["external-client", "claude-sonnet-5-5"]) } as unknown as OcxConfig["providers"];
    const settings = { model: "fast/claude-opus-5-5", fallbackModel: "gpt-6-astra" };
    expect(resolveAdvisorModelForReportedWorker("fast/quick", cfg, settings)).toEqual({ model: "gpt-6-astra", sameModel: false });
    // Whether the client reaches Sonnet itself or Opus through this proxy is unknown, so neither counts as independent.
    expect(resolveAdvisorModelForReportedWorker("odd/claude-sonnet-5-5", cfg, { ...settings, fallbackModel: "custom/claude-sonnet-5-5" }))
      .toEqual({ model: settings.model, sameModel: true });
    // A missing name is no name, whatever the logs call it.
    expect(resolveAdvisorModelForReportedWorker("", cfg, { ...settings, model: "custom/external-client" })).toEqual({ model: "custom/external-client", sameModel: false });
  });

  test("the answer that is still under way names the model that was asked", async () => {
    const cfg = config({ model: "anthropic/claude-opus-5-5", fallbackModel: "gpt-6-astra" });
    const { status, body } = await runExternalAdvisorConsult(cfg, { question: "Slow?", waitMs: 0, workerModel: "claude-opus-5-5" }, { consultFn: () => new Promise(() => {}) });
    expect([status, body.advisorModel]).toEqual([202, "gpt-6-astra"]);
  });
});
