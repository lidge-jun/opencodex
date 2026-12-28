import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  armClaudeCodeBaseline,
  armDetachedConfigBaseline,
  adoptPersistedClaudeCode,
  adoptPersistedProviderIntoLiveConfig,
  deleteConfigTopLevelKey,
  getConfigPath,
  getDefaultConfig,
  loadConfig,
  mutatePersistedConfig,
  readConfigDiagnostics,
  reconcileLiveConfigFromDisk,
  saveConfig,
  saveConfigPreservingClaudeCode,
  validateConfigCandidate,
} from "../../src/config";
import { legacyCustomModelCatalogSlugs } from "../../src/codex/custom-model-catalog-migration";
import { deleteCodexAccount } from "../../src/codex/account-lifecycle";
import { adoptPublishedConfigSnapshot } from "../../src/config/live-reconcile";
import * as persistence from "../../src/config/persist-unlocked";
import { commitProviderPatch } from "../../src/server/management/provider-patch-transaction";
import { setCodexAccountAutoSwitchThresholdOverride } from "../../src/codex/account-auto-switch";
import { rateLimitRetryPolicyFor } from "../../src/providers/key-failover";
import {
  activeUserCostOverlays,
  registerPreservedProviderOwner,
  refreshUserCostOverlays,
  resetPreservedDiskOnlyProvidersForTests,
  unregisterPreservedProviderOwner,
} from "../../src/usage/user-cost-overlays";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

/**
 * A user or cooperating process can edit config.json while the proxy runs.
 * Guarded saves rebase disjoint live changes onto that newer disk snapshot.
 */

let home: string;
let previousHome: string | undefined;

/** Merge a patch into the on-disk config.json, simulating a user hand-edit. */
function writeDiskConfig(patch: Record<string, unknown>): void {
  const current = JSON.parse(readFileSync(getConfigPath(), "utf8")) as Record<string, unknown>;
  writeFileSync(getConfigPath(), JSON.stringify({ ...current, ...patch }, null, 2) + "\n");
}

/** Read the current on-disk config.json as a plain record. */
function diskConfig(): Record<string, unknown> {
  return JSON.parse(readFileSync(getConfigPath(), "utf8")) as Record<string, unknown>;
}

/** Seed the exact pre-version shape: custom models exist, but no migration cutover does. */
function writePreVersionCustomConfig(patch: Record<string, unknown> = {}): void {
  const current = diskConfig();
  delete current.customModelCatalogMigration;
  writeFileSync(getConfigPath(), JSON.stringify({
    ...current,
    customModels: [customModel("legacy-model")],
    ...patch,
  }, null, 2) + "\n");
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-user-edits-"));
  process.env.OPENCODEX_HOME = home;
  saveConfig({
    port: 10100,
    defaultProvider: "test",
    providers: { test: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", allowPrivateNetwork: true } },
    claudeCode: { authMode: "subscription" },
  } as unknown as OcxConfig);
});

afterEach(() => {
  // The overlay registry is module-level; reset it so rows adopted by
  // reconcileLiveConfigFromDisk cannot leak into later tests in a
  // shared-process run.
  refreshUserCostOverlays({ providers: {} } as unknown as OcxConfig);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

function customModel(modelId: string): NonNullable<OcxConfig["customModels"]>[number] {
  return {
    id: `custom-${modelId}`,
    provider: "test",
    modelId,
    addedAt: "2026-08-08T00:00:00.000Z",
  };
}

test("whole-config saves durably capture a pre-version custom-model slug", () => {
  writePreVersionCustomConfig();
  const withoutCustom = loadConfig();
  delete withoutCustom.customModels;
  saveConfig(withoutCustom);

  expect(legacyCustomModelCatalogSlugs(withoutCustom)).toEqual(
    new Set(["test/legacy-model"]),
  );
  expect(diskConfig().customModelCatalogMigration).toEqual({
    version: 1,
    legacyOwnedSlugs: ["test/legacy-model"],
  });
});

test("guarded binding saves project legacy ownership back onto the live config", () => {
  writePreVersionCustomConfig();
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  reconcileLiveConfigFromDisk(live, structuredClone(live));
  delete live.customModels;
  saveConfigPreservingClaudeCode(live);

  expect(legacyCustomModelCatalogSlugs(live)).toEqual(new Set(["test/legacy-model"]));
  expect(diskConfig().customModelCatalogMigration).toEqual({
    version: 1,
    legacyOwnedSlugs: ["test/legacy-model"],
  });
});

test("a persisted provider adopted into live state rebases only that provider", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  const adopted = {
    ...live.providers.test!,
    apiKey: "adopted-key",
    note: "adopted",
  };
  adoptPersistedProviderIntoLiveConfig(live, "test", adopted, {
    ...live,
    providers: { ...live.providers, test: adopted },
  });
  expect(live.providers.test).toEqual(adopted);

  writeDiskConfig({
    providers: {
      ...live.providers,
      test: { ...adopted, note: "newer-disk-edit" },
    },
  });
  live.port = 10101;
  saveConfigPreservingClaudeCode(live);

  expect((diskConfig().providers as Record<string, { note?: string }>).test?.note)
    .toBe("newer-disk-edit");
});

test("field-scoped persisted mutations use the final disk snapshot for legacy ownership", () => {
  writePreVersionCustomConfig();
  const outcome = mutatePersistedConfig(config => {
    delete config.customModels;
    return { changed: true, value: "removed" };
  });

  expect(outcome).toEqual({ status: "committed", value: "removed" });
  expect(legacyCustomModelCatalogSlugs(loadConfig())).toEqual(
    new Set(["test/legacy-model"]),
  );
});

test("post-version custom models never expand legacy ownership", () => {
  const live = loadConfig();
  live.customModels = [customModel("new-model")];
  saveConfig(live);
  expect(legacyCustomModelCatalogSlugs(live)).toEqual(new Set());

  delete live.customModels;
  saveConfig(live);
  expect(legacyCustomModelCatalogSlugs(live)).toEqual(new Set());
  expect(diskConfig().customModelCatalogMigration).toEqual({
    version: 1,
    legacyOwnedSlugs: [],
  });
});

test("unrelated recoverable config damage does not hide pre-version ownership", () => {
  writePreVersionCustomConfig({
    providers: {
      test: {
        adapter: "openai-chat",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "k",
        allowPrivateNetwork: true,
        retryOn429: { attempts: "bad" },
      },
    },
  });
  const live = loadConfig();
  delete live.customModels;
  saveConfig(live);

  expect(legacyCustomModelCatalogSlugs(live)).toEqual(new Set(["test/legacy-model"]));
});

test("a future migration state survives an older save and grants no deletion authority", () => {
  const futureState = { version: 2, opaque: { keep: true } };
  writeDiskConfig({
    customModels: [customModel("legacy-model")],
    customModelCatalogMigration: futureState,
  });
  const live = loadConfig();
  delete live.customModels;

  saveConfig(live);

  expect(diskConfig().customModelCatalogMigration).toEqual(futureState);
  expect(loadConfig().providers.test).toBeDefined();
  expect(legacyCustomModelCatalogSlugs(live)).toEqual(new Set());
});

test("a hand edit made while the service holds memory survives a guarded save", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  writeDiskConfig({ claudeCode: { authMode: "proxy" } });

  saveConfigPreservingClaudeCode(live);

  expect((diskConfig().claudeCode as Record<string, unknown>).authMode).toBe("proxy");
  expect(live.claudeCode?.authMode).toBe("proxy");
});

