import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyDesktopFirstParty,
  observeClaudeDesktopMode,
  resolveClaudeDesktopMode,
} from "../../src/claude/desktop-first-party";
import { writeDesktop3pConfig as writeGateway, type writeDesktop3pConfig } from "../../src/claude/desktop-3p";
import { handleManagementAPI } from "../../src/server/management-api";
import { markSiblingStart, resetSiblingStartForTests } from "../../src/codex/sibling-start";
import { syncEnabledClientIntegrations } from "../../src/server/management/config-routes";
import type { CatalogModel } from "../../src/codex/catalog";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { isolateClientLifecycleLock } from "../helpers/client-lifecycle-lock";
import { catalogConvergenceFactory } from "../helpers/catalog-convergence";

// Gateway is the default Desktop mode. These guards keep that default from ever writing a
// gateway profile behind a Desktop that runs first-party, and keep foreign proxy env from being
// read as a first-party install.

let root = "";
let lifecycleLock: ReturnType<typeof isolateClientLifecycleLock>;
let library = "";
let claudeDir = "";
const previous: Record<string, string | undefined> = {};
const ENV_KEYS = ["OPENCODEX_HOME", "OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR", "CLAUDE_CONFIG_DIR"] as const;

function config(extra: Partial<OcxConfig> = {}): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "mock",
    clientIntegrations: { grok: false },
    // The Desktop apply path discovers this provider for real. A local executor answers it, so no
    // case waits on a CI resolver for example.test (a timed-out request ran into the next case).
    providers: { mock: { adapter: "openai-chat", baseUrl: "https://example.test/v1", models: ["keep"],
      fetch: async () => Response.json({ object: "list", data: [{ id: "keep", object: "model" }] }) } },
    ...extra,
  } as OcxConfig;
}

function persisted(): OcxConfig {
  return JSON.parse(readFileSync(join(root, "config.json"), "utf8")) as OcxConfig;
}

async function dispatch(path: string, init: RequestInit, inputConfig: OcxConfig, deps: Parameters<typeof handleManagementAPI>[3] = {}) {
  const url = new URL(`http://127.0.0.1:10100${path}`);
  const response = await handleManagementAPI(new Request(url, {
    ...init,
    headers: { Host: url.host, "Content-Type": "application/json", ...(init.headers ?? {}) },
  // Catalog convergence is stubbed for the same reason: the real one rediscovers the saved provider.
  }), url, inputConfig, { ensureClaudeIntercept: async () => ({ ok: true, state: { proxyPort: 10200, caCertPath: join(root, "claude-intercept", "ca.pem"), pickerProxyPort: null } }), createManagementConvergeCodex: catalogConvergenceFactory(), ...deps }, "admin-token", undefined, { trustedLoopback: true });
  return { status: response!.status, body: await response!.json() as Record<string, any> };
}

/** Apply the real gateway profile so Desktop's library holds our selected row. */
async function applyGateway(): Promise<OcxConfig> {
  const applied = await dispatch("/api/claude-desktop/apply", { method: "POST", body: JSON.stringify({ mode: "gateway" }) }, config(), {
    fetchAllModels: async () => [],
  });
  expect(applied.status).toBe(200);
  return persisted();
}

function gatedDiscovery(models: CatalogModel[]) {
  let release!: () => void;
  let announce!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { announce = resolve; });
  let calls = 0;
  return {
    started,
    release: () => release(),
    get calls() { return calls; },
    fetchAllModels: async () => {
      calls += 1;
      announce();
      await gate;
      return models;
    },
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-desktop-1p-guards-"));
  lifecycleLock = isolateClientLifecycleLock(root);
  library = join(root, "desktop-library");
  claudeDir = join(root, "claude");
  for (const key of ENV_KEYS) previous[key] = process.env[key];
  process.env.OPENCODEX_HOME = root;
  process.env.OPENCODEX_CLAUDE_DESKTOP_CONFIG_DIR = library;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  writeFileSync(join(root, "config.json"), JSON.stringify(config()));
});

afterEach(() => {
  lifecycleLock.restore();
  resetSiblingStartForTests();
  for (const key of ENV_KEYS) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
  removeTreeWithRetry(root);
});

test("a sibling roster update leaves an owned Desktop gateway profile untouched", async () => {
  const gateway = await applyGateway();
  expect(gateway.claudeCode?.desktopProfile).toBeTruthy();
  markSiblingStart(10101);
  let discoveries = 0;
  let writes = 0;
  const reply = await dispatch("/api/subagent-models", {
    method: "PUT", body: JSON.stringify({ models: ["mock/keep"] }),
  }, gateway, {
    fetchAllModels: async () => { discoveries += 1; return [{ provider: "mock", id: "keep", contextWindow: 123_000 }]; },
    writeDesktop3pConfig: () => { writes += 1; return { written: true, path: "fixture", fingerprint: "fedcba9876543210" }; },
  });
  expect(reply.status).toBe(200);
  expect(discoveries).toBe(0);
  expect(writes).toBe(0);
});

