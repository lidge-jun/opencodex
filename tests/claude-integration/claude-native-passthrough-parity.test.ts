import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureClaudeInbound, clearClaudeInboundDebug, getClaudeInboundDebugEntries } from "../../src/claude/inbound-debug";
import { normalizeNativeAnthropicBaseUrl, upstreamRelayUrl } from "../../src/claude/intercept/upstream-relay-url";
import { resetDebugSettingsForTests, setDebugSettings } from "../../src/lib/debug-settings";
import { handleClaudeCountTokens, handleClaudeMessages } from "../../src/server/claude-messages";
import { normalizeNativeCacheControlScope } from "../../src/server/messages-shared";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import type { OcxConfig } from "../../src/types";

let testDir = "";
let previousHome: string | undefined;
let isolatedCodexHome: IsolatedCodexHome | null = null;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  isolatedCodexHome = installIsolatedCodexHome("ocx-claude-parity-");
  testDir = mkdtempSync(join(tmpdir(), "ocx-claude-parity-"));
  process.env.OPENCODEX_HOME = testDir;
});

afterEach(() => {
  resetDebugSettingsForTests();
  clearClaudeInboundDebug();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  isolatedCodexHome?.restore();
  isolatedCodexHome = null;
  if (testDir) removeTreeWithRetry(testDir);
});

const OAUTH_HEADERS = {
  "content-type": "application/json",
  "anthropic-version": "2023-06-01",
  "anthropic-beta": "claude-code-20250219,oauth-2025-04-20,message-threads-2026-08-12",
  authorization: "Bearer sk-ant-oat01-fixture",
  "user-agent": "claude-cli/2.1.340 (external, cli)",
};

