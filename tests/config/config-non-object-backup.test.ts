import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig, loadConfig, saveConfig } from "../../src/config";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let testDir = "";

const inheritedConfigHome = process.env.OPENCODEX_HOME;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), "ocx-config-non-object-"));
  process.env.OPENCODEX_HOME = testDir;
});

afterEach(() => {
  if (inheritedConfigHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = inheritedConfigHome;
  if (testDir && existsSync(testDir)) removeTreeWithRetry(testDir);
  testDir = "";
});

test.each([
  ["number", "123"],
  ["boolean", "true"],
  ["string", JSON.stringify("not-an-object")],
  ["array", "[]"],
  ["null", "null"],
])("backs up a top-level %s instead of repairing it", (_kind, raw) => {
  const configPath = join(testDir, "config.json");
  writeFileSync(configPath, raw);
  const errorSpy = spyOn(console, "error").mockImplementation(() => {});

  try {
    expect(loadConfig()).toEqual(getDefaultConfig());
    const backups = readdirSync(testDir).filter(name => name.startsWith("config.json.invalid-"));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(testDir, backups[0]), "utf-8")).toBe(raw);
    expect(readFileSync(configPath, "utf-8")).toBe(raw);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Could not load opencodex config"));
  } finally {
    errorSpy.mockRestore();
  }
});

test("backs up each new invalid document after the path has already warned", () => {
  const configPath = join(testDir, "config.json");
  const readBackups = () => readdirSync(testDir)
    .filter(name => name.startsWith("config.json.invalid-"))
    .map(name => readFileSync(join(testDir, name)).toString("hex"))
    .sort();
  const schemaInvalid = Buffer.from(JSON.stringify({
    port: "bad",
    providers: { custom: { adapter: "openai-chat", baseUrl: "https://api.example.com/v1", apiKey: "test-key" } },
  }));
  // Not valid UTF-8, so a backup that went through a string would differ.
  const unparseable = Buffer.from([0x7b, 0xff, 0xfe, 0x0a]);
  const expected = [schemaInvalid, unparseable].map(bytes => bytes.toString("hex")).sort();
  const errorSpy = spyOn(console, "error").mockImplementation(() => {});

  try {
    writeFileSync(configPath, "{}");
    loadConfig();
    expect(readBackups()).toEqual([]);

    writeFileSync(configPath, schemaInvalid);
    loadConfig();
    loadConfig();
    expect(readBackups()).toEqual([schemaInvalid.toString("hex")]);

    writeFileSync(configPath, unparseable);
    const fallback = loadConfig();
    loadConfig();
    expect(readBackups()).toEqual(expected);

    saveConfig(fallback);
    expect(readFileSync(configPath).equals(unparseable)).toBe(false);
    expect(readBackups()).toEqual(expected);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  } finally {
    errorSpy.mockRestore();
  }
});
