import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tryAcquireTransientProbe, transientProbeDiagnostics, clearPoolRecoveryState } from "../../src/routing/probe-lease";
import { tryAcquireCodexQuotaProbeLease, releaseCodexQuotaProbeLease } from "../../src/codex/routing/probe-lease";
import { unspentManualPreference } from "../../src/codex/routing/active-account";
import { POOL_KEY_CODEX } from "../../src/codex/pool-rotation";
import * as authContextModule from "../../src/codex/auth-context";
import { MAIN_CODEX_ACCOUNT_ID } from "../../src/codex/account-id";
import { readCodexAccountRecord, saveCodexAccountCredentialIfGeneration, saveCodexAccountCredential } from "../../src/codex/account-store";
import { noteCommittedMainRefresh, observeMainQuotaCredential } from "../../src/codex/main-account-cache";
import { isAccountNeedsReauth, clearAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import { clearAccountQuota, setAccountQuotaFromParsed } from "../../src/codex/quota";
import { CODEX_QUOTA_PROBE_INTERVAL_MS, recordCodexUpstreamOutcome, getCodexUpstreamHealth, clearCodexUpstreamHealth, clearThreadAccountMap, resetCodexRoutingForManualSelection } from "../../src/codex/routing";
import { saveConfig } from "../../src/config";
import { flushConfigDirHardeningAndReaps } from "../../src/config/paths";
import { forgetCodexFailureWindows, noteCodexFailureWindowSample } from "../../src/codex/routing/failure-window";
import { isNonReplayableResponse } from "../../src/lib/upstream-retry";
import { handleImages } from "../../src/server/images";
import { handleMemories } from "../../src/server/memories";
import { handleLive } from "../../src/server/live";
import { handleSearch } from "../../src/server/search";
import * as requestBodyModule from "../../src/server/request-decompress";
import type { OcxConfig } from "../../src/types";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import { createTempHome, type TempHome } from "../helpers/temp-home";
import { hasUnrecoveredCodexQuotaRefusal } from "../../src/codex/routing/health-store";

const install = "x-codex-installation-id";
const turn = "x-codex-turn-metadata";
const attest = "x-oai-attestation";
const callerId = "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA";
const callerTurn = JSON.stringify({ installation_id: callerId, keep: "turn-field" });
const callerToken = fakeChatGptJwt({ chatgpt_account_id: "caller-account" });
const storedMainToken = fakeChatGptJwt({ exp: 4_000_000_000, chatgpt_account_id: "stored-main-account" });
const originalFetch = globalThis.fetch;
const originalAdmission = process.env.OPENCODEX_API_AUTH_TOKEN;
let home: TempHome;
let sent: Array<{ url: string; headers: Headers; body: Record<string, any>; redirect?: RequestRedirect }>;

type AuthKind = "main" | "pool" | "main-pool";
function config(kind: AuthKind, defaults: boolean, account = "sidecar-a"): OcxConfig {
  const selected = kind === "main-pool" ? MAIN_CODEX_ACCOUNT_ID : account;
  return {
    port: 0, defaultProvider: "openai", openaiProviderTierVersion: 2,
    codexMainAccountHardLock: false, autoSwitchThreshold: 0,
    providers: { openai: {
      adapter: "openai-responses", authMode: "forward",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      codexAccountMode: kind === "main" ? "direct" : "pool",
      headers: defaults ? {
        "X-Codex-Installation-Id": "static-installation",
        "X-Codex-Turn-Metadata": '{"installation_id":"static-turn"}',
        "X-Oai-Attestation": "static-attestation", "X-Static-Keep": "static-kept",
      } : {},
    } },
    codexAccounts: ["sidecar-a", "sidecar-b"].map(id => ({ id, email: `${id}@example.test`, plan: "team", isMain: false })),
    activeCodexAccountId: selected, activeCodexAccountPinned: selected, accountPoolStrategy: "fill-first",
  } as OcxConfig;
}

beforeAll(async () => {
  home = createTempHome("ocx-installation-sidecars-");
  mkdirSync(home.codexHome, { recursive: true });
  writeFileSync(home.path(".codex", "auth.json"), JSON.stringify({
    tokens: { access_token: storedMainToken, account_id: "stored-main-account" },
  }));
  delete process.env.OPENCODEX_API_AUTH_TOKEN;
  saveConfig(config("pool", false));
  for (const id of ["sidecar-a", "sidecar-b"]) {
    saveCodexAccountCredential(id, {
      accessToken: `${id}-fixture-token`, refreshToken: "fixture-refresh",
      expiresAt: Date.now() + 3_600_000, chatgptAccountId: `canonical-${id}`,
    });
  }
  await flushConfigDirHardeningAndReaps(home.root);
});

beforeEach(() => {
  clearCodexUpstreamHealth(); clearThreadAccountMap(); clearAccountQuota();
  for (const id of ["sidecar-a", "sidecar-b", MAIN_CODEX_ACCOUNT_ID]) {
    clearAccountNeedsReauth(id);
    setAccountQuotaFromParsed(id, { weeklyPercent: 10, weeklyResetAt: Date.now() / 1000 + 3_600 });
  }
  sent = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith("https://chatgpt.com/backend-api/codex/")) throw new Error("unexpected sidecar fixture send");
    const text = await new Response(init?.body).text();
    sent.push({ url, headers: new Headers(init?.headers), body: JSON.parse(text), redirect: init?.redirect });
    return Response.json({ ok: true });
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = originalFetch; });
afterAll(async () => {
  globalThis.fetch = originalFetch;
  clearCodexUpstreamHealth(); clearThreadAccountMap(); clearAccountQuota();
  await flushConfigDirHardeningAndReaps(home.root);
  home.remove();
  if (originalAdmission === undefined) delete process.env.OPENCODEX_API_AUTH_TOKEN;
  else process.env.OPENCODEX_API_AUTH_TOKEN = originalAdmission;
});

