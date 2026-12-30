import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as changeRecord from "../../src/codex/change-record";
import * as entitlements from "../../src/codex/model-entitlements";
import * as managementConvergence from "../../src/codex/management-convergence";
import {
  catalogAutoRefreshTickCountForTests,
  resetCatalogAutoRefreshForTests,
  runCatalogAutoRefreshTickForTests,
} from "../../src/codex/catalog-auto-refresh";
import { clearModelCache } from "../../src/codex/model-cache";
import * as siblingStart from "../../src/codex/sibling-start";
import * as managementShared from "../../src/server/management/model-discovery";
import { getConfigPath, getDefaultConfig } from "../../src/config";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const realFetchAllModels = managementShared.fetchAllModels;

const COMMITTED_CATALOG_ONLY = {
  kind: "catalog-only",
  changed: false,
  catalogRefresh: { status: "committed", changed: false, degraded: false, notices: [] },
} as never;

type TreeSnapshot =
  | { readonly kind: "missing" }
  | { readonly kind: "file"; readonly bytes: string }
  | { readonly kind: "directory"; readonly entries: Readonly<Record<string, TreeSnapshot>> };

function snapshotTree(path: string): TreeSnapshot {
  if (!existsSync(path)) return { kind: "missing" };
  const stat = lstatSync(path);
  if (stat.isFile()) return { kind: "file", bytes: readFileSync(path).toString("base64") };
  if (!stat.isDirectory()) throw new Error("unexpected test fixture entry");
  const entries: Record<string, TreeSnapshot> = {};
  for (const name of readdirSync(path)) entries[name] = snapshotTree(join(path, name));
  return { kind: "directory", entries };
}

let previousOpenCodexHome: string | undefined;
let previousCodexHome: string | undefined;
let openCodexHome = "";
let codexHome = "";
let fetchAllModelsSpy: ReturnType<typeof spyOn>;
let nativeRosterSpy: ReturnType<typeof spyOn>;
let convergenceSpy: ReturnType<typeof spyOn>;
let siblingSpy: ReturnType<typeof spyOn>;
let previousFetch: typeof fetch;

function writeConfig(overrides: Partial<OcxConfig> = {}): void {
  const defaults = getDefaultConfig();
  const config: OcxConfig = {
    ...defaults,
    ...overrides,
    runtimeRole: overrides.runtimeRole ?? "standalone",
    clientIntegrations: {
      ...defaults.clientIntegrations,
      codex: false,
      ...overrides.clientIntegrations,
    },
    defaultProvider: "fixture-provider",
    providers: {
      "fixture-provider": {
        adapter: "openai-chat",
        baseUrl: "https://fixture.invalid/v1",
        apiKey: "fixture-key",
        models: ["old-model"],
        ...(overrides.providers?.["fixture-provider"] ?? {}),
      },
    },
  };
  writeFileSync(getConfigPath(), JSON.stringify(config), "utf8");
}

beforeEach(() => {
  previousOpenCodexHome = process.env.OPENCODEX_HOME;
  previousCodexHome = process.env.CODEX_HOME;
  openCodexHome = mkdtempSync(join(tmpdir(), "ocx-own-model-refresh-"));
  codexHome = join(openCodexHome, "codex-home-that-must-stay-absent");
  process.env.OPENCODEX_HOME = openCodexHome;
  process.env.CODEX_HOME = codexHome;
  previousFetch = globalThis.fetch;
  writeConfig();
  resetCatalogAutoRefreshForTests();

  fetchAllModelsSpy = spyOn(managementShared, "fetchAllModels").mockResolvedValue([
    { provider: "fixture-provider", id: "new-model" },
  ] as never);
  nativeRosterSpy = spyOn(entitlements, "discoverCodexNativeRoster").mockResolvedValue("unavailable");
  convergenceSpy = spyOn(managementConvergence, "createManagementConvergeCodex")
    .mockImplementation(() => async () => COMMITTED_CATALOG_ONLY);
  siblingSpy = spyOn(siblingStart, "siblingOfLivePort").mockReturnValue(null);
});

