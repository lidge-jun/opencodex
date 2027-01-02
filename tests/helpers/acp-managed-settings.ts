import { expect, spyOn } from "bun:test";
import { mkdirSync } from "node:fs";
import { handleAgentSettingsRoutes } from "../../src/server/management/agent-settings-routes";
import type { OcxConfig } from "../../src/types";
import { createTempHome, type TempHome } from "../helpers/temp-home";

let home: TempHome, output: ReturnType<typeof spyOn>, errors: ReturnType<typeof spyOn>, network: ReturnType<typeof spyOn>;

let token: string | undefined;

function prepareFixture() {
  home = createTempHome("ocx-agent-parity-"); token = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
  mkdirSync(home.codexHome, { recursive: true });
  delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
  output = spyOn(console, "log").mockImplementation(() => {}); errors = spyOn(console, "error").mockImplementation(() => {});
  network = spyOn(globalThis, "fetch").mockImplementation(() => { throw new Error("Network forbidden"); });
}

function restoreFixture() {
  try {
    expect(network).not.toHaveBeenCalled();
  } finally {
    network.mockRestore();
    output.mockRestore();
    errors.mockRestore();
    if (token === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
    else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = token;
    home.remove();
  }
}

async function assertInjectionSettingsRefuseEnablingOrReplacingARestrictedACPManaged() {
  for (const currentlyEnabled of [true, false] as const) {
    prepareFixture();
    try {
      const model = "antigravity-acp/gemini-3.8-flash";
      const config: OcxConfig = {
        port: 15600, defaultProvider: "fixture",
        providers: {
          fixture: { adapter: "openai-chat", baseUrl: "https://fixture.invalid/v1" },
          "antigravity-acp": { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp", restrictToLocalInteractive: true },
        },
        injectionModel: currentlyEnabled ? "fixture/model" : model,
        syncCodexSubagentDefaults: currentlyEnabled,
      };
      const before = structuredClone(config);
      const req = new Request("http://127.0.0.1:15600/api/injection-model", {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify(currentlyEnabled ? { model } : { syncCodexSubagentDefaults: true }),
      });
      const response = await handleAgentSettingsRoutes({
        req, url: new URL(req.url), config, deps: {}, version: "fixture",
        trustedLoopbackIngress: true, guiSessionIssuance: null,
        convergeCodexCatalog: async () => { throw new Error("No catalog request expected"); },
        syncClaudeAgentDefsBestEffort: async () => {},
      });
      expect(response?.status).toBe(400);
      expect(await response?.json()).toMatchObject({ error: expect.stringContaining("injectionModel") });
      expect(config).toEqual(before);
    } finally {
      restoreFixture();
    }
  }
}

async function assertExplicitlyOptedInAGYDelegationPermitsItsManagedSubagentDefault() {
  prepareFixture();
  try {
    const model = "antigravity-acp/gemini-3.8-flash";
    const config: OcxConfig = {
      port: 15600, defaultProvider: "fixture",
      providers: {
        fixture: { adapter: "openai-chat", baseUrl: "https://fixture.invalid/v1" },
        "antigravity-acp": { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp" },
      },
      agyDelegation: { enabled: true },
    };
    const req = new Request("http://127.0.0.1:15600/api/injection-model", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, syncCodexSubagentDefaults: true }),
    });
    const response = await handleAgentSettingsRoutes({
      req, url: new URL(req.url), config, deps: {}, version: "fixture",
      trustedLoopbackIngress: true, guiSessionIssuance: null,
      convergeCodexCatalog: async () => { throw new Error("No catalog request expected"); },
      syncClaudeAgentDefsBestEffort: async () => {},
    });
    expect(response?.status).toBe(200);
    expect(config).toMatchObject({ injectionModel: model, syncCodexSubagentDefaults: true, agyDelegation: { enabled: true } });
  } finally {
    restoreFixture();
  }
}

async function assertVibeRemainsRefusedAsTheManagedSubagentDefault() {
  prepareFixture();
  try {
    const model = "mistral-vibe-acp/devstral-2";
    const config: OcxConfig = {
      port: 15600, defaultProvider: "fixture",
      providers: {
        fixture: { adapter: "openai-chat", baseUrl: "https://fixture.invalid/v1" },
        "mistral-vibe-acp": { adapter: "vibe-acp", baseUrl: "http://127.0.0.1:1", restrictToLocalInteractive: true },
      },
    };
    const before = structuredClone(config);
    const req = new Request("http://127.0.0.1:15600/api/injection-model", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, syncCodexSubagentDefaults: true }),
    });
    const response = await handleAgentSettingsRoutes({
      req, url: new URL(req.url), config, deps: {}, version: "fixture",
      trustedLoopbackIngress: true, guiSessionIssuance: null,
      convergeCodexCatalog: async () => { throw new Error("No catalog request expected"); },
      syncClaudeAgentDefsBestEffort: async () => {},
    });
    expect(response?.status).toBe(400);
    expect(await response?.json()).toMatchObject({ error: expect.stringContaining("injectionModel") });
    expect(config).toEqual(before);
  } finally {
    restoreFixture();
  }
}

export async function assertAcpManagedSettings() {
  await assertInjectionSettingsRefuseEnablingOrReplacingARestrictedACPManaged();
  await assertExplicitlyOptedInAGYDelegationPermitsItsManagedSubagentDefault();
  await assertVibeRemainsRefusedAsTheManagedSubagentDefault();
}
