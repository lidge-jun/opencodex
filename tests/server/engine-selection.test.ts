import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { getConfigPath, getDefaultConfig, loadConfig, saveConfig } from "../../src/config";
import { configuredAdminToken } from "../../src/lib/admin-secrets";
import { startServer } from "../../src/server";
import { createTempHome, type TempHome } from "../helpers/temp-home";
import { repoPath } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

let home: TempHome;
let server: ReturnType<typeof startServer> | undefined;
beforeEach(() => { home = createTempHome("ocx-engine-selection-"); });
afterEach(async () => {
  await server?.stop(true);
  server = undefined;
  await home.removeAfterBackgroundWork();
});

function seed(engine?: string) {
  writeFileSync(getConfigPath(), JSON.stringify({ ...getDefaultConfig(), port: 0, engine, futureSetting: { enabled: true } }));
}
const bytes = () => readFileSync(getConfigPath(), "utf8");
const disk = () => JSON.parse(bytes());

async function cli(...args: string[]) {
  const child = Bun.spawn([process.execPath, repoPath("src", "cli", "index.ts"), ...args], {
    env: { ...process.env, HOME: home.root, USERPROFILE: home.root, CLAUDE_CONFIG_DIR: home.path(".claude") },
    stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  return { stdout, stderr, code };
}

function api(path: string, body?: object) {
  return fetch(new URL(path, server!.url), {
    headers: { "x-opencodex-api-key": configuredAdminToken()!, "content-type": "application/json" },
    ...(body && { method: "PUT", body: JSON.stringify(body) }),
  });
}

const endpoints = ["/api/system/capabilities", "/api/system/health"];
async function checkSelection(requested: string, id?: string) {
  for (const path of endpoints) {
    const response = await api(path);
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.engineSelection).toEqual({ requested, engine: "ts",
      blockers: id ? [{ kind: "version", id, message: expect.any(String) }] : [] });
  }
}

test.each([["rust", "rust-engine"], [" Future-V4 ", "unknown-engine"]])(
  "a home requesting %s boots on TS and keeps its exact selection through unrelated saves", async (requested, id) => {
    seed(requested);
    server = startServer(0);
    const health = await fetch(new URL("/healthz", server.url)).then(r => r.json());
    expect(health.engine).toBe("ts");
    expect(health).not.toHaveProperty("engineSelection");
    expect((await fetch(new URL(endpoints[0]!, server.url))).ok).toBe(false);
    await checkSelection(requested, id);
    expect((await api("/api/settings", { showCodexCredits: true })).ok).toBe(true);
    expect((await cli("config", "set", "codexAutoStart", "false")).code).toBe(0);
    const config = loadConfig();
    expect(config.engine).toBe(requested);
    saveConfig(config);
    expect(disk()).toMatchObject({ engine: requested, futureSetting: { enabled: true }, showCodexCredits: true, codexAutoStart: false });
    await checkSelection(requested, id);
  }, SPAWN_BUDGET_MS);

test("blocked settings refuse the whole patch and CLI set and import leave the same bytes", async () => {
  seed();
  server = startServer(0);
  const before = bytes();
  for (const engine of ["rust", "preview-2", ""]) {
    const expected = { ok: false, code: "engine_blocked", engineSelection: {
      requested: engine, engine: "ts", blockers: [{ kind: "version", id: engine === "rust" ? "rust-engine" : "unknown-engine", message: expect.any(String) }],
    } };
    const response = await api("/api/settings", { engine, showCodexCredits: true });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject(expected);
    const result = await cli("config", "set", " .engine. ", JSON.stringify(engine), "--json");
    expect(result.code).toBe(5);
    expect(JSON.parse(result.stdout)).toMatchObject(expected);
    expect(bytes()).toBe(before);
  }
  const input = home.path("import.json");
  for (const invalid of ["{", "null", "[]", JSON.stringify({ ...disk(), engine: { name: "rust" } })]) {
    writeFileSync(input, invalid);
    expect((await cli("config", "import", input, "--yes", "--json")).code).not.toBe(0);
    expect(bytes()).toBe(before);
  }
  // The management write is PUT /api/settings. A subpath cannot override it.
  expect((await api("/api/settings/engine", { engine: "rust" })).ok).toBe(false);
  expect((await api("/api/settings", { engine: 1 })).status).toBe(400);
  expect(bytes()).toBe(before);
  expect(disk()).not.toHaveProperty("engine");
}, SPAWN_BUDGET_MS);

test("status and dashboard health follow a CLI reset without restarting and a later live save keeps the explicit choice", async () => {
  seed("rust");
  server = startServer(0);
  const json = await cli("status", "--json");
  expect(json.code).toBe(0);
  expect(JSON.parse(json.stdout).engineSelection).toMatchObject({ requested: "rust", engine: "ts", blockers: [{ id: "rust-engine" }] });
  const text = await cli("status");
  expect(text.stdout).toContain("Engine selection: ts (requested: rust)");
  expect(text.stdout).toContain("version/rust-engine");
  await checkSelection("rust", "rust-engine");
  expect((await cli("config", "set", "engine", "ts")).code).toBe(0);
  await checkSelection("ts");
  expect((await cli("config", "unset", "engine")).code).toBe(0);
  expect(disk()).not.toHaveProperty("engine");
  await checkSelection("ts");
  expect((await api("/api/settings", { showCodexCredits: true })).ok).toBe(true);
  expect(disk()).not.toHaveProperty("engine");
  await server.stop(true);
  server = startServer(0);
  expect((await api("/api/settings", { engine: "ts" })).ok).toBe(true);
  expect((await api("/api/settings", { showCodexCredits: false })).ok).toBe(true);
  expect(disk().engine).toBe("ts");
}, SPAWN_BUDGET_MS);

test("disk-only engine edits survive live saves and invalid or newer files never report cached intent", async () => {
  seed();
  server = startServer(0);
  await checkSelection("ts");
  const replace = (value: string) => {
    writeFileSync(home.path("next.json"), value);
    renameSync(home.path("next.json"), getConfigPath());
  };
  replace(JSON.stringify({ ...disk(), engine: "rust" }));
  await checkSelection("rust", "rust-engine");
  expect((await api("/api/settings", { showCodexCredits: true })).ok).toBe(true);
  expect(disk().engine).toBe("rust");
  for (const invalid of ["{", JSON.stringify({ openaiProviderTierVersion: 999 })]) {
    replace(invalid);
    for (const path of endpoints) {
      const data = await (await api(path)).json();
      expect(data.engineSelectionUnavailable).toBe(true);
      expect(data).not.toHaveProperty("engineSelection");
    }
  }
});

test("a whole-config save from before the preference was added cannot erase it", () => {
  seed();
  const stale = loadConfig();
  seed("rust");
  stale.showCodexCredits = true;
  saveConfig(stale);
  expect(disk()).toMatchObject({ engine: "rust", showCodexCredits: true });
  const old = loadConfig();
  seed("future");
  saveConfig(old);
  expect(disk().engine).toBe("future");
  seed();
  saveConfig(old);
  expect(disk()).not.toHaveProperty("engine");
});

test("import without an engine preserves the preference and a blocked CLI change names the home restriction", async () => {
  seed("rust");
  const file = home.path("incoming.json");
  writeFileSync(file, JSON.stringify({ ...getDefaultConfig(), port: 0 }));
  expect((await cli("config", "import", file, "--yes")).code).toBe(0);
  expect(disk().engine).toBe("rust");
  writeFileSync(file, JSON.stringify({ ...getDefaultConfig(), engine: "ts", port: 0 }));
  expect((await cli("config", "import", file, "--yes")).code).toBe(0);
  expect(disk().engine).toBe("ts");
  seed("rust");
  const { currentHolder, describeHolder, writeHomeLeaseDescriptor } = await import("../../src/runtime/home-lease-descriptor");
  writeHomeLeaseDescriptor(home.root, describeHolder(currentHolder("server"), "test-home", 1, true));
  const before = bytes();
  for (const args of [["set", "engine", "ts"], ["unset", "engine"]]) {
    const result = await cli("config", ...args, "--json");
    expect(result.code).toBe(5);
    expect(JSON.parse(result.stdout).engineSelection.blockers).toMatchObject([{ kind: "home", id: "home-lock-unsupported" }]);
    expect(bytes()).toBe(before);
  }
}, SPAWN_BUDGET_MS);

test("oversized names remain exact on disk without exceeding the signed capabilities budget", async () => {
  const engine = "x".repeat(270_000);
  seed(engine);
  server = startServer(0);
  const text = await (await api("/api/system/capabilities")).text();
  expect(Buffer.byteLength(text)).toBeLessThan(256 * 1024);
  expect(JSON.parse(text).engineSelection).toMatchObject({ requestedTruncated: true, blockers: [{ id: "unknown-engine" }] });
  expect(disk().engine).toBe(engine);
});

function simulateUnsupportedHomeLock() {
  const original = Database.prototype.exec;
  const exec = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string, ...rest: never[]) {
    if (this.filename.endsWith("home-lease.sqlite") && sql === "BEGIN EXCLUSIVE") throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR_LOCK" });
    return original.call(this, sql, ...rest);
  });
  return () => exec.mockRestore();
}

