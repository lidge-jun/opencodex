/** A management request whose config write is refused answers 409 with the reason and changes nothing in memory. */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  armClaudeCodeBaseline, ConfigNewerVersionError, getConfigPath, getDefaultConfig, loadConfig, mutatePersistedConfig, saveConfigPreservingClaudeCode,
} from "../../src/config";
import { adoptPersistedCodexAccountSelection, adoptPersistedCombos, adoptPersistedModelDiscovery } from "../../src/config/live-reconcile";
import { withUnsavedEditUndo } from "../../src/config/live-undo";
import { keepRunningConfig } from "../../src/config/newer-version";
import { isConfigWriteRefusal } from "../../src/config/write-refusal";
import { setCodexAccountPaused } from "../../src/codex/account-pause";
import { persistAnthropicPoolPatch } from "../../src/server/management/anthropic-pool-settings";
import { mirrorDesiredEnabledOntoSnapshot } from "../../src/server/management/claude-desktop-config-writers";
import { setActiveCodexAccount } from "../../src/codex/routing/active-account";
import { handleManagementAPI } from "../../src/server/management-api";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

type Json = Record<string, any>;
const AT = "2026-01-02T03:04:05.000Z";

let home = "";
let previousHome: string | undefined;
let previousGrokHome: string | undefined;
let spies: { mockRestore(): void }[] = [];

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-config-refusal-"));
  process.env.OPENCODEX_HOME = home;
  // Installed, so that its switch gets as far as the save.
  previousGrokHome = process.env.GROK_HOME;
  process.env.GROK_HOME = home;
  spies = (["warn", "error"] as const).map(method => spyOn(console, method).mockImplementation(() => {}));
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (previousGrokHome === undefined) delete process.env.GROK_HOME;
  else process.env.GROK_HOME = previousGrokHome;
  removeTreeWithRetry(home);
});

const target = { provider: "openai", model: "gpt-5.5" };

function document(extra: Json = {}): Json {
  return {
    ...getDefaultConfig(), disabledModels: ["openai/before"], accountPoolStrategy: "quota",
    combos: { mine: { targets: [target, { provider: "openai", model: "gpt-5.4" }] } },
    ...extra,
  };
}

function write(value: Json): void {
  writeFileSync(getConfigPath(), JSON.stringify(value));
}

/** A running server's config. */
function running(value: Json): OcxConfig {
  write(value);
  const live = loadConfig();
  armClaudeCodeBaseline(live);
  keepRunningConfig(live);
  return live;
}

async function send(live: OcxConfig, method: string, path: string, body?: Json): Promise<[number | undefined, Json]> {
  const url = new URL(`http://localhost${path}`);
  const response = await handleManagementAPI(new Request(url, {
    method, headers: { "content-type": "application/json", host: "localhost" }, ...(body ? { body: JSON.stringify(body) } : {}),
  }), url, live, { refreshCodexCatalog: async () => {} } as never);
  return [response?.status, await response?.json() as Json];
}

const CHANGES: [string, string, Json | undefined][] = [
  ["PUT", "/api/disabled-models", { models: ["openai/after"] }],
  ["DELETE", "/api/combos?id=mine", undefined],
  ["PUT", "/api/grok/selection", { excluded: ["openai/after"] }],
  ["PUT", "/api/pool/settings", { provider: "openai", strategy: "round-robin" }],
  ["PUT", "/api/pool/settings", { provider: "anthropic", enabled: true }],
  ["PUT", "/api/advisor/settings", { enabled: true }],
  ["PUT", "/api/native-integrations/claude", { enabled: false }],
  ["PUT", "/api/claude-code", { cliFirstParty: false }],
  ["PUT", "/api/fallback", { scope: "global", setting: "model", value: false }],
  ["PUT", "/api/native-integrations/codex", { enabled: false }],
  ["PUT", "/api/native-integrations/grok", { enabled: false }],
  ["PUT", "/api/native-integrations/claude-desktop", { enabled: false }],
  ["POST", "/api/claude-desktop/apply", { mode: "gateway" }],
  ["PUT", "/api/pool/settings", { provider: "anthropic", enabled: true }],
];
test.each(CHANGES)("%s %s on a file from a later build", async (method, path, body) => {
  const live = running(document());
  // A choice a proxied request made earlier is kept in memory on purpose, and survives the refusal.
  write(document({ openaiProviderTierVersion: 3 }));
  setActiveCodexAccount(live, "kept-account");
  const bytes = readFileSync(getConfigPath(), "utf8");
  const before = structuredClone(live);
  const [status, answer] = await send(live, method, path, body);
  expect([status, JSON.stringify(answer)]).toEqual([409, expect.stringContaining("written by newer version")]);
  expect(live).toEqual(before);
  expect(live.activeCodexAccountId).toBe("kept-account");
  expect(readFileSync(getConfigPath(), "utf8")).toBe(bytes);
  // Nothing of the refused request is left to be saved later, a pending deletion included.
  write(document());
  live.connectTimeoutMs = 4321;
  saveConfigPreservingClaudeCode(live);
  const saved = JSON.parse(readFileSync(getConfigPath(), "utf8")) as Json;
  expect(saved).toMatchObject({ connectTimeoutMs: 4321, disabledModels: ["openai/before"], accountPoolStrategy: "quota" });
  expect(saved.combos).toEqual(document().combos);
  for (const key of ["grokExcludedModels", "fallback", "advisor", "claudeCode", "clientIntegrations", "anthropicAccountPool"]) expect([key, saved[key]]).toEqual([key, document()[key]]);
});

