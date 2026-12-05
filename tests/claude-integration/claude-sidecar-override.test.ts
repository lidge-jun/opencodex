import { expect, spyOn, test } from "bun:test";
import { parseRequest } from "../../src/responses/parser";
import { buildClaudeReplayConfig } from "../../src/server/claude-messages";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { planVisionSidecar } from "../../src/vision";
import { planWebSearch } from "../../src/web-search";
import * as sidecarAuth from "../../src/sidecar/auth";

const routed: OcxProviderConfig = {
  adapter: "openai-chat",
  baseUrl: "https://routed.test/v1",
  apiKey: "routed-key",
  noVisionModels: ["text-model"],
};
const forward: OcxProviderConfig = {
  adapter: "openai-responses",
  baseUrl: "https://chatgpt.test/v1",
  authMode: "forward",
};
const headers = new Headers({ authorization: "Bearer chatgpt" });
const openAiSidecar = {
  providerName: "openai" as const,
  provider: forward,
  accountMode: "direct" as const,
  authContext: { kind: "main" as const, accountId: null },
  headers,
};
const request = parseRequest({
  model: "routed/text-model",
  input: [{
    type: "message",
    role: "user",
    content: [
      { type: "input_text", text: "Search and inspect this image" },
      { type: "input_image", image_url: "data:image/png;base64,aGVsbG8=" },
    ],
  }],
  tools: [{ type: "web_search" }],
});

test("Claude helper replay inherits or overrides the instance without changing global settings", () => {
  const config: OcxConfig = { port: 10100, defaultProvider: "anthropic", providers: {},
    webSearchSidecar: { backend: "anthropic", anthropicInstance: "anthropic" },
    visionSidecar: { backend: "anthropic", anthropicInstance: "anthropic2", timeoutMs: 30_000 },
    claudeCode: { webSearchSidecar: { anthropicInstance: "anthropic2" } },
  };
  const replay = buildClaudeReplayConfig(config);
  expect(replay.webSearchSidecar?.anthropicInstance).toBe("anthropic2");
  expect(replay.visionSidecar?.anthropicInstance).toBe("anthropic2");
  expect(replay.visionSidecar?.timeoutMs).toBe(30_000);
  expect(config.webSearchSidecar?.anthropicInstance).toBe("anthropic");
  expect(config.claudeCode?.visionSidecar).toBeUndefined();
});

test("Claude replay overrides both sidecars while preserving global-only settings", () => {
  const config: OcxConfig = {
    port: 10100,
    defaultProvider: "routed",
    providers: { routed, forward },
    webSearchSidecar: {
      enabled: true,
      backend: "anthropic",
      model: "global-search",
      reasoning: "high",
      timeoutMs: 12_345,
      routedModelStallTimeoutMs: 23_456,
      maxSearchesPerTurn: 3,
    },
    visionSidecar: {
      enabled: true,
      backend: "anthropic",
      model: "global-vision",
      timeoutMs: 34_567,
      maxDescriptionsPerTurn: 4,
    },
    claudeCode: {
      webSearchSidecar: { backend: "openai", model: "claude-search" },
      visionSidecar: { backend: "openai", model: "claude-vision" },
    },
  };

  const effective = buildClaudeReplayConfig(config);
  expect(effective).not.toBe(config);
  expect(effective.webSearchSidecar).toEqual({
    enabled: true,
    backend: "openai",
    model: "claude-search",
    reasoning: "high",
    timeoutMs: 12_345,
    routedModelStallTimeoutMs: 23_456,
    maxSearchesPerTurn: 3,
  });
  expect(effective.visionSidecar).toEqual({
    enabled: true,
    backend: "openai",
    model: "claude-vision",
    timeoutMs: 34_567,
    maxDescriptionsPerTurn: 4,
  });

  const webPlan = planWebSearch(effective, request, false, routed, "text-model", openAiSidecar);
  const visionPlan = planVisionSidecar(effective, routed, "text-model", request, openAiSidecar);
  expect(webPlan).toMatchObject({
    backend: "openai",
    settings: { model: "claude-search", reasoning: "high", timeoutMs: 12_345 },
    maxSearches: 3,
    routedModelStallTimeoutMs: 23_456,
  });
  expect(visionPlan).toMatchObject({
    backend: "openai",
    settings: { model: "claude-vision", timeoutMs: 34_567 },
    maxDescriptionsPerTurn: 4,
  });

  // Native /v1/responses receives the original config, so Claude-only values never leak into Codex.
  expect(config.webSearchSidecar?.backend).toBe("anthropic");
  expect(config.webSearchSidecar?.model).toBe("global-search");
  expect(config.visionSidecar?.backend).toBe("anthropic");
  expect(config.visionSidecar?.model).toBe("global-vision");
});

