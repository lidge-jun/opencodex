/** A connected client whose Codex write died half way: what its background sync, ocx sync and ocx disconnect do next. */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killedItself } from "../helpers/crash-child";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { withoutHostService } from "../helpers/without-host-service";
import { repoRoot } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

setDefaultTimeout(SPAWN_BUDGET_MS);

const ORIGINAL = 'model = "gpt-5"\n';
const CATALOG = '{"models":[]}';
const TOKEN = "fixture-client-key";
let root: string;
let codex: string;
let ocx: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-client-interrupted-"));
  codex = join(root, "codex");
  ocx = join(root, "ocx");
  mkdirSync(codex);
  mkdirSync(ocx);
  writeFileSync(join(codex, "config.toml"), ORIGINAL);
  writeFileSync(join(codex, "opencodex-catalog.json"), CATALOG);
  writeFileSync(join(ocx, "service-api-token"), TOKEN, { mode: 0o600 });
  writeFileSync(join(ocx, "config.json"), JSON.stringify({ port: 10977, providers: {}, defaultProvider: "openai", runtimeRole: "client", client: {
    serverUrl: "https://home.example.test", managementUrl: "https://home.example.test", managementTransport: "direct",
    selectedClients: ["codex"], tokenEnv: "OPENCODEX_API_AUTH_TOKEN", apiKeyId: "client-1",
    tokenFingerprint: createHash("sha256").update(TOKEN).digest("hex"), protocolVersion: 1, connectedAt: "2026-11-07T00:00:00.000Z",
    catalogFingerprint: createHash("sha256").update(CATALOG).digest("base64url"), catalogSyncedAt: "2026-11-07T00:00:00.000Z" } }));
});
afterEach(() => { removeTreeWithRetry(root); });

function run(body: string): { signal: string | undefined; out: Record<string, unknown> } {
  const child = Bun.spawnSync([process.execPath, "-e", `
    const { spyOn } = require("bun:test"), { killSelf, killedItself, prepareCrashChild } = require("./tests/helpers/crash-child");
    prepareCrashChild();
    // The default lock is the one of this user's running OpenCodex.
    const lifecycle = require("./tests/helpers/client-lifecycle-lock").isolateClientLifecycleLock(process.env.OPENCODEX_HOME);
    const { syncConnectedClient, disconnectClient } = require("./src/client/connect");
    const deps = { lifecycleLockDeps: { lockPath: process.env.OPENCODEX_HOME + "/lifecycle.sqlite" },
      catalogCompatibility: { supportedEfforts: () => new Set() },
      fetchImpl: async () => new Response('{"models":[],"new":true}', { headers: { "content-type": "application/json" } }) };
    const offline = { ...deps, fetchImpl: async () => new Response("down", { status: 503 }) };
    const print = value => console.log(JSON.stringify({ ...value, reason: require("./src/codex/change-record").codexRecoveryReason() }));
    const attempt = async work => { try { await work(); print({ ok: true }); } catch (error) { print({ ok: false, message: error.message }); } };
    const dieAfter = name => {
      const section = require("./src/codex/inject/config-write-section"), original = section.publishCodexArtifact;
      spyOn(section, "publishCodexArtifact").mockImplementation((path, held, write) => {
        const value = original(path, held, write);
        if (path.endsWith("/" + name) || path.endsWith("\\\\" + name)) killSelf();
        return value;
      });
    };
    ${body}
  `], {
    cwd: repoRoot(), stdout: "pipe", stderr: "pipe",
    env: { ...process.env, ...withoutHostService(root), USERPROFILE: root, CODEX_HOME: codex, CODEX_SQLITE_HOME: codex, OPENCODEX_HOME: ocx },
  });
  if (killedItself(child)) return { signal: "SIGKILL", out: {} };
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  return { signal: undefined, out: JSON.parse(child.stdout.toString().trim().split("\n").at(-1)!) };
}
const text = (name: string) => readFileSync(join(codex, name), "utf8");

