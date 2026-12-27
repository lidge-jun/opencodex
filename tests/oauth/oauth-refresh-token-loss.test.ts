import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  forceRefreshOAuthAccessSnapshot,
  getValidAccessTokenForAccount,
  getValidAccessTokenSnapshot,
  OAUTH_PROVIDERS,
  OAuthLoginRequiredError,
  OAuthTokenRefreshStaleError,
  refreshAnthropicAccountWithLock,
  refreshGenericAccountWithLock,
  refreshXaiAccountWithLock,
} from "../../src/oauth";
import { detectOAuthWarning } from "../../src/oauth/health";
import { refreshKimiToken } from "../../src/oauth/kimi";
import { sweepExpiredXaiPermanentFailureVerdicts } from "../../src/oauth/refresh-lock";
import {
  createOAuthRefreshIntentLock,
  getAccountCredential,
  getAccountSet,
  getAuthRefreshIntentLockPath,
  getAuthStoreLockPath,
  getAuthStorePath,
  markAccountNeedsReauth,
  mutateStore,
  OAuthFileLockError,
  saveCredential,
} from "../../src/oauth/store";
import { XAI_OAUTH_DISCOVERY_URL } from "../../src/oauth/xai";
import type { OAuthCredentials } from "../../src/oauth/types";
import { handleResponses } from "../../src/server/responses";
import type { OcxConfig } from "../../src/types";
import { COLD_SPAWN_WARMUP_HOOK_BUDGET_MS, warmModuleGraph } from "../helpers/cold-spawn-warmup";
import { startFakeIdp, type FakeIdp, type FakeIdpReply, type FakeIdpRequest } from "../helpers/fake-idp";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoRoot } from "../helpers/repo-root";
import { INTERNAL_DEADLINE_MS, SPAWN_BUDGET_MS } from "../helpers/test-budget";

// Every case here is about one thing: once a token endpoint may have rotated a refresh token,
// the proxy must neither resend the old one nor lose the new one.
setDefaultTimeout(30_000);