test("a lock restriction first discovered during CLI admission vetoes a reset", async () => {
  const { acquireHomeLease, setCliHomeLeaseForTests } = await import("../../src/runtime/home-lease");
  const { localEngineSelection } = await import("../../src/runtime/engine-selection");
  const { handleConfigCommand } = await import("../../src/cli/config-command");
  seed("rust");
  const before = bytes();
  const file = home.path("engine-import.json");
  writeFileSync(file, JSON.stringify({ ...disk(), engine: "ts" }));
  const restore = simulateUnsupportedHomeLock();
  const log = spyOn(console, "log").mockImplementation(() => {});
  setCliHomeLeaseForTests(true);
  try {
    expect(await handleConfigCommand(["set", "engine", "ts", "--json"])).toBe(5);
    acquireHomeLease({ role: "server" }).release();
    expect(localEngineSelection("ts").blockers).toEqual([]);
    expect(await handleConfigCommand(["unset", "engine", "--json"])).toBe(5);
    expect(await handleConfigCommand(["import", file, "--yes", "--json"])).toBe(5);
    expect(log.mock.calls.flat().join(" ")).toContain("home-lock-unsupported");
    expect(bytes()).toBe(before);
  } finally {
    setCliHomeLeaseForTests(false);
    log.mockRestore();
    restore();
  }
});

