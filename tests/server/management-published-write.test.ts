/** A config write that reached the file but not its bookkeeping answers the same way on every management route. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { armClaudeCodeBaseline, getConfigPath, getDefaultConfig, loadConfig, saveConfig, saveConfigPreservingClaudeCode } from "../../src/config";
import * as derivedRegistries from "../../src/config/derived-registries";
import * as mutationLock from "../../src/config/mutation-lock";
import { ConfigWritePublishedError } from "../../src/config/persist-unlocked";
import { getCodexAccountCredential } from "../../src/codex/account-store";
import { persistNewCodexAccount } from "../../src/codex/auth-api/login-flow";
import { handleManagementAPI } from "../../src/server/management-api";
import type { OcxConfig } from "../../src/types";
import { catalogConvergenceFactory } from "../helpers/catalog-convergence";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home = "";
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-published-write-"));
  process.env.OPENCODEX_HOME = home;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

test.each([
  ["/api/settings", { replayRefusalRetryable: true }, "replayRefusalRetryable", true],
  ["/api/codex-auth/auto-switch", { threshold: 37 }, "autoSwitchThreshold", 37],
] as const)("PUT %s reports a published write whose bookkeeping failed", async (path, body, key, value) => {
  saveConfig(getDefaultConfig());
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  const url = new URL(`http://localhost${path}`);
  const fault = spyOn(derivedRegistries, "refreshConfigDerivedRegistries").mockImplementationOnce(() => { throw new Error("fixture cause"); });
  try {
    const response = await handleManagementAPI(new Request(url, {
      method: "PUT", headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify(body),
    }), url, live, {}, "gui-session");
    expect(response?.status).toBe(500);
    const answer = await response!.json();
    expect(answer).toMatchObject({ ok: false, published: true, bookkeepingError: { code: "config_bookkeeping_failed" } });
    expect(JSON.stringify(answer)).not.toContain("fixture");
  } finally {
    fault.mockRestore();
  }
  expect((JSON.parse(readFileSync(getConfigPath(), "utf8")) as OcxConfig)[key]).toBe(value);
  expect(live[key]).toBe(value);
});

test("a published pool login keeps its account and credential when bookkeeping fails", () => {
  saveConfig(getDefaultConfig());
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  const account = { id: "pool-a", email: "pool@example.com", isMain: false };
  const credential = { accessToken: "fixture-access", refreshToken: "fixture-refresh", expiresAt: Date.now() + 3_600_000, chatgptAccountId: "acct-a" };
  const fault = spyOn(derivedRegistries, "refreshConfigDerivedRegistries").mockImplementationOnce(() => { throw new Error("fixture cause"); });
  try {
    expect(persistNewCodexAccount(live, live, account, { credential, validatedAt: Date.now() }).status).toBe("committed");
  } finally {
    fault.mockRestore();
  }
  const stored = (JSON.parse(readFileSync(getConfigPath(), "utf8")) as OcxConfig).codexAccounts;
  expect([stored, live.codexAccounts].map(accounts => accounts?.map(item => item.id))).toEqual([["pool-a"], ["pool-a"]]);
  expect(getCodexAccountCredential("pool-a")?.refreshToken).toBe("fixture-refresh");
});

/** Fail the commit of the config lock once, after the config file has been replaced. */
function failCommitAfterPublication() {
  const before = readFileSync(getConfigPath(), "utf8");
  const exec = Database.prototype.exec;
  let failed = false;
  const spy = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, ...args: Parameters<typeof exec>) {
    if (args[0] === "COMMIT" && !failed && readFileSync(getConfigPath(), "utf8") !== before) {
      failed = true;
      throw new Error("fixture commit");
    }
    return exec.apply(this, args);
  });
  return { failed: () => failed, restore: () => spy.mockRestore() };
}

const comboFixture = () => {
  const config = getDefaultConfig();
  config.providers.a = { adapter: "openai-chat", baseUrl: "https://a.example/v1", apiKey: "k", models: ["m1", "m2"], liveModels: false };
  config.combos = { free: { targets: [{ provider: "a", model: "m1" }] } };
  saveConfig(config);
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  return live;
};

test.each([
  ["PUT", "/api/combos", { id: "free", combo: { targets: [{ provider: "a", model: "m2" }] } }, "m2"],
  ["DELETE", "/api/combos?id=free", undefined, undefined],
] as const)("combo %s is recovered as published when the commit of the config lock fails", async (method, path, body, model) => {
  const live = comboFixture();
  const url = new URL(`http://localhost${path}`);
  const fault = failCommitAfterPublication();
  try {
    const response = await handleManagementAPI(new Request(url, {
      method, headers: { host: "localhost", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}),
    }), url, live, { createManagementConvergeCodex: catalogConvergenceFactory(async () => {}) }, "gui-session");
    expect(fault.failed()).toBe(true);
    expect(response?.status).toBe(200);
    expect(await response!.json()).toMatchObject({ published: true, warning: "config_bookkeeping_failed" });
  } finally {
    fault.restore();
  }
  expect([loadConfig(), live].map(config => config.combos?.free?.targets[0]?.model)).toEqual([model, model]);
});

