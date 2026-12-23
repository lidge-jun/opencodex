import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as configStore from "../../src/config";
import { getConfigPath, getDefaultConfig, loadConfig, readConfigDiagnostics, saveConfig } from "../../src/config";
import { DEFAULT_SUBAGENT_MODELS, migrateSubagentModels } from "../../src/config/subagent-models";
import { migrateStartupHelperModels, migrateStartupSubagentModels } from "../../src/server/subagent-models-startup";
import { runModelRenameStartupMigration } from "../../src/providers/model-rename-startup";
import { runClaudeAuthModeMigration } from "../../src/claude/auth-mode-migration";
import { removeTreeWithRetry } from "../helpers/remove-tree";

// Moved from config.test.ts, which sits at its file-size cap.
let testDir = "";

const inheritedConfigHome = process.env.OPENCODEX_HOME;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), "ocx-subagent-roster-"));
  process.env.OPENCODEX_HOME = testDir;
});

afterEach(() => {
  if (inheritedConfigHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = inheritedConfigHome;
  if (testDir && existsSync(testDir)) removeTreeWithRetry(testDir);
  testDir = "";
});

function backupNames(): string[] {
  return readdirSync(testDir).filter(name => name.startsWith("config.json.invalid-"));
}

function writeConfig(content: unknown): void {
  writeFileSync(
    getConfigPath(),
    typeof content === "string" ? content : JSON.stringify(content),
    "utf-8",
  );
}

describe("subagent roster defaults and one-time upgrades", () => {
  const defaults = ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna"];
  const v2Defaults = ["gpt-6-astra", "gpt-6-sol", "gpt-6-luna"];
  const v1Defaults = ["gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5"];

  test("fresh defaults are GPT-6.3 Astra, GPT-6.2 Sol and Luna, already marked", () => {
    const config = getDefaultConfig();
    expect(DEFAULT_SUBAGENT_MODELS).toEqual(defaults);
    expect(config.subagentModels).toEqual(defaults);
    expect(config.subagentModelsVersion).toBe(5);
    expect(migrateSubagentModels(config)).toBe(false);
    config.subagentModels!.pop();
    expect(DEFAULT_SUBAGENT_MODELS).toEqual(defaults);
  });

  test.each([
    // The Astra step turns this pre-Astra default into the v1 default, which continues to the trio.
    [["gpt-5.5", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.4-mini"], defaults],
    [["one", "two", "three", "four", "five"], ["gpt-6.3-astra", "one", "two", "three", "four"]],
    [["one", "two", "three", "four", "gpt-5.5"], ["gpt-6.3-astra", "one", "two", "three", "four"]],
    [["one", "gpt-6-astra", "gpt-6-astra", "gpt-5.5", "two"], ["gpt-6.3-astra", "one", "two"]],
    [["pool/gpt-6-astra", "gpt-5.5"], ["gpt-6.3-astra", "pool/gpt-6-astra"]],
    [[], ["gpt-6.3-astra"]],
  ])("upgrades legacy roster %j once", (before, expected) => {
    const config = getDefaultConfig();
    delete config.subagentModelsVersion;
    config.subagentModels = [...before];
    expect(migrateSubagentModels(config)).toBe(true);
    expect(config.subagentModels).toEqual(expected);
    expect(config.subagentModelsVersion).toBe(5);
    expect(migrateSubagentModels(config)).toBe(false);
    expect(config.subagentModels).toEqual(expected);
  });

  test("the untouched version-1 default moves to the current defaults once", () => {
    const config = { ...getDefaultConfig(), subagentModels: [...v1Defaults], subagentModelsVersion: 1 };
    expect(migrateSubagentModels(config)).toBe(true);
    expect(config.subagentModels).toEqual(defaults);
    expect(config.subagentModelsVersion).toBe(5);
    config.subagentModels = [...v1Defaults];
    expect(migrateSubagentModels(config)).toBe(false);
    expect(config.subagentModels).toEqual(v1Defaults);
  });

  test.each([
    // Sol moves through GPT-6 to GPT-6.2 and Astra to GPT-6.3, in place; Terra and 5.5 leave.
    [["gpt-5.6-sol", "gpt-6-astra", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5"], ["gpt-6.2-sol", "gpt-6.3-astra", "gpt-6-luna"]],
    // A successor already on the list is not added twice; every 5.5/5.6 variant leaves.
    [["gpt-6-astra", "gpt-5.6-sol", "gpt-6-sol", "gpt-5.5-pro"], ["gpt-6.3-astra", "gpt-6.2-sol"]],
    // Routed and account-qualified ids keep their exact spelling, 5.x suffix or not.
    [["gpt-6-astra", "custom/model", "cursor/gpt-5.6-sol", "pool/gpt-5.5"], ["gpt-6.3-astra", "custom/model", "cursor/gpt-5.6-sol", "pool/gpt-5.5"]],
    // A retired-family prefix belongs to the namespace, not the qualified model id.
    [["gpt-5.6-router/model", "gpt-5.5-team/gpt-6-sol"], ["gpt-5.6-router/model", "gpt-5.5-team/gpt-6-sol"]],
    // A list of only retired rows receives the defaults rather than becoming empty.
    [["gpt-5.5", "gpt-5.6-terra"], ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna"]],
    // Ids that name Object.prototype members are ordinary strings, not lookup hits.
    [["constructor", "toString", "gpt-5.5"], ["constructor", "toString"]],
    // An explicitly empty roster stays empty.
    [[], []],
  ])("a version-1 roster %j sheds retired 5.x rows as %j", (before, expected) => {
    const config = { ...getDefaultConfig(), subagentModels: [...before], subagentModelsVersion: 1 };
    expect(migrateSubagentModels(config)).toBe(true);
    expect(config.subagentModels).toEqual(expected);
    expect(config.subagentModelsVersion).toBe(5);
    expect(migrateSubagentModels(config)).toBe(false);
  });

  test.each([
    // The untouched GPT-6 default trio takes GPT-6.3 Astra and GPT-6.2 Sol in their slots.
    [v2Defaults, defaults],
    // Only bare gpt-6-sol moves; order and every other choice stay.
    [["custom/model", "gpt-6-sol", "gpt-5.5"], ["custom/model", "gpt-6.2-sol", "gpt-5.5"]],
    // A roster that already lists GPT-6.1 Sol does not gain it twice.
    [["gpt-6.1-sol", "gpt-6-sol", "gpt-6-luna"], ["gpt-6.2-sol", "gpt-6-luna"]],
    // Routed and account-qualified Sol ids keep their exact spelling.
    [["openai/gpt-6-sol", "pool/gpt-6-sol"], ["openai/gpt-6-sol", "pool/gpt-6-sol"]],
    // A version-2 roster without Sol is unchanged; version-2 retired rows are not re-shed.
    [["gpt-6-astra", "gpt-5.5"], ["gpt-6.3-astra", "gpt-5.5"]],
    [[], []],
  ])("a version-2 roster %j upgrades to current defaults as %j", (before, expected) => {
    const config = { ...getDefaultConfig(), subagentModels: [...before], subagentModelsVersion: 2 };
    expect(migrateSubagentModels(config)).toBe(true);
    expect(config.subagentModels).toEqual(expected);
    expect(config.subagentModelsVersion).toBe(5);
    expect(migrateSubagentModels(config)).toBe(false);
  });

  test("GPT-6 Sol re-added after the upgrade stays", () => {
    const config = { ...getDefaultConfig(), subagentModels: [...v2Defaults], subagentModelsVersion: 2 };
    expect(migrateSubagentModels(config)).toBe(true);
    config.subagentModels = [...config.subagentModels!, "gpt-6-sol"];
    expect(migrateSubagentModels(config)).toBe(false);
    expect(config.subagentModels).toEqual([...defaults, "gpt-6-sol"]);
  });

  test("version 4 replaces bare predecessors once and advances Astra to GPT-6.3", () => {
    const config = { ...getDefaultConfig(), subagentModelsVersion: 3, subagentModels: [
      "personal/gpt-6.1-sol", "gpt-6-astra", "gpt-6.1-sol", "gpt-6.2-sol", "pool/gpt-6-astra",
    ] };
    expect(migrateSubagentModels(config)).toBe(true);
    expect(config.subagentModels).toEqual(["personal/gpt-6.1-sol", "gpt-6.3-astra", "gpt-6.2-sol", "pool/gpt-6-astra"]);
    expect(config.subagentModelsVersion).toBe(5);
    config.subagentModels.push("gpt-6-astra");
    expect(migrateSubagentModels(config)).toBe(false);
    expect(config.subagentModels.at(-1)).toBe("gpt-6-astra");
  });

  test("version 5 replaces bare GPT-6.2 Astra once and preserves qualified, empty and re-added choices", () => {
    const config = { ...getDefaultConfig(), subagentModelsVersion: 4, subagentModels: [
      "personal/gpt-6.2-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra", "gpt-6-astra",
    ] };
    expect(migrateSubagentModels(config)).toBe(true);
    expect(config.subagentModels).toEqual(["personal/gpt-6.2-astra", "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-astra"]);
    expect(config.subagentModelsVersion).toBe(5);
    config.subagentModels.push("gpt-6.2-astra");
    expect(migrateSubagentModels(config)).toBe(false);
    expect(config.subagentModels.at(-1)).toBe("gpt-6.2-astra");

    const empty = { ...getDefaultConfig(), subagentModelsVersion: 4, subagentModels: [] };
    expect(migrateSubagentModels(empty)).toBe(true);
    expect(empty.subagentModels).toEqual([]);
    expect(empty.subagentModelsVersion).toBe(5);
  });

  test("unset legacy roster uses the new defaults", () => {
    const config = getDefaultConfig();
    delete config.subagentModels;
    delete config.subagentModelsVersion;
    expect(migrateSubagentModels(config)).toBe(true);
    expect(config.subagentModels).toEqual(defaults);
  });

  test.each([5, 6])("version %i preserves later user choices across save/load", version => {
    for (const chosen of [[], ["gpt-5.5", "custom/model", "gpt-6-sol", "gpt-6.2-astra"]]) {
      saveConfig({ ...getDefaultConfig(), subagentModels: chosen, subagentModelsVersion: version });
      const config = loadConfig();
      migrateStartupSubagentModels(config);
      expect(config.subagentModels).toEqual(chosen);
      expect(loadConfig().subagentModels).toEqual(chosen);
      expect(loadConfig().subagentModelsVersion).toBe(version);
    }
  });

  test.each([null, "bad", ["one", 2], [""]].map(roster => ({ roster })))("invalid roster %j does not discard providers", ({ roster }) => {
    writeConfig({ ...getDefaultConfig(), subagentModels: roster, subagentModelsVersion: "invalid" });
    const config = loadConfig();
    expect(config.providers.openai).toEqual(getDefaultConfig().providers.openai);
    expect(config.subagentModels).toBeUndefined();
    expect(migrateSubagentModels(config)).toBe(true);
    expect(config.subagentModels).toEqual(defaults);
    expect(backupNames()).toEqual([]);
  });

  test.each([undefined, 1, 2, 3, 4, 5])("repair does not invent migration version %j", version => {
    writeConfig({ subagentModels: ["one", "two"], subagentModelsVersion: version });
    for (const config of [loadConfig(), readConfigDiagnostics().config]) {
      expect(config.subagentModelsVersion).toBe(version);
      expect(migrateSubagentModels(config)).toBe(version !== 5);
      expect(config.subagentModels).toEqual(version === undefined ? ["gpt-6.3-astra", "one", "two"] : ["one", "two"]);
    }
  });

  test("picker preset provenance round-trips independently of the roster", () => {
    const config = { ...getDefaultConfig(), subagentModels: ["saved/model"],
      modelPickerOrder: ["provider/two", "provider/one"], modelPickerOrderMode: "most-used" as const };
    saveConfig(config);
    const loaded = loadConfig();
    expect(loaded.modelPickerOrder).toEqual(config.modelPickerOrder);
    expect(loaded.modelPickerOrderMode).toBe("most-used");
    expect(loaded.subagentModels).toEqual(["saved/model"]);
    delete loaded.modelPickerOrder;
    delete loaded.modelPickerOrderMode;
    saveConfig(loaded);
    expect(loadConfig().modelPickerOrder).toBeUndefined();
    expect(loadConfig().modelPickerOrderMode).toBeUndefined();
    expect(loadConfig().subagentModels).toEqual(["saved/model"]);
  });

  test("startup upgrades the newest disk roster and preserves unrelated disk edits", () => {
    const legacy = { ...getDefaultConfig(), subagentModelsVersion: undefined, subagentModels: ["old"], claudeCode: {}, modelPickerOrder: ["old/model"] };
    saveConfig(legacy);
    const stale = loadConfig();
    saveConfig({ ...legacy, subagentModels: ["new", "gpt-5.5"], port: 23456, modelPickerOrder: undefined });
    const migrated = migrateStartupSubagentModels(stale);
    expect(migrated.subagentModels).toEqual(["gpt-6.3-astra", "new"]);
    expect(loadConfig().subagentModels).toEqual(migrated.subagentModels);
    expect(loadConfig().subagentModelsVersion).toBe(5);
    expect(loadConfig().port).toBe(23456);
    // Another process loaded before the first upgrade; it must not shift again.
    expect(migrateStartupSubagentModels(legacy).subagentModels).toEqual(migrated.subagentModels);
    // The real subsequent startup migration saves the returned whole document.
    expect(runClaudeAuthModeMigration(migrated)).toBe(true);
    saveConfig(migrated);
    expect(loadConfig().port).toBe(23456);
    expect(loadConfig().modelPickerOrder).toBeUndefined();
    expect(loadConfig().subagentModels).toEqual(migrated.subagentModels);
  });

  test("unavailable persistence leaves malformed disk bytes untouched", () => {
    const legacy = { ...getDefaultConfig(), subagentModelsVersion: undefined, subagentModels: ["one"] };
    writeConfig("{ invalid");
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const migrated = migrateStartupSubagentModels(legacy);
      expect(migrated.subagentModels).toEqual(["gpt-6.3-astra", "one"]);
      expect(readFileSync(getConfigPath(), "utf8")).toBe("{ invalid");
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test("a failed persistence transaction does not abort startup", () => {
    const legacy = { ...getDefaultConfig(), subagentModelsVersion: undefined, subagentModels: ["one"] };
    saveConfig(legacy);
    const before = readFileSync(getConfigPath(), "utf8");
    const mutation = spyOn(configStore, "mutatePersistedConfig").mockImplementation(() => {
      throw new Error("private filesystem path must not be logged");
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const migrated = migrateStartupSubagentModels(legacy);
      expect(migrated.subagentModels).toEqual(["gpt-6.3-astra", "one"]);
      expect(readFileSync(getConfigPath(), "utf8")).toBe(before);
      expect(warn).toHaveBeenCalledWith("[subagent-models-migration] Persistence failed; using the upgraded roster in memory only.");
    } finally {
      mutation.mockRestore();
      warn.mockRestore();
    }
  });
});

// Every upgraded config records the one-time helper and provider default moves on its first start,
// so a config that cannot be written must still start the proxy.
describe("one-time default moves at startup", () => {
  const upgraded = () => ({
    ...getDefaultConfig(), helperModelDefaultsVersion: undefined, providerDefaultModelsVersion: undefined,
    webSearchSidecar: { model: "gpt-5.6-luna" }, port: 23456,
  });

  test("the helper move is saved once and a later choice of the old model survives the next start", () => {
    saveConfig(upgraded());
    expect(migrateStartupHelperModels(loadConfig()).webSearchSidecar?.model).toBe("gpt-6-luna");
    expect(loadConfig().webSearchSidecar?.model).toBe("gpt-6-luna");
    expect(loadConfig().port).toBe(23456);
    saveConfig({ ...loadConfig(), webSearchSidecar: { model: "gpt-5.6-luna" } });
    expect(migrateStartupHelperModels(loadConfig()).webSearchSidecar?.model).toBe("gpt-5.6-luna");
  });

  test("a failed write keeps both moves in memory, leaves the file alone and does not log the error", () => {
    saveConfig(upgraded());
    const before = readFileSync(getConfigPath(), "utf8");
    const mutation = spyOn(configStore, "mutatePersistedConfig").mockImplementation(() => {
      throw new Error("private filesystem path must not be logged");
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const config = migrateStartupHelperModels(runModelRenameStartupMigration(loadConfig()));
      expect(config.webSearchSidecar?.model).toBe("gpt-6-luna");
      expect(config.providerDefaultModelsVersion).toBe(1);
      expect(readFileSync(getConfigPath(), "utf8")).toBe(before);
      expect(warn.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(warn.mock.calls)).not.toContain("private filesystem path");
    } finally {
      mutation.mockRestore();
      warn.mockRestore();
    }
  });

  test("a config removed after loading is not recreated", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      migrateStartupHelperModels(runModelRenameStartupMigration(upgraded()));
      expect(existsSync(getConfigPath())).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  // #10029: each step rebases on the file, which does not hold a move an earlier step failed to save.
  test.each([
    ["the provider repair", 1],
    ["the provider repair and the roster", 2],
  ] as const)("a later save keeps and stores %s when the earlier writes failed", (_name, failures) => {
    saveConfig({
      ...upgraded(), subagentModelsVersion: undefined, subagentModels: ["one"],
      providers: { "openai-apikey": {
        adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", defaultModel: "gpt-5.5", models: ["gpt-5.5", "gpt-6.2-sol"],
      } },
    });
    const loaded = loadConfig();
    // An edit made after loading must survive too.
    saveConfig({ ...loaded, port: 34567 });
    const original = configStore.mutatePersistedConfig;
    let calls = 0;
    const mutation = spyOn(configStore, "mutatePersistedConfig").mockImplementation((mutate, ...rest) => {
      if (++calls <= failures) throw new Error("injected write failure");
      return original(mutate, ...rest);
    });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const live = migrateStartupHelperModels(migrateStartupSubagentModels(runModelRenameStartupMigration(loaded)));
      expect(calls).toBe(3);
      for (const config of [live, loadConfig()]) {
        expect(config.providers["openai-apikey"]!.defaultModel).toBe("gpt-6.2-sol");
        expect(config.providerDefaultModelsVersion).toBe(1);
        expect(config.subagentModels).toEqual(["gpt-6.3-astra", "one"]);
        expect(config.webSearchSidecar?.model).toBe("gpt-6-luna");
        expect(config.port).toBe(34567);
      }
    } finally {
      mutation.mockRestore();
      warn.mockRestore();
    }
  });

  test("a later save does not repeat a saved move over a newer choice in the file", () => {
    saveConfig({ ...upgraded(), subagentModelsVersion: undefined, subagentModels: ["one"] });
    const live = migrateStartupSubagentModels(runModelRenameStartupMigration(loadConfig()));
    saveConfig({ ...loadConfig(), subagentModels: ["gpt-5.5"] });
    expect(migrateStartupHelperModels(live).subagentModels).toEqual(["gpt-5.5"]);
    expect(loadConfig().subagentModels).toEqual(["gpt-5.5"]);
  });
});
