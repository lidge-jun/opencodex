import { describe, expect, test } from "bun:test";
import { DEVIN_MODEL_CONTEXT_WINDOWS, DEVIN_STATIC_MODELS } from "../../src/adapters/devin/live-models";
import { kiroNativeEffortField, kiroReasoningMode } from "../../src/adapters/kiro/reasoning";
import { providerConfigSeed } from "../../src/providers/derive";
import { getProviderRegistryEntry, PROVIDER_REGISTRY } from "../../src/providers/registry";
import { currentGenDefaultViolations } from "../helpers/current-gen-defaults";
import { resolveWireProtocolOverride } from "../../src/server/adapter-resolve";
import { EXPECTED_PRICE_OVERLAYS } from "../../src/usage/expected-prices";

const SOL61 = "gpt-6.1-sol";
const ASTRA63 = "gpt-6.3-astra";
const INBOUNDS = ["responses", "chat", "anthropic"] as const;

describe("GPT-6.3 Astra preemptive provider rows", () => {
  test("every non-Cursor GPT-6.1 Sol seed also carries GPT-6.3 Astra", () => {
    for (const entry of PROVIDER_REGISTRY) {
      if (entry.id === "cursor") continue;
      for (const id of entry.models ?? []) {
        if (!/gpt-6[.-]1-sol$/.test(id)) continue;
        const expected = id.replace(/gpt-6[.-]1-sol$/, matched => matched.includes(".") ? ASTRA63 : ASTRA63.replaceAll(".", "-"));
        expect(entry.models, `${entry.id}: ${id}`).toContain(expected);
      }
    }
  });

  test.each(["codebuddy", "kiro"])("%s mirrors its own GPT-6.1 Sol metadata", provider => {
    const entry = getProviderRegistryEntry(provider)!;
    expect(entry.models).toContain(ASTRA63);
    for (const field of ["modelContextWindows", "modelMaxOutputTokens", "modelReasoningEfforts",
      "modelDefaultReasoningEfforts", "modelInputModalities"] as const) {
      expect(entry[field]?.[ASTRA63], `${ASTRA63} ${field}`).toEqual(entry[field]?.[SOL61]);
    }
  });

  test("Kiro uses the GPT-6.1 Sol native effort field", () => {
    for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
      expect(kiroNativeEffortField(`kiro/${ASTRA63.replaceAll(".", "-")}-${effort}`, effort)).toBe("reasoning");
      expect(kiroReasoningMode(ASTRA63, effort)).toBe(kiroReasoningMode(SOL61, effort));
    }
  });

  test("Devin seeds dashed uid with the GPT-6.1 Sol window, ladder and derived price", () => {
    const entry = getProviderRegistryEntry("devin")!;
    const model = "gpt-6-3-astra";
    expect(DEVIN_STATIC_MODELS).toContain(model);
    expect(entry.models).toContain(model);
    expect(DEVIN_MODEL_CONTEXT_WINDOWS[model]).toBe(1_000_000);
    expect(entry.modelReasoningEfforts?.[model]).toEqual(entry.modelReasoningEfforts?.["gpt-6-1-sol"]);
    for (const provider of ["devin", "devin-cli"]) {
      const row = EXPECTED_PRICE_OVERLAYS.find(o => o.provider === provider && o.modelId === model);
      expect(row?.status, `${provider} ${model}`).toBe("verified-derived");
    }
  });

  test.each(["github-copilot", "tokenlab"])("%s mirrors GPT-6.1 Sol wire selection", provider => {
    const entry = getProviderRegistryEntry(provider)!;
    const seed = providerConfigSeed(entry);
    expect(entry.models).toContain(ASTRA63);
    for (const inbound of INBOUNDS) {
      expect(resolveWireProtocolOverride(provider, ASTRA63, seed, inbound).adapter)
        .toBe(resolveWireProtocolOverride(provider, SOL61, seed, inbound).adapter);
    }
  });

  test("TokenLab keeps its default and seeds API limits; OpenRouter opts GPT-6.3 Astra into Fast", () => {
    const tokenlab = getProviderRegistryEntry("tokenlab")!;
    const openrouter = getProviderRegistryEntry("openrouter")!;
    expect(tokenlab.defaultModel).toBe("gpt-5.6-terra");
    expect(tokenlab.modelContextWindows?.[ASTRA63]).toBe(1_050_000);
    expect(tokenlab.modelMaxOutputTokens?.[ASTRA63]).toBe(128_000);
    expect(tokenlab.modelInputModalities?.[ASTRA63]).toEqual(["text", "image"]);
    expect(openrouter.modelSupportsServiceTier?.[`openai/${ASTRA63}`]).toBe(true);
  });

  test("a GPT-6.3 Astra default is listed and verified for its preset, and Cursor has no seed", () => {
    // Owner decision 2026-12-22 (tests/helpers/current-gen-defaults.ts).
    expect(currentGenDefaultViolations(PROVIDER_REGISTRY, /gpt-6[.-]3-/)).toEqual([]);
    expect(currentGenDefaultViolations([{ id: "unlisted", defaultModel: ASTRA63, models: [] }], /gpt-6[.-]3-/))
      .toContain(`unlisted: default ${ASTRA63} is not in its model list`);
    expect(getProviderRegistryEntry("cursor")!.models).not.toContain(ASTRA63);
  });
});
