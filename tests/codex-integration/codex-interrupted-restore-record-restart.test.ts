/** When the record of an interrupted restore is set aside, closed or put back. See codex-interrupted-restore.test.ts. */
import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config, dieInRestore, files, FOREIGN, inject, journal, leftovers, ORIGINAL, PROFILE, profile, read, reason, restore, root, run, start, useRestoreHome } from "../helpers/codex-restore-crash";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

setDefaultTimeout(SPAWN_BUDGET_MS);
useRestoreHome();

// The roster of tests reads this list from the file that uses it.
const TOUCHED = ["after config", "after profile", "after journal"] as const;

test.each([...TOUCHED])("killed %s: setting it aside backs everything up and writes no client file", point => {
  inject();
  dieInRestore(point);
  const [configBefore, profileBefore, journalBefore] = files();
  const { ok, backup } = run("print(setAsideInterruptedCodex());").out as { ok: boolean; backup: string };
  expect(ok).toBe(true);
  expect(files()).toEqual([configBefore!, profileBefore!, null]);
  const saved = JSON.parse(readFileSync(join(backup, "snapshot.json"), "utf8")) as { config: string; profile: string; journal: { journal: string | null; restore: string } };
  expect([saved.config, saved.profile, saved.journal.journal]).toEqual([configBefore!, profileBefore!, journalBefore!]);
  expect(saved.journal.restore).toContain("opId");
  expect(reason()).toBeNull();
  expect(leftovers()).toEqual([]);
});

test("a v2.100.38 journal without hashes is refused, set aside and then out of the way", () => {
  inject();
  const { injectedConfigHash: _config, injectedProfileHash: _profile, ...old } = JSON.parse(read(journal)!) as Record<string, unknown>;
  writeFileSync(journal, JSON.stringify(old));
  const before = files();
  start();
  expect(restore()).toMatchObject({ success: false });
  expect(files()).toEqual(before);
  expect(run("print(setAsideInterruptedCodex());").out).toMatchObject({ ok: true });
  expect(files()).toEqual([before[0]!, before[1]!, null]);
  expect(restore()).toMatchObject({ success: true });
  expect(read(config)).not.toContain("127.0.0.1:10100");
});

test("setting aside dies after its record: the journal is never replayed, and the next writer finishes", () => {
  inject();
  dieInRestore("after config");
  const { signal } = run(`
    const file = require("./src/codex/journal-file");
    spyOn(file, "removeJournal").mockImplementation(() => killSelf());
    setAsideInterruptedCodex();
  `);
  expect(signal).toBe("SIGKILL");
  const before = [read(config), read(profile)];
  expect(reason()).toContain("aside was not finished");
  start();
  expect([read(config), read(profile)]).toEqual(before);
  expect(existsSync(journal)).toBe(false);
  expect(leftovers()).toEqual([]);
});

test("there is nothing to set aside on a healthy home", () => {
  inject();
  const before = files();
  expect(run("print(setAsideInterruptedCodex());").out).toMatchObject({ ok: true, message: expect.stringContaining("Nothing was changed") });
  expect(files()).toEqual(before);
});

test.each([...TOUCHED])("killed %s: a whole start, a background injection and a preflight write nothing", point => {
  inject();
  dieInRestore(point);
  const before = files();
  const names = () => readdirSync(join(root, "codex")).filter(name => !name.endsWith(".lock")).sort(), namesBefore = names();
  const out = run(`
    reconcileJournal();
    const { syncCodexOnStartIfEnabled } = require("./src/codex/desired-state");
    const synced = await syncCodexOnStartIfEnabled(10100, config);
    const direct = await injectCodexConfig(10100, config), preflight = await injectCodexConfig(10100, config, { validateOnly: true });
    print({ synced, direct: direct.skippedReason, preflight: preflight.skippedReason });
  `).out;
  expect(out).toMatchObject({ synced: { catalogWritten: false, cacheSynced: false, published: false }, direct: "recovery-pending", preflight: "recovery-pending" });
  expect(files()).toEqual(before);
  expect(names()).toEqual(namesBefore);
  expect(reason()).toContain("Run ocx restore to finish it");
});

