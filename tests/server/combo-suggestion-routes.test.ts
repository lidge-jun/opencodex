import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleManagementAPI } from "../../src/server/management-api";
import {
  createManagementSessionControl, initializeManagementAuthState, issueGuiSession, managementPrincipal,
  managementSessionIssuance, requireManagementAuth,
} from "../../src/server/management-auth";
import { armClaudeCodeBaseline, loadConfig, saveConfig } from "../../src/config";
import { ManagementRequest } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { parseExcludedProviders } from "../../src/server/management/combo-suggestion-routes";
import { setPersistedConfigMutationBeforeCommitForTests } from "../../src/config/persisted-mutation";
import type { OcxConfig } from "../../src/types";

const previousHome = process.env.OPENCODEX_HOME;
let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-combo-suggestion-routes-"));
  process.env.OPENCODEX_HOME = home;
  saveConfig({
    port: 10100,
    hostname: "127.0.0.1",
    defaultProvider: "mock",
    providers: { mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", allowPrivateNetwork: true, models: ["m"] } },
  } as OcxConfig);
});

afterEach(() => {
  setPersistedConfigMutationBeforeCommitForTests(null);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

type ManagementState = ReturnType<typeof initializeManagementAuthState>;
type Remembered = { state: ManagementState; headers: Record<string, string> };
const ORIGIN = "http://localhost:10100";
const USER_AGENT = "combo-suggestion-fixture";

/** A remembered-admin dashboard session, freshly enrolled or resumed from its device cookie after a restart. */
async function rememberedSession(config: OcxConfig, resumed: boolean): Promise<Remembered> {
  let state = initializeManagementAuthState(config);
  const enroll = new ManagementRequest(ORIGIN + "/api/session/remember", {
    method: "POST", headers: { Origin: ORIGIN, "User-Agent": USER_AGENT, "X-OpenCodex-API-Key": state.token! },
  });
  const response = (await handleManagementAPI(enroll, new URL(enroll.url), config, {}, managementPrincipal(enroll, state, config)!,
    createManagementSessionControl(state), { trustedLoopback: true, guiSessionIssuance: managementSessionIssuance(enroll, state) }))!;
  expect(response.status).toBe(200);
  const enrolled = await response.json() as { session: ReturnType<typeof issueGuiSession>; device: { proof: string } };
  const cookie = response.headers.get("Set-Cookie")!.split(";")[0]!;
  let session = enrolled.session;
  if (resumed) {
    state = initializeManagementAuthState(config);
    session = issueGuiSession(new ManagementRequest(ORIGIN + "/opencodex-session", { headers: {
      Host: new URL(ORIGIN).host, Origin: ORIGIN, "User-Agent": USER_AGENT, Cookie: cookie,
      "X-OpenCodex-Device-Proof": enrolled.device.proof,
    } }), config, state);
  }
  expect(session?.issuance).toBe("remembered-admin");
  return { state, headers: {
    "User-Agent": USER_AGENT, Cookie: cookie, "X-OpenCodex-API-Key": session!.token,
    "X-OpenCodex-GUI-Origin": session!.browserOrigin, "X-OpenCodex-CSRF-Token": session!.csrfToken,
  } };
}

async function dispatch(config: OcxConfig, path: string, method: string, body?: unknown, auth: "session" | "admin" | Remembered = "session") {
  const url = new URL(path, "http://localhost:10100");
  const state = typeof auth === "object" ? auth.state : initializeManagementAuthState(config);
  const headers = new Headers({ Origin: url.origin, "content-type": "application/json" });
  if (typeof auth === "object") {
    for (const [name, value] of Object.entries(auth.headers)) headers.set(name, value);
  } else if (auth === "admin") {
    headers.set("X-OpenCodex-API-Key", state.token!);
  } else {
    const session = issueGuiSession(new ManagementRequest(url, { headers }), config, state)!;
    headers.set("X-OpenCodex-API-Key", session.token);
    headers.set("X-OpenCodex-GUI-Origin", session.browserOrigin);
    if (method !== "GET") headers.set("X-OpenCodex-CSRF-Token", session.csrfToken);
  }
  const req = new ManagementRequest(url, { method, headers, body: JSON.stringify(body) });
  expect(requireManagementAuth(req, state, config)).toBeNull();
  return (await handleManagementAPI(req, url, config, {}, managementPrincipal(req, state, config)!, undefined, {
    trustedLoopback: true,
    guiSessionIssuance: managementSessionIssuance(req, state),
  }))!;
}

async function call(config: OcxConfig, method: "GET" | "PUT", body?: unknown) {
  const response = await dispatch(config, "/api/combo-suggestions", method, body);
  return { status: response!.status, body: await response!.json() as Record<string, unknown> };
}

const onDisk = () => JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as Record<string, unknown>;

test("excluded providers round-trip through config.json, and an empty list removes the key", async () => {
  const live = loadConfig();
  expect(await call(live, "GET")).toEqual({ status: 200, body: { meteredComboIds: [], excludedProviders: [] } });

  expect((await call(live, "PUT", { provider: " cursor ", excluded: true })).status).toBe(200);
  expect((await call(live, "PUT", { provider: "cursor", excluded: true })).status).toBe(200);
  expect(await call(live, "PUT", { provider: "trae", excluded: true }))
    .toEqual({ status: 200, body: { meteredComboIds: [], excludedProviders: ["cursor", "trae"] } });
  expect(onDisk().comboSuggestionExcludedProviders).toEqual(["cursor", "trae"]);
  expect(live.comboSuggestionExcludedProviders).toEqual(["cursor", "trae"]);
  expect(await call(loadConfig(), "GET")).toEqual({ status: 200, body: { meteredComboIds: [], excludedProviders: ["cursor", "trae"] } });

  expect((await call(live, "PUT", { provider: "cursor", excluded: false })).status).toBe(200);
  expect(await call(live, "PUT", { provider: "trae", excluded: false }))
    .toEqual({ status: 200, body: { meteredComboIds: [], excludedProviders: [] } });
  expect("comboSuggestionExcludedProviders" in onDisk()).toBe(false);
  expect(live.comboSuggestionExcludedProviders).toBeUndefined();
});

test("a stale dashboard excluding a second provider preserves a removal elsewhere", async () => {
  const first = seedPaidSuggestion();
  const second = loadConfig();
  expect((await call(second, "PUT", { provider: "paid", excluded: true })).status).toBe(200);
  expect((await saveSuggestion(first, { id: "mix", mode: "append", targets: [paidTarget] })).status).toBe(409);
  expect((await call(first, "GET")).body.excludedProviders).toEqual(["paid"]);
  expect((await call(second, "PUT", { provider: "paid", excluded: false })).status).toBe(200);
  expect((await call(first, "PUT", { provider: "other", excluded: true })).status).toBe(200);
  expect(onDisk().comboSuggestionExcludedProviders).toEqual(["other"]);
});

test("a malformed write is refused and changes nothing", async () => {
  const live = loadConfig();
  for (const body of [{ excludedProviders: "cursor" }, { excludedProviders: [1] }, { excludedProviders: [""] }, { other: [] }]) {
    expect((await call(live, "PUT", body)).status).toBe(400);
  }
  expect("comboSuggestionExcludedProviders" in onDisk()).toBe(false);
});

test("parseExcludedProviders trims, dedupes and keeps order", () => {
  expect(parseExcludedProviders(["b", " a", "b "])).toEqual(["b", "a"]);
  expect(parseExcludedProviders(null)).toBeNull();
});

test("the config schema normalizes hand-edited exclusions and discards malformed lists", async () => {
  const { configSchema } = await import("../../src/config/schema/config-schema");
  const input = onDisk();
  const parse = (comboSuggestionExcludedProviders: unknown) =>
    configSchema.parse({ ...input, comboSuggestionExcludedProviders });
  expect(parse([" cursor ", "cursor"]).comboSuggestionExcludedProviders).toEqual(["cursor"]);
  for (const invalid of [[" "], ["a".repeat(257)], Array.from({ length: 257 }, () => "a")]) {
    const parsed = parse(invalid);
    expect(parsed.comboSuggestionExcludedProviders).toBeUndefined();
    expect(parsed.providers.mock).toBeDefined();
  }
});

const paidTarget = { provider: "paid", model: "gemini" };

async function saveSuggestion(live: OcxConfig, body: unknown) {
  return dispatch(live, "/api/combo-suggestions/save", "POST", body);
}

function setCanonicalForward(config: OcxConfig) {
  Object.assign(config.providers.mock!, {
    adapter: "openai-responses",
    authMode: "forward",
    baseUrl: "https://chatgpt.com/backend-api/codex",
  });
}

function seedPaidSuggestion() {
  const live = loadConfig();
  live.providers.paid = { ...live.providers.mock!, authMode: "api-key", baseUrl: "https://aiplatform.googleapis.com/v1", models: ["gemini"] };
  live.combos = { mix: { strategy: "failover", allowMeteredTargets: true, targets: [{ provider: "mock", model: "m" }] } };
  saveConfig(live);
  return live;
}

test("config DTO computes forward eligibility before redacting provider URLs", async () => {
  const { safeConfigDTO } = await import("../../src/server/auth-cors");
  const live = loadConfig();
  setCanonicalForward(live);
  live.providers.gateway = { ...live.providers.mock!, baseUrl: "https://chatgpt.com/backend-api/codex?route=custom" };
  live.providers.kimi = { adapter: "openai-chat", authMode: "oauth", baseUrl: "https://api.kimi.com/coding/v1?route=custom", models: ["kimi-for-coding"] };
  expect(safeConfigDTO(live)).toMatchObject({ providers: {
    mock: { canonicalOpenAiForward: true },
    gateway: { baseUrl: live.providers.mock!.baseUrl, canonicalOpenAiForward: false },
    kimi: { baseUrl: "https://api.kimi.com/coding/v1", knownSubscriptionOAuth: false },
  } });
});

test.each([
  ["GET", "/api/combo-suggestions", undefined],
  ["PUT", "/api/combo-suggestions", { provider: "other", excluded: true }],
  ["POST", "/api/combo-suggestions/save", { id: "mix", mode: "append", targets: [paidTarget] }],
  ["POST", "/api/combo-suggestions/save", { id: "draft", mode: "create", targets: [paidTarget], allowMeteredTargets: true }],
] as const)("%s %s requires a dashboard session; admin tokens and remembered-admin sessions are refused", async (method, path, body) => {
  const live = seedPaidSuggestion();
  const before = onDisk();
  for (const auth of ["admin", await rememberedSession(live, false), await rememberedSession(live, true)] as const) {
    const denied = await dispatch(live, path, method, body, auth);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "dashboard session required" });
    expect(onDisk()).toEqual(before);
  }
  expect((await dispatch(live, path, method, body)).status).toBe(200);
});