/** Send a request whose body arrives only after `meanwhile` ran, on a file that refuses the change. */
async function refuseWhile(live: OcxConfig, method: string, path: string, body: Json, meanwhile: () => unknown): Promise<Json> {
  let release = (): void => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const stream = new ReadableStream({ async start(controller) {
    await held;
    controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
    controller.close();
  } });
  const url = new URL(`http://localhost${path}`);
  const slow = handleManagementAPI(new Request(url, { method, headers: { "content-type": "application/json", host: "localhost" }, body: stream, duplex: "half" } as RequestInit), url, live);
  await meanwhile();
  release();
  const response = await slow;
  expect(response?.status).toBe(409);
  return await response!.json() as Json;
}

test.each(CHANGES.filter(change => change[2]))("%s %s when the file turns newer while the request arrives", async (method, path, body) => {
  const live = running(document());
  const before = structuredClone(live);
  let bytes = "";
  const answer = await refuseWhile(live, method, path, body!, () => {
    write(document({ openaiProviderTierVersion: 3 }));
    bytes = readFileSync(getConfigPath(), "utf8");
  });
  expect(JSON.stringify(answer)).toContain("written by newer version");
  expect(live).toEqual(before);
  expect(readFileSync(getConfigPath(), "utf8")).toBe(bytes);
});

const disk = (): Json => JSON.parse(readFileSync(getConfigPath(), "utf8")) as Json;

test("a refused request does not undo what happened while it ran", async () => {
  const pacing = { enabled: true, keys: { minIntervalMs: 9 } };
  const combo = { targets: [target, { provider: "openai", model: "gpt-5.2" }] };
  const live = running(document({
    codexAccounts: ["acc-a", "acc-b"].map(id => ({ id, email: `${id}@example.test`, isMain: false })), activeCodexAccountId: "acc-a",
    providers: { ...getDefaultConfig().providers, custom: { adapter: "openai-chat", baseUrl: "https://custom.example.test/v1", requestPacing: { ...pacing, futureField: 1 } } },
  }));
  const patch = { requestPacing: { ...pacing, keys: { minIntervalMs: 5 } } };
  await refuseWhile(live, "PATCH", "/api/providers?name=custom", patch, async () => {
    // Another request saved, and committed writes were taken over from the file.
    live.connectTimeoutMs = 4321;
    saveConfigPreservingClaudeCode(live);
    const committed = { ...disk(), activeCodexAccountId: "acc-b", disabledModels: ["openai/new"], combos: { ...disk().combos, added: combo } };
    write(committed);
    adoptPersistedCodexAccountSelection(live, committed as never);
    adoptPersistedModelDiscovery(live, committed as never);
    adoptPersistedCombos(live, committed.combos as never, ["added"]);
  });
  const expected = { connectTimeoutMs: 4321, activeCodexAccountId: "acc-b", disabledModels: ["openai/new"], combos: { added: combo } };
  expect(live).toMatchObject(expected);
  expect(live.providers.custom!.requestPacing).toBeUndefined();
  live.streamMode = "eager-relay";
  saveConfigPreservingClaudeCode(live);
  expect(disk()).toMatchObject({ ...expected, streamMode: "eager-relay" });
  expect(disk().providers.custom.requestPacing.futureField).toBe(1);
});