test("a restore whose history step fails after config.toml is done stays unfinished until it is repeated", () => {
  inject();
  const failed = run(`
    spyOn(require("./src/codex/history-job"), "runCodexHistoryJob").mockImplementation(async () => ({ kind: "failed", message: "history is broken" }));
    const r = await restoreNativeCodexAsync();
    print({ success: r.success, reason: codexRecoveryReason() });
  `).out;
  expect(failed).toMatchObject({ success: false, reason: expect.stringContaining("runs natively again") });
  expect(files()).toEqual([ORIGINAL, PROFILE, null]);
  expect(restore()).toMatchObject({ success: true });
  expect(reason()).toBeNull();
  expect(leftovers()).toEqual([]);
});

test("a restore that finishes late leaves the record of a connection that died meanwhile", () => {
  inject();
  const out = run(`
    spyOn(require("./src/codex/history-job"), "runCodexHistoryJob").mockImplementation(async () => {
      Bun.spawnSync([process.execPath, "-e", 'require("./src/codex/inject").setHistoryArtifactStageForTests(stage => { if (stage === "after-artifacts") require("./tests/helpers/crash-child").killSelf(); }); await require("./src/codex/inject").injectCodexConfig(10200, {}, { explicitConnect: true });']);
      require("./src/codex/inject/config-write-section").settleInterruptedCodexChange();
      return { kind: "converged", rows: 0, files: 0 };
    });
    const r = await restoreNativeCodexAsync();
    print({ success: r.success, message: r.message, reason: codexRecoveryReason() });
  `).out;
  expect(out).toMatchObject({ success: true, reason: expect.stringContaining("finishes it") });
  expect(files()[0]).toContain("10200");
  expect(restore()).toMatchObject({ success: true });
  expect(reason()).toBeNull();
  expect(files()[0]).toBe(ORIGINAL);
});

test("a start connects again after config.toml, profile and journal were restored for certain, and a later restore ends clean", () => {
  inject();
  run(`
    spyOn(require("./src/codex/history-job"), "runCodexHistoryJob").mockImplementation(async () => ({ kind: "failed", message: "history is broken" }));
    await restoreNativeCodexAsync();
    print({});
  `);
  start();
  expect(files()).toEqual([ORIGINAL, PROFILE, null]);
  expect(inject()).toMatchObject({ success: true });
  expect(reason()).toBeNull();
  expect(restore()).toMatchObject({ success: true });
  expect(files()).toEqual([ORIGINAL, PROFILE, null]);
  expect(leftovers()).toEqual([]);
});

test("a restore that puts every file back leaves no record, and an earlier unfinished one stays unfinished", () => {
  const refused = `
    require("./src/codex/inject/config-write-section").setBeforeCodexConfigPublishForTests(site => {
      if (site !== "compensate") require("node:fs").appendFileSync(process.env.CODEX_HOME + "/config.toml", "# edited meanwhile\\n");
    });
    const r = await restoreNativeCodexAsync();
    print({ success: r.success, reason: codexRecoveryReason() });
  `;
  inject();
  expect(run(refused).out).toMatchObject({ success: false, reason: null });
  expect(leftovers()).toEqual([]);
  dieInRestore("before config");
  expect(run(refused).out).toMatchObject({ success: false, reason: expect.stringContaining("before config.toml was written") });
});

test.each(["restoreNativeCodex", "restoreNativeCodexAsync"])("%s that fails after it took the journal out puts the interrupted connection back too", name => {
  run(`
    require("./src/codex/inject").setHistoryArtifactStageForTests(stage => { if (stage === "after-artifacts") killSelf(); });
    await injectCodexConfig(10100, config);
  `);
  const routed = files();
  const out = run(`
    const history = require("./src/codex/history-provider"), { existsSync } = require("node:fs");
    spyOn(history, "preflightCodexHistoryInjection").mockImplementation(() => existsSync(process.env.CODEX_HOME + "/opencodex-journal.json") ? null : "history is broken");
    const r = await require("./src/codex/inject").${name}();
    print({ success: r.success, message: r.message, reason: codexRecoveryReason() });
  `).out;
  expect(out).toMatchObject({ success: false, message: expect.stringContaining("history is broken"), reason: expect.stringContaining("finishes it") });
  expect(files()[0]).toBe(routed[0]!);
  expect(restore()).toMatchObject({ success: true });
  expect(reason()).toBeNull();
  expect(leftovers()).toEqual([]);
});

