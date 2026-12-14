import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getConfigPath, loadConfig } from "../../src/config";
import { readConfigDiagnostics } from "../../src/config/diagnostics";
import { resolveMainAccountHardLockThresholds } from "../../src/codex/main-account-hard-lock";
import { handleManagementAPI } from "../../src/server/management-api";
import { startupHealthFixture } from "../helpers/startup-health";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home: string;
let oldHome: string | undefined;
let oldCodex: string | undefined;
const base = { port: 10100, defaultProvider: "example", providers: { example: { adapter: "openai-chat", baseUrl: "https://example.test/v1", apiKey: "fixture" } } };
const defaults = resolveMainAccountHardLockThresholds(undefined);
const lockWarning = "codexMainAccountHardLock ignored: expected true or false; protection stays on";
function write(values: object) { writeFileSync(getConfigPath(), JSON.stringify({ ...base, ...values })); }
function warnings() { return (readConfigDiagnostics({ passive: true }).warnings ?? []).filter(w => w.startsWith("codexMainAccountHardLock")); }
beforeEach(() => {
  oldHome = process.env.OPENCODEX_HOME; oldCodex = process.env.CODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-lock-issues-"));
  process.env.OPENCODEX_HOME = home; process.env.CODEX_HOME = home;
});
afterEach(() => {
  if (oldHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = oldHome;
  if (oldCodex === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldCodex;
  removeTreeWithRetry(home);
});

test("diagnostics and settings expose invalid boolean", async () => {
  write({ codexMainAccountHardLock: "false" });
  const req = new Request("http://127.0.0.1:10100/api/settings", { headers: { host: "127.0.0.1:10100" } });
  const response = await handleManagementAPI(req, new URL(req.url), loadConfig(), { getCachedStartupHealth: async () => startupHealthFixture() });
  expect(await response!.json()).toMatchObject({ mainAccountHardLock: { configIssues: [lockWarning] } });
});

test.each([79, 101, 2.5, "95"])("invalid short %j reports effective fallback", value => {
  write({ codexMainAccountHardLockThresholds: { short: value } });
  expect(warnings()).toEqual([`codexMainAccountHardLockThresholds.short ignored: expected an integer 80-100; using ${defaults.short}`]);
});
test.each([79, 101, 2.5, "95"])("invalid long %j reports effective fallback", value => {
  write({ codexMainAccountHardLockThresholds: { long: value } });
  expect(warnings()).toEqual([`codexMainAccountHardLockThresholds.long ignored: expected an integer 80-100; using ${defaults.long}`]);
});
test("invalid object, unknown fields, and clamped thresholds are reported", () => {
  write({ codexMainAccountHardLockThresholds: false });
  expect(warnings()).toEqual([`codexMainAccountHardLockThresholds ignored: expected an object with short and long; using ${defaults.short}/${defaults.long}`]);
  write({ codexMainAccountHardLockThresholds: { short: 99, long: 95, extra: 80 } });
  expect(warnings()).toContain("codexMainAccountHardLockThresholds.short 99 exceeds long 95; short is clamped to 95");
  expect(warnings().some(w => w.includes("extra"))).toBe(true);
});
test("valid configuration has no lock warnings", () => {
  write({ codexMainAccountHardLock: false, codexMainAccountHardLockThresholds: { short: 90, long: 95 } });
  expect(warnings()).toEqual([]);
});

test("diagnostics report invalid boolean", () => {
  write({ codexMainAccountHardLock: "false" });
  expect(warnings()).toEqual([lockWarning]);
});
