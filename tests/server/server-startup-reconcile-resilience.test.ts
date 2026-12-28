/**
 * Startup reconciliation must never be able to kill boot (#3524).
 *
 * `startServer` is synchronous by design and calls `runModelRenameStartupMigration`
 * (src/server/index.ts:651) and `reconcileOAuthProviders` (:663) with no try/catch. Both
 * now rebase their write on the persisted config, and a persistence failure there is a
 * degrade-and-warn, not a throw: an operator whose config.json vanished, was hand-edited
 * into invalid JSON, or sits on an unreadable volume still gets a running proxy.
 *
 * RED against #3524's head, which threw "OAuth provider reconciliation persistence
 * unavailable: missing" from exactly this sequence. It is NOT red on unmodified dev — dev
 * never throws, it silently overwrites — so the defect itself is proven by the
 * concurrent-edit tests in tests/oauth/oauth-provider-reconcile.test.ts and
 * tests/providers/model-rename-migration.test.ts, not here.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getConfigPath, loadConfig, saveConfig } from "../../src/config";
import * as configStore from "../../src/config";
import * as stateStores from "../../src/lib/state-store-registrations";
import { OAUTH_PROVIDERS, reconcileOAuthProviders } from "../../src/oauth";
import { runModelRenameStartupMigration } from "../../src/providers/model-rename-startup";
import { providerConfigSeed } from "../../src/providers/derive";
import { getProviderRegistryEntry } from "../../src/providers/registry";
import { startServer } from "../../src/server";
import { resolveWireProtocolOverride } from "../../src/server/adapter-resolve";
import { migrateStartupXaiResponses } from "../../src/server/xai-responses-startup";
import { migrateStartupZaiResponses } from "../../src/server/zai-responses-startup";
import { CURSOR_STATIC_MODELS, cursorModelIds } from "../../src/adapters/cursor/discovery";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import type { OcxConfig } from "../../src/types";

/**
 * Sandboxed agent environments deny `Bun.serve` outright ("Is port 0 in use?", EADDRINUSE on
 * every port), which is an environment artifact and not a regression — the same class already
 * documented for tests/server/server-combo-failover-e2e.test.ts. Probe once so the
 * listener-bound assertions degrade gracefully there while the boot-sequence assertions always
 * run. The probe result only suppresses a case outside CI (see `SKIP_LISTENER`).
 *
 * The probe has to be `Bun.serve` itself: a `node:net` listener still binds in an environment
 * where Bun's does not, so probing with the wrong API reports a false green and the skip never
 * fires.
 */
function canBindLoopback(): boolean {
  try {
    const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("probe") });
    probe.stop(true);
    return true;
  } catch {
    return false;
  }
}

const IS_CI = process.env.CI === "true";
const CAN_BIND = canBindLoopback();

/**
 * The graceful skip is for a restricted local sandbox only. In hosted CI a runner that cannot
 * bind loopback is a broken runner, not an environment variation, and the unconditional
 * `skipIf(!CAN_BIND)` deleted four startup assertions there with no trace in the summary. Under
 * CI the cases run and fail on the real bind error instead.
 */
const SKIP_LISTENER = !CAN_BIND && !IS_CI;

test.skipIf(!IS_CI)("hosted CI can bind a loopback listener for the startup cases", () => {
  expect(CAN_BIND).toBe(true);
});

