import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as agyDiscovery from "../../src/adapters/agy-acp/live-models";
import * as agyProfiles from "../../src/adapters/agy-acp/profiles";
import * as cursorProbe from "../../src/adapters/cursor-acp/probe";
import { buildClientContribution, type PiProviderBlock } from "../../src/clients/config-export";
import { gatherRoutedModels } from "../../src/codex/catalog";
import { clearModelCache } from "../../src/codex/model-cache";
import { providerConfigSeed } from "../../src/providers/derive";
import { getProviderRegistryEntry } from "../../src/providers/registry";
import { resolveModelPolicy } from "../../src/providers/resolved-model-policy";
import { routedProviderConfig } from "../../src/providers/routed-config";
import { declaredModelInputModalities, listManagementModelRows, toExportModel } from "../../src/server/management/model-rows";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { requiresVisionPreprocessing } from "../../src/vision/plan";

type Patch = Partial<OcxProviderConfig>;

/** A saved preset row, with the vision sidecar off so only declared and reported modalities show. */
function config(name: string, patch: Patch = {}): OcxConfig {
  return {
    port: 10100, defaultProvider: name, visionSidecar: { enabled: false },
    providers: { [name]: { ...providerConfigSeed(getProviderRegistryEntry(name)!), ...patch } },
  };
}

async function published(cfg: OcxConfig): Promise<Record<string, string[] | undefined>> {
  return Object.fromEntries((await gatherRoutedModels(cfg)).map(row => [row.id, row.inputModalities]));
}

const spies: Array<{ mockRestore(): void }> = [];

/** Replace the local CLI probe; `reported` is what each discovered model carries as `inputModalities`. */
function reportModels(name: string, reported: Record<string, unknown>): void {
  const models = Object.entries(reported).map(([id, inputModalities]) => ({
    id, agyThoughtLevels: { efforts: [], current: undefined }, ...(inputModalities === undefined ? {} : { inputModalities }),
  }));
  if (name === "cursor-acp") {
    spies.push(spyOn(cursorProbe, "discoverCursorAcpModels")
      .mockResolvedValue({ ok: true, models } as unknown as Awaited<ReturnType<typeof cursorProbe.discoverCursorAcpModels>>));
    return;
  }
  spies.push(spyOn(agyProfiles, "agyCatalogSelection").mockReturnValue({ name: "default", authority: "fixture" }));
  spies.push(spyOn(agyDiscovery, "discoverAgyModels")
    .mockResolvedValue({ ok: true, models } as Awaited<ReturnType<typeof agyDiscovery.discoverAgyModels>>));
}

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  clearModelCache();
});