// THE case the per-writer design could not cover: the save that clobbers `claudeCode`
// does not touch `claudeCode` at all.
test("an unrelated save does not clobber the hand edit", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  writeDiskConfig({ claudeCode: { authMode: "proxy" } });

  live.disabledModels = ["test/one"];
  saveConfigPreservingClaudeCode(live);

  expect((diskConfig().claudeCode as Record<string, unknown>).authMode).toBe("proxy");
  expect(diskConfig().disabledModels).toEqual(["test/one"]);
});

test("an unrelated save does not resurrect an invalid persisted subagent effort", () => {
  writeDiskConfig({ claudeCode: { authMode: "subscription", subagentEffort: "ultra" } });
  const live = loadConfig();
  armClaudeCodeBaseline(live);

  live.disabledModels = ["test/one"];
  saveConfigPreservingClaudeCode(live);

  expect(live.claudeCode).toEqual({ authMode: "subscription" });
  expect(diskConfig().claudeCode).toEqual({ authMode: "subscription" });
});

// R3-2: arming must be eager. A lazy "arm on first save" loses exactly this edit.
test("an edit made before the first save still survives", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);           // startup
  writeDiskConfig({ claudeCode: { authMode: "proxy" } });  // user edits, no save yet
  live.port = 10101;
  saveConfigPreservingClaudeCode(live);  // the service's FIRST save

  expect((diskConfig().claudeCode as Record<string, unknown>).authMode).toBe("proxy");
});

// R3-2: the baseline is per instance, so an unrelated loadConfig() cannot refresh it.
test("an unrelated loadConfig does not refresh the armed baseline", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  writeDiskConfig({ claudeCode: { authMode: "proxy" } });

  const other = loadConfig();            // some CLI path elsewhere
  expect(other.claudeCode?.authMode).toBe("proxy");

  saveConfigPreservingClaudeCode(live);
  expect((diskConfig().claudeCode as Record<string, unknown>).authMode).toBe("proxy");
});

test("an invalid retryOn429 field degrades at load instead of discarding the config", () => {
  writeDiskConfig({
    providers: {
      test: {
        adapter: "openai-chat",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "k",
        allowPrivateNetwork: true,
        retryOn429: { attempts: 0, attempt: 5, intervalMs: 120, respectRetryAfter: false },
      },
    },
  });
  const live = loadConfig();
  expect(live.providers.test).toBeDefined();
  // Invalid field (attempts: 0) and the misnamed key (attempt) dropped with warnings;
  // valid fields kept; missing fields defaulted.
  expect(live.providers.test.retryOn429).toEqual({ intervalMs: 120, respectRetryAfter: false });
});

test("a non-object retryOn429 degrades at load instead of discarding the config", () => {
  writeDiskConfig({
    providers: {
      test: {
        adapter: "openai-chat",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "k",
        allowPrivateNetwork: true,
        retryOn429: "enabled",
      },
    },
  });
  const live = loadConfig();
  expect(live.providers.test).toBeDefined();
  expect(live.providers.test.retryOn429).toBeUndefined();
});

test("an invalid retryOn429 master switch discards the policy instead of enabling it", () => {
  writeDiskConfig({
    providers: {
      test: {
        adapter: "openai-chat",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "k",
        allowPrivateNetwork: true,
        retryOn429: { enabled: "false", intervalMs: 120 },
      },
    },
  });
  const live = loadConfig();
  expect(live.providers.test).toBeDefined();
  // A hand-edit that tried to disable retries must not become default-ENABLED.
  expect(live.providers.test.retryOn429).toBeUndefined();
});

test("a retryOn429 policy with every field invalid is dropped instead of enabling retries", () => {
  writeDiskConfig({
    providers: {
      test: {
        adapter: "openai-chat",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "k",
        allowPrivateNetwork: true,
        // Every supplied field invalid: the sanitizer must NOT write back {} — presence
        // would opt IN to retries with defaults, the opposite of a disable-oriented
        // hand-edit like `attempts: 0`.
        retryOn429: { attempts: 0 },
      },
    },
  });
  const live = loadConfig();
  expect(live.providers.test.retryOn429).toBeUndefined();
  expect(rateLimitRetryPolicyFor(live.providers.test)).toBeNull();
});

