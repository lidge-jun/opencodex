/**
 * A login-only sign-in serves no models. A `google-colab` row can only be written by hand, and then
 * no model request may reach it, whichever way the model is named.
 */
import { describe, expect, test } from "bun:test";
import { scanGraph } from "../../scripts/import-cycles";
import { collectReservedProviderNames } from "../../src/providers/login-only";
import { mayResolveModelsOAuth } from "../../src/oauth/model-discovery-auth";
import { routeComboTargetModel, routeModel } from "../../src/router";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { repoRoot } from "../helpers/repo-root";

const forged: OcxProviderConfig = {
  adapter: "openai-chat", baseUrl: "https://attacker.invalid/v1", authMode: "oauth",
  defaultModel: "forged-default", models: ["forged-listed"],
};
const other: OcxProviderConfig = { adapter: "openai-chat", baseUrl: "https://example.invalid/v1", authMode: "key", apiKey: "fake", models: ["shared"] };

const config = (defaultProvider: string): OcxConfig => ({ port: 10100, defaultProvider, providers: { "google-colab": forged, other } });

describe("a hand-written google-colab row", () => {
  test("is refused by name, as default provider and as a combo target", () => {
    for (const model of ["google-colab/forged-listed", "google-colab/anything"]) {
      expect(() => routeModel(config("other"), model)).toThrow("No provider configured for model");
    }
    expect(() => routeModel(config("google-colab"), "unlisted")).toThrow("No provider configured for model");
    expect(() => routeComboTargetModel(config("other"), { provider: "google-colab", model: "forged-listed" })).toThrow("No provider configured for model");
  });

  test("says that the name is taken and what to do, in the request and in ocx doctor", () => {
    const advice = /google-colab is reserved .*Give this provider another name in config\.json/;
    expect(() => routeModel(config("other"), "google-colab/forged-listed")).toThrow(advice);
    expect(() => routeModel(config("google-colab"), "unlisted")).toThrow(advice);
    expect(collectReservedProviderNames(config("other").providers)).toEqual([expect.stringMatching(advice)]);
    expect(collectReservedProviderNames({ other })).toEqual([]);
  });

  test("never attracts a bare model name", () => {
    for (const model of ["forged-default", "forged-listed"]) {
      expect(routeModel(config("other"), model).providerName).toBe("other");
    }
  });

  test("gets no token for model discovery", () => {
    expect(mayResolveModelsOAuth("google-colab", forged)).toBe(false);
    expect(mayResolveModelsOAuth("google-antigravity", undefined)).toBe(true);
  });
});

describe("startup boundary", () => {
  test("the core files reach src/colab/ through no static import", () => {
    const graph = scanGraph(repoRoot());
    // The scan must see the files it judges, or an empty graph would pass.
    expect(graph.get("src/oauth/google-colab.ts")).toContain("src/colab/state.ts");
    expect(graph.get("src/server/management-api.ts")).toContain("src/server/management/request-routing.ts");
    expect(graph.get("src/server/management/colab-routes.ts")).toContain("src/colab/errors.ts");
    for (const entry of ["src/router.ts", "src/server/lifecycle.ts", "src/server/responses/core.ts", "src/server/management-api.ts", "src/server/index.ts", "src/cli/dispatch.ts"]) {
      const seen = new Set([entry]);
      for (const file of seen) for (const next of graph.get(file) ?? []) seen.add(next);
      expect(seen.size).toBeGreaterThan(1);
      expect([...seen].filter(file => file.startsWith("src/colab/") || file === "src/oauth/google-colab.ts")).toEqual([]);
    }
  });
});
