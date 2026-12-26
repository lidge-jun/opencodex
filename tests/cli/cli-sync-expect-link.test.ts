/**
 * #7694: ocx sync --expect-link / --expect-hub-key. A caller that names the Home (or hub key) it
 * expects gets exactly today's connected sync when that identity holds under the lock that selects
 * the path, and otherwise a distinct refusal that wrote nothing and never fell back to the local
 * providers. Every case is in-process and deterministic: config fixtures are written directly, the
 * Home catalog is a stubbed fetch, and both client locks live in the per-test directory.
 */
// First: CODEX_HOME must be a temp directory before src/codex/paths resolves DEFAULT_CATALOG_PATH,
// which the shared setup below writes with raw fs calls (tests/helpers/codex-home-sandbox.ts).
import { assertCodexHomeOwned } from "../helpers/codex-home-sandbox";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { dispatchCommand, type CliDispatchDeps } from "../../src/cli/dispatch";
import * as connectApi from "../../src/client/connect";
import { handleMachineApi } from "../../src/client/machine-api";
import { markClientConnectPending } from "../../src/client/state";
import { withClientLifecycle } from "../../src/client/lifecycle-lock";
import { prepareConfigMutationDatabasePathForWrite } from "../../src/config/mutation-lock";
import * as restartScope from "../../src/cli/restart-scope";
import * as shimAutoRestore from "../../src/cli/codex-shim-autorestore";
import { runCli } from "../../src/cli/root";
import * as codexSync from "../../src/codex/sync";
import { DEFAULT_CATALOG_PATH } from "../../src/codex/paths";
import { serviceApiTokenFingerprint } from "../../src/lib/service-secrets";
import type { OcxClientConnectionConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import * as applyRestart from "../../src/cli/link-apply-restart";
import { classifySyncResult } from "../../src/cli/sync-fanout";
import { readClientConnectionState } from "../../src/client/state";

const KEY = `ocx_data_${"e".repeat(40)}`;
const LINK_ID = "lnk_0123456789abcdef";
const OTHER_LINK_ID = "lnk_fedcba9876543210";
const HUB_KEY_ID = "hub-key-7694";
const TUNNEL = 23461;
const SENTINEL_CATALOG = JSON.stringify({ models: [{ slug: "sentinel-local-model" }] });
const HOME_CATALOG = JSON.stringify({ models: [] });
const realSyncConnectedClient = connectApi.syncConnectedClient;
// Refuse to load unless the catalog resolves into a Codex home this process owns (proven by path).
assertCodexHomeOwned(dirname(DEFAULT_CATALOG_PATH));

let root = "";
let previousHome: string | undefined;
let previousExitCode: typeof process.exitCode;
let priorCatalog: string | null = null;

type Shape = { transport: "link" | "hub"; linkId?: string; apiKeyId?: string; pending?: boolean };
type SyncOptions = Parameters<typeof connectApi.syncConnectedClient>[0];

function clientBlock(shape: Shape): Record<string, unknown> {
  const link = shape.transport === "link";
  return {
    serverUrl: link ? `http://127.0.0.1:${TUNNEL}` : "https://hub.example.test",
    managementUrl: link ? `http://127.0.0.1:${TUNNEL}` : "https://hub.example.test",
    managementTransport: "direct",
    ...(link ? { transport: "link", link: { tunnelPort: TUNNEL, linkId: shape.linkId ?? LINK_ID } } : {}),
    // Claude only: the connected sync then skips the Codex injection, so the real path runs end
    // to end without touching the sandboxed Codex config.
    selectedClients: ["claude"],
    tokenEnv: "OPENCODEX_API_AUTH_TOKEN",
    apiKeyId: shape.apiKeyId ?? HUB_KEY_ID,
    tokenFingerprint: serviceApiTokenFingerprint(KEY),
    protocolVersion: 1,
    connectedAt: "2026-10-01T00:00:00.000Z",
    ...(shape.pending ? {
      pendingOperation: {
        kind: "rotate",
        rotationId: "rot-7694",
        newKeyIssuedAt: "2026-10-02T00:00:00.000Z",
        oldKeyBackupPath: join(root, "service-api-token.prev"),
      },
    } : {}),
  };
}

function writeClient(shape: Shape): void {
  writeFileSync(join(root, "config.json"), JSON.stringify({
    port: 10100, providers: {}, defaultProvider: "openai", runtimeRole: "client", client: clientBlock(shape),
  }));
  writeFileSync(join(root, "service-api-token"), `${KEY}\n`, { mode: 0o600 });
}

function writeStandalone(): void {
  writeFileSync(join(root, "config.json"), JSON.stringify({ port: 10100, providers: {}, defaultProvider: "openai" }));
}

function homeCatalogFetch(seen: string[], during?: () => void): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    seen.push(String(input));
    during?.();
    return new Response(HOME_CATALOG, { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

/** Real dependencies except the network, the Codex runtime probe and the user-wide lock path. */
function isolatedDeps(seen: string[], during?: () => void) {
  return {
    fetchImpl: homeCatalogFetch(seen, during),
    catalogCompatibility: { supportedEfforts: () => new Set(["low", "medium", "high"]) },
    lifecycleLockDeps: { lockPath: join(root, "locks", "client-lifecycle.sqlite") },
  };
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  previousExitCode = process.exitCode;
  root = mkdtempSync(join(tmpdir(), "ocx-sync-expect-link-"));
  process.env.OPENCODEX_HOME = root;
  priorCatalog = existsSync(DEFAULT_CATALOG_PATH) ? readFileSync(DEFAULT_CATALOG_PATH, "utf8") : null;
  mkdirSync(dirname(DEFAULT_CATALOG_PATH), { recursive: true });
  writeFileSync(DEFAULT_CATALOG_PATH, SENTINEL_CATALOG);
});

afterEach(() => {
  if (priorCatalog === null) rmSync(DEFAULT_CATALOG_PATH, { force: true });
  else writeFileSync(DEFAULT_CATALOG_PATH, priorCatalog);
  process.exitCode = previousExitCode;
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (root) removeTreeWithRetry(root);
});

describe("syncConnectedClient checks the expected identity under its own lock", () => {
  test.each([
    ["a matching link", { transport: "link" } as Shape, { kind: "link", linkId: LINK_ID }, `http://127.0.0.1:${TUNNEL}/v1/catalog`],
    ["a matching hub key", { transport: "hub" } as Shape, { kind: "hub", apiKeyId: HUB_KEY_ID }, "https://hub.example.test/v1/catalog"],
  ] as const)("%s runs today's connected sync", async (_name, shape, expectation, catalogUrl) => {
    writeClient(shape);
    const seen: string[] = [];
    const result = await connectApi.syncConnectedClient({ expect: expectation } as SyncOptions, isolatedDeps(seen));
    expect(seen).toEqual([catalogUrl]);
    expect(result.catalogWritten).toBe(true);
    expect(result.connection.apiKeyId).toBe(HUB_KEY_ID);
    expect(readFileSync(DEFAULT_CATALOG_PATH, "utf8")).toBe(HOME_CATALOG);
  });

  test.each([
    ["another link", { transport: "link", linkId: OTHER_LINK_ID } as Shape, { kind: "link", linkId: LINK_ID }, "child_link_mismatch", "other_link"],
    ["a hub client asked for a link", { transport: "hub" } as Shape, { kind: "link", linkId: LINK_ID }, "child_link_mismatch", "hub_client"],
    ["a pending key rotation", { transport: "link", pending: true } as Shape, { kind: "link", linkId: LINK_ID }, "child_link_mismatch", "pending_operation"],
    ["a link client asked for a hub key", { transport: "link" } as Shape, { kind: "hub", apiKeyId: HUB_KEY_ID }, "hub_client_mismatch", "link_client"],
    ["another hub key", { transport: "hub", apiKeyId: "hub-key-other" } as Shape, { kind: "hub", apiKeyId: HUB_KEY_ID }, "hub_client_mismatch", "other_key"],
  ] as const)("%s is refused before any request or write", async (_name, shape, expectation, phase, reason) => {
    writeClient(shape);
    const configBefore = readFileSync(join(root, "config.json"), "utf8");
    const seen: string[] = [];
    await expect(connectApi.syncConnectedClient({ expect: expectation } as SyncOptions, isolatedDeps(seen)))
      .rejects.toMatchObject({ phase, reason });
    expect(seen).toEqual([]);
    expect(readFileSync(join(root, "config.json"), "utf8")).toBe(configBefore);
    expect(readFileSync(DEFAULT_CATALOG_PATH, "utf8")).toBe(SENTINEL_CATALOG);
  });

  test("a disconnected machine is refused, and a connect in flight is named as pending", async () => {
    writeStandalone();
    const link = { expect: { kind: "link", linkId: LINK_ID } } as SyncOptions;
    await expect(connectApi.syncConnectedClient(link, isolatedDeps([])))
      .rejects.toMatchObject({ phase: "child_link_mismatch", reason: "disconnected" });
    markClientConnectPending(serviceApiTokenFingerprint(KEY));
    await expect(connectApi.syncConnectedClient(link, isolatedDeps([])))
      .rejects.toMatchObject({ phase: "child_link_mismatch", reason: "pending_operation" });
    writeFileSync(join(root, "client-connect-pending"), "not a fingerprint");
    await expect(connectApi.syncConnectedClient(link, isolatedDeps([])))
      .rejects.toMatchObject({ phase: "child_link_mismatch", reason: "invalid_state" });
    expect(readFileSync(DEFAULT_CATALOG_PATH, "utf8")).toBe(SENTINEL_CATALOG);
  });

  test("a relink while the Home catalog is read fails the write as before and keeps the catalog", async () => {
    writeClient({ transport: "link" });
    const seen: string[] = [];
    const relink = () => writeClient({ transport: "link", linkId: OTHER_LINK_ID });
    await expect(connectApi.syncConnectedClient(
      { expect: { kind: "link", linkId: LINK_ID } } as SyncOptions,
      isolatedDeps(seen, relink),
    )).rejects.toThrow("client_connection_changed");
    expect(seen).toHaveLength(1);
    expect(readFileSync(DEFAULT_CATALOG_PATH, "utf8")).toBe(SENTINEL_CATALOG);
  });

  test("the classifier names an unfinished disconnect and an unreadable config", async () => {
    const { classifyClientSyncExpectation } = await import("../../src/client/sync-expectation");
    const link = { kind: "link", linkId: LINK_ID } as const;
    const connected = { kind: "connected", value: clientBlock({ transport: "link" }) as unknown as OcxClientConnectionConfig } as const;
    expect(classifyClientSyncExpectation({ kind: "invalid", reason: "x" }, { kind: "absent" }, link)).toBe("invalid_state");
    expect(classifyClientSyncExpectation({ kind: "mismatched", reason: "x" }, { kind: "absent" }, link)).toBe("invalid_state");
    expect(classifyClientSyncExpectation(connected, { kind: "unsafe" }, link)).toBe("disconnect_pending");
    expect(classifyClientSyncExpectation(connected, { kind: "valid", value: { phase: "prepared" } }, link)).toBe("disconnect_pending");
    expect(classifyClientSyncExpectation(connected, { kind: "valid", value: { phase: "complete" } }, link)).toBeNull();
    // A connect only starts from a disconnected machine, so a marker beside a connection is not one.
    expect(classifyClientSyncExpectation(connected, { kind: "absent" }, link, "present")).toBeNull();
  });
});

describe("ocx sync --expect-link / --expect-hub-key", () => {
  test.each(["desktop", "service"] as const)("a %s supervised Child sync succeeds and its Home accepts the JSON", async supervisor => {
    writeClient({ transport: "link" });
    const current = readClientConnectionState();
    if (current.kind !== "connected") throw new Error("fixture must be connected");
    const appliedAt = "2026-10-21T01:00:00.000Z";
    const record = { linkId: LINK_ID, fetchedAt: appliedAt, appliedAt, document: {
      version: 1 as const, home: { name: "fixture", version: "2.97.0" },
      settings: { fastMode: true, multiAgentMode: "v1" as const, webSearchSidecarEnabled: false, subagentDefaults: null },
    } };
    const realRestart = applyRestart.restartRuntimeAfterApply;
    const restart = spyOn(applyRestart, "restartRuntimeAfterApply").mockImplementation((entry, deps) => realRestart(entry, {
      ...deps, findLive: async () => ({ pid: 5151, port: 23499, hostname: "127.0.0.1", source: "runtime", role: "client" }), readStartedAt: async () => 0,
    }));
    const connected = spyOn(connectApi, "syncConnectedClient").mockResolvedValue({ catalogWritten: false, cacheSynced: false, injected: true, stale: false, connection: current.value, appliedRecord: record });
    const shim = spyOn(shimAutoRestore, "runCodexShimAutoRestoreAsync").mockResolvedValue(undefined);
    const output: string[] = [], errors: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...parts) => { output.push(parts.map(String).join(" ")); });
    const error = spyOn(console, "error").mockImplementation((...parts) => { errors.push(parts.map(String).join(" ")); });
    try {
      process.exitCode = 0;
      const args = ["sync", "--expect-link", LINK_ID, "--json"];
      const deps = { args, handleProxyRestart: async (_start: unknown, onSupervised: (value: typeof supervisor) => void) => { onSupervised(supervisor); return false; },
        handleRestartStartWhenStopped: async () => { throw new Error("must not start a runtime"); } } as unknown as CliDispatchDeps;
      const code = await dispatchCommand({ kind: "command", command: "sync", args }, deps);
      expect(code).toBe(0);
      expect(errors).toContain(supervisor === "desktop"
        ? "Client runtime restart deferred; the settings take effect when OpenCodex Desktop restarts it. Use Quit in the OpenCodex tray menu, then reopen OpenCodex."
        : "Client runtime restart deferred; the settings take effect when the background service restarts it. Run `ocx service restart`.");
      expect(JSON.parse(output.at(-1)!)).toEqual({ schema: "ocx.sync.fanout/1", home: { state: "synced", exit: 0 }, fanout: { state: "not-applicable", reason: null }, children: [] });
      expect(classifySyncResult({ code, stdout: `ocx-fanout:stdout-begin\n${output.at(-1)}`, stderr: "ocx-fanout:selected:2.97.0\n" })).toEqual({ state: "synced", reason: null });
      process.exitCode = 1;
      expect(await dispatchCommand({ kind: "command", command: "sync", args }, deps)).toBe(1);
    } finally {
      process.exitCode = 0;
      restart.mockRestore(); connected.mockRestore(); shim.mockRestore(); log.mockRestore(); error.mockRestore();
    }
  });
  // Review round 2: a sync whose Codex journal handover failed must not report a clean success,
  // because a later supervised restart would restore native routing again.
  test("a sync whose journal handover failed exits 1 and says to sync again", async () => {
    writeClient({ transport: "hub" });
    const current = readClientConnectionState();
    if (current.kind !== "connected") throw new Error("fixture must be connected");
    const connected = spyOn(connectApi, "syncConnectedClient").mockResolvedValue({ catalogWritten: false, cacheSynced: false, injected: true, stale: false, connection: current.value, journalHandoverFailed: true });
    const shim = spyOn(shimAutoRestore, "runCodexShimAutoRestoreAsync").mockResolvedValue(undefined);
    const errors: string[] = [];
    const log = spyOn(console, "log").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation((...parts) => { errors.push(parts.map(String).join(" ")); });
    try {
      process.exitCode = 0;
      const args = ["sync"];
      const code = await dispatchCommand({ kind: "command", command: "sync", args }, { args } as unknown as CliDispatchDeps);
      expect(code).toBe(1);
      expect(errors.join("\n")).toContain("Codex journal could not be handed to this connection");
      expect(errors.join("\n")).toContain("Run 'ocx sync' again");
    } finally {
      process.exitCode = 0;
      connected.mockRestore(); shim.mockRestore(); log.mockRestore(); error.mockRestore();
    }
  });

  // Final review: a failed handover must not be followed by the automatic post-apply restart,
  // which on a Child with an earlier connection's journal would undo the routing just applied.
  test("a failed journal handover skips the post-apply runtime restart", async () => {
    writeClient({ transport: "link" });
    const current = readClientConnectionState();
    if (current.kind !== "connected") throw new Error("fixture must be connected");
    const appliedAt = "2026-10-21T01:00:00.000Z";
    const record = { linkId: LINK_ID, fetchedAt: appliedAt, appliedAt, document: {
      version: 1 as const, home: { name: "fixture", version: "2.97.0" },
      settings: { fastMode: true, multiAgentMode: "v1" as const, webSearchSidecarEnabled: false, subagentDefaults: null },
    } };
    const restart = spyOn(applyRestart, "restartRuntimeAfterApply").mockResolvedValue({ kind: "restarted" });
    const connected = spyOn(connectApi, "syncConnectedClient").mockResolvedValue({ catalogWritten: false, cacheSynced: false, injected: true, stale: false, connection: current.value, appliedRecord: record, journalHandoverFailed: true });
    const shim = spyOn(shimAutoRestore, "runCodexShimAutoRestoreAsync").mockResolvedValue(undefined);
    const errors: string[] = [];
    const log = spyOn(console, "log").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation((...parts) => { errors.push(parts.map(String).join(" ")); });
    try {
      process.exitCode = 0;
      const args = ["sync"];
      const code = await dispatchCommand({ kind: "command", command: "sync", args }, { args } as unknown as CliDispatchDeps);
      expect(code).toBe(1);
      expect(restart).not.toHaveBeenCalled();
      expect(errors.join("\n")).toContain("the client runtime was not restarted");
    } finally {
      process.exitCode = 0;
      restart.mockRestore(); connected.mockRestore(); shim.mockRestore(); log.mockRestore(); error.mockRestore();
    }
  });

  async function runSync(args: string[]) {
    let discoveries = 0;
    const errors: string[] = [];
    const connectedCalls: unknown[] = [];
    const localSync = spyOn(codexSync, "syncModelsToCodex").mockImplementation(async () => {
      throw new Error("local fallback must not run");
    });
    // The real connected sync, with its user-wide lock moved into this test's directory.
    const connected = spyOn(connectApi, "syncConnectedClient").mockImplementation(async options => {
      connectedCalls.push(options);
      return realSyncConnectedClient(options, isolatedDeps([]));
    });
    // Never reach a real restart: on an unfixed tree a stray restart flag would end the Codex
    // app-servers and desktop app of whoever runs this file.
    const restarts = spyOn(restartScope, "handleRestartScopeAfterWrite").mockImplementation(async () => ({}));
    const shimRepairs = spyOn(shimAutoRestore, "runCodexShimAutoRestoreAsync").mockResolvedValue(undefined);
    const error = spyOn(console, "error").mockImplementation((...parts: unknown[]) => { errors.push(parts.map(String).join(" ")); });
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const deps = {
        args,
        findLiveProxy: async () => { discoveries += 1; return null; },
        handleProxyRestart: async () => { throw new Error("runtime restart must not run"); },
        handleRestartStartWhenStopped: async () => { throw new Error("runtime restart must not run"); },
      } as unknown as CliDispatchDeps;
      const code = await dispatchCommand({ kind: "command", command: "sync", args }, deps);
      return {
        code, discoveries, errors, connectedCalls,
        localSyncCalls: localSync.mock.calls.length, shimRepairs: shimRepairs.mock.calls.length,
      };
    } finally {
      localSync.mockRestore(); connected.mockRestore(); restarts.mockRestore(); shimRepairs.mockRestore();
      error.mockRestore(); log.mockRestore();
    }
  }

  function lastJson(errors: string[]): Record<string, unknown> {
    return JSON.parse(errors.at(-1) ?? "null") as Record<string, unknown>;
  }

  test("a disconnected machine exits 5 with a machine-readable phase and no local fallback", async () => {
    writeStandalone();
    const run = await runSync(["sync", "--expect-link", LINK_ID]);
    expect(run.code).toBe(5);
    expect(run.localSyncCalls).toBe(0);
    expect(run.discoveries).toBe(0);
    expect(run.shimRepairs).toBe(0);
    expect(lastJson(run.errors)).toEqual({ phase: "child_link_mismatch", reason: "disconnected" });
    expect(readFileSync(DEFAULT_CATALOG_PATH, "utf8")).toBe(SENTINEL_CATALOG);
  });

  test("a hub client asked for a link and another link are refused the same way", async () => {
    writeClient({ transport: "hub" });
    const hub = await runSync(["sync", "--expect-link", LINK_ID]);
    expect(hub.code).toBe(5);
    expect(lastJson(hub.errors)).toEqual({ phase: "child_link_mismatch", reason: "hub_client" });
    writeClient({ transport: "link", linkId: OTHER_LINK_ID });
    const other = await runSync(["sync", `--expect-link=${LINK_ID}`]);
    expect(other.code).toBe(5);
    expect(lastJson(other.errors)).toEqual({ phase: "child_link_mismatch", reason: "other_link" });
    expect(hub.localSyncCalls + other.localSyncCalls).toBe(0);
    expect(hub.shimRepairs + other.shimRepairs).toBe(0);
    expect(readFileSync(DEFAULT_CATALOG_PATH, "utf8")).toBe(SENTINEL_CATALOG);
  });

  test("an unreadable client config is a mismatch under the expectation, not the generic exit 1", async () => {
    writeFileSync(join(root, "config.json"), JSON.stringify({
      port: 10100, providers: {}, defaultProvider: "openai", runtimeRole: "client", client: { apiKeyId: "half-present" },
    }));
    const run = await runSync(["sync", "--expect-link", LINK_ID]);
    expect(run.code).toBe(5);
    expect(lastJson(run.errors)).toEqual({ phase: "child_link_mismatch", reason: "invalid_state" });
    expect(run.localSyncCalls).toBe(0);
  });

  test("--expect-hub-key refuses a link Child and a disconnected machine", async () => {
    writeClient({ transport: "link" });
    const link = await runSync(["sync", "--expect-hub-key", HUB_KEY_ID]);
    expect(link.code).toBe(5);
    expect(lastJson(link.errors)).toEqual({ phase: "hub_client_mismatch", reason: "link_client" });
    writeStandalone();
    const none = await runSync(["sync", "--expect-hub-key", HUB_KEY_ID]);
    expect(none.code).toBe(5);
    expect(lastJson(none.errors)).toEqual({ phase: "hub_client_mismatch", reason: "disconnected" });
    expect(link.localSyncCalls + none.localSyncCalls).toBe(0);
  });

  test.each([
    ["link", { transport: "link" } as Shape, ["sync", "--expect-link", LINK_ID], { kind: "link", linkId: LINK_ID }],
    ["hub", { transport: "hub" } as Shape, ["sync", "--expect-hub-key", HUB_KEY_ID], { kind: "hub", apiKeyId: HUB_KEY_ID }],
  ] as const)("a matching %s runs the real connected sync with the expectation attached", async (_name, shape, args, expectation) => {
    writeClient(shape);
    const run = await runSync([...args]);
    expect(run.code).toBe(0);
    expect(run.localSyncCalls).toBe(0);
    expect(run.discoveries).toBe(0);
    // The root skipped the shim repair for a pinned sync; it runs once the identity held.
    expect(run.shimRepairs).toBe(1);
    expect(run.connectedCalls).toEqual([{ restartCodex: false, expect: expectation }]);
    expect(readFileSync(DEFAULT_CATALOG_PATH, "utf8")).toBe(HOME_CATALOG);
  });

  test("pinned sync forwards conflict permission only for the explicitly named client", async () => {
    writeClient({ transport: "link" });
    const run = await runSync(["sync", "--expect-link", LINK_ID, "--overwrite-conflict", "--overwrite-client", "aside"]);
    expect(run.code).toBe(0);
    expect(run.connectedCalls).toEqual([{ restartCodex: false, expect: { kind: "link", linkId: LINK_ID },
      overwriteConflict: true, overwriteClient: "aside" }]);
  });

  test("a real link connect paused at its readiness read makes a pinned sync a pending refusal", async () => {
    writeStandalone();
    const configBefore = readFileSync(join(root, "config.json"), "utf8");
    let reached!: () => void;
    const atReadiness = new Promise<void>(resolve => { reached = resolve; });
    let release!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; });
    const home = `http://127.0.0.1:${TUNNEL}`;
    // The connect holds the apply lock from its first lock through its network reads.
    const connecting = connectApi.connectClient({
      serverUrl: home, managementUrl: home, managementTransport: "direct", transport: "link",
      link: { tunnelPort: TUNNEL, linkId: LINK_ID },
      credential: { kind: "link", apiKeyId: HUB_KEY_ID, key: KEY },
      selectedClients: ["claude"], noSync: true,
    } as Parameters<typeof connectApi.connectClient>[0], {
      fetchImpl: (async () => {
        reached();
        await released;
        return Response.json({
          service: "opencodex", version: "0.0.0", uptime: 1, pid: 1, port: TUNNEL,
          status: "pending", protocol: 1, minimumClientProtocol: 1, managementUrl: home,
        }, { status: 503 });
      }) as typeof fetch,
      lifecycleLockDeps: isolatedDeps([]).lifecycleLockDeps,
    });
    const settled = connecting.then(() => "connected", (error: Error) => error.message);
    await atReadiness;
    const during = await runSync(["sync", "--expect-link", LINK_ID]);
    expect(during.code).toBe(5);
    expect(lastJson(during.errors)).toEqual({ phase: "child_link_mismatch", reason: "pending_operation" });
    expect(during.localSyncCalls).toBe(0);
    expect(during.discoveries).toBe(0);
    expect(during.shimRepairs).toBe(0);
    expect(readFileSync(DEFAULT_CATALOG_PATH, "utf8")).toBe(SENTINEL_CATALOG);
    release();
    expect(await settled).toContain("hub is not ready");
    // The connect rolled back and released the lock; the same command now reads the real state.
    expect(readFileSync(join(root, "config.json"), "utf8")).toBe(configBefore);
    const after = await runSync(["sync", "--expect-link", LINK_ID]);
    expect(after.code).toBe(5);
    expect(lastJson(after.errors)).toEqual({ phase: "child_link_mismatch", reason: "disconnected" });
  });

  test("a held client lifecycle lock refuses even a Child that would match, before its check", async () => {
    writeClient({ transport: "link" });
    const configBefore = readFileSync(join(root, "config.json"), "utf8");
    const run = await withClientLifecycle(
      () => runSync(["sync", "--expect-hub-key", HUB_KEY_ID]).then(async () => runSync(["sync", "--expect-link", LINK_ID])),
      isolatedDeps([]).lifecycleLockDeps,
    );
    expect(run.code).toBe(5);
    expect(lastJson(run.errors)).toEqual({ phase: "child_link_mismatch", reason: "pending_operation" });
    expect(run.connectedCalls).toHaveLength(1);
    expect(run.shimRepairs).toBe(0);
    expect(readFileSync(join(root, "config.json"), "utf8")).toBe(configBefore);
    expect(readFileSync(DEFAULT_CATALOG_PATH, "utf8")).toBe(SENTINEL_CATALOG);
    // Released, the same Child matches and syncs.
    const free = await runSync(["sync", "--expect-link", LINK_ID]);
    expect(free.code).toBe(0);
  });

  test("a config writer holding the config lock is a pending refusal before the check, and itself after it", async () => {
    writeClient({ transport: "link" });
    const configBefore = readFileSync(join(root, "config.json"), "utf8");
    const holder = new Database(prepareConfigMutationDatabasePathForWrite(), { create: true });
    let held = false;
    const hold = () => { holder.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE"); held = true; };
    const free = () => { if (held) holder.exec("ROLLBACK"); held = false; };
    try {
      hold();
      const link = await runSync(["sync", "--expect-link", LINK_ID]);
      const key = await runSync(["sync", "--expect-hub-key", HUB_KEY_ID]);
      expect([link.code, key.code]).toEqual([5, 5]);
      expect(lastJson(link.errors)).toEqual({ phase: "child_link_mismatch", reason: "pending_operation" });
      expect(lastJson(key.errors)).toEqual({ phase: "hub_client_mismatch", reason: "pending_operation" });
      // Without an expectation the same contention stays the ordinary connected-sync failure.
      const plain = await runSync(["sync"]);
      expect(plain.code).toBe(1);
      expect(plain.errors.join("\n")).not.toContain("pending_operation");
      expect(link.localSyncCalls + key.localSyncCalls + plain.localSyncCalls).toBe(0);
      free();
      expect(readFileSync(join(root, "config.json"), "utf8")).toBe(configBefore);
      expect(readFileSync(DEFAULT_CATALOG_PATH, "utf8")).toBe(SENTINEL_CATALOG);

      // Taken only after the check passed (during the Home catalog read), contention is a real
      // failure of a sync that already knew its connection: exit 1, no refusal phase.
      const connected = spyOn(connectApi, "syncConnectedClient").mockImplementation(async options =>
        realSyncConnectedClient(options, isolatedDeps([], hold)));
      const lateErrors: string[] = [];
      const error = spyOn(console, "error").mockImplementation((...parts: unknown[]) => { lateErrors.push(parts.map(String).join(" ")); });
      try {
        const late = await dispatchCommand({ kind: "command", command: "sync", args: ["sync", "--expect-link", LINK_ID] }, {
          args: ["sync", "--expect-link", LINK_ID], findLiveProxy: async () => null,
        } as unknown as CliDispatchDeps);
        expect(late).toBe(1);
        expect(held).toBe(true);
        expect(lateErrors.join("\n")).toContain("Config mutation already in progress");
        expect(lateErrors.join("\n")).not.toContain("pending_operation");
      } finally {
        connected.mockRestore(); error.mockRestore();
        free();
      }
      expect(readFileSync(DEFAULT_CATALOG_PATH, "utf8")).toBe(SENTINEL_CATALOG);
    } finally {
      free();
      holder.close();
    }
  });

  test.each([
    [["sync", "--expect-link"]],
    [["sync", "--expect-link", "not-a-link-id"]],
    [["sync", "--expect-link", LINK_ID, "--expect-link", LINK_ID]],
    [["sync", "--expect-link", LINK_ID, "--expect-hub-key", HUB_KEY_ID]],
    [["sync", "--expect-hub-key", "   "]],
    [["sync", "--expect-hub-key", "--not-a-value"]],
  ])("usage error %p exits 2 before reading any state", async args => {
    writeClient({ transport: "link" });
    const run = await runSync(args);
    expect(run.code).toBe(2);
    expect(run.connectedCalls).toEqual([]);
    expect(run.localSyncCalls).toBe(0);
    expect(run.discoveries).toBe(0);
    expect(run.shimRepairs).toBe(0);
  });
});