const ENV_KEYS = ["HOME", "USERPROFILE", "OPENCODEX_HOME", "CLAUDE_CONFIG_DIR", "KIMI_CODE_OAUTH_HOST", "KIMI_OAUTH_HOST",
  "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];
const savedEnv = new Map<string, string | undefined>();
let tmp = "";
let idp: FakeIdp | undefined;

beforeEach(() => {
  tmp = join(tmpdir(), `oauth-token-loss-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(join(tmp, ".claude"), { recursive: true });
  for (const key of ENV_KEYS) { savedEnv.set(key, process.env[key]); delete process.env[key]; }
  process.env.HOME = tmp;
  process.env.USERPROFILE = tmp;
  process.env.OPENCODEX_HOME = join(tmp, "ocx");
  process.env.CLAUDE_CONFIG_DIR = join(tmp, ".claude");
  writeFileSync(join(tmp, ".claude", ".credentials.json"), "{}");
});

afterEach(async () => {
  await idp?.close();
  idp = undefined;
  for (const [key, value] of savedEnv) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  savedEnv.clear();
  // Cases reuse the same synthetic credential, so a rejected grant must not carry over.
  sweepExpiredXaiPermanentFailureVerdicts(Number.POSITIVE_INFINITY);
  removeTreeWithRetry(tmp);
});

async function seedExpired(provider: string, refresh: string, extra: Partial<OAuthCredentials> = {}): Promise<string> {
  await saveCredential(provider, { access: `${provider}-old`, refresh, expires: 1, accountId: `${provider}-acct`, ...extra });
  return getAccountSet(provider)!.activeAccountId;
}

const row = (provider: string, id: string) => getAccountSet(provider)!.accounts.find(account => account.id === id)!;
/** The credential as another process would read it: straight from the file. */
const onDisk = (provider: string): OAuthCredentials =>
  JSON.parse(readFileSync(getAuthStorePath(), "utf8"))[provider].accounts[0].credential;
const failure = (pending: Promise<unknown>) => pending.then(
  value => { throw new Error(`expected a failed refresh, got ${String(value)}`); },
  (error: unknown) => error as Error,
);
function gate(): { opened: Promise<void>; open: () => void } {
  let open!: () => void;
  return { opened: new Promise<void>(resolve => { open = resolve; }), open };
}

/** Every poll sleep advances this clock, so the production 30 s and 35 s limits run in no real time. */
function fastClock() {
  let elapsed = 0;
  return {
    elapsed: () => elapsed,
    lock: { now: () => Date.now() + elapsed, sleep: async (ms: number) => { elapsed += Math.max(ms, 1); } },
  };
}

/** Replaces `AbortSignal.timeout`. Deadlines are recorded and end only when the test calls `expire`. */
function heldDeadlines() {
  const requested: number[] = [];
  const held: AbortController[] = [];
  const spy = spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    const deadline = new AbortController();
    requested.push(ms);
    held.push(deadline);
    return deadline.signal;
  });
  return {
    requested,
    expire: () => { for (const deadline of held) deadline.abort(new DOMException("The operation timed out.", "TimeoutError")); },
    restore: () => spy.mockRestore(),
  };
}

const XAI_TOKEN_URL = "https://auth.x.ai/oauth2/token";
const XAI_VENDOR = {
  tokenUrl: XAI_TOKEN_URL,
  success: { access_token: "fresh", refresh_token: "rt-rotated", expires_in: 3600 },
  sentToken: (request: FakeIdpRequest) => new URLSearchParams(request.body).get("refresh_token"),
};
const VENDORS = {
  xai: XAI_VENDOR,
  // Same token endpoint, separate refresh code.
  "grok-legacy-oauth": XAI_VENDOR,
  cursor: {
    tokenUrl: "https://api2.cursor.sh/auth/exchange_user_api_key",
    success: { accessToken: "fresh", refreshToken: "rt-rotated" },
    sentToken: (request: FakeIdpRequest) => request.authorization.replace("Bearer ", ""),
  },
};

for (const provider of ["xai", "grok-legacy-oauth", "cursor"] as const) {
  const vendor = VENDORS[provider];

  /** Token requests receive `replies` in order; anything after the list succeeds. */
  async function seedWithReplies(replies: Array<FakeIdpReply | (() => FakeIdpReply)>): Promise<{ id: string; tokenRequests: () => FakeIdpRequest[] }> {
    const id = await seedExpired(provider, "rt-old");
    idp = await startFakeIdp(request => {
      if (request.url === XAI_OAUTH_DISCOVERY_URL) {
        return { status: 200, json: {
          authorization_endpoint: "https://auth.x.ai/oauth2/authorize",
          token_endpoint: XAI_TOKEN_URL,
          device_authorization_endpoint: "https://auth.x.ai/oauth2/device/authorize",
        } };
      }
      const reply = replies.shift() ?? { status: 200, json: vendor.success };
      return typeof reply === "function" ? reply() : reply;
    });
    return { id, tokenRequests: () => idp!.sentTo(vendor.tokenUrl) };
  }

  describe(`${provider} refresh with an unknown outcome`, () => {
    const ambiguous: Array<[string, FakeIdpReply]> = [
      ["a 503 after the server rotated the token", { status: 503 }],
      ["a 503 whose body names a dead grant", { status: 503, json: { error: "invalid_grant" } }],
      ["a 500", { status: 500 }],
      ["a connection dropped before the response", "drop"],
      ["a connection dropped in the response body", "drop-mid-body"],
    ];
    for (const [name, reply] of ambiguous) test(`${name} sends one request and keeps the login`, async () => {
      const { id, tokenRequests } = await seedWithReplies([reply]);
      const error = await failure(getValidAccessTokenForAccount(provider, id));
      expect(error).not.toBeInstanceOf(OAuthLoginRequiredError);
      expect(tokenRequests().map(vendor.sentToken)).toEqual(["rt-old"]);
      expect(row(provider, id).needsReauth).toBeUndefined();
      expect(onDisk(provider).refresh).toBe("rt-old");
      // The failure is retryable: the next refresh is allowed to run.
      expect(await getValidAccessTokenForAccount(provider, id)).toBe("fresh");
      expect(onDisk(provider).refresh).toBe("rt-rotated");
    });

    test("a request timeout sends one request and keeps the login", async () => {
      const deadlines = heldDeadlines();
      const { id, tokenRequests } = await seedWithReplies([() => { deadlines.expire(); return "stall"; }]);
      try {
        expect((await failure(getValidAccessTokenForAccount(provider, id))).name).toBe("TimeoutError");
      } finally { deadlines.restore(); }
      expect(tokenRequests()).toHaveLength(1);
      expect(row(provider, id).needsReauth).toBeUndefined();
    });

    test("a 429 is still retried in the same refresh", async () => {
      const { id, tokenRequests } = await seedWithReplies([{ status: 429 }]);
      expect(await getValidAccessTokenForAccount(provider, id)).toBe("fresh");
      expect(tokenRequests().map(vendor.sentToken)).toEqual(["rt-old", "rt-old"]);
      expect(onDisk(provider).refresh).toBe("rt-rotated");
    });

    test("a 503 that follows a retried 429 ends the refresh", async () => {
      const { id, tokenRequests } = await seedWithReplies([{ status: 429 }, { status: 503 }]);
      expect(await failure(getValidAccessTokenForAccount(provider, id))).not.toBeInstanceOf(OAuthLoginRequiredError);
      expect(tokenRequests()).toHaveLength(2);
      expect(row(provider, id).needsReauth).toBeUndefined();
    });

    test("an explicit invalid_grant still requires a new login", async () => {
      const { id, tokenRequests } = await seedWithReplies([{ status: 400, json: { error: "invalid_grant" } }]);
      expect(await failure(getValidAccessTokenForAccount(provider, id))).toBeInstanceOf(OAuthLoginRequiredError);
      expect(tokenRequests()).toHaveLength(1);
      expect(row(provider, id).needsReauth).toBe(true);
    });
  });
}

describe("GitHub Copilot keeps a rotated ghr_ token before the Copilot exchange", () => {
  const HOST = "octo.ghe.com";
  const TOKEN_URL = `https://${HOST}/login/oauth/access_token`;
  const COPILOT = { status: 200, json: { token: "copilot-fresh", refresh_in: 1500 } };

  /** GitHub accepts each `ghr_` token once; the second token call answers from `exchanges` in order. */
  async function start(
    exchanges: Array<FakeIdpReply | (() => Promise<FakeIdpReply>)>,
    /** Runs after GitHub retired the sent token and before its answer leaves. */
    afterRotation?: (sent: string) => Promise<void>,
  ) {
    const id = await seedExpired("github-copilot", "ghr_1", {
      accountId: `${HOST}:42`, githubCopilotHost: HOST, apiBaseUrl: `https://copilot-api.${HOST}`,
    });
    let current = 1;
    idp = await startFakeIdp(async request => {
      if (request.url === TOKEN_URL) {
        const sent = new URLSearchParams(request.body).get("refresh_token")!;
        if (sent !== `ghr_${current}`) return { status: 400, json: { error: "invalid_grant" } };
        const next = current += 1;
        await afterRotation?.(sent);
        return { status: 200, json: { access_token: `ghu_${next}`, refresh_token: `ghr_${next}` } };
      }
      if (request.url.endsWith("/copilot_internal/v2/token")) {
        const next = exchanges.shift() ?? COPILOT;
        return typeof next === "function" ? await next() : next;
      }
      return { status: 200, json: { id: 42, login: "octo" } };
    });
    return { id, grants: () => idp!.sentTo(TOKEN_URL).map(request => new URLSearchParams(request.body).get("refresh_token")) };
  }

  test("a failed second call leaves the rotated token on disk and the next refresh uses it", async () => {
    const { id, grants } = await start([{ status: 503 }]);
    expect(await failure(getValidAccessTokenForAccount("github-copilot", id))).not.toBeInstanceOf(OAuthLoginRequiredError);
    // Host and origin stay: without them the next refresh would go to github.com.
    expect(onDisk("github-copilot")).toMatchObject({
      refresh: "ghr_2", access: "", expires: 0, githubCopilotHost: HOST, apiBaseUrl: `https://copilot-api.${HOST}`, accountId: `${HOST}:42`,
    });
    expect(row("github-copilot", id).needsReauth).toBeUndefined();
    expect(detectOAuthWarning("github-copilot", row("github-copilot", id))).toBeUndefined();
    expect(await getValidAccessTokenForAccount("github-copilot", id)).toBe("copilot-fresh");
    expect(grants()).toEqual(["ghr_1", "ghr_2"]);
    expect(onDisk("github-copilot").refresh).toBe("ghr_3");
  });

  test("the rotated token is on disk before the second call, and the final save still lands", async () => {
    let duringExchange: OAuthCredentials | undefined;
    const { id, grants } = await start([async () => { duringExchange = onDisk("github-copilot"); return COPILOT; }]);
    expect(await getValidAccessTokenForAccount("github-copilot", id)).toBe("copilot-fresh");
    expect(duringExchange).toMatchObject({ refresh: "ghr_2", access: "", expires: 0 });
    expect(onDisk("github-copilot")).toMatchObject({ refresh: "ghr_2", access: "copilot-fresh", githubCopilotHost: HOST });
    expect(onDisk("github-copilot").expires).toBeGreaterThan(Date.now());
    expect(grants()).toEqual(["ghr_1"]);
  });

  test("a rejected-token caller never receives the empty interim access token", async () => {
    const entered = gate(), release = gate();
    const { id, grants } = await start([async () => { entered.open(); await release.opened; return COPILOT; }]);
    await saveCredential("github-copilot", { ...getAccountCredential("github-copilot", id)!, access: "rejected", expires: Date.now() + 3_600_000 });
    const rejected = await getValidAccessTokenSnapshot("github-copilot");
    const first = forceRefreshOAuthAccessSnapshot(rejected);
    await entered.opened;
    const duringExchange = onDisk("github-copilot").access;
    const second = forceRefreshOAuthAccessSnapshot(rejected);
    release.open();
    expect(duringExchange).toBe("");
    expect((await second).accessToken).toBe("copilot-fresh");
    expect((await first).accessToken).toBe("copilot-fresh");
    expect(grants()).toEqual(["ghr_1"]);
  });

  test("a login saved during the second call wins over the refresh", async () => {
    const { id } = await start([async () => {
      await saveCredential("github-copilot", {
        access: "login-access", refresh: "ghr_login", expires: Date.now() + 3_600_000, accountId: `${HOST}:42`, githubCopilotHost: HOST,
      });
      return COPILOT;
    }]);
    expect(await getValidAccessTokenForAccount("github-copilot", id)).toBe("login-access");
    expect(onDisk("github-copilot").refresh).toBe("ghr_login");
  });

  test("a failed early save is tried again when the second call fails too", async () => {
    const { id, grants } = await start([async () => { unlinkSync(getAuthStoreLockPath()); return { status: 503 }; }]);
    // A lock dated in the future never goes stale, so the first save runs out its whole wait.
    writeFileSync(getAuthStoreLockPath(), `${JSON.stringify({ version: 1, ownerId: "other", pid: 1, createdAt: Date.now() + 3_600_000 })}\n`);
    await failure(refreshGenericAccountWithLock("github-copilot", id, OAUTH_PROVIDERS["github-copilot"]!,
      getAccountCredential("github-copilot", id)!, { storeLock: fastClock().lock }));
    expect(onDisk("github-copilot")).toMatchObject({ refresh: "ghr_2", access: "", expires: 0 });
    expect(await getValidAccessTokenForAccount("github-copilot", id)).toBe("copilot-fresh");
    expect(grants()).toEqual(["ghr_1", "ghr_2"]);
  });

  // Two processes, with the refresh lock already lost by the first: B takes A's early save, rotates
  // again, and A finishes while B's answer is still on its way.
  for (const [name, exchange] of [["finishes", { status: 200, json: { token: "copilot-b", refresh_in: 1500 } }], ["fails", { status: 503 }]] as const) {
    test(`a token rotated by a second process survives the first one's late save when its exchange ${name}`, async () => {
      const lostLock = { intentLock: { acquire: async () => ({ ownerId: "test", keepAlive() {}, release() {} }) } };
      const def = OAUTH_PROVIDERS["github-copilot"]!;
      const refresh = (id: string) =>
        refreshGenericAccountWithLock("github-copilot", id, def, getAccountCredential("github-copilot", id)!, lostLock);
      const aExchanging = gate(), finishA = gate(), bRotated = gate(), answerB = gate();
      const { id, grants } = await start([
        async () => {
          aExchanging.open();
          await finishA.opened;
          return { status: 200, json: { token: "copilot-a", refresh_in: 1500, endpoints: { api: `https://copilot-proxy.${HOST}` } } };
        },
        exchange,
      ], async sent => { if (sent === "ghr_2") { bRotated.open(); await answerB.opened; } });
      const a = refresh(id);
      await aExchanging.opened;
      const b = refresh(id).catch((error: unknown) => error);
      await bRotated.opened;
      finishA.open();
      expect(await a).toBe("copilot-a");
      expect(onDisk("github-copilot").refresh).toBe("ghr_2");
      answerB.open();
      const result = await b;
      if (name === "finishes") expect(result).toBe("copilot-b");
      else expect(result).not.toBeInstanceOf(OAuthLoginRequiredError);
      expect(onDisk("github-copilot").refresh).toBe("ghr_3");
      // When B fails, the access token A saved still works, so it must still be there.
      expect(onDisk("github-copilot").access).toBe(name === "finishes" ? "copilot-b" : "copilot-a");
      expect(onDisk("github-copilot").expires).toBeGreaterThan(Date.now());
      // The origin belongs to the access token.
      expect(onDisk("github-copilot").apiBaseUrl).toBe(`https://copilot-${name === "finishes" ? "api" : "proxy"}.${HOST}`);
      expect(row("github-copilot", id).needsReauth).toBeUndefined();
      expect(grants()).toEqual(["ghr_1", "ghr_2"]);
    });
  }

  test("a token rotated by a second process survives the first one's late save when the early save fails", async () => {
    const lostLock = { intentLock: { acquire: async () => ({ ownerId: "test", keepAlive() {}, release() {} }) }, storeLock: fastClock().lock };
    const refresh = (id: string) => refreshGenericAccountWithLock("github-copilot", id, OAUTH_PROVIDERS["github-copilot"]!,
      getAccountCredential("github-copilot", id)!, lostLock);
    const aExchanging = gate(), finishA = gate(), bRotated = gate(), answerB = gate();
    const { id } = await start([
      async () => { aExchanging.open(); await finishA.opened; return { status: 200, json: { token: "copilot-a", refresh_in: 1500 } }; },
      async () => { unlinkSync(getAuthStoreLockPath()); return { status: 200, json: { token: "copilot-b", refresh_in: 1500 } }; },
    ], async sent => { if (sent === "ghr_2") { bRotated.open(); await answerB.opened; } });
    const a = refresh(id);
    await aExchanging.opened;
    const b = refresh(id);
    await bRotated.opened;
    finishA.open();
    await a;
    // Held until B's second call, so B's early save times out.
    writeFileSync(getAuthStoreLockPath(), `${JSON.stringify({ version: 1, ownerId: "other", pid: 1, createdAt: Date.now() + 3_600_000 })}\n`);
    answerB.open();
    expect(await b).toBe("copilot-b");
    expect(onDisk("github-copilot")).toMatchObject({ refresh: "ghr_3", access: "copilot-b" });
  });

  /** A refresh by a process that has lost, or never had, the refresh lock. */
  const refreshWithoutLock = (id: string) => refreshGenericAccountWithLock("github-copilot", id, OAUTH_PROVIDERS["github-copilot"]!,
    getAccountCredential("github-copilot", id)!, { intentLock: { acquire: async () => ({ ownerId: "test", keepAlive() {}, release() {} }) } });

  /** Another process finishes with `ghr_2` and `copilot-a` while B rotates `ghr_2`. B's exchange then fails. */
  async function failAfterAnotherProcess(expires: number) {
    const rotated = gate(), answer = gate();
    const started = await start([{ status: 503 }], async sent => { if (sent === "ghr_2") { rotated.open(); await answer.opened; } });
    const stale = getAccountCredential("github-copilot", started.id)!;
    await fetch(TOKEN_URL, { method: "POST", body: new URLSearchParams({ refresh_token: "ghr_1" }).toString() });
    await saveCredential("github-copilot", { ...stale, refresh: "ghr_2", access: "", expires: 0 });
    const b = refreshWithoutLock(started.id).catch((error: unknown) => error);
    await rotated.opened;
    await saveCredential("github-copilot", { ...stale, refresh: "ghr_2", access: "copilot-a", expires });
    return { id: started.id, finish: async () => { answer.open(); expect(await b).toBeInstanceOf(Error); } };
  }

  test("an early save does not keep an expired access token of another process", async () => {
    const { finish } = await failAfterAnotherProcess(Date.now() - 60_000);
    await finish();
    expect(onDisk("github-copilot")).toMatchObject({ refresh: "ghr_3", access: "", expires: 0 });
  });

  test("a rejected access token that an early save kept is not served again", async () => {
    const { finish } = await failAfterAnotherProcess(Date.now() + 1_500_000);
    const rejected = await getValidAccessTokenSnapshot("github-copilot");
    expect(rejected.accessToken).toBe("copilot-a");
    await finish();
    expect(onDisk("github-copilot")).toMatchObject({ refresh: "ghr_3", access: "copilot-a" });
    expect((await forceRefreshOAuthAccessSnapshot(rejected)).accessToken).toBe("copilot-fresh");
  });

  test("a forced refresh that waited for the lock does not return the rejected access token", async () => {
    const { id, finish } = await failAfterAnotherProcess(Date.now() + 1_500_000);
    const caller = getAccountCredential("github-copilot", id)!;
    // The early save of the other process lands while this caller waits for the lock.
    const intentLock = { acquire: async () => { await finish(); return { ownerId: "test", keepAlive() {}, release() {} }; } };
    expect(await refreshGenericAccountWithLock("github-copilot", id, OAUTH_PROVIDERS["github-copilot"]!, caller, { intentLock })).toBe("copilot-fresh");
  });

  for (const [name, exchange] of [["finishes", COPILOT], ["fails", { status: 503 }]] as const) {
    test(`a second process that resends the spent token does not log the account out when the exchange ${name}`, async () => {
      const rotated = gate(), answer = gate();
      const { id, grants } = await start([exchange], async () => { rotated.open(); await answer.opened; });
      const a = refreshWithoutLock(id).catch((error: unknown) => error);
      await rotated.opened;
      expect(await failure(refreshWithoutLock(id))).toBeInstanceOf(OAuthLoginRequiredError);
      const marked = row("github-copilot", id).needsReauth;
      answer.open();
      await a;
      expect(marked).toBe(true);
      expect(grants()).toEqual(["ghr_1", "ghr_1"]);
      expect(onDisk("github-copilot").refresh).toBe("ghr_2");
      expect(row("github-copilot", id).needsReauth).toBeUndefined();
    });
  }

  test("a third process that resends the spent token does not log the account out", async () => {
    const rotated = gate(), answer = gate();
    const { id, grants } = await start([], async sent => { if (sent === "ghr_2") { rotated.open(); await answer.opened; } });
    await refreshWithoutLock(id);
    const b = refreshWithoutLock(id).catch((error: unknown) => error);
    await rotated.opened;
    expect(await failure(refreshWithoutLock(id))).toBeInstanceOf(OAuthLoginRequiredError);
    const marked = row("github-copilot", id).needsReauth;
    answer.open();
    await b;
    expect(marked).toBe(true);
    expect(grants()).toEqual(["ghr_1", "ghr_2", "ghr_2"]);
    expect(onDisk("github-copilot").refresh).toBe("ghr_3");
    expect(row("github-copilot", id).needsReauth).toBeUndefined();
  });

  test("a verification hold that lands during the refresh stays", async () => {
    const { id } = await start([], async () => { await markAccountNeedsReauth("github-copilot", id, true, "verify_account"); });
    await getValidAccessTokenForAccount("github-copilot", id);
    expect(onDisk("github-copilot").refresh).toBe("ghr_2");
    expect(row("github-copilot", id)).toMatchObject({ needsReauth: true, needsReauthReason: "verify_account" });
  });

  test("renewing a lost refresh lock leaves the new owner's lock alone", async () => {
    const path = getAuthRefreshIntentLockPath("github-copilot", "acct");
    const guard = await createOAuthRefreshIntentLock("github-copilot", "acct").acquire();
    unlinkSync(path);
    writeFileSync(path, "other owner");
    utimesSync(path, 1_000, 1_000);
    guard.keepAlive();
    guard.release();
    expect(readFileSync(path, "utf8")).toBe("other owner");
    expect(statSync(path).mtimeMs).toBe(1_000_000);
  });

  test("a process that finishes after a second one saved early asks for a retry, not a login", async () => {
    const lostLock = { intentLock: { acquire: async () => ({ ownerId: "test", keepAlive() {}, release() {} }) } };
    const refresh = (id: string) => refreshGenericAccountWithLock("github-copilot", id, OAUTH_PROVIDERS["github-copilot"]!,
      getAccountCredential("github-copilot", id)!, lostLock);
    const aExchanging = gate(), finishA = gate(), bExchanging = gate(), finishB = gate();
    const { id } = await start([
      async () => { aExchanging.open(); await finishA.opened; return COPILOT; },
      async () => { bExchanging.open(); await finishB.opened; return COPILOT; },
    ]);
    const a = refresh(id).catch((error: unknown) => error);
    await aExchanging.opened;
    const b = refresh(id).catch((error: unknown) => error);
    await bExchanging.opened;
    finishA.open();
    const first = await a;
    // B always finishes, so a failure here cannot leave its request open for the next test.
    finishB.open();
    const second = await b;
    expect(first).toBeInstanceOf(OAuthTokenRefreshStaleError);
    expect(second).toBe("copilot-fresh");
    expect(onDisk("github-copilot").refresh).toBe("ghr_3");
    expect(row("github-copilot", id).needsReauth).toBeUndefined();
  });

  test("the refresh lock stays held while the Copilot exchange is slow", async () => {
    let elapsed = 0;
    const now = () => Date.now() + elapsed;
    const beats: Array<() => void> = [];
    const realSetInterval = globalThis.setInterval;
    const interval = spyOn(globalThis, "setInterval").mockImplementation(((run: () => void, ms: number) => {
      if (ms !== 30_000) return realSetInterval(run, ms);
      beats.push(run);
      return realSetInterval(() => {}, 1_000_000);
    }) as typeof setInterval);
    const lock = (id: string, waitTimeoutMs?: number) =>
      createOAuthRefreshIntentLock("github-copilot", id, { now, ...(waitTimeoutMs === undefined ? {} : { waitTimeoutMs }) });
    let takeover: unknown;
    try {
      const { id } = await start([async () => {
        // 200 seconds pass, longer than the 120 seconds after which a silent owner counts as dead.
        for (let step = 0; step < 2; step += 1) { elapsed += 100_000; for (const beat of beats) beat(); }
        takeover = await lock(id, 0).acquire().then(guard => { guard.release(); return "taken"; }, (error: unknown) => error);
        return COPILOT;
      }]);
      expect(await refreshGenericAccountWithLock("github-copilot", id, OAUTH_PROVIDERS["github-copilot"]!,
        getAccountCredential("github-copilot", id)!, { intentLock: lock(id) })).toBe("copilot-fresh");
      expect(takeover).toBeInstanceOf(OAuthFileLockError);
      // Released at the end: the next owner does not wait.
      (await lock(id, 0).acquire()).release();
    } finally { interval.mockRestore(); }
  });

  test("a stalled Copilot exchange ends after 30 seconds and keeps the rotated token", async () => {
    const deadlines = heldDeadlines();
    const { id, grants } = await start([async () => { deadlines.expire(); return "stall"; }]);
    try {
      expect((await failure(getValidAccessTokenForAccount("github-copilot", id))).name).toBe("TimeoutError");
    } finally { deadlines.restore(); }
    // One deadline for the GitHub grant, one for everything after it.
    expect(deadlines.requested).toEqual([30_000, 30_000]);
    expect(onDisk("github-copilot").refresh).toBe("ghr_2");
    expect(await getValidAccessTokenForAccount("github-copilot", id)).toBe("copilot-fresh");
    expect(grants()).toEqual(["ghr_1", "ghr_2"]);
  }, 10_000);

  test("a durable gho_ token has the same exchange deadline", async () => {
    const deadlines = heldDeadlines();
    const { id, grants } = await start([async () => { deadlines.expire(); return "stall"; }]);
    await saveCredential("github-copilot", { ...getAccountCredential("github-copilot", id)!, refresh: "gho_durable" });
    try {
      expect((await failure(getValidAccessTokenForAccount("github-copilot", id))).name).toBe("TimeoutError");
    } finally { deadlines.restore(); }
    expect(deadlines.requested).toEqual([30_000]);
    expect(grants()).toEqual([]);
    expect(onDisk("github-copilot").refresh).toBe("gho_durable");
  }, 10_000);

  test("a stalled account lookup reports the deadline and is not repeated", async () => {
    const id = await seedExpired("github-copilot", "ghr_1");
    const deadlines = heldDeadlines();
    idp = await startFakeIdp(request => {
      if (request.url.endsWith("/login/oauth/access_token")) return { status: 200, json: { access_token: "ghu_2", refresh_token: "ghr_2" } };
      if (request.url.endsWith("/copilot_internal/v2/token")) return COPILOT;
      // The exchange has its answer first, so only the lookup is left to fail.
      setTimeout(deadlines.expire, 50);
      return "stall";
    });
    try {
      expect((await failure(getValidAccessTokenForAccount("github-copilot", id))).name).toBe("TimeoutError");
    } finally { deadlines.restore(); }
    expect(idp.requests.filter(request => request.url.endsWith("/user"))).toHaveLength(1);
    expect(onDisk("github-copilot").refresh).toBe("ghr_2");
  }, 10_000);

  for (const [name, path] of [["GitHub grant", "/login/oauth/access_token"], ["Copilot exchange", "/copilot_internal/v2/token"]] as const) {
    test(`a ${name} that stalls in the response body reports the deadline`, async () => {
      const id = await seedExpired("github-copilot", "ghr_1");
      const deadlines = heldDeadlines();
      idp = await startFakeIdp(request => {
        if (request.url.endsWith(path)) return "stall-mid-body";
        if (request.url.endsWith("/login/oauth/access_token")) return { status: 200, json: { access_token: "ghu_2", refresh_token: "ghr_2" } };
        return { status: 200, json: { id: 42, login: "octo" } };
      });
      const send = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await send(input, init);
        // Headers have arrived, so the deadline ends the body read.
        if (String(input).endsWith(path)) setTimeout(deadlines.expire, 0);
        return response;
      }) as typeof fetch;
      try {
        expect((await failure(getValidAccessTokenForAccount("github-copilot", id))).name).toBe("TimeoutError");
      } finally { deadlines.restore(); globalThis.fetch = send; }
      expect(row("github-copilot", id).needsReauth).toBeUndefined();
    }, 10_000);
  }

  test("a deadline between two account lookups is not reported as a cancelled login", async () => {
    const id = await seedExpired("github-copilot", "ghr_1");
    const deadlines = heldDeadlines();
    idp = await startFakeIdp(request => {
      if (request.url.endsWith("/login/oauth/access_token")) return { status: 200, json: { access_token: "ghu_2", refresh_token: "ghr_2" } };
      if (request.url.endsWith("/copilot_internal/v2/token")) return COPILOT;
      // The retry waits 500 ms; the deadline ends that wait.
      setTimeout(deadlines.expire, 150);
      return { status: 500 };
    });
    try {
      expect((await failure(getValidAccessTokenForAccount("github-copilot", id))).name).toBe("TimeoutError");
    } finally { deadlines.restore(); }
    expect(idp.requests.filter(request => request.url.endsWith("/user"))).toHaveLength(1);
  }, 10_000);

  test("keepAlive renews at once, with one timer that ends at release", async () => {
    let elapsed = 0;
    const now = () => Date.now() + elapsed;
    const lock = () => createOAuthRefreshIntentLock("github-copilot", "acct", { now, waitTimeoutMs: 0 });
    const guard = await lock().acquire();
    const started = spyOn(globalThis, "setInterval");
    try {
      elapsed = 100_000;
      guard.keepAlive();
      guard.keepAlive();
      elapsed = 200_000;
      // Dead by its creation time, alive by its renewal.
      expect(await failure(lock().acquire())).toBeInstanceOf(OAuthFileLockError);
      guard.release();
      guard.keepAlive();
      expect(started.mock.calls.filter(call => call[1] === 30_000)).toHaveLength(1);
      (await lock().acquire()).release();
    } finally { started.mockRestore(); guard.release(); }
  });

  test("the interim save does not clear a reauthentication mark", async () => {
    const { id } = await start([{ status: 503 }]);
    await markAccountNeedsReauth("github-copilot", id, true);
    await failure(getValidAccessTokenForAccount("github-copilot", id));
    expect(onDisk("github-copilot").refresh).toBe("ghr_2");
    expect(row("github-copilot", id).needsReauth).toBe(true);
  });
});

