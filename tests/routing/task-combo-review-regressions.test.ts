import { expect, test } from "bun:test";
import { independentJevDecisionProvider } from "../../src/task-delegation-combo/combo-jev-provider";
import { resolveTaskDelegationCombosConfig, taskDelegationCombosConfigError } from "../../src/task-delegation-combo/config";
import { decisionModelProviderPatchError } from "../../src/server/management/decision-model-validation";
import { externalQuotaForDestination, loadExternalGptQuotaSnapshot } from "../../src/task-delegation-combo/gpt-quota";
import { jevDecisionModelOptions } from "../../gui/src/jev-decision-service";
import { safeConfigDTO } from "../../src/server/auth-cors-provider-editor";
import { makeConfig } from "../helpers/task-combo-fixture";

test("GUI decision options honor account namespace precedence over ACP aliases", () => {
  const config = makeConfig(process.cwd());
  config.codexAccountNamespaces = { main: "@main" };
  const dto = safeConfigDTO(config) as { codexAccountNamespaceNames: string[] };
  const providers = [{ name: "openai", adapter: "openai-responses" }, { name: "agy", adapter: "agy-acp", alias: "main" }];
  const combos = [{ id: "ordinary", model: "combo/ordinary", strategy: "failover", targets: [{ provider: "main" }] }];
  expect(jevDecisionModelOptions([], providers, combos)).toEqual([]);
  expect(jevDecisionModelOptions([], providers, combos, undefined, dto.codexAccountNamespaceNames)).toEqual(["combo/ordinary"]);
});

test("canonical JEV accepts environment credentials", () => {
  const config = makeConfig(process.cwd());
  config.providers.jev = { adapter: "jev-decision", baseUrl: "https://example.test" };
  const old = process.env.TYPESAFE_API_KEY;
  try {
    process.env.TYPESAFE_API_KEY = "test-key";
    expect(independentJevDecisionProvider(config)).toBe("jev");
  } finally {
    if (old === undefined) delete process.env.TYPESAFE_API_KEY; else process.env.TYPESAFE_API_KEY = old;
  }
});

test("task combo accepts an account namespace shadowing the built-in ACP name", () => {
  const config = makeConfig(process.cwd());
  delete config.providers["antigravity-acp"];
  config.codexAccountNamespaces = { "antigravity-acp": "@main" };
  config.taskDelegationCombos!.default!.gptTargets = [{ provider: "antigravity-acp", model: "gpt-5" }];
  expect(taskDelegationCombosConfigError(config)).toBeNull();
  expect(Object.keys(resolveTaskDelegationCombosConfig(config.taskDelegationCombos, config))).toEqual(["default"]);
  delete config.codexAccountNamespaces;
  expect(resolveTaskDelegationCombosConfig(config.taskDelegationCombos, config)).toEqual({});
});

test("editing a shadowed ACP alias does not invalidate an exact provider route", () => {
  const config = makeConfig(process.cwd());
  config.providers.openai!.models = ["gpt-5"];
  config.providers.agy = { adapter: "agy-acp", baseUrl: "https://example.test", alias: "openai" };
  config.combos = { chooser: { strategy: "jev", targets: [{ provider: "openai", model: "gpt-5" }], decisionModel: "openai/gpt-5" } };
  expect(decisionModelProviderPatchError(config, "agy", config.providers.agy)).toBeNull();
});

test("scoped quota chooses the healthiest account after combining its windows", async () => {
  const config = makeConfig(process.cwd());
  config.providers.custom = { ...config.providers.openai!, authMode: "oauth" };
  const now = Date.now();
  const observedAt = new Date(now).toISOString();
  const window = (usedPercent: number, scopeModel?: string) => ({ id: "weekly", kind: "weekly" as const, label: "weekly", source: "measured" as const, observedAt, usedPercent, scopeModel });
  const snapshot = await loadExternalGptQuotaSnapshot(config, { configDir: process.env.TEMP, now }, {
    readDiskFile: () => null,
    fetchProxyQuotaPool: async () => ({ schema: "ocx.quota-pool/1", generatedAt: observedAt, providers: [{ provider: "custom", accounts: [
      { provider: "custom", accountRef: "a", state: "available", windows: [window(10), window(90, "family:opus")] },
      { provider: "custom", accountRef: "b", state: "available", windows: [window(10), window(100, "family:opus")] },
    ], pooled: { windows: [window(95, "family:opus")] } }] }),
  });
  expect(externalQuotaForDestination(snapshot!, "custom", config.providers.custom!, undefined, "custom", "claude-opus-4")).toMatchObject({ usedPercent: 90, exhausted: false });
  snapshot!.custom!.accounts![0]!.scoped = {};
  expect(externalQuotaForDestination(snapshot!, "custom", config.providers.custom!, undefined, "custom", "claude-opus-4")?.usedPercent).toBeUndefined();
});
