import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { loadConfig, saveConfig } from "../../src/config";
import { armClaudeCodeBaseline, saveConfigPreservingClaudeCode } from "../../src/config/live-reconcile";
import { setPersistedConfigMutationBeforeCommitForTests } from "../../src/config/persisted-mutation";
import { clearModelCache, observeModelCacheRevision, setCached } from "../../src/codex/model-cache";
import { filterCatalogVisibleModels } from "../../src/codex/catalog/model-visibility";
import { captureModelDiscoveryBaseline, finalizeModelDiscovery } from "../../src/providers/new-model-policy-runtime";
import type { OcxConfig } from "../../src/types";
import { createTempHome, type TempHome } from "../helpers/temp-home";

let home: TempHome;
const rows = ["a", "b", "c"].map(id => ({ provider: "vendor", id }));
const stamp = "2026-01-01T00:00:00Z";
function fixture(): OcxConfig {
  return { port: 10100, defaultProvider: "vendor", providers: { vendor: {
    adapter: "openai-chat", baseUrl: "https://fixture.invalid/v1", models: ["a", "b"], newModelPolicy: "off",
  } }, disabledModels: ["vendor/b"], modelDiscovery: {
    knownModels: { vendor: { ids: ["a", "b"], removed: [], updatedAt: stamp } },
  } };
}
const bytes = () => readFileSync(home.path("config.json"), "utf8");
function complete(config: OcxConfig, providers = ["vendor"]) {
  return finalizeModelDiscovery(config, captureModelDiscoveryBaseline(config), rows, providers, new Map());
}
beforeEach(() => { home = createTempHome("ocx-arrival-persistence-"); });
afterEach(() => {
  setPersistedConfigMutationBeforeCommitForTests(null);
  clearModelCache("vendor");
  home.remove();
});

test("discovery persists arrival and disable together, then preserves a manual enable without rewriting", () => {
  saveConfig(fixture());
  const config = loadConfig();
  expect(complete(config)).toBe(true);
  expect(loadConfig().disabledModels).toEqual(["vendor/b", "vendor/c"]);
  expect(loadConfig().modelDiscovery?.knownModels?.vendor.ids).toEqual(["a", "b", "c"]);
  const enabled = loadConfig();
  enabled.disabledModels = ["vendor/b"];
  saveConfig(enabled);
  const before = bytes();
  expect(complete(config)).toBe(true);
  expect(config.disabledModels).toEqual(["vendor/b"]);
  expect(bytes()).toBe(before);
});

test("a concurrent writer's manual enable and unrelated edit survive mutation rebasing", () => {
  saveConfig(fixture());
  const config = loadConfig();
  setPersistedConfigMutationBeforeCommitForTests(() => {
    const concurrent = loadConfig();
    concurrent.modelDiscovery!.knownModels!.vendor.ids.push("c");
    concurrent.disabledModels = ["vendor/b"];
    concurrent.defaultModel = "a";
    writeFileSync(home.path("config.json"), JSON.stringify(concurrent));
  });
  expect(complete(config)).toBe(true);
  expect(config.disabledModels).toEqual(["vendor/b"]);
  expect(loadConfig().defaultModel).toBe("a");
});

test("stale discovery cannot update a replaced provider or expose an uncommitted result", () => {
  saveConfig(fixture());
  const config = loadConfig();
  const baseline = captureModelDiscoveryBaseline(config);
  const replacement = loadConfig();
  replacement.providers.vendor.baseUrl = "https://replacement.invalid/v1";
  saveConfig(replacement);
  const before = bytes();
  expect(finalizeModelDiscovery(config, baseline, rows, ["vendor"], new Map())).toBe(false);
  expect(bytes()).toBe(before);
  expect(config.modelDiscovery?.knownModels?.vendor.ids).toEqual(["a", "b"]);
});

