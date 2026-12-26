import { expect, test } from "bun:test";
import { binProviderStatus, isFreeProvider } from "../src/provider-workspace/catalog";
import { providerAuthSurface } from "../src/provider-workspace/auth";
import { formatProviderDisplayName } from "../src/provider-icons";
import { subscriptionCliWarning } from "../src/provider-workspace/subscription-cli";
import type { WorkspaceItem, WorkspaceProvider } from "../src/provider-workspace/catalog";

/**
 * The Mistral Vibe ACP row (adapter `vibe-acp`) drives the locally signed-in Vibe agent: it takes
 * no key, so the configured row is ready, offers no key surface, is not priced as free, and the add
 * form shows the subscription CLI warning pointing at the Mistral API preset instead of a key field.
 */
const row = { name: "mistral-vibe-acp", adapter: "vibe-acp", baseUrl: "https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides", hasApiKey: false, models: ["vibe"] } as unknown as WorkspaceProvider;

test("a configured Mistral Vibe ACP row is ready without a key, has no key surface and is not free", () => {
  expect(binProviderStatus(row)).toBe("ready");
  expect(isFreeProvider({ ...row, keyOptional: true })).toBe(false);
  expect(providerAuthSurface(row as unknown as WorkspaceItem)).toBeNull();
  expect(subscriptionCliWarning(row)).toMatchObject({ cmd: "vibe-acp", apiProvider: "mistral" });
});

test("its display name keeps the brand casing", () => {
  expect(formatProviderDisplayName("mistral-vibe-acp", (key: string) => key)).toBe("Mistral Vibe (ACP)");
});