test("an intentionally empty retryOn429 policy still resolves as enabled (presence = opt-in)", () => {
  writeDiskConfig({
    providers: {
      test: {
        adapter: "openai-chat",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "k",
        allowPrivateNetwork: true,
        retryOn429: {},
      },
    },
  });
  const live = loadConfig();
  expect(live.providers.test.retryOn429).toEqual({});
  // Object presence is the opt-in contract: an explicit `retryOn429: {}` resolves to the
  // enabled defaults, exactly like the documented hand-written config.
  expect(rateLimitRetryPolicyFor(live.providers.test)).toEqual({
    enabled: true,
    attempts: 3,
    intervalMs: 5_000,
    maxIntervalMs: 60_000,
    respectRetryAfter: true,
  });
});

test("config diagnostics sanitize invalid retryOn429 before schema validation", () => {
  writeDiskConfig({
    providers: {
      test: {
        adapter: "openai-chat",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "k",
        allowPrivateNetwork: true,
        retryOn429: { attempts: 0 },
      },
    },
  });
  const diagnostics = readConfigDiagnostics();
  // Without sanitization the schema rejects the config and the diagnostics path returns a
  // default fallback, which the config command could persist over the user's providers.
  expect(diagnostics.source).not.toBe("fallback");
  expect(diagnostics.config.providers.test).toBeDefined();
  expect(diagnostics.config.providers.test.retryOn429).toBeUndefined();
});

test("config diagnostics degrade only invalid provider model display names", () => {
  writeDiskConfig({
    providers: {
      test: {
        adapter: "openai-chat",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "k",
        allowPrivateNetwork: true,
        modelDisplayNames: {
          "model-a": "  Model Alpha  ",
          "model-b": "Bad/Name",
        },
      },
    },
  });

  const diagnostics = readConfigDiagnostics();

  expect(diagnostics.source).toBe("file");
  expect(diagnostics.error).toBeNull();
  expect(diagnostics.config.providers.test.modelDisplayNames).toEqual({ "model-a": "Model Alpha" });
});

test("invalid retryOn429 values never log the raw value", () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    writeDiskConfig({
      providers: {
        test: {
          adapter: "openai-chat",
          baseUrl: "http://127.0.0.1:1/v1",
          apiKey: "k",
          allowPrivateNetwork: true,
          retryOn429: "sk-super-secret-abc123",
        },
      },
    });
    loadConfig();
    const logged = warn.mock.calls.map(call => call.join(" ")).join("\n");
    expect(logged).not.toContain("sk-super-secret-abc123");
    // Anchor the type-only diagnostic to the exact field so unrelated warnings can't satisfy it.
    expect(logged).toContain('providers."test".retryOn429 (string) is invalid');
  } finally {
    warn.mockRestore();
  }
});

test("unrecognized retryOn429 field names are redacted before logging", () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    writeDiskConfig({
      providers: {
        test: {
          adapter: "openai-chat",
          baseUrl: "http://127.0.0.1:1/v1",
          apiKey: "k",
          allowPrivateNetwork: true,
          retryOn429: { "sk-super-secret-9876": true, intervalMs: 120 },
        },
      },
    });
    const live = loadConfig();
    expect(live.providers.test.retryOn429).toEqual({ intervalMs: 120 });
    const logged = warn.mock.calls.map(call => call.join(" ")).join("\n");
    // The secret-shaped property NAME must never reach the log; the valid field survives.
    expect(logged).not.toContain("sk-super-secret-9876");
    expect(logged).toContain("[REDACTED]");
  } finally {
    warn.mockRestore();
  }
});

test("unrecognized retryOn429 field names are JSON-escaped before logging", () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    writeDiskConfig({
      providers: {
        test: {
          adapter: "openai-chat",
          baseUrl: "http://127.0.0.1:1/v1",
          apiKey: "k",
          allowPrivateNetwork: true,
          retryOn429: { "evil\nattempt": true, intervalMs: 120 },
        },
      },
    });
    const live = loadConfig();
    expect(live.providers.test.retryOn429).toEqual({ intervalMs: 120 });
    const logged = warn.mock.calls.map(call => call.join(" ")).join("\n");
    // The raw control character must never reach the log (no line forging); the escaped form
    // still names the field for typo debugging.
    expect(logged).not.toContain("evil\nattempt");
    expect(logged).toContain('"evil\\nattempt"');
  } finally {
    warn.mockRestore();
  }
});

test("provider names are redacted before retryOn429 load warnings", () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    writeDiskConfig({
      providers: {
        "sk-super-secret-9876": {
          adapter: "openai-chat",
          baseUrl: "http://127.0.0.1:1/v1",
          apiKey: "k",
          allowPrivateNetwork: true,
          retryOn429: "enabled",
        },
      },
    });
    loadConfig();
    const logged = warn.mock.calls.map(call => call.join(" ")).join("\n");
    // The sanitizer runs before schema validation, so a secret-shaped provider NAME must
    // never reach the log either.
    expect(logged).not.toContain("sk-super-secret-9876");
    expect(logged).toContain("[REDACTED]");
  } finally {
    warn.mockRestore();
  }
});

test("provider names with control characters are JSON-escaped before retryOn429 load warnings", () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    writeDiskConfig({
      providers: {
        "evil\nprovider": {
          adapter: "openai-chat",
          baseUrl: "http://127.0.0.1:1/v1",
          apiKey: "k",
          allowPrivateNetwork: true,
          retryOn429: "enabled",
        },
      },
    });
    loadConfig();
    const logged = warn.mock.calls.map(call => call.join(" ")).join("\n");
    // The raw newline must never forge a log line; the escaped form still names the provider.
    expect(logged).not.toContain("evil\nprovider");
    expect(logged).toContain('"evil\\nprovider"');
  } finally {
    warn.mockRestore();
  }
});