test("a superseded cache snapshot is refused before advancing the baseline", () => {
  saveConfig(fixture());
  const config = loadConfig();
  const baseline = captureModelDiscoveryBaseline(config);
  const revisions = new Map([["vendor", observeModelCacheRevision("vendor")]]);
  setCached("vendor", rows);
  const before = bytes();
  expect(finalizeModelDiscovery(config, baseline, rows, ["vendor"], revisions)).toBe(false);
  expect(bytes()).toBe(before);
});

test("degraded discovery never advances the baseline or records arrivals", () => {
  saveConfig(fixture());
  const config = loadConfig();
  const before = bytes();
  expect(complete(config, [])).toBe(true);
  expect(bytes()).toBe(before);
  expect(config.modelDiscovery?.recentArrivals).toBeUndefined();
});

test("a first authoritative discovery bootstraps without hiding the existing catalog", () => {
  const initial = fixture();
  delete initial.modelDiscovery;
  saveConfig(initial);
  const config = loadConfig();
  expect(complete(config)).toBe(true);
  expect(config.disabledModels).toEqual(["vendor/b"]);
  expect(loadConfig().modelDiscovery?.knownModels?.vendor.ids).toEqual(["a", "b", "c"]);
});

test("standalone and unrelated synthetic configurations never replace persisted provider state", () => {
  const standalone = fixture();
  expect(complete(standalone)).toBe(true);
  expect(standalone.disabledModels).toContain("vendor/c");
  const persisted = fixture();
  persisted.providers.vendor.baseUrl = "https://other.invalid/v1";
  saveConfig(persisted);
  const before = bytes();
  expect(complete(fixture())).toBe(true);
  expect(bytes()).toBe(before);
});

test("failed persistence refuses publication and does not advance in-memory discovery", () => {
  saveConfig(fixture());
  const config = loadConfig();
  setPersistedConfigMutationBeforeCommitForTests(() => writeFileSync(home.path("config.json"), "invalid"));
  expect(complete(config)).toBe(false);
  expect(config.modelDiscovery?.knownModels?.vendor.ids).toEqual(["a", "b"]);
  expect(config.disabledModels).toEqual(["vendor/b"]);
  expect(bytes()).toBe("invalid");
});

test("repeated discovery of a partial roster does not write or advance removal grace", () => {
  saveConfig(fixture());
  const config = loadConfig();
  const before = bytes();
  for (let poll = 0; poll < 4; poll++) {
    expect(finalizeModelDiscovery(config, captureModelDiscoveryBaseline(config),
      [{ provider: "vendor", id: "a" }], ["vendor"], new Map())).toBe(true);
  }
  expect(bytes()).toBe(before);
  expect(config.modelDiscovery?.knownModels?.vendor.ids).toEqual(["a", "b"]);
  expect(config.modelDiscovery?.knownModels?.vendor.missing).toBeUndefined();
});

test("a stale file-backed discovery preserves another writer's enabled model through an unrelated save", () => {
  saveConfig(fixture());
  const config = loadConfig();
  armClaudeCodeBaseline(config);
  const concurrent = loadConfig();
  concurrent.providers.vendor.models!.push("c");
  concurrent.modelDiscovery!.knownModels!.vendor.ids.push("c");
  saveConfig(concurrent);
  const before = bytes();

  const published = complete(config);
  expect(bytes()).toBe(before);
  config.contextCapValue = 320000;
  saveConfigPreservingClaudeCode(config);
  expect(loadConfig().disabledModels).toEqual(["vendor/b"]);
  expect(loadConfig().providers.vendor.models).toEqual(["a", "b", "c"]);
  expect(loadConfig().contextCapValue).toBe(320000);
  expect(config.disabledModels).toEqual(["vendor/b"]);
  expect(published).toBe(false);
});

