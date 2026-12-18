import { describe, expect, test } from "bun:test";
import { FORWARD_HEADERS, createResponsesPassthroughAdapter as createResponsesPassthroughAdapterProduction } from "../../src/adapters/openai-responses";
import { headersForCodexAuthContext } from "../../src/codex/auth-context";
import { buildResponsesTransport } from "../../src/adapters/openai-responses/transport";
import {
  deriveCodexAccountInstallationId,
  isolateCodexPoolAccountHeaders,
  isolateCodexPoolClientMetadata,
  rewriteTurnMetadataInstallationId,
} from "../../src/codex/forward-transport-headers";
import { CodexInstallationIdUnavailableError } from "../../src/codex/installation-id";
import type { OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { withTestTranslatorBudget } from "../helpers/translator-budget";

const createResponsesPassthroughAdapter = (...args: Parameters<typeof createResponsesPassthroughAdapterProduction>) =>
  withTestTranslatorBudget(createResponsesPassthroughAdapterProduction(...args));

const accountA = {
  accountId: "pool-a",
  accessToken: "pool_a_token",
  chatgptAccountId: "acct_pool_a",
};

const poolAuthContext = {
  kind: "pool" as const,
  accountId: accountA.accountId,
  generation: 1,
  accessToken: accountA.accessToken,
  chatgptAccountId: accountA.chatgptAccountId,
};

function minimalParsed(): OcxParsedRequest {
  return {
    modelId: "gpt-5.6-luna",
    context: { messages: [] },
    stream: false,
    options: {},
    _rawBody: { model: "gpt-5.6-luna", input: [] },
  };
}

describe("Codex metadata integrity", () => {
  test("native Responses preserves context, delivery and client metadata", () => {
    const adapter = createResponsesPassthroughAdapter({ adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex" });
    for (const context of ["auto", "current_turn", "all_turns"]) {
      const body = { model: "test-native-model", input: [], reasoning: { context },
        stream_options: { reasoning_summary_delivery: "sequential_cutoff" },
        client_metadata: { originator: "client", ws_request_header_oai_client_session: "session" },
        access_programs: { cyber: "daybreak_blue" } };
      const request = adapter.buildRequest({ ...minimalParsed(), modelId: body.model, _rawBody: body }, { headers: new Headers() });
      const wire = JSON.parse(request.body);
      expect(wire.reasoning.context).toBe(context);
      expect(wire.stream_options.reasoning_summary_delivery).toBe("sequential_cutoff");
      expect(wire.client_metadata).toEqual(body.client_metadata);
      expect(wire.access_programs).toEqual(body.access_programs);
    }
  });
  test("routing override follows the caller credential only", () => {
    const incoming = new Headers({ authorization: "Bearer caller", "x-openai-account-routing-override": "workspace" });
    const base = { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex",
      headers: { "X-Openai-Account-Routing-Override": "configured" }, forwardClientHeaders: ["x-openai-account-routing-override"] } as OcxProviderConfig;
    for (const kind of [undefined, "pool", "main-pool"] as const) {
      const provider = kind ? { ...base, _codexAccountOverride: { ...accountA, kind } } : base;
      const headers = new Headers(buildResponsesTransport(provider, { headers: incoming }).headers);
      expect(headers.get("x-openai-account-routing-override")).toBe(kind ? null : "workspace");
    }
  });
  test("FORWARD_HEADERS includes client metadata allowlist entries", () => {
    for (const name of [
      "originator",
      "session_id",
      "session-id",
      "thread-id",
      "chatgpt-account-id",
      "x-codex-parent-thread-id",
      "x-codex-root-turn-id", "x-codex-cyber-access-program", "x-openai-memgen-request",
      "x-codex-image-turn-id", "traceparent", "tracestate",
    ]) {
      expect(FORWARD_HEADERS).toContain(name);
    }
  });

  test("does not fabricate originator when absent", () => {
    const incoming = new Headers({
      "x-codex-parent-thread-id": "thread-1",
    });
    const headers = headersForCodexAuthContext(incoming, poolAuthContext);
    expect(headers.get("originator")).toBeNull();
    expect(headers.get("chatgpt-account-id")).toBe(accountA.chatgptAccountId);
  });

  test("preserves genuine originator", () => {
    const incoming = new Headers({
      originator: "codex_cli_rs",
      "x-codex-parent-thread-id": "thread-1",
    });
    const headers = headersForCodexAuthContext(incoming, poolAuthContext);
    expect(headers.get("originator")).toBe("codex_cli_rs");
  });

  test("preserves genuine session_id and thread-id", () => {
    const incoming = new Headers({
      session_id: "sess-real-1",
      "thread-id": "thread-real-1",
      "x-codex-parent-thread-id": "thread-1",
    });
    const headers = headersForCodexAuthContext(incoming, poolAuthContext);
    expect(headers.get("session_id")).toBe("sess-real-1");
    expect(headers.get("thread-id")).toBe("thread-real-1");
    expect(headers.get("x-codex-parent-thread-id")).toBe("thread-1");
  });

  test("does not fabricate session_id or thread-id when absent", () => {
    const headers = headersForCodexAuthContext(new Headers(), poolAuthContext);
    expect(headers.get("session_id")).toBeNull();
    expect(headers.get("session-id")).toBeNull();
    expect(headers.get("thread-id")).toBeNull();
    expect(headers.get("originator")).toBeNull();
  });

  test("outgoing chatgpt-account-id matches selected pool credential", () => {
    const incoming = new Headers({
      authorization: "Bearer caller_token",
      "chatgpt-account-id": "caller_acct_should_be_replaced",
      originator: "codex_cli_rs",
    });
    const headers = headersForCodexAuthContext(incoming, poolAuthContext);
    expect(headers.get("authorization")).toBe(`Bearer ${accountA.accessToken}`);
    expect(headers.get("chatgpt-account-id")).toBe(accountA.chatgptAccountId);
    expect(headers.get("originator")).toBe("codex_cli_rs");
  });

  test("main-pool auth context also overwrites chatgpt-account-id without fabricating originator", () => {
    const incoming = new Headers({
      "chatgpt-account-id": "stale_caller_acct",
      "x-codex-parent-thread-id": "thread-1",
    });
    const headers = headersForCodexAuthContext(incoming, {
      kind: "main-pool",
      accountId: "__main__",
      accessToken: "main_access",
      chatgptAccountId: "main_acct",
    });
    expect(headers.get("chatgpt-account-id")).toBe("main_acct");
    expect(headers.get("authorization")).toBe("Bearer main_access");
    expect(headers.get("originator")).toBeNull();
  });

  test("adapter forward mode does not fabricate originator and applies pool override", () => {
    const provider: OcxProviderConfig & {
      _codexAccountOverride: { accessToken: string; chatgptAccountId: string };
      _codexAccountRequired: boolean;
    } = {
      adapter: "openai-responses",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward",
      _codexAccountRequired: true,
      _codexAccountOverride: {
        accessToken: accountA.accessToken,
        chatgptAccountId: accountA.chatgptAccountId,
      },
    };
    const adapter = createResponsesPassthroughAdapter(provider);
    const request = adapter.buildRequest(minimalParsed(), {
      headers: new Headers({
        "x-codex-parent-thread-id": "thread-1",
        "chatgpt-account-id": "caller_stale",
      }),
    });
    expect(request).not.toBeInstanceOf(Promise);
    const sync = request as { headers: Record<string, string> };
    expect(sync.headers.originator).toBeUndefined();
    expect(sync.headers["chatgpt-account-id"]).toBe(accountA.chatgptAccountId);
    expect(sync.headers.authorization).toBe(`Bearer ${accountA.accessToken}`);
  });

  test("adapter forward mode preserves genuine client metadata", () => {
    const provider: OcxProviderConfig = {
      adapter: "openai-responses",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward",
    };
    const adapter = createResponsesPassthroughAdapter(provider);
    const request = adapter.buildRequest(minimalParsed(), {
      headers: new Headers({
        authorization: "Bearer caller-token",
        originator: "codex_cli_rs",
        session_id: "sess-real-2",
        "thread-id": "thread-real-2",
      }),
    });
    const sync = request as { headers: Record<string, string> };
    expect(sync.headers.authorization).toBe("Bearer caller-token");
    expect(sync.headers.originator).toBe("codex_cli_rs");
    expect(sync.headers.session_id).toBe("sess-real-2");
    expect(sync.headers["thread-id"]).toBe("thread-real-2");
  });

  test("pooled accounts isolate x-codex-installation-id, x-codex-turn-metadata.installation_id, and body.client_metadata idempotently while stripping x-oai-attestation", async () => {
    const callerInstallId = "11111111-1111-4111-8111-111111111111";
    const turnMeta = JSON.stringify({ installation_id: callerInstallId, thread_id: "thread-keep" });
    const inbound = new Headers({
      authorization: "Bearer caller-token",
      "x-codex-installation-id": callerInstallId,
      "x-codex-turn-metadata": turnMeta,
      "x-oai-attestation": "caller-device-attestation",
      version: "0.154.0",
    });
    const headersA = headersForCodexAuthContext(inbound, poolAuthContext);
    const headersB = headersForCodexAuthContext(inbound, {
      ...poolAuthContext,
      accountId: "pool-b",
      chatgptAccountId: "acct_pool_b",
    });
    const idA = headersA.get("x-codex-installation-id")!;
    const idB = headersB.get("x-codex-installation-id")!;
    expect(idA).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(idB).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(idA).not.toBe(callerInstallId);
    expect(idA).not.toBe(idB);
    expect(deriveCodexAccountInstallationId(accountA.chatgptAccountId, idA)).toBe(idA);
    expect(JSON.parse(headersA.get("x-codex-turn-metadata")!)).toEqual({
      installation_id: idA,
      thread_id: "thread-keep",
    });
    expect(headersA.has("x-oai-attestation")).toBe(false);
    expect(headersA.get("version")).toBe("0.154.0");

    // Passing already-materialized headers and client_metadata through passthrough adapter with _codexAccountOverride stays idempotent.
    const parsed = minimalParsed();
    parsed._rawBody = {
      model: "gpt-5.6-luna",
      input: [],
      client_metadata: {
        "x-codex-installation-id": callerInstallId,
        "x-codex-turn-metadata": turnMeta,
      },
    };
    const providerWithOverride = {
      adapter: "openai-responses",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward",
      _codexAccountOverride: {
        accessToken: accountA.accessToken,
        chatgptAccountId: accountA.chatgptAccountId,
      },
    } as unknown as OcxProviderConfig;
    const built = await createResponsesPassthroughAdapter(providerWithOverride).buildRequest(parsed, { headers: headersA });
    expect(built.headers["x-codex-installation-id"]).toBe(idA);
    expect(built.headers["x-oai-attestation"]).toBeUndefined();
    const sentBody = JSON.parse(built.body);
    expect(sentBody.client_metadata["x-codex-installation-id"]).toBe(idA);
    expect(JSON.parse(sentBody.client_metadata["x-codex-turn-metadata"]).installation_id).toBe(idA);
    expect(isolateCodexPoolClientMetadata(sentBody, accountA.chatgptAccountId)).toBe(sentBody);
    const copyHeaders = new Headers(built.headers);
    isolateCodexPoolAccountHeaders(copyHeaders, accountA.chatgptAccountId);
    expect(copyHeaders.get("x-codex-installation-id")).toBe(idA);
  });
  test("pooled turn metadata preserves non-ASCII values in header-safe JSON", () => {
    const raw = String.raw`{"installation_id":"caller-installation","workspaces":["/tmp/\ubcd1\uc6d0/\ud83d\ude80"],"extra":{"note":"\ud55c\uae00 \ud83d\ude00"}}`;
    const incoming = new Headers({ "x-codex-turn-metadata": raw });
    const headers = headersForCodexAuthContext(incoming, poolAuthContext);
    const rewritten = headers.get("x-codex-turn-metadata")!;
    expect(rewritten).toMatch(/^[\x00-\x7f]*$/);
    expect(JSON.parse(rewritten)).toEqual({
      ...JSON.parse(raw),
      installation_id: deriveCodexAccountInstallationId(accountA.chatgptAccountId, "caller-installation"),
    });
    const body = { client_metadata: { "x-codex-turn-metadata": raw } };
    expect((isolateCodexPoolClientMetadata(body, accountA.chatgptAccountId) as typeof body)
      .client_metadata["x-codex-turn-metadata"]).toBe(rewritten);
    isolateCodexPoolAccountHeaders(headers, accountA.chatgptAccountId);
    expect(headers.get("x-codex-turn-metadata")).toBe(rewritten);
  });
  test("pooled turn metadata escapes DEL so the header stays a valid field value", () => {
    const raw = String.raw`{"installation_id":"caller-installation","workspaces":["/tmp/a\u007fb/\ubcd1\u0001"]}`;
    const headers = headersForCodexAuthContext(new Headers({ "x-codex-turn-metadata": raw }), poolAuthContext);
    const rewritten = headers.get("x-codex-turn-metadata")!;
    expect(rewritten).toMatch(/^[\x20-\x7e\t]*$/);
    expect(JSON.parse(rewritten).workspaces).toEqual(["/tmp/a\u007fb/\ubcd1\u0001"]);
    expect(JSON.parse(rewritten).installation_id)
      .toBe(deriveCodexAccountInstallationId(accountA.chatgptAccountId, "caller-installation"));
  });
  test("escaped turn metadata is accepted unchanged on re-entry and capped at 96 KiB", () => {
    const account = accountA.chatgptAccountId;
    const raw = JSON.stringify({ installation_id: "caller-installation", pad: "\u00e9".repeat(6000) });
    const once = rewriteTurnMetadataInstallationId(raw, account);
    expect(once.length).toBeGreaterThan(32 * 1024);
    expect(rewriteTurnMetadataInstallationId(once, account)).toBe(once);
    const headers = headersForCodexAuthContext(new Headers({ "x-codex-turn-metadata": raw }), poolAuthContext);
    expect(headersForCodexAuthContext(headers, poolAuthContext).get("x-codex-turn-metadata")).toBe(once);
    // DEL expands 6x: 20,000 of them fit the 32 KiB canonical bound but exceed the escaped cap.
    const del = JSON.stringify({ installation_id: "caller-installation", pad: "\u007f".repeat(20_000) });
    expect(() => rewriteTurnMetadataInstallationId(del, account)).toThrow(CodexInstallationIdUnavailableError);
    // Non-JSON values pass through unchanged, so they keep the raw 32 KiB bound.
    expect(() => rewriteTurnMetadataInstallationId("x".repeat(32 * 1024 + 1), account)).toThrow(CodexInstallationIdUnavailableError);
  });
  for (const value of ["漢字", "a\u007fb"]) test(`equal installation IDs escape ${JSON.stringify(value)}`, () => {
    const account = accountA.chatgptAccountId;
    const installation_id = deriveCodexAccountInstallationId(account, "caller");
    const raw = JSON.stringify({ installation_id, value });
    const once = rewriteTurnMetadataInstallationId(raw, account);
    expect(once).toMatch(/^[\x20-\x7e]*$/);
    expect(JSON.parse(once)).toEqual({ installation_id, value });
    expect(rewriteTurnMetadataInstallationId(once, account)).toBe(once);
  });
  test("equal installation IDs use canonical and escaped size bounds", () => {
    const account = accountA.chatgptAccountId;
    const installation_id = deriveCodexAccountInstallationId(account, "caller");
    const padded = ` ${" ".repeat(90_000)}${JSON.stringify({ installation_id })}`;
    expect(rewriteTurnMetadataInstallationId(padded, account)).toBe(JSON.stringify({ installation_id }));
    const oversized = JSON.stringify({ installation_id, pad: "a".repeat(32 * 1024) });
    expect(() => rewriteTurnMetadataInstallationId(oversized, account)).toThrow(CodexInstallationIdUnavailableError);
    const del = JSON.stringify({ installation_id, pad: "\u007f".repeat(20_000) });
    expect(() => rewriteTurnMetadataInstallationId(del, account)).toThrow(CodexInstallationIdUnavailableError);
  });
  test("Responses preserves caller User-Agent as a fallback in key and forward modes", async () => {
    for (const provider of [
      {
        adapter: "openai-responses",
        baseUrl: "https://gateway.example/v1",
        authMode: "key",
        apiKey: "test-key",
      },
      {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
      },
    ] satisfies OcxProviderConfig[]) {
      const request = await createResponsesPassthroughAdapter(provider).buildRequest(minimalParsed(), {
        headers: new Headers({ "User-Agent": "codex_cli_rs/0.154.0" }),
      });
      expect(new Headers(request.headers).get("user-agent")).toBe("codex_cli_rs/0.154.0");
    }
  });

  test("configured User-Agent wins case-insensitively and a missing caller value stays absent", async () => {
    const configured = await createResponsesPassthroughAdapter({
      adapter: "openai-responses",
      baseUrl: "https://gateway.example/v1",
      authMode: "key",
      headers: { "uSeR-aGeNt": "operator-agent/1" },
    }).buildRequest(minimalParsed(), {
      headers: new Headers({ "User-Agent": "caller-agent/1" }),
    });
    expect(new Headers(configured.headers).get("user-agent")).toBe("operator-agent/1");
    expect(Object.keys(configured.headers).filter(name => name.toLowerCase() === "user-agent"))
      .toHaveLength(1);

    const absent = await createResponsesPassthroughAdapter({
      adapter: "openai-responses",
      baseUrl: "https://gateway.example/v1",
      authMode: "key",
    }).buildRequest(minimalParsed(), { headers: new Headers() });
    expect(new Headers(absent.headers).has("user-agent")).toBe(false);
  });

  test("the preserved User-Agent is the value received by the HTTP upstream", async () => {
    let resolveObserved!: (value: string | null) => void;
    const observed = new Promise<string | null>(resolve => { resolveObserved = resolve; });
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        resolveObserved(request.headers.get("user-agent"));
        return Response.json({ id: "response-fixture", output: [] });
      },
    });
    try {
      const built = await createResponsesPassthroughAdapter({
        adapter: "openai-responses",
        baseUrl: `http://127.0.0.1:${upstream.port}/v1`,
        authMode: "key",
      }).buildRequest(minimalParsed(), {
        headers: new Headers({ "User-Agent": "codex_cli_rs/receiver-proof" }),
      });
      await fetch(built.url, {
        method: built.method,
        headers: built.headers,
        body: built.body,
      });
      expect(await observed).toBe("codex_cli_rs/receiver-proof");
    } finally {
      upstream.stop(true);
    }
  });
});

