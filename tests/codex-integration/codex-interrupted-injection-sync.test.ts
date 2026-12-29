/** What ocx sync and a later connection do about a connection that died half way. See codex-interrupted-injection.test.ts. */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config, dieAfter, inject, leftovers, ORIGINAL, reason, restoreAsync, root, run, start, syncOff, syncOn, text, useInjectionHome } from "../helpers/codex-injection-crash";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

setDefaultTimeout(SPAWN_BUDGET_MS);
useInjectionHome();

// The roster of tests reads this list from the file that uses it.
const POINTS = ["journal", "config", "profile", "journal-final"] as const;

test.each([...POINTS])("killed after %s: one ocx sync connects again", point => {
  dieAfter(point);
  const synced = run(`
    const { syncModelsToCodex } = require("./src/codex/sync");
    const refreshed = { added: 0, path: null, catalogExists: false, catalogWritten: false, cacheSynced: false };
    const r = await syncModelsToCodex(10200, { ...config, providers: {} }, null, { injectCodexConfig, refreshCodexModelCatalog: async () => refreshed }, { explicitConnect: true });
    console.log(JSON.stringify({ ok: r.ok, status: r.status, message: r.message }));
  `).out;
  expect(synced).toMatchObject({ ok: true, status: "applied" });
  expect(text()).toContain("10200");
  expect(restoreAsync()).toMatchObject({ success: true });
  expect(text()).toBe(ORIGINAL);
});

test.each([...POINTS])("killed after %s: ocx sync with Codex switched off takes it out again", point => {
  dieAfter(point);
  expect(syncOff()).toEqual({ ok: true, status: "catalog-only", untouched: false });
  expect(syncOff()).toEqual({ ok: true, status: "catalog-only", untouched: true });
  expect(reason()).toBeNull();
  expect(text()).toBe(ORIGINAL);
});

test.skipIf(process.platform === "win32")("a connection that cannot be taken out stays reported until it can", () => {
  dieAfter("profile");
  const profile = join(root, "codex", "opencodex.config.toml"), elsewhere = join(root, "profile.toml"), routed = text();
  renameSync(profile, elsewhere);
  symlinkSync(elsewhere, profile);
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(syncOff()).toMatchObject({ ok: false });
    expect(reason()).not.toBeNull();
  }
  start();
  expect(reason()).not.toBeNull();
  expect(text()).toBe(routed);
  rmSync(profile);
  renameSync(elsewhere, profile);
  expect(syncOff()).toMatchObject({ ok: true });
  expect(reason()).toBeNull();
  expect(text()).toBe(ORIGINAL);
});

