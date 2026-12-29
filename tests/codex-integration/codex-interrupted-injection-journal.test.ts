/** The journal of an interrupted connection is damaged, gone or cannot be removed. See codex-interrupted-injection.test.ts. */
import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, linkSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config, dieAfter, inject, journal, ORIGINAL, reason, restore, restoreAsync, root, run, start, text, useInjectionHome } from "../helpers/codex-injection-crash";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

setDefaultTimeout(SPAWN_BUDGET_MS);
useInjectionHome();

test("a start that cannot remove the journal of an interrupted connection after all changes nothing and blocks nothing", () => {
  dieAfter("config");
  const routed = text();
  expect(run(`
    spyOn(require("./src/codex/journal-file"), "removeJournal").mockImplementation(() => {});
    console.log(JSON.stringify({ restored: reconcileJournal() }));
  `).out).toEqual({ restored: false });
  expect(text()).toBe(routed);
  expect(reason()).not.toBeNull();
  expect(inject()).toMatchObject({ success: true });
  expect(restoreAsync()).toMatchObject({ success: true });
  expect([text(), existsSync(journal), reason()]).toEqual([ORIGINAL, false, null]);
});

test.each([["empty", ""], ["full of zeros", "\0".repeat(64)]])("a connection that dies over a journal that is %s, as after a crash of the machine, blocks nothing", (_what, bytes) => {
  writeFileSync(journal, bytes);
  dieAfter("journal");
  start();
  expect([text(), reason()]).toEqual([ORIGINAL, null]);
  expect(inject()).toMatchObject({ success: true });
  expect(restoreAsync()).toMatchObject({ success: true });
  expect([text(), existsSync(journal), reason()]).toEqual([ORIGINAL, false, null]);
});

test.each([["empty", "", false], ["full of zeros", "\0".repeat(64), false], ["empty after the connection was settled", "", true]])("the journal of an earlier connection that a crash of the machine left %s comes back from the record, and with it the user's own profile", (_what, bytes, settled) => {
  const profile = join(root, "codex", "opencodex.config.toml"), mine = "# my own profile\nmodel = \"mine\"\n";
  writeFileSync(profile, mine);
  expect(inject()).toMatchObject({ success: true });
  dieAfter("profile", 10200);
  if (settled) expect(run("console.log(JSON.stringify({ state: require('./src/codex/inject/config-write-section').settleInterruptedCodexChange() }));").out).toEqual({ state: "settled" });
  writeFileSync(journal, bytes);
  expect(reason()).not.toBeNull();
  expect(restoreAsync()).toMatchObject({ success: true });
  expect([text(), readFileSync(profile, "utf8"), reason()]).toEqual([ORIGINAL, mine, null]);
  // A restore after a second connection keeps the journal and releases it, with or without a crash.
  expect(readFileSync(journal, "utf8")).not.toContain("opencodexHome");
});

test.each([["empty", ""], ["full of zeros", "\0".repeat(64)]])("a first connection whose journal is %s after a crash of the machine leaves no journal behind and can be made again", (_what, bytes) => {
  dieAfter("journal");
  writeFileSync(journal, bytes);
  start();
  expect([text(), existsSync(journal), reason()]).toEqual([ORIGINAL, false, null]);
  writeFileSync(journal, bytes);
  expect(run("console.log(JSON.stringify(require('./src/codex/native-residue').classifyNativeRoutedResidue()));").out).toEqual({ kind: "clean" });
  expect(inject()).toMatchObject({ success: true });
});

test("a journal that was removed on purpose does not come back, and what the user set since stays", () => {
  const profile = join(root, "codex", "opencodex.config.toml"), native = ORIGINAL.replace('"live"', '"disabled"');
  const takenOutElsewhere = () => { rmSync(journal); writeFileSync(config, native); writeFileSync(profile, "# mine\n"); start(); };
  dieAfter("config");
  takenOutElsewhere();
  expect([text(), readFileSync(profile, "utf8"), existsSync(journal), reason()]).toEqual([native, "# mine\n", false, null]);
  rmSync(profile);
  expect(inject()).toMatchObject({ success: true });
  dieAfter("record", 10200);
  takenOutElsewhere();
  expect([text(), readFileSync(profile, "utf8"), existsSync(journal), reason()]).toEqual([native, "# mine\n", false, null]);
});