test("an unclear restore stops the background sync before it writes the catalog, and one ocx sync connects again", () => {
  expect(run("await attempt(() => syncConnectedClient({}, offline));").out).toMatchObject({ ok: true });
  expect(run('dieAfter("config.toml"); require("./src/codex/inject").restoreNativeCodex();').signal).toBe("SIGKILL");
  const before = [text("config.toml"), text("opencodex.config.toml"), text("opencodex-journal.json"), text("opencodex-catalog.json")];
  const background = run("await attempt(() => syncConnectedClient({}, deps));").out;
  expect(background).toMatchObject({ ok: false, message: expect.stringContaining("Nothing is changed automatically") });
  expect([text("config.toml"), text("opencodex.config.toml"), text("opencodex-journal.json"), text("opencodex-catalog.json")]).toEqual(before);
  // A route from Home that switched Codex off leaves the client connected without it. The files are as unclear as before.
  const configPath = join(ocx, "config.json"), saved = readFileSync(configPath, "utf8");
  const deselected = JSON.parse(saved) as { client: { selectedClients: string[] } };
  deselected.client.selectedClients = ["claude"];
  writeFileSync(configPath, JSON.stringify(deselected));
  expect(run("await attempt(() => syncConnectedClient({}, deps));").out)
    .toMatchObject({ ok: false, message: expect.stringContaining("Nothing is changed automatically") });
  expect(text("opencodex-catalog.json")).toBe(CATALOG);
  writeFileSync(configPath, saved);
  expect(run("await attempt(() => syncConnectedClient({ explicitConnect: true }, offline));").out).toMatchObject({ ok: true, reason: null });
  expect(text("config.toml")).toContain("home.example.test");
  // Control: with nothing unclear the same background sync does replace the catalog.
  expect(run("await attempt(() => syncConnectedClient({}, deps));").out).toMatchObject({ ok: true });
  expect(text("opencodex-catalog.json")).toBe('{"models":[],"new":true}');
});

test("a start of the connected client keeps an interrupted connection reported, and ocx sync without Codex still takes it out", () => {
  expect(run('dieAfter("opencodex.config.toml"); await syncConnectedClient({}, offline);').signal).toBe("SIGKILL");
  const started = run('require("./src/codex/journal").reconcileJournal({ activeClientApiKeyId: "client-1" }); print({});').out;
  expect(started.reason).toContain("finishes it");
  expect(text("config.toml")).toContain("home.example.test");
  const configPath = join(ocx, "config.json");
  writeFileSync(configPath, readFileSync(configPath, "utf8").replace('"selectedClients":["codex"]', '"selectedClients":["claude"]'));
  expect(run("await attempt(() => syncConnectedClient({ explicitConnect: true }, deps));").out).toMatchObject({ ok: true, reason: null });
  expect(text("config.toml")).toBe(ORIGINAL);
});

test("ocx sync without Codex finishes its interrupted connection, and evidence nobody can judge stops it before the catalog", () => {
  const configPath = join(ocx, "config.json"), saved = readFileSync(configPath, "utf8"), sync = "await attempt(() => syncConnectedClient({ explicitConnect: true }, deps));";
  expect(run('dieAfter("config.toml"); await syncConnectedClient({}, offline);').signal).toBe("SIGKILL");
  writeFileSync(configPath, saved.replace('"selectedClients":["codex"]', '"selectedClients":["claude"]'));
  expect(run(sync).out).toMatchObject({ ok: true, reason: null });
  expect(text("config.toml")).toBe(ORIGINAL);
  writeFileSync(configPath, saved);
  writeFileSync(join(codex, "opencodex-catalog.json"), CATALOG);
  writeFileSync(join(codex, "opencodex-change.json"), "{ damaged");
  expect(run(sync).out).toMatchObject({ ok: false, message: expect.stringContaining("--set-aside-interrupted") });
  expect(text("opencodex-catalog.json")).toBe(CATALOG);
  expect(readFileSync(configPath, "utf8")).toBe(saved);
});