describe("native Anthropic passthrough URL normalization (cc-switch 49e07f6 parity)", () => {
  test("normalizeNativeAnthropicBaseUrl strips full endpoint suffixes and /v1 while preserving gateway prefixes including /claude", () => {
    const joinMessages = (base: string, path = "/v1/messages") =>
      upstreamRelayUrl(normalizeNativeAnthropicBaseUrl(base), `https://api.anthropic.com${path}`).href;

    expect(joinMessages("https://opencode.ai/zen/go/v1/chat/completions"))
      .toBe("https://opencode.ai/zen/go/v1/messages");
    expect(joinMessages("https://host.example/v1/chat/completions"))
      .toBe("https://host.example/v1/messages");
    expect(joinMessages("https://host.example/chat/completions/"))
      .toBe("https://host.example/v1/messages");
    expect(joinMessages("https://host.example/v1/messages"))
      .toBe("https://host.example/v1/messages");
    expect(joinMessages("https://host.example/v1/messages/", "/v1/messages/count_tokens"))
      .toBe("https://host.example/v1/messages/count_tokens");
    // Gateway prefixes including /claude must be preserved on both Messages and count_tokens.
    expect(joinMessages("https://gateway.example/claude/v1/messages"))
      .toBe("https://gateway.example/claude/v1/messages");
    expect(joinMessages("https://gateway.example/claude/v1/messages", "/v1/messages/count_tokens"))
      .toBe("https://gateway.example/claude/v1/messages/count_tokens");
    expect(joinMessages("https://gateway.example/claude/v1/messages/count_tokens"))
      .toBe("https://gateway.example/claude/v1/messages");
    expect(joinMessages("https://host.example/api/V1/Messages/?k=1#frag", "/v1/messages?beta=true"))
      .toBe("https://host.example/api/v1/messages?k=1&beta=true");
    expect(joinMessages("https://host.example/v1", "/v1/messages?beta=true"))
      .toBe("https://host.example/v1/messages?beta=true");
    expect(joinMessages("https://opencode.ai/zen/go/v1/"))
      .toBe("https://opencode.ai/zen/go/v1/messages");
    // Plain prefixes without endpoint suffixes remain intact.
    expect(joinMessages("https://gateway.example/anthropic", "/v1/messages?beta=true"))
      .toBe("https://gateway.example/anthropic/v1/messages?beta=true");
    expect(joinMessages("https://openrouter.ai/api"))
      .toBe("https://openrouter.ai/api/v1/messages");
  });

  test("generic upstreamRelayUrl keeps configured prefixes intact on non-Messages HTTP and WebSocket relays", () => {
    expect(upstreamRelayUrl("https://gateway.example/v1/messages", "https://api.anthropic.com/api/claude_cli/bootstrap?v=1").href)
      .toBe("https://gateway.example/v1/messages/api/claude_cli/bootstrap?v=1");
    expect(upstreamRelayUrl("https://gateway.example/claude", "https://api.anthropic.com/v1/session/ws?token=1").href)
      .toBe("https://gateway.example/claude/v1/session/ws?token=1");
    expect(upstreamRelayUrl("https://gateway.example/prefix/?k=a#frag", "https://api.anthropic.com/api/oauth/profile?k=b").href)
      .toBe("https://gateway.example/prefix/api/oauth/profile?k=a&k=b");
  });

  test.each([
    ["/v1", "/v1/messages?beta=true", "/v1/messages?beta=true"],
    ["/v1/", "/v1/messages/count_tokens", "/v1/messages/count_tokens"],
    ["/v1/messages", "/v1/messages?beta=true", "/v1/messages?beta=true"],
    ["/v1/messages/", "/v1/messages/count_tokens", "/v1/messages/count_tokens"],
    ["/zen/go/v1/chat/completions", "/v1/messages", "/zen/go/v1/messages"],
    ["/chat/completions", "/v1/messages", "/v1/messages"],
    ["/claude/v1/messages", "/v1/messages", "/claude/v1/messages"],
    ["/claude/v1/messages", "/v1/messages/count_tokens", "/claude/v1/messages/count_tokens"],
    ["/claude/v1/messages/count_tokens", "/v1/messages", "/claude/v1/messages"],
    ["/anthropic?api=1#frag", "/v1/messages?beta=true", "/anthropic/v1/messages?api=1&beta=true"],
  ])("native passthrough normalizes anthropicBaseUrl suffix %s for %s -> %s", async (baseSuffix, requestPath, expectedPath) => {
    const seenPaths: string[] = [];
    const upstream = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        seenPaths.push(url.pathname + url.search);
        if (url.pathname.endsWith("/count_tokens")) return Response.json({ input_tokens: 12 });
        return Response.json({
          id: "msg_ok", type: "message", role: "assistant", model: "claude-sonnet-5",
          content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      },
    });
    try {
      const origin = upstream.url.origin;
      const config = {
        providers: {},
        claudeCode: { anthropicBaseUrl: `${origin}${baseSuffix}` },
      } as OcxConfig;
      const isCount = requestPath.startsWith("/v1/messages/count_tokens");
      const req = new Request(`http://localhost${requestPath}`, {
        method: "POST",
        headers: OAUTH_HEADERS,
        body: JSON.stringify({ model: "claude-sonnet-5", max_tokens: 16, stream: false, messages: [{ role: "user", content: "hi" }] }),
      });
      const res = isCount
        ? await handleClaudeCountTokens(req, config)
        : await handleClaudeMessages(req, config, { model: "claude-sonnet-5", provider: "anthropic-native" });
      expect(res.status).toBe(200);
      await res.text();
      expect(seenPaths).toEqual([expectedPath]);
    } finally {
      await upstream.stop(true);
    }
  });

  test.each([
    ["/v1/messages", false],
    ["/v1/messages/count_tokens", true],
  ] as const)("malformed anthropicBaseUrl returns owned 502 error response on %s instead of throwing", async (requestPath, isCount) => {
    const config = {
      providers: {},
      claudeCode: { anthropicBaseUrl: "http://[::1" },
    } as OcxConfig;
    const req = new Request(`http://localhost${requestPath}`, {
      method: "POST",
      headers: OAUTH_HEADERS,
      body: JSON.stringify({ model: "claude-sonnet-5", max_tokens: 16, stream: false, messages: [{ role: "user", content: "hi" }] }),
    });
    const res = isCount
      ? await handleClaudeCountTokens(req, config)
      : await handleClaudeMessages(req, config, { model: "claude-sonnet-5", provider: "anthropic-native" });
    expect(res.status).toBe(502);
    const body = await res.json() as { type?: string; error?: { type?: string } };
    expect(body.type).toBe("error");
    expect(body.error?.type).toBe("api_error");
  });
});

