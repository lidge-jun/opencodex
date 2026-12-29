import { expect, test } from "bun:test";
import { applyProviderConfigHints } from "../../src/codex/catalog/model-hints";
import { deriveEntry } from "../../src/codex/catalog/derive-entry";
import { upstreamNativeEntry } from "../../src/codex/catalog/metadata";
import { clampCatalogModelsToObservedCodexSupport, clampEntryToCodexSupportedEfforts, supportedCodexReasoningEffortsFromObservedCatalog, versionForPersistentCatalogClamp } from "../../src/codex/catalog/effort";
import { macCodexAppBundles } from "../../src/codex/mac-app-bundle";
import { handleModelRoutes } from "../../src/server/management/model-routes";
import type { OcxConfig } from "../../src/types";

function row(id: string, opted: boolean) {
  const provider = { adapter: "openai-chat" as const, modelReasoningEfforts: opted ? { [id]: ["low", "high", "persistent"] } : {} };
  const model = applyProviderConfigHints("example", provider, { provider: "example", id });
  return deriveEntry(upstreamNativeEntry("gpt-6.3-astra"), `example/${id}`, "Example", 1, model);
}

test("routed Persistent needs explicit opt-in and a pinned native budget", () => {
  const opted = row("gpt-6.3-astra", true);
  const ordinary = row("gpt-6.3-astra", false);
  const unknown = row("unknown-model", true);
  expect(opted.supported_reasoning_levels?.map(level => level.effort)).toContain("persistent");
  expect(Object.keys(opted.model_messages as object).sort()).toEqual(["persistent_instructions", "persistent_turn_budget"]);
  expect(opted.default_reasoning_level).not.toBe("persistent");
  expect(opted.supports_reasoning_effort_updates).toBeUndefined();
  for (const entry of [ordinary, unknown]) expect(entry.supported_reasoning_levels?.map(level => level.effort)).not.toContain("persistent");
  clampEntryToCodexSupportedEfforts(opted, new Set(["low", "high"]));
  expect(opted.supported_reasoning_levels?.map(level => level.effort)).not.toContain("persistent");
});

test("macOS bundle candidates include system and user Codex apps in order", () => {
  expect(macCodexAppBundles({ env: { HOME: "/Users/test" } })).toEqual([
    "/Applications/ChatGPT.app", "/Applications/Codex.app",
    "/Users/test/Applications/ChatGPT.app", "/Users/test/Applications/Codex.app",
  ]);
});

test("per-model settings save Persistent without making it the default", async () => {
  const config: OcxConfig = { port: 10100, defaultProvider: "example", modelCacheTtlMs: 60_000,
    providers: { example: { adapter: "openai-chat", baseUrl: "https://example.invalid/v1", liveModels: false, models: ["gpt-6.3-astra"] } } };
  const url = new URL("http://127.0.0.1:10100/api/model-settings");
  let saved: OcxConfig | undefined;
  const response = await handleModelRoutes({ version: "test", url, config,
    req: new Request(url, { method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "example", modelId: "gpt-6.3-astra", reasoningEfforts: ["high", "persistent", "low"] }) }),
    deps: { saveConfigPreservingClaudeCode: value => { saved = structuredClone(value); } },
    convergeCodexCatalog: async () => ({ status: "committed", changed: true, degraded: false, notices: [] }) as never,
    syncClaudeAgentDefsBestEffort: async () => {},
  });
  expect(response?.status).toBe(200);
  expect(saved?.providers.example?.modelReasoningEfforts?.["gpt-6.3-astra"]).toEqual(["low", "high", "persistent"]);
});

test("a newer desktop bundle keeps opted-in Persistent when the configured CLI predates it", () => {
  const olderLadder = { models: [{ slug: "gpt-6.2-sol", supported_reasoning_levels: [{ effort: "medium" }] }] };
  const keptVersion = versionForPersistentCatalogClamp("0.173.0", "0.180.0-alpha.5.1");
  const kept = supportedCodexReasoningEffortsFromObservedCatalog(olderLadder, keptVersion)!;
  const entry = row("gpt-6.3-astra", true);
  clampCatalogModelsToObservedCodexSupport([entry], kept, keptVersion);
  expect(entry.supported_reasoning_levels?.map(level => level.effort)).toContain("persistent");
  const oldVersion = versionForPersistentCatalogClamp("0.173.0", null);
  const old = supportedCodexReasoningEffortsFromObservedCatalog(olderLadder, oldVersion)!;
  const stripped = row("gpt-6.3-astra", true);
  clampCatalogModelsToObservedCodexSupport([stripped], old, oldVersion);
  expect(stripped.supported_reasoning_levels?.map(level => level.effort)).not.toContain("persistent");
});
