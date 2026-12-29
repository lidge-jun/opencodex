import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExportModel } from "../../src/clients/config-export";
import type { writeDesktop3pConfig } from "../../src/claude/desktop-3p";
import { desktopVisibleNativeSlugs, type CatalogModel } from "../../src/codex/catalog";
import { claudeDesktopIntegrationEnabled, grokIntegrationEnabled } from "../../src/codex/desired-state";
import { INTEGRATION_CLIENTS } from "../../src/integrations/registry";
import { IntegrationMutationBusyError, runIntegrationMutationFlight, setIntegrationMutationFlightTestHook } from "../../src/integrations/mutation-flight";
import { catalogRefreshClientIds, refreshOwnedCatalogIntegrations } from "../../src/integrations/catalog-refresh";
import * as asideProfiles from "../../src/integrations/aside-profiles";
import { refreshOwnedIntegration } from "../../src/integrations/owned-refresh";
import * as ownedRefresh from "../../src/integrations/owned-refresh";
import { createIntegrationStateStore, type IntegrationStateStore } from "../../src/integrations/store";
import type { IntegrationWriterLockSeams } from "../../src/integrations/writer-lock";
import { applyIntegration, disableIntegrationCoordinated } from "../../src/integrations/writer";
import type { OcxConfig } from "../../src/types";
import { discoverRuntimeCapabilities } from "../../src/server/runtime-discovery";
import { syncEnabledClientIntegrations } from "../../src/server/management/config-routes";
import { removeTreeWithRetry } from "../helpers/remove-tree";

/**
 * `ocx sync` used to write the Codex catalog and stop, so a Grok fence or a Desktop profile
 * kept whatever context windows it was created with until the next `ocx start`. That gap is
 * how a catalog change (1,050,000 -> 922,000) reached Codex and nothing else.
 *
 * These pin the gate the fan-out asks and the ordering the route depends on.
 */
describe("ocx sync fans out to enabled native clients and owned file integrations", () => {
  const base = { port: 10100, defaultProvider: "x", providers: {} } as OcxConfig;

  test("an absent toggle means ON — that is the shipped default, not an opt-in", () => {
    expect(grokIntegrationEnabled(base)).toBe(true);
    expect(claudeDesktopIntegrationEnabled(base)).toBe(true);
  });

  test("an explicit false is the only thing that takes a client out of the fan-out", () => {
    const grokOff = { ...base, clientIntegrations: { grok: false } } as OcxConfig;
    expect(grokIntegrationEnabled(grokOff)).toBe(false);
    // Turning one client off must not take the other with it.
    expect(claudeDesktopIntegrationEnabled(grokOff)).toBe(true);

    const desktopOff = { ...base, clientIntegrations: { "claude-desktop": false } } as OcxConfig;
    expect(claudeDesktopIntegrationEnabled(desktopOff)).toBe(false);
    expect(grokIntegrationEnabled(desktopOff)).toBe(true);
  });

  test("Codex runs before the clients that read its catalog, and a refused sync stops the fan-out", async () => {
    const src = await Bun.file(new URL("../../src/server/management/config-routes.ts", import.meta.url)).text();
    const routeStart = src.indexOf('url.pathname === "/api/sync"');
    expect(routeStart).toBeGreaterThan(-1);
    const route = src.slice(routeStart, routeStart + 1400);

    // Ordering is load-bearing: Grok and Desktop both read the catalog Codex writes.
    expect(route.indexOf("syncModelsToCodex")).toBeLessThan(route.indexOf("syncEnabledClientIntegrations"));
    // A refused Codex sync wrote no catalog, so there is nothing new for a client to read.
    expect(route).toContain('result.status === "refused"');
  });

  test("each client is gated on its own toggle and its failure stays non-fatal", async () => {
    const src = await Bun.file(new URL("../../src/server/management/config-routes.ts", import.meta.url)).text();
    const start = src.indexOf("async function syncEnabledClientIntegrations");
    expect(start).toBeGreaterThan(-1);
    // The function ends at its own column-0 closing brace, whatever declaration follows it.
    const end = src.indexOf("\n}\n", start);
    expect(end).toBeGreaterThan(start);
    const fn = src.slice(start, end + 2);

    expect(fn).toContain("grokIntegrationEnabled(config)");
    expect(fn).toContain("claudeDesktopIntegrationEnabled(config)");
    expect(fn).toContain('catalogRefreshClientIds(unattended ? "unattended" : "serverSync")');
    expect(catalogRefreshClientIds("serverSync")).toEqual(["mcode", "pi", "aside", "raycast", "omo", "cline", "commandcode", "dsh", "droid", "opencode", "kilo", "qoder", "qoder-cn", "workbuddy", "workbuddy-ai", "hermes", "t3code", "github-copilot-app", "github-copilot", "gemini-cli"]);
    expect(fn).toContain("refreshOwnedCatalogIntegrations");
    // Native clients keep their catches; the owned catalog helper isolates file clients.
    expect(fn.match(/catch \(error\)/g)?.length).toBe(2);
    expect(fn).toContain("nativeContextLimits(latest)");
    // Cleanup accepts only the fingerprint of the exact credential-bearing profile we wrote.
    // Sync must durably advance that ownership marker rather than leaving the old value behind.
    expect(fn).toContain("captureDesktopAppliedMarker(writtenProfile)");
    expect(fn).toContain("commitDesktopAppliedMarker(markerBaseline, r.fingerprint)");
    expect(fn.indexOf("captureDesktopAppliedMarker(writtenProfile)")).toBeLessThan(fn.indexOf("const r = (deps.writeDesktop3pConfig"));
    expect(fn.indexOf("nativeContextLimits(latest)")).toBeLessThan(fn.indexOf("commitDesktopAppliedMarker(markerBaseline, r.fingerprint)"));
    // A client that is off is omitted rather than reported: the caller has to be able to
    // tell "left alone" from "tried and failed", so there is no skipped state to emit.
    expect(fn).not.toContain('"skipped"');
  });
});

