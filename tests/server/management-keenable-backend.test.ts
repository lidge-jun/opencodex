import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import * as modelRows from "../../src/server/management/model-rows";
import * as managementShared from "../../src/server/management/shared";
import { getConfigPath, loadConfig } from "../../src/config";
import { handleManagementAPI } from "../../src/server/management-api";
import type { OcxConfig } from "../../src/types";
import { ManagementRequest } from "../helpers/management-auth";
import { createTempHome, type TempHome } from "../helpers/temp-home";

let home: TempHome;
let rowsSpy: ReturnType<typeof spyOn<typeof modelRows, "listManagementModelRows">>;
let catalogSpy: ReturnType<typeof spyOn<typeof managementShared, "fetchInitializedModels">>;
let allModelsSpy: ReturnType<typeof spyOn<typeof managementShared, "fetchAllModels">>;

beforeEach(() => {
  home = createTempHome("ocx-keenable-backend-");
  rowsSpy = spyOn(modelRows, "listManagementModelRows").mockResolvedValue([]);
  catalogSpy = spyOn(managementShared, "fetchInitializedModels").mockResolvedValue([]);
  allModelsSpy = spyOn(managementShared, "fetchAllModels").mockResolvedValue([]);
  writeFileSync(getConfigPath(), JSON.stringify({ port: 10100, providers: {} }));
});
afterEach(() => {
  rowsSpy.mockRestore();
  catalogSpy.mockRestore();
  allModelsSpy.mockRestore();
  home.remove();
});

async function putSidecar(config: OcxConfig, body: unknown) {
  const url = new URL("http://localhost/api/sidecar-settings");
  const req = new ManagementRequest(url, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const response = await handleManagementAPI(req, url, config, { claudeAgentConfigDir: home.path("claude-agents") });
  if (!response) throw new Error("sidecar-settings route did not handle request");
  return response;
}
function persisted(): OcxConfig {
  return JSON.parse(readFileSync(home.path("config.json"), "utf8")) as OcxConfig;
}

test("management API accepts the keenable web-search backend without a key", async () => {
  const config = loadConfig();
  const res = await putSidecar(config, { webSearch: { enabled: true, backend: "keenable" } });
  expect(res.status).toBe(200);
  const saved = persisted().webSearchSidecar;
  expect(saved?.backend).toBe("keenable");
  expect(saved?.keenableApiKey).toBeUndefined();
});

test("management API accepts the keenable backend with a key and clears it on empty string", async () => {
  const config = loadConfig();
  const withKey = await putSidecar(config, { webSearch: { enabled: true, backend: "keenable", keenableApiKey: "keen-key-1" } });
  expect(withKey.status).toBe(200);
  expect(persisted().webSearchSidecar?.keenableApiKey).toBe("keen-key-1");

  const cleared = await putSidecar(loadConfig(), { webSearch: { keenableApiKey: "" } });
  expect(cleared.status).toBe(200);
  expect(persisted().webSearchSidecar?.keenableApiKey).toBeUndefined();
});

test("management API rejects unknown backends and the error text lists keenable", async () => {
  const res = await putSidecar(loadConfig(), { webSearch: { backend: "nope" } });
  expect(res.status).toBe(400);
  const body = await res.json() as { error: string };
  expect(body.error).toContain("keenable");
});
