import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cancelLoginFlow,
  clearLoginState,
  getLoginStatus,
  getValidAccessToken,
  OAuthAccountPausedError,
  OAuthLoginRequiredError,
  OAuthProviderPublicationError,
  OAuthReauthIdentityMismatchError,
  OAuthReauthIdentityUnverifiedError,
  OAuthTokenRefreshBusyError,
  OAuthTokenRefreshStaleError,
  OAUTH_PROVIDERS,
  publicOAuthAuthenticationErrorMessage,
  UnsupportedOAuthProviderError,
} from "../../src/oauth";
import { loginState } from "../../src/oauth/login-flow-state";
import { getAccountSet, OAuthMutationBusyError, saveCredential, setAccountPaused } from "../../src/oauth/store";
import { handleManagementAPI } from "../../src/server/management-api";
import { handleResponses } from "../../src/server/responses";
import type { OcxConfig } from "../../src/types";
import { ManagementRequest } from "../helpers/management-auth";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let TEST_DIR = "";
const PUBLIC_OAUTH_ERROR = "OAuth authentication failed. Check the OpenCodex account status and retry.";
const PUBLIC_ERROR_CANARY = "C:\\Users\\Alice\\.opencodex\\auth.json.ocx-tmp \\\\server\\share\\auth.json /home/alice/.opencodex/auth.json";
const ICACLS_OK = { success: true, exitCode: 0, timedOut: false, stdout: "" };
let previousOpencodexHome: string | undefined;