test("a new pool account survives a failed commit of the config lock", () => {
  const live = comboFixture();
  const account = { id: "pool-b", email: "pool-b@example.com", isMain: false };
  const credential = { accessToken: "fixture-access", refreshToken: "fixture-refresh", expiresAt: Date.now() + 3_600_000, chatgptAccountId: "acct-b" };
  const fault = failCommitAfterPublication();
  try {
    expect(persistNewCodexAccount(live, live, account, { credential, validatedAt: Date.now() }).status).toBe("committed");
    expect(fault.failed()).toBe(true);
  } finally {
    fault.restore();
  }
  expect([loadConfig(), live].map(config => config.codexAccounts?.map(item => item.id))).toEqual([["pool-b"], ["pool-b"]]);
  expect(getCodexAccountCredential("pool-b")?.refreshToken).toBe("fixture-refresh");
});

test.each([1, 2])("an unrelated save after a published pool login keeps an account that another process added (%i failures)", failures => {
  saveConfig(getDefaultConfig());
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  const credential = { accessToken: "fixture-access", refreshToken: "fixture-refresh", expiresAt: Date.now() + 3_600_000, chatgptAccountId: "acct-a" };
  const fault = spyOn(derivedRegistries, "refreshConfigDerivedRegistries");
  // The second failure is the one of the recovery itself.
  for (let index = 0; index < failures; index += 1) fault.mockImplementationOnce(() => { throw new Error("fixture cause"); });
  try {
    expect(persistNewCodexAccount(live, live, { id: "pool-a", email: "a@example.com", isMain: false }, { credential, validatedAt: Date.now() }).status).toBe("committed");
  } finally {
    fault.mockRestore();
  }
  const disk = JSON.parse(readFileSync(getConfigPath(), "utf8")) as OcxConfig;
  disk.codexAccounts!.push({ id: "pool-b", email: "b@example.com", isMain: false });
  writeFileSync(getConfigPath(), JSON.stringify(disk));
  live.replayRefusalRetryable = true;
  saveConfigPreservingClaudeCode(live);
  expect([loadConfig(), live].map(config => config.codexAccounts?.map(item => item.id))).toEqual([["pool-a", "pool-b"], ["pool-a", "pool-b"]]);
  expect(loadConfig().replayRefusalRetryable).toBe(true);
  expect(getCodexAccountCredential("pool-a")?.refreshToken).toBe("fixture-refresh");
});

test.each([
  ["/api/codex-auth/accounts/use-remaining", { id: "pool-a", useRemainingQuota: true }, "codexUseRemainingQuotaAccountIds", ["pool-a"]],
  ["/api/codex-auth/auto-switch", { id: "pool-a", threshold: 37 }, "codexAccountAutoSwitchThresholds", { "pool-a": 37 }],
  ["/api/codex-auth/preserve-signed-in", { enabled: true }, "codexPreserveSignedInAccount", true],
  ["/api/effort-caps", { effortCap: "low" }, "effortCap", "low"],
] as const)("PUT %s keeps the published value when the commit of the config lock fails", async (path, body, key, value) => {
  const config = getDefaultConfig();
  config.codexAccounts = [{ id: "pool-a", email: "a@example.com", isMain: false }];
  saveConfig(config);
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  const url = new URL("http://localhost" + path);
  const fault = failCommitAfterPublication();
  try {
    const response = await handleManagementAPI(new Request(url, {
      method: "PUT", headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify(body),
    }), url, live, {}, "gui-session");
    expect(fault.failed()).toBe(true);
    expect([response?.status, await response!.json()]).toMatchObject([500, { published: true }]);
  } finally {
    fault.restore();
  }
  expect(live[key]).toEqual(value);
  // A restored old value would look like an edit and go into the file with the next save.
  live.replayRefusalRetryable = true;
  saveConfigPreservingClaudeCode(live);
  expect(loadConfig()[key]).toEqual(value);
});

/** The bookkeeping fails after the file was replaced, and somebody edits the file before the recovery reads it. */
function failAfterExternalEdit(step: "registries" | "generation", failures: number, edit: (disk: OcxConfig) => void) {
  let failed = 0;
  const fail = () => {
    failed += 1;
    if (failed === 1) {
      const disk = JSON.parse(readFileSync(getConfigPath(), "utf8")) as OcxConfig;
      edit(disk);
      writeFileSync(getConfigPath(), JSON.stringify(disk));
    }
    throw new Error("fixture cause");
  };
  const spy = step === "registries"
    ? spyOn(derivedRegistries, "refreshConfigDerivedRegistries") : spyOn(mutationLock, "bumpGenerationForCooperatingConfigWrite");
  for (let index = 0; index < failures; index += 1) spy.mockImplementationOnce(fail as never);
  return { failed: () => failed, restore: () => spy.mockRestore() };
}

