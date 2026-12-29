/**
 * An injection replaces config.toml, the profile and the journal one after another. A process that dies in between must
 * leave enough evidence for the next writer: what we wrote can be taken out again, and what the user had or changed stays.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { change, config, dieAfter, inject, journal, leftovers, ORIGINAL, reason, restore, restoreAsync, root, run, start, text, useInjectionHome } from "../helpers/codex-injection-crash";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

setDefaultTimeout(SPAWN_BUDGET_MS);
useInjectionHome();

// The roster of tests reads this list from the file that uses it.
const POINTS = ["journal", "config", "profile", "journal-final"] as const;

test("control: an injection that was not interrupted is restored exactly", () => {
  expect(inject()).toMatchObject({ success: true });
  expect(text()).not.toBe(ORIGINAL);
  expect(restore()).toMatchObject({ success: true });
  expect(text()).toBe(ORIGINAL);
});

test.each([...POINTS])("killed after %s: a restore puts the original back", point => {
  dieAfter(point);
  expect(restore()).toMatchObject({ success: true });
  expect(text()).toBe(ORIGINAL);
  expect(existsSync(journal)).toBe(false);
});

test.each([...POINTS])("killed after %s: the next start finishes it by itself", point => {
  dieAfter(point);
  start();
  expect(text()).toBe(ORIGINAL);
  expect(leftovers()).toEqual([]);
});

test.each([...POINTS])("killed after %s: connecting again works, and disconnecting brings the original back", point => {
  dieAfter(point);
  expect(inject(10200)).toMatchObject({ success: true });
  expect(text()).toContain("10200");
  expect(restore()).toMatchObject({ success: true });
  expect(text()).toBe(ORIGINAL);
});

test.each([...POINTS])("killed after %s, then edited: the edit stays and only our values go", point => {
  dieAfter(point);
  writeFileSync(config, `${text()}\n[mcp_servers.mine]\ncommand = "mine"\n`);
  expect(restore()).toMatchObject({ success: true });
  const parsed = Bun.TOML.parse(text()) as Record<string, unknown>;
  expect(parsed).toEqual(Bun.TOML.parse(`${ORIGINAL}\n[mcp_servers.mine]\ncommand = "mine"\n`) as Record<string, unknown>);
  expect(leftovers()).toEqual([]);
});

test("a record nobody can judge stops every writer, and nothing is lost", () => {
  dieAfter("config");
  const record = change();
  writeFileSync(record, "{ not a record");
  const before = [text(), readFileSync(journal, "utf8")];
  expect(inject(10200)).toMatchObject({ success: false, message: expect.stringContaining("cannot be read") });
  expect(restore()).toMatchObject({ success: false });
  start();
  expect([text(), readFileSync(journal, "utf8")]).toEqual(before);
  expect(readFileSync(record, "utf8")).toBe("{ not a record");
  expect(reason()).toContain("--set-aside-interrupted");
});

// Connected before, the journal still has the hashes of that connection, and a restore would accept it.
test.each([false, true])("files that do not say what was written stop every writer until they are set aside (connected before: %s)", connected => {
  if (connected) inject();
  dieAfter("config", 10300);
  // As if it had died right at the rename, before it could note that config.toml is replaced.
  const open = JSON.parse(readFileSync(change(), "utf8")) as { config: { landed: boolean } };
  open.config.landed = false;
  writeFileSync(change(), JSON.stringify(open));
  writeFileSync(config, `${ORIGINAL}\n# mine\n`);
  const record = readFileSync(change(), "utf8");
  expect(inject(10200)).toMatchObject({ success: false, message: expect.stringContaining("cannot tell which values it wrote") });
  start();
  expect(text()).toBe(`${ORIGINAL}\n# mine\n`);
  expect(readFileSync(change(), "utf8")).toBe(record);
  const untouched = [text(), readFileSync(journal, "utf8"), record];
  expect(restore()).toMatchObject({ success: false, message: expect.stringContaining("--set-aside-interrupted") });
  expect(run("console.log(JSON.stringify(require('./src/codex/journal').restoreJournalState({ preserveConfigEdits: true })));").out).toMatchObject({ complete: false, unverified: true });
  expect([text(), readFileSync(journal, "utf8"), readFileSync(change(), "utf8")]).toEqual(untouched);
  expect(run("console.log(JSON.stringify(require('./src/codex/set-aside').setAsideInterruptedCodex()));").out).toMatchObject({ ok: true });
  expect(text()).toBe(`${ORIGINAL}\n# mine\n`);
  expect(reason()).toBeNull();
  expect(inject(10200)).toMatchObject({ success: true });
});

test("an injection that could not put the profile back keeps the proof, and a restore finishes", () => {
  const profile = join(root, "codex", "opencodex.config.toml");
  writeFileSync(profile, "# my own profile\n");
  const out = run(`
    const section = require("./src/codex/inject/config-write-section"), original = section.publishCodexArtifact;
    const inject = require("./src/codex/inject");
    let failing = false;
    spyOn(section, "publishCodexArtifact").mockImplementation((path, held, write) => {
      if (failing && path.endsWith("opencodex.config.toml")) throw new Error("the disk is full");
      return original(path, held, write);
    });
    inject.setHistoryArtifactStageForTests(stage => { if (stage === "after-artifacts") { failing = true; throw new Error("late failure"); } });
    const r = await injectCodexConfig(10100, config).catch(error => ({ success: false, message: error.message }));
    console.log(JSON.stringify({ success: r.success }));
  `).out;
  expect(out).toEqual({ success: false });
  expect(text()).toBe(ORIGINAL);
  expect(readFileSync(profile, "utf8")).not.toBe("# my own profile\n");
  expect(existsSync(journal)).toBe(true);
  expect(reason()).not.toBeNull();
  expect(restore()).toMatchObject({ success: true });
  expect([text(), readFileSync(profile, "utf8")]).toEqual([ORIGINAL, "# my own profile\n"]);
  expect(leftovers()).toEqual([]);
});

test.each([
  ["connection", "injectCodexConfig(10200, config, { beforeClientWrite: refuse })"],
  ["restore", "restoreNativeCodexAsync({ withWriteGuard: refuse })"],
  ["journal restore", "Promise.resolve().then(() => require('./src/codex/journal').restoreJournalState({ beforeWrite: refuse }))"],
  ["journal adoption", "Promise.resolve().then(() => require('./src/codex/journal').adoptJournalForClient('key', refuse))"],
])("a refused %s settles nothing either", (_name, call) => {
  dieAfter("config");
  const before = [text(), readFileSync(journal, "utf8"), readFileSync(change(), "utf8")];
  const out = run(`
    const { restoreNativeCodexAsync } = require("./src/codex/inject");
    const refuse = () => { throw new Error("owner changed"); };
    const message = await ${call}.then(r => r.message, error => error.message);
    console.log(JSON.stringify({ message }));
  `).out;
  expect(out.message).toContain("owner changed");
  expect([text(), readFileSync(journal, "utf8"), readFileSync(change(), "utf8")]).toEqual(before);
});

test("killed after the switch to the v1 agent surface: nothing is recorded because nothing is lost", () => {
  const original = 'model = "gpt-5"\n[features]\nmulti_agent_v2 = true\n';
  const connect = (stage: string) => run(`
    const inject = require("./src/codex/inject"), path = process.env.CODEX_HOME + "/config.toml";
    require("./src/codex/inject/multi-agent-v2").setCodexMultiAgentV2ToggleForTests(enabled =>
      fs.writeFileSync(path, fs.readFileSync(path, "utf8").replace("multi_agent_v2 = true", "multi_agent_v2 = " + enabled)));
    inject.setHistoryArtifactStageForTests(stage => { if (stage === ${JSON.stringify(stage)}) die(); });
    const r = await injectCodexConfig(10100, { ...config, multiAgentMode: "v1" });
    console.log(JSON.stringify({ success: r.success, message: r.message }));
  `);
  // The switch is a setting of its own: a connection that was not interrupted does not take it back either.
  writeFileSync(config, original);
  expect(connect("none").out).toMatchObject({ success: true });
  expect(restore()).toMatchObject({ success: true });
  const uninterrupted = text();
  expect(uninterrupted).toBe(original.replace("true", "false"));

  writeFileSync(config, original);
  expect(connect("after-v1-reconcile").signal).toBe("SIGKILL");
  expect(text()).toBe(uninterrupted);
  expect(reason()).toBeNull();
  expect(connect("none").out).toMatchObject({ success: true });
  expect(restore()).toMatchObject({ success: true });
  expect(text()).toBe(uninterrupted);
});

test.each([...POINTS])("killed after %s: the first ocx restore puts the original back", point => {
  dieAfter(point);
  expect(restoreAsync()).toMatchObject({ success: true });
  expect(text()).toBe(ORIGINAL);
  expect(existsSync(journal)).toBe(false);
  expect(leftovers()).toEqual([]);
  expect(inject()).toMatchObject({ success: true });
  expect(restoreAsync()).toMatchObject({ success: true });
  expect(text()).toBe(ORIGINAL);
});
