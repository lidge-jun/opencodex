/** What a start and other work in the background do while a restore is interrupted. See codex-interrupted-restore.test.ts. */
import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config, connect, dieInRestore, files, inject, ORIGINAL, PROFILE, read, reason, restore, restoreWhileBusy, root, routeOff, run, start, underOther, useRestoreHome } from "../helpers/codex-restore-crash";
import { repoRoot } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";
import { withoutHostService } from "../helpers/without-host-service";

setDefaultTimeout(SPAWN_BUDGET_MS);
useRestoreHome();

test("a connection that was taken out is not reported when its record could not be dropped", () => {
  run(`
    require("./src/codex/inject").setHistoryArtifactStageForTests(stage => { if (stage === "after-artifacts") killSelf(); });
    await injectCodexConfig(10100, config);
  `);
  const out = run(`
    const { withConfigWriteLock } = require("./src/codex/config-write-lock"), { CODEX_CONFIG_PATH } = require("./src/codex/paths");
    const section = require("./src/codex/inject/config-write-section");
    section.settleInterruptedCodexChange();
    const found = require("./src/codex/change-record").settledCodexChange(), before = codexRecoveryReason();
    withConfigWriteLock(CODEX_CONFIG_PATH, () => section.closeSettledCodexChange(found));
    print({ before: before !== null, reason: codexRecoveryReason() });
  `).out;
  expect(out).toEqual({ before: true, reason: null });
  expect(reason()).toBeNull();
  expect(restore()).toMatchObject({ success: true });
  expect(files()[0]).toBe(ORIGINAL);
  expect(readdirSync(join(root, "codex")).filter(name => name.includes("opencodex-change"))).toEqual([]);
});

test("a server start does not rewrite the models cache while a restore is unclear", () => {
  inject();
  const cache = join(root, "codex", "models_cache.json"), catalog = join(root, "codex", "opencodex-catalog.json");
  writeFileSync(catalog, JSON.stringify({ models: [{ slug: "routed/model", display_name: "Routed" }, { slug: "gpt-5" }] }));
  const native = JSON.stringify({ fetched_at: "2026-12-28T00:00:00Z", client_version: "1.0.0", models: [{ slug: "gpt-5" }] });
  const serve = () => run('const s = require("./src/server").startServer(0); await s.stop(true); print({}); process.exit(0);');
  writeFileSync(cache, native);
  serve();
  // Control: a healthy connected home gets its cache rewritten here.
  expect(read(cache)).not.toBe(native);
  dieInRestore("after config");
  writeFileSync(cache, native);
  const before = files();
  serve();
  expect(read(cache)).toBe(native);
  expect(files()).toEqual(before);
});

test("the periodic catalog refresh and the catalog repair stay away while a restore is unclear", () => {
  const probe = () => run(`
    require("node:fs").writeFileSync(process.env.OPENCODEX_HOME + "/config.json", JSON.stringify({ port: 10100, providers: {}, defaultProvider: "openai", catalogAutoRefresh: { enabled: true } }));
    let converges = 0;
    spyOn(require("./src/codex/management-convergence"), "createManagementConvergeCodex").mockImplementation(() => async () => {
      converges++;
      return { kind: "catalog-only", changed: false, catalogRefresh: { status: "committed", changed: false, degraded: false, notices: [] } };
    });
    await require("./src/codex/catalog-auto-refresh").runCatalogAutoRefreshTickForTests();
    const no = () => null, yes = () => true;
    const heal = require("./src/codex/catalog-self-heal").evaluateCatalogSelfHealGates({ siblingOfLivePort: no, exiting: () => false, idle: yes,
      runtimeOwned: yes, loadConfig: () => ({ port: 10100, providers: {} }), clientConnected: () => false, clientJournalOwner: () => false, ownsCodexHome: yes });
    print({ converges, heal: heal.open || heal.gate });
    process.exit(0);
  `).out;
  const home = join(root, "codex");
  const everything = () => Object.fromEntries(readdirSync(home, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => [entry.name, read(join(home, entry.name))]));
  inject();
  expect(probe()).toEqual({ converges: 1, heal: true });
  dieInRestore("after config");
  const before = everything();
  expect(probe()).toEqual({ converges: 0, heal: "recovery-pending" });
  expect(everything()).toEqual(before);
});