// Independent oracle from persisted secret bytes, using the documented domain and UUID layout.
function expectedIdentity(account: string): string {
  const secret = readFileSync(home.path("codex-installation-secret"));
  const bytes = createHmac("sha256", secret).update(`opencodex-codex-installation-id-v1\0canonical-${account}`).digest();
  const hex = bytes.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((parseInt(hex[16]!, 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20)}`;
}

const surfaces = ["search", "generations", "edits", "live-json", "live-multipart"] as const;
type Surface = typeof surfaces[number];
async function call(surface: Surface, selected: OcxConfig, headerPresent: boolean, bodyPresent: boolean, expectedStatus = 200) {
  if (selected.activeCodexAccountId) resetCodexRoutingForManualSelection(selected.activeCodexAccountId);
  const metadata = Object.freeze({ keep: "metadata-field", ...(bodyPresent ? { [install]: callerId, [turn]: callerTurn } : {}) });
  const session = Object.freeze({ model: "gpt-realtime", client_metadata: metadata });
  const raw = Object.freeze({ model: "gpt-5", query: "fixture", prompt: "fixture", sdp: "fixture-sdp", session, client_metadata: metadata });
  const original = JSON.stringify(raw);
  const headers = new Headers({ authorization: `Bearer ${callerToken}`, "chatgpt-account-id": "caller-account", "x-openai-account-routing-override": "workspace" });
  if (selected.activeCodexAccountId === MAIN_CODEX_ACCOUNT_ID) headers.delete("authorization");
  if (headerPresent) { headers.set(install, callerId); headers.set(turn, callerTurn); headers.set(attest, "caller-attestation"); }
  const path = surface === "search" ? "alpha/search" : surface.startsWith("live-") ? "realtime/calls" : `images/${surface}`;
  let requestBody: BodyInit = original;
  if (surface === "live-multipart") {
    const form = new FormData(); form.set("sdp", raw.sdp); form.set("session", JSON.stringify(session));
    requestBody = form;
  } else headers.set("content-type", "application/json");
  const req = new Request(`http://127.0.0.1/v1/${path}`, { method: "POST", headers, body: requestBody });
  const copy = req.clone();
  const log = { model: "", provider: "" };
  const decode = requestBodyModule.readJsonRequestBody;
  let parsedInput: unknown;
  const hook = surface.startsWith("live-") ? undefined
    : spyOn(requestBodyModule, "readJsonRequestBody").mockImplementation(async (...args) => {
      parsedInput = await decode(...args);
      Object.freeze((parsedInput as { client_metadata: object }).client_metadata);
      Object.freeze(parsedInput);
      return parsedInput;
    });
  let response: Response;
  try {
    response = surface === "search" ? await handleSearch(req, selected, log)
      : surface === "generations" || surface === "edits" ? await handleImages(req, selected, surface, log)
      : await handleLive(req, selected, log);
  } finally { hook?.mockRestore(); }
  expect(response.status).toBe(expectedStatus);
  expect(JSON.stringify(raw)).toBe(original);
  if (parsedInput !== undefined) expect(JSON.stringify(parsedInput)).toBe(original);
  if (surface === "live-multipart") expect((await copy.formData()).get("session")).toBe(JSON.stringify(session));
  else expect(await copy.text()).toBe(original);
  return response;
}

test.each([...surfaces, "memories"] as const)("%s reports a held cold placement without dispatching", async surface => {
  const cfg = config("pool", false);
  cfg.activeCodexAccountId = cfg.activeCodexAccountPinned = undefined;
  cfg.pausedCodexAccountIds = [MAIN_CODEX_ACCOUNT_ID, "sidecar-b"];
  const now = Date.now();
  try {
    for (let i = 0; i < 20; i++) noteCodexFailureWindowSample(cfg, "sidecar-a", i < 6, now - 2_000 + i);
    const response = surface === "memories"
      ? await handleMemories(new Request("http://localhost/v1/memories/trace_summarize", {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}",
      }), cfg, { model: "", provider: "" }, undefined,
      { kind: "environment", source: "bearer", contextPrincipalId: "fixture" })
      : await call(surface, cfg, false, false, 503);
    expect(response.status).toBe(503);
    expect((await response.json()).error.code).toBe("server_is_overloaded");
    expect(response.headers.get("retry-after")).toBe("30");
    expect(isNonReplayableResponse(response)).toBe(true);
    expect(sent).toHaveLength(0);
  } finally { forgetCodexFailureWindows(); }
});