describe("OAuth status privacy", () => {
  beforeEach(() => {
    clearLoginState("xai");
    previousOpencodexHome = process.env.OPENCODEX_HOME;
    setIcaclsRunnerForTests(() => ICACLS_OK);
    setAsyncIcaclsRunnerForTests(async () => ICACLS_OK);
    TEST_DIR = mkdtempSync(join(tmpdir(), "ocx-oauth-status-privacy-"));
    process.env.OPENCODEX_HOME = TEST_DIR;
  });

  afterEach(async () => {
    clearLoginState("xai");
    if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousOpencodexHome;
    await flushConfigDirHardeningForTests();
    setIcaclsRunnerForTests(null);
    setAsyncIcaclsRunnerForTests(null);
    if (TEST_DIR) removeTreeWithRetry(TEST_DIR);
    TEST_DIR = "";
  });

  test("a settled failed login can be dismissed without changing the active credential (#7378)", async () => {
    await saveCredential("xai", { access: "fixture-access", refresh: "fixture-refresh",
      expires: Date.now() + 60_000, email: "person@example.test", accountId: "fixture-account" });
    const before = getAccountSet("xai");
    const authBytes = readFileSync(join(TEST_DIR, "auth.json"));
    loginState.set("failed-xai", { provider: "xai", flowId: "failed-xai", done: true, error: PUBLIC_OAUTH_ERROR });
    expect(getLoginStatus("xai")).toMatchObject({ loggedIn: true, status: "error", error: PUBLIC_OAUTH_ERROR });
    const request = new ManagementRequest("http://localhost/api/oauth/login/cancel", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "xai" }),
    });
    const response = await handleManagementAPI(request, new URL(request.url), {
      defaultProvider: "xai", providers: { xai: { adapter: "openai-responses", baseUrl: "https://api.x.ai/v1", authMode: "oauth" } },
    } as OcxConfig);
    expect(response?.status).toBe(200);
    expect(await response!.json()).toEqual({ ok: true, cancelled: true });
    expect(getLoginStatus("xai")).toMatchObject({ loggedIn: true, status: "idle", error: undefined });
    expect(getAccountSet("xai")).toEqual(before);
    expect(readFileSync(join(TEST_DIR, "auth.json"))).toEqual(authBytes);
    expect(cancelLoginFlow("xai")).toBe(false);
  });

  test("xAI cancellation selects only the requested flow and rejects malformed IDs", async () => {
    loginState.set("old-xai", { provider: "xai", flowId: "old-xai", done: true });
    loginState.set("later-xai", { provider: "xai", flowId: "later-xai", done: false });
    loginState.set("other-flow", { provider: "anthropic", flowId: "other-flow", done: false });
    const config = { defaultProvider: "xai", providers: {} } as OcxConfig;
    try {
      for (const flowId of ["old-xai", "unknown", "other-flow", null, 123, "x".repeat(129)]) {
        const request = new ManagementRequest("http://localhost/api/oauth/login/cancel", {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "xai", flowId }),
        });
        const response = await handleManagementAPI(request, new URL(request.url), config);
        if (typeof flowId !== "string" || flowId.length > 128) expect(response?.status).toBe(404);
        else expect(await response!.json()).toEqual({ ok: true, cancelled: false });
        expect(loginState.get("later-xai")?.done).toBe(false);
        expect(loginState.get("other-flow")?.done).toBe(false);
      }
      const request = new ManagementRequest("http://localhost/api/oauth/login/cancel", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "xai", flowId: "later-xai" }),
      });
      const response = await handleManagementAPI(request, new URL(request.url), config);
      expect(await response!.json()).toEqual({ ok: true, cancelled: true });
    } finally { clearLoginState("anthropic"); }
  });

  test("failed-flow dismissal is exact and provider scoped", () => {
    loginState.set("failed-xai", { provider: "xai", flowId: "failed-xai", done: true, error: PUBLIC_OAUTH_ERROR });
    loginState.set("pending-xai", { provider: "xai", flowId: "pending-xai", done: false });
    expect(cancelLoginFlow("anthropic", "failed-xai")).toBe(false);
    expect(loginState.has("failed-xai")).toBe(true);
    expect(cancelLoginFlow("xai", "failed-xai")).toBe(false);
    expect(cancelLoginFlow("xai", "failed-xai", { dismissSettledFailure: true })).toBe(true);
    expect(loginState.get("pending-xai")?.done).toBe(false);
    expect(getLoginStatus("xai").status).toBe("pending");
  });

  test("successful terminal state remains available and pending cancellation keeps its outcome", () => {
    loginState.set("completed-xai", { provider: "xai", flowId: "completed-xai", done: true });
    expect(cancelLoginFlow("xai", "completed-xai")).toBe(false);
    expect(getLoginStatus("xai", true, "completed-xai").status).toBe("complete");
    loginState.set("pending-xai", { provider: "xai", flowId: "pending-xai", done: false });
    expect(cancelLoginFlow("xai", "pending-xai")).toBe(true);
    expect(getLoginStatus("xai", true, "pending-xai")).toMatchObject({ status: "error", error: "Login cancelled" });
  });

  test("getLoginStatus returns a masked provider email", async () => {
    await saveCredential("xai", {
      access: "access-token",
      refresh: "refresh-token",
      expires: Date.now() + 60_000,
      email: "person@example.test",
      accountId: "acct-xai",
      source: "local-cli",
    });

    const status = getLoginStatus("xai");

    expect(status.loggedIn).toBe(true);
    expect(status.email).toBe("p***n@example.test");
    expect(status.source).toBe("local-cli");
    expect(JSON.stringify(status)).not.toContain("person@example.test");
    expect(JSON.stringify(status)).not.toContain("access-token");
    expect(JSON.stringify(status)).not.toContain("refresh-token");
  });

  /**
   * #3859 — the operator running many accounts on their own machine had no way to read the
   * addresses they own. The reveal is an explicit boolean argument rather than a config read
   * inside getLoginStatus: coupling this module to config I/O to answer a redaction question
   * is what the caller's request boundary is for.
   */
  test("an explicit unmask returns the full address, and tokens stay redacted either way", async () => {
    await saveCredential("xai", {
      access: "access-token",
      refresh: "refresh-token",
      expires: Date.now() + 60_000,
      email: "person@example.test",
      accountId: "acct-xai",
      source: "local-cli",
    });

    const revealed = getLoginStatus("xai", false);
    expect(revealed.email).toBe("person@example.test");
    // The flag moves ONE field. A credential dump would also satisfy an email assertion, so the
    // token checks are repeated on the unmasked path rather than assumed from the masked one.
    expect(JSON.stringify(revealed)).not.toContain("access-token");
    expect(JSON.stringify(revealed)).not.toContain("refresh-token");

    // Omitted and explicit-true are both today's behaviour, unchanged.
    expect(getLoginStatus("xai").email).toBe("p***n@example.test");
    expect(getLoginStatus("xai", true).email).toBe("p***n@example.test");
  });

  test("saveCredential persists only the credential allowlist", async () => {
    writeFileSync(join(TEST_DIR, "auth.json"), JSON.stringify({
      legacy: {
        access: "legacy-access",
        refresh: "legacy-refresh",
        expires: Date.now() + 60_000,
        source: "attacker-controlled-source",
        prompt: "legacy prompt",
        headers: { authorization: "Bearer legacy" },
      },
    }), "utf8");

    await saveCredential("xai", {
      access: "access-token",
      refresh: "refresh-token",
      expires: Date.now() + 60_000,
      email: "person@example.test",
      accountId: "acct-xai",
      source: "credential-file",
      prompt: "secret prompt",
      headers: { authorization: "Bearer leaked" },
      idToken: "jwt-secret",
    } as never);

    const stored = readFileSync(join(TEST_DIR, "auth.json"), "utf8");

    expect(stored).toContain("access-token");
    expect(stored).toContain("refresh-token");
    expect(stored).toContain("legacy-access");
    expect(stored).toContain("\"source\": \"credential-file\"");
    expect(stored).not.toContain("attacker-controlled-source");
    expect(stored).not.toContain("legacy prompt");
    expect(stored).not.toContain("Bearer legacy");
    expect(stored).not.toContain("secret prompt");
    expect(stored).not.toContain("Bearer leaked");
    expect(stored).not.toContain("jwt-secret");
  });

  test("getLoginStatus ignores invalid legacy source metadata", async () => {
    writeFileSync(join(TEST_DIR, "auth.json"), JSON.stringify({
      xai: {
        access: "access-token",
        refresh: "refresh-token",
        expires: Date.now() + 60_000,
        source: "oauth<script>",
      },
    }), "utf8");

    const status = getLoginStatus("xai");

    expect(status.loggedIn).toBe(true);
    expect(status.source).toBeUndefined();
    expect(JSON.stringify(status)).not.toContain("oauth<script>");
  });

  test("getLoginStatus stays logged in for an expired-but-refreshable credential", async () => {
    await saveCredential("xai", {
      access: "access-token",
      refresh: "refresh-token",
      expires: Date.now() - 60_000,
      email: "person@example.test",
      accountId: "acct-xai",
      source: "local-cli",
    });

    // Expired access token with a valid refresh token is still a logged-in account:
    // request resolution refreshes it lazily. Only needsReauth is authoritative.
    const status = getLoginStatus("xai");
    expect(status.loggedIn).toBe(true);
    expect(status.accounts?.[0]?.needsReauth).toBeUndefined();
  });

  test("getLoginStatus stays logged in for an unknown (0) credential expiry", async () => {
    writeFileSync(join(TEST_DIR, "auth.json"), JSON.stringify({
      xai: {
        access: "access-token",
        refresh: "refresh-token",
        expires: 0,
      },
    }), "utf8");

    expect(getLoginStatus("xai").loggedIn).toBe(true);
  });

  test("getLoginStatus stays logged in for a non-finite credential expiry", async () => {
    // JSON.stringify cannot carry NaN/Infinity, but a hand-written auth.json with an
    // out-of-range numeric expiry parses to Infinity — the realistic corrupt shape.
    writeFileSync(join(TEST_DIR, "auth.json"), '{"xai":{"access":"access-token","refresh":"refresh-token","expires":1e999}}', "utf8");

    expect(getLoginStatus("xai").loggedIn).toBe(true);
  });

  test("getLoginStatus reports not logged in for a needsReauth account", async () => {
    await saveCredential("xai", {
      access: "access-token",
      refresh: "refresh-token",
      expires: Date.now() + 3600_000,
      accountId: "acct-xai",
      source: "local-cli",
    });
    const { markAccountNeedsReauth, getAccountSet } = await import("../../src/oauth/store");
    await markAccountNeedsReauth("xai", getAccountSet("xai")!.activeAccountId, true);

    expect(getLoginStatus("xai").loggedIn).toBe(false);
    expect(getLoginStatus("xai").accounts?.[0]?.needsReauth).toBe(true);
  });

  test("stale credentials for removed OAuth providers fail as unsupported provider config", async () => {
    await saveCredential("removed-provider", {
      access: "access-token",
      refresh: "refresh-token",
      expires: Date.now() + 60_000,
    });

    await expect(getValidAccessToken("removed-provider")).rejects.toBeInstanceOf(UnsupportedOAuthProviderError);
  });

  test("stale OAuth provider responses do not disclose the config path", async () => {
    await saveCredential("removed-provider", {
      access: "access-token",
      refresh: "refresh-token",
      expires: Date.now() + 60_000,
    });
    const config = {
      defaultProvider: "removed-provider",
      providers: {
        "removed-provider": {
          adapter: "openai-responses",
          authMode: "oauth",
          baseUrl: "https://provider.example/v1",
        },
      },
    } as OcxConfig;

    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "test-model", input: "hello", stream: false }),
    }), config, { model: "", provider: "" });
    const body = await response.text();

    expect(response.status).toBe(400);
    expect(body).toContain("Unsupported OAuth provider");
    expect(body).toContain("Remove or reconfigure provider 'removed-provider'");
    expect(body).not.toContain(TEST_DIR);
    expect(body).not.toContain("config.json");
  });

  test("pausing the active OAuth account returns an account-paused response, not login required", async () => {
    await saveCredential("xai", {
      access: "access-token",
      refresh: "refresh-token",
      expires: Date.now() + 60_000,
      accountId: "acct-xai",
    });
    const accountId = getAccountSet("xai")!.accounts[0]!.id;
    await setAccountPaused("xai", accountId, true);

    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "test-model", input: "hello", stream: false }),
    }), {
      defaultProvider: "xai",
      providers: { xai: { adapter: "openai-chat", authMode: "oauth", baseUrl: "https://api.x.ai/v1" } },
    } as OcxConfig, { model: "", provider: "" });
    const body = await response.text();

    expect(response.status).toBe(403);
    expect(JSON.parse(body)).toMatchObject({ error: {
      type: "permission_error",
      message: "OAuth account is paused. Resume it in account settings and retry.",
    } });
    expect(body).toContain("OAuth account is paused");
    expect(body).not.toContain("login xai");
  });

  test("OAuth responses redact token-shaped custom provider names", async () => {
    const providerName = "sk-secret-provider-key";
    const config = {
      defaultProvider: providerName,
      providers: {
        [providerName]: {
          adapter: "openai-responses",
          authMode: "oauth",
          baseUrl: "https://provider.example/v1",
        },
      },
    } as OcxConfig;

    const request = () => new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "test-model", input: "hello", stream: false }),
    });
    const missingCredential = await handleResponses(request(), config, { model: "", provider: "" });
    const missingCredentialBody = await missingCredential.text();

    expect(missingCredential.status).toBe(401);
    expect(missingCredentialBody).toContain(PUBLIC_OAUTH_ERROR);
    expect(missingCredentialBody).not.toContain(providerName);

    await saveCredential(providerName, {
      access: "access-token",
      refresh: "refresh-token",
      expires: Date.now() + 60_000,
    });
    const unsupportedProvider = await handleResponses(request(), config, { model: "", provider: "" });
    const unsupportedProviderBody = await unsupportedProvider.text();

    expect(unsupportedProvider.status).toBe(400);
    expect(unsupportedProviderBody).toContain("Unsupported OAuth provider");
    expect(unsupportedProviderBody).not.toContain(providerName);
  });

  test("public OAuth errors preserve only the fixed operational allowlist", () => {
    expect(publicOAuthAuthenticationErrorMessage(new Error(PUBLIC_ERROR_CANARY))).toBe(PUBLIC_OAUTH_ERROR);
    expect(publicOAuthAuthenticationErrorMessage(new OAuthLoginRequiredError("xai"))).toBe(
      "Not logged in to xai. Run: ocx login xai",
    );
    expect(publicOAuthAuthenticationErrorMessage(new OAuthAccountPausedError())).toBe(
      "OAuth account is paused. Resume it in account settings and retry.",
    );
    expect(publicOAuthAuthenticationErrorMessage(new OAuthLoginRequiredError(PUBLIC_ERROR_CANARY)))
      .toBe(PUBLIC_OAUTH_ERROR);
    expect(publicOAuthAuthenticationErrorMessage(new OAuthProviderPublicationError())).toBe(
      "OAuth credential was saved, but the provider entry was not written. Resolve the account namespace collision, then retry login.",
    );
    expect(publicOAuthAuthenticationErrorMessage(new OAuthReauthIdentityMismatchError())).toBe(
      "Signed-in account does not match the selected account. Sign in with the same account.",
    );
    expect(publicOAuthAuthenticationErrorMessage(new OAuthReauthIdentityUnverifiedError())).toBe(
      "Could not verify signed-in account identity for reauth.",
    );
    expect(publicOAuthAuthenticationErrorMessage(new OAuthTokenRefreshBusyError())).toBe(
      "OAuth token refresh capacity reached",
    );
    expect(publicOAuthAuthenticationErrorMessage(new OAuthTokenRefreshStaleError())).toBe(
      "OAuth token refresh owner became stale",
    );
    expect(publicOAuthAuthenticationErrorMessage(new OAuthMutationBusyError())).toBe(
      "OAuth mutation queue is busy",
    );
    expect(publicOAuthAuthenticationErrorMessage(new OAuthMutationBusyError("OAuth mutation queue wait timed out"))).toBe(
      "OAuth mutation queue wait timed out",
    );
    expect(publicOAuthAuthenticationErrorMessage(new OAuthMutationBusyError(PUBLIC_ERROR_CANARY))).toBe(
      "OAuth mutation queue is busy",
    );
  });

  test("management OAuth login does not return raw provider or filesystem errors", async () => {
    const originalLogin = OAUTH_PROVIDERS.xai.login;
    OAUTH_PROVIDERS.xai.login = async () => {
      throw new Error(`provider login failed at ${PUBLIC_ERROR_CANARY}`);
    };
    try {
      const config = { port: 0, defaultProvider: "xai", providers: {} } as OcxConfig;
      const request = new ManagementRequest("http://localhost/api/oauth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "xai" }),
      });
      const response = await handleManagementAPI(request, new URL(request.url), config);
      const body = await response?.json() as { error?: string };

      expect(response?.status).toBe(409);
      expect(body.error).toBe(PUBLIC_OAUTH_ERROR);
      expect(JSON.stringify(body)).not.toContain(PUBLIC_ERROR_CANARY);
    } finally {
      OAUTH_PROVIDERS.xai.login = originalLogin;
      clearLoginState("xai");
    }
  });

  test("management OAuth login preserves the exact duplicate-flow response", async () => {
    const originalLogin = OAUTH_PROVIDERS.xai.login;
    OAUTH_PROVIDERS.xai.login = async (controller) => {
      controller.onAuth({ url: "" });
      await new Promise<never>((_, reject) => {
        controller.signal.addEventListener("abort", () => reject(new Error("Login cancelled")), { once: true });
      });
    };
    const config = { port: 0, defaultProvider: "xai", providers: {} } as OcxConfig;
    const request = () => new ManagementRequest("http://localhost/api/oauth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "xai" }),
    });
    try {
      const firstResponse = await handleManagementAPI(request(), new URL("http://localhost/api/oauth/login"), config);
      expect(firstResponse?.status).toBe(200);

      const duplicateResponse = await handleManagementAPI(request(), new URL("http://localhost/api/oauth/login"), config);
      const duplicateBody = await duplicateResponse?.json() as { error?: string };

      expect(duplicateResponse?.status).toBe(409);
      expect(duplicateBody.error).toBe("A login for xai is already in progress");
    } finally {
      clearLoginState("xai");
      await Bun.sleep(0);
      clearLoginState("xai");
      OAUTH_PROVIDERS.xai.login = originalLogin;
    }
  });

  test("management OAuth status does not return late provider or filesystem errors", async () => {
    const originalLogin = OAUTH_PROVIDERS.xai.login;
    OAUTH_PROVIDERS.xai.login = async (controller) => {
      controller.onAuth({ url: "" });
      throw new Error(`late provider login failure at ${PUBLIC_ERROR_CANARY}`);
    };
    try {
      const config = { port: 0, defaultProvider: "xai", providers: {} } as OcxConfig;
      const startRequest = new ManagementRequest("http://localhost/api/oauth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "xai" }),
      });
      const startResponse = await handleManagementAPI(startRequest, new URL(startRequest.url), config);
      expect(startResponse?.status).toBe(200);

      const deadline = Date.now() + 2_000;
      let statusBody: { done?: boolean; error?: string } = {};
      do {
        const statusRequest = new ManagementRequest("http://localhost/api/oauth/status?provider=xai");
        const statusResponse = await handleManagementAPI(statusRequest, new URL(statusRequest.url), config);
        expect(statusResponse?.status).toBe(200);
        statusBody = await statusResponse?.json() as typeof statusBody;
        if (!statusBody.done) await Bun.sleep(10);
      } while (!statusBody.done && Date.now() < deadline);

      expect(statusBody.done).toBe(true);
      expect(statusBody.error).toBe(PUBLIC_OAUTH_ERROR);
      expect(JSON.stringify(statusBody)).not.toContain(PUBLIC_ERROR_CANARY);
    } finally {
      OAUTH_PROVIDERS.xai.login = originalLogin;
      clearLoginState("xai");
    }
  });

  test("management OAuth status preserves actionable late OAuth errors", async () => {
    const originalLogin = OAUTH_PROVIDERS.xai.login;
    const cases: Array<{ error: Error; expected: string }> = [
      {
        error: new OAuthLoginRequiredError("xai"),
        expected: "Not logged in to xai. Run: ocx login xai",
      },
      {
        error: new OAuthReauthIdentityMismatchError(),
        expected: "Signed-in account does not match the selected account. Sign in with the same account.",
      },
      {
        error: new OAuthReauthIdentityUnverifiedError(),
        expected: "Could not verify signed-in account identity for reauth.",
      },
      {
        error: new OAuthTokenRefreshBusyError(),
        expected: "OAuth token refresh capacity reached",
      },
      {
        error: new OAuthTokenRefreshStaleError(),
        expected: "OAuth token refresh owner became stale",
      },
      {
        error: new OAuthMutationBusyError(),
        expected: "OAuth mutation queue is busy",
      },
    ];
    const config = { port: 0, defaultProvider: "xai", providers: {} } as OcxConfig;
    try {
      for (const { error, expected } of cases) {
        OAUTH_PROVIDERS.xai.login = async (controller) => {
          controller.onAuth({ url: "" });
          throw error;
        };
        const startRequest = new ManagementRequest("http://localhost/api/oauth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "xai" }),
        });
        const startResponse = await handleManagementAPI(startRequest, new URL(startRequest.url), config);
        expect(startResponse?.status).toBe(200);

        const deadline = Date.now() + 2_000;
        let statusBody: { done?: boolean; error?: string } = {};
        do {
          const statusRequest = new ManagementRequest("http://localhost/api/oauth/status?provider=xai");
          const statusResponse = await handleManagementAPI(statusRequest, new URL(statusRequest.url), config);
          statusBody = await statusResponse?.json() as typeof statusBody;
          if (!statusBody.done) await Bun.sleep(10);
        } while (!statusBody.done && Date.now() < deadline);

        expect(statusBody).toMatchObject({ done: true, error: expected });
        clearLoginState("xai");
      }
    } finally {
      OAUTH_PROVIDERS.xai.login = originalLogin;
      clearLoginState("xai");
    }
  });

  test("malformed oauth token store is backed up before a new credential save overwrites it", async () => {
    const authPath = join(TEST_DIR, "auth.json");
    writeFileSync(authPath, "{not valid json", "utf8");

    await saveCredential("xai", {
      access: "new-access",
      refresh: "new-refresh",
      expires: Date.now() + 60_000,
    }, { explicitLogin: true });

    const backups = readdirSync(TEST_DIR).filter(name => name.startsWith("auth.json.invalid-"));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(TEST_DIR, backups[0]), "utf8")).toBe("{not valid json");
  });
});