test("a server start and a background sync leave everything alone while an interrupted connection is unclear too", () => {
  const cache = join(root, "codex", "models_cache.json"), catalog = join(root, "codex", "opencodex-catalog.json");
  run(`
    require("./src/codex/inject").setHistoryArtifactStageForTests(stage => { if (stage === "after-config") killSelf(); });
    await injectCodexConfig(10100, config);
  `);
  // As if it had died right at the rename, and then the person edited the file.
  const record = join(root, "codex", "opencodex-change.json"), open = JSON.parse(read(record)!) as { config: { landed: boolean } };
  open.config.landed = false;
  writeFileSync(record, JSON.stringify(open));
  writeFileSync(config, `${read(config)}# mine\n`);
  writeFileSync(catalog, JSON.stringify({ models: [{ slug: "routed/model", display_name: "Routed" }, { slug: "gpt-5" }] }));
  writeFileSync(cache, JSON.stringify({ fetched_at: "2026-12-28T00:00:00Z", client_version: "1.0.0", models: [{ slug: "gpt-5" }] }));
  const before = [...files(), read(cache), read(catalog), read(record)];
  run('const s = require("./src/server").startServer(0); await s.stop(true); print({}); process.exit(0);');
  const synced = run('const r = await require("./src/codex/sync").syncModelsToCodex(10100, { ...config, providers: {} }, null); print(r);').out;
  expect(synced).toMatchObject({ status: "skipped", skippedReason: "recovery-pending", ok: true });
  expect([...files(), read(cache), read(catalog), read(record)]).toEqual(before);
  expect(reason()).toContain("cannot tell which values it wrote");
});

test("a restore, then a connection die: once a start has undone the connection, nothing is recovering", () => {
  inject();
  dieInRestore("after journal");
  const { signal } = run(`
    require("./src/codex/inject").setHistoryArtifactStageForTests(stage => { if (stage === "after-config") killSelf(); });
    await injectCodexConfig(10200, config, { explicitConnect: true });
  `);
  expect(signal).toBe("SIGKILL");
  start();
  expect(files()).toEqual([ORIGINAL, PROFILE, null]);
  expect(reason()).toBeNull();
  const again = inject();
  expect(again).toMatchObject({ success: true });
  expect(again.status).toBeUndefined();
});

test("a signal that stops the proxy leaves an unclear restore alone", async () => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() }), port = probe.port!;
  await probe.stop(true);
  writeFileSync(join(root, "ocx", "config.json"), JSON.stringify({ port, providers: {}, defaultProvider: "openai" }));
  run(`await injectCodexConfig(${port}, config); print({});`);
  dieInRestore("after config");
  const before = files();
  const { OCX_SERVICE: _service, ...inherited } = process.env;
  const proxy = Bun.spawn([process.execPath, "src/cli/index.ts", "start", "--port", String(port)], {
    cwd: repoRoot(), stdout: "ignore", stderr: "ignore",
    env: { ...inherited, ...withoutHostService(root), USERPROFILE: root, CODEX_HOME: join(root, "codex"), OPENCODEX_HOME: join(root, "ocx") },
  });
  try {
    const deadline = Date.now() + 30_000;
    while (!await fetch(`http://127.0.0.1:${port}/readyz`, { signal: AbortSignal.timeout(2_000) }).then(response => response.ok, () => false)) {
      if (Date.now() > deadline || proxy.exitCode !== null) throw new Error("the proxy did not start");
      await Bun.sleep(100);
    }
    expect(files()).toEqual(before);
    proxy.kill("SIGTERM");
    expect(await Promise.race([proxy.exited, Bun.sleep(30_000).then(() => "still running")])).not.toBe("still running");
  } finally { proxy.kill("SIGKILL"); }
  expect(files()).toEqual(before);
  expect(reason()).toContain("Nothing is changed automatically");
});

test("ocx restore --set-aside-interrupted --json answers with the envelope of every restore", () => {
  expect(connect()).toMatchObject({ success: true });
  dieInRestore("after config");
  const cli = (...args: string[]) => Bun.spawnSync([process.execPath, "run", "src/cli/index.ts", "restore", ...args, "--json"], {
    cwd: repoRoot(), stdout: "pipe", stderr: "pipe",
    env: { ...process.env, ...withoutHostService(root), USERPROFILE: root, CODEX_HOME: join(root, "codex"), CODEX_SQLITE_HOME: join(root, "codex"), OPENCODEX_HOME: join(root, "ocx") },
  });
  const aside = cli("--set-aside-interrupted");
  expect(aside.exitCode, aside.stderr.toString()).toBe(0);
  const answer = JSON.parse(aside.stdout.toString()) as { success: boolean; message: string; backup: string; artifacts: object };
  // Before toMatchObject, which puts its matcher in the place of the text.
  expect(answer.message).not.toContain("ocx sync");
  expect(answer).toMatchObject({ success: true, message: expect.stringContaining("ocx restore back"),
    artifacts: { config: { state: "skipped", changed: false }, catalog: { state: "skipped" }, history: { state: "skipped" } } });
  expect(existsSync(answer.backup)).toBe(true);
  expect(reason()).toBeNull();
});

