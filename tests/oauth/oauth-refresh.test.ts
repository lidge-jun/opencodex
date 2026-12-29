import { refreshRecordState, refreshTokenRetired, writeOlderRefreshIntent } from "../helpers/credential-records";
import { refreshAccessToken } from "../helpers/refresh-stored-account";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getValidAccessToken, getValidAccessTokenForAccount, OAuthLoginRequiredError, OAuthTokenRefreshBusyError, OAuthTokenRefreshStaleError, OAUTH_PROVIDERS, seedOAuthTokenRefreshFlightsForTests } from "../../src/oauth";
import { AnthropicTokenError } from "../../src/oauth/anthropic";
import {
  credentialGeneration,
  getAccountCredential,
  getAccountSet,
  getAuthRefreshIntentPath,
  getCredential,
  markAccountNeedsReauth,
  readOAuthRefreshIntent,
  saveCredential,
} from "../../src/oauth/store";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoRoot } from "../helpers/repo-root";

const origHome = process.env.HOME;
const origLocalAppData = process.env.LOCALAPPDATA;
const origUserProfile = process.env.USERPROFILE;
const origOcxHome = process.env.OPENCODEX_HOME;
const origRegion = process.env.KIRO_REGION;
const origCliDbFile = process.env.KIRO_CLI_DB_FILE;
const origCliDbPath = process.env.KIROCLI_DB_PATH;
const origCliTokenKey = process.env.KIROCLI_TOKEN_KEY;
const origClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
const origFetch = globalThis.fetch;
const origWarn = console.warn;
let tmp: string;