test("a choice a proxied request keeps in memory survives a refusal that was already on its way", async () => {
  const live = running(document());
  write(document({ openaiProviderTierVersion: 3 }));
  await refuseWhile(live, "PUT", "/api/disabled-models", { models: ["openai/slow"] }, () => setActiveCodexAccount(live, "chosen-meanwhile"));
  expect(live).toMatchObject({ activeCodexAccountId: "chosen-meanwhile", disabledModels: ["openai/before"] });
});

test("a refused request keeps settings that another writer saved without moving the baseline", async () => {
  const live = running(document({ providers: { ...getDefaultConfig().providers, custom: { adapter: "openai-chat", baseUrl: "https://custom.example.test/v1", requestPacing: { enabled: true, futureField: 1 } } } }));
  await refuseWhile(live, "PATCH", "/api/providers?name=custom", { requestPacing: { enabled: false } }, async () => {
    expect((await send(live, "PUT", "/api/storage/cleanup-policy", { enabled: true, schedule: "weekly" }))[0]).toBe(200);
    const pool = persistAnthropicPoolPatch(live, "anthropic", fresh => {
      fresh.anthropicAccountPool = { strategy: "round-robin" };
      return { changed: true, value: fresh.anthropicAccountPool };
    });
    expect(pool.status).toBe("saved");
    mutatePersistedConfig(fresh => { fresh.clientIntegrations = { ...fresh.clientIntegrations, "claude-desktop": false }; return { changed: true, value: null }; });
    mirrorDesiredEnabledOntoSnapshot(live, "claude-desktop", false);
    // First setup of a provider: the models switched off are saved and copied the same way.
    mutatePersistedConfig(fresh => { fresh.disabledModels = ["custom/a", "custom/b"]; return { changed: true, value: null }; });
    live.disabledModels = ["custom/a", "custom/b"];
  });
  const expected = { storageCleanupPolicy: { enabled: true, schedule: "weekly" }, anthropicAccountPool: { strategy: "round-robin" },
    clientIntegrations: { "claude-desktop": false }, disabledModels: ["custom/a", "custom/b"] };
  expect(live).toMatchObject(expected);
  live.connectTimeoutMs = 4321;
  saveConfigPreservingClaudeCode(live);
  expect(disk()).toMatchObject({ ...expected, connectTimeoutMs: 4321 });
});

test.each([2, 3])("a refused request goes back to what the file has, where that is newer than the baseline (version %p)", async version => {
  const custom = { adapter: "openai-chat", baseUrl: "https://custom.example.test/v1", requestPacing: { enabled: true, futureField: 1 } };
  const live = running(document({ providers: { ...getDefaultConfig().providers, custom } }));
  await refuseWhile(live, "PATCH", "/api/providers?name=custom", { requestPacing: { enabled: false } }, async () => {
    // One route writes the file only, the other also copies its own switch into memory.
    mutatePersistedConfig(fresh => { fresh.clientIntegrations = { codex: false }; return { changed: true, value: null }; });
    mutatePersistedConfig(fresh => { fresh.clientIntegrations = { ...fresh.clientIntegrations, "claude-desktop": false }; return { changed: true, value: null }; });
    mirrorDesiredEnabledOntoSnapshot(live, "claude-desktop", false);
    expect((await send(live, "PUT", "/api/storage/cleanup-policy", { enabled: true, schedule: "weekly" }))[0]).toBe(200);
    // Another process changes one field of what was just saved.
    mutatePersistedConfig(fresh => { fresh.storageCleanupPolicy!.schedule = "daily"; return { changed: true, value: null }; });
    if (version === 3) write({ ...disk(), openaiProviderTierVersion: 3 });
  });
  const expected = { clientIntegrations: { codex: false, "claude-desktop": false }, storageCleanupPolicy: { enabled: true, schedule: "daily" } };
  expect(live).toMatchObject(expected);
  expect(live.providers.custom!.requestPacing).toBeUndefined();
  if (version === 3) write({ ...disk(), openaiProviderTierVersion: 2 });
  live.connectTimeoutMs = 4321;
  saveConfigPreservingClaudeCode(live);
  expect(disk()).toMatchObject({ ...expected, connectTimeoutMs: 4321 });
});

