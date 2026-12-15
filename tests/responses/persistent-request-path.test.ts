import { expect, test } from "bun:test";
import { parseRequest } from "../../src/responses/parser";
import { normalizeThinkingOptions } from "../../src/clients/reasoning-controls";
import { mapReasoningEffort } from "../../src/reasoning-effort";
import { nativeEffortClamp } from "../../src/codex/catalog/effort";
import { applyChatEffortCap, applyEffortCap, applyPinnedEffort, supportedLadderFor } from "../../src/server/effort-policy";
import { extractLatestConfigurationUpdateEffort } from "../../src/server/responses/configuration-update-effort";
import { mapRoutedResponsesReasoningEffort } from "../../src/adapters/openai-responses/reasoning";
import { createResponsesPassthroughAdapter } from "../../src/adapters/openai-responses";
import { withTestTranslatorBudget } from "../helpers/translator-budget";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";

const provider: OcxProviderConfig = { adapter: "openai-responses", baseUrl: "https://example.invalid" };
const native = { ...provider, baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" as const, pinnedReasoningEffort: "high" };
const config = { port: 10100, providers: {}, defaultProvider: "openai", effortCap: "medium" } as OcxConfig;
const request = () => parseRequest({ model: "gpt-6.3-astra", input: "hello", reasoning: { effort: "disabled" } });

test("Persistent parses as active reasoning", () => {
  const parsed = request();
  expect(parsed.options.reasoning).toBe("disabled");
  expect(parsed.options.hideThinkingSummary).toBeUndefined();
});

test("native and routed Persistent effort respects model capability", () => {
  expect(nativeEffortClamp("gpt-6.3-astra", "persistent")).toBe("disabled");
  expect(nativeEffortClamp("gpt-6.3-astra", "disabled")).toBeNull();
  expect(nativeEffortClamp("gpt-6.1-terra", "disabled")).toBe(nativeEffortClamp("gpt-6.1-terra", "max") ?? "max");
  const opted = { ...provider, modelReasoningEfforts: { model: ["low", "high", "persistent"] } };
  const ordinary = { ...provider, modelReasoningEfforts: { model: ["low", "high"] } };
  for (const [route, expected] of [[opted, "disabled"], [ordinary, "high"]] as const) {
    const options = { reasoning: "persistent" };
    normalizeThinkingOptions(route, "model", options);
    expect(options.reasoning).toBe(expected);
    expect(mapReasoningEffort(route, "model", "disabled")).toBe(expected);
    expect(mapRoutedResponsesReasoningEffort({ reasoning: { effort: "disabled" } }, route, "model")).toEqual({ reasoning: { effort: expected } });
  }
  expect(mapRoutedResponsesReasoningEffort({ reasoning: { effort: "disabled" } }, provider, "model")).toEqual({ reasoning: { effort: "max" } });
  // Persistent resolves before alias lookup: a non-opted route uses its top rung's alias and never
  // a Persistent spelling from the map; an opted route always receives Codex's wire value.
  expect(mapReasoningEffort({ ...provider, reasoningEffortMap: { disabled: "disabled" } }, "model", "disabled")).toBe("max");
  expect(mapReasoningEffort({ ...provider, reasoningEffortMap: { max: "high" } }, "model", "persistent")).toBe("high");
  expect(mapReasoningEffort({ ...opted, reasoningEffortMap: { persistent: "persistent" } }, "model", "persistent")).toBe("disabled");
  expect(mapRoutedResponsesReasoningEffort({ reasoning: { effort: "disabled", summary: "auto" } }, { ...provider, reasoningEffortMap: { max: "__omit__" } }, "model")).toEqual({ reasoning: { summary: "auto" } });
});

test("only the canonical ChatGPT forward destination counts as native Persistent", () => {
  const relay = { ...provider, baseUrl: "https://relay.example.invalid/codex", authMode: "forward" as const, pinnedReasoningEffort: "high" };
  const relayRoute = { provider: relay, modelId: "gpt-6.3-astra" };
  const pinned = request();
  expect(applyPinnedEffort(pinned, relayRoute)?.to).toBe("high");
  expect(supportedLadderFor(relayRoute) ?? []).not.toContain("persistent");
  expect(mapRoutedResponsesReasoningEffort({ reasoning: { effort: "disabled" } }, relay, "gpt-6.3-astra")).toEqual({ reasoning: { effort: "max" } });
  expect(mapRoutedResponsesReasoningEffort({ reasoning: { effort: "high" } }, relay, "gpt-6.3-astra")).toEqual({ reasoning: { effort: "high" } });
  expect(mapRoutedResponsesReasoningEffort({ reasoning: { effort: "disabled" } }, native, "gpt-6.3-astra")).toEqual({ reasoning: { effort: "disabled" } });
  // A provider entry under another name on the canonical destination skips the server's native
  // clamp, so the adapter applies it to Persistent spellings itself.
  expect(mapRoutedResponsesReasoningEffort({ reasoning: { effort: "persistent" } }, native, "gpt-6.3-astra")).toEqual({ reasoning: { effort: "disabled" } });
  expect(mapRoutedResponsesReasoningEffort({ reasoning: { effort: "disabled" } }, native, "gpt-6.1-terra"))
    .toEqual({ reasoning: { effort: nativeEffortClamp("gpt-6.1-terra", "max") ?? "max" } });
  expect(mapRoutedResponsesReasoningEffort({ reasoning: { effort: "high" } }, native, "gpt-6.1-terra")).toEqual({ reasoning: { effort: "high" } });
});

test("a canonical forward provider under another name keeps Persistent through normalization and caps", () => {
  const route = { provider: native, modelId: "gpt-6.3-astra" };
  const parsed = request();
  normalizeThinkingOptions(native, "gpt-6.3-astra", parsed.options);
  expect(parsed.options.reasoning).toBe("disabled");
  expect(applyEffortCap(parsed, new Headers(), config, supportedLadderFor(route))).toBeNull();
  expect(parsed._rawBody?.reasoning?.effort).toBe("disabled");
  const persistent = parseRequest({ model: "gpt-6.3-astra", input: "hello", reasoning: { effort: "persistent" } });
  normalizeThinkingOptions(native, "gpt-6.3-astra", persistent.options);
  expect(persistent.options.reasoning).toBe("disabled");
  const unsupported = request();
  normalizeThinkingOptions(native, "gpt-6.1-terra", unsupported.options);
  expect(unsupported.options.reasoning).toBe(nativeEffortClamp("gpt-6.1-terra", "max") ?? "max");
});

test("pins and caps preserve supported Persistent and lower unsupported Persistent", () => {
  const supportedRoute = { provider: native, modelId: "gpt-6.3-astra" };
  const unsupportedRoute = { provider: native, modelId: "gpt-6.1-terra" };
  const supported = request();
  expect(applyPinnedEffort(supported, supportedRoute)).toBeNull();
  expect(applyEffortCap(supported, new Headers(), config, supportedLadderFor(supportedRoute))).toBeNull();
  expect(supported.options.reasoning).toBe("disabled");
  const unsupported = request();
  expect(applyPinnedEffort(unsupported, unsupportedRoute)?.to).toBe("high");
  const capped = request();
  expect(applyEffortCap(capped, new Headers(), config, supportedLadderFor(unsupportedRoute))?.to).toBe("medium");
  expect(capped._rawBody?.reasoning?.effort).toBe("medium");
  const chat = { reasoning_effort: "disabled" };
  expect(applyChatEffortCap(chat, new Headers(), config, supportedLadderFor(unsupportedRoute))?.to).toBe("medium");
  expect(chat.reasoning_effort).toBe("medium");
  const rawOnly = request();
  delete rawOnly.options.reasoning;
  expect(applyPinnedEffort(rawOnly, supportedRoute)).toBeNull();
  const empty = request();
  expect(applyEffortCap(empty, new Headers(), config, [])?.to).toBe("none");
  const lowCeiling = request();
  expect(applyEffortCap(lowCeiling, new Headers(), { ...config, effortCap: "low" }, ["high", "persistent"])).toBeNull();
  const supportedChat = { reasoning_effort: "disabled" };
  expect(applyChatEffortCap(supportedChat, new Headers(), config, ["high", "persistent"])).toBeNull();
});

test("configuration updates extract Persistent wire effort", () => {
  expect(extractLatestConfigurationUpdateEffort({ input: [{ type: "configuration_update", reasoning: { effort: "disabled" } }] })).toBe("disabled");
});

test("replayed Persistent configuration follows the outbound native model without mutating input", () => {
  for (const [model, incoming, expected] of [["gpt-6.1-terra", "disabled", nativeEffortClamp("gpt-6.1-terra", "max") ?? "max"], ["gpt-6.3-astra", "disabled", "disabled"], ["gpt-6.3-astra", "persistent", "disabled"]]) {
    const item = { type: "configuration_update", reasoning: { effort: incoming } };
    const body = { model, input: [item, { role: "user", content: "hello" }] };
    const adapter = withTestTranslatorBudget(createResponsesPassthroughAdapter(native));
    const wire = JSON.parse(adapter.buildRequest(parseRequest(body)).body);
    expect(wire.input.find((entry: { type?: string }) => entry.type === "configuration_update").reasoning.effort).toBe(expected);
    expect(item.reasoning.effort).toBe(incoming);
  }
});
