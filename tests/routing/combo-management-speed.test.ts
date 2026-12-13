import { ManagementRequest as Request } from "../helpers/management-auth";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCombo } from "../../src/combos";
import { getConfigPath, readConfigDiagnostics, saveConfig } from "../../src/config";
import { handleManagementAPI } from "../../src/server/management-api";
import type { OcxComboConfig, OcxConfig } from "../../src/types";
import { catalogConvergenceFactory } from "../helpers/catalog-convergence";
import { removeTreeWithRetry } from "../helpers/remove-tree";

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


async function withTempHome<T>(run: (dir: string) => Promise<T> | T): Promise<T> {
  const previousHome = process.env.OPENCODEX_HOME;
  const previousClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  const dir = mkdtempSync(join(tmpdir(), "ocx-combos-"));
  process.env.OPENCODEX_HOME = dir;
  process.env.CLAUDE_CONFIG_DIR = join(dir, "claude");
  try {
    return await run(dir);
  } finally {
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    if (previousClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousClaudeConfigDir;
    removeTreeWithRetry(dir);
  }
}


async function comboApi(
  config: OcxConfig,
  method: string,
  path: string,
  body?: unknown,
  refreshCodexCatalog: () => Promise<void> = async () => {},
): Promise<Response | null> {
  const req = new Request(`http://localhost${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return handleManagementAPI(req, new URL(req.url), config, {
    createManagementConvergeCodex: catalogConvergenceFactory(refreshCodexCatalog),
  });
}


async function responseJson(response: Response | null): Promise<Record<string, unknown>> {
  expect(response).not.toBeNull();
  return response!.json() as Promise<Record<string, unknown>>;
}


describe("combo management API", () => {
  test("target speed modes round-trip through PUT, GET and persisted config", async () => {
    await withTempHome(async () => {
      const config = baseConfig({ combos: undefined });
      saveConfig(config);
      const targets = [
        { provider: "a", model: "m1", speedTiers: ["fast", "ultrafast"] },
        { provider: "b", model: "m2", speedTiers: [] },
        { provider: "c", model: "m3" },
      ];
      const put = (replacement: unknown) => comboApi(config, "PUT", "/api/combos", {
        id: "speed", combo: { targets: replacement },
      });
      const created = await put(targets);
      expect(created?.status).toBe(200);
      expect((await responseJson(created)).combo).toMatchObject({ targets });
      const listed = await responseJson(await comboApi(config, "GET", "/api/combos"));
      const [listedCombo] = listed.combos as Array<Pick<OcxComboConfig, "targets">>;
      expect(listedCombo?.targets.map(target => target.speedTiers)).toEqual([["fast", "ultrafast"], [], undefined]);
      expect(getCombo(readConfigDiagnostics().config, "speed")?.targets.map(target => target.speedTiers))
        .toEqual([["fast", "ultrafast"], [], undefined]);

      const saved = readFileSync(getConfigPath(), "utf8");
      for (const speedTiers of [null, "fast", ["priority"], ["Fast"], ["fast", "fast"], [false]]) {
        const invalid = await put([{ provider: "a", model: "m1", speedTiers }]);
        expect(invalid?.status).toBe(400);
        expect(await responseJson(invalid)).toMatchObject({ field: "targets", error: expect.stringContaining("speedTiers") });
      }
      expect(readFileSync(getConfigPath(), "utf8")).toBe(saved);

      const reset = await put(targets.map(({ provider, model }) => ({ provider, model })));
      expect(reset?.status).toBe(200);
      expect(getCombo(readConfigDiagnostics().config, "speed")?.targets.every(target => !Object.hasOwn(target, "speedTiers"))).toBe(true);
    });
  });

});