describe("the CLI root leaves sync to its own guard", () => {
  test("the shim preflight skips sync until the mutex is acquired", () => {
    const skips = shimAutoRestore.skipsCodexShimAutoRestore;
    expect(skips("sync", ["sync", "--expect-link", LINK_ID])).toBe(true);
    expect(skips("sync", ["sync", `--expect-hub-key=${HUB_KEY_ID}`])).toBe(true);
    expect(skips("sync", ["sync"])).toBe(true);
    expect(skips("sync", ["sync", "--expect-linked"])).toBe(true);
  });

  test("a malformed pinned sync exits 2 at the root, before any preflight", async () => {
    const exits: unknown[] = [];
    const exit = spyOn(process, "exit").mockImplementation(((code?: number) => {
      exits.push(code);
      throw new Error("process.exit");
    }) as typeof process.exit);
    const error = spyOn(console, "error").mockImplementation(() => {});
    const preflight = spyOn(shimAutoRestore, "maybeAutoRestoreCodexShimAsync");
    try {
      await expect(runCli(["sync", "--expect-link", "not-a-link-id"])).rejects.toThrow("process.exit");
      expect(exits).toEqual([2]);
      expect(preflight).not.toHaveBeenCalled();
      // Control: the spy does see the root preflight, which a valid pinned sync reaches and skips.
      const head = await runCli(["sync", "--expect-link", LINK_ID]);
      expect(head.kind).toBe("command");
      expect(preflight).toHaveBeenCalledTimes(1);
      expect(exits).toEqual([2]);
    } finally {
      exit.mockRestore(); error.mockRestore(); preflight.mockRestore();
    }
  });
});

