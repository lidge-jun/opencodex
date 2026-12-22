import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { CURSOR_CAPABILITIES, resolveCursorSelection } from "../../src/adapters/cursor/catalog";
import { cursorEffortSuffix, cursorModelEffortLadder } from "../../src/adapters/cursor/effort-map";
import { repoPath } from "../helpers/repo-root";

const LEVELS = ["low", "medium", "high", "xhigh", "max"];
const source = JSON.parse(readFileSync(repoPath("scripts/model-metadata.source.json"), "utf8")) as Record<string, Record<string, {
  id: string; name: string; provider: string; reasoning: boolean; input: string[]; contextWindow: number; maxTokens: number;
  cost: Record<string, number>; thinking?: { minLevel?: string; maxLevel?: string; defaultLevel?: string; levels?: string[] };
}>>;

const modelIds = ["claude-opus-5-6", "claude-sonnet-5-6"];
const providers = ["anthropic", "github-copilot", "kilo", "opencode-zen", "openrouter", "venice", "vercel-ai-gateway", "cloudflare-ai-gateway", "zenmux"];
const isClaude56 = (id: string) => /claude-(?:opus|sonnet)-5(?:-6|\.6)$/.test(id);

describe("Claude 5.6 metadata and Cursor catalog", () => {
  test("every 5.6 row has the shared model capabilities and exact list cost", () => {
    const rows = Object.values(source).flatMap(models => Object.values(models).filter(row => isClaude56(row.id)));
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const opus = row.id.includes("opus");
      const regional = row.provider === "amazon-bedrock" && row.id.startsWith("us.");
      const scale = regional ? 1.1 : 1;
      expect(row).toMatchObject({ reasoning: true, input: ["text", "image"], contextWindow: 1_000_000, maxTokens: 128_000 });
      const base = opus
        ? { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }
        : { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 };
      expect(row.cost).toEqual(Object.fromEntries(Object.entries(base).map(([key, value]) => [key, Number((value * scale).toFixed(10))])));
      expect(row.thinking).toMatchObject({ minLevel: "low", maxLevel: "max", defaultLevel: "medium", levels: LEVELS });
    }
    for (const provider of providers) {
      expect(Object.values(source[provider] ?? {}).some(row => isClaude56(row.id)), provider).toBe(true);
    }
  });

  test("Bedrock has exactly anthropic, global.anthropic and us.anthropic prefixes", () => {
    const ids = Object.keys(source["amazon-bedrock"] ?? {}).filter(id => id.includes("claude-") && id.includes("5-6"));
    expect(ids.sort()).toEqual([
      "anthropic.claude-opus-5-6", "anthropic.claude-sonnet-5-6",
      "global.anthropic.claude-opus-5-6", "global.anthropic.claude-sonnet-5-6",
      "us.anthropic.claude-opus-5-6", "us.anthropic.claude-sonnet-5-6",
    ]);
  });

  test("Cursor 5.6 uses flat regular and Opus Fast ids with the documented effort ladder", () => {
    for (const id of modelIds) {
      expect(CURSOR_CAPABILITIES[id]).toEqual({
        displayName: `Claude ${id.includes("opus") ? "Opus" : "Sonnet"} 5.6`,
        window: 1_000_000,
        defaultVariant: "regular",
        variants: id.includes("opus")
          ? { regular: { levels: LEVELS }, fast: { levels: LEVELS } }
          : { regular: { levels: LEVELS } },
      });
      expect(cursorModelEffortLadder(id)).toEqual(LEVELS);
      for (const effort of LEVELS) {
        expect(cursorEffortSuffix(id, effort)).toBe(effort);
        expect(resolveCursorSelection(id, effort).wireId).toBe(`${id}-${effort}`);
      }
    }
    expect(resolveCursorSelection("claude-opus-5-6", "high", undefined, { fast: true }).wireId)
      .toBe("claude-opus-5-6-high-fast");
    expect(CURSOR_CAPABILITIES["claude-opus-5-6"]!.variants.thinking).toBeUndefined();
    expect(CURSOR_CAPABILITIES["claude-sonnet-5-6"]!.variants.fast).toBeUndefined();
  });
});
