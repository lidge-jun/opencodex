import { describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getValidCodexToken, markCodexAccountValidated, readCodexAccountRecord } from "../../src/codex/account-store";
import { isAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import { fetchFreshPoolAccountQuota } from "../../src/codex/auth-api/pool-quota-probe";
import { clearMainAccountInfoCache, observeMainQuotaCredential, observeMainQuotaIdentity } from "../../src/codex/main-account-cache";
import { reopenQuotaRecovery } from "../../src/codex/quota-401-recovery";
import { resetQuotaQueryBackoffForTests } from "../../src/codex/quota-query-backoff";
import {
  failedGrant, gatherGrantEvidence, gatherRejection, markCodexBearerTerminal, noteCodexBearerAccepted, noteCodexBearerRejected,
  rememberFailedGrant,
} from "../../src/codex/refresh-grant-state";
import { callerMatchesObservedMain } from "../../src/codex/request-owned-main-pin";
import { recordCodexUpstreamOutcome } from "../../src/codex/routing";
import * as configModule from "../../src/config";
import { probeProcessLease } from "../../src/local-credentials/observation-lease";
import { acquireHomeLease, HomeLeaseError } from "../../src/runtime/home-lease";
import { setCredentialWaitsForTests } from "../../src/oauth/credential-protocol/timing";
import { recoverPoolBearer401 } from "../../src/server/responses/core-auth";
import { fakeChatGptJwt, withWorkspaceClaim } from "../helpers/fake-chatgpt-jwt";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { installHarness } from "../helpers/pool-401-fetch";
import {
  failStoreWrites, failure, holdConfigLock, home, HOUR, MINUTE, moduleUrl, pauseRetries, poolConfig, readStore, record, recover, refused, sameBearer, seed, sendTo,
  spawnOnHome, storePath, tokenEndpoint, useLifecycleHome, waitUntil,
} from "../helpers/team-token-lifecycle";

/** What a pool account's failure means when its response is slow, its save fails, or another path asks as well. */

useLifecycleHome();

/** Only the account store. Without a place for the recovery record, no refresh token is sent at all. */
const unwritable = async <T>(work: () => T | Promise<T>): Promise<T> => {
  setCredentialWaitsForTests({ saveWaitMs: 20 });
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const write = failStoreWrites(new Error("no"), "EACCES");
  try { const result = await work(); await Bun.sleep(20); return result; } finally { write.mockRestore(); errors.mockRestore(); }
};

/** A recovery whose claim and refreshed credential are saved, and whose result is not. */
const recoverUnsaved = async (error: Error = Object.assign(new Error("no"), { code: "EACCES" })) => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const { atomicWriteFile } = configModule;
  const write = spyOn(configModule, "atomicWriteFile").mockImplementation((...args) => {
    const claimId = record("a").sameBearer401State?.activeClaim?.claimId;
    if (args[0] === storePath() && claimId && !String(args[1]).includes(claimId + '",\n        "ownerPid')) throw error;
    return atomicWriteFile(...args);
  });
  try { return await recover(); } finally { write.mockRestore(); errors.mockRestore(); }
};

/** An error response whose body ends only when the test says so. */
const stalled401 = (code: string) => {
  let end = () => {};
  const stream = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(new TextEncoder().encode(JSON.stringify({ error: { code } })));
    end = () => controller.close();
  } });
  return { response: new Response(stream, { status: 401, headers: { "content-type": "application/json" } }), end: () => end() };
};

