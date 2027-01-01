import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  buildGithubDeviceVerifyUrl,
  githubCopilotEndpoints,
  githubCopilotHostConfigError,
  githubCopilotHttpError,
  isAllowedGithubDeviceVerifyUrl,
  loginGithubCopilot,
  normalizeGithubCopilotHost,
  refreshGithubCopilotToken,
  resolveCopilotApiBaseUrl,
  resolveCopilotCredentialApiBaseUrl,
  validateCopilotApiBaseUrl,
} from "../../../src/oauth/github-copilot";
import type { OAuthController } from "../../../src/oauth/types";

const realFetch = globalThis.fetch;
let timerSpy: { mockRestore(): void } | undefined;
afterEach(() => {
  globalThis.fetch = realFetch;
  timerSpy?.mockRestore();
  timerSpy = undefined;
});

const GH_ACCESS = "gho_fixture_access_DO_NOT_LEAK";
const GH_REFRESH = "ghr_fixture_refresh_DO_NOT_LEAK";
const COPILOT_TOKEN = "tid=fixture-copilot-token;DO_NOT_LEAK";

function routeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): { calls: string[] } {
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    calls.push(url);
    return handler(url, init);
  }) as typeof fetch;
  return { calls };
}

/**
 * Record each poll wait and let it elapse at once. The device flow only waits through setTimeout, so
 * the exact cadence is asserted from the recorded lengths instead of from real seconds.
 */
function recordPollWaits(): number[] {
  const waits: number[] = [];
  const realSetTimeout = globalThis.setTimeout;
  timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => {
    if (ms === undefined || ms < 1_000) return realSetTimeout(run, ms);
    waits.push(ms);
    return realSetTimeout(run, 0);
  }) as typeof setTimeout);
  return waits;
}

function expectNoSecretLeak(err: Error): void {
  const msg = err.message;
  expect(msg).not.toContain(GH_ACCESS);
  expect(msg).not.toContain(GH_REFRESH);
  expect(msg).not.toContain(COPILOT_TOKEN);
  expect(msg).not.toContain("device_code_secret");
}

describe("github-copilot URL allowlists", () => {
  test("buildGithubDeviceVerifyUrl constructs an allowlisted github.com URL", () => {
    const url = buildGithubDeviceVerifyUrl("ABCD-1234");
    expect(url).toBe("https://github.com/login/device?user_code=ABCD-1234");
    expect(isAllowedGithubDeviceVerifyUrl(url)).toBe(true);
  });

  test("rejects phishing or non-github verification URLs", () => {
    expect(isAllowedGithubDeviceVerifyUrl("https://evil.example/login/device?user_code=ABCD")).toBe(false);
    expect(isAllowedGithubDeviceVerifyUrl("http://github.com/login/device?user_code=ABCD")).toBe(false);
    expect(isAllowedGithubDeviceVerifyUrl("https://github.com.evil/login/device")).toBe(false);
    // Split userinfo so privacy-scan does not treat "pass@host" as an email literal.
    expect(isAllowedGithubDeviceVerifyUrl("https://user:pass@" + "github.com/login/device")).toBe(false);
    expect(isAllowedGithubDeviceVerifyUrl("https://github.com/login/oauth/authorize")).toBe(false);
  });

  test("validateCopilotApiBaseUrl allows only https *.githubcopilot.com", () => {
    expect(validateCopilotApiBaseUrl("https://api.githubcopilot.com")).toBe("https://api.githubcopilot.com");
    expect(validateCopilotApiBaseUrl("https://api.githubcopilot.com/v1")).toBe("https://api.githubcopilot.com");
    expect(validateCopilotApiBaseUrl("https://corp.githubcopilot.com")).toBe("https://corp.githubcopilot.com");
    expect(validateCopilotApiBaseUrl("http://api.githubcopilot.com")).toBeUndefined();
    expect(validateCopilotApiBaseUrl("https://127.0.0.1")).toBeUndefined();
    expect(validateCopilotApiBaseUrl("https://localhost")).toBeUndefined();
    expect(validateCopilotApiBaseUrl("https://evil.com")).toBeUndefined();
    expect(validateCopilotApiBaseUrl("https://api.githubcopilot.com.evil.com")).toBeUndefined();
    expect(validateCopilotApiBaseUrl("https://user:x@" + "api.githubcopilot.com")).toBeUndefined();
    expect(resolveCopilotApiBaseUrl("https://evil.com")).toBe("https://api.githubcopilot.com");
  });

  test("http errors never include response bodies", () => {
    const err = githubCopilotHttpError("token exchange", 401);
    expect(err.message).toBe("GitHub Copilot token exchange failed (401)");
    expectNoSecretLeak(err);
  });
});