for (const code of ["suggestion_consent_required", "suggestion_provider_excluded"]) {
  test(`append refuses ${code} when policy changes before commit`, async () => {
    const live = seedPaidSuggestion();
    const changePolicy = () => {
      const current = onDisk() as unknown as OcxConfig;
      if (code === "suggestion_consent_required") delete current.combos!.mix!.allowMeteredTargets;
      else current.comboSuggestionExcludedProviders = ["paid"];
      writeFileSync(join(home, "config.json"), JSON.stringify(current));
    };
    setPersistedConfigMutationBeforeCommitForTests(changePolicy);
    const response = await saveSuggestion(live, { id: "mix", mode: "append", targets: [paidTarget] });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code });
    expect(await call(live, "GET")).toEqual({
      status: 200,
      body: {
        meteredComboIds: code === "suggestion_consent_required" ? [] : ["mix"],
        excludedProviders: code === "suggestion_provider_excluded" ? ["paid"] : [],
      },
    });
    expect(loadConfig().combos?.mix?.targets).toHaveLength(1);
  });
}

test("append uses the current combo and marks a consented Vertex target metered", async () => {
  const live = seedPaidSuggestion();
  const current = loadConfig();
  current.combos!.mix!.displayName = "Current display name";
  saveConfig(current);
  const response = await saveSuggestion(live, { id: "mix", mode: "append", targets: [paidTarget] });
  expect(response.status).toBe(200);
  expect(loadConfig().combos?.mix).toMatchObject({
    displayName: "Current display name", allowMeteredTargets: true,
    targets: [{ ...paidTarget, metered: true }, { provider: "mock", model: "m" }],
  });
  expect(live.combos?.mix?.targets).toHaveLength(2);
});

