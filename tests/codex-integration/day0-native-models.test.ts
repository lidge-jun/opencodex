import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadCatalogTemplate,
  nativeEffortClamp,
  nativeModelRows,
  nativeOpenAiSlugs,
} from "../../src/codex/catalog";
import {
  recordDiscoveredNativeModels,
  resetDiscoveredNativeModelsForTests,
} from "../../src/codex/catalog/discovered-natives";
import {
  accountBoundNativeOpenAiSlugs,
  observedAccountBoundNativeEntries,
  observedReserveCatalogSource,
} from "../../src/codex/catalog/metadata";
import {
  NATIVE_OPENAI_MODELS,
  NATIVE_RESERVE_MODEL,
  resetConfiguredNativeOpenAiModelsForTests,
  setConfiguredNativeOpenAiModels,
} from "../../src/codex/catalog/native-models";
import { loadCatalogForSync, resolveCatalogSourceForGather } from "../../src/codex/catalog/bundled";
import type { CatalogGatherEvidenceSession } from "../../src/codex/catalog/filesystem-evidence";
import { pinnedNativeModelRows } from "../../src/codex/catalog/pinned-models";
import { refreshConfigDerivedRegistries } from "../../src/config/derived-registries";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

/** A model this release has no static row for, shaped like the rows openai/codex ships today. */
const FUTURE = "gpt-6.4-sol";

function shippedRow(slug: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const source = pinnedNativeModelRows().find(row => row.slug === "gpt-6.3-astra")!;
  return { ...structuredClone(source), slug, display_name: "GPT-6.4-Sol", ...extra };
}

let root: string;
let previous: { ocx: string | undefined; codex: string | undefined };

beforeEach(() => {
  previous = { ocx: process.env.OPENCODEX_HOME, codex: process.env.CODEX_HOME };
  root = mkdtempSync(join(tmpdir(), "ocx-day0-native-"));
  process.env.OPENCODEX_HOME = join(root, "ocx");
  process.env.CODEX_HOME = join(root, "codex");
  mkdirSync(process.env.OPENCODEX_HOME);
  mkdirSync(process.env.CODEX_HOME);
  resetDiscoveredNativeModelsForTests();
  resetConfiguredNativeOpenAiModelsForTests();
});

