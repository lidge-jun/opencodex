import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CodexCredentialGenerationConflictError, TokenRefreshError, getValidCodexToken, markCodexAccountValidated, markCodexAccountValidationFailed,
  readCodexAccountRecord, recoverRejectedCodexBearer, refreshGrantFingerprintForToken, saveCodexAccountCredential,
} from "../../src/codex/account-store";
import { clearAccountNeedsReauth, isAccountNeedsReauth, markAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import { handleCodexAuthAPI } from "../../src/codex/auth-api/routes";
import { handleCodexAuthLoginStart } from "../../src/codex/auth-api/login-flow";
import { clearCodexPoolRefreshFailure } from "../../src/codex/pool-refresh-backoff";
import { CODEX_LOGIN_TERMINAL_TTL_MS, codexAuthLoginState } from "../../src/codex/auth-api/login-state";
import { fetchFreshPoolAccountQuota } from "../../src/codex/auth-api/pool-quota-probe";
import { CodexAuthContextError, resolveCodexAuthContext } from "../../src/codex/auth-context";
import { resetQuotaQueryBackoffForTests } from "../../src/codex/quota-query-backoff";
import { quotaRecoveryTerminalFor, resetQuotaRecoveryForTests } from "../../src/codex/quota-401-recovery";
import {
  bearerFingerprintFor, markCodexBearerTerminal, noteCodexBearerAccepted, noteCodexBearerRejected, resetRefreshGrantStateForTests,
} from "../../src/codex/refresh-grant-state";
import { setCredentialCommitTimingForTests } from "../../src/codex/rotated-credential-commit";
import { clearCodexUpstreamHealth, recordCodexUpstreamOutcome } from "../../src/codex/routing";
import {
  CODEX_DATA_PLANE_REFRESH_LEAD_MS, CODEX_GUARDIAN_REFRESH_LEAD_MS, CODEX_TOKEN_MAX_LIFETIME_MS, issuedTokenExpiresAt, liveBearerGraceUntil,
  strictJwtExpiryMs,
} from "../../src/codex/token-expiry";
import { resetOptionalShutdownHooksForTests, runOptionalShutdownHooks } from "../../src/lib/optional-shutdown-hooks";
import * as configModule from "../../src/config";
import { saveConfig } from "../../src/config";
import { acquireProcessLease } from "../../src/local-credentials/observation-lease";
import { clearLoginState, OAUTH_PROVIDERS, waitForLoginSettled } from "../../src/oauth";
import { getAccountSet, saveCredential } from "../../src/oauth/store";
import { __resetGuardianState, guardianSweep } from "../../src/oauth/token-guardian";
import type { RequestLogContext } from "../../src/server/request-log";
import { handleSearch } from "../../src/server/search";
import type { OcxConfig } from "../../src/types";
import { watchdogMs } from "../helpers/ci-watchdog";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { fakeChatGptJwt, withWorkspaceClaim } from "../helpers/fake-chatgpt-jwt";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { installHarness } from "../helpers/pool-401-fetch";
import {
  DAY, failStoreWrites, failure, holdConfigLock, home, HOUR, MINUTE, moduleUrl, pauseRetries, poolConfig, record, recover,
  refused, sameBearer, seed, sendTo, spawnOnHome, storePath, tokenEndpoint, useLifecycleHome, waitUntil,
  writeRecord,
} from "../helpers/team-token-lifecycle";

/**
 * The lifecycle of a pool account's two tokens: when each may be sent, and what a refusal of either
 * one proves. Every case counts the requests that reached the token endpoint.
 * What happens when a failure and a success cross is in `codex-team-token-crossing.test.ts`.
 */

useLifecycleHome();

describe("access token expiry", () => {
  const now = 1_800_000_000_000;
  const seconds = now / 1000;

  test("only a plain object with an integer exp in range gives an expiry", () => {
    expect(strictJwtExpiryMs(fakeChatGptJwt({ exp: seconds + 3600 }), now)).toBe(now + HOUR);
    for (const exp of [1_699_999_999, 4_102_444_801, seconds + 0.5, String(seconds), null, Number.MAX_SAFE_INTEGER + 1, -1]) {
      expect(strictJwtExpiryMs(fakeChatGptJwt({ exp }), now)).toBeUndefined();
    }
    const raw = (payload: string) => "h." + Buffer.from(payload).toString("base64url") + ".s";
    for (const token of ["opaque", "a.b", "a..c", "h.!!!.s", raw("null"), raw("[1]"), raw('"text"'), raw("{"), raw("{}")]) {
      expect(strictJwtExpiryMs(token, now)).toBeUndefined();
    }
    // The bounds themselves are valid; the far one is capped like any other long lifetime.
    expect(strictJwtExpiryMs(fakeChatGptJwt({ exp: 1_700_000_000 }), now)).toBe(1_700_000_000_000);
    expect(strictJwtExpiryMs(fakeChatGptJwt({ exp: 4_102_444_800 }), now)).toBe(now + CODEX_TOKEN_MAX_LIFETIME_MS);
  });

  test("a new token expires at the earlier of its two hints, and never after 14 days", () => {
    const tenDays = fakeChatGptJwt({ exp: seconds + 10 * 86_400 });
    expect(issuedTokenExpiresAt(tenDays, undefined, now)).toBe(now + 10 * DAY);
    expect(issuedTokenExpiresAt(tenDays, 3600, now)).toBe(now + HOUR);
    expect(issuedTokenExpiresAt("opaque", 90 * 86_400, now)).toBe(now + 14 * DAY);
    expect(issuedTokenExpiresAt("opaque", undefined, now)).toBe(now + HOUR);
    // It was issued just now, so an exp in the past means the local clock is wrong.
    expect(issuedTokenExpiresAt(fakeChatGptJwt({ exp: seconds - 60 }), 3600, now)).toBe(now + HOUR);
  });

  test("grace ends a minute before expiry or a day after the failure, whichever is first", () => {
    expect(liveBearerGraceUntil({ accessToken: "opaque", expiresAt: now + HOUR }, now)).toBe(now + HOUR - MINUTE);
    expect(liveBearerGraceUntil({ accessToken: "opaque", expiresAt: now + 5 * DAY }, now)).toBe(now + DAY);
    expect(liveBearerGraceUntil({ accessToken: "", expiresAt: now + HOUR }, now)).toBe(0);
    // The response declared a shorter life than the token's own exp, or the other way round.
    const soon = Math.floor(Date.now() / 1000) + 7200;
    const token = fakeChatGptJwt({ exp: soon });
    expect(liveBearerGraceUntil({ accessToken: token, expiresAt: soon * 1000 - HOUR }, Date.now())).toBe(soon * 1000 - HOUR - MINUTE);
    expect(liveBearerGraceUntil({ accessToken: token, expiresAt: soon * 1000 + HOUR }, Date.now())).toBe(soon * 1000 - MINUTE);
  });

  test("a request refreshes five minutes ahead, the guardian thirty", async () => {
    expect([CODEX_DATA_PLANE_REFRESH_LEAD_MS, CODEX_GUARDIAN_REFRESH_LEAD_MS]).toEqual([5 * MINUTE, 30 * MINUTE]);
    const rotated = (call: number) => Response.json({ access_token: "new-" + call, refresh_token: "next-" + call, expires_in: 3600 });
    seed("a", { expiresIn: 6 * MINUTE });
    const sent = tokenEndpoint(rotated);
    expect((await getValidCodexToken("a")).accessToken).toBe("bearer-x");
    expect(sent).toEqual([]);
    expect((await getValidCodexToken("a", { refreshLeadMs: CODEX_GUARDIAN_REFRESH_LEAD_MS })).accessToken).toBe("new-1");
    seed("b", { expiresIn: 4 * MINUTE, grant: "grant-b" });
    expect((await getValidCodexToken("b")).accessToken).toBe("new-2");
    expect(sent).toEqual(["grant-1", "grant-b"]);

    seed("a", { expiresIn: 29 * MINUTE, grant: "soon" });
    seed("b", { expiresIn: 40 * MINUTE, grant: "later" });
    saveConfig({
      port: 10100, defaultProvider: "openai", tokenGuardian: { enabled: true },
      providers: { openai: {
        adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward",
        codexAccountMode: "pool", refreshPolicy: "proactive",
      } },
    } as OcxConfig);
    expect((await guardianSweep()).refreshed).toEqual(["codex:a"]);
    expect(sent.slice(2)).toEqual(["soon"]);
  });
});

describe("a token that is still valid when its refresh fails", () => {
  test("a refused grant keeps serving the live token, without a terminal verdict, and is not sent again", async () => {
    seed("a", { expiresIn: 4 * MINUTE });
    const generation = record("a").generation;
    const sent = tokenEndpoint(() => refused("refresh_token_reused"));
    for (const _request of [1, 2, 3]) {
      expect(await getValidCodexToken("a")).toMatchObject({ accessToken: "bearer-x", generation, graceUntilMs: expect.any(Number) });
    }
    expect(sent).toEqual(["grant-1"]);
    expect(record("a").lastCodexValidationTerminal).toBeUndefined();
    expect(record("a")).toMatchObject({ lastCodexValidationStatus: "failed", lastCodexValidationCode: "refresh_token_reused" });

    // Its last minute ends the grace, and the account needs a login. Still nothing is sent.
    setSystemTime(new Date(Date.now() + 3 * MINUTE + 1));
    expect(await failure(getValidCodexToken("a"))).toMatchObject({ reason: "revoked", credentialGeneration: generation });
    expect(sent).toEqual(["grant-1"]);
  });

  test("grace is measured from the failure, so asking again does not extend it", async () => {
    // "b" shares the grant and is due; its refusal starts the clock for the long-lived token of "a".
    seed("a", { expiresIn: 5 * DAY });
    seed("b", { access: "bearer-b", workspace: "workspace-b", expiresIn: -1 });
    tokenEndpoint(() => refused("invalid_grant", 400));
    const failedAt = Date.now();
    expect(await failure(getValidCodexToken("b"))).toMatchObject({ reason: "revoked" });
    const { graceUntilMs } = await getValidCodexToken("a");
    expect(graceUntilMs! - failedAt).toBeWithin(DAY, DAY + MINUTE);
    setSystemTime(new Date(Date.now() + 23 * HOUR));
    resetRefreshGrantStateForTests();
    expect((await getValidCodexToken("a")).graceUntilMs).toBe(graceUntilMs!);
    setSystemTime(new Date(Date.now() + 2 * HOUR));
    expect(await failure(getValidCodexToken("a"))).toBeInstanceOf(TokenRefreshError);
  });

  test.each(["account_deactivated", "deactivated_workspace"])("%s ends the live token as well", async code => {
    seed("a", { expiresIn: 4 * MINUTE });
    tokenEndpoint(() => refused(code));
    expect(await failure(getValidCodexToken("a"))).toMatchObject({ reason: "revoked", code });
    expect(record("a")).toMatchObject({ lastCodexValidationTerminal: true, lastCodexValidationCode: code });
  });

  test("a terminal account gets no grace", async () => {
    seed("a", { expiresIn: 4 * MINUTE });
    writeRecord("a", current => ({ ...current, lastCodexValidationTerminal: true, lastCodexValidationStatus: "failed" }));
    tokenEndpoint(() => refused("server_error", 503));
    expect(await failure(getValidCodexToken("a"))).toMatchObject({ reason: "unknown" });
  });

  test("a token endpoint that refuses for the moment costs one early attempt per half minute", async () => {
    seed("a", { expiresIn: 4 * MINUTE });
    const sent = tokenEndpoint(() => refused("rate_limit_exceeded", 429));
    expect((await getValidCodexToken("a")).accessToken).toBe("bearer-x");
    expect((await getValidCodexToken("a")).accessToken).toBe("bearer-x");
    expect(sent).toHaveLength(1);
    setSystemTime(new Date(Date.now() + 31_000));
    expect((await getValidCodexToken("a")).accessToken).toBe("bearer-x");
    expect(sent).toHaveLength(2);
    expect(record("a").refreshGrantFailedFingerprint).toBeUndefined();
  });

  test("a token endpoint that is down gets the grant once, and the live token serves until it expires", async () => {
    seed("a", { expiresIn: 4 * MINUTE });
    const sent = tokenEndpoint(() => refused("server_error", 503));
    for (let round = 0; round < 4; round++) {
      expect(await getValidCodexToken("a")).toMatchObject({ accessToken: "bearer-x", graceUntilMs: expect.any(Number) });
      setSystemTime(new Date(Date.now() + 31_000));
    }
    setSystemTime(new Date(Date.now() + 3 * MINUTE));
    // Nobody knows whether the server used the grant, so only a login helps now.
    expect(await failure(getValidCodexToken("a"))).toMatchObject({ reason: "revoked", code: "refresh_token_reused" });
    expect(sent).toHaveLength(1);
    seed("a", { access: "login", grant: "login-grant" });
    expect((await getValidCodexToken("a")).accessToken).toBe("login");
  });

  test("the guardian reports the failure and leaves the serving account in place", async () => {
    seed("a", { expiresIn: 10 * MINUTE });
    saveConfig({
      port: 10100, defaultProvider: "openai", tokenGuardian: { enabled: true },
      providers: { openai: {
        adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward",
        codexAccountMode: "pool", refreshPolicy: "proactive",
      } },
    } as OcxConfig);
    tokenEndpoint(() => refused("invalid_grant", 400));
    const sweep = await guardianSweep();
    expect(sweep).toMatchObject({ failed: ["codex:a"], refreshed: [] });
    expect(record("a").lastCodexValidationTerminal).toBeUndefined();
  });
});

describe("a guardian warmup is a model request", () => {
  const sweep = (answer: () => Response | Promise<Response>, refresh = (call: number): Response => sameBearer(call)) => {
    saveConfig({
      port: 10100, defaultProvider: "openai", tokenGuardian: { enabled: true, codexWarmupEnabled: true },
      providers: { openai: {
        adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward",
        codexAccountMode: "pool", refreshPolicy: "proactive",
      } },
    } as OcxConfig);
    let refreshes = 0;
    globalThis.fetch = (async (input: unknown) =>
      String(input instanceof Request ? input.url : input).includes("/oauth/token") ? refresh(++refreshes) : answer()) as typeof fetch;
    return guardianSweep();
  };

  test("its 401 is kept on record, with the code that ends the credential", async () => {
    seed("a");
    expect(await sweep(() => new Response("no", { status: 401 }))).toMatchObject({ failed: ["codex:a"] });
    expect(record("a").sameBearer401State).toMatchObject({ count: 0, rejected: expect.any(String) });
    expect(record("a").lastCodexValidationTerminal).toBeUndefined();
    __resetGuardianState();
    expect(await sweep(() => refused("token_invalidated"))).toMatchObject({ failed: ["codex:a"] });
    expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "token_invalidated" });
  });

  test.each([undefined, "token_invalidated"])("its 401 (%s) survives a busy config lock and does not stop the sweep", async code => {
    seed("a");
    setCredentialCommitTimingForTests({ sleep: ms => Bun.sleep(Math.min(ms, 20)) });
    let release = () => {};
    try {
      expect(await sweep(() => {
        release = holdConfigLock();
        return code ? refused(code) : new Response("no", { status: 401 });
      })).toMatchObject({ failed: ["codex:a"] });
      expect(record("a").sameBearer401State).toBeUndefined();
    } finally { release(); }
    if (code) await waitUntil(() => record("a").lastCodexValidationCode === code);
    else await waitUntil(() => record("a").sameBearer401State?.rejected !== undefined);
    await waitUntil(() => record("a").lastCodexValidationStatus === "failed");
    expect(record("a").lastCodexValidationTerminal).toBe(code ? true : undefined);
  });

  test("its success is not a failure when the config lock is busy", async () => {
    seed("a");
    setCredentialCommitTimingForTests({ sleep: ms => Bun.sleep(Math.min(ms, 20)) });
    let release = () => {};
    try {
      expect(await sweep(() => {
        markCodexBearerTerminal("a", 1, "token_invalidated");
        release = holdConfigLock();
        return new Response('data: {"type":"response.completed"}\n\n', { headers: { "content-type": "text/event-stream" } });
      })).toMatchObject({ warmed: ["codex:a"], failed: [] });
    } finally { release(); }
    // It could not be saved, so nothing has changed. It is not recorded as a failure either.
    expect(record("a")).toMatchObject({ lastCodexValidationCode: "token_invalidated", lastCodexValidationError: "token_invalidated" });
    expect(record("a").lastCodexValidatedAt).toBeUndefined();
  });

  test.each(["guardian", "usage probe"])("a refused grant reaches the %s's result while the config lock is busy", async caller => {
    seed("a", { expiresIn: -1 });
    setCredentialCommitTimingForTests({ sleep: ms => Bun.sleep(Math.min(ms, 20)) });
    let release = () => {};
    const refuse = () => { release = holdConfigLock(); return refused("invalid_grant", 400); };
    try {
      if (caller === "guardian") {
        expect(await sweep(() => new Response("unexpected", { status: 500 }), refuse)).toMatchObject({ failed: ["codex:a"] });
      } else {
        globalThis.fetch = (async () => refuse()) as unknown as typeof fetch;
        expect(await fetchFreshPoolAccountQuota("a", null)).toMatchObject({ needsReauth: true, reauthReason: "refresh_failed" });
      }
    } finally { release(); }
    // The verdict and the stamp are two writes, and each waits for the lock on its own.
    await waitUntil(() => record("a").lastCodexValidationTerminal === true && record("a").refreshGrantFailedCode !== undefined);
    expect(record("a")).toMatchObject({ lastCodexValidationCode: "invalid_grant", refreshGrantFailedCode: "invalid_grant" });
  });

  test("the warmup that finishes a pending registration keeps its 401 through a busy config lock", async () => {
    saveCodexAccountCredential("a", {
      accessToken: "bearer-x", refreshToken: "grant-1", expiresAt: Date.now() + HOUR, chatgptAccountId: "workspace-a",
    }, { validationPending: true });
    const config = poolConfig();
    saveConfig(config);
    setCredentialCommitTimingForTests({ sleep: ms => Bun.sleep(Math.min(ms, 20)) });
    let release = () => {};
    globalThis.fetch = (async (input: unknown) => {
      if (String(input instanceof Request ? input.url : input).endsWith("/wham/usage")) {
        return Response.json({ plan_type: "pro", rate_limit: { secondary_window: { used_percent: 12, limit_window_seconds: 604_800 } } });
      }
      release = holdConfigLock();
      return refused("token_invalidated");
    }) as typeof fetch;
    const request = new Request("http://localhost/api/codex-auth/accounts/refresh", { method: "POST" });
    try {
      expect((await handleCodexAuthAPI(request, new URL(request.url), config, undefined, "gui-session"))?.status).toBe(200);
      expect(isAccountNeedsReauth("a")).toBe(true);
    } finally { release(); }
    await waitUntil(() => record("a").lastCodexValidationCode === "token_invalidated");
    expect(record("a")).toMatchObject({ lastCodexValidationTerminal: true, codexValidationPending: true });
  });

  test("its success lifts a verdict that came while it ran, although the grant has changed since", async () => {
    seed("a");
    const done = Promise.withResolvers<void>();
    let started = false;
    const running = sweep(async () => {
      started = true;
      await done.promise;
      return new Response('data: {"type":"response.completed"}\n\n', { headers: { "content-type": "text/event-stream" } });
    });
    await waitUntil(() => started);
    await recover();
    expect(await recover()).toMatchObject({ quarantine: true });
    done.resolve();
    expect(await running).toMatchObject({ warmed: ["codex:a"] });
    expect(record("a")).toMatchObject({ generation: 3 });
    expect((await getValidCodexToken("a")).accessToken).toBe("bearer-x");
  });
});

