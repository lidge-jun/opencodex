import { expect } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { comboConfigIssues, comboDependsOnProvider, getCombo, lexicalDecisionModelBase } from "../../src/combos/types";
import { isDecisionModelQuotaExhausted } from "../../src/task-delegation-combo/combo-agy-delegation";
import { getConfigPath, loadConfig, readConfigDiagnostics, saveConfig } from "../../src/config";
import { configSchema } from "../../src/config/schema/config-schema";
import { comboDependsOnProviderRoute, decisionModelProviderPatchError, decisionModelRouteError, normalizeDecisionModelSelector } from "../../src/server/management/decision-model-validation";
import { handleManagementAPI } from "../../src/server/management-api";
import type { OcxComboConfig, OcxConfig } from "../../src/types";
import { catalogConvergenceFactory } from "../helpers/catalog-convergence";
import { ManagementRequest } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const targets = [{ provider: "a", model: "m1" }];

function config(combos?: OcxConfig["combos"]): OcxConfig {
return { port: 10100, defaultProvider: "a", providers: {
  a: { adapter: "openai-chat", baseUrl: "https://a.example/v1", apiKey: "ka", models: ["m1"] },
  b: { adapter: "openai-chat", baseUrl: "https://b.example/v1", apiKey: "kb", models: ["m2"] },
  decision: { adapter: "jev-decision", baseUrl: "https://decision.example/v1/systemone", defaultModel: "tev1", liveModels: false },
}, ...(combos ? { combos } : {}) };
}

