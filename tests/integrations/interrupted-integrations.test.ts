/**
 * Recovery without a new change to the client: what `ocx start` and `ocx uninstall` run over every store.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cleanupOwnedIntegrationsBeforeUninstall } from "../../src/cli/uninstall-integrations";
import { githubCopilotAppConfigPath } from "../../src/clients/config-export/github-copilot-app";
import { mutateAsideProfiles } from "../../src/integrations/aside-profiles";
import { clinePendingPath } from "../../src/integrations/cline-io";
import { fileIO } from "../../src/integrations/config-io";
import { createGithubCopilotAppIO } from "../../src/integrations/github-copilot-app-io";
import { hermesProfileStore } from "../../src/integrations/hermes-profiles";
import { recoverInterruptedIntegrations } from "../../src/integrations/interrupted";
import { INTEGRATION_CLIENTS, type IntegrationClientId } from "../../src/integrations/registry";
import { createIntegrationStateStore, type IntegrationStateStore } from "../../src/integrations/store";
import { applyIntegrationCoordinated, recoverIntegrationCoordinated, restoreIntegrationCoordinated } from "../../src/integrations/writer";
import { defaultIntegrationWriterLockSeams, withIntegrationWriterLock } from "../../src/integrations/writer-lock";
import { watchdogMs } from "../helpers/ci-watchdog";
import { CRASH_CONFIG, CRASH_MODEL, type IntegrationCrashChildInput } from "../helpers/integration-crash-child";
import { interruptLatestChange } from "../helpers/interrupted-integration";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { helperPath, repoPath, repoRoot } from "../helpers/repo-root";
import { captureStartupChildOutput } from "../helpers/startup-child-output";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

let root: string;
let home: string;
let store: IntegrationStateStore;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-interrupted-"));
  home = join(root, "home");
  store = createIntegrationStateStore(join(root, "store", "integrations"));
});
afterEach(() => { removeTreeWithRetry(root); });

function input(clientId: IntegrationClientId, boundStore = store) {
  return { clientId, models: [CRASH_MODEL], config: CRASH_CONFIG, port: 10100, env: {}, home, store: boundStore };
}
const recover = () => recoverInterruptedIntegrations({ config: () => CRASH_CONFIG, env: {}, home, store });
const pendingIn = (directory: string) => readdirSync(directory).filter(name => name.includes("pending-"));

function install(clientId: IntegrationClientId, text: string): string {
  const path = INTEGRATION_CLIENTS[clientId].configPath({}, home);
  mkdirSync(INTEGRATION_CLIENTS[clientId].detectDir({}, home), { recursive: true });
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}
/** An apply that died right after it replaced the client file. */
async function interruptApply(clientId: "opencode" | "pi"): Promise<string> {
  const path = install(clientId, '{\n  "user_note": "keep"\n}\n');
  expect((await applyIntegrationCoordinated(input(clientId))).ok).toBe(true);
  interruptLatestChange(store, clientId, readFileSync(path, "utf8"));
  return path;
}