test("an intent from elsewhere leaves an unclear restore alone, and a person's own decision about Codex finishes it", () => {
  expect(connect()).toMatchObject({ success: true });
  dieInRestore("after config");
  const before = files();
  expect(routeOff(false)).toMatchObject({ outcome: "failed", message: expect.stringContaining("Nothing is changed automatically") });
  expect(files()).toEqual(before);
  expect(routeOff(true)).toMatchObject({ outcome: "current" });
  expect(files()).toEqual([ORIGINAL, PROFILE, null]);
  expect(reason()).toBeNull();
});

test("an automatic sync asks again before it writes the cache, and says when the catalog was written before an interruption", () => {
  expect(connect()).toMatchObject({ success: true });
  const catalog = join(root, "codex", "opencodex-catalog.json"), cache = join(root, "codex", "models_cache.json");
  writeFileSync(catalog, '{"models":[]}');
  writeFileSync(config, `model_catalog_json = "opencodex-catalog.json"\n${readFileSync(config, "utf8")}`);
  dieInRestore("after config");
  writeFileSync(config, `model_catalog_json = "opencodex-catalog.json"\n${readFileSync(config, "utf8")}`);
  const invalidate = (options: string) => run(`print({ written: require("./src/codex/catalog/retained-sync").invalidateCodexModelsCache(${options}) });`).out.written;
  expect(invalidate("{ automatic: true }")).toBe(false);
  expect(existsSync(cache)).toBe(false);
  expect(invalidate("{}")).toBe(true);
  // The restore dies between the catalog and the injection of a sync nobody asked for.
  const sync = (explicitConnect: boolean) => run(`
    const calls = [], skipped = { success: true, status: "skipped", skippedReason: "recovery-pending", message: "Interrupted." };
    spyOn(require("./src/codex/change-record"), "automaticCodexWriteSkip").mockReturnValue(null);
    require("node:fs").rmSync(process.env.CODEX_HOME + "/opencodex-restore.json", { force: true });
    const r = await require("./src/codex/sync").syncModelsToCodex(10100, { port: 10100, providers: {}, defaultProvider: "openai" }, null, {
      injectCodexConfig: async (_port, _config, options) => options.validateOnly ? { success: true, message: "ok" } : skipped,
      refreshCodexModelCatalog: async (...args) => { calls.push(args[2] ?? null); return { added: 1, path: "catalog", catalogExists: true, catalogWritten: true, cacheSynced: true }; },
    }, { explicitConnect: ${explicitConnect} });
    print({ calls, status: r.status, skippedReason: r.skippedReason, catalogWritten: r.catalogWritten, cacheSynced: r.cacheSynced, message: r.message });
  `).out;
  expect(sync(false)).toEqual({ calls: [{ automatic: true }], status: "catalog-only", skippedReason: "recovery-pending", catalogWritten: true, cacheSynced: true,
    message: "The Codex catalog was refreshed, and the Codex config was not changed. Interrupted." });
  expect(sync(true)).toMatchObject({ calls: [null] });
});

test("a background injection that began before a restore died leaves it unclear", () => {
  expect(connect()).toMatchObject({ success: true });
  dieInRestore("after config");
  const before = files();
  // Its first look finds the restore still at work.
  const { out } = run(`
    const record = require("./src/codex/change-record"), look = record.automaticCodexWriteSkip;
    let looks = 0;
    spyOn(record, "automaticCodexWriteSkip").mockImplementation(() => looks++ === 0 ? null : look());
    const r = await injectCodexConfig(10200, config);
    print({ status: r.status, skippedReason: r.skippedReason, message: r.message });
  `);
  expect(out).toMatchObject({ status: "skipped", skippedReason: "recovery-pending", message: expect.stringContaining("Nothing is changed automatically") });
  expect(files()).toEqual(before);
  expect(reason()).not.toBeNull();
});