test("a sibling mark arriving during roster discovery still prevents the Desktop write", async () => {
  const gateway = await applyGateway();
  const discovery = gatedDiscovery([{ provider: "mock", id: "keep", contextWindow: 123_000 }]);
  let writes = 0;
  const request = dispatch("/api/subagent-models", {
    method: "PUT", body: JSON.stringify({ models: ["mock/keep"] }),
  }, gateway, {
    fetchAllModels: discovery.fetchAllModels,
    writeDesktop3pConfig: () => { writes += 1; return { written: true, path: "fixture", fingerprint: "fedcba9876543210" }; },
  });
  try {
    await Promise.race([
      discovery.started,
      request.then(() => { throw new Error("roster update ended before Desktop discovery"); }),
    ]);
    markSiblingStart(10101);
  } finally {
    discovery.release();
  }
  expect((await request).status).toBe(200);
  expect(writes).toBe(0);
});

test("a foreign HTTPS_PROXY in Claude Code settings is not first-party evidence", () => {
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(join(claudeDir, "settings.json"), JSON.stringify({ env: { HTTPS_PROXY: "http://corp-proxy.example:3128" } }));
  const observed = observeClaudeDesktopMode(config());
  expect(observed).toEqual({ ownedGatewaySelected: false, ownedFirstPartySettings: false });
  expect(resolveClaudeDesktopMode(config(), observed)).toBe("gateway");
});

test("owned first-party env keeps a pre-field install first-party, and a selected owned gateway row outranks it", async () => {
  expect(applyDesktopFirstParty(config()).ok).toBe(true);
  const firstPartyOnly = observeClaudeDesktopMode(config());
  expect(firstPartyOnly).toEqual({ ownedGatewaySelected: false, ownedFirstPartySettings: true });
  expect(resolveClaudeDesktopMode(config(), firstPartyOnly)).toBe("first-party");

  const gateway = await applyGateway();
  // The gateway apply removes the first-party env; put it back to model a hand-restored leftover.
  expect(applyDesktopFirstParty(config()).ok).toBe(true);
  const unmarked = { ...gateway, claudeCode: { ...gateway.claudeCode, desktopMode: undefined } };
  const both = observeClaudeDesktopMode(unmarked);
  expect(both).toEqual({ ownedGatewaySelected: true, ownedFirstPartySettings: true });
  expect(resolveClaudeDesktopMode(unmarked, both)).toBe("gateway");
});

for (const switchDuringDiscovery of [false, true]) {
  test(`/api/sync Desktop writer ${switchDuringDiscovery ? "skips a switch to first-party during discovery" : "still writes while the mode stays gateway"}`, async () => {
    writeFileSync(join(root, "config.json"), JSON.stringify(config()));
    const discovery = gatedDiscovery([{ provider: "mock", id: "keep", contextWindow: 123_000 }]);
    const writes: Parameters<typeof writeDesktop3pConfig>[] = [];
    const sync = syncEnabledClientIntegrations(10100, config(), {
      fetchAllModels: discovery.fetchAllModels,
      refreshOwnedCatalogIntegrations: async () => [],
      writeDesktop3pConfig: (...args) => {
        writes.push(args);
        return { written: true, path: "fixture", fingerprint: "0123456789abcdef" };
      },
    });
    try {
      await Promise.race([
        discovery.started,
        sync.then(() => { throw new Error("sync ended without entering Desktop discovery"); }),
      ]);
      if (switchDuringDiscovery) writeFileSync(join(root, "config.json"), JSON.stringify(config({ claudeCode: { desktopMode: "first-party" } })));
    } finally {
      discovery.release();
    }
    const outcomes = await sync;
    expect(writes.length).toBe(switchDuringDiscovery ? 0 : 1);
    expect(outcomes.some(outcome => outcome.client === "claude-desktop")).toBe(!switchDuringDiscovery);
  });
}

test("/api/sync never enters Desktop discovery for a first-party install", async () => {
  const chosen = config({ claudeCode: { desktopMode: "first-party" } });
  writeFileSync(join(root, "config.json"), JSON.stringify(chosen));
  let discovered = 0;
  const writes: unknown[] = [];
  const outcomes = await syncEnabledClientIntegrations(10100, chosen, {
    fetchAllModels: async () => { discovered += 1; return []; },
    refreshOwnedCatalogIntegrations: async () => [],
    writeDesktop3pConfig: (...args) => { writes.push(args); return { written: true, path: "fixture", fingerprint: "0123456789abcdef" }; },
  });
  expect(discovered).toBe(0);
  expect(writes).toEqual([]);
  expect(outcomes.some(outcome => outcome.client === "claude-desktop")).toBe(false);
});

