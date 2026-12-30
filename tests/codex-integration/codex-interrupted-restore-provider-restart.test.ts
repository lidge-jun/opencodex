/** An interrupted restore, and then another provider, a damaged record or a start in between. See codex-interrupted-restore.test.ts. */
import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APPROVE, config, connect, dieInRestore, files, FOREIGN, inject, journal, ORIGINAL, ownGateway, PROFILE, read, reason, restore, restoreWhileBusy, root, run, start, underOther, useRestoreHome } from "../helpers/codex-restore-crash";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

setDefaultTimeout(SPAWN_BUDGET_MS);
useRestoreHome();

test("when the other provider goes while a stop waits for the config lock, the routing goes out as always", () => {
  expect(connect()).toMatchObject({ success: true });
  const routed = readFileSync(config, "utf8");
  underOther();
  expect(restoreWhileBusy("{ stopping: true }", `require("node:fs").writeFileSync(process.env.CODEX_HOME + "/config.toml", ${JSON.stringify(routed)});`)).toMatchObject({ success: true });
  expect(files()).toEqual([ORIGINAL, PROFILE, null]);
});

test.each([
  ["a person", false, "{ explicitConnect: true }"], ["a start", false, "{}"], ["a person, with the provider approved", true, "{ explicitConnect: true }"], ["a start, with the provider approved", true, "{}"],
] as const)("under another provider a connection by %s keeps what an interrupted restore still needs", (_who, approved, options) => {
  expect(connect()).toMatchObject({ success: true });
  dieInRestore("before config");
  underOther(ownGateway);
  if (approved) run(APPROVE);
  const before = files();
  const result = inject(options);
  if (options === "{}") expect(result).toMatchObject({ success: true, status: "skipped", skippedReason: "recovery-pending" });
  else expect(result).toMatchObject({ success: false, message: expect.stringContaining("--set-aside-interrupted") });
  expect(files()).toEqual(before);
  expect(reason()).not.toBeNull();
});

test("under another provider a connection finishes an interrupted restore it can take out", () => {
  expect(connect()).toMatchObject({ success: true });
  dieInRestore("after config");
  underOther();
  run(APPROVE);
  expect(connect()).toMatchObject({ success: true });
  expect(files().slice(1)).toEqual([PROFILE, null]);
  expect(reason()).toBeNull();
});

test.each([
  ["damaged", "{ damaged"], ["of a newer version", JSON.stringify({ version: 2, opId: "future", holder: { pid: 999999 } })],
  ["without its progress", JSON.stringify({ version: 1, opId: "x", holder: { pid: 999999 }, at: "2026-01-01T00:00:00.000Z" })],
])("a restore record %s stays, and so does everything else, until it is set aside", (_name, text) => {
  const record = join(root, "codex", "opencodex-restore.json");
  const outcomes = () => [
    connect(), restore(), run("const r = restoreNativeCodex(); print({ success: r.success, message: r.message });").out,
    run('const r = await require("./src/codex/sync").syncModelsToCodex(10100, undefined, null, { injectCodexConfig, refreshCodexModelCatalog: async () => { throw new Error("refreshed"); } }, { explicitConnect: true }); print({ success: r.ok, message: r.message });').out,
  ];
  const check = () => {
    const before = files();
    for (const outcome of outcomes()) expect(outcome).toMatchObject({ success: false, message: expect.stringContaining("--set-aside-interrupted") });
    start();
    expect([files(), read(record)]).toEqual([before, text]);
  };
  expect(connect()).toMatchObject({ success: true });
  writeFileSync(record, text);
  check();
  underOther();
  check();
  const before = files();
  expect(restore("{ stopping: true }")).toMatchObject({ success: true });
  expect([files(), read(record)]).toEqual([before, text]);
  run(APPROVE);
  check();
  expect(run("print({ ok: setAsideInterruptedCodex().ok });").out).toEqual({ ok: true });
  expect(read(record)).toBeNull();
  expect(connect()).toMatchObject({ success: true });
});