describe("ChatGPT single slot keeps its refresh token when the response has none", () => {
  for (const [name, extra] of [["omits it", {}], ["sends an empty string", { refresh_token: "" }]] as const) {
    test(`the response ${name}`, async () => {
      const id = await seedExpired("chatgpt", "rt-chatgpt");
      idp = await startFakeIdp(() => ({ status: 200, json: { access_token: "chatgpt-fresh", expires_in: 3600, ...extra } }));
      expect(await getValidAccessTokenForAccount("chatgpt", id)).toBe("chatgpt-fresh");
      expect(onDisk("chatgpt")).toMatchObject({ access: "chatgpt-fresh", refresh: "rt-chatgpt" });
    });
  }

  test("a returned refresh token replaces the stored one", async () => {
    const id = await seedExpired("chatgpt", "rt-chatgpt");
    idp = await startFakeIdp(() => ({ status: 200, json: { access_token: "chatgpt-fresh", refresh_token: "rt-next", expires_in: 3600 } }));
    await getValidAccessTokenForAccount("chatgpt", id);
    expect(onDisk("chatgpt").refresh).toBe("rt-next");
  });
});

describe("Kimi refresh deadline and cancellation", () => {
  const SUCCESS = { status: 200, json: { access_token: "kimi-fresh", refresh_token: "rt-rotated", expires_in: 3600 } };

  for (const stall of ["stall", "stall-mid-body"] as const) test(`a server that answers with ${stall} is cut off after 30 seconds`, async () => {
    const id = await seedExpired("kimi", "rt-old");
    const deadlines = heldDeadlines();
    const replies: Array<() => FakeIdpReply> = [() => { if (stall === "stall") deadlines.expire(); return stall; }];
    idp = await startFakeIdp(() => replies.shift()?.() ?? SUCCESS);
    const send = globalThis.fetch;
    if (stall === "stall-mid-body") globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await send(input, init);
      // Headers have arrived, so the deadline ends the body read.
      setTimeout(deadlines.expire, 0);
      return response;
    }) as typeof fetch;
    try {
      expect((await failure(getValidAccessTokenForAccount("kimi", id))).name).toBe("TimeoutError");
    } finally { deadlines.restore(); globalThis.fetch = send; }
    expect(deadlines.requested).toEqual([30_000]);
    expect(idp.requests).toHaveLength(1);
    expect(row("kimi", id).needsReauth).toBeUndefined();
    expect(await getValidAccessTokenForAccount("kimi", id)).toBe("kimi-fresh");
  }, 10_000);

  test("the refresh operation's own signal ends the request", async () => {
    idp = await startFakeIdp(() => "stall");
    const operation = new AbortController();
    const pending = failure(OAUTH_PROVIDERS.kimi!.refresh("rt-old", operation.signal, { access: "", refresh: "rt-old", expires: 0 }));
    while (idp.requests.length === 0) await Bun.sleep(5);
    const reason = new Error("refresh operation ended");
    operation.abort(reason);
    expect(await pending).toBe(reason);
    expect((await failure(refreshKimiToken("rt-old", { timeoutMs: 50 }))).name).toBe("TimeoutError");
  }, 10_000);

  test("a client that disconnects leaves the refresh running, and the rotated token is saved", async () => {
    const id = await seedExpired("kimi", "rt-old");
    const entered = gate(), release = gate();
    idp = await startFakeIdp(async () => { entered.open(); await release.opened; return SUCCESS; });
    const client = new AbortController();
    const config = { providers: { kimi: { adapter: "openai-chat", authMode: "oauth", baseUrl: "https://api.kimi.com/coding/v1",
      models: ["fixture-model"], fetch: async () => { throw new Error("unexpected fixture send"); } } } } as unknown as OcxConfig;
    const response = handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" }, signal: client.signal,
      body: JSON.stringify({ model: "kimi/fixture-model", input: "fixture", stream: false }),
    }), config, { model: "", provider: "" }, { abortSignal: client.signal }).then(() => undefined, () => undefined);
    await entered.opened;
    client.abort(new Error("client disconnected"));
    await Bun.sleep(20);
    const joined = getValidAccessTokenForAccount("kimi", id);
    release.open();
    expect(await joined).toBe("kimi-fresh");
    await response;
    expect(onDisk("kimi").refresh).toBe("rt-rotated");
    expect(idp.sentTo("https://auth.kimi.com/api/oauth/token")).toHaveLength(1);
  });
});

