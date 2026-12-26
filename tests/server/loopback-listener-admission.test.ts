/**
 * Tests for the unauthenticated loopback listener (#1102).
 *
 * The defect: with `hostname: "0.0.0.0"`, every caller needs `x-opencodex-api-key`, but a
 * `codex app-server` spawned from the resolved entrypoint never goes through the generated
 * shim and so never inherits the token. Every model call 401s at admission.
 *
 * The fix is deliberately NOT an exemption on the public listener. `requestIP()` only proves
 * the last transport hop, and Docker port forwarding, host-network containers, WSL mirrored
 * networking and tunnels all terminate remote connections locally — a peer that "looks
 * loopback" is not evidence of a local caller. Instead a second socket binds 127.0.0.1, so the
 * kernel refuses remote connections and there is no address to judge.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  isAllowedRequestOrigin,
  requestPolicyView,
  resolveResponsesApiAuth,
} from "../../src/server/auth-cors";
import { buildProviderTableBlock, shouldInjectApiAuthHeader } from "../../src/codex/inject";
import { effectiveLoopbackListenerPort, loopbackCompanionAllowed } from "../../src/codex/loopback-target";
import { loopbackRouteAllowed, managementIngressRouteAllowed } from "../../src/server/index/listener-route-policy";
import { validateConfigCandidate } from "../../src/config";
import type { OcxConfig } from "../../src/types";

const wildcardConfig = {
  hostname: "0.0.0.0",
  apiKeys: [{ id: "k1", key: "ocx_data_realsecret", name: "test" }],
} as unknown as OcxConfig;

function request(path = "/v1/responses", headers: Record<string, string> = {}): Request {
  return new Request(`http://127.0.0.1:10200${path}`, { headers });
}

describe("loopback listener policy view", () => {
  test("the public listener still demands a credential on a wildcard bind", () => {
    // The whole point of the separate listener is that this does not change.
    expect(resolveResponsesApiAuth(request(), wildcardConfig)).toBeNull();
  });

  test("the loopback view admits without a credential and names it loopback", () => {
    const policy = requestPolicyView(wildcardConfig, "127.0.0.1");
    expect(resolveResponsesApiAuth(request(), policy)).toEqual({ kind: "loopback", source: "loopback" });
  });

  test("the view carries no bind address other than the one it was given", () => {
    // A view built from a wildcard config must not leak that wildcard back into an auth
    // decision — that would silently restore the 401 the listener exists to avoid.
    const policy = requestPolicyView(wildcardConfig, "127.0.0.1");
    expect(policy.hostname).toBe("127.0.0.1");
  });

  test("a valid configured key is still attributed to that key, not collapsed to loopback", () => {
    // The loopback view takes the same branch a plain loopback bind always has, which returns
    // before reading any header. Assert the public listener keeps per-key attribution so a
    // future refactor cannot quietly make every admission anonymous.
    expect(resolveResponsesApiAuth(
      request("/v1/responses", { "x-opencodex-api-key": "ocx_data_realsecret" }),
      wildcardConfig,
    )).toEqual({ kind: "configured", keyId: "k1", source: "dedicated", contextPrincipalId: expect.stringMatching(/^[a-f0-9]{64}$/) });
  });

  test("both Anthropic routes finish CORS with the listener-effective policy", () => {
    // The route branches moved into the serve-options leaf when src/server/index.ts became a
    // facade. Reading the facade would leave every indexOf at -1 and the slices empty, so the
    // toContain checks below would pass on empty strings.
    const source = readFileSync(new URL("../../src/server/index/serve-options.ts", import.meta.url), "utf8");
    const countTokensStart = source.indexOf('url.pathname === "/v1/messages/count_tokens"');
    const messagesStart = source.indexOf('url.pathname === "/v1/messages"', countTokensStart + 1);
    const chatStart = source.indexOf('url.pathname === "/v1/chat/completions"', messagesStart);
    expect(countTokensStart).toBeGreaterThan(-1);
    expect(messagesStart).toBeGreaterThan(countTokensStart);
    expect(chatStart).toBeGreaterThan(messagesStart);
    expect(source.slice(countTokensStart, messagesStart)).toContain(
      // First-party bindings ride on the same call: only the intercept ingress sets the flag.
      'await handleClaudeCountTokens(req, config, policy, { claudeIntercept: ingress === "claude-intercept" })',
    );
    expect(source.slice(messagesStart, chatStart)).toContain(
      'await handleClaudeMessages(sessionReq, config, logCtx, { requestId, start, turnAdmissionLease, admission, advisorAdmissionPolicy }, policy, { claudeIntercept: ingress === "claude-intercept" })',
    );
    for (const branch of [
      source.slice(countTokensStart, messagesStart),
      source.slice(messagesStart, chatStart),
    ]) {
      // The tail stops at the closing paren of withCors on purpose. Pinning the call's own
      // terminator pinned something this test does not care about: when runAdmittedHttpTurn
      // gained a fourth argument (#4546) both of these went red while the invariant they
      // exist for -- policy, never config -- was untouched.
      expect(branch).toContain("req,\n          policy,\n        )");
      expect(branch).not.toContain("req,\n          config,\n        )");
    }
  });
});

describe("local client inference wires on the loopback listener (#4236)", () => {
  // The allowlist lives in listener-route-policy.ts. The route branches live in the
  // serve-options leaf, and the tests below read both: the allowlist shape from the policy
  // module, the chat wire's CORS tail from the leaf. Reading only the startup facade left
  // indexOf at -1 and sliced an empty branch, so the CORS assertions passed without checking
  // anything.
  const source = [
    readFileSync(new URL("../../src/server/index/listener-route-policy.ts", import.meta.url), "utf8"),
    readFileSync(new URL("../../src/server/index/serve-options.ts", import.meta.url), "utf8"),
  ].join("\n");

  test("the allowlist admits all three wires as POST and nothing else about them", () => {
    // The allowlist is its own module, so this reads the entry itself. The
    // integration file proves the socket behaviour; this pins the SHAPE, because "admit the
    // path" and "admit the path for any method" are one character apart.
    expect(source).toContain(
      'if (path === "/v1/messages" || path === "/v1/chat/completions") return req.method === "POST";',
    );
    // `count_tokens` completes the Anthropic wire: no provider quota, no stored credential, and
    // a count the caller could compute from the body it already holds. Withholding it only cost
    // Claude Code its server-side count; the boundary that matters is `/api/*` below.
    expect(source).toContain(
      'if (path === "/v1/messages/count_tokens") return req.method === "POST";',
    );
  });

  test("the Gemini wire is admitted per path with its own HTTP method", () => {
    // `ocx connect agy` writes the loopback port, so without this entry every agy call 404s on a
    // hub whose public listener binds a tailnet address. The handlers resolve admission from the
    // receiving listener's policy, so this adds a wire, not a trust level.
    expect(source).toContain("const gemini = parseGeminiNativePath(path);");
    expect(source).toContain("if (gemini) return geminiRouteAllows(gemini, req.method);");
  });

  test("no /api route joins the allowlist", () => {
    // Management discovery is the other destination contract (authenticated ingress). A
    // reviewer condition on #4236: `/api/*` must never appear on this listener.
    const start = source.indexOf("function loopbackRouteAllowed(");
    const end = source.indexOf("function managementIngressRouteAllowed(", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(source.slice(start, end)).not.toContain('"/api');
  });

  test("the chat wire finishes CORS with the receiving listener's policy", () => {
    // It is now served on the loopback listener, so the public config must not be the source
    // of its CORS headers — the same rule the Anthropic routes above already follow.
    const chatStart = source.indexOf('url.pathname === "/v1/chat/completions"');
    const nextRoute = source.indexOf('url.pathname === "/v1/audio/transcriptions"', chatStart);
    expect(chatStart).toBeGreaterThan(-1);
    const branch = source.slice(chatStart, nextRoute);
    // The handler receives the caller-session-promoted request (#6520); CORS still uses req.
    expect(branch).toContain("handleChatCompletions(sessionReq, config, logCtx");
    expect(branch).toMatch(/return withCors\(\s*await handleChatCompletions\([^\n]+\),\s*req,\s*policy,\s*\)/);
    expect(branch).not.toMatch(/,\s*req,\s*config,\s*\)/);
  });
});

describe("loopback listener origin gate", () => {
  // The kernel bind stops remote TCP, but not a victim browser: an attacker page can make the
  // browser connect to 127.0.0.1, and that connection IS local. The Host/Origin gate is the
  // other half of the boundary, and the loopback view must route through it.
  test("a hostile Host is rejected under the loopback policy", () => {
    const policy = requestPolicyView(wildcardConfig, "127.0.0.1");
    expect(isAllowedRequestOrigin(
      request("/v1/responses", { Host: "attacker.example" }),
      policy,
    )).toBe(false);
  });

  test("a hostile Origin is rejected even when the Host looks local", () => {
    const policy = requestPolicyView(wildcardConfig, "127.0.0.1");
    expect(isAllowedRequestOrigin(
      request("/v1/responses", { Host: "127.0.0.1:10200", Origin: "http://attacker.example" }),
      policy,
    )).toBe(false);
  });

  test("the same hostile Origin would pass under the PUBLIC policy via same-origin", () => {
    // This is why the view matters. On a remote bind `isAllowedRequestOrigin` accepts a
    // same-origin request, so handing the public config to the loopback listener's origin
    // check would admit exactly the DNS-rebinding shape the test above rejects.
    const sameOrigin = new Request("http://attacker.example/v1/responses", {
      headers: { Origin: "http://attacker.example" },
    });
    expect(isAllowedRequestOrigin(sameOrigin, wildcardConfig)).toBe(true);
  });

  test("an ordinary local request is allowed", () => {
    const policy = requestPolicyView(wildcardConfig, "127.0.0.1");
    expect(isAllowedRequestOrigin(request("/v1/responses", { Host: "127.0.0.1:10200" }), policy)).toBe(true);
  });
});

describe("loopback listener configuration", () => {
  test("an enabled listener sharing the proxy port is rejected at write time", () => {
    // A collision would otherwise surface as a startup failure after the public listener had
    // already bound, which reads like an unrelated port conflict.
    const result = validateConfigCandidate({
      port: 10100,
      providers: { openai: { adapter: "openai", baseUrl: "https://chatgpt.com/backend-api/codex" } },
      defaultProvider: "openai",
      unauthenticatedLoopbackListener: { enabled: true, port: 10100 },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("must differ from the proxy port");
  });

  test("an enabled listener without a port is rejected on a loopback bind", () => {
    // The port-less form means "same port, on 127.0.0.1". With the public listener already on
    // 127.0.0.1 there is no such address to take, and an OS-assigned port is not the fallback:
    // it would change across restarts and strand app-servers holding the previous base_url —
    // the symptom #1102 reported and we disproved for token rotation.
    const result = validateConfigCandidate({
      port: 10100,
      providers: { openai: { adapter: "openai", baseUrl: "https://chatgpt.com/backend-api/codex" } },
      defaultProvider: "openai",
      unauthenticatedLoopbackListener: { enabled: true },
    });
    expect(result.ok).toBe(false);
  });

  test("a disabled listener needs no port", () => {
    const result = validateConfigCandidate({
      port: 10100,
      providers: { openai: { adapter: "openai", baseUrl: "https://chatgpt.com/backend-api/codex" } },
      defaultProvider: "openai",
      unauthenticatedLoopbackListener: { enabled: false },
    });
    expect(result.ok).toBe(true);
  });

  test("a distinct port is accepted and survives the parse", () => {
    const result = validateConfigCandidate({
      port: 10100,
      providers: { openai: { adapter: "openai", baseUrl: "https://chatgpt.com/backend-api/codex" } },
      defaultProvider: "openai",
      unauthenticatedLoopbackListener: { enabled: true, port: 10200 },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.config.unauthenticatedLoopbackListener).toEqual({ enabled: true, port: 10200 });
    }
  });
});

/**
 * The one-port hub (#4236). `{ enabled: true }` with no port binds 127.0.0.1:<proxy port>, so a
 * tailnet-bound hub serves remote clients on its public address and its own local processes on
 * loopback — including every integration that hardcodes `http://127.0.0.1:<proxy port>`.
 */
