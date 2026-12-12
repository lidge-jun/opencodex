import { describe, expect, test } from "bun:test";
import {
  classifyExternalModel,
  gatewayInboundProtocols,
  policyDestinations,
} from "../src/api-access-models";

describe("classifyExternalModel", () => {
  test("keeps bare native OpenAI ids and marks them native via owned_by", () => {
    expect(classifyExternalModel({ id: "gpt-5.5", owned_by: "openai" })).toEqual({
      id: "gpt-5.5",
      displayName: "gpt-5.5",
      provider: "openai",
      native: true,
      custom: false,
    });
  });

  test("classifies bare combo aliases from the explicit marker without rewriting the id", () => {
    expect(classifyExternalModel({ id: "fast-chat", owned_by: "openai", is_combo: true })).toEqual({
      id: "fast-chat",
      displayName: "fast-chat",
      provider: "combo",
      native: false,
      custom: false,
    });
  });

  test("classifies bare provider aliases from owned_by", () => {
    expect(classifyExternalModel({ id: "flash-lite", owned_by: "gemini" })).toEqual({
      id: "flash-lite",
      displayName: "flash-lite",
      provider: "gemini",
      native: false,
      custom: true,
    });
  });

  test("keeps namespaced provider ids", () => {
    expect(classifyExternalModel({ id: "anthropic/claude-sonnet-4-6", owned_by: "anthropic" })).toEqual({
      id: "anthropic/claude-sonnet-4-6",
      displayName: "anthropic/claude-sonnet-4-6",
      provider: "anthropic",
      native: false,
      custom: true,
    });
  });

  test("keeps the routed identity of a row published under an alias id", () => {
    const row = classifyExternalModel({ id: "SEK-glm-4.7-flash", owned_by: "seek", native_id: "seek/glm-4.7-flash" });
    expect(row.id).toBe("SEK-glm-4.7-flash");
    expect(row.nativeId).toBe("seek/glm-4.7-flash");
  });

  test("keeps the policy destination of an account-qualified row", () => {
    const row = classifyExternalModel({ id: "work/gpt-5.5", owned_by: "openai", policy_id: "openai/gpt-5.5" });
    expect(row.id).toBe("work/gpt-5.5");
    expect(row.policyId).toBe("openai/gpt-5.5");
    expect(row.nativeId).toBeUndefined();
  });
});

describe("policyDestinations", () => {
  test("names what the server matches: routed ids, without selector rows or combos", () => {
    const rows = [
      { id: "gpt-5.5", owned_by: "openai" },
      { id: "gpt-5.5--fast", owned_by: "openai" },
      { id: "cursor/gpt-5", owned_by: "cursor" },
      { id: "cursor/gpt-5--high", owned_by: "cursor" },
      { id: "SEK-glm-4.7-flash", owned_by: "seek", native_id: "seek/glm-4.7-flash" },
      { id: "SEK-glm-4.7-flash--fast", owned_by: "seek", native_id: "seek/glm-4.7-flash" },
      { id: "anthropic/claude-sonnet-4-6", owned_by: "anthropic", alias_of: "anthropic/sonnet" },
      { id: "fast-chat", owned_by: "openai", is_combo: true },
    ].map(classifyExternalModel);
    expect(policyDestinations(rows)).toEqual([
      { id: "gpt-5.5", provider: "openai" },
      { id: "cursor/gpt-5", provider: "cursor" },
      { id: "seek/glm-4.7-flash", provider: "seek" },
      { id: "anthropic/claude-sonnet-4-6", provider: "anthropic" },
    ]);
  });

  test("keeps an id with a double dash when no listed base explains it", () => {
    const rows = [classifyExternalModel({ id: "local/model--v2", owned_by: "local" })];
    expect(policyDestinations(rows)).toEqual([{ id: "local/model--v2", provider: "local" }]);
  });

  test("keeps a double-dash id beside its base when the suffix is no selector", () => {
    const rows = [
      classifyExternalModel({ id: "local/model", owned_by: "local" }),
      classifyExternalModel({ id: "local/model--v2", owned_by: "local" }),
    ];
    expect(policyDestinations(rows)).toEqual([
      { id: "local/model", provider: "local" },
      { id: "local/model--v2", provider: "local" },
    ]);
  });

  test("names account-qualified rows and their effort and fast siblings by policy_id", () => {
    const rows = [
      { id: "work/gpt-5.5", owned_by: "openai", policy_id: "openai/gpt-5.5" },
      { id: "work/gpt-5.5--high", owned_by: "openai", policy_id: "openai/gpt-5.5" },
      { id: "work/gpt-5.5--fast", owned_by: "openai", policy_id: "openai/gpt-5.5" },
      { id: "home/gpt-5.5", owned_by: "openai", policy_id: "openai/gpt-5.5" },
      { id: "home/gpt-5.4-mini", owned_by: "openai", policy_id: "openai/gpt-5.4-mini" },
    ].map(classifyExternalModel);
    expect(policyDestinations(rows)).toEqual([
      { id: "openai/gpt-5.5", provider: "openai" },
      { id: "openai/gpt-5.4-mini", provider: "openai" },
    ]);
  });
});

describe("gatewayInboundProtocols", () => {
  test("lists gateway protocols and hides Messages when Claude inbound is off", () => {
    expect(gatewayInboundProtocols(true)).toEqual(["responses", "chat", "messages"]);
    expect(gatewayInboundProtocols(false)).toEqual(["responses", "chat"]);
  });
});