test("the machine sync route does not return the saved connection", async () => {
  const connection = clientBlock({ transport: "hub" }) as unknown as OcxClientConnectionConfig;
  const response = await handleMachineApi(
    new Request("http://127.0.0.1/api/machine/sync", { method: "POST", body: "{}", headers: { "content-type": "application/json" } }),
    new URL("http://127.0.0.1/api/machine/sync"),
    connection,
    {
      sync: async () => ({ catalogWritten: true, cacheSynced: true, injected: false, stale: false, connection }),
      disconnect: async () => { throw new Error("unused"); },
      scheduleStandaloneRecycle: () => {},
    },
  );
  expect(await response?.json()).toEqual({ success: true, catalogWritten: true, cacheSynced: true, injected: false, stale: false });
});

// Review round 3: the machine API must not call a sync complete when its journal handover failed.
test("the machine sync route reports a failed journal handover as not complete", async () => {
  const connection = clientBlock({ transport: "hub" }) as unknown as OcxClientConnectionConfig;
  const response = await handleMachineApi(
    new Request("http://127.0.0.1/api/machine/sync", { method: "POST", body: "{}", headers: { "content-type": "application/json" } }),
    new URL("http://127.0.0.1/api/machine/sync"),
    connection,
    {
      sync: async () => ({ catalogWritten: true, cacheSynced: true, injected: true, stale: false, connection, journalHandoverFailed: true }),
      disconnect: async () => { throw new Error("unused"); },
      scheduleStandaloneRecycle: () => {},
    },
  );
  expect(response?.status).toBe(409);
  expect(await response?.json()).toMatchObject({ success: false, journalHandoverFailed: true });
});