describe("Desktop sync rechecks persisted state after discovery", () => {
  let root: string;
  let previousHome: string | undefined;

  beforeEach(() => {
    previousHome = process.env.OPENCODEX_HOME;
    root = mkdtempSync(join(tmpdir(), "ocx-desktop-sync-refresh-"));
    process.env.OPENCODEX_HOME = root;
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    removeTreeWithRetry(root);
  });

  for (const outcome of ["off", "refresh", "refusal"] as const) {
    test(`${outcome} during discovery preserves fresh Desktop state and MCode fan-out`, async () => {
      const config: OcxConfig = {
        port: 10100,
        defaultProvider: "mock",
        clientIntegrations: { grok: false },
        providers: {
          mock: { adapter: "openai-chat", baseUrl: "https://example.test/v1", models: ["keep", "hidden"] },
          openai: { adapter: "openai-responses", baseUrl: "https://example.test/v1", contextWindow: 400_000 },
        },
        apiKeys: [{ id: "sync-key", name: "fixture", key: "ocx_old_sync_fixture", createdAt: "2026-01-01T00:00:00.000Z" }],
        providerContextCaps: { openai: 272_000 },
        claudeCode: { desktopProfile: {
          version: 1,
          assignments: { "mock/hidden": { family: "opus", alias: "claude-opus-4-8-20260201" } },
          defaults: { opus: "mock/hidden", fable: null, sonnet: null, haiku: null },
        } },
      };
      const nativeToDisable = desktopVisibleNativeSlugs(config)[0];
      expect(nativeToDisable).toBeDefined();
      writeFileSync(join(root, "config.json"), JSON.stringify(config));
      const models: CatalogModel[] = [
        { provider: "mock", id: "keep", contextWindow: 123_000 },
        { provider: "mock", id: "hidden", contextWindow: 456_000 },
      ];
      let releaseDiscovery!: () => void;
      let announceDiscovery!: () => void;
      const discoveryGate = new Promise<void>(resolve => { releaseDiscovery = resolve; });
      const discoveryStarted = new Promise<void>(resolve => { announceDiscovery = resolve; });
      const writes: Parameters<typeof writeDesktop3pConfig>[] = [];
      // The shared refresh now also receives Pi. Stub only MCode so peers retain
      // their real unowned-client behavior instead of manufacturing MCode results.
      const realRefresh = ownedRefresh.refreshOwnedIntegration;
      const refresh = spyOn(ownedRefresh, "refreshOwnedIntegration").mockImplementation((input, options) =>
        input.clientId === "mcode"
          ? Promise.resolve({ client: "mcode", ok: true, changed: true })
          : realRefresh(input, options));
      const aside = spyOn(asideProfiles, "refreshAsideProfiles");
      const sync = syncEnabledClientIntegrations(12345, config, {
        fetchAllModels: async () => {
          announceDiscovery();
          await discoveryGate;
          return models;
        },
        writeDesktop3pConfig: (...args) => {
          writes.push(args);
          return outcome === "refusal"
            ? { written: false, path: "fixture", reason: "desktop_remote_store_active" }
            : { written: true, path: "fixture", fingerprint: "0123456789abcdef" };
        },
      });
      try {
        await Promise.race([
          discoveryStarted,
          sync.then(() => { throw new Error("sync ended without entering Desktop discovery"); }),
        ]);
        const latest = structuredClone(config);
        latest.clientIntegrations = { grok: false, "claude-desktop": outcome !== "off" };
        latest.disabledModels = ["mock/hidden", nativeToDisable!];
        latest.apiKeys![0]!.key = "ocx_new_sync_fixture";
        latest.providerContextCaps = { openai: 922_000 };
        latest.providers.openai!.contextWindow = 1_000_000;
        latest.claudeCode!.desktopProfile = {
          version: 1,
          assignments: { "mock/keep": { family: "sonnet", alias: "claude-opus-4-8-20260202" } },
          defaults: { opus: null, fable: null, sonnet: "mock/keep", haiku: null },
        };
        writeFileSync(join(root, "config.json"), JSON.stringify(latest));
        releaseDiscovery();
        const results = await sync;
        const mcodeCalls = refresh.mock.calls.filter(([input]) => input.clientId === "mcode");
        expect(mcodeCalls).toHaveLength(1);
        expect(mcodeCalls[0]![0]).toMatchObject({ clientId: "mcode", port: 12345 });
        expect(refresh.mock.calls.filter(([input]) => input.clientId === "pi")).toHaveLength(1);
        expect(aside).toHaveBeenCalledTimes(1);
        expect(aside.mock.calls[0]![0]).toMatchObject({ config, port: 12345 });
        expect(await aside.mock.results[0]!.value).toEqual([]);
        expect(results.filter(result => result.client === "mcode"))
          .toEqual([{ client: "mcode", ok: true, changed: true }]);
        expect(results.filter(result => result.client === "pi" || result.client === "aside")).toEqual([]);
        if (outcome === "off") {
          expect(writes).toHaveLength(0);
          expect(results).toEqual([{ client: "mcode", ok: true, changed: true }]);
        } else {
          expect(writes).toHaveLength(1);
          const [port, natives, routed, key, mode, profile, limits] = writes[0]!;
          expect(port).toBe(12345);
          expect(natives).not.toContain(nativeToDisable);
          expect(routed).toEqual([{ provider: "mock", id: "keep", contextWindow: 123_000 }]);
          expect(key).toBe("ocx_new_sync_fixture");
          expect(mode).toBe("static");
          expect(profile).toEqual(latest.claudeCode!.desktopProfile);
          expect(limits).toEqual({ cap: 922_000, providerWindow: 1_000_000 });
          expect(results.find(result => result.client === "claude-desktop")).toEqual(outcome === "refusal"
            ? { client: "claude-desktop", ok: false, reason: "desktop_remote_store_active" }
            : { client: "claude-desktop", ok: true, changed: true });
        }
      } finally {
        releaseDiscovery();
        await sync.catch(() => undefined);
        refresh.mockRestore();
        aside.mockRestore();
      }
    });
  }
  test("a desired-profile change during the Desktop write keeps the new profile without the old fingerprint", async () => {
    // The marker commit must not stamp the fingerprint of the profile whose bytes were
    // written (A) onto a different desired profile (B) saved by a concurrent writer while
    // the Desktop write was in flight. B stays persisted and the sync reports the skip.
    const profileA = {
      version: 1 as const,
      assignments: { "mock/hidden": { family: "opus" as const, alias: "claude-opus-4-8-20260201" } },
      defaults: { opus: "mock/hidden", fable: null, sonnet: null, haiku: null },
    };
    const profileB = {
      version: 1 as const,
      assignments: { "mock/keep": { family: "sonnet" as const, alias: "claude-opus-4-8-20260202" } },
      defaults: { opus: null, fable: null, sonnet: "mock/keep", haiku: null },
    };
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "mock",
      clientIntegrations: { grok: false },
      providers: {
        mock: { adapter: "openai-chat", baseUrl: "https://example.test/v1", models: ["keep", "hidden"] },
        openai: { adapter: "openai-responses", baseUrl: "https://example.test/v1", contextWindow: 400_000 },
      },
      apiKeys: [{ id: "sync-key", name: "fixture", key: "ocx_old_sync_fixture", createdAt: "2026-01-01T00:00:00.000Z" }],
      claudeCode: { desktopProfile: profileA },
    };
    writeFileSync(join(root, "config.json"), JSON.stringify(config));
    const models: CatalogModel[] = [
      { provider: "mock", id: "keep", contextWindow: 123_000 },
      { provider: "mock", id: "hidden", contextWindow: 456_000 },
    ];
    const writes: Parameters<typeof writeDesktop3pConfig>[] = [];
    const realRefresh = ownedRefresh.refreshOwnedIntegration;
    const refresh = spyOn(ownedRefresh, "refreshOwnedIntegration").mockImplementation((input, options) =>
      input.clientId === "mcode"
        ? Promise.resolve({ client: "mcode", ok: true, changed: true })
        : realRefresh(input, options));
    const aside = spyOn(asideProfiles, "refreshAsideProfiles").mockResolvedValue([]);
    try {
      const results = await syncEnabledClientIntegrations(12345, config, {
        fetchAllModels: async () => models,
        writeDesktop3pConfig: (...args) => {
          writes.push(args);
          // A concurrent writer saves desired profile B while the Desktop write is in flight.
          const drifted = structuredClone(config);
          drifted.claudeCode = { desktopProfile: profileB };
          writeFileSync(join(root, "config.json"), JSON.stringify(drifted));
          return { written: true, path: "fixture", fingerprint: "0123456789abcdef" };
        },
      });
      expect(writes).toHaveLength(1);
      const outcome = results.find(result => result.client === "claude-desktop");
      expect(outcome?.ok).toBe(false);
      expect(outcome?.reason).toContain("desired profile changed during sync");
      const persisted = JSON.parse(readFileSync(join(root, "config.json"), "utf8"));
      expect(persisted.claudeCode.desktopProfile).toEqual(profileB);
    } finally {
      refresh.mockRestore();
      aside.mockRestore();
    }
  });

  test("an unchanged desired profile still stores the written fingerprint", async () => {
    const profileA = {
      version: 1 as const,
      assignments: { "mock/hidden": { family: "opus" as const, alias: "claude-opus-4-8-20260201" } },
      defaults: { opus: "mock/hidden", fable: null, sonnet: null, haiku: null },
    };
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "mock",
      clientIntegrations: { grok: false },
      providers: {
        mock: { adapter: "openai-chat", baseUrl: "https://example.test/v1", models: ["keep", "hidden"] },
        openai: { adapter: "openai-responses", baseUrl: "https://example.test/v1", contextWindow: 400_000 },
      },
      apiKeys: [{ id: "sync-key", name: "fixture", key: "ocx_old_sync_fixture", createdAt: "2026-01-01T00:00:00.000Z" }],
      claudeCode: { desktopProfile: profileA },
    };
    writeFileSync(join(root, "config.json"), JSON.stringify(config));
    const models: CatalogModel[] = [
      { provider: "mock", id: "keep", contextWindow: 123_000 },
      { provider: "mock", id: "hidden", contextWindow: 456_000 },
    ];
    const realRefresh = ownedRefresh.refreshOwnedIntegration;
    const refresh = spyOn(ownedRefresh, "refreshOwnedIntegration").mockImplementation((input, options) =>
      input.clientId === "mcode"
        ? Promise.resolve({ client: "mcode", ok: true, changed: true })
        : realRefresh(input, options));
    const aside = spyOn(asideProfiles, "refreshAsideProfiles").mockResolvedValue([]);
    try {
      const results = await syncEnabledClientIntegrations(12345, config, {
        fetchAllModels: async () => models,
        writeDesktop3pConfig: () => ({ written: true, path: "fixture", fingerprint: "0123456789abcdef" }),
      });
      expect(results.find(result => result.client === "claude-desktop")).toEqual({ client: "claude-desktop", ok: true, changed: true });
      const persisted = JSON.parse(readFileSync(join(root, "config.json"), "utf8"));
      expect(persisted.claudeCode.desktopProfile.appliedFingerprint).toBe("0123456789abcdef");
      expect(persisted.claudeCode.desktopProfile.assignments).toEqual(profileA.assignments);
    } finally {
      refresh.mockRestore();
      aside.mockRestore();
    }
  });

  const runDesktopSyncWithDrift = async (
    config: OcxConfig,
    drift: ((persisted: OcxConfig) => void) | null,
  ) => {
    writeFileSync(join(root, "config.json"), JSON.stringify(config));
    const models: CatalogModel[] = [
      { provider: "mock", id: "keep", contextWindow: 123_000 },
      { provider: "mock", id: "hidden", contextWindow: 456_000 },
    ];
    const realRefresh = ownedRefresh.refreshOwnedIntegration;
    const refresh = spyOn(ownedRefresh, "refreshOwnedIntegration").mockImplementation((input, options) =>
      input.clientId === "mcode"
        ? Promise.resolve({ client: "mcode", ok: true, changed: true })
        : realRefresh(input, options));
    const aside = spyOn(asideProfiles, "refreshAsideProfiles").mockResolvedValue([]);
    try {
      const results = await syncEnabledClientIntegrations(12345, config, {
        fetchAllModels: async () => models,
        writeDesktop3pConfig: () => {
          // A concurrent writer persists its own desired state while the Desktop
          // write is in flight; the marker commit must not overwrite it.
          if (drift) {
            const drifted = structuredClone(config);
            drift(drifted);
            writeFileSync(join(root, "config.json"), JSON.stringify(drifted));
          }
          return { written: true, path: "fixture", fingerprint: "0123456789abcdef" };
        },
      });
      return {
        outcome: results.find(result => result.client === "claude-desktop"),
        persisted: JSON.parse(readFileSync(join(root, "config.json"), "utf8")) as OcxConfig,
      };
    } finally {
      refresh.mockRestore();
      aside.mockRestore();
    }
  };

  const driftProfileA = {
    version: 1 as const,
    assignments: { "mock/hidden": { family: "opus" as const, alias: "claude-opus-4-8-20260201" } },
    defaults: { opus: "mock/hidden", fable: null, sonnet: null, haiku: null },
  };
  const driftBaseConfig = (claudeCode: OcxConfig["claudeCode"]): OcxConfig => ({
    port: 10100,
    defaultProvider: "mock",
    clientIntegrations: { grok: false },
    providers: {
      mock: { adapter: "openai-chat", baseUrl: "https://example.test/v1", models: ["keep", "hidden"] },
      openai: { adapter: "openai-responses", baseUrl: "https://example.test/v1", contextWindow: 400_000 },
    },
    apiKeys: [{ id: "sync-key", name: "fixture", key: "ocx_old_sync_fixture", createdAt: "2026-01-01T00:00:00.000Z" }],
    claudeCode,
  });

  test.each([
    { name: "newer fingerprint", fingerprint: "newer-fingerprint" },
    { name: "newer timestamp only", fingerprint: "prior-fingerprint" },
  ])("sync preserves a $name committed during the Desktop write", async ({ fingerprint }) => {
    const initialProfile = {
      ...driftProfileA,
      appliedFingerprint: "prior-fingerprint",
      appliedAt: "2026-09-23T00:00:00.000Z",
    };
    const newerProfile = {
      ...initialProfile,
      appliedFingerprint: fingerprint,
      appliedAt: "2026-09-23T00:00:01.000Z",
    };
    const { outcome, persisted } = await runDesktopSyncWithDrift(
      driftBaseConfig({ desktopProfile: initialProfile }),
      concurrent => { concurrent.claudeCode!.desktopProfile = newerProfile; },
    );
    expect(outcome?.ok).toBe(false);
    expect(outcome?.reason).toContain("applied marker skipped");
    expect(persisted.claudeCode?.desktopProfile).toEqual(newerProfile);
  });

  test.each([
    {
      name: "a deleted desired profile",
      claudeCode: { desktopProfile: driftProfileA, systemEnv: false } as OcxConfig["claudeCode"],
      drift: (persisted: OcxConfig) => { delete persisted.claudeCode!.desktopProfile; },
      expectPersisted: (persisted: OcxConfig) => {
        expect(persisted.claudeCode).toEqual({ systemEnv: false });
      },
    },
    {
      name: "a deleted claudeCode subtree",
      claudeCode: { desktopProfile: driftProfileA } as OcxConfig["claudeCode"],
      drift: (persisted: OcxConfig) => { delete persisted.claudeCode; },
      expectPersisted: (persisted: OcxConfig) => {
        expect(persisted.claudeCode).toBeUndefined();
      },
    },
    {
      name: "a deleted explicit empty profile",
      claudeCode: {
        desktopProfile: {
          version: 1 as const,
          assignments: {},
          defaults: { opus: null, fable: null, sonnet: null, haiku: null },
        },
      } as OcxConfig["claudeCode"],
      drift: (persisted: OcxConfig) => { delete persisted.claudeCode!.desktopProfile; },
      expectPersisted: (persisted: OcxConfig) => {
        expect(persisted.claudeCode?.desktopProfile).toBeUndefined();
      },
    },
  ])("sync does not resurrect $name removed during the Desktop write", async ({ claudeCode, drift, expectPersisted }) => {
    const { outcome, persisted } = await runDesktopSyncWithDrift(driftBaseConfig(claudeCode), drift);
    expect(outcome?.ok).toBe(false);
    expect(outcome?.reason).toContain("desired profile changed during sync");
    expectPersisted(persisted);
  });

  test("an initially absent desired profile still stores the written fingerprint", async () => {
    const { outcome, persisted } = await runDesktopSyncWithDrift(
      driftBaseConfig({ systemEnv: false }),
      null,
    );
    expect(outcome).toEqual({ client: "claude-desktop", ok: true, changed: true });
    expect(persisted.claudeCode?.desktopProfile?.appliedFingerprint).toBe("0123456789abcdef");
    expect(persisted.claudeCode?.desktopProfile?.assignments).toEqual({});
    expect(persisted.claudeCode?.systemEnv).toBe(false);
  });

  test("sync accepts unchanged defaults with reordered keys during the Desktop write", async () => {
    const { outcome, persisted } = await runDesktopSyncWithDrift(
      driftBaseConfig({ desktopProfile: driftProfileA }),
      config => {
        const defaults = config.claudeCode!.desktopProfile!.defaults;
        config.claudeCode!.desktopProfile!.defaults = {
          haiku: defaults.haiku,
          sonnet: defaults.sonnet,
          fable: defaults.fable,
          opus: defaults.opus,
        };
      },
    );
    expect(outcome).toEqual({ client: "claude-desktop", ok: true, changed: true });
    expect(persisted.claudeCode?.desktopProfile?.appliedFingerprint).toBe("0123456789abcdef");
    expect(persisted.claudeCode?.desktopProfile?.defaults).toEqual(driftProfileA.defaults);
  });

});

