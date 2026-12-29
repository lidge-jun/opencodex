import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { adapterDefinitions } from "../../src/adapters/registry";
import { deriveProviderPresets, providerConfigSeed } from "../../src/providers/derive";
import { isCanonicalOpenRouterTarget } from "../../src/providers/openrouter-routing-contract";
import * as registry from "../../src/providers/registry";
import { REGISTRY_FIELD_MODEL_ID_ROLES } from "../../src/providers/registry/model-ids";
import { repoPath } from "../helpers/repo-root";

const read = (file: string) => readFileSync(repoPath("data/providers", file), "utf8");
const document = () => JSON.parse(read("registry.v1.json"));
const digest = (value: unknown) => Bun.SHA256.hash(JSON.stringify(value, (_, v) =>
  v === isCanonicalOpenRouterTarget ? "openrouter-canonical" : v), "hex");

// Ordered pre-cutover observations at 0b5dda618e. Review any intentional catalog changes
// alongside the digest updates. No second snapshot of the provider data ships in the tree.
test("registry, dashboard and config seeds retain every ordered field and canonical guard", () => {
  expect(digest(registry.PROVIDER_REGISTRY)).toBe("d3e5cf37afee41154410fe1f34f74c96c1b7f9d77493708b2b9df9491e8286ba");
  expect(digest(deriveProviderPresets())).toBe("7c04d7ae660001f371e3ab74ca861393407ed7c2fdf575baaa8ba769cb6129cc");
  expect(digest(registry.PROVIDER_REGISTRY.map(providerConfigSeed))).toBe("7a70e28c661f9ae9242dcffc7ea2b625d13cbe835ad8301df0445510173305e2");
  expect(registry.getProviderRegistryEntry("openrouter")?.modelServiceTierCapabilityBaseUrlGuard).toBe(isCanonicalOpenRouterTarget);
});

test("the shipped registry is completely supported and its hash covers the actual bytes", async () => {
  const { loadProviderRegistry, SUPPORTED_ADAPTERS } = await import("../../src/providers/registry/load");
  expect(Object.keys(SUPPORTED_ADAPTERS).sort()).toEqual(adapterDefinitions().map(([id]) => id).sort());
  expect(registry.PROVIDER_REGISTRY_SHA256).toBe(Bun.SHA256.hash(read("registry.v1.json"), "hex"));
  const data = document();
  expect(loadProviderRegistry(data).unavailable.size).toBe(0);
  expect(registry.PROVIDER_REGISTRY.map(row => row.id)).toEqual(data.providers.map(row => row.id));
  expect(Object.keys(JSON.parse(read("capability-map.json"))).sort()).toEqual(Object.keys(REGISTRY_FIELD_MODEL_ID_ROLES).sort());
  expect(data.providers.find(row => row.id === "nanogpt").evidence.join(" ")).toContain("nano-gpt.com/docs");
});

test("invalid versions, rows, nested behavior, guards and duplicate identities reject the entire document", async () => {
  const { loadProviderRegistry } = await import("../../src/providers/registry/load");
  const row = document().providers.find(row => row.id === "openrouter");
  const load = (changes: object) => loadProviderRegistry({ schemaVersion: 1, providers: [{ ...row, ...changes }] });
  for (const bad of [null, {}, { schemaVersion: 2, providers: [row] }, { schemaVersion: 1, providers: [] },
    { schemaVersion: 1, providers: [row, row] }, { schemaVersion: 1, providers: [row, null] }]) {
    expect(() => loadProviderRegistry(bad)).toThrow();
  }
  for (const bad of [{ baseUrl: "https://user@invalid.test" }, { baseUrl: "https://example.test:abc" }, { authKind: "secret" }, { adapter: "" }, { id: "__proto__" }, { models: [3] },
    { modelDiscovery: { path: "models", extraRule: true } }, { modelServiceTierCapabilityBaseUrlGuard: "constructor" },
    { enablePaidFallback: true }, { requires: [] }, { evidence: 7 }]) expect(() => load(bad)).toThrow();
  expect(load({ metadata: { futureDescription: "ignored" } }).entries[0]).toEqual(registry.getProviderRegistryEntry("openrouter")!);
});

test("an absent or substituted field mapping cannot silently lower requirements", async () => {
  const { loadProviderRegistry } = await import("../../src/providers/registry/load");
  const map = JSON.parse(read("capability-map.json"));
  delete map.foldDeveloperRoleToSystem;
  expect(() => loadProviderRegistry(document(), map)).toThrow(/foldDeveloperRoleToSystem/);
  map.foldDeveloperRoleToSystem = map.adapter;
  expect(() => loadProviderRegistry(document(), map)).toThrow(/foldDeveloperRoleToSystem/);
});

test("future capabilities and adapters isolate one row without disturbing available order", async () => {
  const { loadProviderRegistry } = await import("../../src/providers/registry/load");
  const { providers } = document();
  const [before, row, after] = providers;
  for (const edit of [{ adapter: "future-wire" }, { requires: [...row.requires, "future-capability"] }]) {
    const loaded = loadProviderRegistry({ schemaVersion: 1, providers: [before, { ...row, ...edit }, after] });
    expect(loaded.entries.map(r => r.id)).toEqual([before.id, after.id]);
    expect([...loaded.unavailable.keys()]).toEqual([row.id]);
    expect(loaded.unavailable.get(row.id)?.code).toBe("provider_capability_unsupported");
  }
});

test("internal model-variant fast wires are invalid even on unavailable presets", async () => {
  const { loadProviderRegistry } = await import("../../src/providers/registry/load");
  const data = document();
  const cursor = data.providers.find(row => row.id === "cursor");
  cursor.fastWire.kind = "model-variant";
  cursor.adapter = "future-wire";
  expect(() => loadProviderRegistry(data)).toThrow();
});
