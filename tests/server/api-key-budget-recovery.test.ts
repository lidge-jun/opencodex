import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../../src/config";
import { runAlibabaRegionStartupMigration } from "../../src/providers/alibaba-region-startup";
import { projectAlibabaRegionMigration } from "../../src/providers/alibaba-region-migration";
import { providerConfigSeed } from "../../src/providers/derive";
import { runModelRenameStartupMigration } from "../../src/providers/model-rename-startup";
import { PROVIDER_REGISTRY } from "../../src/providers/registry";
import { startServer } from "../../src/server";
import {
  acceptMissingApiKeyBudgetUsage,
  apiKeyBudgetExclusions,
  apiKeyBudgetHistoryState,
  apiKeyBudgetStatuses,
  carryApiKeyBudgetUsage,
  recordApiKeyBudgetMigrationIntent,
  recordApiKeyUsage,
  resetApiKeyBudgetRuntime,
  waitForApiKeyBudgetImportForTests,
} from "../../src/server/api-key-budgets/runtime";
import { API_KEY_BUDGETS_DB_FILENAME, ApiKeyBudgetStore } from "../../src/server/api-key-budgets/store";
import type { PersistedUsageEntry } from "../../src/usage/log";
import type { OcxApiKeyEntry, OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const ADMIN_TOKEN = "admin-secret-for-budget-recovery";
const previousHome = process.env.OPENCODEX_HOME;
const previousAdminToken = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
let testHome = "";

const unwrittenFile = () => join(testHome, "api-key-budgets.unwritten.json");
const intentFile = () => join(testHome, "api-key-budgets.migration.json");

function key(overrides: Partial<OcxApiKeyEntry> = {}): OcxApiKeyEntry {
  return { id: "key-one", name: "friend", key: "ocx_data_recoveryone", createdAt: "2026-12-01T00:00:00.000Z", ...overrides };
}

function row(overrides: Partial<PersistedUsageEntry> = {}): PersistedUsageEntry {
  return {
    requestId: "ocx-" + Math.random().toString(16).slice(2),
    timestamp: Date.now(),
    provider: "test",
    model: "gpt-test",
    status: 200,
    durationMs: 10,
    usageStatus: "reported",
    usage: { inputTokens: 100, outputTokens: 20 },
    apiKeyId: "key-one",
    admissionKind: "configured",
    ...overrides,
  } as PersistedUsageEntry;
}

/** Record one row while every budget write fails; it never reaches the ledger. */
function recordWhileWritesFail(): void {
  const add = spyOn(ApiKeyBudgetStore.prototype, "add").mockImplementation(() => {
    throw new Error("SQLITE_BUSY: database is locked");
  });
  try {
    recordApiKeyUsage(row());
  } finally {
    add.mockRestore();
  }
}

/** Statuses read after the retry delay, when a file that failed to load is read again. */
function statusesLater(entry: OcxApiKeyEntry, delayMs = 10_000) {
  try {
    setSystemTime(new Date(Date.now() + delayMs));
    return apiKeyBudgetStatuses(entry);
  } finally {
    setSystemTime();
  }
}

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), "ocx-budget-recovery-"));
  process.env.OPENCODEX_HOME = testHome;
  process.env.OPENCODEX_ADMIN_AUTH_TOKEN = ADMIN_TOKEN;
  resetApiKeyBudgetRuntime();
});