test.skipIf(SKIP_LISTENER)("startServer persists the legacy roster upgrade to the current defaults", async () => {
  saveConfig({
    ...staleConfig(),
    subagentModels: ["gpt-5.5", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.4-mini"],
  });
  const server = startServer(0);
  try {
    const saved = loadConfig();
    expect(saved.subagentModels).toEqual(["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna"]);
    expect(saved.subagentModelsVersion).toBe(5);
  } finally {
    await server.stop(true);
  }
});

test.skipIf(SKIP_LISTENER)("startServer migrates old Grok Chat choices once and preserves later opt-in", async () => {
  saveConfig({
    ...staleConfig(), defaultProvider: "xai",
    providers: { xai: {
      adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", authMode: "oauth",
      modelAdapters: { "grok-4.6": "openai-chat", "grok-4.5": "openai-chat" },
    } },
  });
  const server = startServer(0);
  try {
    const upgraded = loadConfig();
    expect(upgraded.providers.xai!.xaiResponsesDefaultVersion).toBe(1);
    for (const model of ["grok-4.6", "grok-4.5"]) {
      expect(resolveWireProtocolOverride("xai", model, upgraded.providers.xai!).adapter).toBe("openai-responses");
    }
    upgraded.providers.xai!.modelAdapters = { "grok-4.6": "openai-chat", "grok-4.5": "openai-chat" };
    saveConfig(upgraded);
  } finally { await server.stop(true); }
  const restarted = startServer(0);
  try {
    const optedIn = loadConfig();
    for (const model of ["grok-4.6", "grok-4.5"]) {
      expect(resolveWireProtocolOverride("xai", model, optedIn.providers.xai!).adapter).toBe("openai-chat");
    }
  } finally { await restarted.stop(true); }
});

test.skipIf(SKIP_LISTENER)("preset reconciliation cannot undo an in-memory Grok migration after its write fails", async () => {
  saveConfig({
    ...staleConfig(), defaultProvider: "xai",
    providers: { xai: {
      ...structuredClone(OAUTH_PROVIDERS.xai.providerConfig), authMode: "oauth",
      noVisionModels: ["stale-model"],
      modelAdapters: { "grok-4.6": "openai-chat", "grok-4.5": "openai-chat" },
    } },
  });
  const originalMutation = configStore.mutatePersistedConfig;
  let rejectedMigration = false;
  const mutation = spyOn(configStore, "mutatePersistedConfig").mockImplementation((mutate, ...rest) =>
    originalMutation(fresh => {
      const result = mutate(fresh);
      if (!rejectedMigration && fresh.providers.xai?.xaiResponsesDefaultVersion === 1) {
        rejectedMigration = true;
        throw new Error("injected migration write failure");
      }
      return result;
    }, ...rest));
  const live = spyOn(stateStores, "setLiveStateStoreConfig");
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  let server: ReturnType<typeof startServer> | undefined;
  try {
    server = startServer(0);
    expect(rejectedMigration).toBe(true);
    const liveConfig = live.mock.calls[0]![0];
    expect(liveConfig.providers.xai!.xaiResponsesDefaultVersion).toBe(1);
    expect(resolveWireProtocolOverride("xai", "grok-4.6", liveConfig.providers.xai!).adapter).toBe("openai-responses");
  } finally {
    mutation.mockRestore(); live.mockRestore(); warn.mockRestore();
    await server?.stop(true);
  }
});

test.skipIf(SKIP_LISTENER)("a failed reasoning repair write keeps the proxy running with repaired values", async () => {
  const model = "deepseek-v4-pro";
  saveConfig({ port: 0, hostname: "127.0.0.1", defaultProvider: "deepseek", providers: { deepseek: {
    adapter: "openai-chat", baseUrl: "https://api.deepseek.com", apiKey: "fixture",
    modelReasoningEfforts: { [model]: ["high", "xhigh", "max"] },
    modelReasoningEffortMap: { [model]: { low: "high", medium: "high", high: "high", xhigh: "max", max: "max" } },
  } } });
  const original = configStore.mutatePersistedConfig;
  let rejected = false;
  const mutation = spyOn(configStore, "mutatePersistedConfig").mockImplementation((mutate, ...rest) => original(fresh => {
    const result = mutate(fresh);
    if (!rejected && fresh.providers.deepseek?.modelReasoningEfforts?.[model]?.includes("low")) {
      rejected = true;
      throw new Error("injected write failure");
    }
    return result;
  }, ...rest));
  const live = spyOn(stateStores, "setLiveStateStoreConfig");
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  let server: ReturnType<typeof startServer> | undefined;
  try {
    server = startServer(0);
    expect(rejected).toBe(true);
    expect(live.mock.calls[0]![0].providers.deepseek!.modelReasoningEfforts![model]).toEqual(["low", "high", "max"]);
    expect((await fetch(new URL("/healthz", server.url))).status).toBe(200);
  } finally {
    mutation.mockRestore(); live.mockRestore(); warn.mockRestore();
    await server?.stop(true);
  }
});

test.skipIf(SKIP_LISTENER)("the first start moves an old zai row and corrects its reasoning levels, the second changes nothing", async () => {
  const model = "glm-5.2";
  // v2.0.0 values. A marked model on the same row is the user's own choice and must survive the move.
  const list = ["low", "medium", "high", "xhigh"];
  const map = { none: "none", minimal: "none", low: "high", medium: "high", high: "high", xhigh: "max", max: "max" };
  saveConfig({ port: 0, hostname: "127.0.0.1", defaultProvider: "zai", providers: { zai: {
    adapter: "openai-chat", baseUrl: "https://api.z.ai/api/coding/paas/v4", apiKey: "fixture",
    modelReasoningEfforts: { [model]: list, "glm-5.3": ["low"] },
    modelReasoningEffortMap: { [model]: map },
    userReasoningEffortModels: ["glm-5.3"],
  }, "my-zai": {
    adapter: "openai-chat", baseUrl: "https://api.z.ai/api/coding/paas/v4", apiKey: "fixture",
    modelReasoningEfforts: { [model]: list }, modelReasoningEffortMap: { [model]: map },
  } } });
  const current = providerConfigSeed(getProviderRegistryEntry("zai")!);
  const live = spyOn(stateStores, "setLiveStateStoreConfig");
  const warnings: string[] = [];
  const warn = spyOn(console, "warn").mockImplementation((...args) => { warnings.push(args.join(" ")); });
  let server: ReturnType<typeof startServer> | undefined;
  try {
    server = startServer(0);
    for (const zai of [live.mock.calls[0]![0].providers.zai!, loadConfig().providers.zai!]) {
      expect(zai.baseUrl).toBe(current.baseUrl);
      expect(zai.modelReasoningEfforts![model]).toEqual(current.modelReasoningEfforts![model]!);
      expect(zai.modelReasoningEffortMap?.[model]).toEqual(current.modelReasoningEffortMap?.[model]);
      expect(zai.modelReasoningEfforts!["glm-5.3"]).toEqual(["low"]);
    }
    expect(loadConfig().providers["my-zai"]!.modelReasoningEffortMap![model]).toEqual(map);
    expect(warnings.filter(line => line.includes("corrected saved reasoning metadata"))).toHaveLength(1);
    await server.stop(true);
    server = undefined;
    const settled = readFileSync(getConfigPath(), "utf8");
    server = startServer(0);
    expect(readFileSync(getConfigPath(), "utf8")).toBe(settled);
    expect(warnings.filter(line => line.includes("corrected saved reasoning metadata"))).toHaveLength(1);
  } finally {
    live.mockRestore(); warn.mockRestore();
    await server?.stop(true);
  }
});

test.each([
  ["zai", { adapter: "openai-chat", baseUrl: "https://api.z.ai/api/coding/paas/v4", apiKey: "fixture" }, migrateStartupZaiResponses],
  ["xai", { adapter: "openai-chat", baseUrl: "https://api.x.ai/v1", authMode: "oauth" }, migrateStartupXaiResponses],
] as const)("the %s startup save keeps the reasoning repair whose own save failed", (name, row, migrate) => {
  const model = "deepseek-v4-pro";
  saveConfig({ port: 0, hostname: "127.0.0.1", defaultProvider: "deepseek", providers: {
    deepseek: {
      adapter: "openai-chat", baseUrl: "https://api.deepseek.com", apiKey: "fixture",
      modelReasoningEfforts: { [model]: ["high", "xhigh", "max"] },
      modelReasoningEffortMap: { [model]: { low: "high", medium: "high", high: "high", xhigh: "max", max: "max" } },
    },
    [name]: { ...row },
  } });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const mutation = spyOn(configStore, "mutatePersistedConfig").mockImplementationOnce(() => { throw new Error("injected write failure"); });
  try {
    const repaired = runModelRenameStartupMigration(loadConfig());
    expect(repaired.providers.deepseek!.modelReasoningEfforts![model]).toEqual(["low", "high", "max"]);
    expect(loadConfig().providers.deepseek!.modelReasoningEfforts![model]).toEqual(["high", "xhigh", "max"]);
    const live = migrate(repaired);
    expect(live).not.toBe(repaired);
    for (const config of [live, loadConfig()]) {
      expect(config.providers.deepseek!.modelReasoningEfforts![model]).toEqual(["low", "high", "max"]);
    }
  } finally {
    mutation.mockRestore(); warn.mockRestore();
  }
});

let testDir = "";
let previousHome: string | undefined;
let isolatedCodexHome: IsolatedCodexHome | null = null;

/** A saved config that reconciliation genuinely rewrites, so the persistence path is reached. */
function staleConfig(): OcxConfig {
  return {
    port: 0,
    hostname: "127.0.0.1",
    defaultProvider: "cursor",
    providers: {
      cursor: {
        ...structuredClone(OAUTH_PROVIDERS.cursor.providerConfig),
        authMode: "oauth",
        noVisionModels: cursorModelIds(CURSOR_STATIC_MODELS),
      },
    },
  } as OcxConfig;
}

/** The exact startup sequence src/server/index.ts runs at :651 and :663, and nothing else. */
function runStartupReconciliation(config: OcxConfig): void {
  reconcileOAuthProviders(runModelRenameStartupMigration(config));
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  isolatedCodexHome = installIsolatedCodexHome("ocx-startup-reconcile-codex-");
  testDir = mkdtempSync(join(tmpdir(), "ocx-startup-reconcile-"));
  process.env.OPENCODEX_HOME = testDir;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  isolatedCodexHome?.restore();
  isolatedCodexHome = null;
  if (testDir) removeTreeWithRetry(testDir);
});

