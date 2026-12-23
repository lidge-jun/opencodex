import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../../src/config";
import { sanitizeCapabilityDeclarationsForLoad } from "../../src/config/load-degrade";
import { modelCapabilityProbesConfigError, pruneModelCapabilityProbes } from "../../src/config/provider-validation";
import { handleManagementAPI } from "../../src/server/management-api";
import { providerEditorConfigDTO } from "../../src/server/auth-cors";
import { modelCapabilitySourceResolver } from "../../src/server/management/model-capability-sources";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { catalogConvergenceFactory } from "../helpers/catalog-convergence";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const AT = "2026-11-13T10:00:00.000Z";

describe("modelCapabilityProbes validation", () => {
  test("accepts sparse rows with true axis flags and an ISO UTC timestamp", () => {
    expect(modelCapabilityProbesConfigError(undefined)).toBeNull();
    expect(modelCapabilityProbesConfigError({ m: { probedAt: AT, inputModalities: true } })).toBeNull();
    expect(modelCapabilityProbesConfigError({ m: { probedAt: "2026-11-13T10:00:00Z", reasoningEfforts: true } })).toBeNull();
  });
  for (const value of [[], "x", { m: null }, { m: { probedAt: AT } }, { m: { probedAt: AT, inputModalities: false } },
    { m: { probedAt: "yesterday", inputModalities: true } }, { m: { probedAt: AT, inputModalities: true, extra: true } },
    { " m": { probedAt: AT, inputModalities: true } }, JSON.parse(`{"__proto__":{"probedAt":"${AT}","inputModalities":true}}`)]) {
    test(`rejects ${JSON.stringify(value)}`, () => expect(modelCapabilityProbesConfigError(value)).not.toBeNull());
  }
  test("load degradation drops malformed provenance only", () => {
    const parsed = { providers: { p: { adapter: "openai-chat", modelCapabilityProbes: { m: { probedAt: "bad", inputModalities: true } } } } };
    const warnings: string[] = [];
    sanitizeCapabilityDeclarationsForLoad(parsed, message => warnings.push(message));
    expect(parsed.providers.p).toEqual({ adapter: "openai-chat" } as any);
    expect(warnings).toHaveLength(1);
  });
  test("load degradation drops a malformed reasoning choice mark with a warning", () => {
    const parsed = { providers: { p: { adapter: "openai-chat", userReasoningEffortModels: [3], modelReasoningEfforts: { m: ["low"] } } } };
    const warnings: string[] = [];
    sanitizeCapabilityDeclarationsForLoad(parsed, message => warnings.push(message));
    expect(parsed.providers.p).toEqual({ adapter: "openai-chat", modelReasoningEfforts: { m: ["low"] } });
    expect(warnings).toHaveLength(1);
  });
  test("load repair of malformed input modalities drops only the repaired model's modality flag", () => {
    const parsed = { providers: { p: { adapter: "openai-chat",
      modelCapabilities: { m: { inputModalities: ["text", "hologram"] }, n: { inputModalities: ["text", "image"] } },
      modelReasoningEfforts: { m: ["low"] },
      modelCapabilityProbes: { m: { probedAt: AT, inputModalities: true, reasoningEfforts: true }, n: { probedAt: AT, inputModalities: true } } } } };
    sanitizeCapabilityDeclarationsForLoad(parsed, () => {});
    expect(parsed.providers.p.modelCapabilities).toEqual({ m: { inputModalities: ["text"] }, n: { inputModalities: ["text", "image"] } } as any);
    expect(parsed.providers.p.modelCapabilityProbes).toEqual({ m: { probedAt: AT, reasoningEfforts: true }, n: { probedAt: AT, inputModalities: true } } as any);
  });
  test("prune keeps only flags whose declaration exists and removes the empty field", () => {
    const row = { adapter: "openai-chat", baseUrl: "https://example.test/v1",
      modelCapabilities: { a: { inputModalities: ["text"] } }, modelReasoningEfforts: { a: ["low"] },
      modelCapabilityProbes: { a: { probedAt: AT, inputModalities: true, reasoningEfforts: true }, b: { probedAt: AT, inputModalities: true } },
    } as OcxProviderConfig;
    const stored = row.modelCapabilityProbes;
    expect(pruneModelCapabilityProbes(row, [["a", "reasoningEfforts"]])).toBe(true);
    expect(row.modelCapabilityProbes).toEqual({ a: { probedAt: AT, inputModalities: true } });
    expect(stored!.a!.reasoningEfforts).toBe(true);
    pruneModelCapabilityProbes(row, [["a", "inputModalities"]]);
    expect("modelCapabilityProbes" in row).toBe(false);
  });
});

