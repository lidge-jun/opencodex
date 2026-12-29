import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
});
