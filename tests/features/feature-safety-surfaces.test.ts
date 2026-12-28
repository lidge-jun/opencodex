/** The kill switches through the management API, the CLI and a start with a damaged config.json. */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleSafetyCommand } from "../../src/cli/safety";
import { FEATURE_IDS, resetFeatureKillSwitchesForTests, type FeatureSafetyStatus } from "../../src/features/kill-switches";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoRoot } from "../helpers/repo-root";
import { currentServerFixtureConfig, managementHeaders, settleServerAuthFixture, startManagementServerFixture, type ManagementServerFixture } from "../helpers/server-auth-fixture";
import { spawnTestChild } from "../helpers/spawn-test-child";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

setDefaultTimeout(SPAWN_BUDGET_MS);
const KEYS = ["OPENCODEX_HOME", "CODEX_HOME", "OCX_DISABLE_FEATURES"] as const;
let saved: (string | undefined)[] = [];
let root = "";
let home = "";
let fixture: ManagementServerFixture | undefined;

beforeEach(() => {
  saved = KEYS.map(key => process.env[key]);
  root = mkdtempSync(join(tmpdir(), "ocx-feature-surfaces-"));
  home = join(root, "ocx");
  process.env.CODEX_HOME = join(root, "codex");
  mkdirSync(process.env.CODEX_HOME);
  delete process.env.OCX_DISABLE_FEATURES;
  resetFeatureKillSwitchesForTests();
});
afterEach(async () => {
  await fixture?.close();
  if (fixture) await settleServerAuthFixture(home, join(root, "codex"));
  fixture = undefined;
  KEYS.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; });
  resetFeatureKillSwitchesForTests();
  removeTreeWithRetry(root);
});

const file = () => JSON.parse(readFileSync(join(home, "feature-safety.json"), "utf8"));
const disabledIn = (status: FeatureSafetyStatus) => status.features.filter(feature => feature.disabled).map(feature => feature.id);

async function capture(run: () => Promise<number>): Promise<{ code: number; out: string }> {
  const { log, error } = console;
  const lines: string[] = [];
  console.log = (...values: unknown[]) => { lines.push(values.join(" ")); };
  console.error = console.log;
  try { return { code: await run(), out: lines.join("\n") }; } finally { console.log = log; console.error = error; }
}