test.each([2, 3])("a refused request does not bring back a setting that was switched off while it ran (version %p)", async version => {
  const custom = { adapter: "openai-chat", baseUrl: "https://custom.example.test/v1", requestPacing: { enabled: true, futureField: 1 } };
  const live = running(document({ providers: { ...getDefaultConfig().providers, custom } }));
  const policy = (body: Json) => send(live, "PUT", "/api/storage/cleanup-policy", body);
  const pool = (strategy: "round-robin" | "quota") => persistAnthropicPoolPatch(live, "anthropic", fresh => {
    fresh.anthropicAccountPool = { strategy };
    return { changed: true, value: fresh.anthropicAccountPool };
  });
  // Both writers save without moving the baseline.
  expect((await policy({ enabled: true, schedule: "weekly" }))[0]).toBe(200);
  pool("round-robin");
  await refuseWhile(live, "PATCH", "/api/providers?name=custom", { requestPacing: { enabled: false } }, async () => {
    expect((await policy({ enabled: false, schedule: "manual" }))[0]).toBe(200);
    pool("quota");
    if (version === 3) write({ ...disk(), openaiProviderTierVersion: 3 });
  });
  const expected = { storageCleanupPolicy: { enabled: false, schedule: "manual" }, anthropicAccountPool: { strategy: "quota" } };
  expect(live).toMatchObject(expected);
  if (version === 3) write({ ...disk(), openaiProviderTierVersion: 2 });
  live.connectTimeoutMs = 4321;
  saveConfigPreservingClaudeCode(live);
  expect(disk()).toMatchObject({ ...expected, connectTimeoutMs: 4321 });
});

test("a value taken from the file is not an edit when the file changes again", async () => {
  const { disabledModels: _, ...plain } = document();
  const live = running(plain);
  await refuseWhile(live, "PUT", "/api/disabled-models", { models: ["openai/mine"] },
    () => write({ ...plain, disabledModels: ["openai/a", "openai/b"], openaiProviderTierVersion: 3 }));
  write({ ...plain, disabledModels: ["openai/a"] });
  live.connectTimeoutMs = 4321;
  saveConfigPreservingClaudeCode(live);
  expect(disk()).toMatchObject({ connectTimeoutMs: 4321, disabledModels: ["openai/a"] });
});

test("a refused edit does not stay because one field of an unreadable block matches it", async () => {
  const live = running(document({ workflowBudget: { maxConcurrentChildren: 9 } }));
  write(document({ workflowBudget: { maxConcurrentChildren: 2, futureField: 1 } }));
  await expect(withUnsavedEditUndo(live, isConfigWriteRefusal, async () => {
    live.workflowBudget!.maxConcurrentChildren = 2;
    throw new ConfigNewerVersionError({ field: "x", found: 3, supported: 2 }, "config.json");
  })).rejects.toThrow();
  expect(live.workflowBudget).toEqual({ maxConcurrentChildren: 9 });
});

test("a refused port change leaves the port of the open socket", async () => {
  const live = running(document({ port: 23999 }));
  live.port = 24001;
  armClaudeCodeBaseline(live);
  await expect(withUnsavedEditUndo(live, isConfigWriteRefusal, async () => {
    live.port = 25000;
    throw new ConfigNewerVersionError({ field: "x", found: 3, supported: 2 }, "config.json");
  })).rejects.toThrow();
  expect(live.port).toBe(24001);
});

const accounts = ["acc-a", "acc-b"].map(id => ({ id, email: `${id}@example.test`, isMain: false }));

test("a choice held in memory is forgotten once a later one is saved", async () => {
  const live = running(document({ codexAccounts: accounts, activeCodexAccountId: "acc-a" }));
  write(document({ codexAccounts: accounts, activeCodexAccountId: "acc-a", openaiProviderTierVersion: 3 }));
  setActiveCodexAccount(live, "acc-b");
  write(document({ codexAccounts: accounts, activeCodexAccountId: "acc-a" }));
  saveConfigPreservingClaudeCode(live);
  expect(disk().activeCodexAccountId).toBe("acc-b");
  const back = { ...disk(), activeCodexAccountId: "acc-a" };
  write(back);
  adoptPersistedCodexAccountSelection(live, back as never);
  write({ ...back, openaiProviderTierVersion: 3 });
  expect((await send(live, "PUT", "/api/disabled-models", { models: ["openai/after"] }))[0]).toBe(409);
  expect(live.activeCodexAccountId).toBe("acc-a");
});

test("a selection the refused request made itself goes with it", async () => {
  const live = running(document({ codexAccounts: accounts, activeCodexAccountId: "acc-a" }));
  write(document({ codexAccounts: accounts, activeCodexAccountId: "acc-a", openaiProviderTierVersion: 3 }));
  await expect(withUnsavedEditUndo(live, isConfigWriteRefusal, async () => {
    setCodexAccountPaused(live, "acc-a", true);
    setActiveCodexAccount(live, "acc-b");
    saveConfigPreservingClaudeCode(live);
  })).rejects.toThrow(ConfigNewerVersionError);
  expect(live.activeCodexAccountId).toBe("acc-a");
  expect(live.pausedCodexAccountIds ?? []).toEqual([]);
  expect(live.codexAccountPauseState).toBeUndefined();
});