describe("recovery at start", () => {
  test("without anything interrupted it reads no configuration and creates nothing", async () => {
    let reads = 0;
    expect(await recoverInterruptedIntegrations({ config: () => { reads += 1; return CRASH_CONFIG; }, env: {}, home, store })).toEqual([]);
    expect({ reads, store: existsSync(store.root) }).toEqual({ reads: 0, store: false });
  });

  test("every client is settled, and one that cannot be does not stop the others", async () => {
    await interruptApply("opencode");
    await interruptApply("pi");
    const newer = join(store.root, pendingIn(store.root).find(name => name.startsWith("pending-opencode-"))!);
    writeFileSync(newer, JSON.stringify({ version: 9 }));
    const failures = await recover();
    expect(failures).toMatchObject([{ client: "opencode", reason: expect.stringContaining("newer opencodex version") }]);
    expect(Object.keys(store.readRecordsStrict())).toEqual(["pi"]);
    expect(readFileSync(newer, "utf8")).toBe('{"version":9}');
  });

  test("a change another process is still making is left to it", async () => {
    const path = await interruptApply("opencode");
    const written = readFileSync(join(store.root, pendingIn(store.root)[0]!), "utf8");
    await withIntegrationWriterLock(path, "integration:opencode", async () => {
      expect(await recover()).toMatchObject([{ client: "opencode", reason: "integration_mutation_busy" }]);
      expect(readFileSync(join(store.root, pendingIn(store.root)[0]!), "utf8")).toBe(written);
    });
    expect(await recover()).toEqual([]);
    expect(store.readRecordsStrict().opencode?.configPath).toBe(path);
  });

  /** A clock that only moves while a lock is waited for. */
  function waitingClock() {
    const clock = { ms: 0 };
    return { clock, lockSeams: { ...defaultIntegrationWriterLockSeams, now: () => clock.ms, delay: async (ms: number) => { clock.ms += ms; } } };
  }

  test("a bounded recovery waits once for all busy clients, and still settles the free ones", async () => {
    const opencode = await interruptApply("opencode");
    const pi = await interruptApply("pi");
    const cline = await interruptCline();
    const run = async (bounded: boolean) => {
      const { clock, lockSeams } = waitingClock();
      const failures = await recoverInterruptedIntegrations({ config: () => CRASH_CONFIG, env: {}, home, store, bounded, lockSeams });
      return { waited: clock.ms, busy: failures.map(({ client }) => client).sort() };
    };
    await withIntegrationWriterLock(opencode, "integration:opencode", () => withIntegrationWriterLock(pi, "integration:pi", async () => {
      expect(await run(true)).toEqual({ waited: 2_000, busy: ["opencode", "pi"] });
      expect({ cline: readFileSync(cline, "utf8"), pending: pendingIn(store.root).length }).toEqual({ cline: CLINE_BEFORE, pending: 2 });
      // An uninstall deletes the records afterwards, so it gives every client the full wait.
      expect(await run(false)).toEqual({ waited: 4_000, busy: ["opencode", "pi"] });
    }));
    expect(await run(true)).toEqual({ waited: 0, busy: [] });
    expect(Object.keys(store.readRecordsStrict()).sort()).toEqual(["opencode", "pi"]);
  });

  test("a bounded recovery that ran out of time leaves the rest for later and says so", async () => {
    await interruptApply("opencode");
    await interruptApply("pi");
    const { clock, lockSeams } = waitingClock();
    const slow = { ...lockSeams, removeFile: async (path: string) => { clock.ms += 6_000; await lockSeams.removeFile(path); } };
    const failures = await recoverInterruptedIntegrations({ config: () => CRASH_CONFIG, env: {}, home, store, bounded: true, lockSeams: slow });
    expect(failures).toMatchObject([{ client: "pi", reason: expect.stringContaining("no time left") }]);
    expect({ owned: Object.keys(store.readRecordsStrict()), pending: pendingIn(store.root).length }).toEqual({ owned: ["opencode"], pending: 1 });
    expect(await recover()).toEqual([]);
  });

  test("a client directory that is away keeps its change until it is back", async () => {
    const path = await interruptApply("opencode");
    const away = join(root, "away");
    renameSync(dirname(path), away);
    expect(await recover()).toMatchObject([{ client: "opencode", away: true }]);
    expect(pendingIn(store.root)).toHaveLength(1);
    expect(existsSync(dirname(path))).toBe(false);
    renameSync(away, dirname(path));
    expect(await recover()).toEqual([]);
    expect({ pending: pendingIn(store.root), owned: store.readRecordsStrict().opencode?.configPath }).toEqual({ pending: [], owned: path });
  });

  test("a file this configuration does not name is reported and not touched", async () => {
    const path = await interruptApply("opencode");
    const text = readFileSync(path, "utf8");
    const elsewhere = join(root, "elsewhere", "opencode.json");
    const failures = await recoverInterruptedIntegrations({
      config: () => CRASH_CONFIG, env: { XDG_CONFIG_HOME: join(root, "elsewhere"), OPENCODE_CONFIG: elsewhere }, home, store,
    });
    expect(failures).toMatchObject([{ client: "opencode" }]);
    expect({ text: readFileSync(path, "utf8"), pending: pendingIn(store.root).length }).toEqual({ text, pending: 1 });
  });

  test("the GitHub Copilot app database is judged by its rows", async () => {
    const path = githubCopilotAppConfigPath(home);
    mkdirSync(dirname(path), { recursive: true });
    const database = new Database(path);
    database.exec(`
      CREATE TABLE model_providers (id TEXT PRIMARY KEY, name TEXT, created_at TEXT, updated_at TEXT, type TEXT, settings_json TEXT, account_id TEXT);
      CREATE TABLE provider_models (id TEXT PRIMARY KEY, provider_id TEXT, model_id TEXT, wire_model TEXT, display_name TEXT,
        max_prompt_tokens INTEGER, max_output_tokens INTEGER, wire_api_override TEXT, created_at TEXT, updated_at TEXT,
        supported_reasoning_efforts TEXT, supports_vision INTEGER NOT NULL DEFAULT 0, UNIQUE(provider_id, model_id));
      CREATE TABLE sessions (id TEXT PRIMARY KEY, provider_id TEXT, model TEXT, archived_at TEXT);`);
    database.close();
    const applied = await applyIntegrationCoordinated(input("github-copilot-app"));
    if (!applied.ok) throw new Error(applied.message);
    const rows = createGithubCopilotAppIO({ ...fileIO(), appendJournal() {}, putRecord() {}, dropRecord() {} }, path).readText(path);
    if (rows.kind !== "text") throw new Error("the fixture database cannot be read");
    interruptLatestChange(store, "github-copilot-app", rows.text);
    expect(await recover()).toEqual([]);
    expect({ pending: pendingIn(store.root), owned: store.readRecordsStrict()["github-copilot-app"]?.opId, rows: store.listOperations().length })
      .toEqual({ pending: [], owned: applied.opId, rows: 1 });
  });

  const CLINE_BEFORE = '{"version":1,"providers":{}}\n';
  /** Killed between the two files: the settings are new, the catalog was never written, and no rollback ran. */
  async function interruptCline(env: NodeJS.ProcessEnv = {}): Promise<string> {
    const settings = INTEGRATION_CLIENTS.cline.configPath(env, home);
    const catalog = join(dirname(settings), "models.json");
    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(settings, CLINE_BEFORE);
    const io = store.io();
    const catalogWrites: string[] = [];
    const refused = await applyIntegrationCoordinated({ ...input("cline"), env, io: {
      ...io,
      writeText: (path, text, expected) => {
        if (path === catalog || catalogWrites.length > 0) { catalogWrites.push(path); throw new Error("killed"); }
        io.writeText(path, text, expected);
      },
    } });
    expect(refused).toMatchObject({ ok: false, residual: true });
    expect(readFileSync(settings, "utf8")).not.toBe(CLINE_BEFORE);
    expect(existsSync(clinePendingPath(store, settings))).toBe(true);
    return settings;
  }

  test("Cline's own two-file marker is settled as well", async () => {
    const before = CLINE_BEFORE;
    const settings = await interruptCline();
    const catalog = join(dirname(settings), "models.json");
    expect(await recover()).toEqual([]);
    expect({ settings: readFileSync(settings, "utf8"), catalog: existsSync(catalog), marker: existsSync(clinePendingPath(store, settings)) })
      .toEqual({ settings: before, catalog: false, marker: false });
  });

  test("a Cline marker of an earlier CLINE_DIR is settled in that directory, and stops an uninstall while it is away", async () => {
    const env = { CLINE_DIR: join(root, "earlier-cline") };
    const settings = await interruptCline(env);
    const marker = clinePendingPath(store, settings);
    const away = join(root, "away");
    renameSync(dirname(settings), away);
    expect(await recover()).toMatchObject([{ client: "cline", away: true, reason: expect.stringContaining(dirname(settings)) }]);
    await expect(cleanupOwnedIntegrationsBeforeUninstall({
      createStore: () => store, loadConfig: () => CRASH_CONFIG, loadModels: async () => [CRASH_MODEL], env: {}, home,
      disable: async () => { throw new Error("nothing is owned"); },
    })).rejects.toThrow(marker);
    expect({ directory: existsSync(dirname(settings)), marker: existsSync(marker) }).toEqual({ directory: false, marker: true });
    renameSync(away, dirname(settings));
    // The configured directory is still another one. The marker names its own.
    expect(await recover()).toEqual([]);
    expect({ settings: readFileSync(settings, "utf8"), marker: existsSync(marker) }).toEqual({ settings: CLINE_BEFORE, marker: false });
  });

  test("a Cline path that cannot be used stops only a change to Cline", async () => {
    const env = { CLINE_PROVIDER_SETTINGS_PATH: join(root, "models.json") };
    const recoverHere = () => recoverInterruptedIntegrations({ config: () => CRASH_CONFIG, env, home, store });
    await interruptApply("pi");
    expect(await recoverHere()).toEqual([]);
    expect(Object.keys(store.readRecordsStrict())).toEqual(["pi"]);
    const settings = await interruptCline();
    expect(await recoverHere()).toMatchObject([{ client: "cline" }]);
    expect(existsSync(clinePendingPath(store, settings))).toBe(true);
  });

  test("Cline is not rolled back without its lock when the directory disappears during recovery", async () => {
    const settings = INTEGRATION_CLIENTS.cline.configPath({}, home);
    const directory = dirname(settings);
    mkdirSync(directory, { recursive: true });
    const applied = await applyIntegrationCoordinated(input("cline"));
    if (!applied.ok) throw new Error(applied.message);
    // Undone back to no files, and killed before the row: what the rollback writes would need the directory.
    const io = store.io();
    const undone = await restoreIntegrationCoordinated({ ...input("cline"), opId: applied.opId!, io: {
      ...io,
      writeText: (path, text, expected) => {
        if (dirname(path) === directory) throw new Error("killed");
        io.writeText(path, text, expected);
      },
      appendJournal: () => { throw new Error("killed"); },
    } });
    expect(undone).toMatchObject({ ok: false, residual: true });
    expect(readdirSync(directory)).toEqual([]);
    const marker = clinePendingPath(store, settings);
    const failures = await recoverInterruptedIntegrations({
      config: () => { rmSync(directory, { recursive: true, force: true }); return CRASH_CONFIG; }, env: {}, home, store,
    });
    expect(failures).toMatchObject([{ client: "cline", away: true, reason: expect.stringContaining(marker) }]);
    expect({ directory: existsSync(directory), marker: existsSync(marker) }).toEqual({ directory: false, marker: true });
    mkdirSync(directory);
    expect(await recover()).toEqual([]);
    expect({ files: readdirSync(directory).sort(), marker: existsSync(marker) }).toEqual({ files: ["models.json", "providers.json"], marker: false });
  });

  test("Cline is not rolled back without its lock when the directory is back after the locks were taken", async () => {
    const settings = await interruptCline();
    const mixed = readFileSync(settings, "utf8");
    const io = store.io();
    let probes = 0;
    // Away for the look at what to lock, the look before settling and the last one before the transaction, and back from then on.
    const statKind: typeof io.statKind = path => path === dirname(settings) && probes++ < 3 ? "missing" : io.statKind(path);
    expect(await recoverIntegrationCoordinated({ ...input("cline"), io: { ...io, statKind } })).toBeNull();
    expect(probes).toBeGreaterThanOrEqual(3);
    expect({ settings: readFileSync(settings, "utf8"), marker: existsSync(clinePendingPath(store, settings)) }).toEqual({ settings: mixed, marker: true });
    expect(await recover()).toEqual([]);
    expect(readFileSync(settings, "utf8")).toBe(CLINE_BEFORE);
  });
});