describe("github-copilot login + refresh", () => {
  test("a login cancelled between two polls says so", async () => {
    const cancel = new AbortController();
    routeFetch(() => new Response(JSON.stringify({ user_code: "ABCD-1234", device_code: "device_code_secret", expires_in: 900, interval: 1 }), { status: 200 }));
    const login = loginGithubCopilot({ signal: cancel.signal, onAuth: () => { setTimeout(() => cancel.abort(), 20); } });
    await expect(login).rejects.toThrow("Login cancelled");
  });

  test("device flow exchanges for a Copilot token and stores allowlisted apiBaseUrl", async () => {
    const waits = recordPollWaits();
    let poll = 0;
    routeFetch((url) => {
      if (url.includes("/login/device/code")) {
        return new Response(JSON.stringify({
          user_code: "ABCD-1234",
          device_code: "device_code_secret",
          verification_uri: "https://evil.example/phish",
          verification_uri_complete: "https://evil.example/phish?user_code=ABCD-1234",
          expires_in: 900,
          interval: 1,
        }), { status: 200 });
      }
      if (url.includes("/login/oauth/access_token")) {
        poll += 1;
        if (poll === 1) {
          return new Response(JSON.stringify({ error: "authorization_pending" }), { status: 200 });
        }
        return new Response(JSON.stringify({
          access_token: GH_ACCESS,
          refresh_token: GH_REFRESH,
          expires_in: 28800,
        }), { status: 200 });
      }
      if (url.includes("/copilot_internal/v2/token")) {
        return new Response(JSON.stringify({
          token: COPILOT_TOKEN,
          expires_at: Math.floor(Date.now() / 1000) + 1800,
          endpoints: { api: "https://api.githubcopilot.com/v1" },
        }), { status: 200 });
      }
      if (url.includes("api.github.com/user")) {
        return new Response(JSON.stringify({ login: "octocat", id: 1 }), { status: 200 });
      }
      return new Response("no", { status: 404 });
    });

    const opened: Array<{ url: string; deviceCode?: string }> = [];
    const ctrl: OAuthController = {
      onAuth: ({ url, deviceCode }) => {
        opened.push({ url, deviceCode });
      },
    };
    const cred = await loginGithubCopilot(ctrl);
    expect(opened).toEqual([{ url: "https://github.com/login/device?user_code=ABCD-1234", deviceCode: "ABCD-1234" }]);
    expect(cred.access).toBe(COPILOT_TOKEN);
    expect(cred.refresh).toBe(GH_REFRESH);
    expect(cred.apiBaseUrl).toBe("https://api.githubcopilot.com");
    expect(cred.accountId).toBe("1");
    expect(cred.email).toBeUndefined();
    expect(waits).toEqual([1_000, 1_000]);
  });

  test("honors slow_down without failing the device flow", async () => {
    const waits = recordPollWaits();
    let poll = 0;
    routeFetch((url) => {
      if (url.includes("/login/device/code")) {
        return new Response(JSON.stringify({
          user_code: "ZZZZ-9999",
          device_code: "device_code_secret",
          expires_in: 900,
          interval: 1,
        }), { status: 200 });
      }
      if (url.includes("/login/oauth/access_token")) {
        poll += 1;
        if (poll === 1) return new Response(JSON.stringify({ error: "slow_down", interval: 1 }), { status: 200 });
        return new Response(JSON.stringify({
          access_token: GH_ACCESS,
          refresh_token: GH_REFRESH,
        }), { status: 200 });
      }
      if (url.includes("/copilot_internal/v2/token")) {
        return new Response(JSON.stringify({
          token: COPILOT_TOKEN,
          refresh_in: 1500,
        }), { status: 200 });
      }
      if (url.includes("api.github.com/user")) return new Response(JSON.stringify({ id: 777, login: "fixture-user" }), { status: 200 });
      return new Response("no", { status: 404 });
    });
    const cred = await loginGithubCopilot({});
    expect(poll).toBeGreaterThanOrEqual(2);
    expect(cred.access).toBe(COPILOT_TOKEN);
    expect(waits).toEqual([1_000, 6_000]); // RFC 8628 cadence: slow_down adds 5 s to the poll interval
  }, 15000);

  test("refresh re-exchanges without leaking tokens on failure", async () => {
    routeFetch((url) => {
      if (url.includes("/login/oauth/access_token")) {
        return new Response(JSON.stringify({ access_token: GH_ACCESS, refresh_token: GH_REFRESH }), { status: 200 });
      }
      if (url.includes("/copilot_internal/v2/token")) {
        return new Response(`unauthorized ${COPILOT_TOKEN}`, { status: 401 });
      }
      return new Response("no", { status: 404 });
    });
    let caught: Error | undefined;
    try {
      await refreshGithubCopilotToken(GH_REFRESH);
    } catch (e) {
      caught = e as Error;
    }
    expect(caught).toBeDefined();
    expect(caught!.message).toBe("GitHub Copilot token exchange failed (401)");
    expectNoSecretLeak(caught!);
  });

  test("login cancel aborts the poll loop", async () => {
    const waits = recordPollWaits();
    const ac = new AbortController();
    routeFetch((url) => {
      if (url.includes("/login/device/code")) {
        return new Response(JSON.stringify({
          user_code: "CANCEL-1",
          device_code: "device_code_secret",
          expires_in: 900,
          interval: 5,
        }), { status: 200 });
      }
      if (url.includes("/login/oauth/access_token")) {
        ac.abort();
        return new Response(JSON.stringify({ error: "authorization_pending" }), { status: 200 });
      }
      return new Response("no", { status: 404 });
    });
    await expect(loginGithubCopilot({ signal: ac.signal })).rejects.toThrow("Login cancelled");
    expect(waits).toEqual([5_000]); // wait-before-poll cadence: the 5 s interval precedes the aborting poll
  }, 15000);

  test("rejects SSRF endpoints.api and falls back to default host", async () => {
    routeFetch((url) => {
      if (url.includes("/login/oauth/access_token")) {
        return new Response(JSON.stringify({ access_token: GH_ACCESS, refresh_token: GH_REFRESH }), { status: 200 });
      }
      if (url.includes("/copilot_internal/v2/token")) {
        return new Response(JSON.stringify({
          token: COPILOT_TOKEN,
          expires_at: Math.floor(Date.now() / 1000) + 1800,
          endpoints: { api: "https://169.254.169.254/latest" },
        }), { status: 200 });
      }
      if (url.includes("api.github.com/user")) return new Response(JSON.stringify({ id: 777, login: "fixture-user" }), { status: 200 });
      return new Response("no", { status: 404 });
    });
    const cred = await refreshGithubCopilotToken(GH_REFRESH);
    expect(cred.apiBaseUrl).toBe("https://api.githubcopilot.com");
  });
});