test("overlapping restores close only their own record", () => {
  const out = run(`
    const { beginCodexRestore, noteCodexRestorePublication, noteCodexConfigRestored, endCodexRestore, RESTORE_RECORD_PATH } = require("./src/codex/restore-record");
    const { withConfigWriteLock } = require("./src/codex/config-write-lock");
    const { CODEX_CONFIG_PATH } = require("./src/codex/paths");
    const fs = require("node:fs"), id = () => fs.existsSync(RESTORE_RECORD_PATH) ? JSON.parse(fs.readFileSync(RESTORE_RECORD_PATH, "utf8")).opId : null;
    const begin = operation => withConfigWriteLock(CODEX_CONFIG_PATH, held => {
      beginCodexRestore(held, operation, { catalogPath: null, providerTable: null });
      noteCodexRestorePublication(held);
      noteCodexConfigRestored(operation);
    });
    const first = {}, second = {};
    begin(first);
    const mine = id();
    // Another provider owns config.toml now, so this one returns early and never opens a record.
    const native = fs.readFileSync(CODEX_CONFIG_PATH, "utf8");
    fs.writeFileSync(CODEX_CONFIG_PATH, 'model_provider = "other"\\n[model_providers.other]\\nname = "other"\\nbase_url = "https://other.example/v1"\\n');
    const external = restoreNativeCodex();
    const afterExternal = id();
    fs.writeFileSync(CODEX_CONFIG_PATH, native);
    begin(second);
    const theirs = id();
    endCodexRestore(first, true);
    const afterFirst = id();
    endCodexRestore(second, true);
    print({ external: external.externalProvider, kept: afterExternal === mine, own: theirs !== mine && afterFirst === theirs, end: id() });
  `).out;
  expect(out).toEqual({ external: "other", kept: true, own: true, end: null });
});

test("a failed restore is reported while its process lives, also when it could not close its record", () => {
  const out = run(`
    const { beginCodexRestore, noteCodexRestorePublication, endCodexRestore } = require("./src/codex/restore-record");
    const { withConfigWriteLock } = require("./src/codex/config-write-lock"), { CODEX_CONFIG_PATH } = require("./src/codex/paths");
    const skip = () => require("./src/codex/change-record").automaticCodexWriteSkip()?.skippedReason ?? null;
    const elsewhere = () => JSON.parse(Bun.spawnSync([process.execPath, "-e", 'console.log(JSON.stringify(require("./src/codex/change-record").automaticCodexWriteSkip()?.skippedReason ?? null))']).stdout.toString());
    const older = {}, operation = {}, fs = require("node:fs");
    let olderRecord;
    for (const next of [older, operation]) withConfigWriteLock(CODEX_CONFIG_PATH, held => {
      beginCodexRestore(held, next, { catalogPath: null, providerTable: null });
      noteCodexRestorePublication(held);
      olderRecord ??= JSON.stringify(older.record);
    });
    const running = skip();
    // Another writer has the lock for longer than the restore waits to close its record.
    // An older restore that fails the same way does not hide this one, even when it found its own record just before.
    const record = require("./src/codex/restore-record").RESTORE_RECORD_PATH, newest = fs.readFileSync(record, "utf8");
    withConfigWriteLock(CODEX_CONFIG_PATH, () => {
      endCodexRestore(operation, false);
      fs.writeFileSync(record, olderRecord);
      endCodexRestore(older, false);
      fs.writeFileSync(record, newest);
    });
    print({ running, here: skip(), there: elsewhere(), restored: restoreNativeCodex().success, after: skip() });
  `).out;
  expect(out).toEqual({ running: null, here: "recovery-pending", there: "recovery-pending", restored: true, after: null });
  expect(readdirSync(join(root, "codex")).filter(name => name.includes("opencodex-restore"))).toEqual([]);
});

test("a restore that went through while a second one had the record is not reported when the second one is taken back", () => {
  expect(run(`
    const { beginCodexRestore, noteCodexRestorePublication, noteCodexConfigRestored, undoCodexRestore, endCodexRestore } = require("./src/codex/restore-record");
    const { withConfigWriteLock } = require("./src/codex/config-write-lock"), { CODEX_CONFIG_PATH } = require("./src/codex/paths");
    const first = {}, second = {}, found = { catalogPath: null, providerTable: null };
    withConfigWriteLock(CODEX_CONFIG_PATH, held => { beginCodexRestore(held, first, found); noteCodexRestorePublication(held, false); noteCodexConfigRestored(first); });
    withConfigWriteLock(CODEX_CONFIG_PATH, held => { beginCodexRestore(held, second, found); endCodexRestore(first, true); undoCodexRestore(second); });
    endCodexRestore(second, false);
    print({ reason: codexRecoveryReason() });
  `).out).toEqual({ reason: null });
  expect(reason()).toBeNull();
  expect(readdirSync(join(root, "codex")).filter(name => name.includes("opencodex-restore"))).toEqual([]);
});

