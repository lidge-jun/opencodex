/** A connection that died half way never costs the user their own profile. See codex-interrupted-injection.test.ts. */
import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { change, config, dieAfter, inject, journal, ORIGINAL, reason, restore, restoreAsync, root, run, start, syncOff, text, useInjectionHome } from "../helpers/codex-injection-crash";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

setDefaultTimeout(SPAWN_BUDGET_MS);
useInjectionHome();

test.each(["journal", "config", "profile"] as const)("a first connection killed after %s: the user's own profile survives ocx restore", point => {
  const profile = join(root, "codex", "opencodex.config.toml"), mine = "# my own profile\nmodel = \"mine\"\n";
  writeFileSync(profile, mine);
  dieAfter(point);
  expect(restoreAsync()).toMatchObject({ success: true });
  expect([text(), readFileSync(profile, "utf8")]).toEqual([ORIGINAL, mine]);
  // Again on a native home without any journal, where nothing but the text says whose file it is.
  expect(restoreAsync()).toMatchObject({ success: true });
  expect(restore()).toMatchObject({ success: true });
  expect(readFileSync(profile, "utf8")).toBe(mine);
  expect(inject()).toMatchObject({ success: true });
  expect(restoreAsync()).toMatchObject({ success: true });
  expect([text(), readFileSync(profile, "utf8")]).toEqual([ORIGINAL, mine]);
});

test("after a set-aside the recommended ocx restore works the first time and keeps the user's own profile", () => {
  const profile = join(root, "codex", "opencodex.config.toml"), mine = "# my own profile\n";
  writeFileSync(profile, mine);
  dieAfter("config");
  expect(run("console.log(JSON.stringify(require('./src/codex/set-aside').setAsideInterruptedCodex()));").out).toMatchObject({ ok: true });
  expect(text()).toContain("10100");
  expect(restoreAsync()).toMatchObject({ success: true });
  expect(text()).not.toContain("127.0.0.1");
  expect(readFileSync(profile, "utf8")).toBe(mine);
});

test("a restore that settled an interrupted connection and then failed can be repeated", () => {
  dieAfter("config");
  const failed = run(`
    require("./src/codex/inject/config-write-section").setBeforeCodexConfigPublishForTests(site => {
      if (site !== "compensate") fs.appendFileSync(process.env.CODEX_HOME + "/config.toml", "# meanwhile\\n");
    });
    const r = await require("./src/codex/inject").restoreNativeCodexAsync();
    console.log(JSON.stringify({ success: r.success }));
  `).out;
  expect(failed).toEqual({ success: false });
  expect(restoreAsync()).toMatchObject({ success: true });
  expect(text()).not.toContain("127.0.0.1");
  expect(text()).toContain("# meanwhile");
});

test.each([
  ["the advisor registration", `
    const { syncCodexAdvisorRegistration } = require("./src/advisor/codex-mcp-config");
    const { CODEX_CONFIG_PATH } = require("./src/codex/paths");
    const ok = syncCodexAdvisorRegistration(CODEX_CONFIG_PATH, "opencodex_advisor", "owner", { command: "advisor", args: [], env: {} }).ok;`],
  ["a feature edit through a linked home", `
    const home = process.env.OPENCODEX_HOME + "/linked-codex";
    if (!fs.existsSync(home)) fs.symlinkSync(process.env.CODEX_HOME, home, "junction");
    const ok = require("./src/codex/features").setAgentsEnabled(true, home + "/config.toml").ok;`],
  ["the question switch of the dashboard", `
    const { handleManagementAPI } = require("./src/server/management-api"), url = new URL("http://127.0.0.1:10100/api/codex-auth/features/default-mode-request-user-input");
    const path = process.env.CODEX_HOME + "/config.toml";
    const response = await handleManagementAPI(new Request(url, { method: "PUT", headers: { host: url.host, origin: url.origin, "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }) }), url, require("./src/config").loadConfig(),
      { toggleDefaultModeRequestUserInput: () => fs.appendFileSync(path, "\\n[features]\\ndefault_mode_request_user_input = true\\n") });
    const ok = response.status === 200;`],
])("%s settles an interrupted connection first", (_name, edit) => {
  dieAfter("config");
  // As if it had died right at the rename. The text and identity of the file are then the only proof.
  const open = JSON.parse(readFileSync(change(), "utf8")) as { config: { landed: boolean } };
  open.config.landed = false;
  writeFileSync(change(), JSON.stringify(open));
  const routed = text(), act = () => run(`${edit}\nconsole.log(JSON.stringify({ ok })); process.exit(0);`).out;
  // While the journal cannot be read the edit has to wait, or it would destroy that proof.
  renameSync(journal, `${journal}.away`);
  mkdirSync(journal);
  expect(act()).toEqual({ ok: false });
  expect(text()).toBe(routed);
  rmdirSync(journal);
  renameSync(`${journal}.away`, journal);
  expect(act()).toEqual({ ok: true });
  expect(text()).not.toBe(routed);
  // Still to be taken out, and still known how.
  expect(reason()).toContain("finishes it");
  expect(restoreAsync()).toMatchObject({ success: true });
  expect(reason()).toBeNull();
  expect(text()).not.toContain("127.0.0.1");
  expect(Bun.TOML.parse(text())).toMatchObject({ model: "gpt-5", web_search: "live" });
});