test.each([false, true])("an edit during a restore under another provider is refused and not thrown (stopping: %s)", stopping => {
  expect(connect()).toMatchObject({ success: true });
  dieInRestore("before config");
  underOther();
  const evidence = files().slice(1);
  const { out } = run(`
    require("./src/codex/inject/config-write-section").setBeforeCodexConfigPublishForTests(() => require("node:fs").appendFileSync(process.env.CODEX_HOME + "/config.toml", "# mine\\n"));
    const r = await restoreNativeCodexAsync({ stopping: ${stopping} });
    print({ success: r.success, retryable: r.artifacts.config.retryable === true });
  `);
  expect(out).toEqual({ success: stopping, retryable: !stopping });
  expect(files().slice(1)).toEqual(evidence);
  expect(readFileSync(config, "utf8")).toContain("# mine");
  expect(reason()).not.toBeNull();
  expect(restore()).toMatchObject({ success: true });
  expect(files().slice(1)).toEqual([PROFILE, null]);
  expect(readFileSync(config, "utf8")).toContain("# mine");
  expect(reason()).toBeNull();
});

test("a start that cannot remove the journal after all takes its writes back, and the next one does all of it", () => {
  expect(connect()).toMatchObject({ success: true });
  dieInRestore("before config");
  const before = files();
  expect(before[0]).not.toBe(ORIGINAL);
  expect(run(`
    spyOn(require("./src/codex/journal-file"), "removeJournal").mockImplementation(() => {}); // what it does when the file cannot be deleted
    print({ restored: reconcileJournal() });
  `).out).toEqual({ restored: false });
  expect(files()).toEqual(before);
  expect(reason()).not.toBeNull();
  expect(start()).toEqual({ restored: true });
  expect(files()).toEqual([ORIGINAL, PROFILE, null]);
  const edited = ORIGINAL.replace('web_search = "live"', 'web_search = "disabled"');
  writeFileSync(config, edited);
  start();
  expect(files()).toEqual([edited, PROFILE, null]);
});

test("ocx restore that cannot remove the journal after all keeps every file, so nothing of the user is lost", () => {
  expect(connect()).toMatchObject({ success: true });
  const before = files();
  expect(run(`
    spyOn(require("./src/codex/journal-file"), "removeJournal").mockImplementation(() => {});
    const r = await restoreNativeCodexAsync(); print({ success: r.success });
  `).out).toEqual({ success: false });
  expect(files()).toEqual(before);
  expect(restore()).toMatchObject({ success: true });
  expect(files()).toEqual([ORIGINAL, PROFILE, null]);
});

test("a start that dies while it carries an interrupted restore on leaves it unclear", () => {
  expect(connect()).toMatchObject({ success: true });
  dieInRestore("before config");
  expect(reason()).toContain("before config.toml was written");
  const died = run(`
    const section = require("./src/codex/inject/config-write-section"), original = section.publishCodexArtifact;
    spyOn(section, "publishCodexArtifact").mockImplementation((path, held, write) => {
      const value = original(path, held, write);
      if (path.endsWith("config.toml") && !path.endsWith("opencodex.config.toml")) killSelf();
      return value;
    });
    reconcileJournal();
  `);
  expect(died.signal).toBe("SIGKILL");
  expect(reason()).toContain("after config.toml may have been written");
  const before = files();
  start();
  expect(files()).toEqual(before);
  expect(restore()).toMatchObject({ success: true });
  expect(files()).toEqual([ORIGINAL, PROFILE, null]);
  expect(reason()).toBeNull();
});

test("a restore that dies while a start waits for the catalog lock keeps the models cache as it is", () => {
  expect(connect()).toMatchObject({ success: true });
  const cache = join(root, "codex", "models_cache.json"), native = JSON.stringify({ models: [{ slug: "gpt-5" }] });
  writeFileSync(join(root, "codex", "opencodex-catalog.json"), JSON.stringify({ models: [{ slug: "routed/model", display_name: "Routed" }] }));
  dieInRestore("after config");
  writeFileSync(cache, native);
  const { out } = run(`
    const record = require("./src/codex/change-record"), look = record.automaticCodexWriteSkip;
    const catalog = require("./src/codex/catalog-write-serialization"), serialize = catalog.withCatalogWriteSerialization;
    let died = false, asked = false;
    spyOn(record, "automaticCodexWriteSkip").mockImplementation(() => died ? look() : null);
    spyOn(catalog, "withCatalogWriteSerialization").mockImplementation((home, work, options) => {
      if (options?.writer === "startup-cache") asked = died = true;
      return serialize(home, work, options);
    });
    const server = require("./src/server").startServer(0);
    await server.stop(true);
    print({ asked });
    process.exit(0);
  `);
  expect(out).toEqual({ asked: true });
  expect(read(cache)).toBe(native);
});

