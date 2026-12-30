/**
 * A connected Codex home of its own for every test, and a process that dies while it restores Codex. Four test files share it,
 * because all of them in one take longer than a hosted Windows batch may.
 */
import { afterEach, beforeEach, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killedItself } from "./crash-child";
import { removeTreeWithRetry } from "./remove-tree";
import { repoRoot } from "./repo-root";
import { withoutHostService } from "./without-host-service";

export const ORIGINAL = 'model = "gpt-5"\nweb_search = "live"\n\n[projects."/work"]\ntrust_level = "trusted"\n';
export const PROFILE = '# my own profile\nmodel = "mine"\n';
export const MINE = '\n[model_providers.opencodex]\nname = "mine"\nbase_url = "https://mine.example/v1"\n';
export let root: string;
export let config: string;
export let profile: string;
export let journal: string;

export function run(body: string): { signal: string | undefined; out: Record<string, unknown> } {
  const child = Bun.spawnSync([process.execPath, "-e", `
    const { spyOn } = require("bun:test"), { killSelf, prepareCrashChild } = require("./tests/helpers/crash-child");
    prepareCrashChild();
    const { injectCodexConfig, restoreNativeCodex, restoreNativeCodexAsync } = require("./src/codex/inject");
    const { reconcileJournal } = require("./src/codex/journal");
    const { codexRecoveryReason } = require("./src/codex/change-record");
    const { setAsideInterruptedCodex } = require("./src/codex/set-aside");
    const config = { webSearchSidecar: { enabled: false } };
    const print = value => console.log(JSON.stringify(value));
    ${body}
  `], {
    cwd: repoRoot(), stdout: "pipe", stderr: "pipe",
    env: { ...process.env, ...withoutHostService(root), CODEX_HOME: join(root, "codex"), CODEX_SQLITE_HOME: join(root, "codex"), OPENCODEX_HOME: join(root, "ocx") },
  });
  if (killedItself(child)) return { signal: "SIGKILL", out: {} };
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  return { signal: undefined, out: JSON.parse(child.stdout.toString().trim().split("\n").at(-1)!) };
}

export const inject = (options = "{}") => run(`const r = await injectCodexConfig(10100, config, ${options}); print({ success: r.success, status: r.status, skippedReason: r.skippedReason, message: r.message });`).out;
export const connect = () => inject("{ explicitConnect: true }");
export const restore = (options = "{}") => run(`const r = await restoreNativeCodexAsync(${options}); print({ success: r.success, message: r.message });`).out;
export const start = () => run("print({ restored: reconcileJournal() });").out;
export const reason = () => run("print({ reason: codexRecoveryReason() });").out.reason as string | null;
export const read = (path: string) => existsSync(path) ? readFileSync(path, "utf8") : null;
export const files = () => [config, profile, journal].map(read);
export const leftovers = () => readdirSync(join(root, "codex")).filter(name => /opencodex-(change|restore)|\.lock$/.test(name));

/** Kill the restore right before or after it replaces the given file. */
export type Point = "before config" | "after config" | "after profile" | "after journal";

export function dieInRestore(point: Point, kind: "restoreNativeCodex" | "restoreNativeCodexAsync" = "restoreNativeCodex"): void {
  const { signal } = run(`
    const section = require("./src/codex/inject/config-write-section"), original = section.publishCodexArtifact;
    const [when, target] = ${JSON.stringify(point)}.split(" ");
    spyOn(section, "publishCodexArtifact").mockImplementation((path, held, write) => {
      const name = path.endsWith("journal.json") ? "journal" : path.endsWith("opencodex.config.toml") ? "profile" : "config";
      if (when === "before" && name === target) killSelf();
      const value = original(path, held, write);
      if (when === "after" && name === target) killSelf();
      return value;
    });
    await ${kind}();
  `);
  expect(signal).toBe("SIGKILL");
}

/** Another provider owns config.toml, and a restore only closes what it found interrupted. */
export const FOREIGN = 'model_provider = "other"\n[model_providers.other]\nname = "other"\nbase_url = "https://other.example/v1"\n';

/** ocx route to codex off on this device, or the same intent from a Home. */
export const routeOff = (decided: boolean) => run(`
  require("./tests/helpers/client-lifecycle-lock").isolateClientLifecycleLock(process.env.OPENCODEX_HOME);
  const { ROUTE_CLIENT_IDS } = require("./src/link/route-intent"), { getDefaultConfig, saveConfig, loadConfig } = require("./src/config");
  saveConfig({ ...getDefaultConfig(), clientIntegrations: { codex: true } });
  const all = value => Object.fromEntries(ROUTE_CLIENT_IDS.map(id => [id, value]));
  const document = { version: 1, home: { name: "home", version: "test" }, clients: { ...all({ enabled: true }), codex: { enabled: false } }, sources: all("default") };
  const { outcomes } = await require("./src/client/route-intent-apply").materializeLocalRouteIntent(loadConfig(), document, [],
    { onlyClients: ["codex"], retainSkippedOutcomes: true, ...(${decided} ? { decidedClient: "codex" } : {}) });
  print(outcomes.find(row => row.client === "codex"));
`).out;

/** Another writer has the config lock at first, and lets go while the restore waits. The timer only fires when nothing blocks. */
export const restoreWhileBusy = (options = "{}", meanwhile = "") => run(`
  const lock = require("./src/codex/config-write-lock");
  const other = await lock.acquireConfigWriteLock(process.env.CODEX_HOME + "/config.toml");
  if (!other.ok) throw new Error("setup");
  setTimeout(() => { ${meanwhile}; lock.releaseConfigWriteLock(other.handle); }, 100);
  const r = await restoreNativeCodexAsync(${options});
  print({ success: r.success, catalog: r.artifacts.catalog.path });
`).out;

/** Another provider was chosen since, and what OpenCodex wrote is still in the file. */
export const underOther = (edit = (text: string) => text) => writeFileSync(config,
  `model_provider = "other"\n${edit(readFileSync(config, "utf8"))}\n[model_providers.other]\nname = "other"\nbase_url = "https://other.example/v1"\nwire_api = "responses"\nrequires_openai_auth = true\n`);

export const ownGateway = (text: string) => text.replace(/^# Auto-injected.*\nopenai_base_url = .*$/m, 'openai_base_url = "https://mine.example/v1"');
export const APPROVE = 'const routing = require("./src/codex/provider-routing"); routing.allowCodexProviderRouting("other", routing.previewCodexProviderConsent("other")); print({});';

/** Every test file that uses this calls it once, at its top. */
export function useRestoreHome(): void {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ocx-interrupted-restore-"));
    mkdirSync(join(root, "codex"));
    mkdirSync(join(root, "ocx"));
    config = join(root, "codex", "config.toml");
    profile = join(root, "codex", "opencodex.config.toml");
    journal = join(root, "codex", "opencodex-journal.json");
    writeFileSync(config, ORIGINAL);
    writeFileSync(profile, PROFILE);
  });
  afterEach(() => { removeTreeWithRetry(root); });
}
