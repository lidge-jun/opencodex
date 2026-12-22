import { describe, expect, test } from "bun:test";
import { configSchema } from "../../src/config/schema/config-schema";

describe("modelFeed config", () => {
  test("accepts the optional default-on setting and drops malformed hand edits", () => {
    const modelFeed = configSchema.shape.modelFeed;
    expect(modelFeed.parse({ enabled: false })).toEqual({ enabled: false });
    expect(modelFeed.parse(undefined)).toBeUndefined();
    expect(modelFeed.parse({ enabled: "no" })).toBeUndefined();
    expect(modelFeed.parse({ enabled: true, extra: true })).toBeUndefined();
  });
});