test("create requires explicit consent for every channel", async () => {
  const live = seedPaidSuggestion();
  const draft = { id: "draft", mode: "create", targets: [paidTarget] };
  const response = await saveSuggestion(live, draft);
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "suggestion_consent_required" });
  expect(loadConfig().combos?.draft).toBeUndefined();

  const current = loadConfig();
  setCanonicalForward(live);
  setCanonicalForward(current);
  saveConfig(current);
  const targets = [{ provider: "mock", model: "m" }, paidTarget];
  expect((await saveSuggestion(live, { ...draft, targets })).status).toBe(409);
  expect((await saveSuggestion(live, { ...draft, targets, allowMeteredTargets: true })).status).toBe(200);
  for (const config of [live, loadConfig()]) {
    expect(config.combos?.draft).toMatchObject({
      allowMeteredTargets: true,
      targets: targets.map(target => ({ ...target, metered: true })),
    });
  }
});

for (const paidSide of ["live", "persisted", "both"] as const) {
  test(`suggestion requires consent and marks the target metered when ${paidSide} config is paid`, async () => {
    const live = seedPaidSuggestion();
    const persisted = loadConfig();
    const freeProvider = { ...live.providers.paid!, adapter: "openai-responses" as const, baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" as const };
    const paidProvider = { ...freeProvider, baseUrl: "https://gateway.example/v1" };
    live.providers.paid = paidSide !== "persisted" ? paidProvider : freeProvider;
    persisted.providers.paid = paidSide !== "live" ? paidProvider : freeProvider;
    const subscription = { provider: "mock", model: "m" };
    const explicitlyMetered = { provider: "paid", model: "previous", metered: true };
    setCanonicalForward(live);
    setCanonicalForward(persisted);
    live.combos!.mix!.targets = [subscription, explicitlyMetered];
    persisted.combos!.mix!.targets = [subscription, explicitlyMetered];
    delete live.combos!.mix!.allowMeteredTargets;
    delete persisted.combos!.mix!.allowMeteredTargets;
    saveConfig(persisted);

    const configPath = join(home, "config.json");
    const beforeDisk = readFileSync(configPath, "utf8");
    const beforeLive = structuredClone(live.combos);
    const targets = [paidTarget];
    for (const request of [{ id: "draft", mode: "create", targets }, { id: "mix", mode: "append", targets }]) {
      const response = await saveSuggestion(live, request);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "suggestion_consent_required" });
      expect(readFileSync(configPath, "utf8")).toBe(beforeDisk);
      expect(live.combos).toEqual(beforeLive);
    }

    persisted.combos!.mix!.allowMeteredTargets = true;
    saveConfig(persisted);
    const response = await saveSuggestion(live, { id: "mix", mode: "append", targets });
    expect(response.status).toBe(200);
    for (const config of [live, loadConfig()]) {
      expect(config.combos?.mix?.targets).toEqual([subscription, explicitlyMetered, { ...paidTarget, metered: true }]);
    }
  });
}

