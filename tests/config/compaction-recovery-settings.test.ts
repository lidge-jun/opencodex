import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { getDefaultConfig, loadConfig, validateConfigCandidate } from "../../src/config";
import { armClaudeCodeBaseline, reconcileLiveConfigFromDisk } from "../../src/config/live-reconcile";
import { configSchema } from "../../src/config/schema/config-schema";
import { ConfigWritePublishedError } from "../../src/config/persist-unlocked";
import { compactionRecoverySchema } from "../../src/config/schema/compaction-recovery";
import { handleConfigRoutes } from "../../src/server/management/config-routes";
import type { ManagementContext } from "../../src/server/management/context";
import type { OcxConfig } from "../../src/types";
import { getStartupHealthSnapshot } from "../../src/server/startup-health-cache";
import { repoPath } from "../helpers/repo-root";
import { createTempHome } from "../helpers/temp-home";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

const enabled = { enabled: true, model: "emergency/model", allowDevinInvalidArgument: true };
function harness(saveError?: Error, config = getDefaultConfig(), deps: ManagementContext["deps"] = {}) {
  let saves = 0;
  const call = async (body?: unknown) => {
    const url = new URL("http://localhost/api/settings");
    const req = body === undefined ? new Request(url) : new Request(url, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    return handleConfigRoutes({
      url, req,
      config, version: "test", deps: { saveConfigPreservingClaudeCode: (_c: OcxConfig) => {
        saves++; if (saveError) throw saveError;
      }, ...deps },
    } as unknown as ManagementContext);
  };
  const settings = async (body?: unknown) => {
    const res = await call(body);
    expect(res?.status).toBe(200);
    return await res!.json() as { compactionRecovery: OcxConfig["compactionRecovery"] | null; compactionRecoveryRevision: string };
  };
  return { config, call, settings, saves: () => saves };
}

describe("compaction failure recovery settings", () => {
  test("absent is off; an explicit valid configuration survives parsing", () => {
    expect(getDefaultConfig().compactionRecovery).toBeUndefined();
    const result = validateConfigCandidate({ ...getDefaultConfig(), compactionRecovery: enabled });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.compactionRecovery).toEqual(enabled);
    expect(compactionRecoverySchema.parse({ enabled: false, model: "emergency/model" }).enabled).toBe(false);
  });
  test("invalid hand edits degrade to off but mutation validation rejects them", () => {
    for (const value of [{ ...enabled, retryCount: 99 }, { ...enabled, enabled: "true" }, { ...enabled, model: "" }, { ...enabled, model: "x\ny" }, { ...enabled, allowDevinInvalidArgument: 1 }]) {
      const input = { ...getDefaultConfig(), compactionRecovery: value };
      expect(configSchema.parse(input).compactionRecovery).toBeUndefined();
      expect(validateConfigCandidate(input).ok).toBe(false);
    }
  });
  test("management writes and clears recovery without toggling routing or login mode", async () => {
    const h = harness();
    h.config.compactionRouting = { model: "original/manual" };
    const res = await h.call({ compactionRecovery: enabled });
    expect(res?.status).toBe(200);
    expect(h.config.compactionRecovery).toEqual(enabled);
    expect(h.config.compactionRouting).toEqual({ model: "original/manual" });
    expect(h.config.codexDesktopAuthless).toBeUndefined();
    expect(h.config.codexClientCompaction).toBeUndefined();
    expect((await res!.json() as any).compactionRecovery).toEqual(enabled);
    expect((await h.call({ compactionRecovery: null }))?.status).toBe(200);
    expect(h.config.compactionRecovery).toBeUndefined();
    expect(h.saves()).toBe(2);
  });
  test("rejected management configuration never reaches persistence", async () => {
    const h = harness();
    expect((await h.call({ compactionRecovery: { ...enabled, enabled: 1 } }))?.status).toBe(400);
    expect(h.saves()).toBe(0);
    expect(h.config.compactionRecovery).toBeUndefined();
  });
  test("a no-op correction fences a delayed original before any of its fields are written", async () => {
    const h = harness();
    const initial = await h.settings();
    expect(initial.compactionRecovery).toBeNull();
    expect(initial.compactionRecoveryRevision).toEqual(expect.any(String));
    expect(initial.compactionRecoveryRevision.length).toBeGreaterThan(0);
    const expectedCompactionRecoveryRevision = initial.compactionRecoveryRevision;
    const correction = await h.settings({ compactionRecovery: null, expectedCompactionRecoveryRevision });
    expect(correction.compactionRecoveryRevision).not.toBe(expectedCompactionRecoveryRevision);
    const late = await h.call({ compactionRecovery: enabled, expectedCompactionRecoveryRevision, showCodexCredits: true });
    expect(late?.status).toBe(409);
    expect(await late!.json()).toMatchObject({ code: "compaction_recovery_conflict" });
    expect(h.config.showCodexCredits).not.toBe(true);
    expect(await h.settings()).toMatchObject({ compactionRecovery: null, compactionRecoveryRevision: correction.compactionRecoveryRevision });
    expect(h.saves()).toBe(1);
  });
  test("legacy recovery writes rotate revisions, reads and unrelated writes preserve them", async () => {
    const h = harness();
    const initial = await h.settings();
    const legacy = await h.settings({ compactionRecovery: enabled });
    expect(legacy.compactionRecoveryRevision).not.toBe(initial.compactionRecoveryRevision);
    const repeated = await h.settings({ compactionRecovery: enabled });
    expect(repeated.compactionRecoveryRevision).not.toBe(legacy.compactionRecoveryRevision);
    const snapshot = { compactionRecovery: enabled, compactionRecoveryRevision: repeated.compactionRecoveryRevision };
    expect(await h.settings({ streamMode: "auto" })).toMatchObject(snapshot);
    expect(await h.settings()).toMatchObject(snapshot);
    expect((await harness().settings()).compactionRecoveryRevision).not.toBe(initial.compactionRecoveryRevision);
  });
  test("two simultaneous conditional saves using one revision admit only one", async () => {
    const h = harness();
    const expectedCompactionRecoveryRevision = (await h.settings()).compactionRecoveryRevision;
    const responses = await Promise.all([
      h.call({ compactionRecovery: enabled, expectedCompactionRecoveryRevision }),
      h.call({ compactionRecovery: null, expectedCompactionRecoveryRevision }),
    ]);
    expect(responses.map(r => r?.status).sort()).toEqual([200, 409]);
    expect(h.saves()).toBe(1);
  });
  test("concurrent successful writes return the value and revision from their own save", async () => {
    const h = harness();
    const [set, cleared] = await Promise.all([
      h.settings({ compactionRecovery: enabled }),
      h.settings({ compactionRecovery: null }),
    ]);
    expect(set.compactionRecovery).toEqual(enabled);
    expect(cleared.compactionRecovery).toBeNull();
    expect(set.compactionRecoveryRevision).not.toBe(cleared.compactionRecoveryRevision);
  });
  test.each([
    { initial: enabled, interveningSave: false },
    { initial: enabled, interveningSave: true },
    { initial: undefined, interveningSave: true },
  ])("CLI changes survive stale conditional writes (intervening save: $interveningSave, initial: $initial)", async ({ initial, interveningSave }) => {
    const home = createTempHome("ocx-conditional-recovery-");
    try {
      writeFileSync(home.path("config.json"), JSON.stringify({ ...getDefaultConfig(), compactionRecovery: initial }));
      const live = loadConfig();
      armClaudeCodeBaseline(live);
      const h = harness(undefined, live, { saveConfigPreservingClaudeCode: undefined });
      const old = await h.settings();
      const cliValue = { enabled: false, model: "cli/recovery" };
      const cli = spawnSync(process.execPath, [repoPath("src", "cli", "index.ts"), "config", "set", "compactionRecovery", JSON.stringify(cliValue)], {
        encoding: "utf8", timeout: SPAWN_BUDGET_MS - 5000,
      });
      expect(cli.status, cli.stderr).toBe(0);
      if (interveningSave) {
        const reconciled = await h.settings({ streamMode: "auto" });
        expect(reconciled.compactionRecovery).toEqual(cliValue);
        expect(reconciled.compactionRecoveryRevision).not.toBe(old.compactionRecoveryRevision);
      }
      const stale = await h.call({ expectedCompactionRecoveryRevision: old.compactionRecoveryRevision, compactionRecovery: enabled, showCodexCredits: true });
      expect(stale?.status).toBe(409);
      const disk = loadConfig();
      expect(disk.compactionRecovery).toEqual(cliValue);
      expect(disk.showCodexCredits).not.toBe(true);
      expect(live.showCodexCredits).not.toBe(true);
      const fresh = await h.settings();
      expect(fresh.compactionRecovery).toEqual(cliValue);
      expect(fresh.compactionRecoveryRevision).not.toBe(old.compactionRecoveryRevision);
      const saved = await h.settings({ expectedCompactionRecoveryRevision: fresh.compactionRecoveryRevision, compactionRecovery: enabled });
      expect(saved.compactionRecovery).toEqual(enabled);
      expect(loadConfig().compactionRecovery).toEqual(enabled);
    } finally {
      await home.removeAfterBackgroundWork();
    }
  }, SPAWN_BUDGET_MS);
  test("in-place disk reconciliation during a response preserves its value and revision pair", async () => {
    const home = createTempHome("ocx-recovery-response-");
    try {
      const config = getDefaultConfig();
      const cliValue = { enabled: false, model: "cli/recovery" };
      const h = harness(undefined, config, {
        getCachedStartupHealth: async () => {
          if (config.compactionRecovery?.enabled) {
            const baseline = structuredClone(config);
            writeFileSync(home.path("config.json"), JSON.stringify({ ...baseline, compactionRecovery: cliValue }));
            const reference = config.compactionRecovery;
            reconcileLiveConfigFromDisk(config, baseline);
            expect(config.compactionRecovery).toBe(reference);
          }
          return getStartupHealthSnapshot(config);
        },
      });
      const saved = await h.settings({ compactionRecovery: enabled });
      expect(saved.compactionRecovery).toEqual(enabled);
      const next = await h.settings();
      expect(next.compactionRecovery).toEqual(cliValue);
      expect(next.compactionRecoveryRevision).not.toBe(saved.compactionRecoveryRevision);
    } finally {
      await home.removeAfterBackgroundWork();
    }
  });
  test("malformed recovery conditions cannot turn into unconditional settings writes", async () => {
    const h = harness();
    for (const body of [
      { compactionRecovery: enabled, expectedCompactionRecoveryRevision: null },
      { compactionRecovery: enabled, expectedCompactionRecoveryRevision: "" },
      { showCodexCredits: true, expectedCompactionRecoveryRevision: "orphan" },
    ]) {
      expect((await h.call(body))?.status).toBe(400);
    }
    expect(h.saves()).toBe(0);
  });
  test("a save failure restores the prior recovery field and its revision", async () => {
    const h = harness(new Error("fixture-save-failed"));
    const original = { enabled: false, model: "kept/model" };
    h.config.compactionRecovery = original;
    const previous = await h.settings();
    await expect(h.call({ compactionRecovery: enabled })).rejects.toThrow("fixture-save-failed");
    expect(h.config.compactionRecovery).toEqual(original);
    expect((await h.settings()).compactionRecoveryRevision).toBe(previous.compactionRecoveryRevision);
  });
  test("post-publication failure still fences the previous revision", async () => {
    const h = harness(new ConfigWritePublishedError("fixture-bookkeeping-failed"));
    const previous = await h.settings();
    await expect(h.call({ compactionRecovery: enabled })).rejects.toThrow("Config was published");
    const current = await h.settings();
    expect(current.compactionRecovery).toEqual(enabled);
    expect(current.compactionRecoveryRevision).not.toBe(previous.compactionRecoveryRevision);
  });
});