test("a ZCode change interrupted in a data root the settings name only later is settled under that file's lock", async () => {
  const first = install("zcode", '{"user_note":"first"}\n');
  const moved = join(root, "moved");
  const second = join(moved, ".zcode", "v2", "config.json");
  const settings = join(dirname(first), "setting.json");
  mkdirSync(dirname(second), { recursive: true });
  writeFileSync(second, '{"user_note":"second"}\n');
  writeFileSync(settings, JSON.stringify({ dataBaseDir: moved }));
  expect((await applyIntegrationCoordinated(input("zcode"))).ok).toBe(true);
  expect(store.readRecordsStrict().zcode?.configPath).toBe(second);
  const { entry } = interruptLatestChange(store, "zcode", readFileSync(second, "utf8"));
  const text = readFileSync(second, "utf8");

  rmSync(settings);
  const locks: string[] = [];
  const applied = await applyIntegrationCoordinated(input("zcode"), { lockSeams: {
    ...defaultIntegrationWriterLockSeams,
    writeFile: async (path, payload, options) => {
      // The person moves the root while this change is waiting for the first file.
      if (locks.length === 0) writeFileSync(settings, JSON.stringify({ dataBaseDir: moved }));
      locks.push(path);
      await defaultIntegrationWriterLockSeams.writeFile(path, payload, options);
    },
  } });
  expect(applied).toMatchObject({ ok: true, changed: false, state: "current" });
  // The provider store beside the second file is locked as well, as for every ZCode change.
  expect(locks).toEqual([first, second, join(dirname(second), "provider_config.json")].map(path => `${path}.lock`));
  expect({ text: readFileSync(second, "utf8"), first: readFileSync(first, "utf8"), owned: store.readRecordsStrict().zcode?.opId, pending: pendingIn(store.root) })
    .toEqual({ text, first: '{"user_note":"first"}\n', owned: entry.opId, pending: [] });
});