test.skipIf(process.platform === "win32")("a sync that cannot take an interrupted first connection out writes neither the catalog nor the connection", () => {
  const configPath = join(ocx, "config.json"), saved = readFileSync(configPath, "utf8");
  const profile = join(codex, "opencodex.config.toml"), elsewhere = join(root, "profile.toml");
  expect(run('dieAfter("opencodex.config.toml"); await syncConnectedClient({}, offline);').signal).toBe("SIGKILL");
  renameSync(profile, elsewhere);
  symlinkSync(elsewhere, profile);
  for (const options of ["{ explicitConnect: true }", "{}"]) {
    expect(run(`await attempt(() => syncConnectedClient(${options}, deps));`).out)
      .toMatchObject({ ok: false, message: expect.stringContaining("could not be taken out"), reason: expect.any(String) });
    expect(text("opencodex-catalog.json")).toBe(CATALOG);
    expect(readFileSync(configPath, "utf8")).toBe(saved);
  }
  rmSync(profile);
  renameSync(elsewhere, profile);
  expect(run("await attempt(() => syncConnectedClient({ explicitConnect: true }, deps));").out).toMatchObject({ ok: true, reason: null });
  expect(text("opencodex-catalog.json")).toBe('{"models":[],"new":true}');
  expect(text("config.toml")).toContain("home.example.test");
});

test.each(["codex", "claude"])("a restore that dies during the download of a background sync for %s stays unclear, and nothing is written", client => {
  expect(run("await attempt(() => syncConnectedClient({}, offline));").out).toMatchObject({ ok: true });
  const configPath = join(ocx, "config.json"), selected = JSON.parse(readFileSync(configPath, "utf8")) as { client: { selectedClients: string[] } };
  selected.client.selectedClients = [client];
  writeFileSync(configPath, JSON.stringify(selected));
  const cache = join(codex, "models_cache.json");
  writeFileSync(cache, "cache");
  const names = ["config.toml", "opencodex.config.toml", "opencodex-journal.json", "opencodex-restore.json", "opencodex-catalog.json"];
  const { out } = run(`
    const read = () => ${JSON.stringify(names)}.map(name => require("node:fs").readFileSync(process.env.CODEX_HOME + "/" + name, "utf8"));
    let signal, before;
    const dying = ` + JSON.stringify(`
      require("./tests/helpers/client-lifecycle-lock").isolateClientLifecycleLock(process.env.OPENCODEX_HOME);
      const section = require("./src/codex/inject/config-write-section"), original = section.publishCodexArtifact;
      require("bun:test").spyOn(section, "publishCodexArtifact").mockImplementation((path, held, write) => {
        const value = original(path, held, write);
        if (path.endsWith("config.toml") && !path.endsWith("opencodex.config.toml")) require("./tests/helpers/crash-child").killSelf();
        return value;
      });
      require("./src/codex/inject").restoreNativeCodex();
    `) + `;
    const fetchImpl = async () => {
      signal = killedItself(Bun.spawnSync([process.execPath, "-e", dying], { env: process.env })) ? "SIGKILL" : null;
      before = read();
      return deps.fetchImpl();
    };
    let message = "";
    try { await syncConnectedClient({}, { ...deps, fetchImpl }); } catch (error) { message = error.message; }
    print({ signal, message, same: JSON.stringify(read()) === JSON.stringify(before) });
  `);
  expect(out).toMatchObject({ signal: "SIGKILL", message: expect.stringContaining("Nothing is changed automatically"), same: true, reason: expect.any(String) });
  expect(text("opencodex-catalog.json")).toBe(CATALOG);
  expect(readFileSync(cache, "utf8")).toBe("cache");
  expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual(selected);
});

