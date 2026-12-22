import { describe, expect, test } from "bun:test";
import { keyLoginDestinationConflict, keyLoginRowForCommit, mergeKeyLoginProviderRow, providerConfigFromKeyLoginProvider } from "../../src/oauth/login-cli";
import { KEY_LOGIN_PROVIDERS } from "../../src/oauth/key-providers";
import type { OcxProviderConfig } from "../../src/types";

describe("key login preserves a custom destination and disabled state", () => {
  test("key rotation keeps a marked reasoning choice at the same destination", () => {
    const fresh = providerConfigFromKeyLoginProvider(KEY_LOGIN_PROVIDERS.deepseek!, "new-key");
    const old: OcxProviderConfig = { adapter: fresh.adapter, baseUrl: fresh.baseUrl, apiKey: "old-key",
      modelReasoningEfforts: { "deepseek-v4-pro": ["high", "xhigh", "max"] },
      userReasoningEffortModels: ["deepseek-v4-pro"] };
    const next = keyLoginRowForCommit("deepseek", fresh, old);
    expect(next.apiKey).toBe("new-key");
    expect(next.modelReasoningEfforts?.["deepseek-v4-pro"]).toEqual(["high", "xhigh", "max"]);
    expect(next.userReasoningEffortModels).toEqual(["deepseek-v4-pro"]);
  });
  test("key rotation takes only reasoning choices from the old row, and only at the same destination", () => {
    const fresh = providerConfigFromKeyLoginProvider(KEY_LOGIN_PROVIDERS.deepseek!, "new-key");
    const old: OcxProviderConfig = { adapter: fresh.adapter, baseUrl: fresh.baseUrl, apiKey: "old-key",
      modelReasoningEfforts: { "deepseek-v4-pro": ["high"] }, userReasoningEffortModels: ["deepseek-v4-pro", "deepseek-v4-flash"] };
    const next = keyLoginRowForCommit("deepseek", structuredClone(fresh), old);
    // The second mark names a list the old row did not hold, so the built-in list stays unmarked.
    expect(next.userReasoningEffortModels).toEqual(["deepseek-v4-pro"]);
    expect(next.modelReasoningEfforts?.["deepseek-v4-flash"]).toEqual(fresh.modelReasoningEfforts!["deepseek-v4-flash"]!);
    expect(JSON.stringify(next)).not.toContain("old-key");
    expect(next.baseUrl).toBe(fresh.baseUrl);
    const elsewhere = keyLoginRowForCommit("deepseek", structuredClone(fresh), { ...old, baseUrl: "https://other.example/v1" });
    expect(elsewhere.userReasoningEffortModels).toBeUndefined();
    expect(elsewhere.modelReasoningEfforts).toEqual(fresh.modelReasoningEfforts!);
  });
  test("allows a key rotation on the built-in destination", () => {
    expect(keyLoginDestinationConflict("subq", {
      adapter: "openai-responses",
      baseUrl: "https://api.subq.ai/v1/",
      apiKey: "sk-old",
      authMode: "key",
    })).toBeUndefined();
  });

  test("refuses a conflicting same-named destination and ignores providers without the guard", () => {
    expect(keyLoginDestinationConflict("subq", {
      adapter: "openai-chat",
      baseUrl: "https://relay.example.test/v1",
      apiKey: "sk-relay",
      authMode: "key",
    })).toContain("already configured with a different destination");
    expect(keyLoginDestinationConflict("umans", {
      adapter: "anthropic",
      baseUrl: "https://relay.example.test",
      apiKey: "sk-relay",
      authMode: "key",
    })).toBeUndefined();
    expect(keyLoginDestinationConflict("subq", undefined)).toBeUndefined();
  });

  test("allows key rotation for a saved destination alias that differs only by adapter", () => {
    expect(keyLoginDestinationConflict("volcengine-coding-plan", {
      adapter: "openai-chat",
      baseUrl: "https://ark.cn-beijing.volces.com/api/coding/v3/",
      apiKey: "sk-old",
      authMode: "key",
    })).toBeUndefined();
    expect(keyLoginDestinationConflict("volcengine-coding-plan", {
      adapter: "openai-chat",
      baseUrl: "https://relay.example.test/api/coding/v3",
      apiKey: "sk-old",
      authMode: "key",
    })).toContain("already configured with a different destination");
  });

  test("refuses a matching URL saved with an adapter the registry does not declare for it", () => {
    // BizRouter gained preserveCustomDestination with its Responses default (2026-12-22), so a
    // saved custom "bizrouter" row on another gateway is now refused rather than overwritten.
    expect(keyLoginDestinationConflict("bizrouter", {
      adapter: "openai-chat",
      baseUrl: "https://relay.example.test/v1",
      apiKey: "sk-relay",
      authMode: "key",
    })).toContain("already configured with a different destination");
    expect(keyLoginDestinationConflict("bizrouter", {
      adapter: "openai-chat",
      baseUrl: "https://api.bizrouter.ai/v1/",
      apiKey: "sk-old",
      authMode: "key",
    })).toBeUndefined();
    expect(keyLoginDestinationConflict("subq", {
      adapter: "google",
      baseUrl: "https://api.subq.ai/v1",
      apiKey: "sk-old",
      authMode: "key",
    })).toContain("already configured with a different destination");
    expect(keyLoginDestinationConflict("runapi", {
      adapter: "anthropic",
      baseUrl: "https://runapi.co/v1",
      apiKey: "sk-old",
      authMode: "key",
    })).toContain("already configured with a different destination");
  });

  test("a key rotation on a destination alias keeps the alias URL and adapter", () => {
    const existing: OcxProviderConfig = {
      adapter: "openai-chat",
      baseUrl: "https://runapi.co/v1",
      apiKey: "sk-old",
      authMode: "key",
    };
    expect(keyLoginDestinationConflict("runapi", existing)).toBeUndefined();
    const replacement = providerConfigFromKeyLoginProvider(KEY_LOGIN_PROVIDERS.runapi!, "sk-rotated");
    expect(replacement.baseUrl).toBe("https://runapi.host/v1");
    const saved = keyLoginRowForCommit("runapi", replacement, existing);
    expect(saved.baseUrl).toBe("https://runapi.co/v1");
    expect(saved.adapter).toBe("openai-chat");
    expect(saved.apiKey).toBe("sk-rotated");
  });

  test("a key rotation on a destination alias keeps the alias row's saved endpoint paths", () => {
    // Canonical rows keep their hand-edited paths too; a different host never inherits them.
    const canonical = { ...providerConfigFromKeyLoginProvider(KEY_LOGIN_PROVIDERS.subq!, "sk-old"),
      responsesPath: "/custom-responses", modelAdapters: { "subq-savant-1.4": "openai-chat" } };
    const rotated = keyLoginRowForCommit("subq", providerConfigFromKeyLoginProvider(KEY_LOGIN_PROVIDERS.subq!, "sk-new"), canonical);
    expect(rotated).toMatchObject({ responsesPath: "/custom-responses", modelAdapters: { "subq-savant-1.4": "openai-chat" }, apiKey: "sk-new" });
    const elsewhere = { ...canonical, baseUrl: "https://relay.example.test/v1" };
    expect(keyLoginRowForCommit("umans", providerConfigFromKeyLoginProvider(KEY_LOGIN_PROVIDERS.umans, "sk-new"), elsewhere).responsesPath)
      .toBeUndefined();
    const existing: OcxProviderConfig = {
      adapter: "openai-chat",
      baseUrl: "https://ark.cn-beijing.volces.com/api/coding/v3",
      apiKey: "sk-old",
      authMode: "key",
      responsesPath: "/responses",
      modelAdapters: { "ark-code-latest": "openai-responses" },
    };
    expect(keyLoginDestinationConflict("volcengine-coding-plan", existing)).toBeUndefined();
    const replacement = providerConfigFromKeyLoginProvider(KEY_LOGIN_PROVIDERS["volcengine-coding-plan"]!, "sk-rotated");
    const saved = keyLoginRowForCommit("volcengine-coding-plan", replacement, existing);
    expect(saved).toMatchObject({
      adapter: "openai-chat",
      baseUrl: "https://ark.cn-beijing.volces.com/api/coding/v3",
      responsesPath: "/responses",
      modelAdapters: { "ark-code-latest": "openai-responses" },
      apiKey: "sk-rotated",
    });
  });

  test("preserves disabled true across a credential update and invents nothing when absent", () => {
    const replacement = providerConfigFromKeyLoginProvider(KEY_LOGIN_PROVIDERS.umans, "sk-rotated");
    const merged = mergeKeyLoginProviderRow(replacement, {
      ...replacement,
      apiKey: "sk-old",
      disabled: true,
    });
    expect(merged.disabled).toBe(true);
    expect(merged.apiKey).toBe("sk-rotated");
    expect(mergeKeyLoginProviderRow(replacement, undefined)).not.toHaveProperty("disabled");
  });

  test("preserves explicit per-model wire choices across a credential update", () => {
    const replacement = providerConfigFromKeyLoginProvider(KEY_LOGIN_PROVIDERS.umans, "sk-rotated");
    const merged = mergeKeyLoginProviderRow(replacement, {
      ...replacement,
      apiKey: "sk-old",
      modelAdapters: { "umans-coder": "openai-chat" },
    });
    expect(merged.modelAdapters).toEqual({ "umans-coder": "openai-chat" });
    expect(mergeKeyLoginProviderRow(replacement, undefined)).not.toHaveProperty("modelAdapters");
  });
});