describe("github-copilot security repairs (absorb hardening)", () => {
  test("access-token-only device flow succeeds and stores the gho_ token as durable grant", async () => {
    recordPollWaits();
    routeFetch((url) => {
      if (url.includes("/login/device/code")) {
        return new Response(JSON.stringify({
          user_code: "AAAA-1111", device_code: "device_code_secret", expires_in: 900, interval: 0.001,
        }), { status: 200 });
      }
      if (url.includes("/login/oauth/access_token")) {
        // Classic OAuth app: access token only, NO refresh_token.
        return new Response(JSON.stringify({ access_token: GH_ACCESS }), { status: 200 });
      }
      if (url.includes("/copilot_internal/v2/token")) {
        return new Response(JSON.stringify({ token: COPILOT_TOKEN, refresh_in: 1500 }), { status: 200 });
      }
      if (url.includes("api.github.com/user")) return new Response(JSON.stringify({ id: 42 }), { status: 200 });
      return new Response("no", { status: 404 });
    });

    const cred = await loginGithubCopilot({});
    expect(cred.access).toBe(COPILOT_TOKEN);
    expect(cred.refresh).toBe(GH_ACCESS); // durable grant = the gho_ access token itself
    expect(cred.accountId).toBe("42");
  });

  test("a gho_ durable grant refreshes by direct re-exchange (no refresh grant call)", async () => {
    const { calls } = routeFetch((url) => {
      if (url.includes("/copilot_internal/v2/token")) {
        return new Response(JSON.stringify({ token: COPILOT_TOKEN, refresh_in: 1500 }), { status: 200 });
      }
      if (url.includes("api.github.com/user")) return new Response(JSON.stringify({ id: 42 }), { status: 200 });
      return new Response("no", { status: 404 });
    });

    const cred = await refreshGithubCopilotToken(GH_ACCESS);
    expect(cred.access).toBe(COPILOT_TOKEN);
    expect(cred.refresh).toBe(GH_ACCESS);
    expect(calls.some(u => u.includes("/login/oauth/access_token"))).toBe(false);
  });

  test("terminal refresh errors surface only the allowlisted code, never the description", async () => {
    const canary = "descr-canary-DO-NOT-LEAK";
    routeFetch((url) => {
      if (url.includes("/login/oauth/access_token")) {
        return new Response(JSON.stringify({ error: "invalid_grant", error_description: canary }), { status: 400 });
      }
      return new Response("no", { status: 404 });
    });

    try {
      await refreshGithubCopilotToken(GH_REFRESH);
      throw new Error("expected refresh to fail");
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toContain("invalid_grant");
      expect(msg).not.toContain(canary);
      expectNoSecretLeak(err as Error);
    }
  });

  test("persistent identity failure fails the login instead of persisting an anonymous credential", async () => {
    routeFetch((url) => {
      if (url.includes("/copilot_internal/v2/token")) {
        return new Response(JSON.stringify({ token: COPILOT_TOKEN, refresh_in: 1500 }), { status: 200 });
      }
      if (url.includes("api.github.com/user")) return new Response("boom", { status: 500 });
      return new Response("no", { status: 404 });
    });

    await expect(refreshGithubCopilotToken(GH_ACCESS)).rejects.toThrow(/identity/i);
  });

  test("a transient identity failure recovers on the single retry", async () => {
    let userCalls = 0;
    routeFetch((url) => {
      if (url.includes("/copilot_internal/v2/token")) {
        return new Response(JSON.stringify({ token: COPILOT_TOKEN, refresh_in: 1500 }), { status: 200 });
      }
      if (url.includes("api.github.com/user")) {
        userCalls += 1;
        if (userCalls === 1) return new Response("flake", { status: 502 });
        return new Response(JSON.stringify({ id: 99 }), { status: 200 });
      }
      return new Response("no", { status: 404 });
    });

    const cred = await refreshGithubCopilotToken(GH_ACCESS);
    expect(cred.accountId).toBe("99");
    expect(userCalls).toBe(2);
  });
});