test.each(["now", "stopping"])("a restore under another provider finishes an interrupted one before it drops the journal: %s", how => {
  const profile = join(root, "codex", "opencodex.config.toml"), path = join(root, "codex", "config.toml"), mine = "# my own profile\n";
  writeFileSync(profile, mine);
  expect(connect()).toMatchObject({ success: true });
  dieInRestore("after config");
  expect(readFileSync(profile, "utf8")).not.toBe(mine);
  writeFileSync(path, 'model_provider = "other"\n' + readFileSync(path, "utf8") + '\n[model_providers.other]\nname = "other"\nbase_url = "https://other.example/v1"\n');
  const { out } = run(`const r = await require("./src/codex/inject").restoreNativeCodexAsync({ stopping: ${how === "stopping"} }); print({ success: r.success, provider: r.externalProvider });`);
  expect(out).toEqual({ success: true, provider: "other" });
  expect(readFileSync(profile, "utf8")).toBe(mine);
  expect(readFileSync(path, "utf8")).toContain('model_provider = "other"');
  expect(reason()).toBeNull();
});

test.each([false, true])("a restore under another provider waits for the config lock before it finishes an interrupted one (stopping: %s)", stopping => {
  expect(connect()).toMatchObject({ success: true });
  dieInRestore("after config");
  underOther();
  expect(restoreWhileBusy(`{ stopping: ${stopping} }`)).toMatchObject({ success: true });
  expect(files().slice(1)).toEqual([PROFILE, null]);
  expect(reason()).toBeNull();
});

test.each([false, true])("a restore that dies while another one waits for the config lock is closed by the one that finishes it (stopping: %s)", stopping => {
  expect(connect()).toMatchObject({ success: true });
  dieInRestore("after config");
  underOther();
  const record = join(root, "codex", "opencodex-restore.json"), later = join(root, "later.json");
  renameSync(record, later);
  expect(restoreWhileBusy(`{ stopping: ${stopping} }`, `require("node:fs").renameSync(${JSON.stringify(later)}, ${JSON.stringify(record)})`)).toMatchObject({ success: true });
  expect(files().slice(1)).toEqual([PROFILE, null]);
  expect([reason(), read(record)]).toEqual([null, null]);
});

test.each([false, true])("a restore that is taken back after a busy coordinator leaves the report as it was (interrupted before: %s)", interruptedBefore => {
  expect(connect()).toMatchObject({ success: true });
  if (interruptedBefore) dieInRestore("after config");
  const before = files(), reported = reason();
  expect(reported === null).toBe(!interruptedBefore);
  expect(run(`
    let attempts = 0, message = null;
    require("./src/codex/codex-write-lock").setBeforeCoordinatorCommitForTests(() => {
      throw ++attempts < 3 ? Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }) : new Error("commit failed");
    });
    try { await restoreNativeCodexAsync(); } catch (error) { message = error.message; }
    print({ attempts, message });
  `).out).toEqual({ attempts: 3, message: "commit failed" });
  expect([files(), reason()]).toEqual([before, reported]);
  expect(restore()).toMatchObject({ success: true });
  expect(files()).toEqual([ORIGINAL, PROFILE, null]);
  expect(reason()).toBeNull();
});

test.each([false, true])("a route that was just connected is not reported as current when a restore of another process died since (decided by a person: %s)", decided => {
  expect(connect()).toMatchObject({ success: true });
  dieInRestore("after config");
  const outcome = run(`
    require("./tests/helpers/client-lifecycle-lock").isolateClientLifecycleLock(process.env.OPENCODEX_HOME);
    const { ROUTE_CLIENT_IDS } = require("./src/link/route-intent"), { getDefaultConfig, saveConfig, loadConfig } = require("./src/config");
    saveConfig({ ...getDefaultConfig(), clientIntegrations: { codex: true } });
    const all = value => Object.fromEntries(ROUTE_CLIENT_IDS.map(id => [id, value]));
    const document = { version: 1, home: { name: "home", version: "test" }, clients: all({ enabled: true }), sources: all("default") };
    const { outcomes } = await require("./src/client/route-intent-apply").materializeLocalRouteIntent(loadConfig(), document, [],
      { onlyClients: ["codex"], retainSkippedOutcomes: true, codexApplied: true, ...(${decided} ? { decidedClient: "codex" } : {}) });
    print({ ...outcomes.find(row => row.client === "codex"), reason: codexRecoveryReason() });
  `).out;
  expect(outcome).toMatchObject(decided ? { outcome: "current", reason: null } : { outcome: "failed", reason: expect.stringContaining("after config.toml may have been written") });
});
