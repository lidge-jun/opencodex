import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getConfigPath, getDefaultConfig, loadConfig, saveConfig } from "../../src/config";
import { providerConfigSeed } from "../../src/providers/derive";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { removeTreeWithRetry } from "../helpers/remove-tree";

test("every shipped provider retains its pre-cutover persisted and reloaded config", () => {
  const home = mkdtempSync(join(tmpdir(), "ocx-registry-config-"));
  const previous = process.env.OPENCODEX_HOME;
  try {
    process.env.OPENCODEX_HOME = home;
    const providers = Object.fromEntries(PROVIDER_REGISTRY.map(row => [row.id, providerConfigSeed(row)]));
    saveConfig({ ...getDefaultConfig(), providers, defaultProvider: "openai" });
    const persisted = JSON.parse(readFileSync(getConfigPath(), "utf8")).providers;
    const loaded = loadConfig().providers;
    expect(Object.keys(persisted)).toEqual(Object.keys(providers));
    expect(Object.keys(loaded)).toEqual(Object.keys(providers));
    // Captured by calling saveConfig and loadConfig on 0b5dda618e with all seeds.
    expect(Bun.SHA256.hash(JSON.stringify({ persisted, loaded }), "hex"))
      .toBe("a948403a7dfd4064ed3a4a37cb45b6b2437971acd8aeb561327d48b218873bca");
  } finally {
    if (previous === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previous;
    removeTreeWithRetry(home);
  }
});