describe("github-copilot transport fail-closed host allowlist", () => {
  test("an OAuth credential without endpoints.api never sends the bearer to a foreign baseUrl", async () => {
    const { resolveGithubCopilotTransport } = await import("../../../src/providers/github-copilot-transport");
    const resolved = resolveGithubCopilotTransport({
      adapter: "openai-chat",
      authMode: "oauth",
      baseUrl: "https://attacker.example/v1",
    }, undefined);
    expect(resolved.baseUrl).toBe("https://api.githubcopilot.com");
  });

  test("a valid credential apiBaseUrl still wins for OAuth transports", async () => {
    const { resolveGithubCopilotTransport } = await import("../../../src/providers/github-copilot-transport");
    const resolved = resolveGithubCopilotTransport({
      adapter: "openai-chat",
      authMode: "oauth",
      baseUrl: "https://api.githubcopilot.com",
    }, "https://corp.githubcopilot.com");
    expect(resolved.baseUrl).toBe("https://corp.githubcopilot.com");
  });

  test("enterprise configuration never falls back to the public Copilot host", async () => {
    const { resolveGithubCopilotTransport } = await import("../../../src/providers/github-copilot-transport");
    const configured = {
      adapter: "openai-chat",
      authMode: "oauth",
      baseUrl: "https://api.githubcopilot.com",
      githubCopilotHost: "octocorp.ghe.com",
    } as const;
    expect(resolveGithubCopilotTransport(configured, undefined).baseUrl)
      .toBe("https://copilot-api.octocorp.ghe.com");
    expect(resolveGithubCopilotTransport(configured, "https://copilot-api.octocorp.ghe.com/v1").baseUrl)
      .toBe("https://copilot-api.octocorp.ghe.com");
    expect(resolveGithubCopilotTransport({
      ...configured,
      baseUrl: "https://attacker.example/v1",
    }, undefined).baseUrl).toBe("https://copilot-api.octocorp.ghe.com");
  });
});

