import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { assertCodexCoordinatorSupported } from "../../src/codex/coordinator-doctor";
import { Database } from "bun:sqlite";
import { chmodSync, cpSync, closeSync, existsSync, ftruncateSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { resolveCodexCoordinatorDatabasePath, resolveEffectiveUserIdentity } from "../../src/codex/user-identity";
import { startServer } from "../../src/server";
import { loadConfig } from "../../src/config";
import { persistCodexAccountSelection } from "../../src/codex/auth-api/account-selection";
import { configSource } from "../../src/config/rebase-provenance";
import { handleSystemSelfCheckRoute, runSelfCheckPipeline, sharedSelfCheck } from "../../src/server/management/system-self-check";
import { configOnDisk, stateStoreReadability } from "../../src/server/management/state-inspection";
import { homeInspectionEnded, inspectHome } from "../../src/server/management/state-inspection-job";
import { openCodexCoordinatorTransaction } from "../../src/codex/transition-state";
import { ApiKeyBudgetStore, ApiKeyBudgetStoreForeignError } from "../../src/server/api-key-budgets/store";
import { UnsafeSqlitePathError } from "../../src/lib/private-sqlite-path";
import type { ManagementContext } from "../../src/server/management/context";
import type { ManagementPrincipal } from "../../src/server/management-auth";
import { isBodyNonPersistable } from "../../src/responses/state/body-policy";
import { poolContinuityRefusalReason } from "../../src/server/workflow-refusal";
import { recordStateManifestAtStartup, writeStateManifest } from "../../src/state/manifest";
import { packageVersion } from "../../src/lib/package-version";
import { acquireSpendLedgerOwner } from "../../src/lib/spend-ledger-owner";
import { sharedSpendLedger } from "../../src/lib/spend-reservation-ledger";
import { managementHeaders } from "../helpers/management-auth";
import { fixturePath, repoPath } from "../helpers/repo-root";
import { createTempHome, type TempHome } from "../helpers/temp-home";

let home: TempHome;
beforeEach(() => { home = createTempHome("ocx-self-check-"); });
afterEach(async () => { await homeInspectionEnded(); await home.removeAfterBackgroundWork(); });

const PATH = "/api/system/self-check";
/** A provider that must never be reached: any send to it would leave this process. */
const LIVE_CONFIG = {
  port: 0, defaultProvider: "paid",
  providers: { paid: { adapter: "openai-chat", baseUrl: "https://paid.example/v1", authMode: "key", apiKey: "sk-self-check-canary", models: ["big"] } },
};

/** Count every fetch of this process that is not the test's own call to the proxy. */
async function withFetchCount<T>(own: string, run: () => Promise<T>): Promise<{ value: T; outbound: string[] }> {
  const real = globalThis.fetch, outbound: string[] = [];
  globalThis.fetch = Object.assign((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const target = input instanceof Request ? input.url : String(input);
    if (!target.startsWith(own)) outbound.push(target);
    return real(input, init);
  }, { preconnect: real.preconnect });
  try { return { value: await run(), outbound }; } finally { globalThis.fetch = real; }
}

describe("POST /api/system/self-check", () => {
  test("rejects a request without management authentication", async () => {
    const server = startServer(0);
    try {
      for (const headers of [{}, { authorization: "Bearer wrong" }, { "x-opencodex-api-key": "ocx_admin_wrong" }] as Record<string, string>[]) {
        const denied = await fetch(new URL(PATH, server.url), { method: "POST", headers });
        expect([401, 403, 503]).toContain(denied.status);
        expect(await denied.text()).not.toContain("pipeline");
      }
    } finally { await server.stop(true); }
  });

  test("streams one request to its last chunk with no send outside this process", async () => {
    writeFileSync(home.path("config.json"), JSON.stringify(LIVE_CONFIG));
    const server = startServer(0);
    try {
      expect(recordStateManifestAtStartup(packageVersion(), () => {})).toMatchObject({ kind: "written", previous: "missing" }); // as "ocx start" does
      const { value: response, outbound } = await withFetchCount(server.url.origin, () =>
        fetch(new URL(PATH, server.url), { method: "POST", headers: managementHeaders() }));
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = await response.json();
      expect(body).toMatchObject({ schema: 1, ok: true, pid: process.pid, version: packageVersion(), engine: "ts",
        config: { source: "file" }, state: { ok: true, unreadable: [], unproven: [], manifestCreated: true }, pipeline: { ok: true } });
      expect(body.pipeline.events).toBeGreaterThan(3);
      expect(outbound).toEqual([]);
      expect(JSON.stringify(body)).not.toContain("canary");
      // A diagnostic is not traffic: it leaves no request row and no usage row.
      const logs = await fetch(new URL("/api/logs", server.url), { headers: managementHeaders() }).then(r => r.text());
      expect(logs).not.toContain("ocx-self-check");
      expect(() => readFileSync(home.path("usage.jsonl"))).toThrow();
    } finally { await server.stop(true); }
  });

  test("answers 404 to GET, and refuses credentials limited to another action", async () => {
    const request = (method: string, principal: ManagementPrincipal | undefined): ManagementContext => {
      const url = new URL(PATH, "http://127.0.0.1");
      return { req: new Request(url, { method }), url, config: LIVE_CONFIG, deps: {}, version: "t", principal } as unknown as ManagementContext;
    };
    expect(await handleSystemSelfCheckRoute(request("GET", "admin-token"))).toBeNull();
    for (const principal of [undefined, "local-read-capability", "system-restart-capability", "hub-relay-read", "opencode-catalog-token"] as const) {
      expect((await handleSystemSelfCheckRoute(request("POST", principal)))?.status).toBe(403);
    }
    expect((await handleSystemSelfCheckRoute(request("POST", "admin-token")))?.status).toBe(200);
  });
});

describe("self-check pipeline", () => {
  const stream = (...lines: string[]) => async () => new Response(lines.map(line => "data: " + line + "\n\n").join(""));
  const delta = '{"type":"response.output_text.delta","delta":"ready"}';
  const done = '{"type":"response.completed","response":{"status":"completed"}}';

  test("a pipeline that never answers is reported at the deadline and aborted", async () => {
    let aborted = false;
    const result = await runSelfCheckPipeline({ deadlineMs: 30, pipeline: (_req, _config, _log, { abortSignal }) => {
      abortSignal.addEventListener("abort", () => { aborted = true; });
      return new Promise<Response>(() => {});
    } });
    expect(result).toMatchObject({ ok: false, code: "timeout" });
    expect(aborted).toBe(true);
  });

  test("a stuck run keeps later callers from starting more", async () => {
    let starts = 0, release = () => {};
    const pipeline = () => { starts++; return new Promise<Response>(resolve => { release = () => resolve(new Response("")); }); };
    const [first, second] = await Promise.all([sharedSelfCheck({ deadlineMs: 20, pipeline }), sharedSelfCheck({ deadlineMs: 20, pipeline })]);
    expect([first, second]).toMatchObject([{ code: "timeout" }, { code: "timeout" }]);
    expect(await sharedSelfCheck({ deadlineMs: 20, pipeline })).toMatchObject({ ok: false, code: "timeout" });
    expect(starts).toBe(1);
    release();
    await Bun.sleep(5);
    expect(await sharedSelfCheck()).toMatchObject({ ok: true });
  });

  test("the request is marked so that no store of request bodies keeps it", async () => {
    let kept: boolean | undefined;
    await runSelfCheckPipeline({ pipeline: async (req, _config, _log, { onRequestBodyParsed }) => {
      const body = await req.json();
      onRequestBodyParsed(body);
      kept = !isBodyNonPersistable(body);
      return new Response("");
    } });
    expect(kept).toBe(false);
  });

  test("a stream that stops before its terminal, or that no provider produced, fails", async () => {
    const callProvider = async (config: Parameters<NonNullable<Parameters<typeof runSelfCheckPipeline>[0]>["pipeline"] & object>[1], path = "/chat/completions") => {
      const provider = Object.values(config.providers)[0] as { baseUrl: string; fetch: typeof fetch };
      await provider.fetch(provider.baseUrl + path);
    };
    const run = (pipeline: ReturnType<typeof stream>, sends = 1, path?: string) => runSelfCheckPipeline({ pipeline: async (_req, config) => {
      for (let send = 0; send < sends; send++) await callProvider(config, path).catch(() => {});
      return pipeline();
    } });
    expect(await run(stream(delta, done, "[DONE]"))).toMatchObject({ ok: true, events: 2 });
    expect(await run(stream(delta, done))).toMatchObject({ ok: false, code: "incomplete_stream" });
    expect(await run(stream(delta, "[DONE]"))).toMatchObject({ ok: false, code: "incomplete_stream" });
    expect(await run(stream(done, "[DONE]"))).toMatchObject({ ok: false, code: "incomplete_stream" });
    expect(await run(stream(delta, done, "[DONE]"), 0)).toMatchObject({ ok: false, code: "unexpected_send" });
    expect(await run(stream(delta, done, "[DONE]"), 2)).toMatchObject({ ok: false, code: "unexpected_send" });
    expect(await run(stream(delta, done, "[DONE]"), 1, "/elsewhere")).toMatchObject({ ok: false, code: "unexpected_send" });
    expect(await run(async () => new Response("{}", { status: 502 }))).toMatchObject({ ok: false, code: "http_status", status: 502 });
    expect(await run(async () => { throw new Error("broken"); })).toMatchObject({ ok: false, code: "internal" });
  });
});

test("the user's spend limit and a damaged ledger do not refuse the self-check, and get no row of it", async () => {
  writeFileSync(home.path("config.json"), JSON.stringify({ ...LIVE_CONFIG, spend: { pool: { maxTokens: 1 } } }));
  // Two damaged records in the middle, as an append after a crash leaves them.
  writeFileSync(home.path("spend-ledger.jsonl"), '{"cut": "sh{"next": 1}\n{"cut": "sh{"next": 1}\n', { mode: 0o600 });
  const server = startServer(0);
  try {
    const ledger = () => readFileSync(home.path("spend-ledger.jsonl"), "utf8");
    const before = ledger();
    expect(poolContinuityRefusalReason()).toBeDefined(); // any other request is refused
    const response = await fetch(new URL(PATH, server.url), { method: "POST", headers: managementHeaders() });
    expect((await response.json()).pipeline).toMatchObject({ ok: true });
    expect(ledger()).toBe(before);
  } finally { await server.stop(true); }
});

test("a pool that has used up its limit does not refuse the self-check", async () => {
  writeFileSync(home.path("config.json"), JSON.stringify({ ...LIVE_CONFIG, spend: { pool: { maxTokens: 5 } } }));
  const server = startServer(0);
  try {
    const ledger = sharedSpendLedger(), scopes = { poolId: "ocx-self-check" };
    expect(ledger.reserve({ sendId: "s1", scopes, inputTokens: 5, outputCeilingTokens: 0 }).reserved).toBe(true);
    expect(ledger.exhausted("pool", scopes.poolId)).toBe(true);
    expect(await runSelfCheckPipeline()).toMatchObject({ ok: true });
  } finally { await server.stop(true); }
});

describe("config and state facts", () => {
  test("an earlier broken file does not mark the defaults of a home whose config is gone", () => {
    writeFileSync(home.path("config.json"), "{ not json");
    expect(configSource(loadConfig())).toBe("fallback");
    unlinkSync(home.path("config.json"));
    expect(configSource(loadConfig())).toBe("default");
  });

  async function sourceAfter(before: string | undefined, whileRunning: string): Promise<string> {
    if (before !== undefined) writeFileSync(home.path("config.json"), before);
    const server = startServer(0);
    try {
      // Another reader in this process loads the path again. The served config stays the one it was.
      writeFileSync(home.path("config.json"), whileRunning);
      loadConfig();
      const response = await fetch(new URL(PATH, server.url), { method: "POST", headers: managementHeaders() });
      return (await response.json()).config.source;
    } finally { await server.stop(true); }
  }

  test("a saved account selection does not make the served defaults a loaded file", () => {
    writeFileSync(home.path("config.json"), "{ not json");
    const served = loadConfig();
    writeFileSync(home.path("config.json"), JSON.stringify(LIVE_CONFIG));
    expect(persistCodexAccountSelection(served, null).status).toBe(200);
    expect(configSource(served)).toBe("fallback");
    expect(configSource(loadConfig())).toBe("file");
  });

  test("defaults in place of an unreadable file stay a fallback after the file is repaired", async () => {
    expect(await sourceAfter("{ not json", JSON.stringify(LIVE_CONFIG))).toBe("fallback");
  });

  test("a file broken while the proxy runs does not make its loaded config a fallback", async () => {
    expect(await sourceAfter(JSON.stringify(LIVE_CONFIG), "{ not json")).toBe("file");
  });

  test("a home that never had a config serves defaults without a fallback", async () => {
    expect(await sourceAfter(undefined, JSON.stringify(LIVE_CONFIG))).toBe("default");
  });

  test("the file on disk is judged as the loader would, whatever is being served", () => {
    const profile = { routingProfiles: { bad: { candidates: [] } } };
    const withProvider = (extra: object) => JSON.stringify({ ...LIVE_CONFIG,
      providers: { ...LIVE_CONFIG.providers, repaired: { adapter: "openai-chat", baseUrl: "https://example.invalid/v1", ...extra } } });
    for (const [text, onDisk] of [
      [JSON.stringify(LIVE_CONFIG), "usable"], ["﻿{}", "usable"], [JSON.stringify({ ...LIVE_CONFIG, ...profile }), "usable"],
      // The loader drops these by themselves, and the diagnosis of the config command does not.
      [withProvider({ aliasTemplate: 42 }), "usable"],
      [JSON.stringify({ ...LIVE_CONFIG, webSearchSidecar: { backend: "openai", anthropicInstance: "bad instance" } }), "usable"],
      ["{ not json", "unusable"], ["[]", "unusable"], ['{"port":"bad"}', "unusable"], ['{"openaiProviderTierVersion":999}', "unusable"],
    ] as const) {
      writeFileSync(home.path("config.json"), text);
      expect([text, configOnDisk()]).toEqual([text, { onDisk, digest: new Bun.CryptoHasher("sha256").update(text).digest("hex") }]);
      expect(readFileSync(home.path("config.json"), "utf8")).toBe(text);
      const loaded = () => { try { return configSource(loadConfig()); } catch { return "refused"; } };
      expect([text, loaded() === "file"]).toEqual([text, onDisk === "usable"]);
    }
    rmSync(home.path("config.json"));
    expect(configOnDisk()).toEqual({ onDisk: "absent" });
    mkdirSync(home.path("config.json"));
    expect(configOnDisk()).toEqual({ onDisk: "unknown" });
  });

  const names = (readManifest?: Parameters<typeof stateStoreReadability>[1]) => stateStoreReadability(undefined, readManifest);

  test("a store in a later format is unreadable, and one its owner rebuilds is not", async () => {
    // Without a manifest nothing says which formats the stores without a version of their own have.
    expect(await names()).toEqual({ unreadable: [], unproven: ["state-manifest"] });
    writeStateManifest({ version: "1.0.0" });
    expect(await names()).toEqual({ unreadable: [], unproven: [] });
    writeFileSync(home.path("auth.json"), "{}");
    expect(await names()).toEqual({ unreadable: [], unproven: [] });

    // The version can follow a large nested member, where only a full read finds it.
    const filler = { entries: { padding: "x".repeat(1024 * 1024) } };
    writeFileSync(home.path("auth.json"), JSON.stringify({ ...filler, version: 99 }));
    writeFileSync(home.path("codex-accounts.json"), JSON.stringify({ ...filler, minReader: 99 }));
    writeFileSync(home.path("responses-state.json"), JSON.stringify({ ...filler, version: 99 }));
    writeFileSync(home.path("api-key-cooldowns.json"), '{"version":99}');
    writeFileSync(home.path("config.json"), '{"openaiProviderTierVersion":999}');
    const manifest = JSON.parse(readFileSync(home.path("state-manifest.json"), "utf8"));
    manifest.stores["usage-ledger"].format = 9;
    // Coordination state is "derived" too, but it is kept, so a later format of it counts.
    manifest.stores["home-lease"].format = 9;
    manifest.stores["routing-history"].format = 99;
    manifest.stores["later-store"] = { format: 2, minReader: 2, kind: "authoritative", rollback: "keep" };
    manifest.stores["later-cache"] = { format: 2, minReader: 2, kind: "derived", rollback: "rebuild" };
    writeFileSync(home.path("state-manifest.json"), JSON.stringify(manifest));
    expect(await names()).toEqual({
      unreadable: ["auth", "codex-accounts", "config", "home-lease", "later-store", "responses-state", "usage-ledger"], unproven: [],
    });
  });

  test("the version inside a retained store counts, also when the manifest does not know of it", async () => {
    writeStateManifest({ version: "1.0.0" });
    const later = { "grok-reset-coupon-ledger.json": { version: 99, operations: {} }, "service-state.json": { minReader: 99 },
      "cc-switch-provider-import-journal.json": { schemaVersion: 99 } };
    for (const [name, document] of Object.entries(later)) writeFileSync(home.path(name), JSON.stringify(document));
    expect(await names()).toEqual({ unreadable: [], unproven: ["cc-switch-import-journal", "grok-reset-coupon-ledger", "service-state"] });
    // Every store its owner writes today passes.
    writeFileSync(home.path("grok-reset-coupon-ledger.json"), JSON.stringify({ version: 2, operations: {} }));
    writeFileSync(home.path("service-state.json"), JSON.stringify({ version: 2 }));
    writeFileSync(home.path("cc-switch-provider-import-journal.json"), JSON.stringify({ schemaVersion: 1 }));
    expect(await names()).toEqual({ unreadable: [], unproven: [] });
  });

  test.skipIf(process.platform === "win32")("an unsafe file beside a budget database that does not exist yet proves nothing", async () => {
    writeStateManifest({ version: "1.0.0" });
    for (const suffix of ["-journal", "-wal", "-shm"]) {
      const sidecar = home.path("api-key-budgets.sqlite" + suffix), target = home.path("elsewhere");
      symlinkSync(target, sidecar);
      expect([suffix, await names()]).toEqual([suffix, { unreadable: [], unproven: ["api-key-budgets"] }]);
      expect([existsSync(target), existsSync(home.path("api-key-budgets.sqlite"))]).toEqual([false, false]);
      unlinkSync(sidecar);
    }
    expect(await names()).toEqual({ unreadable: [], unproven: [] });
  });

  test("a manifest without all its rows, or rebuilt from a damaged one by this process, proves nothing", async () => {
    writeStateManifest({ version: "1.0.0" });
    const manifest = JSON.parse(readFileSync(home.path("state-manifest.json"), "utf8"));
    writeFileSync(home.path("state-manifest.json"), JSON.stringify({ ...manifest, stores: {} }));
    expect(await names()).toEqual({ unreadable: [], unproven: ["state-manifest"] });

    const owner = acquireSpendLedgerOwner();
    try {
      writeFileSync(home.path("state-manifest.json"), "damaged");
      expect(recordStateManifestAtStartup("1.0.0", () => {})).toMatchObject({ kind: "written", previous: "corrupt" });
      expect(await names()).toEqual({ unreadable: [], unproven: ["state-manifest"] });
      // A store that this version is the first to know has no row yet. That is how every update looks
      // that adds one, and no sign of damage.
      const { "usage-ledger": _added, ...older } = manifest.stores;
      writeFileSync(home.path("state-manifest.json"), JSON.stringify({ ...manifest, stores: older }));
      expect(recordStateManifestAtStartup("1.0.0", () => {})).toMatchObject({ kind: "written", previous: "ready" });
      expect(await names()).toEqual({ unreadable: [], unproven: [] });
      // The next process finds a whole manifest, and a home that never had one is no damage.
      recordStateManifestAtStartup("1.0.0", () => {});
      expect(await names()).toEqual({ unreadable: [], unproven: [] });
      unlinkSync(home.path("state-manifest.json"));
      recordStateManifestAtStartup("1.0.0", () => {});
      expect(await names()).toEqual({ unreadable: [], unproven: [] });
    } finally { owner.release(); }
  });

  test("a store can be newer than a damaged manifest, also when the version is only in its WAL", async () => {
    const budgets = new Database(home.path("api-key-budgets.sqlite"), { create: true });
    try {
      budgets.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE meta (key TEXT, value TEXT)");
      budgets.exec("INSERT INTO meta VALUES ('schema_version', '99')");
      writeFileSync(home.path("responses-state.json.delta.jsonl"), '{"v":99}\\n');
      writeFileSync(home.path("state-manifest.json"), "damaged");
      expect(await names()).toEqual({ unreadable: ["api-key-budgets", "responses-state-delta"], unproven: ["state-manifest"] });
      // A row that survived the damage counts, also for a store without a version of its own.
      writeFileSync(home.path("state-manifest.json"), JSON.stringify({ schema: 1, stores: { "service-state": { format: 99 } } }));
      expect((await names()).unreadable).toContain("service-state");
    } finally { budgets.close(); }
  });

  test("a budget file its owner would refuse is unproven, and an empty database is not", async () => {
    writeStateManifest({ version: "1.0.0" });
    const path = home.path("api-key-budgets.sqlite");
    const database = new Database(path, { create: true });
    try {
      database.exec("PRAGMA user_version = 1");
      expect(await names()).toEqual({ unreadable: [], unproven: [] });
      database.exec("CREATE TABLE unrelated (x)");
      expect(await names()).toEqual({ unreadable: [], unproven: ["api-key-budgets"] });
      expect(() => ApiKeyBudgetStore.open(home.root, path, { create: false })).toThrow(ApiKeyBudgetStoreForeignError);
    } finally { database.close(); }
  });

  test.skipIf(process.platform === "win32")("a budget file under a second name is unproven, as its owner takes no link", async () => {
    writeStateManifest({ version: "1.0.0" });
    const path = home.path("api-key-budgets.sqlite"), other = home.path("elsewhere.sqlite");
    new Database(other, { create: true }).close();
    for (const link of [symlinkSync, linkSync]) {
      link(other, path);
      expect(await names()).toEqual({ unreadable: [], unproven: ["api-key-budgets"] });
      expect(() => ApiKeyBudgetStore.open(home.root, path, { create: false })).toThrow(UnsafeSqlitePathError);
      unlinkSync(path);
    }
    // Also when there is no database yet: the owner could not create one.
    for (const name of [path, path + "-wal"]) {
      symlinkSync(home.path("missing.sqlite"), name);
      expect(await names()).toEqual({ unreadable: [], unproven: ["api-key-budgets"] });
      expect(() => ApiKeyBudgetStore.open(home.root, path, { create: true })).toThrow(UnsafeSqlitePathError);
      expect(readdirSync(home.root)).not.toContain("missing.sqlite");
      unlinkSync(name);
    }
    expect(await names()).toEqual({ unreadable: [], unproven: [] });
  });

  test("the Codex coordinator counts in a later format, and is unproven when its file cannot be trusted", async () => {
    writeStateManifest({ version: "1.0.0" });
    mkdirSync(home.codexHome, { recursive: true });
    const path = resolveCodexCoordinatorDatabasePath(resolveEffectiveUserIdentity(), realpathSync.native(home.codexHome));
    // An open transaction keeps the file in use, and Windows then refuses to delete it.
    const settle = (end: "commit" | "rollback") => {
      const transaction = openCodexCoordinatorTransaction(path);
      try { transaction[end](); } finally { transaction.close(); }
    };
    const handles = () => readdirSync("/proc/self/fd").filter(fd => {
      try { return readlinkSync("/proc/self/fd/" + fd).startsWith(path); } catch { return false; }
    }).length;
    let database = new Database(path, { create: true });
    try {
      chmodSync(path, 0o600);
      expect(await names()).toEqual({ unreadable: [], unproven: [] }); // an empty file, as its owner accepts it
      database.exec("PRAGMA user_version = 1; CREATE TABLE codex_transition_state (singleton INTEGER)");
      expect(await names()).toEqual({ unreadable: [], unproven: ["codex-coordinator"] }); // no row its owner could use
      database.close();
      rmSync(path);
      settle("rollback");
      expect(await names()).toEqual({ unreadable: [], unproven: [] });
      settle("commit");
      database = new Database(path);
      database.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
      expect(await names()).toEqual({ unreadable: [], unproven: [] });
      expect(() => assertCodexCoordinatorSupported(1)).toThrow("too large");
      database.exec("PRAGMA user_version = 99");
      expect(await names()).toEqual({ unreadable: ["codex-coordinator"], unproven: [] });
      if (process.platform !== "win32") {
        chmodSync(path, 0o644);
        expect(await names()).toEqual({ unreadable: [], unproven: ["codex-coordinator"] });
      }
      database.close();
      // No inspection above may leave a handle behind.
      if (process.platform === "linux") expect(handles()).toBe(0);
    } finally {
      database.close();
      for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
    }
  });

  test("far more journal records than their owner keeps are unproven", () => {
    writeStateManifest({ version: "1.0.0" });
    writeFileSync(home.path("responses-state.json.delta.jsonl"), "{}\n".repeat(20_001));
    expect(stateStoreReadability()).toEqual({ unreadable: [], unproven: ["responses-state-delta"] });
  });

  test("the server goes on while a large store is read, and all who ask share one look", async () => {
    writeStateManifest({ version: "1.0.0" });
    writeFileSync(home.path("feature-safety.json"), JSON.stringify({ version: 1, disabled: Array.from({ length: 1_500_000 }, (_, i) => "feature-" + i) }));
    writeFileSync(home.path("auth.json"), "{ damaged");
    // On this thread the whole look is one turn.
    let turns = 0, looking = true;
    const turn = () => { if (looking) { turns += 1; setTimeout(turn, 1); } };
    setTimeout(turn, 1);
    try {
      const [first, second] = await Promise.all([inspectHome(), inspectHome()]);
      expect(second).toBe(first);
      const { homeId } = JSON.parse(readFileSync(home.path("state-manifest.json"), "utf8"));
      expect(first).toEqual({ stores: { unreadable: [], unproven: ["auth"] }, config: { onDisk: "absent" }, folder: { realPath: realpathSync.native(home.root), manifestHomeId: homeId } });
    } finally { looking = false; }
    expect(turns).toBeGreaterThan(5);
  });

  test.skipIf(process.platform !== "linux")("no look leaves a file open in the server", async () => {
    writeStateManifest({ version: "1.0.0" });
    new Database(home.path("api-key-budgets.sqlite"), { create: true }).close();
    const open = () => readdirSync("/proc/self/fd").length;
    const look = async () => { expect(await inspectHome()).toBeDefined(); await homeInspectionEnded(); };
    await look();
    const before = open();
    for (let i = 0; i < 5; i += 1) await look();
    // A descriptor or two of the runtime come and go. Each look used to leave four.
    expect(open()).toBeLessThan(before + 10);
  });

  test("a look that gets no answer proves nothing, and no second one starts beside it", async () => {
    const workers: Array<{ onmessage?: (event: unknown) => void; onerror?: (event: unknown) => void; close: () => void; terminated: boolean }> = [];
    const createWorker = () => {
      const worker = { terminated: false, close: () => {}, postMessage() {}, terminate() { worker.terminated = true; },
        addEventListener(_name: string, listener: () => void) { worker.close = listener; } };
      workers.push(worker);
      return worker as unknown as Worker;
    };
    expect(await inspectHome({ createWorker, deadlineMs: 5 })).toBeUndefined();
    expect(workers.map(worker => worker.terminated)).toEqual([true]);
    // Its thread hangs in a read that nothing can end.
    expect(await inspectHome({ createWorker, deadlineMs: 5 })).toBeUndefined();
    expect(workers).toHaveLength(1);
    workers[0]!.close();
    await homeInspectionEnded();
    const failing = inspectHome({ createWorker, deadlineMs: 10_000 });
    await Bun.sleep(0);
    workers[1]!.onerror!({ preventDefault() {} });
    expect(await failing).toBeUndefined();
    workers[1]!.close();
    expect(await inspectHome({ createWorker: () => { throw new Error("no thread"); } })).toBeUndefined();
  });

  test("the route itself asks the disk nothing, since a stalled one would stop the whole server", () => {
    const route = readFileSync(repoPath("src", "server", "management", "system-self-check.ts"), "utf8");
    expect(route).toContain("inspectHome()");
    expect(route).not.toMatch(/node:fs|config\/paths|heldHomeId\(|readStateManifest|from "\.\/state-inspection"/);
  });

  test("looking at the config repeats none of the loader's warnings", () => {
    writeFileSync(home.path("config.json"), JSON.stringify({ ...LIVE_CONFIG, providers: { ...LIVE_CONFIG.providers,
      "opencode-go": { adapter: "openai-chat", baseUrl: "https://opencode.ai/zen/go/v1", modelAdapters: { "qwen3.7-plus": "openai-chat" } },
      odd: { adapter: "openai-chat", baseUrl: "https://example.invalid/v1", aliasTemplate: 42 } } }));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(configOnDisk().onDisk).toBe("usable");
      expect(warn).not.toHaveBeenCalled();
      loadConfig();
      expect(warn.mock.calls.flat().join("\n")).toContain("OpenCode Go native models");
    } finally { warn.mockRestore(); }
  });

  test("a home that a released version wrote is readable as it is", async () => {
    cpSync(fixturePath("homes/v2.100.38-win/home"), home.root, { recursive: true });
    writeStateManifest({ version: "1.0.0" });
    expect(await names()).toEqual({ unreadable: [], unproven: [] });
  });

  test("a store that cannot be inspected is unproven, not unreadable", async () => {
    writeStateManifest({ version: "1.0.0" });
    // Damaged, not UTF-8 and not an object: the owner refuses each of them.
    for (const bytes of ["{ damaged", Uint8Array.of(0x22, 0xff, 0x22), "[]"]) {
      writeFileSync(home.path("auth.json"), bytes);
      expect(await names()).toEqual({ unreadable: [], unproven: ["auth"] });
    }
    unlinkSync(home.path("auth.json"));
    for (const [name, id, whole] of [
      ["responses-state.json", "responses-state", '{"version":1,"states":[]}'],
      ["thought-signature-replay.json", "thought-signature-replay", '{"version":1,"entries":[]}'],
      ["reset-credit-auto-redeem.json", "codex-reset-credit-journal", '{"version":1,"entries":[]}'],
    ] as const) {
      const unversioned = whole.replace('"version":1,', ""), keyed = whole.replace("[]", '{"broken":true}');
      for (const damaged of [whole.slice(0, -2), "[]", '{"version":1}', unversioned, keyed, whole.replace("1", '"1"')]) {
        writeFileSync(home.path(name), damaged);
        expect(await names()).toEqual({ unreadable: [], unproven: [id] });
      }
      writeFileSync(home.path(name), whole);
      expect(await names()).toEqual({ unreadable: [], unproven: [] });
      unlinkSync(home.path(name));
    }
    // A store without rules of its own above has to be a document as well, also in a folder.
    mkdirSync(home.path("link"));
    for (const [name, id] of [["feature-safety.json", "feature-safety"], ["service-state.json", "service-state"], ["link/links.json", "link-store"]] as const) {
      for (const damaged of ["{broken", "", "1"]) {
        writeFileSync(home.path(name), damaged);
        expect(await names()).toEqual({ unreadable: [], unproven: [id] });
      }
      // Its owner may or may not take a later version.
      writeFileSync(home.path(name), '\uFEFF{"version":99}');
      expect(await names()).toEqual({ unreadable: [], unproven: [id] });
      writeFileSync(home.path(name), '\uFEFF{"version":1}');
      expect(await names()).toEqual({ unreadable: [], unproven: [] });
      unlinkSync(home.path(name));
    }
    // A crash can leave the last record unfinished, which the owner expects. A damaged one before it is no such trace.
    const records = home.path("responses-state.json.delta.jsonl");
    writeFileSync(records, '{"v":1}\n{"v":1,"op":"pu');
    expect(await names()).toEqual({ unreadable: [], unproven: [] });
    writeFileSync(records, '{"v":1}\n{"v":1,"op":"pu\n{"v":1}\n');
    expect(await names()).toEqual({ unreadable: [], unproven: ["responses-state-delta"] });
    unlinkSync(records);
    if (process.platform !== "win32") {
      // A save through a link also removes the journal beside the link, so it refuses a newer one there.
      const snapshot = home.path("responses-state.json");
      rmSync(snapshot, { force: true });
      mkdirSync(home.path("moved"));
      writeFileSync(home.path("moved/state.json"), JSON.stringify({ version: 1, states: [] }));
      symlinkSync(home.path("moved/state.json"), snapshot);
      writeFileSync(snapshot + ".delta.jsonl", '{"v":99}\n');
      expect(await names()).toEqual({ unreadable: ["responses-state-delta"], unproven: [] });
      unlinkSync(snapshot);
      unlinkSync(snapshot + ".delta.jsonl");
      // The journal's owner goes on without one it cannot read. That proves nothing about its format.
      const journal = home.path("responses-state.json.delta.jsonl");
      writeFileSync(journal, '{"v":99}');
      chmodSync(journal, 0o000);
      if (process.getuid?.() !== 0) expect(await names()).toEqual({ unreadable: [], unproven: ["responses-state-delta"] });
      unlinkSync(journal);
      mkdirSync(journal);
      expect(await names()).toEqual({ unreadable: [], unproven: ["responses-state-delta"] });
      rmSync(journal, { recursive: true });
      // Reading a pipe nobody writes to would stop the whole server.
      unlinkSync(home.path("state-manifest.json"));
      for (const name of ["config.json", "codex-accounts.json", "state-manifest.json"]) expect(Bun.spawnSync(["mkfifo", home.path(name)]).exitCode).toBe(0);
      const large = openSync(home.path("responses-state.json"), "w");
      ftruncateSync(large, 65 * 1024 * 1024);
      closeSync(large);
      expect(await names()).toEqual({ unreadable: [], unproven: ["codex-accounts", "config", "responses-state", "state-manifest"] });
      for (const name of ["config.json", "codex-accounts.json", "responses-state.json", "state-manifest.json"]) unlinkSync(home.path(name));
      // So would a WAL of any size, which SQLite reads whole when its index is gone.
      writeStateManifest({ version: "1.0.0" });
      new Database(home.path("api-key-budgets.sqlite"), { create: true }).close();
      const wal = openSync(home.path("api-key-budgets.sqlite-wal"), "w");
      ftruncateSync(wal, 65 * 1024 * 1024);
      closeSync(wal);
      expect(await names()).toEqual({ unreadable: [], unproven: ["api-key-budgets"] });
      for (const name of ["api-key-budgets.sqlite", "api-key-budgets.sqlite-wal"]) unlinkSync(home.path(name));
    }
    expect(await names(() => { throw new Error("EACCES"); })).toEqual({ unreadable: [], unproven: ["state-manifest"] });
    expect((await names(() => ({ kind: "unsupported", schema: 99 }))).unreadable).toEqual(["state-manifest"]);
  });
});
