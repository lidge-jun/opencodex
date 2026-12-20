import { describe, expect, test } from "bun:test";
import { providerManagementConfigError } from "../../src/server/auth-cors";
import { providerConfigSchema } from "../../src/config/schema/leaf-validators";
import {
  apiKeyTransportConfigError,
  booleanRecordConfigError,
  mergeModelCapabilities,
  modelAdapterRecordConfigError,
  modelCapabilitiesConfigError,
  modelDisplayNamesConfigError,
  nonBlankStringArrayConfigError,
  normalizeNonBlankStringArray,
  positiveIntegerConfigError,
  positiveIntegerRecordConfigError,
  providerBaseUrlConfigError,
  providerHeadersConfigError,
  projectContextConfigError,
  reasoningSummaryDeliveryRecordConfigError,
  sanitizeModelCapabilitiesForLoad,
  upstreamHttpVersionConfigError,
} from "../../src/config/provider-validation";

describe("provider config validation leaf", () => {
  test("DeepSeek upload consent is a bounded exact-model allowlist at load and write boundaries", () => {
    const base = { adapter: "openai-responses", baseUrl: "https://api.deepseek.com", authMode: "key" };
    for (const value of [
      undefined,
      { "deepseek-flash": { deepseekImageFiles: true } },
      { "deepseek-future-vision": { deepseekImageFiles: false } },
    ]) {
      const candidate = { ...base, modelCapabilities: value };
      expect(providerConfigSchema.safeParse(candidate).success).toBe(true);
      expect(providerManagementConfigError("deepseek", candidate)).toBeNull();
    }
    for (const value of [
      { "deepseek-flash": { deepseekImageFiles: "yes" } },
      { "deepseek-flash": { deepseekImageFiles: null } },
      { " deepseek-flash ": { deepseekImageFiles: true } },
    ]) {
      const candidate = { ...base, modelCapabilities: value };
      expect(providerConfigSchema.safeParse(candidate).success).toBe(false);
      expect(providerManagementConfigError("deepseek", candidate)).toContain("modelCapabilities");
    }
    expect(modelCapabilitiesConfigError({ "deepseek-flash": { deepseekImageFiles: null } }, true)).toBeNull();
    const merged = mergeModelCapabilities(
      { "deepseek-flash": { inputModalities: ["text", "image"], deepseekImageFiles: true } },
      { "deepseek-flash": { deepseekImageFiles: null } },
    );
    expect(merged).toEqual({ "deepseek-flash": { inputModalities: ["text", "image"] } });
    expect(mergeModelCapabilities(
      { "deepseek-flash": { deepseekImageFiles: true } },
      { "deepseek-flash": { deepseekImageFiles: null } },
    )).toBeUndefined();
    expect(sanitizeModelCapabilitiesForLoad({
      "deepseek-flash": { deepseekImageFiles: true },
      "broken": { deepseekImageFiles: "yes", contextTier: "long_context" },
    })).toEqual({
      "deepseek-flash": { deepseekImageFiles: true },
      "broken": { contextTier: "long_context" },
    });
  });

  test("Responses custom-tool support is a strict exact-model boolean capability", () => {
    const base = { adapter: "openai-responses", baseUrl: "https://gateway.example/v1", authMode: "key" };
    const valid = { ...base, modelCapabilities: { gpt: { responsesCustomTools: true }, claude: { responsesCustomTools: false } } };
    expect(providerConfigSchema.safeParse(valid).success).toBe(true);
    expect(providerManagementConfigError("gateway", valid)).toBeNull();
    const invalid = { ...base, modelCapabilities: { claude: { responsesCustomTools: "false" } } };
    expect(providerConfigSchema.safeParse(invalid).success).toBe(false);
    expect(providerManagementConfigError("gateway", invalid)).toContain("boolean");
    expect(mergeModelCapabilities(
      { claude: { inputModalities: ["text"], responsesCustomTools: false } },
      { claude: { responsesCustomTools: null } },
    )).toEqual({ claude: { inputModalities: ["text"] } });
  });

  test("Responses output and web-search compatibility are strict model-scoped booleans", () => {
    const model = "global.amazon.ergo-1.0";
    const otherCase = model.toUpperCase();
    const valid = {
      adapter: "openai-responses",
      baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1",
      authMode: "key",
      modelCapabilities: {
        [model]: { responsesOutputEncryptedContent: false, responsesWebSearchContentTypes: true },
        [otherCase]: { responsesOutputEncryptedContent: true },
      },
    };
    expect(providerConfigSchema.safeParse(valid).success).toBe(true);
    expect(providerManagementConfigError("bedrock", valid)).toBeNull();

    for (const axis of ["responsesOutputEncryptedContent", "responsesWebSearchContentTypes"]) {
      expect(modelCapabilitiesConfigError({ [model]: { [axis]: "false" } })).toContain("must be a boolean");
      expect(modelCapabilitiesConfigError({ [model]: { [axis]: null } })).not.toBeNull();
      expect(modelCapabilitiesConfigError({ [model]: { [axis]: null } }, true)).toBeNull();
    }

    expect(mergeModelCapabilities(
      {
        [model]: { responsesOutputEncryptedContent: false, responsesWebSearchContentTypes: false },
        [otherCase]: { inputModalities: ["text"] },
      },
      { [model]: { responsesOutputEncryptedContent: null } },
    )).toEqual({
      [model]: { responsesWebSearchContentTypes: false },
      [otherCase]: { inputModalities: ["text"] },
    });
    expect(sanitizeModelCapabilitiesForLoad({
      [model]: { responsesOutputEncryptedContent: "false", responsesWebSearchContentTypes: false },
      [otherCase]: { responsesOutputEncryptedContent: true },
    })).toEqual({
      [model]: { responsesWebSearchContentTypes: false },
      [otherCase]: { responsesOutputEncryptedContent: true },
    });
  });

  test("image caps are bounded integers that PATCH can clear", () => {
    const base = { adapter: "openai-chat", baseUrl: "https://api.mistral.ai/v1", authMode: "key" };
    for (const axis of ["mistralMaxImages", "maxImagesPerRequest"] as const) {
      for (const value of [{ "deepseek-v4-1-flash-1017": { [axis]: 20 } }, { "mistral-medium-latest": { [axis]: 1 } }]) {
        const candidate = { ...base, modelCapabilities: value };
        expect(providerConfigSchema.safeParse(candidate).success).toBe(true);
        expect(providerManagementConfigError("mistral", candidate)).toBeNull();
      }
      for (const declaration of [0, 1001, 8.5, "20", null]) {
        const candidate = { ...base, modelCapabilities: { "m": { [axis]: declaration } } };
        expect(providerConfigSchema.safeParse(candidate).success).toBe(false);
        expect(providerManagementConfigError("mistral", candidate)).toContain(`modelCapabilities ${axis}`);
      }
      expect(mergeModelCapabilities({ m: { [axis]: 20, contextTier: "default" } }, { m: { [axis]: null } }))
        .toEqual({ m: { contextTier: "default" } });
      expect(sanitizeModelCapabilitiesForLoad({ m: { [axis]: 20 }, broken: { [axis]: -1, contextTier: "default" } }))
        .toEqual({ m: { [axis]: 20 }, broken: { contextTier: "default" } });
    }
  });

  test("toolCalling is a boolean declaration that PATCH can clear (#9556)", () => {
    const base = { adapter: "openai-chat", baseUrl: "https://api.gbcloud.ai/v1", authMode: "key" };
    for (const declaration of [false, true]) {
      const candidate = { ...base, modelCapabilities: { "NIA/qwen4-35b-a3b": { toolCalling: declaration } } };
      expect(providerConfigSchema.safeParse(candidate).success).toBe(true);
      expect(providerManagementConfigError("nia", candidate)).toBeNull();
    }
    for (const declaration of ["false", 0, null, {}]) {
      const candidate = { ...base, modelCapabilities: { m: { toolCalling: declaration } } };
      expect(providerConfigSchema.safeParse(candidate).success).toBe(false);
      expect(providerManagementConfigError("nia", candidate)).toContain("modelCapabilities toolCalling must be a boolean");
    }
    expect(mergeModelCapabilities({ m: { toolCalling: false, maxImagesPerRequest: 4 } }, { m: { toolCalling: null } }))
      .toEqual({ m: { maxImagesPerRequest: 4 } });
    expect(sanitizeModelCapabilitiesForLoad({ m: { toolCalling: false }, broken: { toolCalling: "no", contextTier: "default" } }))
      .toEqual({ m: { toolCalling: false }, broken: { contextTier: "default" } });
  });

  test("githubCopilotHost accepts only github.com or one ghe.com tenant label", () => {
    const base = {
      adapter: "openai-chat",
      baseUrl: "https://api.githubcopilot.com",
      authMode: "oauth",
      githubCopilotHost: " OctoCorp.GHE.com ",
    };
    expect(providerConfigSchema.parse(base).githubCopilotHost).toBe("octocorp.ghe.com");
    expect(providerManagementConfigError("github-copilot", { ...base, githubCopilotHost: "octocorp.ghe.com" })).toBeNull();
    expect(providerManagementConfigError("github-copilot", { ...base, githubCopilotHost: "github.com" })).toBeNull();
    for (const bad of ["https://octocorp.ghe.com", "a.b.ghe.com", "ghes.example.com", "octocorp.ghe.com:443", "octocorp.ghe.com/path", ""]) {
      expect(providerConfigSchema.safeParse({ ...base, githubCopilotHost: bad }).success).toBe(false);
      expect(providerManagementConfigError("github-copilot", { ...base, githubCopilotHost: bad })).toContain("githubCopilotHost");
    }
    expect(providerManagementConfigError("other", {
      adapter: "openai-chat",
      baseUrl: "https://example.test",
      authMode: "oauth",
      githubCopilotHost: "octocorp.ghe.com",
    })).toContain("githubCopilotHost is valid only for provider github-copilot");
  });

  test("accepts only credential-free HTTP(S) base URLs", () => {
    expect(providerBaseUrlConfigError("https://example.test/v1")).toBeNull();
    expect(providerBaseUrlConfigError("file:///tmp/provider")).toBe("baseUrl must be an http(s) URL");
    expect(providerBaseUrlConfigError("https://user:pass@example.test/v1")).toContain("embedded credentials");
    expect(providerBaseUrlConfigError("https://example.test/v1?token=x")).toContain("query strings");
    expect(providerBaseUrlConfigError("not a url")).toBe("baseUrl must be a valid URL");
  });

  test("rejects sensitive, malformed, non-string, and multiline headers", () => {
    expect(providerHeadersConfigError({ "X-Custom": "ok" })).toBeNull();
    expect(providerHeadersConfigError({ Authorization: "Bearer secret" })).toContain("sensitive header");
    expect(providerHeadersConfigError({ "Bad Header": "x" })).toContain("valid HTTP header names");
    expect(providerHeadersConfigError({ "X-Count": 1 })).toContain("must be a string");
    expect(providerHeadersConfigError({ "X-Custom": "ok\r\nInjected: yes" })).toContain("line breaks");
  });

  test("keeps apiKeyTransport on Anthropic API-key providers only", () => {
    expect(apiKeyTransportConfigError({ adapter: "anthropic", authMode: "key", apiKeyTransport: "bearer" })).toBeNull();
    expect(apiKeyTransportConfigError({ adapter: "openai-chat", authMode: "key", apiKeyTransport: "bearer" })).toContain("anthropic adapter");
    expect(apiKeyTransportConfigError({ adapter: "anthropic", authMode: "oauth", apiKeyTransport: "bearer" })).toContain("API-key authentication");
    expect(apiKeyTransportConfigError({ adapter: "anthropic", authMode: "key", apiKeyTransport: "invalid" as "bearer" })).toContain("x-api-key");
  });

  test("accepts projectContext only on the native Command Code adapter", () => {
    const base = { adapter: "command-code", baseUrl: "https://api.commandcode.ai" };
    expect(providerConfigSchema.safeParse({ ...base, projectContext: "on" }).success).toBe(true);
    expect(providerConfigSchema.safeParse({ ...base, projectContext: "off" }).success).toBe(true);
    expect(providerConfigSchema.safeParse({ ...base, projectContext: "invalid" }).success).toBe(false);
    expect(providerConfigSchema.safeParse({ ...base, adapter: "openai-chat", projectContext: "on" }).success).toBe(false);
    expect(projectContextConfigError({ adapter: "command-code", projectContext: "on" })).toBeNull();
    expect(projectContextConfigError({ adapter: "openai-chat", projectContext: "on" })).toContain("only by");
  });

  test("shares the upstream HTTP-version enum across write and load boundaries", () => {
    for (const value of [undefined, null, "auto", "http1.1", "h1", "http2", "h2"]) {
      expect(upstreamHttpVersionConfigError(value)).toBeNull();
    }
    expect(upstreamHttpVersionConfigError("h3")).toContain("must be one of");
  });

  test("requires own-property positive integer maps", () => {
    expect(positiveIntegerRecordConfigError({ model: 1 }, "limits")).toBeNull();
    expect(positiveIntegerRecordConfigError(Object.create({ inherited: 1 }), "limits")).toContain("own properties");
    expect(positiveIntegerRecordConfigError({ " ": 1 }, "limits")).toContain("nonblank model ids");
    for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "1"]) {
      expect(positiveIntegerConfigError(value, "limit")).toContain("positive finite integer");
    }
  });

  test("validates and normalizes model-id lists in separate phases", () => {
    expect(nonBlankStringArrayConfigError([" model-a ", "model-b"], "models")).toBeNull();
    expect(nonBlankStringArrayConfigError(["model-a", "   "], "models")).toContain("models.1");
    expect(normalizeNonBlankStringArray([" model-a ", "model-a", "model-b"])).toEqual(["model-a", "model-b"]);
  });

  test("validates boolean capability maps before cross-field delivery checks", () => {
    expect(booleanRecordConfigError({ model: true }, "supports")).toBeNull();
    expect(booleanRecordConfigError(Object.create({ model: true }), "supports")).toContain("own properties");
    expect(reasoningSummaryDeliveryRecordConfigError({ model: "sequential" }, { model: true })).toBeNull();
    expect(reasoningSummaryDeliveryRecordConfigError({ model: "unknown" }, { model: true })).toContain("must be one of");
    expect(reasoningSummaryDeliveryRecordConfigError({ model: "sequential" }, { model: false })).toContain("conflicts");
  });

  test("rejects invalid, wire-pinned, and canonical-forward model adapter overrides", () => {
    const keyed = { adapter: "openai-responses", authMode: "key", baseUrl: "https://example.test/v1" };
    expect(modelAdapterRecordConfigError({ model: "openai-chat" }, "modelAdapters", "custom", keyed)).toBeNull();
    expect(modelAdapterRecordConfigError({ model: "anthropic" }, "modelAdapters", "custom", keyed)).toContain("must be one of");
    expect(modelAdapterRecordConfigError(
      { "minimax-m3": "openai-chat" },
      "modelAdapters",
      "opencode-go",
      keyed,
    )).toContain("only speaks one wire");
    expect(modelAdapterRecordConfigError(
      { "gpt-5.5": "openai-chat" },
      "modelAdapters",
      "openai",
      { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex" },
    )).toContain("canonical ChatGPT forward provider");
  });

  test("accepts safe display names for exact provider model ids", () => {
    expect(modelDisplayNamesConfigError(undefined)).toBeNull();
    expect(modelDisplayNamesConfigError({})).toBeNull();
    expect(modelDisplayNamesConfigError({ "models/grok-4.6": "Grok 4.6" })).toBeNull();
    expect(modelDisplayNamesConfigError({ "grok-4.6": "A".repeat(128) })).toBeNull();
  });

  test("rejects unsafe discovered model display name maps", () => {
    expect(modelDisplayNamesConfigError([])).toContain("plain object");
    expect(modelDisplayNamesConfigError(Object.create({ inherited: "Unsafe" }))).toContain("own properties");
    expect(modelDisplayNamesConfigError(Object.fromEntries(
      Array.from({ length: 2_001 }, (_, index) => [`model-${index}`, `Model ${index}`]),
    ))).toContain("at most 2000 entries");
    expect(modelDisplayNamesConfigError({ " ": "Blank key" })).toContain("valid model ids");
    expect(modelDisplayNamesConfigError({ ["m".repeat(1_025)]: "Long key" })).toContain("valid model ids");
    expect(modelDisplayNamesConfigError({ model: 7 })).toContain("must be a string");
    expect(modelDisplayNamesConfigError({ model: "   " })).toContain("nonblank");
    expect(modelDisplayNamesConfigError({ model: "  Grok 4.6  " })).toContain("must be trimmed");
    expect(modelDisplayNamesConfigError({ model: "A".repeat(129) })).toContain("at most 128 characters");
    expect(modelDisplayNamesConfigError({ model: "Grok/4.6" })).toContain("must not contain /");
    expect(modelDisplayNamesConfigError({ model: "Grok\n4.6" })).toContain("control characters");
  });

  test("does not echo a secret shaped model id in display name errors", () => {
    const secretModelId = ["sk", "secret", "model", "id", "123456"].join("-");
    const error = modelDisplayNamesConfigError({ [secretModelId]: "Bad/Name" });
    expect(error).not.toContain(secretModelId);
    expect(error).toContain("[REDACTED]");
  });
});
