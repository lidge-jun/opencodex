import { describe, expect, test } from "bun:test";
import { createOpenAIChatAdapter } from "../../src/adapters/openai-chat";
import { buildCatalogEntries, shouldExposeRoutedModel } from "../../src/codex/catalog";
import { applyProviderConfigHints, catalogHintsFromModelsApiItem } from "../../src/codex/catalog/model-hints";
import { deriveEntry } from "../../src/codex/catalog/sync";
import { KEY_LOGIN_PROVIDERS } from "../../src/oauth/key-providers";
import { enrichProviderFromRegistry } from "../../src/providers/derive";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { configuredReasoningEfforts } from "../../src/reasoning-effort";
import { routeModel } from "../../src/router";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { OPENCODE_GO_BASE_URL } from "../../src/types/opencode-go";

const GO = "opencode-go";
const V4_PRO = "deepseek-v4-pro";

// Upstream shape from GET https://opencode.ai/inference/go/v1/models (verified 2026-12-14).
const UPSTREAM_GO_V4_PRO = {
  id: V4_PRO,
  object: "model",
  owned_by: "opencode",
  modalities: { input: ["text"], output: ["text"] },
  limit: { context: 1_000_000, output: 384_000 },
  capabilities: {
    tools: { supported: true },
    reasoning: { supported: true, effort: ["high", "max"] },
  },
};

function configFor(extra: Record<string, unknown> = {}): OcxConfig {
  return {
    port: 10100,
    defaultProvider: GO,
    providers: {
      [GO]: {
        adapter: "openai-chat",
        baseUrl: OPENCODE_GO_BASE_URL,
        apiKey: "test-go-key",
        models: [V4_PRO],
        ...extra,
      },
    },
  };
}