test("a refused deletion puts a combo back in its place, in the object routing holds", async () => {
  const row = (model: string): Json => ({ targets: [target, { provider: "openai", model }] });
  const live = running(document({ combos: { first: row("gpt-5.4"), mine: row("gpt-5.2"), last: row("gpt-5.1") } }));
  const held = live.combos!;
  write(document({ openaiProviderTierVersion: 3 }));
  expect((await send(live, "DELETE", "/api/combos?id=mine"))[0]).toBe(409);
  expect(live.combos).toBe(held);
  expect(Object.keys(held)).toEqual(["first", "mine", "last"]);
});

test("a deletion refused by the save itself answers with the reason and keeps the combo", async () => {
  const live = running(document({ workflowBudget: { maxConcurrentChildren: 9 } }));
  // The file is readable, so the request gets as far as the save. An earlier edit cannot be written there.
  write(document({ workflowBudget: { maxConcurrentChildren: 9, futureField: 1 } }));
  live.workflowBudget!.maxConcurrentChildren = 2;
  const before = structuredClone(live.combos);
  const [status, answer] = await send(live, "DELETE", "/api/combos?id=mine");
  expect([status, answer.code]).toEqual([409, "CONFIG_UNREADABLE_BLOCK"]);
  expect(live.combos).toEqual(before);
  expect(disk().combos).toEqual(document().combos);
  live.connectTimeoutMs = 4321;
  saveConfigPreservingClaudeCode(live);
  expect(disk()).toMatchObject({ connectTimeoutMs: 4321, combos: document().combos });
});

test("the key list stays readable when an expired rotation cannot be cleaned up", async () => {
  const key = { id: "key-1", name: "ci", key: "ocx_data_" + "a".repeat(40), createdAt: AT };
  const live = running(document({ apiKeys: [{ ...key, pendingRotation: { id: "rot", key: "ocx_data_" + "b".repeat(40), createdAt: AT, expiresAt: AT } }] }));
  write(document({ openaiProviderTierVersion: 3 }));
  const before = structuredClone(live.apiKeys);
  const [status, answer] = await send(live, "GET", "/api/keys");
  expect(status).toBe(200);
  expect(JSON.stringify(answer)).toContain("key-1");
  expect(live.apiKeys).toEqual(before);
});

test("a malformed file keeps its own answer", async () => {
  const live = running(document());
  writeFileSync(getConfigPath(), "{ not json");
  const [status, answer] = await send(live, "PUT", "/api/advisor/settings", { enabled: true });
  expect([status, answer.error?.code]).toEqual([500, "write_failed"]);
});

test("a malformed file is still reported as malformed, not as a newer one", async () => {
  const live = running(document());
  writeFileSync(getConfigPath(), "{ not json");
  const [status, answer] = await send(live, "PUT", "/api/native-integrations/codex", { enabled: false });
  expect([status, answer.message]).toEqual([500, expect.stringContaining("malformed")]);
});

test("a pool edit takes effect beside an unknown field in the same block, which stays in the file", async () => {
  const known = { enabled: true, strategy: "round-robin" };
  const provider = { adapter: "openai-responses", baseUrl: "https://api.x.ai/v1", authMode: "oauth" };
  const withPool = (pool: object) => document({ providers: { ...getDefaultConfig().providers, xai: { ...provider, oauthAccountFailover: pool } } });
  // The server starts before and after a later build added its field.
  for (const start of [known, { ...known, futureField: 1 }]) {
    for (const [change, expected] of [
      [{ strategy: "fill-first" }, { enabled: true, strategy: "fill-first" }],
      [{ enabled: true }, known],
      [{ strategy: null }, { enabled: true }],
    ] as const) {
      const live = running(withPool(start));
      write(withPool({ ...known, futureField: 1 }));
      expect((await send(live, "PUT", "/api/pool/settings", { provider: "xai", ...change }))[0]).toBe(200);
      expect((disk().providers as Record<string, Record<string, unknown>>).xai!.oauthAccountFailover).toEqual({ ...expected, futureField: 1 });
      expect(loadConfig().providers.xai!.oauthAccountFailover).toMatchObject(expected);
      expect(live.providers.xai!.oauthAccountFailover).toMatchObject(expected);
    }
  }
});