describe("a refresh grant the token endpoint refused", () => {
  test("another workspace's own verdict does not end the grace of the accounts that share the grant", async () => {
    seed("a", { access: "bearer-a", expiresIn: 4 * MINUTE });
    seed("c", { access: "bearer-c", workspace: "workspace-c", expiresIn: HOUR });
    tokenEndpoint(() => refused("invalid_grant", 400));
    expect(await getValidCodexToken("a")).toMatchObject({ graceUntilMs: expect.any(Number) });
    markCodexBearerTerminal("a", record("a").generation, "deactivated_workspace");
    resetRefreshGrantStateForTests();
    expect(await getValidCodexToken("c")).toMatchObject({ accessToken: "bearer-c", graceUntilMs: expect.any(Number) });
    expect(await failure(getValidCodexToken("a"))).toBeInstanceOf(TokenRefreshError);
  });

  test.each([
    ["refresh_token_reused", "revoked"], ["refresh_token_invalidated", "revoked"], ["invalid_grant", "revoked"],
    ["account_deactivated", "revoked"], ["refresh_token_expired", "expired"],
  ])("%s fences every account that holds it, across a restart", async (code, reason) => {
    for (const id of ["a", "b", "c"]) seed(id, { expiresIn: -1, workspace: "workspace-" + id });
    seed("other", { expiresIn: -1, grant: "grant-other" });
    const sent = tokenEndpoint(() => refused(code));
    expect(await failure(getValidCodexToken("a"))).toMatchObject({ reason, code });
    const fingerprint = refreshGrantFingerprintForToken("grant-1");
    for (const id of ["a", "b", "c"]) {
      expect(record(id)).toMatchObject({ refreshGrantFailedFingerprint: fingerprint, lastCodexValidationCode: code, lastCodexValidationTerminal: true });
    }
    expect(record("other").refreshGrantFailedFingerprint).toBeUndefined();
    resetRefreshGrantStateForTests();
    for (const id of ["a", "b", "c"]) {
      expect(await failure(getValidCodexToken(id))).toMatchObject({ reason, code, credentialGeneration: record(id).generation });
      expect(await failure(recover(id))).toMatchObject({ reason, code });
    }
    expect(sent).toEqual(["grant-1"]);
  });

  test("a fence another process writes while this one waits for the grant lock stops the request", async () => {
    seed("a", { expiresIn: -1 });
    const fingerprint = refreshGrantFingerprintForToken("grant-1");
    const lock = join(home, "codex-refresh-" + createHash("sha256").update(fingerprint).digest("hex").slice(0, 32) + ".lock");
    writeFileSync(lock, JSON.stringify({ acquiredAt: Date.now(), pid: process.pid }));
    const sent = tokenEndpoint(() => refused("refresh_token_reused"));
    const waiting = failure(getValidCodexToken("a"));
    await Bun.sleep(120);
    writeRecord("a", current => ({
      ...current, refreshGrantFailedFingerprint: fingerprint, refreshGrantFailedAt: Date.now(), refreshGrantFailedCode: "refresh_token_reused",
    }));
    unlinkSync(lock);
    expect(await waiting).toMatchObject({ reason: "revoked", code: "refresh_token_reused" });
    expect(sent).toEqual([]);
  });

  test("a new login and a completed validation both lift the fence", async () => {
    seed("a", { expiresIn: -1 });
    const sent = tokenEndpoint((call, grant) => call === 1 ? refused("invalid_grant", 400)
      : Response.json({ access_token: "new-" + grant, refresh_token: grant + "-next", expires_in: 3600 }));
    await failure(getValidCodexToken("a"));
    markCodexAccountValidated("a");
    expect(record("a").refreshGrantFailedFingerprint).toBeUndefined();
    expect((await getValidCodexToken("a")).accessToken).toBe("new-grant-1");
    seed("a", { expiresIn: -1, grant: "login" });
    expect((await getValidCodexToken("a")).accessToken).toBe("new-login");
    expect(sent).toEqual(["grant-1", "grant-1", "login"]);
  });

  // Accepted limit (a): the fence outlives this process only if the home can be written.
  test.each(["EACCES", "ENOSPC"])("an unwritable store (%s) still stops this process from resending it", async code => {
    seed("a", { expiresIn: -1 });
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const write = failStoreWrites(new Error("cannot write bearer-x"), code);
    try {
      const sent = tokenEndpoint(() => refused("refresh_token_reused"));
      expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "refresh_token_reused" });
      await waitUntil(() => errors.mock.calls.length > 0);
      const logged = errors.mock.calls.flat().join("\n");
      expect(logged).toContain("could not be recorded on disk (" + code + ")");
      expect(logged).not.toMatch(/grant-1|bearer-x/);
      expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "refresh_token_reused" });
      expect(sent).toEqual(["grant-1"]);
      expect(record("a").refreshGrantFailedFingerprint).toBeUndefined();
      // A restarted process finds the recovery record, so it does not send the grant either.
      write.mockRestore();
      await runOptionalShutdownHooks({ deadlineMs: Date.now() + 2_000 });
      resetOptionalShutdownHooksForTests();
      resetRefreshGrantStateForTests();
      expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "refresh_token_reused" });
      expect(sent).toHaveLength(1);
      expect(record("a").refreshGrantFailedFingerprint).toBe(refreshGrantFingerprintForToken("grant-1"));
    } finally {
      write.mockRestore();
      errors.mockRestore();
    }
  });

  test("a process killed between the refusal and the stamp leaves its recovery record, so the grant is not sent again", async () => {
    seed("a", { expiresIn: -1 });
    const log = join(home, "posts.log");
    const crash = `
      import { appendFileSync } from "node:fs";
      import { getValidCodexToken } from ${moduleUrl("src/codex/account-store.ts")};
      import { bindStoredCodexPoolRoutingForTests } from ${moduleUrl("tests/helpers/codex-pool-routing.ts")};
      bindStoredCodexPoolRoutingForTests();
      globalThis.fetch = async () => {
        appendFileSync(${JSON.stringify(log)}, "post\\n");
        // The status line has arrived; the process dies before the store learns about it.
        return new Response(new ReadableStream({ pull() { process.kill(process.pid, "SIGKILL"); } }), { status: 401 });
      };
      await getValidCodexToken("a");`;
    for (const round of [1, 2]) {
      await spawnOnHome(crash).exited;
      expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
      expect(record("a").refreshGrantFailedFingerprint !== undefined).toBe(round === 2);
      for (const name of readdirSync(home)) if (/^codex-refresh-.*\.lock$/.test(name)) unlinkSync(join(home, name));
    }
  }, watchdogMs(30_000));
});

