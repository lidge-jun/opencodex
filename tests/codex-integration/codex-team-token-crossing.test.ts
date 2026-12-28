import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import {
  CodexCredentialRefreshLockTimeoutError, TokenRefreshError, getValidCodexToken, markCodexAccountValidated, refreshGrantFingerprintForToken, saveCodexAccountCredential,
  withCodexRefreshFileLock,
} from "../../src/codex/account-store";
import { isAccountNeedsReauth, markAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import { fetchFreshPoolAccountQuota } from "../../src/codex/auth-api/pool-quota-probe";
import { resetQuotaQueryBackoffForTests } from "../../src/codex/quota-query-backoff";
import { quotaRecoveryTerminalFor } from "../../src/codex/quota-401-recovery";
import {
  gatherRejection, markCodexBearerTerminal, noteCodexBearerAccepted, noteCodexBearerRejected, noteCodexRefreshFailure, noteCodexWarmupFailure,
  rejectionStandsFor, resetRefreshGrantStateForTests,
} from "../../src/codex/refresh-grant-state";
import { setCredentialCommitTimingForTests } from "../../src/codex/rotated-credential-commit";
import { warmCodexAccount } from "../../src/codex/warmup";
import { recordCodexUpstreamOutcome } from "../../src/codex/routing";
import type { RequestLogContext } from "../../src/server/request-log";
import * as configModule from "../../src/config";
import { handleSearch } from "../../src/server/search";
import { watchdogMs } from "../helpers/ci-watchdog";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { installHarness } from "../helpers/pool-401-fetch";
import {
  failure, holdConfigLock, HOUR, MINUTE, moduleUrl, pauseRetries, poolConfig, readStore, record, recover,
  refused, sameBearer, seed, sendTo, spawnOnHome, storePath, tokenEndpoint, useLifecycleHome, waitUntil,
  writeRecord,
} from "../helpers/team-token-lifecycle";

/**
 * A failure of a pool account's credential can be written long after it arrived, and a success can come in
 * between. Every case here checks which of the two counts, and that no refresh is spent for the other.
 */

useLifecycleHome();

describe("a failure and a success that cross", () => {
  /** Another process completes a validation of the stored credential. */
  const validateElsewhere = async (id = "a") => {
    const child = spawnOnHome(`
      const store = await import(${moduleUrl("src/codex/account-store.ts")});
      store.markCodexAccountValidated(${JSON.stringify(id)}, Date.now(), store.readCodexAccountRecord(${JSON.stringify(id)}).generation);
    `);
    expect(await child.exited).toBe(0);
    expect(record(id).lastCodexValidationStatus).toBe("ok");
  };
  const whileLocked = <T>(work: () => T): T => {
    const release = holdConfigLock();
    try { return work(); } finally { release(); }
  };

  test("two validations in one millisecond are two validations", async () => {
    setSystemTime(new Date());
    seed("a");
    markCodexAccountValidated("a", Date.now(), 1);
    const retries = pauseRetries();
    whileLocked(() => markCodexBearerTerminal("a", 1, "token_invalidated"));
    // The validation of another process has the same time.
    await validateElsewhere();
    writeRecord("a", current => ({ ...current, lastCodexValidatedAt: Date.now() }));
    retries.resume();
    await Bun.sleep(20);
    expect(record("a").lastCodexValidationTerminal).toBeUndefined();
    expect((await getValidCodexToken("a")).accessToken).toBe("bearer-x");
  });

  test("a validation in another process ends a quarantine whose verdict was never saved", async () => {
    seed("a");
    const retries = pauseRetries();
    whileLocked(() => {
      markCodexBearerTerminal("a", 1, "token_invalidated");
      markAccountNeedsReauth("a", undefined, 1);
    });
    expect(isAccountNeedsReauth("a")).toBe(true);
    expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "token_invalidated" });
    await validateElsewhere();
    expect(isAccountNeedsReauth("a")).toBe(false);
    retries.resume();
    await Bun.sleep(20);
    expect((await getValidCodexToken("a")).accessToken).toBe("bearer-x");
    // Evidence that comes after the validation counts.
    markAccountNeedsReauth("a", undefined, 1);
    expect(isAccountNeedsReauth("a")).toBe(true);
  });

  test("a delayed clear removes only the rounds it saw", async () => {
    seed("a");
    const answers: PromiseWithResolvers<Response>[] = [];
    const sent = tokenEndpoint(() => { const answer = Promise.withResolvers<Response>(); answers.push(answer); return answer.promise; });
    const first = failure(recover());
    await waitUntil(() => answers.length === 1);
    const retries = pauseRetries();
    whileLocked(() => noteCodexBearerAccepted("a", 1));
    // The round that ran at the success fails without counting. The next one counts.
    answers[0]!.resolve(refused("server_error", 503));
    await first;
    const second = recover();
    await waitUntil(() => answers.length === 2);
    answers[1]!.resolve(sameBearer(1));
    expect(await second).toMatchObject({ quarantine: false });
    retries.resume();
    await Bun.sleep(20);
    expect(record("a").sameBearer401State).toMatchObject({ count: 1, rejected: expect.any(String) });
    const third = recover();
    await waitUntil(() => answers.length === 3);
    answers[2]!.resolve(sameBearer(2));
    expect(await third).toMatchObject({ quarantine: true });
    expect(await recover()).toMatchObject({ quarantine: true });
    expect(sent).toHaveLength(3);
  });

  test("a waiting 401 is judged by its own token, however many others are accepted", async () => {
    for (const accepted of [true, false]) {
      seed("a", { access: "waiting-" + accepted, grant: "grant-" + accepted });
      const { generation } = record("a");
      const others = readStore();
      for (let index = 0; index < 300; index++) others["other-" + index] = {
        generation: 1, credential: { accessToken: "other-" + index, refreshToken: "r" + index, expiresAt: Date.now() + HOUR, chatgptAccountId: "workspace-a" },
      };
      writeFileSync(storePath(), JSON.stringify(others));
      const sent = tokenEndpoint(call => sameBearer(call, "waiting-" + accepted));
      const retries = pauseRetries();
      const release = holdConfigLock();
      let late: ReturnType<typeof recover>;
      try { late = recover(); await waitUntil(retries.waiting); } finally { release(); }
      if (accepted) noteCodexBearerAccepted("a", generation);
      for (let index = 0; index < 300; index++) noteCodexBearerAccepted("other-" + index, 1);
      retries.resume();
      expect(await late).toMatchObject({ kind: "rejected", quarantine: false });
      expect(sent).toHaveLength(accepted ? 0 : 1);
      if (accepted) expect(record("a").sameBearer401State).toBeUndefined();
      else expect(record("a").sameBearer401State).toMatchObject({ count: 1 });
      setCredentialCommitTimingForTests(null);
    }
  });

  test.each([false, true])("a refresh that keeps the token does not hand it out once upstream has ended it (lock busy: %s)", async busy => {
    seed("a", { expiresIn: 3 * MINUTE });
    const answer = Promise.withResolvers<Response>();
    const sent = tokenEndpoint(() => answer.promise);
    const waiting = failure(getValidCodexToken("a"));
    await waitUntil(() => sent.length === 1);
    const retries = busy ? pauseRetries() : undefined;
    if (busy) whileLocked(() => markCodexBearerTerminal("a", 1, "token_invalidated"));
    else markCodexBearerTerminal("a", 1, "token_invalidated");
    answer.resolve(sameBearer(1));
    expect(await waiting).toMatchObject({ code: "token_invalidated", credentialGeneration: 2 });
    expect(record("a")).toMatchObject({ generation: 2, credential: { refreshToken: "grant-2" } });
    retries?.resume();
    await waitUntil(() => record("a").lastCodexValidationTerminal === true);
    resetRefreshGrantStateForTests();
    expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "token_invalidated" });
    expect(sent).toHaveLength(1);
  });

  /** A 401 whose recovery is refused while the lock is held; a validation completes before anything of it is saved. */
  const validateDuringRefusal = async <T>(work: Promise<T>, retries: ReturnType<typeof pauseRetries>, release: () => () => void): Promise<T> => {
    await waitUntil(retries.waiting);
    await Bun.sleep(20);
    release()();
    markCodexAccountValidated("a", Date.now(), 1);
    expect(record("a").lastCodexValidationStatus).toBe("ok");
    retries.resume();
    const result = await work;
    await Bun.sleep(20);
    return result;
  };
  const expectValidated = () => {
    expect(record("a")).toMatchObject({ generation: 1, lastCodexValidationStatus: "ok" });
    expect(record("a").lastCodexValidationTerminal).toBeUndefined();
    expect(isAccountNeedsReauth("a")).toBe(false);
  };
  /** The grant may be tried once more, and the account is served meanwhile. */
  const expectServed = async (accessToken: string) => {
    expect(record("a").refreshGrantFailedFingerprint).toBeUndefined();
    expect(await getValidCodexToken("a")).toMatchObject({ accessToken });
  };

  test("a usage probe whose refresh was refused does not end a login validated since", async () => {
    seed("a");
    let release = () => {};
    let refreshes = 0;
    globalThis.fetch = (async (input: unknown) => {
      if (!String(input instanceof Request ? input.url : input).includes("/oauth/token")) return new Response("no", { status: 401 });
      refreshes++;
      release = holdConfigLock();
      return refused("invalid_grant", 400);
    }) as typeof fetch;
    const retries = pauseRetries();
    expect(await validateDuringRefusal(fetchFreshPoolAccountQuota("a", null), retries, () => release)).toMatchObject({ needsReauth: false });
    expect(refreshes).toBe(1);
    expectValidated();
    await expectServed("bearer-x");
  });

  test.each(["/v1/responses", "/v1/responses/compact"])("%s: a refused refresh does not end a login validated since", async path => {
    const releaseSpendHome = acquireOwnedSpendHome();
    try {
      seed("a", { access: "rejected-access" });
      let release = () => {};
      const harness = installHarness({ refresh: () => { release = holdConfigLock(); return refused("invalid_grant", 400); } });
      const retries = pauseRetries();
      expect((await validateDuringRefusal(sendTo(path), retries, () => release)).status).toBe(401);
      expect(harness.refreshes).toHaveLength(1);
      expectValidated();
      await expectServed("rejected-access");
    } finally { releaseSpendHome(); }
  });

  /** An error response whose body ends only when the test says so. */
  const stalledBody = (body: unknown, status: number) => {
    let end = () => {};
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
      end = () => controller.close();
    } });
    return { response: new Response(stream, { status, headers: { "content-type": "application/json" } }), end: () => end() };
  };

  test.each(["invalid_grant", "account_deactivated"])("a refusal (%s) counts from the arrival of the response, however long its body takes", async code => {
    seed("a");
    const answer = stalledBody({ error: { code } }, 400);
    const sent = tokenEndpoint(() => answer.response);
    const work = failure(recover());
    await waitUntil(() => sent.length === 1);
    await Bun.sleep(20);
    markCodexAccountValidated("a", Date.now(), 1);
    answer.end();
    await work;
    await Bun.sleep(20);
    expectValidated();
    await expectServed("bearer-x");
  });

  test("a warmup's 401 counts from the arrival of the response as well", async () => {
    seed("a");
    const answer = stalledBody({ error: { code: "token_invalidated" } }, 401);
    let asked = false;
    globalThis.fetch = (async () => { asked = true; return answer.response; }) as unknown as typeof fetch;
    const work = failure(warmCodexAccount({ accessToken: "bearer-x", chatgptAccountId: "workspace-a", account: { id: "a", generation: 1 } }));
    await waitUntil(() => asked);
    await Bun.sleep(20);
    markCodexAccountValidated("a", Date.now(), 1);
    answer.end();
    noteCodexWarmupFailure("a", 1, "http_status:401", await work);
    expectValidated();
  });

  test("a validation ends a used-up token's verdict under the code an older version stored", async () => {
    seed("a");
    tokenEndpoint(() => sameBearer(1));
    await recover();
    await recover();
    expect(record("a").lastCodexValidationCode).toBe("same_bearer_401");
    writeRecord("a", current => ({ ...current, lastCodexValidationCode: "refresh_token_invalidated", lastCodexValidationError: "refresh_revoked" }));
    expect(await failure(getValidCodexToken("a"))).toBeInstanceOf(TokenRefreshError);
    markCodexAccountValidated("a", Date.now(), record("a").generation);
    expect(record("a").lastCodexValidationStatus).toBe("ok");
    for (const field of ["lastCodexValidationTerminal", "lastCodexValidationCode", "sameBearer401State"] as const) expect(record("a")[field]).toBeUndefined();
    await expectServed("bearer-x");
  });

  test("a search's 401 counts from the arrival of the response as well", async () => {
    seed("a");
    const answer = stalledBody({ error: { message: "no" } }, 401);
    let asked = false;
    globalThis.fetch = (async () => { asked = true; return answer.response; }) as unknown as typeof fetch;
    const work = handleSearch(new Request("http://localhost/v1/alpha/search", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "search", model: "gpt-5.5", commands: { search_query: [{ q: "news" }] } }),
    }), poolConfig(), { model: "", provider: "" } as RequestLogContext);
    await waitUntil(() => asked);
    await Bun.sleep(20);
    noteCodexBearerAccepted("a", 1);
    answer.end();
    expect((await work).status).toBe(401);
    expect(record("a").sameBearer401State).toBeUndefined();
    expect(isAccountNeedsReauth("a")).toBe(false);
  });

  test("a validation allows a refused grant one more try, for every account that holds it", async () => {
    for (const again of ["refused", "granted"]) {
      seed("a", { access: "bearer-" + again, grant: "grant-" + again, expiresIn: 3 * MINUTE });
      saveCodexAccountCredential("b", record("a").credential!);
      const sent = tokenEndpoint(call => call === 1 || again === "refused" ? refused("account_deactivated")
        : Response.json({ access_token: "bearer-y", refresh_token: "grant-y", expires_in: 3600 }));
      expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "account_deactivated" });
      expect(await failure(getValidCodexToken("b"))).toMatchObject({ code: "account_deactivated" });
      await Bun.sleep(20);
      expect(sent).toHaveLength(1);
      markCodexAccountValidated("a", Date.now(), record("a").generation);
      for (const id of ["a", "b"]) expect(record(id).refreshGrantFailedFingerprint).toBeUndefined();
      expect(record("a").lastCodexValidationStatus).toBe("ok");
      // The other account has proved nothing.
      expect(record("b")).toMatchObject({ lastCodexValidationTerminal: true, lastCodexValidationCode: "account_deactivated" });
      if (again === "granted") expect((await getValidCodexToken("a")).accessToken).toBe("bearer-y");
      else {
        for (let round = 0; round < 3; round++) expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "account_deactivated" });
        for (const id of ["a", "b"]) expect(record(id).refreshGrantFailedFingerprint).toBeDefined();
      }
      expect(sent).toHaveLength(2);
    }
  });

  test("a caller that was validated since does not get the answer of a refresh that was refused before", async () => {
    seed("a", { expiresIn: 3 * MINUTE });
    let release = () => {};
    const sent = tokenEndpoint(call => {
      if (call > 1) return Response.json({ access_token: "bearer-y", refresh_token: "grant-y", expires_in: 3600 });
      release = holdConfigLock();
      return refused("account_deactivated");
    });
    const retries = pauseRetries();
    try { expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "account_deactivated" }); } finally { release(); }
    // The refused refresh still waits to save its stamp.
    markCodexAccountValidated("a", Date.now(), 1);
    const next = getValidCodexToken("a");
    await Bun.sleep(20);
    expect(sent).toHaveLength(1);
    retries.resume();
    expect((await next).accessToken).toBe("bearer-y");
    expect(sent).toHaveLength(2);
  });

  test("a login that was issued the refused grant again lifts the fence everywhere", async () => {
    for (const pending of [false, true]) {
      seed("a", { access: "old-" + pending, grant: "grant-" + pending, expiresIn: -1 });
      saveCodexAccountCredential("b", record("a").credential!);
      const sent = tokenEndpoint((call, grant) => call === 1 ? refused("invalid_grant", 400)
        : Response.json({ access_token: "new-" + grant, refresh_token: grant + "-next", expires_in: 3600 }));
      let release = () => {};
      const retries = pending ? pauseRetries() : undefined;
      if (pending) {
        const answer = globalThis.fetch;
        globalThis.fetch = (async (...args: Parameters<typeof fetch>) => { release = holdConfigLock(); return answer(...args); }) as typeof fetch;
        try { await failure(getValidCodexToken("a")); } finally { release(); }
        globalThis.fetch = answer;
      } else await failure(getValidCodexToken("a"));
      seed("a", { access: "login-" + pending, grant: "grant-" + pending, expiresIn: 2 * HOUR });
      retries?.resume();
      await Bun.sleep(20);
      setCredentialCommitTimingForTests(null);
      for (const id of ["a", "b"]) expect(record(id).refreshGrantFailedFingerprint).toBeUndefined();
      expect(await getValidCodexToken("a")).toMatchObject({ accessToken: "login-" + pending });
      expect(sent).toHaveLength(1);
    }
  });

  test("a validation that finds the lock busy changes nothing and says so", async () => {
    seed("a");
    markCodexBearerTerminal("a", 1, "token_invalidated");
    const before = record("a");
    whileLocked(() => expect(() => markCodexAccountValidated("a", Date.now(), 1)).toThrow(CodexCredentialRefreshLockTimeoutError));
    expect(record("a")).toEqual(before);
    markCodexAccountValidated("a", Date.now(), 1);
    expect((await getValidCodexToken("a")).accessToken).toBe("bearer-x");
  });

  test("a refused grant does not replace a verdict that names a reason", async () => {
    seed("a", { expiresIn: 3 * MINUTE });
    saveCodexAccountCredential("b", record("a").credential!);
    markCodexBearerTerminal("a", 1, "token_invalidated");
    tokenEndpoint(() => refused("invalid_grant", 400));
    expect(await getValidCodexToken("b")).toMatchObject({ accessToken: "bearer-x" });
    noteCodexRefreshFailure("a", 1, { reason: "revoked", code: "invalid_grant" });
    expect(record("a")).toMatchObject({ lastCodexValidationTerminal: true, lastCodexValidationCode: "token_invalidated", refreshGrantFailedCode: "invalid_grant" });
    expect(await failure(getValidCodexToken("a"))).toBeInstanceOf(TokenRefreshError);
  });

  test("a home that cannot be written keeps every refused grant that is still held", async () => {
    const accounts = 260;
    const store: Record<string, unknown> = {};
    for (let index = 0; index < accounts; index++) store["account-" + index] = {
      generation: 1, credential: { accessToken: "t" + index, refreshToken: "r" + index, expiresAt: 1, chatgptAccountId: "workspace-a" },
    };
    writeFileSync(storePath(), JSON.stringify(store));
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const write = spyOn(configModule, "atomicWriteFile").mockImplementation(() => { throw Object.assign(new Error("no"), { code: "EACCES" }); });
    try {
      const sent = tokenEndpoint(() => refused("invalid_grant", 400));
      for (let index = 0; index < accounts; index++) await failure(getValidCodexToken("account-" + index));
      await Bun.sleep(20);
      await failure(getValidCodexToken("account-0"));
      expect(sent).toHaveLength(accounts);
    } finally { write.mockRestore(); errors.mockRestore(); }
  });

  test.each(["validation", "login"])("a %s that could not be saved lifts no fence and refutes nothing", async kind => {
    seed("a", { expiresIn: -1 });
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const write = spyOn(configModule, "atomicWriteFile").mockImplementation(() => { throw Object.assign(new Error("no"), { code: "EACCES" }); });
    try {
      const sent = tokenEndpoint(() => refused("invalid_grant", 400));
      await failure(getValidCodexToken("a"));
      await Bun.sleep(20);
      const evidence = gatherRejection("a", 1)!;
      const { credential } = record("a");
      const prove = () => { if (kind === "login") saveCodexAccountCredential("a", credential!); else markCodexAccountValidated("a", Date.now(), 1); };
      expect(prove).toThrow();
      expect(rejectionStandsFor("a", evidence)).toBe(true);
      expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "invalid_grant" });
      expect(sent).toHaveLength(1);
      write.mockRestore();
      prove();
      await failure(getValidCodexToken("a"));
      expect(sent).toHaveLength(2);
    } finally { write.mockRestore(); errors.mockRestore(); }
  });

  test.each(["named", "bare"])("a %s 401 that could not be saved holds in this process until a validation", async kind => {
    seed("a", { expiresIn: kind === "named" ? HOUR : 4 * MINUTE });
    tokenEndpoint(() => new Response("down", { status: 503 }));
    await expectServed("bearer-x");
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const write = spyOn(configModule, "atomicWriteFile").mockImplementation(() => { throw Object.assign(new Error("no"), { code: "EACCES" }); });
    try {
      for (let time = 0; time < 2; time++) {
        if (kind === "named") markCodexBearerTerminal("a", 1, "token_invalidated"); else noteCodexBearerRejected("a", 1);
      }
      await Bun.sleep(20);
    } finally { write.mockRestore(); errors.mockRestore(); }
    expect(record("a").sameBearer401State).toBeUndefined();
    expect(record("a").lastCodexValidationTerminal).toBeUndefined();
    expect(await failure(getValidCodexToken("a"))).toBeInstanceOf(Error);
    markCodexAccountValidated("a", Date.now(), 1);
    await expectServed("bearer-x");
  });

  /** Run a recovery that saves its claim and the refreshed credential, but not its result. */
  const recoverUnsaved = async () => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const { atomicWriteFile } = configModule;
    const write = spyOn(configModule, "atomicWriteFile").mockImplementation((...args) => {
      const claimId = record("a").sameBearer401State?.activeClaim?.claimId;
      if (claimId && !String(args[1]).includes(claimId + '",\n        "ownerPid')) throw Object.assign(new Error("no"), { code: "EACCES" });
      return atomicWriteFile(...args);
    });
    try { return await recover(); } finally { write.mockRestore(); errors.mockRestore(); }
  };
  const unwritable = async (work: () => void) => {
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const write = spyOn(configModule, "atomicWriteFile").mockImplementation(() => { throw Object.assign(new Error("no"), { code: "EACCES" }); });
    try { work(); await Bun.sleep(20); } finally { write.mockRestore(); errors.mockRestore(); }
  };

  test("a round whose result could not be saved still counts", async () => {
    for (const lost of [1, 2]) {
      seed("a", { access: "bearer-" + lost, grant: "grant-" + lost, expiresIn: HOUR });
      const sent = tokenEndpoint(call => sameBearer(call * 10 + lost, "bearer-" + lost));
      if (lost === 2) await recover();
      expect(await recoverUnsaved()).toMatchObject({ kind: "rejected", quarantine: lost === 2 });
      expect(record("a").sameBearer401State).toMatchObject({ count: lost - 1, activeClaim: { ownerPid: process.pid } });
      if (lost === 1) expect(await recover()).toMatchObject({ kind: "rejected", quarantine: true });
      // The token has an hour left and is not handed out all the same.
      expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "same_bearer_401" });
      expect(await recover()).toMatchObject({ kind: "rejected", quarantine: true });
      expect(record("a")).toMatchObject({ sameBearer401State: { count: 2 }, lastCodexValidationTerminal: true });
      expect(sent).toHaveLength(2);
    }
  });

  test("a success that could not be saved still refutes a round that could not be saved either", async () => {
    seed("a");
    const sent = tokenEndpoint(call => sameBearer(call));
    await recoverUnsaved();
    await unwritable(() => noteCodexBearerAccepted("a", record("a").generation));
    expect(await recover()).toMatchObject({ kind: "rejected", quarantine: false });
    expect(record("a").sameBearer401State).toMatchObject({ count: 1 });
    expect(sent).toHaveLength(2);
    await expectServed("bearer-x");
  });

  test("unsaved successes and rejections apply in their order", async () => {
    seed("a", { expiresIn: 4 * MINUTE });
    tokenEndpoint(() => new Response("down", { status: 503 }));
    await unwritable(() => {
      for (let time = 0; time < 3; time++) {
        noteCodexBearerRejected("a", 1);
        noteCodexBearerAccepted("a", 1);
      }
    });
    await expectServed("bearer-x");
    await unwritable(() => { noteCodexBearerRejected("a", 1); });
    expect(await failure(getValidCodexToken("a"))).toBeInstanceOf(Error);
    // The next write of any kind saves what is known.
    seed("b", { access: "bearer-b", grant: "grant-b" });
    expect(record("a").sameBearer401State).toMatchObject({ count: 0, rejected: expect.any(String) });
  });

  test("a store that is missing for a moment refutes nothing", async () => {
    seed("a");
    seed("b", { access: "bearer-b", grant: "grant-b" });
    const evidence = gatherRejection("b", 1);
    await unwritable(() => markCodexBearerTerminal("a", 1, "token_invalidated"));
    const saved = readFileSync(storePath(), "utf8");
    rmSync(storePath());
    markCodexBearerTerminal("b", 1, "token_invalidated", evidence);
    await Bun.sleep(20);
    writeFileSync(storePath(), saved);
    for (const id of ["a", "b"]) expect(await failure(getValidCodexToken(id))).toMatchObject({ code: "token_invalidated" });
  });

  test("a 401 ends the token's grace before its body is read", async () => {
    seed("a", { expiresIn: 4 * MINUTE });
    const answer = stalledBody({ error: { message: "no" } }, 401);
    let asked = false;
    globalThis.fetch = (async (input: unknown) => {
      if (String(input instanceof Request ? input.url : input).includes("/oauth/token")) return refused("server_error", 503);
      asked = true;
      return answer.response;
    }) as typeof fetch;
    const probe = fetchFreshPoolAccountQuota("a", null);
    await waitUntil(() => asked);
    await Bun.sleep(20);
    expect(await failure(getValidCodexToken("a"))).toBeInstanceOf(TokenRefreshError);
    answer.end();
    await probe;
    expect(record("a").sameBearer401State?.rejected).toEqual(expect.any(String));
  });

  test.each([false, true])("a named usage 401 that a validation has refuted is not reported (after a refresh: %s)", async replayed => {
    seed("a");
    const answer = stalledBody({ error: { code: "token_invalidated" } }, 401);
    let reads = 0;
    globalThis.fetch = (async (input: unknown) => {
      if (String(input instanceof Request ? input.url : input).includes("/oauth/token")) {
        return Response.json({ access_token: "bearer-y", refresh_token: "grant-2", expires_in: 3600 });
      }
      return ++reads === 1 && replayed ? new Response("no", { status: 401 }) : answer.response;
    }) as typeof fetch;
    const probe = fetchFreshPoolAccountQuota("a", null);
    await waitUntil(() => reads === (replayed ? 2 : 1));
    await Bun.sleep(20);
    markCodexAccountValidated("a", Date.now(), record("a").generation);
    answer.end();
    expect(await probe).toMatchObject({ needsReauth: false });
    expect(record("a").lastCodexValidationStatus).toBe("ok");
    expect(isAccountNeedsReauth("a")).toBe(false);
  });

  test("a caller with a newer 401 does not inherit a recovery that was called off", async () => {
    seed("a");
    const sent = tokenEndpoint(() => Response.json({ access_token: "bearer-y", refresh_token: "grant-2", expires_in: 3600 }));
    const free = Promise.withResolvers<void>();
    const holding = Promise.withResolvers<void>();
    const holder = withCodexRefreshFileLock(refreshGrantFingerprintForToken("grant-1"), AbortSignal.timeout(watchdogMs(10_000)), async () => {
      holding.resolve();
      await free.promise;
    });
    await holding.promise;
    const first = recover();
    await waitUntil(() => record("a").sameBearer401State?.activeClaim !== undefined);
    markCodexAccountValidated("a", Date.now(), 1);
    const second = recover();
    await waitUntil(() => record("a").sameBearer401State?.rejected !== undefined);
    free.resolve();
    await holder;
    expect(await first).toMatchObject({ kind: "rejected", quarantine: false });
    expect(await second).toMatchObject({ kind: "rotated", refreshed: { accessToken: "bearer-y" } });
    expect(sent).toHaveLength(1);
  });

  test("a recovery that was called off is no network failure", async () => {
    seed("a");
    const sent = tokenEndpoint(() => Response.json({ access_token: "bearer-y", refresh_token: "grant-2", expires_in: 3600 }));
    for (let round = 0; round < 4; round++) {
      const free = Promise.withResolvers<void>();
      const holding = Promise.withResolvers<void>();
      const holder = withCodexRefreshFileLock(refreshGrantFingerprintForToken("grant-1"), AbortSignal.timeout(watchdogMs(10_000)), async () => {
        holding.resolve();
        await free.promise;
      });
      await holding.promise;
      const work = recover();
      await waitUntil(() => record("a").sameBearer401State?.activeClaim !== undefined);
      markCodexAccountValidated("a", Date.now(), 1);
      free.resolve();
      await holder;
      expect(await work).toMatchObject({ kind: "rejected", quarantine: false });
    }
    expect(sent).toEqual([]);
    expect(await recover()).toMatchObject({ kind: "rotated" });
  });

  test("a search's 401 is kept although the grant was rotated meanwhile", async () => {
    seed("a");
    saveCodexAccountCredential("b", record("a").credential!);
    const answer = Promise.withResolvers<Response>();
    let asked = false;
    globalThis.fetch = (async (input: unknown) => {
      if (String(input instanceof Request ? input.url : input).includes("/oauth/token")) return sameBearer(record("a").generation);
      asked = true;
      return answer.promise;
    }) as typeof fetch;
    const work = handleSearch(new Request("http://localhost/v1/alpha/search", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "search", model: "gpt-5.5", commands: { search_query: [{ q: "news" }] } }),
    }), poolConfig(), { model: "", provider: "" } as RequestLogContext);
    await waitUntil(() => asked);
    await recover("b");
    expect(record("a").generation).toBe(2);
    answer.resolve(Response.json({ error: { message: "no" } }, { status: 401 }));
    expect((await work).status).toBe(401);
    expect(record("a").sameBearer401State).toMatchObject({ count: 1, rejected: expect.any(String) });
    await recover("b");
    expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "same_bearer_401" });
  });

  test("a recovery that waited for the grant's lock spends nothing once its 401 is refuted", async () => {
    for (const refutedBy of ["validation", "success", "nothing"]) {
      seed("a", { access: "bearer-" + refutedBy, grant: "grant-" + refutedBy });
      const { generation } = record("a");
      const sent = tokenEndpoint(call => sameBearer(call, "bearer-" + refutedBy));
      const free = Promise.withResolvers<void>();
      const holding = Promise.withResolvers<void>();
      const holder = withCodexRefreshFileLock(refreshGrantFingerprintForToken("grant-" + refutedBy), AbortSignal.timeout(watchdogMs(10_000)), async () => {
        holding.resolve();
        await free.promise;
      });
      await holding.promise;
      const work = recover();
      await waitUntil(() => record("a").sameBearer401State?.activeClaim !== undefined);
      if (refutedBy === "validation") markCodexAccountValidated("a", Date.now(), generation);
      if (refutedBy === "success") noteCodexBearerAccepted("a", generation);
      free.resolve();
      await holder;
      expect(await work).toMatchObject({ kind: "rejected", quarantine: false });
      expect(sent).toHaveLength(refutedBy === "nothing" ? 1 : 0);
      expect(record("a").generation).toBe(refutedBy === "nothing" ? generation + 1 : generation);
      expect(record("a").sameBearer401State?.activeClaim).toBeUndefined();
    }
  });

  test.each(["waiting for the lock", "still on its way"])("a rejection %s survives a refresh that rotates only the grant", async when => {
    seed("a");
    saveCodexAccountCredential("b", record("a").credential!);
    const early = when === "waiting for the lock";
    tokenEndpoint(call => sameBearer(call));
    const retries = early ? pauseRetries() : undefined;
    if (early) whileLocked(() => noteCodexBearerRejected("a", 1));
    await recover("b");
    expect(record("a")).toMatchObject({ generation: 2, credential: { accessToken: "bearer-x", refreshToken: "grant-2" } });
    if (!early) recordCodexUpstreamOutcome(poolConfig(["a", "b"]), "a", 401, { credentialGeneration: 1 });
    retries?.resume();
    await waitUntil(() => record("a").sameBearer401State?.rejected !== undefined);
    expect(record("a").lastCodexValidationTerminal).toBeUndefined();
    await recover("b");
    expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "same_bearer_401" });
  });

  test("a rejection that waits for the lock ends the token's grace at once", async () => {
    seed("a", { expiresIn: 4 * MINUTE });
    tokenEndpoint(() => refused("server_error", 503));
    expect(await getValidCodexToken("a")).toMatchObject({ accessToken: "bearer-x", graceUntilMs: expect.any(Number) });
    const retries = pauseRetries();
    whileLocked(() => noteCodexBearerRejected("a", 1));
    expect(record("a").sameBearer401State).toBeUndefined();
    expect(await failure(getValidCodexToken("a"))).toBeInstanceOf(TokenRefreshError);
    // A success gives it back.
    noteCodexBearerAccepted("a", 1);
    expect(await getValidCodexToken("a")).toMatchObject({ accessToken: "bearer-x" });
    retries.resume();
  });

  test("the usage probe reads a reason next to an error object", async () => {
    seed("a");
    const calls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push(url);
      return url.includes("/oauth/token") ? sameBearer(1)
        : Response.json({ code: "token_invalidated", error: { message: "expired" } }, { status: 401 });
    }) as typeof fetch;
    expect(await fetchFreshPoolAccountQuota("a", null)).toMatchObject({ needsReauth: true });
    expect(calls.filter(url => url.includes("/oauth/token"))).toEqual([]);
    expect(record("a").lastCodexValidationCode).toBe("token_invalidated");
  });
});
