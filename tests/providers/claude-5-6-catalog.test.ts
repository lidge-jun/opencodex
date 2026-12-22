import { describe, expect, test } from "bun:test";
import { projectStaleModelRosters, STALE_MODEL_ROSTERS } from "../../src/providers/stale-model-roster-migration";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { ANTHROPIC_MODELS } from "../../src/providers/registry/model-seeds";
import type { OcxConfig } from "../../src/types";

const NEW = ["claude-opus-5-6", "claude-sonnet-5-6"];
const rosters = STALE_MODEL_ROSTERS.filter(entry => entry.provider === "claude-cli");
const config = (models: readonly string[], extra: Record<string, unknown> = {}) => ({ providers: { "claude-cli": {
  adapter: "claude-cli", baseUrl: "https://api.anthropic.com", models: [...models],
  defaultModel: "claude-sonnet-5",
  modelContextWindows: { "claude-opus-5-5": 200_000 },
  modelInputModalities: { "claude-opus-5-5": ["text", "image"] },
  ...extra,
} } }) as unknown as OcxConfig;

describe("Claude 5.6 catalog rows", () => {
  test("a preset that only expects 5.6 never defaults to it", () => {
    for (const entry of PROVIDER_REGISTRY) expect(entry.defaultModel ?? "", entry.id).not.toMatch(/(opus|sonnet)[-.]5[-.]6/);
  });

  test("the Anthropic presets seed both models with their limits and leave them out of fast mode", () => {
    for (const id of ["anthropic", "anthropic-apikey"]) {
      const entry = PROVIDER_REGISTRY.find(row => row.id === id)!;
      for (const model of NEW) {
        expect(entry.models).toContain(model);
        expect(entry.modelContextWindows?.[model]).toBe(1_000_000);
        expect(entry.modelSupportsServiceTier?.[model]).toBeUndefined();
      }
      expect(entry.modelSupportsServiceTier?.["claude-opus-5-5"]).toBe(true);
    }
  });
});

describe("saved claude-cli rosters pick up Claude 5.6", () => {
  test("all four shipped rosters are covered", () => expect(rosters).toHaveLength(4));

  test.each(rosters.map((entry, index) => [index, entry] as const))("untouched shipped roster %i is refreshed once", (_index, entry) => {
    const first = projectStaleModelRosters(config(entry.from));
    const row = first.config.providers["claude-cli"]!;
    expect(first.changed).toBe(true);
    expect(row.models).toEqual(ANTHROPIC_MODELS);
    expect(row.defaultModel).toBe("claude-sonnet-5");
    // Saved values win; only the added ids are filled.
    expect(row.modelContextWindows?.["claude-opus-5-5"]).toBe(200_000);
    for (const model of NEW) {
      expect(row.modelContextWindows?.[model]).toBe(1_000_000);
      expect(row.modelInputModalities?.[model]).toEqual(["text", "image"]);
    }
    expect(projectStaleModelRosters(structuredClone(first.config)).changed).toBe(false);
  });

  test("a customized roster and a different destination are left alone", () => {
    for (const saved of [config(["claude-opus-5-5"]), config(rosters[0]!.from, { baseUrl: "https://gateway.example.test" })]) {
      const before = structuredClone(saved);
      expect(projectStaleModelRosters(saved).changed).toBe(false);
      expect(saved).toEqual(before);
    }
  });
});