for (const surface of surfaces) for (const kind of ["main", "pool", "main-pool"] as const)
for (const defaults of [false, true]) for (const headerPresent of [false, true]) for (const bodyPresent of [false, true]) {
  test(`${surface} ${kind} defaults=${defaults} header=${headerPresent} body=${bodyPresent}`, async () => {
    await call(surface, config(kind, defaults), headerPresent, bodyPresent);
    expect(sent).toHaveLength(1);
    const wire = sent[0]!;
    const meta = surface === "live-multipart" ? wire.body.session.client_metadata : wire.body.client_metadata;
    expect(Object.hasOwn(meta, install)).toBe(bodyPresent);
    expect(Object.hasOwn(meta, turn)).toBe(bodyPresent);
    if (bodyPresent) {
      if (kind === "pool") expect(meta[install]).not.toBe(callerId);
      const expected = kind === "pool" ? expectedIdentity("sidecar-a") : callerId;
      expect(meta[install]).toBe(expected);
      expect(JSON.parse(meta[turn])).toEqual({ installation_id: expected, keep: "turn-field" });
      if (surface === "live-json") expect(wire.body.session.client_metadata).toEqual(meta);
    }
    expect(meta.keep).toBe("metadata-field");
    expect(wire.headers.has(install)).toBe(headerPresent);
    expect(wire.headers.has(turn)).toBe(headerPresent);
    if (headerPresent) {
      const expected = kind === "pool" ? expectedIdentity("sidecar-a") : callerId;
      expect(wire.headers.get(install)).toBe(expected);
      expect(JSON.parse(wire.headers.get(turn)!)).toEqual({ installation_id: expected, keep: "turn-field" });
    }
    expect(wire.headers.get(attest)).toBe(kind === "main" && headerPresent ? "caller-attestation" : null);
    expect(wire.headers.get("x-static-keep")).toBe(defaults ? "static-kept" : null);
    expect(wire.headers.get("authorization")).toBe(kind === "pool" ? "Bearer sidecar-a-fixture-token"
      : kind === "main-pool" ? `Bearer ${storedMainToken}` : `Bearer ${callerToken}`);
    expect(wire.headers.get("chatgpt-account-id")).toBe(kind === "pool" ? "canonical-sidecar-a"
      : kind === "main-pool" ? "stored-main-account" : "caller-account");
    if (surface === "generations" || surface === "edits")
      expect(wire.headers.get("x-openai-account-routing-override")).toBe(kind === "main" ? "workspace" : null);
    expect(wire.redirect).toBe("manual");
  });
}