test.each([["registries", 1], ["registries", 2], ["generation", 1]] as const)(
  "a pool login keeps an account that was added to the file before its recovery read it (%s, %i failures)", (step, failures) => {
    saveConfig(getDefaultConfig());
    const live = loadConfig();
    armClaudeCodeBaseline(live);
    const credential = { accessToken: "fixture-access", refreshToken: "fixture-refresh", expiresAt: Date.now() + 3_600_000, chatgptAccountId: "acct-a" };
    const fault = failAfterExternalEdit(step, failures, disk => { disk.codexAccounts!.push({ id: "pool-b", email: "b@example.com", isMain: false }); });
    try {
      expect(persistNewCodexAccount(live, live, { id: "pool-a", email: "a@example.com", isMain: false }, { credential, validatedAt: Date.now() }).status).toBe("committed");
      expect(fault.failed()).toBe(failures);
    } finally {
      fault.restore();
    }
    live.replayRefusalRetryable = true;
    saveConfigPreservingClaudeCode(live);
    expect([loadConfig(), live].map(config => config.codexAccounts?.map(item => item.id))).toEqual([["pool-a", "pool-b"], ["pool-a", "pool-b"]]);
    expect(getCodexAccountCredential("pool-a")?.refreshToken).toBe("fixture-refresh");
  });

test("a published management write keeps an edit of the same list that reached the file before the recovery read it", async () => {
  const config = getDefaultConfig();
  config.codexAccounts = ["pool-a", "pool-b"].map(id => ({ id, email: id + "@example.com", isMain: false }));
  saveConfig(config);
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  const url = new URL("http://localhost/api/codex-auth/accounts/use-remaining");
  const fault = failAfterExternalEdit("registries", 1, disk => { disk.codexUseRemainingQuotaAccountIds!.push("pool-b"); });
  try {
    const response = await handleManagementAPI(new Request(url, {
      method: "PUT", headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify({ id: "pool-a", useRemainingQuota: true }),
    }), url, live, {}, "gui-session");
    expect([response?.status, await response!.json()]).toMatchObject([500, { published: true }]);
  } finally {
    fault.restore();
  }
  live.replayRefusalRetryable = true;
  saveConfigPreservingClaudeCode(live);
  expect([loadConfig(), live].map(state => state.codexUseRemainingQuotaAccountIds)).toEqual([["pool-a", "pool-b"], ["pool-a", "pool-b"]]);
});

test("a published combo rename keeps an edit of a list that it rewrote when that edit reached the file before the recovery read it", async () => {
  const config = getDefaultConfig();
  config.providers.a = { adapter: "openai-chat", baseUrl: "https://a.example/v1", apiKey: "fixture-key", models: ["m1"] };
  config.combos = { old: { strategy: "failover", targets: [{ provider: "a", model: "m1" }] } };
  config.subagentModels = ["combo/old"];
  saveConfig(config);
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  const url = new URL("http://localhost/api/combos");
  const fault = failAfterExternalEdit("registries", 1, disk => { disk.subagentModels!.push("a/m1"); });
  const catalogRefresh = { status: "committed", changed: true, degraded: false, notices: [] } as const;
  let convergences = 0;
  try {
    const response = await handleManagementAPI(new Request(url, {
      method: "PUT", headers: { host: "localhost", "content-type": "application/json" },
      body: JSON.stringify({ id: "new", renameFrom: "old", combo: live.combos!.old }),
    }), url, live, { createManagementConvergeCodex: catalogConvergenceFactory(() => { convergences += 1; }, { ...catalogRefresh, notices: [] }) }, "gui-session");
    expect([response?.status, await response!.json()]).toMatchObject([200, { published: true, catalogRefresh }]);
    expect(convergences).toBe(1);
  } finally {
    fault.restore();
  }
  live.replayRefusalRetryable = true;
  saveConfigPreservingClaudeCode(live);
  expect([loadConfig(), live].map(state => [Object.keys(state.combos!), state.subagentModels])).toEqual([
    [["new"], ["combo/new", "a/m1"]], [["new"], ["combo/new", "a/m1"]],
  ]);
});

test("a published write error never shows the config in a log", () => {
  saveConfig(getDefaultConfig());
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  live.providers.a = { adapter: "openai-chat", baseUrl: "https://a.example/v1", apiKey: "fixture-secret" };
  const fault = failAfterExternalEdit("registries", 1, () => {});
  let caught: unknown;
  try { saveConfigPreservingClaudeCode(live); } catch (error) { caught = error; } finally { fault.restore(); }
  expect(caught).toBeInstanceOf(ConfigWritePublishedError);
  expect(Bun.inspect(caught, { depth: 10 }) + JSON.stringify(caught)).not.toContain("fixture-secret");
});