describe("a 401 of a model request", () => {
  const autoPause = { accountAutoPause: { enabled: true, consecutiveFailures: 5 } };
  test.each([
    ["/v1/responses", "first", {}], ["/v1/responses/compact", "first", {}],
    ["/v1/responses", "replay", {}], ["/v1/responses/compact", "replay", {}],
    ["/v1/responses", "first", autoPause],
  ] as const)("%s, %s answer: it counts from its arrival, although its body is read before (%j)", async (path, which, provider) => {
    const releaseSpendHome = acquireOwnedSpendHome();
    try {
      seed("a", { access: "rejected-access" });
      const answer = stalled401("token_invalidated");
      const bearer = which === "first" ? "Bearer rejected-access" : "Bearer refreshed-access";
      let asked = false;
      installHarness({ responseForSend: authorization => {
        if (authorization !== bearer || asked) return undefined;
        asked = true;
        return answer.response;
      } });
      const work = sendTo(path, undefined, provider);
      await waitUntil(() => asked);
      await Bun.sleep(20);
      const { generation } = record("a");
      markCodexAccountValidated("a", Date.now(), generation);
      answer.end();
      await work;
      await Bun.sleep(20);
      expect(record("a")).toMatchObject({ lastCodexValidationStatus: "ok" });
      expect(record("a").lastCodexValidationTerminal).toBeUndefined();
      expect(isAccountNeedsReauth("a")).toBe(false);
      expect(await getValidCodexToken("a")).toMatchObject({ accessToken: expect.any(String) });
    } finally { releaseSpendHome(); }
  });

  test.each(["bare", "named"])("a 2xx before the outcome is recorded refutes a %s 401 only if it names no reason", async kind => {
    seed("a");
    tokenEndpoint(call => sameBearer(call));
    if (kind === "bare") await recover();
    const { accessToken, chatgptAccountId, generation } = await getValidCodexToken("a");
    const evidence = gatherRejection("a", generation)!;
    if (kind === "named") markCodexBearerTerminal("a", generation, "token_invalidated", evidence);
    const refused = await recoverPoolBearer401({
      authCtx: { kind: "pool", accountId: "a", accessToken, chatgptAccountId, generation } as Parameters<typeof recoverPoolBearer401>[0]["authCtx"],
      rejection: { evidence, ...(kind === "named" ? { code: "token_invalidated" } : {}) }, incomplete: () => new Response(null, { status: 503 }),
    });
    if (refused.ok) throw new Error("expected a refusal");
    expect(refused).toMatchObject({ quarantine: true });
    noteCodexBearerAccepted("a", record("a").generation);
    recordCodexUpstreamOutcome(poolConfig(), "a", 401, { credentialGeneration: refused.quarantineGeneration, ...refused.quarantineEvidence });
    await Bun.sleep(20);
    expect(isAccountNeedsReauth("a")).toBe(kind === "named");
    if (kind === "bare") expect(record("a").sameBearer401State).toBeUndefined();
  });
});

