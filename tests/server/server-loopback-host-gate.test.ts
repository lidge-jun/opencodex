import { describe, expect, spyOn, test } from "bun:test";
import { isAllowedRequestOrigin, isLoopbackRequestHost } from "../../src/server/auth-cors";
import type { OcxConfig } from "../../src/types";

// A loopback bind: isApiAuthRequired() is false, so admission runs through the
// Host/Origin branch these tests exercise.
const loopbackConfig = { hostname: "127.0.0.1" } as OcxConfig;

function request(host: string, origin?: string): Request {
  const headers: Record<string, string> = { Host: host };
  if (origin) headers.Origin = origin;
  return new Request("http://x/v1/models", { headers });
}

describe("isLoopbackRequestHost", () => {
  test("a forwarded loopback port is still loopback (ssh -L 20100:localhost:10100)", () => {
    // Regression: coupling loopback identity to port equality 403'd the entire /v1/*
    // data plane whenever the client reached the proxy through a forwarded port.
    expect(isLoopbackRequestHost("localhost:20100")).toBe(true);
    expect(isLoopbackRequestHost("127.0.0.1:20100")).toBe(true);
    expect(isLoopbackRequestHost("[::1]:20100")).toBe(true);
  });

  test("the proxy's own port, a bare host, and a missing Host stay allowed", () => {
    expect(isLoopbackRequestHost("localhost:10100")).toBe(true);
    expect(isLoopbackRequestHost("localhost")).toBe(true);
    expect(isLoopbackRequestHost("127.0.0.1")).toBe(true);
    expect(isLoopbackRequestHost(null)).toBe(true);
  });

  test("a non-loopback hostname is refused on every port", () => {
    // The hostname check is the real DNS-rebinding boundary; it must not depend on
    // which port the attacker names.
    expect(isLoopbackRequestHost("attacker.test:10100")).toBe(false);
    expect(isLoopbackRequestHost("attacker.test:20100")).toBe(false);
    expect(isLoopbackRequestHost("192.168.1.5:10100")).toBe(false);
    expect(isLoopbackRequestHost("example.com")).toBe(false);
  });

  test("names that merely look loopback are refused", () => {
    // These are the DNS-rebinding shapes that matter: a hostname the attacker controls
    // which either embeds "localhost"/"127.0.0.1" as a label or resolves to loopback.
    expect(isLoopbackRequestHost("localhost.attacker.com")).toBe(false);
    expect(isLoopbackRequestHost("127.0.0.1.attacker.com")).toBe(false);
    expect(isLoopbackRequestHost("127.0.0.1.nip.io")).toBe(false);
    expect(isLoopbackRequestHost("localtest.me")).toBe(false);
    // Cyrillic "о" in "lоcalhost" — the URL parser punycodes it, so it must not match.
    expect(isLoopbackRequestHost("l\u043Ecalhost:20100")).toBe(false);
    // Not loopback despite the shape.
    expect(isLoopbackRequestHost("0.0.0.0:20100")).toBe(false);
    expect(isLoopbackRequestHost("127.0.0.2:20100")).toBe(false);
  });

  test("alternative spellings of real loopback are accepted (URL normalization)", () => {
    expect(isLoopbackRequestHost("127.1:20100")).toBe(true);
    expect(isLoopbackRequestHost("2130706433:20100")).toBe(true);
    expect(isLoopbackRequestHost("LOCALHOST:20100")).toBe(true);
    // `curl http://localhost.:20100/` sends the FQDN form; it is the same host.
    expect(isLoopbackRequestHost("localhost.:20100")).toBe(true);
    expect(isLoopbackRequestHost("localhost.")).toBe(true);
  });

  test("characterization: an unparseable Host still fails open", () => {
    // Pre-existing behavior of `if (!parsed) return true`, unchanged by the port-check
    // removal and not browser-reachable (a browser composes Host from its own connection).
    // Pinned here so tightening it is a deliberate change with a failing test, not a
    // silent drift. See the scope note in isLoopbackRequestHost.
    expect(isLoopbackRequestHost("attacker.test:99999")).toBe(true);
    expect(isLoopbackRequestHost("attacker test:80")).toBe(true);
  });
});

