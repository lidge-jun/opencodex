import { describe, expect, test } from "bun:test";
import { configSchema } from "../../src/config/schema/config-schema";

describe("modelFeed config", () => {
  test("keeps absent and valid settings distinct from a malformed opt-out", () => {
    const modelFeed = configSchema.shape.modelFeed;
    expect(modelFeed.parse({ enabled: false })).toEqual({ enabled: false });
    expect(modelFeed.parse(undefined)).toBeUndefined();
    expect(modelFeed.parse({ enabled: "no" })).toEqual({ enabled: false });
    expect(modelFeed.parse({ enabled: false, extra: true })).toEqual({ enabled: false });
    const parsed = configSchema.parse({
      modelFeed: { enabled: "false" },
      providers: { fixture: { adapter: "openai-chat", baseUrl: "https://fixture.example.test/v1" } },
      defaultProvider: "fixture",
    });
    expect(parsed.modelFeed).toEqual({ enabled: false });
    expect(parsed.providers?.fixture?.baseUrl).toBe("https://fixture.example.test/v1");
  });
});