describe("loopback companion listener configuration", () => {
  const candidate = (overrides: Record<string, unknown> = {}) => ({
    port: 10100,
    providers: { openai: { adapter: "openai", baseUrl: "https://chatgpt.com/backend-api/codex" } },
    defaultProvider: "openai",
    unauthenticatedLoopbackListener: { enabled: true },
    ...overrides,
  });

  test("a port-less listener is accepted on a specific non-loopback bind and survives the parse", () => {
    for (const hostname of ["100.76.170.81", "192.168.1.40", "fd7a:115c:a1e0::1", "macmini.tail19a2d7.ts.net"]) {
      const result = validateConfigCandidate(candidate({ hostname }));
      expect({ hostname, ok: result.ok }).toEqual({ hostname, ok: true });
      // The absent port must SURVIVE. A schema that helpfully filled in the proxy port would
      // make the pair look like the #1102 collision on the next write.
      if (result.ok) {
        expect(result.config.unauthenticatedLoopbackListener).toEqual({ enabled: true });
      }
    }
  });

  test("a port-less listener is refused wherever the public listener already holds loopback", () => {
    // Wildcards included: 0.0.0.0 answers on 127.0.0.1 too, so the companion would collide
    // there just as surely as on an explicit loopback bind.
    for (const hostname of [
      undefined, "127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0", "00.0.0.000", "0", "*",
      "::", "[::]", "::0", "[::0]", "0::", "0:0:0:0:0:0:0:0",
    ]) {
      const result = validateConfigCandidate(candidate(hostname === undefined ? {} : { hostname }));
      expect({ hostname, ok: result.ok }).toEqual({ hostname, ok: false });
      if (!result.ok) {
        // The message has to name the collision AND both ways out, because an operator who
        // only hears "invalid" will try the other illegal shape next.
        expect(result.error).toContain("127.0.0.1:10100");
        expect(result.error).toContain("set a distinct unauthenticatedLoopbackListener.port");
        expect(result.error).toContain("remove the listener");
      }
    }
  });

  test("the proxy port named in the refusal is the configured one", () => {
    const result = validateConfigCandidate(candidate({ port: 8080, hostname: "0.0.0.0" }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("127.0.0.1:8080");
  });

  test("pointing hostname back at loopback is refused by the same check, not by the next start", () => {
    // `ocx config set hostname 127.0.0.1` on a host whose listener is already the companion
    // form writes a candidate carrying BOTH keys. Validating only the key being written would
    // let this through and turn the next `ocx start` into an EADDRINUSE rollback.
    const enabled = validateConfigCandidate(candidate({ hostname: "100.76.170.81" }));
    expect(enabled.ok).toBe(true);
    const reverted = validateConfigCandidate(candidate({ hostname: "127.0.0.1" }));
    expect(reverted.ok).toBe(false);
    if (!reverted.ok) expect(reverted.error).toContain("127.0.0.1:10100");
  });

  test("an explicit port is still required to differ, and still wins over the companion form", () => {
    const collision = validateConfigCandidate(candidate({
      hostname: "100.76.170.81",
      unauthenticatedLoopbackListener: { enabled: true, port: 10100 },
    }));
    expect(collision.ok).toBe(false);
    if (!collision.ok) expect(collision.error).toContain("must differ from the proxy port");

    const ported = validateConfigCandidate(candidate({
      hostname: "100.76.170.81",
      unauthenticatedLoopbackListener: { enabled: true, port: 10104 },
    }));
    expect(ported.ok).toBe(true);
  });

  test("effectiveLoopbackListenerPort is the single answer to \"where do local callers dial\"", () => {
    expect(effectiveLoopbackListenerPort({ unauthenticatedLoopbackListener: { enabled: true } }, 10100)).toBe(10100);
    expect(effectiveLoopbackListenerPort({ unauthenticatedLoopbackListener: { enabled: true, port: 10104 } }, 10100)).toBe(10104);
    expect(effectiveLoopbackListenerPort({ unauthenticatedLoopbackListener: { enabled: false } }, 10100)).toBeNull();
    expect(effectiveLoopbackListenerPort({}, 10100)).toBeNull();
    expect(effectiveLoopbackListenerPort(undefined, 10100)).toBeNull();
  });

  test("loopbackCompanionAllowed is the bind-scope half of that decision", () => {
    for (const hostname of ["100.76.170.81", "10.0.0.5", "hub.example.test"]) {
      expect({ hostname, allowed: loopbackCompanionAllowed(hostname) }).toEqual({ hostname, allowed: true });
    }
    for (const hostname of [undefined, "", "localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0", "::", "[::]", "*"]) {
      expect({ hostname, allowed: loopbackCompanionAllowed(hostname) }).toEqual({ hostname, allowed: false });
    }
  });
});

describe("hub management ingress configuration", () => {
  const candidate = (overrides: Record<string, unknown> = {}) => ({
    port: 10100,
    runtimeRole: "hub",
    hub: { managementIngress: { enabled: true, port: 10101 } },
    providers: { openai: { adapter: "openai", baseUrl: "https://chatgpt.com/backend-api/codex" } },
    defaultProvider: "openai",
    ...overrides,
  });

  test("missing and disabled ingress preserve the no-listener default", () => {
    const missing = validateConfigCandidate(candidate({ hub: {} }));
    expect(missing.ok).toBe(true);
    if (missing.ok) expect(missing.config.hub?.managementIngress).toBeUndefined();

    const disabled = validateConfigCandidate(candidate({ hub: { managementIngress: { enabled: false } } }));
    expect(disabled.ok).toBe(true);
    if (disabled.ok) expect(disabled.config.hub?.managementIngress).toEqual({ enabled: false });
  });

  test("enabled ingress requires the hub role", () => {
    // `client` carries a complete connection block so the ingress rule is what refuses it.
    // Without one it is refused earlier, by the rule that a client role needs that block,
    // and asserting the ingress wording would be asserting an ordering these two
    // independent rules never promise.
    for (const runtimeRole of [undefined, "standalone", "client"] as const) {
      const result = validateConfigCandidate(candidate({
        runtimeRole,
        ...(runtimeRole === "client" ? {
          client: {
            serverUrl: "https://hub.example.test",
            managementUrl: "https://hub.example.test",
            managementTransport: "direct",
            selectedClients: ["codex"],
            tokenEnv: "OPENCODEX_API_AUTH_TOKEN",
            apiKeyId: "client-key-1",
            tokenFingerprint: "a".repeat(64),
            protocolVersion: 1,
            connectedAt: "2026-08-28T00:00:00.000Z",
          },
        } : {}),
      }));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain("requires runtimeRole hub");
    }
  });

  test("enabled ingress rejects public and unauthenticated-loopback port collisions", () => {
    const publicCollision = validateConfigCandidate(candidate({
      hub: { managementIngress: { enabled: true, port: 10100 } },
    }));
    expect(publicCollision.ok).toBe(false);
    if (!publicCollision.ok) expect(publicCollision.error).toContain("must differ from the proxy port");

    const loopbackCollision = validateConfigCandidate(candidate({
      unauthenticatedLoopbackListener: { enabled: true, port: 10101 },
    }));
    expect(loopbackCollision.ok).toBe(false);
    if (!loopbackCollision.ok) expect(loopbackCollision.error).toContain("unauthenticatedLoopbackListener.port");
  });

  test("a valid hub ingress survives strict parsing", () => {
    const result = validateConfigCandidate(candidate());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config.hub?.managementIngress).toEqual({ enabled: true, port: 10101 });
  });
});

describe("injected Codex provider block", () => {
  test("a wildcard bind alone still emits the env auth header", () => {
    expect(shouldInjectApiAuthHeader({ hostname: "0.0.0.0" })).toBe(true);
  });

  test("enabling the loopback listener drops the header", () => {
    // The directly-spawned app-server has no OPENCODEX_API_AUTH_TOKEN, so emitting the header
    // would make Codex send an empty value rather than authenticate.
    expect(shouldInjectApiAuthHeader({
      hostname: "0.0.0.0",
      unauthenticatedLoopbackListener: { enabled: true, port: 10200 },
    })).toBe(false);
  });

  test("a disabled listener leaves the wildcard behaviour intact", () => {
    expect(shouldInjectApiAuthHeader({
      hostname: "0.0.0.0",
      unauthenticatedLoopbackListener: { enabled: false },
    })).toBe(true);
  });

  test("the emitted block points at the loopback port and carries no auth header", () => {
    // shouldInjectApiAuthHeader alone does not prove the injected TOML is usable. Assert the
    // rendered block, because that is what a directly spawned app-server actually reads: a
    // base_url on the public port, or an env header it cannot populate, both reproduce #1102.
    const block = buildProviderTableBlock(10200, false, false, "0.0.0.0");
    expect(block).toContain('base_url = "http://127.0.0.1:10200/v1"');
    expect(block).not.toContain("env_http_headers");
    expect(block).not.toContain("env_key");
  });
});

describe("listener route allowlists", () => {
  const hub = { runtimeRole: "hub" } as const;

  function ask(allow: (url: URL, req: Request) => boolean, method: string, path: string, headers: Record<string, string> = {}): boolean {
    const url = new URL(`http://127.0.0.1${path}`);
    return allow(url, new Request(url, { method, headers }));
  }

  test("the loopback listener admits the direct-spawn wires and refuses management", () => {
    const allow = (method: string, path: string, headers: Record<string, string> = {}) => ask(loopbackRouteAllowed, method, path, headers);
    expect(allow("POST", "/v1/responses")).toBe(true);
    expect(allow("GET", "/v1/responses")).toBe(false);
    expect(allow("GET", "/v1/responses", { upgrade: "websocket" })).toBe(true);
    expect(allow("POST", "/v1/embeddings")).toBe(true);
    expect(allow("POST", "/v1/messages/count_tokens")).toBe(true);
    expect(allow("POST", "/v1/videos")).toBe(true);
    expect(allow("GET", "/v1/videos/abc")).toBe(true);
    expect(allow("POST", "/v1/videos/abc")).toBe(false);
    expect(allow("GET", "/v1/models")).toBe(true);
    expect(allow("POST", "/v1/models")).toBe(false);
    expect(allow("POST", "/v1/models/gemini-2.5-flash:generateContent")).toBe(true);
    expect(allow("GET", "/v1/models/gemini-2.5-flash:generateContent")).toBe(false);
    expect(allow("POST", "/v1/realtime")).toBe(false);
    expect(allow("GET", "/v1/realtime", { upgrade: "websocket" })).toBe(true);
    expect(allow("POST", "/v1/live")).toBe(true);
    expect(allow("POST", "/v1/realtime/calls")).toBe(true);
    expect(allow("GET", "/v1/live/call-1", { upgrade: "websocket" })).toBe(true);
    expect(allow("GET", "/v1/live/call-1")).toBe(false);
    expect(allow("POST", "/v1/alpha/notes/v2/read_file")).toBe(true);
    expect(allow("GET", "/v1/alpha/notes/v2/read_file")).toBe(false);
    expect(allow("GET", "/api/logs")).toBe(false);
    expect(allow("GET", "/healthz")).toBe(false);
  });

  test("hub management admits the dashboard and refuses the data plane", () => {
    const allow = (method: string, path: string, headers: Record<string, string> = {}) =>
      ask((url, req) => managementIngressRouteAllowed(hub, url, req), method, path, headers);
    expect(allow("GET", "/api/logs")).toBe(true);
    expect(allow("POST", "/api/chat")).toBe(false);
    expect(allow("GET", "/api/tags")).toBe(false);
    expect(allow("GET", "/v1beta/models")).toBe(false);
    expect(allow("GET", "/v1/models")).toBe(false);
    expect(allow("GET", "/healthz")).toBe(false);
    expect(allow("GET", "/readyz")).toBe(false);
    expect(allow("GET", "/")).toBe(true);
    expect(allow("POST", "/")).toBe(false);
    expect(allow("GET", "/settings")).toBe(true);
    expect(allow("GET", "/missing-page.html")).toBe(false);
    expect(allow("GET", "/%ZZ")).toBe(false);
    expect(allow("POST", "/opencodex-session")).toBe(true);
    expect(allow("PUT", "/opencodex-session")).toBe(false);
  });
});
