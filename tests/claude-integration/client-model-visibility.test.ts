import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { managementFetch } from "../helpers/management-auth";
import { loadConfig, saveConfig, validateConfigCandidate } from "../../src/config";
import {
  clientCatalogModelVisible,
  clientRouteVisible,
  filterClientVisibleModels,
  parseClientModelVisibility,
} from "../../src/config/client-model-visibility";
import { filterCatalogVisibleModels, filterCodexCatalogVisibleModels, resetCatalogRuntimeStateForTests, syncCatalogModels } from "../../src/codex/catalog";
import type { CatalogModel } from "../../src/codex/catalog";
import { captureCatalogAdmissionSnapshot } from "../../src/codex/catalog-admission";
import { convergeCodexCatalog } from "../../src/codex/convergence";
import { CODEX_FORWARD_BASE_URL } from "../../src/providers/openai-tiers";
import { claudeCodeAlias, claudeCodeNativeAlias } from "../../src/claude/alias";
import { desktop3pAlias, resolveDesktop3pAlias } from "../../src/claude/desktop-3p";
import { startServer } from "../../src/server";
import type { OcxConfig } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { isolateClientLifecycleLock } from "../helpers/client-lifecycle-lock";
import { removeTreeAfterBackgroundWork } from "../helpers/remove-tree";

/*
 * #9848: Per-client model visibility for Codex (`codexModelVisibility`) and Claude Code CLI
 * (`claudeCode.cliModelVisibility`). Both reuse the `{ mode: "include" | "exclude", routes: string[] }`
 * contract from #7702 and evaluate strictly after global `disabledModels` / `selectedModels` /
 * `provider.disabled`.
 */

setDefaultTimeout(30_000);

function baseConfig(overrides: Partial<OcxConfig> = {}): OcxConfig {
  return {
    port: 0,
    defaultProvider: "Awomo",
    providers: {
      Awomo: {
        adapter: "openai-responses",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "k-codex",
        allowPrivateNetwork: true,
        liveModels: false,
        models: ["gpt-6.3-astra"],
      },
      "Awomo-Claude": {
        adapter: "anthropic",
        baseUrl: "http://127.0.0.1:1",
        apiKey: "k-claude",
        allowPrivateNetwork: true,
        liveModels: false,
        models: ["claude-opus-5-5"],
      },
      "relay-slash": {
        adapter: "openai-chat",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "k-or",
        allowPrivateNetwork: true,
        liveModels: false,
        models: ["anthropic/claude-opus-5-5"],
      },
    },
    ...overrides,
  } as OcxConfig;
}