test("ocx restore names the way out of a damaged record", () => {
  inject();
  writeFileSync(join(root, "codex", "opencodex-restore.json"), "{ damaged");
  const before = files();
  expect(run('try { const r = await require("./src/codex/inject").restoreNativeCodexAsync(); print({ ok: r.success, message: r.message }); } catch (error) { print({ ok: false, message: error.message }); }').out)
    .toMatchObject({ ok: false, message: expect.stringContaining("--set-aside-interrupted") });
  expect(files()).toEqual(before);
});

test("ocx sync with Codex switched off leaves an unclear restore and the catalog alone, and says what to run", () => {
  inject();
  dieInRestore("after config");
  writeFileSync(join(root, "ocx", "config.json"), JSON.stringify({ port: 10100, providers: {}, defaultProvider: "openai", clientIntegrations: { codex: false } }));
  const before = files();
  const out = run(`
    let refreshes = 0;
    const r = await require("./src/codex/sync").syncModelsToCodex(10100, undefined, null, { injectCodexConfig, refreshCodexModelCatalog: async () => { refreshes++; } },
      { catalogEvenWhenNotInjected: true, explicitConnect: true });
    print({ ok: r.ok, message: r.message, refreshes });
  `).out;
  expect(out).toMatchObject({ ok: false, message: expect.stringContaining("Run ocx restore"), refreshes: 0 });
  expect(files()).toEqual(before);
});

test.each([true, false])("a restore that is over (went through: %s) is not reported when it could not close its record", success => {
  const ended = run(`
    const { beginCodexRestore, endCodexRestore } = require("./src/codex/restore-record");
    const { withConfigWriteLock } = require("./src/codex/config-write-lock"), { CODEX_CONFIG_PATH } = require("./src/codex/paths");
    const operation = {};
    withConfigWriteLock(CODEX_CONFIG_PATH, held => { beginCodexRestore(held, operation, { catalogPath: null, providerTable: null }); });
    withConfigWriteLock(CODEX_CONFIG_PATH, () => endCodexRestore(operation, ${success}));
    print({ reason: codexRecoveryReason() });
  `).out;
  expect(ended).toEqual({ reason: null });
  // Its process is gone now.
  expect(reason()).toBeNull();
  inject();
  expect(restore()).toMatchObject({ success: true });
  expect(readdirSync(join(root, "codex")).filter(name => name.includes("opencodex-restore"))).toEqual([]);
});

test("a restore under another provider is over also when it cannot get the lock at its end", () => {
  inject();
  dieInRestore("before config");
  writeFileSync(join(root, "codex", "config.toml"), FOREIGN);
  const out = run(`
    const { withConfigWriteLock } = require("./src/codex/config-write-lock"), { CODEX_CONFIG_PATH } = require("./src/codex/paths");
    const store = require("./src/codex/restore-record"), found = store.interruptedCodexRestoreId();
    withConfigWriteLock(CODEX_CONFIG_PATH, () => store.closeInterruptedCodexRestore(found));
    print({ found: found !== null, reason: codexRecoveryReason() });
  `).out;
  expect(out).toEqual({ found: true, reason: null });
  expect(reason()).toBeNull();
});

test("a restore under another provider leaves a later interrupted one reported", () => {
  inject();
  dieInRestore("before config");
  const found = run('print({ found: require("./src/codex/restore-record").interruptedCodexRestoreId() });').out.found;
  dieInRestore("before config");
  run(`require("./src/codex/restore-record").closeInterruptedCodexRestore(${JSON.stringify(found)}); print({});`);
  expect(reason()).toContain("before config.toml was written");
  // Control: the one it found is closed.
  run('const store = require("./src/codex/restore-record"); store.closeInterruptedCodexRestore(store.interruptedCodexRestoreId()); print({});');
  expect(reason()).toBeNull();
});

test.each([["empty", ""], ["full of zeros", "\0".repeat(64)]])("an unclear restore stays reported when its journal is %s, as after a crash of the machine", (_what, bytes) => {
  inject();
  dieInRestore("after profile");
  writeFileSync(journal, bytes);
  expect(reason()).not.toBeNull();
  expect(inject()).toMatchObject({ skippedReason: "recovery-pending" });
  expect(restore()).toMatchObject({ success: true });
  expect([read(config), read(profile), reason()]).toEqual([ORIGINAL, PROFILE, null]);
});
