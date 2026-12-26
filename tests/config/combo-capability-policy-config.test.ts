import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { comboConfigIssues, normalizeComboConfig } from "../../src/combos";
import { getConfigPath, saveConfig } from "../../src/config";
import { handleManagementAPI } from "../../src/server/management-api";
import type { OcxConfig } from "../../src/types";
import { catalogConvergenceFactory } from "../helpers/catalog-convergence";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const previousHome = process.env.OPENCODEX_HOME;
const previousClaude = process.env.CLAUDE_CONFIG_DIR;
let home: string | undefined;

afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (previousClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousClaude;
  if (home) removeTreeWithRetry(home);
  home = undefined;
});

function freshConfig(): OcxConfig {
  home = mkdtempSync(join(tmpdir(), "ocx-capability-policy-"));
  process.env.OPENCODEX_HOME = home;
  process.env.CLAUDE_CONFIG_DIR = join(home, "claude");
  const config: OcxConfig = {
    port: 10100,
    defaultProvider: "a",
    providers: { a: { adapter: "openai-chat", baseUrl: "https://a.example/v1", apiKey: "ka", models: ["m1"], liveModels: false } },
  };
  saveConfig(config);
  return config;
}

async function comboApi(config: OcxConfig, method: string, body?: unknown): Promise<Record<string, unknown>> {
  const req = new Request("http://localhost/api/combos", {
    method,
    headers: { host: "localhost", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await handleManagementAPI(req, new URL(req.url), config, {
    createManagementConvergeCodex: catalogConvergenceFactory(),
  });
  if (response?.status !== 200) throw new Error(`${response?.status} ${await response?.text()}`);
  return response!.json() as Promise<Record<string, unknown>>;
}

const targets = [{ provider: "a", model: "m1" }];
const providers: OcxConfig["providers"] = {
  a: { adapter: "openai-chat", baseUrl: "https://a.example/v1", apiKey: "ka", models: ["m1"], liveModels: false },
};

describe("combo capabilityPolicy config", () => {
  test("validates a positive safe integer compaction threshold and omits an unset value", () => {
    expect(comboConfigIssues("u", { targets, autoCompactTokenLimit: 1 }, providers)).toEqual([]);
    for (const value of [null, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, "100"]) {
      expect(comboConfigIssues("u", { targets, autoCompactTokenLimit: value }, providers))
        .toContainEqual(expect.objectContaining({ path: ["autoCompactTokenLimit"] }));
    }
    expect(normalizeComboConfig({ targets })).not.toHaveProperty("autoCompactTokenLimit");
    expect(normalizeComboConfig({ targets, autoCompactTokenLimit: 64000 }).autoCompactTokenLimit).toBe(64000);
  });

  test("preserves a configured combo compaction threshold across management edits", async () => {
    const config = freshConfig();
    await comboApi(config, "PUT", { id: "u", combo: { targets, autoCompactTokenLimit: 64000 } });
    await comboApi(config, "PUT", { id: "u", combo: { targets, strategy: "round-robin" } });
    expect(config.combos?.u?.autoCompactTokenLimit).toBe(64000);
    const onDisk = JSON.parse(readFileSync(getConfigPath(), "utf8")) as OcxConfig;
    expect(onDisk.combos?.u?.autoCompactTokenLimit).toBe(64000);
    const cleared = await comboApi(config, "PUT", { id: "u", combo: { targets, autoCompactTokenLimit: null } });
    expect(cleared.combo).not.toHaveProperty("autoCompactTokenLimit");
    expect(config.combos?.u).not.toHaveProperty("autoCompactTokenLimit");
    expect(JSON.parse(readFileSync(getConfigPath(), "utf8")).combos.u).not.toHaveProperty("autoCompactTokenLimit");
  });

  test("validates provider aliases against the resolved provider", () => {
    const base = providers.a!;
    const target = (provider: string) => ({ targets: [{ provider, model: "m1" }] });
    const unique = { a: { ...base, alias: "team-alias" } };
    expect(comboConfigIssues("u", target("team-alias"), unique)).toEqual([]);
    expect(comboConfigIssues("u", target("unknown"), unique).some(issue => issue.message.includes("not configured"))).toBe(true);
    expect(comboConfigIssues("u", target("team-alias"), { ...unique, b: { ...base, alias: "team-alias" } }).some(issue => issue.message.includes("ambiguous"))).toBe(true);
    expect(comboConfigIssues("u", target("team-alias"), { a: { ...base, alias: "team-alias", disabled: true } }, { requireEnabledTarget: true }).length).toBeGreaterThan(0);
    expect(comboConfigIssues("u", target("team-alias"), { a: { ...base, alias: "team-alias", adapter: "jev-decision" } }).some(issue => issue.message.includes("decision service"))).toBe(true);
  });

  test("rejects values outside the closed sets", () => {
    expect(comboConfigIssues("u", { targets, capabilityPolicy: "primary" }, providers).map(issue => issue.path[0]))
      .toContain("capabilityPolicy");
    expect(comboConfigIssues("u", { targets, contextWindowPolicy: "avg" }, providers).map(issue => issue.path[0]))
      .toContain("contextWindowPolicy");
    expect(comboConfigIssues("u", { targets, onUnservable: "drop" }, providers).map(issue => issue.path[0]))
      .toContain("onUnservable");
    expect(comboConfigIssues("u", { targets, capabilityPolicy: "union", contextWindowPolicy: "max", onUnservable: "reject" }, providers)).toEqual([]);
    expect(comboConfigIssues("u", { targets, contextWindowPolicy: "min" }, providers)).toEqual([]);
  });

  test("survives a management round trip and stays sparse at the defaults", async () => {
    const config = freshConfig();
    const saved = await comboApi(config, "PUT", { id: "u", combo: { targets, capabilityPolicy: "union", contextWindowPolicy: "max", onUnservable: "reject" } });
    expect(saved.combo).toMatchObject({ capabilityPolicy: "union", contextWindowPolicy: "max", onUnservable: "reject" });
    expect(config.combos?.u).toMatchObject({ capabilityPolicy: "union", contextWindowPolicy: "max", onUnservable: "reject" });
    const listed = await comboApi(config, "GET");
    expect(listed.combos).toEqual([expect.objectContaining({ id: "u", capabilityPolicy: "union", contextWindowPolicy: "max", onUnservable: "reject" })]);

    // A whole-combo PUT that omits all three (the CLI, an older dashboard) carries them forward.
    await comboApi(config, "PUT", { id: "u", combo: { targets, strategy: "round-robin" } });
    expect(config.combos?.u).toMatchObject({ strategy: "round-robin", capabilityPolicy: "union", contextWindowPolicy: "max", onUnservable: "reject" });

    // A combo created with defaults spelled out stores none of the keys and echoes none.
    const plain = await comboApi(config, "PUT", { id: "plain", combo: { targets, capabilityPolicy: "intersection", contextWindowPolicy: "min", onUnservable: "degrade" } });
    expect(plain.combo).not.toHaveProperty("capabilityPolicy");
    expect(plain.combo).not.toHaveProperty("contextWindowPolicy");
    expect(plain.combo).not.toHaveProperty("onUnservable");
    expect(config.combos?.plain).not.toHaveProperty("capabilityPolicy");
    expect(config.combos?.plain).not.toHaveProperty("contextWindowPolicy");
    expect(config.combos?.plain).not.toHaveProperty("onUnservable");

    // Explicit defaults clear the stored keys instead of pinning them.
    await comboApi(config, "PUT", { id: "u", combo: { targets, capabilityPolicy: "intersection", contextWindowPolicy: "min", onUnservable: "degrade" } });
    expect(config.combos?.u).not.toHaveProperty("capabilityPolicy");
    expect(config.combos?.u).not.toHaveProperty("contextWindowPolicy");
    expect(config.combos?.u).not.toHaveProperty("onUnservable");
    const onDisk = JSON.parse(readFileSync(getConfigPath(), "utf8")) as OcxConfig;
    expect(onDisk.combos?.u).not.toHaveProperty("capabilityPolicy");
    expect(onDisk.combos?.u).not.toHaveProperty("contextWindowPolicy");
    expect(onDisk.combos?.plain).not.toHaveProperty("onUnservable");
  });
});
