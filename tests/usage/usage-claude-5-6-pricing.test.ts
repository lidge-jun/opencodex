import { describe, expect, test } from "bun:test";
import { cursorFastPriceMultiplier, EXPECTED_PRICE_OVERLAYS, PRIORITY_PRICING_RULES } from "../../src/usage/expected-prices";
import { resolveMatchedPrice } from "../../src/usage/cost";

const OPUS = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
const SONNET = { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };

function overlay(provider: string, modelId: string) {
  return EXPECTED_PRICE_OVERLAYS.find(row => row.provider === provider && row.modelId === modelId);
}

describe("Claude 5.6 expected pricing", () => {
  test("Anthropic, API-key, Cursor, Venice and Devin overlays cover both models", () => {
    for (const [modelId, cost4] of [["claude-opus-5-6", OPUS], ["claude-sonnet-5-6", SONNET]] as const) {
      for (const provider of ["anthropic", "anthropic-apikey", "cursor"]) {
        expect(overlay(provider, modelId), `${provider}/${modelId}`).toMatchObject({ cost4, status: "verified" });
        expect(resolveMatchedPrice(provider, modelId)?.cost4, `${provider}/${modelId}`).toEqual(cost4);
      }
      expect(overlay("venice", modelId), `venice/${modelId}`).toMatchObject({ cost4, status: "verified" });
      expect(resolveMatchedPrice("venice", modelId)?.cost4).toEqual(cost4);
      for (const provider of ["devin", "devin-cli"]) {
        expect(overlay(provider, modelId), `${provider}/${modelId}`).toMatchObject({ cost4, status: "verified-derived" });
        expect(overlay(provider, modelId)?.source).toContain("Devin's live catalog and modelCostData table do not list");
      }
    }
  });

  test("official cache reads are 0.05x input", () => {
    expect(OPUS.cacheRead / OPUS.input).toBe(0.05);
    expect(SONNET.cacheRead / SONNET.input).toBe(0.05);
    for (const provider of ["anthropic", "anthropic-apikey", "cursor", "venice"]) {
      for (const modelId of ["claude-opus-5-6", "claude-sonnet-5-6"]) {
        const row = overlay(provider, modelId)!;
        expect(row.cost4.cacheRead / row.cost4.input, `${provider}/${modelId}`).toBe(0.05);
      }
    }
  });

  test("Cursor Opus 5.6 Fast is 2x, while Sonnet and Anthropic Opus have no Fast price", () => {
    expect(cursorFastPriceMultiplier("cursor", "claude-opus-5-6-high-fast")).toBe(2);
    expect(resolveMatchedPrice("cursor", "claude-opus-5-6-high-fast")?.cost4).toEqual({
      input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10,
    });
    expect(resolveMatchedPrice("cursor", "claude-opus-5-6-thinking-high-fast")).toBeNull();
    expect(resolveMatchedPrice("cursor", "claude-sonnet-5-6-high-fast")).toBeNull();
    for (const provider of ["anthropic", "anthropic-apikey"]) {
      expect(PRIORITY_PRICING_RULES.some(row => row.provider === provider && row.modelId === "claude-opus-5-6")).toBe(false);
      expect(resolveMatchedPrice(provider, "claude-opus-5-6-fast")).toBeNull();
    }
  });

  test("5.6 is not registered as a Google Antigravity overlay", () => {
    expect(EXPECTED_PRICE_OVERLAYS.some(row => row.provider === "google-antigravity" && row.modelId.includes("5-6"))).toBe(false);
  });
});
