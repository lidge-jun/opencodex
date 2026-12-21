import { describe, expect, test } from "bun:test";
import { applyPersistentModeInstructions, decodeClaudePersistentSelector, persistentModeInstructions } from "../../src/claude/persistent-mode";
import { buildAnthropicModelInfos } from "../../src/claude/model-info";
import type { OcxConfig } from "../../src/types";

const config = {
  port: 0,
  defaultProvider: "mock",
  providers: {
    mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", modelReasoningEfforts: { opted: ["high", "persistent"], plain: ["high"] } },
  },
} as unknown as OcxConfig;

describe("Claude --persistent selector", () => {
  test("decodes only selectors whose base route can run Persistent", () => {
    expect(decodeClaudePersistentSelector("ocx-claude-native--gpt-6.3-astra--persistent", config)).toBe("ocx-claude-native--gpt-6.3-astra");
    expect(decodeClaudePersistentSelector("gpt-6.3-astra--persistent", config)).toBe("gpt-6.3-astra");
    expect(decodeClaudePersistentSelector("ocx-claude-mock--opted--persistent", config)).toBe("ocx-claude-mock--opted");
    expect(decodeClaudePersistentSelector("ocx-claude-native--gpt-6.2-sol--persistent", config)).toBeNull();
    expect(decodeClaudePersistentSelector("ocx-claude-mock--plain--persistent", config)).toBeNull();
    expect(decodeClaudePersistentSelector("ocx-claude-native--gpt-6.3-astra", config)).toBeNull();
  });

  test("an exact model-map entry keeps its own selector", () => {
    const mapped = { ...config, claudeCode: { modelMap: { "gpt-6.3-astra--persistent": "mock/plain" } } } as OcxConfig;
    expect(decodeClaudePersistentSelector("gpt-6.3-astra--persistent", mapped)).toBeNull();
  });
});

describe("Persistent instructions", () => {
  test("render the catalog instructions with a deadline that is stable inside one refresh window", () => {
    const start = Date.UTC(2026, 11, 18, 0, 0, 0);
    const first = persistentModeInstructions("gpt-6.3-astra", config, start + 60_000)!;
    expect(first).toHaveLength(2);
    expect(first[0]).toStartWith("<persistent_mode>\n");
    expect(first[0]).toEndWith("\n</persistent_mode>");
    expect(first[1]).toStartWith("<developer_instructions>");
    expect(first[1]).toEndWith("The task deadline is 2026-12-19 00:00:00 UTC.");
    expect(persistentModeInstructions("gpt-6.3-astra", config, start + 11 * 3600_000)).toEqual(first);
    expect(persistentModeInstructions("gpt-6.3-astra", config, start + 13 * 3600_000)![1]).toEndWith("2026-12-19 12:00:00 UTC.");
  });

  test("are absent for routes without catalog instructions", () => {
    expect(persistentModeInstructions("gpt-6.2-sol", config, 0)).toBeNull();
    expect(persistentModeInstructions("mock/opted", config, 0)).toBeNull();
    const body: Record<string, unknown> = { system: "keep" };
    expect(applyPersistentModeInstructions(body, "gpt-6.2-sol", config, 0)).toBe(false);
    expect(body.system).toBe("keep");
  });

  test("append after every system shape", () => {
    for (const system of ["Keep answers brief.", [{ type: "text", text: "Keep answers brief." }], undefined]) {
      const body: Record<string, unknown> = system === undefined ? {} : { system };
      expect(applyPersistentModeInstructions(body, "gpt-6.3-astra", config, 0)).toBe(true);
      const blocks = body.system as Array<{ type: string; text: string }>;
      expect(blocks.map(block => block.type)).toEqual([...(system === undefined ? [] : ["text"]), "text", "text"]);
      if (system !== undefined) expect(blocks[0]!.text).toBe("Keep answers brief.");
      expect(blocks.at(-2)!.text).toStartWith("<persistent_mode>");
    }
  });
});

describe("Persistent discovery rows", () => {
  test("list a Persistent sibling only for readable natives that support it", () => {
    const readable = buildAnthropicModelInfos(["gpt-6.3-astra", "gpt-6.2-sol"], [], undefined, "readable").map(info => info.id);
    expect(readable).toContain("ocx-claude-native--gpt-6.3-astra--persistent");
    expect(readable.filter(id => id.endsWith("--persistent"))).toEqual(["ocx-claude-native--gpt-6.3-astra--persistent"]);
    const desktop = buildAnthropicModelInfos(["gpt-6.3-astra"], [], undefined, "desktop3p").map(info => info.id);
    expect(desktop.some(id => id.endsWith("--persistent"))).toBe(false);
  });
});