describe("a refreshed token waits out the auth.json lock of a dead process", () => {
  const holderScript = `
    import { createOAuthFileLock, getAuthStoreLockPath } from "./src/oauth/store.ts";
    await createOAuthFileLock({ path: getAuthStoreLockPath(), staleAfterMs: 30000 }).acquire();
    if (process.env.READY_PATH) { await Bun.write(process.env.READY_PATH, "held"); await Bun.sleep(60000); }
  `;
  beforeAll(async () => {
    await warmModuleGraph({ graph: "oauth-store/eval", source: holderScript, cwd: repoRoot() });
  }, COLD_SPAWN_WARMUP_HOOK_BUDGET_MS);

  async function killLockHolder(): Promise<void> {
    const ready = join(tmp, "lock-held");
    const holder = Bun.spawn([process.execPath, "--eval", holderScript], {
      cwd: repoRoot(), env: { ...process.env, READY_PATH: ready }, stdout: "ignore", stderr: "pipe",
    });
    const deadline = Date.now() + INTERNAL_DEADLINE_MS;
    while (!existsSync(ready) && Date.now() < deadline) await Bun.sleep(25);
    holder.kill("SIGKILL");
    await holder.exited;
    if (!existsSync(ready)) throw new Error(`holder never took the lock: ${await new Response(holder.stderr).text()}`);
    expect(existsSync(getAuthStoreLockPath())).toBe(true);
  }

  const fresh = (): OAuthCredentials => ({ access: "fresh", refresh: "rt-rotated", expires: Date.now() + 3_600_000 });
  const refreshers = {
    kimi: refreshGenericAccountWithLock,
    xai: refreshXaiAccountWithLock,
    anthropic: refreshAnthropicAccountWithLock,
  };
  for (const provider of ["kimi", "xai", "anthropic"] as const) test(`${provider} saves the rotated token`, async () => {
    const id = await seedExpired(provider, "rt-old");
    await killLockHolder();
    const clock = fastClock();
    const def = { ...OAUTH_PROVIDERS[provider]!, refresh: async () => fresh() };
    const access = await refreshers[provider](provider, id, def, getAccountCredential(provider, id)!, { storeLock: clock.lock });
    expect(access).toBe("fresh");
    expect(onDisk(provider).refresh).toBe("rt-rotated");
    expect(row(provider, id).needsReauth).toBeUndefined();
    expect(clock.elapsed()).toBeGreaterThan(5_000);
    expect(clock.elapsed()).toBeLessThanOrEqual(35_000);
  }, SPAWN_BUDGET_MS);

  test("a write without a refreshed token still gives up after 5 seconds", async () => {
    const id = await seedExpired("kimi", "rt-old");
    await killLockHolder();
    const clock = fastClock();
    const error = await failure(mutateStore(store => { store.kimi!.accounts[0]!.alias = "renamed"; }, [], { lock: clock.lock }));
    expect(error).toBeInstanceOf(OAuthFileLockError);
    expect(error.message).toContain("5000ms");
    expect(clock.elapsed()).toBeLessThan(6_000);
    expect(row("kimi", id).alias).toBeUndefined();
  }, SPAWN_BUDGET_MS);
});
