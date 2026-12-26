import { afterEach, describe, expect, test } from "bun:test";
import {
  augmentRoutedModelsWithRegistryOpenAiApiRows,
  buildCatalogEntries,
  resetOpenAiApiCatalogWarningStateForTests,
} from "../../src/codex/catalog";
import type { OcxConfig } from "../../src/types";

function openAiApiCatalogConfig(overrides: Record<string, unknown> = {}): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "openai-apikey",
    providers: {
      "openai-apikey": {
        adapter: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-test",
        ...overrides,
      },
    },
  };
}

function nativeTemplate(): Record<string, unknown> {
  return {
    slug: "gpt-5.5",
    display_name: "gpt-5.5",
    description: "Native GPT model",
    priority: 1,
    visibility: "list",
    base_instructions: "You are Codex, a coding agent based on GPT-5.\nUse tools carefully.",
    model_messages: {
      instructions_template: "You are Codex, a coding agent based on GPT-5.",
    },
    tool_mode: "code",
    multi_agent_version: "v2",
    use_responses_lite: true,
    supports_websockets: true,
    web_search_tool_type: "text_and_image",
    supports_search_tool: true,
    additional_speed_tiers: [{ id: "priority" }],
    service_tier: "fast",
    service_tiers: [{ id: "fast" }],
    default_service_tier: "priority",
    supported_reasoning_levels: [
      { effort: "low", description: "native low" },
      { effort: "medium", description: "native medium" },
      { effort: "high", description: "native high" },
      { effort: "xhigh", description: "native xhigh" },
    ],
  };
}

afterEach(() => {
  resetOpenAiApiCatalogWarningStateForTests();
});

describe("OpenAI API trusted catalog reasoning ladder", () => {
  test("trusted API rows keep the user-configured reasoning ladder and persistent opt-in (#10235)", () => {
    const rows = augmentRoutedModelsWithRegistryOpenAiApiRows([], openAiApiCatalogConfig({
      modelReasoningEfforts: {
        "gpt-6.3-astra": ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
      },
    }));
    const astra = rows.find(row => row.provider === "openai-apikey" && row.id === "gpt-6.3-astra");
    expect(astra?.reasoningEfforts).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    expect(astra?.configuredPersistentReasoning).toBe(true);

    const entries = buildCatalogEntries(nativeTemplate(), [], rows);
    const entry = entries.find(row => row.slug === "openai-apikey/gpt-6.3-astra");
    const levels = (entry?.supported_reasoning_levels as Array<{ effort: string }> | undefined)
      ?.map(level => level.effort);
    expect(levels).toContain("persistent");
  });
});