describe("a rejected token that a refresh returns unchanged", () => {
  test("the second round ends it, no later 401 sends a refresh, and time does not reset the count", async () => {
    seed("a");
    const sent = tokenEndpoint(call => sameBearer(call));
    expect(await recover()).toMatchObject({ kind: "rejected", quarantine: false, generation: 2 });
    expect(record("a").sameBearer401State).toEqual({
      bearerFingerprint: createHash("sha256").update("bearer-x").digest("hex"), count: 1, rounds: [expect.any(String)], rejected: expect.any(String),
    });
    expect(record("a").lastCodexValidationTerminal).toBeUndefined();

    resetRefreshGrantStateForTests();
    setSystemTime(new Date(Date.now() + 40 * DAY));
    expect(await recover()).toMatchObject({ kind: "rejected", quarantine: true, generation: 3 });
    expect(record("a")).toMatchObject({ lastCodexValidationTerminal: true, lastCodexValidationError: "same_bearer_401" });
    expect(sent).toEqual(["grant-1", "grant-2"]);

    resetRefreshGrantStateForTests();
    setSystemTime(new Date(Date.now() + 40 * DAY));
    expect(await recover()).toMatchObject({ kind: "rejected", quarantine: true, generation: 3 });
    expect(sent).toHaveLength(2);
    expect(existsSync(join(home, "codex-401-claims")) ? readdirSync(join(home, "codex-401-claims")) : []).toEqual([]);
  });

  test("a different token, an accepted request and a completed validation each clear the count", async () => {
    seed("a");
    let access = "bearer-x";
    tokenEndpoint(call => sameBearer(call, access));
    await recover();
    noteCodexBearerAccepted("a", 1);
    expect(record("a").sameBearer401State).toBeUndefined();
    await recover();
    // A response to a token this record no longer holds says nothing about the one it has.
    noteCodexBearerAccepted("a", 99);
    expect(record("a").sameBearer401State?.count).toBe(1);
    markCodexAccountValidated("a");
    expect(record("a").sameBearer401State).toBeUndefined();
    await recover();
    access = "bearer-y";
    expect(await recover()).toMatchObject({ kind: "rotated", refreshed: { accessToken: "bearer-y" } });
    expect(record("a").sameBearer401State).toBeUndefined();
  });

  test("a failed refresh that proves nothing frees the claim and counts nothing", async () => {
    seed("a");
    let down = true;
    const sent = tokenEndpoint(call => down ? refused("rate_limit_exceeded", 429) : sameBearer(call));
    expect(await failure(recover())).toMatchObject({ reason: "unknown" });
    expect(record("a").sameBearer401State).toEqual({ bearerFingerprint: bearerFingerprintFor("bearer-x"), count: 0, rejected: expect.any(String) });
    down = false;
    expect(await recover()).toMatchObject({ quarantine: false });
    expect(record("a").sameBearer401State?.count).toBe(1);
    expect(sent).toHaveLength(2);
  });

  test("a refused grant during recovery makes the rejected account terminal", async () => {
    seed("a");
    tokenEndpoint(() => refused("invalid_grant", 400));
    expect(await failure(recover())).toMatchObject({ reason: "revoked", credentialGeneration: 1 });
    expect(record("a")).toMatchObject({ lastCodexValidationTerminal: true, sameBearer401State: { count: 0 } });
    expect(record("a").sameBearer401State?.activeClaim).toBeUndefined();
  });

  test("concurrent rejections share one refresh and count once", async () => {
    seed("a");
    const sent = tokenEndpoint(async call => { await Bun.sleep(30); return sameBearer(call); });
    const results = await Promise.all([recover(), recover(), recover()]);
    for (const result of results) expect(result).toMatchObject({ kind: "rejected", quarantine: false });
    expect(sent).toEqual(["grant-1"]);
    expect(record("a").sameBearer401State?.count).toBe(1);
  });

  test("accounts holding the same token share its budget", async () => {
    seed("a");
    seed("b");
    writeRecord("b", current => ({ ...current, credential: { ...current.credential!, expiresAt: record("a").credential!.expiresAt } }));
    const sent = tokenEndpoint(call => sameBearer(call));
    expect(await recover("a")).toMatchObject({ quarantine: false });
    expect(record("b")).toMatchObject({ generation: 2, sameBearer401State: { count: 1 }, credential: { refreshToken: "grant-2" } });
    expect(await recover("b")).toMatchObject({ quarantine: true });
    expect(await recover("a")).toMatchObject({ quarantine: true });
    expect(sent).toHaveLength(2);
  });

  test("a refresh running in this process is joined at any age, never replaced", async () => {
    seed("a");
    const release = Promise.withResolvers<void>();
    const sent = tokenEndpoint(async call => { await release.promise; return sameBearer(call); });
    const first = recover();
    await waitUntil(() => sent.length === 1);
    const claimId = record("a").sameBearer401State?.activeClaim?.claimId;
    setSystemTime(new Date(Date.now() + 10 * MINUTE));
    const second = recover();
    await Bun.sleep(50);
    expect(record("a").sameBearer401State?.activeClaim?.claimId).toBe(claimId!);
    expect(sent).toHaveLength(1);
    release.resolve();
    expect((await Promise.all([first, second])).map(result => result.kind)).toEqual(["rejected", "rejected"]);
    expect(sent).toHaveLength(1);
    expect(record("a").sameBearer401State).toMatchObject({ count: 1 });
  });

  test("a live owner in another process keeps its claim past any age; its death frees it uncounted and unsent", async () => {
    seed("a");
    const ready = join(home, "child-ready");
    const child = spawnOnHome(`
      import { writeFileSync } from "node:fs";
      import { recoverRejectedCodexBearer } from ${moduleUrl("src/codex/account-store.ts")};
      import { bindStoredCodexPoolRoutingForTests } from ${moduleUrl("tests/helpers/codex-pool-routing.ts")};
      bindStoredCodexPoolRoutingForTests();
      globalThis.fetch = () => { writeFileSync(${JSON.stringify(ready)}, "ready"); return new Promise(() => {}); };
      setInterval(() => {}, 1000);
      await recoverRejectedCodexBearer("a", { rejectedGeneration: 1, rejectedAccessToken: "bearer-x" });`);
    await waitUntil(() => existsSync(ready));
    const claim = record("a").sameBearer401State!.activeClaim!;
    expect(claim).toMatchObject({ ownerPid: child.pid, leasePath: join(home, "codex-401-claims", claim.claimId + ".sqlite") });

    const sent = tokenEndpoint(call => sameBearer(call));
    setSystemTime(new Date(Date.now() + 10 * MINUTE));
    expect(await recover()).toEqual({ kind: "busy" });
    expect(record("a").sameBearer401State!.activeClaim).toEqual(claim);
    expect(sent).toEqual([]);

    child.kill("SIGKILL");
    await child.exited;
    // The claim is free. The dead process may have used the grant, so it is not sent again and the account asks for a login.
    expect(await failure(recover())).toMatchObject({ code: "refresh_token_reused" });
    expect(sent).toEqual([]);
    expect(record("a").lastCodexValidationTerminal).toBe(true);
    expect(record("a").sameBearer401State).toEqual({ bearerFingerprint: bearerFingerprintFor("bearer-x"), count: 0, rejected: expect.any(String) });
  }, watchdogMs(30_000));

  test("a used-up token is not refreshed by an ordinary caller either, and stays terminal", async () => {
    seed("a");
    const sent = tokenEndpoint(call => sameBearer(call));
    await recover();
    await recover();
    writeRecord("a", current => ({ ...current, credential: { ...current.credential!, expiresAt: Date.now() + 2 * MINUTE } }));
    resetRefreshGrantStateForTests();
    expect(await failure(getValidCodexToken("a"))).toMatchObject({ reason: "revoked", code: "same_bearer_401", credentialGeneration: 3 });
    expect(sent).toHaveLength(2);
    // The same token saved once more is not a new credential.
    seed("a", { grant: "another-grant" });
    expect(record("a")).toMatchObject({ lastCodexValidationTerminal: true, sameBearer401State: { count: 2 } });
    seed("a", { access: "login-bearer", grant: "login-grant" });
    expect(record("a").lastCodexValidationTerminal).toBeUndefined();
  });

  test("an ordinary refresh waiting for the grant lock sees a budget another process used up", async () => {
    seed("a", { expiresIn: -1 });
    const lock = join(home, "codex-refresh-" + createHash("sha256").update(refreshGrantFingerprintForToken("grant-1")).digest("hex").slice(0, 32) + ".lock");
    writeFileSync(lock, JSON.stringify({ acquiredAt: Date.now(), pid: process.pid }));
    const sent = tokenEndpoint(call => sameBearer(call));
    const waiting = failure(getValidCodexToken("a"));
    await Bun.sleep(120);
    writeRecord("a", current => ({ ...current, sameBearer401State: { bearerFingerprint: bearerFingerprintFor("bearer-x"), count: 2 } }));
    unlinkSync(lock);
    expect(await waiting).toMatchObject({ code: "same_bearer_401" });
    expect(sent).toEqual([]);
    // The grant itself was not refused, so no fence is written for it.
    expect(record("a").refreshGrantFailedFingerprint).toBeUndefined();
  });

  test("a verdict with another cause survives the last rejection and a later accepted request", async () => {
    seed("a");
    const sent = tokenEndpoint(call => {
      if (call === 2) markCodexAccountValidationFailed("a", "token_invalidated", { terminal: true, code: "token_invalidated" });
      return sameBearer(call);
    });
    await recover();
    expect(await recover()).toMatchObject({ kind: "rejected", quarantine: true });
    expect(sent).toHaveLength(2);
    recordCodexUpstreamOutcome(poolConfig(), "a", 200, { credentialGeneration: record("a").generation });
    expect(record("a")).toMatchObject({ lastCodexValidationTerminal: true, lastCodexValidationCode: "token_invalidated" });
  });

  test("a token upstream rejected gets no grace when its next refresh fails", async () => {
    seed("a", { expiresIn: 4 * MINUTE });
    tokenEndpoint(call => call === 1
      ? Response.json({ access_token: "bearer-x", refresh_token: "grant-2", expires_in: 240 }) : refused("server_error", 503));
    expect(await recover()).toMatchObject({ kind: "rejected", quarantine: false });
    expect(await failure(getValidCodexToken("a"))).toMatchObject({ reason: "unknown" });
  });

  test("an accepted request lifts the verdict that rested on rejections, and no other", async () => {
    seed("a");
    seed("b");
    writeRecord("b", current => ({ ...current, credential: { ...current.credential!, expiresAt: record("a").credential!.expiresAt } }));
    tokenEndpoint(call => sameBearer(call));
    await recover("a");
    await recover("a");
    await recover("b");
    for (const id of ["a", "b"]) markAccountNeedsReauth(id, undefined, record(id).generation);
    // The answer to a request that was sent before the second rejection.
    recordCodexUpstreamOutcome(poolConfig(["a", "b"]), "a", 200, { credentialGeneration: 1 });
    for (const id of ["a", "b"]) {
      expect(record(id).lastCodexValidationTerminal).toBeUndefined();
      expect(record(id).sameBearer401State).toBeUndefined();
      expect(isAccountNeedsReauth(id)).toBe(false);
    }
    writeRecord("a", current => ({
      ...current, lastCodexValidationTerminal: true, lastCodexValidationStatus: "failed", lastCodexValidationCode: "token_invalidated",
      sameBearer401State: { bearerFingerprint: bearerFingerprintFor("bearer-x"), count: 1 },
    }));
    markAccountNeedsReauth("a", undefined, record("a").generation);
    recordCodexUpstreamOutcome(poolConfig(), "a", 200, { credentialGeneration: record("a").generation });
    expect(record("a")).toMatchObject({ lastCodexValidationTerminal: true, lastCodexValidationCode: "token_invalidated" });
    expect(isAccountNeedsReauth("a")).toBe(true);
  });

  test("an acceptance that meets a busy lock is saved later and spares rejections that came after it", async () => {
    seed("a");
    tokenEndpoint(call => sameBearer(call));
    await recover();
    await recover();
    const { generation } = record("a");
    markAccountNeedsReauth("a", undefined, generation);
    setCredentialCommitTimingForTests({ sleep: ms => Bun.sleep(Math.min(ms, 20)) });
    let release = holdConfigLock();
    try {
      recordCodexUpstreamOutcome(poolConfig(), "a", 200, { credentialGeneration: generation });
      expect(record("a").sameBearer401State?.count).toBe(2);
    } finally { release(); }
    await waitUntil(() => record("a").sameBearer401State === undefined);
    expect(record("a").lastCodexValidationTerminal).toBeUndefined();
    expect(isAccountNeedsReauth("a")).toBe(false);

    await recover();
    release = holdConfigLock();
    try {
      noteCodexBearerAccepted("a", record("a").generation);
      writeRecord("a", current => ({ ...current, sameBearer401State: { ...current.sameBearer401State!, count: 2 } }));
    } finally { release(); }
    await waitUntil(() => record("a").sameBearer401State?.count !== 2);
    expect(record("a").sameBearer401State?.count).toBe(1);

    // The round that was running at the acceptance settles while the acceptance waits for the lock.
    const round = { claimId: crypto.randomUUID(), ownerPid: process.pid, processStartTimeMs: null, leasePath: "", claimedAtMs: 0 };
    writeRecord("a", current => ({ ...current, sameBearer401State: { ...current.sameBearer401State!, count: 0, activeClaim: round } }));
    release = holdConfigLock();
    try {
      noteCodexBearerAccepted("a", record("a").generation);
      writeRecord("a", current => ({ ...current, sameBearer401State: { bearerFingerprint: bearerFingerprintFor("bearer-x"), count: 1, rounds: [round.claimId] } }));
    } finally { release(); }
    await waitUntil(() => record("a").sameBearer401State === undefined);
  });

  test("a rejection that waits for the lock is void once upstream accepts the token, a named reason is not", async () => {
    const busy = (work: () => void) => {
      const other = new Database(join(home, "config-mutation.sqlite"));
      other.exec("BEGIN IMMEDIATE");
      try { work(); } finally { other.exec("ROLLBACK"); other.close(); }
    };
    for (const accepted of [false, true]) {
      const id = accepted ? "a" : "b";
      seed(id, { access: "bearer-" + id, grant: "grant-" + id });
      const gate = Promise.withResolvers<void>();
      setCredentialCommitTimingForTests({ sleep: () => gate.promise });
      busy(() => noteCodexBearerRejected(id, 1));
      expect(record(id).sameBearer401State).toBeUndefined();
      if (accepted) noteCodexBearerAccepted(id, 1);
      gate.resolve();
      await Bun.sleep(20);
      if (accepted) expect(record(id).sameBearer401State).toBeUndefined();
      else expect(record(id).sameBearer401State).toMatchObject({ rejected: expect.any(String) });
    }
    // A success does not refute a named reason, whichever of the two is saved first.
    const gate = Promise.withResolvers<void>();
    setCredentialCommitTimingForTests({ sleep: () => gate.promise });
    busy(() => markCodexBearerTerminal("a", 1, "token_invalidated"));
    noteCodexBearerAccepted("a", 1);
    gate.resolve();
    await waitUntil(() => record("a").lastCodexValidationTerminal === true);
    expect(record("a").lastCodexValidationCode).toBe("token_invalidated");
  });

  test("a recovery that waits for the lock starts no refresh once upstream has accepted the token", async () => {
    seed("a");
    const sent = tokenEndpoint(call => sameBearer(call));
    const retries = pauseRetries();
    const release = holdConfigLock();
    let late: ReturnType<typeof recover>;
    try { late = recover(); await waitUntil(retries.waiting); } finally { release(); }
    noteCodexBearerAccepted("a", 1);
    retries.resume();
    expect(await late).toMatchObject({ kind: "rejected", quarantine: false });
    expect(sent).toEqual([]);
    expect(record("a").sameBearer401State).toBeUndefined();
    // The next round is the first one since the success.
    expect(await recover()).toMatchObject({ quarantine: false });
    expect(record("a").lastCodexValidationTerminal).toBeUndefined();
  });

  test("an account that joined a refresh does not bring its 401 back after a success", async () => {
    seed("a", { grant: "grant-a" });
    seed("b", { grant: "grant-b" });
    const answer = Promise.withResolvers<void>();
    const sent = tokenEndpoint(async call => { await answer.promise; return sameBearer(call); });
    const owner = recover("a");
    await waitUntil(() => sent.length === 1);
    const joined = recover("b");
    await waitUntil(() => record("b").sameBearer401State?.rejected !== undefined);
    noteCodexBearerAccepted("a", 1);
    answer.resolve();
    expect(await owner).toMatchObject({ kind: "rejected", quarantine: false });
    expect(await joined).toMatchObject({ kind: "rejected", quarantine: false });
    expect(sent).toEqual(["grant-a"]);
    for (const id of ["a", "b"]) expect(record(id).sameBearer401State).toBeUndefined();
  });

  test("a named reason that waits for the lock is void once the login passes a validation", async () => {
    seed("a");
    const retries = pauseRetries();
    const release = holdConfigLock();
    try {
      markCodexBearerTerminal("a", 1, "token_invalidated");
      markAccountNeedsReauth("a", undefined, 1);
      expect(retries.waiting()).toBe(true);
    } finally { release(); }
    markCodexAccountValidated("a", Date.now(), 1);
    expect(isAccountNeedsReauth("a")).toBe(false);
    retries.resume();
    await Bun.sleep(20);
    expect(record("a").lastCodexValidationTerminal).toBeUndefined();
    expect((await getValidCodexToken("a")).accessToken).toBe("bearer-x");
  });

  test.each([false, true])("a search that succeeds clears the token it sent and no other (login replaced: %s)", async replaced => {
    seed("a");
    const loginState = { bearerFingerprint: bearerFingerprintFor("login-bearer"), count: 1 };
    let refreshes = 0;
    let searches = 0;
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/oauth/token")) return sameBearer(++refreshes);
      if (!url.endsWith("/alpha/search")) return new Response("unexpected", { status: 404 });
      searches++;
      // Both rounds end while the search runs, and each one rotates the grant.
      await recover();
      expect(await recover()).toMatchObject({ quarantine: true });
      if (replaced) {
        seed("a", { access: "login-bearer", grant: "login-grant" });
        writeRecord("a", current => ({ ...current, sameBearer401State: loginState }));
      }
      return Response.json({ encrypted_output: null, output: "found", results: [] });
    }) as typeof fetch;
    const response = await handleSearch(new Request("http://localhost/v1/alpha/search", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "search", model: "gpt-5.5", commands: { search_query: [{ q: "news" }] } }),
    }), poolConfig(), { model: "", provider: "" } as RequestLogContext);
    expect(response.status).toBe(200);
    expect([searches, refreshes]).toEqual([1, 2]);
    if (replaced) expect(record("a").sameBearer401State).toEqual(loginState);
    else expect(record("a").sameBearer401State).toBeUndefined();
    expect((await getValidCodexToken("a")).accessToken).toBe(replaced ? "login-bearer" : "bearer-x");
  });

  test("a late clear keeps the rejection that came after the success, and only that one", async () => {
    seed("a");
    seed("b", { grant: "grant-b" });
    tokenEndpoint(call => sameBearer(call));
    await recover("a");
    const gate = Promise.withResolvers<void>();
    setCredentialCommitTimingForTests({ sleep: () => gate.promise });
    const other = new Database(join(home, "config-mutation.sqlite"));
    other.exec("BEGIN IMMEDIATE");
    try { noteCodexBearerAccepted("a", record("a").generation); } finally { other.exec("ROLLBACK"); other.close(); }
    // The clear for "a" waits. Meanwhile the token is rejected on "b", and that write saves the clear as well.
    expect(await recover("b")).toMatchObject({ kind: "rejected" });
    expect(record("a").sameBearer401State).toMatchObject({ count: 1 });
    gate.resolve();
    await Bun.sleep(20);
    expect(record("a").sameBearer401State).toMatchObject({ count: 1 });
    setCredentialCommitTimingForTests(null);
    expect(record("a").sameBearer401State?.rejected).toBeUndefined();
    expect(record("b").sameBearer401State?.rejected).toEqual(expect.any(String));
    // The next round on "b" is its second one. "a" has succeeded since its only rejection.
    clearAccountNeedsReauth("b");
    expect(await recover("b")).toMatchObject({ quarantine: true });
    expect(record("a").lastCodexValidationTerminal).toBeUndefined();
    expect((await getValidCodexToken("a")).accessToken).toBe("bearer-x");
  });

  test("a request accepted while the refresh for an earlier 401 runs takes that round back", async () => {
    seed("a");
    const answers: PromiseWithResolvers<void>[] = [];
    tokenEndpoint(async call => {
      const answer = Promise.withResolvers<void>();
      answers.push(answer);
      await answer.promise;
      return sameBearer(call);
    });
    const first = recover();
    await waitUntil(() => answers.length === 1);
    recordCodexUpstreamOutcome(poolConfig(), "a", 200, { credentialGeneration: 1 });
    expect(record("a").sameBearer401State).toMatchObject({ count: 0, activeClaim: { accepted: true } });
    answers[0]!.resolve();
    expect(await first).toMatchObject({ kind: "rejected", quarantine: false });
    expect(record("a").sameBearer401State).toBeUndefined();
    // The next round is the first one again, and the one after it ends the account.
    for (const quarantine of [false, true]) {
      const round = recover();
      const { length } = answers;
      await waitUntil(() => answers.length === length + 1);
      answers[length]!.resolve();
      expect(await round).toMatchObject({ kind: "rejected", quarantine });
    }
  });

  test("an account whose own grant yields a used-up token shares its history, and its success clears it", async () => {
    seed("a");
    seed("b", { access: "bearer-b", grant: "grant-b", workspace: "workspace-b", expiresIn: -1 });
    const sent = tokenEndpoint((call, grant) => grant === "grant-b"
      ? Response.json({ access_token: "bearer-x", refresh_token: "grant-b2", expires_in: 3600 }) : sameBearer(call));
    await recover("a");
    await recover("a");
    markAccountNeedsReauth("a", undefined, record("a").generation);
    expect((await getValidCodexToken("b")).accessToken).toBe("bearer-x");
    expect(record("b").sameBearer401State?.count).toBe(2);
    // Upstream has not rejected it on this account, so the account may still send it.
    expect(record("b").lastCodexValidationTerminal).toBeUndefined();
    recordCodexUpstreamOutcome(poolConfig(["a", "b"]), "b", 200, { credentialGeneration: record("b").generation });
    for (const id of ["a", "b"]) {
      expect(record(id).sameBearer401State).toBeUndefined();
      expect(record(id).lastCodexValidationTerminal).toBeUndefined();
      expect(isAccountNeedsReauth(id)).toBe(false);
    }
    expect(sent).toHaveLength(3);
  });

  test("a successful usage read clears the count, and the probe keeps no terminal note of its own", async () => {
    seed("a");
    const usage = () => fetchFreshPoolAccountQuota("a", null);
    let accept = false;
    const tokenRequests: string[] = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/oauth/token")) {
        tokenRequests.push(url);
        return sameBearer(tokenRequests.length);
      }
      return accept
        ? Response.json({ plan_type: "team", rate_limit: { primary_window: { used_percent: 5, limit_window_seconds: 18_000, reset_after_seconds: 60 } } })
        : new Response("no", { status: 401 });
    }) as typeof fetch;
    await recover();
    expect(record("a").sameBearer401State?.count).toBe(1);
    accept = true;
    expect(await usage()).toMatchObject({ needsReauth: false });
    expect(record("a").sameBearer401State).toBeUndefined();

    // Other accounts used the token up, and the probe's 401 ends this one. Another process may lift that
    // verdict, so only the store holds it.
    writeRecord("a", current => ({ ...current, sameBearer401State: { bearerFingerprint: bearerFingerprintFor("bearer-x"), count: 2 } }));
    accept = false;
    resetQuotaQueryBackoffForTests();
    expect(await usage()).toMatchObject({ needsReauth: true });
    const { generation } = record("a");
    expect(record("a").lastCodexValidationTerminal).toBe(true);
    expect(quotaRecoveryTerminalFor("a", generation)).toBe(false);
    recordCodexUpstreamOutcome(poolConfig(), "a", 200, { credentialGeneration: record("a").generation });
    expect(isAccountNeedsReauth("a")).toBe(false);
    expect(tokenRequests).toHaveLength(1);
  });

  test("a late 401 of the first round is not a second round", async () => {
    seed("a");
    const sent = tokenEndpoint(call => sameBearer(call));
    await recover();
    // Two requests went out with generation 1. This is the slower one's answer.
    expect(await recoverRejectedCodexBearer("a", { rejectedGeneration: 1, rejectedAccessToken: "bearer-x" }))
      .toEqual({ kind: "rejected", quarantine: false, generation: 2 });
    expect(sent).toHaveLength(1);
    expect(record("a").sameBearer401State?.count).toBe(1);
  });

  test.each(["grant-1", "grant-b"])("a late 401 of the first round on another account (%s) is not a second round either", async grant => {
    seed("a");
    seed("b", { grant, workspace: "workspace-b" });
    const sent = tokenEndpoint(call => sameBearer(call));
    const recoverSent = (id: string, { accessToken, generation, bearerRound }: Awaited<ReturnType<typeof getValidCodexToken>>) =>
      recoverRejectedCodexBearer(id, { rejectedGeneration: generation, rejectedAccessToken: accessToken, bearerRound });
    const [first, second] = [await getValidCodexToken("a"), await getValidCodexToken("b")];
    expect(await recoverSent("a", first)).toMatchObject({ kind: "rejected", quarantine: false });
    expect(await recoverSent("b", second)).toMatchObject({ kind: "rejected", quarantine: false });
    expect(sent).toHaveLength(1);
    expect(record("b").sameBearer401State).toMatchObject({ count: 1, rejected: expect.any(String) });
    // A token taken after that round starts the next one.
    if (grant === "grant-b") expect(await recoverSent("b", await getValidCodexToken("b"))).toMatchObject({ kind: "rejected", quarantine: true });
  });

  test("a second round on another account gives no grace back to the one rejected first", async () => {
    seed("a");
    seed("b", { grant: "grant-b" });
    tokenEndpoint(call => Response.json({ access_token: "bearer-x", refresh_token: "next-" + call, expires_in: 240 }));
    expect(await recover("a")).toMatchObject({ quarantine: false });
    expect(await recover("b")).toMatchObject({ quarantine: true });
    expect(record("a")).toMatchObject({ sameBearer401State: { count: 2, rejected: expect.any(String) } });
    expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "same_bearer_401" });
  });

  test("the second round ends every account the token was rejected on, however long it still lives", async () => {
    seed("a");
    seed("b", { grant: "grant-b" });
    seed("c", { grant: "grant-c" });
    tokenEndpoint(call => sameBearer(call));
    expect(await recover("a")).toMatchObject({ quarantine: false });
    expect(await recover("b")).toMatchObject({ quarantine: true });
    for (const id of ["a", "b"]) expect(await failure(getValidCodexToken(id))).toMatchObject({ code: "same_bearer_401" });
    expect((await getValidCodexToken("c")).accessToken).toBe("bearer-x");
    expect(record("c").lastCodexValidationTerminal).toBeUndefined();
  });

  test("an account keeps its grace when only its alias was rejected", async () => {
    // "b" is an exact copy of "a", so a refresh of either updates both.
    const expiresAt = Date.now() + 4 * MINUTE;
    for (const id of ["a", "b"]) saveCodexAccountCredential(id, { accessToken: "bearer-x", refreshToken: "grant-1", expiresAt, chatgptAccountId: "workspace-a" });
    let down = false;
    tokenEndpoint(call => down ? refused("server_error", 503)
      : Response.json({ access_token: "bearer-x", refresh_token: "next-" + call, expires_in: 240 }));
    await recover("a");
    expect(record("b")).toMatchObject({ generation: 2, sameBearer401State: { count: 1 } });
    expect(record("b").sameBearer401State?.rejected).toBeUndefined();
    down = true;
    expect(await getValidCodexToken("b")).toMatchObject({ accessToken: "bearer-x", graceUntilMs: expect.any(Number) });
    expect(await failure(getValidCodexToken("a"))).toBeInstanceOf(Error);
  });

  test("a success that overtakes the end of a used-up token wins", async () => {
    seed("a");
    seed("b", { grant: "grant-b", expiresIn: 30_000 });
    const sent = tokenEndpoint((call, grant) => grant === "grant-b"
      ? Response.json({ access_token: "bearer-new", refresh_token: "next-b", expires_in: 3600 }) : sameBearer(call));
    await recover("a");
    await recover("a");
    const waiting = getValidCodexToken("b");
    waiting.catch(() => {});
    recordCodexUpstreamOutcome(poolConfig(["a", "b"]), "a", 200, { credentialGeneration: record("a").generation });
    expect((await waiting).accessToken).toBe("bearer-new");
    expect(record("b").lastCodexValidationTerminal).toBeUndefined();
    expect(isAccountNeedsReauth("b")).toBe(false);
    expect(sent).toHaveLength(3);
  });

  test("a late 401 of a replaced login does not end the login, even when its token is used up elsewhere", async () => {
    seed("a");
    seed("b", { grant: "grant-b" });
    const sent = await getValidCodexToken("b");
    const { generation } = record("b");
    seed("b", { grant: "login-grant" });
    markCodexAccountValidated("b", Date.now(), record("b").generation);
    tokenEndpoint(call => sameBearer(call));
    await recover("a");
    await recover("a");
    expect(await recoverRejectedCodexBearer("b", { rejectedGeneration: generation, rejectedAccessToken: sent.accessToken, bearerRound: sent.bearerRound }))
      .toMatchObject({ kind: "rejected", quarantine: false });
    expect(record("b").lastCodexValidationTerminal).toBeUndefined();
    expect(record("b").sameBearer401State?.rejected).toBeUndefined();
  });

  test("a usage replay that is rejected as well is kept on record, and ends the account if its token is used up", async () => {
    for (const usedUp of [false, true]) {
      seed("a", { access: "bearer-a" + usedUp, grant: "grant-a" + usedUp });
      if (usedUp) {
        seed("b", { grant: "grant-b" });
        writeRecord("b", current => ({ ...current, sameBearer401State: { bearerFingerprint: bearerFingerprintFor("bearer-x"), count: 2 } }));
      }
      resetQuotaRecoveryForTests();
      resetQuotaQueryBackoffForTests();
      const access = usedUp ? "bearer-x" : "bearer-new";
      let refreshes = 0;
      globalThis.fetch = (async (input: unknown) => String(input instanceof Request ? input.url : input).includes("/oauth/token")
        ? sameBearer(++refreshes, access) : new Response("no", { status: 401 })) as typeof fetch;
      expect(await fetchFreshPoolAccountQuota("a", null)).toMatchObject({ needsReauth: usedUp });
      expect(refreshes).toBe(1);
      expect(record("a")).toMatchObject({ credential: { accessToken: access }, sameBearer401State: { rejected: expect.any(String) } });
      expect(record("a").lastCodexValidationTerminal).toBe(usedUp ? true : undefined);
    }
  });

  test("a used-up token that expires on an unrejected account ends it until a later success", async () => {
    seed("a");
    seed("b", { grant: "grant-b", expiresIn: 4 * MINUTE });
    const resolvePool = () => resolveCodexAuthContext(new Headers(), { ...poolConfig(["b"]), activeCodexAccountId: "b" }, "pool", { primeCodexPoolQuotas: async () => {} });
    tokenEndpoint(call => sameBearer(call));
    await recover("a");
    await recover("a");
    expect(await resolvePool()).toMatchObject({ accessToken: "bearer-x" });
    setSystemTime(new Date(Date.now() + 3 * MINUTE + 1));
    expect(await failure(resolvePool())).toBeInstanceOf(CodexAuthContextError);
    expect(record("b")).toMatchObject({ lastCodexValidationTerminal: true, lastCodexValidationCode: "same_bearer_401" });
    expect(isAccountNeedsReauth("b")).toBe(true);
    noteCodexBearerAccepted("a", record("a").generation);
    expect(isAccountNeedsReauth("b")).toBe(false);
    tokenEndpoint(() => Response.json({ access_token: "bearer-new", refresh_token: "next", expires_in: 3600 }));
    expect(await resolvePool()).toMatchObject({ accessToken: "bearer-new" });
  });

  test("a late success of a token served in grace clears it on the other account", async () => {
    seed("a", { grant: "grant-a", expiresIn: 4 * MINUTE });
    seed("b");
    let down = true;
    tokenEndpoint((call, grant) => grant !== "grant-a" ? sameBearer(call)
      : down ? refused("rate_limit_exceeded", 429) : Response.json({ access_token: "bearer-y", refresh_token: "next-a", expires_in: 3600 }));
    const served = await getValidCodexToken("a");
    expect(served).toMatchObject({ accessToken: "bearer-x", graceUntilMs: expect.any(Number) });
    await recover("b");
    down = false;
    setSystemTime(new Date(Date.now() + 31_000));
    clearCodexPoolRefreshFailure("a");
    expect((await getValidCodexToken("a")).accessToken).toBe("bearer-y");
    recordCodexUpstreamOutcome(poolConfig(["a", "b"]), "a", 200, { credentialGeneration: served.generation });
    expect(record("b").sameBearer401State).toBeUndefined();
  });

  test("a grant refused after a login that kept the token does not end the login", async () => {
    seed("a");
    tokenEndpoint(() => { seed("a", { grant: "login-grant" }); return refused("invalid_grant", 400); });
    expect(await failure(recover())).toMatchObject({ reason: "revoked", credentialGeneration: 1 });
    expect(record("a")).toMatchObject({ generation: 2 });
    expect(record("a").lastCodexValidationTerminal).toBeUndefined();
    expect((await getValidCodexToken("a")).accessToken).toBe("bearer-x");
  });

  test.each(["same_bearer_401", "token_invalidated"])("a stored %s verdict holds after a restart, at any expiry", async code => {
    for (const expiresIn of [HOUR, -1]) {
      seed("a", { access: "bearer-" + expiresIn, expiresIn });
      writeRecord("a", current => ({ ...current, lastCodexValidationTerminal: true, lastCodexValidationStatus: "failed", lastCodexValidationCode: code }));
      const sent = tokenEndpoint(call => sameBearer(call));
      expect(await failure(getValidCodexToken("a"))).toMatchObject({ reason: "revoked", code });
      expect(sent).toEqual([]);
    }
  });

  test("a verdict another process lifts ends this process's quarantine, but no other one", async () => {
    seed("a");
    tokenEndpoint(call => sameBearer(call));
    await recover();
    await recover();
    markAccountNeedsReauth("a", undefined, record("a").generation);
    expect(isAccountNeedsReauth("a")).toBe(true);
    const lift = () => writeRecord("a", ({ sameBearer401State: _state, lastCodexValidationTerminal: _terminal, ...rest }) => rest);
    lift();
    expect(isAccountNeedsReauth("a")).toBe(false);
    // Evidence that only this process has does not depend on the store.
    markAccountNeedsReauth("a", undefined, record("a").generation);
    lift();
    expect(isAccountNeedsReauth("a")).toBe(true);
  });

  test("an account that shares a used-up token may use it until it expires or is rejected there", async () => {
    seed("a");
    const sent = tokenEndpoint(call => sameBearer(call));
    await recover("a");
    await recover("a");
    seed("b", { access: "bearer-b", grant: "grant-b", expiresIn: 4 * MINUTE });
    writeRecord("b", current => ({
      ...current, credential: { ...current.credential!, accessToken: "bearer-x" },
      sameBearer401State: { bearerFingerprint: bearerFingerprintFor("bearer-x"), count: 2 },
    }));
    expect(await getValidCodexToken("b")).toMatchObject({ accessToken: "bearer-x", graceUntilMs: expect.any(Number) });
    expect(sent).toHaveLength(2);
    expect(record("b").lastCodexValidationTerminal).toBeUndefined();
    // After its expiry no refresh can help, and a later success of the token still lifts that verdict.
    writeRecord("b", current => ({ ...current, credential: { ...current.credential!, expiresAt: Date.now() - 1 } }));
    expect(await fetchFreshPoolAccountQuota("b", null)).toMatchObject({ needsReauth: true });
    expect(record("b")).toMatchObject({ lastCodexValidationTerminal: true, lastCodexValidationCode: "same_bearer_401" });
    noteCodexBearerAccepted("b", record("b").generation);
    expect(record("b").lastCodexValidationTerminal).toBeUndefined();
    expect(sent).toHaveLength(2);
  });

  test("a rejected token gets no grace after a refresh that failed for the moment, until upstream accepts it", async () => {
    seed("a", { expiresIn: 4 * MINUTE });
    tokenEndpoint(() => refused("rate_limit_exceeded", 429));
    expect(await failure(recover())).toMatchObject({ reason: "unknown" });
    expect(await failure(getValidCodexToken("a"))).toBeInstanceOf(Error);
    noteCodexBearerAccepted("a", 1);
    expect(record("a").sameBearer401State).toBeUndefined();
    resetRefreshGrantStateForTests();
    clearCodexPoolRefreshFailure("a");
    expect((await getValidCodexToken("a")).accessToken).toBe("bearer-x");
  });

  test("a success that arrives after its account got another token still clears the old token elsewhere", async () => {
    seed("a", { grant: "grant-a" });
    seed("b");
    const { generation } = await getValidCodexToken("a");
    tokenEndpoint(call => sameBearer(call));
    await recover("b");
    await recover("b");
    markAccountNeedsReauth("b", undefined, record("b").generation);
    seed("a", { access: "bearer-y", grant: "grant-y" });
    recordCodexUpstreamOutcome(poolConfig(["a", "b"]), "a", 200, { credentialGeneration: generation });
    expect(record("b").sameBearer401State).toBeUndefined();
    expect(record("b").lastCodexValidationTerminal).toBeUndefined();
    expect(isAccountNeedsReauth("b")).toBe(false);
  });

  test("a delayed 401 of a usage read belongs to the round it was sent in", async () => {
    seed("a");
    seed("b", { grant: "grant-b" });
    const answer = Promise.withResolvers<void>();
    let reads = 0;
    let refreshes = 0;
    globalThis.fetch = (async (input: unknown) => {
      if (String(input instanceof Request ? input.url : input).includes("/oauth/token")) return sameBearer(++refreshes);
      reads += 1;
      await answer.promise;
      return new Response("no", { status: 401 });
    }) as typeof fetch;
    const read = fetchFreshPoolAccountQuota("b", null);
    await waitUntil(() => reads === 1);
    await recover("a");
    answer.resolve();
    expect(await read).toMatchObject({ needsReauth: false });
    expect(refreshes).toBe(1);
    expect(record("b")).toMatchObject({ sameBearer401State: { count: 1, rejected: expect.any(String) } });
    expect(record("b").lastCodexValidationTerminal).toBeUndefined();
  });

  test("a usage 401 that starts no refresh still ends the grace of the token", async () => {
    seed("a");
    let refreshes = 0;
    globalThis.fetch = (async (input: unknown) => String(input instanceof Request ? input.url : input).includes("/oauth/token")
      ? sameBearer(++refreshes) : new Response("no", { status: 401 })) as typeof fetch;
    await fetchFreshPoolAccountQuota("a", null);
    noteCodexBearerAccepted("a", record("a").generation);
    expect(record("a").sameBearer401State).toBeUndefined();
    // The probe has spent its refresh for this credential.
    resetQuotaQueryBackoffForTests();
    expect(await fetchFreshPoolAccountQuota("a", null)).toMatchObject({ needsReauth: false });
    expect(refreshes).toBe(1);
    expect(record("a").sameBearer401State).toMatchObject({ count: 0, rejected: expect.any(String) });
  });

  test("a held lease keeps a claim even when its PID is this process's own", async () => {
    seed("a");
    // Two containers on one home can have the same PID, and a start time is not always readable.
    const claimId = crypto.randomUUID();
    const lease = acquireProcessLease(home, claimId, "codex-401-claims");
    try {
      writeRecord("a", current => ({ ...current, sameBearer401State: {
        bearerFingerprint: bearerFingerprintFor("bearer-x"), count: 0,
        activeClaim: { claimId, ownerPid: process.pid, processStartTimeMs: null, leasePath: lease.path, claimedAtMs: 0 },
      } }));
      const sent = tokenEndpoint(call => sameBearer(call));
      expect(await recover()).toEqual({ kind: "busy" });
      expect(sent).toEqual([]);
      expect(record("a").sameBearer401State?.activeClaim?.claimId).toBe(claimId);
      // The refresh is another process's, but the rejection happened here as well.
      expect(record("a").sameBearer401State?.rejected).toEqual(expect.any(String));
    } finally {
      lease.close();
    }
  });

  describe("without a lease file", () => {
    const claimedBy = (ownerPid: number, processStartTimeMs: number | null) => {
      const claimId = crypto.randomUUID();
      writeRecord("a", current => ({ ...current, sameBearer401State: {
        bearerFingerprint: bearerFingerprintFor("bearer-x"), count: 1,
        activeClaim: { claimId, ownerPid, processStartTimeMs, leasePath: join(home, "codex-401-claims", claimId + ".sqlite"), claimedAtMs: 0 },
      } }));
    };

    test("a dead PID and a reused PID free the claim without counting", async () => {
      const gone = spawnOnHome("process.exit(0)");
      await gone.exited;
      for (const [pid, start] of [[gone.pid, null], [process.pid, 1_000_000_000_000]] as const) {
        seed("a", { grant: "grant-for-" + start });
        claimedBy(pid, start);
        const sent = tokenEndpoint(() => refused("server_error", 503));
        expect(await failure(recover())).toMatchObject({ reason: "unknown" });
        expect(sent).toHaveLength(1);
        expect(record("a").sameBearer401State).toMatchObject({ count: 1 });
        expect(record("a").sameBearer401State?.activeClaim).toBeUndefined();
      }
    });

    test("a live PID that cannot be told apart keeps the claim", async () => {
      seed("a");
      claimedBy(process.ppid, null);
      const sent = tokenEndpoint(call => sameBearer(call));
      expect(await recover()).toEqual({ kind: "busy" });
      expect(sent).toEqual([]);
    });
  });

  test("a settlement whose claim was replaced saves the new grant and changes nothing else", async () => {
    seed("a");
    const foreign = { claimId: crypto.randomUUID(), ownerPid: process.ppid, processStartTimeMs: null, leasePath: "", claimedAtMs: 0 };
    tokenEndpoint(call => {
      writeRecord("a", current => ({ ...current, sameBearer401State: { ...current.sameBearer401State!, count: 1, activeClaim: foreign } }));
      return sameBearer(call);
    });
    expect(await recover()).toMatchObject({ kind: "rejected", quarantine: false });
    expect(record("a")).toMatchObject({
      generation: 2, credential: { refreshToken: "grant-2" }, sameBearer401State: { count: 1, activeClaim: foreign },
    });
    expect(record("a").lastCodexValidationTerminal).toBeUndefined();
  });

  test("a settlement after a new login leaves the login alone", async () => {
    seed("a");
    tokenEndpoint(call => { seed("a", { access: "login-bearer", grant: "login-grant" }); return sameBearer(call); });
    expect(await failure(recover())).toBeInstanceOf(CodexCredentialGenerationConflictError);
    expect(record("a")).toMatchObject({ generation: 2, credential: { accessToken: "login-bearer", refreshToken: "login-grant" } });
    expect(record("a").sameBearer401State).toBeUndefined();
    expect(record("a").lastCodexValidationTerminal).toBeUndefined();
  });

  test("a caller that leaves does not stop the count", async () => {
    seed("a");
    const release = Promise.withResolvers<void>();
    const sent = tokenEndpoint(async call => { await release.promise; return sameBearer(call); });
    const caller = new AbortController();
    const left = failure(recoverRejectedCodexBearer("a", { rejectedGeneration: 1, rejectedAccessToken: "bearer-x", signal: caller.signal }));
    await waitUntil(() => sent.length === 1);
    caller.abort(new Error("client left"));
    expect(await left).toMatchObject({ message: "client left" });
    release.resolve();
    await waitUntil(() => record("a").sameBearer401State?.count === 1 && !record("a").sameBearer401State?.activeClaim);
  });
});

