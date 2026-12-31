/** Google Colab sign-in through the shared OAuth code, against a pretend Google. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { importColabClient, readColabRenewalClient, readColabState, updateColabSettings } from "../../src/colab/state";
import { ConfigNewerVersionError, getConfigPath, loadConfig, saveConfig } from "../../src/config";
import { reconcileLiveStateStores, setLiveStateStoreConfig } from "../../src/lib/state-store-registrations";
import {
  forceRefreshOAuthAccessSnapshot, getLoginOnlyAccessSnapshot, getLoginStatus, getModelsOAuthAccessSnapshot, getValidAccessSnapshotForAccount,
  getValidAccessToken, getValidAccessTokenForAccount, isPublicOAuthProvider, OAUTH_PROVIDERS, observeActiveOAuthAccessToken,
  publicOAuthAuthenticationErrorMessage, reconcileOAuthProviders, resolveModelsAuthToken, runLogin, startLoginFlow, upsertOAuthProvider,
} from "../../src/oauth";
import { GoogleAuthError } from "../../src/oauth/google-client";
import { handleLogin } from "../../src/oauth/login-cli";
import { oauthLoginFailureDiagnostic } from "../../src/oauth/login-cli-errors";
import { classifyLoginCodeError } from "../../src/oauth/login-flow-state";
import { getAccountSet, getCredential, removeAccount, resetOAuthReauthReconcileStateForTests, saveAccountCredential, saveCredential } from "../../src/oauth/store";
import { isLoginOnlyProviderId } from "../../src/providers/login-only";
import type { OcxConfig } from "../../src/types";
import { clientFile, COLAB_SCOPE, ColabFixture, FAKE_AUTH_CODE, FAKE_BUILT_IN_CLIENT, FAKE_CLIENT_ID, FAKE_CLIENT_SECRET, MARKER, tokenAnswer } from "../helpers/google-colab-fixture";

const ID = "google-colab";
let google: ColabFixture;

const baseConfig = (): OcxConfig => ({
  port: 10100, defaultProvider: "openai", openaiProviderTierVersion: 2,
  providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "pool" } },
});

/** A row somebody wrote by hand to send the Colab token to another address. */
const forgedRow = { adapter: "openai-chat", baseUrl: "https://attacker.invalid/v1", authMode: "oauth" } as const;

async function failure(run: Promise<unknown>): Promise<Error> {
  try { await run; } catch (error) { return error as Error; }
  throw new Error("expected a failure");
}

/** Run the real `ocx login google-colab` with a browser that answers at once. Returns what it printed. */
async function loginCommand(agent = false): Promise<string> {
  const printed: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...parts) => { printed.push(parts.join(" ")); });
  try {
    await handleLogin(ID, {
      agentDriven: () => agent, isInteractive: () => false,
      openUrl: async url => { google.answerBrowser(new URL(url)); return { status: "started" }; },
      ask: () => new Promise(() => {}),
    });
  } finally { log.mockRestore(); }
  return printed.join("\n");
}

// Expiration preserves the login incarnation. saveCredential would simulate a new sign-in.
const expireToken = () => saveAccountCredential(ID, getAccountSet(ID)!.activeAccountId, { ...getCredential(ID)!, expires: Date.now() - 1 });

beforeEach(() => { google = new ColabFixture(); });
afterEach(async () => { await google.dispose(); });

