import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resetCatalogAutoRefreshForTests,
  runCatalogAutoRefreshTickForTests,
} from "../../src/codex/catalog-auto-refresh";
import { clearGatherRoutedModelsInflight, gatherRoutedModels, gatherRoutedModelsForCatalogGather } from "../../src/codex/catalog/routed-gather";
import { clearModelCache } from "../../src/codex/model-cache";
import { getConfigPath, getDefaultConfig } from "../../src/config";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const PROVIDER = "fixture-provider";
const OLD_MODEL = "old-model";
const NEW_MODEL = "late-model";

let previousHome: string | undefined;
let previousOpenCodexHome: string | undefined;
let previousCodexHome: string | undefined;
let testHome = "";
let openCodexHome = "";
let codexHome = "";
let upstream: ReturnType<typeof Bun.serve> | undefined;

function writeConfig(baseUrl: string, withCombo = false): void {
  const defaults = getDefaultConfig();
  const config: OcxConfig = {
    ...defaults,
    runtimeRole: "standalone",
    defaultProvider: PROVIDER,
    clientIntegrations: { ...defaults.clientIntegrations, codex: false },
    modelDiscovery: {
      knownModels: {
        [PROVIDER]: { ids: [OLD_MODEL], removed: [], updatedAt: "2026-01-01T00:00:00Z" },
      },
    },
    providers: {
      [PROVIDER]: {
        adapter: "openai-chat",
        baseUrl,
        allowPrivateNetwork: true,
        apiKey: "fixture-key",
        models: [OLD_MODEL],
        selectedModels: [OLD_MODEL],
        newModelPolicy: "admit",
      },
    },
    ...(withCombo ? {
      combos: {
        fixture: { strategy: "failover", targets: [{ provider: PROVIDER, model: OLD_MODEL }] },
      },
    } : {}),
  };
  writeFileSync(getConfigPath(), JSON.stringify(config), "utf8");
}

beforeEach(() => {
  previousHome = process.env.HOME;
  previousOpenCodexHome = process.env.OPENCODEX_HOME;
  previousCodexHome = process.env.CODEX_HOME;
  testHome = mkdtempSync(join(tmpdir(), "ocx-auto-refresh-real-"));
  openCodexHome = join(testHome, "opencodex");
  codexHome = join(testHome, "codex");
  mkdirSync(openCodexHome, { recursive: true });
  process.env.HOME = testHome;
  process.env.OPENCODEX_HOME = openCodexHome;
  process.env.CODEX_HOME = codexHome;
  resetCatalogAutoRefreshForTests();
  clearModelCache(PROVIDER);
  clearGatherRoutedModelsInflight();
});

afterEach(async () => {
  resetCatalogAutoRefreshForTests();
  clearModelCache(PROVIDER);
  clearGatherRoutedModelsInflight();
  if (upstream) await upstream.stop(true);
  upstream = undefined;
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousOpenCodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousOpenCodexHome;
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  removeTreeWithRetry(testHome);
  testHome = "";
  openCodexHome = "";
  codexHome = "";
});

test("a stopped refresh does not persist a late real provider discovery", async () => {
  let requestSeen!: () => void;
  let releaseResponse!: () => void;
  const request = new Promise<void>(resolve => { requestSeen = resolve; });
  const response = new Promise<void>(resolve => { releaseResponse = resolve; });
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname !== "/v1/models") return new Response(null, { status: 404 });
      requestSeen();
      await response;
      return Response.json({ data: [{ id: OLD_MODEL }, { id: NEW_MODEL }] });
    },
  });
  writeConfig(`http://127.0.0.1:${upstream.port}/v1`);
  const before = readFileSync(getConfigPath(), "utf8");

  const pending = runCatalogAutoRefreshTickForTests();
  await request;
  resetCatalogAutoRefreshForTests();
  releaseResponse();
  await pending;

  expect(readFileSync(getConfigPath(), "utf8")).toBe(before);
  expect((JSON.parse(before) as OcxConfig).providers[PROVIDER]?.selectedModels).toEqual([OLD_MODEL]);
});

test("a combo refresh succeeds with an absent CODEX_HOME and never creates it", async () => {
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname !== "/v1/models") return new Response(null, { status: 404 });
      return Response.json({ data: [{ id: OLD_MODEL }, { id: NEW_MODEL }] });
    },
  });
  writeConfig(`http://127.0.0.1:${upstream.port}/v1`, true);
  const beforeEntries = readdirSync(testHome);

  await runCatalogAutoRefreshTickForTests();

  const persisted = JSON.parse(readFileSync(getConfigPath(), "utf8")) as OcxConfig;
  expect(persisted.providers[PROVIDER]?.selectedModels).toEqual([OLD_MODEL, NEW_MODEL]);
  expect(existsSync(codexHome)).toBe(false);
  expect(readdirSync(testHome)).toEqual(beforeEntries);
});

test.each(["refreshing", "observed"] as const)("a %s gather that must not start Codex shares no result with one that may", async auth => {
  let requests = 0;
  const upstream = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch() {
    requests += 1;
    await Bun.sleep(50);
    return Response.json({ data: [{ id: "model" }] });
  } });
  try {
    const config = { port: 0, defaultProvider: "local", providers: { local: {
      adapter: "openai-chat", baseUrl: new URL("/v1", upstream.url).href, authMode: "key", apiKey: "fixture", allowPrivateNetwork: true, liveModels: true,
    } } } as unknown as OcxConfig;
    const gather = (skipCodexRuntimeProbe: boolean) => auth === "refreshing"
      ? gatherRoutedModels(config, { skipCodexRuntimeProbe })
      : gatherRoutedModelsForCatalogGather(config, { authStoreBuffer: null }, { skipCodexRuntimeProbe });
    await Promise.all([gather(true), gather(false), gather(false)]);
    expect(requests).toBe(2);
  } finally {
    clearModelCache("local");
    await upstream.stop(true);
  }
});