describe("a refresh that answers for another workspace", () => {
  test("keeps the new grant without its token and ends the account with its aliases", async () => {
    seed("a", { expiresIn: -1 });
    seed("b", { expiresIn: -1, access: "older-bearer" });
    seed("c", { expiresIn: -1, workspace: "workspace-c" });
    const foreignToken = withWorkspaceClaim("foreign", "workspace-other");
    const sent = tokenEndpoint(() => Response.json({ access_token: foreignToken, refresh_token: "rotated", expires_in: 3600 }));
    expect(await failure(getValidCodexToken("a"))).toMatchObject({ reason: "revoked", code: "workspace_mismatch", credentialGeneration: 2 });
    for (const id of ["a", "b"]) {
      expect(record(id)).toMatchObject({
        generation: 2, lastCodexValidationTerminal: true, lastCodexValidationCode: "workspace_mismatch",
        credential: { accessToken: "", refreshToken: "rotated", expiresAt: 0, chatgptAccountId: "workspace-a" },
      });
      expect(isAccountNeedsReauth(id)).toBe(true);
    }
    expect(record("c")).toMatchObject({ generation: 1, credential: { refreshToken: "grant-1" } });
    expect(isAccountNeedsReauth("c")).toBe(false);
    expect(readFileSync(storePath(), "utf8")).not.toContain(foreignToken);
    // The saved grant is evidence to keep, not a grant to spend on every request.
    resetRefreshGrantStateForTests();
    expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "workspace_mismatch" });
    expect(await failure(getValidCodexToken("b"))).toMatchObject({ code: "workspace_mismatch" });
    expect(sent).toEqual(["grant-1"]);
  });

  test("an unrotated grant is not held against another workspace that shares it", async () => {
    seed("a", { expiresIn: -1 });
    seed("c", { access: "bearer-c", workspace: "workspace-c", expiresIn: -1 });
    const forC = withWorkspaceClaim("for-c", "workspace-c");
    const sent = tokenEndpoint(() => Response.json({ access_token: forC, expires_in: 3600 }));
    expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "workspace_mismatch" });
    expect(await getValidCodexToken("c")).toMatchObject({ accessToken: forC, chatgptAccountId: "workspace-c" });
    expect(record("c").lastCodexValidationTerminal).toBeUndefined();
    expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "workspace_mismatch" });
    expect(sent).toEqual(["grant-1", "grant-1"]);
  });

  test.each([false, true])("an account of another workspace that joined the refresh is judged by its own state (rotated: %s)", async rotated => {
    seed("a", { expiresIn: -1 });
    seed("c", { access: "bearer-c", workspace: "workspace-c", expiresIn: -1 });
    const forC = withWorkspaceClaim("for-c", "workspace-c");
    const answer = Promise.withResolvers<void>();
    const sent = tokenEndpoint(async () => {
      await answer.promise;
      return Response.json({ access_token: forC, expires_in: 3600, ...(rotated ? { refresh_token: "rotated" } : {}) });
    });
    const owner = failure(getValidCodexToken("a"));
    await waitUntil(() => sent.length === 1);
    const joined = rotated ? failure(getValidCodexToken("c")) : getValidCodexToken("c");
    await Bun.sleep(20);
    answer.resolve();
    expect(await owner).toMatchObject({ code: "workspace_mismatch" });
    // The spent grant is not sent again for "c", and the mismatch is not its verdict in either case.
    expect(await joined).toMatchObject(rotated ? { code: "refresh_token_reused" } : { accessToken: forC });
    expect(sent).toEqual(rotated ? ["grant-1"] : ["grant-1", "grant-1"]);
    expect(record("c").lastCodexValidationCode).toBeUndefined();
  });

  test("an account that joined a refresh does not get the owner's verdict about the owner's token", async () => {
    seed("a", { expiresIn: -1 });
    seed("c", { access: "bearer-c", workspace: "workspace-c", expiresIn: -1 });
    const lock = join(home, "codex-refresh-" + createHash("sha256").update(refreshGrantFingerprintForToken("grant-1")).digest("hex").slice(0, 32) + ".lock");
    writeFileSync(lock, JSON.stringify({ acquiredAt: Date.now(), pid: process.pid }));
    const sent = tokenEndpoint(() => Response.json({ access_token: "new-c", refresh_token: "next-c", expires_in: 3600 }));
    const owner = failure(getValidCodexToken("a"));
    const joined = getValidCodexToken("c");
    joined.catch(() => {});
    await Bun.sleep(60);
    markCodexBearerTerminal("a", record("a").generation, "token_invalidated");
    unlinkSync(lock);
    expect(await owner).toMatchObject({ code: "token_invalidated" });
    expect((await joined).accessToken).toBe("new-c");
    expect(record("c").lastCodexValidationTerminal).toBeUndefined();
    expect(sent).toEqual(["grant-1"]);
  });

  test("two disagreeing claims in one token count as another workspace; an opaque token does not", async () => {
    seed("a", { expiresIn: -1 });
    const conflicting = fakeChatGptJwt({
      chatgpt_account_id: "workspace-a", "https://api.openai.com/auth": { chatgpt_account_id: "workspace-other" },
    });
    tokenEndpoint(call => Response.json({ access_token: call === 1 ? conflicting : "opaque", refresh_token: "r" + call, expires_in: 3600 }));
    expect(await failure(getValidCodexToken("a"))).toMatchObject({ code: "workspace_mismatch" });
    seed("a", { expiresIn: -1, grant: "login" });
    expect((await getValidCodexToken("a")).accessToken).toBe("opaque");
  });

  test("an account rebound to another workspace while it waited is not served from the old request", async () => {
    seed("a", { expiresIn: -1 });
    const lock = join(home, "codex-refresh-" + createHash("sha256").update(refreshGrantFingerprintForToken("grant-1")).digest("hex").slice(0, 32) + ".lock");
    writeFileSync(lock, JSON.stringify({ acquiredAt: Date.now(), pid: process.pid }));
    const sent = tokenEndpoint(() => refused("invalid_grant", 400));
    const waiting = failure(getValidCodexToken("a"));
    await Bun.sleep(120);
    seed("a", { access: "rebound", grant: "rebound-grant", workspace: "workspace-b" });
    unlinkSync(lock);
    expect(await waiting).toBeInstanceOf(CodexCredentialGenerationConflictError);
    expect(sent).toEqual([]);
  });
});