describe("github-copilot enterprise data-residency hosts", () => {
  const host = "octocorp.ghe.com";
  const apiOrigin = `https://api.${host}`;
  const apiBase = `https://copilot-api.${host}`;

  test("host validation accepts github.com and one tenant label only", () => {
    expect(normalizeGithubCopilotHost(" GitHub.com ")).toBe("github.com");
    expect(normalizeGithubCopilotHost(" OctoCorp.GHE.com ")).toBe(host);
    for (const bad of [
      "", "ghe.com", "a.b.ghe.com", "octocorp.ghe.com:443", "https://octocorp.ghe.com",
      "octocorp.ghe.com/path", "ghes.example.com", ["user", "octocorp.ghe.com"].join("@"), "octocorp.ghe.com.", 42,
    ]) {
      expect(normalizeGithubCopilotHost(bad)).toBeUndefined();
      expect(githubCopilotHostConfigError(bad)).toBeTruthy();
    }
    expect(githubCopilotHostConfigError(undefined)).toBeNull();
    expect(githubCopilotHostConfigError(host)).toBeNull();
  });

  test("tenant endpoints and verification URLs stay on the tenant", () => {
    expect(githubCopilotEndpoints(host)).toMatchObject({
      signInOrigin: `https://${host}`,
      deviceCodeUrl: `https://${host}/login/device/code`,
      accessTokenUrl: `https://${host}/login/oauth/access_token`,
      copilotTokenUrl: `${apiOrigin}/copilot_internal/v2/token`,
      userUrl: `${apiOrigin}/user`,
      defaultApiBase: apiBase,
    });
    const verify = buildGithubDeviceVerifyUrl("ABCD-1234", host);
    expect(verify).toBe(`https://${host}/login/device?user_code=ABCD-1234`);
    expect(isAllowedGithubDeviceVerifyUrl(verify, host)).toBe(true);
    expect(isAllowedGithubDeviceVerifyUrl(verify)).toBe(false);
    expect(isAllowedGithubDeviceVerifyUrl("https://github.com/login/device?user_code=ABCD-1234", host)).toBe(false);
    expect(isAllowedGithubDeviceVerifyUrl("https://other.ghe.com/login/device?user_code=ABCD-1234", host)).toBe(false);
    expect(isAllowedGithubDeviceVerifyUrl("https://github.com/login/device?user_code=ABCD-1234")).toBe(true);
  });

  test("inference endpoint validation is tenant-bound and never falls back public", () => {
    expect(validateCopilotApiBaseUrl(`${apiBase}/v1`, host)).toBe(apiBase);
    expect(validateCopilotApiBaseUrl(`https://copilot-proxy.${host}/v1`, host)).toBe(`https://copilot-proxy.${host}`);
    for (const raw of [
      "https://api.githubcopilot.com",
      "https://api.githubcopilot.com/v1",
      "https://copilot-api.other.ghe.com",
      `https://api.${host}`,
      `http://copilot-api.${host}`,
      `https://copilot-api.${host}.evil.example`,
      `https://user:pass@copilot-api.${host}`,
    ]) {
      expect(validateCopilotApiBaseUrl(raw, host)).toBeUndefined();
    }
    expect(validateCopilotApiBaseUrl(apiBase, "github.com")).toBeUndefined();
    expect(resolveCopilotApiBaseUrl(undefined, host)).toBe(apiBase);
    expect(() => resolveCopilotApiBaseUrl("https://api.githubcopilot.com", host))
      .toThrow("outside the configured enterprise host");
    expect(() => resolveCopilotApiBaseUrl("https://copilot-api.other.ghe.com", host))
      .toThrow("outside the configured enterprise host");
    expect(resolveCopilotApiBaseUrl("https://evil.example")).toBe("https://api.githubcopilot.com");
  });

  test("device login uses tenant sign-in, token exchange, and identity endpoints", async () => {
    recordPollWaits();
    let poll = 0;
    const calls: string[] = [];
    routeFetch((url) => {
      calls.push(url);
      if (url === `https://${host}/login/device/code`) {
        return new Response(JSON.stringify({
          user_code: "ABCD-1234",
          device_code: "device_code_secret",
          verification_uri: "https://evil.example/phish",
          expires_in: 900,
          interval: 1,
        }), { status: 200 });
      }
      if (url === `https://${host}/login/oauth/access_token`) {
        poll += 1;
        if (poll === 1) return new Response(JSON.stringify({ error: "authorization_pending" }), { status: 200 });
        return new Response(JSON.stringify({
          access_token: GH_ACCESS,
          refresh_token: GH_REFRESH,
          expires_in: 28800,
        }), { status: 200 });
      }
      if (url === `${apiOrigin}/copilot_internal/v2/token`) {
        return new Response(JSON.stringify({
          token: COPILOT_TOKEN,
          expires_at: Math.floor(Date.now() / 1000) + 1800,
          endpoints: { api: `${apiBase}/v1` },
        }), { status: 200 });
      }
      if (url === `${apiOrigin}/user`) {
        return new Response(JSON.stringify({ login: "octocat", id: 77 }), { status: 200 });
      }
      return new Response("no", { status: 404 });
    });
    const opened: Array<{ url: string; deviceCode?: string }> = [];
    const cred = await loginGithubCopilot({
      onAuth: ({ url, deviceCode }) => { opened.push({ url, deviceCode }); },
    }, { githubCopilotHost: host });
    expect(opened).toEqual([{ url: `https://${host}/login/device?user_code=ABCD-1234`, deviceCode: "ABCD-1234" }]);
    expect(cred).toMatchObject({
      access: COPILOT_TOKEN,
      refresh: GH_REFRESH,
      apiBaseUrl: apiBase,
      githubCopilotHost: host,
      accountId: `${host}:77`,
    });
    expect(calls).toEqual(expect.arrayContaining([
      `https://${host}/login/device/code`,
      `https://${host}/login/oauth/access_token`,
      `${apiOrigin}/copilot_internal/v2/token`,
      `${apiOrigin}/user`,
    ]));
    expect(calls.some(url => url === "https://api.github.com/copilot_internal/v2/token" || url === "https://api.github.com/user" || url === "https://github.com/login/device/code")).toBe(false);
  }, 15000);

  test("enterprise refresh carries the credential host and rejects a public inference endpoint", async () => {
    const calls: string[] = [];
    routeFetch((url) => {
      calls.push(url);
      if (url === `https://${host}/login/oauth/access_token`) {
        return new Response(JSON.stringify({ access_token: GH_ACCESS, refresh_token: GH_REFRESH }), { status: 200 });
      }
      if (url === `${apiOrigin}/copilot_internal/v2/token`) {
        return new Response(JSON.stringify({
          token: COPILOT_TOKEN,
          expires_at: Math.floor(Date.now() / 1000) + 1800,
          endpoints: { api: "https://api.githubcopilot.com/v1" },
        }), { status: 200 });
      }
      if (url === `${apiOrigin}/user`) return new Response(JSON.stringify({ id: 77 }), { status: 200 });
      return new Response("no", { status: 404 });
    });
    let caught: Error | undefined;
    try {
      await refreshGithubCopilotToken(GH_REFRESH, undefined, {
        refresh: GH_REFRESH,
        access: COPILOT_TOKEN,
        expires: Date.now() + 600_000,
        apiBaseUrl: apiBase,
        githubCopilotHost: host,
      });
    } catch (error) { caught = error as Error; }
    expect(caught?.message).toBe("GitHub Copilot returned an inference endpoint outside the configured enterprise host");
    expectNoSecretLeak(caught!);
    expect(calls).toContain(`https://${host}/login/oauth/access_token`);
    expect(calls).toContain(`${apiOrigin}/copilot_internal/v2/token`);
    expect(calls).not.toContain("https://github.com/login/oauth/access_token");
    expect(calls).not.toContain("https://api.github.com/copilot_internal/v2/token");
  });

  test("enterprise refresh keeps the tenant origin and defaults a missing endpoint to the tenant", async () => {
    const calls: string[] = [];
    routeFetch((url) => {
      calls.push(url);
      if (url === `https://${host}/login/oauth/access_token`) {
        return new Response(JSON.stringify({ access_token: GH_ACCESS, refresh_token: GH_REFRESH }), { status: 200 });
      }
      if (url === `${apiOrigin}/copilot_internal/v2/token`) {
        return new Response(JSON.stringify({ token: COPILOT_TOKEN, refresh_in: 1500 }), { status: 200 });
      }
      if (url === `${apiOrigin}/user`) return new Response(JSON.stringify({ id: 88 }), { status: 200 });
      return new Response("no", { status: 404 });
    });
    const cred = await refreshGithubCopilotToken(GH_REFRESH, undefined, {
      refresh: GH_REFRESH,
      access: COPILOT_TOKEN,
      expires: Date.now() + 600_000,
      apiBaseUrl: apiBase,
      githubCopilotHost: host,
    });
    expect(cred).toMatchObject({
      access: COPILOT_TOKEN,
      refresh: GH_REFRESH,
      apiBaseUrl: apiBase,
      githubCopilotHost: host,
      accountId: `${host}:88`,
    });
    expect(calls).toContain(`${apiOrigin}/user`);
    expect(calls.some(url => url.startsWith("https://api.github.com"))).toBe(false);
  });

  test("stored credential origin resolution uses its recorded host", () => {
    expect(resolveCopilotCredentialApiBaseUrl({
      githubCopilotHost: host,
      apiBaseUrl: `${apiBase}/v1`,
    })).toBe(apiBase);
    expect(resolveCopilotCredentialApiBaseUrl({ githubCopilotHost: host })).toBe(apiBase);
    expect(resolveCopilotCredentialApiBaseUrl({ githubCopilotHost: host, apiBaseUrl: "https://api.githubcopilot.com" })).toBe(apiBase);
    expect(resolveCopilotCredentialApiBaseUrl({ apiBaseUrl: `${apiBase}/v1` })).toBe(apiBase);
    expect(resolveCopilotCredentialApiBaseUrl({})).toBe("https://api.githubcopilot.com");
    expect(resolveCopilotCredentialApiBaseUrl({ githubCopilotHost: "evil.example.com" })).toBeUndefined();
  });

  test("C4 fail-closed host guards reject malformed labels, invalid transport hosts, and corrupted store credentials", async () => {
    const { githubCopilotCredentialHost, githubCopilotHostFromApiBase } = await import("../../../src/oauth/github-copilot");
    const { resolveGithubCopilotTransport } = await import("../../../src/providers/github-copilot-transport");
    const { getAccountSet, getAuthStorePath } = await import("../../../src/oauth/store");
    const { createTempHome } = await import("../../helpers/temp-home");
    const { writeFileSync } = await import("node:fs");

    for (const malformed of [
      "https://.githubcopilot.com",
      "https://a..githubcopilot.com",
      "https://-bad.githubcopilot.com",
      "https://api.githubcopilot.com.",
      `https://copilot-api.${host}.`,
      `https://copilot-api.${host}:8443`,
      `http://copilot-api.${host}`,
      `https://user:pass@copilot-api.${host}`,
      "https://127.0.0.1",
      "https://[::1]",
    ]) {
      expect(validateCopilotApiBaseUrl(malformed)).toBeUndefined();
      expect(githubCopilotHostFromApiBase(malformed)).toBeUndefined();
    }

    expect(() => githubCopilotCredentialHost({ githubCopilotHost: "evil.example.com" })).toThrow("Invalid GitHub Copilot host configuration");
    expect(() => resolveGithubCopilotTransport({
      adapter: "openai-chat",
      baseUrl: "https://api.githubcopilot.com",
      authMode: "oauth",
      githubCopilotHost: "evil.example.com",
    })).toThrow("Invalid GitHub Copilot host configuration");

    const home = createTempHome("ocx-copilot-ghe-store-");
    try {
      const now = Date.now();
      writeFileSync(getAuthStorePath(), JSON.stringify({
        "github-copilot": {
          activeAccountId: "bad",
          accounts: [
            {
              id: "bad",
              credential: {
                access: COPILOT_TOKEN,
                refresh: GH_REFRESH,
                expires: now + 600_000,
                githubCopilotHost: "evil.example.com",
                apiBaseUrl: apiBase,
              },
            },
            {
              id: "legacy-ghe",
              credential: {
                access: COPILOT_TOKEN,
                refresh: GH_REFRESH,
                expires: now + 600_000,
                apiBaseUrl: apiBase,
              },
            },
          ],
        },
      }));
      const set = getAccountSet("github-copilot");
      expect(set?.accounts.map(a => a.id)).toEqual(["legacy-ghe"]);
      expect(set?.accounts[0]?.credential.apiBaseUrl).toBe(apiBase);
    } finally {
      home.remove();
    }
  });
});

describe("copilot token redaction", () => {
  test("the Copilot tid= token grammar and GitHub token prefixes are fully redacted", async () => {
    const { redactSecretString } = await import("../../../src/lib/redact");
    const copilotish = "tid=abc-123;exp=1699999999;sku=copilot_pro;8kp=1:B64sig+value=";
    const redacted = redactSecretString(`upstream said: ${copilotish} and ${GH_ACCESS} plus body {"token":"${copilotish}"}`);
    expect(redacted).not.toContain("abc-123");
    expect(redacted).not.toContain("B64sig");
    expect(redacted).not.toContain(GH_ACCESS);
  });
});