describe("ocx disconnect --expect-link (a Home's revoke)", () => {
  test("may resume its own link's unfinished disconnect, or one whose connection is already cleared", async () => {
    const { classifyDisconnectLinkExpectation } = await import("../../src/client/sync-expectation");
    const value = clientBlock({ transport: "link" }) as unknown as OcxClientConnectionConfig;
    const connected = { kind: "connected", value } as const;
    const owner = { serverUrl: value.serverUrl, apiKeyId: value.apiKeyId, connectedAt: value.connectedAt };
    expect(classifyDisconnectLinkExpectation(connected, { kind: "absent" }, LINK_ID)).toBeNull();
    expect(classifyDisconnectLinkExpectation(connected, { kind: "absent" }, OTHER_LINK_ID)).toBe("other_link");
    // The receipt belongs to this connection, still connected to the expected link: resume it.
    expect(classifyDisconnectLinkExpectation(connected, { kind: "valid", value: { phase: "prepared", owner } }, LINK_ID)).toBeNull();
    // Not for another link, another owner, an unreadable receipt, or a machine no longer connected.
    expect(classifyDisconnectLinkExpectation(connected, { kind: "valid", value: { phase: "prepared", owner } }, OTHER_LINK_ID)).toBe("disconnect_pending");
    expect(classifyDisconnectLinkExpectation(connected, { kind: "valid", value: { phase: "prepared", owner: { ...owner, apiKeyId: "someone-else" } } }, LINK_ID)).toBe("disconnect_pending");
    expect(classifyDisconnectLinkExpectation(connected, { kind: "unsafe" }, LINK_ID)).toBe("disconnect_pending");
    // Once the connection is cleared no link is attached (connect refuses while a disconnect is unfinished), so the
    // leftover cleanup may finish whichever link it was, as a plain disconnect does; not while a connect is pending.
    expect(classifyDisconnectLinkExpectation({ kind: "disconnected" }, { kind: "valid", value: { phase: "clearing_connection", owner } }, LINK_ID)).toBeNull();
    expect(classifyDisconnectLinkExpectation({ kind: "disconnected" }, { kind: "valid", value: { phase: "connection_cleared", owner } }, OTHER_LINK_ID)).toBeNull();
    expect(classifyDisconnectLinkExpectation({ kind: "disconnected" }, { kind: "valid", value: { phase: "connection_cleared", owner } }, LINK_ID, "present")).toBe("disconnect_pending");
    expect(classifyDisconnectLinkExpectation({ kind: "disconnected" }, { kind: "valid", value: { phase: "complete", owner } }, LINK_ID)).toBe("disconnected");
  });

  test("its own link disconnects without running the client-link teardown", async () => {
    writeClient({ transport: "link" });
    const { handleDisconnectCommand } = await import("../../src/cli/connect");
    const teardownModule = await import("../../src/client/link-teardown");
    const teardown = spyOn(teardownModule, "teardownClientLink");
    const errors: string[] = [];
    const errorSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(String(args[0])); });
    const logSpy = spyOn(console, "log").mockImplementation(() => {});
    let exit: number;
    try {
      exit = await handleDisconnectCommand(["--expect-link", LINK_ID, "--keep-catalog", "--json"], {
        linkTeardownDeps: { reapOrphanTunnel: async () => { throw new Error("teardown must not run"); } } as never,
      });
    } finally { errorSpy.mockRestore(); logSpy.mockRestore(); }
    const teardownCalls = teardown.mock.calls.length;
    teardown.mockRestore();
    // No refusal line (a config repair notice from the shared config loader may still appear on stderr).
    expect([exit, errors.filter(line => /refused|child_link_mismatch/.test(line)), teardownCalls]).toEqual([0, [], 0]);
    expect(readClientConnectionState()).toEqual({ kind: "disconnected" });
  });

  test("a client-initiated link (its sidecar names the expected link) is refused with exit 5 before any change", async () => {
    writeClient({ transport: "link" });
    const { writeClientLinkState } = await import("../../src/client/link-state");
    writeClientLinkState({ linkId: LINK_ID, alias: "home", hubHostKeyFingerprint: "SHA256:abcdefghijklmnop", peerListenerPort: 18181, tunnelPort: 2200 });
    const before = readClientConnectionState();
    const { handleDisconnectCommand } = await import("../../src/cli/connect");
    const lines: string[] = [];
    const errors = spyOn(console, "error").mockImplementation((...args: unknown[]) => { lines.push(String(args[0])); });
    let exit: number;
    try {
      exit = await handleDisconnectCommand(["--expect-link", LINK_ID, "--keep-catalog"], {
        linkTeardownDeps: { reapOrphanTunnel: async () => { throw new Error("teardown must not run"); } } as never,
      });
    } finally { errors.mockRestore(); }
    expect(exit).toBe(5);
    expect(JSON.parse(lines.at(-1) ?? "null")).toEqual({ phase: "child_link_mismatch", reason: "client_initiated_link" });
    expect(readClientConnectionState()).toEqual(before);
  });

  test("a machine connected to another link refuses with exit 5 and changes nothing", async () => {
    writeClient({ transport: "link" });
    const before = readClientConnectionState();
    const { handleDisconnectCommand } = await import("../../src/cli/connect");
    const lines: string[] = [];
    const errors = spyOn(console, "error").mockImplementation((...args: unknown[]) => { lines.push(String(args[0])); });
    let exit: number;
    try {
      exit = await handleDisconnectCommand(["--expect-link", OTHER_LINK_ID], {
        linkTeardownDeps: { reapOrphanTunnel: async () => { throw new Error("teardown must not run"); } } as never,
      });
    } finally { errors.mockRestore(); }
    expect(exit).toBe(5);
    expect(JSON.parse(lines.at(-1) ?? "null")).toEqual({ phase: "child_link_mismatch", reason: "other_link" });
    expect(readClientConnectionState()).toEqual(before);
  });

  async function refusedDisconnect(argv: string[]): Promise<{ exit: number; last: unknown }> {
    const { handleDisconnectCommand } = await import("../../src/cli/connect");
    const lines: string[] = [];
    const errors = spyOn(console, "error").mockImplementation((...args: unknown[]) => { lines.push(String(args[0])); });
    let exit: number;
    try {
      exit = await handleDisconnectCommand(argv, {
        linkTeardownDeps: { reapOrphanTunnel: async () => { throw new Error("teardown must not run"); } } as never,
      });
    } finally { errors.mockRestore(); }
    let last: unknown = null;
    try { last = JSON.parse(lines.at(-1) ?? "null"); } catch { last = lines.at(-1); }
    return { exit, last };
  }

  test("a lost sidecar whose Child-initiated marker names the link is still refused as client-initiated", async () => {
    writeClient({ transport: "link" });
    const { childLinkMarkerPath } = await import("../../src/client/link-state");
    mkdirSync(dirname(childLinkMarkerPath()), { recursive: true, mode: 0o700 });
    writeFileSync(childLinkMarkerPath(), JSON.stringify({ linkId: LINK_ID }), { mode: 0o600 });
    const before = readClientConnectionState();
    const run = await refusedDisconnect(["--expect-link", LINK_ID, "--keep-catalog"]);
    expect(run).toEqual({ exit: 5, last: { phase: "child_link_mismatch", reason: "client_initiated_link" } });
    expect(readClientConnectionState()).toEqual(before);
  });

  test("an unreadable Child-initiated marker refuses as invalid_state, never as a client-initiated link", async () => {
    writeClient({ transport: "link" });
    const { childLinkMarkerPath } = await import("../../src/client/link-state");
    mkdirSync(dirname(childLinkMarkerPath()), { recursive: true, mode: 0o700 });
    writeFileSync(childLinkMarkerPath(), "{not json", { mode: 0o600 });
    const before = readClientConnectionState();
    const run = await refusedDisconnect(["--expect-link", LINK_ID, "--keep-catalog"]);
    expect(run).toEqual({ exit: 5, last: { phase: "child_link_mismatch", reason: "invalid_state" } });
    expect(readClientConnectionState()).toEqual(before);
  });

  test("an unreadable sidecar beside this link's own unfinished disconnect answers disconnect_pending", async () => {
    writeClient({ transport: "link" });
    const value = clientBlock({ transport: "link" }) as unknown as OcxClientConnectionConfig;
    const { writeDesktopDisconnectReceipt } = await import("../../src/claude/desktop-remote-store");
    const { withClientLifecycleSync } = await import("../../src/client/lifecycle-lock");
    withClientLifecycleSync(held => writeDesktopDisconnectReceipt(held, null, {
      version: 1, owner: { serverUrl: value.serverUrl, apiKeyId: value.apiKeyId, connectedAt: value.connectedAt },
      tokenFingerprint: value.tokenFingerprint, keepCatalog: true, phase: "prepared",
    }));
    const { clientLinkStatePath } = await import("../../src/client/link-state");
    mkdirSync(dirname(clientLinkStatePath()), { recursive: true, mode: 0o700 });
    writeFileSync(clientLinkStatePath(), "{not json", { mode: 0o600 });
    const before = readClientConnectionState();
    const run = await refusedDisconnect(["--expect-link", LINK_ID, "--keep-catalog"]);
    expect(run).toEqual({ exit: 5, last: { phase: "child_link_mismatch", reason: "disconnect_pending" } });
    expect(readClientConnectionState()).toEqual(before);
  });

  test("a disconnected machine with a pending connect still refuses (pending_operation)", async () => {
    writeStandalone();
    markClientConnectPending(serviceApiTokenFingerprint(KEY));
    const run = await refusedDisconnect(["--expect-link", LINK_ID]);
    expect(run.exit).toBe(5);
    expect(run.last).toEqual({ phase: "child_link_mismatch", reason: "pending_operation" });
  });

  test("a bound disconnect resumes this link's own unfinished disconnect while still connected", async () => {
    writeClient({ transport: "link" });
    const value = clientBlock({ transport: "link" }) as unknown as OcxClientConnectionConfig;
    const { writeDesktopDisconnectReceipt, readDesktopDisconnectReceipt } = await import("../../src/claude/desktop-remote-store");
    const { withClientLifecycleSync } = await import("../../src/client/lifecycle-lock");
    withClientLifecycleSync(held => writeDesktopDisconnectReceipt(held, null, {
      version: 1, owner: { serverUrl: value.serverUrl, apiKeyId: value.apiKeyId, connectedAt: value.connectedAt },
      tokenFingerprint: value.tokenFingerprint, keepCatalog: true, phase: "prepared",
    }));
    const { handleDisconnectCommand } = await import("../../src/cli/connect");
    const logs = spyOn(console, "log").mockImplementation(() => {});
    const errs = spyOn(console, "error").mockImplementation(() => {});
    let exit: number;
    try { exit = await handleDisconnectCommand(["--expect-link", LINK_ID, "--keep-catalog"], {}); } finally { logs.mockRestore(); errs.mockRestore(); }
    expect(exit).toBe(0);
    expect(readClientConnectionState()).toEqual({ kind: "disconnected" });
    expect(readDesktopDisconnectReceipt()).toMatchObject({ kind: "valid", value: { phase: "complete" } });
  });

  test("a bound disconnect finishes a disconnect whose connection was already cleared", async () => {
    writeClient({ transport: "link" });
    const store = await import("../../src/claude/desktop-remote-store");
    const { handleDisconnectCommand } = await import("../../src/cli/connect");
    const logs = spyOn(console, "log").mockImplementation(() => {});
    const errs = spyOn(console, "error").mockImplementation(() => {});
    // The first disconnect clears the connection, then its last step fails: the receipt is left unfinished.
    const fail = spyOn(store, "finishRemoteDesktopCleanup").mockImplementation(() => ({ ok: false, changed: false, reason: "unsafe" }));
    let first: number, second: number;
    try {
      first = await handleDisconnectCommand(["--expect-link", LINK_ID, "--keep-catalog"], {});
      fail.mockRestore();
      expect(readClientConnectionState()).toEqual({ kind: "disconnected" });
      expect(store.readDesktopDisconnectReceipt()).toMatchObject({ kind: "valid", value: { phase: "connection_cleared" } });
      second = await handleDisconnectCommand(["--expect-link", LINK_ID, "--keep-catalog"], {});
    } finally { fail.mockRestore(); logs.mockRestore(); errs.mockRestore(); }
    expect(first).not.toBe(0);
    expect(second).toBe(0);
    expect(store.readDesktopDisconnectReceipt()).toMatchObject({ kind: "valid", value: { phase: "complete" } });
  });

  test("--expect-link with --recover-config is a usage error that changes nothing", async () => {
    writeClient({ transport: "link" });
    const before = readClientConnectionState();
    const run = await refusedDisconnect(["--expect-link", LINK_ID, "--recover-config", "--yes"]);
    expect(run.exit).toBe(2);
    expect(readClientConnectionState()).toEqual(before);
  });

  test("a link-bound disconnect of a machine no longer connected leaves the lone native originals alone", async () => {
    writeStandalone();
    const { nativeIntentOriginalsPath } = await import("../../src/client/route-intent-native-originals");
    mkdirSync(dirname(nativeIntentOriginalsPath()), { recursive: true, mode: 0o700 });
    const record = JSON.stringify({ version: 1, fields: { codex: { original: true, published: false } } });
    writeFileSync(nativeIntentOriginalsPath(), record, { mode: 0o600 });
    await expect(connectApi.disconnectClient({ expectLink: LINK_ID })).rejects.toMatchObject({ phase: "child_link_mismatch", reason: "disconnected" });
    expect(readFileSync(nativeIntentOriginalsPath(), "utf8")).toBe(record);
  });
});

