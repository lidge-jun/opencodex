/** A combo write that was sent before a verifying reload must not take effect after it. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { armClaudeCodeBaseline, getConfigPath, loadConfig, saveConfig } from "../../src/config";
import { handleManagementAPI } from "../../src/server/management-api";
import type { OcxConfig } from "../../src/types";
import { catalogConvergenceFactory } from "../helpers/catalog-convergence";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home = "";
let previousHome: string | undefined;
let config: OcxConfig;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-combo-write-fence-"));
  process.env.OPENCODEX_HOME = home;
  config = {
    port: 10100,
    defaultProvider: "a",
    providers: {
      a: { adapter: "openai-chat", baseUrl: "https://a.example/v1", apiKey: "ka", models: ["m1"], liveModels: false },
      b: { adapter: "openai-chat", baseUrl: "https://b.example/v1", apiKey: "kb", models: ["m2"], liveModels: false },
    },
    combos: { free: { targets: [{ provider: "a", model: "m1" }] } },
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

const currentFence = async () => String((await call("GET", "/api/combos")).body.writeFence);
const verify = () => call("GET", "/api/combos?authoritative=disk&fence=replace");
const targets = [{ provider: "b", model: "m2" }];

const writes: [string, (fence: string) => ReturnType<typeof call>, (stored: OcxConfig) => unknown][] = [
  ["DELETE", fence => call("DELETE", `/api/combos?id=free&fence=${fence}`), stored => stored.combos?.free === undefined],
  ["PUT", fence => call("PUT", `/api/combos?fence=${fence}`, { id: "free", combo: { targets } }), stored => stored.combos?.free?.targets[0]?.provider === "b"],
  ["exclusion", fence => call("PUT", `/api/combo-suggestions?fence=${fence}`, { provider: "a", excluded: true }),
    stored => stored.comboSuggestionExcludedProviders?.includes("a") === true],
  ["suggestion", fence => call("POST", `/api/combo-suggestions/save?fence=${fence}`, { id: "more", mode: "create", targets, allowMeteredTargets: true }),
    stored => stored.combos?.more !== undefined],
];

describe("combo write fence", () => {
  test.each(writes)("%s that arrives after a verifying reload changes nothing", async (_name, send, applied) => {
    const fence = await currentFence();
    expect((await verify()).status).toBe(200);
    expect(await send(fence)).toMatchObject({ status: 409, body: { code: "combo_write_expired" } });
    expect(applied(loadConfig())).toBe(false);
    expect(applied(config)).toBe(false);
    expect((await send(await currentFence())).status).toBe(200);
    expect(applied(loadConfig())).toBe(true);
  });

  test.each(writes)("%s that waits in its handler during a verifying reload changes nothing", async (_name, send, applied) => {
    const fence = await currentFence();
    const [late] = await Promise.all([send(fence), verify()]);
    expect(late).toMatchObject({ status: 409, body: { code: "combo_write_expired" } });
    expect(applied(loadConfig())).toBe(false);
  });

  test("an ordinary read and a reload after a known save keep the fence", async () => {
    const fence = await currentFence();
    expect((await call("GET", "/api/combos?authoritative=disk")).body.writeFence).toBe(fence);
    expect(await currentFence()).toBe(fence);
    const verified = await verify();
    expect(verified.body.writeFence).not.toBe(fence);
    expect(await currentFence()).toBe(String(verified.body.writeFence));
  });

  test("DELETE with a revision removes only the combo that the user saw", async () => {
    const revision = async () => String((((await call("GET", "/api/combos")).body.combos as { revision: string }[])[0]!).revision);
    const seen = await revision();
    const conflict = { status: 409, body: { code: "combo_revision_conflict" } };
    expect((await call("PUT", "/api/combos", { id: "free", combo: { targets } })).status).toBe(200);
    expect(await call("DELETE", `/api/combos?id=free&ifRevision=${seen}`)).toMatchObject(conflict);
    expect(loadConfig().combos?.free?.targets[0]?.provider).toBe("b");

    // Another process changed the file, and this proxy has not read it yet.
    const known = await revision();
    const stored = loadConfig();
    stored.combos!.free!.targets = [{ provider: "a", model: "m1" }];
    writeFileSync(getConfigPath(), JSON.stringify(stored));
    expect(await call("DELETE", `/api/combos?id=free&ifRevision=${known}`)).toMatchObject(conflict);
    expect([loadConfig(), config].map(value => value.combos?.free?.targets[0]?.provider)).toEqual(["a", "a"]);

    expect((await call("DELETE", `/api/combos?id=free&ifRevision=${await revision()}`)).status).toBe(200);
    expect([loadConfig(), config].map(value => value.combos?.free)).toEqual([undefined, undefined]);
  });

  test("a write without a fence is not checked", async () => {
    await verify();
    expect((await call("DELETE", "/api/combos?id=free")).status).toBe(200);
  });
});