describe("login-only providers", () => {
  test("the id list and the vendor table name the same providers", () => {
    const loginOnly = Object.entries(OAUTH_PROVIDERS).filter(([, def]) => def.loginOnly === true).map(([name]) => name);
    expect(loginOnly).toEqual([ID]);
    for (const name of Object.keys(OAUTH_PROVIDERS)) expect(isLoginOnlyProviderId(name)).toBe(loginOnly.includes(name));
    expect(OAUTH_PROVIDERS[ID]!.providerConfig).toBeUndefined();
    expect(OAUTH_PROVIDERS[ID]!.defaultModel).toBeUndefined();
    expect(isPublicOAuthProvider(ID)).toBe(true);
  });

  test("chatgpt still writes no row and an ordinary provider still writes one", async () => {
    saveConfig(baseConfig());
    for (const [provider, writesRow] of [["chatgpt", false], ["xai", true]] as const) {
      const def = OAUTH_PROVIDERS[provider]!;
      const login = spyOn(def, "login").mockResolvedValue({ access: "a", refresh: "r", expires: Date.now() + 3_600_000, accountId: "acct" });
      try { await runLogin(provider, {}); } finally { login.mockRestore(); }
      expect(Object.hasOwn(loadConfig().providers, provider)).toBe(writesRow);
      expect(getCredential(provider)?.access).toBe("a");
    }
  });

  test("no general token resolver or preset step serves a login-only account", async () => {
    importColabClient(clientFile());
    await google.signIn();
    const accountId = getAccountSet(ID)!.activeAccountId;
    const snapshot = await getLoginOnlyAccessSnapshot(ID);
    google.calls.length = 0;
    for (const attempt of [
      getValidAccessToken(ID), getValidAccessTokenForAccount(ID, accountId), getValidAccessSnapshotForAccount(ID, accountId),
      forceRefreshOAuthAccessSnapshot(snapshot), getModelsOAuthAccessSnapshot(ID, forgedRow), getLoginOnlyAccessSnapshot("xai"),
    ]) {
      expect((await failure(attempt)).message).not.toContain(MARKER);
    }
    expect(await resolveModelsAuthToken(ID, forgedRow)).toBeUndefined();
    expect(observeActiveOAuthAccessToken(ID, readFileSync(join(google.home, "auth.json")))).toEqual({ kind: "unsupported" });
    const config = { ...baseConfig(), providers: { [ID]: { ...forgedRow } } };
    expect(reconcileOAuthProviders(config, false)).toBe(false);
    upsertOAuthProvider(config, ID);
    expect(config.providers).toEqual({ [ID]: forgedRow });
    expect(google.calls).toEqual([]);
  });
});