test("a read projection preserves a concurrent manual enable through the live writer's later save", () => {
  saveConfig(fixture());
  const config = loadConfig();
  armClaudeCodeBaseline(config);
  const concurrent = loadConfig();
  concurrent.providers.vendor.models!.push("c");
  concurrent.modelDiscovery!.knownModels!.vendor.ids.push("c");
  saveConfig(concurrent);
  const before = bytes();
  const liveBefore = structuredClone(config);
  let projection: OcxConfig | undefined;
  expect(finalizeModelDiscovery(config, captureModelDiscoveryBaseline(config), rows, ["vendor"],
    new Map(), projected => { projection = projected; })).toBe(true);
  expect(projection?.disabledModels).toEqual(["vendor/b", "vendor/c"]);
  expect(projection?.modelDiscovery?.knownModels?.vendor.ids).toEqual(["a", "b", "c"]);
  expect(config).toEqual(liveBefore);
  expect(bytes()).toBe(before);
  config.contextCapValue = 320000;
  saveConfigPreservingClaudeCode(config);
  expect(loadConfig().disabledModels).toEqual(["vendor/b"]);
  expect(loadConfig().providers.vendor.models).toEqual(["a", "b", "c"]);
  expect(loadConfig().contextCapValue).toBe(320000);
});


test.each([false, true])("an unarmed file-backed caller rejects stale discovery (detached baseline: %s)", detached => {
  saveConfig(fixture());
  const config = loadConfig();
  const concurrent = loadConfig();
  concurrent.providers.vendor.models!.push("c");
  concurrent.modelDiscovery!.knownModels!.vendor.ids.push("c");
  saveConfig(concurrent);
  const before = bytes();
  const input = detached ? structuredClone(config) : config;
  const baseline = captureModelDiscoveryBaseline(input);
  expect(finalizeModelDiscovery(config, baseline, rows, ["vendor"], new Map())).toBe(false);
  expect(config.disabledModels).toEqual(["vendor/b"]);
  expect(config.modelDiscovery?.knownModels?.vendor.ids).toEqual(["a", "b"]);
  expect(bytes()).toBe(before);
});

test("a file-backed provider replaced before discovery cannot be treated as synthetic", () => {
  saveConfig(fixture());
  const config = loadConfig();
  const replacement = loadConfig();
  replacement.providers.vendor.baseUrl = "https://replacement.invalid/v1";
  saveConfig(replacement);
  const before = bytes();
  expect(complete(config)).toBe(false);
  expect(config.disabledModels).toEqual(["vendor/b"]);
  expect(bytes()).toBe(before);
});

test("file-backed discovery cannot publish to a different config home", () => {
  saveConfig(fixture());
  const config = loadConfig();
  const other = createTempHome("ocx-arrival-other-home-");
  try {
    saveConfig(fixture());
    const before = readFileSync(other.path("config.json"), "utf8");
    expect(complete(config)).toBe(false);
    expect(config.disabledModels).toEqual(["vendor/b"]);
    expect(readFileSync(other.path("config.json"), "utf8")).toBe(before);
  } finally {
    other.remove();
  }
});

function admitFixture(): OcxConfig {
  const config = fixture();
  config.providers.vendor.newModelPolicy = "admit";
  config.providers.vendor.selectedModels = ["a"];
  return config;
}

test.each(["admit", "off"] as const)("a published %s choice survives a failed discovery finalizer", policy => {
  saveConfig(policy === "admit" ? admitFixture() : fixture());
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  const db = new Database(home.path("config-mutation.sqlite"), { create: false });
  try {
    db.exec("CREATE TRIGGER fail_discovery BEFORE UPDATE ON config_generation BEGIN SELECT RAISE(ABORT, 'fixture'); END");
    expect(complete(live)).toBe(false);
    const disk = loadConfig();
    expect(disk.modelDiscovery?.knownModels?.vendor.ids).toEqual(["a", "b", "c"]);
    if (policy === "admit") expect(disk.providers.vendor.selectedModels).toEqual(["a", "c"]);
    else expect(disk.disabledModels).toContain("vendor/c");
    expect(live.providers.vendor.selectedModels).toEqual(disk.providers.vendor.selectedModels);
    expect(live.disabledModels).toEqual(disk.disabledModels);
    expect(live.modelDiscovery).toEqual(disk.modelDiscovery);
    db.exec("DROP TRIGGER fail_discovery");
    const saved = bytes();
    expect(complete(live)).toBe(true);
    expect(bytes()).toBe(saved);
  } finally {
    db.close();
  }
});