describe("ocx sync refreshes an already-owned MCode integration", () => {
  const env = {} as NodeJS.ProcessEnv;
  const config = {
    port: 10100,
    hostname: "127.0.0.1",
    defaultProvider: "mock",
    providers: { mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1/v1" } },
  } as OcxConfig;
  const oldModels: ExportModel[] = [{
    namespaced: "openai/gpt-5.6-sol",
    provider: "openai",
    id: "gpt-5.6-sol",
    contextWindow: 272_000,
    reasoningEfforts: ["low", "medium", "high", "xhigh"],
  }];
  const newModels: ExportModel[] = [{
    namespaced: "openai/gpt-5.6-sol",
    provider: "openai",
    id: "gpt-5.6-sol",
    contextWindow: 922_000,
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
  }];

  let root: string;
  let home: string;
  let store: IntegrationStateStore;
  let configPath: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ocx-mcode-auto-sync-"));
    home = join(root, "home");
    store = createIntegrationStateStore(join(root, "state", "integrations"));
    const spec = INTEGRATION_CLIENTS.mcode;
    mkdirSync(spec.detectDir(env, home), { recursive: true });
    configPath = spec.configPath(env, home);
    mkdirSync(dirname(configPath), { recursive: true });
  });

  afterEach(() => {
    removeTreeWithRetry(root);
  });

  function input(models: readonly ExportModel[] | (() => Promise<readonly ExportModel[]>)) {
    return { clientId: "mcode" as const, models, config, port: 10100, env, home, store };
  }

  test("updates context and the full max/ultra effort ladder through the real writer", async () => {
    writeFileSync(configPath, "theme: dark\n");
    const applied = applyIntegration(input(oldModels));
    expect(applied.ok).toBe(true);

    const refreshed = await refreshOwnedIntegration(input(newModels));
    expect(refreshed).toEqual({ client: "mcode", ok: true, changed: true });

    const document = Bun.YAML.parse(readFileSync(configPath, "utf8")) as {
      custom_provider: { opencodex: { models: Record<string, unknown> } };
    };
    expect(document.custom_provider.opencodex.models["openai/gpt-5.6-sol"]).toEqual({
      limit: { context: 922_000 },
      thinking: { effortOptions: ["low", "medium", "high", "xhigh", "max", "ultra"] },
    });
    expect(document).toMatchObject({ theme: "dark" });
    expect(store.listOperations("mcode").map(row => row.kind)).toEqual(["refresh", "apply"]);
  });

  test("does nothing and never loads the catalog when no ownership record exists", async () => {
    const before = [
      "custom_provider:",
      "  opencodex:",
      "    name: User-owned OpenCodex block",
      "    models: {}",
      "",
    ].join("\n");
    writeFileSync(configPath, before);

    let catalogLoads = 0;
    expect(await refreshOwnedIntegration(input(async () => {
      catalogLoads += 1;
      return newModels;
    }))).toBeNull();
    expect(catalogLoads).toBe(0);
    expect(readFileSync(configPath, "utf8")).toBe(before);
    expect(store.listOperations("mcode")).toHaveLength(0);
  });

  test("retains recovery details when refresh bookkeeping and compensation both fail", async () => {
    expect(applyIntegration(input(oldModels)).ok).toBe(true);
    const io = store.io();
    let writes = 0;
    const result = await refreshOwnedIntegration({ ...input(newModels), io: {
      ...io,
      writeText(path, text) {
        if (path === configPath && ++writes > 1) throw new Error("synthetic rollback failure");
        io.writeText(path, text);
      },
      putRecord() { throw new Error("synthetic ownership failure"); },
    } });
    expect(result).toMatchObject({ client: "mcode", ok: false, refusalReason: "write_failed", residual: true });
    expect(result?.snapshotPath).toBeString();
    expect(result?.reason).toContain("could not be rolled back");
  });

  test("refuses a foreign edit without changing bytes or appending a journal row", async () => {
    expect(applyIntegration(input(oldModels)).ok).toBe(true);
    const recordBefore = JSON.stringify(store.readRecords().mcode);
    const edited = readFileSync(configPath, "utf8").replace("context: 272000", "context: 123456");
    expect(edited).not.toBe(readFileSync(configPath, "utf8"));
    writeFileSync(configPath, edited);

    const outcome = await refreshOwnedIntegration(input(newModels));
    expect(outcome?.ok).toBe(false);
    expect(outcome?.reason).toContain("changed after opencodex wrote it");
    expect(readFileSync(configPath, "utf8")).toBe(edited);
    expect(JSON.stringify(store.readRecords().mcode)).toBe(recordBefore);
    expect(store.listOperations("mcode").map(row => row.kind)).toEqual(["apply"]);
  });

  test("refuses whole-file YAML drift even when the owned block itself is intact", async () => {
    expect(applyIntegration(input(oldModels)).ok).toBe(true);
    const recordBefore = JSON.stringify(store.readRecords().mcode);
    const edited = `# user comment\n${readFileSync(configPath, "utf8")}`;
    writeFileSync(configPath, edited);

    const outcome = await refreshOwnedIntegration(input(newModels));
    expect(outcome?.ok).toBe(false);
    expect(outcome?.reason).toContain("changed after opencodex wrote it");
    expect(readFileSync(configPath, "utf8")).toBe(edited);
    expect(JSON.stringify(store.readRecords().mcode)).toBe(recordBefore);
    expect(store.listOperations("mcode").map(row => row.kind)).toEqual(["apply"]);
  });

  test("does not recreate a managed block the user removed", async () => {
    expect(applyIntegration(input(oldModels)).ok).toBe(true);
    writeFileSync(configPath, "theme: dark\n");

    const outcome = await refreshOwnedIntegration(input(newModels));
    expect(outcome).toEqual({
      client: "mcode",
      ok: true,
      changed: false,
      reason: "managed block is absent; refresh did not reconnect it",
    });
    expect(readFileSync(configPath, "utf8")).toBe("theme: dark\n");
    expect(store.listOperations("mcode").map(row => row.kind)).toEqual(["apply"]);
  });

  test("is a no-op when the owned block already matches the catalog", async () => {
    expect(applyIntegration(input(newModels)).ok).toBe(true);

    expect(await refreshOwnedIntegration(input(newModels)))
      .toEqual({ client: "mcode", ok: true, changed: false });
    expect(store.listOperations("mcode").map(row => row.kind)).toEqual(["apply"]);
  });

  test("leaves a removed MCode alone without recreating its home or reporting a failure", async () => {
    expect(applyIntegration(input(oldModels)).ok).toBe(true);
    removeTreeWithRetry(INTEGRATION_CLIENTS.mcode.detectDir(env, home));

    expect(await refreshOwnedIntegration(input(newModels))).toBeNull();
    expect(store.readRecords().mcode?.clientId).toBe("mcode");
    expect(existsSync(INTEGRATION_CLIENTS.mcode.detectDir(env, home))).toBe(false);
    expect(store.listOperations("mcode").map(row => row.kind)).toEqual(["apply"]);
  });

  test("serializes a CLI refresh racing a server disable across the process boundary", async () => {
    expect(applyIntegration(input(oldModels)).ok).toBe(true);
    const before = readFileSync(configPath, "utf8");
    const recordBefore = JSON.stringify(store.readRecords().mcode);

    let held = false;
    let acquisitions = 0;
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    let observeFirst!: () => void;
    let observeSecond!: () => void;
    let observeWaiter!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
    const firstAcquired = new Promise<void>(resolve => { observeFirst = resolve; });
    const secondAcquired = new Promise<void>(resolve => { observeSecond = resolve; });
    const waiterBlocked = new Promise<void>(resolve => { observeWaiter = resolve; });
    const released: Array<() => void> = [];
    const lockSeams: IntegrationWriterLockSeams = {
      writeFile: async () => {
        if (held) throw Object.assign(new Error("contended"), { code: "EEXIST" });
        held = true;
        acquisitions += 1;
        if (acquisitions === 1) {
          observeFirst();
          await firstGate;
        } else if (acquisitions === 2) {
          observeSecond();
          await secondGate;
        }
      },
      removeFile: async () => {
        held = false;
        for (const release of released.splice(0)) release();
      },
      now: () => 0,
      delay: async () => {
        observeWaiter();
        await new Promise<void>(resolve => { released.push(resolve); });
      },
      pid: 22,
    };

    // These calls model separate processes: owned refresh has the CLI's in-memory
    // flight map, while the direct coordinated disable has the server's map.
    const refresh = refreshOwnedIntegration(input(newModels), { lockSeams });
    await firstAcquired;
    const disable = disableIntegrationCoordinated(input(newModels), { lockSeams });
    await waiterBlocked;

    // The contender cannot observe or create a half-committed transaction.
    expect(readFileSync(configPath, "utf8")).toBe(before);
    expect(JSON.stringify(store.readRecords().mcode)).toBe(recordBefore);
    expect(store.listOperations("mcode").map(row => row.kind)).toEqual(["apply"]);

    releaseFirst();
    await secondAcquired;
    expect(await refresh).toEqual({ client: "mcode", ok: true, changed: true });
    const refreshed = Bun.YAML.parse(readFileSync(configPath, "utf8")) as {
      custom_provider: { opencodex: { models: Record<string, unknown> } };
    };
    expect(refreshed.custom_provider.opencodex.models["openai/gpt-5.6-sol"]).toEqual({
      limit: { context: 922_000 },
      thinking: { effortOptions: ["low", "medium", "high", "xhigh", "max", "ultra"] },
    });
    expect(store.readRecords().mcode).toBeDefined();
    expect(store.listOperations("mcode").map(row => row.kind)).toEqual(["refresh", "apply"]);

    releaseSecond();
    expect((await disable).ok).toBe(true);
    expect(store.readRecords().mcode).toBeUndefined();
    expect(store.listOperations("mcode").map(row => row.kind)).toEqual(["disable", "refresh", "apply"]);
    const finalDocument = Bun.YAML.parse(readFileSync(configPath, "utf8")) as {
      custom_provider?: { opencodex?: unknown };
    };
    expect(finalDocument.custom_provider?.opencodex).toBeUndefined();
  });
});

