/**
 * Antigravity ACP provider is open to delegated and automated turns by default, and the operator can
 * opt out through the management API. The CLI is tests/fixtures/agy-acp/fake-agy.ts; no real agy runs.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../../src/config";
import { clearKeptSessionsForTests } from "../../src/adapters/agy-acp/adapter";
import { startServer } from "../../src/server";
import type { OcxConfig } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { managementFetch } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { fixturePath } from "../helpers/repo-root";

const name = "antigravity-acp";
const model = `${name}/gemini-4-argon`;
const saved: Record<string, string | undefined> = {};
let testDir = "";
let argsFile = "";
let codexHome: IsolatedCodexHome | null = null;

beforeEach(() => {
  for (const key of ["OPENCODEX_HOME", "OPENCODEX_AGY_BIN"]) saved[key] = process.env[key];
  codexHome = installIsolatedCodexHome("ocx-agy-open-codex-");
  testDir = mkdtempSync(join(tmpdir(), "ocx-agy-open-"));
  argsFile = join(testDir, "args.jsonl");
  const bin = join(testDir, "agy");
  writeFileSync(bin, `#!/bin/sh\nAGY_FAKE_ARGS_FILE='${argsFile}' exec '${process.execPath}' '${fixturePath("agy-acp/fake-agy.ts")}' "$@"\n`);
  chmodSync(bin, 0o755);
  process.env.OPENCODEX_HOME = join(testDir, "home");
  process.env.OPENCODEX_AGY_BIN = bin;
});

afterEach(() => {
  clearKeptSessionsForTests();
  for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  codexHome?.restore();
  removeTreeWithRetry(testDir);
});

function config(extra: Partial<OcxConfig> = {}): OcxConfig {
  return {
    port: 0, hostname: "127.0.0.1", defaultProvider: name,
    providers: { [name]: { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp", models: ["gemini-3.8-flash", "gemini-4-argon"], liveModels: false } },
    ...extra,
  } as OcxConfig;
}

const acpLaunches = () => existsSync(argsFile)
  ? readFileSync(argsFile, "utf8").trim().split("\n").map(line => JSON.parse(line).args as string[]).filter(args => args[0] === "acp").length : 0;
const ask = (base: URL, headers: Record<string, string> = {}, selector = model, path = "/v1/responses") => fetch(new URL(path, base), {
  method: "POST", headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify({ model: selector, stream: true, input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }] }),
});
const metadata = (value: unknown) => ({ "x-codex-turn-metadata": JSON.stringify(value) });

describe.skipIf(process.platform === "win32")("antigravity-acp default-open routing", () => {
  test.each([
    ["a subagent turn", { "x-codex-parent-thread-id": "parent" }, "/v1/responses"],
    ["a spawned thread", { "x-openai-subagent": "collab_spawn" }, "/v1/responses"],
    ["a memory turn", metadata({ request_kind: "memory" }), "/v1/responses"],
    ["automatic compaction", metadata({ request_kind: "compaction", compaction: { trigger: "auto" } }), "/v1/responses/compact"],
    ["a relayed request", { "x-forwarded-for": "203.0.113.9" }, "/v1/responses"],
  ])("%s reaches agy", async (_name, headers, path) => {
    saveConfig(config());
    const server = startServer(0);
    try {
      const response = await ask(server.url, headers, model, path);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("fake acp answer for gemini-4-argon");
      expect(acpLaunches()).toBe(1);
    } finally { await server.stop(true); }
  });

  test("a combo member reaches agy", async () => {
    saveConfig(config({ combos: { mix: { targets: [{ provider: name, model: "gemini-4-argon" }] } } } as Partial<OcxConfig>));
    const server = startServer(0);
    try {
      const response = await ask(server.url, {}, "combo/mix");
      expect(await response.text()).toContain("fake acp answer for gemini-4-argon");
      expect(response.status).toBe(200);
    } finally { await server.stop(true); }
  });

  test("the management API saves the opt-out, applies it at once and keeps it on an unrelated save", async () => {
    saveConfig(config());
    const server = startServer(0);
    const patch = (body: unknown) => managementFetch(new URL(`/api/providers?name=${name}`, server.url), {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const row = async () => (await (await managementFetch(new URL("/api/providers", server.url))).json() as Array<Record<string, unknown>>).find(item => item.name === name);
    try {
      expect(await row()).toMatchObject({ restrictToLocalInteractive: false });
      expect((await patch({ restrictToLocalInteractive: "yes" })).status).toBe(400);
      expect((await patch({ restrictToLocalInteractive: true })).status).toBe(200);
      expect(await row()).toMatchObject({ restrictToLocalInteractive: true });
      expect((await ask(server.url, { "x-codex-parent-thread-id": "parent" })).status).toBe(403);
      expect(acpLaunches()).toBe(0);
      const { restrictToLocalInteractive: _omitted, ...form } = loadConfig().providers[name]!;
      const overwrite = await managementFetch(new URL("/api/providers", server.url), {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, provider: { ...form, note: "edited" } }),
      });
      expect(overwrite.status).toBe(200);
      expect(loadConfig().providers[name]).toMatchObject({ note: "edited", restrictToLocalInteractive: true });
      expect((await patch({ restrictToLocalInteractive: null })).status).toBe(200);
      expect(loadConfig().providers[name]!.restrictToLocalInteractive).toBeUndefined();
    } finally { await server.stop(true); }
  });

  test("the management API saves the pool strategy and the polling switch", async () => {
    saveConfig(config());
    const server = startServer(0);
    const patch = (body: unknown) => managementFetch(new URL(`/api/providers?name=${name}`, server.url), {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const row = async () => (await (await managementFetch(new URL("/api/providers", server.url))).json() as Array<Record<string, unknown>>).find(item => item.name === name);
    try {
      expect(await row()).toMatchObject({ accountPoolStrategy: "sticky-cache", quotaPolling: true });
      expect((await patch({ accountPoolStrategy: "random" })).status).toBe(400);
      expect((await patch({ accountPoolStrategy: "least-used", quotaPolling: false })).status).toBe(200);
      expect(loadConfig().providers[name]).toMatchObject({ accountPoolStrategy: "least-used", quotaPolling: false });
      expect((await patch({ accountPoolStrategy: null, quotaPolling: null })).status).toBe(200);
      expect(await row()).toMatchObject({ accountPoolStrategy: "sticky-cache", quotaPolling: true });
    } finally { await server.stop(true); }
  });

  test("the opt-out is refused while a combo still names the provider, and no other provider accepts it", async () => {
    saveConfig(config({
      combos: { mix: { targets: [{ provider: name, model: "gemini-4-argon" }] } },
      providers: { ...config().providers, other: { adapter: "openai-chat", baseUrl: "https://api.example.com/v1", apiKey: "k", models: ["m"] } },
    } as Partial<OcxConfig>));
    const server = startServer(0);
    const patch = (target: string) => managementFetch(new URL(`/api/providers?name=${target}`, server.url), {
      method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ restrictToLocalInteractive: true }),
    });
    try {
      const refused = await patch(name);
      expect(refused.status).toBe(400);
      expect(JSON.stringify(await refused.json())).toContain("combos.mix.targets.0.provider");
      expect(Object.keys(loadConfig().combos ?? {})).toEqual(["mix"]);
      expect((await patch("other")).status).toBe(400);
    } finally { await server.stop(true); }
  });
});
