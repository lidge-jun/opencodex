import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { resolveCodexAuthContext, type ResolveCodexAuthContextOptions } from "../../src/codex/auth-context";
import {
  MAIN_CODEX_ACCOUNT_ID,
  MainAccountTokenRefreshError,
  MainAuthJsonChangedDuringRefreshError,
} from "../../src/codex/main-account";
import { resolveAdmittedCodexModelEntitlements } from "../../src/codex/model-entitlement-admission";
import {
  ensureCodexEntitlementFreshness,
  resetCodexModelEntitlementCacheForTests,
  resolveCodexModelEntitlements,
  type CodexModelEntitlementResolveOptions,
} from "../../src/codex/model-entitlements";
import { clearAccountQuota, setAccountQuotaFromParsed } from "../../src/codex/quota";
import type { OcxConfig } from "../../src/types";
import { NativeProfileError } from "../../src/codex/native-profile-types";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import { installIsolatedCodexHome } from "../helpers/isolated-codex-home";
import { createTempHome } from "../helpers/temp-home";

const emptySnapshot = {
  modelsByAccount: new Map<string, ReadonlySet<string>>(),
  clientVersionByAccount: new Map<string, string>(),
  confirmedAccountIds: new Set<string>(),
  credentialIdentities: new Map<string, string>(),
};