describe("key login preserves user-configured price overlays", () => {
  test("rotating the API key carries modelCosts onto the replacement row", () => {
    const replacement = providerConfigFromKeyLoginProvider(KEY_LOGIN_PROVIDERS.umans, "sk-rotated");
    const existing: OcxProviderConfig = {
      adapter: "anthropic",
      baseUrl: "https://api.code.umans.ai",
      apiKey: "sk-old",
      modelCosts: {
        "umans-coder": { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
      },
    };
    const merged = mergeKeyLoginProviderRow(replacement, existing);
    expect(merged.apiKey).toBe("sk-rotated");
    expect(merged.modelCosts).toEqual(existing.modelCosts);
  });

  test("a provider without an overlay does not gain the modelCosts key", () => {
    const replacement = providerConfigFromKeyLoginProvider(KEY_LOGIN_PROVIDERS.umans, "sk-new");
    const merged = mergeKeyLoginProviderRow(replacement, undefined);
    expect(merged.modelCosts).toBeUndefined();
  });

  test("an explicit empty overlay is preserved instead of being dropped", () => {
    const replacement = providerConfigFromKeyLoginProvider(KEY_LOGIN_PROVIDERS.umans, "sk-another");
    const existing: OcxProviderConfig = {
      adapter: "anthropic",
      baseUrl: "https://api.code.umans.ai",
      apiKey: "sk-old",
      modelCosts: {},
    };
    const merged = mergeKeyLoginProviderRow(replacement, existing);
    expect(merged.modelCosts).toEqual({});
  });

  test("the merge returns a fresh row so the proxy notify cannot diverge from disk", () => {
    const replacement = providerConfigFromKeyLoginProvider(KEY_LOGIN_PROVIDERS.umans, "sk-fresh");
    const existing: OcxProviderConfig = {
      adapter: "anthropic",
      baseUrl: "https://api.code.umans.ai",
      apiKey: "sk-old",
      modelCosts: { "umans-coder": { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 } },
    };
    const merged = mergeKeyLoginProviderRow(replacement, existing);
    // handleKeyLogin assigns the merged row and passes the same object to
    // notifyRunningProxy; if the helper mutated the preset row instead, the
    // notification would silently use catalog prices until a config reload.
    expect(merged).not.toBe(replacement);
    expect(merged.modelCosts).toEqual(existing.modelCosts);
    expect(replacement.modelCosts).toBeUndefined();
  });
});
