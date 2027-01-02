import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { getConfigDir, saveConfig } from "../../src/config";
import { HOME_INITIATED_LINK_TUNNEL, relayLinkDataRequest } from "../../src/client/link-relay";
import { linkStorePath } from "../../src/link/paths";
import { writeLinkStore } from "../../src/link/store";
import {
  ensureQuotaPoolIdentity, quotaPoolIdentityPath, readQuotaPoolIdentity, resetQuotaPoolIdentityMemoForTests,
} from "../../src/quota-pool/identity";
import { SERVED_BY_HEADER } from "../../src/remote/served-by";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { clearKeyCooldowns } from "../../src/providers/key-failover";
import { createAdmittedHttpTurn } from "../../src/server/admitted-http-turn";
import { requestPolicyView } from "../../src/server/auth-cors";
import { createServeOptions, type ServeOptionsContext } from "../../src/server/index/serve-options";
import { finalReplyLabel, fixedSelection, publicId } from "../../src/server/responses/reply-label-evidence";
import { strip, cleanClientHistory, replyIdentity } from "../../src/server/responses/reply-label-history";
import * as replyOutput from "../../src/server/responses/reply-label-output";
import type { WsData } from "../../src/server/ws-bridge";
import { normalizeLogConversationId } from "../../src/usage/log-conversation-id";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { startServer } from "../../src/server";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeAfterBackgroundWork } from "../helpers/remove-tree";
import { SERVER_BUDGET_MS } from "../helpers/test-budget";

setDefaultTimeout(SERVER_BUDGET_MS);

const API_KEY = "served-by-env-admission";
const LINKED_KEY = "served-by-linked-admission";
const INSTANCE_ID = /^home_[0-9a-f]{32}$/;
const previous = { home: process.env.OPENCODEX_HOME, apiToken: process.env.OPENCODEX_API_AUTH_TOKEN };
let testHome = "";
let codexHome: IsolatedCodexHome | null = null;
let server: ReturnType<typeof startServer> | null = null;

function config(role: "hub" | "standalone"): OcxConfig {
  return {
    port: 0,
    hostname: role === "hub" ? "0.0.0.0" : "127.0.0.1",
    ...(role === "hub" ? { runtimeRole: "hub" } : {}),
    defaultProvider: "mock",
    providers: { mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:9/v1", allowPrivateNetwork: true, liveModels: false, models: ["m"] } },
    apiKeys: [{ id: "linked-key", name: "linked-key", key: LINKED_KEY, createdAt: "2026-10-22T00:00:00.000Z" }],
    clientIntegrations: { codex: false },
    webSearchSidecar: { enabled: false },
  } as OcxConfig;
}

function start(role: "hub" | "standalone") {
  saveConfig(config(role));
  server = startServer(0);
  return server;
}

const auth = { "x-opencodex-api-key": API_KEY };

async function health(): Promise<Record<string, unknown>> {
  return await (await fetch(new URL("/healthz", server!.url))).json() as Record<string, unknown>;
}

/** The server mints the identity in the background after it listens; wait for /healthz to carry it. */
async function instanceIdFromHealth(): Promise<string> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const id = (await health()).instanceId;
    if (id !== undefined) {
      expect(id).toMatch(INSTANCE_ID);
      return id as string;
    }
    await Bun.sleep(10);
  }
  throw new Error("instanceId never appeared on /healthz");
}

function expectOpaque(id: string): void {
  expect(id).toMatch(INSTANCE_ID);
  const body = id.slice("home_".length);
  const label = hostname().toLowerCase().split(".")[0] ?? "";
  if (label.length >= 8) {
    expect(body).not.toContain(label);
    expect(body).not.toContain(Buffer.from(label).toString("hex").slice(0, 16));
  }
}

async function stopServer(): Promise<void> {
  if (server) await server.stop(true);
  server = null;
}

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), "ocx-served-by-"));
  process.env.OPENCODEX_HOME = testHome;
  process.env.OPENCODEX_API_AUTH_TOKEN = API_KEY;
  resetQuotaPoolIdentityMemoForTests();
  codexHome = installIsolatedCodexHome("ocx-served-by-codex-");
});