for (const surface of surfaces) test(`${surface} physical sends follow canonical Pool account A then B`, async () => {
  for (const account of ["sidecar-a", "sidecar-b"]) {
    clearThreadAccountMap();
    await call(surface, config("pool", true, account), true, true);
  }
  expect(sent).toHaveLength(2);
  const ids = sent.map(wire => wire.headers.get(install));
  expect(ids[0]).not.toBe(ids[1]);
  for (const [index, wire] of sent.entries()) {
    const account = index === 0 ? "sidecar-a" : "sidecar-b";
    const meta = surface === "live-multipart" ? wire.body.session.client_metadata : wire.body.client_metadata;
    expect(meta[install]).toBe(expectedIdentity(account));
    expect(meta[install]).toBe(ids[index]);
    expect(wire.headers.get("chatgpt-account-id")).toBe(`canonical-${account}`);
  }
});

for (const surface of surfaces) test(`${surface} late identity failure returns 503 without a physical send`, async () => {
  const materialize = authContextModule.headersForCodexAuthContext;
  let originalSecret: Buffer | undefined;
  let materialized = 0;
  const hook = spyOn(authContextModule, "headersForCodexAuthContext").mockImplementation((...args) => {
    const headers = materialize(...args);
    materialized++;
    expect(headers.get(install)).not.toBe(callerId);
    originalSecret = readFileSync(home.path("codex-installation-secret"));
    writeFileSync(home.path("codex-installation-secret"), Buffer.from([0]));
    return headers;
  });
  try {
    const response = await call(surface, config("pool", true), true, true, 503);
    expect(materialized).toBe(1);
    expect(sent).toHaveLength(0);
    expect(await response.json()).toEqual({ error: {
      type: "server_error", code: "server_is_overloaded", message: "Codex installation identity unavailable",
    } });
  } finally {
    hook.mockRestore();
    if (originalSecret) writeFileSync(home.path("codex-installation-secret"), originalSecret);
  }
});


for (const kind of ["pool", "main-pool"] as const) test(`memory relay ${kind} does not send the caller routing override`, async () => {
  const selected = config(kind, true);
  selected.providers.openai!.headers!["X-Openai-Account-Routing-Override"] = "configured";
  resetCodexRoutingForManualSelection(selected.activeCodexAccountId!);
  const headers = new Headers({ authorization: `Bearer ${callerToken}`, "content-type": "application/json", "x-openai-account-routing-override": "workspace" });
  if (kind === "main-pool") headers.delete("authorization");
  const req = new Request("http://localhost/v1/memories/trace_summarize", { method: "POST", headers, body: "{}" });
  const response = await handleMemories(req, selected, { model: "", provider: "" }, undefined,
    kind === "main-pool" ? { kind: "environment", source: "bearer", contextPrincipalId: "fixture" } : undefined);
  await response.text();
  expect(response.status).toBe(200);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.headers.has("x-openai-account-routing-override")).toBe(false);
  expect(sent[0]!.headers.get("authorization")).toBe(kind === "pool" ? "Bearer sidecar-a-fixture-token" : `Bearer ${storedMainToken}`);
});

test("late main-pool search rejection cannot quarantine a replacement login", async () => {
  const cfg = config("main-pool", false);
  let dispatches = 0;
  globalThis.fetch = (async () => {
    dispatches++;
    observeMainQuotaCredential("replacement-fixture-token", "stored-main-account");
    return Response.json({ error: "expired" }, { status: 401 });
  }) as typeof fetch;
  const req = new Request("http://localhost/v1/alpha/search", {
    method: "POST", body: JSON.stringify({ model: "gpt-5", query: "test" }),
  });
  const result = await handleSearch(req, cfg, { model: "gpt-5", provider: "openai" });
  expect(dispatches).toBe(1);
  expect(result.status).toBe(401);
  expect(isAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID)).toBe(false);
});