test("a first connection that failed and took the config.toml it made away again blocks nothing, also when its journal is left", () => {
  const fail = (left = "journal.json") => { rmSync(config, { force: true }); expect(run(`
    const section = require("./src/codex/inject/config-write-section"), original = section.publishCodexArtifact;
    let failing = false;
    spyOn(section, "publishCodexArtifact").mockImplementation((path, held, write) => {
      if (failing && (path.endsWith("journal.json") || path.endsWith(${JSON.stringify(left)}))) throw new Error("the disk is full");
      return original(path, held, write);
    });
    require("./src/codex/inject").setHistoryArtifactStageForTests(stage => { if (stage === "after-artifacts") { failing = true; throw new Error("late failure"); } });
    const r = await injectCodexConfig(10100, config).catch(error => ({ success: false }));
    console.log(JSON.stringify({ success: r.success }));
  `).out).toEqual({ success: false });
    expect([existsSync(config), existsSync(journal)]).toEqual([false, true]); };
  for (const left of ["journal.json", "opencodex.config.toml"]) {
    fail(left);
    start();
    expect([existsSync(config), existsSync(join(root, "codex", "opencodex.config.toml")), existsSync(journal), reason()]).toEqual([false, false, false, null]);
  }
  fail();
  // The user has a file of their own by then, with a gateway that is not ours.
  const own = 'openai_base_url = "https://mine.example/v1"\n' + ORIGINAL;
  writeFileSync(config, own);
  start();
  expect([text(), existsSync(journal), reason()]).toEqual([own, false, null]);
  expect(inject()).toMatchObject({ success: true });
});

/** ocx restore that dies when it is through with the files, before its catalog and history. */
const dieAfterFiles = () => expect(run(`
  const record = require("./src/codex/restore-record"), original = record.noteCodexConfigRestored;
  spyOn(record, "noteCodexConfigRestored").mockImplementation(operation => { original(operation); die(); });
  await require("./src/codex/inject").restoreNativeCodexAsync();
`).signal).toBe("SIGKILL");

test("a blank journal does not come back when the restore was through with it, and the home stays released", () => {
  expect(inject()).toMatchObject({ success: true });
  dieAfter("profile", 10200);
  dieAfterFiles();
  expect(text()).not.toContain("127.0.0.1");
  const native = 'openai_base_url = "https://mine.example/v1"\n' + text();
  writeFileSync(config, native);
  writeFileSync(journal, "");
  start();
  expect([text(), existsSync(journal)]).toEqual([native, false]);
  expect(reason()).toContain("Codex runs natively again");
  expect(inject()).toMatchObject({ success: true });
});

/** Settled, and then blanked by a crash of the machine. A start and a restore follow. */
function blankSettled(bytes: string): void {
  expect(run("console.log(JSON.stringify({ state: require('./src/codex/inject/config-write-section').settleInterruptedCodexChange() }));").out).toEqual({ state: "settled" });
  writeFileSync(journal, bytes);
  expect(reason()).toContain("Connecting Codex was interrupted");
  start();
  expect(restoreAsync()).toMatchObject({ success: true });
}

test.each([["empty", ""], ["full of zeros", "\0".repeat(64)]])("an earlier restore that is not over does not cost a later connection its journal when that is %s", (_what, bytes) => {
  const profile = join(root, "codex", "opencodex.config.toml"), mine = "# my own profile\nmodel = \"mine\"\n";
  writeFileSync(profile, mine);
  expect(inject()).toMatchObject({ success: true });
  dieAfterFiles();
  expect([text(), readFileSync(profile, "utf8")]).toEqual([ORIGINAL, mine]);
  dieAfter("profile", 10200);
  blankSettled(bytes);
  expect([text(), readFileSync(profile, "utf8"), reason()]).toEqual([ORIGINAL, mine, null]);
});