afterEach(() => {
  resetCatalogAutoRefreshForTests();
  siblingSpy.mockRestore();
  convergenceSpy.mockRestore();
  nativeRosterSpy.mockRestore();
  fetchAllModelsSpy.mockRestore();
  if (previousOpenCodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousOpenCodexHome;
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  removeTreeWithRetry(openCodexHome);
  globalThis.fetch = previousFetch;
  clearModelCache("fixture-provider");
  openCodexHome = "";
  codexHome = "";
});

test("an unmanaged tick uses the shared own-model path and leaves an absent CODEX_HOME untouched", async () => {
  const before = snapshotTree(codexHome);
  const info = spyOn(console, "info").mockImplementation(() => {});
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await runCatalogAutoRefreshTickForTests();

    expect(fetchAllModelsSpy).toHaveBeenCalledTimes(1);
    expect(convergenceSpy).not.toHaveBeenCalled();
    expect(nativeRosterSpy).not.toHaveBeenCalled();
    expect(snapshotTree(codexHome)).toEqual(before);
    expect(info).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  } finally {
    info.mockRestore();
    warn.mockRestore();
  }
});

test("the real shared discovery path admits arrivals without probing or writing CODEX_HOME", async () => {
  writeConfig({
    modelDiscovery: {
      knownModels: {
        "fixture-provider": { ids: ["old-model"], removed: [], updatedAt: "2026-01-01T00:00:00Z" },
      },
    },
    providers: {
      "fixture-provider": {
        adapter: "openai-chat",
        baseUrl: "https://fixture.invalid/v1",
        apiKey: "fixture-key",
        models: ["old-model"],
        selectedModels: ["old-model"],
        newModelPolicy: "admit",
      },
    },
  });
  clearModelCache("fixture-provider");
  let requests = 0;
  const fixtureFetch = (async (input, init) => {
    requests += 1;
    expect(String(input)).toBe("https://fixture.invalid/v1/models");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-key");
    return Response.json({ data: [{ id: "old-model" }, { id: "new-model" }] });
  }) as typeof fetch;
  fetchAllModelsSpy.mockImplementation((config, options) => realFetchAllModels({
    ...config,
    providers: {
      ...config.providers,
      "fixture-provider": { ...config.providers["fixture-provider"]!, fetch: fixtureFetch },
    },
  }, options));
  const beforeCodexHome = snapshotTree(codexHome);

  await runCatalogAutoRefreshTickForTests();

  const persisted = JSON.parse(readFileSync(getConfigPath(), "utf8")) as OcxConfig;
  expect(fetchAllModelsSpy).toHaveBeenCalledTimes(1);
  expect(requests).toBe(1);
  expect(persisted.providers["fixture-provider"]?.selectedModels).toEqual(["old-model", "new-model"]);
  expect(snapshotTree(codexHome)).toEqual(beforeCodexHome);
  expect(nativeRosterSpy).not.toHaveBeenCalled();

  const stableConfigBytes = readFileSync(getConfigPath(), "utf8");
  await runCatalogAutoRefreshTickForTests();
  expect(requests).toBe(1);
  expect(readFileSync(getConfigPath(), "utf8")).toBe(stableConfigBytes);
  expect(snapshotTree(codexHome)).toEqual(beforeCodexHome);
});

test("explicit enabled:true keeps the existing unmanaged Codex convergence, which gathers models itself", async () => {
  writeConfig({ catalogAutoRefresh: { enabled: true, intervalMinutes: 60 } });

  await runCatalogAutoRefreshTickForTests();

  expect(fetchAllModelsSpy).not.toHaveBeenCalled();
  expect(convergenceSpy).toHaveBeenCalledTimes(1);
});

test("a sibling and a connected client that opted in still converge as before", async () => {
  siblingSpy.mockReturnValue(43123);
  writeConfig({ catalogAutoRefresh: { enabled: true, intervalMinutes: 60 } });
  await runCatalogAutoRefreshTickForTests();
  expect(convergenceSpy).toHaveBeenCalledTimes(1);

  siblingSpy.mockReturnValue(null);
  writeConfig({ runtimeRole: "client", catalogAutoRefresh: { enabled: true, intervalMinutes: 60 } });
  await runCatalogAutoRefreshTickForTests();
  expect(convergenceSpy).toHaveBeenCalledTimes(2);
  expect(fetchAllModelsSpy).not.toHaveBeenCalled();
});

