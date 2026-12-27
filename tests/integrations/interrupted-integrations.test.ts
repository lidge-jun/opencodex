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
import { applyIntegrationCoordinated } from "../../src/integrations/writer";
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

  test("Cline's own two-file marker is settled as well", async () => {
    const settings = install("cline", '{"version":1,"providers":{}}\n');
    const catalog = join(dirname(settings), "models.json");
    const before = readFileSync(settings, "utf8");
    const io = store.io();
    const catalogWrites: string[] = [];
    // Killed between the two files: the settings are new, the catalog was never written, and no rollback ran.
    const refused = await applyIntegrationCoordinated({ ...input("cline"), io: {
      ...io,
      writeText: (path, text, expected) => {
        if (path === catalog || catalogWrites.length > 0) { catalogWrites.push(path); throw new Error("killed"); }
        io.writeText(path, text, expected);
      },
    } });
    expect(refused).toMatchObject({ ok: false, residual: true });
    expect(readFileSync(settings, "utf8")).not.toBe(before);
    expect(existsSync(clinePendingPath(store, settings))).toBe(true);
    expect(await recover()).toEqual([]);
    expect({ settings: readFileSync(settings, "utf8"), catalog: existsSync(catalog), marker: existsSync(clinePendingPath(store, settings)) })
      .toEqual({ settings: before, catalog: false, marker: false });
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

/** The real command after a real kill. The configuration keeps every machine-wide integration switched off. */
test("ocx start settles a change whose process was killed", async () => {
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
    await output.waitForStartup(proxy);
    expect(output.snapshot().stderr.tail).not.toMatch(/interrupted (change|integration)/i);
    expect({ text: readFileSync(path, "utf8"), owned: started.readRecordsStrict().pi?.configPath, rows: started.listOperations().map(row => row.kind), pending: pendingIn(started.root) })
      .toEqual({ text, owned: path, rows: ["apply"], pending: [] });
  } finally {
    clearTimeout(deadline);
    proxy.kill();
    await proxy.exited;
    await output.finish();
  }
}, watchdogMs(20_000) + SPAWN_BUDGET_MS);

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
});
