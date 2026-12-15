import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { getConfigPath, getDefaultConfig } from "../../src/config";
import { handleConfigRoutes } from "../../src/server/management/config-routes";
import type { ManagementContext } from "../../src/server/management/context";
import type { OcxConfig } from "../../src/types";
import { createTempHome, type TempHome } from "../helpers/temp-home";

let home: TempHome;
beforeEach(() => { home = createTempHome("ultra-fast-settings-"); });
afterEach(() => { home.remove(); });

function harness(fail = false) {
  const config = getDefaultConfig();
  config.codexAccounts = [{ id: "pool-b" } as NonNullable<OcxConfig["codexAccounts"]>[number]];
  const saved: OcxConfig[] = [];
  async function call(method: string, body?: unknown) {
    const url = new URL("http://localhost/api/settings");
    return handleConfigRoutes({ url, req: new Request(url, { method, ...(method === "PUT" ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }), config, version: "test", deps: {
      saveConfigPreservingClaudeCode: (candidate: OcxConfig) => { if (fail) throw new Error("save failed"); saved.push(structuredClone(candidate)); },
    } } as unknown as ManagementContext);
  }
  return { config, saved, call };
}

test("settings expose persisted degradation and support validated writes and clear", async () => {
  const h = harness();
  writeFileSync(getConfigPath(), JSON.stringify(h.config));
  expect(await (await h.call("GET"))!.json()).toMatchObject({ ultraFastAccountIds: null, ultraFastAccountIdsInvalid: false });
  writeFileSync(getConfigPath(), JSON.stringify({ ...h.config, ultraFastAccountIds: ["  "] }));
  expect(await (await h.call("GET"))!.json()).toMatchObject({ ultraFastAccountIds: null, ultraFastAccountIdsInvalid: true });
  for (const ids of [["missing"], [" pool-b "], [""], [1], "pool-b"]) {
    expect((await h.call("PUT", { ultraFastAccountIds: ids }))?.status).toBe(400);
  }
  expect(h.saved).toHaveLength(0);
  const response = await h.call("PUT", { ultraFastAccountIds: ["__main__", "pool-b"], ultraFastTier: true });
  expect(response?.status).toBe(200);
  expect(await response!.json()).toMatchObject({ ultraFastAccountIds: ["__main__", "pool-b"] });
  expect(h.saved[0]).toMatchObject({ ultraFastAccountIds: ["__main__", "pool-b"], ultraFastTier: true });
  expect(await (await h.call("PUT", { ultraFastAccountIds: null }))!.json()).toMatchObject({ ultraFastAccountIds: null });
  expect(h.config.ultraFastAccountIds).toBeUndefined();
});

test("failed save rolls back both Ultra Fast settings", async () => {
  const h = harness(true);
  h.config.ultraFastAccountIds = ["pool-b"];
  h.config.ultraFastTier = true;
  await expect(h.call("PUT", { ultraFastAccountIds: null, ultraFastTier: false })).rejects.toThrow("save failed");
  expect(h.config.ultraFastAccountIds).toEqual(["pool-b"]);
  expect(h.config.ultraFastTier).toBe(true);
});