describe("quarantine names the credential that failed", () => {
  const resolvePool = () => resolveCodexAuthContext(new Headers(), poolConfig(), "pool", { primeCodexPoolQuotas: async () => {} });

  test("a failure that arrives after a new login does not quarantine the login", async () => {
    seed("a", { expiresIn: -1 });
    tokenEndpoint(() => { seed("a", { access: "login-bearer", grant: "login-grant" }); return refused("invalid_grant", 400); });
    const error = await failure(resolvePool());
    expect(error).toBeInstanceOf(CodexAuthContextError);
    expect((error as Error).cause).toMatchObject({ credentialGeneration: 1 });
    expect(isAccountNeedsReauth("a")).toBe(false);
    expect((await resolvePool())).toMatchObject({ kind: "pool", accessToken: "login-bearer" });
  });

  test("the same failure on the stored credential quarantines exactly that generation", async () => {
    seed("a", { expiresIn: -1 });
    tokenEndpoint(() => refused("invalid_grant", 400));
    await failure(resolvePool());
    expect(isAccountNeedsReauth("a")).toBe(true);
    seed("a", { access: "login-bearer", grant: "login-grant" });
    expect(isAccountNeedsReauth("a")).toBe(false);
  });

  test("the usage probe quarantines the generation its error names, and nothing without one", async () => {
    const warnings = spyOn(console, "warn").mockImplementation(() => {});
    try {
      // The login appears while the token lookup is failing.
      const untagged = async (): Promise<never> => { seed("a"); throw new TokenRefreshError("revoked", "gone"); };
      expect(await fetchFreshPoolAccountQuota("a", null, undefined, undefined, untagged)).toMatchObject({ needsReauth: false });
      expect(isAccountNeedsReauth("a")).toBe(false);
      expect(record("a").lastCodexValidationTerminal).toBeUndefined();
      expect(warnings.mock.calls.flat().map(String).some(line => line.includes("reauth_mark_skipped"))).toBe(true);
    } finally { warnings.mockRestore(); }
    const { generation } = record("a");
    const late = async (): Promise<never> => { seed("a", { access: "login-bearer", grant: "login-grant" }); throw new TokenRefreshError("revoked", "gone", 401, undefined, generation); };
    expect(await fetchFreshPoolAccountQuota("a", null, undefined, undefined, late)).toMatchObject({ credentialGeneration: generation });
    expect(isAccountNeedsReauth("a")).toBe(false);
    expect(record("a").lastCodexValidationTerminal).toBeUndefined();
  });

  test("an error without a generation is logged and quarantines nothing", async () => {
    seed("a", { expiresIn: -1 });
    globalThis.fetch = (async () => { throw new TypeError("socket closed near grant-1"); }) as typeof fetch;
    const warnings = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await failure(resolvePool())).toBeInstanceOf(CodexAuthContextError);
      const line = warnings.mock.calls.flat().map(String).find(text => text.includes("reauth_mark_skipped"))!;
      expect(JSON.parse(line.slice(line.indexOf("{")))).toMatchObject({ reason: "credential_generation_unknown", error: "TypeError" });
      expect(line).not.toContain("grant-1");
    } finally {
      warnings.mockRestore();
    }
    expect(isAccountNeedsReauth("a")).toBe(false);
  });
});

