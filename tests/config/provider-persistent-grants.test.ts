import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPersistentChatRequest } from "../../src/adapters/openai-chat/persistent";
import { adjustCatalogForCodex } from "../../src/client/catalog-adjustment";
import { handleConfigCommand } from "../../src/cli/config-command";
import { buildCatalogEntries, mergeCatalogEntriesForSync } from "../../src/codex/catalog/build-entries";
import { upstreamNativeEntry } from "../../src/codex/catalog/metadata";
import { readCodexCatalogPath } from "../../src/codex/catalog/parsing";
import { entryReasoningEfforts } from "../../src/codex/catalog/persistent-reasoning";
import { gatherRoutedModelsForCatalogGather } from "../../src/codex/catalog/routed-gather";
import { effectiveSubagentRoster } from "../../src/codex/catalog/subagent-roster";
import {
  armClaudeCodeBaseline, getConfigPath, loadConfig, readConfigDiagnostics, reconcileLiveConfigFromDisk,
  saveConfig, saveConfigPreservingClaudeCode, validateConfigCandidate,
} from "../../src/config";
import { persistentWire, providerPersistentEfforts, resolveProviderPersistent } from "../../src/config/provider-persistent";
import { OAUTH_PROVIDERS, upsertOAuthProvider } from "../../src/oauth";
import { keyLoginRowForCommit } from "../../src/oauth/login-cli";
import { addProviderApiKey } from "../../src/providers/api-keys";
import * as outbound from "../../src/lib/provider-outbound";
import { providerConfigSeed } from "../../src/providers/derive";
import { getProviderRegistryEntry } from "../../src/providers/registry";
import { startServer } from "../../src/server";
import { refreshOffers } from "../../src/server/catalog-download";
import { parseProviderEditorConfigDTO, providerEditorConfigDTO, safeConfigDTO } from "../../src/server/auth-cors";
import { applyProviderPatchFields } from "../../src/server/management/provider-patch-fields";
import { carryProviderCompatFields, sampleProviderOverwrite } from "../../src/server/management/provider-overwrite-carry";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import type { ProviderPersistentConfig } from "../../src/types/provider";
import { catalogConvergenceFactory } from "../helpers/catalog-convergence";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { remoteConfig } from "../helpers/management-auth-fixture";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const name = "lab";
const opus = "claude-opus-5-6";
const worker = "vendor/worker";
const selector = name + "/" + opus;
const messages = "https://messages.example.test";
const chat = "https://chat.example.test/v1";
const secret = "tenant-not-for-diagnostics";

type Target = ProviderPersistentConfig["target"];
const grant = (target: Target, extra: Partial<ProviderPersistentConfig> = {}) => ({ effort: "medium" as const, ...extra, target });
const claude: OcxProviderConfig = {
  adapter: "anthropic", authMode: "key", apiKey: "fixture-key", baseUrl: messages, liveModels: false, models: [opus, "claude-sonnet-5-6"],
  modelPersistent: { [opus]: grant({ baseUrl: messages, auth: "x-api-key" }) },
};
const other: OcxProviderConfig = {
  adapter: "openai-chat", authMode: "key", apiKey: "fixture-key", baseUrl: chat, liveModels: false, models: [worker, "plain"],
  modelReasoningEfforts: { [worker]: ["low", "medium", "high"] },
  modelPersistent: { [worker]: grant({ adapter: "openai-chat", baseUrl: chat, auth: "bearer" }) },
};
const configured = (row: OcxProviderConfig = claude, extra: Partial<OcxConfig> = {}): OcxConfig =>
  ({ port: 10100, defaultProvider: name, providers: { [name]: structuredClone(row) }, ...extra });
const native = () => structuredClone(upstreamNativeEntry("gpt-6.3-astra")!);

async function catalog(config: OcxConfig) {
  const rows = await gatherRoutedModelsForCatalogGather(config, { authStoreBuffer: null }, { skipCodexRuntimeProbe: true });
  return buildCatalogEntries(native(), [], rows);
}
type Rows = Awaited<ReturnType<typeof catalog>>;
const offered = (rows: Rows) => rows.filter(row => String(row.slug).startsWith(name + "/") && entryReasoningEfforts(row).includes("persistent"));