test("a failed discovery with competing edits adopts no tentative selection", () => {
  saveConfig(admitFixture());
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  const previous = structuredClone(live.modelDiscovery);
  setPersistedConfigMutationBeforeCommitForTests(() => {
    const newer = loadConfig();
    newer.providers.vendor.selectedModels = ["b"];
    writeFileSync(home.path("config.json"), JSON.stringify(newer));
    throw new Error("fixture interrupted before publication");
  });
  expect(complete(live)).toBe(false);
  expect(live.providers.vendor.selectedModels).toEqual(["a"]);
  expect(live.modelDiscovery).toEqual(previous);
  expect(loadConfig().providers.vendor.selectedModels).toEqual(["b"]);
});

test.each(["off", "admit"] as const)("a full %s list rotates on disk and in the running catalog", policy => {
  const initial = policy === "admit" ? admitFixture() : fixture();
  initial.modelDiscovery!.knownModels!.vendor!.separateLimits = true;
  saveConfig(initial);
  const cfg = loadConfig();
  armClaudeCodeBaseline(cfg);
  const current = (c: OcxConfig) => policy === "admit" ? c.providers.vendor.selectedModels! : c.disabledModels!;
  const next = (i: number) => Array.from({ length: 2_000 }, (_, j) => ({
    provider: "vendor", id: `model-${i}-${j}`,
  }));
  let live = cfg;
  for (const round of [0, 1, 2, 3]) {
    if (round === 2) live = loadConfig();
    const roster = next(round);
    expect(finalizeModelDiscovery(live, captureModelDiscoveryBaseline(live), roster, ["vendor"], new Map())).toBe(true);
    expect(current(live)).toEqual(current(loadConfig()));
    expect(current(live).length).toBeLessThanOrEqual(4_001);
    expect(filterCatalogVisibleModels(roster as never, live)).toHaveLength(policy === "off" ? 0 : 2_000);
  }
  expect(current(live)[0]).toBe(policy === "admit" ? "a" : "vendor/b");
  expect(current(live)).not.toContain(policy === "admit" ? "model-0-0" : "vendor/model-0-0");
  const before = bytes();
  expect(finalizeModelDiscovery(live, captureModelDiscoveryBaseline(live), next(3), ["vendor"], new Map())).toBe(true);
  expect(bytes()).toBe(before);
});

test("#8236 an admitted arrival reaches the running config and survives a later selection save", () => {
  saveConfig(admitFixture());
  const config = loadConfig();
  armClaudeCodeBaseline(config);
  expect(complete(config)).toBe(true);
  expect(loadConfig().providers.vendor.selectedModels).toEqual(["a", "c"]);
  // The current process sees the admission without a restart.
  expect(config.providers.vendor.selectedModels).toEqual(["a", "c"]);
  expect(filterCatalogVisibleModels(rows as never, config).map(model => model.id)).toEqual(["a", "c"]);
  // A later picker save round-trips the live list; it must not drop the admitted id.
  config.providers.vendor.selectedModels = [...config.providers.vendor.selectedModels!, "b"];
  saveConfigPreservingClaudeCode(config);
  expect(loadConfig().providers.vendor.selectedModels).toEqual(["a", "c", "b"]);
});

test("#8236 a read projection admits only into the projection, never the live selection", () => {
  saveConfig(admitFixture());
  const config = loadConfig();
  armClaudeCodeBaseline(config);
  const concurrent = loadConfig();
  concurrent.providers.vendor.models!.push("c");
  saveConfig(concurrent);
  const before = bytes();
  const liveBefore = structuredClone(config);
  let projection: OcxConfig | undefined;
  expect(finalizeModelDiscovery(config, captureModelDiscoveryBaseline(config), rows, ["vendor"],
    new Map(), projected => { projection = projected; })).toBe(true);
  expect(projection?.providers.vendor.selectedModels).toEqual(["a", "c"]);
  expect(config).toEqual(liveBefore);
  expect(bytes()).toBe(before);
});