test.each(["restoreNativeCodex", "restoreNativeCodexAsync"])("%s keeps a profile that looks generated when the connection died before replacing it", name => {
  const profile = join(root, "codex", "opencodex.config.toml"), mine = '# OpenCodex proxy fallback config (Design B)\nmodel = "mine"\n';
  writeFileSync(profile, mine);
  dieAfter("journal");
  expect(run(`const r = await require("./src/codex/inject").${name}(); console.log(JSON.stringify({ success: r.success }));`).out).toEqual({ success: true });
  expect([text(), readFileSync(profile, "utf8")]).toEqual([ORIGINAL, mine]);
});

test.each([
  'openai_base_url = "http://localhost:11434/v1"\nmodel = "mine"\n',
  'model_provider = "opencodex"\nmodel = "mine"\n',
  'model = "mine"\n# OpenCodex proxy fallback config (Design B)\n# was the header of the file I started from.\n',
])("restores never remove a handwritten profile, whatever it points at", mine => {
  const profile = join(root, "codex", "opencodex.config.toml");
  writeFileSync(profile, mine);
  expect(restoreAsync()).toMatchObject({ success: true });
  expect(readFileSync(profile, "utf8")).toBe(mine);
  dieAfter("config");
  for (const _again of [1, 2]) expect(restoreAsync()).toMatchObject({ success: true });
  expect(readFileSync(profile, "utf8")).toBe(mine);
  expect(inject()).toMatchObject({ success: true });
  for (const _again of [1, 2]) expect(restore()).toMatchObject({ success: true });
  expect(readFileSync(profile, "utf8")).toBe(mine);
});

test("a connection works the first time after another command settled an interrupted one", () => {
  dieAfter("config");
  run("console.log(JSON.stringify({ state: require('./src/codex/inject/config-write-section').settleInterruptedCodexChange() }));");
  expect(reason()).toContain("finishes it");
  expect(inject(10200)).toMatchObject({ success: true });
  expect(reason()).toBeNull();
  expect(text()).toContain("10200");
  expect(restoreAsync()).toMatchObject({ success: true });
  expect(text()).toBe(ORIGINAL);
});

test("an edit is no riddle when the new config.toml was never written", () => {
  dieAfter("config");
  // As if it had died after it announced the new text and before it wrote it anywhere.
  const open = JSON.parse(readFileSync(change(), "utf8")) as { config: { landed: boolean; identity: string | null } };
  open.config = { ...open.config, landed: false, identity: null };
  writeFileSync(change(), JSON.stringify(open));
  writeFileSync(config, `${ORIGINAL}# mine\n`);
  expect(inject(10200)).toMatchObject({ success: true });
  expect(restoreAsync()).toMatchObject({ success: true });
  expect(text()).toBe(`${ORIGINAL}# mine\n`);
});

// A config.toml that is a link into another folder can be written while the Codex home itself cannot.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("while the Codex home is read-only nothing is taken out, so no later start undoes what the user changes", () => {
  const dotfiles = join(root, "dotfiles");
  mkdirSync(dotfiles);
  renameSync(config, join(dotfiles, "config.toml"));
  symlinkSync(join(dotfiles, "config.toml"), config);
  dieAfter("config");
  run(`
    require("./src/codex/config-write-lock").withConfigWriteLock(process.env.CODEX_HOME + "/config.toml", held => require("./src/codex/change-record").settleCodexChange(held));
    console.log("{}");
  `);
  const routed = text();
  expect(routed).toContain("127.0.0.1");
  chmodSync(join(root, "codex"), 0o555);
  try {
    expect(syncOff()).toMatchObject({ ok: false });
    expect(start()).toEqual({ restored: false });
    expect(restoreAsync()).toMatchObject({ success: false });
    expect(text()).toBe(routed);
    expect(reason()).not.toBeNull();
  } finally { chmodSync(join(root, "codex"), 0o755); }
  expect(start()).toEqual({ restored: true });
  expect(text()).toBe(ORIGINAL);
  expect(existsSync(journal)).toBe(false);
  const edited = ORIGINAL.replace('web_search = "live"', 'web_search = "disabled"');
  writeFileSync(config, edited);
  start();
  expect(text()).toBe(edited);
});
