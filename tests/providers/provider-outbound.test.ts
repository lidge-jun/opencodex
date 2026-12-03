import { afterEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DestinationDnsResolutionError } from "../../src/lib/destination-policy";
import type { ProviderOutboundDependencies } from "../../src/lib/provider-outbound";
import { PROXY_ENV_KEYS } from "../../src/lib/proxy-env";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { fixturePath, repoRoot } from "../helpers/repo-root";

const proxyKeys = PROXY_ENV_KEYS.flatMap(key => [key, key.toLowerCase()]);
const originalProxyEnv = Object.fromEntries(proxyKeys.map(key => [key, process.env[key]]));

// Allow for cold Bun startup on Windows and reap each fixture before its parent test expires.
const FIXTURE_CHILD_MS = process.platform === "win32" ? 45_000 : 12_000;
const FIXTURE_TEST_MS = FIXTURE_CHILD_MS + 3_000;

afterEach(() => {
  for (const key of proxyKeys) {
    const previous = originalProxyEnv[key];
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

function directDependencies(
  response: Response,
  options?: { privateNetwork?: boolean; address?: string },
): {
  dependencies: ProviderOutboundDependencies;
  captured: { address?: string; rejectUnauthorized?: boolean; authorization?: string; body?: string };
} {
  const captured: { address?: string; rejectUnauthorized?: boolean; authorization?: string; body?: string } = {};
  const address = options?.address ?? "93.184.216.34";
  return {
    captured,
    dependencies: {
      resolveAddresses: mock(async () => ({
        hostname: "provider.example",
        addresses: [{ address, family: 4 }],
        privateNetwork: options?.privateNetwork === true,
      })),
      pinnedGet: mock(async (_url, pinned, _signal, requestOptions) => {
        captured.address = pinned.address;
        captured.rejectUnauthorized = requestOptions?.rejectUnauthorized;
        captured.authorization = new Headers(requestOptions?.headers).get("authorization") ?? undefined;
        return response;
      }),
      pinnedPost: mock(async (_url, pinned, body, _signal, requestOptions) => {
        captured.address = pinned.address;
        captured.rejectUnauthorized = requestOptions?.rejectUnauthorized;
        captured.authorization = new Headers(requestOptions?.headers).get("authorization") ?? undefined;
        captured.body = body;
        return response;
      }),
    },
  };
}

describe("provider outbound GET transport", () => {
  test("a written fetch value is configuration, not an executor to call", async () => {
    for (const key of proxyKeys) delete process.env[key];
    const { providerOutboundGet } = await import("../../src/lib/provider-outbound");
    const { dependencies, captured } = directDependencies(new Response('{"data":[]}', {
      status: 200,
      headers: { "content-type": "application/json" },
    }));

    /*
     * A provider entry keeps unknown configuration keys, so an operator can write `fetch` into
     * config.json and it arrives here as a string. Treating a present value as callable threw
     * inside discovery and failed that provider for a reason nothing in its configuration
     * explains. A configured value means the built-in transport, which is what pins the peer.
     */
    const written = { baseUrl: "https://provider.example/v1", fetch: "https://not-an-executor.example" };
    const response = await providerOutboundGet(
      "written-fetch",
      written as unknown as Parameters<typeof providerOutboundGet>[1],
      "https://provider.example/v1/models",
      { headers: { authorization: "Bearer test-key" } },
      dependencies,
    );

    expect(await response.json()).toEqual({ data: [] });
    expect(captured.address).toBe("93.184.216.34");
  });

  test("direct HTTPS connects only to the validated address with TLS verification", async () => {
    for (const key of proxyKeys) delete process.env[key];
    const { providerOutboundGet } = await import("../../src/lib/provider-outbound");
    const { dependencies, captured } = directDependencies(new Response('{"data":[]}', {
      status: 200,
      headers: { "content-type": "application/json" },
    }));

    const response = await providerOutboundGet(
      "custom",
      { baseUrl: "https://provider.example/v1" },
      "https://provider.example/v1/models",
      { headers: { authorization: "Bearer test-key" } },
      dependencies,
    );

    expect(await response.json()).toEqual({ data: [] });
    expect(captured).toEqual({
      address: "93.184.216.34",
      rejectUnauthorized: true,
      authorization: "Bearer test-key",
    });
  });

  test("private providers behind a configured proxy require an explicit NO_PROXY match", async () => {
    const proxyUrl = "http://127.0.0.1:9";
    process.env.HTTPS_PROXY = proxyUrl;
    process.env.https_proxy = proxyUrl;
    process.env.NO_PROXY = "localhost,127.0.0.1,::1,[::1]";
    process.env.no_proxy = "localhost,127.0.0.1,::1,[::1]";
    const { providerOutboundGet } = await import("../../src/lib/provider-outbound");
    const { dependencies, captured } = directDependencies(new Response(null, { status: 200 }), {
      privateNetwork: true,
      address: "192.168.1.50",
    });

    await expect(providerOutboundGet(
      "ollama-lan",
      { baseUrl: "https://ollama.lan:11434/v1", allowPrivateNetwork: true },
      "https://ollama.lan:11434/v1/models",
      {},
      dependencies,
    )).rejects.toThrow(/add ollama\.lan to NO_PROXY/);
    expect(captured.address).toBeUndefined();
  });

  test("Clash fake-IP behind a configured proxy uses hostname CONNECT instead of NO_PROXY (#1748)", async () => {
    const proxyUrl = "http://127.0.0.1:9";
    process.env.HTTPS_PROXY = proxyUrl;
    process.env.https_proxy = proxyUrl;
    process.env.NO_PROXY = "localhost,127.0.0.1,::1,[::1]";
    process.env.no_proxy = "localhost,127.0.0.1,::1,[::1]";
    const originalFetch = globalThis.fetch;
    const fetchMock = mock(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://www.packyapi.com/v1/models");
      expect(init?.redirect).toBe("manual");
      return new Response('{"data":[{"id":"gpt-5.5"}]}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    globalThis.fetch = fetchMock;
    try {
      const { providerOutboundGet } = await import("../../src/lib/provider-outbound");
      const resolveOptions: { allowBenchmarkAddresses?: boolean }[] = [];
      const { dependencies, captured } = directDependencies(new Response(null, { status: 500 }));
      const innerResolve = dependencies.resolveAddresses!;
      dependencies.resolveAddresses = mock(async (url: string, options?: { allowBenchmarkAddresses?: boolean }) => {
        resolveOptions.push({ allowBenchmarkAddresses: options?.allowBenchmarkAddresses });
        await innerResolve(url, options);
        // What the real resolver returns for a fake-IP-only answer under the
        // outbound benchmark opt-in: accepted, and NOT marked private.
        return {
          hostname: "www.packyapi.com",
          addresses: [{ address: "198.18.56.214", family: 4 }],
          privateNetwork: false,
        };
      }) as ProviderOutboundDependencies["resolveAddresses"];

      const response = await providerOutboundGet(
        "packy",
        { baseUrl: "https://www.packyapi.com/v1" },
        "https://www.packyapi.com/v1/models",
        {},
        dependencies,
      );

      expect(await response.json()).toEqual({ data: [{ id: "gpt-5.5" }] });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(captured.address).toBeUndefined();
      // The wrapper enables the benchmark opt-in only because a proxy is configured.
      expect(resolveOptions).toEqual([{ allowBenchmarkAddresses: true }]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("Clash fake-IP without a configured proxy is not granted the benchmark opt-in (#1748)", async () => {
    for (const key of proxyKeys) delete process.env[key];
    const { providerOutboundGet } = await import("../../src/lib/provider-outbound");
    const resolveOptions: { allowBenchmarkAddresses?: boolean }[] = [];
    const { dependencies, captured } = directDependencies(new Response(null, { status: 500 }));
    dependencies.resolveAddresses = mock(async (_url: string, options?: { allowBenchmarkAddresses?: boolean }) => {
      resolveOptions.push({ allowBenchmarkAddresses: options?.allowBenchmarkAddresses });
      // What the real resolver does without the opt-in: benchmark answers reject.
      throw new Error("provider URL hostname www.packyapi.com resolves to benchmark address (198.18.56.214)");
    }) as ProviderOutboundDependencies["resolveAddresses"];

    await expect(providerOutboundGet(
      "packy",
      { baseUrl: "https://www.packyapi.com/v1" },
      "https://www.packyapi.com/v1/models",
      {},
      dependencies,
    )).rejects.toThrow(/benchmark address/);
    expect(captured.address).toBeUndefined();
    expect(resolveOptions).toEqual([{ allowBenchmarkAddresses: false }]);
  });

  test("NO_PROXY-matched hosts do not receive the fake-IP benchmark exception", async () => {
    const proxyUrl = "http://127.0.0.1:9";
    process.env.HTTPS_PROXY = proxyUrl;
    process.env.https_proxy = proxyUrl;
    process.env.NO_PROXY = "www.packyapi.com";
    process.env.no_proxy = "www.packyapi.com";
    const originalFetch = globalThis.fetch;
    const fetchMock = mock(async () => new Response("unexpected", { status: 500 })) as typeof fetch;
    globalThis.fetch = fetchMock;
    try {
      const { providerOutboundGet } = await import("../../src/lib/provider-outbound");
      const resolveOptions: { allowBenchmarkAddresses?: boolean }[] = [];
      const { dependencies, captured } = directDependencies(new Response(null, { status: 500 }));
      dependencies.resolveAddresses = mock(async (_url: string, options?: { allowBenchmarkAddresses?: boolean }) => {
        resolveOptions.push({ allowBenchmarkAddresses: options?.allowBenchmarkAddresses });
        throw new Error("provider URL hostname www.packyapi.com resolves to benchmark address (198.18.56.214)");
      }) as ProviderOutboundDependencies["resolveAddresses"];

      await expect(providerOutboundGet(
        "packy",
        { baseUrl: "https://www.packyapi.com/v1" },
        "https://www.packyapi.com/v1/models",
        {},
        dependencies,
      )).rejects.toThrow(/benchmark address/);

      expect(resolveOptions).toEqual([{ allowBenchmarkAddresses: false }]);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(captured.address).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("scheme-mismatched proxy variables keep the DNS-pinned transport", async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = mock(async () => new Response("unexpected", { status: 500 })) as typeof fetch;
    globalThis.fetch = fetchMock;
    try {
      for (const { url, proxyKey } of [
        { url: "http://provider.example/v1/models", proxyKey: "HTTPS_PROXY" },
        { url: "https://provider.example/v1/models", proxyKey: "HTTP_PROXY" },
      ] as const) {
        for (const key of proxyKeys) delete process.env[key];
        process.env[proxyKey] = "http://127.0.0.1:9";
        const { providerOutboundGet } = await import("../../src/lib/provider-outbound");
        const resolveOptions: { allowBenchmarkAddresses?: boolean }[] = [];
        const { dependencies, captured } = directDependencies(new Response(null, { status: 204 }));
        dependencies.resolveAddresses = mock(async (_url: string, options?: { allowBenchmarkAddresses?: boolean }) => {
          resolveOptions.push({ allowBenchmarkAddresses: options?.allowBenchmarkAddresses });
          return {
            hostname: "provider.example",
            addresses: [{ address: "93.184.216.34", family: 4 }],
            privateNetwork: false,
          };
        }) as ProviderOutboundDependencies["resolveAddresses"];

        const response = await providerOutboundGet(
          "custom",
          { baseUrl: new URL(url).origin + "/v1" },
          url,
          {},
          dependencies,
        );

        expect(response.status).toBe(204);
        expect(captured.address).toBe("93.184.216.34");
        expect(resolveOptions).toEqual([{ allowBenchmarkAddresses: false }]);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a NO_PROXY match keeps the request on the DNS-pinned transport", async () => {
    for (const key of proxyKeys) delete process.env[key];
    process.env.HTTPS_PROXY = "http://127.0.0.1:9";
    process.env.NO_PROXY = "provider.example";
    const originalFetch = globalThis.fetch;
    const fetchMock = mock(async () => new Response("unexpected", { status: 500 })) as typeof fetch;
    globalThis.fetch = fetchMock;
    try {
      const { providerOutboundGet } = await import("../../src/lib/provider-outbound");
      const { dependencies, captured } = directDependencies(new Response(null, { status: 204 }));

      const response = await providerOutboundGet(
        "custom",
        { baseUrl: "https://provider.example/v1" },
        "https://provider.example/v1/models",
        {},
        dependencies,
      );

      expect(response.status).toBe(204);
      expect(captured.address).toBe("93.184.216.34");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a scheme-mismatched proxy variable does not demand NO_PROXY for private providers", async () => {
    for (const key of proxyKeys) delete process.env[key];
    process.env.HTTP_PROXY = "http://127.0.0.1:9";
    const { providerOutboundGet } = await import("../../src/lib/provider-outbound");
    const { dependencies, captured } = directDependencies(new Response(null, { status: 200 }), {
      privateNetwork: true,
      address: "192.168.1.50",
    });

    const response = await providerOutboundGet(
      "ollama-lan",
      { baseUrl: "https://ollama.lan:11434/v1", allowPrivateNetwork: true },
      "https://ollama.lan:11434/v1/models",
      {},
      dependencies,
    );

    expect(response.status).toBe(200);
    expect(captured.address).toBe("192.168.1.50");
  });

  test("DNS failure with only a scheme-mismatched proxy rethrows instead of degrading to an unpinned fetch", async () => {
    for (const key of proxyKeys) delete process.env[key];
    process.env.HTTP_PROXY = "http://127.0.0.1:9";
    const originalFetch = globalThis.fetch;
    const fetchMock = mock(async () => new Response("unexpected", { status: 500 })) as typeof fetch;
    globalThis.fetch = fetchMock;
    try {
      const { providerOutboundGet } = await import("../../src/lib/provider-outbound");
      const { dependencies } = directDependencies(new Response(null, { status: 204 }));
      dependencies.resolveAddresses = mock(async () => {
        throw new DestinationDnsResolutionError("getaddrinfo ENOTFOUND provider.example");
      }) as ProviderOutboundDependencies["resolveAddresses"];

      // A proxy variable fetch would never use for this https: target must not
      // license the unpinned degradation path: the DNS failure surfaces as-is.
      await expect(providerOutboundGet(
        "custom",
        { baseUrl: "https://provider.example/v1" },
        "https://provider.example/v1/models",
        {},
        dependencies,
      )).rejects.toBeInstanceOf(DestinationDnsResolutionError);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("DNS failure behind a scheme-matched proxy still degrades to the proxy fetch", async () => {
    for (const key of proxyKeys) delete process.env[key];
    process.env.HTTPS_PROXY = "http://127.0.0.1:9";
    const originalFetch = globalThis.fetch;
    const fetchMock = mock(async () => new Response('{"data":[]}', { status: 200 })) as typeof fetch;
    globalThis.fetch = fetchMock;
    try {
      const { providerOutboundGet } = await import("../../src/lib/provider-outbound");
      const { dependencies } = directDependencies(new Response(null, { status: 204 }));
      dependencies.resolveAddresses = mock(async () => {
        throw new DestinationDnsResolutionError("getaddrinfo ENOTFOUND provider.example");
      }) as ProviderOutboundDependencies["resolveAddresses"];

      // The proxy the request will actually use may resolve names the local
      // resolver cannot, so the degradation stays for the route that applies.
      const response = await providerOutboundGet(
        "custom",
        { baseUrl: "https://provider.example/v1" },
        "https://provider.example/v1/models",
        {},
        dependencies,
      );

      expect(response.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a SOCKS scheme-matched variable admits and binds the proxy instead of pin-connecting to fake-IP", async () => {
    for (const key of proxyKeys) delete process.env[key];
    process.env.HTTPS_PROXY = "socks5://127.0.0.1:9";
    const { providerOutboundGet } = await import("../../src/lib/provider-outbound");
    const { dependencies, captured } = directDependencies(new Response(null, { status: 204 }));
    const resolveOptions: { allowMihomoIpv6FakeIp?: boolean }[] = [];
    dependencies.resolveAddresses = mock(async (_url: string, options?: { allowMihomoIpv6FakeIp?: boolean }) => {
      resolveOptions.push({ allowMihomoIpv6FakeIp: options?.allowMihomoIpv6FakeIp });
      return {
        hostname: "provider.example",
        addresses: [{ address: "fdfe:dcba:9876::1", family: 6 }],
        privateNetwork: false,
      };
    }) as ProviderOutboundDependencies["resolveAddresses"];

    // Admission and transport must name the same proxy: the request rides the
    // SOCKS binding the admission assumed, so the unreachable proxy rejects
    // here. Pin-connecting to the fake-IP instead would be the inconsistency.
    await expect(providerOutboundGet(
      "custom",
      { baseUrl: "https://provider.example/v1" },
      "https://provider.example/v1/models",
      {},
      dependencies,
    )).rejects.toThrow();
    expect(resolveOptions).toEqual([{ allowMihomoIpv6FakeIp: true }]);
    expect(captured.address).toBeUndefined();
  });

  test("built-in ollama admits loopback discovery without an explicit allowPrivateNetwork flag (#758)", async () => {
    for (const key of proxyKeys) delete process.env[key];
    const { providerOutboundGet } = await import("../../src/lib/provider-outbound");
    let sawAllowPrivate: boolean | undefined;
    const dependencies: ProviderOutboundDependencies = {
      resolveAddresses: mock(async (_url, options) => {
        sawAllowPrivate = typeof options === "object" && options?.allowPrivateNetwork === true;
        return {
          hostname: "127.0.0.1",
          addresses: [{ address: "127.0.0.1", family: 4 }],
          privateNetwork: true,
        };
      }),
      pinnedGet: mock(async () => new Response('{"data":[{"id":"llama"}]}', {
        status: 200,
        headers: { "content-type": "application/json" },
      })),
    };

    const response = await providerOutboundGet(
      "ollama",
      { baseUrl: "http://127.0.0.1:11434/v1" },
      "http://127.0.0.1:11434/v1/models",
      {},
      dependencies,
    );
    expect(sawAllowPrivate).toBe(true);
    expect(await response.json()).toEqual({ data: [{ id: "llama" }] });
  });

  test("direct redirects return the same credential-safe final-URL guidance", async () => {
    for (const key of proxyKeys) delete process.env[key];
    const redirectTarget = new URL("https://final.example/v1/models?token=secret#fragment");
    redirectTarget.username = "user";
    redirectTarget.password = "password";
    const { providerOutboundGet, providerRedirectError } = await import("../../src/lib/provider-outbound");
    const { dependencies } = directDependencies(new Response(null, {
      status: 302,
      headers: { location: redirectTarget.toString() },
    }));
    const requestUrl = "https://provider.example/v1/models";

    const response = await providerOutboundGet(
      "custom",
      { baseUrl: "https://provider.example/v1" },
      requestUrl,
      {},
      dependencies,
    );
    const error = await providerRedirectError(response, requestUrl);

    expect(error).toContain("returned 302 redirect");
    expect(error).toContain("https://final.example/v1/models");
    expect(error).not.toContain("user:password");
    expect(error).not.toContain("token=secret");
  });

  test("a per-provider fetch override remains the transport injection boundary", async () => {
    for (const key of proxyKeys) delete process.env[key];
    const override = mock(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      return new Response('{"data":[{"id":"override-model"}]}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const provider = {
      baseUrl: "https://override.example/v1",
      fetch: override,
    } as { baseUrl: string; fetch: typeof fetch };
    const { providerOutboundGet } = await import("../../src/lib/provider-outbound");

    const response = await providerOutboundGet(
      "override",
      provider,
      "https://override.example/v1/models",
    );

    expect(await response.json()).toEqual({ data: [{ id: "override-model" }] });
    expect(override).toHaveBeenCalledTimes(1);
  });

  test("proxy mode reaches one real proxy across outbound, connection-test, and model-discovery paths", async () => {
    const startedAt = performance.now();
    const childHome = mkdtempSync(join(tmpdir(), "ocx-provider-proxy-e2e-"));
    const child = Bun.spawn([
      process.execPath,
      "tests/fixtures/provider-outbound-e2e.ts",
    ], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        OPENCODEX_HOME: childHome,
      },
      stdout: "pipe",
      stderr: "pipe",
      // Terminate and reap the fixture before the case deadline.
      timeout: FIXTURE_CHILD_MS,
      killSignal: "SIGKILL",
    });

    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (exitCode !== 0) {
        const bound = child.signalCode ? ` (${child.signalCode} after ${Math.round(performance.now() - startedAt)} ms; bound ${FIXTURE_CHILD_MS} ms)` : "";
        throw new Error(`provider outbound fixture exited ${exitCode}${bound}: ${stderr.trim()}`);
      }
      const result = JSON.parse(stdout.trim()) as {
        dnsLookups: string[];
        outbound: { status: number; body: string };
        allProxy: { status: number; body: string };
        managementProxy: Record<string, unknown>;
        proxyModels: string[];
        managementNoProxy: Record<string, unknown>;
        managementDirect: Record<string, unknown>;
        directModels: string[];
        proxyRequests: string[];
        providerRequests: string[];
      };

      expect(result.dnsLookups).toEqual([
        "proxy-only.invalid",
        "connection-proxy.invalid",
        "proxy-models.invalid",
        "all-proxy-only.invalid",
      ]);
      expect(result.outbound).toEqual({
          status: 200,
          body: '{"data":[{"id":"proxied-model"}]}',
      });
      expect(result.allProxy).toEqual({
        status: 200,
        body: '{"data":[{"id":"proxied-model"}]}',
      });
      expect(result.managementProxy.ok).toBe(false);
      expect(String(result.managementProxy.error)).toContain("returned 302 redirect");
      expect(String(result.managementProxy.error)).toContain("http://final.example/v1/models");
      expect(String(result.managementProxy.error)).not.toContain("user:password");
      expect(String(result.managementProxy.error)).not.toContain("token=secret");
      expect(result.proxyModels).toEqual(["proxy-discovered-model"]);
      expect(result.managementNoProxy).toMatchObject({ ok: true, models: 1 });
      expect(result.managementDirect).toMatchObject({ ok: true, models: 1 });
      expect(result.directModels).toEqual(["local-model"]);
      expect(result.proxyRequests).toEqual([
        "http://proxy-only.invalid/v1/models",
        "http://connection-proxy.invalid/v1/models",
        "http://proxy-models.invalid/v1/models",
        "http://all-proxy-only.invalid/v1/models",
      ]);
      expect(result.providerRequests).toEqual(["/v1/models", "/v1/models", "/v1/models"]);
      expect(stderr).toContain("cannot be pinned locally");
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
      removeTreeWithRetry(childHome);
    }
  }, FIXTURE_TEST_MS);
});

describe("provider outbound POST transport", () => {
  test("direct HTTPS posts only to the validated address with its credential and body", async () => {
    for (const key of proxyKeys) delete process.env[key];
    const { providerOutboundPost } = await import("../../src/lib/provider-outbound");
    const { dependencies, captured } = directDependencies(new Response('{"models":{}}', {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    const body = JSON.stringify({ project: "test-project" });

    const response = await providerOutboundPost(
      "google-antigravity",
      { baseUrl: "https://provider.example" },
      "https://provider.example/v1internal:fetchAvailableModels",
      { headers: { authorization: "Bearer test-token" }, body },
      dependencies,
    );

    expect(await response.json()).toEqual({ models: {} });
    expect(captured).toEqual({
      address: "93.184.216.34",
      rejectUnauthorized: true,
      authorization: "Bearer test-token",
      body,
    });
  });

  test("blocks an unsafe POST destination before invoking a caller-owned executor", async () => {
    const { providerOutboundPost, ProviderOutboundPolicyError } = await import("../../src/lib/provider-outbound");
    let calls = 0;
    const provider = {
      baseUrl: "https://provider.example",
      fetch: (async () => {
        calls += 1;
        return new Response("{}");
      }) as typeof fetch,
    };

    await expect(providerOutboundPost(
      "google-antigravity",
      provider,
      "https://169.254.169.254/v1internal:fetchAvailableModels",
      { headers: { authorization: "Bearer test-token" }, body: '{"project":"test-project"}' },
    )).rejects.toThrow(ProviderOutboundPolicyError);
    expect(calls).toBe(0);
  });

  test("requires HTTPS before invoking a caller-owned executor", async () => {
    const { providerOutboundPost, ProviderOutboundPolicyError } = await import("../../src/lib/provider-outbound");
    let calls = 0;
    const provider = {
      baseUrl: "https://provider.example",
      fetch: (async () => {
        calls += 1;
        return new Response("{}");
      }) as typeof fetch,
    };

    await expect(providerOutboundPost(
      "google-antigravity",
      provider,
      "http://93.184.216.34/v1internal:fetchAvailableModels",
      { headers: { authorization: "Bearer test-token" }, body: '{"project":"test-project"}' },
    )).rejects.toThrow(ProviderOutboundPolicyError);
    expect(calls).toBe(0);
  });

  test("admits a cleartext POST only for an opted-in local destination the row allows", async () => {
    for (const key of proxyKeys) delete process.env[key];
    const { providerOutboundPost, ProviderOutboundPolicyError } = await import("../../src/lib/provider-outbound");
    const body = JSON.stringify({ model: "tev1:4b" });
    // The real resolver classifies literals without DNS, so an admitted literal proves itself.
    const pinnedOnly = () => {
      const captured: { address?: string; body?: string } = {};
      const dependencies: ProviderOutboundDependencies = {
        allowLocalCleartextPost: true,
        pinnedPost: mock(async (_url, pinned, sent) => {
          captured.address = pinned.address;
          captured.body = sent;
          return new Response('{"answers":{}}', { status: 200 });
        }),
      };
      return { captured, dependencies };
    };
    const provider = (url: string, allowPrivateNetwork = true) => ({ baseUrl: url, allowPrivateNetwork });

    for (const [url, address] of [
      ["http://127.0.0.1:11434/v1/systemone", "127.0.0.1"],
      ["http://10.2.3.4:11434/v1/systemone", "10.2.3.4"],
      ["http://172.20.0.5/v1/systemone", "172.20.0.5"],
      ["http://192.168.1.10/v1/systemone", "192.168.1.10"],
      ["http://[::1]:11434/v1/systemone", "::1"],
      ["http://[::ffff:127.0.0.1]:11434/v1/systemone", "::ffff:7f00:1"],
      ["http://[fd12:3456::7]/v1/systemone", "fd12:3456::7"],
    ] as const) {
      const admitted = pinnedOnly();
      const response = await providerOutboundPost("ollama-tev1", provider(url), url, { body }, admitted.dependencies);
      expect(await response.json()).toEqual({ answers: {} });
      expect(admitted.captured).toEqual({ address, body });
    }

    // `localhost` must resolve inside the allowlist; a resolver answer outside it is refused.
    const localhostUrl = "http://localhost:11434/v1/systemone";
    const viaResolver = (address: string) => {
      const direct = pinnedOnly();
      return {
        ...direct,
        dependencies: {
          ...direct.dependencies,
          resolveAddresses: mock(async (target: string) => {
            expect(target).toBe(localhostUrl);
            return { hostname: "localhost", addresses: [{ address, family: address.includes(":") ? 6 : 4 }], privateNetwork: true };
          }),
        },
      };
    };
    const localhost = viaResolver("127.0.0.1");
    await providerOutboundPost("ollama-tev1", provider(localhostUrl), localhostUrl, { body }, localhost.dependencies);
    expect(localhost.captured.address).toBe("127.0.0.1");
    for (const address of ["93.184.216.34", "100.64.0.1"]) {
      const escaped = viaResolver(address);
      await expect(providerOutboundPost(
        "ollama-tev1", provider(localhostUrl), localhostUrl, { body }, escaped.dependencies,
      )).rejects.toThrow(ProviderOutboundPolicyError);
      expect(escaped.captured.body).toBeUndefined();
    }

    const refusals: Array<{ name?: string; url: string; allowPrivateNetwork?: boolean; optedIn?: boolean }> = [
      // No caller opt-in: the HTTPS-only POST gate is unchanged.
      { url: "http://127.0.0.1:11434/v1/systemone", optedIn: false },
      // The row's own explicit flag is required; a local-by-default registry name does not grant it.
      { url: "http://127.0.0.1:11434/v1/systemone", allowPrivateNetwork: false },
      { name: "ollama", url: "http://127.0.0.1:11434/v1/systemone", allowPrivateNetwork: false },
      // Outside the narrow allowlist, even with every opt-in.
      { url: "http://tev1.localhost:11434/v1/systemone" },
      { url: "http://localhost.:11434/v1/systemone" },
      { url: "http://decider.example/v1/systemone" },
      { url: "http://93.184.216.34/v1/systemone" },
      { url: "http://0.0.0.0:11434/v1/systemone" },
      { url: "http://169.254.169.254/v1/systemone" },
      { url: "http://100.64.1.2/v1/systemone" },
      { url: "http://198.18.0.9/v1/systemone" },
      { url: "http://172.32.0.1/v1/systemone" },
      { url: "http://[64:ff9b:1::a00:1]/v1/systemone" },
      { url: "http://[fe80::1]/v1/systemone" },
      { url: "http://[::ffff:10.0.0.1]/v1/systemone" },
      { url: "http://[::]/v1/systemone" },
    ];
    for (const refusal of refusals) {
      const direct = pinnedOnly();
      await expect(providerOutboundPost(
        refusal.name ?? "ollama-tev1",
        provider(refusal.url, refusal.allowPrivateNetwork ?? true),
        refusal.url,
        { body },
        { ...direct.dependencies, ...(refusal.optedIn === false ? { allowLocalCleartextPost: false } : {}) },
      )).rejects.toThrow(ProviderOutboundPolicyError);
      expect(direct.captured.body).toBeUndefined();
    }
  });

  test("never sends a cleartext POST through a proxy or its DNS-failure degradation", async () => {
    const { providerOutboundPost, ProviderOutboundPolicyError } = await import("../../src/lib/provider-outbound");
    const { DestinationDnsResolutionError } = await import("../../src/lib/destination-policy");
    const url = "http://localhost:11434/v1/systemone";
    const body = JSON.stringify({ model: "tev1:4b" });
    let sends = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => { sends += 1; return new Response("{}"); }) as unknown as typeof fetch;
    try {
      const dependencies = (resolve: () => Promise<never> | Promise<unknown>): ProviderOutboundDependencies => ({
        allowLocalCleartextPost: true,
        resolveAddresses: mock(resolve) as unknown as ProviderOutboundDependencies["resolveAddresses"],
        pinnedPost: mock(async () => { sends += 1; return new Response("{}"); }),
      });
      for (const key of proxyKeys) delete process.env[key];
      process.env.HTTP_PROXY = "http://127.0.0.1:9";
      // A global proxy applies (localhost is not in NO_PROXY), including when DNS then fails.
      for (const resolve of [
        async () => ({ hostname: "localhost", addresses: [{ address: "127.0.0.1", family: 4 }], privateNetwork: true }),
        async () => { throw new DestinationDnsResolutionError("provider URL hostname localhost could not be resolved"); },
      ]) {
        await expect(providerOutboundPost(
          "ollama-tev1", { baseUrl: url, allowPrivateNetwork: true }, url, { body }, dependencies(resolve),
        )).rejects.toThrow(ProviderOutboundPolicyError);
      }
      // A provider-owned proxy route is refused the same way.
      delete process.env.HTTP_PROXY;
      await expect(providerOutboundPost(
        "ollama-tev1",
        { baseUrl: url, allowPrivateNetwork: true, proxy: "http://127.0.0.1:9" },
        url,
        { body },
        dependencies(async () => ({ hostname: "localhost", addresses: [{ address: "127.0.0.1", family: 4 }], privateNetwork: true })),
      )).rejects.toThrow(ProviderOutboundPolicyError);
      // Without a proxy, a DNS failure is a refusal rather than a degraded send.
      await expect(providerOutboundPost(
        "ollama-tev1",
        { baseUrl: url, allowPrivateNetwork: true },
        url,
        { body },
        dependencies(async () => { throw new DestinationDnsResolutionError("provider URL hostname localhost could not be resolved"); }),
      )).rejects.toThrow("could not be resolved");
      // An injected executor must be given an address literal, not a name it resolves itself.
      const executorProvider = { baseUrl: url, allowPrivateNetwork: true, fetch: globalThis.fetch };
      await expect(providerOutboundPost(
        "ollama-tev1", executorProvider, url, { body }, { allowLocalCleartextPost: true },
      )).rejects.toThrow(ProviderOutboundPolicyError);
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(sends).toBe(0);
  });
});

describe("#3462 Mihomo IPv6 fake-IP admission is gated on the scheme-matched proxy fetch will use", () => {
  type Captured = { allowMihomoIpv6FakeIp?: boolean };
  const ULA = "fdfe:dcba:9876::7e";
  const target = "https://opencode.ai/zen/v1/models";

  test("canonical IPv6-only TUN transport preserves pinning and rejects unsafe DNS answers", async () => {
    const childDir = mkdtempSync(join(tmpdir(), "ocx-mihomo-test-"));
    const childTest = join(childDir, "mihomo.test.ts");
    let child: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
    try {
      // Builtin module mocks are activated by Bun's test loader, not plain bun execution.
      writeFileSync(childTest, `import { test } from "bun:test";\ntest("Mihomo matrix", async () => { await import(${JSON.stringify(pathToFileURL(fixturePath("provider-outbound-mihomo.ts")).href)}); });\n`);
      child = Bun.spawn([process.execPath, "test", childTest], {
        cwd: repoRoot(), env: { ...process.env }, stdout: "pipe", stderr: "pipe",
        timeout: FIXTURE_CHILD_MS, killSignal: "SIGKILL",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ]);
      if (exitCode !== 0) throw new Error(`Mihomo fixture exited ${child.signalCode ?? exitCode}: ${stderr}`);
      const result = stdout.split(/\r?\n/).find(line => line.startsWith("MIHOMO_RESULT="));
      expect(result).toBeDefined();
      expect(JSON.parse(result!.slice("MIHOMO_RESULT=".length))).toEqual({ ipv6Pinned: 6, proxyBound: 2, denied: 54 });
    } finally {
      if (child) {
        if (child.exitCode === null) child.kill("SIGKILL");
        await child.exited;
      }
      removeTreeWithRetry(childDir);
    }
  }, FIXTURE_TEST_MS);

  async function run(env: Record<string, string>, opts: { admit: boolean }) {
    for (const key of proxyKeys) delete process.env[key];
    for (const [k, v] of Object.entries(env)) process.env[k] = v;
    const originalFetch = globalThis.fetch;
    const fetchInits: (RequestInit & { proxy?: string })[] = [];
    globalThis.fetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
      fetchInits.push((init ?? {}) as RequestInit & { proxy?: string });
      return new Response('{"data":[{"id":"muse-spark-1.3-contributor"}]}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const { providerOutboundGet } = await import("../../src/lib/provider-outbound");
      const resolveOptions: Captured[] = [];
      const { dependencies, captured } = directDependencies(new Response(null, { status: 500 }));
      dependencies.resolveAddresses = mock(async (_url: string, options?: Captured) => {
        resolveOptions.push({ allowMihomoIpv6FakeIp: options?.allowMihomoIpv6FakeIp });
        if (!options?.allowMihomoIpv6FakeIp) {
          throw new Error(`provider URL hostname opencode.ai resolves to private-network address (${ULA})`);
        }
        return { hostname: "opencode.ai", addresses: [{ address: ULA, family: 6 }], privateNetwork: false };
      }) as ProviderOutboundDependencies["resolveAddresses"];

      const attempt = providerOutboundGet("opencode-go", { baseUrl: "https://opencode.ai/zen/v1" }, target, {}, dependencies);
      if (opts.admit) {
        const response = await attempt;
        expect(response.status).toBe(200);
      } else {
        await expect(attempt).rejects.toThrow(/private-network address/);
      }
      expect(captured.address).toBeUndefined();
      return { resolveOptions, fetchInits };
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  test("HTTPS target + HTTPS_PROXY: admitted, and the fetch is bound to that proxy explicitly", async () => {
    const { resolveOptions, fetchInits } = await run({ HTTPS_PROXY: "http://127.0.0.1:7897" }, { admit: true });
    expect(resolveOptions).toEqual([{ allowMihomoIpv6FakeIp: true }]);
    expect(fetchInits).toHaveLength(1);
    expect(fetchInits[0]!.proxy).toBe("http://127.0.0.1:7897");
    expect(fetchInits[0]!.redirect).toBe("manual");
  });

  test("lowercase https_proxy is honoured the same way", async () => {
    const { resolveOptions, fetchInits } = await run({ https_proxy: "http://127.0.0.1:7897" }, { admit: true });
    expect(resolveOptions).toEqual([{ allowMihomoIpv6FakeIp: true }]);
    expect(fetchInits[0]!.proxy).toBe("http://127.0.0.1:7897");
  });

  test("HTTPS target + HTTP_PROXY only: fetch would not use it, so the ULA is not admitted", async () => {
    const { resolveOptions, fetchInits } = await run({ HTTP_PROXY: "http://127.0.0.1:7897" }, { admit: false });
    expect(resolveOptions).toEqual([{ allowMihomoIpv6FakeIp: false }]);
    expect(fetchInits).toHaveLength(0);
  });

  test("HTTPS target + HTTP ALL_PROXY only: not admitted", async () => {
    const { resolveOptions, fetchInits } = await run({ ALL_PROXY: "http://127.0.0.1:7891" }, { admit: false });
    expect(resolveOptions).toEqual([{ allowMihomoIpv6FakeIp: false }]);
    expect(fetchInits).toHaveLength(0);
  });

  test("NO_PROXY match is a direct route: not admitted even with HTTPS_PROXY", async () => {
    const { resolveOptions } = await run({ HTTPS_PROXY: "http://127.0.0.1:7897", NO_PROXY: "opencode.ai" }, { admit: false });
    expect(resolveOptions).toEqual([{ allowMihomoIpv6FakeIp: false }]);
  });

  test("without any proxy the branch is byte-identical: no flag, no proxy option", async () => {
    const { resolveOptions, fetchInits } = await run({}, { admit: false });
    expect(resolveOptions).toEqual([{ allowMihomoIpv6FakeIp: false }]);
    expect(fetchInits).toHaveLength(0);
  });

  test("canonical destination without proxy env: admitted under TUN transparentFakeIpException", async () => {
    for (const key of proxyKeys) delete process.env[key];
    const { providerOutboundGet } = await import("../../src/lib/provider-outbound");
    const resolveOptions: Captured[] = [];
    const { dependencies, captured } = directDependencies(new Response(null, { status: 200 }));
    dependencies.isCanonicalUrl = (name, url) => name === "opencode-go" && url === target;
    dependencies.resolveAddresses = mock(async (_url: string, options?: Captured) => {
      resolveOptions.push({ allowMihomoIpv6FakeIp: options?.allowMihomoIpv6FakeIp });
      return { hostname: "opencode.ai", addresses: [{ address: ULA, family: 6 }, { address: "198.18.0.1", family: 4 }], privateNetwork: false };
    }) as ProviderOutboundDependencies["resolveAddresses"];

    const response = await providerOutboundGet("opencode-go", { baseUrl: "https://opencode.ai/zen/v1" }, target, {}, dependencies);
    expect(response.status).toBe(200);
    expect(resolveOptions).toEqual([{ allowMihomoIpv6FakeIp: true }]);
    expect(captured.address).toBe("198.18.0.1");
  });
});

describe("effectiveProxyFor picks the variable Bun fetch actually honours", () => {
  test("scheme-matched selection; HTTP ALL_PROXY only counts for http: targets", async () => {
    const { effectiveProxyFor } = await import("../../src/lib/proxy-env");
    const https = new URL("https://opencode.ai/zen/v1/models");
    const http = new URL("http://ollama.lan:11434/v1/models");
    expect(effectiveProxyFor(https, { HTTPS_PROXY: "http://p:1" })).toBe("http://p:1");
    expect(effectiveProxyFor(https, { https_proxy: " http://p:2 " })).toBe("http://p:2");
    expect(effectiveProxyFor(https, { HTTP_PROXY: "http://p:3" })).toBeNull();
    expect(effectiveProxyFor(https, { ALL_PROXY: "http://p:4" })).toBeNull();
    expect(effectiveProxyFor(https, { ALL_PROXY: "socks5://127.0.0.1:1080" })).toBe("socks5://127.0.0.1:1080");
    expect(effectiveProxyFor(http, { HTTP_PROXY: "http://p:5" })).toBe("http://p:5");
    expect(effectiveProxyFor(http, { HTTPS_PROXY: "http://p:6" })).toBeNull();
    // Bun's native fetch honours a non-SOCKS ALL_PROXY for plain http: targets on
    // every platform the CI matrix covers (the provider-outbound e2e proves the
    // request reaches the proxy); https: targets only ever use the socks5 wrapper.
    expect(effectiveProxyFor(http, { ALL_PROXY: "http://p:7" })).toBe("http://p:7");
    expect(effectiveProxyFor(http, { all_proxy: "http://p:13" })).toBe("http://p:13");
    expect(effectiveProxyFor(http, { ALL_PROXY: "ftp://p:8" })).toBeNull();
    expect(effectiveProxyFor(http, { ALL_PROXY: "http://" })).toBeNull();
    // A SOCKS URL in a scheme-matched variable is a usable proxy: admission
    // binds it explicitly and the transport follows, so it counts as applying.
    expect(effectiveProxyFor(https, { HTTPS_PROXY: "socks5://p:9" })).toBe("socks5://p:9");
    expect(effectiveProxyFor(http, { HTTP_PROXY: "socks5h://p:14" })).toBe("socks5h://p:14");
    // A malformed or non-proxy-scheme scheme-matched variable is not a proxy
    // Bun fetch can use either: it must not count as "the proxy that applies".
    expect(effectiveProxyFor(http, { HTTP_PROXY: "http://" })).toBeNull();
    expect(effectiveProxyFor(http, { HTTP_PROXY: "not a url" })).toBeNull();
    expect(effectiveProxyFor(https, { HTTPS_PROXY: "http://" })).toBeNull();
    expect(effectiveProxyFor(https, { HTTPS_PROXY: "   " })).toBeNull();
    // A present-but-unusable scheme-matched variable fails closed rather than
    // falling through to ALL_PROXY: no usable proxy is guaranteed either way,
    // so the DNS-pinned transport must stay.
    expect(effectiveProxyFor(http, { HTTP_PROXY: "not a url", ALL_PROXY: "http://p:10" })).toBeNull();
    expect(effectiveProxyFor(https, { HTTPS_PROXY: "ftp://p:11", ALL_PROXY: "http://p:12" })).toBeNull();
    expect(effectiveProxyFor(new URL("ftp://x/"), { HTTPS_PROXY: "http://p:7", HTTP_PROXY: "http://p:7" })).toBeNull();
  });

  test("schemeMatchedProxyFor keeps the stricter fake-IP binding gate", async () => {
    const { schemeMatchedProxyFor } = await import("../../src/lib/proxy-env");
    const https = new URL("https://opencode.ai/zen/v1/models");
    const http = new URL("http://ollama.lan:11434/v1/models");
    expect(schemeMatchedProxyFor(https, { HTTPS_PROXY: "http://p:1" })).toBe("http://p:1");
    expect(schemeMatchedProxyFor(http, { HTTP_PROXY: "http://p:2" })).toBe("http://p:2");
    // A SOCKS URL in a scheme-matched variable is a valid explicit binding.
    expect(schemeMatchedProxyFor(https, { HTTPS_PROXY: "socks5://p:3" })).toBe("socks5://p:3");
    expect(schemeMatchedProxyFor(https, { ALL_PROXY: "socks5://p:4" })).toBe("socks5://p:4");
    // A non-SOCKS ALL_PROXY never counts for the binding gate, even for the
    // http: targets effectiveProxyFor reports it for.
    expect(schemeMatchedProxyFor(http, { ALL_PROXY: "http://p:5" })).toBeNull();
    expect(schemeMatchedProxyFor(https, { ALL_PROXY: "http://p:6" })).toBeNull();
    expect(schemeMatchedProxyFor(https, { HTTP_PROXY: "http://p:7" })).toBeNull();
    // An unusable scheme-matched value is not a binding either: admitting a
    // fake-IP answer against it would pin-connect to an address nothing resolves.
    expect(schemeMatchedProxyFor(https, { HTTPS_PROXY: "not a url" })).toBeNull();
    expect(schemeMatchedProxyFor(https, { HTTPS_PROXY: "ftp://p:8" })).toBeNull();
  });
});

describe("provider outbound default User-Agent", () => {
  function userAgentDependencies(response: Response): {
    dependencies: ProviderOutboundDependencies;
    captured: { headers?: HeadersInit };
  } {
    const captured: { headers?: HeadersInit } = {};
    return {
      captured,
      dependencies: {
        resolveAddresses: mock(async () => ({
          hostname: "provider.example",
          addresses: [{ address: "93.184.216.34", family: 4 }],
          privateNetwork: false,
        })),
        pinnedGet: mock(async (_url, _pinned, _signal, requestOptions) => {
          captured.headers = requestOptions?.headers;
          return response;
        }),
        pinnedPost: mock(async (_url, _pinned, _body, _signal, requestOptions) => {
          captured.headers = requestOptions?.headers;
          return response;
        }),
      },
    };
  }

  test("direct GET fills opencodex when no caller names a User-Agent", async () => {
    for (const key of proxyKeys) delete process.env[key];
    const { providerOutboundGet } = await import("../../src/lib/provider-outbound");
    const { dependencies, captured } = userAgentDependencies(new Response('{"data":[]}', { status: 200 }));

    const response = await providerOutboundGet(
      "custom",
      { baseUrl: "https://provider.example/v1" },
      "https://provider.example/v1/models",
      { headers: { authorization: "Bearer test-key" } },
      dependencies,
    );

    expect(response.status).toBe(200);
    expect(new Headers(captured.headers).get("user-agent")).toBe("opencodex");
    expect(new Headers(captured.headers).get("authorization")).toBe("Bearer test-key");
  });

  test("a caller User-Agent is kept without a second User-Agent beside it", async () => {
    for (const key of proxyKeys) delete process.env[key];
    const { providerOutboundGet } = await import("../../src/lib/provider-outbound");
    const { dependencies, captured } = userAgentDependencies(new Response(null, { status: 200 }));

    await providerOutboundGet(
      "custom",
      { baseUrl: "https://provider.example/v1" },
      "https://provider.example/v1/models",
      { headers: { authorization: "Bearer test-key", "user-agent": "gateway-agent/1.0" } },
      dependencies,
    );

    expect(Object.keys(captured.headers as Record<string, string>).filter(name => name.toLowerCase() === "user-agent"))
      .toEqual(["user-agent"]);
    expect(new Headers(captured.headers).get("user-agent")).toBe("gateway-agent/1.0");
  });

  test("no headers at all still sends the default", async () => {
    for (const key of proxyKeys) delete process.env[key];
    const { providerOutboundGet } = await import("../../src/lib/provider-outbound");
    const { dependencies, captured } = userAgentDependencies(new Response(null, { status: 200 }));

    await providerOutboundGet(
      "custom",
      { baseUrl: "https://provider.example/v1" },
      "https://provider.example/v1/models",
      {},
      dependencies,
    );

    expect(new Headers(captured.headers).get("user-agent")).toBe("opencodex");
  });

  test("the POST diagnostic path gets the same default", async () => {
    for (const key of proxyKeys) delete process.env[key];
    const { providerOutboundPost } = await import("../../src/lib/provider-outbound");
    const { dependencies, captured } = userAgentDependencies(new Response(null, { status: 200 }));

    const response = await providerOutboundPost(
      "custom",
      { baseUrl: "https://provider.example/v1" },
      "https://provider.example/v1/discovery",
      { headers: { authorization: "Bearer test-key" }, body: "{}" },
      dependencies,
    );

    expect(response.status).toBe(200);
    expect(new Headers(captured.headers).get("user-agent")).toBe("opencodex");
  });
  test("a Headers object without a User-Agent gets the default", async () => {
    for (const key of proxyKeys) delete process.env[key];
    const { providerOutboundGet } = await import("../../src/lib/provider-outbound");
    const { dependencies, captured } = userAgentDependencies(new Response(null, { status: 200 }));

    await providerOutboundGet(
      "custom",
      { baseUrl: "https://provider.example/v1" },
      "https://provider.example/v1/models",
      { headers: new Headers({ authorization: "Bearer test-key" }) },
      dependencies,
    );

    expect(new Headers(captured.headers).get("user-agent")).toBe("opencodex");
    expect(new Headers(captured.headers).get("authorization")).toBe("Bearer test-key");
  });

  test("an array-form header list without a User-Agent gets the default", async () => {
    for (const key of proxyKeys) delete process.env[key];
    const { providerOutboundGet } = await import("../../src/lib/provider-outbound");
    const { dependencies, captured } = userAgentDependencies(new Response(null, { status: 200 }));

    await providerOutboundGet(
      "custom",
      { baseUrl: "https://provider.example/v1" },
      "https://provider.example/v1/models",
      { headers: [["authorization", "Bearer test-key"]] },
      dependencies,
    );

    expect(new Headers(captured.headers).get("user-agent")).toBe("opencodex");
    expect(new Headers(captured.headers).get("authorization")).toBe("Bearer test-key");
  });

  test("a Headers object keeps its own User-Agent", async () => {
    for (const key of proxyKeys) delete process.env[key];
    const { providerOutboundGet } = await import("../../src/lib/provider-outbound");
    const { dependencies, captured } = userAgentDependencies(new Response(null, { status: 200 }));

    await providerOutboundGet(
      "custom",
      { baseUrl: "https://provider.example/v1" },
      "https://provider.example/v1/models",
      { headers: new Headers({ "user-agent": "vendor-agent/1.0" }) },
      dependencies,
    );

    expect(new Headers(captured.headers).get("user-agent")).toBe("vendor-agent/1.0");
  });

  // The pinned transport is not the only way out of this wrapper. A provider that carries its
  // own executor bypasses `pinnedGet`/`pinnedPost` entirely, so a fill applied only on the
  // pinned path would leave that branch UA-less and still 403 behind the same WAF. Asserting the
  // init the executor actually receives is what keeps the default from being pinned-path-only.
  test("a caller-owned executor receives the same default", async () => {
    for (const key of proxyKeys) delete process.env[key];
    const captured: { headers?: HeadersInit } = {};
    const override = mock(async (_url: string | URL | Request, init?: RequestInit) => {
      captured.headers = init?.headers;
      return new Response(null, { status: 200 });
    }) as typeof fetch;
    const { providerOutboundGet } = await import("../../src/lib/provider-outbound");

    await providerOutboundGet(
      "override",
      { baseUrl: "https://override.example/v1", fetch: override } as { baseUrl: string; fetch: typeof fetch },
      "https://override.example/v1/models",
      { headers: { authorization: "Bearer test-key" } },
    );

    expect(override).toHaveBeenCalledTimes(1);
    expect(new Headers(captured.headers).get("user-agent")).toBe("opencodex");
    expect(new Headers(captured.headers).get("authorization")).toBe("Bearer test-key");
  });
});
