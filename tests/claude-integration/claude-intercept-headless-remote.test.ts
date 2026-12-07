import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyInterceptClient,
  interceptRouteFor,
  isExplicitRoutedAliasModel,
  isHeadlessLinuxHost,
  shouldRouteRemoteDesktopAsCli,
} from "../../src/claude/intercept/client-class";
import { startConnectProxy } from "../../src/claude/intercept/connect-proxy";
import { startClaudeInterceptListener } from "../../src/claude/intercept/listener";
import { createLocalInterceptCa, issueLocalInterceptLeaf } from "../../src/claude/intercept/local-ca";
import { startClaudeIntercept } from "../../src/claude/intercept/runtime";
import { configSchema } from "../../src/config/schema/config-schema";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) removeTreeWithRetry(dir);
});

test("isHeadlessLinuxHost detects Linux hosts without X11 or Wayland display", () => {
  expect(isHeadlessLinuxHost("linux", {})).toBe(true);
  expect(isHeadlessLinuxHost("linux", { DISPLAY: "  ", WAYLAND_DISPLAY: "" })).toBe(true);
  expect(isHeadlessLinuxHost("linux", { DISPLAY: ":0" })).toBe(false);
  expect(isHeadlessLinuxHost("linux", { WAYLAND_DISPLAY: "wayland-0" })).toBe(false);
  expect(isHeadlessLinuxHost("darwin", {})).toBe(false);
  expect(isHeadlessLinuxHost("win32", {})).toBe(false);
});

test("shouldRouteRemoteDesktopAsCli honors explicit config override before host detection", () => {
  expect(shouldRouteRemoteDesktopAsCli({}, "linux", {})).toBe(true);
  expect(shouldRouteRemoteDesktopAsCli({}, "darwin", {})).toBe(false);
  expect(shouldRouteRemoteDesktopAsCli({ claudeCode: { intercept: { routeRemoteDesktopAsCli: false } } }, "linux", {})).toBe(false);
  expect(shouldRouteRemoteDesktopAsCli({ claudeCode: { intercept: { routeRemoteDesktopAsCli: true } } }, "darwin", {})).toBe(true);
});

test("interceptRouteFor routes desktop-entrypoint via CLI intent only when routeRemoteDesktopAsCli is enabled", () => {
  expect(interceptRouteFor("desktop", { desktop: false, cli: true })).toBe("relay-native");
  expect(interceptRouteFor("desktop", { desktop: false, cli: true }, { routeRemoteDesktopAsCli: false })).toBe("relay-native");
  expect(interceptRouteFor("desktop", { desktop: false, cli: true }, { routeRemoteDesktopAsCli: true })).toBe("router");
  expect(interceptRouteFor("desktop", { desktop: false, cli: false }, { routeRemoteDesktopAsCli: true })).toBe("relay-native");
  expect(interceptRouteFor("unknown", { desktop: false, cli: true }, { routeRemoteDesktopAsCli: true })).toBe("relay-native");
});

test("isExplicitRoutedAliasModel identifies OpenCodex aliases and rejects native Claude model ids", () => {
  expect(isExplicitRoutedAliasModel("ocx-claude-openai--gpt-5.4")).toBe(true);
  expect(isExplicitRoutedAliasModel("ocx-claude2-openrouter--anthropic~sclaude-opus-4-8")).toBe(true);
  expect(isExplicitRoutedAliasModel("claude-ocx-openai--gpt-5.4")).toBe(true);
  expect(isExplicitRoutedAliasModel("claude-ocx2-openrouter--openai~sgpt-5.4[1m]")).toBe(true);
  expect(isExplicitRoutedAliasModel("openai/gpt-5.4")).toBe(true);
  expect(isExplicitRoutedAliasModel("claude-opus-4-8-p0a1")).toBe(true);
  expect(isExplicitRoutedAliasModel("claude-sonnet-4-6")).toBe(false);
  expect(isExplicitRoutedAliasModel("claude-opus-4-6")).toBe(false);
  expect(isExplicitRoutedAliasModel("claude-haiku-4-5-20251001")).toBe(false);
  expect(isExplicitRoutedAliasModel("")).toBe(false);
  expect(isExplicitRoutedAliasModel(null)).toBe(false);
});