describe("owned Pi/Aside catalogs follow filtered model selections", () => {
  const clients = ["pi", "aside"] as const;
  const env: NodeJS.ProcessEnv = {};
  const config = {
    port: 10100,
    hostname: "127.0.0.1",
    defaultProvider: "mock",
    providers: { mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1/v1" } },
  } as OcxConfig;
  const oldModels: ExportModel[] = [
    { namespaced: "mock/visible", provider: "mock", id: "visible", contextWindow: 128_000 },
    { namespaced: "mock/hidden", provider: "mock", id: "hidden", contextWindow: 64_000 },
  ];
  const filteredModels = oldModels.slice(0, 1);
  const sibling = { baseUrl: "http://user.invalid/v1", models: [{ id: "personal" }] };
  let root: string;
  let home: string;
  let store: IntegrationStateStore;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ocx-owned-catalog-refresh-"));
    home = join(root, "home");
    store = createIntegrationStateStore(join(root, "state", "integrations"));
    mkdirSync(join(home, ".aside"), { recursive: true });
    writeFileSync(join(home, ".aside", "accounts.json"), JSON.stringify({ currentAccountId: 0 }));
    for (const client of clients) {
      mkdirSync(INTEGRATION_CLIENTS[client].detectDir(env, home), { recursive: true });
      mkdirSync(dirname(INTEGRATION_CLIENTS[client].configPath(env, home)), { recursive: true });
      writeFileSync(INTEGRATION_CLIENTS[client].configPath(env, home), JSON.stringify({
        theme: "dark", providers: { personal: sibling },
      }));
    }
  });

  afterEach(() => {
    removeTreeWithRetry(root);
  });

  function input(models: readonly ExportModel[] | (() => Promise<readonly ExportModel[]>)) {
    return { models, config, port: 10100, env, home, store };
  }

  function document(client: typeof clients[number]) {
    return JSON.parse(readFileSync(INTEGRATION_CLIENTS[client].configPath(env, home), "utf8")) as {
      theme: string;
      providers: {
        personal: typeof sibling;
        opencodex?: { baseUrl: string; api: string; apiKey: string; models: Array<{ id: string }> };
      };
    };
  }

  test("refreshes both owned catalogs from one lazy load and preserves unrelated settings", async () => {
    for (const clientId of clients) {
      expect(applyIntegration({ ...input(oldModels), clientId }).ok).toBe(true);
      expect(document(clientId).providers.opencodex?.models.map(model => model.id))
        .toEqual(["mock/hidden", "mock/visible"]);
    }
    let loads = 0;
    const outcomes = await refreshOwnedCatalogIntegrations(input(async () => {
      loads += 1;
      return filteredModels;
    }));
    expect(outcomes).toEqual(clients.map(client => ({ client, ok: true, changed: true, ...(client === "aside" ? { profileId: 0 } : {}) })));
    expect(loads).toBe(1);
    for (const client of clients) {
      expect(document(client)).toMatchObject({ theme: "dark", providers: { personal: sibling } });
      expect(document(client).providers.opencodex).toMatchObject({
        baseUrl: "http://127.0.0.1:10100/v1", api: "openai-completions", apiKey: "opencodex-loopback",
      });
      expect(document(client).providers.opencodex?.models.map(model => model.id)).toEqual(["mock/visible"]);
      expect(store.listOperations(client).map(row => row.kind)).toEqual(["refresh", "apply"]);
    }
  });

  test("never loads or writes unowned manual catalogs", async () => {
    const before = JSON.stringify({ providers: { personal: sibling, opencodex: { models: [{ id: "manual" }] } } });
    for (const client of clients) writeFileSync(INTEGRATION_CLIENTS[client].configPath(env, home), before);
    let loads = 0;
    const outcomes = await refreshOwnedCatalogIntegrations(input(async () => {
      loads += 1;
      return filteredModels;
    }));
    expect(outcomes).toEqual([]);
    expect(loads).toBe(0);
    for (const client of clients) {
      expect(readFileSync(INTEGRATION_CLIENTS[client].configPath(env, home), "utf8")).toBe(before);
    }
    expect(store.readRecords()).toEqual({});
    expect(store.listOperations()).toEqual([]);
    expect(existsSync(store.root)).toBe(false);
  });

  test.each(clients)("does not reconnect a removed %s block", async clientId => {
    expect(applyIntegration({ ...input(oldModels), clientId }).ok).toBe(true);
    const recordBefore = store.readRecords()[clientId];
    const before = JSON.stringify({ theme: "dark", providers: { personal: sibling } });
    const path = INTEGRATION_CLIENTS[clientId].configPath(env, home);
    writeFileSync(path, before);
    expect(await refreshOwnedCatalogIntegrations(input(filteredModels))).toEqual([{
      client: clientId, ok: true, changed: false,
      ...(clientId === "aside" ? { profileId: 0 } : {}),
      reason: "managed block is absent; refresh did not reconnect it",
    }]);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(store.readRecords()[clientId]).toEqual(recordBefore);
    expect(store.listOperations(clientId).map(row => row.kind)).toEqual(["apply"]);
  });

  test.each(clients)("does not recreate an uninstalled %s client", async clientId => {
    expect(applyIntegration({ ...input(oldModels), clientId }).ok).toBe(true);
    const recordBefore = store.readRecords()[clientId];
    const detectDir = INTEGRATION_CLIENTS[clientId].detectDir(env, home);
    removeTreeWithRetry(detectDir);
    const outcomes = await refreshOwnedCatalogIntegrations(input(filteredModels));
    // A removed file client is left alone, not reported: a warning on every model toggle
    // for a client the user uninstalled is noise. Aside keeps its per-profile report.
    if (clientId === "pi") expect(outcomes).toEqual([]);
    else {
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]).toMatchObject({ client: clientId, ok: false });
      expect(outcomes[0]?.reason).toContain(`${clientId} is not installed`);
    }
    expect(existsSync(detectDir)).toBe(false);
    expect(store.readRecords()[clientId]).toEqual(recordBefore);
    expect(store.listOperations(clientId).map(row => row.kind)).toEqual(["apply"]);
  });

  test.each(clients)("preserves a drifted %s provider and its ownership record", async clientId => {
    expect(applyIntegration({ ...input(oldModels), clientId }).ok).toBe(true);
    const recordBefore = store.readRecords()[clientId];
    const edited = document(clientId);
    edited.providers.opencodex!.baseUrl = "http://user-edited.invalid/v1";
    const before = JSON.stringify(edited);
    const path = INTEGRATION_CLIENTS[clientId].configPath(env, home);
    writeFileSync(path, before);
    const outcomes = await refreshOwnedCatalogIntegrations(input(filteredModels));
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ client: clientId, ok: false });
    expect(outcomes[0]?.reason).toContain("changed after opencodex wrote it");
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(store.readRecords()[clientId]).toEqual(recordBefore);
    expect(store.listOperations(clientId).map(row => row.kind)).toEqual(["apply"]);
  });

  test("a thrown Pi filesystem error does not prevent the owned Aside refresh", async () => {
    for (const clientId of clients) expect(applyIntegration({ ...input(oldModels), clientId }).ok).toBe(true);
    const path = INTEGRATION_CLIENTS.pi.configPath(env, home);
    const before = readFileSync(path, "utf8");
    const recordBefore = store.readRecords().pi;
    const io = store.io();
    const outcomes = await refreshOwnedCatalogIntegrations({
      ...input(filteredModels),
      io: { ...io, statKind: candidate => {
        if (candidate === path) throw new Error("synthetic Pi stat failure");
        return io.statKind(candidate);
      } },
    });
    expect(outcomes).toEqual([
      { client: "pi", ok: false, reason: "synthetic Pi stat failure" },
      { client: "aside", profileId: 0, ok: true, changed: true },
    ]);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(store.readRecords().pi).toEqual(recordBefore);
    expect(store.listOperations("pi").map(row => row.kind)).toEqual(["apply"]);
    expect(document("aside").providers.opencodex?.models.map(model => model.id)).toEqual(["mock/visible"]);
    expect(store.listOperations("aside").map(row => row.kind)).toEqual(["refresh", "apply"]);
  });

  test.each(clients)("overlapping %s selections report busy and a later retry applies the new roster", async clientId => {
    expect(applyIntegration({ ...input(oldModels), clientId }).ok).toBe(true);
    const nextModels = oldModels.slice(1);
    let release!: () => void;
    let observeFirst!: () => void;
    let observeSecond!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { observeFirst = resolve; });
    const contended = new Promise<void>(resolve => { observeSecond = resolve; });
    setIntegrationMutationFlightTestHook(async operation => {
      observeFirst();
      await gate;
      return operation();
    });
    const first = refreshOwnedCatalogIntegrations(input(filteredModels), [clientId]);
    let second: ReturnType<typeof refreshOwnedCatalogIntegrations> | undefined;
    try {
      await started;
      second = refreshOwnedCatalogIntegrations({
        ...input(nextModels),
        io: { ...store.io(), now: () => { observeSecond(); return Date.now(); } },
      }, [clientId]);
      await contended;
      release();
      expect(await first).toEqual([{ client: clientId, ok: true, changed: true, ...(clientId === "aside" ? { profileId: 0 } : {}) }]);
      expect(await second).toEqual([{ client: clientId, ok: false, reason: "integration_mutation_busy" }]);
      expect(document(clientId).providers.opencodex?.models.map(model => model.id)).toEqual(["mock/visible"]);
      expect(store.listOperations(clientId).map(row => row.kind)).toEqual(["refresh", "apply"]);
    } finally {
      release();
      await Promise.allSettled([first, ...(second ? [second] : [])]);
      setIntegrationMutationFlightTestHook(null);
    }
    expect(await refreshOwnedCatalogIntegrations(input(nextModels), [clientId]))
      .toEqual([{ client: clientId, ok: true, changed: true, ...(clientId === "aside" ? { profileId: 0 } : {}) }]);
    expect(document(clientId).providers.opencodex?.models.map(model => model.id)).toEqual(["mock/hidden"]);
    expect(store.listOperations(clientId).map(row => row.kind)).toEqual(["refresh", "refresh", "apply"]);
  });
});