describe("Codex model entitlement admission", () => {
  test("Ultra Fast routes to a granted Pool account after a stored main refresh fails, unless cancelled", async () => {
    const home = createTempHome("ocx-ultrafast-main-refresh-");
    const modelId = "gpt-6.2-astra";
    const poolId = "pool-entitlement-b";
    const config = {
      port: 10100, defaultProvider: "openai", providers: {},
      codexAccounts: [{ id: poolId, email: "pool-b@example.test", isMain: false }],
    };
    const controller = new AbortController();
    const refreshFailure = new Error("main refresh unavailable");
    const rosterAccounts: Array<string | null> = [];
    try {
      mkdirSync(home.codexHome);
      writeFileSync(join(home.codexHome, "auth.json"), JSON.stringify({ tokens: {
        access_token: fakeChatGptJwt({ exp: 1 }), refresh_token: "refresh-main", account_id: "main-account",
      } }));
      saveCodexAccountCredential(poolId, {
        accessToken: "pool-b-token", refreshToken: "pool-b-refresh",
        expiresAt: Date.now() + 3_600_000, chatgptAccountId: "pool-b-account",
      });
      bindStoredCodexPoolRoutingForTests();
      let refreshAttempts = 0;
      const options: ResolveCodexAuthContextOptions = {
        modelId, serviceTier: "ultrafast", signal: controller.signal,
        nativeMainRefreshDependencies: { refreshToken: async () => {
          refreshAttempts++;
          throw refreshFailure;
        } },
        resolveCodexModelEntitlements: (cfg, opts) => resolveCodexModelEntitlements(cfg, {
          ...opts, clientVersion: "0.146.0",
          fetcher: (async (_input, init) => {
            rosterAccounts.push(new Headers(init?.headers).get("chatgpt-account-id"));
            return Response.json({ models: [{ slug: modelId, supported_in_api: true, service_tiers: [{ id: "ultrafast" }] }] });
          }) as typeof fetch,
        }),
      };
      await expect(resolveCodexAuthContext(new Headers(), config, "pool", options))
        .resolves.toMatchObject({ kind: "pool", accountId: poolId });
      expect(refreshAttempts).toBe(1);
      expect(rosterAccounts).toEqual(["pool-b-account"]);
      await expect(resolveCodexAuthContext(new Headers(), { ...config, codexAccounts: [] }, "pool", options))
        .rejects.toThrow(/Ultra Fast/);

      // A new login: the refresh token above ended with an unknown outcome and is never sent again.
      writeFileSync(join(home.codexHome, "auth.json"), JSON.stringify({ tokens: {
        access_token: fakeChatGptJwt({ exp: 1 }), refresh_token: "refresh-main-2", account_id: "main-account",
      } }));
      const cancellation = new Error("turn cancelled");
      await expect(resolveCodexAuthContext(new Headers(), config, "pool", {
        ...options,
        nativeMainRefreshDependencies: { refreshToken: async () => {
          controller.abort(cancellation);
          throw refreshFailure;
        } },
      })).rejects.toBe(cancellation);
    } finally {
      resetCodexModelEntitlementCacheForTests();
      await home.removeAfterBackgroundWork();
    }
  });

  test("excludes native main before credential discovery when lifecycle admission is blocked", async () => {
    let received: CodexModelEntitlementResolveOptions | undefined;

    await resolveAdmittedCodexModelEntitlements({ codexAccounts: [] }, {}, {
      acquireNativeMain: () => null,
      resolve: async (_config, options) => {
        received = options;
        return emptySnapshot;
      },
    });

    expect(received?.excludeAccountIds?.has(MAIN_CODEX_ACCOUNT_ID)).toBe(true);
  });

  test("holds the lifecycle lease through credential discovery", async () => {
    const events: string[] = [];
    let released = false;

    await resolveAdmittedCodexModelEntitlements({ codexAccounts: [] }, {}, {
      acquireNativeMain: () => ({ release: () => {
        released = true;
        events.push("lifecycle-release");
      } }),
      resolve: async () => {
        expect(released).toBe(false);
        events.push("credential-discovery");
        return emptySnapshot;
      },
    });

    expect(events).toEqual([
      "credential-discovery",
      "lifecycle-release",
    ]);
  });

  test("falls back to Pool-only discovery when the credential claim is refused", async () => {
    const exclusions: boolean[] = [];
    let calls = 0;

    await resolveAdmittedCodexModelEntitlements({ codexAccounts: [] }, {}, {
      acquireNativeMain: () => ({ release: () => undefined }),
      resolve: async (_config, options) => {
        calls += 1;
        if (calls === 1) {
          throw new NativeProfileError("NATIVE_MAIN_CLAIM_BUSY", "busy", 503, true);
        }
        exclusions.push(options.excludeAccountIds?.has(MAIN_CODEX_ACCOUNT_ID) === true);
        return emptySnapshot;
      },
    });

    expect(exclusions).toEqual([true]);
  });

  test("releases the lifecycle lease before the Pool-only retry", async () => {
    let released = false;
    const releasedAtRetry: boolean[] = [];
    let calls = 0;

    await resolveAdmittedCodexModelEntitlements({ codexAccounts: [] }, {}, {
      acquireNativeMain: () => ({ release: () => {
        released = true;
      } }),
      resolve: async (_config, options) => {
        calls += 1;
        if (calls === 1) {
          throw new NativeProfileError("NATIVE_MAIN_CLAIM_BUSY", "busy", 503, true);
        }
        releasedAtRetry.push(released);
        return emptySnapshot;
      },
    });

    expect(releasedAtRetry).toEqual([true]);
  });

  test("lets the credential phase release the lease before upstream work", async () => {
    const events: string[] = [];

    await resolveAdmittedCodexModelEntitlements({ codexAccounts: [] }, {}, {
      acquireNativeMain: () => ({ release: () => {
        events.push("lifecycle-release");
      } }),
      resolve: async (_config, options) => {
        events.push("credential-discovery");
        options.releaseNativeMainCredentialLease?.();
        events.push("upstream-request");
        return emptySnapshot;
      },
    });

    expect(events).toEqual([
      "credential-discovery",
      "lifecycle-release",
      "upstream-request",
    ]);
  });

  test("a foreign credential owner or a failed grant still resolves the Pool", async () => {
    for (const makeError of [
      () => new MainAuthJsonChangedDuringRefreshError(),
      () => new MainAccountTokenRefreshError("reauth"),
      () => new NativeProfileError("NATIVE_MAIN_CLAIM_BUSY", "busy", 503, true),
      () => new NativeProfileError("NATIVE_MAIN_CLAIM_UNAVAILABLE", "unavailable", 503, true),
    ]) {
      const exclusions: boolean[] = [];
      let calls = 0;

      await resolveAdmittedCodexModelEntitlements({ codexAccounts: [] }, {}, {
        acquireNativeMain: () => ({ release: () => undefined }),
        resolve: async (_config, options) => {
          calls += 1;
          if (calls === 1) throw makeError();
          exclusions.push(options.excludeAccountIds?.has(MAIN_CODEX_ACCOUNT_ID) === true);
          return emptySnapshot;
        },
      });

      expect(exclusions).toEqual([true]);
    }
  });

  test("propagates failures that are not credential-ownership errors", async () => {
    const failure = new Error("upstream exploded");

    await expect(resolveAdmittedCodexModelEntitlements({ codexAccounts: [] }, {}, {
      acquireNativeMain: () => ({ release: () => undefined }),
      resolve: async () => {
        throw failure;
      },
    })).rejects.toBe(failure);
  });

  test("propagates native profile errors that are not claim-ownership failures", async () => {
    for (const code of ["INTERNAL_ERROR", "VAULT_INVALID", "MAIN_REQUESTS_ACTIVE"] as const) {
      let calls = 0;
      const failure = new NativeProfileError(code, "not a credential-ownership failure");

      await expect(resolveAdmittedCodexModelEntitlements({ codexAccounts: [] }, {}, {
        acquireNativeMain: () => ({ release: () => undefined }),
        resolve: async () => {
          calls += 1;
          throw failure;
        },
      })).rejects.toBe(failure);
      expect(calls).toBe(1);
    }
  });

  test("skips the fences for a caller-supplied roster or an already-excluded main", async () => {
    let leaseAttempts = 0;
    const seen: CodexModelEntitlementResolveOptions[] = [];
    const deps = {
      acquireNativeMain: () => {
        leaseAttempts += 1;
        return null;
      },
      resolve: async (_config: unknown, options: CodexModelEntitlementResolveOptions) => {
        seen.push(options);
        return emptySnapshot;
      },
    };

    await resolveAdmittedCodexModelEntitlements({ codexAccounts: [] }, { credentials: [] }, deps);
    await resolveAdmittedCodexModelEntitlements(
      { codexAccounts: [] },
      { excludeAccountIds: new Set([MAIN_CODEX_ACCOUNT_ID]) },
      deps,
    );

    expect(leaseAttempts).toBe(0);
    expect(seen[0]?.credentials).toEqual([]);
    expect(seen[1]?.excludeAccountIds?.has(MAIN_CODEX_ACCOUNT_ID)).toBe(true);
  });
});

