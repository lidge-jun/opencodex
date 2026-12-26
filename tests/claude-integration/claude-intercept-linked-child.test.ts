import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyDesktopFirstParty, inspectDesktopFirstParty } from "../../src/claude/desktop-first-party";
import { startConnectProxy } from "../../src/claude/intercept/connect-proxy";
import { claudeInterceptEnabled, isLinkedChildConfig } from "../../src/claude/intercept/port-policy";
import { readClaudeInterceptProxyToken } from "../../src/claude/intercept/proxy-auth";
import { resolveChildInterceptRoute, startLinkedChildClaudeIntercept } from "../../src/client/claude-intercept-child";
import { HOME_INITIATED_LINK_TUNNEL } from "../../src/client/link-relay";
import { requestPolicyView } from "../../src/server/auth-cors";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) removeTreeWithRetry(dir);
});

function linkedChildConfig(extra: Partial<OcxConfig> = {}): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "openai",
    providers: {},
    runtimeRole: "client",
    client: {
      transport: "link",
      serverUrl: "http://127.0.0.1:19200",
      managementUrl: "http://127.0.0.1:19200",
      apiKeyId: "link-key-1",
      tokenFingerprint: "fp-test",
      connectedAt: "2026-12-07T00:00:00Z",
      link: { linkId: "link-1", tunnelPort: 19200 },
    },
    claudeCode: { enabled: true, cliFirstParty: true, desktopMode: "gateway" },
    ...extra,
  } as OcxConfig;
}

test("claudeInterceptEnabled allows linked Child hosts while keeping hub/bare client roles disabled", () => {
  const linked = linkedChildConfig();
  expect(isLinkedChildConfig(linked)).toBe(true);
  expect(claudeInterceptEnabled(linked)).toBe(true);
  expect(claudeInterceptEnabled({ ...linked, claudeCode: { enabled: false } })).toBe(false);
  expect(claudeInterceptEnabled({ ...linked, claudeCode: { intercept: { enabled: false } } })).toBe(false);

  const hubClient = { ...linked, client: { ...linked.client!, transport: "hub" as const } };
  expect(isLinkedChildConfig(hubClient)).toBe(false);
  expect(claudeInterceptEnabled(hubClient)).toBe(false);
  expect(claudeInterceptEnabled({ runtimeRole: "client" })).toBe(false);
});

test("resolveChildInterceptRoute sends routed models over link and keeps native Claude models on relay-native", () => {
  expect(resolveChildInterceptRoute("ocx-claude-openai--gpt-5.4")).toEqual({ kind: "link" });
  expect(resolveChildInterceptRoute("openai/gpt-5.4")).toEqual({ kind: "link" });
  expect(resolveChildInterceptRoute("claude-opus-4-8-p0a1")).toEqual({ kind: "link" });
  expect(resolveChildInterceptRoute("claude-sonnet-4-6")).toEqual({ kind: "relay-native" });
  expect(resolveChildInterceptRoute("claude-opus-4-6")).toEqual({ kind: "relay-native" });
  expect(resolveChildInterceptRoute(null)).toEqual({ kind: "relay-native" });

  expect(resolveChildInterceptRoute("claude-sonnet-4-6", {
    intercept: { modelMap: { "claude-sonnet-4-6": "xai/grok-4.7" } },
  })).toEqual({ kind: "link", rewrittenModel: "xai/grok-4.7" });

  expect(resolveChildInterceptRoute("claude-opus-4-6", {
    intercept: { modelMap: { "claude-opus-4-6": "native/gpt-5.4" } },
  })).toEqual({ kind: "link", rewrittenModel: "gpt-5.4" });

  expect(resolveChildInterceptRoute("claude-haiku-4-5-20251001", {
    modelMap: { "claude-haiku-4-5": "deepseek/deepseek-chat" },
  })).toEqual({ kind: "link", rewrittenModel: "deepseek/deepseek-chat" });
});

