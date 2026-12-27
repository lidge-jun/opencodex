import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CURSOR_ACP_MIGRATION_METADATA,
  GROK_ACP_DISPLAY_NAME,
  GROK_ACP_IDENTITY_URL,
  GROK_FOUR_WAY_PROVIDERS,
} from "../../src/adapters/grok-acp/index";
import { createRegisteredAdapter, getAdapterDefinition } from "../../src/adapters/registry";
import { OAUTH_PROVIDERS, OAuthAccountPausedError, OAuthLoginRequiredError, OAuthTokenRefreshStaleError } from "../../src/oauth";
import { isApiKeyPoolProvider } from "../../src/providers/account-pool/unified-pool-contract";
import { deriveInitProviders, deriveKeyLoginMap, deriveProviderPresets } from "../../src/providers/derive";
import { GROK_LEGACY_OAUTH_DISPLAY_NAME, GrokLegacyOAuthError } from "../../src/providers/grok-legacy-oauth";
import { getProviderRegistryEntry } from "../../src/providers/registry";
import { isXaiGrokOAuth, XAI_LEGACY_PRIVACY_MESSAGE } from "../../src/providers/xai-privacy-mode";
import { resolveProviderTransport, XAI_GROK_CLI_BASE_URL, XAI_GROK_COMPATIBILITY } from "../../src/providers/xai-transport";
import type { ManagementContext } from "../../src/server/management/context";
import { handleGrokAcpRoutes } from "../../src/server/management/grok-acp-routes";
import { handleGrokLegacyOAuthRoutes } from "../../src/server/management/grok-legacy-oauth-routes";
import type { OcxConfig } from "../../src/types";

function makeConfig(): OcxConfig {
  return {
    port: 10100,
    hostname: "127.0.0.1",
    defaultProvider: "openai",
    providers: {
      "grok-acp": {
        adapter: "grok-acp",
        baseUrl: GROK_ACP_IDENTITY_URL,
        authMode: "key",
        keyOptional: true,
        liveModels: false,
      },
      "grok-legacy-oauth": {
        adapter: "openai-chat",
        baseUrl: XAI_GROK_CLI_BASE_URL,
        authMode: "oauth",
      },
    },
  } as unknown as OcxConfig;
}