describe("Codex request transport metadata", () => {
  const url = "https://chatgpt.com/backend-api/codex/responses";
  const liteHeader = "x-openai-internal-codex-responses-lite";
  const liteKey = "ws_request_header_x_openai_internal_codex_responses_lite";
  const hintHeader = "x-codex-routing-hint";

  test("caller Lite false replaces a mixed-case configured true header", async () => {
    const { prepareCodexWsRequest } = await import("../../src/server/responses/codex-ws-request");
    const parsed = minimalParsed();
    parsed._rawBody = { model: "gpt-5.6-sol", stream: true, input: [], client_metadata: { [liteKey]: "true" } };
    const adapter = createResponsesPassthroughAdapter({
      adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex",
      headers: { "X-OpenAI-Internal-Codex-Responses-Lite": "true" },
    });
    const request = await adapter.buildRequest(parsed, { headers: new Headers({ [liteHeader]: "false" }) });
    expect(new Headers(request.headers).get(liteHeader)).toBe("false");
    const prepared = prepareCodexWsRequest(url, { body: request.body, headers: request.headers })!;
    expect(JSON.parse(prepared.frameText).client_metadata[liteKey]).toBe("false");
  });

  test("canonical adapter forwards Lite through selected auth and derives the final wire tier/model", async () => {
    const parsed = minimalParsed();
    parsed.modelId = "gpt-5.6-luna";
    parsed._rawBody = { model: "gpt-5.6-sol", input: [], service_tier: "flex" };
    parsed.options.tierDecision = { kind: "set", value: "priority" };
    const before = JSON.stringify(parsed._rawBody);
    const incoming = headersForCodexAuthContext(new Headers({
      [liteHeader]: "false", [hintHeader]: "model=stale;service_tier=default", originator: "codex_desktop",
    }), poolAuthContext);
    const adapter = createResponsesPassthroughAdapter({
      adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex",
      headers: { "X-Codex-Routing-Hint": "model=configured;service_tier=default" },
    });
    const request = await adapter.buildRequest(parsed, { headers: incoming });
    const headers = new Headers(request.headers);
    expect(headers.get(liteHeader)).toBe("false");
    expect(headers.get(hintHeader)).toBe("model=gpt-5.6-sol;tier=priority");
    expect(headers.get("authorization")).toBe("Bearer pool_a_token");
    expect(headers.get("originator")).toBe("codex_desktop");
    expect(JSON.parse(request.body).service_tier).toBe("priority");
    expect(JSON.stringify(parsed._rawBody)).toBe(before);
    parsed.options.tierDecision = { kind: "drop" };
    const dropped = await adapter.buildRequest(parsed, { headers: incoming });
    expect(new Headers(dropped.headers).get(hintHeader)).toBe("model=gpt-5.6-sol");
  });

  test("canonical adapter preserves generic Lite caller and static header intent", async () => {
    const adapter = createResponsesPassthroughAdapter({
      adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex",
      headers: { "X-OpenAI-Internal-Codex-Responses-Lite": "true" },
    });

    for (const [model, incomingLite, expectedLite] of [
      ["gpt-5.6-luna", "true", "true"],
      ["gpt-6-astra", undefined, "true"],
      ["gpt-5.6-sol", "false", "false"],
      // A manually typed retired id gets no model-specific transport policy.
      ["gpt-5.3-codex-spark", "true", "true"],
      ["gpt-5.6-sol", "true", "true"],
    ] as const) {
      const parsed = minimalParsed();
      parsed.modelId = model;
      parsed._rawBody = { model, input: [], stream: true };
      const incoming = new Headers();
      if (incomingLite !== undefined) incoming.set(liteHeader, incomingLite);
      const request = await adapter.buildRequest(parsed, {
        headers: incoming,
      });
      expect(new Headers(request.headers).get(liteHeader)).toBe(expectedLite);
    }

    const routed = minimalParsed();
    routed.modelId = "sol-alias";
    routed._rawBody = { model: "gpt-5.6-sol", input: [], stream: true };
    const request = await adapter.buildRequest(routed, { headers: new Headers({ [liteHeader]: "true" }) });
    expect(new Headers(request.headers).get(liteHeader)).toBe("true");
  });

  test("noncanonical adapters neither forward caller Lite nor synthesize a routing hint", async () => {
    for (const authMode of ["forward", "key"] as const) {
      const adapter = createResponsesPassthroughAdapter({
        adapter: "openai-responses", authMode, baseUrl: "https://gateway.example/v1",
        headers: { [hintHeader]: "operator-owned" },
      });
      const parsed = minimalParsed();
      parsed.modelId = "gpt-5.3-codex-spark";
      parsed._rawBody = { model: parsed.modelId, input: [] };
      const request = await adapter.buildRequest(parsed, {
        headers: new Headers({ [liteHeader]: "true", [hintHeader]: "caller-owned" }),
      });
      expect(new Headers(request.headers).has(liteHeader)).toBe(false);
      expect(new Headers(request.headers).get(hintHeader)).toBe("operator-owned");
    }
  });

  test("canonical preparation copies metadata, lets explicit Lite true/false win, and preserves HTTP init", async () => {
    const { prepareCodexWsRequest } = await import("../../src/server/responses/codex-ws-request");
    for (const lite of ["true", "false"]) {
      const body = JSON.stringify({ model: "gpt-5.6-sol", service_tier: "priority", stream: true, type: "old",
        input: [], reasoning: { effort: "high" },
        client_metadata: { [liteKey]: lite === "true" ? "false" : "true", other: "한글; untouched" },
      });
      const headers = new Headers({
        [liteHeader]: lite, [hintHeader]: "model=stale;service_tier=flex", originator: "codex_desktop",
        authorization: "Bearer selected-fixture", "chatgpt-account-id": "selected-fixture",
        "content-type": "application/json", "content-length": "123", accept: "text/event-stream",
        "accept-encoding": "gzip", "openai-beta": "other=fixture",
      });
      const beforeHeaders = [...headers];
      const init = { method: "POST", body, headers, signal: new AbortController().signal,
        redirect: "error" as const, httpVersion: "1.1" as const };
      const prepared = prepareCodexWsRequest(url, init)!;
      expect(prepared.canonical).toBe(true);
      expect(JSON.parse(prepared.frameText)).toEqual({ model: "gpt-5.6-sol", service_tier: "priority",
        type: "response.create", input: [], reasoning: { effort: "high" },
        client_metadata: { [liteKey]: lite, other: "한글; untouched" },
      });
      const wsHeaders = new Headers(prepared.headers);
      expect(wsHeaders.get(hintHeader)).toBe("model=gpt-5.6-sol;tier=priority");
      expect(wsHeaders.get("openai-beta")).toBe("other=fixture, responses_websockets=2026-02-06");
      for (const name of ["content-type", "content-length", "accept", "accept-encoding"]) {
        expect(wsHeaders.has(name)).toBe(false);
      }
      for (const name of [liteHeader, "originator", "authorization", "chatgpt-account-id"]) {
        expect(wsHeaders.get(name)).toBe(headers.get(name));
      }
      expect(prepared.httpInit).not.toBe(init);
      expect(prepared.httpInit).toEqual({ ...init, headers: new Headers({
        ...Object.fromEntries(headers), [hintHeader]: "model=gpt-5.6-sol;tier=priority",
      }) });
      expect(prepared.httpInit.body).toBe(body);
      expect(prepared.httpInit.signal).toBe(init.signal);
      expect([...headers]).toEqual(beforeHeaders);
      expect(init.body).toBe(body);
    }
  });

  test("absent Lite preserves native metadata, invalid HTTP Lite does not coerce it, and no identity is invented", async () => {
    const { prepareCodexWsRequest } = await import("../../src/server/responses/codex-ws-request");
    for (const lite of [undefined, "yes", "1", "TRUE", "true, false"]) {
      const headers = new Headers({ "openai-beta": "responses_websockets=existing" });
      if (lite !== undefined) headers.set(liteHeader, lite);
      const prepared = prepareCodexWsRequest(url, { headers, body: JSON.stringify({ model: "gpt-5.6-luna",
        client_metadata: { [liteKey]: "false", thread_id: "thread-fixture" }, stream: true,
      }) })!;
      expect(JSON.parse(prepared.frameText).client_metadata).toEqual({ [liteKey]: "false", thread_id: "thread-fixture" });
      expect(new Headers(prepared.headers).get("openai-beta")).toBe("responses_websockets=existing");
      expect(new Headers(prepared.headers).has("originator")).toBe(false);
      expect(new Headers(prepared.headers).has("user-agent")).toBe(false);
    }
    const absent = prepareCodexWsRequest(url, { body: '{"model":"gpt-5.6-luna","stream":true}' })!;
    expect(JSON.parse(absent.frameText).client_metadata).toBeUndefined();
    const explicit = prepareCodexWsRequest(url, {
      headers: { [liteHeader]: "true" }, body: '{"model":"gpt-5.6-luna","stream":true}',
    })!;
    expect(JSON.parse(explicit.frameText).client_metadata).toEqual({ [liteKey]: "true" });
  });

  test("noncanonical WS preparation retains its prior wire serialization and operator headers", async () => {
    const { prepareCodexWsRequest } = await import("../../src/server/responses/codex-ws-request");
    for (const target of ["https://gateway.example/v1/responses", `${url}?mode=other`, `${url}/`]) {
      const body = { model: "gpt-5.6-sol", stream: true, client_metadata: ["gateway-specific"], input: [] };
      const prepared = prepareCodexWsRequest(target, { body: JSON.stringify(body),
        headers: { [liteHeader]: "true", [hintHeader]: "operator-owned" },
      })!;
      expect(prepared.canonical).toBe(false);
      expect(prepared.frameText).toBe(JSON.stringify({ model: "gpt-5.6-sol", client_metadata: ["gateway-specific"], input: [], type: "response.create" }));
      expect(new Headers(prepared.headers).get(hintHeader)).toBe("operator-owned");
      expect(new Headers(prepared.httpInit.headers).get(hintHeader)).toBe("operator-owned");
      const noHint = prepareCodexWsRequest(target, { body: JSON.stringify(body) })!;
      expect(new Headers(noHint.headers).has(hintHeader)).toBe(false);
    }
  });

  test("malformed JSON records or native metadata retain HTTP fallback eligibility", async () => {
    const { prepareCodexWsRequest } = await import("../../src/server/responses/codex-ws-request");
    for (const body of [undefined, "{", "null", "[]", "true", "1", '"text"']) {
      expect(prepareCodexWsRequest(url, { body })).toBeNull();
    }
    for (const client_metadata of [null, [], true, 1, "text", { unrelated: false }, { [liteKey]: true }]) {
      const init = { body: JSON.stringify({ model: "gpt-5.6-luna", client_metadata }), headers: { [liteHeader]: "true" } };
      const before = JSON.stringify(init);
      expect(prepareCodexWsRequest(url, init)).toBeNull();
      expect(JSON.stringify(init)).toBe(before);
    }
  });

  test("routing hint removes stale values and rejects invalid model or tier components without changing the body", async () => {
    const { applyCodexRoutingHint } = await import("../../src/codex/forward-transport-headers");
    const invalid = ["", " ", "model;service_tier=priority", "model=tier", "a b", "a\t", "a\n", "a\r", "a\0", "a\x7f", "é", null, 42];
    for (const body of [null, [], "text", {}, ...invalid.map(model => ({ model })),
      ...invalid.map(service_tier => ({ model: "gpt-5.6-luna", service_tier })),
      { model: "m".repeat(257) }, { model: "gpt-5.6-luna", service_tier: "t".repeat(65) }]) {
      const headers = new Headers({ [hintHeader]: "model=stale;service_tier=priority", originator: "unchanged" });
      const before = JSON.stringify(body);
      applyCodexRoutingHint(headers, body);
      expect(headers.has(hintHeader)).toBe(false);
      expect(headers.get("originator")).toBe("unchanged");
      expect(JSON.stringify(body)).toBe(before);
    }
    const headers = new Headers();
    applyCodexRoutingHint(headers, { model: "m".repeat(256), service_tier: "t".repeat(64) });
    expect(headers.get(hintHeader)).toBe(`model=${"m".repeat(256)};tier=${"t".repeat(64)}`);
    applyCodexRoutingHint(headers, { model: "gpt-5.6-luna" });
    expect(headers.get(hintHeader)).toBe("model=gpt-5.6-luna");
    applyCodexRoutingHint(headers, { model: "gpt-5.6-luna", service_tier: "default" });
    expect(headers.get(hintHeader)).toBe("model=gpt-5.6-luna");
  });
});


