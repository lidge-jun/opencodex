import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, mkdirSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig, saveConfig } from "../../src/config";
import {
  activeCodexConfigPath,
  readCachedRootTomlString,
  readCodexCatalogBinding,
  readCodexCatalogPath,
  resetTomlReadCacheForTests,
} from "../../src/codex/paths";
import {
  catalogModelLadders,
  readCatalogSnapshot,
  resetCatalogSnapshotCacheForTests,
} from "../../src/codex/catalog";
import { multiAgentGuidanceText } from "../../src/server/responses";
import { removeTreeAfterBackgroundWork } from "../helpers/remove-tree";

const savedEnv = {
  OPENCODEX_HOME: process.env.OPENCODEX_HOME,
  CODEX_HOME: process.env.CODEX_HOME,
  OPENCODEX_APP_SERVER_CATALOG_STATE_OVERRIDE: process.env.OPENCODEX_APP_SERVER_CATALOG_STATE_OVERRIDE,
};

let tmpRoot: string;
let ocxHome: string;
let codexHome: string;
let tomlPath: string;
let catalogPath: string;
let readSpy: ReturnType<typeof spyOn> | undefined;

function countReads(filePath: string): number {
  return (readSpy?.mock.calls ?? []).filter(([candidate]) => String(candidate) === filePath).length;
}

function writeCatalog(models: Array<{ slug: string; efforts: string[]; visibility?: "list" | "hide" }>) {
  writeFileSync(catalogPath, JSON.stringify({
    models: models.map((model, index) => ({
      slug: model.slug,
      display_name: model.slug,
      visibility: model.visibility ?? "list",
      priority: index + 1,
      default_reasoning_level: model.efforts[0] ?? "medium",
      supported_reasoning_levels: model.efforts.map(effort => ({ effort, description: effort })),
    })),
  }));
}

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "ocx-hot-io-cache-"));
  ocxHome = join(tmpRoot, "ocx");
  codexHome = join(tmpRoot, "codex");
  mkdirSync(ocxHome, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  process.env.OPENCODEX_HOME = ocxHome;
  process.env.CODEX_HOME = codexHome;
  process.env.OPENCODEX_APP_SERVER_CATALOG_STATE_OVERRIDE = "fresh";

  tomlPath = activeCodexConfigPath();
  catalogPath = join(codexHome, "opencodex-catalog.json");
  writeFileSync(tomlPath, 'model_catalog_json = "opencodex-catalog.json"\nservice_tier = "fast"\n');
  writeCatalog([
    { slug: "openai/gpt-5.4", efforts: ["low", "medium", "high"] },
    { slug: "anthropic/claude-opus-4-6", efforts: ["low", "medium", "high", "max"] },
  ]);

  resetTomlReadCacheForTests();
  resetCatalogSnapshotCacheForTests();
  readSpy = spyOn(fs, "readFileSync");
});

afterEach(async () => {
  readSpy?.mockRestore();
  readSpy = undefined;
  resetTomlReadCacheForTests();
  resetCatalogSnapshotCacheForTests();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await removeTreeAfterBackgroundWork(tmpRoot);
});