test("a sync whose client key changed during the download leaves the interrupted connection to the next one", () => {
  expect(run('dieAfter("opencodex.config.toml"); await syncConnectedClient({}, offline);').signal).toBe("SIGKILL");
  const files = () => ["config.toml", "opencodex.config.toml", "opencodex-journal.json", "opencodex-change.json", "opencodex-catalog.json"].map(text);
  const before = files();
  expect(run(`await attempt(() => syncConnectedClient({ explicitConnect: true }, { ...deps, fetchImpl: async () => {
    require("node:fs").writeFileSync(process.env.OPENCODEX_HOME + "/service-api-token", "another-key");
    return deps.fetchImpl();
  } }));`).out).toMatchObject({ ok: false, message: "client_token_changed", reason: expect.any(String) });
  expect(files()).toEqual(before);
});

test.each(["opencodex-journal.json", "config.toml", "opencodex.config.toml"])("a first connection killed after %s: the first ocx disconnect finishes", name => {
  expect(run(`dieAfter(${JSON.stringify(name)}); await syncConnectedClient({}, offline);`).signal).toBe("SIGKILL");
  expect(run("await attempt(() => disconnectClient({}, offline));").out).toMatchObject({ ok: true, reason: null });
  expect(text("config.toml")).toBe(ORIGINAL);
});

test("ocx connect takes over from a local connection that died half way", () => {
  writeFileSync(join(ocx, "config.json"), JSON.stringify({ port: 10977, providers: {}, defaultProvider: "openai" }));
  removeTreeWithRetry(join(ocx, "service-api-token"));
  expect(run('dieAfter("config.toml"); await require("./src/codex/inject").injectCodexConfig(10977, {});').signal).toBe("SIGKILL");
  const connected = run(`
    const { connectClient } = require("./src/client/connect"), { ROUTE_CLIENT_IDS } = require("./src/link/route-intent");
    const all = value => Object.fromEntries(ROUTE_CLIENT_IDS.map(id => [id, value(id)]));
    const fetchImpl = async input => {
      const url = String(input);
      if (url.endsWith("/readyz")) return Response.json({ service: "opencodex", version: "1", uptime: 1, pid: 1, port: 22001, status: "ready",
        protocol: 1, minimumClientProtocol: 1, managementUrl: "http://127.0.0.1:22001" });
      if (url.endsWith("/v1/catalog")) return Response.json({ models: [] });
      if (url.endsWith("/route-intent")) return Response.json({ version: 1, home: { name: "fixture-home", version: "1" },
        clients: all(id => ({ enabled: id === "codex" })), sources: all(() => "default") });
      if (url.endsWith("/v1/models")) return Response.json({ data: [{ id: "fixture/first" }] });
      return new Response(null, { status: 404 });
    };
    await attempt(() => connectClient({ serverUrl: "http://127.0.0.1:22001", managementTransport: "direct", transport: "link",
      link: { tunnelPort: 22001, linkId: "lnk_0123456789abcdef" }, selectedClients: ["codex"],
      credential: { kind: "link", apiKeyId: "fixture-key", key: "ocx_data_" + "a".repeat(40) } },
      { ...deps, fetchImpl, linkHome: { fetchImpl }, catalogCompatibility: { supportedEfforts: () => new Set() } }));
  `).out;
  expect(connected).toMatchObject({ ok: true, reason: null });
  // A signal stops this linked client while a restore is unclear. It leaves the files, and its listener can go.
  expect(run('dieAfter("config.toml"); require("./src/codex/inject").restoreNativeCodex();').signal).toBe("SIGKILL");
  const before = [text("config.toml"), text("opencodex.config.toml"), text("opencodex-journal.json"), text("opencodex-restore.json")];
  const stopped = run(`
    delete process.env.OCX_SERVICE;
    const state = require("./src/client/state").readClientConnectionState();
    const { success, retainListener, message } = await require("./src/client/stop-routing").restoreLinkClientRoutingBeforeExit(state.value, { syncFenced: true });
    print({ success, message, retainListener: retainListener === true, locks: lifecycle.acquisitions.every(lock => lock.path.startsWith(process.env.OPENCODEX_HOME)) && lifecycle.acquisitions.length > 0 });
  `).out;
  expect(stopped).toMatchObject({ success: true, retainListener: false, locks: true, reason: expect.stringContaining("Nothing is changed automatically") });
  expect([text("config.toml"), text("opencodex.config.toml"), text("opencodex-journal.json"), text("opencodex-restore.json")]).toEqual(before);
  expect(run("await attempt(() => disconnectClient({}, offline));").out).toMatchObject({ ok: true, reason: null });
  expect(text("config.toml")).toBe(ORIGINAL);
});