// R4-1: the request path. A 429 mid-turn rotates a key and saves, with no user action.
test("a 429 key rotation does not clobber the hand edit", async () => {
  const { rotateKeyOn429 } = await import("../../src/providers/key-failover");
  const live = loadConfig();
  live.providers.pool = {
    adapter: "openai-chat",
    baseUrl: "http://127.0.0.1:1/v1",
    allowPrivateNetwork: true,
    apiKey: "key-a",
    apiKeyPool: [
      { id: "a", key: "key-a" },
      { id: "b", key: "key-b" },
    ],
  } as never;
  saveConfig(live);
  armClaudeCodeBaseline(live);
  writeDiskConfig({ claudeCode: { authMode: "proxy" } });

  const rotated = rotateKeyOn429(live, "pool", null, Date.now(), "key-a");
  expect(rotated?.apiKey).toBe("key-b");
  expect((diskConfig().claudeCode as Record<string, unknown>).authMode).toBe("proxy");
});

// Both sides changed: ours wins and the baseline rebases, so the NEXT edit starts fresh.
test("our own change wins a conflict and rebases the baseline", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  writeDiskConfig({ claudeCode: { authMode: "proxy" } });
  live.claudeCode = { authMode: "subscription", systemEnv: true };

  saveConfigPreservingClaudeCode(live);
  expect((diskConfig().claudeCode as Record<string, unknown>).authMode).toBe("subscription");

  // Rebased: a fresh hand edit on top of OUR value is preserved by the next save.
  writeDiskConfig({ claudeCode: { authMode: "proxy", systemEnv: true } });
  live.port = 10102;
  saveConfigPreservingClaudeCode(live);
  expect((diskConfig().claudeCode as Record<string, unknown>).authMode).toBe("proxy");
});

// A scoped Desktop write commits against the file, then adopts the committed
// subtree. A live mutation still pending — a Claude settings PUT yields between
// assigning `config.claudeCode` and saving — must survive the adoption and reach
// the next save instead of being silently replaced.
test("a scoped Claude write keeps a pending live Claude edit", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  live.claudeCode = { ...(live.claudeCode ?? {}), authMode: "proxy" };

  adoptPersistedClaudeCode(live, { authMode: "subscription", desktopMode: "first-party" });

  expect(live.claudeCode).toMatchObject({ authMode: "proxy", desktopMode: "first-party" });
  saveConfigPreservingClaudeCode(live);
  expect(diskConfig().claudeCode).toEqual({ authMode: "proxy", desktopMode: "first-party" });
});

test("OAuth reconciliation keeps a pending live Claude subtree authoritative", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  const persistedBaseline = loadConfig();
  live.claudeCode = { authMode: "subscription", systemEnv: true };
  live.disabledModels = ["pending/model"];
  writeDiskConfig({
    claudeCode: { authMode: "proxy" },
    contextCapValue: 240_000,
  });

  reconcileLiveConfigFromDisk(live, persistedBaseline);

  expect(live.claudeCode).toEqual({ authMode: "subscription", systemEnv: true });
  expect(live.disabledModels).toEqual(["pending/model"]);
  expect(live.contextCapValue).toBe(240_000);

  saveConfigPreservingClaudeCode(live);
  expect(diskConfig().claudeCode).toEqual({ authMode: "subscription", systemEnv: true });
  expect(diskConfig().disabledModels).toEqual(["pending/model"]);
  expect(diskConfig().contextCapValue).toBe(240_000);
});

test("OAuth reconciliation adopts a guarded Claude edit that predates its disk snapshot", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  writeDiskConfig({ claudeCode: { authMode: "proxy" } });
  const persistedBaseline = loadConfig();

  reconcileLiveConfigFromDisk(live, persistedBaseline);

  expect(live.claudeCode).toEqual({ authMode: "proxy" });
  saveConfigPreservingClaudeCode(live);
  expect(diskConfig().claudeCode).toEqual({ authMode: "proxy" });
});

test("OAuth reconciliation preserves a cleared account threshold and adopts a disk sibling", () => {
  const live = loadConfig();
  live.codexAccountAutoSwitchThresholds = { work: 60 };
  saveConfig(live);
  const persistedBaseline = loadConfig();

  writeDiskConfig({ codexAccountAutoSwitchThresholds: { work: 60, side: 70 } });
  setCodexAccountAutoSwitchThresholdOverride(live, "work", null);
  reconcileLiveConfigFromDisk(live, persistedBaseline);

  expect(live.codexAccountAutoSwitchThresholds).toEqual({ side: 70 });
});

test("OAuth reconciliation adopts a modelCosts edit and refreshes the overlay registry", () => {
  const live = loadConfig();
  const persistedBaseline = loadConfig();
  const costs = { "deepseek-v4-flash": { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 } };
  // A cooperating process hand-edits config.json while the login is pending.
  writeDiskConfig({
    providers: {
      test: {
        adapter: "openai-chat",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "k",
        allowPrivateNetwork: true,
        modelCosts: costs,
      },
    },
  });

  reconcileLiveConfigFromDisk(live, persistedBaseline);

  expect(live.providers.test.modelCosts).toEqual(costs);
  // The overlay registry must follow the reconciled live config immediately,
  // not after the next changed save or restart.
  expect(activeUserCostOverlays()).toHaveLength(1);
  expect(activeUserCostOverlays()[0]).toMatchObject({
    provider: "test",
    modelId: "deepseek-v4-flash",
    cost4: costs["deepseek-v4-flash"],
  });
});

