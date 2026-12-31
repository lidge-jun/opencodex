import { describe, expect, test } from "bun:test";
import { applyProviderConfigHints, catalogHintsFromModelsApiItem } from "../../src/codex/catalog/model-hints";
import { deriveEntry } from "../../src/codex/catalog/derive-entry";
import { OPENCODE_GO_BASE_URL } from "../../src/types/opencode-go";

const GO = "opencode-go";
const M4 = {
  id: "minimax-m4",
  modalities: { input: ["text", "image/jpeg", "image/png", "image/gif", "image/webp"], output: ["text"] },
  limit: { context: 1_000_000, output: 262_144 },
};

describe("OpenCode Go catalog discovery", () => {
  test("normalizes the provider's nested input MIME types and token limits into the Codex catalog", () => {
    const hints = catalogHintsFromModelsApiItem(GO, M4);
    expect(hints.inputModalities).toEqual(["text", "image"]);
    expect(hints.contextWindow).toBe(1_000_000);
    expect(hints.maxOutputTokens).toBe(262_144);
    const model = applyProviderConfigHints(GO, {
      adapter: "openai-chat", baseUrl: OPENCODE_GO_BASE_URL,
    }, { id: M4.id, provider: GO, ...hints });
    const row = deriveEntry(null, GO + "/" + M4.id, "MiniMax M4", 1, model);
    expect(row.input_modalities).toEqual(["text", "image"]);
    expect(row.context_window).toBe(1_000_000);
  });

  test("keeps explicit text-only and configured lower budgets authoritative", () => {
    const hints = catalogHintsFromModelsApiItem(GO, M4);
    const configured = applyProviderConfigHints(GO, {
      adapter: "openai-chat", baseUrl: OPENCODE_GO_BASE_URL,
      modelContextWindows: { [M4.id]: 64_000 },
      modelAutoCompactTokenLimits: { [M4.id]: 40_000 },
      modelCapabilities: { [M4.id]: { inputModalities: ["text"] } },
    }, { id: M4.id, provider: GO, ...hints }, undefined, undefined, undefined, undefined, false);
    const row = deriveEntry(null, GO + "/" + M4.id, "MiniMax M4", 1, configured);
    expect(row.input_modalities).toEqual(["text"]);
    expect(row.context_window).toBe(64_000);
    expect(row.auto_compact_token_limit).toBe(40_000);

    expect(catalogHintsFromModelsApiItem(GO, { ...M4, input_modalities: ["text"] }).inputModalities).toEqual(["text"]);
    expect(catalogHintsFromModelsApiItem(GO, { ...M4, capabilities: { vision: false } }).inputModalities).toEqual(["text"]);
  });

  test("does not mistake output, unsupported MIME types, or unrelated provider limits for input", () => {
    expect(catalogHintsFromModelsApiItem(GO, {
      id: "output-only", modalities: { output: ["image/png"] },
    }).inputModalities).toBeUndefined();
    expect(catalogHintsFromModelsApiItem(GO, {
      id: "unsupported", modalities: { input: ["text", "image/svg+xml", "video/mp4"] },
    }).inputModalities).toEqual(["text"]);

    const other = catalogHintsFromModelsApiItem("other", M4);
    expect(other.contextWindow).toBeUndefined();
    expect(other.maxOutputTokens).toBeUndefined();
    const priority = catalogHintsFromModelsApiItem(GO, { ...M4, context_length: 80_000, max_output_tokens: 4_096 });
    expect(priority.contextWindow).toBe(80_000);
    expect(priority.maxOutputTokens).toBe(4_096);
    const invalid = catalogHintsFromModelsApiItem(GO, {
      ...M4, limit: { context: "1000000", output: -2 },
    });
    expect(invalid.contextWindow).toBeUndefined();
    expect(invalid.maxOutputTokens).toBeUndefined();
  });
});