afterEach(async () => {
  await stopServer();
  codexHome?.restore();
  codexHome = null;
  resetQuotaPoolIdentityMemoForTests();
  for (const [key, value] of [["OPENCODEX_HOME", previous.home], ["OPENCODEX_API_AUTH_TOKEN", previous.apiToken]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (testHome) await removeTreeAfterBackgroundWork(testHome);
  testHome = "";
});

describe("GET /healthz instanceId", () => {
  test("is the install's opaque homeId, stable across restarts", async () => {
    start("standalone");
    const first = await instanceIdFromHealth();
    expect(first).toBe(readQuotaPoolIdentity()!.homeId);
    expectOpaque(first);
    await stopServer();
    resetQuotaPoolIdentityMemoForTests();
    start("standalone");
    expect(await instanceIdFromHealth()).toBe(first);
    const models = await fetch(new URL("/v1/models", server!.url), { headers: auth });
    expect(models.headers.get(SERVED_BY_HEADER)).toBe(first);
  });

  test("a fresh install gets a different id: nothing machine-derived", async () => {
    start("standalone");
    const first = await instanceIdFromHealth();
    await stopServer();
    process.env.OPENCODEX_HOME = mkdtempSync(join(tmpdir(), "ocx-served-by-other-"));
    const other = process.env.OPENCODEX_HOME;
    try {
      resetQuotaPoolIdentityMemoForTests();
      start("standalone");
      const second = await instanceIdFromHealth();
      expectOpaque(second);
      expect(second).not.toBe(first);
    } finally {
      await stopServer();
      process.env.OPENCODEX_HOME = testHome;
      await removeTreeAfterBackgroundWork(other);
    }
  });

  test("an unavailable identity omits the field and the header instead of sending an empty value", async () => {
    // A malformed file is refused and never overwritten, so the identity stays unavailable.
    writeFileSync(quotaPoolIdentityPath(getConfigDir()), JSON.stringify({ version: 1, homeId: "", secret: "" }), { mode: 0o600 });
    start("standalone");
    await Bun.sleep(200);
    const body = await health();
    expect(body.status).toBe("ok");
    expect("instanceId" in body).toBe(false);
    const models = await fetch(new URL("/v1/models", server!.url), { headers: auth });
    expect(models.status).toBe(200);
    expect(models.headers.has(SERVED_BY_HEADER)).toBe(false);
  });

  test("a package-tree fence keeps the id on /healthz and the header on /v1/models", async () => {
    const homeId = ensureQuotaPoolIdentity().homeId;
    saveConfig(config("standalone"));
    server = startServer(0, {
      packageTreeIntegrity: { status: () => ({ ok: false as const, reason: "package_tree_replaced" as const }), dispose: () => {} },
    });
    const health = await fetch(new URL("/healthz", server.url));
    expect(health.status).toBe(503);
    expect(await health.json()).toMatchObject({ status: "restart_required", instanceId: homeId });
    const models = await fetch(new URL("/v1/models", server.url), { headers: auth });
    expect(models.status).toBe(503);
    expect(models.headers.get(SERVED_BY_HEADER)).toBe(homeId);
  });
});

describe("x-opencodex-served-by on GET /v1/models", () => {
  test("standalone: the proxy names itself", async () => {
    start("standalone");
    const id = await instanceIdFromHealth();
    for (const query of ["", "?client_version=0.130.0"]) {
      const response = await fetch(new URL(`/v1/models${query}`, server!.url), { headers: auth });
      expect(response.status).toBe(200);
      expect(response.headers.get(SERVED_BY_HEADER)).toBe(id);
    }
    // Refusals from the same route name the same Home; other routes carry no header.
    const refusal = await fetch(new URL("/v1/models", server!.url), { headers: { origin: "https://elsewhere.example" } });
    // Loopback admits the keyless call; the foreign Origin is what refuses it.
    expect(refusal.status).toBe(403);
    expect(await refusal.text()).toContain("origin_rejected");
    expect(refusal.headers.get(SERVED_BY_HEADER)).toBe(id);
    expect((await fetch(new URL("/healthz", server!.url))).headers.has(SERVED_BY_HEADER)).toBe(false);
  });

  test("Hub data listener: the response a Hub-mode client's Codex reads names the Hub", async () => {
    start("hub");
    const id = await instanceIdFromHealth();
    const response = await fetch(new URL("/v1/models", server!.url), { headers: { authorization: `Bearer ${LINKED_KEY}` } });
    expect(response.status).toBe(200);
    expect(response.headers.get(SERVED_BY_HEADER)).toBe(id);
  });

  test("Remote Link Child relay: the Child returns the Home's id unchanged", async () => {
    writeLinkStore(linkStorePath(), {
      version: 1,
      listenerPort: null,
      links: [{
        id: "lnk_00000000000000ab", alias: "served-by-test", direction: "client-initiated",
        hostKeyFingerprint: "SHA256:abcdefghijklmnop", tunnelPort: 2222, apiKeyId: "linked-key", createdAt: "2026-10-22T00:00:00.000Z",
      }],
    });
    start("hub");
    const homeId = await instanceIdFromHealth();
    const linkPort = JSON.parse(await Bun.file(linkStorePath()).text()).listenerPort as number;
    const relay = (fetchImpl: typeof fetch) => relayLinkDataRequest(
      new Request("http://127.0.0.1:10100/v1/models", { headers: { authorization: "Bearer child-local-caller" } }),
      { tunnelPort: linkPort, admissionKey: LINKED_KEY },
      { fetchImpl, tunnel: HOME_INITIATED_LINK_TUNNEL },
    );
    const relayed = await relay(fetch);
    expect(relayed.status).toBe(200);
    expect(relayed.headers.get(SERVED_BY_HEADER)).toBe(homeId);
    // A Child never substitutes its own id: whatever the Home names passes through as is.
    const otherHome = `home_${"a".repeat(32)}`;
    const passed = await relay((async () => Response.json({ data: [] }, { headers: { [SERVED_BY_HEADER]: otherHome } })) as typeof fetch);
    expect(passed.headers.get(SERVED_BY_HEADER)).toBe(otherHome);
    const unstamped = await relay((async () => Response.json({ data: [] })) as typeof fetch);
    expect(unstamped.headers.has(SERVED_BY_HEADER)).toBe(false);
  });
});

describe("reply label attribution", () => {
  const id = "ocx-" + "0".repeat(32), thread = crypto.randomUUID();
  const model = "Qwen3-Coder-480B-A35B-Instruct", alt = "gpt-6.2-sol";
  function row(input = "personal-pool", kind = "combo", actual = model) {
    return {
      requestId: id, conversationId: normalizeLogConversationId(thread), inboundProtocol: "responses", status: 200,
      provider: kind === "combo" ? "combo" : "hidden-provider", model: kind === "combo" ? input : actual,
      requestedModel: input, servedModel: actual, wireModel: actual, resolvedModel: actual,
      accountLogLabel: "internal-team", apiKeyId: "fake-id",
      routeDecision: { version: 1, routeKind: kind, requestedModel: input, selected: { model: alt, tieBreak: "failover" } },
      attempts: [
        { provider: "private-one", model: alt, status: 403, errorCode: "denied" },
        { provider: "private-two", model: actual, status: 200, sendCount: 1, requestedEffort: "none->low" },
      ],
    } as any;
  }
  const read = (r: any, header?: string, input = r.requestedModel) => finalReplyLabel(r, id, new Headers({ "thread-id": thread }), input, header ?? null, "zh");
  const mark = (prefix = "组合", name = model) => "\n\n---\n\n\x60" + prefix + " · " + name + " · 路由档位 Low\x60";

  test("combo, JEV and policy labels name the successful send and keep the original selector without leaking names", () => {
    for (const strategy of ["failover", "round-robin", "least-used", "reset-window", "random", "jev", "new-strategy"]) {
      for (const input of ["combo/a-private-name", "company-pool", "部署组", "combo/jev-auto", "jev-auto"]) {
        const r = row(input);
        r.routeDecision.selected.tieBreak = strategy;
        r.jevDecision = { model: alt, effort: "high" };
        const tag = read(r);
        expect(tag).toEqual(mark(strategy === "jev" && ["combo/jev-auto", "jev-auto"].includes(input) ? "JEV Auto" : "组合"));
        expect(strip("answer" + tag)).toBe("answer");
      }
    }
    const jev = row("jev-auto");
    jev.routeDecision.selected.tieBreak = "jev";
    expect(read(jev, undefined, "jev-auto--fast")).toBe(mark("JEV Auto"));
    const policy = row("my-alias", "policy");
    policy.routeDecision.profile = { id: "staff-only" };
    policy.routeDecision.requestedModel = "policy/staff-only";
    for (const selector of [undefined, "my-alias--fast", "my-alias--high"]) expect(read(policy, undefined, selector)).toBe(mark("路由"));
    for (const selector of ["my-alias--bogus", "other-alias"]) expect(read(policy, undefined, selector)).toBeUndefined();
    policy.routeDecision.profile.id = "different";
    expect(read(policy)).toBeUndefined();
    for (const kind of ["explicit-account", "explicit-provider", "default-provider", "native"]) {
      expect(read(row("personal-alias", kind))).toBe(mark("路由"));
      expect(read(row("provider/" + model, kind))).toBeUndefined();
      expect(read(row(model, kind))).toBeUndefined();
      expect(read(row(model, kind), undefined, model + "--fast")).toBeUndefined();
      expect(read(row("provider/org-" + model, kind, "org/" + model))).toBeUndefined();
    }
    const shadow = row("second/" + model, "explicit-provider");
    shadow.shadowCallRewrittenFrom = "previous-id";
    expect(read(shadow, undefined, "previous-id")).toBe(mark("路由"));
    const r = row("daily", "combo", alt);
    expect(finalReplyLabel(r, id, new Headers({ "thread-id": thread }), "daily", null, "en")).toEndWith("Combo · GPT-6.2 Sol · Routed effort Low\x60");
    expect(strip("reply" + mark().replace("路由档位", "Routed effort"))).toContain("Routed effort");
  });
  test("attribution needs a valid router trace, the same request and its final successful send", () => {
    const r = row();
    const echo = { ...row("daily--fast"), wireModel: undefined, servedModel: "daily--fast", resolvedModel: "daily--fast" };
    expect(read(echo, model)).toBe(mark());
    expect(read(echo)).toBeUndefined();
    expect(read(echo, alt)).toBeUndefined();
    expect(read({ ...echo, wireModel: alt }, model)).toBeUndefined();
    expect(read({ ...echo, resolvedModel: alt }, model)).toBeUndefined();
    for (const patch of [
      { provider: "other" }, { model: "wrong" }, { routeDecision: undefined }, { requestedModel: "different" },
      { wireModel: alt }, { servedModel: alt }, { servedModel: null, resolvedModel: alt },
      { wireModel: alt, servedModel: alt, resolvedModel: alt },
    ])
      expect(read({ ...r, ...patch })).toBeUndefined();
    for (const patch of [{ version: 2 }, { routeKind: "unexpected" }, { requestedModel: "different" }])
      expect(read({ ...r, routeDecision: { ...r.routeDecision, ...patch } })).toBeUndefined();
    expect(read(r, alt)).toBeUndefined();
    expect(read({ ...r, servedModel: undefined, wireModel: undefined, resolvedModel: undefined })).toBe(mark());
    const custom = { ...r, wireModel: "custom-v3", servedModel: "custom-v3", resolvedModel: "custom-v3" };
    expect(read(custom, "custom-v3")).toBe(mark("组合", "custom-v3"));
    for (const kind of ["explicit-provider", "combo", "policy"]) {
      const a = row("vendor/auto", kind, "auto");
      expect(read(a)).toBeUndefined();
      a.servedModel = model;
      expect(read(a, model)).toBeUndefined();
      a.resolvedModel = model;
      expect(read(a)).toBeUndefined();
      expect(read(a, alt)).toBeUndefined();
      expect(read(a, model)).toBe(mark(kind === "combo" ? "组合" : "路由"));
    }
    expect(read({ ...row(model), servedModel: null })).toBeUndefined();
    for (const patch of [
      { requestId: "other" }, { conversationId: "other" }, { status: 499 }, { terminalSource: "synthetic" },
      { closeReason: "client_cancel" }, { terminalStatus: "incomplete" }, { attemptNormalizationDropped: true },
      { failureStage: "decode" }, { failureCause: "invalid" }, { errorCode: "error" }, { attempts: [] },
      { attempts: [r.attempts[1], r.attempts[1]] }, { attempts: [r.attempts[0]] },
    ]) expect(read({ ...r, ...patch })).toBeUndefined();
    for (const patch of [{ sendCount: 0 }, { locallyAnswered: true }, { streamAborted: true }, { errorCode: "aborted" }]) {
      expect(read({ ...r, attempts: [{ ...r.attempts[1], ...patch }] })).toBeUndefined();
    }
  });
  test("model display rejects sensitive and untrusted identifiers, including attempted suffix injection", () => {
    for (const bad of [
      "unknown", "auto", "vendor/router", "combo/daily", "POLICY/alias", "https://host/model", "key-run", "user-key",
      "sk-example", "team@alias", "account-one", "bearer-test", "authorization", "foo?token=value", "bad model",
      "abc\nmore", "m\x60raw", "../foo", "test/../foo", "bad:token", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "123456789012", "d34db33f".repeat(6), "x-".repeat(63), "sample/ghp_fixture", "x/secret", "dummy-a", "redacted",
      "model-123456789012345",
    ]) {
      expect(publicId(bad)).toBeUndefined();
      expect(read(row("hidden", "combo", bad))).toBeUndefined();
    }
    for (const sensitive of ["internal-team", "fake-id", "mock-account", "private-two", "private-one"])
      expect(read(row("hidden", "combo", sensitive))).toBeUndefined();
    for (const name of ["deepseek-v4.1-pro", "org/" + model, "org/llama-3.2:13b", "glm-5.2", "custom-v2"]) {
      expect(publicId(name)).toBe(name.split("/").at(-1));
      const tag = read(row("secret-pool", "combo", name))!;
      expect(tag).toBe(mark("组合", publicId(name)));
      expect(strip("ok" + tag)).toBe("ok");
    }
  });
  test("history strips only the reserved terminal assistant suffix, never user, tool, or commentary", () => {
    for (const prefix of ["组合", "路由", "JEV Auto"]) {
      const text = "example" + mark(prefix);
      const b = { input: [
        { role: "assistant", content: [{ type: "output_text", text }] },
        { role: "assistant", content: text, phase: "final_answer" },
        { role: "assistant", content: text, phase: "commentary" },
        { role: "assistant", content: text + " extra" },
        { role: "user", content: text },
        { role: "tool", content: text },
        { type: "function_call_output", output: text },
      ] };
      const untouched = JSON.stringify(b.input.slice(2));
      const headers = new Headers({ "thread-id": thread });
      const config = { routedReplyLabels: { enabled: false, locale: "zh" } } as OcxConfig;
      const loopback = { kind: "loopback", source: "loopback" } as const;
      const before = JSON.stringify(b);
      expect(cleanClientHistory(b, headers, config, { kind: "environment", source: "bearer" })).toBe(false);
      expect(cleanClientHistory(b, headers, config, loopback, { inboundWire: "responses", concreteSelection: true })).toBe(false);
      expect(cleanClientHistory(b, headers, config, loopback, { inboundWire: "chat", concreteSelection: false })).toBe(false);
      expect(cleanClientHistory(b, headers, {} as OcxConfig, loopback)).toBe(false);
      expect(JSON.stringify(b)).toBe(before);
      expect(cleanClientHistory(b, headers, config, loopback, { inboundWire: "responses", concreteSelection: false })).toBe(true);
      expect(b.input[0]!.content).toEqual([{ type: "output_text", text: "example" }]);
      expect(b.input[1]!.content).toBe("example");
      expect(JSON.stringify(b.input.slice(2))).toBe(untouched);
      expect(cleanClientHistory(b, headers, config, loopback)).toBe(false);
      expect(strip(text.replace(" Low", " Invalid"))).toBe(text.replace(" Low", " Invalid"));
    }
    const codexThread = "4d6f1c2a-8b3e-4f5a-9c7d-1e2f3a4b5c6d", turn = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
    const session = "0f1e2d3c-4b5a-4968-8776-655443322110";
    const meta = { thread_id: codexThread, turn_id: turn, request_kind: "turn", model: "jev-auto" };
    const identity = (m: object = meta, extra: Record<string, string> = {}, body: object = { model: "jev-auto" }) =>
      replyIdentity(new Headers({ "x-codex-turn-metadata": JSON.stringify(m), "thread-id": codexThread, host: "127.0.0.1:45678",
        "content-type": "application/json", ...extra }), body);
    expect(identity()).toEqual({ thread: codexThread, turn, selector: "jev-auto" });
    expect(identity({ ...meta, thread_source: "user", model: "combo/jev-auto" }, {}, { model: "combo/jev-auto" }))
      .toEqual({ thread: codexThread, turn, selector: "combo/jev-auto" });
    expect(identity({ ...meta, thread_source: "cloud_threads.create" })?.thread).toBe(codexThread);
    expect(identity(meta, { "session-id": session })?.thread).toBe(codexThread);
    for (const change of [{ request_kind: "compact" }, { thread_source: "thread_title" }, { thread_id: turn }, { turn_id: codexThread }, { turn_id: "" },
      { subagent_kind: "review" }, { parent_thread_id: turn }, { model: "gpt-6.2-sol" }]) expect(identity({ ...meta, ...change })).toBeUndefined();
    for (const body of [{ model: "other" }, { model: "jev-auto-other" }, { response_format: "json" }, { generate: false },
      { text: { format: { type: "json_schema" } } }, { client_metadata: { "x-codex-turn-metadata": JSON.stringify({ ...meta, turn_id: session }) } }])
      expect(identity(meta, {}, { model: "jev-auto", ...body })).toBeUndefined();
    for (const extra of [{ "x-openai-subagent": "x" }, { "x-codex-parent-thread-id": "x" }, { "session-id": "not-a-uuid" },
      { "session-id": session, "x-codex-parent-thread-id": session }]) expect(identity(meta, extra)).toBeUndefined();
  });
  test("only a selection whose routed model is already named skips decoration", () => {
    const context = (input: string, kind: string, wire?: string, extra: object = {}) => ({
      requestedModel: input, provider: kind === "combo" ? "combo" : "p", model: input,
      routeDecision: { version: 1, routeKind: kind, requestedModel: input }, activeAttempt: wire ? { model: wire } : undefined, ...extra,
    }) as any;
    for (const kind of ["explicit-account", "explicit-provider", "default-provider", "native"]) {
      expect(fixedSelection(context(alt, kind, alt), alt)).toBe(true);
      expect(fixedSelection(context("p/" + alt, kind, alt), "p/" + alt)).toBe(true);
      expect(fixedSelection(context(alt, kind, alt), alt + "--fast")).toBe(true);
      expect(fixedSelection(context("my-alias", kind, alt), "my-alias")).toBe(false);
      expect(fixedSelection(context(alt, kind, alt, { wireModel: model }), alt)).toBe(false);
      expect(fixedSelection(context(alt, kind), alt)).toBe(false);
      expect(fixedSelection(context("p/auto", kind, "auto"), "p/auto")).toBe(false);
    }
    for (const kind of ["combo", "policy", "future-kind"]) expect(fixedSelection(context(alt, kind, alt), alt)).toBe(false);
    expect(fixedSelection({ requestedModel: alt, provider: "p", model: alt, activeAttempt: { model: alt } } as any, alt)).toBe(false);
  });

  test("Codex HTTP ingress labels only the successful fallback, follows the hub language and cleans replay", async () => {
    const release = acquireOwnedSpendHome();
    const sends: { model: string; input: unknown; reasoning?: unknown }[] = [];
    const upstream: string[] = [];
    let routed = Promise.withResolvers<void>();
    const decorated = spyOn(replyOutput, "decorateReply");
    const provider = (model: string, fail = false): OcxProviderConfig => ({
      adapter: "openai-responses", baseUrl: "https://fixture.invalid/v1", authMode: "key", apiKey: "fixture-key",
      liveModels: false, models: [model], modelReasoningEfforts: { [model]: ["low", "high"] },
      fetch: (async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        sends.push({ model: body.model, input: body.input, reasoning: body.reasoning });
        if (fail) return Response.json({ error: { type: "permission_denied", message: "fixture" } }, { status: 403 });
        const item = { type: "message", id: "msg_1", role: "assistant", status: "completed",
          phase: "final_answer", content: [{ type: "output_text", text: "A reply", annotations: [] }] };
        const response = { object: "response", id: "resp_1", model, status: "completed", output: [item],
          usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 } };
        const headers = { "openai-model": model };
        if (!body.stream) return Response.json(response, { headers });
        const events = [
          { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
          { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
          { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "A reply" },
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response },
        ];
        const bytes = events.map(e => new TextEncoder().encode("event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n"));
        const live = new ReadableStream<Uint8Array>({ async pull(c) {
          if (bytes.length === 1) await routed.promise;
          const next = bytes.shift();
          upstream.push(next ? "frame" : "close");
          if (next) c.enqueue(next); else c.close();
        } }, { highWaterMark: 0 });
        upstream.push("headers");
        return new Response(live, { headers: { ...headers, "content-type": "text/event-stream" } });
      }) as typeof fetch,
    });
    const chatWire: Record<string, unknown>[] = [];
    const chat = (model: string, extra: Partial<OcxProviderConfig>): OcxProviderConfig => ({
      adapter: "openai-chat", baseUrl: "https://chat.invalid/v1", authMode: "key", apiKey: "fixture-key",
      liveModels: false, models: [model], ...extra,
      fetch: (async (_url: string, init: RequestInit) => {
        chatWire.push(JSON.parse(String(init.body)));
        const chunk = (delta: unknown, finish_reason: string | null = null) => "data: " + JSON.stringify({
          id: "chat_1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
        return new Response(chunk({ role: "assistant", content: "A reply" }) + chunk({}, "stop") + "data: [DONE]\n\n",
          { headers: { "content-type": "text/event-stream" } });
      }) as typeof fetch,
    });
    const first = "gemini-3.8-flash", last = "gpt-6.2-sol", plain = "deepseek-v3";
    const effortless = {
      "chat-disabled": chat(plain, { noReasoningModels: [plain] }),
      "chat-empty": chat(plain, { modelReasoningEfforts: { [plain]: [] } }),
      "responses-disabled": { ...provider(last), noReasoningModels: [last] },
      "responses-empty": { ...provider(last), modelReasoningEfforts: { [last]: [] } },
    };
    const targets = [{ provider: "first", model: first }, { provider: "second", model: last }];
    const config: OcxConfig = {
      port: 0, defaultProvider: "second", websockets: false,
      providers: { first: provider(first, true), second: provider(last), chatty: chat(plain, {}), ...effortless },
      combos: {
        demo: { strategy: "failover", alias: "daily", targets },
        ...Object.fromEntries(["chatty", ...Object.keys(effortless)].map(name => [name, { strategy: "failover" as const,
          alias: "pool-" + name, targets: [{ provider: name, model: name.startsWith("chat") ? plain : last }] }])),
      },
      routingProfiles: { dynamic: { alias: "choose", candidates: [targets[1]!] }, ordered: { alias: "chain", candidates: targets } },
      routedReplyLabels: { enabled: true, locale: "en" },
    };
    const busy = () => new Response(null, { status: 503 });
    const options = createServeOptions({
      config, deps: {}, managementApiDeps: {}, listenPort: 0, inboundBodyLimitBytes: 1024 * 1024,
      ingressForServer: () => "unauthenticated-loopback", loopbackPolicy: () => requestPolicyView(config, "127.0.0.1"),
      loopbackRouteAllowed: (url: URL) => url.pathname === "/v1/responses",
      packageTreeIntegrity: { status: () => ({ ok: true }) }, serverBusyResponse: busy,
      runAdmittedHttpTurn: createAdmittedHttpTurn(() => config.maxInboundBodyBytes, busy),
    } as unknown as ServeOptionsContext);
    const server = Bun.serve<WsData>({ ...options, hostname: "127.0.0.1", port: 0 });
    const thread = crypto.randomUUID();
    const send = async (model: string, stream: boolean, input: unknown = "Hello", session = thread) => {
      const metadata = { thread_id: thread, turn_id: crypto.randomUUID(), request_kind: "turn", model };
      routed = Promise.withResolvers<void>();
      const response = await fetch(new URL("/v1/responses", server.url), {
        method: "POST", headers: { "Content-Type": "application/json", "thread-id": thread,
          "session-id": session, "x-codex-turn-metadata": JSON.stringify(metadata) },
        body: JSON.stringify({ model, input, stream, reasoning: { effort: "low" } }),
      });
      expect(response.status).toBe(200);
      if (stream) upstream.push("client");
      routed.resolve();
      const raw = await response.text();
      if (!stream) return JSON.parse(raw).output[0].content[0].text;
      const events = raw.split(/\r?\n/).filter(s => s.startsWith("data: {")).map(s => JSON.parse(s.slice(6)));
      const text = events.filter(e => e.type === "response.output_text.delta").map(e => e.delta).join("");
      expect(events.find(e => e.type === "response.completed").response.output[0].content[0].text).toBe(text);
      return text;
    };
    try {
      expect(await send("chain", true)).toEndWith("Route · GPT-6.2 Sol · Routed effort Low\x60");
      expect(sends.map(s => s.model)).toEqual([first, last]);
      const reply = await send("daily", true);
      expect(sends.slice(2).map(s => s.model)).toEqual([first, last]);
      expect(reply).toBe("A reply\n\n---\n\n\x60Combo · GPT-6.2 Sol · Routed effort Low\x60");
      config.routedReplyLabels = { enabled: true, locale: "zh" };
      expect(await send("choose", false)).toEndWith("路由 · GPT-6.2 Sol · 路由档位 Low\x60");
      expect(await send("choose", true)).toEndWith("路由 · GPT-6.2 Sol · 路由档位 Low\x60");
      const wrapped = decorated.mock.calls.length;
      expect(wrapped).toBe(4);
      expect(await send("second/" + last, true)).toBe("A reply");
      expect(await send("second/" + last, false)).toBe("A reply");
      expect(decorated.mock.calls.length).toBe(wrapped);
      expect(await send("daily", true, "Hello", crypto.randomUUID())).toEndWith("组合 · GPT-6.2 Sol · 路由档位 Low`");
      config.routedReplyLabels.locale = "en";
      expect(await send("pool-chatty", true)).toEndWith("Combo · deepseek-v3 · Low (sent, unconfirmed)`");
      expect(chatWire.at(-1)!.reasoning_effort).toBe("low");
      for (const name of Object.keys(effortless)) {
        expect(await send("pool-" + name, true)).toEndWith("Effort not reported`");
        if (name.startsWith("chat")) for (const field of ["reasoning_effort", "reasoning", "thinking"]) expect(chatWire.at(-1)![field]).toBeUndefined();
        else expect(sends.at(-1)!.reasoning).toBeUndefined();
      }
      config.routedReplyLabels.enabled = false;
      expect(await send("daily", false, [{ role: "assistant", content: reply }, { role: "user", content: "Next" }])).toBe("A reply");
      const replay = JSON.stringify(sends.at(-1)!.input);
      expect(replay).toContain("A reply");
      expect(replay).not.toContain("Routed effort");
      const streams = upstream.join(" ").split(/ (?=headers)/);
      expect(streams.length).toBeGreaterThan(5);
      for (const order of streams) expect(order).toMatch(/^headers(?: frame){1,4} client(?: frame)* frame close(?: client)*$/);
    } finally {
      decorated.mockRestore();
      await server.stop(true);
      release();
      clearKeyCooldowns();
      clearComboSelectionState();
      clearComboTargetCooldowns();
    }
  });
});
