/** The dashboard's Recreate payload, sent through the real route: a new combo has no stored row to keep omitted fields from. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reconciledComboFromLive } from "../../gui/src/combo-save-reconcile";
import { parseComboList, toPutBody, type ComboItem } from "../../gui/src/combo-workspace-data";
import { armClaudeCodeBaseline, loadConfig, saveConfig } from "../../src/config";
import { handleManagementAPI } from "../../src/server/management-api";
import type { OcxComboConfig, OcxConfig } from "../../src/types";
import { catalogConvergenceFactory } from "../helpers/catalog-convergence";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home = "";
let previousHome: string | undefined;
let config: OcxConfig;
const RETAINED = { description: "Night shift", cooldownMs: 45_000, waitForCooldownMs: 12_000, defaultEffort: "high", defaultEffortMode: "force" } as const;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-combo-recreate-"));
  process.env.OPENCODEX_HOME = home;
  config = {
    port: 10100,
    defaultProvider: "a",
    providers: { a: { adapter: "openai-chat", baseUrl: "https://a.example/v1", apiKey: "ka", models: ["m1"], liveModels: false } },
    combos: { night: { targets: [{ provider: "a", model: "m1" }], ...RETAINED } },
  };
  saveConfig(config);
  armClaudeCodeBaseline(config);
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

async function call(method: string, path: string, body?: unknown) {
  const req = new Request(`http://localhost${path}`, {
    method, headers: { host: "localhost", "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const response = (await handleManagementAPI(req, new URL(req.url), config, {
    createManagementConvergeCodex: catalogConvergenceFactory(async () => {}),
  }, "gui-session"))!;
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

/** Edit the loaded row, remove it as another client would, and save the draft as the editor's Recreate does. */
async function recreate(edit: Partial<ComboItem>) {
  const [loaded] = parseComboList((await call("GET", "/api/combos")).body);
  const draft = { ...loaded!, ...edit };
  expect((await call("DELETE", "/api/combos?id=night")).status).toBe(200);
  const answer = await call("PUT", "/api/combos", toPutBody(draft, { ifAbsent: true, stored: null }));
  const saved = parseComboList({ combos: [{ ...(answer.body.combo as object), id: answer.body.id, model: answer.body.model }] });
  return { answer, matches: reconciledComboFromLive(draft, saved) !== undefined, stored: loadConfig().combos?.night as OcxComboConfig };
}

describe("recreating a removed combo", () => {
  test("keeps the description and the cooldown and effort settings of the draft", async () => {
    const { answer, matches, stored } = await recreate({ reasoningEffortMode: "adaptive" });
    expect(answer.status).toBe(200);
    expect(stored).toMatchObject({ ...RETAINED, reasoningEffortMode: "adaptive" });
    expect(matches).toBe(true);
  });

  test("matches the draft when the server trims the description", async () => {
    const { answer, matches, stored } = await recreate({ description: "  Night shift " });
    expect([answer.status, stored.description, matches]).toEqual([200, "Night shift", true]);
  });

  test("does not force an effort that the draft has cleared", async () => {
    const { answer, matches, stored } = await recreate({ defaultEffort: null });
    expect(answer.status).toBe(200);
    expect(stored.defaultEffortMode).toBeUndefined();
    expect(matches).toBe(true);
  });

  test("an update of a stored combo still leaves these fields to the server", async () => {
    const [loaded] = parseComboList((await call("GET", "/api/combos")).body);
    const body = toPutBody({ ...loaded!, reasoningEffortMode: "adaptive" }, { stored: loaded! });
    for (const key of ["description", "cooldownMs", "waitForCooldownMs", "defaultEffortMode"]) expect(body.combo).not.toHaveProperty(key);
    expect((await call("PUT", "/api/combos", body)).status).toBe(200);
    expect(loadConfig().combos?.night).toMatchObject(RETAINED);
  });
});