test("the API and the CLI see and change the same switches", async () => {
  fixture = await startManagementServerFixture(home, currentServerFixtureConfig({
    port: 0, defaultProvider: "mock", providers: { mock: { adapter: "openai-chat", baseUrl: "https://mock.invalid/v1", apiKey: "k", models: ["a"] } },
  } as unknown as OcxConfig));
  const baseUrl = `http://127.0.0.1:${fixture.server.port}`;
  const call = async (method: "GET" | "PUT", body?: unknown, path = "/api/feature-safety") => {
    const response = await fetch(baseUrl + path, {
      method, headers: managementHeaders({ "content-type": "application/json" }), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as FeatureSafetyStatus & { ok?: boolean; code?: string; changed?: boolean; source?: string } };
  };
  const cli = (...args: string[]) => capture(() => handleSafetyCommand([...args, "--json"], { baseUrl }));

  expect((await fetch(baseUrl + "/api/feature-safety")).status).toBe(401);
  const first = await call("GET");
  expect(first.body.features.map(feature => feature.id)).toEqual([...FEATURE_IDS]);
  expect(disabledIn(first.body)).toEqual([]);

  // Written by the API, read by the CLI.
  expect((await call("PUT", { feature: "grok-acp", disabled: true })).body).toMatchObject({ ok: true, changed: true });
  expect(file()).toEqual({ version: 1, disabled: ["grok-acp"] });
  const seen = JSON.parse((await cli("status")).out);
  expect(seen.source).toBe("proxy");
  expect(disabledIn(seen)).toEqual(["grok-acp"]);

  // Written by the CLI, read by the API.
  expect((await cli("disable", "link-ws", "client-writers")).code).toBe(0);
  expect(disabledIn((await call("GET")).body)).toEqual(["grok-acp", "link-ws", "client-writers"]);

  // client-writers reaches the routes that take the config lock themselves.
  for (const [path, body] of [["/api/v2", { agentsEnabled: true }], ["/api/v2", { enabled: true }], ["/api/codex-auth/features/default-mode-request-user-input", { enabled: true }]] as const) {
    expect(await call("PUT", body, path)).toMatchObject({ status: 409, body: { code: "client_writers_disabled" } });
  }
  expect(existsSync(join(root, "codex", "config.toml"))).toBe(false);

  expect((await cli("enable", "grok-acp", "link-ws", "client-writers")).code).toBe(0);
  expect(disabledIn((await call("GET")).body)).toEqual([]);

  for (const body of [{ feature: "auth", disabled: true }, { feature: "grok-acp" }, { feature: "grok-acp", disabled: "yes" }, []]) {
    expect(await call("PUT", body)).toMatchObject({ status: 400, body: { code: "invalid_feature_switch" } });
  }

  // The variable of the proxy wins, and the CLI says why the feature is still off.
  process.env.OCX_DISABLE_FEATURES = "acp-pool";
  const still = await capture(() => handleSafetyCommand(["enable", "acp-pool"], { baseUrl }));
  expect(still.out).toContain("acp-pool is still off: OCX_DISABLE_FEATURES names it");
});

test("offline edits confirm the local file without claiming the running service changed", async () => {
  mkdirSync(home);
  process.env.OPENCODEX_HOME = home;
  for (const sub of ["disable", "enable"]) {
    const { code, out } = await capture(() => handleSafetyCommand([sub, "grok-acp"], { findLiveProxy: async () => null }));
    expect(code).toBe(0);
    expect(file().disabled).toEqual(sub === "disable" ? ["grok-acp"] : []);
    expect(out).toContain("No running proxy answered.");
    expect(out).toContain("OCX_DISABLE_FEATURES");
    expect(out).toContain(sub === "disable" ? "grok-acp is disabled in feature-safety.json" : "grok-acp is not disabled in feature-safety.json");
    expect(out).not.toContain("from the next turn");
  }
  process.env.OCX_DISABLE_FEATURES = "grok-acp";
  const local = await capture(() => handleSafetyCommand(["enable", "grok-acp"], { findLiveProxy: async () => null }));
  expect(local.out).toContain("This shell disables it through OCX_DISABLE_FEATURES");
});

test("the CLI refuses an unknown feature and an empty list without writing", async () => {
  mkdirSync(home);
  process.env.OPENCODEX_HOME = home;
  for (const args of [["disable", "auth"], ["disable", "grok-acp", "auth"], ["disable"], ["enable"], ["pause", "grok-acp"]]) {
    expect((await capture(() => handleSafetyCommand(args, { baseUrl: "http://127.0.0.1:1" }))).code).not.toBe(0);
  }
  expect(existsSync(join(home, "feature-safety.json"))).toBe(false);
});

test("a start without network honors the file and the variable when config.json is damaged", async () => {
  mkdirSync(home);
  const damaged = "{ \"providers\": ";
  writeFileSync(join(home, "config.json"), damaged);
  writeFileSync(join(home, "feature-safety.json"), JSON.stringify({ version: 1, disabled: ["client-writers", "future-feature"] }));
  const script = `
    const outside = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === "127.0.0.1") return realFetch(input, init);
      outside.push(url.href);
      return Promise.reject(new TypeError("offline"));
    };
    const { featureDisabled } = require("./src/features/kill-switches");
    const { startServer } = require("./src/server");
    const server = startServer(0);
    const beforeReady = [...outside];
    const token = require("node:fs").readFileSync(process.env.OPENCODEX_HOME + "/admin-api-token", "utf8").trim();
    const health = await realFetch("http://127.0.0.1:" + server.port + "/healthz");
    const safety = await realFetch("http://127.0.0.1:" + server.port + "/api/feature-safety", { headers: { "x-opencodex-api-key": token } });
    console.log("RESULT " + JSON.stringify({ health: health.status, safety: await safety.json(), beforeReady, writers: featureDisabled("client-writers"), wasm: featureDisabled("wasm-core") }));
    process.exit(0);`;
  const result = await spawnTestChild([process.execPath, "--eval", script], {
    cwd: repoRoot(), deadlineMs: SPAWN_BUDGET_MS - 10_000,
    env: { ...process.env, HOME: root, USERPROFILE: root, OPENCODEX_HOME: home, OCX_DISABLE_FEATURES: "wasm-core,nonsense" },
  });
  const line = result.stdout.split("\n").find(entry => entry.startsWith("RESULT "));
  expect(line ?? result.stderr).toStartWith("RESULT ");
  const seen = JSON.parse(line!.slice(7));
  expect(seen).toMatchObject({ health: 200, writers: true, wasm: true, beforeReady: [] });
  expect(disabledIn(seen.safety)).toEqual(["wasm-core", "client-writers"]);
  expect(seen.safety.file.unknown).toEqual(["future-feature"]);
  expect(result.stderr + result.stdout).toContain('names an unknown feature "nonsense"');
});
