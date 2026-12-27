import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../../src/config";
import {
  clearGenericAccountCooldown,
  clearGenericFailoverHealth,
  genericAccountCooldownUntil,
  noteGenericPoolSelection,
  preferredInitialAccount,
  rotateGenericOAuthAccountOn429,
} from "../../src/oauth/generic-account-failover";
import { clearPoolRotationState } from "../../src/oauth/pool-kernel";
import { getAccountSet, markAccountNeedsReauth, saveCredential, setActiveAccount } from "../../src/oauth/store";
import {
  aggregateProviderCircuitState,
  deriveAccountCircuitState,
  isApiKeyPoolProvider,
  isPoolKernelActive,
  nonCodexLivePoolHealthEvidence,
} from "../../src/providers/account-pool/unified-pool-contract";
import { poolSettingsCapability } from "../../src/oauth/pool-settings-capability";
import { clearKeyCooldowns, setKeyCooldown } from "../../src/providers/api-key-cooldowns";
import { startServer } from "../../src/server";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { managementFetch as fetch } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const OAUTH_PROVIDER: OcxProviderConfig = {
  adapter: "openai-chat",
  baseUrl: "https://api.example.test/v1",
  authMode: "oauth",
};

describe("Unified multi-account pool contract", () => {
  let prevHome: string | undefined;
  let testDir: string;

  beforeEach(() => {
    prevHome = process.env.OPENCODEX_HOME;
    testDir = mkdtempSync(join(tmpdir(), "ocx-unified-pool-"));
    process.env.OPENCODEX_HOME = testDir;
    clearGenericFailoverHealth();
    clearPoolRotationState();
    clearKeyCooldowns();
  });

  afterEach(() => {
    clearGenericFailoverHealth();
    clearPoolRotationState();
    clearKeyCooldowns();
    if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = prevHome;
    removeTreeWithRetry(testDir);
  });

  test("pool.kernel defaults to active so generic OAuth round-robin and sticky-cache run without opt-in flag", async () => {
    expect(isPoolKernelActive(undefined)).toBe(true);
    expect(isPoolKernelActive({})).toBe(true);
    expect(isPoolKernelActive({ pool: { kernel: false } })).toBe(false);

    await saveCredential("xai", { access: "tok-a", refresh: "ref-a", expires: Date.now() + 3_600_000, accountId: "acct-a" } as never, { addAccount: true });
    await saveCredential("xai", { access: "tok-b", refresh: "ref-b", expires: Date.now() + 3_600_000, accountId: "acct-b" } as never, { addAccount: true });
    const [a, b] = getAccountSet("xai")!.accounts.map(row => row.id) as [string, string];
    await setActiveAccount("xai", a);

    // No `pool: { kernel: true }` needed — active by default.
    const rrConfig = {
      providers: { xai: { ...OAUTH_PROVIDER, oauthAccountFailover: { enabled: true, strategy: "round-robin" } } },
    } as unknown as OcxConfig;
    const picks: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const pick = preferredInitialAccount(rrConfig, "xai") ?? a;
      picks.push(pick);
      noteGenericPoolSelection(rrConfig, "xai", pick);
    }
    expect(new Set(picks)).toEqual(new Set([a, b]));

    // sticky-cache keeps the active healthy account pinned until cooled, then rotates on 429.
    const stickyConfig = {
      providers: { xai: { ...OAUTH_PROVIDER, oauthAccountFailover: { enabled: true, strategy: "sticky-cache" } } },
    } as unknown as OcxConfig;
    expect(preferredInitialAccount(stickyConfig, "xai")).toBeNull();
    const rotated = rotateGenericOAuthAccountOn429(stickyConfig, "xai", a, "60");
    expect(rotated).toBe(b);
    expect(preferredInitialAccount(stickyConfig, "xai")).toBe(b);
  });

  test("circuit state derivation and aggregation classify closed, half-open, and open accurately", () => {
    const now = 1_800_000_000_000;
    expect(deriveAccountCircuitState({ now })).toBe("closed");
    expect(deriveAccountCircuitState({ cooldownUntilMs: now + 30_000, now })).toBe("open");
    expect(deriveAccountCircuitState({ cooldownUntilMs: now - 1, softAvoidUntilMs: now + 10_000, now })).toBe("half-open");
    expect(aggregateProviderCircuitState([])).toBe("closed");
    expect(aggregateProviderCircuitState(["closed", "closed"])).toBe("closed");
    expect(aggregateProviderCircuitState(["open", "closed"])).toBe("half-open");
    expect(aggregateProviderCircuitState(["open", "open"])).toBe("open");
  });

  test("/api/pool/settings supports api-key strategy + cacheAffinity and exposes live circuitState", async () => {
    saveConfig({
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "deepseek",
      providers: {
        deepseek: {
          adapter: "openai-chat",
          baseUrl: "https://api.deepseek.com/v1",
          apiKey: "sk-key-one-12345678",
          apiKeyPool: [
            { id: "k1", key: "sk-key-one-12345678", label: "Primary" },
            { id: "k2", key: "sk-key-two-87654321", label: "Backup" },
          ],
        },
      },
    } as OcxConfig);

    const server = startServer(0);
    try {
      const read0 = await fetch(new URL("/api/pool/settings?provider=deepseek", server.url));
      expect(read0.status).toBe(200);
      expect(await read0.json()).toMatchObject({
        provider: "deepseek",
        kind: "api-key",
        supported: ["strategy", "cacheAffinity"],
        enabled: null,
        enabledEffective: true,
        strategy: null,
        cacheAffinity: "auto",
        circuitState: "closed",
        accountCircuitStates: { k1: "closed", k2: "closed" },
        inert: false,
      });

      const writeFillFirst = await fetch(new URL("/api/pool/settings", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "deepseek", strategy: "fill-first" }),
      });
      expect(writeFillFirst.status).toBe(200);
      expect(await writeFillFirst.json()).toMatchObject({ provider: "deepseek", kind: "api-key", strategy: "fill-first" });
      expect(loadConfig().providers.deepseek?.apiKeyPoolStrategy).toBe("fill-first");

      const write = await fetch(new URL("/api/pool/settings", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "deepseek", strategy: "round-robin", cacheAffinity: "session" }),
      });
      expect(write.status).toBe(200);
      expect(await write.json()).toMatchObject({
        provider: "deepseek",
        kind: "api-key",
        strategy: "round-robin",
        cacheAffinity: "session",
      });
      expect(loadConfig().providers.deepseek?.apiKeyPoolStrategy).toBe("round-robin");
      expect(loadConfig().providers.deepseek?.cacheAffinity).toBe("session");

      // Clearing strategy back to null disables proactive selection honestly.
      const clearStrategy = await fetch(new URL("/api/pool/settings", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "deepseek", strategy: null }),
      });
      expect(clearStrategy.status).toBe(200);
      expect(await clearStrategy.json()).toMatchObject({ provider: "deepseek", kind: "api-key", strategy: null });
      expect(loadConfig().providers.deepseek?.apiKeyPoolStrategy).toBeUndefined();

      // Invalid fields for api-key pool return 400.
      const badStrategy = await fetch(new URL("/api/pool/settings", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "deepseek", strategy: "reset-first" }),
      });
      expect(badStrategy.status).toBe(400);
      const badAffinity = await fetch(new URL("/api/pool/settings", server.url), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "deepseek", cacheAffinity: "forever" }),
      });
      expect(badAffinity.status).toBe(400);

      // Live key cooldown transitions circuitState: 1 of 2 cooled -> half-open, 2 of 2 cooled -> open.
      setKeyCooldown("deepseek", "k1", Date.now() + 60_000);
      const half = await (await fetch(new URL("/api/pool/settings?provider=deepseek", server.url))).json() as Record<string, unknown>;
      expect(half.circuitState).toBe("half-open");
      expect(half.accountCircuitStates).toEqual({ k1: "open", k2: "closed" });

      const keysResp = await (await fetch(new URL("/api/providers/keys?name=deepseek", server.url))).json() as {
        keys: Array<{ id: string; circuitState?: string; cooldownUntil?: number }>;
      };
      expect(keysResp.keys.find(k => k.id === "k1")?.circuitState).toBe("open");
      expect(keysResp.keys.find(k => k.id === "k2")?.circuitState).toBe("closed");

      setKeyCooldown("deepseek", "k2", Date.now() + 60_000);
      const open = await (await fetch(new URL("/api/pool/settings?provider=deepseek", server.url))).json() as Record<string, unknown>;
      expect(open.circuitState).toBe("open");
    } finally {
      await server.stop(true);
    }
  });

  test.each([["xai", "open"], ["google-antigravity", "half-open"]])("reauth does not hide a %s circuit hold", async (provider, expected) => {
    const cfg = provider === "xai" ? OAUTH_PROVIDER : { ...OAUTH_PROVIDER, adapter: "google", baseUrl: "https://daily-cloudcode-pa.googleapis.com" };
    saveConfig({ port: 0, hostname: "127.0.0.1", defaultProvider: provider, providers: {
      [provider]: { ...cfg, oauthAccountFailover: { enabled: true, strategy: "round-robin" } },
    } } as OcxConfig);
    for (const id of ["one", "two"]) await saveCredential(provider, {
      access: id, refresh: id, expires: Date.now() + 3_600_000, accountId: id,
    } as never, { addAccount: true });
    const [a, b] = getAccountSet(provider)!.accounts.map(row => row.id) as [string, string];
    await setActiveAccount(provider, a);
    expect(rotateGenericOAuthAccountOn429(loadConfig(), provider, a, "120", Date.now(),
      provider === "xai" ? undefined : "gemini-3.8-flash")).toBe(b);
    await markAccountNeedsReauth(provider, a, true);
    const server = startServer(0);
    try {
      const response = await fetch(new URL("/api/oauth/accounts?provider=" + provider, server.url),
        { headers: { "X-OpenCodex-Pool-Circuits": "1" } });
      const { accounts, pool } = await response.json() as { accounts: Array<{ id: string }>; pool: unknown };
      expect(pool).toEqual({ provider, kind: "generic", circuitState: "closed", accountCircuitStates: { [b]: "closed" } });
      expect(accounts.find(row => row.id === a)).toMatchObject({ circuitState: expected, health: { status: "reauth_required" } });
    } finally { await server.stop(true); }
  });

  test("POST /api/oauth/accounts/clear-cooldown clears Generic OAuth cooldowns and updates circuitState", async () => {
    saveConfig({
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "xai",
      providers: {
        xai: { ...OAUTH_PROVIDER, oauthAccountFailover: { enabled: true, strategy: "round-robin" } },
      },
    } as OcxConfig);

    await saveCredential("xai", { access: "tok-a", refresh: "ref-a", expires: Date.now() + 3_600_000, accountId: "acct-a" } as never, { addAccount: true });
    await saveCredential("xai", { access: "tok-b", refresh: "ref-b", expires: Date.now() + 3_600_000, accountId: "acct-b" } as never, { addAccount: true });
    const [a, b] = getAccountSet("xai")!.accounts.map(row => row.id) as [string, string];
    await setActiveAccount("xai", a);

    // Trigger a live 429 cooldown on account `a`.
    expect(rotateGenericOAuthAccountOn429(loadConfig(), "xai", a, "120")).toBe(b);
    expect(genericAccountCooldownUntil("xai", a)).not.toBeNull();

    const server = startServer(0);
    try {
      const before = await (await fetch(new URL("/api/pool/settings?provider=xai", server.url))).json() as Record<string, unknown>;
      expect(before.circuitState).toBe("half-open");
      expect(before.accountCircuitStates).toEqual({ [a]: "open", [b]: "closed" });

      const rosterUrl = new URL("/api/oauth/accounts?provider=xai", server.url);
      const opted = await fetch(rosterUrl, { headers: { "X-OpenCodex-Pool-Circuits": "1" } });
      expect((await opted.json()).pool).toEqual({ provider: "xai", kind: "generic",
        circuitState: before.circuitState, accountCircuitStates: before.accountCircuitStates });
      const accountsBefore = await (await fetch(rosterUrl)).json() as {
        accounts: Array<{ id: string; circuitState?: string; health?: { status: string } }>;
      };
      expect(accountsBefore).not.toHaveProperty("pool");
      expect(accountsBefore.accounts.find(row => row.id === a)).toMatchObject({
        circuitState: "open",
        health: { status: "cooldown" },
      });

      const clearRes = await fetch(new URL("/api/oauth/accounts/clear-cooldown", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "xai", accountId: a }),
      });
      expect(clearRes.status).toBe(200);
      expect(await clearRes.json()).toEqual({ ok: true, cleared: true });
      expect(genericAccountCooldownUntil("xai", a)).toBeNull();
      expect(clearGenericAccountCooldown("xai", a)).toBe(false);

      const after = await (await fetch(new URL("/api/pool/settings?provider=xai", server.url))).json() as Record<string, unknown>;
      expect(after.circuitState).toBe("closed");
      expect(after.accountCircuitStates).toEqual({ [a]: "closed", [b]: "closed" });
    } finally {
      await server.stop(true);
    }
  });

  test("family-scoped Antigravity cooldown surfaces as half-open circuitState and is lifted by clear-cooldown", async () => {
    saveConfig({
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "google-antigravity",
      providers: {
        "google-antigravity": {
          adapter: "google",
          baseUrl: "https://daily-cloudcode-pa.googleapis.com",
          authMode: "oauth",
          oauthAccountFailover: { enabled: true, strategy: "round-robin" },
        },
      },
    } as OcxConfig);

    await saveCredential("google-antigravity", { access: "tok-a", refresh: "ref-a", expires: Date.now() + 3_600_000, accountId: "ag-a" } as never, { addAccount: true });
    await saveCredential("google-antigravity", { access: "tok-b", refresh: "ref-b", expires: Date.now() + 3_600_000, accountId: "ag-b" } as never, { addAccount: true });
    const [a, b] = getAccountSet("google-antigravity")!.accounts.map(row => row.id) as [string, string];
    await setActiveAccount("google-antigravity", a);

    // Record a Gemini-family cooldown on account `a`.
    expect(rotateGenericOAuthAccountOn429(loadConfig(), "google-antigravity", a, "120", Date.now(), "gemini-3.8-flash")).toBe(b);

    const server = startServer(0);
    try {
      const before = await (await fetch(new URL("/api/pool/settings?provider=google-antigravity", server.url))).json() as Record<string, unknown>;
      expect(before.circuitState).toBe("half-open");
      expect(before.accountCircuitStates).toEqual({ [a]: "half-open", [b]: "closed" });

      const accountsBefore = await (await fetch(new URL("/api/oauth/accounts?provider=google-antigravity", server.url))).json() as {
        accounts: Array<{ id: string; circuitState?: string; health?: { status: string; scope?: string } }>;
      };
      expect(accountsBefore.accounts.find(row => row.id === a)).toMatchObject({
        circuitState: "half-open",
        health: { status: "cooldown", scope: "family" },
      });
      expect(accountsBefore.accounts.find(row => row.id === b)).toMatchObject({
        circuitState: "closed",
        health: { status: "healthy" },
      });

      const clearRes = await fetch(new URL("/api/oauth/accounts/clear-cooldown", server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "google-antigravity", accountId: a }),
      });
      expect(clearRes.status).toBe(200);
      expect(await clearRes.json()).toEqual({ ok: true, cleared: true });

      const after = await (await fetch(new URL("/api/pool/settings?provider=google-antigravity", server.url))).json() as Record<string, unknown>;
      expect(after.circuitState).toBe("closed");
      expect(after.accountCircuitStates).toEqual({ [a]: "closed", [b]: "closed" });
    } finally {
      await server.stop(true);
    }
  });

  test("rejects single-account ACP, subscription-CLI, keyless keyOptional, and loopback local providers from api-key pools", async () => {
    const excludedProviders: Record<string, OcxProviderConfig> = {
      "antigravity-acp": { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp", authMode: "key", keyOptional: true },
      "agy-acp": { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp", authMode: "key", keyOptional: true },
      "cursor-acp": { adapter: "cursor-acp", baseUrl: "https://cursor.com/cli", authMode: "key", keyOptional: true },
      "mistral-vibe-acp": { adapter: "vibe-acp", baseUrl: "https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides", authMode: "key", keyOptional: true },
      "vibe-acp": { adapter: "vibe-acp", baseUrl: "https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides", authMode: "key", keyOptional: true },
      "claude-cli": { adapter: "claude-cli", baseUrl: "https://api.anthropic.com", authMode: "key", keyOptional: true },
      "step-cli": { adapter: "step-cli", baseUrl: "https://api.stepfun.com/step_plan", authMode: "key", keyOptional: true },
      "mimo-free": { adapter: "mimo-free", baseUrl: "https://api.xiaomimimo.com/api/free-ai/openai/chat", authMode: "key", keyOptional: true },
      "litellm-keyless": { adapter: "openai-chat", baseUrl: "https://litellm.example.test/v1", authMode: "key", keyOptional: true },
      ollama: { adapter: "openai-chat", baseUrl: "http://localhost:11434/v1", authMode: "local" },
      "local-loopback": { adapter: "openai-chat", baseUrl: "http://127.0.0.1:8080/v1", authMode: "key", apiKey: "test-local-key" },
    };

    const config = {
      port: 0,
      hostname: "127.0.0.1",
      defaultProvider: "claude-cli",
      providers: excludedProviders,
    } as OcxConfig;
    saveConfig(config);

    for (const [name, prov] of Object.entries(excludedProviders)) {
      expect(isApiKeyPoolProvider(name, prov), `${name} must not be an api-key pool`).toBe(false);
      expect(poolSettingsCapability(name, prov), `${name} must have null pool capability`).toBeNull();
      expect(nonCodexLivePoolHealthEvidence(config, name), `${name} must emit no live pool evidence`).toBeUndefined();
    }

    const server = startServer(0);
    try {
      for (const name of Object.keys(excludedProviders)) {
        const res = await fetch(new URL(`/api/pool/settings?provider=${encodeURIComponent(name)}`, server.url));
        expect(res.status, `/api/pool/settings?provider=${name} should be 400`).toBe(400);
      }
    } finally {
      await server.stop(true);
    }
  });
});