afterEach(() => {
  resetDiscoveredNativeModelsForTests();
  resetConfiguredNativeOpenAiModelsForTests();
  for (const [key, value] of [["OPENCODEX_HOME", previous.ocx], ["CODEX_HOME", previous.codex]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  removeTreeWithRetry(root);
});

describe("native list with an empty live catalog", () => {
  test("a restarted process lists discovered and configured natives with their own limits", () => {
    const config = {
      port: 10100, defaultProvider: "openai",
      providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward", models: ["gpt-7-nova"] } },
    } as OcxConfig;
    recordDiscoveredNativeModels([shippedRow(FUTURE, { context_window: 600_000, max_context_window: 900_000 })], "0.200.0");
    // Forget the in-memory registries, then load them the way a new process does.
    resetDiscoveredNativeModelsForTests();
    expect(nativeOpenAiSlugs()).not.toContain(FUTURE);
    refreshConfigDerivedRegistries(config);

    // An unreadable catalog leaves only the registries to answer from.
    writeFileSync(join(process.env.CODEX_HOME!, "config.toml"),
      `model_catalog_json = "${join(root, "missing.json").replaceAll("\\", "/")}"\n`);
    expect(nativeOpenAiSlugs()).toEqual(expect.arrayContaining([FUTURE, "gpt-7-nova"]));
    // Neither account-gated nor retired ids ride along.
    expect(nativeOpenAiSlugs()).not.toContain("gpt-daybreak-blue-latest");
    expect(nativeOpenAiSlugs()).not.toContain("gpt-5.4");
    const rows = nativeModelRows(config);
    expect(rows.find(row => row.slug === FUTURE)).toMatchObject({ disabled: false, contextWindow: 600_000 });
    expect(rows.find(row => row.slug === "gpt-7-nova")).toMatchObject({ disabled: false, contextWindow: 272_000 });
    expect(NATIVE_OPENAI_MODELS.filter(slug => slug === FUTURE)).toHaveLength(1);
  });
});

describe("native effort clamp for a model without a pinned row", () => {
  test("a discovered row answers from its own ladder", () => {
    const levels = (...efforts: string[]) => efforts.map(effort => ({ effort, description: effort }));
    recordDiscoveredNativeModels([
      shippedRow(FUTURE),
      shippedRow("gpt-6.4-mini", { supported_reasoning_levels: levels("low", "medium", "high") }),
    ], "0.200.0");
    expect(nativeEffortClamp(FUTURE, "max")).toBeNull();
    expect(nativeEffortClamp(FUTURE, "ultra")).toBe("max");
    // The row wins over the family rule below.
    expect(nativeEffortClamp("gpt-6.4-mini", "max")).toBe("high");
  });

  test("an undiscovered GPT-5.6 or newer id keeps max, and ultra never reaches the wire", () => {
    for (const slug of [FUTURE, "gpt-6.4", "gpt-5.7-sol", "gpt-7", "gpt-7-nova", "gpt-10.1-sol"]) {
      expect([slug, nativeEffortClamp(slug, "max")]).toEqual([slug, null]);
      expect([slug, nativeEffortClamp(slug, "ultra")]).toEqual([slug, "max"]);
      expect([slug, nativeEffortClamp(slug, "xhigh")]).toEqual([slug, null]);
    }
  });

  test("older, unversioned and look-alike ids still stop at xhigh", () => {
    for (const slug of ["gpt-5.5", "gpt-5.5-codex", "gpt-5", "gpt-5-codex", "gpt-5.4", "gpt-5.3-codex-spark",
      "gpt-4.1", "gpt-4o", "gpt-oss-120b", "codex-mini-latest", "o3", "gpt-future", "gpt-60b", "gpt-5.60b", "gpt-2026-12-01"]) {
      expect([slug, nativeEffortClamp(slug, "max")]).toEqual([slug, "xhigh"]);
      expect([slug, nativeEffortClamp(slug, "ultra")]).toEqual([slug, "xhigh"]);
    }
    expect(nativeEffortClamp("openrouter/gpt-6.4-sol", "max")).toBeNull();
  });
});

describe("Codex rows that carry only model_messages.instructions_template", () => {
  // openai/codex dropped top-level base_instructions from models.json, and its models_cache.json
  // writer omits both that field and a comp_hash of None.
  const cached = (extra: Record<string, unknown> = {}) => {
    const row = shippedRow(FUTURE, { shell_type: "unified_exec", ...extra });
    delete row.base_instructions;
    return row;
  };

  test("the shipped shape is admitted and gains the field older Codex clients require", () => {
    const row = cached();
    const template = (row.model_messages as { instructions_template: string }).instructions_template;
    expect(row).not.toHaveProperty("base_instructions");
    expect(accountBoundNativeOpenAiSlugs([row])).toContain(FUTURE);
    expect(observedAccountBoundNativeEntries([row])).toEqual([{ ...row, base_instructions: template }]);
    expect(row).not.toHaveProperty("base_instructions");
  });

  test("a row without comp_hash is admitted, a malformed one is not", () => {
    const row = cached();
    delete row.comp_hash;
    expect(accountBoundNativeOpenAiSlugs([row])).toContain(FUTURE);
    expect(accountBoundNativeOpenAiSlugs([cached({ comp_hash: 7 })])).not.toContain(FUTURE);
  });

  test.each([
    ["no instructions at all", { model_messages: {} }],
    ["an empty template", { model_messages: { instructions_template: "" } }],
    ["a non-string template", { model_messages: { instructions_template: 4 } }],
    ["array messages", { model_messages: [{ instructions_template: "text" }] }],
    ["no messages", { model_messages: undefined }],
    ["no ladder", { supported_reasoning_levels: [] }],
    ["a malformed ladder", { supported_reasoning_levels: ["high"] }],
    ["an unknown shell", { shell_type: "powershell" }],
    ["a hidden row", { visibility: "hide" }],
  ])("garbage is still rejected: %s", (_name, extra) => {
    expect(accountBoundNativeOpenAiSlugs([cached(extra)])).not.toContain(FUTURE);
    expect(observedAccountBoundNativeEntries([cached(extra)])).toEqual([]);
  });

  test("a retired id in the new shape stays out", () => {
    expect(accountBoundNativeOpenAiSlugs([cached({ slug: "gpt-5.4" })])).not.toContain("gpt-5.4");
  });

  test("an observed Reserve row in the new shape is a usable source", () => {
    const row = cached({ slug: NATIVE_RESERVE_MODEL, supported_in_api: false, visibility: "hide" });
    expect(observedReserveCatalogSource([row], [])).toMatchObject({
      slug: NATIVE_RESERVE_MODEL,
      base_instructions: (row.model_messages as { instructions_template: string }).instructions_template,
    });
  });

  test("a cache written by a current Codex is a usable catalog when nothing else exists", () => {
    const row = cached({ slug: "gpt-6.3-astra" });
    const template = (row.model_messages as { instructions_template: string }).instructions_template;
    const bytes = Buffer.from(JSON.stringify({ models: [row] }));
    const session = {
      readSource: (role: string) => role === "models-cache-fallback" ? bytes : null,
    } as unknown as CatalogGatherEvidenceSession;
    const source = resolveCatalogSourceForGather(session, "default");
    expect(source).toMatchObject({
      kind: "available", source: "models-cache-fallback",
      catalog: { models: [{ slug: "gpt-6.3-astra", base_instructions: template }] },
    });

    writeFileSync(join(process.env.CODEX_HOME!, "models_cache.json"), bytes);
    expect(loadCatalogForSync(join(root, "missing.json"))?.models?.[0]).toMatchObject({ base_instructions: template });

    const garbage = { readSource: (role: string) => role === "models-cache-fallback"
      ? Buffer.from(JSON.stringify({ models: [{ slug: "gpt-6.3-astra", model_messages: {} }] })) : null };
    expect(resolveCatalogSourceForGather(garbage as unknown as CatalogGatherEvidenceSession, "default").kind).toBe("catalog-unavailable");
  });

  test("models_cache.json written by a current Codex still supplies the routed template", () => {
    writeFileSync(join(process.env.CODEX_HOME!, "config.toml"),
      `model_catalog_json = "${join(root, "missing.json").replaceAll("\\", "/")}"\n`);
    const row = cached({ slug: "gpt-6.3-astra" });
    writeFileSync(join(process.env.CODEX_HOME!, "models_cache.json"),
      JSON.stringify({ fetched_at: "2026-12-22T00:00:00Z", client_version: "0.200.0", models: [row] }));
    expect(loadCatalogTemplate()).toMatchObject({
      slug: "gpt-6.3-astra",
      base_instructions: (row.model_messages as { instructions_template: string }).instructions_template,
    });
  });
});
