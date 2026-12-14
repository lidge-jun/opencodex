import { expect, test } from "bun:test";
import { nativeOpenAiMaxOutputTokens } from "../../src/codex/catalog/metadata";
import { getModelMetadata } from "../../src/generated/model-metadata";
import { resolveOutputCeiling } from "../../src/server/responses/input-admission";
import type { OcxProviderConfig } from "../../src/types";

const CANONICAL_NATIVE: OcxProviderConfig = {
  adapter: "openai-responses",
  baseUrl: "https://chatgpt.com/backend-api/codex",
  authMode: "forward",
};

test("gpt-6.3-astra carries the 128K output ceiling into native and API admission", () => {
  expect(getModelMetadata("openai", "gpt-6.3-astra")?.maxTokens).toBe(128_000);
  expect(getModelMetadata("openai-codex", "gpt-6.3-astra")?.maxTokens).toBe(128_000);
  expect(getModelMetadata("openrouter", "openai/gpt-6.3-astra")?.maxTokens).toBe(128_000);
  expect(nativeOpenAiMaxOutputTokens("gpt-6.3-astra")).toBe(128_000);
  expect(resolveOutputCeiling(CANONICAL_NATIVE, "openai", "gpt-6.3-astra")).toBe(128_000);
});