test("unset Claude overrides inherit the global sidecar backend and model", () => {
  const config: OcxConfig = {
    port: 10100,
    defaultProvider: "routed",
    providers: { routed, forward },
    webSearchSidecar: { backend: "openai", model: "global-search" },
    visionSidecar: { backend: "openai", model: "global-vision" },
    claudeCode: {},
  };
  const effective = buildClaudeReplayConfig(config);

  expect(planWebSearch(effective, request, false, routed, "text-model", openAiSidecar)).toMatchObject({
    backend: "openai",
    settings: { model: "global-search" },
  });
  expect(planVisionSidecar(effective, routed, "text-model", request, openAiSidecar)).toMatchObject({
    backend: "openai",
    settings: { model: "global-vision" },
  });
});

test("a Claude-specific search model overrides the global provider-native choice", () => {
  const config: OcxConfig = {
    port: 10100, defaultProvider: "routed", providers: { routed, forward },
    webSearchSidecar: { backend: "openai", model: "global-search", useProviderSearch: true },
    claudeCode: { webSearchSidecar: { model: "claude-search" } },
  };
  const effective = buildClaudeReplayConfig(config);
  expect(effective.webSearchSidecar?.useProviderSearch).toBe(false);
  expect(planWebSearch(effective, request, false, routed, "text-model", openAiSidecar)?.settings.model).toBe("claude-search");
  expect(config.webSearchSidecar?.useProviderSearch).toBe(true);
  config.claudeCode = { webSearchSidecar: { enabled: true } };
  expect(buildClaudeReplayConfig(config).webSearchSidecar?.useProviderSearch).toBe(true);
});

test("live policy eligibility remains separate from Claude helper override snapshots", () => {
  const authSpy = spyOn(sidecarAuth, "resolveSidecarAuth").mockReturnValue({ isCodexAuth: true, isAnthropicAuth: false });
  try {
    const config: OcxConfig = {
      port: 0, defaultProvider: "routed", providers: { routed, forward }, codexDesktopAuthless: false,
      webSearchSidecar: { backend: "openai", model: "global-search", timeoutMs: 12_345 },
      visionSidecar: { backend: "openai", model: "global-vision", timeoutMs: 23_456 },
      claudeCode: {
        webSearchSidecar: { model: "gpt-reserve" },
        visionSidecar: { model: "gpt-reserve" },
      },
    };
    const replay = buildClaudeReplayConfig(config);
    const admission = { source: "loopback" } as const;
    const options = { admission, codexAuthPolicy: config };
    config.codexDesktopAuthless = true;
    expect(replay.codexDesktopAuthless).toBe(false);
    expect(planWebSearch(replay, request, false, routed, "text-model", openAiSidecar, options)).toMatchObject({
      settings: { model: "gpt-reserve", timeoutMs: 12_345, reserveCompatibility: true },
    });
    expect(planVisionSidecar(replay, routed, "text-model", request, openAiSidecar, options)).toMatchObject({
      settings: { model: "gpt-reserve", timeoutMs: 23_456, reserveCompatibility: true },
    });
    expect(planWebSearch(replay, request, false, routed, "text-model", openAiSidecar, { admission })?.settings.reserveCompatibility)
      .toBeUndefined();
    config.runtimeRole = "client";
    expect(planWebSearch(replay, request, false, routed, "text-model", openAiSidecar, options)?.settings.reserveCompatibility)
      .toBeUndefined();
    expect(planVisionSidecar(replay, routed, "text-model", request, openAiSidecar, options)?.settings.reserveCompatibility)
      .toBeUndefined();
    expect(config.webSearchSidecar?.model).toBe("global-search");
    expect(config.visionSidecar?.model).toBe("global-vision");
    expect(replay.webSearchSidecar?.model).toBe("gpt-reserve");
    expect(replay.visionSidecar?.model).toBe("gpt-reserve");
  } finally { authSpy.mockRestore(); }
});