test("append inserts a subscription before explicitly metered targets without reordering them", async () => {
  const live = seedPaidSuggestion();
  setCanonicalForward(live);
  const existing = [
    { provider: "mock", model: "first", metered: true },
    { provider: "mock", model: "second", metered: true },
  ];
  live.combos!.mix!.targets = existing;
  saveConfig(live);
  const target = { provider: "mock", model: "m" };
  const response = await saveSuggestion(live, { id: "mix", mode: "append", targets: [target] });
  expect(response.status).toBe(200);
  for (const config of [live, loadConfig()]) {
    expect(config.combos?.mix?.targets).toEqual([{ ...target, metered: true }, ...existing]);
  }
});

test.each(["create", "append"] as const)("Devin %s requires stored spend consent", async (mode) => {
  const live = seedPaidSuggestion();
  live.providers.devin = { adapter: "devin", authMode: "oauth", baseUrl: "https://server.codeium.com", models: ["gemini"] };
  delete live.combos!.mix!.allowMeteredTargets;
  saveConfig(live);
  const target = { provider: "devin", model: "gemini" };
  const request = { id: mode === "create" ? "draft" : "mix", mode, targets: [target] };
  const before = onDisk();
  const denied = await saveSuggestion(live, request);
  expect(denied.status).toBe(409);
  expect(await denied.json()).toMatchObject({ code: "suggestion_consent_required" });
  expect(onDisk()).toEqual(before);
  expect(live.combos?.draft).toBeUndefined();
  expect(live.combos?.mix?.targets).toHaveLength(1);

  if (mode === "append") {
    live.combos!.mix!.allowMeteredTargets = true;
    saveConfig(live);
    expect((await saveSuggestion(live, request)).status).toBe(200);
    for (const config of [live, loadConfig()]) {
      expect(config.combos?.mix?.targets).toContainEqual({ ...target, metered: true });
    }
  }
});

test("append requires stored consent even for a canonical subscription and rejects request consent", async () => {
  const live = seedPaidSuggestion();
  setCanonicalForward(live);
  delete live.combos!.mix!.allowMeteredTargets;
  saveConfig(live);
  const before = onDisk();
  const request = { id: "mix", mode: "append", targets: [{ provider: "mock", model: "other" }] };
  expect((await saveSuggestion(live, { ...request, allowMeteredTargets: true })).status).toBe(400);
  const denied = await saveSuggestion(live, request);
  expect(denied.status).toBe(409);
  expect(await denied.json()).toMatchObject({ code: "suggestion_consent_required" });
  expect(onDisk()).toEqual(before);
});