describe("Lite follows the serialized wire model", () => {
  const liteHeader = "x-openai-internal-codex-responses-lite";
  const liteKey = "ws_request_header_x_openai_internal_codex_responses_lite";
  test("bracket normalization and both alias directions use the wire model", async () => {
    const adapter = createResponsesPassthroughAdapter({ adapter: "openai-responses", authMode: "forward",
      baseUrl: "https://chatgpt.com/backend-api/codex", modelSuffixBracketStrip: true });
    for (const [selector, model, expectedModel, expectedLite] of [
      // A retired id is just a string on the wire now, so the caller's Lite intent survives in
      // both alias directions while bracket stripping and the routing hint still follow the body.
      ["alias", "gpt-5.3-codex-spark[1m]", "gpt-5.3-codex-spark", "true"],
      ["gpt-5.3-codex-spark", "gpt-5.6-sol", "gpt-5.6-sol", "true"],
    ]) {
      const parsed = minimalParsed();
      parsed.modelId = selector;
      parsed._rawBody = { model, input: [] };
      const before = JSON.stringify(parsed._rawBody);
      const built = await adapter.buildRequest(parsed, { headers: new Headers({ [liteHeader]: "true" }) });
      expect(JSON.parse(built.body).model).toBe(expectedModel);
      expect(new Headers(built.headers).get(liteHeader)).toBe(expectedLite);
      expect(new Headers(built.headers).get("x-codex-routing-hint")).toContain(`model=${expectedModel}`);
      expect(JSON.stringify(parsed._rawBody)).toBe(before);
    }
  });

  test("a retired-id body keeps its tool groups and the configured Lite header", async () => {
    // Spark's tool filtering is gone: no group is dropped or rewritten, and the static header wins.
    const { prepareCodexWsRequest } = await import("../../src/server/responses/codex-ws-request");
    const tools = [{ type: "namespace", name: "functions", tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }] }];
    const adapter = createResponsesPassthroughAdapter({ adapter: "openai-responses", authMode: "forward",
      baseUrl: "https://chatgpt.com/backend-api/codex", headers: { [liteHeader]: "true" } });
    const parsed = minimalParsed();
    parsed.modelId = "gpt-5.3-codex-spark";
    parsed._rawBody = { model: parsed.modelId, input: [{ type: "additional_tools", tools }] };
    const built = await adapter.buildRequest(parsed);
    const body = JSON.parse(built.body);
    expect(body.input.find((item: { type: string }) => item.type === "additional_tools")?.tools).toEqual(tools);
    expect(new Headers(built.headers).get(liteHeader)).toBe("true");
    const prepared = prepareCodexWsRequest("https://chatgpt.com/backend-api/codex/responses", { body: built.body, headers: built.headers });
    expect(JSON.parse(prepared!.frameText).client_metadata[liteKey]).toBe("true");
  });

  test("noncanonical static Lite remains operator-owned", async () => {
    for (const authMode of ["key", "forward"] as const) {
      const adapter = createResponsesPassthroughAdapter({ adapter: "openai-responses", authMode,
        baseUrl: "https://gateway.example/v1", headers: { [liteHeader]: "operator-owned" } });
      const parsed = minimalParsed();
      parsed._rawBody = { model: "gpt-5.3-codex-spark", input: [] };
      const built = await adapter.buildRequest(parsed, { headers: new Headers({ [liteHeader]: "true" }) });
      expect(new Headers(built.headers).get(liteHeader)).toBe("operator-owned");
    }
  });
});