describe("isAllowedRequestOrigin over a forwarded port", () => {
  test("a CLI with no Origin reaches the data plane through the forward", () => {
    // Codex CLI, Claude Code and curl send no Origin at all, so this path — not CORS —
    // is what made a forwarded proxy look completely dead.
    expect(isAllowedRequestOrigin(request("localhost:20100"), loopbackConfig)).toBe(true);
  });

  test("a browser Origin on the forwarded port is allowed", () => {
    expect(
      isAllowedRequestOrigin(request("localhost:20100", "http://localhost:20100"), loopbackConfig),
    ).toBe(true);
  });

  test("a non-loopback Host is still refused with and without an Origin", () => {
    expect(isAllowedRequestOrigin(request("attacker.test:20100"), loopbackConfig)).toBe(false);
    expect(
      isAllowedRequestOrigin(request("attacker.test:20100", "http://attacker.test:20100"), loopbackConfig),
    ).toBe(false);
  });

  test("a loopback Host with a non-loopback Origin is still refused", () => {
    expect(
      isAllowedRequestOrigin(request("localhost:20100", "http://attacker.test"), loopbackConfig),
    ).toBe(false);
  });
});

describe("isAllowedRequestOrigin with extension origins", () => {
  test("admits only the configured browser extension authority", () => {
    const config = {
      ...loopbackConfig,
      corsAllowOrigins: ["chrome-extension://modkelfkcfjpgbfmnbnllalkiogfofh"],
    } as OcxConfig;

    expect(
      isAllowedRequestOrigin(
        request("localhost:10100", "chrome-extension://modkelfkcfjpgbfmnbnllalkiogfofh"),
        config,
      ),
    ).toBe(true);
    expect(
      isAllowedRequestOrigin(
        request("localhost:10100", "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
        config,
      ),
    ).toBe(false);
    expect(
      isAllowedRequestOrigin(
        request("localhost:10100", "moz-extension://modkelfkcfjpgbfmnbnllalkiogfofh"),
        config,
      ),
    ).toBe(false);

    expect(
      isAllowedRequestOrigin(
        request("localhost:10100", "chrome-extension://modkelfkcfjpgbfmnbnllalkiogfofh"),
        { ...loopbackConfig, corsAllowOrigins: ["*"] } as OcxConfig,
      ),
    ).toBe(false);
  });
});

describe("one-shot Cursor tool trace over the real loopback listener", () => {
  test("the local capability is independent of a session id, and only enums survive", async () => {
    const { create, toBinary } = await import("@bufbuild/protobuf");
    const { createServer } = await import("node:http2");
    const { AgentServerMessageSchema, ExecServerMessageSchema, InteractionUpdateSchema, McpArgsSchema } =
      await import("../../src/adapters/cursor/gen/agent_pb");
    const { encodeConnectFrame } = await import("../../src/adapters/cursor/framing");
    const { CURSOR_TOOL_TRACE_PATH, CURSOR_TOOL_TRACE_HEADER } =
      await import("../../src/server/management/cursor-tool-trace-routes");
    const { startManagementServerFixture, settleServerAuthFixture, managementHeaders } =
      await import("../helpers/server-auth-fixture");
    const { installIsolatedCodexHome } = await import("../helpers/isolated-codex-home");
    const { waitForNativeMainStartupGate } = await import("../../src/codex/native-profile-startup");
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { removeTreeWithRetry } = await import("../helpers/remove-tree");
    const previousHome = process.env.OPENCODEX_HOME;
    const home = mkdtempSync(join(tmpdir(), "ocx-cursor-tool-trace-"));
    const isolated = installIsolatedCodexHome("ocx-cursor-tool-trace-codex-");
    const upstream = createServer();
    const sessions = new Set<import("node:http2").ServerHttp2Session>();
    const upstreamHeaders: Array<import("node:http2").IncomingHttpHeaders> = [];
    const needle = "mcp__codex_app__send_message_to_thread";
    const marker = "fixture_private_value";
    const fixtureText = `CallDynamicTool({"toolName":"send_message_to_thread"}) [Tool Result] ${marker}`;
    const encoder = new TextEncoder();
    const textFrame = create(AgentServerMessageSchema, {
      message: { case: "interactionUpdate", value: create(InteractionUpdateSchema, {
        message: { case: "textDelta", value: { text: fixtureText } },
      }) },
    });
    const toolFrame = (name: string) => create(AgentServerMessageSchema, {
      message: { case: "execServerMessage", value: create(ExecServerMessageSchema, {
        message: { case: "mcpArgs", value: create(McpArgsSchema, {
          providerIdentifier: "opencodex-responses", toolName: name, name,
          toolCallId: marker, args: { [name === needle ? "prompt" : "input"]: encoder.encode(JSON.stringify(marker)) },
        }) },
      }) },
    });
    type Fixture = "text" | "tool" | "exec" | "error" | "trailers_error" | "hold";
    let next: Fixture = "text";
    upstream.on("session", session => {
      sessions.add(session);
      session.once("close", () => sessions.delete(session));
      session.on("error", () => {});
    });
    upstream.on("stream", (stream, headers) => {
      upstreamHeaders.push(headers);
      stream.on("error", () => {});
      stream.once("data", () => {
        if (next === "trailers_error") {
          stream.respond({ ":status": 200, "content-type": "application/grpc", "grpc-status": "14" }, { endStream: true });
          return;
        }
        stream.respond({ ":status": 200, "content-type": "application/connect+proto" });
        if (next !== "error") stream.write(encodeConnectFrame(toBinary(AgentServerMessageSchema, textFrame)));
        if (next === "tool" || next === "exec") {
          const tool = next === "tool" ? needle : "exec";
          stream.write(encodeConnectFrame(toBinary(AgentServerMessageSchema, toolFrame(tool))));
        }
        if (next === "hold") return;
        stream.end(encodeConnectFrame(encoder.encode(next === "error"
          ? JSON.stringify({ error: { code: "unavailable", message: marker } }) : "{}"), { endStream: true }));
      });
    });
    let fixture: Awaited<ReturnType<typeof startManagementServerFixture>> | undefined;
    try {
      await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
      const address = upstream.address();
      if (!address || typeof address === "string") throw new Error("fixture did not bind");
      fixture = await startManagementServerFixture(home, {
        hostname: "127.0.0.1", port: 0, defaultProvider: "trace-fixture", providers: {
          "trace-fixture": {
            adapter: "cursor", baseUrl: `http://127.0.0.1:${address.port}`,
            apiKey: "fixture-cursor-key", allowPrivateNetwork: true, liveModels: false,
            defaultModel: "gemini-4-argon", models: ["gemini-4-argon"],
          },
        },
      });
      await waitForNativeMainStartupGate();
      const url = (path: string) => new URL(path, fixture!.server.url);
      const arm = (headers = managementHeaders()) => fetch(url(CURSOR_TOOL_TRACE_PATH), { method: "POST", headers });
      const read = (ticket: string, headers = managementHeaders()) => {
        headers.set(CURSOR_TOOL_TRACE_HEADER, ticket);
        return fetch(url(CURSOR_TOOL_TRACE_PATH), { headers });
      };
      const post = (ticket?: string, toolChoice?: "none", path = "/v1/responses", stream = true, extra?: HeadersInit, execKind?: "custom" | "function") => {
        const headers = new Headers(extra);
        headers.set("content-type", "application/json");
        headers.set("x-session-id", "same-fixture-session");
        if (ticket !== undefined) headers.set(CURSOR_TOOL_TRACE_HEADER, ticket);
        return fetch(url(path), { method: "POST", headers, body: JSON.stringify({
          model: "trace-fixture/gemini-4-argon", input: marker, stream,
          tools: execKind ? [{ type: "namespace", name: "functions", tools: [{
            type: execKind, name: "exec", description: marker,
            ...(execKind === "function" ? { parameters: { type: "object", properties: { prompt: { type: "string" } } } } : {}),
          }] }] : [{ type: "namespace", name: "mcp__codex_app", description: marker, tools: [{
            type: "function", name: "send_message_to_thread", description: marker,
            parameters: { type: "object", properties: { prompt: { type: "string" } } },
          }] }],
          ...(toolChoice ? { tool_choice: toolChoice } : {}),
        }) });
      };

      expect([401, 403, 404]).toContain((await arm(new Headers())).status);
      expect((await arm(managementHeaders({ forwarded: "for=192.0.2.1" }))).status).toBe(404);
      expect((await fetch(url(CURSOR_TOOL_TRACE_PATH), {
        method: "POST", headers: managementHeaders(), body: "{}",
      })).status).toBe(400);
      const armed = await arm();
      expect(armed.status).toBe(201);
      expect(armed.headers.get("cache-control")).toBe("no-store");
      const { ticket } = await armed.json() as { ticket: string };
      expect(ticket).toMatch(/^[a-f0-9]{64}$/);
      expect((await read(ticket)).status).toBe(202);
      expect((await post(ticket, undefined, "/v1/chat/completions")).status).toBe(404);
      expect((await post(ticket, undefined, "/v1/responses?ignored=1")).status).toBe(404);
      expect((await post(ticket, undefined, "/v1/responses", true, { "x-forwarded-for": "192.0.2.1" })).status).toBe(404);
      expect((await post("0".repeat(64))).status).toBe(404);
      expect((await post(ticket, undefined, "/v1/responses", true, { upgrade: "websocket" })).status).toBe(404);
      expect(upstreamHeaders).toHaveLength(0);
      const unarmed = await post();
      expect(await unarmed.text()).toContain(marker);
      expect(await (await read(ticket)).json()).toEqual({ state: "armed" });

      const streamed = await post(ticket);
      expect(await streamed.text()).toContain(marker);
      const trace = await read(ticket);
      expect(trace.status).toBe(200);
      expect(await trace.json()).toEqual({
        declared: "direct", cursor_wire: ["direct"], cursor_return: ["text"], relay: ["text"],
      });
      expect((await read(ticket)).status).toBe(404);
      expect((await post(ticket)).status).toBe(404);

      async function run(selected: Fixture, choice?: "none", stream = true, execKind?: "custom" | "function") {
        next = selected;
        const { ticket: handle } = await (await arm()).json() as { ticket: string };
        await (await post(handle, choice, "/v1/responses", stream, undefined, execKind)).text();
        const report = await read(handle);
        expect(report.status).toBe(200);
        const raw = await report.text();
        for (const value of [handle, needle, marker, "same-fixture-session", "fixture-cursor-key"]) {
          expect(raw).not.toContain(value);
        }
        return JSON.parse(raw);
      }
      expect(await run("tool", undefined, false)).toEqual({
        declared: "direct", cursor_wire: ["direct"], cursor_return: ["tool", "text"], relay: ["tool", "text"],
      });
      expect(await run("tool", "none")).toEqual({
        declared: "direct", cursor_wire: ["absent"], cursor_return: ["tool", "text"], relay: ["text", "adapter_error"],
      });
      expect(await run("error")).toEqual({
        declared: "direct", cursor_wire: ["direct"], cursor_return: ["upstream_error"], relay: ["adapter_error"],
      });
      expect(await run("trailers_error")).toEqual({
        declared: "direct", cursor_wire: ["direct"], cursor_return: ["upstream_error"], relay: ["adapter_error"],
      });
      expect(await run("text", undefined, true, "custom")).toEqual({
        declared: "exec_only", cursor_wire: ["exec_only"], cursor_return: ["text"], relay: ["text"],
        nested_tool: "unknown",
      });
      for (const stream of [true, false]) {
        expect(await run("exec", undefined, stream, "function")).toEqual({
          declared: "absent", cursor_wire: ["absent"], cursor_return: ["text"], relay: ["text"],
        });
        expect(await run("exec", undefined, stream, "custom")).toEqual({
          declared: "exec_only", cursor_wire: ["exec_only"], cursor_return: ["tool", "text"], relay: ["tool", "text"],
          nested_tool: "unknown",
        });
      }
      next = "hold";
      const { ticket: cancelledTicket } = await (await arm()).json() as { ticket: string };
      const held = await post(cancelledTicket);
      const reader = held.body!.getReader();
      const decoder = new TextDecoder();
      let output = "";
      while (!output.includes(marker)) {
        const { value, done } = await reader.read();
        if (done) break;
        output += decoder.decode(value, { stream: true });
      }
      expect(output).toContain(marker);
      expect(await (await read(cancelledTicket)).json()).toEqual({ state: "running" });
      await reader.cancel();
      let cancelled: Response;
      for (let attempt = 0; ; attempt++) {
        cancelled = await read(cancelledTicket);
        if (cancelled.status !== 202 || attempt === 50) break;
        await cancelled.text();
        await Bun.sleep(10);
      }
      expect(cancelled.status).toBe(200);
      expect(await cancelled.json()).toEqual({
        declared: "direct", cursor_wire: ["direct"], cursor_return: ["text"], relay: ["text"],
      });
      expect(upstreamHeaders.length).toBeGreaterThanOrEqual(7);
      expect(upstreamHeaders.every(headers => !(CURSOR_TOOL_TRACE_HEADER in headers))).toBe(true);
    } finally {
      try { await fixture?.close(); } finally {
        for (const session of sessions) session.destroy();
        await new Promise<void>(resolve => upstream.close(() => resolve()));
        await settleServerAuthFixture(home, isolated.path);
        isolated.restore();
        if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
        else process.env.OPENCODEX_HOME = previousHome;
        removeTreeWithRetry(home);
      }
    }
  });
});

describe("Cursor tool trace authority and expiry", () => {
  test("one claim per process config, four pending entries, late reports cannot survive expiry", async () => {
    const { CURSOR_TOOL_TRACE_PATH, CURSOR_TOOL_TRACE_HEADER, claimCursorToolTrace, handleCursorToolTraceRoutes } =
      await import("../../src/server/management/cursor-tool-trace-routes");
    const { runWithRequestPeer } = await import("../../src/lib/request-peer-scope");
    const url = new URL(CURSOR_TOOL_TRACE_PATH, "http://127.0.0.1");
    const config = { ...loopbackConfig };
    const sibling = { ...config };
    const deadlineClock = spyOn(performance, "now").mockReturnValue(1000);
    const route = async (method: "GET" | "POST", ticket?: string, opts?: Record<string, unknown>) =>
      (await runWithRequestPeer({ local: true }, () =>
        handleCursorToolTraceRoutes({
          config, url, req: new Request(url, { method, headers: ticket ? { [CURSOR_TOOL_TRACE_HEADER]: ticket } : {} }),
          trustedLoopbackIngress: true, principal: "admin-token", ...opts,
        } as import("../../src/server/management/context").ManagementContext)))!;
    try {
      expect((await route("POST", undefined, { principal: "gui-session" })).status).toBe(404);
      expect((await route("POST", undefined, { trustedLoopbackIngress: false })).status).toBe(404);
      expect((await route("POST", undefined, { config: { ...config, hostname: "0.0.0.0" } })).status).toBe(404);
      expect((await route("POST", undefined, { config: { ...config, runtimeRole: "hub" } })).status).toBe(404);
      expect((await route("POST", undefined, { req: new Request(url, { method: "POST", body: "{}" }) })).status).toBe(400);
      expect((await route("GET", undefined, {
        req: new Request(url, { method: "GET", headers: { "content-length": "5" } }),
      })).status).toBe(400);
      const lockedReq = new Request(url, { method: "POST", body: new ReadableStream({ start() {} }), duplex: "half" } as RequestInit);
      lockedReq.body!.getReader();
      expect((await route("POST", undefined, { req: lockedReq })).status).toBe(400);
      let emptyChunks = 0;
      const emptyChunkReq = new Request(url, {
        method: "POST",
        body: new ReadableStream({
          pull(controller) {
            if (emptyChunks++ < 17) controller.enqueue(new Uint8Array(0));
            else controller.close();
          },
        }),
        duplex: "half",
      } as RequestInit);
      expect((await route("POST", undefined, { req: emptyChunkReq })).status).toBe(400);
      const tickets = await Promise.all(Array.from({ length: 4 }, async (_v, index) => {
        const response = await route("POST", undefined, index === 0
          ? { req: new Request(url, { method: "POST", body: "" }) } : undefined);
        expect(response.status).toBe(201);
        return (await response.json() as { ticket: string }).ticket;
      }));
      expect(new Set(tickets).size).toBe(4);
      expect((await route("POST")).status).toBe(429);
      const ticket = tickets[0]!;
      expect(claimCursorToolTrace(config, ticket, "public")).toBeUndefined();
      expect(runWithRequestPeer({ local: true }, () => claimCursorToolTrace(sibling, ticket, "public"))).toBeUndefined();
      expect(runWithRequestPeer({ local: true }, () => claimCursorToolTrace(config, ticket, "unauthenticated-loopback"))).toBeUndefined();
      expect(await (await route("GET", ticket)).json()).toEqual({ state: "armed" });
      const observer = runWithRequestPeer({ local: true }, () => claimCursorToolTrace(config, ticket, "public"));
      expect(observer).toBeDefined();
      expect(runWithRequestPeer({ local: true }, () => claimCursorToolTrace(config, ticket, "public"))).toBeUndefined();
      expect(await (await route("GET", ticket)).json()).toEqual({ state: "running" });
      deadlineClock.mockReturnValue(121001);
      observer?.upstream("tool");
      observer?.finish();
      expect((await route("GET", ticket)).status).toBe(404);
      expect((await route("POST")).status).toBe(201);
    } finally {
      deadlineClock.mockRestore();
    }
  });
});