test("a connected client that manages Codex keeps its default refresh", async () => {
  writeConfig({ runtimeRole: "client", clientIntegrations: { codex: true } });
  await runCatalogAutoRefreshTickForTests();
  expect(convergenceSpy).toHaveBeenCalledTimes(1);
  expect(fetchAllModelsSpy).not.toHaveBeenCalled();
});

test.each([
  ["disabled", { enabled: false, intervalMinutes: 60 }],
  ["dormant", { enabled: true, intervalMinutes: 0 }],
] as const)("an unmanaged %s setting performs no provider or Codex work", async (_name, catalogAutoRefresh) => {
  writeConfig({ catalogAutoRefresh });
  const before = snapshotTree(codexHome);

  await runCatalogAutoRefreshTickForTests();

  expect(fetchAllModelsSpy).not.toHaveBeenCalled();
  expect(convergenceSpy).not.toHaveBeenCalled();
  expect(nativeRosterSpy).not.toHaveBeenCalled();
  expect(catalogAutoRefreshTickCountForTests()).toBe(0);
  expect(snapshotTree(codexHome)).toEqual(before);
});

test("a sibling and a connected client never run own-provider discovery", async () => {
  siblingSpy.mockReturnValue(43123);
  await runCatalogAutoRefreshTickForTests();
  expect(fetchAllModelsSpy).not.toHaveBeenCalled();

  siblingSpy.mockReturnValue(null);
  writeConfig({ runtimeRole: "client" });
  await runCatalogAutoRefreshTickForTests();
  expect(fetchAllModelsSpy).not.toHaveBeenCalled();
  expect(convergenceSpy).not.toHaveBeenCalled();
  expect(nativeRosterSpy).not.toHaveBeenCalled();
});

test("an own-model failure keeps the last known state and emits no private discovery details", async () => {
  fetchAllModelsSpy.mockRejectedValue(new Error("fixture-provider/new-model/private-path/account"));
  const before = snapshotTree(codexHome);
  const logs: unknown[][] = [];
  const info = spyOn(console, "info").mockImplementation((...args) => logs.push(args));
  const warn = spyOn(console, "warn").mockImplementation((...args) => logs.push(args));
  try {
    await runCatalogAutoRefreshTickForTests();

    expect(snapshotTree(codexHome)).toEqual(before);
    expect(logs).toEqual([]);
  } finally {
    info.mockRestore();
    warn.mockRestore();
  }
});

test("a stopped generation cannot publish an own-model refresh after its await", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  fetchAllModelsSpy.mockImplementation(async () => {
    await held;
    return [{ provider: "fixture-provider", id: "late-model" }] as never;
  });
  const pending = runCatalogAutoRefreshTickForTests();
  await Promise.resolve();
  resetCatalogAutoRefreshForTests();
  release();
  await pending;

  expect(convergenceSpy).not.toHaveBeenCalled();
  expect(snapshotTree(codexHome)).toEqual({ kind: "missing" });
});

test("an unclear Codex interruption stops the catalog, and not the refresh of our own provider models", async () => {
  const skip = spyOn(changeRecord, "automaticCodexWriteSkip")
    .mockReturnValue({ success: true, status: "skipped", skippedReason: "recovery-pending", message: "interrupted" });
  try {
    await runCatalogAutoRefreshTickForTests();
    expect(fetchAllModelsSpy).toHaveBeenCalledTimes(1);
    writeConfig({ catalogAutoRefresh: { enabled: true } });
    await runCatalogAutoRefreshTickForTests();
    expect(convergenceSpy).not.toHaveBeenCalled();
    skip.mockReturnValue(null);
    await runCatalogAutoRefreshTickForTests();
    expect(convergenceSpy).toHaveBeenCalled();
  } finally { skip.mockRestore(); }
});