test.skipIf(process.platform === "win32")("a background sync without Codex takes an interrupted connection out before it writes the catalog, and goes on when it cannot", () => {
  const configPath = join(ocx, "config.json"), saved = readFileSync(configPath, "utf8"), background = "await attempt(() => syncConnectedClient({}, deps));";
  expect(run('dieAfter("opencodex.config.toml"); await syncConnectedClient({}, offline);').signal).toBe("SIGKILL");
  writeFileSync(configPath, saved.replace('"selectedClients":["codex"]', '"selectedClients":["claude"]'));
  const profile = join(codex, "opencodex.config.toml"), elsewhere = join(root, "profile.toml");
  renameSync(profile, elsewhere);
  symlinkSync(elsewhere, profile);
  expect(run(background).out).toMatchObject({ ok: true, reason: expect.any(String) });
  expect(text("opencodex-catalog.json")).toBe('{"models":[],"new":true}');
  rmSync(profile);
  renameSync(elsewhere, profile);
  expect(run(background).out).toMatchObject({ ok: true, reason: null });
  expect(text("config.toml")).toBe(ORIGINAL);
});

test("a disconnect that cannot get the Codex lock says so and keeps everything", () => {
  expect(run('dieAfter("opencodex.config.toml"); await syncConnectedClient({}, offline);').signal).toBe("SIGKILL");
  const before = [text("config.toml"), text("opencodex.config.toml"), text("opencodex-journal.json")];
  const { out } = run(`
    const lock = require("./src/codex/config-write-lock"), held = await lock.acquireConfigWriteLock(process.env.CODEX_HOME + "/config.toml");
    let message = null;
    try { await disconnectClient({}, deps); } catch (error) { message = error.message; }
    lock.releaseConfigWriteLock(held.handle);
    print({ busy: message?.includes(lock.CONFIG_WRITE_LOCKED_MESSAGE) });
  `);
  expect(out).toMatchObject({ busy: true });
  expect([text("config.toml"), text("opencodex.config.toml"), text("opencodex-journal.json")]).toEqual(before);
});

/** ocx connect through a Home link. "seen" has every catalog that was on disk while the Home was asked. */
function connectLinked(client: string, noSync = false): Record<string, unknown> {
  return run(`
    const { connectClient } = require("./src/client/connect"), { ROUTE_CLIENT_IDS } = require("./src/link/route-intent");
    const all = value => Object.fromEntries(ROUTE_CLIENT_IDS.map(id => [id, value(id)]));
    const catalog = () => require("node:fs").readFileSync(process.env.CODEX_HOME + "/opencodex-catalog.json", "utf8");
    const seen = [];
    const fetchImpl = async input => {
      const url = String(input);
      seen.push(catalog());
      if (url.endsWith("/readyz")) return Response.json({ service: "opencodex", version: "1", uptime: 1, pid: 1, port: 22001, status: "ready",
        protocol: 1, minimumClientProtocol: 1, managementUrl: "http://127.0.0.1:22001" });
      if (url.endsWith("/v1/catalog")) return Response.json({ models: [], new: true });
      if (url.endsWith("/route-intent")) return Response.json({ version: 1, home: { name: "fixture-home", version: "1" },
        clients: all(id => ({ enabled: id === ${JSON.stringify(client)} })), sources: all(() => "default") });
      if (url.endsWith("/v1/models")) return Response.json({ data: [{ id: "fixture/first" }] });
      return new Response(null, { status: 404 });
    };
    let message = null;
    try {
      await connectClient({ serverUrl: "http://127.0.0.1:22001", managementTransport: "direct", transport: "link", noSync: ${noSync},
        link: { tunnelPort: 22001, linkId: "lnk_0123456789abcdef" }, selectedClients: [${JSON.stringify(client)}],
        credential: { kind: "link", apiKeyId: "fixture-key", key: "ocx_data_" + "a".repeat(40) } },
        { ...deps, fetchImpl, linkHome: { fetchImpl }, catalogCompatibility: { supportedEfforts: () => new Set() } });
    } catch (error) { message = error.message; }
    print({ message, seen: [...new Set(seen)] });
  `).out;
}

