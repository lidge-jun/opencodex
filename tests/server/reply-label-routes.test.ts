import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../../src/config";
import { armClaudeCodeBaseline, saveConfigPreservingClaudeCode } from "../../src/config/live-reconcile";
import { handleManagementAPI } from "../../src/server/management-api";
import type { OcxConfig } from "../../src/types";
import { ManagementRequest } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const previousHome = process.env.OPENCODEX_HOME;
let home: string;
let live: OcxConfig;
const url = new URL("http://localhost:10100/api/combo-reply-labels");
const file = () => join(home, "config.json");

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-reply-labels-"));
  process.env.OPENCODEX_HOME = home;
  saveConfig({ port: 10100, hostname: "127.0.0.1", defaultProvider: "mock", providers: {
    mock: { adapter: "openai-chat", baseUrl: "https://example.invalid/v1", models: ["m"] },
  } } as OcxConfig);
  live = loadConfig();
});
afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

async function call(body?: unknown, principal: "gui-session" | "admin-token" = "gui-session", remembered = false) {
  const req = new ManagementRequest(url, {
    method: body === undefined ? "GET" : "PUT",
    headers: { Origin: url.origin, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return (await handleManagementAPI(req, url, live, {}, principal, undefined, {
    trustedLoopback: true, ...(remembered ? { guiSessionIssuance: "remembered-admin" } : {}),
  }))!;
}
const enable = { enabled: true, expectedEnabled: false, locale: "zh" };

test("only a dashboard session can opt in, locale selections alone never enable labels", async () => {
  const before = readFileSync(file());
  expect((await call(enable, "admin-token")).status).toBe(403);
  expect((await call(enable, "gui-session", true)).status).toBe(403);
  const initial = await call();
  expect(initial.headers.get("cache-control")).toBe("no-store");
  expect(await initial.json()).toEqual({ enabled: false, locale: null });
  expect(await (await call({ locale: "en" })).json()).toEqual({ enabled: false, locale: null });
  for (const bad of [null, {}, { locale: "toString" }, { locale: "zh-CN" }, { locale: "pt-BR" },
    { enabled: true, locale: "en" }, { ...enable, expectedEnabled: true }, { ...enable, template: "free text" }]) {
    expect((await call(bad)).status).toBe(400);
  }
  expect(readFileSync(file())).toEqual(before);
  expect(live.routedReplyLabels).toBeUndefined();
});

test("localized preference survives reload, preserves other changes and rejects a stale toggle", async () => {
  const before = loadConfig();
  before.comboSuggestionExcludedProviders = ["other"];
  saveConfig(before);
  expect(await (await call(enable)).json()).toEqual({ enabled: true, locale: "zh" });
  expect((await call(enable)).status).toBe(409);
  for (const locale of ["zh-TW", "pt", "ja", "en"]) {
    expect(await (await call({ locale })).json()).toEqual({ enabled: true, locale });
    expect(live.routedReplyLabels).toEqual({ enabled: true, locale });
    expect(loadConfig().routedReplyLabels).toEqual(live.routedReplyLabels);
  }
  expect(loadConfig().comboSuggestionExcludedProviders).toEqual(["other"]);
  expect((await call({ ...enable, enabled: false, expectedEnabled: true })).status).toBe(200);
  expect(await (await call({ locale: "fr" })).json()).toEqual({ enabled: false, locale: "zh" });
  expect(loadConfig().routedReplyLabels?.enabled).toBe(false);
  writeFileSync(file(), "{");
  expect((await call(enable)).status).toBe(409);
  expect(readFileSync(file(), "utf8")).toBe("{");
  expect(live.routedReplyLabels?.enabled).toBe(false);
});


test("published label preferences become live even if bookkeeping fails", async () => {
  const registries = await import("../../src/config/derived-registries");
  const fail = spyOn(registries, "refreshConfigDerivedRegistries").mockImplementation(() => {
    throw new Error("synthetic bookkeeping failure");
  });
  try {
    await call(enable).catch(() => undefined);
  } finally {
    fail.mockRestore();
  }
  expect(loadConfig().routedReplyLabels).toEqual({ enabled: true, locale: "zh" });
  expect(await (await call()).json()).toEqual({ enabled: true, locale: "zh" });
});

test("a saved preference is not replayed over a newer disk opt-out by an unrelated save", async () => {
  armClaudeCodeBaseline(live);
  expect((await call(enable)).status).toBe(200);
  const disk = JSON.parse(readFileSync(file(), "utf8"));
  disk.routedReplyLabels = { enabled: false, locale: "zh" };
  writeFileSync(file(), JSON.stringify(disk));
  live.comboSuggestionExcludedProviders = ["other"];
  saveConfigPreservingClaudeCode(live);
  const saved = loadConfig();
  expect(saved.comboSuggestionExcludedProviders).toEqual(["other"]);
  expect(saved.routedReplyLabels).toEqual({ enabled: false, locale: "zh" });
});
