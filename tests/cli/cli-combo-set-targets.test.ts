import { parseComboList, toPutBody } from "../../gui/src/combo-workspace-data";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { getConfigPath, saveConfig } from "../../src/config";
import { handleComboCommand } from "../../src/cli/combo";
import type { RuntimeApiDeps } from "../../src/cli/runtime-api";
import { handleComboRoutes } from "../../src/server/management/combo-routes";
import type { OcxConfig } from "../../src/types";
import { createTempHome, type TempHome } from "../helpers/temp-home";

// #7579: `ocx combo set <id> --targets ...` without --strategy used to send a fresh failover body,
// so a JEV combo silently stopped being JEV and lost its decision method, quota policy and pin.
const jevPolicy = {
  strategy: "jev",
  decisionProvider: "tev",
  decisionTimeoutMs: 6000,
  decisionQuotaSignals: true,
  decisionQuotaTiers: { moderate: 40 },
  sessionPin: { ttlMs: 1_200_000 },
};
let home: TempHome;
let config: OcxConfig;
let errors: string[];
let log: ReturnType<typeof spyOn>;
let error: ReturnType<typeof spyOn>;

beforeEach(() => {
  home = createTempHome("ocx-combo-set-targets-");
  errors = [];
  log = spyOn(console, "log").mockImplementation(() => {});
  error = spyOn(console, "error").mockImplementation((...parts: unknown[]) => { errors.push(parts.join(" ")); });
  config = {
    port: 10100,
    defaultProvider: "fixture",
    providers: {
      fixture: { adapter: "openai-chat", baseUrl: "https://fixture.invalid/v1", models: ["m", "n"] },
      tev: { adapter: "jev-decision", baseUrl: "https://decision.fixture.invalid/v1/systemone", defaultModel: "tev1:4b" },
    },
    combos: {
      auto: { ...jevPolicy, targets: [{ provider: "fixture", model: "m" }] },
      judged: { strategy: "jev", decisionModel: "fixture/n", targets: [{ provider: "fixture", model: "m" }] },
    },
  } as OcxConfig;
  saveConfig(config);
});
afterEach(() => { log.mockRestore(); error.mockRestore(); home.remove(); });

const deps: RuntimeApiDeps = {
  findLiveProxy: async () => ({ pid: null, port: 14000, source: "runtime" }),
  fetchImpl: (async (_input, init) => {
    const req = new Request("http://127.0.0.1/api/combos", { method: init?.method ?? "GET", ...(init?.body ? { headers: { "content-type": "application/json" }, body: String(init.body) } : {}) });
    const response = await handleComboRoutes({ req, url: new URL(req.url), config, deps: {}, version: "fixture", trustedLoopbackIngress: true, guiSessionIssuance: null,
      convergeCodexCatalog: async () => ({ status: "committed", changed: false, degraded: false, notices: [] }), syncClaudeAgentDefsBestEffort: async () => {} });
    if (!response) throw new Error("missing combo response");
    return response;
  }) as typeof fetch,
};
const stored = () => JSON.parse(readFileSync(getConfigPath(), "utf8")).combos as Record<string, Record<string, unknown>>;

test.each([
  { name: "edit", args: ["set", "auto", "--display-name", "CLI edit"] },
  { name: "rename", args: ["set", "renamed", "--rename-from", "auto"] },
])("combo set refuses a concurrent $name without replacing the newer save", async ({ args }) => {
  const fetch = deps.fetchImpl!;
  let puts = 0;
  let savedByOtherClient: string | undefined;
  const concurrentDeps: RuntimeApiDeps = {
    ...deps,
    fetchImpl: (async (input, init) => {
      if (init?.method === "PUT" && ++puts === 1) {
        const newer = await fetch(input, {
          ...init,
          body: JSON.stringify({ id: "auto", combo: { ...config.combos!.auto, description: "Saved by another client" } }),
        });
        expect(newer.status).toBe(200);
        savedByOtherClient = readFileSync(getConfigPath(), "utf8");
      }
      return fetch(input, init);
    }) as typeof fetch,
  };

  const exitCode = await handleComboCommand([...args, "--json"], concurrentDeps);
  expect(puts).toBe(1);
  expect(savedByOtherClient).toBeDefined();
  expect(readFileSync(getConfigPath(), "utf8") === savedByOtherClient).toBe(true);
  expect(exitCode).toBe(5);
  expect(errors.join("\n")).toContain("Review the current combos with ocx combo list --json");
  expect(log).not.toHaveBeenCalled();
});

