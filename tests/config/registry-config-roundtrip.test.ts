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
    // Captured by calling saveConfig and loadConfig on 0b5dda618e with all seeds;
    // recount includes the opendesign row added in PR #9184.
    expect(Bun.SHA256.hash(JSON.stringify({ persisted, loaded }), "hex"))
      .toBe("e6b9e4dd47a1bfa33a5e5c1f8c684d14a40394e5bbc8aea12ca42dcbb59e28e4");
  } finally {
    if (previous === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previous;
    removeTreeWithRetry(home);
  }
});