describe("a 401 on the request path", () => {
  let releaseSpendHome: (() => void) | undefined;
  beforeEach(() => { releaseSpendHome = acquireOwnedSpendHome(); seed("a", { access: "rejected-access" }); });
  afterEach(() => { releaseSpendHome?.(); releaseSpendHome = undefined; });
  const send = sendTo;

  test.each(["/v1/responses", "/v1/responses/compact"])("%s never replays the rejected token and quarantines on the second round", async path => {
    let call = 0;
    const harness = installHarness({ refresh: () => sameBearer(++call, "rejected-access") });
    expect((await send(path)).status).toBe(401);
    expect(isAccountNeedsReauth("a")).toBe(false);
    expect(harness.sends).toHaveLength(1);
    expect((await send(path)).status).toBe(401);
    expect(isAccountNeedsReauth("a")).toBe(true);
    expect(harness.refreshes).toEqual(["grant-1", "grant-2"]);

    // As after a restart: the mark is gone, the stored verdict is not.
    clearAccountNeedsReauth("a");
    clearCodexUpstreamHealth();
    resetRefreshGrantStateForTests();
    expect((await send(path)).status).toBe(401);
    expect(isAccountNeedsReauth("a")).toBe(true);
    expect(harness.refreshes).toHaveLength(2);
  });

  test.each(["account_deactivated", "deactivated_workspace", "token_invalidated", "invalid_workspace_selected"])("%s quarantines at once without a refresh", async code => {
    for (const [index, path] of ["/v1/responses", "/v1/responses/compact"].entries()) {
      seed("a", { access: "rejected-access", grant: "grant-" + index });
      const harness = installHarness({ responseForSend: () => Response.json({ error: { code } }, { status: 401 }) });
      expect((await send(path)).status).toBe(401);
      expect(harness.refreshes).toEqual([]);
      expect(isAccountNeedsReauth("a")).toBe(true);
      expect(record("a")).toMatchObject({ lastCodexValidationTerminal: true, lastCodexValidationCode: code });
      clearCodexUpstreamHealth();
    }
  });

  test("a terminal code for a token that a login replaced meanwhile uses the login", async () => {
    const harness = installHarness({ responseForSend: authorization => {
      if (authorization !== "Bearer rejected-access") return undefined;
      seed("a", { access: "login-bearer", grant: "login-grant" });
      return Response.json({ error: { code: "token_invalidated" } }, { status: 401 });
    } });
    expect((await send("/v1/responses")).status).toBe(200);
    expect(harness.sends).toEqual(["Bearer rejected-access", "Bearer login-bearer"]);
    expect(harness.refreshes).toEqual([]);
    expect(isAccountNeedsReauth("a")).toBe(false);
    expect(record("a").lastCodexValidationTerminal).toBeUndefined();
  });

  test.each(["/v1/responses", "/v1/responses/compact"])("%s: a late terminal code does not end a login that kept the token", async path => {
    const harness = installHarness({ responseForSend: () => {
      seed("a", { access: "rejected-access", grant: "login-grant" });
      markCodexAccountValidated("a", Date.now(), record("a").generation);
      return Response.json({ error: { code: "token_invalidated" } }, { status: 401 });
    } });
    expect((await send(path)).status).toBe(401);
    expect(harness.sends).toHaveLength(1);
    expect(harness.refreshes).toEqual([]);
    expect(record("a").lastCodexValidationTerminal).toBeUndefined();
    expect(isAccountNeedsReauth("a")).toBe(false);
  });

  test.each(["/v1/responses", "/v1/responses/compact"])("%s stores a terminal code that answers the replay", async path => {
    const harness = installHarness({
      refresh: () => Response.json({ access_token: "refreshed-access", refresh_token: "next", expires_in: 3600 }),
      responseForSend: authorization => authorization === "Bearer refreshed-access"
        ? Response.json({ error: { code: "account_deactivated" } }, { status: 401 }) : undefined,
    });
    expect((await send(path)).status).toBe(401);
    expect(harness.sends).toEqual(["Bearer rejected-access", "Bearer refreshed-access"]);
    expect(record("a")).toMatchObject({ generation: 2, lastCodexValidationTerminal: true, lastCodexValidationCode: "account_deactivated" });
    clearAccountNeedsReauth("a");
    clearCodexUpstreamHealth();
    resetRefreshGrantStateForTests();
    await send(path);
    expect(harness.sends).toHaveLength(2);
    expect(harness.refreshes).toHaveLength(1);
  });

  test.each(["/v1/responses", "/v1/responses/compact"])("%s keeps the rejection of a replay that names no reason", async path => {
    const harness = installHarness({
      refresh: () => Response.json({ access_token: "refreshed-access", refresh_token: "next", expires_in: 3600 }),
      responseForSend: () => Response.json({ error: { message: "no" } }, { status: 401 }),
    });
    expect((await send(path)).status).toBe(401);
    expect(harness.sends).toHaveLength(2);
    expect(record("a")).toMatchObject({ generation: 2, sameBearer401State: { count: 0, rejected: expect.any(String) } });
  });

  test.each(["/v1/responses", "/v1/responses/compact"])("%s stores a terminal code although upstream forbids a retry", async path => {
    const harness = installHarness({ responseForSend: () =>
      Response.json({ error: { code: "token_invalidated" } }, { status: 401, headers: { "x-should-retry": "false" } }) });
    expect((await send(path)).status).toBe(401);
    expect(harness.sends).toHaveLength(1);
    expect(harness.refreshes).toEqual([]);
    expect(record("a")).toMatchObject({ lastCodexValidationTerminal: true, lastCodexValidationCode: "token_invalidated" });
  });

  test.each(["/v1/responses", "/v1/responses/compact"])("%s does not repeat a verdict that a validation has refuted since", async path => {
    let release = () => {};
    let validated = false;
    setCredentialCommitTimingForTests({ sleep: async () => {
      // The first retry pause: the verdict waits, and the validation comes first.
      release();
      release = () => {};
      if (!validated) markCodexAccountValidated("a", Date.now(), 1);
      validated = true;
      await Bun.sleep(1);
    } });
    const harness = installHarness({ responseForSend: () => { release = holdConfigLock(); return refused("token_invalidated"); } });
    try { expect((await send(path)).status).toBe(401); } finally { release(); }
    await Bun.sleep(20);
    expect(validated).toBe(true);
    expect(harness.sends).toHaveLength(1);
    expect(harness.refreshes).toEqual([]);
    expect(record("a")).toMatchObject({ lastCodexValidationStatus: "ok" });
    expect(record("a").lastCodexValidationTerminal).toBeUndefined();
    expect(isAccountNeedsReauth("a")).toBe(false);
  });

  test.each(["/v1/responses", "/v1/responses/compact"])("%s stores the terminal code of the account that took over from a limited one", async path => {
    seed("a", { access: "limited-access" });
    seed("b", { access: "other-access", grant: "grant-b", workspace: "workspace-b" });
    const harness = installHarness({ responseForSend: authorization => authorization === "Bearer other-access"
      ? refused("token_invalidated")
      : Response.json({ error: { type: "usage_limit_reached", code: "usage_limit_reached", message: "limit" } }, { status: 429 }) });
    await send(path, ["a", "b"]);
    expect(harness.sends).toEqual(["Bearer limited-access", "Bearer other-access"]);
    expect(record("a").lastCodexValidationTerminal).toBeUndefined();
    expect(record("b")).toMatchObject({ lastCodexValidationTerminal: true, lastCodexValidationCode: "token_invalidated" });
    // Nothing but the stored verdict is left after a restart.
    clearAccountNeedsReauth("b");
    resetRefreshGrantStateForTests();
    expect(await failure(getValidCodexToken("b"))).toMatchObject({ code: "token_invalidated" });
  });

  test("an accepted request clears an earlier rejection", async () => {
    let call = 0;
    let accept = false;
    installHarness({
      refresh: () => sameBearer(++call, "rejected-access"),
      responseForSend: () => accept ? Response.json({ id: "ok", object: "response", status: "completed", output: [] }) : undefined,
    });
    await send("/v1/responses");
    expect(record("a").sameBearer401State?.count).toBe(1);
    accept = true;
    expect((await send("/v1/responses")).status).toBe(200);
    expect(record("a").sameBearer401State).toBeUndefined();
  });
});