describe("ocx combo set --targets keeps the stored strategy (#7579)", () => {
  test("replacing a JEV combo's targets keeps JEV and its whole policy", async () => {
    expect(await handleComboCommand(["set", "auto", "--targets", "fixture/n,fixture/m:2", "--json"], deps)).toBe(0);
    expect(stored().auto).toMatchObject({ ...jevPolicy, targets: [{ provider: "fixture", model: "n" }, { provider: "fixture", model: "m", weight: 2 }] });
    expect(await handleComboCommand(["set", "judged", "--targets", "fixture/n", "--json"], deps)).toBe(0);
    expect(stored().judged).toMatchObject({ strategy: "jev", decisionModel: "fixture/n", targets: [{ provider: "fixture", model: "n" }] });
  });

  test("targets the kept JEV policy rejects fail with a message naming that policy, without writing", async () => {
    const before = readFileSync(getConfigPath(), "utf8");
    expect(await handleComboCommand(["set", "auto", "--targets", "tev/tev1:4b", "--json"], deps)).toBe(1);
    expect(readFileSync(getConfigPath(), "utf8")).toBe(before);
    expect(errors.join("\n")).toContain("--targets keeps the stored jev strategy with its decision method, quota policy and session pin");
    // A rejected combo that was not JEV keeps the generic message.
    config.combos!.plain = { strategy: "failover", targets: [{ provider: "fixture", model: "m" }] };
    saveConfig(config);
    errors.length = 0;
    expect(await handleComboCommand(["set", "plain", "--targets", "tev/tev1:4b", "--json"], deps)).toBe(1);
    expect(errors.join("\n")).not.toContain("jev");
  });

  test("the kept-JEV message covers a refused JEV setting and leaves unrelated refusals generic", async () => {
    config.providers!.tev!.disabled = true;
    saveConfig(config);
    const before = readFileSync(getConfigPath(), "utf8");
    expect(await handleComboCommand(["set", "auto", "--targets", "fixture/n", "--json"], deps)).toBe(1);
    expect(errors.join("\n")).toContain("the kept jev settings");
    errors.length = 0;
    // A rename onto an existing combo is refused for its own reason, not for the kept policy.
    expect(await handleComboCommand(["set", "judged", "--rename-from", "auto", "--targets", "fixture/n", "--json"], deps)).toBe(5);
    expect(errors.join("\n")).not.toContain("jev");
    expect(readFileSync(getConfigPath(), "utf8")).toBe(before);
  });

  test("JEV-only flags with replaced targets are checked against the stored strategy", async () => {
    expect(await handleComboCommand(["set", "auto", "--targets", "fixture/n", "--session-pin", "1h", "--json"], deps)).toBe(0);
    expect(stored().auto).toMatchObject({ ...jevPolicy, sessionPin: { ttlMs: 3_600_000 }, targets: [{ provider: "fixture", model: "n" }] });
    config.combos!.plain = { strategy: "failover", targets: [{ provider: "fixture", model: "m" }] };
    saveConfig(config);
    expect(await handleComboCommand(["set", "plain", "--targets", "fixture/n", "--session-pin", "1h", "--json"], deps)).toBe(2);
    expect(stored().plain).toMatchObject({ strategy: "failover", targets: [{ provider: "fixture", model: "m" }] });
  });

  test("an explicit strategy still switches away from JEV, and a new combo still defaults to failover", async () => {
    expect(await handleComboCommand(["set", "auto", "--targets", "fixture/n", "--strategy", "failover", "--json"], deps)).toBe(0);
    expect(stored().auto).toMatchObject({ strategy: "failover", targets: [{ provider: "fixture", model: "n" }] });
    for (const field of ["decisionProvider", "decisionTimeoutMs", "decisionQuotaSignals", "decisionQuotaTiers", "sessionPin"]) expect(stored().auto).not.toHaveProperty(field);
    expect(await handleComboCommand(["set", "fresh", "--targets", "fixture/m", "--json"], deps)).toBe(0);
    expect(stored().fresh).toMatchObject({ strategy: "failover", targets: [{ provider: "fixture", model: "m" }] });
  });
});

test("an ordinary dashboard save preserves a metered flag cleared by the CLI", async () => {
  config.combos!.chain = {
    strategy: "failover",
    targets: [{ provider: "fixture", model: "m", metered: true }],
  };
  saveConfig(config);
  const loaded = await deps.fetchImpl!("http://127.0.0.1/api/combos");
  const draft = parseComboList(await loaded.json()).find(combo => combo.id === "chain")!;
  expect(draft.targets[0]?.metered).toBe(true);

  const targetsPath = getConfigPath() + ".targets.json";
  writeFileSync(targetsPath, JSON.stringify([{ provider: "fixture", model: "m", metered: false }]));
  expect(await handleComboCommand(["set", "chain", "--targets-file", targetsPath, "--json"], deps)).toBe(0);
  expect((stored().chain!.targets as unknown[])[0]).not.toHaveProperty("metered");
  expect(config.combos!.chain!.targets[0]?.metered).toBeFalsy();

  const response = await deps.fetchImpl!("http://127.0.0.1/api/combos", {
    method: "PUT",
    body: JSON.stringify(toPutBody({ ...draft, displayName: "Renamed display" })),
  });
  expect(response.status).toBe(200);
  expect(stored().chain).toMatchObject({
    displayName: "Renamed display",
    targets: [{ provider: "fixture", model: "m" }],
  });
  expect((stored().chain!.targets as unknown[])[0]).not.toHaveProperty("metered");
  expect(config.combos!.chain!.targets[0]?.metered).toBeFalsy();
});