test("main search rejection still records after an unrelated pool credential update", async () => {
  globalThis.fetch = (async () => {
    saveCodexAccountCredential("sidecar-b", {
      accessToken: "rotated-pool-token", refreshToken: "fixture-refresh",
      expiresAt: Date.now() + 3_600_000, chatgptAccountId: "canonical-sidecar-b",
    });
    return Response.json({ error: "expired" }, { status: 401 });
  }) as typeof fetch;
  await call("search", config("main-pool", false), false, false, 401);
  expect(isAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID)).toBe(true);
});

test("main search honors a named limit across a committed same-login refresh", async () => {
  globalThis.fetch = (async () => {
    noteCommittedMainRefresh(storedMainToken, "stored-main-account", "refreshed-token", "stored-main-account");
    return Response.json({ error: { type: "usage_limit_reached" } }, { status: 429 });
  }) as typeof fetch;
  await call("search", config("main-pool", false), false, false, 429);
  expect(getCodexUpstreamHealth(MAIN_CODEX_ACCOUNT_ID)?.cooldownUntil ?? 0).toBeGreaterThan(Date.now());
});

test.each(["generations", "live-json"] as const)("%s retains its status-only quota handling across token refresh", async surface => {
  globalThis.fetch = (async () => {
    noteCommittedMainRefresh(storedMainToken, "stored-main-account", "refreshed-token", "stored-main-account");
    return Response.json({ error: "rate limited" }, { status: 429 });
  }) as typeof fetch;
  await call(surface, config("main-pool", false), false, false, 429);
  expect(getCodexUpstreamHealth(MAIN_CODEX_ACCOUNT_ID)?.cooldownUntil ?? 0).toBeGreaterThan(Date.now());
});

test("late main search quota refusal cannot cool down a replacement login", async () => {
  globalThis.fetch = (async () => {
    observeMainQuotaCredential("replacement-fixture-token", "stored-main-account");
    return Response.json({ error: { type: "usage_limit_reached" } }, { status: 429 });
  }) as typeof fetch;
  await call("search", config("main-pool", false), false, false, 429);
  expect(getCodexUpstreamHealth(MAIN_CODEX_ACCOUNT_ID)?.cooldownUntil ?? 0).toBe(0);
});

test("late pool search quota refusal cannot cool down a reauthenticated account", async () => {
  const cfg = config("pool", false);
  globalThis.fetch = (async () => {
    saveCodexAccountCredential("sidecar-a", {
      accessToken: "reauthenticated-pool-token", refreshToken: "fixture-refresh",
      expiresAt: Date.now() + 3_600_000, chatgptAccountId: "canonical-sidecar-a",
    });
    return Response.json({ error: { type: "usage_limit_reached" } }, { status: 429 });
  }) as typeof fetch;
  const req = new Request("http://localhost/v1/alpha/search", {
    method: "POST", body: JSON.stringify({ model: "gpt-5", query: "test" }),
  });
  const result = await handleSearch(req, cfg, { model: "gpt-5", provider: "openai" });
  expect(result.status).toBe(429);
  expect(getCodexUpstreamHealth("sidecar-a")?.cooldownUntil ?? 0).toBe(0);
});