for (const switchDuringDiscovery of [false, true]) {
  test(`roster update auto-apply ${switchDuringDiscovery ? "skips a switch to first-party during discovery" : "still rewrites the owned gateway profile"}`, async () => {
    const gateway = await applyGateway();
    // Keep the saved profile but drop the explicit marker, so only the switch below can make it first-party.
    const live = { ...gateway, claudeCode: { ...gateway.claudeCode, desktopMode: undefined } } as OcxConfig;
    writeFileSync(join(root, "config.json"), JSON.stringify(live));
    const discovery = gatedDiscovery([{ provider: "mock", id: "keep", contextWindow: 123_000 }]);
    const writes: unknown[] = [];
    const request = dispatch("/api/subagent-models", { method: "PUT", body: JSON.stringify({ models: ["mock/keep"] }) }, live, {
      fetchAllModels: discovery.fetchAllModels,
      liveListenPort: () => 23456,
      writeDesktop3pConfig: (...args) => {
        writes.push(args);
        return { written: true, path: "fixture", fingerprint: "fedcba9876543210" };
      },
    });
    try {
      await Promise.race([
        discovery.started,
        request.then(() => { throw new Error("roster update ended without entering Desktop discovery"); }),
      ]);
      if (switchDuringDiscovery) {
        const current = persisted();
        writeFileSync(join(root, "config.json"), JSON.stringify({ ...current, claudeCode: { ...current.claudeCode, desktopMode: "first-party" } }));
      }
    } finally {
      discovery.release();
    }
    const reply = await request;
    expect(reply.status).toBe(200);
    expect(writes.length).toBe(switchDuringDiscovery ? 0 : 1);
    // The live bound port wins over config.port (10100), as for every other management writer (#6598).
    if (!switchDuringDiscovery) expect((writes[0] as unknown[])[0]).toBe(23456);
  });
}

test("roster update auto-apply never writes behind an explicit first-party marker, even over an owned gateway row", async () => {
  const gateway = await applyGateway();
  const chosen = { ...gateway, claudeCode: { ...gateway.claudeCode, desktopMode: "first-party" as const } };
  writeFileSync(join(root, "config.json"), JSON.stringify(chosen));
  let discovered = 0;
  const writes: unknown[] = [];
  const reply = await dispatch("/api/subagent-models", { method: "PUT", body: JSON.stringify({ models: ["mock/keep"] }) }, chosen, {
    fetchAllModels: async () => { discovered += 1; return []; },
    writeDesktop3pConfig: (...args) => { writes.push(args); return { written: true, path: "fixture", fingerprint: "fedcba9876543210" }; },
  });
  expect(reply.status).toBe(200);
  expect(discovered).toBe(0);
  expect(writes).toEqual([]);
});

test("a late client-writers refusal of the first-party toggle reports the setting as it is on disk", async () => {
  const live = config({ clientIntegrations: { grok: false, "claude-desktop": false }, claudeCode: { desktopMode: "first-party" } });
  writeFileSync(join(root, "config.json"), JSON.stringify(live));
  const result = await dispatch("/api/native-integrations/claude-desktop", { method: "PUT", body: JSON.stringify({ enabled: true }) }, live, {
    ensureClaudeIntercept: async () => {
      // Another process turns the integration off again while the intercept starts.
      const now = persisted();
      writeFileSync(join(root, "config.json"), JSON.stringify({ ...now, clientIntegrations: { ...now.clientIntegrations, "claude-desktop": false } }));
      writeFileSync(join(root, "feature-safety.json"), JSON.stringify({ version: 1, disabled: ["client-writers"] }));
      return { ok: true, state: { proxyPort: 10200, caCertPath: join(root, "claude-intercept", "ca.pem"), pickerProxyPort: null } };
    },
  });
  expect(result.status).toBe(409);
  expect(result.body.desiredEnabled).toBe(false);
  expect(result.body.message).toContain("client-writers");
});

test.each([
  ["apply", "gateway"], ["apply", "first-party"], ["toggle", "gateway"], ["toggle", "first-party"],
] as const)("client-writers turned on during a dashboard %s in %s mode refuses and says the setting was kept", async (surface, mode) => {
  const live = config({ clientIntegrations: { grok: false, "claude-desktop": false }, claudeCode: { desktopMode: mode } });
  writeFileSync(join(root, "config.json"), JSON.stringify(live));
  const switchOff = () => writeFileSync(join(root, "feature-safety.json"), JSON.stringify({ version: 1, disabled: ["client-writers"] }));
  const deps: Parameters<typeof dispatch>[3] = {
    fetchAllModels: async () => { switchOff(); return []; },
    writeDesktop3pConfig: (...args) => { switchOff(); return writeGateway(...args); },
    ensureClaudeIntercept: async () => {
      switchOff();
      return { ok: true, state: { proxyPort: 10200, caCertPath: join(root, "claude-intercept", "ca.pem"), pickerProxyPort: null } };
    },
  };
  const result = surface === "apply"
    ? await dispatch("/api/claude-desktop/apply", { method: "POST", body: JSON.stringify({ mode }) }, live, deps)
    : await dispatch("/api/native-integrations/claude-desktop", { method: "PUT", body: JSON.stringify({ enabled: true }) }, live, deps);
  expect(result.status).toBe(409);
  const message = String(surface === "apply" ? result.body.error : result.body.message);
  expect(message).toContain("on/off setting was left as it is");
  expect(message).toContain("ocx safety enable client-writers");
  expect(persisted().clientIntegrations?.["claude-desktop"]).toBeUndefined();
  expect(existsSync(library)).toBe(false);
  expect(existsSync(join(claudeDir, "settings.json"))).toBe(false);
});