test("a gateway the person set since keeps the interrupted connection reported, and ocx restore takes ours out", () => {
  dieAfter("config");
  writeFileSync(config, text().replace(/^# Auto-injected.*\nopenai_base_url = .*$/m, 'openai_base_url = "https://mine.example/v1"'));
  expect(syncOff()).toMatchObject({ ok: false });
  expect(syncOff()).toMatchObject({ ok: false });
  expect(reason()).not.toBeNull();
  expect(text()).toContain("https://mine.example/v1");
  expect(restoreAsync()).toMatchObject({ success: true });
  expect(reason()).toBeNull();
  expect(text()).toContain("https://mine.example/v1");
  expect(text()).not.toContain("127.0.0.1");
});

test("an advisor registration and a refused ocx restore do not hide the interrupted connection", () => {
  dieAfter("profile");
  const register = `const ok = require("./src/advisor/codex-mcp-config").syncCodexAdvisorRegistration(process.env.CODEX_HOME + "/config.toml",
    "opencodex_advisor", "owner", { command: "advisor", args: [], env: {} }).ok; console.log(JSON.stringify({ ok }));`;
  expect(run(register).out).toEqual({ ok: true });
  expect(reason()).not.toBeNull();
  // Refused before it writes: somebody edits config.toml in place at that moment.
  expect(run(`
    require("./src/codex/inject/config-write-section").setBeforeCodexConfigPublishForTests(() => fs.appendFileSync(process.env.CODEX_HOME + "/config.toml", "# mine\\n"));
    const r = await require("./src/codex/inject").restoreNativeCodexAsync();
    console.log(JSON.stringify({ success: r.success }));
  `).out).toEqual({ success: false });
  expect(reason()).not.toBeNull();
  expect(syncOff()).toMatchObject({ ok: true });
  expect(reason()).toBeNull();
  expect(text()).not.toContain("127.0.0.1");
  expect(text()).toContain("opencodex_advisor");
  expect(leftovers()).toEqual([]);
});

// On the port of the interrupted one config.toml is written with the text it has already.
test.each([10200, 10150])("a connection to port %s that is refused after an interrupted one leaves that one reported, and a finished one does not", port => {
  expect(inject()).toMatchObject({ success: true });
  dieAfter("config", 10150);
  // With a gateway of their own in there, the routing cannot be taken out first.
  writeFileSync(config, text().replace(/^# Auto-injected.*\nopenai_base_url = .*$/m, 'openai_base_url = "https://mine.example/v1"'));
  const before = text();
  expect(run(`
    require("./src/codex/inject").setHistoryArtifactStageForTests(stage => { if (stage === "after-artifacts") throw new Error("refused"); });
    let message = "";
    try { message = (await injectCodexConfig(${port}, config, { explicitConnect: true })).message; } catch (error) { message = error.message; }
    console.log(JSON.stringify({ message }));
  `).out.message).toContain("refused");
  expect(text()).toBe(before);
  expect(reason()).toContain("finishes it");
  expect(inject(10300)).toMatchObject({ success: true });
  expect(reason()).toBeNull();
  expect(leftovers()).toEqual([]);
});

test("config.toml edited in place during ocx sync: that one fails, and the next one finishes", () => {
  dieAfter("profile");
  expect(syncOff(`
    require("./src/codex/inject/config-write-section").setBeforeCodexConfigPublishForTests(() =>
      fs.appendFileSync(process.env.CODEX_HOME + "/config.toml", "# mine\\n"));
  `)).toMatchObject({ ok: false });
  expect(reason()).not.toBeNull();
  expect(syncOff()).toMatchObject({ ok: true });
  expect(reason()).toBeNull();
  expect(text()).toBe(`${ORIGINAL}# mine\n`);
});

test("ocx sync that cannot finish an interrupted connection because the lock is busy stops before the catalog", () => {
  dieAfter("profile");
  const routed = text();
  expect(syncOn(true)).toMatchObject({ ok: false, message: expect.stringContaining("another opencodex process"), refreshes: 0 });
  expect(text()).toBe(routed);
  expect(reason()).not.toBeNull();
  expect(syncOn()).toMatchObject({ ok: true, refreshes: 1 });
  expect(reason()).toBeNull();
});

test.skipIf(process.platform === "win32")("ocx sync that cannot take an interrupted first connection out stops before the catalog, and a later one does not", () => {
  const profile = join(root, "codex", "opencodex.config.toml"), elsewhere = join(root, "profile.toml");
  dieAfter("profile");
  const routed = text();
  renameSync(profile, elsewhere);
  symlinkSync(elsewhere, profile);
  expect(syncOn()).toMatchObject({ ok: false, message: expect.stringContaining("could not be taken out"), refreshes: 0 });
  expect(text()).toBe(routed);
  expect(reason()).not.toBeNull();
  rmSync(profile);
  renameSync(elsewhere, profile);
  expect(syncOn()).toMatchObject({ ok: true, refreshes: 1 });
  // Connected before, so another connection may go over what is left.
  dieAfter("config", 10150);
  writeFileSync(config, text().replace(/^# Auto-injected.*\nopenai_base_url = .*$/m, 'openai_base_url = "https://mine.example/v1"'));
  expect(syncOn()).toMatchObject({ refreshes: 1 });
});

describe.each(["config", "profile"] as const)("connected before and killed after %s on another port", point => {
  test.each(["a restore", "a start", "a new connection"])("%s brings the user's own profile back", way => {
    const profile = join(root, "codex", "opencodex.config.toml"), mine = "# my own profile\nmodel = \"mine\"\n";
    writeFileSync(profile, mine);
    expect(inject(10100)).toMatchObject({ success: true });
    dieAfter(point, 10300);
    if (way === "a new connection") expect(inject(10400)).toMatchObject({ success: true });
    if (way === "a start") start();
    else expect(restoreAsync()).toMatchObject({ success: true });
    expect(text()).toBe(ORIGINAL);
    expect(readFileSync(profile, "utf8")).toBe(mine);
    expect(reason()).toBeNull();
  });
});