beforeEach(() => {
  tmp = join(tmpdir(), `oauth-refresh-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(tmp, { recursive: true });
  globalThis.fetch = (async () => Response.json({ account: { uuid: "synthetic-account-a" } })) as typeof fetch;
  process.env.HOME = tmp;
  // Native kiro-cli store resolves per-platform (issue #710); win32 prefers these over HOME.
  process.env.LOCALAPPDATA = join(tmp, "AppData", "Local");
  process.env.USERPROFILE = tmp;
  process.env.OPENCODEX_HOME = join(tmp, "ocx");
  process.env.KIRO_REGION = "us-east-1";
  delete process.env.KIRO_CLI_DB_FILE;
  delete process.env.KIROCLI_DB_PATH;
  delete process.env.KIROCLI_TOKEN_KEY;
  process.env.CLAUDE_CONFIG_DIR = join(tmp, ".claude");
  mkdirSync(process.env.CLAUDE_CONFIG_DIR);
  writeFileSync(join(process.env.CLAUDE_CONFIG_DIR, ".credentials.json"), "{}");
});

afterEach(() => {
  if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome;
  if (origLocalAppData === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = origLocalAppData;
  if (origUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = origUserProfile;
  if (origOcxHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = origOcxHome;
  if (origRegion === undefined) delete process.env.KIRO_REGION; else process.env.KIRO_REGION = origRegion;
  if (origCliDbFile === undefined) delete process.env.KIRO_CLI_DB_FILE; else process.env.KIRO_CLI_DB_FILE = origCliDbFile;
  if (origCliDbPath === undefined) delete process.env.KIROCLI_DB_PATH; else process.env.KIROCLI_DB_PATH = origCliDbPath;
  if (origCliTokenKey === undefined) delete process.env.KIROCLI_TOKEN_KEY; else process.env.KIROCLI_TOKEN_KEY = origCliTokenKey;
  if (origClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = origClaudeConfigDir;
  globalThis.fetch = origFetch;
  console.warn = origWarn;
  removeTreeWithRetry(tmp);
});

function seedKiroCliDb(token: {
  access_token: string;
  refresh_token?: string;
  expires_at?: string;
  profile_arn?: string;
  region?: string;
}) {
  // Host-resolved layout (issue #710): mirrors resolveKiroCliNativeSessionEntries.
  const dir = process.platform === "win32"
    ? join(tmp, "AppData", "Local", "Kiro-Cli")
    : process.platform === "darwin"
      ? join(tmp, "Library", "Application Support", "kiro-cli")
      : join(tmp, ".local", "share", "kiro-cli");
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "data.sqlite3"));
  db.run("CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT)");
  db.run("INSERT INTO auth_kv (key, value) VALUES (?, ?)", ["kirocli:social:token", JSON.stringify(token)]);
  db.close();
}

function seedGrokAuth(token: {
  key: string;
  refresh_token: string;
  expires_at: string;
  user_id?: string;
  email?: string;
}) {
  const dir = join(tmp, ".grok");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ "https://auth.x.ai::test": token }));
}

function seedClaudeCredentials(access: string, refresh: string, expires: number) {
  const dir = join(tmp, ".claude");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".credentials.json"), JSON.stringify({
    claudeAiOauth: { accessToken: access, refreshToken: refresh, expiresAt: expires },
  }));
}

function xaiRefreshResponses(access = "xai-fresh", refresh = "rt-fresh"): Response[] {
  return [
    new Response(JSON.stringify({
      authorization_endpoint: "https://auth.x.ai/authorize",
      token_endpoint: "https://auth.x.ai/token",
    }), { status: 200 }),
    new Response(JSON.stringify({ access_token: access, refresh_token: refresh, expires_in: 3600 }), { status: 200 }),
  ];
}

function mockXaiRefreshFetch(access = "xai-fresh", refresh = "rt-fresh") {
  let discoveryCalls = 0;
  let tokenCalls = 0;
  const tokenBodies: string[] = [];
  globalThis.fetch = (async (_input, init) => {
    if (init?.method === "POST") {
      tokenCalls++;
      tokenBodies.push(String(init.body));
      return xaiRefreshResponses(access, refresh)[1]!;
    }
    discoveryCalls++;
    return xaiRefreshResponses(access, refresh)[0]!;
  }) as typeof fetch;
  return {
    discoveryCount: () => discoveryCalls,
    tokenCount: () => tokenCalls,
    tokenBodies,
  };
}

function mockRefreshFetch(responses: Array<Response | Error>): { count: () => number } {
  let calls = 0;
  let i = 0;
  globalThis.fetch = (async (input) => {
    // Profile proof is separate from the token endpoint; these assertions count refresh requests.
    if (String(input) === "https://api.anthropic.com/api/oauth/profile") {
      return Response.json({ account: { uuid: "synthetic-account-a" } });
    }
    calls++;
    const next = responses[i++] ?? responses[responses.length - 1];
    if (next instanceof Error) throw next;
    return next;
  }) as typeof fetch;
  return { count: () => calls };
}

describe("oauth refresh hardening", () => {
  test("OAuth token-refresh flight 33 rejects and a stale same-key owner cannot delete replacement", async () => {
    await saveCredential("kiro", { access: "old", refresh: "rt-old", expires: 1, accountId: "flight-owner" });
    const accountId = getAccountSet("kiro")!.activeAccountId;
    const full = seedOAuthTokenRefreshFlightsForTests(Array.from({ length: 32 }, (_, index) => ({ key: `synthetic-${index}` })));
    const fetchBefore = mockRefreshFetch([]);
    try {
      await expect(getValidAccessTokenForAccount("kiro", accountId)).rejects.toBeInstanceOf(OAuthTokenRefreshBusyError);
      expect(fetchBefore.count()).toBe(0);
    } finally {
      for (const promise of full.promises) promise.catch(() => {});
      full.cleanup();
    }

    const stale = seedOAuthTokenRefreshFlightsForTests([{ key: `kiro\0${accountId}`, startedAt: Date.now() - 120_001 }]);
    const refresh = mockRefreshFetch([
      new Response(JSON.stringify({ accessToken: "fresh", refreshToken: "rt-fresh", expiresIn: 3600 }), { status: 200 }),
    ]);
    const replacement = getValidAccessTokenForAccount("kiro", accountId);
    await expect(stale.promises[0]!).rejects.toBeInstanceOf(OAuthTokenRefreshStaleError);
    await expect(replacement).resolves.toBe("fresh");
    expect(refresh.count()).toBe(1);
    stale.cleanup();
  });
  test("valid stored credential returns without refresh", async () => {
    const mock = mockRefreshFetch([new Response("unexpected", { status: 500 })]);
    await saveCredential("kiro", { access: "aoa-valid", refresh: "rt", expires: Date.now() + 3600_000 });
    await expect(getValidAccessToken("kiro")).resolves.toBe("aoa-valid");
    expect(mock.count()).toBe(0);
  });

  test("concurrent expired Kiro refreshes share one request", async () => {
    const mock = mockRefreshFetch([
      new Response(JSON.stringify({ accessToken: "aoa-fresh", refreshToken: "rt-fresh", expiresIn: 3600 }), { status: 200 }),
    ]);
    await saveCredential("kiro", { access: "aoa-old", refresh: "rt-old", expires: Date.now() - 1 });
    const [a, b] = await Promise.all([getValidAccessToken("kiro"), getValidAccessToken("kiro")]);
    expect(a).toBe("aoa-fresh");
    expect(b).toBe("aoa-fresh");
    expect(mock.count()).toBe(1);
    expect(getCredential("kiro")?.refresh).toBe("rt-fresh");
  });

  test("stored Kiro account refresh does not import a different local CLI session", async () => {
    const mock = mockRefreshFetch([
      new Response(JSON.stringify({ accessToken: "aoa-refreshed", refreshToken: "rt-refreshed", expiresIn: 3600 }), { status: 200 }),
    ]);
    seedKiroCliDb({ access_token: "aoa-sqlite", refresh_token: "rt-sqlite", expires_at: "2099-01-01T00:00:00Z" });
    await saveCredential("kiro", { access: "aoa-old", refresh: "rt-old", expires: Date.now() - 1 });
    await expect(getValidAccessToken("kiro")).resolves.toBe("aoa-refreshed");
    expect(mock.count()).toBe(1);
    expect(getCredential("kiro")?.refresh).toBe("rt-refreshed");
    expect(getCredential("kiro")?.source).not.toBe("local-cli");
  });

  test("account-scoped Kiro OIDC refresh sends stored client registration and preserves metadata", async () => {
    const profileArn = "arn:aws:codewhisperer:eu-west-1:123456789012:profile/account-scoped";
    const urls: string[] = [];
    const bodies: unknown[] = [];
    globalThis.fetch = (async (input, init) => {
      urls.push(String(input));
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({
        accessToken: "aoa-oidc-fresh",
        refreshToken: "rt-oidc-fresh",
        expiresIn: 3600,
      }), { status: 200 });
    }) as typeof fetch;
    await saveCredential("kiro", {
      access: "aoa-oidc-old",
      refresh: "rt-oidc-old",
      expires: Date.now() - 1,
      accountId: profileArn,
      kiro: {
        profileArn,
        apiRegion: "eu-west-1",
        ssoRegion: "eu-west-1",
        clientId: "stored-client",
        clientSecret: "stored-secret",
      },
    });

    await expect(getValidAccessToken("kiro")).resolves.toBe("aoa-oidc-fresh");
    expect(urls).toEqual(["https://oidc.eu-west-1.amazonaws.com/token"]);
    expect(bodies).toEqual([{
      grantType: "refresh_token",
      clientId: "stored-client",
      clientSecret: "stored-secret",
      refreshToken: "rt-oidc-old",
    }]);
    expect(getCredential("kiro")).toMatchObject({
      access: "aoa-oidc-fresh",
      refresh: "rt-oidc-fresh",
      accountId: profileArn,
      kiro: {
        profileArn,
        apiRegion: "eu-west-1",
        ssoRegion: "eu-west-1",
        clientId: "stored-client",
        clientSecret: "stored-secret",
      },
    });
  });

  test("failed Kiro refresh does not overwrite the stored account from local CLI", async () => {
    await saveCredential("kiro", { access: "aoa-old", refresh: "rt-old", expires: Date.now() - 1 });
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      seedKiroCliDb({ access_token: "aoa-recovered", refresh_token: "rt-recovered", expires_at: "2099-01-01T00:00:00Z" });
      throw new Error("network down");
    }) as typeof fetch;

    await expect(getValidAccessToken("kiro")).rejects.toThrow("network down");
    expect(calls).toBe(1);
    expect(getCredential("kiro")?.refresh).toBe("rt-old");
    expect(getCredential("kiro")?.access).toBe("aoa-old");
  });

  test("late Kiro refresh cannot overwrite a newer reauthentication", async () => {
    await saveCredential("kiro", {
      access: "old-access",
      refresh: "old-refresh",
      expires: Date.now() - 1,
      accountId: "kiro-race-account",
      kiro: { profileArn: "old-profile", apiRegion: "us-east-1" },
    });
    let release!: () => void;
    let started!: () => void;
    const didStart = new Promise<void>(resolve => { started = resolve; });
    const mayFinish = new Promise<void>(resolve => { release = resolve; });
    globalThis.fetch = (async () => {
      started();
      await mayFinish;
      return new Response(JSON.stringify({ accessToken: "late-access", refreshToken: "late-refresh", expiresIn: 3600 }), { status: 200 });
    }) as typeof fetch;

    const pending = getValidAccessToken("kiro");
    await didStart;
    await saveCredential("kiro", {
      access: "reauth-access",
      refresh: "reauth-refresh",
      expires: Date.now() + 3_600_000,
      accountId: "kiro-race-account",
      kiro: { profileArn: "reauth-profile", apiRegion: "eu-west-1" },
    });
    release();

    await expect(pending).resolves.toBe("reauth-access");
    expect(getCredential("kiro")).toMatchObject({
      access: "reauth-access",
      refresh: "reauth-refresh",
      kiro: { profileArn: "reauth-profile", apiRegion: "eu-west-1" },
    });
  });

  test("terminal Kiro refresh errors mark only the rejected generation for reauthentication", async () => {
    await saveCredential("kiro", {
      access: "expired-access",
      refresh: "revoked-refresh",
      expires: Date.now() - 1,
      accountId: "kiro-revoked-account",
    });
    mockRefreshFetch([
      new Response(JSON.stringify({ error: "invalid_grant", error_description: "do not surface this detail" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    ]);

    const error = await getValidAccessToken("kiro").then(
      () => undefined,
      reason => reason,
    );
    expect(error).toBeInstanceOf(OAuthLoginRequiredError);
    expect(String(error)).not.toContain("do not surface this detail");
    expect(getAccountSet("kiro")?.accounts[0]?.needsReauth).toBe(true);
  });

  test("same-profile local rotation persists the recovered desktop generation without stale registration", async () => {
    const profileArn = "arn:aws:codewhisperer:eu-west-1:123456789012:profile/persisted";
    seedKiroCliDb({
      access_token: "aoa-local",
      refresh_token: "rt-local-new",
      expires_at: "2099-01-01T00:00:00Z",
      profile_arn: profileArn,
      region: "eu-west-1",
    });
    await saveCredential("kiro", {
      access: "aoa-stored",
      refresh: "rt-stored-old",
      expires: Date.now() - 1,
      accountId: profileArn,
      source: "local-cli",
      kiro: {
        profileArn,
        ssoRegion: "eu-west-1",
        clientId: "stale-client",
        clientSecret: "stale-secret",
      },
    });
    const urls: string[] = [];
    globalThis.fetch = (async (input) => {
      urls.push(String(input));
      if (urls.length === 1) return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      return new Response(JSON.stringify({ accessToken: "aoa-recovered", expiresIn: 3600 }), { status: 200 });
    }) as typeof fetch;

    const access = await getValidAccessToken("kiro");
    expect(access).toBe("aoa-recovered");
    expect(urls).toEqual([
      "https://oidc.eu-west-1.amazonaws.com/token",
      "https://prod.eu-west-1.auth.desktop.kiro.dev/refreshToken",
    ]);
    expect(getCredential("kiro")).toMatchObject({
      access: "aoa-recovered",
      refresh: "rt-local-new",
      kiro: { profileArn, ssoRegion: "eu-west-1" },
    });
    expect(getCredential("kiro")?.kiro?.clientId).toBeUndefined();
    expect(getCredential("kiro")?.kiro?.clientSecret).toBeUndefined();
  });

  test("refresh preserves existing credential source metadata", async () => {
    mockRefreshFetch([
      new Response(JSON.stringify({ accessToken: "aoa-fresh", refreshToken: "rt-fresh", expiresIn: 3600 }), { status: 200 }),
    ]);
    await saveCredential("kiro", { access: "aoa-old", refresh: "rt-old", expires: Date.now() - 1, source: "manual" });

    await expect(getValidAccessToken("kiro")).resolves.toBe("aoa-fresh");
    expect(getCredential("kiro")?.source).toBe("manual");
  });

  test("newer Grok generation is adopted before xAI refresh with zero endpoint calls", async () => {
    const mock = mockRefreshFetch([new Response("unexpected", { status: 500 })]);
    await saveCredential("xai", {
      access: "xai-old", refresh: "rt-old", expires: Date.now() - 1, accountId: "user-1", source: "local-cli",
    });
    seedGrokAuth({
      key: "xai-disk", refresh_token: "rt-new", expires_at: new Date(Date.now() + 3600_000).toISOString(), user_id: "user-1",
    });

    await expect(getValidAccessToken("xai")).resolves.toBe("xai-disk");
    expect(mock.count()).toBe(0);
    expect(getCredential("xai")?.refresh).toBe("rt-new");
    expect(getCredential("xai")?.source).toBe("local-cli");
  });

  test("malformed Grok generation is not adopted and falls through to refresh-resolution", async () => {
    await saveCredential("xai", {
      access: "xai-old", refresh: "rt-old", expires: Date.now() - 1, accountId: "user-1", source: "local-cli",
    });
    // Disk auth.json carries an unparseable expires_at; before the NaN guard this
    // generation was adopted as authoritative and never refreshed.
    seedGrokAuth({
      key: "xai-disk", refresh_token: "rt-disk", expires_at: "not-a-date", user_id: "user-1",
    });
    const mock = mockXaiRefreshFetch();

    await expect(getValidAccessToken("xai")).resolves.toBe("xai-fresh");
    expect(mock.discoveryCount()).toBe(1);
    expect(mock.tokenCount()).toBe(1);
    expect(new URLSearchParams(mock.tokenBodies[0]).get("refresh_token")).toBe("rt-old");
    expect(getCredential("xai")?.source).toBe("oauth");
  });

  test("newer-expiry Grok access token is adopted when refresh generation is unchanged", async () => {
    const mock = mockRefreshFetch([new Response("unexpected", { status: 500 })]);
    await saveCredential("xai", {
      access: "xai-old", refresh: "rt-same", expires: Date.now() - 1, accountId: "user-1", source: "local-cli",
    });
    const diskExpires = Date.now() + 3600_000;
    seedGrokAuth({
      key: "xai-disk", refresh_token: "rt-same", expires_at: new Date(diskExpires).toISOString(), user_id: "user-1",
    });

    await expect(getValidAccessToken("xai")).resolves.toBe("xai-disk");
    expect(mock.count()).toBe(0);
    expect(getCredential("xai")?.expires).toBe(diskExpires);
  });

  test("stale Grok generation refreshes once and detaches to OpenCodex ownership", async () => {
    await saveCredential("xai", {
      access: "xai-old", refresh: "rt-old", expires: Date.now() - 1, accountId: "user-1", source: "local-cli",
    });
    seedGrokAuth({
      key: "xai-disk", refresh_token: "rt-old", expires_at: new Date(Date.now() - 2_000).toISOString(), user_id: "user-1",
    });
    const grokPath = join(tmp, ".grok", "auth.json");
    const before = readFileSync(grokPath);
    const mock = mockXaiRefreshFetch();
    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args); };
    try {
      await expect(getValidAccessToken("xai")).resolves.toBe("xai-fresh");
    } finally {
      console.warn = originalWarn;
    }

    expect(mock.discoveryCount()).toBe(1);
    expect(mock.tokenCount()).toBe(1);
    expect(warnings).toEqual([[
      "[oauth:xai] Grok CLI credential was stale; refreshed into OpenCodex ownership. Grok CLI may require login again.",
    ]]);
    expect(getCredential("xai")?.refresh).toBe("rt-fresh");
    expect(getCredential("xai")?.source).toBe("oauth");
    expect(readFileSync(grokPath)).toEqual(before);
  });

  test("stale different Grok generation with earlier expiry is not adopted", async () => {
    const storedExpiry = Date.now() - 1;
    await saveCredential("xai", {
      access: "xai-ours", refresh: "rt-ours", expires: storedExpiry, accountId: "user-1", source: "local-cli",
    });
    seedGrokAuth({
      key: "xai-disk", refresh_token: "rt-disk", expires_at: new Date(storedExpiry - 10_000).toISOString(), user_id: "user-1",
    });
    const mock = mockXaiRefreshFetch();

    await expect(getValidAccessToken("xai")).resolves.toBe("xai-fresh");
    expect(mock.discoveryCount()).toBe(1);
    expect(mock.tokenCount()).toBe(1);
    expect(new URLSearchParams(mock.tokenBodies[0]).get("refresh_token")).toBe("rt-ours");
    expect(getCredential("xai")?.source).toBe("oauth");
  });

  test("mismatched Grok identity is not adopted into a local-cli account", async () => {
    await saveCredential("xai", {
      access: "xai-ours", refresh: "rt-ours", expires: Date.now() - 1, accountId: "user-1", source: "local-cli",
    });
    seedGrokAuth({
      key: "xai-disk", refresh_token: "rt-disk", expires_at: new Date(Date.now() + 3600_000).toISOString(), user_id: "user-2",
    });
    const mock = mockXaiRefreshFetch();

    await expect(getValidAccessToken("xai")).resolves.toBe("xai-fresh");
    expect(mock.discoveryCount()).toBe(1);
    expect(mock.tokenCount()).toBe(1);
    expect(new URLSearchParams(mock.tokenBodies[0]).get("refresh_token")).toBe("rt-ours");
    expect(getCredential("xai")?.accountId).toBe("user-1");
    expect(getCredential("xai")?.source).toBe("oauth");
  });

  test("an active named Grok row does not adopt a CLI file that cannot prove the same user", async () => {
    for (const [index, disk] of [
      { email: "other@example.test" },
      {},
    ].entries()) {
      const refresh = "rt-ours-" + index;
      await saveCredential("xai", {
        access: "xai-ours", refresh, expires: Date.now() - 1, accountId: "user-1", source: "local-cli",
      });
      seedGrokAuth({
        key: "xai-disk", refresh_token: "rt-disk", expires_at: new Date(Date.now() + 3600_000).toISOString(), ...disk,
      });
      const mock = mockXaiRefreshFetch();

      await expect(getValidAccessToken("xai")).resolves.toBe("xai-fresh");
      expect(new URLSearchParams(mock.tokenBodies[0]).get("refresh_token")).toBe(refresh);
      expect(getCredential("xai")?.accountId).toBe("user-1");
      expect(getCredential("xai")?.email).toBeUndefined();
    }
  });

  test("an active unnamed Grok row does not adopt a CLI file naming a user", async () => {
    for (const [index, disk] of [
      { user_id: "user-2" },
      { email: "other@example.test" },
    ].entries()) {
      const refresh = "rt-ours-" + index;
      await saveCredential("xai", {
        access: "xai-ours", refresh, expires: Date.now() - 1, source: "local-cli",
      });
      seedGrokAuth({
        key: "xai-disk", refresh_token: "rt-disk", expires_at: new Date(Date.now() + 3600_000).toISOString(), ...disk,
      });
      const mock = mockXaiRefreshFetch();

      await expect(getValidAccessToken("xai")).resolves.toBe("xai-fresh");
      expect(new URLSearchParams(mock.tokenBodies[0]).get("refresh_token")).toBe(refresh);
      expect(getCredential("xai")?.source).toBe("oauth");
    }
  });

  test("adopting a Grok CLI file with a padded user_id persists the normalized id without duplicating accounts", async () => {
    await saveCredential("xai", {
      access: "xai-ours", refresh: "rt-ours", expires: Date.now() - 1, accountId: "user-1", source: "local-cli",
    });
    seedGrokAuth({
      key: "xai-disk", refresh_token: "rt-disk", expires_at: new Date(Date.now() + 3600_000).toISOString(), user_id: "  user-1  ",
    });

    await expect(getValidAccessToken("xai")).resolves.toBe("xai-disk");
    expect(getCredential("xai")?.accountId).toBe("user-1");

    await saveCredential("xai", {
      access: "xai-clean", refresh: "rt-clean", expires: Date.now() + 7200_000, accountId: "user-1", source: "local-cli",
    });
    expect(getAccountSet("xai")?.accounts).toHaveLength(1);
    expect(getCredential("xai")?.accountId).toBe("user-1");
  });

  test("concurrent xAI local-cli refreshes share reconciliation and one detach exchange", async () => {
    await saveCredential("xai", {
      access: "xai-old", refresh: "rt-old", expires: Date.now() - 1, accountId: "user-1", source: "local-cli",
    });
    seedGrokAuth({
      key: "xai-disk", refresh_token: "rt-old", expires_at: new Date(Date.now() - 2_000).toISOString(), user_id: "user-1",
    });
    const mock = mockXaiRefreshFetch();

    const [a, b] = await Promise.all([getValidAccessToken("xai"), getValidAccessToken("xai")]);
    expect(a).toBe("xai-fresh");
    expect(b).toBe("xai-fresh");
    expect(mock.discoveryCount()).toBe(1);
    expect(mock.tokenCount()).toBe(1);
    expect(getCredential("xai")?.source).toBe("oauth");
  });

  test("Anthropic transient failures do not mark needsReauth", async () => {
    for (const [index, error] of [
      new AnthropicTokenError("server", 503, undefined),
      new AnthropicTokenError("timeout", undefined, undefined),
    ].entries()) {
      await saveCredential("anthropic", { access: `old-${index}`, refresh: `rt-old-${index}`, expires: 1, accountId: `acct-${index}` });
      const id = getAccountSet("anthropic")!.activeAccountId;
      await expect(refreshAccessToken("anthropic", id, { ...OAUTH_PROVIDERS.anthropic!, refresh: async () => { throw error; } }, getAccountCredential("anthropic", id)!)).rejects.toBe(error);
      expect(getAccountSet("anthropic")!.accounts.find(account => account.id === id)!.needsReauth).toBeUndefined();
    }
  });

  test("Anthropic confirmed invalid_grant marks needsReauth", async () => {
    await saveCredential("anthropic", { access: "old", refresh: "rt-old", expires: 1, accountId: "acct" });
    const id = getAccountSet("anthropic")!.activeAccountId;
    const credential = getAccountCredential("anthropic", id)!;
    await expect(refreshAccessToken("anthropic", id, { ...OAUTH_PROVIDERS.anthropic!, refresh: async () => { throw new AnthropicTokenError("bad grant", 400, "invalid_grant"); } }, credential)).rejects.toBeInstanceOf(OAuthLoginRequiredError);
    expect(getAccountSet("anthropic")!.accounts[0]!.needsReauth).toBe(true);
  });

  /**
   * A 429 refuses the request before any rotation, so its record must not turn the promised retry
   * into OAuthLoginRequiredError. After a timeout, a 5xx or an unreadable response the provider may
   * already have rotated the token, so the record stays as the replay guard.
   */
  test("a definitive transient Anthropic HTTP failure leaves the account refreshable", async () => {
    await saveCredential("anthropic", { access: "old", refresh: "rt-old", expires: 1, accountId: "acct" });
    const id = getAccountSet("anthropic")!.activeAccountId;
    const transient = new AnthropicTokenError("server", 429, undefined);
    await expect(refreshAccessToken("anthropic", id, {
      ...OAUTH_PROVIDERS.anthropic!,
      refresh: async () => { throw transient; },
    }, getAccountCredential("anthropic", id)!)).rejects.toBe(transient);
    expect(refreshRecordState("anthropic", "rt-old")).toBe("absent");

    // Upstream recovers: the retry the caller was promised must actually succeed.
    await expect(refreshAccessToken("anthropic", id, {
      ...OAUTH_PROVIDERS.anthropic!,
      refresh: async () => ({ access: "fresh", refresh: "rt-fresh", expires: Date.now() + 3_600_000 }),
    }, getAccountCredential("anthropic", id)!)).resolves.toBe("fresh");
    expect(getAccountSet("anthropic")!.accounts.find(account => account.id === id)!.needsReauth).toBeUndefined();
  });

  test("an Anthropic refresh with an uncertain outcome keeps its record", async () => {
    await saveCredential("anthropic", { access: "old", refresh: "rt-old", expires: 1, accountId: "acct" });
    const id = getAccountSet("anthropic")!.activeAccountId;
    const credential = getAccountCredential("anthropic", id)!;
    const timeout = new AnthropicTokenError("timeout", undefined, undefined);
    let refreshCalls = 0;
    const def = {
      ...OAUTH_PROVIDERS.anthropic!,
      refresh: async () => {
        refreshCalls += 1;
        throw timeout;
      },
    };

    await expect(refreshAccessToken("anthropic", id, def, credential)).rejects.toBe(timeout);

    expect(refreshRecordState("anthropic", "rt-old")).toBe("dispatched");
    expect(getAccountSet("anthropic")!.accounts.find(account => account.id === id)!.needsReauth).toBeUndefined();
    await expect(refreshAccessToken("anthropic", id, def, credential))
      .rejects.toBeInstanceOf(OAuthLoginRequiredError);
    expect(refreshCalls).toBe(1);
    expect(refreshRecordState("anthropic", "rt-old")).toBe("unknown");
  });

  describe("Anthropic real-adapter transport intent", () => {
    const proxyKeys = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];
    const proxyKeyNames = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"];
    const dns = { code: "ENOTFOUND", syscall: "getaddrinfo", hostname: "api.anthropic.com" };
    const scenarios: Array<{
      name: string; outcome: "retry" | "blocked" | "reauth";
      first: () => Promise<Response>; proxy?: string; redirectStatus?: number;
    }> = [
      { name: "HTTP 429", outcome: "retry", first: async () => new Response("slow down", { status: 429 }) },
      { name: "HTTP 503", outcome: "blocked", first: async () => new Response("unavailable", { status: 503 }) },
      ...[302, 303].map(status => ({ name: `manual redirect ${status}`, outcome: "blocked" as const, redirectStatus: status,
        first: async () => new Response("redirect body must stay private", {
          status, headers: { Location: "https://other.invalid/token" },
        }),
      })),
      { name: "timeout", outcome: "blocked", first: async () => { throw new DOMException("timeout", "TimeoutError"); } },
      { name: "invalid_grant", outcome: "reauth", first: async () => Response.json({ error: "invalid_grant" }, { status: 400 }) },
      { name: "wrong-host DNS", outcome: "blocked", first: async () => { throw { ...dns, hostname: "other.invalid" }; } },
      { name: "unstructured DNS text", outcome: "blocked", first: async () => { throw new Error("getaddrinfo ENOTFOUND api.anthropic.com"); } },
      { name: "DNS-shaped body-read failure", outcome: "blocked", first: async () => new Response(new ReadableStream({
        start(controller) { controller.error(dns); },
      })) },
      { name: "proxy-configured token-host DNS", outcome: "blocked", proxy: "http://proxy.invalid:8080", first: async () => { throw dns; } },
    ];
    for (const scenario of scenarios) test(scenario.name, async () => {
      const savedProxyEnv = proxyKeys.map(key => [key, process.env[key]] as const);
      try {
        for (const key of proxyKeys) delete process.env[key];
        if (scenario.proxy) process.env.HTTPS_PROXY = scenario.proxy;
        await saveCredential("anthropic", { access: "old", refresh: "rt-old", expires: 1, accountId: "acct" });
        const id = getAccountSet("anthropic")!.activeAccountId;
        const credential = getAccountCredential("anthropic", id)!;
        const tokenInits: RequestInit[] = [];
        globalThis.fetch = (async (input, init) => {
          if (String(input) === "https://api.anthropic.com/api/oauth/profile") {
            return Response.json({ account: { uuid: "synthetic-account-a" } });
          }
          expect(String(input)).toBe("https://api.anthropic.com/v1/oauth/token");
          tokenInits.push(init!);
          if (tokenInits.length === 1) return scenario.first();
          return Response.json({ access_token: "fresh", refresh_token: "rt-fresh", expires_in: 3600 });
        }) as typeof fetch;
        const refresh = () => refreshAccessToken("anthropic", id, OAUTH_PROVIDERS.anthropic!, credential);
        if (scenario.outcome === "reauth") await expect(refresh()).rejects.toBeInstanceOf(OAuthLoginRequiredError);
        else if (scenario.redirectStatus) {
          await expect(refresh()).rejects.toMatchObject({
            name: "AnthropicTokenError", httpStatus: undefined, oauthError: undefined, requestNotSent: false,
            message: `Anthropic OAuth redirect HTTP ${scenario.redirectStatus}: outcome unknown`,
          });
        } else await expect(refresh()).rejects.toBeDefined();
        expect(getAccountSet("anthropic")!.accounts[0]!.needsReauth).toBe(scenario.outcome === "reauth" ? true : undefined);
        expect(refreshRecordState("anthropic", "rt-old")).toBe(scenario.outcome === "blocked" ? "dispatched" : "absent");
        if (scenario.outcome === "retry") {
          await expect(refresh()).resolves.toBe("fresh");
          expect(getAccountCredential("anthropic", id)?.refresh).toBe("rt-fresh");
          expect(refreshRecordState("anthropic", "rt-old")).toBe("absent");
          expect(getAccountSet("anthropic")!.accounts[0]!.needsReauth).toBeUndefined();
        } else {
          await expect(refresh()).rejects.toBeInstanceOf(OAuthLoginRequiredError);
          expect(getAccountSet("anthropic")!.accounts[0]!.needsReauth).toBe(true);
        }
        expect(tokenInits).toHaveLength(scenario.outcome === "retry" ? 2 : 1);
        for (const init of tokenInits) expect(init).toMatchObject({ redirect: "manual", keepalive: false, protocol: "http1.1" });
      } finally {
        for (const [key, value] of savedProxyEnv) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
      }
    });

    // The startup proxy snapshot is taken at module evaluation, so each startup environment
    // runs in its own child process instead of depending on how this runner was launched.
    const childPrelude = `
      import assert from "node:assert/strict";
      import { OAUTH_PROVIDERS, OAuthLoginRequiredError, } from "./src/oauth";
      import { getAccountCredential, getAccountSet, saveCredential } from "./src/oauth/store";
      import { refreshRecordState } from "./tests/helpers/credential-records";
      import { refreshAccessToken } from "./tests/helpers/refresh-stored-account";
      import { outboundProxyConfigured, startupOutboundProxyConfigured } from "./src/lib/proxy-env";
      const dns = ${JSON.stringify(dns)};
      const inits = [];
      globalThis.fetch = async (input, init) => {
        if (String(input) === "https://api.anthropic.com/api/oauth/profile") {
          return Response.json({ account: { uuid: "synthetic-account-a" } });
        }
        assert.equal(String(input), "https://api.anthropic.com/v1/oauth/token");
        inits.push(init);
        if (inits.length === 1) throw dns;
        return Response.json({ access_token: "fresh", refresh_token: "rt-fresh", expires_in: 3600 });
      };
      await saveCredential("anthropic", { access: "old", refresh: "rt-old", expires: 1, accountId: "acct" });
      const id = getAccountSet("anthropic").activeAccountId;
      const credential = getAccountCredential("anthropic", id);
      const refresh = () => refreshAccessToken("anthropic", id, OAUTH_PROVIDERS.anthropic, credential);
    `;
    const runChild = async (startupProxy: string | undefined, body: string) => {
      const env: Record<string, string | undefined> = { ...process.env };
      // Windows environment names are case-insensitive; remove every spelling the runner has.
      for (const key of Object.keys(env)) if (proxyKeyNames.includes(key.toUpperCase())) delete env[key];
      if (startupProxy !== undefined) env.HTTPS_PROXY = startupProxy;
      const child = Bun.spawn([process.execPath, "--eval", `${childPrelude}${body}\nprocess.exit(0);`], {
        cwd: repoRoot(), env, stdout: "pipe", stderr: "pipe",
      });
      const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    };

    test("structured token-host DNS from a proxy-free startup", () => runChild(undefined, `
      assert.equal(startupOutboundProxyConfigured, false);
      assert.equal(outboundProxyConfigured(), false);
      await assert.rejects(refresh, error => error.name === "AnthropicTokenError" && error.requestNotSent === true
        && error.httpStatus === undefined);
      assert.equal(refreshRecordState("anthropic", "rt-old"), "absent");
      assert.equal(getAccountSet("anthropic").accounts[0].needsReauth, undefined);
      assert.equal(await refresh(), "fresh");
      assert.equal(getAccountCredential("anthropic", id)?.refresh, "rt-fresh");
      assert.equal(refreshRecordState("anthropic", "rt-old"), "absent");
      assert.equal(getAccountSet("anthropic").accounts[0].needsReauth, undefined);
      assert.equal(inits.length, 2);
      for (const init of inits) assert.deepEqual([init.redirect, init.keepalive, init.protocol], ["manual", false, "http1.1"]);
    `));

    for (const current of [undefined, ""]) test(`startup proxy with current HTTPS_PROXY ${current === undefined ? "deleted" : "empty"}`, () => runChild("http://proxy.invalid:8080", `
      for (const key of Object.keys(process.env)) if (${JSON.stringify(proxyKeyNames)}.includes(key.toUpperCase())) delete process.env[key];
      ${current === undefined ? "" : 'process.env.HTTPS_PROXY = "";'}
      assert.equal(startupOutboundProxyConfigured, true);
      // On win32 Bun 1.4.0 a deleted variable stops enumerating but property reads still return it
      // (CI run 37229867142), so only an emptied value is observably proxy-free there.
      if (process.platform !== "win32" || process.env.HTTPS_PROXY === "") assert.equal(outboundProxyConfigured(), false);
      await assert.rejects(refresh, error => error === dns);
      assert.equal(refreshRecordState("anthropic", "rt-old"), "dispatched");
      assert.equal(getAccountSet("anthropic").accounts[0].needsReauth, undefined);
      await assert.rejects(refresh, OAuthLoginRequiredError);
      assert.equal(refreshRecordState("anthropic", "rt-old"), "unknown");
      assert.equal(inits.length, 1);
    `));
  });

  test("an invalid cleanup-pending marker fails closed as uncertain", async () => {
    await saveCredential("anthropic", { access: "old", refresh: "rt-old", expires: 1, accountId: "acct" });
    const id = getAccountSet("anthropic")!.activeAccountId;
    const intent = writeOlderRefreshIntent("anthropic", id, credentialGeneration(getAccountCredential("anthropic", id)!));
    const { attemptId: _attemptId, ...withoutAttemptId } = intent;
    for (const invalid of [
      { ...intent, cleanupPending: "unsafe-retry" },
      { ...withoutAttemptId, cleanupPending: "definitive-rejection" },
      { ...intent, cleanupPending: "definitive-rejection", uncertain: true },
      { ...intent, cleanupPending: "definitive-rejection", staleOwner: true },
    ]) {
      writeFileSync(getAuthRefreshIntentPath("anthropic", id), `${JSON.stringify(invalid)}\n`);
      expect(readOAuthRefreshIntent("anthropic", id)?.uncertain).toBe(true);
    }
    let refreshCalls = 0;
    await expect(refreshAccessToken("anthropic", id, {
      ...OAUTH_PROVIDERS.anthropic!,
      refresh: async () => {
        refreshCalls += 1;
        return { access: "must-not-run", refresh: "must-not-run", expires: Date.now() + 3_600_000 };
      },
    }, getAccountCredential("anthropic", id)!)).rejects.toBeInstanceOf(OAuthLoginRequiredError);
    expect(refreshCalls).toBe(0);
  });

  test("Anthropic never replays an outstanding oauth-source generation across re-entry", async () => {
    await saveCredential("anthropic", { access: "old", refresh: "rt-consumed", expires: 1, accountId: "acct" });
    const id = getAccountSet("anthropic")!.activeAccountId;
    const credential = getAccountCredential("anthropic", id)!;
    writeOlderRefreshIntent("anthropic", id, credentialGeneration(credential), { createdAt: Date.now() - 120_001 });
    let refreshCalls = 0;

    const attempt = () => refreshAccessToken("anthropic", id, {
      ...OAUTH_PROVIDERS.anthropic!,
      refresh: async () => { refreshCalls++; throw new Error("must not replay"); },
    }, credential);

    await expect(attempt()).rejects.toBeInstanceOf(OAuthLoginRequiredError);
    await expect(attempt()).rejects.toBeInstanceOf(OAuthLoginRequiredError);

    expect(refreshCalls).toBe(0);
    expect(getAccountSet("anthropic")!.accounts[0]!.needsReauth).toBe(true);
    expect(refreshTokenRetired("anthropic", "rt-consumed")).toBe(true);
  });

  test("Anthropic treats a corrupt durable intent as outstanding and never refreshes", async () => {
    await saveCredential("anthropic", { access: "old", refresh: "rt-consumed", expires: 1, accountId: "acct" });
    const id = getAccountSet("anthropic")!.activeAccountId;
    const credential = getAccountCredential("anthropic", id)!;
    writeFileSync(getAuthRefreshIntentPath("anthropic", id), "not-json");
    let refreshCalls = 0;

    await expect(refreshAccessToken("anthropic", id, {
      ...OAUTH_PROVIDERS.anthropic!,
      refresh: async () => { refreshCalls++; throw new Error("must not replay"); },
    }, credential)).rejects.toBeInstanceOf(OAuthLoginRequiredError);

    expect(refreshCalls).toBe(0);
    expect(refreshTokenRetired("anthropic", "rt-consumed")).toBe(true);
  });

  test("Anthropic outstanding intent adopts a newer Claude credential without replay", async () => {
    await saveCredential("anthropic", { access: "old", refresh: "rt-consumed", expires: 1, source: "local-cli" });
    const id = getAccountSet("anthropic")!.activeAccountId;
    const credential = getAccountCredential("anthropic", id)!;
    writeOlderRefreshIntent("anthropic", id, credentialGeneration(credential));
    seedClaudeCredentials("disk", "rt-new", Date.now() + 3600_000);
    let refreshCalls = 0;

    await expect(refreshAccessToken("anthropic", id, {
      ...OAUTH_PROVIDERS.anthropic!,
      refresh: async () => { refreshCalls++; throw new Error("must not replay"); },
    }, credential)).resolves.toBe("disk");

    expect(refreshCalls).toBe(0);
    expect(getAccountCredential("anthropic", id)?.refresh).toBe("rt-new");
    expect(readOAuthRefreshIntent("anthropic", id)).toBeUndefined();
  });

  test("Anthropic successful refresh clears its record and the new token can refresh", async () => {
    await saveCredential("anthropic", { access: "old", refresh: "rt-old", expires: 1, accountId: "acct" });
    const id = getAccountSet("anthropic")!.activeAccountId;
    const calls: string[] = [];
    const def = {
      ...OAUTH_PROVIDERS.anthropic!,
      refresh: async (refresh: string) => {
        calls.push(refresh);
        return calls.length === 1
          ? { access: "fresh-1", refresh: "rt-new-1", expires: 1 }
          : { access: "fresh-2", refresh: "rt-new-2", expires: Date.now() + 3600_000 };
      },
    };

    await expect(refreshAccessToken("anthropic", id, def, getAccountCredential("anthropic", id)!)).resolves.toBe("fresh-1");
    expect(refreshRecordState("anthropic", "rt-old")).toBe("absent");
    await expect(refreshAccessToken("anthropic", id, def, getAccountCredential("anthropic", id)!)).resolves.toBe("fresh-2");

    expect(calls).toEqual(["rt-old", "rt-new-1"]);
    expect(getAccountCredential("anthropic", id)?.refresh).toBe("rt-new-2");
    expect(refreshRecordState("anthropic", "rt-new-1")).toBe("absent");
  });

  test("Anthropic late terminal failure does not mark a superseding generation", async () => {
    await saveCredential("anthropic", { access: "old", refresh: "rt-old", expires: 1, accountId: "acct" });
    const id = getAccountSet("anthropic")!.activeAccountId;
    const credential = getAccountCredential("anthropic", id)!;
    let reject!: () => void;
    let started!: () => void;
    const began = new Promise<void>(resolve => { started = resolve; });
    const pending = refreshAccessToken("anthropic", id, {
      ...OAUTH_PROVIDERS.anthropic!,
      refresh: () => new Promise((_, rejectPromise) => { reject = () => rejectPromise(new AnthropicTokenError("late", 400, "invalid_grant")); started(); }),
    }, credential);
    await began;
    await saveCredential("anthropic", { access: "new", refresh: "rt-new", expires: Date.now() + 3600_000, accountId: "acct" });
    reject();
    await expect(pending).rejects.toBeInstanceOf(OAuthLoginRequiredError);
    expect(getCredential("anthropic")?.access).toBe("new");
    expect(getAccountSet("anthropic")!.accounts[0]!.needsReauth).toBeUndefined();
  });

  test("Anthropic adopts a newer Claude Code generation without refreshing", async () => {
    await saveCredential("anthropic", { access: "old", refresh: "rt-old", expires: 1, source: "local-cli" });
    seedClaudeCredentials("disk", "rt-new", Date.now() + 3600_000);
    const mock = mockRefreshFetch([new Response("unexpected", { status: 500 })]);
    await expect(getValidAccessToken("anthropic")).resolves.toBe("disk");
    expect(mock.count()).toBe(0);
    expect(getCredential("anthropic")?.refresh).toBe("rt-new");
  });

  test("marked Anthropic local-cli account lazily recovers only from a newer disk generation", async () => {
    await saveCredential("anthropic", { access: "old", refresh: "rt-old", expires: 1, source: "local-cli" });
    const id = getAccountSet("anthropic")!.activeAccountId;
    await markAccountNeedsReauth("anthropic", id, true);
    seedClaudeCredentials("same", "rt-old", 1);
    await expect(getValidAccessToken("anthropic")).rejects.toBeInstanceOf(OAuthLoginRequiredError);
    seedClaudeCredentials("recovered", "rt-new", Date.now() + 3600_000);
    await expect(getValidAccessToken("anthropic")).resolves.toBe("recovered");
    expect(getAccountSet("anthropic")!.accounts[0]!.needsReauth).toBeUndefined();
  });

  function nousAccessJwt(sub: string, scope: string = "inference:invoke"): string {
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({
      sub,
      exp: Math.floor(Date.now() / 1000) + 3600,
      scope,
    })).toString("base64url");
    return `${header}.${payload}.sig`;
  }

  test("Nous coordinator happy path: rotated RT-B is stored and RT-A is retired", async () => {
    await saveCredential("nous", { access: "old", refresh: "rt-old", expires: 1, accountId: "nous-happy" });
    const id = getAccountSet("nous")!.activeAccountId;
    const credential = getAccountCredential("nous", id)!;

    const access = nousAccessJwt("nous-happy");
    globalThis.fetch = (async () => new Response(JSON.stringify({
      access_token: access,
      refresh_token: "rt-new",
      expires_in: 3600,
    }), { status: 200 })) as typeof fetch;

    const resolved = await getValidAccessTokenForAccount("nous", id);
    expect(resolved).toBe(access);
    expect(getCredential("nous")?.refresh).toBe("rt-new");
    expect(refreshTokenRetired("nous", "rt-old")).toBe(true);
    expect(refreshRecordState("nous", "rt-old")).toBe("absent");
    expect(getAccountSet("nous")!.accounts[0]!.needsReauth).toBeUndefined();
  });

  test("Nous terminal insufficient_scope preserves rotated RT-B, marks needsReauth, and blocks the unusable access", async () => {
    await saveCredential("nous", { access: "old", refresh: "rt-old", expires: 1, accountId: "nous-scope" });
    const id = getAccountSet("nous")!.activeAccountId;
    const credential = getAccountCredential("nous", id)!;

    // RT-A is consumed; the server returns RT-B but an access JWT WITHOUT the
    // required inference:invoke scope.
    const unusableAccess = nousAccessJwt("nous-scope", "billing:manage");
    globalThis.fetch = (async () => new Response(JSON.stringify({
      access_token: unusableAccess,
      refresh_token: "rt-new",
      expires_in: 3600,
    }), { status: 200 })) as typeof fetch;

    await expect(getValidAccessTokenForAccount("nous", id)).rejects.toBeInstanceOf(OAuthLoginRequiredError);

    // RT-B was persisted generation-safely: the stored refresh token is rt-new.
    const stored = getCredential("nous");
    expect(stored?.refresh).toBe("rt-new");
    // The unusable access token is NOT persisted as valid: the placeholder is
    // empty and the expiry is in the past, so it can never be routed.
    expect(stored?.access).toBe("");
    expect(stored!.expires).toBe(0);
    expect(refreshTokenRetired("nous", "rt-old")).toBe(true);
    expect(refreshRecordState("nous", "rt-old")).toBe("absent");
    // The account requires reauthentication.
    expect(getAccountSet("nous")!.accounts[0]!.needsReauth).toBe(true);
  });

});