test.each(["set", "unset"])("engine %s retries a released unsupported lease when locking recovers", async action => {
  const { acquireHomeLease } = await import("../../src/runtime/home-lease");
  const { readHomeLeaseDescriptor } = await import("../../src/runtime/home-lease-descriptor");
  seed("rust");
  const restore = simulateUnsupportedHomeLock();
  try {
    const lease = acquireHomeLease({ role: "server" });
    lease.release();
    expect(readHomeLeaseDescriptor(home.root)).toMatchObject({ released: true, engineSwitchBlocked: "home-lock-unsupported" });
  } finally { restore(); }

  const result = await cli("config", action, "engine", ...(action === "set" ? ["ts"] : []), "--json");
  expect(result.code).toBe(0);
  if (action === "set") expect(disk().engine).toBe("ts");
  else expect(disk()).not.toHaveProperty("engine");
}, SPAWN_BUDGET_MS);

test.each([["rust", "rust-engine"], [" Future-V4 ", "unknown-engine"]])(
  "config export and import restore %s on the original and a fresh home without switching", async (engine, id) => {
    seed(engine);
    const backup = home.path("backup.json");
    expect((await cli("config", "export", backup)).code).toBe(0);
    expect(JSON.parse(readFileSync(backup, "utf8")).engine).toBe(engine);
    expect((await cli("config", "validate", backup)).code).toBe(0);
    const restore = async () => {
      const result = await cli("config", "import", backup, "--yes", "--json");
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, engineSelection: {
        requested: engine, engine: "ts", blockers: [{ kind: "version", id }],
      } });
      expect(disk()).toMatchObject({ engine, futureSetting: { enabled: true } });
      expect(loadConfig().engine).toBe(engine);
      server = startServer(0);
      try {
        await checkSelection(engine, id);
        const before = bytes();
        expect((await cli("config", "set", "engine", engine, "--json")).code).toBe(5);
        const refused = await api("/api/settings", { engine });
        expect(refused.status).toBe(409);
        expect(await refused.json()).toMatchObject({ code: "engine_blocked" });
        expect(bytes()).toBe(before);
      } finally { await server.stop(true); server = undefined; }
    };
    writeFileSync(getConfigPath(), JSON.stringify({ ...disk(), futureSetting: { enabled: false } }));
    await restore();
    const recovery = createTempHome("ocx-engine-recovery-");
    try { await restore(); }
    finally { await recovery.removeAfterBackgroundWork(); }
  }, SPAWN_BUDGET_MS);

test("unrelated writes preserve the exact opaque engine JSON until explicit repair", async () => {
  const raw = String.raw`{ "name":"rust", "id":9007199254740993, "extra":[1.00, "},\"engine\":0"] }`;
  const original = JSON.stringify({ ...getDefaultConfig(), port: 0, nested: { engine: 3 } });
  writeFileSync(getConfigPath(), original.slice(0, -1) + String.raw`,"eng\u0069ne":${raw},"tail":{"engine":false}}`);
  expect(loadConfig().engine).toBeUndefined();
  expect((await cli("config", "set", "effortCap", "low")).code).toBe(0);
  expect(disk().effortCap).toBe("low");
  expect(bytes()).toContain(raw);
  saveConfig(loadConfig());
  expect(bytes()).toContain(raw);
  expect((await cli("config", "unset", "engine")).code).toBe(0);
  expect(disk()).not.toHaveProperty("engine");
  for (const value of ["null", "false", "1.25e+3", "[ 1, 2 ]"]) {
    writeFileSync(getConfigPath(), original.slice(0, -1) + `,"engine":0,"engine":${value}}`);
    saveConfig(loadConfig());
    expect(bytes()).toContain(`"engine": ${value}`);
    expect(disk().engine).toEqual(JSON.parse(value));
  }
  expect((await cli("config", "set", "engine", "ts")).code).toBe(0);
  expect(disk().engine).toBe("ts");
}, SPAWN_BUDGET_MS);