describe("native Anthropic passthrough request header hygiene", () => {
  test("strips content-encoding and proxy-connection after decompressing inbound JSON", async () => {
    let seenContentEncoding: string | null = "unset";
    let seenProxyConnection: string | null = "unset";
    let seenBody = "";
    const upstream = Bun.serve({
      port: 0,
      async fetch(req) {
        seenContentEncoding = req.headers.get("content-encoding");
        seenProxyConnection = req.headers.get("proxy-connection");
        seenBody = await req.text();
        return Response.json({
          id: "msg_gzip", type: "message", role: "assistant", model: "claude-sonnet-5",
          content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      },
    });
    try {
      const payload = JSON.stringify({ model: "claude-sonnet-5", max_tokens: 16, stream: false, messages: [{ role: "user", content: "hi" }] });
      const compressed = gzipSync(Buffer.from(payload, "utf8"));
      const req = new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { ...OAUTH_HEADERS, "content-encoding": "gzip", "proxy-connection": "keep-alive" },
        body: compressed,
      });
      const config = { providers: {}, claudeCode: { anthropicBaseUrl: upstream.url.origin } } as OcxConfig;
      const res = await handleClaudeMessages(req, config, { model: "claude-sonnet-5", provider: "anthropic-native" });
      expect(res.status).toBe(200);
      await res.text();
      expect(seenContentEncoding).toBeNull();
      expect(seenProxyConnection).toBeNull();
      expect(JSON.parse(seenBody)).toMatchObject({ model: "claude-sonnet-5" });
    } finally {
      await upstream.stop(true);
    }
  });
});