// Structural compare, not JSON.stringify: key order must not fake an external edit.
test("a key-order-only difference is not treated as an external edit", () => {
  const live = loadConfig();
  live.claudeCode = { authMode: "subscription", systemEnv: true };
  saveConfig(live);
  armClaudeCodeBaseline(live);
  writeDiskConfig({ claudeCode: { systemEnv: true, authMode: "subscription" } });

  live.claudeCode = { authMode: "proxy", systemEnv: true };
  saveConfigPreservingClaudeCode(live);
  // No spurious "their edit wins" branch: our real change lands.
  expect((diskConfig().claudeCode as Record<string, unknown>).authMode).toBe("proxy");
});

test("an unreadable config file never fails the save", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  writeFileSync(getConfigPath(), "{ not json");

  live.claudeCode = { authMode: "proxy" };
  expect(() => saveConfigPreservingClaudeCode(live)).not.toThrow();
  expect((diskConfig().claudeCode as Record<string, unknown>).authMode).toBe("proxy");
});

test("published recovery adopts a newer subtree over historical deletion provenance", () => {
  const live = loadConfig();
  live.configRebaseProvenance = { version: 1, deletedTopLevelKeys: ["injectionPrompt"] };
  armClaudeCodeBaseline(live);
  const persisted = structuredClone(live);
  persisted.injectionPrompt = "new value";
  delete persisted.configRebaseProvenance;

  adoptPublishedConfigSnapshot(live, persisted);

  expect(live.injectionPrompt).toBe("new value");
  expect(live.configRebaseProvenance).toBeUndefined();
});

test("published provider deletion removes the row from every active live owner", () => {
  const ownerA = loadConfig();
  const ownerB = structuredClone(ownerA);
  const provider = {
    adapter: "openai-chat" as const,
    baseUrl: "https://beta.example.invalid",
    apiKey: "sk-beta",
  };
  ownerA.providers.beta = structuredClone(provider);
  ownerB.providers.beta = structuredClone(provider);
  armClaudeCodeBaseline(ownerA);
  armClaudeCodeBaseline(ownerB);
  registerPreservedProviderOwner(ownerA);
  registerPreservedProviderOwner(ownerB);
  try {
    const persisted = structuredClone(ownerA);
    delete persisted.providers.beta;
    adoptPublishedConfigSnapshot(ownerA, persisted);

    expect(ownerA.providers.beta).toBeUndefined();
    expect(ownerB.providers.beta).toBeUndefined();
  } finally {
    unregisterPreservedProviderOwner(ownerA);
    unregisterPreservedProviderOwner(ownerB);
  }
});

test("published recovery refreshes derived registries from merged live pricing", () => {
  const live = loadConfig();
  live.providers.test!.modelCosts = { "model-x": { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 } };
  armClaudeCodeBaseline(live);
  const persisted = structuredClone(live);
  live.providers.test!.modelCosts = { "model-x": { input: 9, output: 2, cacheRead: 0.1, cacheWrite: 0 } };

  adoptPublishedConfigSnapshot(live, persisted);

  expect(activeUserCostOverlays().find(row => row.provider === "test" && row.modelId === "model-x")?.cost4.input).toBe(9);
});

// An UNARMED config (a short-lived CLI load) behaves exactly like the old saveConfig.
test("an unarmed config saves without reconciliation", () => {
  const live = loadConfig();
  writeDiskConfig({ claudeCode: { authMode: "proxy" } });

  live.claudeCode = { authMode: "subscription" };
  saveConfigPreservingClaudeCode(live);
  expect((diskConfig().claudeCode as Record<string, unknown>).authMode).toBe("subscription");
});

test("unrelated live saves preserve a disk switch between Batch policies without deletion metadata", () => {
  writeDiskConfig({ openaiBatch: { enabled: true } });
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  expect(live.configRebaseProvenance).toBeUndefined();

  writeDiskConfig({ openaiBatch: undefined, openaiBatchAccess: "read-only" });
  expect(loadConfig().openaiBatchAccess).toBe("read-only");
  live.logLevel = "debug";
  saveConfigPreservingClaudeCode(live);
  expect(diskConfig()).toMatchObject({ openaiBatchAccess: "read-only", logLevel: "debug" });
  expect(diskConfig().openaiBatch).toBeUndefined();
  expect(live.openaiBatch).toBeUndefined();

  writeDiskConfig({ openaiBatchAccess: undefined, openaiBatch: { enabled: true } });
  live.logLevel = "warn";
  saveConfigPreservingClaudeCode(live);
  expect(diskConfig()).toMatchObject({ openaiBatch: { enabled: true }, logLevel: "warn" });
  expect(diskConfig().openaiBatchAccess).toBeUndefined();
  expect(live.openaiBatchAccess).toBeUndefined();
});

test.each(["account deletion", "provider patch"])("%s rollback cannot restore paid Batch access on retry", operation => {
  writeDiskConfig({ openaiBatch: { enabled: true },
    codexAccounts: [{ id: "batch-rollback", email: "batch@example.test", isMain: false }] });
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  writeDiskConfig({ openaiBatch: undefined, openaiBatchAccess: "read-only" });
  const before = diskConfig();
  const failure = spyOn(persistence, "persistConfigUnlocked").mockImplementationOnce(() => {
    throw new Error("interrupted test write");
  });
  try {
    expect(() => {
      if (operation === "account deletion") deleteCodexAccount(live, "batch-rollback");
      else commitProviderPatch(live, () => { live.providers.test!.disabled = true; }, saveConfigPreservingClaudeCode);
    }).toThrow("interrupted test write");
  } finally { failure.mockRestore(); }
  expect(diskConfig()).toEqual(before);
  expect(live.codexAccounts?.[0]?.id).toBe("batch-rollback");
  expect(live.providers.test!.disabled).toBeUndefined();
  live.logLevel = "debug";
  saveConfigPreservingClaudeCode(live);
  expect(diskConfig().openaiBatch).toBeUndefined();
  expect(diskConfig().openaiBatchAccess).toBe("read-only");
  expect(live.openaiBatchAccess).toBe("read-only");
});

