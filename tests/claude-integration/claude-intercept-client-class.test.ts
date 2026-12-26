import { expect, test } from "bun:test";
import { classifyInterceptClient, interceptEntrypoint, interceptRouteFor } from "../../src/claude/intercept/client-class";
import { startClaudeInterceptListener } from "../../src/claude/intercept/listener";
import { createLocalInterceptCa, issueLocalInterceptLeaf } from "../../src/claude/intercept/local-ca";
import { buildInterceptDesiredClients, loadPickerRoutesFromCatalog } from "../../src/server/index/claude-intercept-lifecycle";
import { NATIVE_DAYBREAK_BLUE_MODEL } from "../../src/codex/catalog/native-models";
import type { OcxConfig } from "../../src/types";

const samples: Array<[string | null, string | null, "desktop" | "cli" | "unknown"]> = [
  ["claude-cli/2.1.282 (external, cli)", "cli", "cli"],
  ["claude-cli/2.1.282 (external, sdk-cli)", "sdk-cli", "cli"],
  ["claude-cli/2.1.282 (external, claude-vscode)", "claude-vscode", "cli"],
  ["claude-cli/2.1.282 (external, claude-desktop)", "claude-desktop", "desktop"],
  ["claude-cli/2.1.282 (external, claude-desktop-3p)", "claude-desktop-3p", "desktop"],
  ["claude-cli/2.1.282 (external, local-agent)", "local-agent", "desktop"],
  ["claude-cli/2.1.282 (external, cli, agent-sdk/0.3)", "cli", "cli"],
  [null, null, "unknown"], ["Mozilla/5.0", null, "unknown"], ["garbage", null, "unknown"],
  ["claude-cli/2.1.282 (external, cli, junk", null, "unknown"],
  ["claude-cli/2.1.282 (external, cli)junk", null, "unknown"],
  ["claude-cli/2.1.282 (external,cli)", null, "unknown"],
  ["claude-cli/ (external, cli)", null, "unknown"],
  [" claude-cli/2.1.282 (external, cli)", null, "unknown"],
];
test.each(samples)("entrypoint %s", (ua, entrypoint, client) => {
  expect(interceptEntrypoint(ua)).toBe(entrypoint);
  expect(classifyInterceptClient(ua)).toBe(client);
});

test("intent matrix routes only identified, desired clients", () => {
  for (const desktop of [false, true]) for (const cli of [false, true]) {
    for (const client of ["desktop", "cli", "unknown"] as const) {
      expect(interceptRouteFor(client, { desktop, cli })).toBe(
        client !== "unknown" && (client === "desktop" ? desktop : cli) ? "router" : "relay-native",
      );
    }
  }
});

test("removing a port override keeps live routing until the operator disables interception", () => {
  const config = {
    port: 65475, providers: {}, defaultProvider: "openai",
    clientIntegrations: { "claude-desktop": true },
    claudeCode: { desktopMode: "first-party", cliFirstParty: true, intercept: { port: 17421 } },
  } as OcxConfig;
  const desired = buildInterceptDesiredClients(config);
  expect(desired()).toEqual({ desktop: true, cli: true });
  config.claudeCode!.intercept = {};
  expect(desired()).toEqual({ desktop: true, cli: true });
  config.claudeCode!.intercept.enabled = false;
  expect(desired()).toEqual({ desktop: false, cli: false });
});

test("disabled live Claude config relays Desktop and CLI on Messages and other paths", async () => {
  const config = {
    port: 10100, providers: {}, defaultProvider: "openai",
    clientIntegrations: { "claude-desktop": true },
    claudeCode: { desktopMode: "first-party", cliFirstParty: true },
  } as OcxConfig;
  const desiredClients = buildInterceptDesiredClients(config, {});
  const ca = createLocalInterceptCa();
  const leaf = issueLocalInterceptLeaf(ca, ["127.0.0.1"]);
  const targets: string[] = [];
  const listener = startClaudeInterceptListener({
    leaf, upstreamBase: "https://custom.example",
    fetchImpl: (async (input: Parameters<typeof fetch>[0]) => {
      targets.push(String(input));
      return Response.json({ via: "relay" });
    }) as typeof fetch,
    route: req => interceptRouteFor(classifyInterceptClient(req.headers.get("user-agent")), desiredClients()),
    dispatch: async () => Response.json({ via: "router" }),
  });
  try {
    const cli = "claude-cli/2.1.282 (external, cli)";
    const desktop = "claude-cli/2.1.282 (external, claude-desktop)";
    for (const ua of [cli, desktop]) {
      const response = await fetch(`https://127.0.0.1:${listener.port}/v1/messages`, {
        method: "POST", body: "{}", headers: { "user-agent": ua }, tls: { ca: ca.certPem },
      });
      expect(await response.json()).toEqual({ via: "router" });
    }
    config.claudeCode!.enabled = false;
    for (const ua of [cli, desktop]) for (const path of ["/v1/messages", "/v1/models"]) {
      const response = await fetch(`https://127.0.0.1:${listener.port}${path}`, {
        method: path === "/v1/messages" ? "POST" : "GET",
        ...(path === "/v1/messages" ? { body: "{}" } : {}),
        headers: { "user-agent": ua }, tls: { ca: ca.certPem },
      });
      expect(await response.json()).toEqual({ via: "relay" });
    }
    expect(targets).toEqual([
      "https://api.anthropic.com/v1/messages", "https://api.anthropic.com/v1/models",
      "https://api.anthropic.com/v1/messages", "https://api.anthropic.com/v1/models",
    ]);
  } finally { await listener.stop(true); }
});