test("the direct ocx sync command refreshes owned clients including OpenCode and Kilo and server-owned Aside", async () => {
  const src = await Bun.file(new URL("../../src/cli/sync-command.ts", import.meta.url)).text();
  const start = src.indexOf("export async function runSyncCommand");
  const command = src.slice(start, src.indexOf("async function handleConnectedSyncCatalogWrite", start));
  expect(command).toContain("refreshOwnedCatalogIntegrations");
  // Command Code joined this fan-out with its integration: a sync must refresh its
  // provider block too, or the client keeps a stale catalog until the next apply.
  expect(command).toContain('catalogRefreshClientIds("cliSync")');
  expect(catalogRefreshClientIds("cliSync")).toEqual(["mcode", "raycast", "omo", "cline", "commandcode", "dsh", "droid", "opencode", "kilo", "qoder", "qoder-cn", "workbuddy", "workbuddy-ai", "hermes", "t3code", "github-copilot-app", "github-copilot", "gemini-cli"]);
  // #8287: Pi's nested selectors are proven by the serving proxy, so its refresh is server-owned
  // like Aside's and never runs through the local fan-out.
  expect(command).toContain("refreshPiThroughServer");
  expect(command).toContain("refreshAsideProfilesThroughServer");
  expect(command.indexOf("syncModelsToCodex")).toBeLessThan(command.indexOf("refreshOwnedCatalogIntegrations"));
  expect(command).toContain('synced.status !== "refused"');
});