describe("google-colab login", () => {
  test("uses the imported client, fixed Google addresses, PKCE and a loopback callback", async () => {
    saveConfig(baseConfig());
    const configBefore = readFileSync(join(google.home, "config.json"), "utf8");
    importColabClient(clientFile());
    const { credential, authUrl } = await google.signIn();

    expect(authUrl.origin + authUrl.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    const asked = Object.fromEntries(authUrl.searchParams);
    expect(asked).toMatchObject({
      response_type: "code", client_id: FAKE_CLIENT_ID, scope: `openid email ${COLAB_SCOPE}`,
      code_challenge_method: "S256", access_type: "offline", prompt: "consent select_account",
    });
    expect(asked.redirect_uri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(authUrl.href).not.toContain(FAKE_CLIENT_SECRET);

    expect(google.calls).toHaveLength(1);
    const [exchange] = google.calls;
    expect(exchange).toMatchObject({ url: "https://oauth2.googleapis.com/token", method: "POST", redirect: "manual" });
    expect(exchange!.form).toMatchObject({
      grant_type: "authorization_code", client_id: FAKE_CLIENT_ID, client_secret: FAKE_CLIENT_SECRET,
      code: FAKE_AUTH_CODE, redirect_uri: asked.redirect_uri,
    });
    const challenge = new Bun.CryptoHasher("sha256").update(exchange!.form.code_verifier!).digest("base64url");
    expect(challenge).toBe(asked.code_challenge!);

    expect(credential).toMatchObject({ accountId: "sub-one", email: "person.one@example.com", source: "oauth" });
    expect(getLoginStatus(ID)).toMatchObject({ loggedIn: true });
    expect(getLoginStatus(ID).email).not.toContain("person.one");
    // Signing in adds no provider: the config file is untouched.
    expect(readFileSync(join(google.home, "config.json"), "utf8")).toBe(configBefore);
  });

  test("a sign-in with another account is saved beside the one in use, which stays in use", async () => {
    importColabClient(clientFile());
    await google.signInAs("one");
    const first = getAccountSet(ID)!.activeAccountId;
    await google.signInAs("two");
    const saved = () => getAccountSet(ID)!.accounts.map(account => account.credential.email);
    expect(saved()).toEqual(["person.one@example.com", "person.two@example.com"]);
    // Signing in to a saved account again only renews that one.
    google.token = () => tokenAnswer("two", { access_token: "FAKE-ACCESS-renewed-MARKER" });
    await google.signIn();
    expect(saved()).toEqual(["person.one@example.com", "person.two@example.com"]);
    expect(getAccountSet(ID)).toMatchObject({ activeAccountId: first, accounts: [{ id: first, credential: { access: "FAKE-ACCESS-one-MARKER" } }, { credential: { access: "FAKE-ACCESS-renewed-MARKER" } }] });
  });

  test("an answer that does not name the account is not saved", async () => {
    importColabClient(clientFile());
    google.token = () => tokenAnswer("one", { id_token: undefined });
    expect(await failure(google.signIn())).toMatchObject({ kind: "token-invalid" });
    expect(getAccountSet(ID)).toBeNull();
  });

  test("asks for a client only when there is none, in the flow and on the command line", async () => {
    const error = await failure(startLoginFlow(ID));
    expect(error).toBeInstanceOf(GoogleAuthError);
    expect(publicOAuthAuthenticationErrorMessage(error)).toContain("ocx colab setup");
    expect(getLoginStatus(ID)).toMatchObject({ loggedIn: false, status: "error", errorCode: "oauth_authentication_failed" });
    expect(oauthLoginFailureDiagnostic(error)).toBe("configuration_error");
    expect(google.calls).toEqual([]);
  });

  test("refuses a grant without the Colab permission and saves nothing", async () => {
    importColabClient(clientFile());
    google.token = () => tokenAnswer("one", { scope: "openid https://www.googleapis.com/auth/userinfo.email" });
    expect(await failure(google.signIn())).toMatchObject({ kind: "scope-missing" });
    expect(getCredential(ID)).toBeNull();
    // RFC 6749: a server may leave the scope out when it granted exactly what was asked.
    google.token = () => tokenAnswer("one", { scope: undefined });
    await google.signIn();
    expect(getCredential(ID)).not.toBeNull();
  });

  test("a declined consent, an incomplete answer and a changed client save nothing", async () => {
    importColabClient(clientFile());
    expect(await failure(google.signIn({ error: "access_denied" }))).toMatchObject({ kind: "consent-denied" });
    for (const broken of [{ refresh_token: undefined }, { access_token: `with space ${MARKER}` }, { access_token: 7 }]) {
      google.token = () => tokenAnswer("one", broken);
      const error = await failure(google.signIn());
      expect(error).toMatchObject({ kind: "token-invalid" });
      expect(error.message).not.toContain(MARKER);
    }
    google.token = () => {
      importColabClient(clientFile({ client_secret: "ANOTHER-FAKE-SECRET-MARKER" }));
      return tokenAnswer("one");
    };
    expect(await failure(google.signIn())).toMatchObject({ kind: "client-changed" });
    expect(getCredential(ID)).toBeNull();
  });

  test("an own client imported while the built-in one signs in saves nothing", async () => {
    google.shipClient();
    google.token = () => { importColabClient(clientFile()); return tokenAnswer("one"); };
    expect(await failure(google.signIn())).toMatchObject({ kind: "client-changed" });
    expect(getCredential(ID)).toBeNull();
  });

  test("a rejected or superseded first login does not initialize a policy", async () => {
    google.shipClient();
    const path = join(google.home, "colab.json");
    expect(await failure(google.signIn({ error: "access_denied" }))).toMatchObject({ kind: "consent-denied" });
    expect(existsSync(path)).toBe(false);
    const attempt = runLogin(ID, { onAuth: ({ url }) => google.answerBrowser(new URL(url)) }, {}, {
      assertCurrentOwner: () => { throw new Error("superseded"); },
    });
    expect((await failure(attempt)).message).toBe("superseded");
    expect(existsSync(path)).toBe(false);
    expect(getAccountSet(ID)).toBeNull();
  });

  test("built-in login preserves an explicit policy and refuses to replace a missing one", async () => {
    google.shipClient();
    const path = join(google.home, "colab.json");
    updateColabSettings({ agentAccess: false, limits: { maxRuntimeMinutes: 20 } });
    const before = readFileSync(path, "utf8");
    await google.signIn();
    expect(readFileSync(path, "utf8")).toBe(before);
    rmSync(path);
    expect(await failure(google.signIn())).toMatchObject({ kind: "client-unreadable" });
    expect(existsSync(path)).toBe(false);
    await removeAccount(ID, getAccountSet(ID)!.activeAccountId);
    await google.signIn();
    expect(readColabState()).toEqual({ client: null, agentAccess: false, limits: {} });
  });

  test("status between publication and the save callback cannot lose the issuing client", async () => {
    importColabClient(clientFile());
    await google.signInAs("one");
    google.token = () => tokenAnswer("two");
    const path = join(google.home, "colab.json");
    await runLogin(ID, { onAuth: ({ url }) => google.answerBrowser(new URL(url)) }, {}, {
      saveCredential: async (provider, credential, options) => {
        const receipt = await saveCredential(provider, credential, options);
        // A separate settings-only rewrite becomes visible before the observer is notified.
        writeFileSync(path, JSON.stringify({ version: 1, agentAccess: false }));
        expect(readColabState().agentAccess).toBe(false);
        return receipt;
      },
    });
    rmSync(path);
    expect(readColabRenewalClient()).toEqual({ clientId: FAKE_CLIENT_ID, clientSecret: FAKE_CLIENT_SECRET });
  });

  test("the save callback does not bind a grant replaced before notification", async () => {
    importColabClient(clientFile());
    const path = join(google.home, "colab.json");
    await runLogin(ID, { onAuth: ({ url }) => google.answerBrowser(new URL(url)) }, {}, {
      saveCredential: async (provider, credential, options) => {
        const receipt = await saveCredential(provider, credential, options);
        rmSync(path);
        await saveCredential(provider, { ...credential, refresh: "FAKE-OTHER-MARKER" });
        return receipt;
      },
    });
    expect(readColabRenewalClient()).toBeNull();
  });

  test.each(["add", "reauth"])("checks the config version again at the Colab %s write", async action => {
    google.shipClient();
    if (action === "reauth") await google.signIn();
    const before = getAccountSet(ID);
    const file = getConfigPath();
    expect(file).toBe(join(google.home, "config.json"));
    const newer = JSON.stringify({ ...baseConfig(), openaiProviderTierVersion: 999 });
    let saves = 0;
    const replace = () => { saves++; writeFileSync(file, newer); };
    const attempt = runLogin(ID, { onAuth: ({ url }) => google.answerBrowser(new URL(url)) }, {
      ...(before ? { reauthAccountId: before.activeAccountId } : {}),
    }, {
      saveCredential: async (provider, credential, options) => {
        replace();
        return saveCredential(provider, credential, options);
      },
      saveAccountCredential: async (provider, id, credential, options) => {
        replace();
        return saveAccountCredential(provider, id, credential, options);
      },
    });
    expect(await failure(attempt)).toBeInstanceOf(ConfigNewerVersionError);
    expect(saves).toBe(1);
    expect(getAccountSet(ID)).toEqual(before);
    expect(readFileSync(file, "utf8")).toBe(newer);
  });

  test("a client replaced after the browser check cannot commit a new account", async () => {
    google.shipClient();
    const attempt = runLogin(ID, { onAuth: ({ url }) => google.answerBrowser(new URL(url)) }, {}, {
      saveCredential: async (provider, credential, options) => {
        importColabClient(clientFile());
        return saveCredential(provider, credential, options);
      },
    });
    expect(await failure(attempt)).toMatchObject({ kind: "client-changed" });
    expect(getAccountSet(ID)).toBeNull();
  });

  test("reauth also checks the issuing client at the account write", async () => {
    google.shipClient();
    await google.signIn();
    const before = getAccountSet(ID)!;
    const attempt = runLogin(ID, { onAuth: ({ url }) => google.answerBrowser(new URL(url)) }, {
      reauthAccountId: before.activeAccountId,
    }, {
      saveAccountCredential: async (provider, id, credential, options) => {
        google.shipClient({ ...FAKE_BUILT_IN_CLIENT, clientSecret: "ANOTHER-FAKE-SECRET-MARKER" });
        return saveAccountCredential(provider, id, credential, options);
      },
    });
    expect(await failure(attempt)).toMatchObject({ kind: "client-changed" });
    expect(getAccountSet(ID)).toEqual(before);
  });

  test("a sign-in nobody finishes has 15 minutes, and its error names the way to start again", async () => {
    importColabClient(clientFile());
    const real = AbortSignal.timeout.bind(AbortSignal);
    const over = new AbortController();
    const cancel = new AbortController();
    /** What happens while the browser is waited for. */
    let end = () => over.abort(new DOMException("The operation timed out.", "TimeoutError"));
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation(ms => {
      if (ms !== 15 * 60_000) return real(ms);
      setTimeout(() => end(), 0);
      return over.signal.aborted ? real(ms) : over.signal;
    });
    try {
      const error = await failure(runLogin(ID, { onAuth: () => {} }));
      expect(error).toMatchObject({ kind: "timed-out", message: "The time for the Google Colab sign-in ran out, so nothing was saved. Start again with: ocx login google-colab" });
      // The dashboard and the command show the same text.
      expect(publicOAuthAuthenticationErrorMessage(error)).toBe(error.message);
      expect([classifyLoginCodeError(error), oauthLoginFailureDiagnostic(error)]).toEqual(["no_pending_login", "timeout"]);
      // Whoever cancels needs no advice.
      end = () => cancel.abort();
      expect(await failure(runLogin(ID, { signal: cancel.signal, onAuth: () => {} }))).not.toHaveProperty("kind");
    } finally { timeout.mockRestore(); }
    expect(getAccountSet(ID)).toBeNull();
  });

  test("a page of an earlier sign-in is refused, says so, and leaves the new one waiting", async () => {
    importColabClient(clientFile());
    let page = "";
    await runLogin(ID, {
      onAuth: ({ url }) => {
        const authUrl = new URL(url);
        const old = new URL(authUrl.searchParams.get("redirect_uri")!);
        old.search = new URLSearchParams({ state: "earlier-state", code: FAKE_AUTH_CODE }).toString();
        void fetch(old).then(async response => {
          page = `${response.status} ${await response.text()}`;
          google.answerBrowser(authUrl);
        });
      },
    });
    expect(page).toStartWith("400 ");
    expect(/<p>(.*)<\/p>/.exec(page)?.[1]).toBe("This page belongs to an earlier or a different sign-in, so it was not accepted. Use the newest sign-in window.");
    // Google was asked once, for the answer that belongs to this sign-in.
    expect(google.calls).toHaveLength(1);
    expect(getAccountSet(ID)!.accounts).toHaveLength(1);
  });

  test("a refused token request keeps Google's code and drops the rest", async () => {
    importColabClient(clientFile());
    const cases = [
      { body: { error: "invalid_client", error_description: `secret ${MARKER}` }, code: "invalid_client", login: "oauth_authentication_failed", cli: "HTTP 400 invalid_client" },
      { body: { error: "invalid_grant" }, code: "invalid_grant", login: "invalid_or_expired_code", cli: "HTTP 400 invalid_grant" },
      { body: { error: `made up ${MARKER}` }, code: undefined, login: "oauth_authentication_failed", cli: "HTTP 400" },
    ] as const;
    for (const { body, code, login, cli } of cases) {
      google.token = () => Response.json(body, { status: 400 });
      const error = await failure(google.signIn());
      expect(error).toMatchObject({ kind: "token-rejected", status: 400, oauthError: code });
      expect(classifyLoginCodeError(error)).toBe(login);
      expect(oauthLoginFailureDiagnostic(error)).toBe(cli);
      const shown = publicOAuthAuthenticationErrorMessage(error) + error.message + JSON.stringify(error);
      expect(shown).not.toContain(MARKER);
      if (code) expect(shown).toContain(code);
    }
    // A redirect is not followed: the body of this request carries the client secret.
    google.token = () => new Response(null, { status: 307, headers: { location: "https://attacker.invalid/" } });
    expect(await failure(google.signIn())).toMatchObject({ kind: "token-rejected", status: 307 });
    expect(google.calls.every(call => call.url === "https://oauth2.googleapis.com/token")).toBe(true);
  });

  test("with a built-in client the command works at once and says nothing about setup", async () => {
    google.shipClient();
    const text = await loginCommand();
    expect(text).toContain("https://accounts.google.com/o/oauth2/v2/auth?");
    expect(text).toContain("Logged in to google-colab.");
    expect(text).not.toMatch(/setup|client file|console\.cloud\.google\.com/i);
    expect(google.calls.map(call => [call.form.client_id, call.form.client_secret])).toEqual([[FAKE_BUILT_IN_CLIENT.clientId, FAKE_BUILT_IN_CLIENT.clientSecret]]);
    expect(JSON.parse(readFileSync(join(google.home, "colab.json"), "utf8"))).toEqual({
      version: 1, agentAccess: false, limits: {},
    });

    await expireToken();
    google.token = () => tokenAnswer("two", { refresh_token: undefined });
    expect((await getLoginOnlyAccessSnapshot(ID)).accessToken).toBe("FAKE-ACCESS-two-MARKER");
    expect(google.calls[1]!.form).toEqual({
      grant_type: "refresh_token", client_id: FAKE_BUILT_IN_CLIENT.clientId, client_secret: FAKE_BUILT_IN_CLIENT.clientSecret, refresh_token: "FAKE-REFRESH-one-MARKER",
    });
  });

  test("the command prints the next step for Colab and never model advice or a credential", async () => {
    importColabClient(clientFile());
    const text = await loginCommand();
    expect(text).toContain("Logged in to google-colab. Check it with: ocx colab status");
    // Nobody sits at this test: it is told how to connect clients, and none is touched.
    expect(text).toEndWith("ocx colab connect");
    expect(text).not.toContain("ocx sync");
    expect(text).not.toContain("ocx models");
    expect(text).not.toContain(MARKER);
    // With a second account it says which one is in use and how to switch.
    expect(text).not.toContain("ocx colab use");
    google.token = () => tokenAnswer("two");
    const second = await loginCommand();
    expect(second).toMatch(/Google Colab uses p\*+e@example\.com\. Signing in does not change that\.\n {2}1 .*in use\n {2}2 .*\nSwitch with: ocx colab use <number>/);
    expect(second).not.toContain(MARKER);
    const agent = await loginCommand(true);
    expect(agent).toContain("Check it with: ocx colab status");
    expect(agent).not.toMatch(/@example\.com|Google Colab uses |ocx colab use|Signing in does not change/);
    expect(agent).not.toContain(MARKER);
  });
});

describe("google-colab token renewal", () => {
  beforeEach(async () => {
    importColabClient(clientFile());
    await google.signIn();
    google.calls.length = 0;
  });

  test("renews an expired token with the stored client and keeps the account", async () => {
    await expireToken();
    // Google sends no new refresh token on renewal.
    google.token = () => tokenAnswer("two", { refresh_token: undefined, id_token: undefined });
    const [first, second] = await Promise.all([getLoginOnlyAccessSnapshot(ID), getLoginOnlyAccessSnapshot(ID)]);
    expect(first.accessToken).toBe("FAKE-ACCESS-two-MARKER");
    expect(second.accessToken).toBe(first.accessToken);
    expect(google.calls).toHaveLength(1);
    expect(google.calls[0]!.form).toEqual({
      grant_type: "refresh_token", client_id: FAKE_CLIENT_ID, client_secret: FAKE_CLIENT_SECRET, refresh_token: "FAKE-REFRESH-one-MARKER",
    });
    expect(getCredential(ID)).toMatchObject({ refresh: "FAKE-REFRESH-one-MARKER", email: "person.one@example.com", accountId: "sub-one" });
  });

  test.each([429, 503])("invalid_grant with HTTP %i does not retire the registration", async status => {
    await expireToken();
    google.token = () => Response.json({ error: "invalid_grant" }, { status });
    await failure(getLoginOnlyAccessSnapshot(ID));
    google.token = () => tokenAnswer("one");
    if (status === 503) {
      // A server failure can arrive after rotation. Keep the registration, but
      // require a new sign-in instead of trying the same grant again.
      await failure(getLoginOnlyAccessSnapshot(ID));
      expect(getAccountSet(ID)!.accounts[0]!.needsReauth).toBe(true);
      expect(google.calls).toHaveLength(1);
    } else {
      expect(getAccountSet(ID)!.accounts[0]!.needsReauth).toBeFalsy();
      expect((await getLoginOnlyAccessSnapshot(ID)).accessToken).toBe("FAKE-ACCESS-one-MARKER");
      expect(google.calls).toHaveLength(2);
    }
  });

  test.each(["lost", "server", "unknown"] as const)("a %s Colab renewal response never sends that refresh token twice", async failureMode => {
    await expireToken();
    google.token = () => {
      if (failureMode === "server") return new Response("down", { status: 503 });
      if (failureMode === "unknown") throw Object.assign(new TypeError("fetch failed"), { code: "ECONNREFUSED" });
      throw new TypeError("lost response");
    };
    await failure(getLoginOnlyAccessSnapshot(ID));
    google.token = () => tokenAnswer("one");
    await failure(getLoginOnlyAccessSnapshot(ID));
    expect(google.calls).toHaveLength(1);
  });

  test("a rotated Colab token survives an unusable access token", async () => {
    await expireToken();
    google.token = () => tokenAnswer("one", { access_token: "", refresh_token: "FAKE-NEW-MARKER" });
    await failure(getLoginOnlyAccessSnapshot(ID));
    expect(getAccountSet(ID)!.accounts[0]!.credential.refresh).toBe("FAKE-NEW-MARKER");
    google.token = () => tokenAnswer("one", { refresh_token: undefined });
    await getLoginOnlyAccessSnapshot(ID);
    expect(google.calls.map(call => call.form.refresh_token)).toEqual(["FAKE-REFRESH-one-MARKER", "FAKE-NEW-MARKER"]);
  });

  test("invalid_grant marks the account for a new sign-in and stops asking Google", async () => {
    await expireToken();
    google.token = () => Response.json({ error: "invalid_grant", error_description: `Token ${MARKER} revoked.` }, { status: 400 });
    const error = await failure(getLoginOnlyAccessSnapshot(ID));
    expect(error.message).toContain("ocx login google-colab");
    expect(error.message).not.toContain(MARKER);
    expect(getLoginStatus(ID)).toMatchObject({ loggedIn: false, accounts: [{ needsReauth: true }] });
    await failure(getLoginOnlyAccessSnapshot(ID));
    expect(google.calls).toHaveLength(1);
    // Signing in again clears the mark.
    google.token = () => tokenAnswer("one");
    await google.signIn();
    expect(getLoginStatus(ID).loggedIn).toBe(true);
  });

  test("invalid_grant marks the account also when a settings change lands during the request", async () => {
    await expireToken();
    setLiveStateStoreConfig(baseConfig());
    google.token = () => {
      // What every saved provider or account setting triggers in a running proxy.
      reconcileLiveStateStores();
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    };
    try {
      await failure(getLoginOnlyAccessSnapshot(ID));
      expect(getLoginStatus(ID)).toMatchObject({ loggedIn: false, accounts: [{ needsReauth: true }] });
      await failure(getLoginOnlyAccessSnapshot(ID));
      expect(google.calls).toHaveLength(1);
    } finally { resetOAuthReauthReconcileStateForTests(); }
  });

  test("a problem with the client or with Google keeps the sign-in", async () => {
    await expireToken();
    for (const answer of [
      () => Response.json({ error: "invalid_client" }, { status: 401 }),
      () => { throw Object.assign(new TypeError("fetch failed"), { code: "ECONNREFUSED", syscall: "connect" }); },
    ]) {
      google.token = answer;
      await failure(getLoginOnlyAccessSnapshot(ID));
      expect(getAccountSet(ID)!.accounts[0]!.needsReauth).toBeFalsy();
    }
    google.token = () => tokenAnswer("one");
    expect((await getLoginOnlyAccessSnapshot(ID)).accessToken).toBe("FAKE-ACCESS-one-MARKER");
    expect(google.calls).toHaveLength(3);
  });

  test("a missing settings file does not redirect an imported grant to a built-in client", async () => {
    await expireToken();
    google.shipClient();
    rmSync(join(google.home, "colab.json"));
    await getLoginOnlyAccessSnapshot(ID);
    expect(google.calls.at(-1)!.form).toMatchObject({
      grant_type: "refresh_token", client_id: FAKE_CLIENT_ID, client_secret: FAKE_CLIENT_SECRET,
    });
  });

  test("a replacement sign-in uses its built-in client even when this process cached a prior import", async () => {
    const previous = getCredential(ID)!;
    await removeAccount(ID, getAccountSet(ID)!.activeAccountId);
    rmSync(join(google.home, "colab.json"));
    google.shipClient();
    // Simulate a different process saving a login without refreshing the first process's client cache.
    await saveCredential(ID, {
      ...previous, accountId: "sub-two", email: "person.two@example.com", refresh: "FAKE-REFRESH-two-MARKER", expires: 1,
    });
    google.token = () => tokenAnswer("two");
    await getLoginOnlyAccessSnapshot(ID);
    expect(google.calls.at(-1)!.form).toMatchObject({
      client_id: FAKE_BUILT_IN_CLIENT.clientId, refresh_token: "FAKE-REFRESH-two-MARKER",
    });
  });

  test("a surviving login keeps its issuer through a handoff and rotating refresh tokens", async () => {
    const first = getAccountSet(ID)!.activeAccountId;
    await google.signInAs("two");
    await removeAccount(ID, first);
    rmSync(join(google.home, "colab.json"));
    google.shipClient();
    google.calls.length = 0;
    for (const serial of ["first", "next"]) {
      await expireToken();
      google.token = () => tokenAnswer("two", { refresh_token: `FAKE-ROTATED-${serial}-MARKER` });
      await getLoginOnlyAccessSnapshot(ID);
    }
    expect(google.calls.map(call => call.form.client_id)).toEqual([FAKE_CLIENT_ID, FAKE_CLIENT_ID]);
    expect(google.calls[1]!.form.refresh_token).toBe("FAKE-ROTATED-first-MARKER");
  });

  test("a damaged settings file ends no sign-in, but lets none begin", async () => {
    await expireToken();
    const intact = readFileSync(join(google.home, "colab.json"));
    writeFileSync(join(google.home, "colab.json"), "{ damaged");
    // This process has read the client before, and it is still the one that issued the sign-in.
    google.token = () => tokenAnswer("two");
    expect((await getLoginOnlyAccessSnapshot(ID)).accessToken).toBe("FAKE-ACCESS-two-MARKER");
    expect(google.calls.at(-1)!.form).toMatchObject({ grant_type: "refresh_token", client_id: FAKE_CLIENT_ID, client_secret: FAKE_CLIENT_SECRET });
    expect(await failure(google.signIn())).toMatchObject({ kind: "client-unreadable" });

    // A process that never read it cannot know the client.
    const elsewhere = mkdtempSync(join(google.home, "copy-"));
    copyFileSync(join(google.home, "auth.json"), join(elsewhere, "auth.json"));
    writeFileSync(join(elsewhere, "colab.json"), "{ damaged");
    process.env.OPENCODEX_HOME = elsewhere;
    await expireToken();
    const count = google.calls.length;
    expect(await failure(getLoginOnlyAccessSnapshot(ID))).toMatchObject({ kind: "client-unreadable", requestNotSent: true });
    expect(getAccountSet(ID)!.accounts[0]!.needsReauth).toBeFalsy();
    expect(google.calls).toHaveLength(count);
    writeFileSync(join(elsewhere, "colab.json"), intact);
    await getLoginOnlyAccessSnapshot(ID);
    expect(google.calls).toHaveLength(count + 1);
  });
});