test("listener chooses router or relay by UA and live intent; relay preserves the request", async () => {
  const ca = createLocalInterceptCa();
  const leaf = issueLocalInterceptLeaf(ca, ["127.0.0.1"]);
  const dispatched: string[] = [];
  const relayed: Array<{ url: string; method: string; body: string; authorization: string | null; anthropic: string | null }> = [];
  let desired = { desktop: false, cli: true };
  const fakeFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    relayed.push({ url: String(input), method: init?.method ?? "", body: await new Response(init?.body).text(),
      authorization: headers.get("authorization"), anthropic: headers.get("anthropic-version") });
    return Response.json({ path: "relay" });
  }) as typeof fetch;
  const listener = startClaudeInterceptListener({ leaf, upstreamBase: "https://api.anthropic.com", fetchImpl: fakeFetch,
    route: req => interceptRouteFor(classifyInterceptClient(req.headers.get("user-agent")), desired),
    dispatch: async req => { dispatched.push(new URL(req.url).pathname); return Response.json({ path: "router" }); } });
  try {
    for (const [ua, route] of [
      ["claude-cli/2.1.282 (external, cli)", "router"],
      ["claude-cli/2.1.282 (external, claude-desktop)", "relay"],
      ["Mozilla/5.0", "relay"],
    ] as const) {
      const response = await fetch(`https://127.0.0.1:${listener.port}/v1/messages?x=1`, {
        method: "POST", headers: { "user-agent": ua, authorization: "Bearer opaque", "anthropic-version": "2023-06-01" },
        body: "opaque-body", tls: { ca: ca.certPem },
      });
      expect((await response.json() as { path: string }).path).toBe(route);
    }
    desired = { desktop: true, cli: false };
    const response = await fetch(`https://127.0.0.1:${listener.port}/v1/messages/count_tokens`, {
      method: "POST", headers: { "user-agent": "claude-cli/2.1.282 (external, claude-desktop-3p)" },
      body: "{}", tls: { ca: ca.certPem },
    });
    expect((await response.json() as { path: string }).path).toBe("router");
    expect(dispatched).toEqual(["/v1/messages", "/v1/messages/count_tokens"]);
    expect(relayed).toEqual([
      { url: "https://api.anthropic.com/v1/messages?x=1", method: "POST", body: "opaque-body", authorization: "Bearer opaque", anthropic: "2023-06-01" },
      { url: "https://api.anthropic.com/v1/messages?x=1", method: "POST", body: "opaque-body", authorization: "Bearer opaque", anthropic: "2023-06-01" },
    ]);
    for (const desktop of [false, true]) for (const cli of [false, true]) {
      desired = { desktop, cli };
      for (const [ua, , client] of samples) for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
        // Fetch normalizes leading header whitespace before the listener can observe it.
        if (ua?.startsWith(" ")) continue;
        const headers = new Headers({ authorization: "Bearer matrix", "anthropic-version": "2023-06-01" });
        if (ua !== null) headers.set("user-agent", ua);
        const beforeRouter = dispatched.length;
        const beforeRelay = relayed.length;
        const result = await fetch(`https://127.0.0.1:${listener.port}${path}`, {
          method: "POST", headers, body: "matrix-body", tls: { ca: ca.certPem },
        });
        const expectedRoute = client !== "unknown" && (client === "desktop" ? desktop : cli) ? "router" : "relay-native";
        const actualRoute = (await result.json() as { path: string }).path;
        if (actualRoute !== (expectedRoute === "router" ? "router" : "relay")) {
          throw new Error(`route mismatch ua=${ua} client=${client} desktop=${desktop} cli=${cli} path=${path}: ${actualRoute}`);
        }
        expect(dispatched.length - beforeRouter).toBe(expectedRoute === "router" ? 1 : 0);
        expect(relayed.length - beforeRelay).toBe(expectedRoute === "relay-native" ? 1 : 0);
        if (expectedRoute === "relay-native") expect(relayed.at(-1)).toEqual({
          url: `https://api.anthropic.com${path}`, method: "POST", body: "matrix-body",
          authorization: "Bearer matrix", anthropic: "2023-06-01",
        });
      }
    }
    const beforeRouter = dispatched.length;
    for (const [method, path] of [["GET", "/v1/messages"], ["POST", "/v1/models"]] as const) {
      const result = await fetch(`https://127.0.0.1:${listener.port}${path}`, {
        method, tls: { ca: ca.certPem },
      });
      expect((await result.json() as { path: string }).path).toBe("relay");
    }
    expect(dispatched.length).toBe(beforeRouter);
  } finally { await listener.stop(true); }
});
test("opted-out requests use real Anthropic on every path; opted-in other paths keep custom upstream", async () => {
  const ca = createLocalInterceptCa();
  const leaf = issueLocalInterceptLeaf(ca, ["127.0.0.1"]);
  const targets: string[] = [];
  const fakeFetch = (async (input: Parameters<typeof fetch>[0]) => {
    targets.push(String(input));
    return Response.json({ via: "relay" });
  }) as typeof fetch;
  const listener = startClaudeInterceptListener({
    leaf, upstreamBase: "https://custom.example", fetchImpl: fakeFetch,
    route: req => interceptRouteFor(classifyInterceptClient(req.headers.get("user-agent")), { desktop: false, cli: true }),
    dispatch: async () => Response.json({ via: "router" }),
  });
  try {
    for (const path of ["/v1/messages", "/v1/models"]) {
      const response = await fetch(`https://127.0.0.1:${listener.port}${path}`, {
        method: path === "/v1/messages" ? "POST" : "GET",
        headers: { "user-agent": "claude-cli/2.1.282 (external, claude-desktop)" },
        ...(path === "/v1/messages" ? { body: "{}" } : {}), tls: { ca: ca.certPem },
      });
      expect(await response.json()).toEqual({ via: "relay" });
    }
    const optedIn = await fetch(`https://127.0.0.1:${listener.port}/v1/models`, {
      headers: { "user-agent": "claude-cli/2.1.282 (external, cli)" }, tls: { ca: ca.certPem },
    });
    expect(await optedIn.json()).toEqual({ via: "relay" });
    expect(targets).toEqual([
      "https://api.anthropic.com/v1/messages", "https://api.anthropic.com/v1/models",
      "https://custom.example/v1/models",
    ]);
  } finally { await listener.stop(true); }
});