let codex: IsolatedCodexHome;
let dir: string;
const environment = { ...process.env };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ocx-grants-"));
  process.env.OPENCODEX_HOME = dir;
  codex = installIsolatedCodexHome("ocx-grants-codex-");
});
afterEach(() => {
  codex.restore();
  for (const key of ["OPENCODEX_HOME", "OPENCODEX_API_AUTH_TOKEN", "OPENCODEX_ADMIN_AUTH_TOKEN"]) {
    if (environment[key] === undefined) delete process.env[key];
    else process.env[key] = environment[key];
  }
  removeTreeWithRetry(dir);
});

test("only a granted model is offered Persistent, on the protocol that routing selects, and losing the grant withdraws it", async () => {
  for (const [provider, model] of [[claude, opus], [other, worker]] as const) {
    const ordinary = await catalog(configured({ ...provider, modelPersistent: undefined }));
    expect(offered(ordinary)).toEqual([]);
    const rows = await catalog(configured(provider));
    expect(offered(rows), model).toHaveLength(1);
    const [row] = offered(rows);
    const before = ordinary.find(entry => entry.slug === row!.slug)!;
    expect(entryReasoningEfforts(row)).toEqual([...entryReasoningEfforts(before), "persistent"]);
    expect(row!.default_reasoning_level).toBe(before.default_reasoning_level);
    expect(row!.description).toContain("OpenCodex Persistent (medium effort)");
    expect(row!.model_messages).toMatchObject({ persistent_turn_budget: { budget_seconds: 86_400 } });
    expect(resolveProviderPersistent(provider, model)?.effort).toBe("medium");
    for (const fresh of [[], ordinary]) {
      const merged = mergeCatalogEntriesForSync(structuredClone(rows), structuredClone(fresh), new Map(), [], false);
      expect(offered(merged)).toEqual([]);
      expect(JSON.stringify(merged)).not.toContain("OpenCodex Persistent");
      expect(merged.find(entry => entry.slug === native().slug)?.model_messages).toEqual(native().model_messages);
    }
  }
  for (const [id, model] of [["deepseek", "deepseek-flash"], ["openai-apikey", "gpt-5.5"]] as const) {
    const preset = { ...providerConfigSeed(getProviderRegistryEntry(id)!), apiKey: "fixture-key", liveModels: false, models: [model] };
    const effort = providerPersistentEfforts(preset, model, id).at(-1)!;
    const target = { adapter: persistentWire(preset, model, id), baseUrl: preset.baseUrl, auth: "bearer" } as Target;
    const rows = await catalog({ port: 10100, defaultProvider: id, providers: { [id]: { ...preset, modelPersistent: { [model]: { effort, target } } } } });
    const row = rows.find(entry => entry.slug === id + "/" + model)!;
    expect(entryReasoningEfforts(row), id).toContain("persistent");
    const roster = effectiveSubagentRoster([id + "/" + model], "v1", [row]);
    expect(roster.advertised.map(entry => entry.efforts), id).toEqual([entryReasoningEfforts(row).filter(level => level !== "persistent")]);
  }
});