describe("Codex stream-exclusion headers (openai/codex 8ecb4c9d0f, ae6c0c8ac1, a4ee1058d9, 98f8a3311b)", () => {
  // Codex sends both on every Responses HTTP request and WebSocket handshake (core/src/client.rs
  // build_responses_headers and with_default_stream_exclusions @5505daf388). The canonical backend
  // then omits the echoed tool catalog, per-item usage attribution, delta sequence numbers and
  // preliminary reasoning ciphertext.
  const exclusions = {
    "x-codex-exclude": "tools,usage.attribution",
    "x-codex-exclude-stream-fields": "delta.sequence_number,reasoning.added.encrypted_content",
  };
  const canonical: OcxProviderConfig = {
    adapter: "openai-responses",
    baseUrl: "https://chatgpt.com/backend-api/codex",
    authMode: "forward",
  };

  test("the canonical forward request and its WebSocket handshake carry both headers verbatim", async () => {
    const { prepareCodexWsRequest } = await import("../../src/server/responses/codex-ws-request");
    const built = await createResponsesPassthroughAdapter(canonical).buildRequest(minimalParsed(), {
      headers: new Headers({ authorization: "Bearer caller-token", ...exclusions }),
    });
    const sent = new Headers(built.headers);
    for (const [name, value] of Object.entries(exclusions)) expect(sent.get(name)).toBe(value);
    const prepared = prepareCodexWsRequest("https://chatgpt.com/backend-api/codex/responses", { body: built.body, headers: built.headers });
    for (const [name, value] of Object.entries(exclusions)) expect(prepared!.headers[name]).toBe(value);
  });

  test("a pool account override keeps both headers", async () => {
    const pooled = { ...canonical, _codexAccountRequired: true, _codexAccountOverride: {
      accessToken: accountA.accessToken, chatgptAccountId: accountA.chatgptAccountId } } as OcxProviderConfig;
    const built = await createResponsesPassthroughAdapter(pooled).buildRequest(minimalParsed(), {
      headers: new Headers({ authorization: "Bearer caller-token", ...exclusions }),
    });
    const sent = new Headers(built.headers);
    for (const [name, value] of Object.entries(exclusions)) expect(sent.get(name)).toBe(value);
    const materialized = headersForCodexAuthContext(new Headers(exclusions), poolAuthContext);
    for (const [name, value] of Object.entries(exclusions)) expect(materialized.get(name)).toBe(value);
  });

  test("the inbound WebSocket snapshot keeps both headers for the reconstructed turn", async () => {
    const { selectForwardHeaders } = await import("../../src/server/ws-bridge");
    const selected = selectForwardHeaders(new Headers(exclusions));
    for (const [name, value] of Object.entries(exclusions)) expect(selected.get(name)).toBe(value);
  });

  test("a destination OpenCodex does not operate never receives them", async () => {
    for (const authMode of ["key", "forward"] as const) {
      const built = await createResponsesPassthroughAdapter({ adapter: "openai-responses", authMode,
        baseUrl: "https://gateway.example/v1", apiKey: "gateway-key" }).buildRequest(minimalParsed(), {
        headers: new Headers(exclusions),
      });
      const sent = new Headers(built.headers);
      for (const name of Object.keys(exclusions)) expect(sent.has(name)).toBe(false);
    }
  });
});

