import { describe, expect, test } from "bun:test";
import { externalCodexModelProvider } from "../../src/codex/inject/config-toml";
import { classifyCodexRouting } from "../../src/codex/inject/routing-classify";
import { providerTableStart, providerTableString, rootTomlString } from "../../src/codex/injected-marker";

describe("Codex injected marker TOML strings", () => {
  test("decodes escaped basic strings", () => {
    expect(rootTomlString('model_catalog_json = "C:\\\\Users\\\\ocx\\\\catalog.json"', "model_catalog_json"))
      .toBe("C:\\Users\\ocx\\catalog.json");
  });

  test("rejects unterminated basic strings with long backslash runs", () => {
    const malformed = `model_provider = "${"\\".repeat(10_000)}`;
    expect(rootTomlString(malformed, "model_provider")).toBeNull();

    const providerConfig = `[model_providers.opencodex]\nbase_url = "${"\\".repeat(10_000)}`;
    expect(providerTableString(providerConfig, "opencodex", "base_url")).toBeNull();
  });

  test("finds a commented provider table in a CRLF file", () => {
    const config = 'model_provider = "corp"\r\n\r\n[model_providers.corp] # gateway\r\nname = "Corp"\r\nbase_url = "http://127.0.0.1:9000/v1" # local\r\n';
    expect(providerTableStart(config.split("\n"), "corp")).toBe(2);
    expect(providerTableString(config, "corp", "base_url")).toBe("http://127.0.0.1:9000/v1");
    expect(classifyCodexRouting(config)).toBe("custom-local");
  });

  test("a commented table without base_url stays the Codex app placeholder in a CRLF file", () => {
    const lf = 'model_provider = "custom"\n\n[model_providers.custom] # written by the app\nname = "OpenAI"\n';
    expect(externalCodexModelProvider(lf)).toBeNull();
    expect(externalCodexModelProvider(lf.replaceAll("\n", "\r\n"))).toBeNull();
  });
});
