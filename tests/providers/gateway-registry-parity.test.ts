import { describe, expect, test } from "bun:test";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";

describe("gateway registry parity", () => {
  test("gateway and local presets stay ordered across the extended registry boundary", () => {
    const ids = PROVIDER_REGISTRY.map(entry => entry.id);
    const anchors = ["parallel", "zenmux", "litellm", "antigravity-acp"];
    const positions = anchors.map(id => ids.indexOf(id));
    for (const [i, position] of positions.entries()) {
      expect(position, anchors[i]).toBeGreaterThan(i === 0 ? -1 : positions[i - 1]!);
    }
  });

  test("split-out gateway and local presets retain their public config defaults", () => {
    const zenmux = PROVIDER_REGISTRY.find(entry => entry.id === "zenmux");
    const local = PROVIDER_REGISTRY.find(entry => entry.id === "antigravity-acp");
    expect(zenmux).toMatchObject({
      adapter: "openai-chat", authKind: "key", baseUrl: "https://zenmux.ai/api/v1",
      models: expect.arrayContaining(["moonshotai/kimi-k3"]),
    });
    expect(local).toMatchObject({ adapter: "agy-acp", authKind: "key", keyOptional: true });
    expect(local?.models).toContain(local?.defaultModel);
  });
});