describe("entitlement freshness admission", () => {
  let home: ReturnType<typeof installIsolatedCodexHome>;

  beforeEach(() => {
    home = installIsolatedCodexHome("ocx-entitlement-admission-");
  });

  afterEach(() => {
    home.restore();
    resetCodexModelEntitlementCacheForTests();
  });

  test("a denied native-main admission drops main from the refresh workset", async () => {
    const snapshots: string[] = [];

    await ensureCodexEntitlementFreshness(
      { codexAccounts: [{ id: "pool-fenced", email: "pool-fenced@example.test", isMain: false }] },
      {
        clientVersion: "0.146.0",
        waitMs: 1_000,
        credentialSnapshot: async accountId => {
          snapshots.push(accountId);
          return null;
        },
        nativeMainCredentialAdmission: async operation => operation(new Set([MAIN_CODEX_ACCOUNT_ID])),
      },
    );

    expect(snapshots).toContain("pool-fenced");
    expect(snapshots).not.toContain(MAIN_CODEX_ACCOUNT_ID);
  });

  test("scoped roster refresh skips main and paused accounts before scheduling any credential reads", async () => {
    const reads: string[] = [];
    const accounts = ["active", "paused"].map(id => ({ id, email: `${id}@example.test`, isMain: false }));
    await ensureCodexEntitlementFreshness({ codexAccounts: accounts }, {
      clientVersion: "0.146.0", waitMs: 1_000,
      excludeAccountIds: new Set([MAIN_CODEX_ACCOUNT_ID, "paused"]),
      credentialSnapshot: async id => { reads.push(id); return null; },
      nativeMainCredentialAdmission: async () => { throw new Error("unexpected main admission"); },
    });
    expect(reads).toEqual(["active"]);
  });

  test("an admitted freshness refresh snapshots main inside the claim", async () => {
    const events: string[] = [];

    await ensureCodexEntitlementFreshness({ codexAccounts: [] }, {
      clientVersion: "0.146.0",
      waitMs: 1_000,
      credentialSnapshot: async accountId => {
        events.push(`snapshot:${accountId}`);
        return null;
      },
      nativeMainCredentialAdmission: async operation => {
        events.push("admission-enter");
        const result = await operation(new Set());
        events.push("admission-exit");
        return result;
      },
    });

    const enteredAt = events.indexOf("admission-enter");
    const mainSnapshotAt = events.indexOf(`snapshot:${MAIN_CODEX_ACCOUNT_ID}`);
    const exitedAt = events.indexOf("admission-exit");
    expect(enteredAt).toBeGreaterThanOrEqual(0);
    expect(mainSnapshotAt).toBeGreaterThan(enteredAt);
    expect(exitedAt).toBeGreaterThan(mainSnapshotAt);
  });

  test("releases the native-main lease before roster fetches", async () => {
    const events: string[] = [];

    await ensureCodexEntitlementFreshness({ codexAccounts: [] }, {
      clientVersion: "0.146.0",
      waitMs: 1_000,
      credentialSnapshot: async accountId => ({
        accountId,
        accessToken: "token",
        chatgptAccountId: "acct",
        credentialIdentity: `test:${accountId}`,
      }),
      fetcher: async () => {
        events.push("roster-fetch");
        return new Response(JSON.stringify({ models: ["gpt-5"] }), { status: 200 });
      },
      nativeMainCredentialAdmission: async operation => operation(new Set(), () => {
        events.push("lease-release");
      }),
    });

    const releasedAt = events.indexOf("lease-release");
    const fetchedAt = events.indexOf("roster-fetch");
    expect(releasedAt).toBeGreaterThanOrEqual(0);
    expect(fetchedAt).toBeGreaterThan(releasedAt);
  });

  test("forwards the caller signal into entitlement resolution", async () => {
    // A cancelled data-plane request (/v1/models) must fence its own credential
    // refresh: the signal has to reach resolveCodexModelEntitlements, which hands
    // it to the native-main token refresh and the roster phase.
    const controller = new AbortController();
    let received: CodexModelEntitlementResolveOptions | undefined;

    await resolveAdmittedCodexModelEntitlements(
      { codexAccounts: [] },
      { clientVersion: null, signal: controller.signal, credentials: [] },
      {
        resolve: async (_config, options) => {
          received = options;
          return emptySnapshot;
        },
      },
    );

    expect(received?.signal).toBe(controller.signal);
  });
});