test("a ZCode root that changes between the last lock check and recovery does not settle a file somebody else holds", async () => {
  const first = install("zcode", '{"user_note":"first"}\n');
  const moved = join(root, "moved");
  const second = join(moved, ".zcode", "v2", "config.json");
  const settings = join(dirname(first), "setting.json");
  mkdirSync(dirname(second), { recursive: true });
  writeFileSync(second, '{"user_note":"second"}\n');
  const interruptIn = async (path: string): Promise<string> => {
    const known = new Set(store.listPendingOperations().map(file => file.path));
    expect((await applyIntegrationCoordinated(input("zcode"))).ok).toBe(true);
    interruptLatestChange(store, "zcode", readFileSync(path, "utf8"));
    return store.listPendingOperations().find(file => !known.has(file.path))!.path;
  };
  const moveRoot = () => writeFileSync(settings, JSON.stringify({ dataBaseDir: moved }));
  moveRoot();
  const secondPending = await interruptIn(second);
  rmSync(settings);
  const firstPending = await interruptIn(first);
  const written = readFileSync(secondPending, "utf8");

  await withIntegrationWriterLock(second, "integration:zcode", async () => {
    let clock = 0;
    let moves = 0;
    const change = applyIntegrationCoordinated(input("zcode"), {
      lockSeams: { ...defaultIntegrationWriterLockSeams, now: () => (clock += 500), delay: async () => {} },
      // Runs after the last look at what has to be locked, and before anything is settled.
      guard: () => { if (moves++ === 0) moveRoot(); return null; },
    });
    await expect(change).rejects.toThrow("integration_mutation_busy");
    expect({ moves, second: readFileSync(secondPending, "utf8"), first: existsSync(firstPending) }).toEqual({ moves: 1, second: written, first: false });
  });
  // Free again, it is settled like any other.
  expect(await recover()).toEqual([]);
  expect(pendingIn(store.root)).toEqual([]);
});