test("listener routeRequest rescues explicit routed aliases while preserving desktop isolation for native models", async () => {
  const ca = createLocalInterceptCa();
  const leaf = issueLocalInterceptLeaf(ca, ["127.0.0.1"]);
  const dispatchedBodies: string[] = [];
  const relayedBodies: string[] = [];
  let desired = { desktop: false, cli: true };
  let routeRemoteDesktopAsCli = false;

  const listener = startClaudeInterceptListener({
    leaf,
    upstreamBase: "https://api.anthropic.com",
    fetchImpl: (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      relayedBodies.push(await new Response(init?.body).text());
      return Response.json({ via: "relay" });
    }) as typeof fetch,
    routeRequest: async (req, peekModel) => {
      const client = classifyInterceptClient(req.headers.get("user-agent"));
      const current = desired;
      const base = interceptRouteFor(client, current, { routeRemoteDesktopAsCli });
      if (base === "router") return "router";
      if (client === "desktop" && current.cli) {
        const model = await peekModel();
        if (isExplicitRoutedAliasModel(model)) return "router";
      }
      return "relay-native";
    },
    dispatch: async req => {
      dispatchedBodies.push(await req.text());
      return Response.json({ via: "router" });
    },
  });

  try {
    const desktopUa = "claude-cli/2.1.337 (external, claude-desktop)";

    // Desktop host (routeRemoteDesktopAsCli = false): native Claude model stays isolated on relay-native.
    const nativeBody = JSON.stringify({ model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }] });
    const nativeRes = await fetch(`https://127.0.0.1:${listener.port}/v1/messages`, {
      method: "POST",
      headers: { "user-agent": desktopUa, "content-type": "application/json" },
      body: nativeBody,
      tls: { ca: ca.certPem },
    });
    expect(await nativeRes.json()).toEqual({ via: "relay" });
    expect(relayedBodies).toEqual([nativeBody]);

    // Desktop host (routeRemoteDesktopAsCli = false): explicit ocx-claude-* alias is rescued to router without leaking!
    const aliasBody = JSON.stringify({ model: "ocx-claude-openai--gpt-5.4", messages: [{ role: "user", content: "hi" }] });
    const aliasRes = await fetch(`https://127.0.0.1:${listener.port}/v1/messages`, {
      method: "POST",
      headers: { "user-agent": desktopUa, "content-type": "application/json" },
      body: aliasBody,
      tls: { ca: ca.certPem },
    });
    expect(await aliasRes.json()).toEqual({ via: "router" });
    expect(dispatchedBodies).toEqual([aliasBody]);

    // Headless Linux host (routeRemoteDesktopAsCli = true): SSH-spawned claude-desktop routes directly to router.
    routeRemoteDesktopAsCli = true;
    const headlessRes = await fetch(`https://127.0.0.1:${listener.port}/v1/messages`, {
      method: "POST",
      headers: { "user-agent": desktopUa, "content-type": "application/json" },
      body: nativeBody,
      tls: { ca: ca.certPem },
    });
    expect(await headlessRes.json()).toEqual({ via: "router" });
    expect(dispatchedBodies).toEqual([aliasBody, nativeBody]);

    // When both desktop and cli intents are off, even an explicit alias is never routed.
    desired = { desktop: false, cli: false };
    const offRes = await fetch(`https://127.0.0.1:${listener.port}/v1/messages`, {
      method: "POST",
      headers: { "user-agent": desktopUa, "content-type": "application/json" },
      body: aliasBody,
      tls: { ca: ca.certPem },
    });
    expect(await offRes.json()).toEqual({ via: "relay" });
    expect(relayedBodies).toEqual([nativeBody, aliasBody]);
  } finally {
    await listener.stop(true);
  }
});

