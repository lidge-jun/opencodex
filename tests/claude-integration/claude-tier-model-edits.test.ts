/**
 * `tierModelEdits` on PUT /api/claude-code against a running server and its config file. A tier the
 * request does not name keeps the value on disk, also when another process saved it after the
 * server read its config. `tierModels` still replaces the whole object.
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getConfigPath, saveConfig } from "../../src/config";
import { claudeKeychainReader } from "../../src/oauth/claude-keychain-read";
import { startServer } from "../../src/server";
import * as systemEnv from "../../src/server/system-env";
import type { OcxConfig } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { managementFetch } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";

setDefaultTimeout(30_000);

let root = "";
let codexHome: IsolatedCodexHome | null = null;
let server: ReturnType<typeof startServer> | null = null;
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ["OPENCODEX_HOME", "CLAUDE_CONFIG_DIR", "OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR"] as const;
let spies: Array<{ mockRestore(): void }> = [];

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  codexHome = installIsolatedCodexHome("ocx-tier-edits-codex-");
  root = mkdtempSync(join(tmpdir(), "ocx-tier-edits-"));
  process.env.OPENCODEX_HOME = join(root, "ocx");
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
  process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = join(root, "desktop");
  spies = [
    spyOn(claudeKeychainReader, "probe").mockResolvedValue("absent"),
    spyOn(systemEnv, "applySystemEnvToggle").mockResolvedValue({ reverted: false, reason: "test" }),
  ];
});
afterEach(async () => {
  await server?.stop(true);
  server = null;
  for (const spy of spies) spy.mockRestore();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  codexHome?.restore();
  removeTreeWithRetry(root);
});

function start(tierModels?: Record<string, string>): void {
  saveConfig({
    port: 0, defaultProvider: "mock", providers: { mock: { adapter: "openai-chat", baseUrl: "https://mock.invalid/v1", liveModels: false, models: ["m"] } },
    claudeCode: { authMode: "proxy", authModeMigratedAt: "2026-01-01T00:00:00.000Z", ...(tierModels ? { tierModels } : {}) },
  } as unknown as OcxConfig);
  server = startServer(0);
}
const onDisk = () => JSON.parse(readFileSync(getConfigPath(), "utf8")) as { claudeCode?: { tierModels?: unknown } & Record<string, unknown> };
/** What `ocx config set claudeCode.tierModels...` does from another process. */
function editDisk(tierModels: Record<string, string> | undefined): void {
  const config = onDisk();
  if (tierModels) config.claudeCode!.tierModels = tierModels;
  else delete config.claudeCode!.tierModels;
  writeFileSync(getConfigPath(), JSON.stringify(config, null, 2));
}
const put = (body: object) => managementFetch(new URL("/api/claude-code", server!.url), {
  method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
async function served(): Promise<unknown> {
  const response = await managementFetch(new URL("/api/claude-code", server!.url));
  return ((await response.json()) as { tierModels: unknown }).tierModels;
}

test("an unnamed tier that changed on disk is kept, on disk and in the running server", async () => {
  start({ opus: "a/old", haiku: "a/old" });
  editDisk({ opus: "a/old", haiku: "a/keep" });
  expect((await put({ tierModelEdits: { opus: "a/new" } })).status).toBe(200);
  expect(onDisk().claudeCode?.tierModels).toEqual({ opus: "a/new", haiku: "a/keep" });
  expect(await served()).toEqual({ opus: "a/new", haiku: "a/keep" });
});

test("tiers added or removed on disk are kept that way", async () => {
  start({ haiku: "a/old" });
  editDisk({ sonnet: "a/added" });
  expect((await put({ tierModelEdits: { opus: "a/new" } })).status).toBe(200);
  expect(onDisk().claudeCode?.tierModels).toEqual({ opus: "a/new", sonnet: "a/added" });
  editDisk(undefined);
  expect((await put({ tierModelEdits: { opus: null } })).status).toBe(200);
  expect(onDisk().claudeCode).not.toHaveProperty("tierModels");
});

test("a named tier wins over the disk, also when the running server already had the value", async () => {
  start({ opus: "a/new" });
  editDisk({ opus: "a/other" });
  expect((await put({ tierModelEdits: { opus: "a/new" } })).status).toBe(200);
  expect(onDisk().claudeCode?.tierModels).toEqual({ opus: "a/new" });
});

test("requests at the same time that name different tiers all land", async () => {
  start();
  const responses = await Promise.all(["opus", "sonnet", "haiku", "fable"].map(tier => put({ tierModelEdits: { [tier]: `a/${tier}` } })));
  expect(responses.map(response => response.status)).toEqual([200, 200, 200, 200]);
  expect(onDisk().claudeCode?.tierModels).toEqual({ opus: "a/opus", sonnet: "a/sonnet", haiku: "a/haiku", fable: "a/fable" });
});

test("tierModels still replaces every tier, whatever the disk holds", async () => {
  start({ opus: "a/old", haiku: "a/old" });
  editDisk({ opus: "a/old", haiku: "a/disk" });
  expect((await put({ tierModels: { opus: "a/new" } })).status).toBe(200);
  expect(onDisk().claudeCode?.tierModels).toEqual({ opus: "a/new" });
});

test("a tier that only a later build knows survives every edit except an explicit reset", async () => {
  start({ opus: "a/old", mythos: "a/later" });
  expect((await put({ tierModelEdits: { sonnet: "a/new" } })).status).toBe(200);
  expect(onDisk().claudeCode?.tierModels).toEqual({ opus: "a/old", sonnet: "a/new", mythos: "a/later" });
  // One that is only on disk is kept as well, and so is the whole block around it.
  editDisk({ opus: "a/old", mythos: "a/later", epic: "a/disk" });
  expect((await put({ tierModelEdits: { opus: null } })).status).toBe(200);
  expect(onDisk().claudeCode?.tierModels).toEqual({ mythos: "a/later", epic: "a/disk" });
  // The dashboard sends the tiers it knows with every change.
  expect((await put({ tierModels: { haiku: "a/dashboard" }, autoContext: false })).status).toBe(200);
  expect(onDisk().claudeCode?.tierModels).toEqual({ haiku: "a/dashboard", mythos: "a/later", epic: "a/disk" });
  expect((await put({ tierModels: null })).status).toBe(200);
  expect(onDisk().claudeCode).not.toHaveProperty("tierModels");
});

test("a tier edit refused for a newer config file changes neither the file nor the running server", async () => {
  start({ opus: "a/old", mythos: "a/later" });
  writeFileSync(getConfigPath(), JSON.stringify({ ...onDisk(), openaiProviderTierVersion: 3 }));
  const bytes = readFileSync(getConfigPath(), "utf8");
  const response = await put({ tierModelEdits: { opus: "a/new", sonnet: "a/new" } });
  expect([response.status, ((await response.json()) as { code?: string }).code]).toEqual([409, "CONFIG_NEWER_VERSION"]);
  expect(readFileSync(getConfigPath(), "utf8")).toBe(bytes);
  expect(await served()).toEqual({ opus: "a/old", mythos: "a/later" });
});

test("a tier edit keeps unknown fields beside it and stays out of a refused later request", async () => {
  start({ opus: "a/old" });
  const config = onDisk() as Record<string, any>;
  config.claudeCode.desktopProfile = { version: 1, assignments: {}, defaults: {}, futureField: { nested: true } };
  config.privacy = { maskEmails: false, futureField: 1 };
  writeFileSync(getConfigPath(), JSON.stringify(config));
  expect((await put({ tierModelEdits: { opus: "a/new" } })).status).toBe(200);
  const saved = onDisk() as Record<string, any>;
  expect(saved.claudeCode).toMatchObject({ tierModels: { opus: "a/new" }, desktopProfile: { futureField: { nested: true } } });
  expect(saved.privacy).toEqual(config.privacy);
  // The saved tier is the state a refused request goes back to.
  writeFileSync(getConfigPath(), JSON.stringify({ ...saved, openaiProviderTierVersion: 3 }));
  expect((await put({ tierModelEdits: { opus: "a/refused" } })).status).toBe(409);
  expect(await served()).toEqual({ opus: "a/new" });
});

test("what a later build changes in the file while the server runs survives a Claude settings save", async () => {
  start({ opus: "a/old", mythos: "a/v1" });
  const edit = (change: (claudeCode: Record<string, any>) => void) => {
    const config = onDisk() as Record<string, any>;
    change(config.claudeCode);
    writeFileSync(getConfigPath(), JSON.stringify(config));
  };
  edit(block => { block.tierModels = { opus: "a/old", mythos: "a/v2", epic: "a/added" }; block.futureField = { nested: 1 }; });
  expect((await put({ autoContext: false })).status).toBe(200);
  expect(onDisk().claudeCode).toMatchObject({ autoContext: false, tierModels: { opus: "a/old", mythos: "a/v2", epic: "a/added" }, futureField: { nested: 1 } });
  edit(block => { block.tierModels.saga = "a/added"; block.futureField = { nested: 2 }; });
  expect((await put({ tierModels: { haiku: "a/new" } })).status).toBe(200);
  expect(onDisk().claudeCode).toMatchObject({ futureField: { nested: 2 } });
  expect(onDisk().claudeCode?.tierModels).toEqual({ haiku: "a/new", mythos: "a/v2", epic: "a/added", saga: "a/added" });
  // One the later build removed stays removed, and an explicit reset clears them all.
  edit(block => { delete block.tierModels.saga; delete block.futureField; });
  expect((await put({ autoContext: true })).status).toBe(200);
  expect(onDisk().claudeCode).not.toHaveProperty("futureField");
  expect(onDisk().claudeCode?.tierModels).toEqual({ haiku: "a/new", mythos: "a/v2", epic: "a/added" });
  edit(block => { block.tierModels.saga = "a/added"; });
  expect((await put({ tierModels: null })).status).toBe(200);
  expect(onDisk().claudeCode).not.toHaveProperty("tierModels");
});

test("clearing the last known tier keeps a later build's tier that is only on disk", async () => {
  start({ opus: "a/old" });
  editDisk({ opus: "a/old", mythos: "a/later" });
  expect((await put({ tierModels: { opus: "", sonnet: "", haiku: "", fable: "" } })).status).toBe(200);
  expect(onDisk().claudeCode?.tierModels).toEqual({ mythos: "a/later" });
  expect(await served()).toEqual({ mythos: "a/later" });
});

test.each([[{}], [{ autoContext: false }]])("tierModels: null clears tiers the server never held, with %o", async extra => {
  start();
  editDisk({ opus: "a/x", mythos: "a/later" });
  expect((await put({ tierModels: null, ...extra })).status).toBe(200);
  expect(onDisk().claudeCode).not.toHaveProperty("tierModels");
  expect(await served()).toEqual({});
});

test("a tier edit drops a known tier that is not a string on disk", async () => {
  start({ opus: "a/old" });
  editDisk({ opus: 42 as unknown as string, mythos: "a/later" });
  expect((await put({ tierModelEdits: { sonnet: "a/s" } })).status).toBe(200);
  expect(onDisk().claudeCode?.tierModels).toEqual({ sonnet: "a/s", mythos: "a/later" });
  expect(await served()).toEqual({ sonnet: "a/s", mythos: "a/later" });
});

test("later fields do not return after the whole block was removed from the file", async () => {
  start({ opus: "a/old", mythos: "a/later" });
  const config = onDisk() as Record<string, unknown>;
  delete config.claudeCode;
  writeFileSync(getConfigPath(), JSON.stringify(config));
  expect((await put({ autoContext: false })).status).toBe(200);
  expect(onDisk().claudeCode).toMatchObject({ autoContext: false, tierModels: { opus: "a/old" } });
  expect(onDisk().claudeCode?.tierModels).not.toHaveProperty("mythos");
});