test("OAuth and ordinary saves keep an unsaved read-only choice intact as one Batch policy", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  const beforeLogin = loadConfig();
  live.openaiBatchAccess = "read-only";
  writeDiskConfig({ openaiBatch: { enabled: true } });
  reconcileLiveConfigFromDisk(live, beforeLogin);
  expect(live.openaiBatch).toBeUndefined();
  expect(live.openaiBatchAccess).toBe("read-only");
  saveConfigPreservingClaudeCode(live);
  expect(diskConfig().openaiBatch).toBeUndefined();
  expect(diskConfig().openaiBatchAccess).toBe("read-only");
});

test("a conflicting live Batch policy cannot replace a valid file on an ordinary save", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  const before = diskConfig();
  live.openaiBatch = { enabled: true };
  live.openaiBatchAccess = "read-only";
  expect(() => saveConfigPreservingClaudeCode(live)).toThrow("openaiBatch");
  expect(diskConfig()).toEqual(before);
});

test("a new disk opt-in supersedes an old Batch deletion but not a pending deletion", () => {
  const initial = loadConfig();
  deleteConfigTopLevelKey(initial, "openaiBatchAccess");
  saveConfig(initial);
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  const edited = loadConfig();
  edited.openaiBatchAccess = "read-only";
  saveConfig(edited);
  saveConfigPreservingClaudeCode(live);
  expect(diskConfig().openaiBatchAccess).toBe("read-only");
  expect(diskConfig().configRebaseProvenance).toBeUndefined();

  const beforeLogin = loadConfig();
  deleteConfigTopLevelKey(live, "openaiBatchAccess");
  reconcileLiveConfigFromDisk(live, beforeLogin);
  saveConfigPreservingClaudeCode(live);
  expect(diskConfig().openaiBatchAccess).toBeUndefined();
});

test("an explicit Batch deletion wins over an opt-in absent at proxy startup", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  const beforeLogin = loadConfig();
  writeDiskConfig({ openaiBatchAccess: "read-only" });
  deleteConfigTopLevelKey(live, "openaiBatchAccess");
  reconcileLiveConfigFromDisk(live, beforeLogin);
  expect(live.openaiBatchAccess).toBeUndefined();
  saveConfigPreservingClaudeCode(live);
  expect(diskConfig().openaiBatchAccess).toBeUndefined();
});

test("a live save respects removal of a disk-only Batch opt-in", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  writeDiskConfig({ openaiBatchAccess: "read-only" });
  saveConfigPreservingClaudeCode(live);
  expect(live.openaiBatchAccess).toBe("read-only");
  writeDiskConfig({ openaiBatchAccess: undefined });
  saveConfigPreservingClaudeCode(live);
  expect(diskConfig().openaiBatchAccess).toBeUndefined();
  expect(live.openaiBatchAccess).toBeUndefined();
  expect(diskConfig().openaiBatch).toBeUndefined();
});

test("a live deletion of a key that only ever existed on disk is not undone by the rebase", () => {
  // The live baseline is captured once, when the server arms it. A key written to
  // disk afterwards — by saveConfig(), a hand edit, or another process — is absent
  // from both the baseline and the live config, so reconciling it read "live never
  // changed this key" and adopted the disk value. That resurrected a field the live
  // writer had just deleted, which is how #1462's rebase broke
  // `PUT /api/grok/selection` with an empty list.
  const live = loadConfig();
  armClaudeCodeBaseline(live);

  // The field appears on disk only, after the baseline was armed.
  const onDisk = loadConfig();
  onDisk.grokExcludedModels = ["a"];
  saveConfig(onDisk);
  expect(diskConfig().grokExcludedModels).toEqual(["a"]);

  // The live writer adopts it and then deletes it, exactly as the management route
  // does for an empty selection.
  live.grokExcludedModels = ["a"];
  deleteConfigTopLevelKey(live, "grokExcludedModels");
  saveConfigPreservingClaudeCode(live);

  expect(diskConfig().grokExcludedModels).toBeUndefined();
  expect(live.grokExcludedModels).toBeUndefined();
});

test("clearing an account threshold preserves a sibling override added on disk", () => {
  const live = loadConfig();
  live.codexAccountAutoSwitchThresholds = { work: 60 };
  saveConfig(live);
  armClaudeCodeBaseline(live);

  writeDiskConfig({ codexAccountAutoSwitchThresholds: { work: 60, side: 70 } });
  setCodexAccountAutoSwitchThresholdOverride(live, "work", null);
  saveConfigPreservingClaudeCode(live);

  expect(live.codexAccountAutoSwitchThresholds).toEqual({ side: 70 });
  expect(diskConfig().codexAccountAutoSwitchThresholds).toEqual({ side: 70 });
});

test("provenance distinguishes an unseen disk key from an explicit deletion", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  deleteConfigTopLevelKey(live, "injectionPrompt");

  const onDisk = loadConfig();
  onDisk.grokExcludedModels = ["added-elsewhere"];
  saveConfig(onDisk);

  saveConfigPreservingClaudeCode(live);

  expect(live.grokExcludedModels).toEqual(["added-elsewhere"]);
  expect(diskConfig().grokExcludedModels).toEqual(["added-elsewhere"]);
  expect(diskConfig().configRebaseProvenance).toEqual({
    version: 1,
    deletedTopLevelKeys: ["injectionPrompt"],
  });
});

test("a config without provenance keeps the legacy disk-only-key behavior", () => {
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  const onDisk = loadConfig();
  onDisk.grokExcludedModels = ["disk-only"];
  saveConfig(onDisk);

  saveConfigPreservingClaudeCode(live);

  expect(diskConfig().grokExcludedModels).toBeUndefined();
  expect(diskConfig().configRebaseProvenance).toBeUndefined();
});

