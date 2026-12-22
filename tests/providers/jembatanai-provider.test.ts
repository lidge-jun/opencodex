import { expect, test } from "bun:test";
import { FREE_PROVIDER_DIRECTORY } from "../../src/providers/free-directory";
import { getProviderRegistryEntry } from "../../src/providers/registry";

test("JembatanAI's one-time trial is a reference, not a credential destination", () => {
  const row = FREE_PROVIDER_DIRECTORY.find(entry => entry.id === "jembatanai");
  expect(row).toMatchObject({
    label: "JembatanAI",
    accessGroups: ["signup-credit"],
    supportLevel: "reference",
    verification: "unverified",
    baseUrl: "",
    discovery: "unsupported",
    liveModels: false,
  });
  expect(getProviderRegistryEntry("jembatanai")).toBeUndefined();
});