test.each([["empty", ""], ["full of zeros", "\0".repeat(64)]])("a connection that took up the journal which an earlier restore kept does not lose it when that is %s", (_what, bytes) => {
  const profile = join(root, "codex", "opencodex.config.toml"), mine = "# my own profile\nmodel = \"mine\"\n";
  writeFileSync(profile, mine);
  // The sideband is the user's own before we connect, and they change it while connected. So the journal cannot be taken out whole.
  const sideband = (host: string) => 'experimental_realtime_ws_base_url = "wss://' + host + '.example/v1"\n';
  writeFileSync(config, sideband("one") + ORIGINAL);
  expect(inject()).toMatchObject({ success: true });
  const connected = text().replace(sideband("one"), sideband("two"));
  expect(connected).toContain(sideband("two"));
  writeFileSync(config, connected);
  dieAfterFiles();
  const evidence = () => { const { pid: _pid, owner: _owner, opencodexHome: _home, ...rest } = JSON.parse(readFileSync(journal, "utf8")) as Record<string, unknown>; return rest; };
  const kept = evidence();
  // The Codex app writes its copy of the file back, without our comments.
  writeFileSync(config, connected.replace(/^# Auto-injected.*\n/gm, ""));
  dieAfter("journal-final", 10100, "{ explicitConnect: true }");
  expect(evidence()).toEqual(kept);
  blankSettled(bytes);
  expect(text()).not.toContain("127.0.0.1");
  expect(text()).toContain('web_search = "live"');
  expect(text()).toContain(sideband("two"));
  expect([readFileSync(profile, "utf8"), reason()]).toEqual([mine, null]);
});

test.each(["record", "journal"] as const)("a connection that dies after %s over the journal that an earlier restore kept blocks nothing", point => {
  expect(inject()).toMatchObject({ success: true });
  writeFileSync(config, text().replace(/^model = .*$/m, 'model = "later"'));
  expect(restoreAsync()).toMatchObject({ success: true });
  expect(readFileSync(journal, "utf8")).not.toContain("opencodexHome");
  // Nothing of ours is in the file any more, and with a gateway of the user's own that journal cannot be taken out either.
  const native = 'openai_base_url = "https://mine.example/v1"\n' + text();
  writeFileSync(config, native);
  dieAfter(point, 10200);
  expect(inject()).toMatchObject({ success: true });
  expect(text()).toContain('openai_base_url = "https://mine.example/v1"');
  expect(reason()).toBeNull();
});

test("a blank file that no writer of ours leaves is not taken for a missing journal", () => {
  const verdict = () => run("console.log(JSON.stringify({ kind: require('./src/codex/native-residue').classifyNativeRoutedResidue().kind, missing: require('./src/codex/journal-file').journalIsMissing() }));").out;
  writeFileSync(journal, "");
  expect(verdict()).toEqual({ kind: "clean", missing: true });
  linkSync(journal, join(root, "second-name"));
  expect(verdict()).toEqual({ kind: "indeterminate", missing: false });
  rmSync(journal);
  writeFileSync(journal, "\0".repeat(1024 * 1024 + 1));
  expect(verdict()).toEqual({ kind: "indeterminate", missing: false });
  if (process.platform === "win32") return;
  rmSync(journal);
  symlinkSync(join(root, "second-name"), journal);
  expect(verdict()).toEqual({ kind: "indeterminate", missing: false });
});

test.skipIf(process.platform === "win32")("a pipe in the place of the journal stops nobody for ever", () => {
  expect(inject()).toMatchObject({ success: true });
  dieAfterFiles();
  rmSync(journal, { force: true });
  expect(Bun.spawnSync(["mkfifo", journal]).exitCode).toBe(0);
  expect(reason()).not.toBeNull();
  expect(restoreAsync()).toMatchObject({ success: false });
});

test("a sync that fails right after it replaced config.toml says that the file changed", () => {
  dieAfter("profile");
  const routed = text();
  expect(run(`
    const lock = require("./src/codex/config-write-lock"), original = lock.publishConfigWriteTarget;
    spyOn(lock, "publishConfigWriteTarget").mockImplementation((path, held, target, write) => original(path, held, target, (destination, hooks) => write(destination,
      target.endsWith("/config.toml") || target.endsWith("\\config.toml") ? { ...hooks, afterRename: renamed => { hooks.afterRename?.(renamed); throw new Error("the check after the rename"); } } : hooks)));
    const refreshCodexModelCatalog = async () => { throw new Error("refreshed"); };
    const r = await require("./src/codex/sync").syncModelsToCodex(10100, { ...config, providers: {} }, null, { injectCodexConfig, refreshCodexModelCatalog }, { explicitConnect: true });
    console.log(JSON.stringify({ ok: r.ok, configChanged: r.configChanged === true }));
  `).out).toEqual({ ok: false, configChanged: true });
  expect(text()).not.toBe(routed);
});