describe("Ultra Fast Pool eligibility", () => {
  let home: ReturnType<typeof createTempHome>;

  beforeEach(() => {
    home = createTempHome("ocx-ultrafast-pool-");
    bindStoredCodexPoolRoutingForTests();
    clearAccountQuota();
  });

  afterEach(async () => {
    clearAccountQuota();
    await home.removeAfterBackgroundWork();
  });

  function poolConfig(ids: string[]): OcxConfig {
    for (const id of ids) {
      saveCodexAccountCredential(id, {
        accessToken: `${id}-token`, refreshToken: `${id}-refresh`,
        expiresAt: Date.now() + 60 * 60_000, chatgptAccountId: `${id}-account`,
      });
    }
    return {
      port: 10100, defaultProvider: "openai", providers: {}, activeCodexAccountId: ids[0],
      codexAccounts: ids.map(id => ({ id, email: `${id}@example.test`, isMain: false })),
    };
  }

  test("caller-owned main requires its own Ultra Fast roster grant in pool, fixed and pinned selection", async () => {
    const modelId = "gpt-6.2-astra";
    const cfg = poolConfig([]);
    const headers = new Headers({ authorization: "Bearer caller-tier-token", "chatgpt-account-id": "caller-workspace" });
    const originalFetch = globalThis.fetch;
    let granted = true;
    const observed: string[] = [];
    globalThis.fetch = (async (_input, init) => {
      observed.push(new Headers(init?.headers).get("authorization") ?? "");
      return Response.json({ models: [{ slug: modelId, supported_in_api: true,
        service_tiers: granted ? [{ id: "ultrafast" }] : [] }] });
    }) as typeof fetch;
    const options = { modelId, serviceTier: "ultrafast", requestScopedMainCredential: true,
      primeCodexPoolQuotas: async () => {} };
    try {
      await expect(resolveCodexAuthContext(headers, cfg, "pool", options)).resolves.toMatchObject({ kind: "main" });
      await expect(resolveCodexAuthContext(headers, cfg, "pool", { ...options, accountId: MAIN_CODEX_ACCOUNT_ID }))
        .resolves.toMatchObject({ kind: "main" });
      cfg.activeCodexAccountPinned = MAIN_CODEX_ACCOUNT_ID;
      await expect(resolveCodexAuthContext(headers, cfg, "pool", options)).resolves.toMatchObject({ kind: "main" });
      expect(observed.length).toBeGreaterThan(0);
      expect(observed.every(value => value === "Bearer caller-tier-token")).toBe(true);
      granted = false;
      resetCodexModelEntitlementCacheForTests();
      for (const selection of [options, { ...options, accountId: MAIN_CODEX_ACCOUNT_ID }]) {
        await expect(resolveCodexAuthContext(headers, cfg, "pool", selection)).rejects.toThrow(/Ultra Fast/);
      }
    } finally {
      globalThis.fetch = originalFetch;
      resetCodexModelEntitlementCacheForTests();
    }
  });

  test("Ultra Fast pool excludes an active account outside the tier allowlist", async () => {
    const cfg = poolConfig(["pool-a"]);
    cfg.ultraFastAccountIds = [];
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool", {
      modelId: "gpt-6.2-astra", serviceTier: "ultrafast",
    })).rejects.toThrow(/roster grant.*ultraFastAccountIds.*exhausted usage windows/);
  });

  test("Ultra Fast requires a confirmed model grant and skips an exhausted pinned account", async () => {
    const modelId = "gpt-6.2-astra";
    const ids = ["pool-a", "pool-b"];
    const cfg = poolConfig(ids);
    cfg.activeCodexAccountPinned = "pool-a";
    const modelsByAccount = new Map(ids.map(id => [id, new Set([modelId])]));
    const ultraFastModelsByAccount = new Map(modelsByAccount);
    const options = {
      modelId, serviceTier: "ultrafast",
      primeCodexPoolQuotas: async () => {},
      resolveCodexModelEntitlements: async () => ({
        modelsByAccount, ultraFastModelsByAccount, confirmedAccountIds: new Set(ids),
        credentialIdentities: new Map<string, string>(), clientVersionByAccount: new Map<string, string>(),
      }),
    };
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 100, weeklyResetAt: Date.now() + 60_000 });
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool", options))
      .resolves.toMatchObject({ accountId: "pool-b" });
    cfg.ultraFastAccountIds = ["pool-a"];
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool", options)).rejects.toThrow(/Ultra Fast/);
    cfg.ultraFastAccountIds = ["pool-b"];
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool", options))
      .resolves.toMatchObject({ accountId: "pool-b" });
    ultraFastModelsByAccount.delete("pool-b");
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool", options)).rejects.toThrow(/Ultra Fast/);
  });
});
