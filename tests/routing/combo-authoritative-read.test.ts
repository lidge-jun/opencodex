/** "GET /api/combos?authoritative=disk" adopts the file first, and refuses when a combo could not be routed afterwards. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { armClaudeCodeBaseline, getConfigPath, loadConfig, saveConfig, saveConfigPreservingClaudeCode } from "../../src/config";
import { handleManagementAPI } from "../../src/server/management-api";
import type { OcxConfig } from "../../src/types";
import { catalogConvergenceFactory } from "../helpers/catalog-convergence";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home = "";
let previousHome: string | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-combo-authoritative-"));
  process.env.OPENCODEX_HOME = home;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

function baseConfig(overrides: Partial<OcxConfig> = {}): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "a",
    providers: {
      a: { adapter: "openai-chat", baseUrl: "https://a.example/v1", apiKey: "ka", models: ["m1"], liveModels: false },
      b: { adapter: "openai-chat", baseUrl: "https://b.example/v1", apiKey: "kb", models: ["m2"], liveModels: false },
      c: { adapter: "openai-chat", baseUrl: "https://c.example/v1", apiKey: "kc", models: ["m3"], liveModels: false },
    },
    combos: {
      free: {
        strategy: "failover",
        targets: [
          { provider: "a", model: "m1" },
          { provider: "b", model: "m2" },
        ],
      },
    },
    ...overrides,
  };
}

function writeRawConfig(config: unknown): void {
  writeFileSync(getConfigPath(), JSON.stringify(config), "utf8");
}

async function readAuthoritative(config: OcxConfig): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = new Request("http://localhost/api/combos?authoritative=disk", { headers: { host: "localhost" } });
  const response = await handleManagementAPI(req, new URL(req.url), config, {
    createManagementConvergeCodex: catalogConvergenceFactory(async () => {}),
  });
  const body = await response!.json() as Record<string, unknown>;
  return { status: response!.status, body };
}

describe("combo management API", () => {
  test("authoritative GET resolves combo provider aliases from the disk provider map", async () => {
    const config = baseConfig({
      providers: {
        a: { ...baseConfig().providers.a!, alias: "team" },
      },
      combos: { free: { targets: [{ provider: "a", model: "m1" }] } },
    });
    saveConfig(config);
    armClaudeCodeBaseline(config);
    writeRawConfig({
      ...config,
      combos: { free: { targets: [{ provider: "team", model: "m1" }] } },
    });

    const response = await readAuthoritative(config);
    expect(response.status).toBe(200);
    expect(response.body.combos).toMatchObject([
      { id: "free", targets: [{ provider: "team", model: "m1" }] },
    ]);
  });

  test("authoritative GET rejects a combo whose disk account namespace binding differs from live", async () => {
    const config = baseConfig({
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
        },
      },
      defaultProvider: "openai",
      codexAccountNamespaces: { team: "pool-a" },
      combos: { free: { targets: [{ provider: "team", model: "gpt-5.6-sol" }] } },
    });
    saveConfig(config);
    armClaudeCodeBaseline(config);
    config.codexAccountNamespaces = { team: "pool-b" };
    writeRawConfig({
      ...config,
      codexAccountNamespaces: { team: "pool-a" },
    });

    const response = await readAuthoritative(config);
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: "authoritative combo dependencies unavailable" });
  });

  test("authoritative GET rejects a provider-alias swap that adoption would leave unroutable", async () => {
    const config = baseConfig({
      providers: {
        a: { ...baseConfig().providers.a!, alias: "team" },
      },
      defaultProvider: "a",
      combos: { free: { targets: [{ provider: "team", model: "m1" }] } },
    });
    saveConfig(config);
    writeRawConfig({
      ...config,
      defaultProvider: "b",
      providers: {
        b: { ...baseConfig().providers.b!, alias: "team", models: ["m1"] },
      },
    });

    const response = await readAuthoritative(config);
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: "authoritative combo dependencies unavailable" });
    expect(config.providers.a).toBeDefined();
  });

  test("authoritative GET rejects combos whose disk snapshot lost a target or decision provider", async () => {
    const config = baseConfig({
      providers: {
        a: { ...baseConfig().providers.a! },
      },
      combos: { free: { targets: [{ provider: "a", model: "m1" }] } },
    });
    saveConfig(config);
    writeRawConfig({
      ...config,
      defaultProvider: "b",
      providers: { b: { ...baseConfig().providers.b! } },
      combos: { free: { targets: [{ provider: "b", model: "m2" }] } },
    });

    const response = await readAuthoritative(config);
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: "authoritative combo dependencies unavailable" });
    expect(config.providers.a).toBeDefined();
  });

  test("authoritative GET drops a combo that only the live config has, also when it was the last one", async () => {
    const config = baseConfig();
    saveConfig(config);
    armClaudeCodeBaseline(config);
    // A create whose recovery failed leaves this behind once another process has removed the row from the file.
    config.combos!.local = { targets: [{ provider: "a", model: "m1" }], decisionModel: "gone/m1" };

    const first = await readAuthoritative(config);
    expect(first.status).toBe(200);
    expect((first.body.combos as { id: string }[]).map(combo => combo.id)).toEqual(["free"]);
    expect(Object.keys(config.combos!)).toEqual(["free"]);

    writeRawConfig({ ...config, combos: undefined });
    const second = await readAuthoritative(config);
    expect([second.status, second.body.combos, config.combos]).toEqual([200, [], undefined]);

    writeRawConfig({ ...config, combos: baseConfig().combos });
    saveConfigPreservingClaudeCode(config);
    expect(Object.keys(loadConfig().combos ?? {})).toEqual(["free"]);
  });
});