describe("a pool login", () => {
  async function login(access: string, claimedAccountId: string) {
    const config = poolConfig(["b"]);
    saveConfig(config);
    const generic = { access: "generic-access", refresh: "generic-refresh", expires: Date.now() + HOUR, accountId: "generic-account" };
    await saveCredential("chatgpt", generic);
    const before = getAccountSet("chatgpt");
    const upstream: (string | null)[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      upstream.push(new Headers(init?.headers).get("chatgpt-account-id"));
      return Response.json({ plan_type: "pro", rate_limit: { primary_window: { used_percent: 100, limit_window_seconds: 604_800 } } });
    }) as typeof fetch;
    const originalLogin = OAUTH_PROVIDERS.chatgpt!.login;
    OAUTH_PROVIDERS.chatgpt!.login = async controller => {
      controller.onAuth({ url: "https://example.test/oauth" });
      return { access, refresh: "pool-grant", expires: Date.now() + HOUR, accountId: claimedAccountId, email: "new@example.test" };
    };
    const settled = Promise.withResolvers<void>();
    let poll: (() => void) | undefined;
    const realSetTimeout = globalThis.setTimeout;
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number, ...rest: unknown[]) => {
      if (delay === 2_000) { poll = callback; return 0; }
      if (delay === CODEX_LOGIN_TERMINAL_TTL_MS) { settled.resolve(); return 0; }
      return realSetTimeout(callback, delay, ...rest);
    }) as unknown as typeof setTimeout);
    try {
      const response = await handleCodexAuthLoginStart(new Request("http://127.0.0.1/api/codex-auth/login", {
        method: "POST", body: JSON.stringify({ id: "a", openBrowser: false }),
      }), config);
      const { flowId } = await response.json() as { flowId: string };
      expect(await waitForLoginSettled("chatgpt", 1_000, flowId)).toBe(true);
      poll!();
      await settled.promise;
      return { state: codexAuthLoginState.get(flowId), upstream, before, after: getAccountSet("chatgpt") };
    } finally {
      timer.mockRestore();
      OAUTH_PROVIDERS.chatgpt!.login = originalLogin;
      clearLoginState("chatgpt");
    }
  }

  test("refuses a token that names only an organization, before any request or write", async () => {
    const organizationOnly = fakeChatGptJwt({ organizations: [{ id: "org-only" }] });
    const { state, upstream } = await login(organizationOnly, "org-only");
    expect(state).toMatchObject({ status: "error", error: expect.stringContaining("account identity") });
    expect(upstream).toEqual([]);
    expect(readCodexAccountRecord("a")).toBeNull();
  });

  test("stores the claimed workspace in the pool and leaves the generic ChatGPT login alone", async () => {
    const access = withWorkspaceClaim("pool-access", "workspace-claimed");
    // The ID token's organization must not win over the claim in the token that is sent.
    const { state, upstream, before, after } = await login(access, "org-from-id-token");
    expect(state).toMatchObject({ status: "done", accountId: "a" });
    expect(new Set(upstream)).toEqual(new Set(["workspace-claimed"]));
    expect(record("a").credential).toMatchObject({ accessToken: access, refreshToken: "pool-grant", chatgptAccountId: "workspace-claimed" });
    expect(before?.accounts).toHaveLength(1);
    expect(after).toEqual(before);
  });
});