test("a config removed between loadConfig() and reconcile does not throw on the boot path", () => {
  saveConfig(staleConfig());
  const config = loadConfig();
  rmSync(getConfigPath());
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(() => runStartupReconciliation(config)).not.toThrow();
    // Degrading is not the same as doing nothing: the running process still gets the
    // reconciled catalog, it just never reaches disk.
    expect(config.providers.cursor.noVisionModels)
      .toEqual(OAUTH_PROVIDERS.cursor.providerConfig.noVisionModels);
  } finally {
    warn.mockRestore();
  }
});

test("a config hand-edited into invalid JSON does not throw on the boot path", () => {
  saveConfig(staleConfig());
  const config = loadConfig();
  writeFileSync(getConfigPath(), "{ this is not json");
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(() => runStartupReconciliation(config)).not.toThrow();
  } finally {
    warn.mockRestore();
  }
});

test("a fresh install with no config file at all does not throw on the boot path", () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(() => runStartupReconciliation(loadConfig())).not.toThrow();
  } finally {
    warn.mockRestore();
  }
});

// Binds a listener, which a sandboxed agent environment refuses (see canBindLoopback above);
// outside CI that skips this case and the three assertions above still cover the boot sequence
// without a port. In CI it always runs.
test.skipIf(SKIP_LISTENER)(
  "startServer completes and serves /healthz when the config disappears before reconcile",
  async () => {
    saveConfig(staleConfig());
    // Removing the file after the save reproduces the operator-visible shape: every persisted
    // mutation under startServer is "unavailable" for the rest of the boot.
    rmSync(getConfigPath());
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const server = startServer(0);
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/healthz`);
      expect(response.ok).toBe(true);
    } finally {
      await server.stop(true);
      warn.mockRestore();
    }
  },
);