describe("client-model-visibility parsing and matching", () => {
  test("parses, dedupes, sorts, and rejects invalid shapes", () => {
    expect(parseClientModelVisibility({
      mode: "include",
      routes: ["Awomo-Claude/claude-opus-5-5", "Awomo/gpt-6.3-astra", "Awomo-Claude/claude-opus-5-5"],
    }, "cliModelVisibility")).toEqual({
      mode: "include",
      routes: ["Awomo-Claude/claude-opus-5-5", "Awomo/gpt-6.3-astra"],
    });

    expect(() => parseClientModelVisibility("include", "codexModelVisibility")).toThrow("codexModelVisibility: must be an object");
    expect(() => parseClientModelVisibility({ mode: "all", routes: [] }, "codexModelVisibility")).toThrow("codexModelVisibility.mode");
    expect(() => parseClientModelVisibility({ mode: "include", routes: "Awomo/gpt-6.3-astra" }, "codexModelVisibility")).toThrow("codexModelVisibility.routes");
    expect(() => parseClientModelVisibility({ mode: "include", routes: ["no-slash"] }, "cliModelVisibility")).toThrow("provider/model");
    expect(() => parseClientModelVisibility({ mode: "exclude", routes: ["a/b c"] }, "cliModelVisibility")).toThrow("provider/model");
    expect(() => parseClientModelVisibility({ mode: "exclude", routes: ["/a"] }, "cliModelVisibility")).toThrow("provider/model");
    expect(() => parseClientModelVisibility({ mode: "exclude", routes: ["a/"] }, "cliModelVisibility")).toThrow("provider/model");
    expect(() => parseClientModelVisibility({ mode: "include", routes: [], unknown: true }, "cliModelVisibility")).toThrow('unknown field "unknown"');
  });

  test("matches raw and Codex-encoded slash-bearing ids as well as combo routes", () => {
    const slashModel: CatalogModel = { provider: "openrouter", id: "anthropic/claude-opus-5-5" };
    const comboModel: CatalogModel = { provider: "combo", id: "my-combo", alias: "my-combo" };

    expect(clientCatalogModelVisible({ mode: "include", routes: ["openrouter/anthropic/claude-opus-5-5"] }, slashModel)).toBe(true);
    expect(clientCatalogModelVisible({ mode: "include", routes: ["openrouter/anthropic-claude-opus-5-5"] }, slashModel)).toBe(true);
    expect(clientCatalogModelVisible({ mode: "exclude", routes: ["openrouter/anthropic-claude-opus-5-5"] }, slashModel)).toBe(false);
    expect(clientCatalogModelVisible({ mode: "include", routes: ["combo/my-combo"] }, comboModel)).toBe(true);
    expect(clientCatalogModelVisible({ mode: "exclude", routes: ["combo/my-combo"] }, comboModel)).toBe(false);
    expect(clientRouteVisible({ mode: "include", routes: ["native/gpt-5.5"] }, "native/gpt-5.5")).toBe(true);
    expect(clientRouteVisible({ mode: "include", routes: ["Awomo-Claude/claude-opus-5-5"] }, "native/gpt-5.5")).toBe(false);
    expect(filterClientVisibleModels([slashModel, comboModel], undefined)).toEqual([slashModel, comboModel]);
  });

  test("global disabledModels, provider.disabled, and selectedModels always take precedence over per-client include", () => {
    const models: CatalogModel[] = [
      { provider: "Awomo", id: "gpt-6.3-astra" },
      { provider: "Awomo-Claude", id: "claude-opus-5-5" },
      { provider: "relay-slash", id: "anthropic/claude-opus-5-5" },
    ];
    const config = baseConfig({
      disabledModels: ["Awomo/gpt-6.3-astra"],
      codexModelVisibility: {
        mode: "include",
        routes: ["Awomo/gpt-6.3-astra", "Awomo-Claude/claude-opus-5-5", "relay-slash/anthropic/claude-opus-5-5"],
      },
    });
    config.providers["Awomo-Claude"]!.disabled = true;
    config.providers["relay-slash"]!.selectedModels = ["some-other-model"];

    expect(filterCatalogVisibleModels(models, config)).toEqual([]);
    expect(filterCodexCatalogVisibleModels(models, config)).toEqual([]);
  });

  test("codexModelVisibility narrows Codex visibility without affecting global filterCatalogVisibleModels", () => {
    const models: CatalogModel[] = [
      { provider: "Awomo", id: "gpt-6.3-astra" },
      { provider: "Awomo-Claude", id: "claude-opus-5-5" },
    ];
    const includeConfig = baseConfig({
      codexModelVisibility: { mode: "include", routes: ["Awomo/gpt-6.3-astra"] },
    });
    expect(filterCatalogVisibleModels(models, includeConfig).map(m => `${m.provider}/${m.id}`))
      .toEqual(["Awomo/gpt-6.3-astra", "Awomo-Claude/claude-opus-5-5"]);
    expect(filterCodexCatalogVisibleModels(models, includeConfig).map(m => `${m.provider}/${m.id}`))
      .toEqual(["Awomo/gpt-6.3-astra"]);

    const excludeConfig = baseConfig({
      codexModelVisibility: { mode: "exclude", routes: ["Awomo-Claude/claude-opus-5-5"] },
    });
    expect(filterCodexCatalogVisibleModels(models, excludeConfig).map(m => `${m.provider}/${m.id}`))
      .toEqual(["Awomo/gpt-6.3-astra"]);
  });
});