test("version-1 provenance round-trips through load and an older-style whole-config save", () => {
  const config = loadConfig();
  deleteConfigTopLevelKey(config, "grokExcludedModels");
  saveConfig(config);
  const loaded = loadConfig();

  saveConfig(loaded);

  expect(diskConfig().configRebaseProvenance).toEqual({
    version: 1,
    deletedTopLevelKeys: ["grokExcludedModels"],
  });
});

test("future provenance is preserved opaquely and grants no deletion authority", () => {
  const future = { version: 2, opaque: { keep: true } };
  writeDiskConfig({ configRebaseProvenance: future });
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  const onDisk = loadConfig();
  onDisk.grokExcludedModels = ["disk-only"];
  saveConfig(onDisk);

  saveConfigPreservingClaudeCode(live);

  expect(diskConfig().configRebaseProvenance).toEqual(future);
  expect(diskConfig().grokExcludedModels).toBeUndefined();
});

test("assigning a deleted key clears its persisted tombstone", () => {
  const config = loadConfig();
  deleteConfigTopLevelKey(config, "grokExcludedModels");
  saveConfig(config);
  config.grokExcludedModels = ["restored"];

  saveConfig(config);

  expect(diskConfig().grokExcludedModels).toEqual(["restored"]);
  expect(diskConfig().configRebaseProvenance).toBeUndefined();
});

test("a provider deletion from a newer disk snapshot survives an unrelated live save", () => {
  const live = loadConfig();
  live.providers.extra = {
    adapter: "openai-chat",
    baseUrl: "http://127.0.0.1:2/v1",
    allowPrivateNetwork: true,
  };
  saveConfig(live);
  armClaudeCodeBaseline(live);
  resetPreservedDiskOnlyProvidersForTests();
  writeDiskConfig({ providers: { test: live.providers.test } });

  live.port = 10103;
  live.disabledModels = ["test/one"];
  saveConfigPreservingClaudeCode(live);
  expect(Object.keys(diskConfig().providers as Record<string, unknown>)).toEqual(["test"]);
  expect(diskConfig().disabledModels).toEqual(["test/one"]);
});

test("a provider deletion from a newer disk snapshot wins over a stale edit to that provider", () => {
  const live = loadConfig();
  live.providers.extra = {
    adapter: "openai-chat",
    baseUrl: "http://127.0.0.1:2/v1",
    apiKey: "original",
    allowPrivateNetwork: true,
  };
  saveConfig(live);
  armClaudeCodeBaseline(live);
  resetPreservedDiskOnlyProvidersForTests();
  writeDiskConfig({ providers: { test: live.providers.test } });

  live.providers.extra.apiKey = "rotated";
  saveConfigPreservingClaudeCode(live);

  expect(Object.keys(diskConfig().providers as Record<string, unknown>)).toEqual(["test"]);
});

test("independent provider model display name edits survive a guarded stale save", () => {
  const live = loadConfig();
  live.providers.test.modelDisplayNames = { "model-a": "Alpha", "model-b": "Beta" };
  saveConfig(live);
  armClaudeCodeBaseline(live);

  live.providers.test.modelDisplayNames["model-a"] = "Live Alpha";
  writeDiskConfig({
    providers: {
      test: {
        ...live.providers.test,
        modelDisplayNames: { "model-a": "Alpha", "model-b": "Disk Beta" },
      },
    },
  });
  saveConfigPreservingClaudeCode(live);

  expect((diskConfig().providers as Record<string, { modelDisplayNames?: Record<string, string> }>).test?.modelDisplayNames)
    .toEqual({ "model-a": "Live Alpha", "model-b": "Disk Beta" });
});

test("a display name reset preserves a neighboring label added on disk", () => {
  const live = loadConfig();
  live.providers.test.modelDisplayNames = { "model-a": "Alpha", "model-b": "Beta" };
  saveConfig(live);
  armClaudeCodeBaseline(live);

  delete live.providers.test.modelDisplayNames["model-a"];
  writeDiskConfig({
    providers: {
      test: {
        ...live.providers.test,
        modelDisplayNames: { "model-a": "Alpha", "model-b": "Beta", "model-c": "Disk Gamma" },
      },
    },
  });
  saveConfigPreservingClaudeCode(live);

  expect((diskConfig().providers as Record<string, { modelDisplayNames?: Record<string, string> }>).test?.modelDisplayNames)
    .toEqual({ "model-b": "Beta", "model-c": "Disk Gamma" });
});

test("independent custom-model edits survive a guarded stale save", () => {
  const live = loadConfig();
  live.customModels = [customModel("one"), customModel("two")];
  saveConfig(live);
  armClaudeCodeBaseline(live);

  live.customModels![0]!.modelId = "live-one";
  writeDiskConfig({
    customModels: [
      customModel("one"),
      { ...customModel("two"), modelId: "disk-two" },
    ],
  });
  saveConfigPreservingClaudeCode(live);

  expect(diskConfig().customModels).toEqual([
    { ...customModel("one"), modelId: "live-one" },
    { ...customModel("two"), modelId: "disk-two" },
  ]);
});

test("a custom-model deletion from a newer disk snapshot wins over a stale edit to that row", () => {
  const live = loadConfig();
  live.customModels = [customModel("one"), customModel("two")];
  saveConfig(live);
  armClaudeCodeBaseline(live);

  writeDiskConfig({ customModels: [customModel("one")] });
  live.customModels[1]!.modelId = "two-live-edit";
  saveConfigPreservingClaudeCode(live);

  expect(diskConfig().customModels).toEqual([customModel("one")]);
});

test("upstreamHostCircuitThreshold live writes accept only integer values from 0 through 20", () => {
  for (const value of [0, 1, 20]) {
    expect(validateConfigCandidate({ ...getDefaultConfig(), upstreamHostCircuitThreshold: value }).ok).toBe(true);
  }
  for (const value of [-1, 1.5, 21, "3", null]) {
    const result = validateConfigCandidate({ ...getDefaultConfig(), upstreamHostCircuitThreshold: value });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("upstreamHostCircuitThreshold");
  }
});