test.each(["config.toml", "opencodex-journal.json"])("ocx connect for Codex finishes a restore killed after %s", name => {
  writeFileSync(join(ocx, "config.json"), JSON.stringify({ port: 10977, providers: {}, defaultProvider: "openai" }));
  rmSync(join(ocx, "service-api-token"));
  expect(run(`await require("./src/codex/inject").injectCodexConfig(10977, {}); dieAfter(${JSON.stringify(name)}); require("./src/codex/inject").restoreNativeCodex();`).signal).toBe("SIGKILL");
  expect(connectLinked("codex")).toMatchObject({ message: null, reason: null });
  expect(run("await attempt(() => disconnectClient({}, offline));").out).toMatchObject({ ok: true, reason: null });
  expect(text("config.toml")).toBe(ORIGINAL);
});

test.each([["claude", false], ["claude", true], ["codex", true]] as const)("ocx connect for %s while a restore is unclear never writes the catalog (--no-sync: %s)", (client, noSync) => {
  writeFileSync(join(ocx, "config.json"), JSON.stringify({ port: 10977, providers: {}, defaultProvider: "openai" }));
  rmSync(join(ocx, "service-api-token"));
  expect(run('await require("./src/codex/inject").injectCodexConfig(10977, {}); dieAfter("config.toml"); require("./src/codex/inject").restoreNativeCodex();').signal).toBe("SIGKILL");
  const before = [text("config.toml"), text("opencodex.config.toml"), text("opencodex-journal.json"), text("opencodex-restore.json")];
  const out = connectLinked(client, noSync);
  expect(out).toMatchObject({ message: expect.stringContaining("Nothing is changed automatically"), seen: noSync ? [] : [CATALOG] });
  expect(text("opencodex-catalog.json")).toBe(CATALOG);
  expect([text("config.toml"), text("opencodex.config.toml"), text("opencodex-journal.json"), text("opencodex-restore.json")]).toEqual(before);
});

test.each([["opencodex-restore.json", JSON.stringify({ version: 2 })], ["opencodex-change.json", "{ damaged"]])("connecting without Codex is refused while nobody can judge %s, before anything is written or asked", (name, evidence) => {
  const configPath = join(ocx, "config.json"), standalone = JSON.stringify({ port: 10977, providers: {}, defaultProvider: "openai" });
  writeFileSync(configPath, standalone);
  rmSync(join(ocx, "service-api-token"));
  writeFileSync(join(codex, name), evidence);
  const { out } = run(`
    let requests = 0, message = null;
    try {
      await require("./src/client/connect").connectClient({ serverUrl: "https://home.example.test", selectedClients: ["claude"], managementTransport: "direct", noSync: true,
        credential: { kind: "admin", value: new TextEncoder().encode("fixture") } }, { ...deps, fetchImpl: async () => { requests++; throw new Error("offline"); } });
    } catch (error) { message = error.message; }
    print({ requests, message });
  `);
  expect(out).toMatchObject({ requests: 0, message: expect.stringContaining("--set-aside-interrupted") });
  expect([text("opencodex-catalog.json"), text(name), readFileSync(configPath, "utf8")]).toEqual([CATALOG, evidence, standalone]);
});