describe("managed native Messages global cache scope normalization (CLIProxyAPI 30828f5 parity)", () => {
  test("drops scope: global after any narrower breakpoint in tools -> system -> messages -> top-level order", () => {
    const body: Record<string, unknown> = {
      tools: [
        { name: "Bash", input_schema: { type: "object", properties: { cache_control: { type: "ephemeral", scope: "global" } } }, cache_control: { type: "ephemeral" } },
      ],
      system: [
        { type: "text", text: "a", cache_control: { type: "ephemeral", ttl: "1h", scope: "global" } },
        { type: "text", text: "b", cache_control: { type: "ephemeral", ttl: "1h" } },
      ],
      messages: [
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_1",
              content: [{ type: "text", text: "r", cache_control: { type: "ephemeral", ttl: "1h", scope: "global" } }],
            },
          ],
        },
      ],
      cache_control: { type: "ephemeral", ttl: "1h", scope: "global" },
    };

    expect(normalizeNativeCacheControlScope(body)).toBe(true);
    expect((body.system as any)[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect((body.messages as any)[0].content[0].content[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(body.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    // Data field inside input_schema must stay untouched.
    expect((body.tools as any)[0].input_schema.properties.cache_control).toEqual({ type: "ephemeral", scope: "global" });
  });

  test("preserves valid leading scope: global breakpoints when no narrower breakpoint precedes them", () => {
    const body: Record<string, unknown> = {
      tools: [{ name: "Read", cache_control: { type: "ephemeral", ttl: "1h", scope: "global" } }],
      system: [
        { type: "text", text: "a", cache_control: { type: "ephemeral", ttl: "1h", scope: "global" } },
        { type: "text", text: "b", cache_control: { type: "ephemeral", ttl: "1h" } },
      ],
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    };

    expect(normalizeNativeCacheControlScope(body)).toBe(false);
    expect((body.tools as any)[0].cache_control.scope).toBe("global");
    expect((body.system as any)[0].cache_control.scope).toBe("global");
  });

  test("evaluates nested tool_result content breakpoints before the enclosing tool_result breakpoint", () => {
    const body: Record<string, unknown> = {
      messages: [
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_nested",
              content: [{ type: "text", text: "narrower", cache_control: { type: "ephemeral" } }],
              cache_control: { type: "ephemeral", ttl: "1h", scope: "global" },
            },
          ],
        },
      ],
    };
    expect(normalizeNativeCacheControlScope(body)).toBe(true);
    expect((body.messages as any)[0].content[0].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  test("traverses content-backed document sources while leaving binary sources untouched", () => {
    const body: Record<string, unknown> = {
      messages: [
        {
          role: "user",
          content: [
            {
              type: "document",
              source: {
                type: "base64",
                media_type: "application/pdf",
                data: "JVBERi0x",
                nested: { cache_control: { type: "ephemeral", scope: "global" } },
              },
            },
            {
              type: "document",
              source: {
                type: "content",
                content: [
                  { type: "text", text: "narrower doc block", cache_control: { type: "ephemeral" } },
                  { type: "text", text: "later global doc block", cache_control: { type: "ephemeral", ttl: "1h", scope: "global" } },
                ],
              },
            },
            { type: "text", text: "after doc", cache_control: { type: "ephemeral", ttl: "1h", scope: "global" } },
          ],
        },
      ],
    };

    expect(normalizeNativeCacheControlScope(body)).toBe(true);
    const content = (body.messages as any)[0].content;
    // Opaque binary source is not traversed.
    expect(content[0].source.nested.cache_control).toEqual({ type: "ephemeral", scope: "global" });
    // Content-backed document source breakpoints are normalized and advance narrower-scope state.
    expect(content[1].source.content[1].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(content[2].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  test("managed native Messages route normalizes global scope after a narrower breakpoint before upstream send", async () => {
    const releaseSpend = acquireOwnedSpendHome();
    let captured: Record<string, unknown> | null = null;
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        captured = await req.json() as Record<string, unknown>;
        return Response.json({
          id: "msg_managed", type: "message", role: "assistant", model: "claude-sonnet-5",
          content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      },
    });
    try {
      const config = {
        port: 0,
        defaultProvider: "managed-anthropic",
        protocols: { rollout: { managedMessagesNative: true } },
        providers: {
          "managed-anthropic": {
            adapter: "anthropic", authMode: "key", apiKey: "sk-ant-managed",
            baseUrl: `http://127.0.0.1:${upstream.port}`, allowPrivateNetwork: true,
            models: ["claude-sonnet-5"],
          },
        },
      } as unknown as OcxConfig;
      const body: Record<string, unknown> = {
        model: "managed-anthropic/claude-sonnet-5",
        max_tokens: 64,
        stream: false,
        tools: [{ name: "Bash", input_schema: { type: "object" }, cache_control: { type: "ephemeral" } }],
        system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral", ttl: "1h", scope: "global" } }],
        messages: [{ role: "user", content: "hi" }],
      };
      const req = new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const res = await handleClaudeMessages(req, config, { model: "claude-sonnet-5", provider: "managed-anthropic" });
      expect(res.status).toBe(200);
      await res.text();
      expect((captured as any)?.system?.[0]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    } finally {
      await upstream.stop(true);
      releaseSpend();
    }
  });
});

describe("issue #9498 thread error preservation and redacted debug shape", () => {
  test("native passthrough preserves closed thread_unsupported_request detail on 4xx while stripping untrusted codes and 5xx", async () => {
    const sentinel = "zq7Vb2LmN4pX9tR1sK8wD3fH6jY0cA5e";
    let mode: "known" | "untrusted" | "server500" = "known";
    const upstream = Bun.serve({
      port: 0,
      fetch() {
        return Response.json({
          type: "error",
          error: {
            type: mode === "server500" ? "api_error" : "invalid_request_error",
            message: `raw upstream ${sentinel}`,
            details: { error_code: mode === "untrusted" ? sentinel : "thread_unsupported_request" },
          },
        }, { status: mode === "server500" ? 500 : 400 });
      },
    });
    try {
      const config = { providers: {}, claudeCode: { anthropicBaseUrl: upstream.url.origin } } as OcxConfig;
      const threadedBody = {
        model: "claude-opus-5-5",
        max_tokens: 64,
        stream: false,
        thread: { type: "continue", previous_message_id: "msg_turn_one" },
        messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] }],
      };

      mode = "known";
      const knownRes = await handleClaudeMessages(
        new Request("http://localhost/v1/messages", { method: "POST", headers: OAUTH_HEADERS, body: JSON.stringify(threadedBody) }),
        config,
        { model: "claude-opus-5-5", provider: "anthropic-native" },
      );
      expect(knownRes.status).toBe(400);
      const knownText = await knownRes.text();
      expect(knownText).not.toContain(sentinel);
      expect(JSON.parse(knownText)).toMatchObject({
        type: "error",
        error: {
          type: "invalid_request_error",
          details: { error_code: "thread_unsupported_request" },
        },
      });

      mode = "untrusted";
      const untrustedRes = await handleClaudeMessages(
        new Request("http://localhost/v1/messages", { method: "POST", headers: OAUTH_HEADERS, body: JSON.stringify(threadedBody) }),
        config,
        { model: "claude-opus-5-5", provider: "anthropic-native" },
      );
      expect(untrustedRes.status).toBe(400);
      const untrustedText = await untrustedRes.text();
      expect(untrustedText).not.toContain(sentinel);
      expect(JSON.parse(untrustedText).error.details).toBeUndefined();

      mode = "server500";
      const serverErrRes = await handleClaudeMessages(
        new Request("http://localhost/v1/messages", { method: "POST", headers: OAUTH_HEADERS, body: JSON.stringify(threadedBody) }),
        config,
        { model: "claude-opus-5-5", provider: "anthropic-native" },
      );
      expect(serverErrRes.status).toBe(500);
      const serverErrText = await serverErrRes.text();
      expect(serverErrText).not.toContain(sentinel);
      expect(JSON.parse(serverErrText).error.details).toBeUndefined();
    } finally {
      await upstream.stop(true);
    }
  });

  test("captureClaudeInbound records only closed threadType and boolean hasPreviousMessageId without raw IDs", () => {
    setDebugSettings({ claude: true });
    captureClaudeInbound("messages", {
      model: "claude-opus-5-5",
      thread: { type: "continue", previous_message_id: "msg_secret_anchor_12345" },
      messages: [{ role: "user", content: "hi" }],
    });
    captureClaudeInbound("messages", {
      model: "claude-opus-5-5",
      thread: { type: "create" },
      messages: [{ role: "user", content: "hi" }],
    });
    captureClaudeInbound("messages", {
      model: "claude-opus-5-5",
      thread: { type: "attacker_arbitrary_string", previous_message_id: "   " },
      messages: [{ role: "user", content: "hi" }],
    });
    const [malformed, created, continued] = getClaudeInboundDebugEntries();
    expect(continued?.threadType).toBe("continue");
    expect(continued?.hasPreviousMessageId).toBe(true);
    expect(created?.threadType).toBe("create");
    expect(created?.hasPreviousMessageId).toBe(false);
    expect(malformed?.threadType).toBeUndefined();
    expect(malformed?.hasPreviousMessageId).toBe(false);
    const serialized = JSON.stringify([malformed, created, continued]);
    expect(serialized).not.toContain("msg_secret_anchor_12345");
    expect(serialized).not.toContain("attacker_arbitrary_string");
  });
});
