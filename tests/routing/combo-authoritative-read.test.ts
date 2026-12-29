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

const readAuthoritative = (config: OcxConfig) => send(config, "POST", "/verify");

async function send(config: OcxConfig, method: string, query: string, payload?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = new Request("http://localhost/api/combos" + query, {
    method, headers: { host: "localhost", "content-type": "application/json" }, ...(payload ? { body: JSON.stringify(payload) } : {}),
  });
  const response = await handleManagementAPI(req, new URL(req.url), config, {
    createManagementConvergeCodex: catalogConvergenceFactory(async () => {}),
  });
  const body = await response!.json() as Record<string, unknown>;
  return { status: response!.status, body };
}

describe("combo management API", () => {
  test("a verified read resolves combo provider aliases from the disk provider map", async () => {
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

  test("a verified read keeps the live route of a combo whose disk account namespace binding differs", async () => {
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
      combos: { ...config.combos, moved: { targets: [{ provider: "team", model: "gpt-5.6-terra" }] } },
    });

    const response = await readAuthoritative(config);
    expect(response.status).toBe(200);
    // The new row would use another account here than the file says.
    expect((response.body.combos as { id: string }[]).map(combo => combo.id)).toEqual(["free"]);
    expect([config.codexAccountNamespaces, Object.keys(config.combos!)]).toEqual([{ team: "pool-b" }, ["free"]]);
    // The answer names what is in the file and not in use, so nobody takes the missing row for a removed one.
    expect(response.body.notAdopted).toEqual(["free", "moved"]);
  });

  test("a verified read keeps the live provider of a combo when a provider-alias swap would leave it unroutable", async () => {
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
    expect(response.status).toBe(200);
    expect(config.providers.a).toBeDefined();
    expect(config.combos).toEqual({ free: { targets: [{ provider: "team", model: "m1" }] } });
  });

  test("a verified read keeps a routable live combo whose disk row names a provider that is not loaded", async () => {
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
    expect(response.status).toBe(200);
    expect(response.body.combos).toMatchObject([{ id: "free", targets: [{ provider: "a", model: "m1" }] }]);
    expect(config.providers.a).toBeDefined();
    // The first edit meets the row of the file, and the next one can remove it. Until then its requests fail.
    const remove = async () => {
      const [row] = (await send(config, "GET", "")).body.combos as { revision: string }[];
      return (await send(config, "DELETE", "?id=free&ifRevision=" + row!.revision)).status;
    };
    expect([await remove(), await remove()]).toEqual([409, 200]);
    expect([config.combos, loadConfig().combos]).toEqual([undefined, undefined]);
  });

  test("a verified read takes over nothing when an unqualified decision model would go to another provider here", async () => {
    const config = baseConfig();
    saveConfig(config);
    armClaudeCodeBaseline(config);
    config.defaultProvider = "b";
    const targets = [{ provider: "c", model: "m3" }];
    writeRawConfig({
      ...config,
      defaultProvider: "a",
      combos: {
        ...config.combos,
        asks: { strategy: "jev", decisionModel: "plain-model", targets },
        named: { strategy: "jev", decisionModel: "a/m1", targets },
      },
    });
    const response = await readAuthoritative(config);
    expect([response.status, response.body.notAdopted]).toEqual([200, ["asks", "named"]]);
    expect(Object.keys(config.combos!)).toEqual(["free"]);
  });

  test("a verified read that cannot take over the file changes nothing in the live config", async () => {
    const targets = [{ provider: "c", model: "m3" }];
    const config = baseConfig();
    saveConfig(config);
    armClaudeCodeBaseline(config);
    config.combos!.local = { alias: "shared", targets };
    const before = structuredClone(config);
    writeRawConfig({
      ...config,
      providers: { ...config.providers, late: baseConfig().providers.b! },
      combos: { ...baseConfig().combos, added: { alias: "shared", targets }, unroutable: { targets: [{ provider: "late", model: "m9" }] } },
    });
    const response = await readAuthoritative(config);
    expect([response.status, response.body.notAdopted]).toEqual([200, ["added", "local", "unroutable"]]);
    expect(config).toEqual(before);
  });

  for (const loaded of [true, false]) {
    test("a refused removal does not separate a combo from the one that decides for it (all providers loaded: " + loaded + ")", async () => {
      const targets = [{ provider: "c", model: "m3" }];
      const decider = (provider: string, model: string) => ({ targets: [{ provider, model }] });
      const judge = (decisionModel: string) => ({ strategy: "jev" as const, decisionModel, targets });
      const config = baseConfig({ combos: { judge: judge("a/m1"), decider: decider("a", "m1") } });
      saveConfig(config);
      armClaudeCodeBaseline(config);
      const providers = loaded ? config.providers : { ...config.providers, late: baseConfig().providers.b! };
      writeRawConfig({ ...config, providers, combos: {
        judge: judge("combo/decider"), decider: decider("b", "m2"), ...(loaded ? {} : { added: decider("late", "m9") }),
      } });
      const [row] = ((await send(config, "GET", "")).body.combos as { id: string; revision: string }[]).filter(combo => combo.id === "judge");
      expect((await send(config, "DELETE", "?id=judge&ifRevision=" + row!.revision)).status).toBe(409);
      expect([config.combos?.judge?.decisionModel, config.combos?.decider?.targets[0]?.provider]).toEqual(loaded ? ["combo/decider", "b"] : ["a/m1", "a"]);
    });
  }

  for (const loaded of [true, false]) {
    test("a refused save does not change what decides for another combo (all providers loaded: " + loaded + ")", async () => {
      const targets = [{ provider: "c", model: "m3" }];
      const only = (provider: string, model: string) => ({ targets: [{ provider, model }] });
      const judge = (decisionModel: string) => ({ strategy: "jev" as const, decisionModel, targets });
      const config = baseConfig({ combos: { judge: judge("combo/decider"), decider: only("a", "m1") } });
      saveConfig(config);
      armClaudeCodeBaseline(config);
      writeRawConfig({
        ...config, providers: loaded ? config.providers : { ...config.providers, late: baseConfig().providers.b! },
        combos: { judge: judge("a/m1"), decider: only("b", "m2"), ...(loaded ? {} : { added: only("late", "m9") }) },
      });
      const row = ((await send(config, "GET", "")).body.combos as { id: string; revision: string }[]).find(combo => combo.id === "decider")!;
      expect((await send(config, "PUT", "", { id: "decider", ifRevision: row.revision, combo: only("c", "m3") })).status).toBe(409);
      expect([config.combos?.judge?.decisionModel, config.combos?.decider?.targets[0]?.provider]).toEqual(loaded ? ["a/m1", "b"] : ["combo/decider", "a"]);
    });
  }

  test("a verified read names a combo whose deciding combo differs from the file", async () => {
    const only = (provider: string, model: string) => ({ targets: [{ provider, model }] });
    const judge = { strategy: "jev" as const, decisionModel: "combo/decider", targets: [{ provider: "c", model: "m3" }] };
    const config = baseConfig({ combos: { judge, decider: only("a", "m1"), plain: only("a", "m1") } });
    saveConfig(config);
    armClaudeCodeBaseline(config);
    writeRawConfig({
      ...config, providers: { ...config.providers, late: baseConfig().providers.b! },
      combos: { ...config.combos, decider: only("b", "m2"), added: only("late", "m9") },
    });
    expect((await readAuthoritative(config)).body.notAdopted).toEqual(["added", "decider", "judge"]);
  });

  for (const edited of ["live", "file"]) {
    test("a combo whose target a redirect sends elsewhere here is not taken over alone (redirect edited in the " + edited + " config)", async () => {
      const only = (provider: string, model: string) => ({ targets: [{ provider, model }] });
      const redirects = { "a/m1": "b/m2" };
      const config = baseConfig({ combos: { free: only("c", "m3"), sent: only("a", "m1") }, ...(edited === "file" ? { blockedModelRedirects: redirects } : {}) });
      saveConfig(config);
      armClaudeCodeBaseline(config);
      config.blockedModelRedirects = redirects;
      writeRawConfig({ ...config, blockedModelRedirects: undefined, combos: { ...config.combos, free: only("a", "m1") } });
      if (edited === "live") expect((await readAuthoritative(config)).body.notAdopted).toEqual(["free", "sent"]);
      const row = ((await send(config, "GET", "")).body.combos as { id: string; revision: string }[]).find(combo => combo.id === "free")!;
      expect((await send(config, "DELETE", "?id=free&ifRevision=" + row.revision)).status).toBe(409);
      expect([config.combos?.free?.targets[0]?.provider, config.blockedModelRedirects]).toEqual(edited === "live" ? ["c", redirects] : ["a", undefined]);
    });
  }

  test("a verified read names a combo whose provider is switched off here and on in the file", async () => {
    const config = baseConfig();
    saveConfig(config);
    armClaudeCodeBaseline(config);
    config.providers.b!.disabled = true;
    writeRawConfig({
      ...config, providers: { ...baseConfig().providers, late: baseConfig().providers.c! },
      combos: { ...config.combos, added: { targets: [{ provider: "late", model: "m9" }] } },
    });
    expect((await readAuthoritative(config)).body.notAdopted).toEqual(["added", "free"]);
  });

  test("a decision model of a provider that is not loaded never goes to the default one, and the next save ends the conflict", async () => {
    const judge = (decisionModel: string) => ({ strategy: "jev" as const, decisionModel, targets: [{ provider: "c", model: "m3" }] });
    const config = baseConfig({ combos: { judge: judge("b/m2") } });
    saveConfig(config);
    armClaudeCodeBaseline(config);
    writeRawConfig({ ...config, providers: { ...config.providers, late: baseConfig().providers.b! }, combos: { judge: judge("late/m9") } });
    const remove = async () => {
      const [row] = (await send(config, "GET", "")).body.combos as { revision: string }[];
      return (await send(config, "DELETE", "?id=judge&ifRevision=" + row!.revision)).status;
    };
    // Taken over alone, its requests would send the conversation to the default provider.
    expect([await remove(), await remove()]).toEqual([409, 409]);
    expect(config.combos?.judge?.decisionModel).toBe("b/m2");
    config.replayRefusalRetryable = true;
    saveConfigPreservingClaudeCode(config);
    expect([config.combos?.judge?.decisionModel, config.providers.late !== undefined]).toEqual(["late/m9", true]);
    expect(await remove()).toBe(200);
  });

  for (const edited of ["live", "file"]) {
    test("a refused removal does not move the combo to another account (account edited in the " + edited + " config)", async () => {
      const openai = { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" } as const;
      const team = (model: string) => ({ targets: [{ provider: "team", model }] });
      const config = baseConfig({
        providers: { ...baseConfig().providers, openai }, combos: { free: team("gpt-5.6-sol") },
        codexAccountNamespaces: { team: edited === "live" ? "pool-a" : "pool-b" },
      });
      saveConfig(config);
      armClaudeCodeBaseline(config);
      if (edited === "live") config.codexAccountNamespaces = { team: "pool-b" };
      writeRawConfig({ ...config, codexAccountNamespaces: { team: "pool-a" }, combos: { free: team("gpt-5.6-terra") } });
      const remove = async () => {
        const [row] = (await send(config, "GET", "")).body.combos as { revision: string }[];
        return (await send(config, "DELETE", "?id=free&ifRevision=" + row!.revision)).status;
      };
      expect(await remove()).toBe(409);
      if (edited === "live") {
        expect([config.codexAccountNamespaces, config.combos]).toEqual([{ team: "pool-b" }, { free: team("gpt-5.6-sol") }]);
        return;
      }
      // Nothing here speaks against the account of the file, so the combo comes with it.
      expect(config.codexAccountNamespaces).toEqual({ team: "pool-a" });
      expect(config.combos?.free?.targets).toMatchObject(team("gpt-5.6-terra").targets);
      expect(await remove()).toBe(200);
      expect([config.combos, loadConfig().combos]).toEqual([undefined, undefined]);
    });
  }

  for (const verified of [false, true]) {
    test("a save gives the file and the live config one account for a combo that was left out (verified read first: " + verified + ")", async () => {
      const openai = { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" } as const;
      for (const edited of ["live", "file"]) {
        const config = baseConfig({ providers: { ...baseConfig().providers, openai }, codexAccountNamespaces: { team: edited === "live" ? "pool-a" : "pool-b" } });
        saveConfig(config);
        armClaudeCodeBaseline(config);
        const moved = { targets: [{ provider: "team", model: "gpt-5.6-terra" }] };
        writeRawConfig({ ...config, codexAccountNamespaces: { team: "pool-a" }, combos: { ...config.combos, moved } });
        if (edited === "live") config.codexAccountNamespaces = { team: "pool-b" };
        if (verified) await readAuthoritative(config);
        config.replayRefusalRetryable = true;
        saveConfigPreservingClaudeCode(config);
        const team = edited === "live" ? "pool-b" : "pool-a";
        for (const state of [config, loadConfig()]) {
          expect(state.codexAccountNamespaces).toEqual({ team });
          expect(state.combos?.moved?.targets).toMatchObject(moved.targets);
        }
      }
    });
  }

  for (const repair of ["PUT", "DELETE"]) {
    test("a combo that the proxy cannot route does not stop a verified read, and " + repair + " repairs it", async () => {
      const config = baseConfig({ combos: { ...baseConfig().combos, plain: { targets: [{ provider: "c", model: "m3" }] } } });
      saveConfig(config);
      armClaudeCodeBaseline(config);
      const listed = async (method: string, query: string) => {
        const { status, body } = await send(config, method, query);
        expect(status).toBe(200);
        return { body, free: (body.combos as { id: string; revision: string; targets: { provider: string }[] }[]).find(combo => combo.id === "free")! };
      };
      const before = await listed("GET", "");
      // Another process moved the combo to a provider that the proxy loads with its next start. The refused removal
      // takes over the row.
      writeRawConfig({
        ...config, providers: { ...config.providers, late: { ...baseConfig().providers.b!, models: ["m9"] } },
        combos: { ...config.combos, free: { targets: [{ provider: "late", model: "m9" }] } },
      });
      expect((await send(config, "DELETE", "?id=free&ifRevision=" + before.free.revision)).status).toBe(409);

      const { body, free } = await listed("POST", "/verify?fence=replace");
      expect(free.targets).toMatchObject([{ provider: "late" }]);
      // The row matches the file, but no request can use it here, so the read confirms no write of it.
      expect(body.notAdopted).toEqual(["free"]);
      const fence = "fence=" + String(body.writeFence);
      const answer = repair === "PUT"
        ? await send(config, "PUT", "?" + fence, { id: "free", ifRevision: free.revision, combo: { targets: [{ provider: "b", model: "m2" }] } })
        : await send(config, "DELETE", "?id=free&ifRevision=" + free.revision + "&" + fence);
      expect(answer.status).toBe(200);
      for (const combos of [config.combos, loadConfig().combos]) {
        expect(combos?.plain).toBeDefined();
        expect(combos?.free?.targets[0]?.provider).toBe(repair === "PUT" ? "b" : undefined);
      }
    });
  }

  test("a verified read drops a combo that only the live config has, also when it was the last one", async () => {
    const config = baseConfig();
    saveConfig(config);
    armClaudeCodeBaseline(config);
    // A create whose recovery failed leaves this behind once another process has removed the row from the file.
    config.combos!.local = { targets: [{ provider: "a", model: "m1" }], decisionModel: "gone/m1" };

    const first = await readAuthoritative(config);
    expect(first.status).toBe(200);
    expect(first.body).not.toHaveProperty("notAdopted");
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

test("deleting the last known combo or routing profile keeps one another process stored", async () => {
  const target = { provider: "a", model: "m1" };
  for (const [key, path, entry] of [
    ["combos", "combos", { strategy: "failover", targets: [target] }],
    ["routingProfiles", "routing-profiles", { alias: "ocx/known", candidates: [target] }],
  ] as const) {
    const config = baseConfig({ combos: undefined, [key]: { known: entry } });
    saveConfig(config);
    armClaudeCodeBaseline(config);
    const remove = async (id: string) => {
      const req = new Request(`http://localhost/api/${path}?id=${id}`, { method: "DELETE", headers: { host: "localhost" } });
      return (await handleManagementAPI(req, new URL(req.url), config, { createManagementConvergeCodex: catalogConvergenceFactory() }))!.status;
    };
    writeRawConfig({ ...config, [key]: { known: entry, stored: { ...entry, ...(key === "routingProfiles" ? { alias: "ocx/stored" } : {}) } } });
    expect(await remove("known")).toBe(200);
    expect([key, Object.keys(loadConfig()[key] ?? {}), Object.keys(config[key] ?? {})]).toEqual([key, ["stored"], ["stored"]]);
    expect(await remove("stored")).toBe(200);
    expect([key, Object.keys(loadConfig()[key] ?? {})]).toEqual([key, []]);
  }
});
