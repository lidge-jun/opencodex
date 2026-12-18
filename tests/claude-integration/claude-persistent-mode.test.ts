import { describe, expect, test } from "bun:test";
import {
  applyPersistentModeToSystem,
  applySettledPersistentMode,
  decodeClaudePersistentSelector,
  persistentModeTexts,
} from "../../src/claude/persistent-mode";
import { buildAnthropicModelInfos } from "../../src/claude/model-info";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";

const canonical: OcxProviderConfig = { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" };
const relay: OcxProviderConfig = { adapter: "openai-responses", baseUrl: "https://relay.example.invalid/codex", authMode: "forward" };

const config = {
  port: 0,
  defaultProvider: "mock",
  providers: {
    openai: canonical,
    other: {
      adapter: "openai-chat",
      baseUrl: "http://127.0.0.1:2/v1",
      allowPrivateNetwork: true,
      models: ["elsewhere"],
      modelReasoningEfforts: { elsewhere: ["high", "persistent"] },
    },
    mock: {
      adapter: "openai-chat",
      baseUrl: "http://127.0.0.1:1/v1",
      allowPrivateNetwork: true,
      models: ["opted", "plain", "twin", "twin--persistent"],
      modelReasoningEfforts: { opted: ["high", "persistent"], plain: ["high"], twin: ["high", "persistent"] },
    },
  },
} as unknown as OcxConfig;

describe("Claude --persistent selector", () => {
  test("decodes only selectors whose base route can run Persistent", () => {
    expect(decodeClaudePersistentSelector("ocx-claude-native--gpt-6.3-astra--persistent", config)).toBe("ocx-claude-native--gpt-6.3-astra");
    expect(decodeClaudePersistentSelector("ocx-claude-mock--opted--persistent", config)).toBe("ocx-claude-mock--opted");
    expect(decodeClaudePersistentSelector("ocx-claude-native--gpt-6.2-sol--persistent", config)).toBeNull();
    expect(decodeClaudePersistentSelector("ocx-claude-mock--plain--persistent", config)).toBeNull();
    expect(decodeClaudePersistentSelector("ocx-claude-native--gpt-6.3-astra", config)).toBeNull();
  });

  test("a bare id resolves against the default provider like its qualified form", () => {
    expect(decodeClaudePersistentSelector("opted--persistent", config)).toBe("opted");
    expect(decodeClaudePersistentSelector("mock/opted--persistent", config)).toBe("mock/opted");
    expect(decodeClaudePersistentSelector("plain--persistent", config)).toBeNull();
    expect(decodeClaudePersistentSelector("gpt-6.3-astra--persistent", config)).toBe("gpt-6.3-astra");
  });

  test("a bare id follows the router to the provider that lists it, not the default provider", () => {
    expect(decodeClaudePersistentSelector("elsewhere--persistent", config)).toBe("elsewhere");
    expect(decodeClaudePersistentSelector("other/elsewhere--persistent", config)).toBe("other/elsewhere");
    expect(decodeClaudePersistentSelector("mock/elsewhere--persistent", config)).toBeNull();
  });

  test("a real model whose id ends in the marker keeps its own selector", () => {
    expect(decodeClaudePersistentSelector("ocx-claude-mock--twin--persistent", config)).toBeNull();
    expect(decodeClaudePersistentSelector("twin--persistent", config)).toBeNull();
    expect(decodeClaudePersistentSelector("mock/twin--persistent", config)).toBeNull();
  });

  test("an exact model-map entry keeps its own selector", () => {
    const mapped = { ...config, claudeCode: { modelMap: { "gpt-6.3-astra--persistent": "mock/plain" } } } as OcxConfig;
    expect(decodeClaudePersistentSelector("gpt-6.3-astra--persistent", mapped)).toBeNull();
  });
});

describe("Persistent texts", () => {
  test("render the catalog instructions with a deadline that is stable inside one refresh window", () => {
    const start = Date.UTC(2026, 11, 18, 0, 0, 0);
    const first = persistentModeTexts("gpt-6.3-astra", start + 60_000)!;
    expect(first).toHaveLength(2);
    expect(first[0]).toStartWith("<persistent_mode>\n");
    expect(first[0]).toEndWith("\n</persistent_mode>");
    expect(first[1]).toStartWith("<developer_instructions>");
    expect(first[1]).toEndWith("The task deadline is 2026-12-19 00:00:00 UTC.");
    expect(persistentModeTexts("gpt-6.3-astra", start + 11 * 3600_000)).toEqual(first);
    expect(persistentModeTexts("gpt-6.3-astra", start + 13 * 3600_000)![1]).toEndWith("2026-12-19 12:00:00 UTC.");
    expect(persistentModeTexts("gpt-6.2-sol", start)).toBeNull();
  });

  test("join a settled canonical native route after the leading developer messages", () => {
    const system = { type: "message", role: "developer", content: [{ type: "input_text", text: "Keep answers brief." }] };
    const user = { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] };
    const body: Record<string, unknown> = { reasoning: { effort: "persistent" }, input: [system, user] };
    expect(applySettledPersistentMode(body, { provider: canonical, modelId: "gpt-6.3-astra" }, 0)).toBe(true);
    const roles = (body.input as Array<{ role: string; content: Array<{ text: string }> }>);
    expect(roles.map(item => item.role)).toEqual(["developer", "developer", "developer", "user"]);
    expect(roles[0]).toBe(system);
    expect(roles[1]!.content[0]!.text).toStartWith("<persistent_mode>");
    expect(roles[2]!.content[0]!.text).toStartWith("<developer_instructions>");
  });

  test("stay out of turns that are not Persistent or whose settled route cannot run it", () => {
    const input = [{ type: "message", role: "user", content: [] }];
    for (const [effort, provider, modelId] of [
      ["high", canonical, "gpt-6.3-astra"],
      ["persistent", relay, "gpt-6.3-astra"],
      ["persistent", canonical, "gpt-6.2-sol"],
    ] as const) {
      const body: Record<string, unknown> = { reasoning: { effort }, input };
      expect(applySettledPersistentMode(body, { provider, modelId }, 0)).toBe(false);
      expect(body.input).toBe(input);
    }
  });

  test("append to every system shape for a token count", () => {
    for (const system of ["Keep answers brief.", [{ type: "text", text: "Keep answers brief." }], undefined]) {
      const body: Record<string, unknown> = system === undefined ? {} : { system };
      expect(applyPersistentModeToSystem(body, "gpt-6.3-astra", config, 0)).toBe(true);
      const blocks = body.system as Array<{ type: string; text: string }>;
      expect(blocks.map(block => block.type)).toEqual([...(system === undefined ? [] : ["text"]), "text", "text"]);
      expect(blocks.at(-2)!.text).toStartWith("<persistent_mode>");
    }
    const body: Record<string, unknown> = { system: "keep" };
    expect(applyPersistentModeToSystem(body, "mock/opted", config, 0)).toBe(false);
    expect(body.system).toBe("keep");
  });
});

describe("Persistent discovery rows", () => {
  test("list a Persistent sibling only for readable natives that support it", () => {
    const readable = buildAnthropicModelInfos(["gpt-6.3-astra", "gpt-6.2-sol"], [], undefined, "readable").map(info => info.id);
    expect(readable.filter(id => id.endsWith("--persistent"))).toEqual(["ocx-claude-native--gpt-6.3-astra--persistent"]);
    const desktop = buildAnthropicModelInfos(["gpt-6.3-astra"], [], undefined, "desktop3p").map(info => info.id);
    expect(desktop.some(id => id.endsWith("--persistent"))).toBe(false);
  });
});