describe("optional client route warnings do not fail a synced Child", () => {
  const outcomes = (codex: "current" | "failed") => [
    { client: "codex", outcome: codex },
    { client: "aside", outcome: "failed", message: "Local client could not be reconciled safely" },
    { client: "claude-desktop", outcome: "conflict", message: "Claude Desktop is in first-party mode" },
    { client: "pi", outcome: "not_installed" },
  ];
  async function runWith(args: string[], codex: "current" | "failed", transport: "link" | "hub") {
    writeClient({ transport });
    const current = readClientConnectionState();
    if (current.kind !== "connected") throw new Error("fixture must be connected");
    const connected = spyOn(connectApi, "syncConnectedClient").mockResolvedValue({ catalogWritten: false, cacheSynced: false, injected: true, stale: false,
      connection: current.value, routeIntent: { outcomes: outcomes(codex) } } as unknown as Awaited<ReturnType<typeof connectApi.syncConnectedClient>>);
    const shim = spyOn(shimAutoRestore, "runCodexShimAutoRestoreAsync").mockResolvedValue(undefined);
    const output: string[] = [], errors: string[] = [];
    const log = spyOn(console, "log").mockImplementation((...parts) => { output.push(parts.map(String).join(" ")); });
    const error = spyOn(console, "error").mockImplementation((...parts) => { errors.push(parts.map(String).join(" ")); });
    try {
      process.exitCode = 0;
      const code = await dispatchCommand({ kind: "command", command: "sync", args }, { args } as unknown as CliDispatchDeps);
      return { code, output, errors };
    } finally {
      process.exitCode = 0;
      connected.mockRestore(); shim.mockRestore(); log.mockRestore(); error.mockRestore();
    }
  }

  test("a pinned sync reports optional warnings as partial, exits 0 and marks them for the Home", async () => {
    const { code, output, errors } = await runWith(["sync", "--expect-link", LINK_ID, "--json"], "current", "link");
    expect(code).toBe(0);
    expect(errors).toContain("Route to aside: failed (warning: Local client could not be reconciled safely).");
    expect(errors).toContain("Route to claude-desktop: conflict (warning: Claude Desktop is in first-party mode).");
    expect(errors.some(line => line.includes("pi"))).toBe(false);
    expect(errors.join("\n")).toContain("ocx route to status");
    expect(errors).toContain("ocx-fanout:optional-client-warnings");
    expect(JSON.parse(output.at(-1)!)).toEqual({ schema: "ocx.sync.fanout/1", home: { state: "synced", exit: 0 }, fanout: { state: "not-applicable", reason: null }, children: [] });
    expect(classifySyncResult({ code, stdout: `ocx-fanout:stdout-begin\n${output.at(-1)}`, stderr: ["ocx-fanout:selected:2.97.0", ...errors].join("\n") + "\n" }))
      .toEqual({ state: "synced", reason: "optional-client-warnings" });
  });

  test("a core Codex route failure still fails the pinned sync", async () => {
    const { code, errors } = await runWith(["sync", "--expect-link", LINK_ID, "--json"], "failed", "link");
    expect(code).toBe(1);
    expect(errors).toContain("Route to codex: failed.");
  });

  test("an unpinned connected sync prints the warnings without the Home marker", async () => {
    const { code, errors } = await runWith(["sync"], "current", "hub");
    expect(code).toBe(0);
    expect(errors).toContain("Route to aside: failed (warning: Local client could not be reconciled safely).");
    expect(errors).not.toContain("ocx-fanout:optional-client-warnings");
  });
});

