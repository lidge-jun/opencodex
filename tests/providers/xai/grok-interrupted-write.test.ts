/**
 * Grok Build keeps everything in one file, which is replaced in one step. A process that dies leaves the old or the new
 * file and never a mixture, so there is nothing to settle. What it must not leave is a lock nobody may take.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { injectGrokConfig, stripGrokConfig } from "../../../src/grok/inject";
import { inspectGrokConfig } from "../../../src/grok/inspect";
import { killedItself } from "../../helpers/crash-child";
import { removeTreeWithRetry } from "../../helpers/remove-tree";
import { repoRoot } from "../../helpers/repo-root";

const ORIGINAL = '# mine\n[model.fast]\nmodel = "grok-4"\n';
const MODELS = [{ id: "p/one" }] as Parameters<typeof injectGrokConfig>[1];
let grokHome: string;
let config: string;

beforeEach(() => {
  grokHome = mkdtempSync(join(tmpdir(), "ocx-grok-interrupted-"));
  config = join(grokHome, "config.toml");
  writeFileSync(config, ORIGINAL);
});
afterEach(() => { removeTreeWithRetry(grokHome); });

const text = () => readFileSync(config, "utf8");
const inject = (port = 10100) => injectGrokConfig(port, MODELS, { grokHome });
const strip = () => stripGrokConfig({ grokHome });

function die(operation: "inject" | "strip", when: "before" | "after"): void {
  const child = Bun.spawnSync([process.execPath, "-e", `
    const { killSelf, prepareCrashChild } = require("./tests/helpers/crash-child");
    prepareCrashChild();
    const { spyOn } = require("bun:test"), lock = require("./src/codex/config-write-lock"), original = lock.publishConfigWrite;
    const grok = require("./src/grok/inject"), grokHome = ${JSON.stringify(grokHome)};
    spyOn(lock, "publishConfigWrite").mockImplementation((...args) => {
      if (${JSON.stringify(when)} === "after") original(...args);
      killSelf();
    });
    ${operation === "inject" ? `grok.injectGrokConfig(10100, ${JSON.stringify(MODELS)}, { grokHome })` : "grok.stripGrokConfig({ grokHome })"};
  `], { cwd: repoRoot(), stdout: "pipe", stderr: "pipe" });
  expect(killedItself(child), child.stderr.toString()).toBe(true);
}

test.each(["before", "after"] as const)("connecting killed %s the replacement: connecting again and disconnecting work at once", when => {
  die("inject", when);
  expect(text() === ORIGINAL).toBe(when === "before");
  expect(inject(10200)).toMatchObject({ ok: true, changed: true });
  expect(text()).toContain("10200");
  expect(strip()).toMatchObject({ ok: true, changed: true });
  expect(text()).toBe(ORIGINAL);
});

test.each(["before", "after"] as const)("disconnecting killed %s the replacement: repeating it finishes, and an edit made while connected stays", when => {
  inject();
  writeFileSync(config, `${text()}\n[ui]\ntheme = "dark"\n`);
  die("strip", when);
  expect(strip()).toMatchObject({ ok: true, changed: when === "before" });
  expect(Bun.TOML.parse(text())).toEqual({ ...Bun.TOML.parse(ORIGINAL), ui: { theme: "dark" } });
});

test("a config that cannot be read is not reported as switched off", () => {
  rmConfig();
  mkdirSync(config);
  expect(inspectGrokConfig({ grokHome })).toEqual({ kind: "unreadable" });
});

function rmConfig(): void { removeTreeWithRetry(config); }