describe("a change that cannot be saved", () => {
  test("a token for another workspace ends the old token, and the next write saves its grant", async () => {
    seed("a", { access: withWorkspaceClaim("old", "workspace-a"), expiresIn: 4 * MINUTE });
    seed("b", { access: "bearer-b", grant: "grant-b" });
    const sent = tokenEndpoint(() => Response.json({
      access_token: withWorkspaceClaim("new", "workspace-other"), refresh_token: "grant-2", expires_in: 3600,
    }));
    expect(await unwritable(() => failure(getValidCodexToken("a")))).toMatchObject({ code: "workspace_mismatch", credentialGeneration: 2 });
    expect(readStore().a).toMatchObject({ generation: 1 });
    expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "workspace_mismatch" });
    expect(isAccountNeedsReauth("a")).toBe(true);
    markCodexAccountValidated("b", Date.now(), 1);
    expect(readStore().a).toMatchObject({
      generation: 2, credential: { accessToken: "", refreshToken: "grant-2" }, lastCodexValidationTerminal: true, lastCodexValidationCode: "workspace_mismatch",
    });
    expect(sent).toHaveLength(1);
  });

  test.each(["a", "alias"])("a pending workspace mismatch survives opaque holder %s during partial publication", async hidden => {
    seed("a", { access: withWorkspaceClaim("old", "workspace-a"), expiresIn: 4 * MINUTE });
    seed("alias", { expiresIn: MINUTE });
    seed("b", { access: "bearer-b", grant: "grant-b" });
    const visible = hidden === "a" ? "alias" : "a";
    const original = { ...record(hidden), extension: "private-field" };
    tokenEndpoint(() => Response.json({
      access_token: withWorkspaceClaim("new", "workspace-other"), refresh_token: "grant-2", expires_in: 3600,
    }));
    expect(await unwritable(() => failure(getValidCodexToken("a")))).toMatchObject({ code: "workspace_mismatch" });
    const opaque = { generation: 1, credential: { future: true } };
    writeFileSync(storePath(), JSON.stringify({ ...readStore(), [hidden]: opaque }));
    markCodexAccountValidated("b", 10, 1);
    expect(record(hidden)).toEqual(opaque);
    expect(record(visible).credential?.refreshToken).toBe("grant-2");
    writeFileSync(storePath(), JSON.stringify({ ...readStore(), [hidden]: original }));
    markCodexAccountValidated("b", 11, 1);
    expect(record(hidden)).toMatchObject({
      generation: 2, extension: "private-field", credential: { accessToken: "", refreshToken: "grant-2" },
      lastCodexValidationTerminal: true, lastCodexValidationCode: "workspace_mismatch",
    });
    expect(record(visible).generation).toBe(2);
  });

  test("a mismatch that cannot acquire the mutation lock retains the pre-exchange alias generations", async () => {
    seed("a", { access: withWorkspaceClaim("old", "workspace-a"), expiresIn: 4 * MINUTE });
    seed("alias", { expiresIn: MINUTE });
    seed("replaced", { expiresIn: MINUTE });
    const alias = record("alias");
    const lock = spyOn(configModule, "withConfigMutationLockSync");
    tokenEndpoint(() => {
      lock.mockImplementation(() => { throw Object.assign(new Error("fixture lock failure"), { code: "EACCES" }); });
      return Response.json({
        access_token: withWorkspaceClaim("new", "workspace-other"), refresh_token: "grant-2", expires_in: 3600,
      });
    });
    try {
      expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "workspace_mismatch" });
      expect(record("a").generation).toBe(1);
    } finally { lock.mockRestore(); }
    const opaque = { generation: 1, credential: { future: true } };
    writeFileSync(storePath(), JSON.stringify({ ...readStore(), alias: opaque, replaced: opaque }));
    seed("b", { access: "bearer-b", grant: "grant-b" });
    expect(record("a").credential?.refreshToken).toBe("grant-2");
    expect(record("alias")).toEqual(opaque);
    writeFileSync(storePath(), JSON.stringify({ ...readStore(), alias, replaced: { ...alias, generation: 2 } }));
    markCodexAccountValidated("b", 10, 1);
    expect(record("alias")).toMatchObject({
      generation: 2, credential: { accessToken: "", refreshToken: "grant-2" },
      lastCodexValidationTerminal: true, lastCodexValidationCode: "workspace_mismatch",
    });
    expect(record("replaced")).toEqual({ ...alias, generation: 2 });
  });

  test.each([false, true])("a successful exchange fences aliases that became opaque in flight (mismatch: %s)", async mismatch => {
    seed("a", { access: withWorkspaceClaim("old", "workspace-a"), expiresIn: 4 * MINUTE });
    const alias = { ...record("a"), generation: 7, extension: "alias-only" };
    writeFileSync(storePath(), JSON.stringify({ ...readStore(), alias, replaced: alias, other: alias }));
    const opaque = { generation: 7, credential: { future: true } };
    const next = withWorkspaceClaim("new", mismatch ? "workspace-other" : "workspace-a");
    const sent = tokenEndpoint(() => {
      writeFileSync(storePath(), JSON.stringify({ ...readStore(), alias: opaque, replaced: opaque, other: opaque }));
      return Response.json({ access_token: next, refresh_token: "grant-2", expires_in: 3600 });
    });
    if (mismatch) expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "workspace_mismatch" });
    else expect((await getValidCodexToken("a")).accessToken).toBe(next);
    expect(record("a").credential?.refreshToken).toBe("grant-2");
    expect(record("alias")).toEqual(opaque);
    const other = { ...alias, credential: { ...alias.credential!, chatgptAccountId: "different" } };
    writeFileSync(storePath(), JSON.stringify({ ...readStore(), alias, replaced: { ...alias, generation: 8 }, other }));
    expect(readCodexAccountRecord("alias")).toMatchObject({
      generation: 8, credential: { accessToken: mismatch ? "" : next, refreshToken: "grant-2" },
    });
    if (mismatch) expect(await failure(getValidCodexToken("alias"))).toMatchObject({ code: "workspace_mismatch" });
    else expect((await getValidCodexToken("alias")).accessToken).toBe(next);
    expect(sent).toHaveLength(1);
    seed("b", { access: "bearer-b", grant: "grant-b" });
    expect(record("alias")).toMatchObject({ generation: 8, extension: "alias-only", credential: { refreshToken: "grant-2" } });
    expect(record("replaced")).toEqual({ ...alias, generation: 8 });
    expect(record("other")).toEqual(other);
  });

  test.each([false, true])("a second exchange supersedes the first while the alias remains opaque (mismatch: %s)", async mismatch => {
    seed("a", { access: withWorkspaceClaim("old", "workspace-a"), expiresIn: 4 * MINUTE });
    const alias = { ...record("a"), generation: 7, extension: "alias-only" };
    writeFileSync(storePath(), JSON.stringify({ ...readStore(), alias }));
    const last = withWorkspaceClaim("last", mismatch ? "workspace-other" : "workspace-a");
    const sent = tokenEndpoint(call => {
      if (call === 1) {
        writeFileSync(storePath(), JSON.stringify({ ...readStore(), alias: { generation: 7, credential: { future: true } } }));
        return Response.json({ access_token: withWorkspaceClaim("first", "workspace-a"), refresh_token: "grant-2", expires_in: 60 });
      }
      return Response.json({ access_token: last, refresh_token: "grant-3", expires_in: 3600 });
    });
    await getValidCodexToken("a");
    if (mismatch) expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "workspace_mismatch" });
    else expect((await getValidCodexToken("a")).accessToken).toBe(last);
    expect(sent).toEqual(["grant-1", "grant-2"]);
    writeFileSync(storePath(), JSON.stringify({ ...readStore(), alias }));
    expect(readCodexAccountRecord("alias")?.credential).toMatchObject({ refreshToken: "grant-3", accessToken: mismatch ? "" : last });
  });

  test("a rotated workspace mismatch waits for fence repair and keeps private alias fields", async () => {
    const lease = acquireHomeLease({ role: "server" });
    const exec = Database.prototype.exec;
    let unavailable = false;
    const fault = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string, ...args: never[]) {
      if (unavailable && sql.endsWith("; BEGIN")) throw Object.assign(new Error("open failed"), { code: "SQLITE_CANTOPEN" });
      return exec.call(this, sql, ...args);
    });
    try {
      seed("a", { expiresIn: 4 * MINUTE, grant: "fenced-workspace-grant" });
      const alias = { ...record("a"), generation: 7, extension: "alias-only" };
      writeFileSync(storePath(), JSON.stringify({ ...readStore(), alias }));
      const sent = tokenEndpoint(() => {
        unavailable = true;
        return Response.json({
          access_token: withWorkspaceClaim("new", "workspace-other"), refresh_token: "successor", expires_in: 3600,
        });
      });
      // The answer is known although nothing can be written, and the successor waits in its recovery record.
      expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "workspace_mismatch" });
      expect(record("a").generation).toBe(1);
      const opaque = { generation: 7, credential: { future: true } };
      writeFileSync(storePath(), JSON.stringify({ ...readStore(), alias: opaque }));
      unavailable = false;
      await waitUntil(() => record("a").generation === 2);
      expect(record("alias")).toEqual(opaque);
      writeFileSync(storePath(), JSON.stringify({ ...readStore(), alias }));
      expect(await failure(getValidCodexToken("alias"))).toMatchObject({ code: "workspace_mismatch" });
      seed("b", { grant: "other-grant" });
      expect(record("alias")).toMatchObject({
        generation: 8, extension: "alias-only", credential: { refreshToken: "successor", accessToken: "" },
      });
      expect(sent).toEqual(["fenced-workspace-grant"]);
    } finally { unavailable = false; fault.mockRestore(); lease.release(); }
  });

  test("a superseded workspace mismatch cannot enter the next home's recovery queue", async () => {
    seed("a", { access: withWorkspaceClaim("old", "workspace-a"), expiresIn: 4 * MINUTE, grant: "home-grant" });
    const other = mkdtempSync(join(home, "other-home-"));
    const original = record("a");
    // Matching generation, grant and workspace make the home fence decisive.
    writeFileSync(join(other, "codex-accounts.json"), JSON.stringify({ a: original }));
    const sent = tokenEndpoint(() => {
      process.env.OPENCODEX_HOME = other;
      return Response.json({
        access_token: withWorkspaceClaim("new", "workspace-other"), refresh_token: "successor", expires_in: 3600,
      });
    });
    try {
      const error = await failure(getValidCodexToken("a"));
      expect(sent).toEqual(["home-grant"]);
      expect(readCodexAccountRecord("a")).toEqual(original);
      expect(error).toMatchObject({ code: "HOME_LEASE_STALE_EPOCH" });
      seed("b", { access: "bearer-b", grant: "other-grant" });
      expect(JSON.parse(readFileSync(join(other, "codex-accounts.json"), "utf8")).a).toEqual(original);
    } finally { process.env.OPENCODEX_HOME = home; }
    expect(record("a")).toEqual(original);
  });

  test("it waits for its own config home", async () => {
    seed("a");
    const retries = pauseRetries();
    const release = holdConfigLock();
    try { markCodexBearerTerminal("a", 1, "token_invalidated"); } finally { release(); }
    const other = mkdtempSync(join(tmpdir(), "ocx-team-token-other-"));
    try {
      process.env.OPENCODEX_HOME = other;
      mkdirSync(other, { recursive: true });
      seed("b", { access: "bearer-b", grant: "grant-b" });
      retries.resume();
      await Bun.sleep(20);
    } finally { process.env.OPENCODEX_HOME = home; rmSync(other, { recursive: true, force: true }); }
    expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "token_invalidated" });
    seed("c", { access: "bearer-c", grant: "grant-c" });
    expect(readStore().a).toMatchObject({ lastCodexValidationTerminal: true, lastCodexValidationCode: "token_invalidated" });
  });

  const roster = (count: number) => writeFileSync(storePath(), JSON.stringify(Object.fromEntries(Array.from({ length: count }, (_, index) => ["account-" + index, {
    generation: 1, credential: { accessToken: "t" + index, refreshToken: "r" + index, expiresAt: Date.now() + HOUR, chatgptAccountId: "workspace-a" },
  }]))));

  test("it is not dropped, however many there are", async () => {
    const accounts = 1_030;
    roster(accounts);
    await unwritable(() => { for (let index = 0; index < accounts; index++) markCodexBearerTerminal("account-" + index, 1, "token_invalidated"); });
    for (const index of [0, 1, accounts - 1]) {
      expect(await failure(getValidCodexToken("account-" + index))).toMatchObject({ code: "token_invalidated" });
    }
  });

  test("a refused grant is not forgotten while the store is missing", () => {
    const accounts = 257;
    roster(accounts);
    const saved = readFileSync(storePath(), "utf8");
    const grants = Object.values(readStore()).map(entry => entry.refreshGrantFingerprint
      ?? new Bun.CryptoHasher("sha256").update("codex-refresh-grant:" + entry.credential!.refreshToken).digest("hex"));
    const holders = grants.map(grant => gatherGrantEvidence(grant));
    grants.forEach((grant, index) => {
      if (index === accounts - 1) rmSync(storePath());
      rememberFailedGrant(grant, { reason: "revoked", code: "invalid_grant", failedAtMs: Date.now() }, holders[index]!);
    });
    writeFileSync(storePath(), saved);
    expect(failedGrant(readStore(), grants[0]!, "account-0")).toMatchObject({ code: "invalid_grant" });
  });

  test("grant cleanup cannot discard the refusal of an opaque holder beside a readable account", () => {
    seed("a");
    seed("b", { access: "bearer-b", grant: "grant-b" });
    const original = readStore();
    const grant = original.a!.refreshGrantFingerprint!;
    rememberFailedGrant(grant, { reason: "revoked", code: "invalid_grant", failedAtMs: Date.now() }, gatherGrantEvidence(grant));
    writeFileSync(storePath(), JSON.stringify({ ...original, a: { generation: 1, credential: { future: true } } }));
    for (let n = 0; n < 257; n++) {
      rememberFailedGrant("unused-" + n, { reason: "revoked", code: "invalid_grant", failedAtMs: Date.now() }, new Map());
    }
    writeFileSync(storePath(), JSON.stringify(original));
    expect(failedGrant(readStore(), grant, "a")).toMatchObject({ code: "invalid_grant" });
  });

  test("a partially saved round keeps its lease until the opaque alias is accounted for", async () => {
    seed("a");
    seed("alias");
    seed("b", { access: "bearer-b", grant: "grant-b" });
    tokenEndpoint(call => sameBearer(call));
    await recoverUnsaved();
    const alias = record("alias");
    const claimId = alias.sameBearer401State!.activeClaim!.claimId;
    const held = () => probeProcessLease(home, claimId, "codex-401-claims") === "held";
    expect(held()).toBe(true);
    writeFileSync(storePath(), JSON.stringify({ ...readStore(), alias: { generation: 2, credential: { future: true } } }));
    markCodexAccountValidated("b", 10, 1);
    expect(record("a").sameBearer401State?.count).toBe(1);
    expect(held()).toBe(true);
    writeFileSync(storePath(), JSON.stringify({ ...readStore(), alias }));
    markCodexAccountValidated("b", 11, 1);
    expect(record("alias").sameBearer401State?.count).toBe(1);
    expect(held()).toBe(false);
  });

  test("another process does not take over a claim whose round is not saved", async () => {
    seed("a");
    tokenEndpoint(call => sameBearer(call));
    await recoverUnsaved();
    expect(record("a").sameBearer401State).toMatchObject({ count: 0, activeClaim: { ownerPid: process.pid } });
    const report = join(home, "peer.json");
    const peer = async () => {
      const child = spawnOnHome(`
        let sent = 0;
        globalThis.fetch = async () => { sent++; return Response.json({ access_token: "bearer-x", refresh_token: "peer-" + sent, expires_in: 3600 }); };
        (await import(${moduleUrl("tests/helpers/codex-pool-routing.ts")})).bindStoredCodexPoolRoutingForTests();
        const store = await import(${moduleUrl("src/codex/account-store.ts")});
        const { credential, generation } = store.readCodexAccountRecord("a");
        const result = await store.recoverRejectedCodexBearer("a", { rejectedGeneration: generation, rejectedAccessToken: credential.accessToken });
        require("node:fs").writeFileSync(${JSON.stringify(report)}, JSON.stringify({ sent, result }));
      `);
      expect(await child.exited).toBe(0);
      return JSON.parse(readFileSync(report, "utf8"));
    };
    expect(await peer()).toMatchObject({ sent: 0, result: { kind: "busy" } });
    // The next write of the owner saves the round. The peer's own round is then the last one.
    seed("b", { access: "bearer-b", grant: "grant-b" });
    expect(record("a").sameBearer401State).toMatchObject({ count: 1 });
    expect(await peer()).toMatchObject({ sent: 1, result: { kind: "rejected", quarantine: true } });
    expect(await peer()).toMatchObject({ sent: 0, result: { kind: "rejected", quarantine: true } });
  });
});

