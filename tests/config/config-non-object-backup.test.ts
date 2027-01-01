import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig, loadConfig, saveConfig } from "../../src/config";
import { warnAndBackupInvalidConfig } from "../../src/config/salvage";
import { runPassiveRead } from "../../src/lib/passive-read";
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

test("backs up the rejected bytes after a passive read, even when the file has changed since", () => {
  const configPath = join(testDir, "config.json");
  const backups = () => readdirSync(testDir).filter(name => name.includes(".invalid-"));
  const rejected = Buffer.from("{ rejected");
  writeFileSync(configPath, rejected);
  const errorSpy = spyOn(console, "error").mockImplementation(() => {});

  try {
    runPassiveRead(() => loadConfig());
    expect(backups()).toEqual([]);

    writeFileSync(configPath, "{ newer");
    warnAndBackupInvalidConfig(configPath, new Error("rejected"), rejected);
    expect(backups()).toHaveLength(1);
    const backupPath = join(testDir, backups()[0]!);
    expect(readFileSync(backupPath).equals(rejected)).toBe(true);
    if (process.platform !== "win32") expect(statSync(backupPath).mode & 0o777).toBe(0o600);

    // Another rejected document in the same millisecond keeps the first copy.
    const other = Buffer.from("{ other");
    setSystemTime(new Date("2027-01-01T00:00:00.000Z"));
    const taken = configPath + ".invalid-2027-01-01T00-00-00-000Z";
    writeFileSync(taken, "taken");
    warnAndBackupInvalidConfig(configPath, new Error("rejected"), other);
    expect(readFileSync(taken, "utf-8")).toBe("taken");
    expect(readFileSync(taken + "-1").equals(other)).toBe(true);
    expect(readdirSync(testDir).filter(name => name.endsWith(".tmp"))).toEqual([]);
  } finally {
    setSystemTime();
    errorSpy.mockRestore();
  }
});