describe("recovery of profile stores", () => {
  const asidePath = (id: number) => join(home, ".aside", "u", String(id), "models.json");
  async function interruptAside(): Promise<IntegrationStateStore> {
    for (const id of [0, 1]) {
      mkdirSync(dirname(asidePath(id)), { recursive: true });
      writeFileSync(asidePath(id), '{"theme":"dark","providers":{}}');
    }
    writeFileSync(join(home, ".aside", "accounts.json"), JSON.stringify({ currentAccountId: 0, accounts: [{ id: 0, name: "a" }, { id: 1, name: "b" }] }));
    const mutated = await mutateAsideProfiles({
      config: { ...CRASH_CONFIG, asideProfileSync: { allProfiles: false, legacyProfileId: 0 } }, models: [CRASH_MODEL], port: 10100,
      env: {}, home, store, persistConfig: () => {},
    }, { profileId: 1, enabled: true });
    expect(mutated.ok).toBe(true);
    const child = createIntegrationStateStore(join(store.root, "aside-profiles", "1"));
    interruptLatestChange(child, "aside", readFileSync(asidePath(1), "utf8"));
    return child;
  }

  test("an Aside profile is settled in its own store", async () => {
    const child = await interruptAside();
    expect(await recover()).toEqual([]);
    expect({ owned: child.readRecordsStrict().aside?.configPath, root: store.readRecordsStrict().aside, pending: pendingIn(child.root) })
      .toEqual({ owned: asidePath(1), root: undefined, pending: [] });
  });

  test.skipIf(process.platform === "win32")("an Aside pending file that is a link is refused, and other clients are still settled", async () => {
    const child = await interruptAside();
    const opencode = await interruptApply("opencode");
    const path = join(child.root, pendingIn(child.root)[0]!);
    renameSync(path, join(root, "outside.json"));
    symlinkSync(join(root, "outside.json"), path);
    expect(await recover()).toMatchObject([{ client: "aside", reason: expect.stringContaining("cannot be accessed safely") }]);
    expect(child.readRecordsStrict().aside).toBeUndefined();
    expect(store.readRecordsStrict().opencode?.configPath).toBe(opencode);
  });

  async function interruptHermes(): Promise<{ child: IntegrationStateStore; configPath: string }> {
    const profileHome = join(INTEGRATION_CLIENTS.hermes.detectDir({}, home), "profiles", "work");
    const configPath = join(profileHome, "config.yaml");
    mkdirSync(profileHome, { recursive: true });
    writeFileSync(configPath, "user_note: keep\n");
    const child = hermesProfileStore(store, "work");
    const applied = await applyIntegrationCoordinated({ ...input("hermes", child), resolvedPaths: { configPath, detectDir: profileHome } });
    if (!applied.ok) throw new Error(applied.message);
    interruptLatestChange(child, "hermes", readFileSync(configPath, "utf8"));
    return { child, configPath };
  }

  test.each(["the same", "another"])("a named Hermes profile is settled in its own store while HERMES_HOME names %s home", async which => {
    const { child, configPath } = await interruptHermes();
    const env: NodeJS.ProcessEnv = which === "another" ? { HERMES_HOME: join(root, "other-hermes") } : {};
    expect(await recoverInterruptedIntegrations({ config: () => CRASH_CONFIG, env, home, store })).toEqual([]);
    expect({ owned: child.readRecordsStrict().hermes?.configPath, root: store.readRecordsStrict().hermes, pending: pendingIn(child.root) })
      .toEqual({ owned: configPath, root: undefined, pending: [] });
  });

  test("a Hermes profile that was removed is away, not a failure", async () => {
    const { child, configPath } = await interruptHermes();
    removeTreeWithRetry(dirname(configPath));
    expect(await recover()).toMatchObject([{ client: "hermes", away: true }]);
    expect(pendingIn(child.root)).toHaveLength(1);
  });

  test("a damaged pending file of a profile is set aside without a new change", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const interrupt of [interruptAside, async () => (await interruptHermes()).child]) {
        const child = await interrupt();
        const name = pendingIn(child.root)[0]!;
        writeFileSync(join(child.root, name), "{");
        expect(await recover()).toEqual([]);
        expect(pendingIn(child.root)).toEqual([`${name}.corrupt`]);
      }
    } finally {
      warn.mockRestore();
    }
  });
});