test("native relay streams SSE incrementally and cancels upstream on client abort", async () => {
  const ca = createLocalInterceptCa();
  const leaf = issueLocalInterceptLeaf(ca, ["127.0.0.1"]);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let releaseSecond!: () => void;
  const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
  let signalCancellation!: () => void;
  const cancelled = new Promise<void>(resolve => { signalCancellation = resolve; });
  let secondEnqueued = false;
  let streamController!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      controller.enqueue(encoder.encode("event: first\ndata: 1\n\n"));
    },
    cancel() { signalCancellation(); },
  });
  const fakeFetch = (async () => {
    void secondGate.then(async () => {
      await Bun.sleep(25);
      secondEnqueued = true;
      streamController.enqueue(encoder.encode("event: second\ndata: 2\n\n"));
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  const listener = startClaudeInterceptListener({
    leaf, fetchImpl: fakeFetch, route: () => "relay-native",
    dispatch: async () => Response.json({ via: "router" }),
  });
  try {
    const abort = new AbortController();
    const response = await fetch(`https://127.0.0.1:${listener.port}/v1/messages`, {
      method: "POST", body: "{}", signal: abort.signal, tls: { ca: ca.certPem },
    });
    expect(response.headers.get("content-type")).toStartWith("text/event-stream");
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(decoder.decode(first.value)).toBe("event: first\ndata: 1\n\n");
    expect(secondEnqueued).toBe(false); // observed before the producer can enqueue event two
    releaseSecond();
    const second = await reader.read();
    expect(decoder.decode(second.value)).toBe("event: second\ndata: 2\n\n");
    const pendingRead = reader.read().catch(() => undefined);
    abort.abort();
    await Promise.race([cancelled, Bun.sleep(1000).then(() => { throw new Error("upstream stream was not cancelled"); })]);
    await pendingRead;
  } finally { await listener.stop(true); }
});

test("buildInterceptDesiredClients observes runtime mode changes instead of freezing startup state", () => {
  const config = {
    port: 10100, providers: {}, defaultProvider: "openai",
    clientIntegrations: { "claude-desktop": true },
    claudeCode: {},
  } as OcxConfig;
  let liveObserved = { ownedFirstPartySettings: false, ownedGatewaySelected: true };
  let observations = 0;
  const desiredClients = buildInterceptDesiredClients(config, () => {
    observations++;
    return liveObserved;
  });
  expect(desiredClients()).toEqual({ desktop: false, cli: false });
  expect(observations).toBe(1);

  // Disk state flips to first-party without explicit desktopMode -> immediate effect.
  liveObserved = { ownedFirstPartySettings: true, ownedGatewaySelected: false };
  expect(desiredClients()).toEqual({ desktop: true, cli: false });
  expect(observations).toBe(2);

  // Explicit runtime desktopMode flips to gateway -> immediate effect without disk re-observation.
  config.claudeCode!.desktopMode = "gateway";
  expect(desiredClients()).toEqual({ desktop: false, cli: false });
  expect(observations).toBe(2);

  config.claudeCode!.desktopMode = "first-party";
  expect(desiredClients()).toEqual({ desktop: true, cli: false });
  expect(observations).toBe(2);
});

test("loadPickerRoutesFromCatalog filters account-gated natives by entitlements and honors desktopModelVisibility", async () => {
  const config = {
    port: 10100,
    defaultProvider: "xai",
    providers: {
      xai: { adapter: "openai-chat", baseUrl: "https://example.invalid/v1" },
    },
    claudeCode: {
      desktopModelVisibility: {
        mode: "exclude",
        routes: ["xai/hidden-model", "native/gpt-5.5"],
      },
    },
  } as OcxConfig;
  const models = [
    { provider: "xai", id: "visible-model", contextWindow: 128_000 },
    { provider: "xai", id: "hidden-model", contextWindow: 128_000 },
  ];
  const makeEntitlements = (slugs: string[]) => ({
    modelsByAccount: slugs.length > 0 ? new Map([["main", new Set(slugs)]]) : new Map<string, ReadonlySet<string>>(),
    clientVersionByAccount: new Map<string, string>(),
    confirmedAccountIds: new Set<string>(slugs.length > 0 ? ["main"] : []),
    credentialIdentities: new Map<string, string>(),
  });
  const candidates = () => [NATIVE_DAYBREAK_BLUE_MODEL, "gpt-5.5", "gpt-6-sol"];
  const withoutEntitlement = await loadPickerRoutesFromCatalog({
    loadConfig: () => config,
    fetchAllModels: async () => models,
    resolveEntitlements: async () => makeEntitlements([]),
    desktopNativeCandidates: candidates,
  });
  expect(withoutEntitlement.nativeSlugs).toEqual(["gpt-6-sol"]);
  expect(withoutEntitlement.routedModels.map(m => `${m.provider}/${m.id}`)).toEqual(["xai/visible-model"]);

  const withEntitlement = await loadPickerRoutesFromCatalog({
    loadConfig: () => config,
    fetchAllModels: async () => models,
    resolveEntitlements: async () => makeEntitlements([NATIVE_DAYBREAK_BLUE_MODEL]),
    desktopNativeCandidates: candidates,
  });
  expect(withEntitlement.nativeSlugs).toEqual([NATIVE_DAYBREAK_BLUE_MODEL, "gpt-6-sol"]);

  // Include mode hides everything not explicitly selected, even when entitled.
  const includeConfig = {
    ...config,
    claudeCode: {
      desktopModelVisibility: {
        mode: "include" as const,
        routes: ["xai/visible-model"],
      },
    },
  } as OcxConfig;
  const includeFiltered = await loadPickerRoutesFromCatalog({
    loadConfig: () => includeConfig,
    fetchAllModels: async () => models,
    resolveEntitlements: async () => makeEntitlements([NATIVE_DAYBREAK_BLUE_MODEL]),
    desktopNativeCandidates: candidates,
  });
  expect(includeFiltered.nativeSlugs).toEqual([]);
  expect(includeFiltered.routedModels.map(m => `${m.provider}/${m.id}`)).toEqual(["xai/visible-model"]);
});
