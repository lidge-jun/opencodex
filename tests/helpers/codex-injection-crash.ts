/**
 * A Codex home of its own for every test, and a process that dies while it connects Codex. Four test files share it, because
 * all of them in one take longer than a hosted Windows batch may.
 */
import { afterEach, beforeEach, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killedItself } from "./crash-child";
import { removeTreeWithRetry } from "./remove-tree";
import { repoRoot } from "./repo-root";
import { withoutHostService } from "./without-host-service";

export const ORIGINAL = 'model = "gpt-5"\nweb_search = "live"\n\n[projects."/work"]\ntrust_level = "trusted"\n';
export let root: string;
export let config: string;
export let journal: string;

export function run(body: string): { signal: string | undefined; out: Record<string, unknown> } {
  const child = Bun.spawnSync([process.execPath, "-e", `
    const fs = require("node:fs"), { spyOn } = require("bun:test");
    const { injectCodexConfig, restoreNativeCodex } = require("./src/codex/inject");
    const { reconcileJournal } = require("./src/codex/journal");
    const config = { webSearchSidecar: { enabled: false } };
    const { killSelf: die, prepareCrashChild } = require("./tests/helpers/crash-child");
    prepareCrashChild();
    ${body}
  `], {
    cwd: repoRoot(), stdout: "pipe", stderr: "pipe",
    env: { ...process.env, ...withoutHostService(root), CODEX_HOME: join(root, "codex"), CODEX_SQLITE_HOME: join(root, "codex"), OPENCODEX_HOME: join(root, "ocx") },
  });
  if (killedItself(child)) return { signal: "SIGKILL", out: {} };
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  return { signal: undefined, out: JSON.parse(child.stdout.toString().trim().split("\n").at(-1)!) };
}

/** Kill the injection right after its nth replacement of a Codex file. */
export type InjectionPoint = "journal" | "config" | "profile" | "journal-final";

/** "record" is before the first of them, when only the record of the change is there. */
export function dieAfter(point: InjectionPoint | "record", port = 10100, options = "{}"): void {
  const { signal } = run(`
    const section = require("./src/codex/inject/config-write-section"), original = section.publishCodexArtifact;
    let journals = 0;
    spyOn(section, "publishCodexArtifact").mockImplementation((path, held, write) => {
      if (${JSON.stringify(point)} === "record") die();
      const value = original(path, held, write);
      const name = path.endsWith("journal.json") ? (++journals === 1 ? "journal" : "journal-final") : path.endsWith("opencodex.config.toml") ? "profile" : "config";
      if (name === ${JSON.stringify(point)}) die();
      return value;
    });
    await injectCodexConfig(${port}, config, ${options});
  `);
  expect(signal).toBe("SIGKILL");
}

export const restore = () => run("const r = restoreNativeCodex(); console.log(JSON.stringify({ success: r.success, message: r.message }));").out;

/** What ocx restore runs. */
export const restoreAsync = () => run("const r = await require('./src/codex/inject').restoreNativeCodexAsync(); console.log(JSON.stringify({ success: r.success, message: r.message }));").out;

export const start = () => run("console.log(JSON.stringify({ restored: reconcileJournal() }));").out;

export const inject = (port = 10100) =>
  run(`const r = await injectCodexConfig(${port}, config, { explicitConnect: true }); console.log(JSON.stringify({ success: r.success, message: r.message }));`).out;

export const text = () => readFileSync(config, "utf8");
export const leftovers = () => readdirSync(join(root, "codex")).filter(name => name.includes("opencodex-change") || name.endsWith(".lock"));
export const change = () => join(root, "codex", readdirSync(join(root, "codex")).find(name => name.includes("opencodex-change"))!);
export const reason = () => run("console.log(JSON.stringify({ reason: require('./src/codex/change-record').codexRecoveryReason() }));").out.reason as string | null;

/** ocx sync with Codex switched off. */
export function syncOff(before = ""): Record<string, unknown> {
  writeFileSync(join(root, "ocx", "config.json"), JSON.stringify({ port: 10100, providers: {}, defaultProvider: "openai", clientIntegrations: { codex: false } }));
  return run(`
    ${before}
    const refreshed = { added: 0, path: null, catalogExists: false, catalogWritten: false, cacheSynced: false };
    const r = await require("./src/codex/sync").syncModelsToCodex(10200, undefined, null, { injectCodexConfig, refreshCodexModelCatalog: async () => refreshed },
      { catalogEvenWhenNotInjected: true, explicitConnect: true });
    console.log(JSON.stringify({ ok: r.ok, status: r.status, untouched: r.message.includes("untouched") }));
  `).out;
}

/** ocx sync with Codex switched on. Counts how often it got to the catalog. */
export const syncOn = (busy = false) => run(`
  const lock = require("./src/codex/config-write-lock"), held = ${busy} ? await lock.acquireConfigWriteLock(process.env.CODEX_HOME + "/config.toml") : null;
  let refreshes = 0;
  const refreshCodexModelCatalog = async () => { refreshes++; return { added: 0, path: null, catalogExists: false, catalogWritten: false, cacheSynced: false }; };
  const r = await require("./src/codex/sync").syncModelsToCodex(10200, { ...config, providers: {} }, null, { injectCodexConfig, refreshCodexModelCatalog }, { explicitConnect: true });
  if (held) lock.releaseConfigWriteLock(held.handle);
  console.log(JSON.stringify({ ok: r.ok, message: r.message, refreshes }));
`).out;

export const OTHER_PROVIDER = 'model_provider = "mine"\n\n[model_providers.mine]\nname = "Mine"\nbase_url = "https://example.test/v1"\n';

/** Every test file that uses this calls it once, at its top. */
export function useInjectionHome(): void {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ocx-interrupted-"));
    mkdirSync(join(root, "codex"));
    mkdirSync(join(root, "ocx"));
    config = join(root, "codex", "config.toml");
    journal = join(root, "codex", "opencodex-journal.json");
    writeFileSync(config, ORIGINAL);
  });
  afterEach(() => { removeTreeWithRetry(root); });
}