for (const kind of ["pool", "main-pool"] as const) {
  test.each(["refresh", "default cooldown", "new cooldown", "replacement"])(
    `${kind} search quota trial settles only its own cooldown after %s`, async event => {
      const id = kind === "pool" ? "sidecar-a" : MAIN_CODEX_ACCOUNT_ID;
      const cfg = config(kind, false);
      cfg.codexAccounts = cfg.codexAccounts?.filter(row => row.id === id);
      if (kind === "pool") cfg.codexPool = { ...cfg.codexPool, poolOnly: true };
      const resetAt = Date.now() + 3_600_000;
      recordCodexUpstreamOutcome(cfg, id, 429, { now: Date.now() - CODEX_QUOTA_PROBE_INTERVAL_MS - 1_000, resetAt });
      if (event === "default cooldown") {
        const priorProbe = Date.now() - CODEX_QUOTA_PROBE_INTERVAL_MS - 500;
        recordCodexUpstreamOutcome(cfg, id, 429, { now: priorProbe - CODEX_QUOTA_PROBE_INTERVAL_MS - 1, resetAt });
        const lease = tryAcquireCodexQuotaProbeLease(id, priorProbe);
        expect(lease).toBeTruthy();
        releaseCodexQuotaProbeLease(id, lease!, priorProbe);
        recordCodexUpstreamOutcome(cfg, id, 429);
        expect(getCodexUpstreamHealth(id)?.cooldownSource).toBe("default");
      }
      let sawLease = false;
      globalThis.fetch = (async () => {
        sawLease = !!getCodexUpstreamHealth(id)?.probeLeaseId;
        if (kind === "pool") {
          const record = readCodexAccountRecord(id)!;
          const next = { ...record.credential!, accessToken: "rotated-" + event };
          if (event === "replacement") saveCodexAccountCredential(id, next);
          else expect(saveCodexAccountCredentialIfGeneration(id, record.generation, next)).toBe(true);
        } else if (event === "replacement") {
          observeMainQuotaCredential("new-login", "stored-main-account");
        } else {
          noteCommittedMainRefresh(storedMainToken, "stored-main-account", "refreshed-token", "stored-main-account");
        }
        if (event === "new cooldown") recordCodexUpstreamOutcome(cfg, id, 429, { resetAt: resetAt + 60_000 });
        return Response.json({ ok: true });
      }) as typeof fetch;
      const request = new Request("http://localhost/v1/alpha/search", {
        method: "POST", body: JSON.stringify({ model: "gpt-5", query: "test" }),
      });
      expect((await handleSearch(request, cfg, { model: "", provider: "" })).status).toBe(200);
      expect(sawLease).toBe(true);
      expect(!!getCodexUpstreamHealth(id)?.cooldownUntil).toBe(event === "replacement" || event === "new cooldown");
      expect(getCodexUpstreamHealth(id)?.probeLeaseId).toBeUndefined();
      if (event === "refresh" || event === "default cooldown") {
        // The recovered refusal must not keep the account looking quota-refused to affinity checks.
        expect(getCodexUpstreamHealth(id)?.lastFailureStatus).toBeUndefined();
        expect(hasUnrecoveredCodexQuotaRefusal(id)).toBe(false);
      }
    },
  );
}

test("successful stored search settles the selected transient recovery trial", async () => {
  clearPoolRecoveryState();
  const resolve = authContextModule.resolveCodexAuthContext;
  const hook = spyOn(authContextModule, "resolveCodexAuthContext").mockImplementation(async (...args) => {
    const ctx = await resolve(...args);
    if (ctx.kind !== "pool") throw new Error("expected a stored Pool account");
    const lease = tryAcquireTransientProbe(ctx.accountId, Date.now());
    if (!lease) throw new Error("expected a recovery trial");
    return { ...ctx, transientProbe: { lease, affinityGeneration: ctx.generation } };
  });
  try {
    const req = new Request("http://localhost/v1/alpha/search", {
      method: "POST", body: JSON.stringify({ model: "gpt-5", query: "test" }),
    });
    expect((await handleSearch(req, config("pool", false), { model: "", provider: "" })).status).toBe(200);
    expect(transientProbeDiagnostics("sidecar-a")).toMatchObject({ held: false, lastOutcome: "recovered" });
  } finally {
    hook.mockRestore();
    clearPoolRecoveryState();
  }
});

for (const rotate of [false, true]) {
  test(`late search preserves a reselected one-shot, credential rotated=${rotate}`, async () => {
    const cfg = config("pool", false);
    const search = () => handleSearch(new Request("http://localhost/v1/alpha/search", {
      method: "POST", body: JSON.stringify({ model: "gpt-5", query: "test" }),
    }), cfg, { model: "", provider: "" });
    resetCodexRoutingForManualSelection("sidecar-a");
    globalThis.fetch = (async () => {
      if (rotate) saveCodexAccountCredential("sidecar-a", {
        accessToken: "new-fixture", refreshToken: "fixture", expiresAt: Date.now() + 3_600_000,
        chatgptAccountId: "canonical-sidecar-a",
      });
      resetCodexRoutingForManualSelection("sidecar-a");
      return Response.json({ ok: true });
    }) as typeof fetch;
    expect((await search()).status).toBe(200);
    expect(unspentManualPreference(POOL_KEY_CODEX)).toBe("sidecar-a");
    globalThis.fetch = (async () => Response.json({ ok: true })) as typeof fetch;
    expect((await search()).status).toBe(200);
    expect(unspentManualPreference(POOL_KEY_CODEX)).toBeUndefined();
  });
}