test("configSchema validates claudeCode.intercept.routeRemoteDesktopAsCli boolean", () => {
  const base: Partial<OcxConfig> = {
    port: 10100,
    defaultProvider: "openai",
    providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "direct" } },
  };
  expect(configSchema.safeParse({ ...base, claudeCode: { intercept: { routeRemoteDesktopAsCli: true } } }).success).toBe(true);
  expect(configSchema.safeParse({ ...base, claudeCode: { intercept: { routeRemoteDesktopAsCli: false } } }).success).toBe(true);
  expect(configSchema.safeParse({ ...base, claudeCode: { intercept: { routeRemoteDesktopAsCli: "yes" } } }).success).toBe(false);
});

test("startClaudeIntercept routes SSH desktop-entrypoint requests on headless Linux and rescues aliases on desktop hosts", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-headless-intercept-"));
  tempDirs.push(root);
  const previousClaude = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
  const config = {
    port: 10100,
    defaultProvider: "openai",
    providers: {},
    claudeCode: { enabled: true, cliFirstParty: true, desktopMode: "gateway" },
  } as OcxConfig;
  const seenRouter: string[] = [];
  const seenRelay: string[] = [];
  try {
    // 1) Headless Linux host: SSH-spawned claude-desktop routes straight to router.
    const headless = await startClaudeIntercept({
      config,
      publicPort: 10100,
      configDir: root,
      pickerPlatform: "linux",
      hostEnv: {},
      desiredClients: () => ({ desktop: false, cli: true }),
      startProxy: (_port, opts) => startConnectProxy(0, opts),
      fetchImpl: (async (_url, init) => {
        seenRelay.push(await new Response(init?.body).text());
        return Response.json({ via: "relay" });
      }) as typeof fetch,
      dispatch: async req => {
        seenRouter.push(await req.text());
        return Response.json({ via: "router" });
      },
    });
    expect(headless).not.toBeNull();
    try {
      const body = JSON.stringify({ model: "ocx-claude-openai--gpt-5.4" });
      const res = await fetch(`https://127.0.0.1:${headless!.listener.port}/v1/messages`, {
        method: "POST",
        headers: { "user-agent": "claude-cli/2.1.337 (external, claude-desktop)", "content-type": "application/json" },
        body,
        tls: { rejectUnauthorized: false },
      });
      expect(await res.json()).toEqual({ via: "router" });
      expect(seenRouter).toEqual([body]);
      expect(seenRelay).toEqual([]);
    } finally {
      await headless!.stop();
    }

    // 2) Desktop host (macOS): native model relays natively; explicit alias rescues to router.
    seenRouter.length = 0;
    seenRelay.length = 0;
    const mac = await startClaudeIntercept({
      config,
      publicPort: 10100,
      configDir: root,
      pickerPlatform: "darwin",
      hostEnv: {},
      desiredClients: () => ({ desktop: false, cli: true }),
      startProxy: (_port, opts) => startConnectProxy(0, opts),
      fetchImpl: (async (_url, init) => {
        seenRelay.push(await new Response(init?.body).text());
        return Response.json({ via: "relay" });
      }) as typeof fetch,
      dispatch: async req => {
        seenRouter.push(await req.text());
        return Response.json({ via: "router" });
      },
    });
    expect(mac).not.toBeNull();
    try {
      const nativeBody = JSON.stringify({ model: "claude-sonnet-4-6" });
      const aliasBody = JSON.stringify({ model: "ocx-claude-openai--gpt-5.4" });
      const r1 = await fetch(`https://127.0.0.1:${mac!.listener.port}/v1/messages`, {
        method: "POST",
        headers: { "user-agent": "claude-cli/2.1.337 (external, claude-desktop)", "content-type": "application/json" },
        body: nativeBody,
        tls: { rejectUnauthorized: false },
      });
      const r2 = await fetch(`https://127.0.0.1:${mac!.listener.port}/v1/messages`, {
        method: "POST",
        headers: { "user-agent": "claude-cli/2.1.337 (external, claude-desktop)", "content-type": "application/json" },
        body: aliasBody,
        tls: { rejectUnauthorized: false },
      });
      expect(await r1.json()).toEqual({ via: "relay" });
      expect(await r2.json()).toEqual({ via: "router" });
      expect(seenRelay).toEqual([nativeBody]);
      expect(seenRouter).toEqual([aliasBody]);
    } finally {
      await mac!.stop();
    }
  } finally {
    if (previousClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previousClaude;
  }
});