function makeCtx(url: string, method = "GET", body?: unknown): ManagementContext {
  const req = new Request(url, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return {
    req,
    url: new URL(url),
    config: makeConfig(),
    deps: {},
    version: "test",
    principal: "admin-token",
    trustedLoopbackIngress: true,
    guiSessionIssuance: null,
    convergeCodexCatalog: async () => ({ status: "skipped", reason: "not-requested", retryable: false }),
    syncClaudeAgentDefsBestEffort: async () => {},
  };
}

describe("grok-acp, grok-legacy-oauth, and cursor-acp deprecation wiring", () => {
  let rootDir: string;
  let configDir: string;
  let profileRoot: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "ocx-grok-wire-"));
    chmodSync(rootDir, 0o700);
    configDir = join(rootDir, "config");
    profileRoot = join(rootDir, "grok-profiles");
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  test("preserves 4-way Grok separation while keeping xai and cursor 100% intact", () => {
    for (const id of Object.keys(GROK_FOUR_WAY_PROVIDERS)) {
      expect(getProviderRegistryEntry(id), `registry entry ${id}`).toBeDefined();
    }
    const grokAcp = getProviderRegistryEntry("grok-acp")!;
    const grokLegacy = getProviderRegistryEntry("grok-legacy-oauth")!;
    const xai = getProviderRegistryEntry("xai")!;
    const cursor = getProviderRegistryEntry("cursor")!;

    expect(grokAcp.label).toBe(GROK_ACP_DISPLAY_NAME);
    expect(grokAcp.adapter).toBe("grok-acp");
    expect(grokAcp.liveModels).toBe(false);
    expect(grokAcp.keyOptional).toBe(true);

    expect(grokLegacy.label).toBe(GROK_LEGACY_OAUTH_DISPLAY_NAME);
    expect(grokLegacy.authKind).toBe("oauth");
    expect(grokLegacy.oauthId).toBeUndefined(); // Owns its own isolated slot, never aliases xai
    expect(grokLegacy.baseUrl).toBe(XAI_GROK_CLI_BASE_URL);

    // Existing xai and cursor stay untouched
    expect(xai.adapter).toBe("openai-chat");
    expect(xai.baseUrl).toBe("https://api.x.ai/v1");
    expect(xai.oauthId).toBe("xai");
    expect(cursor.adapter).toBe("cursor");
    expect(cursor.baseUrl).toBe("https://api2.cursor.sh");

    // Live adapter registration + non-key-pool exclusion for grok-acp
    expect(getAdapterDefinition("grok-acp")).toBeDefined();
    expect(createRegisteredAdapter({
      adapter: "grok-acp",
      baseUrl: GROK_ACP_IDENTITY_URL,
      authMode: "key",
      keyOptional: true,
    }).name).toBe("grok-acp");
    expect(isApiKeyPoolProvider("grok-acp", {
      adapter: "grok-acp",
      baseUrl: GROK_ACP_IDENTITY_URL,
      authMode: "key",
      keyOptional: true,
    })).toBe(false);

    // OAuth provider table & transport wiring for grok-legacy-oauth
    expect(OAUTH_PROVIDERS["grok-legacy-oauth"]).toBeDefined();
    expect(OAUTH_PROVIDERS["grok-legacy-oauth"]?.deviceLogin).toBe(true);
    expect(OAUTH_PROVIDERS["grok-legacy-oauth"]?.defaultRefreshPolicy).toBe("lazy-only");
    expect(isXaiGrokOAuth("grok-legacy-oauth", { authMode: "oauth" })).toBe(true);

    const transport = resolveProviderTransport(
      "grok-legacy-oauth",
      { adapter: "openai-chat", baseUrl: XAI_GROK_CLI_BASE_URL, authMode: "oauth" },
      "conv-123",
    );
    expect(transport.baseUrl).toBe(XAI_GROK_CLI_BASE_URL);
    expect(transport.headers?.[XAI_GROK_COMPATIBILITY.headers.tokenAuth]).toBe("xai-grok-cli");
    expect(transport.headers?.[XAI_GROK_COMPATIBILITY.headers.conversationId]).toBeTruthy();
  });

  test("deprecates cursor-acp cleanly with migration metadata without breaking saved configs", () => {
    const cursorAcp = getProviderRegistryEntry("cursor-acp");
    expect(cursorAcp).toBeDefined();
    expect(cursorAcp?.deprecated).toContain(CURSOR_ACP_MIGRATION_METADATA.targetForUnifiedGrokBinary);
    expect(cursorAcp?.deprecated).toContain(CURSOR_ACP_MIGRATION_METADATA.targetForCursorOAuth);

    // Hidden from new-install surfaces
    expect(deriveProviderPresets().some(p => p.id === "cursor-acp")).toBe(false);
    expect(deriveInitProviders().some(p => p.id === "cursor-acp")).toBe(false);
    expect(Object.hasOwn(deriveKeyLoginMap(), "cursor-acp")).toBe(false);

    // Saved cursor-acp configs keep resolving their live adapter
    expect(getAdapterDefinition("cursor-acp")).toBeDefined();
    expect(createRegisteredAdapter({
      adapter: "cursor-acp",
      baseUrl: "https://cursor.com/cli",
      authMode: "key",
      keyOptional: true,
    }).name).toBe("cursor-acp");
  });

  test("handles /api/grok-acp/accounts and /api/grok-acp/quota with D18 optional labels", async () => {
    const deps = {
      configDir,
      profileRoot,
      resolveBinary: () => undefined,
      probeQuota: async (options: { profileName?: string }) => ({
        provider: "grok-acp" as const,
        profile: options.profileName ?? "default",
        status: "ok" as const,
        source: "grok_usage_json" as const,
        checkedAtMs: 1_800_000_000_000,
        groups: [],
      }),
    };

    // Add named profile with D18 label
    const addRes = await handleGrokAcpRoutes(
      makeCtx("http://127.0.0.1:10100/api/grok-acp/accounts", "POST", {
        action: "add",
        name: "grok-work",
        label: "Grok Team",
      }),
      deps,
    );
    expect(addRes?.status).toBe(201);
    const added = await addRes!.json() as {
      profiles: Array<{ name: string; label: string | null }>;
      cursorAcpMigration: typeof CURSOR_ACP_MIGRATION_METADATA;
    };
    expect(added.cursorAcpMigration).toEqual(CURSOR_ACP_MIGRATION_METADATA);
    expect(added.profiles.find(p => p.name === "grok-work")?.label).toBe("Grok Team");

    // Label "default" profile too (D18)
    const defaultLabelRes = await handleGrokAcpRoutes(
      makeCtx("http://127.0.0.1:10100/api/grok-acp/accounts", "POST", {
        action: "label",
        name: "default",
        label: "Personal Grok",
      }),
      deps,
    );
    expect(defaultLabelRes?.status).toBe(200);
    const afterDefaultLabel = await defaultLabelRes!.json() as { profiles: Array<{ name: string; label: string | null }> };
    expect(afterDefaultLabel.profiles.find(p => p.name === "default")?.label).toBe("Personal Grok");

    // Selecting a signed-out named profile returns 409 cleanly
    const signedOutUse = await handleGrokAcpRoutes(
      makeCtx("http://127.0.0.1:10100/api/grok-acp/accounts", "POST", { action: "use", name: "grok-work" }),
      deps,
    );
    expect(signedOutUse?.status).toBe(409);
    expect(await signedOutUse!.json()).toEqual({ error: "profile_signed_out" });

    // Once signed in (private auth.json), select named profile & probe quota
    writeFileSync(join(profileRoot, "grok-work", "auth.json"), JSON.stringify({ token: "ok" }), { mode: 0o600 });
    const useRes = await handleGrokAcpRoutes(
      makeCtx("http://127.0.0.1:10100/api/grok-acp/accounts", "POST", { action: "use", name: "grok-work" }),
      deps,
    );
    expect(useRes?.status).toBe(200);

    const quotaRes = await handleGrokAcpRoutes(
      makeCtx("http://127.0.0.1:10100/api/grok-acp/quota"),
      deps,
    );
    expect(quotaRes?.status).toBe(200);
    expect(await quotaRes!.json()).toMatchObject({
      provider: "grok-acp",
      profile: "grok-work",
      label: "Grok Team",
      status: "ok",
    });

    // Remove purges metadata
    const rmRes = await handleGrokAcpRoutes(
      makeCtx("http://127.0.0.1:10100/api/grok-acp/accounts", "POST", { action: "remove", name: "grok-work" }),
      deps,
    );
    expect(rmRes?.status).toBe(200);
    const reAdd = await handleGrokAcpRoutes(
      makeCtx("http://127.0.0.1:10100/api/grok-acp/accounts", "POST", { action: "add", name: "grok-work" }),
      deps,
    );
    const reAdded = await reAdd!.json() as { profiles: Array<{ name: string; label: string | null }> };
    expect(reAdded.profiles.find(p => p.name === "grok-work")?.label).toBeNull();
  });

  test("the grok-legacy-oauth quota route asks for a login only when one is required", async () => {
    const quota = async (error: Error) => {
      const response = await handleGrokLegacyOAuthRoutes(
        makeCtx("http://127.0.0.1:10100/api/grok-legacy-oauth/quota"),
        { getAccessSnapshot: async () => { throw error; } },
      );
      expect(response?.status).toBe(200);
      return await response!.json() as { status: string; failureCode: string; detail: string };
    };
    expect(await quota(new OAuthLoginRequiredError("grok-legacy-oauth"))).toMatchObject({ status: "needs_login" });
    for (const error of [
      new GrokLegacyOAuthError("provider_unreachable", "xAI token request failed (503) private detail", 503),
      new OAuthTokenRefreshStaleError(),
      new OAuthAccountPausedError(),
    ]) {
      const answer = await quota(error);
      expect(answer).toMatchObject({ status: "error", failureCode: "account_unavailable" });
      expect(answer.detail).not.toMatch(/sign in|private detail/i);
      expect(answer.detail.includes("paused")).toBe(error instanceof OAuthAccountPausedError);
    }
  });

  test("handles /api/grok-legacy-oauth/login status and /api/grok-legacy-oauth/quota", async () => {
    const statusRes = await handleGrokLegacyOAuthRoutes(
      makeCtx("http://127.0.0.1:10100/api/grok-legacy-oauth/login"),
    );
    expect(statusRes?.status).toBe(200);
    const statusBody = await statusRes!.json() as { provider: string; accounts: unknown[] };
    expect(statusBody.provider).toBe("grok-legacy-oauth");
    expect(Array.isArray(statusBody.accounts)).toBe(true);

    // Signed-out quota returns needs_login
    const signedOutRes = await handleGrokLegacyOAuthRoutes(
      makeCtx("http://127.0.0.1:10100/api/grok-legacy-oauth/quota"),
      { getAccessSnapshot: async () => null },
    );
    expect(signedOutRes?.status).toBe(200);
    expect(await signedOutRes!.json()).toMatchObject({
      provider: "grok-legacy-oauth",
      status: "needs_login",
    });

    // Terminal Legacy Privacy Mode 403 surfaces cleanly
    const privacyRes = await handleGrokLegacyOAuthRoutes(
      makeCtx("http://127.0.0.1:10100/api/grok-legacy-oauth/quota"),
      {
        getAccessSnapshot: async () => ({ accessToken: "tok", accountId: "acct-1", providerUserId: "user-1" }),
        probeQuota: async () => ({
          provider: "grok-legacy-oauth",
          status: "not_eligible",
          failureCode: "access_denied",
          terminal: true,
          detail: XAI_LEGACY_PRIVACY_MESSAGE,
          checkedAtMs: 1_800_000_000_000,
        }),
      },
    );
    expect(privacyRes?.status).toBe(200);
    expect(await privacyRes!.json()).toMatchObject({
      provider: "grok-legacy-oauth",
      accountId: "acct-1",
      status: "not_eligible",
      terminal: true,
      detail: XAI_LEGACY_PRIVACY_MESSAGE,
    });

    // Malformed JSON rejected with 400; non-string cancel flowId rejected with 404 (P2-3)
    const malformedReq = new Request("http://127.0.0.1:10100/api/grok-legacy-oauth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad-json",
    });
    const malformedRes = await handleGrokLegacyOAuthRoutes({
      ...makeCtx("http://127.0.0.1:10100/api/grok-legacy-oauth/login", "POST"),
      req: malformedReq,
    });
    expect(malformedRes?.status).toBe(400);

    const badCancelRes = await handleGrokLegacyOAuthRoutes(
      makeCtx("http://127.0.0.1:10100/api/grok-legacy-oauth/login", "POST", { action: "cancel", flowId: 12345 }),
    );
    expect(badCancelRes?.status).toBe(404);
  });
});