test.each([
  ["a disabled target", { parked: { strategy: "failover", targets: [{ provider: "off", model: "m" }] } }],
  ["a decision service without a model", { judged: { strategy: "jev", decisionProvider: "judge", targets: [{ provider: "mock", model: "m" }] } }],
  ["a decision model of a disabled provider", { asking: { strategy: "jev", decisionModel: "off/m", targets: [{ provider: "mock", model: "m" }] } }],
] as [string, NonNullable<OcxConfig["combos"]>][])("a suggestion is saved beside a stored combo with %s", async (_name, stored) => {
  const live = loadConfig();
  const provider = live.providers.mock!;
  live.providers.off = { ...provider, disabled: true };
  live.providers.judge = { ...provider, adapter: "jev-decision", baseUrl: "https://judge.example/systemone", models: undefined };
  live.combos = structuredClone(stored);
  saveConfig(live);
  const request = { id: "draft", mode: "create", targets: [{ provider: "mock", model: "m" }], allowMeteredTargets: true };
  const response = await saveSuggestion(live, request);
  expect([response.status, await response.json()]).toMatchObject([200, { success: true }]);
  for (const config of [live, loadConfig()]) {
    expect(config.combos).toMatchObject(stored);
    expect(config.combos?.draft?.targets).toEqual([{ provider: "mock", model: "m", metered: true }]);
  }
  // The suggested combo itself still needs a provider that is on.
  const refused = await saveSuggestion(live, { ...request, id: "other", targets: [{ provider: "off", model: "m" }] });
  expect([refused.status, await refused.json()]).toMatchObject([409, { code: "suggestion_provider_unavailable" }]);
});

test("a suggestion is saved beside a combo whose provider the proxy has not loaded yet", async () => {
  const live = loadConfig();
  live.combos = { added: { strategy: "failover", targets: [{ provider: "late", model: "m" }] } };
  saveConfig({ ...live, providers: { ...live.providers, late: live.providers.mock! } });
  const request = { id: "draft", mode: "create", targets: [{ provider: "mock", model: "m" }], allowMeteredTargets: true };
  const response = await saveSuggestion(live, request);
  expect([response.status, await response.json()]).toMatchObject([200, { success: true }]);
  expect([live, loadConfig()].map(config => Object.keys(config.combos!).sort())).toEqual([["added", "draft"], ["added", "draft"]]);
});

test.each(["file", "live"])("a saved suggestion uses the account of the file or is not confirmed (account edited in the %s config)", async edited => {
  const live = loadConfig();
  live.providers.openai = { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" };
  live.codexAccountNamespaces = { team: edited === "file" ? "pool-b" : "pool-a" };
  live.combos = { mix: { strategy: "failover", allowMeteredTargets: true, targets: [{ provider: "team", model: "gpt-5.6-sol" }] } };
  saveConfig(live);
  armClaudeCodeBaseline(live);
  if (edited === "live") live.codexAccountNamespaces = { team: "pool-b" };
  else writeFileSync(join(home, "config.json"), JSON.stringify({ ...onDisk(), codexAccountNamespaces: { team: "pool-a" } }));
  const response = await saveSuggestion(live, { id: "mix", mode: "append", targets: [{ provider: "mock", model: "m" }] });
  expect(loadConfig().combos?.mix?.targets).toHaveLength(2);
  expect(loadConfig().codexAccountNamespaces).toEqual({ team: "pool-a" });
  if (edited === "file") {
    expect(response.status).toBe(200);
    expect([live.codexAccountNamespaces, live.combos?.mix?.targets.length]).toEqual([{ team: "pool-a" }, 2]);
  } else {
    // The account here is an edit that is not saved yet, so the stored row would go elsewhere.
    expect([response.status, await response.json()]).toMatchObject([409, { code: "config_save_state_unknown", published: true }]);
    expect(live.combos?.mix?.targets).toHaveLength(1);
  }
});

test("a suggested target whose provider the proxy has not loaded yet is refused before anything is written", async () => {
  const live = loadConfig();
  saveConfig({ ...live, providers: { ...live.providers, late: live.providers.mock! } });
  const before = onDisk();
  const response = await saveSuggestion(live, { id: "draft", mode: "create", targets: [{ provider: "late", model: "m" }], allowMeteredTargets: true });
  expect([response.status, await response.json()]).toMatchObject([409, { code: "suggestion_provider_unavailable" }]);
  expect([onDisk(), live.combos]).toEqual([before, undefined]);
});