test("server startup owns Raycast refresh; ensure does not reuse a saved-config snapshot", async () => {
  const src = await Bun.file(new URL("../../src/cli/index.ts", import.meta.url)).text();
  const start = src.slice(src.indexOf("async function handleStart"), src.indexOf("function detachedStartEnvironment"));
  const ensure = src.slice(src.indexOf("async function handleEnsure"), src.indexOf("async function handleTrayProxyStart"));
  expect(src).toContain("refreshOwnedCatalogIntegrations");
  expect(src).toContain('}, ["raycast"]);');
  expect(start).toContain("await refreshOwnedRaycastCatalog(config, port)");
  expect(ensure).not.toContain("await refreshOwnedRaycastCatalog(");
  expect(src).not.toContain("refreshAllOwnedIntegrations");
});

test("already-running ensure leaves Raycast untouched when saved host and listener policy diverge", async () => {
  // Exercise the actual command body with external effects injected. Importing
  // index.ts directly starts CLI dispatch, so isolate only handleEnsure here.
  const src = await Bun.file(new URL("../../src/cli/index.ts", import.meta.url)).text();
  const command = src.slice(src.indexOf("async function handleEnsure"), src.indexOf("async function handleTrayProxyStart"));
  const executable = new Bun.Transpiler({ loader: "ts" }).transformSync(command);
  const root = mkdtempSync(join(tmpdir(), "ocx-ensure-raycast-divergence-"));
  const configPath = join(root, "providers.yaml");
  const original = "providers:\n  - id: opencodex\n    base_url: http://127.0.0.1:10237/v1\n";
  writeFileSync(configPath, original);
  const savedConfig = {
    port: 10100, hostname: "192.0.2.40", providers: {}, defaultProvider: "mock",
    unauthenticatedLoopbackListener: { enabled: true, port: 10999 },
  } as OcxConfig;
  let refreshCalls = 0;
  const live = { hostname: "127.0.0.1", port: 10237, pid: null, source: "config" } as const;
  const events: string[] = [];
  const deps = {
    findProxyOwnerBeforeJournalRecovery: async () => ({ live }),
    // This legacy listener has no runtime record. Exercise baseline discovery on the observed endpoint.
    discoverRuntimeCapabilities: async (target: typeof live) => {
      expect(target).toBe(live);
      const result = await discoverRuntimeCapabilities(target, { readRuntime: () => null });
      events.push("discovered");
      return result;
    },
    // Cross-home ownership: this harness models a lone owner, so nothing marks it a sibling.
    markLiveHomeSibling: async () => false,
    siblingOfLivePort: () => null,
    loadConfig: () => savedConfig,
    codexAutoStartEnabled: () => true,
    syncModelsToCodex: async () => { events.push("sync"); return { status: "skipped" }; },
    // handleEnsure reports a skipped sync through this helper (the hub gate and the Codex
    // toggle produce different sentences). This harness supplies every free identifier the
    // extracted body reads, so it supplies that one too.
    startupLeftCodexNativeLine: () => "",
    refreshOwnedRaycastCatalog: async () => {
      refreshCalls += 1;
      writeFileSync(configPath, "wrong saved destination");
    },
    injectSystemEnv: async () => ({ injected: true }),
    systemEnvConfigured: () => true,
    reportShellHookFailure: () => {},
    reconcileShellHook: () => ({ state: "installed" }),
    reconcileEnsureDesiredIntegrations: async () => {},
    console: { log: () => {}, error: () => {} },
  };
  try {
    const ensure = new Function(...Object.keys(deps), `${executable}; return handleEnsure;`)(...Object.values(deps)) as () => Promise<boolean>;
    expect(await ensure()).toBe(true);
    expect(events).toEqual(["discovered", "sync"]);
    expect(refreshCalls).toBe(0);
    expect(readFileSync(configPath, "utf8")).toBe(original);
  } finally {
    removeTreeWithRetry(root);
  }
});

test("identical explicit mutation keys join but cannot swallow a different apply or disable", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let refreshRuns = 0;
  const first = runIntegrationMutationFlight("mcode", "refresh", () => 1_000, async () => {
    refreshRuns += 1;
    await gate;
    return "refreshed";
  });
  const joined = runIntegrationMutationFlight("mcode", "refresh", () => 1_001, async () => {
    refreshRuns += 1;
    return "should-not-run";
  });

  await expect(runIntegrationMutationFlight("mcode", "apply", () => 1_002, async () => "applied"))
    .rejects.toBeInstanceOf(IntegrationMutationBusyError);
  await expect(runIntegrationMutationFlight("mcode", "disable", () => 1_003, async () => "disabled"))
    .rejects.toBeInstanceOf(IntegrationMutationBusyError);

  release();
  expect(await first).toBe("refreshed");
  expect(await joined).toBe("refreshed");
  expect(refreshRuns).toBe(1);
});