/** A connected machine prints no line when it is ready. It publishes its runtime record after it settled everything. */
async function publishedRuntime(proxy: Pick<Bun.Subprocess, "exitCode" | "signalCode">, ocxHome: string): Promise<void> {
  while (!existsSync(join(ocxHome, "runtime-port.json"))) {
    const ended = proxy.exitCode ?? proxy.signalCode;
    if (ended !== null) throw new Error(`the client runtime ended with ${ended} before it was published`);
    await Bun.sleep(20);
  }
}

/** The real command after a real kill. The configuration keeps every machine-wide integration switched off. */
async function expectStartSettles(extraConfig: Record<string, unknown>): Promise<void> {
  const ocxHome = join(root, "ocx");
  const codexHome = join(root, "codex");
  const cwd = join(root, "cwd");
  for (const path of [ocxHome, codexHome, cwd]) mkdirSync(path, { recursive: true });
  const started = createIntegrationStateStore(join(ocxHome, "integrations"));
  const path = install("pi", '{\n  "user_note": "keep"\n}\n');
  const env = { HOME: home, USERPROFILE: home, OPENCODEX_HOME: ocxHome, CODEX_HOME: codexHome, PATH: process.env.PATH ?? "", NO_PROXY: "127.0.0.1,localhost" };
  writeFileSync(join(ocxHome, "config.json"), JSON.stringify({
    port: 0, hostname: "127.0.0.1", providers: {}, defaultProvider: "openai", codexAutoStart: false, syncResumeHistory: false,
    clientIntegrations: { codex: false, grok: false, "claude-desktop": false }, claudeCode: { enabled: false, systemEnv: false },
    ...extraConfig,
  }));
  const change: IntegrationCrashChildInput = { clientId: "pi", operation: "apply", home, storeRoot: started.root, step: "client-file-replaced" };
  const killed = Bun.spawn([process.execPath, helperPath("integration-crash-child.ts"), JSON.stringify(change)], { cwd: repoRoot(), env, stdout: "ignore", stderr: "ignore" });
  expect(await killed.exited).not.toBe(0);
  const text = readFileSync(path, "utf8");
  expect({ ours: text.includes("opencodex"), owned: started.readRecords().pi, pending: pendingIn(started.root).length })
    .toEqual({ ours: true, owned: undefined, pending: 1 });

  const reservation = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = String(reservation.port);
  await reservation.stop(true);
  const proxy = Bun.spawn([process.execPath, repoPath("src/cli/index.ts"), "start", "--port", port], { cwd, env, stdout: "pipe", stderr: "pipe" });
  const output = captureStartupChildOutput(proxy.stdout, proxy.stderr);
  const deadline = setTimeout(() => proxy.kill("SIGKILL"), watchdogMs(20_000));
  try {
    await (extraConfig.runtimeRole === "client" ? publishedRuntime(proxy, ocxHome) : output.waitForStartup(proxy));
    expect(output.snapshot().stderr.tail).not.toMatch(/interrupted (change|integration)/i);
    expect({ text: readFileSync(path, "utf8"), owned: started.readRecordsStrict().pi?.configPath, rows: started.listOperations().map(row => row.kind), pending: pendingIn(started.root) })
      .toEqual({ text, owned: path, rows: ["apply"], pending: [] });
  } finally {
    clearTimeout(deadline);
    proxy.kill();
    await proxy.exited;
    await output.finish();
  }
}