describe("provider-wide input modalities", () => {
  test("a saved row without modalities publishes the registry default, and noVisionModels keeps a model text-only", async () => {
    expect((await published(config("grok-acp")))["grok-4.7"]).toEqual(["text", "image"]);
    const codebuddy = await published(config("codebuddy-cn", { liveModels: false }));
    expect(codebuddy["glm-5v-turbo"]).toEqual(["text", "image"]);
    expect(codebuddy["glm-4.7"]).toEqual(["text"]);
    const saved = await published(config("codebuddy-cn", { liveModels: false, noVisionModels: ["glm-5v-turbo"] }));
    expect([saved["glm-5v-turbo"], saved["glm-4.7"]]).toEqual([["text"], ["text"]]);
    const renamed = config("codebuddy-cn", { liveModels: false, noVisionModels: undefined });
    renamed.providers = { mine: renamed.providers["codebuddy-cn"]! };
    const renamedRows = await published(renamed);
    const routed = routedProviderConfig("mine", renamed.providers["mine"]!);
    expect(["glm-5v-turbo", "glm-4.7"].map(id => requiresVisionPreprocessing(renamed, routed, id, "mine"))).toEqual([false, true]);
    const operator = config("codebuddy-cn", { inputModalities: ["text", "image"], noVisionModels: ["glm-5v-turbo"] });
    expect(declaredModelInputModalities(operator, "codebuddy-cn", "glm-4.7")).toEqual(["text"]);
    Object.assign(operator.providers["codebuddy-cn"]!, { adapter: "openai-chat", baseUrl: "https://relay.example/v1" });
    expect(declaredModelInputModalities(operator, "codebuddy-cn", "glm-4.7")).toEqual(["text", "image"]);
    expect([renamedRows["glm-5v-turbo"], renamedRows["glm-4.7"]]).toEqual([["text", "image"], ["text"]]);
  });

  test("a Kiro model the registry lists as text-only stays so until the operator declares otherwise", async () => {
    expect(await published(config("kiro"))).toMatchObject({ "glm-5": ["text"], "claude-opus-5": ["text", "image"] });
    const declared = config("kiro", { modelInputModalities: { "glm-5": ["text", "image"] } });
    expect((await published(declared))["glm-5"]).toEqual(["text", "image"]);
    const describes = (cfg: OcxConfig) =>
      requiresVisionPreprocessing(cfg, routedProviderConfig("kiro", cfg.providers["kiro"]!), "glm-5", "kiro");
    expect([describes(config("kiro")), describes(declared)]).toEqual([true, false]);
  });

  test("operator declarations outrank the registry default, and the narrower one wins", async () => {
    const rows = await published(config("grok-acp", {
      inputModalities: ["text"],
      modelInputModalities: { "grok-4.7": ["text", "image"] },
      modelCapabilities: { "grok-4.6": { inputModalities: ["text", "audio"] } },
    }));
    expect(rows).toMatchObject({ "grok-4.7": ["text", "image"], "grok-4.6": ["text", "audio"], "grok-4.5": ["text"] });
  });

  test.each(["cursor-acp", "antigravity-acp"])("%s discovery evidence sits between operator and registry declarations", async name => {
    reportModels(name, {
      "live-text": ["text"], "live-audio": ["text", "image", "audio"], "live-silent": undefined,
      "live-malformed": ["text", 7], "live-no-text": ["image"], "operator-exact": ["text"],
    });
    const exact: Patch = { models: [], modelCapabilities: { "operator-exact": { inputModalities: ["text", "image"] } } };
    expect(await published(config(name, exact))).toMatchObject({
      "live-text": ["text"], "live-audio": ["text", "image", "audio"], "live-silent": ["text", "image"],
      "live-malformed": ["text", "image"], "live-no-text": ["text", "image"], "operator-exact": ["text", "image"],
    });
    expect((await published(config(name, { ...exact, inputModalities: ["text"] })))["live-audio"]).toEqual(["text"]);
  });

  test("provenance names who declared the provider-wide list", () => {
    const resolve = (patch: Patch) => resolveModelPolicy({
      providerName: "grok-acp", modelId: "grok-4.7", transportMatchedRegistry: true,
      registryEntry: getProviderRegistryEntry("grok-acp")!, provider: config("grok-acp", patch).providers["grok-acp"]!,
    });
    expect(resolve({}).model.inputModalities).toEqual(["text", "image"]);
    expect(resolve({}).provenance.model.inputModalities).toBe("registry");
    expect(resolve({ inputModalities: ["text"] }).model.inputModalities).toEqual(["text"]);
    expect(resolve({ inputModalities: ["text"] }).provenance.model.inputModalities).toBe("operator");
  });

  test("Aside receives image support and session headers, and never a modality its schema rejects", async () => {
    const cfg = config("antigravity-acp", {
      liveModels: false, modelCapabilities: { "gemini-4-neon": { inputModalities: ["text", "image", "audio", "video"] } },
    });
    cfg.customModels = [{ id: "custom", provider: "antigravity-acp", modelId: "my-model", displayName: "Mine", addedAt: "2026-01-01" }];
    const rows = await listManagementModelRows(cfg, { models: await gatherRoutedModels(cfg) });
    expect(rows.find(row => row.id === "gemini-3.8-flash")?.capabilitySources?.inputModalities).toBe("reported");
    const block = buildClientContribution("aside", {
      baseUrl: "http://127.0.0.1:10100/v1", config: cfg, models: rows.map(toExportModel),
    }).fragments[0]!.value as PiProviderBlock;
    expect(block.compat).toEqual({ sendSessionAffinityHeaders: true, supportsDeveloperRole: false });
    const acp = block.models.filter(model => model.id.startsWith("antigravity-acp/"));
    expect(acp.map(model => model.id)).toContain("antigravity-acp/my-model");
    expect(new Set(acp.map(model => model.input.join()))).toEqual(new Set(["text,image"]));
  });
});