test("a restore that dies during the checks of a start's sync does not make the proxy unready", () => {
  expect(connect()).toMatchObject({ success: true });
  dieInRestore("after config");
  const before = files();
  const { out } = run(`
    const record = require("./src/codex/change-record"), look = record.automaticCodexWriteSkip;
    let died = false, refreshes = 0;
    spyOn(record, "automaticCodexWriteSkip").mockImplementation(() => died ? look() : null);
    const r = await require("./src/codex/sync").syncModelsToCodex(10100, undefined, null, { injectCodexConfig,
      admitCodexWrite: () => { died = true; return { kind: "admitted" }; }, refreshCodexModelCatalog: async () => { refreshes++; } });
    print({ status: r.status, ok: r.ok, skippedReason: r.skippedReason, refreshes });
  `);
  expect(out).toEqual({ status: "skipped", ok: true, skippedReason: "recovery-pending", refreshes: 0 });
  expect(files()).toEqual(before);
});

test("a start whose sync stopped after the catalog has not published the Codex config", () => {
  const { out } = run(`
    const { syncCodexOnStartIfEnabled } = require("./src/codex/desired-state");
    const published = async skippedReason => {
      const r = await syncCodexOnStartIfEnabled(10100, require("./src/config").loadConfig(), async () => ({ status: "catalog-only", ok: true, catalogWritten: true, cacheSynced: false, skippedReason }));
      return [r.ran, r.published];
    };
    print({ all: [await published(), await published("recovery-pending"), await published("client-writers")] });
  `);
  expect(out).toEqual({ all: [[true, true], [true, false], [true, false]] });
});

test("evidence nobody can judge that turns up while a start waits for the lock skips the connection", () => {
  const { out } = run(`
    const lock = require("./src/codex/config-write-lock"), acquire = lock.acquireConfigWriteLock;
    spyOn(lock, "acquireConfigWriteLock").mockImplementation(async (...args) => {
      const held = await acquire(...args);
      require("node:fs").writeFileSync(process.env.CODEX_HOME + "/opencodex-restore.json", JSON.stringify({ version: 2 }));
      return held;
    });
    const r = await injectCodexConfig(10100, config);
    print({ success: r.success, status: r.status, skippedReason: r.skippedReason });
  `);
  expect(out).toEqual({ success: true, status: "skipped", skippedReason: "recovery-pending" });
  expect(files()).toEqual([ORIGINAL, PROFILE, null]);
});

test.each([["empty", ""], ["full of zeros", "\0".repeat(64)]])("under another provider an interrupted restore ends, although its journal is %s after a crash of the machine", (_what, bytes) => {
  const foreign = FOREIGN + 'wire_api = "responses"\nrequires_openai_auth = true\n';
  const interrupt = (approve: boolean) => {
    writeFileSync(config, ORIGINAL);
    expect(connect()).toMatchObject({ success: true });
    dieInRestore("before config");
    writeFileSync(journal, bytes);
    writeFileSync(config, foreign);
    if (approve) run(APPROVE);
  };
  interrupt(false);
  expect(restore()).toMatchObject({ success: true });
  expect([read(config), read(journal), reason()]).toEqual([foreign, null, null]);
  interrupt(true);
  expect(connect()).toMatchObject({ success: true });
  expect([read(journal), reason()]).toEqual([null, null]);
});

test("a profile edited meanwhile does not keep config.toml from going back when the journal cannot be removed", () => {
  expect(connect()).toMatchObject({ success: true });
  dieInRestore("before config");
  const before = files();
  expect(run(`
    spyOn(require("./src/codex/journal-file"), "removeJournal").mockImplementation(() => require("node:fs").appendFileSync(process.env.CODEX_HOME + "/opencodex.config.toml", "# later"));
    print({ restored: reconcileJournal() });
  `).out).toEqual({ restored: false });
  expect(files()).toEqual([before[0]!, PROFILE + "# later", before[2]!]);
  expect(reason()).toContain("before config.toml was written");
});

test("connecting under another provider ends what is unclear about a restore that died after its journal went", () => {
  expect(connect()).toMatchObject({ success: true });
  dieInRestore("after journal");
  writeFileSync(config, FOREIGN);
  expect(reason()).toContain("after config.toml may have been written");
  expect(connect()).toMatchObject({ success: true });
  expect(reason()).toContain("Codex runs natively again");
  expect(inject().skippedReason).toBeUndefined();
  expect(restore()).toMatchObject({ success: true });
  expect([read(config), reason()]).toEqual([FOREIGN, null]);
});