describe("Codex Responses hot-path TOML and catalog caching", () => {
  test("reuses stat-fingerprinted TOML and catalog snapshots while invalidating immediately on disk updates", () => {
    const startTomlReads = countReads(tomlPath);
    const startCatalogReads = countReads(catalogPath);

    for (let i = 0; i < 20; i++) {
      expect(readCachedRootTomlString(tomlPath, "service_tier")).toBe("fast");
      expect(readCodexCatalogBinding(tomlPath)).toBe(readCodexCatalogPath());
      const snapshot = readCatalogSnapshot(catalogPath);
      expect(snapshot?.models).toHaveLength(2);
      const ladders = catalogModelLadders(["openai/gpt-5.4", "anthropic/claude-opus-4-6"]);
      expect(ladders.get("openai/gpt-5.4")?.efforts).toEqual(["low", "medium", "high"]);
    }

    expect(countReads(tomlPath) - startTomlReads).toBe(1);
    expect(countReads(catalogPath) - startCatalogReads).toBe(1);

    // Mutate config.toml -> immediate cache invalidation on next read.
    writeFileSync(tomlPath, 'model_catalog_json = "opencodex-catalog.json"\nservice_tier = "priority"\n');
    expect(readCachedRootTomlString(tomlPath, "service_tier")).toBe("priority");
    expect(countReads(tomlPath) - startTomlReads).toBe(2);

    // Mutate catalog JSON -> immediate cache invalidation on next read.
    writeCatalog([
      { slug: "openai/gpt-5.4", efforts: ["low", "medium", "high", "xhigh"] },
      { slug: "anthropic/claude-opus-4-6", efforts: ["low", "medium", "high", "max"] },
    ]);
    const updatedLadders = catalogModelLadders(["openai/gpt-5.4"]);
    expect(updatedLadders.get("openai/gpt-5.4")?.efforts).toEqual(["low", "medium", "high", "xhigh"]);
    expect(countReads(catalogPath) - startCatalogReads).toBe(2);
  });

  test("invalidates equal-size rewrites with a restored mtime, atomic replacements, and missing paths", async () => {
    const fixedTime = new Date("2025-01-01T00:00:00Z");
    writeFileSync(tomlPath, 'service_tier = "fast"\n');
    utimesSync(tomlPath, fixedTime, fixedTime);
    expect(readCachedRootTomlString(tomlPath, "service_tier")).toBe("fast");
    const before = statSync(tomlPath, { bigint: true });
    await Bun.sleep(20);
    writeFileSync(tomlPath, 'service_tier = "flex"\n');
    utimesSync(tomlPath, fixedTime, fixedTime);
    const after = statSync(tomlPath, { bigint: true });
    expect(after.size).toBe(before.size);
    expect(after.mtimeNs).toBe(before.mtimeNs);
    expect(readCachedRootTomlString(tomlPath, "service_tier")).toBe("flex");

    const replacement = join(codexHome, "replacement.json");
    writeFileSync(catalogPath, '{"models":[{"slug":"first"}]}');
    writeFileSync(replacement, '{"models":[{"slug":"other"}]}');
    utimesSync(catalogPath, fixedTime, fixedTime);
    utimesSync(replacement, fixedTime, fixedTime);
    expect(readCatalogSnapshot(catalogPath)?.models?.[0]?.slug).toBe("first");
    renameSync(replacement, catalogPath);
    expect(readCatalogSnapshot(catalogPath)?.models?.[0]?.slug).toBe("other");

    unlinkSync(tomlPath);
    unlinkSync(catalogPath);
    expect(readCachedRootTomlString(tomlPath, "service_tier")).toBeNull();
    expect(readCatalogSnapshot(catalogPath)).toBeNull();
    writeFileSync(tomlPath, 'service_tier = "fast"\n');
    writeFileSync(catalogPath, '{"models":[{"slug":"first"}]}');
    expect(readCachedRootTomlString(tomlPath, "service_tier")).toBe("fast");
    expect(readCatalogSnapshot(catalogPath)?.models?.[0]?.slug).toBe("first");
  });

  test("a caller cannot mutate the catalog or nested reasoning data shared by later requests", () => {
    const snapshot = readCatalogSnapshot(catalogPath)!;
    const row = snapshot.models![0]!;
    const efforts = row.supported_reasoning_levels as Array<{ effort: string }>;
    expect(Reflect.set(snapshot.models!, "0", {})).toBe(false);
    expect(Reflect.set(row, "slug", "overwritten")).toBe(false);
    expect(Reflect.set(efforts[0]!, "effort", "overwritten")).toBe(false);
    expect(catalogModelLadders(["openai/gpt-5.4"]).get("openai/gpt-5.4")?.efforts)
      .toEqual(["low", "medium", "high"]);
  });

  test("failed reads and malformed catalog reads do not become cache hits", () => {
    readSpy!.mockImplementationOnce(() => {
      throw Object.assign(new Error("fixture access denied"), { code: "EACCES" });
    });
    expect(readCachedRootTomlString(tomlPath, "service_tier")).toBeNull();
    expect(readCachedRootTomlString(tomlPath, "service_tier")).toBe("fast");

    readSpy!.mockImplementationOnce(() => '{"models":[');
    expect(readCatalogSnapshot(catalogPath)).toBeNull();
    expect(readCatalogSnapshot(catalogPath)?.models).toHaveLength(2);
  });

  test("multiAgentGuidanceText skips config.json disk reads when given the request config snapshot", async () => {
    const config = getDefaultConfig();
    config.subagentModels = ["openai/gpt-5.4", "anthropic/claude-opus-4-6"];
    saveConfig(config);
    const configJsonPath = join(ocxHome, "config.json");

    readSpy?.mockClear();
    const parsedV2Request = {
      modelId: "gpt-5.4",
      context: {
        messages: [{ role: "user" as const, content: "hi", timestamp: 1 }],
        tools: [{ name: "spawn_agent" }, { name: "send_message" }, { name: "wait_agent" }] as never,
      },
      stream: true,
      options: { reasoning: "high" as const },
      _rawBody: { model: "gpt-5.4", input: [] },
    };

    for (let i = 0; i < 10; i++) {
      const text = await multiAgentGuidanceText(parsedV2Request, {
        config,
        multiAgentGuidanceEnabled: true,
        subagentModels: config.subagentModels,
      });
      expect(text).toBeTruthy();
    }

    expect(countReads(configJsonPath)).toBe(0);
    expect(countReads(tomlPath)).toBe(1);
    expect(countReads(catalogPath)).toBe(1);
  });
});
