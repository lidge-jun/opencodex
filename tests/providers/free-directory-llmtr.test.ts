import { describe, expect, test } from "bun:test";
import { resolveProviderModelDiscovery } from "../../src/providers/model-discovery";

// Sibling of provider-registry-parity.test.ts, which sits at the file-size ratchet threshold.
describe("free-provider directory: LLMTR", () => {
  test("a provider pointed at LLMTR's host gets no directory discovery filter", () => {
    const provider = { adapter: "openai-chat", baseUrl: "https://llmtr.com/v1", authMode: "key" };
    expect(resolveProviderModelDiscovery("llmtr", provider).spec).toBeUndefined();
  });
});
