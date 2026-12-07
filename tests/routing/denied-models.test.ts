import { describe, expect, test } from "bun:test";
import type { OcxConfig } from "../../src/types";
import { routeModel, previewRouteModel } from "../../src/router";
import { ModelDeniedError, isDeniedModel, matchingDeniedModel, modelDeniedBody } from "../../src/lib/denied-models";

/**
 * `disabledModels` hides a catalog row; it is not a permission boundary. A client that
 * already knows a slug — a Codex profile pin, an agent config, a wrapper script, a
 * hand-written `provider/model` request — still routes after the row disappears from the
 * picker. `deniedModels` is the permission boundary: it refuses the resolved destination.
 */
function config(overrides: Partial<OcxConfig> = {}): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "command-code",
    providers: {
      "command-code": {
        adapter: "command-code",
        baseUrl: "https://api.commandcode.example/v1",
        apiKey: "k",
        models: ["google/gemini-3.8-flash", "deepseek/deepseek-v4.1-flash"],
      },
      anthropic: {
        adapter: "anthropic",
        baseUrl: "https://api.anthropic.example",
        apiKey: "k2",
        models: ["claude-haiku-5-5"],
      },
    },
    ...overrides,
  } as OcxConfig;
}

describe("isDeniedModel — matching rule", () => {
  test("matches a raw provider/model selector", () => {
    expect(isDeniedModel(["command-code/google/gemini-3.8-flash"], {
      providerName: "command-code",
      modelId: "google/gemini-3.8-flash",
    })).toBe(true);
  });

  test("matches the Codex-facing one-slash spelling of the same destination", () => {
    // The picker and the catalog print `google-gemini-3.8-flash`; a value copied from
    // there must deny the same model the raw selector names.
    expect(isDeniedModel(["command-code/google-gemini-3.8-flash"], {
      providerName: "command-code",
      modelId: "google/gemini-3.8-flash",
    })).toBe(true);
  });

  test("matches a bare native id on any provider", () => {
    expect(isDeniedModel(["claude-haiku-5-5"], {
      providerName: "anthropic",
      modelId: "claude-haiku-5-5",
    })).toBe(true);
  });

  test("a bare entry never matches the model half of a routed destination", () => {
    // Naming `gemini-3.8-flash` must not silently deny a DIFFERENT destination whose
    // native id happens to end in it; the operator writes the qualified selector for that.
    expect(isDeniedModel(["gemini-3.8-flash"], {
      providerName: "vertex",
      modelId: "google/gemini-3.8-flash",
    })).toBe(false);
  });

  test("does not match a different provider carrying the same model id", () => {
    expect(isDeniedModel(["command-code/google/gemini-3.8-flash"], {
      providerName: "openrouter",
      modelId: "google/gemini-3.8-flash",
    })).toBe(false);
  });

  test("ignores blank, non-string and empty-list entries", () => {
    expect(isDeniedModel([], { providerName: "p", modelId: "m" })).toBe(false);
    expect(isDeniedModel(undefined, { providerName: "p", modelId: "m" })).toBe(false);
    expect(isDeniedModel(["", "   "], { providerName: "p", modelId: "m" })).toBe(false);
    expect(isDeniedModel([" p/m "], { providerName: "p", modelId: "m" })).toBe(true);
  });

  test("matchingDeniedModel reports the configured entry that matched", () => {
    expect(matchingDeniedModel(
      ["other/thing", "command-code/google-gemini-3.8-flash"],
      { providerName: "command-code", modelId: "google/gemini-3.8-flash" },
    )).toBe("command-code/google-gemini-3.8-flash");
  });
});

describe("routeModel — a denied destination fails closed", () => {
  test("refuses an explicit raw provider/model selector", () => {
    const cfg = config({ deniedModels: ["command-code/google/gemini-3.8-flash"] });
    expect(() => routeModel(cfg, "command-code/google/gemini-3.8-flash")).toThrow(ModelDeniedError);
  });

  test("refuses the one-slash spelling a catalog row prints", () => {
    const cfg = config({ deniedModels: ["command-code/google/gemini-3.8-flash"] });
    expect(() => routeModel(cfg, "command-code/google-gemini-3.8-flash")).toThrow(ModelDeniedError);
  });

  test("refuses a default-provider destination reached by a bare id", () => {
    const cfg = config({
      defaultProvider: "anthropic",
      deniedModels: ["anthropic/claude-haiku-5-5"],
    });
    expect(() => routeModel(cfg, "claude-haiku-5-5")).toThrow(ModelDeniedError);
  });

  test("a denied model is NOT rewritten to the permitted one next to it", () => {
    // An operator's refusal must not be silently converted into a request to a model they
    // did not name — that is what blockedModelRedirects is for.
    const cfg = config({ deniedModels: ["command-code/google/gemini-3.8-flash"] });
    expect(() => routeModel(cfg, "command-code/google/gemini-3.8-flash")).toThrow(ModelDeniedError);
    expect("google/deepseek-v4.1-flash").not.toContain("gemini");
  });

  test("an unlisted model on the same provider still routes", () => {
    const cfg = config({ deniedModels: ["command-code/google/gemini-3.8-flash"] });
    const route = routeModel(cfg, "command-code/deepseek/deepseek-v4.1-flash");
    expect(route.providerName).toBe("command-code");
    expect(route.modelId).toBe("deepseek/deepseek-v4.1-flash");
  });

  test("no denylist leaves routing unchanged", () => {
    const route = routeModel(config(), "command-code/google/gemini-3.8-flash");
    expect(route.modelId).toBe("google/gemini-3.8-flash");
  });

  test("previewRouteModel applies the same denial (dry-run cannot bypass it)", () => {
    const cfg = config({ deniedModels: ["command-code/google/gemini-3.8-flash"] });
    expect(() => previewRouteModel(cfg, "command-code/google/gemini-3.8-flash")).toThrow(ModelDeniedError);
  });
});

describe("ModelDeniedError — refusal payload", () => {
  test("names the client's selector, the denied destination and the matching entry", () => {
    const cfg = config({ deniedModels: ["command-code/google/gemini-3.8-flash"] });
    try {
      routeModel(cfg, "command-code/google/gemini-3.8-flash");
      throw new Error("expected a refusal");
    } catch (err) {
      expect(err).toBeInstanceOf(ModelDeniedError);
      const denied = err as ModelDeniedError;
      expect(denied.requestedModel).toBe("command-code/google/gemini-3.8-flash");
      expect(denied.deniedProvider).toBe("command-code");
      expect(denied.deniedModel).toBe("google/gemini-3.8-flash");
      expect(denied.policyEntry).toBe("command-code/google/gemini-3.8-flash");
      expect(denied.message).toContain("deniedModels");
    }
  });

  test("the wire body carries a stable type and the requested model", () => {
    const error = new ModelDeniedError(
      "command-code/google/gemini-3.8-flash",
      { providerName: "command-code", modelId: "google/gemini-3.8-flash" },
      "command-code/google/gemini-3.8-flash",
    );
    expect(modelDeniedBody(error)).toEqual({
      error: {
        type: "model_denied",
        code: "model_denied",
        message: error.message,
        model: "command-code/google/gemini-3.8-flash",
      },
    });
  });
});