test.each([true, false])("a claim's lease outlives a failed save only while this process can still save (home taken over: %s)", async takenOver => {
  seed("a");
  tokenEndpoint(call => sameBearer(call));
  await recoverUnsaved(takenOver ? new HomeLeaseError("HOME_LEASE_STALE_EPOCH", "taken over") : undefined);
  const { claimId } = record("a").sameBearer401State!.activeClaim!;
  expect(probeProcessLease(home, claimId, "codex-401-claims") === "held").toBe(!takenOver);
  // What this process knows still applies here.
  expect(readCodexAccountRecord("a")!.sameBearer401State).toMatchObject({ count: 1 });
});

describe("usage reads and the rounds of a token", () => {
  /** The usage endpoint answers with the given statuses in turn, and each refresh returns the same token. */
  const usage = (...statuses: number[]) => {
    let refreshes = 0;
    globalThis.fetch = (async (input: unknown) => {
      if (String(input instanceof Request ? input.url : input).includes("/oauth/token")) return sameBearer(++refreshes);
      const status = statuses.shift() ?? 401;
      return status === 200 ? Response.json({ plan_type: "team", rate_limit: { primary_window: { used_percent: 10 } } }) : new Response("no", { status });
    }) as typeof fetch;
    return { read: () => { resetQuotaQueryBackoffForTests(); return fetchFreshPoolAccountQuota("a", null); }, refreshes: () => refreshes };
  };

  test("a second usage 401 is the token's second round, and a third sends nothing", async () => {
    seed("a");
    const { read, refreshes } = usage();
    expect(await read()).toMatchObject({ needsReauth: false });
    expect(refreshes()).toBe(1);
    expect(await read()).toMatchObject({ needsReauth: true });
    expect(refreshes()).toBe(2);
    await read();
    expect(refreshes()).toBe(2);
    expect(record("a")).toMatchObject({ sameBearer401State: { count: 2 }, lastCodexValidationTerminal: true });
  });

  test("a usage read that succeeded lets a later 401 start again", async () => {
    seed("a");
    const { read, refreshes } = usage(401, 200, 401, 401);
    await read();
    expect(await read()).toMatchObject({ needsReauth: false });
    expect(record("a").sameBearer401State).toBeUndefined();
    expect(await read()).toMatchObject({ needsReauth: false });
    expect(refreshes()).toBe(2);
    expect(record("a").sameBearer401State).toMatchObject({ count: 1 });
  });

  test.each([true, false])("a usage read that succeeds while a refresh runs lets a later 401 start again (same token: %s)", async same => {
    seed("a");
    const answer = Promise.withResolvers<Response>();
    let refreshes = 0;
    globalThis.fetch = (async (input: unknown) => {
      if (String(input instanceof Request ? input.url : input).includes("/oauth/token")) return ++refreshes === 1 ? answer.promise : sameBearer(refreshes);
      return new Response("no", { status: 401 });
    }) as typeof fetch;
    const first = fetchFreshPoolAccountQuota("a", null);
    await waitUntil(() => refreshes === 1);
    // What a read after a reset does when it succeeds: it does not join the one that is running.
    reopenQuotaRecovery("a", 1);
    noteCodexBearerAccepted("a", 1);
    answer.resolve(sameBearer(1, same ? "bearer-x" : "bearer-y"));
    expect(await first).toMatchObject({ needsReauth: false });
    resetQuotaQueryBackoffForTests();
    expect(await fetchFreshPoolAccountQuota("a", null)).toMatchObject({ needsReauth: false });
    // A new token has not been accepted by that read.
    expect(refreshes).toBe(same ? 2 : 1);
  });

  test("model requests that succeed do not let every refused usage read refresh", async () => {
    seed("a");
    const { read, refreshes } = usage();
    for (let poll = 0; poll < 5; poll++) {
      expect(await read()).toMatchObject({ needsReauth: false });
      noteCodexBearerAccepted("a", record("a").generation);
    }
    expect(refreshes()).toBe(1);
  });

  test("a late 401 of the first round does not start the second one", async () => {
    seed("a");
    const { read, refreshes } = usage();
    const evidence = gatherRejection("a", 1);
    await read();
    noteCodexBearerRejected("a", 1, evidence);
    expect(refreshes()).toBe(1);
    expect(record("a").sameBearer401State).toMatchObject({ count: 1 });
    expect(record("a").lastCodexValidationTerminal).toBeUndefined();
  });
});

test("a token without a workspace claim is known as the main account's when it is the observed one", () => {
  const legacy = fakeChatGptJwt({ organizations: [{ id: "workspace-main" }] });
  const headers = (bearer: string, account?: string) => new Headers({ authorization: "Bearer " + bearer, ...(account ? { "chatgpt-account-id": account } : {}) });
  try {
    observeMainQuotaIdentity("workspace-main");
    observeMainQuotaCredential(legacy, "workspace-main");
    expect(callerMatchesObservedMain(headers(legacy))).toBe(true);
    expect(callerMatchesObservedMain(headers(legacy, "workspace-main"))).toBe(true);
    expect(callerMatchesObservedMain(headers(legacy, "workspace-other"))).toBe(false);
    // Membership of the same organization proves nothing about another token.
    expect(callerMatchesObservedMain(headers(fakeChatGptJwt({ organizations: [{ id: "workspace-main" }], jti: "other" })))).toBe(false);
  } finally { clearMainAccountInfoCache(); }
});
