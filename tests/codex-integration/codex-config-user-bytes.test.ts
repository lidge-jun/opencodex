import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeCodexAgentRoleModel } from "../../src/codex/agent-role-models";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoRoot } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

setDefaultTimeout(SPAWN_BUDGET_MS);

let codexHome: string;
let ocxHome: string;
beforeEach(() => {
  codexHome = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-utf8-codex-")));
  ocxHome = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-utf8-home-")));
});
afterEach(() => { for (const home of [codexHome, ocxHome]) removeTreeWithRetry(home); });

/** The Codex paths are fixed when the modules load, so each step runs in a process with its own homes. */
function run(script: string): any {
  const child = spawnSync(process.execPath, ["--eval", script], {
    cwd: repoRoot(), env: { ...process.env, CODEX_HOME: codexHome, OPENCODEX_HOME: ocxHome },
    encoding: "utf8", timeout: SPAWN_BUDGET_MS - 5_000,
  });
  expect(child.status, child.stderr).toBe(0);
  return JSON.parse(child.stdout.trim().split("\n").at(-1)!);
}
const inject = () => run(`console.log(JSON.stringify(await require("./src/codex/inject").injectCodexConfig(10100, {})));`);

test("a config.toml that is not UTF-8 is left alone, byte for byte, by every writer", () => {
  const configPath = join(codexHome, "config.toml");
  // "한글" as Windows saves it in the Korean code page. Codex refuses to load such a file too.
  const korean = Buffer.concat([Buffer.from("# "), Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]), Buffer.from("\n")]);
  const native = Buffer.concat([korean, Buffer.from('model = "gpt-5"\n')]);
  writeFileSync(configPath, native);
  expect(inject()).toEqual({
    success: false, retryable: false, message: expect.stringContaining("Codex config.toml is not UTF-8 text"),
  });
  expect(readFileSync(configPath).equals(native)).toBe(true);
  expect(existsSync(join(codexHome, "opencodex-journal.json"))).toBe(false);

  // The same comment, saved while OpenCodex was connected.
  writeFileSync(configPath, 'model = "gpt-5"\n');
  expect(inject()).toMatchObject({ success: true });
  const routed = Buffer.concat([korean, readFileSync(configPath)]);
  writeFileSync(configPath, routed);
  const refused = run(`
    const { restoreNativeCodex } = require("./src/codex/inject");
    const { setAgentsEnabled } = require("./src/codex/features");
    const { readPromptLayers, setToggle } = require("./src/codex/prompt-layers");
    const layers = readPromptLayers();
    console.log(JSON.stringify({
      restore: restoreNativeCodex(), agents: setAgentsEnabled(true),
      readable: layers.readable, toggle: setToggle("apps", false, layers.revision),
    }));
  `);
  expect(refused.restore.success).toBe(false);
  // Trying again cannot help before the person saves the file as UTF-8.
  expect(refused.restore.artifacts.config.retryable).toBeUndefined();
  expect(refused.restore.artifacts.config.message).toContain("Codex config.toml is not UTF-8 text");
  expect(refused.agents).toEqual({ ok: false, error: expect.stringContaining("is not UTF-8 text") });
  expect(refused.readable).toBe(false);
  expect(refused.toggle).toMatchObject({ ok: false, error: "config_unreadable" });
  expect(readFileSync(configPath).equals(routed)).toBe(true);

  const role = join(codexHome, "agents", "explorer.toml");
  mkdirSync(join(codexHome, "agents"));
  writeFileSync(role, Buffer.concat([korean, Buffer.from('name = "explorer"\nmodel = "gpt-5"\n')]));
  const before = readFileSync(role);
  expect(() => writeCodexAgentRoleModel("explorer", "new", codexHome)).toThrow("explorer.toml is not UTF-8 text");
  expect(readFileSync(role).equals(before)).toBe(true);
});

/** Saves `text` over `file` in place, once, right before OpenCodex would replace a file for `site`. */
const lateSave = (site: string, file: string, text: string) => `
  const fs = require("node:fs");
  const { setBeforeCodexConfigPublishForTests } = require("./src/codex/inject/config-write-section");
  let saved = false;
  setBeforeCodexConfigPublishForTests(at => {
    if (at !== ${JSON.stringify(site)} || saved) return;
    saved = true; fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(text)});
  });
`;

test("a config.toml saved while a setting is being written keeps what was saved", () => {
  const config = join(codexHome, "config.toml"), edited = 'model = "gpt-5"\n# mine\n';
  writeFileSync(config, 'model = "gpt-5"\n');
  const result = run(`${lateSave("setting", config, edited)}
    const { setAgentsEnabled } = require("./src/codex/features");
    const first = setAgentsEnabled(true), kept = fs.readFileSync(${JSON.stringify(config)}, "utf8");
    console.log(JSON.stringify({ first, kept, again: setAgentsEnabled(true) }));
  `);
  expect(result.first).toMatchObject({ ok: false, error: expect.stringContaining("nothing was overwritten") });
  expect(result.first.retryable).not.toBe(false);
  expect(result.kept).toBe(edited);
  expect(result.again).toEqual({ ok: true, changed: true });
  expect(readFileSync(config, "utf8")).toContain("# mine");
});

test("a Codex profile saved while OpenCodex connects keeps what was saved", () => {
  const config = join(codexHome, "config.toml"), profile = join(codexHome, "opencodex.config.toml");
  const original = 'model = "gpt-5"\n', edited = 'model_reasoning_effort = "high"\n# mine\n';
  writeFileSync(config, original);
  writeFileSync(profile, 'model_reasoning_effort = "high"\n');
  const result = run(`${lateSave("inject", profile, edited)}
    const { injectCodexConfig } = require("./src/codex/inject");
    console.log(JSON.stringify(await injectCodexConfig(10100, {})));
  `);
  expect(result).toMatchObject({ success: false, retryable: true, message: expect.stringContaining("Codex opencodex.config.toml changed") });
  expect(readFileSync(profile, "utf8")).toBe(edited);
  expect(readFileSync(config, "utf8")).toBe(original);
});