test("ocx start settles a change whose process was killed", () => expectStartSettles({}), watchdogMs(20_000) + SPAWN_BUDGET_MS);

test("ocx start settles it on a machine connected to a hub as well", () => expectStartSettles({
  runtimeRole: "client",
  client: {
    serverUrl: "https://hub.example.test", managementUrl: "https://hub.example.test", managementTransport: "direct",
    selectedClients: ["codex"], tokenEnv: "OPENCODEX_API_AUTH_TOKEN", apiKeyId: "client-key-1", tokenFingerprint: "a".repeat(64),
    protocolVersion: 1, connectedAt: "2026-08-28T00:00:00.000Z",
  },
}), watchdogMs(20_000) + SPAWN_BUDGET_MS);

describe("uninstall after a crash", () => {
  const uninstall = () => cleanupOwnedIntegrationsBeforeUninstall({
    createStore: () => store, loadConfig: () => CRASH_CONFIG, loadModels: async () => [CRASH_MODEL], env: {}, home,
    disable: async (bound, options) => (await import("../../src/integrations/writer")).disableIntegrationCoordinated(bound, options),
  });

  test("a block the crash left without ownership is removed too", async () => {
    const path = await interruptApply("opencode");
    expect(readFileSync(path, "utf8")).toContain("opencodex");
    expect(await uninstall()).toEqual({ attempted: 1, changed: 1 });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ user_note: "keep" });
  });

  test("an interrupted change that cannot be settled keeps the recovery state", async () => {
    await interruptApply("opencode");
    const pending = join(store.root, pendingIn(store.root)[0]!);
    writeFileSync(pending, JSON.stringify({ version: 2 }));
    await expect(uninstall()).rejects.toThrow("integration cleanup refused for opencode");
    expect(existsSync(pending)).toBe(true);
  });

  test("a client directory that is away stops the uninstall, because the block comes back with it", async () => {
    const path = await interruptApply("opencode");
    const away = join(root, "away");
    renameSync(dirname(path), away);
    const [name] = pendingIn(store.root);
    // The message names both files: whoever removed the client for good can delete the pending one.
    await expect(uninstall()).rejects.toThrow(join(store.root, name!));
    await expect(uninstall()).rejects.toThrow(dirname(path));
    expect(pendingIn(store.root)).toEqual([name!]);
    renameSync(away, dirname(path));
    expect(await uninstall()).toEqual({ attempted: 1, changed: 1 });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ user_note: "keep" });
  });

  test("a client directory that disappears while its change is being settled stops the uninstall too", async () => {
    const path = await interruptApply("opencode");
    const away = join(root, "away");
    await expect(cleanupOwnedIntegrationsBeforeUninstall({
      createStore: () => store, loadModels: async () => [CRASH_MODEL], env: {}, home,
      loadConfig: () => { if (!existsSync(away)) renameSync(dirname(path), away); return CRASH_CONFIG; },
      disable: async () => { throw new Error("nothing is owned"); },
    })).rejects.toThrow(`${dirname(path)} is missing`);
    expect(pendingIn(store.root)).toHaveLength(1);
  });

  test("a pending change of a client this version does not know stops the uninstall and is reported at a start", async () => {
    await interruptApply("opencode");
    expect(await recover()).toEqual([]);
    // What a newer version leaves when it dies before it recorded any ownership.
    for (const directory of [store.root, hermesProfileStore(store, "work").root]) {
      mkdirSync(directory, { recursive: true });
      const file = join(directory, "pending-future-cli-0123456789abcdef.json");
      const content = JSON.stringify({ version: 1, before: "MINE=1", nextText: "MINE=1 and ours" });
      writeFileSync(file, content);
      await expect(uninstall()).rejects.toThrow("integration cleanup refused for future-cli");
      await expect(uninstall()).rejects.toThrow(file);
      expect(await recover()).toMatchObject([{ client: "future-cli", reason: expect.stringContaining("newer opencodex version") }]);
      // Nothing was disconnected before the refusal, and the only record of that change is still there.
      expect({ owned: Object.keys(store.readRecordsStrict()), content: readFileSync(file, "utf8") }).toEqual({ owned: ["opencode"], content });
      rmSync(file);
    }
    expect(await uninstall()).toEqual({ attempted: 1, changed: 1 });
  }, SPAWN_BUDGET_MS);
});