afterEach(async () => {
  await waitForApiKeyBudgetImportForTests();
  resetApiKeyBudgetRuntime();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (previousAdminToken === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
  else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = previousAdminToken;
  if (testHome) removeTreeWithRetry(testHome);
  testHome = "";
});

describe("API key budget recovery", () => {
  test("an unreadable unwritten file closes every budget until it is repaired or removed, and is never overwritten", async () => {
    const entry = key({ budgets: [{ id: "b1", metric: "requests", limit: 5, period: "total" }] });
    const other = key({ id: "key-two", budgets: [{ id: "b2", metric: "requests", limit: 5, period: "total" }] });
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    writeFileSync(unwrittenFile(), "{ not json");
    resetApiKeyBudgetRuntime();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      // Nothing says which keys the file held, so no budget can be trusted.
      expect(apiKeyBudgetStatuses(entry)[0]).toMatchObject({ exhausted: false, unavailable: "storage" });
      expect(apiKeyBudgetStatuses(other)[0]?.unavailable).toBe("storage");
      expect(apiKeyBudgetExclusions(entry)?.[0]?.unavailable).toBe(true);
      recordWhileWritesFail();
      expect(readFileSync(unwrittenFile(), "utf8")).toBe("{ not json");
      expect(statusesLater(entry)[0]?.unavailable).toBe("storage");
    } finally {
      warn.mockRestore();
    }
    // The operator removes the file: budgets count again, and what this run held is saved.
    rmSync(unwrittenFile());
    const [status] = statusesLater(entry, 30_000);
    expect(status?.unavailable).toBeUndefined();
    expect(status?.used).toBe(1);
  });

  test("a held row missing from the ledger keeps its key closed across restarts until the operator accepts the gap", async () => {
    const entry = key({ budgets: [{ id: "b1", metric: "requests", limit: 1, period: "total" }] });
    const other = key({ id: "key-two", budgets: [{ id: "b2", metric: "requests", limit: 5, period: "total" }] });
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    recordWhileWritesFail();
    resetApiKeyBudgetRuntime();
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    expect(apiKeyBudgetStatuses(entry)[0]).toMatchObject({ used: 0, exhausted: false, unavailable: "unrecovered" });
    expect(apiKeyBudgetExclusions(entry)?.[0]?.unavailable).toBe(true);
    expect(apiKeyBudgetStatuses(other)[0]?.unavailable).toBeUndefined();
    expect(apiKeyBudgetHistoryState()).toBe("incomplete");
    resetApiKeyBudgetRuntime();
    expect(apiKeyBudgetStatuses(entry)[0]?.unavailable).toBe("unrecovered");

    expect(acceptMissingApiKeyBudgetUsage(entry.id)).toBe(true);
    expect(apiKeyBudgetStatuses(entry)[0]?.unavailable).toBeUndefined();
    expect(existsSync(unwrittenFile())).toBe(false);
    resetApiKeyBudgetRuntime();
    expect(apiKeyBudgetStatuses(entry)[0]).toMatchObject({ used: 0, exhausted: false });
    expect(apiKeyBudgetStatuses(entry)[0]?.unavailable).toBeUndefined();
    expect(acceptMissingApiKeyBudgetUsage(entry.id)).toBe(false);
  });

  test("PATCH /api/keys accepts the missing usage of a key", async () => {
    const entry = key({ budgets: [{ id: "b1", metric: "requests", limit: 1, period: "total" }] });
    const config: OcxConfig = {
      port: 0, hostname: "0.0.0.0", defaultProvider: "test",
      providers: { test: { adapter: "openai-chat", baseUrl: "https://example.test/v1", disabled: true, models: ["gpt-test"] } },
      apiKeys: [entry],
    };
    saveConfig(config);
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    recordWhileWritesFail();
    resetApiKeyBudgetRuntime();
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    expect(apiKeyBudgetStatuses(entry)[0]?.unavailable).toBe("unrecovered");
    const server = startServer(0);
    try {
      const patch = (body: Record<string, unknown>) => fetch(new URL("/api/keys", server.url), {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-opencodex-api-key": ADMIN_TOKEN },
        body: JSON.stringify({ id: entry.id, ...body }),
      });
      expect((await patch({ acceptMissingBudgetUsage: false })).status).toBe(400);
      const accepted = await patch({ acceptMissingBudgetUsage: true });
      expect(accepted.status).toBe(200);
      const [budget] = (await accepted.json() as { budgets: Array<Record<string, unknown>> }).budgets;
      expect(budget?.unavailable).toBeUndefined();
    } finally {
      await server.stop(true);
    }
  });

  describe("a startup migration stopped between its config and its aliases", () => {
    const before = (): OcxConfig => ({
      port: 0, defaultProvider: "alibaba-token-plan",
      providers: { "alibaba-token-plan": {
        adapter: "openai-chat", baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1", authMode: "key", apiKey: "sk-test",
      } },
      apiKeys: [key({ budgets: [{ id: "total", metric: "tokens", limit: 10_000, period: "total", provider: "alibaba-token-plan" }] })],
    });

    async function migrateAndStop(save: (config: OcxConfig) => void): Promise<OcxConfig> {
      const config = before();
      saveConfig(config);
      apiKeyBudgetStatuses(config.apiKeys![0]!);
      await waitForApiKeyBudgetImportForTests();
      recordApiKeyUsage(row({ provider: "alibaba-token-plan", model: "qwen3.8-max" }));
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(() => runAlibabaRegionStartupMigration(config, { project: projectAlibabaRegionMigration, backup: () => {}, save }))
          .toThrow("stopped");
      } finally {
        warn.mockRestore();
      }
      expect(existsSync(intentFile())).toBe(true);
      resetApiKeyBudgetRuntime();
      return config;
    }

    test("keeps the consumption of the budgets its published config re-pointed", async () => {
      await migrateAndStop(config => {
        saveConfig(config);
        throw new Error("stopped");
      });
      const published = loadConfig().apiKeys![0]!;
      expect(published.budgets![0]!.provider).toBe("alibaba-token-plan-intl");
      expect(apiKeyBudgetStatuses(published)[0]?.used).toBe(120);
      expect(existsSync(intentFile())).toBe(false);
      resetApiKeyBudgetRuntime();
      expect(apiKeyBudgetStatuses(published)[0]?.used).toBe(120);
    });

    test("drops the aliases of a config it never published", async () => {
      const config = await migrateAndStop(() => {
        throw new Error("stopped");
      });
      expect(apiKeyBudgetStatuses(config.apiKeys![0]!)[0]?.used).toBe(120);
      expect(existsSync(intentFile())).toBe(false);
      const store = ApiKeyBudgetStore.open(testHome, join(testHome, API_KEY_BUDGETS_DB_FILENAME), { create: false })!;
      try {
        expect(store.aliases("key-one")).toEqual([]);
      } finally {
        store.close();
      }
    });

    test("is never published when its intent cannot be recorded", async () => {
      const config = before();
      saveConfig(config);
      apiKeyBudgetStatuses(config.apiKeys![0]!);
      await waitForApiKeyBudgetImportForTests();
      // A dangling link makes the intent write fail while the config itself could still be saved.
      symlinkSync(join(testHome, "missing", "intent.json"), intentFile());
      const saved: OcxConfig[] = [];
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(() => runAlibabaRegionStartupMigration(config, {
          project: projectAlibabaRegionMigration, backup: () => {}, save: next => { saved.push(next); },
        })).toThrow();
      } finally {
        warn.mockRestore();
      }
      expect(saved).toEqual([]);
      expect(loadConfig().apiKeys![0]!.budgets![0]!.provider).toBe("alibaba-token-plan");
    });
  });

  test("an earlier migration's pending intent survives a later migration until its own aliases land", async () => {
    const start: OcxConfig = { port: 0, providers: {}, apiKeys: [key({ budgets: [
      { id: "a", metric: "requests", limit: 10, period: "total", provider: "old-a" },
      { id: "b", metric: "requests", limit: 10, period: "total", model: "old-b" },
    ] })] };
    const first: OcxConfig = { ...start, apiKeys: [key({ budgets: [{ ...start.apiKeys![0]!.budgets![0]!, provider: "new-a" }, start.apiKeys![0]!.budgets![1]!] })] };
    const second: OcxConfig = { ...first, apiKeys: [key({ budgets: [first.apiKeys![0]!.budgets![0]!, { ...first.apiKeys![0]!.budgets![1]!, model: "new-b" }] })] };
    saveConfig(start);
    apiKeyBudgetStatuses(start.apiKeys![0]!);
    await waitForApiKeyBudgetImportForTests();
    recordApiKeyUsage(row({ provider: "old-a", model: "x" }));
    recordApiKeyUsage(row({ provider: "z", model: "old-b" }));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      // The first migration publishes, then neither its aliases nor the held fallback can be written.
      recordApiKeyBudgetMigrationIntent(start, first);
      saveConfig(first);
      symlinkSync(join(testHome, "missing", "unwritten.json"), unwrittenFile());
      const addAliases = spyOn(ApiKeyBudgetStore.prototype, "addAliases").mockImplementation(() => {
        throw new Error("SQLITE_BUSY: database is locked");
      });
      try {
        carryApiKeyBudgetUsage(start, first);
      } finally {
        addAliases.mockRestore();
      }
      // A later migration records, publishes and carries its own budget.
      recordApiKeyBudgetMigrationIntent(first, second);
      saveConfig(second);
      carryApiKeyBudgetUsage(first, second);
    } finally {
      warn.mockRestore();
    }
    expect(existsSync(intentFile())).toBe(true);
    rmSync(unwrittenFile());
    resetApiKeyBudgetRuntime();
    expect(apiKeyBudgetStatuses(second.apiKeys![0]!).map(status => status.used)).toEqual([1, 1]);
    expect(existsSync(intentFile())).toBe(false);
  });

  test.each([
    ["is published", true, false],
    ["is published and carried", true, true],
    ["is never published", false, false],
  ])("a budget two migrations re-pointed keeps the first one's pending aliases when the second %s", async (_label, publishSecond, carrySecond) => {
    const budget = { id: "a", metric: "requests" as const, limit: 10, period: "total" as const, provider: "old-p", model: "old-m" };
    const start: OcxConfig = { port: 0, providers: {}, apiKeys: [key({ budgets: [budget] })] };
    const first: OcxConfig = { ...start, apiKeys: [key({ budgets: [{ ...budget, provider: "new-p" }] })] };
    const second: OcxConfig = { ...start, apiKeys: [key({ budgets: [{ ...budget, provider: "new-p", model: "new-m" }] })] };
    saveConfig(start);
    apiKeyBudgetStatuses(start.apiKeys![0]!);
    await waitForApiKeyBudgetImportForTests();
    recordApiKeyUsage(row({ provider: "old-p", model: "old-m" }));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      // The first migration moves the budget's provider, then neither its aliases nor the fallback land.
      recordApiKeyBudgetMigrationIntent(start, first);
      saveConfig(first);
      symlinkSync(join(testHome, "missing", "unwritten.json"), unwrittenFile());
      const addAliases = spyOn(ApiKeyBudgetStore.prototype, "addAliases").mockImplementation(() => {
        throw new Error("SQLITE_BUSY: database is locked");
      });
      try {
        carryApiKeyBudgetUsage(start, first);
      } finally {
        addAliases.mockRestore();
      }
      // A second migration moves the same budget's model, and may stop before its carry.
      recordApiKeyBudgetMigrationIntent(first, second);
      if (publishSecond) saveConfig(second);
      if (carrySecond) carryApiKeyBudgetUsage(first, second);
    } finally {
      warn.mockRestore();
    }
    rmSync(unwrittenFile());
    resetApiKeyBudgetRuntime();
    const published = publishSecond ? second : first;
    expect(apiKeyBudgetStatuses(published.apiKeys![0]!)[0]?.used).toBe(1);
    const store = ApiKeyBudgetStore.open(testHome, join(testHome, API_KEY_BUDGETS_DB_FILENAME), { create: false })!;
    try {
      // The second change's alias exists only when its config was published.
      expect(store.aliases("key-one").some(alias => alias.to.model === "new-m")).toBe(publishSecond);
    } finally {
      store.close();
    }
  });

  test("a model rename whose intent cannot be recorded applies in memory only and keeps the old usage", async () => {
    const intl = PROVIDER_REGISTRY.find(entry => entry.id === "alibaba-token-plan-intl")!;
    const config: OcxConfig = {
      port: 0,
      defaultProvider: "alibaba-token-plan-intl",
      providers: { "alibaba-token-plan-intl": { ...providerConfigSeed(intl), models: ["qwen3.8-max-preview"] } },
      apiKeys: [key({ budgets: [{ id: "total", metric: "tokens", limit: 10_000, period: "total", model: "qwen3.8-max-preview" }] })],
    };
    saveConfig(config);
    apiKeyBudgetStatuses(config.apiKeys![0]!);
    await waitForApiKeyBudgetImportForTests();
    recordApiKeyUsage(row({ provider: "alibaba-token-plan-intl", model: "qwen3.8-max-preview" }));
    symlinkSync(join(testHome, "missing", "intent.json"), intentFile());
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      runModelRenameStartupMigration(config);
    } finally {
      warn.mockRestore();
    }
    expect(config.apiKeys![0]!.budgets![0]!.model).toBe("qwen3.8-max");
    expect(loadConfig().apiKeys![0]!.budgets![0]!.model).toBe("qwen3.8-max-preview");
    expect(apiKeyBudgetStatuses(config.apiKeys![0]!)[0]?.used).toBe(120);
  });
});
