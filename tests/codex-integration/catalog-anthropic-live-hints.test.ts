import { describe, expect, test } from "bun:test";
import { catalogHintsFromModelsApiItem } from "../../src/codex/catalog/model-hints";

type Item = Parameters<typeof catalogHintsFromModelsApiItem>[1];
const yes = { supported: true };
const no = { supported: false };
// The documented GET /v1/models row shape, for a model no release has seeded.
const row = (capabilities: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: "model", id: "claude-opus-5-9", display_name: "Claude Opus 5.9", created_at: "2027-01-01T00:00:00Z",
  max_input_tokens: 1_000_000, max_tokens: 128_000, capabilities, ...extra,
}) as unknown as Item;

describe("Anthropic models known only from live discovery", () => {
  test("publish the vendor's limits, effort ladder and image input", () => {
    const hints = catalogHintsFromModelsApiItem("anthropic", row({
      effort: { ...yes, low: yes, medium: yes, high: yes, xhigh: yes, max: yes }, image_input: yes,
    }));
    expect(hints).toMatchObject({
      maxInputTokens: 1_000_000, maxOutputTokens: 128_000,
      reasoningEfforts: ["low", "medium", "high", "xhigh", "max"], inputModalities: ["text", "image"],
    });
  });

  test("drop the levels and inputs the row says are unsupported", () => {
    const partial = catalogHintsFromModelsApiItem("anthropic", row({ effort: { ...yes, low: yes, medium: yes, high: yes, xhigh: no, max: no }, image_input: no }));
    expect(partial.reasoningEfforts).toEqual(["low", "medium", "high"]);
    expect(partial.inputModalities).toEqual(["text"]);
    expect(catalogHintsFromModelsApiItem("anthropic", row({ effort: { ...no } })).reasoningEfforts).toEqual([]);
  });

  test("another catalog's shape is untouched", () => {
    const other = catalogHintsFromModelsApiItem("relay", { id: "x", max_tokens: 4_096, capabilities: { vision: true } } as unknown as Item);
    expect(other.maxOutputTokens).toBeUndefined();
    expect(other.reasoningEfforts).toBeUndefined();
  });
});
