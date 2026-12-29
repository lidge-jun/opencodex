/**
 * A connection that died half way, and then another provider, another process at the same lock or evidence that cannot be
 * used. See codex-interrupted-injection.test.ts.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { change, config, dieAfter, inject, journal, leftovers, ORIGINAL, OTHER_PROVIDER, reason, restore, restoreAsync, root, run, start, syncOn, text, useInjectionHome } from "../helpers/codex-injection-crash";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

setDefaultTimeout(SPAWN_BUDGET_MS);
useInjectionHome();

test.each([
  ["ocx restore", `const code = Bun.spawnSync([process.execPath, "src/cli/index.ts", "restore"], { env: { ...process.env, HOME: process.env.CODEX_HOME } }).exitCode;`],
  ["the dashboard", `
    const { handleManagementAPI } = require("./src/server/management-api"), url = new URL("http://127.0.0.1:10100/api/native-integrations/codex");
    const response = await handleManagementAPI(new Request(url, { method: "PUT", headers: { host: url.host, origin: url.origin, "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }) }), url, require("./src/config").loadConfig());
    const code = response.status;`],
  ["a client route", `
    const { materializeLocalRouteIntent } = require("./src/client/route-intent-apply"), { ROUTE_CLIENT_IDS } = require("./src/link/route-intent");
    const each = value => Object.fromEntries(ROUTE_CLIENT_IDS.map(id => [id, value]));
    const receipt = await materializeLocalRouteIntent(require("./src/config").loadConfig(),
      { version: 1, home: { name: "fixture", version: "1" }, clients: each({ enabled: false }), sources: each("default") }, [],
      { onlyClients: ["codex"], lifecycleLockDeps: { lockPath: require("node:path").join(process.env.OPENCODEX_HOME, "lifecycle.sqlite") } });
    const code = receipt.outcomes.find(row => row.client === "codex").outcome;`],
].flatMap(([name, off]) => [[name, off, ORIGINAL], [`${name} with another provider chosen since`, off, OTHER_PROVIDER]]))("turning Codex off again through %s finishes a connection that died before it wrote config.toml", (_name, off, mine) => {
  dieAfter("record");
  expect(existsSync(journal)).toBe(false);
  writeFileSync(join(root, "ocx", "config.json"), JSON.stringify({ port: 10100, providers: {}, defaultProvider: "openai", clientIntegrations: { codex: false } }));
  expect(text()).toBe(ORIGINAL);
  writeFileSync(config, mine!);
  expect(reason()).not.toBeNull();
  run(`${off}\nconsole.log(JSON.stringify({ code })); process.exit(0);`);
  expect(reason()).toBeNull();
  expect(text()).toBe(mine!);
  expect(existsSync(journal)).toBe(false);
});

test("another provider and a gateway chosen since: nothing deletes the only copy of what an interrupted connection replaced", () => {
  const profile = join(root, "codex", "opencodex.config.toml"), mine = "# my own profile\nmodel = \"mine\"\n";
  writeFileSync(profile, mine);
  dieAfter("profile");
  writeFileSync(config, OTHER_PROVIDER.replace("\n", `\n${text().replace(/^# Auto-injected.*\nopenai_base_url = .*$/m, 'openai_base_url = "https://mine.example/v1"')}\n`));
  const evidence = () => [text(), readFileSync(profile, "utf8"), readFileSync(journal, "utf8")];
  start();
  const before = evidence();
  const kept = () => { expect(evidence()).toEqual(before); expect(reason()).not.toBeNull(); };
  expect(inject()).toMatchObject({ success: false, message: expect.stringContaining("--set-aside-interrupted") });
  kept();
  expect(syncOn()).toMatchObject({ ok: false });
  kept();
  expect(restoreAsync()).toMatchObject({ success: false, message: expect.stringContaining("--set-aside-interrupted") });
  kept();
  expect(restore()).toMatchObject({ success: false });
  kept();
  expect(run("const r = await require('./src/codex/inject').restoreNativeCodexAsync({ stopping: true }); console.log(JSON.stringify({ success: r.success }));").out).toEqual({ success: true });
  kept();
  const aside = run("console.log(JSON.stringify(require('./src/codex/set-aside').setAsideInterruptedCodex()));").out as { ok: boolean; backup: string };
  expect(aside.ok).toBe(true);
  const backups = readdirSync(aside.backup).map(name => JSON.parse(readFileSync(join(aside.backup, name), "utf8")) as { journal: { journal: string } });
  expect(backups.map(backup => backup.journal.journal)).toEqual([before[2]!]);
  expect([text(), readFileSync(profile, "utf8")]).toEqual(before.slice(0, 2));
  expect(reason()).toBeNull();
});

test("another provider chosen since: a connection that can be taken out goes, and the user's own profile comes back", () => {
  const profile = join(root, "codex", "opencodex.config.toml"), mine = "# my own profile\n";
  writeFileSync(profile, mine);
  dieAfter("profile");
  writeFileSync(config, `${text()}\n[model_providers.mine]\nname = "Mine"\nbase_url = "https://example.test/v1"\n`.replace(/^/, 'model_provider = "mine"\n'));
  expect(restoreAsync()).toMatchObject({ success: true });
  expect(readFileSync(profile, "utf8")).toBe(mine);
  expect(text()).not.toContain("127.0.0.1");
  expect(text()).toContain('model_provider = "mine"');
  expect(existsSync(journal)).toBe(false);
  expect(reason()).toBeNull();
});

test("a sync under another provider says that it changed config.toml when it took an interrupted connection out", () => {
  dieAfter("profile");
  writeFileSync(config, `${text()}\n[model_providers.mine]\nname = "Mine"\nbase_url = "https://example.test/v1"\n`.replace(/^/, 'model_provider = "mine"\n'));
  const sync = () => run(`
    const r = await require("./src/codex/sync").syncModelsToCodex(10100, undefined, null, { injectCodexConfig, refreshCodexModelCatalog: async () => { throw new Error("refreshed"); } }, { explicitConnect: true });
    console.log(JSON.stringify({ ok: r.ok, configChanged: r.configChanged === true }));
  `).out;
  expect(sync()).toEqual({ ok: true, configChanged: true });
  expect(text()).not.toContain("127.0.0.1");
  expect(reason()).toBeNull();
  expect(sync()).toEqual({ ok: true, configChanged: false });
});

test.skipIf(process.platform !== "linux")("in a container without a machine ID the locks of a dead connection are taken over as well", () => {
  const noMachineId = `
    const owner = require("./src/codex/prompt-lock-owner"), none = () => undefined;
    owner.ownerDefaults.hostIdentity = none;
    Object.assign(require("./src/codex/prompt-lock").defaultDeps, { hostIdentity: none });`;
  expect(run(`${noMachineId}
    require("./src/codex/inject").setHistoryArtifactStageForTests(stage => { if (stage === "after-config") die(); });
    await injectCodexConfig(10100, config);
  `).signal).toBe("SIGKILL");
  const older = JSON.parse(readFileSync(`${config}.ocx-write.lock`, "utf8")) as { host?: unknown; ownerScope?: unknown };
  expect([older.host, typeof older.ownerScope]).toEqual([undefined, "object"]);
  expect(run(`${noMachineId}
    const r = await require("./src/codex/inject").restoreNativeCodexAsync();
    console.log(JSON.stringify({ success: r.success, message: r.message }));
  `).out).toMatchObject({ success: true });
  expect(text()).toBe(ORIGINAL);
  expect(leftovers()).toEqual([]);
});

test("a damaged record while another process has the lock is a refusal, not a crash", () => {
  expect(inject()).toMatchObject({ success: true });
  writeFileSync(join(root, "codex", "opencodex-change.json"), "{ damaged");
  const { out } = run(`
    const lock = require("./src/codex/config-write-lock"), held = await lock.acquireConfigWriteLock(process.env.CODEX_HOME + "/config.toml");
    const later = await require("./src/codex/inject").restoreNativeCodexAsync(), now = restoreNativeCodex();
    lock.releaseConfigWriteLock(held.handle);
    console.log(JSON.stringify({ later: later.success, now: now.success }));
  `);
  expect(out).toEqual({ later: false, now: false });
  expect(restoreAsync()).toMatchObject({ success: false, message: expect.stringContaining("--set-aside-interrupted") });
});

test("a sync without Codex looks at the evidence again once it has the lock", () => {
  dieAfter("profile");
  const routed = text();
  const finish = (before: string, guard: string) => run(`
    ${before}
    console.log(JSON.stringify({ why: await require("./src/codex/journal").finishInterruptedCodexConnection(${guard}) }));
  `).out.why;
  expect(finish(`
    let asked = 0;
    spyOn(require("./src/codex/restore-record"), "interruptedCodexRestore").mockImplementation(() => asked++ === 0 ? null : { reason: "late", unclear: true });
  `, "")).toBe("late");
  expect(text()).toBe(routed);
  expect(existsSync(journal)).toBe(true);
  expect(finish("", "")).toBeNull();
  expect(text()).toBe(ORIGINAL);
  // No journal was written yet, and the record is damaged while this waits.
  dieAfter("record");
  expect(finish("", `() => fs.writeFileSync(${JSON.stringify(change())}, "{ damaged")`)).toContain("--set-aside-interrupted");
});

test.each([false, true])("a restore puts back the catalog of the interrupted connection, not the one before it (lock busy at first: %s)", busy => {
  const catalog = (name: string) => join(root, "codex", name), models = { models: [{ slug: "gpt-5" }, { slug: "vendor/routed" }] };
  const slugs = (name: string) => (JSON.parse(readFileSync(catalog(name), "utf8")) as { models: { slug: string }[] }).models.map(model => model.slug);
  for (const name of ["opencodex-catalog.json", "custom-catalog.json"]) writeFileSync(catalog(name), JSON.stringify(models));
  expect(inject()).toMatchObject({ success: true });
  dieAfter("config", 10100, `{ explicitConnect: true, catalogPath: ${JSON.stringify(catalog("custom-catalog.json"))} }`);
  expect(run(`
    const lock = require("./src/codex/config-write-lock");
    if (${busy}) {
      const other = await lock.acquireConfigWriteLock(process.env.CODEX_HOME + "/config.toml");
      if (!other.ok) throw new Error("setup");
      setTimeout(() => lock.releaseConfigWriteLock(other.handle), 100);
    }
    const r = await require("./src/codex/inject").restoreNativeCodexAsync();
    console.log(JSON.stringify({ success: r.success, path: r.artifacts.catalog.path }));
  `).out).toEqual({ success: true, path: catalog("custom-catalog.json") });
  expect(slugs("custom-catalog.json")).toEqual(["gpt-5"]);
  expect(reason()).toBeNull();
});

test("a coordinator that is busy at its commit is asked again, and the attempt before does not count as interrupted", () => {
  expect(run(`
    let left = 2;
    require("./src/codex/codex-write-lock").setBeforeCoordinatorCommitForTests(() => { if (left > 0) { left--; throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }); } });
    const r = await injectCodexConfig(10100, config, { explicitConnect: true });
    console.log(JSON.stringify({ success: r.success, left }));
  `).out).toEqual({ success: true, left: 0 });
  expect(text()).toContain("10100");
  expect([reason(), leftovers()]).toEqual([null, []]);
  expect(restore()).toMatchObject({ success: true });
  expect(text()).toBe(ORIGINAL);
});

test("an unsafe config lock beside an interrupted connection is a refusal of the restore, not a crash", () => {
  dieAfter("config");
  const lock = `${config}.lock`, before = text();
  rmSync(lock, { recursive: true, force: true });
  mkdirSync(lock);
  for (const call of ["await require('./src/codex/inject').restoreNativeCodexAsync()", "restoreNativeCodex()"]) {
    expect(run(`const r = ${call}; console.log(JSON.stringify({ success: r.success, config: r.artifacts.config }));`).out).toMatchObject({
      success: false, config: { state: "failed", retryable: false, message: expect.stringContaining("Unsafe Codex configuration lock") } });
  }
  expect(text()).toBe(before);
  rmSync(lock, { recursive: true });
  expect(restoreAsync()).toMatchObject({ success: true });
  expect(text()).toBe(ORIGINAL);
});

test("a restore under another provider that finds the lock busy at first still settles before it drops the journal", () => {
  const profile = join(root, "codex", "opencodex.config.toml"), mine = "# my own profile\n";
  writeFileSync(profile, mine);
  expect(inject(10100)).toMatchObject({ success: true });
  dieAfter("profile", 10200);
  writeFileSync(config, `model_provider = "mine"\n${text()}\n[model_providers.mine]\nname = "Mine"\nbase_url = "https://example.test/v1"\n`);
  const busyAtFirst = (options: string) => run(`
    const section = require("./src/codex/inject/config-write-section"), settle = section.settleInterruptedCodexChange;
    let looks = 0;
    spyOn(section, "settleInterruptedCodexChange").mockImplementation(write => looks++ === 0 ? "busy" : settle(write));
    const r = await require("./src/codex/inject").restoreNativeCodexAsync(${options});
    console.log(JSON.stringify({ success: r.success }));
  `).out;
  const record = join(root, "codex", "opencodex-change.json"), saved = readFileSync(record, "utf8"), before = [text(), readFileSync(profile, "utf8"), readFileSync(journal, "utf8")];
  writeFileSync(record, "{ damaged");
  expect(busyAtFirst("{}")).toEqual({ success: false });
  expect(busyAtFirst("{ stopping: true }")).toEqual({ success: true });
  expect([text(), readFileSync(profile, "utf8"), readFileSync(journal, "utf8"), readFileSync(record, "utf8")]).toEqual([...before, "{ damaged"]);
  writeFileSync(record, saved);
  expect(busyAtFirst("{}")).toEqual({ success: true });
  expect(readFileSync(profile, "utf8")).toBe(mine);
  expect(text()).not.toContain("127.0.0.1");
  expect(existsSync(journal)).toBe(false);
  expect(reason()).toBeNull();
});

test.each(["finishInterruptedCodexWork", "finishInterruptedCodexConnection"])("%s leaves a connection alone that went through while it waited", finish => {
  dieAfter("profile");
  const { out } = run(`
    const record = require("./src/codex/change-record"), recorded = record.codexChangeRecorded;
    let connected = null;
    spyOn(record, "codexChangeRecorded").mockImplementation(() => {
      if (connected !== null) return recorded();
      // Another process finishes the interruption and connects, between this look and the lock.
      const child = Bun.spawnSync([process.execPath, "-e", 'const r = await require("./src/codex/inject").injectCodexConfig(10200, { webSearchSidecar: { enabled: false } }, { explicitConnect: true }); console.log(r.success);']);
      connected = child.stdout.toString().trim().endsWith("true");
      return true;
    });
    const why = await require("./src/codex/journal").${finish}();
    console.log(JSON.stringify({ connected, why }));
  `);
  expect(out).toEqual({ connected: true, why: null });
  expect(text()).toContain("127.0.0.1:10200");
  expect(existsSync(journal)).toBe(true);
  expect(restoreAsync()).toMatchObject({ success: true });
  expect(text()).toBe(ORIGINAL);
});

test("a connection that could not put its files back keeps the record", () => {
  const { out } = run(`
    const path = process.env.CODEX_HOME + "/opencodex-journal.json";
    let saved;
    // For a moment nobody can read who owns the home, so nothing is put back.
    require("./src/codex/inject").setHistoryArtifactStageForTests(stage => { if (stage === "after-config") { saved = fs.readFileSync(path, "utf8"); fs.writeFileSync(path, "{"); } });
    const r = await injectCodexConfig(10100, config, { explicitConnect: true });
    fs.writeFileSync(path, saved);
    console.log(JSON.stringify({ success: r.success, reason: require("./src/codex/change-record").codexRecoveryReason() }));
  `);
  expect(out).toMatchObject({ success: false, reason: expect.stringContaining("Connecting Codex was interrupted") });
  expect(text()).not.toBe(ORIGINAL);
  expect(restoreAsync()).toMatchObject({ success: true });
  expect(text()).toBe(ORIGINAL);
  expect(reason()).toBeNull();
});

test("a record without its progress is not judged, and stays with everything it describes", () => {
  dieAfter("config");
  const record = change(), incomplete = JSON.stringify({ version: 1, kind: "connect", holder: { pid: 99999999 }, config: { before: "abc" }, journal: {} });
  writeFileSync(record, incomplete);
  const before = [text(), readFileSync(journal, "utf8")];
  expect(restoreAsync()).toMatchObject({ success: false, message: expect.stringContaining("--set-aside-interrupted") });
  start();
  expect([text(), readFileSync(journal, "utf8")]).toEqual(before);
  expect(readFileSync(record, "utf8")).toBe(incomplete);
});

test("a validation of an approved provider settles nothing", () => {
  dieAfter("record");
  const evidence = readFileSync(change(), "utf8");
  const inspect = (validateOnly: boolean) => run(`
    const applied = require("./src/codex/provider-routing").injectApprovedCodexProvider("mine", {}, undefined, ${validateOnly});
    console.log(JSON.stringify({ applied, left: fs.existsSync(process.env.CODEX_HOME + "/opencodex-change.json") }));
  `).out;
  expect(inspect(true)).toEqual({ applied: false, left: true });
  expect(readFileSync(change(), "utf8")).toBe(evidence);
  expect(inspect(false)).toEqual({ applied: false, left: false });
});

test("a sync that took out only a part says that it changed config.toml", () => {
  dieAfter("profile");
  const routed = text();
  writeFileSync(join(root, "ocx", "config.json"), JSON.stringify({ port: 10100, providers: {}, defaultProvider: "openai", clientIntegrations: { codex: false } }));
  // The person edits the generated profile after the sync read it, so it stays, and config.toml was put back already.
  expect(run(`
    require("./src/codex/inject/config-write-section").setBeforeCodexConfigPublishForTests(() => fs.appendFileSync(process.env.CODEX_HOME + "/opencodex.config.toml", "# mine\\n"));
    const r = await require("./src/codex/sync").syncModelsToCodex(10100, undefined, null, { injectCodexConfig, refreshCodexModelCatalog: async () => { throw new Error("refreshed"); } },
      { catalogEvenWhenNotInjected: true, explicitConnect: true });
    console.log(JSON.stringify({ ok: r.ok, configChanged: r.configChanged === true }));
  `).out).toEqual({ ok: false, configChanged: true });
  expect(text()).not.toBe(routed);
  expect(readFileSync(join(root, "codex", "opencodex.config.toml"), "utf8")).toContain("# mine");
});

test("a sync that took its write back does not say that it changed config.toml", () => {
  dieAfter("profile");
  const routed = text();
  writeFileSync(join(root, "ocx", "config.json"), JSON.stringify({ port: 10100, providers: {}, defaultProvider: "openai", clientIntegrations: { codex: false } }));
  expect(run(`
    spyOn(require("./src/codex/journal-file"), "removeJournal").mockImplementation(() => {});
    const r = await require("./src/codex/sync").syncModelsToCodex(10100, undefined, null, { injectCodexConfig, refreshCodexModelCatalog: async () => { throw new Error("refreshed"); } },
      { catalogEvenWhenNotInjected: true, explicitConnect: true });
    console.log(JSON.stringify({ ok: r.ok, configChanged: r.configChanged === true }));
  `).out).toEqual({ ok: false, configChanged: false });
  expect(text()).toBe(routed);
});

test("an injection that is refused after it took an interrupted one out says that it changed config.toml, and so does the sync", () => {
  dieAfter("profile");
  const routed = text();
  expect(run(`
    require("./src/codex/inject/config-write-section").setBeforeCodexConfigPublishForTests(() => fs.appendFileSync(process.env.CODEX_HOME + "/opencodex.config.toml", "# mine\\n"));
    const r = await injectCodexConfig(10100, config, { explicitConnect: true });
    console.log(JSON.stringify({ success: r.success, configChanged: r.configChanged === true }));
  `).out).toEqual({ success: false, configChanged: true });
  expect(text()).not.toBe(routed);
  expect(run(`
    const refused = async (_port, _config, options) => options.validateOnly ? { success: true, message: "" } : { success: false, configChanged: true, message: "refused" };
    const refresh = async () => ({ added: 0, catalogExists: false, catalogWritten: false, cacheSynced: false, path: "" });
    fs.rmSync(process.env.CODEX_HOME, { recursive: true });
    fs.mkdirSync(process.env.CODEX_HOME);
    const r = await require("./src/codex/sync").syncModelsToCodex(10100, { ...config, providers: {} }, null, { injectCodexConfig: refused, refreshCodexModelCatalog: refresh }, { explicitConnect: true });
    console.log(JSON.stringify({ ok: r.ok, configChanged: r.configChanged === true }));
  `).out).toEqual({ ok: false, configChanged: true });
});

test.each(["recovery-pending", "client-writers"])("a sync that took an interrupted connection out and then stops (%s) does not say that the config was not changed", why => {
  dieAfter("profile");
  const out = run(`
    const refreshCodexModelCatalog = async () => ({ added: 1, path: "catalog", catalogExists: true, catalogWritten: true, cacheSynced: true });
    const inject = async (_port, _config, options) => options.validateOnly ? { success: true, message: "" } : { success: true, status: "skipped", skippedReason: ${JSON.stringify(why)}, message: "Later." };
    const r = await require("./src/codex/sync").syncModelsToCodex(10100, { ...config, providers: {} }, null, { injectCodexConfig: inject, refreshCodexModelCatalog }, { explicitConnect: true });
    console.log(JSON.stringify({ status: r.status, configChanged: r.configChanged, message: r.message }));
  `).out;
  expect(text()).toBe(ORIGINAL);
  expect(out).toMatchObject({ status: "catalog-only", configChanged: true, message: expect.stringContaining("Codex was not connected. An interrupted change of its config was taken out before.") });
  expect(out.message).not.toContain("not changed");
});

test("a sync without Codex says that it changed config.toml when it took an interrupted connection out", () => {
  const sync = () => run(`
    const refresh = async () => ({ added: 0, catalogExists: false, catalogWritten: false, cacheSynced: false, path: "" });
    const r = await require("./src/codex/sync").syncModelsToCodex(10100, undefined, null, { injectCodexConfig, refreshCodexModelCatalog: refresh },
      { catalogEvenWhenNotInjected: true, explicitConnect: true });
    console.log(JSON.stringify({ ok: r.ok, configChanged: r.configChanged === true }));
  `).out;
  dieAfter("profile");
  writeFileSync(join(root, "ocx", "config.json"), JSON.stringify({ port: 10100, providers: {}, defaultProvider: "openai", clientIntegrations: { codex: false } }));
  expect(sync()).toEqual({ ok: true, configChanged: true });
  expect(text()).toBe(ORIGINAL);
  expect(sync()).toEqual({ ok: true, configChanged: false });
});

test.each(["an edit", "an unsafe lock"])("%s while a start finishes an interrupted connection is a failure and not a skip", how => {
  dieAfter("profile");
  const { out } = run(`
    const section = require("./src/codex/inject/config-write-section"), lock = require("./src/codex/config-write-lock");
    if (${JSON.stringify(how)} === "an edit") section.setBeforeCodexConfigPublishForTests(() => fs.appendFileSync(process.env.CODEX_HOME + "/config.toml", "# mine\\n"));
    else spyOn(lock, "withConfigWriteLockHeld").mockImplementation(() => ({ ok: false, error: "unsafe", detail: "fixture" }));
    let refreshes = 0;
    const r = await require("./src/codex/sync").syncModelsToCodex(10100, undefined, null, { injectCodexConfig, refreshCodexModelCatalog: async () => { refreshes++; } });
    console.log(JSON.stringify({ ok: r.ok, status: r.status, refreshes }));
  `);
  expect(out).toEqual({ ok: false, status: "applied", refreshes: 0 });
  expect(existsSync(journal)).toBe(true);
  expect(reason()).not.toBeNull();
});

test("waiting for the lock does not stop the process, so a holder in it can finish", () => {
  dieAfter("profile");
  const { out } = run(`
    const lock = require("./src/codex/config-write-lock"), held = await lock.acquireConfigWriteLock(process.env.CODEX_HOME + "/config.toml");
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 10);
    const finished = require("./src/codex/journal").finishInterruptedCodexWork();
    await Bun.sleep(200);
    lock.releaseConfigWriteLock(held.handle);
    const why = await finished;
    clearInterval(timer);
    console.log(JSON.stringify({ why, ticked: ticks >= 5 }));
  `);
  expect(out).toEqual({ why: null, ticked: true });
  expect(text()).toBe(ORIGINAL);
});

test("a connection is refused when only a value of ours is left that it would take for the user's own", () => {
  expect(inject()).toMatchObject({ success: true });
  dieAfter("config", 10150);
  const ours = text();
  // Both addresses are replaced or gone. "web_search" still says what OpenCodex wrote, and only the journal knows the user's.
  const left = ours.replace(/^# Auto-injected.*\nopenai_base_url = .*$/m, 'openai_base_url = "https://mine.example/v1"').replace(/^# Auto-injected.*\nexperimental_realtime_ws_base_url = .*\n/m, "");
  expect(left).toContain('web_search = "disabled"');
  expect(left).not.toContain("127.0.0.1");
  writeFileSync(config, left);
  const evidence = readFileSync(journal, "utf8");
  expect(syncOn()).toMatchObject({ ok: false, message: expect.stringContaining("--set-aside-interrupted"), refreshes: 0 });
  expect(text()).toBe(left);
  expect(JSON.parse(readFileSync(journal, "utf8")).originalConfig).toBe(JSON.parse(evidence).originalConfig);
  writeFileSync(config, ours);
  expect(syncOn()).toMatchObject({ ok: true, refreshes: 1 });
  expect(restoreAsync()).toMatchObject({ success: true });
  expect(text()).toBe(ORIGINAL);
});