test("a malformed upstreamHostCircuitThreshold hand edit disables only the circuit and warns", () => {
  writeDiskConfig({ upstreamHostCircuitThreshold: 999 });
  const diagnostics = readConfigDiagnostics();
  expect(diagnostics.source).toBe("file");
  expect(diagnostics.config.upstreamHostCircuitThreshold).toBeUndefined();
  expect(diagnostics.warnings).toContain(
    "upstreamHostCircuitThreshold ignored: expected an integer from 0 to 20",
  );
  expect(diagnostics.config.providers.test).toBeDefined();
});

// A detached snapshot — the catalog auto-refresh tick's per-tick loadConfig() —
// owns no live listener and cannot express a deletion of its own, so every field
// rebases: a concurrent hand edit to the binding or to a key the snapshot never
// held is adopted rather than overwritten by the snapshot's stale values.
test("a detached snapshot save adopts concurrent listener and disk-only hand edits", () => {
  const snapshot = loadConfig();
  armDetachedConfigBaseline(snapshot);
  // Discovery mutates only its own surfaces on the snapshot.
  snapshot.disabledModels = ["test/retired"];
  writeDiskConfig({
    port: 10101,
    hostname: "127.0.0.2",
    metricsExport: { enabled: true },
    claudeCode: { authMode: "proxy" },
  });

  saveConfigPreservingClaudeCode(snapshot);

  const disk = diskConfig();
  expect(disk.port).toBe(10101);
  expect(disk.hostname).toBe("127.0.0.2");
  expect(disk.metricsExport).toEqual({ enabled: true });
  expect((disk.claudeCode as Record<string, unknown>).authMode).toBe("proxy");
  expect(disk.disabledModels).toEqual(["test/retired"]);
});

test("a detached snapshot save merges concurrent disabledModels edits by member", () => {
  writeDiskConfig({ disabledModels: ["test/seeded"] });
  const snapshot = loadConfig();
  armDetachedConfigBaseline(snapshot);
  // Discovery only appends, so the snapshot's extra slug is its arrival.
  snapshot.disabledModels = ["test/seeded", "test/discovered"];
  // The operator's mid-flight edit both hides a new slug and un-hides the seeded one.
  writeDiskConfig({ disabledModels: ["test/hand-hidden"] });

  saveConfigPreservingClaudeCode(snapshot);

  expect(diskConfig().disabledModels).toEqual(["test/discovered", "test/hand-hidden"]);
});

test("a detached snapshot save preserves a persisted modelDiscovery tombstone", () => {
  writeDiskConfig({
    modelDiscovery: {
      knownModels: { test: { ids: ["seeded"], removed: [], updatedAt: "2026-09-01T00:00:00.000Z" } },
    },
  });
  const snapshot = loadConfig();
  armDetachedConfigBaseline(snapshot);
  snapshot.modelDiscovery!.recentArrivals = {
    test: [{ id: "discovered", at: "2026-09-02T00:00:00.000Z" }],
  };

  const deletingWriter = loadConfig();
  deleteConfigTopLevelKey(deletingWriter, "modelDiscovery");
  saveConfig(deletingWriter);

  saveConfigPreservingClaudeCode(snapshot);

  expect(diskConfig().modelDiscovery).toBeUndefined();
  expect(diskConfig().configRebaseProvenance).toEqual({
    version: 1,
    deletedTopLevelKeys: ["modelDiscovery"],
  });
});

test("an explicit modelDiscovery reintroduction clears persisted tombstone authority", () => {
  writeDiskConfig({
    modelDiscovery: {
      knownModels: { test: { ids: ["seeded"], removed: [], updatedAt: "2026-09-01T00:00:00.000Z" } },
    },
  });
  const snapshot = loadConfig();
  armDetachedConfigBaseline(snapshot);
  snapshot.modelDiscovery!.recentArrivals = {
    test: [{ id: "discovered", at: "2026-09-02T00:00:00.000Z" }],
  };

  const deletingWriter = loadConfig();
  deleteConfigTopLevelKey(deletingWriter, "modelDiscovery");
  saveConfig(deletingWriter);
  const reintroducingWriter = loadConfig();
  reintroducingWriter.modelDiscovery = { newModelPolicy: "off" };
  saveConfig(reintroducingWriter);

  saveConfigPreservingClaudeCode(snapshot);

  expect(diskConfig().modelDiscovery).toEqual({
    newModelPolicy: "off",
    recentArrivals: {
      test: [{ id: "discovered", at: "2026-09-02T00:00:00.000Z" }],
    },
  });
  expect(diskConfig().configRebaseProvenance).toBeUndefined();
});

test("a non-detached pending modelDiscovery edit keeps existing same-leaf precedence", () => {
  writeDiskConfig({ modelDiscovery: { newModelPolicy: "on" } });
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  live.modelDiscovery!.newModelPolicy = "off";

  const deletingWriter = loadConfig();
  deleteConfigTopLevelKey(deletingWriter, "modelDiscovery");
  saveConfig(deletingWriter);

  saveConfigPreservingClaudeCode(live);

  expect(diskConfig().modelDiscovery).toEqual({ newModelPolicy: "off" });
  expect(diskConfig().configRebaseProvenance).toBeUndefined();
});

test("a live save merges concurrent disabledModels edits by member", () => {
  writeDiskConfig({ disabledModels: ["test/seeded"] });
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  live.disabledModels = ["test/seeded", "test/live-hidden"];
  writeDiskConfig({ disabledModels: ["test/seeded", "test/hand-hidden"] });

  saveConfigPreservingClaudeCode(live);

  expect(diskConfig().disabledModels).toEqual(["test/seeded", "test/live-hidden", "test/hand-hidden"]);
});
