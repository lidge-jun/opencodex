/**
 * Claude Opus 5.6 and Sonnet 5.6 request contract (platform.claude.com migration guides, and one
 * request per field through the proxy on 2026-12-22): thinking has no off switch, so
 * `disabled` and `between_tools` both 400 and low effort is the least a request can ask for.
 */
import { describe, expect, test } from "bun:test";
import { createAnthropicAdapter } from "../../../src/adapters/anthropic";
import {
  defaultsToProgressUpdates, rejectsForcedToolChoice, rejectsSamplingParameters, sidecarThinkingOff,
  supportsExplicitThinkingDisable, usesAdaptiveThinking, usesBetweenToolsFloor,
} from "../../../src/adapters/anthropic-model-contract";
import type { OcxParsedRequest, OcxProviderConfig, OcxTool } from "../../../src/types";

const DIRECT = { adapter: "anthropic", baseUrl: "https://api.anthropic.com", apiKey: "sk-x", authMode: "apiKey" } as unknown as OcxProviderConfig;
const GATEWAY = { ...DIRECT, baseUrl: "https://gateway.example.test" } as OcxProviderConfig;
const TOOL = { name: "lookup", description: "Look something up", parameters: { type: "object", properties: {} } } as OcxTool;
const OTHER = { ...TOOL, name: "other" } as OcxTool;
const IDS = ["claude-opus-5-6", "claude-sonnet-5-6", "anthropic/claude-opus-5.6", "anthropic/claude-sonnet-5.6"];

async function wire(modelId: string, options: Record<string, unknown>, tools?: OcxTool[], provider = GATEWAY) {
  const parsed = {
    modelId, stream: false, options,
    context: { messages: [{ role: "user", content: "hi", timestamp: 0 }], ...(tools ? { tools } : {}) },
  } as unknown as OcxParsedRequest;
  const request = await createAnthropicAdapter(provider).buildRequest(parsed);
  const body = JSON.parse(typeof request.body === "string" ? request.body : JSON.stringify(request.body)) as Record<string, unknown>;
  return { body, beta: new Headers(request.headers).get("anthropic-beta") ?? "" };
}

describe.each(IDS)("%s wire contract", modelId => {
  test("reasoning none asks for low effort and never sends an off switch", async () => {
    for (const provider of [GATEWAY, DIRECT]) {
      const { body } = await wire(modelId, { reasoning: "none", temperature: 0.2, topP: 0.9 }, undefined, provider);
      expect(["disabled", "between_tools"]).not.toContain((body.thinking as { type?: string } | undefined)?.type as string);
      expect(body.output_config).toEqual({ effort: "low" });
      expect(body.temperature).toBeUndefined();
      expect(body.top_p).toBeUndefined();
    }
  });

  test("omitted reasoning keeps the model's own default effort", async () => {
    const { body } = await wire(modelId, {});
    expect(body.thinking).toBeUndefined();
    expect(body.output_config).toBeUndefined();
  });

  test("every documented rung uses adaptive thinking", async () => {
    for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
      const { body } = await wire(modelId, { reasoning: effort });
      expect((body.thinking as { type?: string }).type).toBe("adaptive");
      expect(body.output_config).toEqual({ effort });
    }
  });

  test("forced tool choices become auto, narrowed to the named tool", async () => {
    expect((await wire(modelId, { toolChoice: "required" }, [TOOL, OTHER])).body.tool_choice).toEqual({ type: "auto" });
    const named = (await wire(modelId, { toolChoice: { name: "lookup" } }, [TOOL, OTHER])).body;
    expect(named.tool_choice).toEqual({ type: "auto" });
    expect((named.tools as { name: string }[]).map(tool => tool.name)).toEqual(["lookup"]);
  });

  test("sidecars ask for low effort", () => {
    expect(sidecarThinkingOff(modelId)).toEqual({ output_config: { effort: "low" } });
  });

  test("family predicates", () => {
    expect(usesAdaptiveThinking(modelId)).toBe(true);
    expect(usesBetweenToolsFloor(modelId)).toBe(false);
    expect(supportsExplicitThinkingDisable(modelId)).toBe(false);
    expect(rejectsForcedToolChoice(modelId)).toBe(true);
    expect(rejectsSamplingParameters(modelId)).toBe(true);
  });
});

describe("5.6 beside 5.5", () => {
  test("Sonnet 5.5 keeps between_tools and Opus 5.5 keeps an omitted effort for reasoning none", async () => {
    const sonnet = (await wire("claude-sonnet-5-5", { reasoning: "none" })).body;
    expect(sonnet.thinking).toEqual({ type: "between_tools" });
    expect(sonnet.output_config).toBeUndefined();
    expect((await wire("claude-opus-5-5", { reasoning: "none" })).body.output_config).toBeUndefined();
  });

  test("first-party Opus 5.6 gets progress updates with their beta; Sonnet 5.6 and gateways do not", async () => {
    const opus = await wire("claude-opus-5-6", { reasoning: "high" }, undefined, DIRECT);
    expect(opus.body.thinking).toEqual({ type: "adaptive", display: "updates" });
    expect(opus.beta).toContain("thinking-display-updates-2026-08-18");
    for (const [id, provider] of [["claude-sonnet-5-6", DIRECT], ["claude-opus-5-6", GATEWAY]] as const) {
      const other = await wire(id, { reasoning: "high" }, undefined, provider);
      expect(other.body.thinking).toEqual({ type: "adaptive", display: "summarized" });
      expect(other.beta).not.toContain("thinking-display-updates-2026-08-18");
    }
    expect(defaultsToProgressUpdates("claude-opus-5")).toBe(false);
  });
});

// Every rule is a version floor, so the next release inherits the newest known contract instead of
// repeating the 400s. Only Sonnet 5.5's between_tools is specific to one version.
describe("unreleased versions inherit the newest contract", () => {
  test.each(["claude-opus-5-9", "claude-sonnet-5-9", "claude-sonnet-6-0", "claude-opus-6", "anthropic/claude-sonnet-6.0"])("%s", async modelId => {
    const { body } = await wire(modelId, { reasoning: "none", toolChoice: "required", temperature: 0.2, topP: 0.9 }, [TOOL]);
    expect(body.thinking).toBeUndefined();
    expect(body.output_config).toEqual({ effort: "low" });
    expect(body.tool_choice).toEqual({ type: "auto" });
    expect(body.temperature).toBeUndefined();
    expect(body.top_p).toBeUndefined();
    expect(sidecarThinkingOff(modelId)).toEqual({ output_config: { effort: "low" } });
  });

  test("a future Fable keeps its always-on contract, and an unknown family gets no guessed rule", () => {
    expect(rejectsForcedToolChoice("claude-fable-6")).toBe(true);
    expect(sidecarThinkingOff("claude-fable-6")).toEqual({ output_config: { effort: "low" } });
    for (const rule of [usesAdaptiveThinking, usesBetweenToolsFloor, rejectsForcedToolChoice, rejectsSamplingParameters, defaultsToProgressUpdates]) {
      expect(rule("claude-novel-6")).toBe(false);
    }
  });
});