async function withHome(run: () => Promise<void>): Promise<void> {
const oldHome = process.env.OPENCODEX_HOME;
const oldClaude = process.env.CLAUDE_CONFIG_DIR;
const dir = mkdtempSync(join(tmpdir(), "ocx-jev-model-config-"));
process.env.OPENCODEX_HOME = dir;
process.env.CLAUDE_CONFIG_DIR = join(dir, "claude");
try { await run(); } finally {
  if (oldHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = oldHome;
  if (oldClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = oldClaude;
  removeTreeWithRetry(dir);
}
}

async function api(cfg: OcxConfig, method: string, path = "/api/combos", body?: unknown): Promise<Response> {
const req = new ManagementRequest(`http://localhost${path}`, {
  method, headers: body === undefined ? undefined : { "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});
const response = await handleManagementAPI(req, new URL(req.url), cfg, {
  createManagementConvergeCodex: catalogConvergenceFactory(async () => {}),
});
expect(response).not.toBeNull();
return response!;
}

const put = (cfg: OcxConfig, id: string, combo: unknown, renameFrom?: string) =>
api(cfg, "PUT", "/api/combos", { id, combo, ...(renameFrom ? { renameFrom } : {}) });

function assertDecisionComboKeepsHealthyMembersAndSkipsExhaustedOnes() {
  const first = { provider: "a", model: "m1" }, second = { provider: "b", model: "m2" };
  const cfg = config({ decider: { strategy: "failover", targets: [first, second] } });
  let secondUsage = 92;
  const deps = {
    isDestinationQuotaExhausted: () => false,
    readQuotaSignal: (_config: OcxConfig, provider: string) => ({ tier: "nearly_exhausted", usedPercent: provider === "a" ? 97 : secondUsage }),
  };
  expect(isDecisionModelQuotaExhausted(cfg, "combo/decider", 0, deps)).toBe(false);
  expect([first, second].filter(target => !isDecisionModelQuotaExhausted(cfg, target, 0, deps))).toEqual([second]);
  secondUsage = 95;
  expect(isDecisionModelQuotaExhausted(cfg, "combo/decider", 0, deps)).toBe(true);
}

function assertDecisionQuotaUsesTheRequestedProviderAliasForExternalSnapshots() {
  const cfg = config();
  cfg.providers.a!.alias = "alias-a";
  const deps = {
    isDestinationQuotaExhausted: () => false,
    readQuotaSignal: () => ({ tier: "unknown" }),
    externalSnapshot: {
      "alias-a": { exhausted: true, usedPercent: 99, source: "disk_cache" as const },
      a: { exhausted: false, usedPercent: 10, source: "disk_cache" as const },
    },
  };
  expect(isDecisionModelQuotaExhausted(cfg, "alias-a/m1", 0, deps)).toBe(true);
  expect(isDecisionModelQuotaExhausted(cfg, { provider: "alias-a", model: "m1" }, 0, deps)).toBe(true);
  expect(isDecisionModelQuotaExhausted(cfg, "a/m1", 0, deps)).toBe(false);
}

function assertValidatesShapeStrategyAndMutuallyExclusiveSelectors() {
  const cfg = config();
  for (const decisionModel of ["", " ", 1, false, "x".repeat(513)]) {
    expect(comboConfigIssues("auto", { strategy: "jev", targets, decisionModel }, cfg.providers)
      .some(issue => issue.path[0] === "decisionModel")).toBe(true);
  }
  expect(comboConfigIssues("auto", { strategy: "failover", targets, decisionModel: "a/m1" }, cfg.providers))
    .toContainEqual({ path: ["decisionModel"], message: 'decisionModel is only valid with strategy "jev"' });
  expect(comboConfigIssues("auto", { strategy: "jev", targets, decisionModel: "a/m1", decisionProvider: "jev" }, cfg.providers))
    .toContainEqual({ path: ["decisionModel"], message: "decisionModel cannot coexist with decisionProvider" });
  expect(comboConfigIssues("auto", { strategy: "jev", targets, decisionModel: "a/m1", decisionProvider: null }, cfg.providers)).toEqual([]);
  expect(comboConfigIssues("auto", { strategy: "jev", targets, decisionModel: null }, cfg.providers)).toEqual([]);
  expect(comboConfigIssues("auto", { strategy: "jev", targets, decisionModel: "x".repeat(512) }, cfg.providers)).toEqual([]);
}

function assertResolvesSelfAndJEVAliasesInTheInjectedProspectiveMap() {
  const cfg = config({
    auto: { strategy: "jev", alias: "judge", targets },
    other: { strategy: "jev", alias: "other-judge", targets },
    ordinary: { strategy: "failover", alias: "ordinary-judge", targets },
  });
  for (const decisionModel of ["combo/auto", "judge", "judge--fast", "other-judge", "other-judge--fast"]) {
    const issues = comboConfigIssues("auto", { strategy: "jev", targets, decisionModel }, cfg.providers, {
      combos: cfg.combos, normalizeDecisionModel: model => normalizeDecisionModelSelector(cfg, model),
    });
    expect(issues.some(issue => issue.path[0] === "decisionModel")).toBe(true);
    expect(issues[0]?.message).toContain(decisionModel.startsWith("other") ? 'combo "other"' : 'combo "auto"');
  }
  expect(comboConfigIssues("auto", { strategy: "jev", targets, decisionModel: "ordinary-judge" }, cfg.providers, { combos: cfg.combos })).toEqual([]);
  expect(comboConfigIssues("auto", { strategy: "jev", targets, decisionModel: "judge--fast" }, cfg.providers, { combos: cfg.combos })).toEqual([]);
}

function assertNormalizationTrimsDecisionModelAndKeepsExplicitClearsSparse() {
  const cfg = config({ auto: { strategy: "jev", targets, decisionModel: "  b/m2  " }, plain: { strategy: "jev", targets, decisionModel: null } });
  expect(getCombo(cfg, "auto")).toHaveProperty("decisionModel", "b/m2");
  expect(getCombo(cfg, "plain")).not.toHaveProperty("decisionModel");
}

function assertSaveTimePreviewRejectsMissingQualifiedRoutesDisabledRowsAnd() {
  const cfg = config({ ordinary: { targets }, auto: { strategy: "jev", targets } });
  expect(decisionModelRouteError(cfg, "auto", "a/m1")).toBeNull();
  expect(decisionModelRouteError(cfg, "auto", "combo/ordinary")).toBeNull();
  expect(decisionModelRouteError(cfg, undefined, "a/m1")).toBeNull();
  expect(decisionModelRouteError(cfg, undefined, "combo/auto")).toContain("JEV combo");
  expect(decisionModelRouteError(cfg, "auto", "missing/model")).toContain("configured provider");
  expect(decisionModelRouteError(cfg, "auto", "combo/missing")).not.toBeNull();
  expect(decisionModelRouteError(cfg, "auto", "decision/tev1")).not.toBeNull();
  cfg.providers.b!.disabled = true;
  expect(decisionModelRouteError(cfg, "auto", "b/m2")).not.toBeNull();
}

function assertAccountQualifiedOpenAIDecisionModelsIgnoreTheUnrelatedACPDefault() {
  const cfg = config({ auto: { strategy: "jev", targets, decisionModel: "work/gpt-5" } });
  cfg.defaultProvider = "agy";
  cfg.providers.agy = { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp", models: ["gemini-3.8-flash"] };
  cfg.providers.openai = {
    adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", models: ["gpt-5"], authMode: "forward",
  };
  cfg.codexAccountNamespaces = { work: "account-a" };
  expect(configSchema.safeParse(cfg).success).toBe(true);
  expect(decisionModelRouteError(cfg, "auto", "work/gpt-5")).toBeNull();
  cfg.providers.agy!.alias = "work";
  expect(configSchema.safeParse(cfg).success).toBe(true);
  expect(decisionModelRouteError(cfg, "auto", "work/gpt-5")).toBeNull();
  expect(decisionModelProviderPatchError(cfg, "agy", cfg.providers.agy!)).toBeNull();
  expect(decisionModelProviderPatchError(cfg, "agy", { ...cfg.providers.agy!, baseUrl: "https://changed.example/acp" })).toBeNull();
  expect(decisionModelProviderPatchError(cfg, "openai", cfg.providers.agy!)).toContain("agy-acp");
}

function assertRejectsAComboDecisionSelectorWhoseSelectableTargetsIncludeACP() {
  const cfg = config({
    ordinary: { strategy: "round-robin", alias: "ordinary-judge", targets: [
      { provider: "a", model: "m1" },
      { provider: "agy", model: "gemini-3.8-flash" },
    ] },
    auto: { strategy: "jev", targets },
  });
  cfg.providers.agy = { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp", models: ["gemini-3.8-flash"] };
  for (const selector of ["combo/ordinary", "ordinary", "ordinary-judge"]) {
    expect(decisionModelRouteError(cfg, "auto", selector)).toContain("agy-acp");
  }
  cfg.providers.agy.alias = "agent";
  cfg.combos!.ordinary!.targets[1]!.provider = "agent";
  expect(decisionModelRouteError(cfg, "auto", "combo/ordinary")).toContain("agy-acp");
}

async function assertLoadValidationSeesAliasesAndSyntheticSelectorsAcrossTheEntire() {
  await withHome(async () => {
    for (const decisionModel of ["judge", "judge--fast", "judge--high"]) {
      const cfg = { ...config({ auto: { strategy: "jev", alias: "judge", targets, decisionModel } }), cursorEffortRows: true };
      writeFileSync(getConfigPath(), JSON.stringify(cfg));
      const diagnostics = JSON.stringify(readConfigDiagnostics());
      expect(diagnostics).toContain("combos.auto.decisionModel");
      expect(diagnostics).toContain("itself");
    }
  });
}

function assertProviderDependencyCountsTheExactDecisionModelPrefix() {
  const combo: OcxComboConfig = { strategy: "jev", targets, decisionModel: " b/m2--fast " };
  expect(comboDependsOnProvider(combo, "b")).toBe(true);
  expect(comboDependsOnProvider(combo, "bb")).toBe(false);
  expect(comboDependsOnProvider({ ...combo, decisionModel: "jev/model" }, "jev")).toBe(true);
}

function assertProviderDeletionResolvesAnAliasedOrDefaultRoutedDecisionModel() {
  const cfg = config({ auto: { strategy: "jev", targets, decisionModel: "bee/m2" } });
  cfg.providers.b!.alias = "bee";
  const combo = cfg.combos!.auto!;
  expect(comboDependsOnProvider(combo, "b")).toBe(false);
  expect(comboDependsOnProviderRoute(cfg, combo, "b")).toBe(true);
  expect(comboDependsOnProviderRoute(cfg, combo, "a")).toBe(true);
  const unqualified = { ...combo, targets: [{ provider: "b", model: "m2" }], decisionModel: "m1" };
  expect(comboDependsOnProviderRoute(cfg, unqualified, "a")).toBe(true);
  expect(comboDependsOnProviderRoute(cfg, { ...unqualified, decisionModel: "b/m2" }, "a")).toBe(false);
}

function assertTheSchemasStringOnlySelectorStandInStripsFastAnd() {
  expect(lexicalDecisionModelBase("judge--fast", false)).toBe("judge");
  expect(lexicalDecisionModelBase("judge--high", false)).toBe("judge--high");
  expect(lexicalDecisionModelBase("judge--high", true)).toBe("judge");
  expect(lexicalDecisionModelBase("judge--none", true)).toBe("judge--none");
  expect(lexicalDecisionModelBase("judge--turbo", true)).toBe("judge--turbo");
}

function assertAdapterPATCHValidationRecognizesProviderAliasesAndDisabledQualifiedDependencies() {
  const cfg = config({ auto: { strategy: "jev", targets, decisionModel: "bee/m2" } });
  cfg.providers.b!.alias = "bee";
  const candidate = { ...cfg.providers.b!, adapter: "jev-decision" as const };
  expect(decisionModelProviderPatchError(cfg, "b", candidate)).not.toBeNull();
  cfg.providers.b!.disabled = true;
  expect(decisionModelProviderPatchError(cfg, "b", cfg.providers.b!)).toBeNull();
  expect(decisionModelProviderPatchError(cfg, "b", { ...cfg.providers.b!, alias: "bee-updated" })).toBeNull();
  expect(decisionModelProviderPatchError(cfg, "b", candidate)).not.toBeNull();
  expect(decisionModelProviderPatchError(cfg, "decision", cfg.providers.decision!)).toBeNull();
}

function assertProviderPATCHCannotRedirectAnExistingDecisionModelToACP() {
  const cfg = config({ auto: { strategy: "jev", targets, decisionModel: "b/m2" } });
  const candidate = { ...cfg.providers.b!, adapter: "agy-acp" as const, baseUrl: "https://antigravity.example/acp" };
  expect(decisionModelProviderPatchError(cfg, "b", candidate)).toContain("must not route to an agy-acp provider");
  cfg.providers.b!.modelAdapters = { m2: "agy-acp" };
  expect(decisionModelRouteError(cfg, "auto", "b/m2")).toContain("agy-acp");
  const indirect = config({
    ordinary: { strategy: "failover", targets: [{ provider: "a", model: "m1" }, { provider: "bee", model: "m2" }] },
    auto: { strategy: "jev", targets, decisionModel: "combo/ordinary" },
  });
  indirect.providers.b!.alias = "bee";
  expect(decisionModelProviderPatchError(indirect, "b", { ...candidate, alias: "bee" })).toContain("agy-acp");
}

function assertProviderPATCHValidatesANewlyAddedBareDecisionModelCandidate() {
  const cfg = config({ auto: { strategy: "jev", targets, decisionModel: "judge" } });
  cfg.providers.a!.models = ["m1", "judge"];
  const candidate = { ...cfg.providers.b!, adapter: "agy-acp" as const,
    baseUrl: "https://antigravity.example/acp", models: ["m2", "judge"] };
  expect(decisionModelProviderPatchError(cfg, "b", candidate)).toContain("must not route to an agy-acp provider");
}

function assertProviderPATCHValidatesEveryTargetOfAReferencedComboDecisionModel() {
  const cfg = config({
    base: { strategy: "failover", targets: [{ provider: "a", model: "m1" }, { provider: "b", model: "m2" }] },
    auto: { strategy: "jev", targets, decisionModel: "combo/base" },
  });
  const candidate = { ...cfg.providers.b!, adapter: "agy-acp" as const, baseUrl: "https://antigravity.example/acp" };
  expect(decisionModelProviderPatchError(cfg, "b", candidate)).toContain("must not route to an agy-acp provider");
}

function assertMalformedNeighboringIdentityRowsProduceSchemaIssuesWithoutCrashingSelector() {
  const result = configSchema.safeParse({ ...config(), combos: {
    auto: { strategy: "jev", targets, alias: "judge", decisionModel: "judge--fast" }, broken: null,
  }, routingProfiles: { broken: null } });
  expect(result.success).toBe(false);
  if (!result.success) {
    expect(result.error.issues.some(issue => issue.path.join(".") === "combos.auto.decisionModel")).toBe(true);
    expect(result.error.issues.some(issue => issue.path.join(".") === "combos.broken")).toBe(true);
  }
}

async function assertRoundTripPUTGETAndConfigReloadPreserveTheTrimmed() {
  await withHome(async () => {
    const cfg = config();
    saveConfig(cfg);
    expect((await put(cfg, "auto", { strategy: "jev", targets, decisionModel: " b/m2 " })).status).toBe(200);
    expect((await put(cfg, "auto", { strategy: "jev", targets })).status).toBe(200);
    const listed = await (await api(cfg, "GET")).json() as { combos: unknown[] };
    expect(listed.combos).toContainEqual(expect.objectContaining({ id: "auto", decisionModel: "b/m2" }));
    expect(loadConfig().combos?.auto).toHaveProperty("decisionModel", "b/m2");
    expect(JSON.parse(readFileSync(getConfigPath(), "utf8")).combos.auto.decisionModel).toBe("b/m2");
    expect((await put(cfg, "auto", { strategy: "jev", targets, decisionModel: null })).status).toBe(200);
    expect(cfg.combos?.auto).not.toHaveProperty("decisionModel");
  });
}

async function assertExplicitSelectorsReplaceAPreservedOppositeSelectorAndBothExplicit() {
  await withHome(async () => {
    const cfg = config({ auto: { strategy: "jev", targets, decisionProvider: "decision" } });
    saveConfig(cfg);
    expect((await put(cfg, "auto", { strategy: "jev", targets, decisionModel: "b/m2" })).status).toBe(200);
    expect(cfg.combos?.auto).toHaveProperty("decisionModel", "b/m2");
    expect(cfg.combos?.auto).not.toHaveProperty("decisionProvider");
    expect((await put(cfg, "auto", { strategy: "jev", targets, decisionProvider: "decision" })).status).toBe(200);
    expect(cfg.combos?.auto).not.toHaveProperty("decisionModel");
    expect((await put(cfg, "auto", { strategy: "jev", targets, decisionModel: "b/m2", decisionProvider: "decision" })).status).toBe(400);
    expect(cfg.combos?.auto).toHaveProperty("decisionProvider", "decision");
  });
}

async function assertSamePUTAliasesCannotSelfReferenceIncludingFastAndEffort() {
  await withHome(async () => {
    const cfg = { ...config(), cursorEffortRows: true };
    saveConfig(cfg);
    const before = readFileSync(getConfigPath(), "utf8");
    for (const decisionModel of ["judge", "judge--fast", "judge--high", "combo/auto"]) {
      const response = await put(cfg, "auto", { strategy: "jev", alias: "judge", targets, decisionModel });
      expect(response.status).toBe(400);
      expect((await response.json() as { error: string }).error).toContain('combo "auto"');
    }
    expect(cfg.combos).toBeUndefined();
    expect(readFileSync(getConfigPath(), "utf8")).toBe(before);
  });
}

async function assertRejectsAnotherJEVAliasPermitsNonJEVCombosAndBlocks() {
  await withHome(async () => {
    const cfg = config({ ordinary: { strategy: "failover", alias: "judge", targets }, other: { strategy: "jev", alias: "other-judge", targets } });
    saveConfig(cfg);
    expect((await put(cfg, "auto", { strategy: "jev", targets, decisionModel: "other-judge" })).status).toBe(400);
    expect((await put(cfg, "auto", { strategy: "jev", targets, decisionModel: "judge--fast" })).status).toBe(200);
    const before = readFileSync(getConfigPath(), "utf8");
    const response = await put(cfg, "ordinary", { strategy: "jev", alias: "judge", targets });
    expect(response.status).toBe(400);
    expect((await response.json() as { error: string }).error).toContain('combo "auto"');
    expect(cfg.combos?.ordinary?.strategy).toBe("failover");
    expect(readFileSync(getConfigPath(), "utf8")).toBe(before);
  });
}

async function assertRenamesMigrateCanonicalAliasAndSyntheticDecisionReferencesDeleteRefuses() {
  await withHome(async () => {
    const cfg = config({ ordinary: { alias: "judge", targets },
      direct: { strategy: "jev", targets, decisionModel: "combo/ordinary" },
      alias: { strategy: "jev", targets, decisionModel: "judge--fast" },
    });
    saveConfig(cfg);
    expect((await put(cfg, "ordinary2", { alias: "judge2", targets }, "ordinary")).status).toBe(200);
    expect(cfg.combos?.direct?.decisionModel).toBe("combo/ordinary2");
    expect(cfg.combos?.alias?.decisionModel).toBe("judge2--fast");
    const response = await api(cfg, "DELETE", "/api/combos?id=ordinary2");
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "combo_has_dependent_combos", combos: ["direct", "alias"] });
    expect(cfg.combos?.ordinary2).toBeDefined();
    expect(loadConfig().combos?.alias?.decisionModel).toBe("judge2--fast");
  });
}

async function assertAnAliasEditThatMakesAnotherModelReferenceSelfRejects() {
  await withHome(async () => {
    const cfg = config({ auto: { strategy: "jev", targets, decisionModel: "judge" } });
    saveConfig(cfg);
    const response = await put(cfg, "auto", { strategy: "jev", targets, alias: "judge" });
    expect(response.status).toBe(400);
    expect((await response.json() as { error: string }).error).toContain("itself");
    expect(cfg.combos?.auto?.alias).toBeUndefined();
  });
}

async function assertChangingAwayFromJEVDropsPreservedModelAndDeadline() {
  await withHome(async () => {
    const cfg = config({ auto: { strategy: "jev", targets, decisionModel: "b/m2", decisionTimeoutMs: 5000 } });
    saveConfig(cfg);
    expect((await put(cfg, "auto", { strategy: "failover", targets })).status).toBe(200);
    expect(cfg.combos?.auto).not.toHaveProperty("decisionModel");
    expect(cfg.combos?.auto).not.toHaveProperty("decisionTimeoutMs");
  });
}

async function assertUnroutableSavesRejectAndModelProvidersCannotBeDeletedOr() {
  await withHome(async () => {
    const cfg = config();
    saveConfig(cfg);
    for (const decisionModel of ["missing/model", "decision/tev1"]) {
      expect((await put(cfg, "auto", { strategy: "jev", targets, decisionModel })).status).toBe(400);
    }
    expect((await put(cfg, "auto", { strategy: "jev", targets, decisionModel: "b/m2" })).status).toBe(200);
    const removed = await api(cfg, "DELETE", "/api/providers?name=b");
    expect(removed.status).toBe(409);
    expect(await removed.json()).toMatchObject({ code: "provider_has_dependent_combos", combos: ["auto"] });
    const patched = await api(cfg, "PATCH", "/api/providers?name=b", { adapter: "jev-decision" });
    expect(patched.status).toBe(400);
    expect((await patched.json() as { error: string }).error).toContain('combo "auto"');
    expect(cfg.providers.b?.adapter).toBe("openai-chat");
  });
}

export async function assertJevDecisionModels() {
  assertDecisionComboKeepsHealthyMembersAndSkipsExhaustedOnes();
  assertDecisionQuotaUsesTheRequestedProviderAliasForExternalSnapshots();
  assertValidatesShapeStrategyAndMutuallyExclusiveSelectors();
  assertResolvesSelfAndJEVAliasesInTheInjectedProspectiveMap();
  assertNormalizationTrimsDecisionModelAndKeepsExplicitClearsSparse();
  assertSaveTimePreviewRejectsMissingQualifiedRoutesDisabledRowsAnd();
  assertAccountQualifiedOpenAIDecisionModelsIgnoreTheUnrelatedACPDefault();
  assertRejectsAComboDecisionSelectorWhoseSelectableTargetsIncludeACP();
  await assertLoadValidationSeesAliasesAndSyntheticSelectorsAcrossTheEntire();
  assertProviderDependencyCountsTheExactDecisionModelPrefix();
  assertProviderDeletionResolvesAnAliasedOrDefaultRoutedDecisionModel();
  assertTheSchemasStringOnlySelectorStandInStripsFastAnd();
  assertAdapterPATCHValidationRecognizesProviderAliasesAndDisabledQualifiedDependencies();
  assertProviderPATCHCannotRedirectAnExistingDecisionModelToACP();
  assertProviderPATCHValidatesANewlyAddedBareDecisionModelCandidate();
  assertProviderPATCHValidatesEveryTargetOfAReferencedComboDecisionModel();
  assertMalformedNeighboringIdentityRowsProduceSchemaIssuesWithoutCrashingSelector();
  await assertRoundTripPUTGETAndConfigReloadPreserveTheTrimmed();
  await assertExplicitSelectorsReplaceAPreservedOppositeSelectorAndBothExplicit();
  await assertSamePUTAliasesCannotSelfReferenceIncludingFastAndEffort();
  await assertRejectsAnotherJEVAliasPermitsNonJEVCombosAndBlocks();
  await assertRenamesMigrateCanonicalAliasAndSyntheticDecisionReferencesDeleteRefuses();
  await assertAnAliasEditThatMakesAnotherModelReferenceSelfRejects();
  await assertChangingAwayFromJEVDropsPreservedModelAndDeadline();
  await assertUnroutableSavesRejectAndModelProvidersCannotBeDeletedOr();
}