test.each([10100, 65475])("linked Child keeps routed and native calls separate on public port %i", async publicPort => {
  const root = mkdtempSync(join(tmpdir(), "ocx-child-intercept-"));
  tempDirs.push(root);
  const previousClaude = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude");

  const homeSeen: Array<{ path: string; auth: string | null; callerKey: string | null; model: string }> = [];
  const upstreamSeen: Array<{ path: string; auth: string | null; model: string }> = [];

  const fakeHomeHub = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const body = await req.json() as { model: string };
      homeSeen.push({
        path: url.pathname,
        auth: req.headers.get("authorization"),
        callerKey: req.headers.get("x-api-key"),
        model: body.model,
      });
      return Response.json({ id: "msg_home", via: "hub-link", model: body.model });
    },
  });

  const config = linkedChildConfig({
    port: publicPort,
    claudeCode: {
      enabled: true,
      cliFirstParty: true,
      desktopMode: "gateway",
      intercept: { ...(publicPort === 65475 ? { port: 17421 } : {}), modelMap: { "claude-sonnet-4-6": "xai/grok-4.7" } },
    },
  });

  const handle = await startLinkedChildClaudeIntercept({
    config,
    publicPort,
    configDir: root,
    platform: "linux",
    hostEnv: {},
    startProxy: (_port, opts) => startConnectProxy(0, opts),
    linkIngress: {
      tunnelPort: fakeHomeHub.port!,
      linkId: "link-1",
      apiKeyId: "link-key-1",
      policy: requestPolicyView(config, "127.0.0.1"),
      linkKey: () => "test-link-key",
      relay: {
        tunnel: HOME_INITIATED_LINK_TUNNEL,
        fetchImpl: fetch,
      },
    },
    fetchImpl: (async (input, init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      const body = JSON.parse(await new Response(init?.body).text()) as { model: string };
      upstreamSeen.push({
        path: url.pathname,
        auth: headers.get("authorization"),
        model: body.model,
      });
      return Response.json({ id: "msg_native", via: "anthropic-native", model: body.model });
    }) as typeof fetch,
  });

  try {
    expect(handle).not.toBeNull();
    // A settings refresh can remove the next start's port without stopping the current pair.
    if (publicPort === 65475) delete config.claudeCode!.intercept!.port;
    const token = readClaudeInterceptProxyToken(root);
    expect(token).not.toBeNull();
    const caPem = await Bun.file(handle!.caCertPath).text();
    const proxyUrl = `http://opencodex:${token}@127.0.0.1:${handle!.proxyPort}`;

    // 1) Routed ocx-claude-* alias from SSH-spawned claude-desktop on headless Linux -> Home Hub Link relay.
    const routedRes = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "claude-cli/2.1.0 (external, claude-desktop)",
        "authorization": "Bearer claude-sub-secret",
        "x-api-key": "sk-ant-caller-secret",
      },
      body: JSON.stringify({ model: "ocx-claude-openai--gpt-5.4", messages: [{ role: "user", content: "hi" }] }),
      proxy: proxyUrl,
      tls: { ca: caPem },
    });
    expect(routedRes.status).toBe(200);
    expect(await routedRes.json()).toEqual({ id: "msg_home", via: "hub-link", model: "ocx-claude-openai--gpt-5.4" });

    // 2) Bound model via intercept.modelMap -> rewritten & sent through Home Hub Link relay.
    const boundRes = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "claude-cli/2.1.0 (external, cli)",
        "authorization": "Bearer claude-sub-secret",
      },
      body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }] }),
      proxy: proxyUrl,
      tls: { ca: caPem },
    });
    expect(boundRes.status).toBe(200);
    expect(await boundRes.json()).toEqual({ id: "msg_home", via: "hub-link", model: "xai/grok-4.7" });

    // 3) Native Claude model -> passthrough directly to real upstream with caller credential intact.
    const nativeRes = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "claude-cli/2.1.0 (external, cli)",
        "authorization": "Bearer claude-sub-secret",
      },
      body: JSON.stringify({ model: "claude-opus-4-6", messages: [{ role: "user", content: "hi" }] }),
      proxy: proxyUrl,
      tls: { ca: caPem },
    });
    expect(nativeRes.status).toBe(200);
    expect(await nativeRes.json()).toEqual({ id: "msg_native", via: "anthropic-native", model: "claude-opus-4-6" });

    // Security invariant: caller credentials stripped before Link tunnel; link admission key used instead.
    expect(homeSeen).toEqual([
      { path: "/v1/messages", auth: "Bearer test-link-key", callerKey: null, model: "ocx-claude-openai--gpt-5.4" },
      { path: "/v1/messages", auth: "Bearer test-link-key", callerKey: null, model: "xai/grok-4.7" },
    ]);
    // Native subscription call never touched Home Hub and kept its own credential to Anthropic.
    expect(upstreamSeen).toEqual([
      { path: "/v1/messages", auth: "Bearer claude-sub-secret", model: "claude-opus-4-6" },
    ]);

    // 4) applyDesktopFirstParty & inspectDesktopFirstParty work on linked Child config.
    if (publicPort === 65475) config.claudeCode!.intercept!.port = handle!.proxyPort;
    const applied = applyDesktopFirstParty(config, { opencodexConfigDir: root, claudeConfigDir: join(root, "claude") });
    expect(applied.ok).toBe(true);
    const inspected = inspectDesktopFirstParty(config, { opencodexConfigDir: root, claudeConfigDir: join(root, "claude") });
    expect(inspected.interceptEnabled).toBe(true);
    expect(inspected.applied).toBe(true);
  } finally {
    await handle?.stop();
    await fakeHomeHub.stop(true);
    if (previousClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousClaude;
  }
});