describe("per-client visibility config persistence, Codex catalog, and Claude Code surfaces", () => {
  let testDir = "";
  let previousHome: string | undefined;
  let previousDesktopConfigDir: string | undefined;
  let isolatedCodexHome: IsolatedCodexHome | null = null;
  let lifecycleLock: ReturnType<typeof isolateClientLifecycleLock> | null = null;

  beforeEach(() => {
    previousHome = process.env.OPENCODEX_HOME;
    previousDesktopConfigDir = process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR;
    isolatedCodexHome = installIsolatedCodexHome("ocx-client-visibility-");
    testDir = mkdtempSync(join(tmpdir(), "ocx-client-visibility-"));
    lifecycleLock = isolateClientLifecycleLock(testDir);
    process.env.OPENCODEX_HOME = testDir;
    process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = join(testDir, "claude-desktop");
    saveConfig(baseConfig());
  });

  afterEach(async () => {
    if (testDir) await removeTreeAfterBackgroundWork(testDir);
    lifecycleLock?.restore();
    lifecycleLock = null;
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    if (previousDesktopConfigDir === undefined) delete process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR;
    else process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = previousDesktopConfigDir;
    isolatedCodexHome?.restore();
    isolatedCodexHome = null;
  });

  test("validates candidate writes strictly and degrades/salvages malformed disk edits without losing providers", () => {
    const valid = baseConfig({
      codexModelVisibility: { mode: "include", routes: ["Awomo/gpt-6.3-astra"] },
      claudeCode: {
        cliModelVisibility: { mode: "include", routes: ["Awomo-Claude/claude-opus-5-5"] },
      },
    });
    expect(validateConfigCandidate(valid).ok).toBe(true);
    saveConfig(valid);
    const reloaded = loadConfig();
    expect(reloaded.codexModelVisibility).toEqual({ mode: "include", routes: ["Awomo/gpt-6.3-astra"] });
    expect(reloaded.claudeCode?.cliModelVisibility).toEqual({ mode: "include", routes: ["Awomo-Claude/claude-opus-5-5"] });

    // Candidate writes reject malformed codexModelVisibility and claudeCode.cliModelVisibility.
    const badCodex = validateConfigCandidate({
      ...baseConfig(),
      codexModelVisibility: { mode: "bogus", routes: ["Awomo/gpt-6.3-astra"] },
    });
    expect(badCodex.ok).toBe(false);
    if (!badCodex.ok) expect(badCodex.error).toContain("codexModelVisibility");

    const badCli = validateConfigCandidate({
      ...baseConfig(),
      claudeCode: { cliModelVisibility: { mode: "include", routes: ["invalid-no-slash"] } },
    });
    expect(badCli.ok).toBe(false);
    if (!badCli.ok) expect(badCli.error).toContain("cliModelVisibility");

    // Malformed hand-edited disk values degrade/salvage cleanly while keeping providers & sibling settings.
    const configPath = join(testDir, "config.json");
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, any>;
    raw.codexModelVisibility = { mode: "include", routes: "not-an-array" };
    raw.claudeCode = { desktopNativeModels: false, cliModelVisibility: { mode: "bad", routes: [] } };
    writeFileSync(configPath, JSON.stringify(raw));

    const loaded = loadConfig();
    expect(Object.keys(loaded.providers)).toContain("Awomo");
    expect(Object.keys(loaded.providers)).toContain("Awomo-Claude");
    expect(loaded.codexModelVisibility).toBeUndefined();
    expect(loaded.claudeCode?.cliModelVisibility).toBeUndefined();
    expect(loaded.claudeCode?.desktopNativeModels).toBe(false);
  });

  test("Codex catalog sync and convergence honor codexModelVisibility while keeping native rows", async () => {
    resetCatalogRuntimeStateForTests();
    const base = baseConfig({
      codexModelVisibility: { mode: "include", routes: ["Awomo/gpt-6.3-astra"] },
    });
    const config: OcxConfig = {
      ...base,
      providers: {
        openai: { adapter: "openai-responses", baseUrl: CODEX_FORWARD_BASE_URL, authMode: "forward" },
        ...base.providers,
      },
    };
    saveConfig(config);

    // Seed a minimal native Codex catalog in the isolated CODEX_HOME (config.toml points to opencodex-catalog.json).
    const catalogPath = join(isolatedCodexHome!.path, "opencodex-catalog.json");
    writeFileSync(catalogPath, JSON.stringify({
      models: [{
        slug: "gpt-5.5",
        display_name: "gpt-5.5",
        description: "native",
        visibility: "list",
        priority: 10,
        supported_in_api: true,
        supported_reasoning_levels: [{ effort: "medium", description: "medium" }],
        default_reasoning_level: "medium",
        input_modalities: ["text"],
        context_window: 272000,
      }],
    }));

    const synced = await syncCatalogModels(config, { allowWhenDesiredDisabled: true });
    expect(synced.catalogWritten).toBe(true);
    const afterSync = JSON.parse(readFileSync(catalogPath, "utf8")) as { models: Array<{ slug: string }> };
    const syncSlugs = afterSync.models.map(m => m.slug);
    expect(syncSlugs).toContain("gpt-5.5");
    expect(syncSlugs).toContain("Awomo/gpt-6.3-astra");
    expect(syncSlugs).not.toContain("Awomo-Claude/claude-opus-5-5");

    // Convergence path agrees with sync (and also honors exclude mode).
    config.codexModelVisibility = { mode: "exclude", routes: ["Awomo-Claude/claude-opus-5-5"] };
    saveConfig(config);
    const converged = await convergeCodexCatalog(captureCatalogAdmissionSnapshot(config), {
      action: "converge",
      scope: "catalog",
      reason: "management-mutation",
      mode: "explicit",
      deadlineMs: 5_000,
    });
    expect(converged.catalogRefresh.status).toBe("committed");
    const afterConverge = JSON.parse(readFileSync(catalogPath, "utf8")) as { models: Array<{ slug: string }> };
    const convergeSlugs = afterConverge.models.map(m => m.slug);
    expect(convergeSlugs).toContain("gpt-5.5");
    expect(convergeSlugs).toContain("Awomo/gpt-6.3-astra");
    expect(convergeSlugs).not.toContain("Awomo-Claude/claude-opus-5-5");

    // client-writers turned on after discovery and before the commit: the catalog stays as it is.
    config.codexModelVisibility = { mode: "include", routes: ["Awomo-Claude/claude-opus-5-5"] };
    saveConfig(config);
    const before = readFileSync(catalogPath, "utf8");
    try {
      const refused = await convergeCodexCatalog(captureCatalogAdmissionSnapshot(config), {
        action: "converge", scope: "catalog", reason: "management-mutation", mode: "explicit", deadlineMs: 5_000,
      }, { onCommitBegin: () => { process.env.OCX_DISABLE_FEATURES = "client-writers"; } });
      expect(refused).toEqual({ changed: false, catalogRefresh: { status: "skipped", reason: "refused", retryable: false } });
    } finally { delete process.env.OCX_DISABLE_FEATURES; }
    expect(readFileSync(catalogPath, "utf8")).toBe(before);
  });

  test("#9848 scenario: Claude Code CLI exposes Awomo-Claude while Codex hides it, without breaking Desktop or alias decode", async () => {
    saveConfig(baseConfig({
      codexModelVisibility: { mode: "include", routes: ["Awomo/gpt-6.3-astra"] },
      claudeCode: {
        cliModelVisibility: { mode: "include", routes: ["Awomo-Claude/claude-opus-5-5"] },
      },
    }));

    const server = startServer(0);
    const get = (path: string, headers?: HeadersInit) => fetch(new URL(path, server.url), { headers });
    const mgmt = (path: string, init?: RequestInit) => managementFetch(new URL(path, server.url), init);
    try {
      const expectedCliId = claudeCodeAlias("Awomo-Claude", "claude-opus-5-5");
      const codexOnlyCliId = claudeCodeAlias("Awomo", "gpt-6.3-astra");

      // 1. Explicit ?ids=cli lists ONLY Awomo-Claude/claude-opus-5-5 (neither Awomo nor native rows).
      const cliModels = await get("/v1/models?ids=cli", { "anthropic-version": "2023-06-01" })
        .then(r => r.json()) as { data: Array<{ id: string }> };
      expect(cliModels.data.map(m => m.id)).toEqual([expectedCliId]);

      // 2. Claude Code CLI User-Agent (without ?ids=cli) gets the same filtered listing.
      const uaModels = await get("/v1/models", {
        "anthropic-version": "2023-06-01",
        "user-agent": "claude-code/2.1.207",
      }).then(r => r.json()) as { data: Array<{ id: string }> };
      expect(uaModels.data.map(m => m.id)).toEqual([expectedCliId]);

      // 3. Desktop 3P discovery (?ids=desktop and format=desktop-config) is NOT filtered by
      //    cliModelVisibility or codexModelVisibility.
      const desktopModels = await get("/v1/models?ids=desktop", { "anthropic-version": "2023-06-01" })
        .then(r => r.json()) as { data: Array<{ id: string }> };
      expect(desktopModels.data.map(m => m.id)).toContain(desktop3pAlias("Awomo", "gpt-6.3-astra"));
      expect(desktopModels.data.map(m => m.id)).toContain(desktop3pAlias("Awomo-Claude", "claude-opus-5-5"));

      const desktopConfig = await get("/v1/models?ids=desktop&format=desktop-config", { "anthropic-version": "2023-06-01" })
        .then(r => r.json()) as { models: Array<{ name: string }> };
      expect(desktopConfig.models.map(m => m.name)).toContain(desktop3pAlias("Awomo", "gpt-6.3-astra"));
      expect(desktopConfig.models.map(m => m.name)).toContain(desktop3pAlias("Awomo-Claude", "claude-opus-5-5"));

      // 4. Hidden routes remain decodable in the alias registry so active sessions / modelMap keep working.
      expect(resolveDesktop3pAlias(desktop3pAlias("Awomo", "gpt-6.3-astra"))).toBe("Awomo/gpt-6.3-astra");

      // 5. GET /api/claude-code and ?view=launch align forceAvailable, available, and aliases with cliModelVisibility.
      const claudeStatus = await mgmt("/api/claude-code").then(r => r.json()) as {
        cliModelVisibility: { mode: string; routes: string[] } | null;
        forceAvailable: string[];
        available: string[];
        aliases: Array<{ id: string }>;
      };
      expect(claudeStatus.cliModelVisibility).toEqual({
        mode: "include",
        routes: ["Awomo-Claude/claude-opus-5-5"],
      });
      expect(claudeStatus.forceAvailable).toEqual(["Awomo-Claude/claude-opus-5-5"]);
      expect(claudeStatus.available).toEqual(["Awomo-Claude/claude-opus-5-5"]);
      expect(claudeStatus.aliases.map(a => a.id)).toEqual([expectedCliId]);
      expect(claudeStatus.aliases.map(a => a.id)).not.toContain(codexOnlyCliId);

      const launchStatus = await mgmt("/api/claude-code?view=launch").then(r => r.json()) as {
        forceAvailable: string[];
      };
      expect(launchStatus.forceAvailable).toEqual(["Awomo-Claude/claude-opus-5-5"]);

      // 6. PUT /api/claude-code validates, switches to exclude mode, and clears via null.
      const badPut = await mgmt("/api/claude-code", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cliModelVisibility: { mode: "invalid", routes: [] } }),
      });
      expect(badPut.status).toBe(400);

      const excludePut = await mgmt("/api/claude-code", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cliModelVisibility: {
            mode: "exclude",
            routes: ["Awomo/gpt-6.3-astra", "native/gpt-5.5"],
          },
        }),
      });
      expect(excludePut.status).toBe(200);
      expect(loadConfig().claudeCode?.cliModelVisibility).toEqual({
        mode: "exclude",
        routes: ["Awomo/gpt-6.3-astra", "native/gpt-5.5"],
      });

      const excludedCli = await get("/v1/models?ids=cli", { "anthropic-version": "2023-06-01" })
        .then(r => r.json()) as { data: Array<{ id: string }> };
      const excludedIds = excludedCli.data.map(m => m.id);
      expect(excludedIds).toContain(expectedCliId);
      expect(excludedIds).not.toContain(codexOnlyCliId);
      expect(excludedIds).not.toContain(claudeCodeNativeAlias("gpt-5.5"));

      // Clearing with null restores all globally visible models.
      const clearPut = await mgmt("/api/claude-code", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cliModelVisibility: null }),
      });
      expect(clearPut.status).toBe(200);
      expect(loadConfig().claudeCode?.cliModelVisibility).toBeUndefined();

      const restoredCli = await get("/v1/models?ids=cli", { "anthropic-version": "2023-06-01" })
        .then(r => r.json()) as { data: Array<{ id: string }> };
      expect(restoredCli.data.map(m => m.id)).toContain(expectedCliId);
      expect(restoredCli.data.map(m => m.id)).toContain(codexOnlyCliId);
    } finally {
      await server.stop(true);
    }
  });
});