describe("modelCapabilityProbes management round trip", () => {
  let home: string;
  let previous: Record<string, string | undefined>;
  beforeEach(() => {
    previous = { OPENCODEX_HOME: process.env.OPENCODEX_HOME, CODEX_HOME: process.env.CODEX_HOME };
    home = mkdtempSync(join(tmpdir(), "ocx-probe-provenance-"));
    process.env.OPENCODEX_HOME = home;
    process.env.CODEX_HOME = join(home, "codex");
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    removeTreeWithRetry(home);
  });
  const fixture = (): OcxConfig => ({ port: 0, defaultProvider: "caps", providers: { caps: {
    adapter: "openai-chat", baseUrl: "https://example.test/v1", liveModels: false, models: ["m", "n"],
    modelCapabilities: { m: { inputModalities: ["text", "image"], contextTier: "long_context" }, n: { inputModalities: ["text"] } },
    modelReasoningEfforts: { m: ["low", "high"] },
    modelCapabilityProbes: { m: { probedAt: AT, inputModalities: true, reasoningEfforts: true }, n: { probedAt: AT, inputModalities: true } },
  } } });
  const request = async (live: OcxConfig, method: string, path: string, body?: unknown) => {
    const url = new URL(`http://127.0.0.1${path}`);
    const response = (await handleManagementAPI(new Request(url, { method, headers: { Host: "127.0.0.1", "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), url, live,
    { createManagementConvergeCodex: catalogConvergenceFactory() }))!;
    return { status: response.status, body: await response.json() as any };
  };

  test("GET exposes it, unrelated PATCH keeps it, manual modality PATCH drops only that axis", async () => {
    const live = fixture();
    saveConfig(live);
    const listed = await request(live, "GET", "/api/providers");
    expect(listed.body.find((row: any) => row.name === "caps").modelCapabilityProbes).toEqual(fixture().providers.caps!.modelCapabilityProbes);
    expect((await request(live, "PATCH", "/api/providers?name=caps", { contextWindow: 64000 })).status).toBe(200);
    expect(loadConfig().providers.caps!.modelCapabilityProbes).toEqual(fixture().providers.caps!.modelCapabilityProbes);
    expect((await request(live, "PATCH", "/api/providers?name=caps", { modelCapabilities: { m: { inputModalities: ["text"] } } })).status).toBe(200);
    expect(loadConfig().providers.caps!.modelCapabilityProbes).toEqual({
      m: { probedAt: AT, reasoningEfforts: true }, n: { probedAt: AT, inputModalities: true } });
    expect((await request(live, "PATCH", "/api/providers?name=caps", { modelCapabilities: null })).status).toBe(200);
    expect(loadConfig().providers.caps!.modelCapabilityProbes).toEqual({ m: { probedAt: AT, reasoningEfforts: true } });
  });

  test("same-name POST carries it when omitted and rejects a malformed value", async () => {
    const live = fixture();
    saveConfig(live);
    const form = { adapter: "openai-chat", baseUrl: "https://example.test/v1", liveModels: false, models: ["m", "n"] };
    expect((await request(live, "POST", "/api/providers", { name: "caps", provider: { ...form, modelCapabilityProbes: { m: { probedAt: "x" } } } })).status).toBe(400);
    expect((await request(live, "POST", "/api/providers", { name: "caps", provider: form })).status).toBe(200);
    // An unrelated same-destination save keeps the probe-written ladder and both flags.
    expect(loadConfig().providers.caps!.modelReasoningEfforts).toEqual({ m: ["low", "high"] });
    expect(loadConfig().providers.caps!.modelCapabilityProbes).toEqual(fixture().providers.caps!.modelCapabilityProbes);
  });

  test("same-name POST that changes a probed declaration drops only that flag", async () => {
    const live = fixture();
    saveConfig(live);
    const form = { adapter: "openai-chat", baseUrl: "https://example.test/v1", liveModels: false, models: ["m", "n"],
      modelCapabilities: { m: { inputModalities: ["text"] }, n: { inputModalities: ["text"] } }, modelReasoningEfforts: { m: ["low"] } };
    expect((await request(live, "POST", "/api/providers", { name: "caps", provider: form })).status).toBe(200);
    expect(loadConfig().providers.caps!.modelCapabilityProbes).toEqual({ n: { probedAt: AT, inputModalities: true } });
  });

  test("same-name POST to another destination does not carry the probe-written ladder or provenance", async () => {
    const live = fixture();
    saveConfig(live);
    const form = { adapter: "openai-chat", baseUrl: "https://other.example.test/v1", liveModels: false, models: ["m", "n"] };
    expect((await request(live, "POST", "/api/providers", { name: "caps", provider: form })).status).toBe(200);
    expect(loadConfig().providers.caps!.modelReasoningEfforts).toBeUndefined();
    expect(loadConfig().providers.caps!.modelCapabilityProbes).toBeUndefined();
  });

  test("PATCH to another destination keeps declarations but drops probe provenance", async () => {
    const live = fixture();
    saveConfig(live);
    expect((await request(live, "PATCH", "/api/providers?name=caps", { baseUrl: "https://other.example.test/v1" })).status).toBe(200);
    const reloaded = loadConfig().providers.caps!;
    expect(reloaded.modelCapabilities).toEqual(fixture().providers.caps!.modelCapabilities);
    expect(reloaded.modelReasoningEfforts).toEqual(fixture().providers.caps!.modelReasoningEfforts);
    expect(reloaded.modelCapabilityProbes).toBeUndefined();
    expect(live.providers.caps!.modelCapabilityProbes).toBeUndefined();
  });

  test("batch editor save drops flags on a changed declaration or destination and keeps the rest", async () => {
    const live = fixture();
    saveConfig(live);
    const baseline = providerEditorConfigDTO(loadConfig());
    const next = structuredClone(baseline);
    (next.providers.caps as any).modelCapabilities = { ...(next.providers.caps as any).modelCapabilities, m: { inputModalities: ["text"], contextTier: "long_context" } };
    expect((await request(live, "PUT", "/api/providers", { baseline, next })).status).toBe(200);
    expect(loadConfig().providers.caps!.modelCapabilityProbes).toEqual({
      m: { probedAt: AT, reasoningEfforts: true }, n: { probedAt: AT, inputModalities: true } });

    const moved = providerEditorConfigDTO(loadConfig());
    const elsewhere = structuredClone(moved);
    (elsewhere.providers.caps as any).baseUrl = "https://other.example.test/v1";
    expect((await request(live, "PUT", "/api/providers", { baseline: moved, next: elsewhere })).status).toBe(200);
    expect(loadConfig().providers.caps!.modelCapabilityProbes).toBeUndefined();
  });

  test("batch editor marks a changed reasoning ladder and includes its mark in the editor export", async () => {
    const live = fixture();
    saveConfig(live);
    const baseline = providerEditorConfigDTO(loadConfig());
    const next = structuredClone(baseline);
    next.providers.caps!.modelReasoningEfforts = { m: ["low"] };
    expect((await request(live, "PUT", "/api/providers", { baseline, next })).status).toBe(200);
    const saved = loadConfig();
    expect(saved.providers.caps!.userReasoningEffortModels).toEqual(["m"]);
    expect(providerEditorConfigDTO(saved).providers.caps!.userReasoningEffortModels).toEqual(["m"]);
  });

  test("batch editor rejects a malformed user mark and saves nothing", async () => {
    const live = fixture();
    saveConfig(live);
    for (const mark of ["model", 42, { m: true }, ["m", 42]]) {
      const baseline = providerEditorConfigDTO(loadConfig());
      const next = structuredClone(baseline);
      Object.assign(next.providers.caps!, { modelReasoningEfforts: { m: ["low"] }, userReasoningEffortModels: mark });
      const response = await request(live, "PUT", "/api/providers", { baseline, next });
      expect([mark, response.status]).toEqual([mark, 400]);
      expect(loadConfig().providers.caps!.userReasoningEffortModels).toBeUndefined();
    }
  });

  test("model-settings edit of a probed ladder makes it manual and stays sparse", async () => {
    const live = fixture();
    live.providers.caps!.modelCapabilityProbes = { m: { probedAt: AT, reasoningEfforts: true } };
    saveConfig(live);
    const response = await request(live, "PUT", "/api/model-settings", { provider: "caps", modelId: "m", reasoningEfforts: ["low", "high"] });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ changed: true, saved: true });
    expect("modelCapabilityProbes" in loadConfig().providers.caps!).toBe(false);
  });
});

describe("capability source of a probe-written ladder", () => {
  const config = (flag: boolean): OcxConfig => ({ port: 0, defaultProvider: "caps", providers: { caps: {
    adapter: "openai-chat", baseUrl: "https://example.test/v1", models: ["m"],
    reasoningEfforts: ["low", "medium", "high"], modelReasoningEfforts: { m: ["low", "medium", "high"] },
    ...(flag ? { modelCapabilityProbes: { m: { probedAt: AT, reasoningEfforts: true } } } : {}),
  } } } as OcxConfig);
  const source = (flag: boolean) => modelCapabilitySourceResolver(config(flag))(
    { provider: "caps", id: "m" } as any,
    { reasoningOverridden: false, reasoningEfforts: ["low", "medium", "high"] },
  ).capabilitySources.reasoningEfforts;

  test("a probe that confirmed the inherited ladder is labeled probed, an unprobed one reported", () => {
    expect(source(true)).toBe("probed");
    expect(source(false)).toBe("reported");
  });
});

test("one malformed entry does not cost the other models their user mark", () => {
  const config = { providers: { relay: { userReasoningEffortModels: ["model", 42, "", "constructor", "other"] }, broken: { userReasoningEffortModels: "model" } } };
  const warnings: string[] = [];
  sanitizeCapabilityDeclarationsForLoad(config, message => warnings.push(message));
  expect(config.providers.relay.userReasoningEffortModels).toEqual(["model", "other"]);
  expect(config.providers.broken).toEqual({} as never);
  expect(warnings).toHaveLength(2);
});