describe("opencode-go/deepseek-v4-pro catalog exposure and compatibility (#9588)", () => {
  test("exposes opencode-go/deepseek-v4-pro while keeping unverified third-party gateway exclusions intact", () => {
    expect(shouldExposeRoutedModel({ provider: GO, id: V4_PRO })).toBe(true);

    // Other OpenCode Go exclusions remain hidden.
    expect(shouldExposeRoutedModel({ provider: GO, id: "hy3-preview" })).toBe(false);
    expect(shouldExposeRoutedModel({ provider: GO, id: "mimo-v2-omni" })).toBe(false);
    expect(shouldExposeRoutedModel({ provider: GO, id: "mimo-v2-pro" })).toBe(false);

    // Unverified third-party V4 Pro gateway routes remain excluded.
    for (const [provider, id] of [
      ["command-code", "deepseek-deepseek-v4-pro"],
      ["commandcode", "deepseek-deepseek-v4-pro"],
      ["orcarouter", "deepseek-deepseek-v4-pro"],
      ["cline-pass", "cline-pass-deepseek-v4-pro"],
      ["baseten", "deepseek-ai-DeepSeek-V4-Pro"],
      ["digitalocean", "deepseek-v4-pro"],
      ["qoder", "DeepSeek-V4-Pro"],
      ["codebuddy", "deepseek-v4-pro"],
    ] as const) {
      expect(shouldExposeRoutedModel({ provider, id }), `${provider}/${id}`).toBe(false);
    }
  });

  test("projects live OpenCode Go discovery into the Codex catalog with exact Go capabilities", () => {
    const hints = catalogHintsFromModelsApiItem(GO, UPSTREAM_GO_V4_PRO);
    expect(hints.contextWindow).toBe(1_000_000);
    expect(hints.maxOutputTokens).toBe(384_000);
    expect(hints.inputModalities).toEqual(["text"]);

    const provider: OcxProviderConfig = { adapter: "openai-chat", baseUrl: OPENCODE_GO_BASE_URL };
    enrichProviderFromRegistry(GO, provider);
    const model = applyProviderConfigHints(
      GO,
      provider,
      { id: V4_PRO, provider: GO, ...hints },
      undefined,
      undefined,
      undefined,
      undefined,
      false,
    );
    expect(model.contextWindow).toBe(1_000_000);
    expect(model.inputModalities).toEqual(["text"]);
    expect(model.reasoningEfforts).toEqual(["high", "max"]);
    expect(model.supportsReasoningSummaries).toBe(true);

    // With vision sidecar enabled, noVisionModels advertises image input via the sidecar.
    const withSidecar = applyProviderConfigHints(
      GO,
      provider,
      { id: V4_PRO, provider: GO, ...hints },
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );
    expect(withSidecar.inputModalities).toEqual(["text", "image"]);

    const row = deriveEntry(null, `${GO}/${V4_PRO}`, "DeepSeek V4 Pro", 1, model);
    expect(row.slug).toBe(`${GO}/${V4_PRO}`);
    expect(row.context_window).toBe(1_000_000);
    expect(row.input_modalities).toEqual(["text"]);
    expect(row.supports_reasoning_summaries).toBe(true);
    expect(
      (row.supported_reasoning_levels as Array<{ effort: string }>).map(level => level.effort),
    ).toEqual(["high", "max"]);

    const entries = buildCatalogEntries(
      null,
      [],
      [{ id: V4_PRO, provider: GO, ...model }],
    );
    const catalogRow = entries.find(entry => entry.slug === `${GO}/${V4_PRO}`);
    expect(catalogRow).toBeDefined();
    expect(catalogRow?.context_window).toBe(1_000_000);
    expect(
      (catalogRow?.supported_reasoning_levels as Array<{ effort: string }>).map(level => level.effort),
    ).toEqual(["high", "max"]);
  });

  test("restores opencode-go registry metadata for deepseek-v4-pro without altering opencode-zen", () => {
    const goEntry = PROVIDER_REGISTRY.find(entry => entry.id === GO);
    expect(goEntry?.modelContextWindows?.[V4_PRO]).toBe(1_000_000);
    expect(goEntry?.modelInputModalities?.[V4_PRO]).toEqual(["text"]);
    expect(goEntry?.noVisionModels).toContain(V4_PRO);
    expect(goEntry?.modelReasoningEfforts?.[V4_PRO]).toEqual(["high", "max"]);
    expect(goEntry?.modelReasoningEffortMap?.[V4_PRO]).toBeUndefined();
    expect(goEntry?.modelSupportsReasoningSummaries?.[V4_PRO]).toBe(true);
    expect(goEntry?.preserveReasoningContentModels).toContain(V4_PRO);
    expect(goEntry?.noJsonSchemaModels).toContain(V4_PRO);

    expect(KEY_LOGIN_PROVIDERS[GO].modelInputModalities?.[V4_PRO]).toEqual(["text"]);
    expect(KEY_LOGIN_PROVIDERS[GO].noVisionModels).toContain(V4_PRO);
    expect(KEY_LOGIN_PROVIDERS[GO].preserveReasoningContentModels).toContain(V4_PRO);

    // Unverified opencode-zen tier must stay untouched.
    const zenEntry = PROVIDER_REGISTRY.find(entry => entry.id === "opencode-zen");
    expect(zenEntry?.noVisionModels).not.toContain(V4_PRO);
    expect(zenEntry?.preserveReasoningContentModels).not.toContain(V4_PRO);
    expect(zenEntry?.noJsonSchemaModels).not.toContain(V4_PRO);
  });

  test("replays reasoning_content on tool calls, clamps Codex efforts to Go's high/max, and downgrades json_schema", () => {
    const route = routeModel(configFor(), `${GO}/${V4_PRO}`);
    expect(route.provider.adapter).toBe("openai-chat");

    const adapter = createOpenAIChatAdapter(route.provider);
    for (const [requested, expectedWire] of [
      ["low", "high"],
      ["medium", "high"],
      ["high", "high"],
      ["xhigh", "high"],
      ["max", "max"],
    ] as const) {
      const req = adapter.buildRequest({
        modelId: route.modelId,
        context: {
          messages: [
            { role: "user", content: "inspect the repo", timestamp: 0 },
            {
              role: "assistant",
              timestamp: 1,
              content: [
                { type: "thinking", thinking: "Check files before answering." },
                { type: "toolCall", id: "call_1", name: "read_file", arguments: { path: "README.md" } },
              ],
            },
            {
              role: "toolResult",
              toolCallId: "call_1",
              toolName: "read_file",
              content: "contents",
              isError: false,
              timestamp: 2,
            },
          ],
        },
        stream: true,
        options: {
          reasoning: requested,
          textFormat: { type: "json_schema", name: "review", schema: { type: "object" }, strict: true },
        },
      });

      const body = JSON.parse(req.body as string) as {
        reasoning_effort?: string;
        response_format?: { type?: string };
        messages: Record<string, unknown>[];
      };
      expect(body.reasoning_effort, `requested=${requested}`).toBe(expectedWire);
      expect(body.messages[1].reasoning_content).toBe("Check files before answering.");
      expect(body.response_format).toEqual({ type: "json_object" });
    }
  });

  test("preserves an explicit operator reasoning ladder without injecting max from a wire map", () => {
    const provider: OcxProviderConfig = {
      adapter: "openai-chat",
      baseUrl: OPENCODE_GO_BASE_URL,
      modelReasoningEfforts: { [V4_PRO]: ["high", "xhigh"] },
    };
    enrichProviderFromRegistry(GO, provider);
    expect(configuredReasoningEfforts(provider, V4_PRO)).toEqual(["high", "xhigh"]);
  });
});