test("a setting that would change the granted effort, model or tools withdraws the offer", async () => {
  const conflicts: Array<[Partial<OcxProviderConfig>, Partial<OcxConfig>?]> = [
    [{}, { effortCap: "low" }], [{}, { modelPinnedEfforts: { [selector]: "high" } }],
    [{ disabled: true }], [{ perMessageEffort: true }], [{ selectedModels: ["claude-sonnet-5-6"] }], [{ embeddingModels: [opus] }],
    [{ noReasoningModels: [opus] }], [{ omitReasoningEffortWithToolsModels: [opus] }], [{ modelAdapters: { [opus]: "openai-chat" } }],
    [{ modelReasoningEfforts: { [opus]: ["low", "max"] } }], [{ modelReasoningEffortMap: { [opus]: { medium: "max" } } }],
    [{ modelPinnedReasoningEfforts: { [opus]: "high" } }], [{ modelCapabilities: { [opus]: { toolCalling: false } } }],
    [{ minMaxOutputTokens: 8193 }], [{ authMode: "forward" }],
    [{ apiKeyPool: [{ id: "a", key: "fixture-key" }, { id: "b", key: "fixture-b" }], requestPacing: { enabled: true, keySelection: "round-robin" } }],
  ];
  for (const [row, extra] of conflicts) {
    expect(offered(await catalog(configured({ ...claude, ...row }, extra))), JSON.stringify([row, extra])).toEqual([]);
  }
  expect(offered(await catalog(configured({ ...other, modelAdapters: { [worker]: "openai-responses" } })))).toEqual([]);
  const numeric = { ...other, thinkingBudgetModels: [worker],
    modelPersistent: { [worker]: grant({ adapter: "openai-chat", baseUrl: chat, auth: "bearer" }, { effort: "low" }) } };
  const expected = { modelId: worker, effort: "low", maxOutputTokens: 10_000, reviewTokens: 1024 };
  const request = { model: worker, stream: true, max_tokens: 10_000, thinking_budget: 2000, messages: [{ role: "user", content: "hi" }] };
  expect(offered(await catalog(configured(numeric, { effortCap: "low" })))).toHaveLength(1);
  expect(checkPersistentChatRequest(request, expected, numeric)).toBeUndefined();
  expect(checkPersistentChatRequest({ ...request, thinking_budget: 5000 }, expected, numeric)).toBeDefined();
  for (const low of ["future", "high"]) {
    const mapped = { ...numeric, modelReasoningEffortMap: { [worker]: { low } } };
    expect(providerPersistentEfforts(mapped, worker)).toEqual(["medium", "high"]);
    expect(offered(await catalog(configured(mapped, { effortCap: "low" })))).toEqual([]);
    expect(checkPersistentChatRequest(request, expected, mapped)).toBeDefined();
  }
  for (const effortCap of ["medium", "max"] as const) expect(offered(await catalog(configured(claude, { effortCap })))).toHaveLength(1);
  const preset = { ...providerConfigSeed(getProviderRegistryEntry("openai-apikey")!), apiKey: "fixture-key", liveModels: false, models: ["gpt-6-sol"],
    modelPersistent: { "gpt-6-sol": grant({ adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", auth: "bearer" }, { effort: "high" }) } };
  // Live discovery lists no model here, so the bundled metadata adds the row.
  const url = "https://opencode.ai/zen/go/v1";
  const discovery = spyOn(outbound, "providerOutboundGet").mockImplementation(async () => Response.json({ object: "list", data: [] }));
  const added = { ...providerConfigSeed(getProviderRegistryEntry("opencode-go")!), apiKey: "fixture-key", liveModels: true,
    modelPersistent: { "glm-5.2": grant({ adapter: "openai-chat", baseUrl: url, auth: "bearer" }) } };
  for (const [extra, count] of [[{}, 1], [{ effortCap: "low" }, 0], [{ modelPinnedEfforts: { "opencode-go/glm-5.2": "high" } }, 0]] as Array<[Partial<OcxConfig>, number]>) {
    const rows = await catalog({ port: 10100, defaultProvider: "opencode-go", providers: { "opencode-go": added }, ...extra });
    expect(rows.filter(row => entryReasoningEfforts(row).includes("persistent")), JSON.stringify(extra)).toHaveLength(count);
  }
  expect(discovery.mock.calls.length).toBeGreaterThan(0);
  discovery.mockRestore();
  for (const [extra, count] of [[{}, 1], [{ effortCap: "low" }, 0], [{ modelPinnedEfforts: { "openai-apikey/gpt-6-sol": "medium" } }, 0]] as Array<[Partial<OcxConfig>, number]>) {
    const rows = await catalog({ port: 10100, defaultProvider: "openai-apikey", providers: { "openai-apikey": preset }, ...extra });
    expect(rows.filter(row => entryReasoningEfforts(row).includes("persistent")), JSON.stringify(extra)).toHaveLength(count);
  }
});

test("a Codex without a verified turn budget keeps native Persistent and loses ours", async () => {
  const [row] = offered(await catalog(configured()));
  const levels = new Set([...entryReasoningEfforts(native()), ...entryReasoningEfforts(row)]);
  const body = JSON.stringify({ models: [native(), row] });
  for (const version of [null, "0.176.9"]) {
    const [kept, stripped] = JSON.parse(adjustCatalogForCodex(body, levels, version)!.body).models;
    expect(kept).toEqual(native());
    expect(entryReasoningEfforts(stripped)).toEqual(entryReasoningEfforts(row).filter(level => level !== "persistent"));
    expect(JSON.stringify(stripped)).not.toContain("OpenCodex Persistent");
  }
  expect(JSON.parse(adjustCatalogForCodex(body, levels, "0.180.0")!.body).models).toEqual([native(), row]);
});

test("a malformed or outdated hand edit never grants, and reading it changes neither the provider nor the file", () => {
  const valid = grant({ baseUrl: messages, auth: "x-api-key" });
  const edits: unknown[] = [
    null, [], "medium", {}, { ...valid, typo: true }, { ...valid, effort: "Medium" }, { ...valid, effort: "persistent" }, { effort: "medium" },
    { ...valid, maxRequests: 0 }, { ...valid, maxRequests: 2001 }, { ...valid, budgetSeconds: 86401 }, { ...valid, maxInputBytes: 4294967297 }, { ...valid, maxContinuations: 101 },
    { ...valid, target: { ...valid.target, baseUrl: "https://moved.example.test" } }, { ...valid, target: { ...valid.target, auth: "bearer" } },
    { ...valid, target: { ...valid.target, headers: { "x-tenant": secret } } },
  ];
  const warnings: string[] = [];
  const warn = spyOn(console, "warn").mockImplementation((...args) => { warnings.push(args.join(" ")); });
  try {
    for (const edit of edits) {
      const config = configured({ ...claude, modelPersistent: { [opus]: edit } as OcxProviderConfig["modelPersistent"] });
      expect(resolveProviderPersistent(config.providers[name]!, opus), JSON.stringify(edit)).toBeUndefined();
      const raw = JSON.stringify(config);
      writeFileSync(getConfigPath(), raw, { mode: 0o600 });
      for (const loaded of [loadConfig(), readConfigDiagnostics().config]) {
        expect(loaded.providers[name]!.models).toEqual(claude.models!);
        expect(loaded.providers[name]!.modelPersistent).toBeUndefined();
      }
      expect(readFileSync(getConfigPath(), "utf8")).toBe(raw);
    }
  } finally { warn.mockRestore(); }
  for (const [broken, kept] of [[{ ...valid, maxRequests: 0 }, true], [null, true], [{ ...valid, target: null }, true], [{ ...valid, typo: 1 }, false]] as const) {
    const sibling = { [opus]: valid, "claude-sonnet-5-6": broken } as unknown as OcxProviderConfig["modelPersistent"];
    writeFileSync(getConfigPath(), JSON.stringify(configured({ ...claude, modelPersistent: sibling })), { mode: 0o600 });
    expect(loadConfig().providers[name]!.modelPersistent, JSON.stringify(broken)).toEqual(kept ? { [opus]: valid } : undefined);
  }
  expect(warnings.join("\n")).toContain("modelPersistent");
  expect(warnings.join("\n")).not.toContain(secret);
  expect(validateConfigCandidate(configured()).ok).toBe(true);
});

test("a provider editor can neither read nor create a grant", () => {
  const config = configured();
  const view = providerEditorConfigDTO(config);
  expect(JSON.stringify([view, safeConfigDTO(config)])).not.toContain("modelPersistent");
  Object.assign(view.providers[name]!, { modelPersistent: claude.modelPersistent });
  expect(parseProviderEditorConfigDTO(view).ok).toBe(false);
});

test("a login, an overwrite, a patch or a command line edit keeps the grant only for the same destination", async () => {
  const { modelPersistent, ...fresh } = claude;
  const command = async (path: string, value?: unknown, row = claude) => {
    saveConfig(configured(row));
    const log = spyOn(console, "log").mockImplementation(() => undefined);
    try { expect(await handleConfigCommand([...(value === undefined ? ["unset", "providers." + name + "." + path] : ["set", "providers." + name + "." + path, JSON.stringify(value)]), "--json"])).toBe(0); }
    finally { log.mockRestore(); }
    return loadConfig().providers[name]!.modelPersistent;
  };
  const overwrite = (row: OcxProviderConfig) => {
    carryProviderCompatFields(row, claude, sampleProviderOverwrite(row));
    return row.modelPersistent;
  };
  const patch = (fields: Partial<OcxProviderConfig>) => {
    const result = applyProviderPatchFields(name, claude, fields, Object.keys(fields), configured());
    if (!("next" in result)) throw new Error("Expected an accepted patch");
    return result.next.modelPersistent;
  };
  const firstKey = () => {
    const keyless = configured({ ...other, apiKey: undefined, modelPersistent: { [worker]: grant({ adapter: "openai-chat", baseUrl: chat, auth: "none" }) } });
    saveConfig(keyless);
    expect(resolveProviderPersistent(keyless.providers[name]!, worker)?.effort).toBe("medium");
    addProviderApiKey(keyless, name, "fixture-first-key");
    return keyless.providers[name]!.modelPersistent;
  };
  const login = (row: OcxProviderConfig) => keyLoginRowForCommit(name, row, claude).modelPersistent;
  const moved = { baseUrl: "https://moved.example.test" };
  for (const kept of [await command("liveModels", true), await command("baseUrl", "https://MESSAGES.example.test/"),
    overwrite({ ...fresh }), patch({ note: "same place" }), login({ ...fresh, baseUrl: messages + "/" })]) expect(kept).toEqual(modelPersistent!);
  for (const lost of [await command("baseUrl", moved.baseUrl), await command("apiKeyTransport", "bearer"), await command("headers", { "x-tenant": "b" }),
    await command("responsesPath", "/other"), firstKey(),
    overwrite({ ...fresh, ...moved }), overwrite({ ...fresh, authMode: "oauth" }), patch(moved), login({ ...fresh, ...moved })]) expect(lost).toBeUndefined();

  const zai = "https://api.z.ai", filled = "/api/v1/responses";
  const paths: Array<[string, "openai-chat" | "openai-responses", string, string | undefined, string | undefined, string | undefined, boolean]> = [
    [name, "openai-chat", chat, "/custom", "/custom", "/custom", true], [name, "openai-chat", chat, "/custom", "/custom", "/moved", false], [name, "openai-chat", chat, "/custom", "/custom", undefined, false], [name, "openai-chat", chat, undefined, undefined, "/moved", false],
    [name, "openai-responses", chat, "/custom", "/custom", "/custom", true], [name, "openai-responses", chat, "/custom", "/custom", "/moved", false], [name, "openai-responses", chat, "/custom", "/custom", undefined, false],
    // Routing fills the preset's path on the preset's own row only.
    [name, "openai-responses", zai, filled, filled, undefined, false], [name, "openai-responses", zai, undefined, undefined, filled, false], ["zai", "openai-responses", zai, undefined, undefined, filled, true],
  ];
  for (const [provider, adapter, baseUrl, before, path, after, keep] of paths) {
    const field = adapter === "openai-chat" ? "chatCompletionsPath" : "responsesPath";
    const row = { ...other, adapter, baseUrl, [field]: before, modelPersistent: { [worker]: grant({ adapter, baseUrl, auth: "bearer", ...(path && { path }) }) } };
    expect(resolveProviderPersistent(row, worker, provider)?.effort).toBe("medium");
    writeFileSync(getConfigPath(), JSON.stringify({ port: 10100, defaultProvider: provider, providers: { [provider]: { ...row, [field]: after } } }), { mode: 0o600 });
    expect(loadConfig().providers[provider]!.modelPersistent, [provider, field, before, after].join()).toEqual(keep ? row.modelPersistent : undefined);
    if (before && keep) for (const [end, same] of [["/", true], ["//", false]] as const) expect(await command("baseUrl", baseUrl + end, row), field + end).toEqual(same ? row.modelPersistent : undefined);
    if (provider === name) expect(await command(field, after, row), field).toEqual(keep ? row.modelPersistent : undefined);
  }

  const preset = OAUTH_PROVIDERS.anthropic!.providerConfig.baseUrl;
  for (const [baseUrl, authMode, keep] of [[preset, "oauth", true], [preset, "key", false], [messages, "oauth", false]] as const) {
    const existing = { ...claude, baseUrl, authMode, modelPersistent: { [opus]: grant({ baseUrl, auth: authMode === "oauth" ? "oauth" : "x-api-key" }) } };
    const config: OcxConfig = { ...configured(), defaultProvider: "anthropic", providers: { anthropic: existing } };
    upsertOAuthProvider(config, "anthropic");
    expect(config.providers.anthropic!.modelPersistent).toEqual(keep ? existing.modelPersistent : undefined);
  }
});

test("a revocation or a move beats a grant from a concurrent writer, on a save and on an OAuth reconciliation", () => {
  for (const path of ["save", "reconciliation"]) {
    const race = (initial: OcxProviderConfig, edit: (live: OcxProviderConfig, disk: OcxProviderConfig) => void) => {
      saveConfig(configured(initial));
      const [live, disk, baseline] = [loadConfig(), loadConfig(), loadConfig()];
      armClaudeCodeBaseline(live);
      edit(live.providers[name]!, disk.providers[name]!);
      saveConfig(disk);
      if (path === "save") {
        saveConfigPreservingClaudeCode(live);
        // Loading would normalize the file and could hide a stale grant.
        const stored = (JSON.parse(readFileSync(getConfigPath(), "utf8")) as OcxConfig).providers[name]!;
        for (const key of ["adapter", "baseUrl", "authMode", "apiKeyTransport", "headers", "modelPersistent"] as const) {
          expect(stored[key], key).toEqual(live.providers[name]![key]);
        }
      } else reconcileLiveConfigFromDisk(live, baseline);
      return live.providers[name]!;
    };
    const ungranted = { ...claude, modelPersistent: undefined };
    for (const move of [{ baseUrl: "https://moved.example.test" }, { authMode: "oauth" }, { headers: { "x-tenant": "b" } }, { apiKeyTransport: "bearer" }] as const) {
      const merged = race(ungranted, (live, disk) => { live.modelPersistent = structuredClone(claude.modelPersistent); Object.assign(disk, move); });
      expect(merged, path).toMatchObject(move);
      expect(merged.modelPersistent, path).toBeUndefined();
    }
    const revoked = race(claude, (live, disk) => { live.modelPersistent![opus]!.effort = "max"; delete disk.modelPersistent; });
    expect(revoked.modelPersistent, path).toBeUndefined();
    const raised = race(claude, (live, disk) => { live.modelPersistent![opus]!.effort = "max"; disk.modelPersistent![opus]!.maxRequests = 1; });
    expect(raised.modelPersistent?.[opus], path).toBeUndefined();
    const sonnet = grant({ baseUrl: messages, auth: "x-api-key" }, { maxRequests: 9 });
    const switchedOff = race(claude, (live, disk) => { delete live.modelPersistent; disk.modelPersistent!["claude-sonnet-5-6"] = sonnet; });
    expect(switchedOff.modelPersistent, path).toEqual({ "claude-sonnet-5-6": sonnet });
    expect(race(claude, (_live, disk) => { disk.liveModels = true; }).modelPersistent).toEqual(claude.modelPersistent);
  }
});

test("the dashboard switch needs an administrator, the destination it showed and an effort within the cap", async () => {
  process.env.OPENCODEX_API_AUTH_TOKEN = "grants-data-fixture";
  process.env.OPENCODEX_ADMIN_AUTH_TOKEN = "grants-admin-fixture";
  let refreshes = 0;
  const row = { ...claude, modelPersistent: undefined, headers: { "x-tenant": secret } };
  saveConfig({ ...remoteConfig(), effortCap: "high", providers: { ...remoteConfig().providers, [name]: row } });
  const works = catalogConvergenceFactory(() => { refreshes++; });
  const fails = catalogConvergenceFactory(() => { refreshes++; }, { status: "failed", reason: "disk", phase: "commit", retryable: true, partialWrite: false });
  const degraded = catalogConvergenceFactory(() => { refreshes++; }, { status: "committed", changed: true, degraded: true, notices: ["provider-network"] });
  let gather = works;
  const server = startServer(0, { managementApi: { createManagementConvergeCodex: config => input => gather(config)(input) } });
  try {
    const url = new URL("/api/provider-persistent", server.url);
    const call = async (body?: object, token?: string, origin = url.origin) => {
      const response = await fetch(body ? url : url.href + "?" + new URLSearchParams({ provider: name, model: opus }), {
        method: body ? "PUT" : "GET", headers: { origin, "content-type": "application/json", ...(token && { "x-opencodex-api-key": token }) },
        ...(body && { body: JSON.stringify(body) }),
      });
      return { status: response.status, text: await response.text() };
    };
    const admin = (body?: object, origin?: string) => call(body, "grants-admin-fixture", origin);
    const view = await admin();
    expect(view.text).not.toContain(secret);
    const { revision, enabled } = JSON.parse(view.text) as { revision: string; enabled: boolean };
    expect(enabled).toBe(false);
    const on = { provider: name, model: opus, enabled: true, effort: "medium", revision };
    const off = (shown: string) => admin({ provider: name, model: opus, enabled: false, revision: shown });
    for (const token of [undefined, "wrong-fixture", "grants-data-fixture"]) {
      expect([(await call(undefined, token)).status, (await call(on, token)).status]).toEqual([401, 401]);
    }
    expect((await admin(on, "https://foreign.example")).status).toBe(403);
    expect((await admin({ ...on, revision: "0".repeat(revision.length) })).status).toBe(409);
    expect((await admin({ ...on, effort: "xhigh" })).status).toBe(400);
    for (const limits of [null, [], { maxOutputTokens: 512 }, { maxContinuations: 0 }, { maxContinuations: 101 }, { budgetSeconds: 59 }, { maxRequests: 2 }, { maxRequests: "9" }]) {
      expect((await admin({ ...on, limits })).status, JSON.stringify(limits)).toBe(400);
    }
    expect(loadConfig().providers[name]!.modelPersistent).toBeUndefined();
    expect(refreshes).toBe(0);
    expect((await admin(on)).status).toBe(200);
    expect(loadConfig().providers[name]!.modelPersistent?.[opus]).toMatchObject({ effort: "medium", completionReview: "independent", target: { baseUrl: messages } });
    expect((await off(revision)).status).toBe(409);
    for (const [limits, saved] of [[{ maxContinuations: 40, maxRequests: 900 }, { maxContinuations: 40, maxRequests: 900 }], [{ maxContinuations: null, budgetSeconds: 7200 }, { maxRequests: 900, budgetSeconds: 7200 }],
      [{ maxRequests: null, budgetSeconds: null }, {}]] as const) {
      const answer = JSON.parse((await admin({ ...on, limits, revision: JSON.parse((await admin()).text).revision })).text) as { limits: Record<string, { value: number; default: number }>; custom?: true };
      const stored = loadConfig().providers[name]!.modelPersistent![opus]!;
      expect(stored).toEqual({ effort: "medium", completionReview: "independent", target: stored.target, ...saved });
      expect(Object.values(answer.limits).map(limit => limit.value)).toEqual([stored.maxContinuations ?? 10, stored.budgetSeconds ?? 86_400, stored.maxRequests ?? 300]);
      expect(answer.custom).toBeUndefined();
    }
    refreshes = 1;
    const headers = { origin: url.origin, "content-type": "application/json", "x-opencodex-api-key": "grants-admin-fixture" };
    const cap = async (effortCap: string) => {
      const saved = await (await fetch(new URL("/api/effort-caps", server.url), { method: "PUT", body: JSON.stringify({ effortCap }), headers }))
        .json() as { catalogRefresh?: { status: string }; catalogRefreshPending?: boolean };
      return [saved.catalogRefresh?.status, saved.catalogRefreshPending];
    };
    // A failed gather, or a degraded one that left the offer out, is owed. The next save runs it, although it changes nothing.
    for (const [effortCap, outcome, status] of [["low", fails, "failed"], ["high", degraded, "committed"]] as const) {
      gather = outcome;
      expect(await cap(effortCap), effortCap).toEqual([status, true]);
      gather = works;
      expect([await cap(effortCap), await cap(effortCap)], effortCap).toEqual([["committed", undefined], [undefined, undefined]]);
    }
    expect(refreshes).toBe(5);
    gather = degraded;
    expect((await cap("low"))[0]).toBe("committed");
    expect(await cap("high")).toEqual(["committed", true]);
    const sync = spyOn(await import("../../src/codex/sync"), "syncModelsToCodex").mockResolvedValue({
      ok: true, status: "applied", refreshOutcome: "committed", catalogPath: readCodexCatalogPath(),
      catalogExists: true, catalogWritten: true, added: 1, cacheSynced: true, message: "fixture",
    });
    try {
      const restored = offered(await catalog(loadConfig()));
      const stale = restored.map(row => ({ ...row, supported_reasoning_levels: [] }));
      for (const [models, pending] of [[[{ slug: selector }], true], [stale, true], [restored, false]] as const) {
        writeFileSync(readCodexCatalogPath(), JSON.stringify({ models }));
        const response = await fetch(new URL("/api/sync", server.url), { method: "POST", headers });
        expect(await response.json()).toMatchObject({ catalogRefreshPending: pending });
      }
    } finally { sync.mockRestore(); gather = works; }
    // Another grant that the catalog leaves out does not keep this save owed.
    const sonnet = "claude-sonnet-5-6";
    const two = configured({ ...claude, modelPersistent: { ...claude.modelPersistent, [sonnet]: grant({ baseUrl: messages, auth: "x-api-key" }) } });
    writeFileSync(readCodexCatalogPath(), JSON.stringify({ models: offered(await catalog(two)).filter(row => row.slug === selector) }));
    for (const [model, pending] of [[opus, undefined], [sonnet, true]] as const) {
      expect((await refreshOffers(two, [name + "/" + model], async () => ({ status: "committed", changed: true, degraded: true, notices: ["provider-network"] }))).catalogRefreshPending, model).toBe(pending);
    }
    // A save that ends while another one runs keeps its own debt.
    const [first, second] = [name + "/" + opus, name + "/" + sonnet];
    await refreshOffers(two, [first], async () => {
      await refreshOffers(two, [second], async () => ({ status: "failed", reason: "disk", phase: "commit", retryable: true, partialWrite: false }));
      return { status: "committed", changed: true, degraded: false, notices: [] };
    });
    const retried = async () => ({ status: "committed", changed: false, degraded: false, notices: [] }) as const;
    expect([await refreshOffers(two, [], retried), await refreshOffers(two, [], retried)].map(result => result.catalogRefresh?.status)).toEqual(["committed", undefined]);
    refreshes = 1;
    expect((await off(JSON.parse((await admin()).text).revision)).status).toBe(200);
    expect(readFileSync(getConfigPath(), "utf8")).not.toContain("modelPersistent");
    expect(refreshes).toBe(2);
    const shown = (JSON.parse((await admin()).text) as { revision: string }).revision;
    expect(JSON.parse((await off(shown)).text)).toMatchObject({ ok: true, changed: false, enabled: false });
    const stored = JSON.parse(readFileSync(getConfigPath(), "utf8")) as OcxConfig;
    const { [name]: _deleted, ...others } = stored.providers;
    const consent = { [opus]: grant({ baseUrl: messages, auth: "x-api-key", headers: { "x-tenant": secret } }) };
    for (const providers of [{ ...stored.providers, [name]: { ...stored.providers[name]!, modelPersistent: consent } }, others]) {
      const edited = JSON.stringify({ ...stored, providers });
      writeFileSync(getConfigPath(), edited, { mode: 0o600 });
      for (const request of [off(shown), admin({ ...on, revision: shown })]) {
        const { status, text } = await request;
        expect([status, (JSON.parse(text) as { code: string }).code]).toEqual([409, "config_not_loaded"]);
      }
      expect(readFileSync(getConfigPath(), "utf8")).toBe(edited);
    }
    expect(refreshes).toBe(2);
  } finally { await server.stop(true); }
});
