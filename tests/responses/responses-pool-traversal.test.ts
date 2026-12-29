import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beginCodexAccountGenerationLiveCheck, readCodexAccountRecord, saveCodexAccountCredential } from "../../src/codex/account-store";
import * as accountStore from "../../src/codex/account-store";
import { setObservedDenialGenerationCheck } from "../../src/codex/observed-model-denials";
import { clearAccountQuota, updateAccountQuota } from "../../src/codex/quota";
import { clearCodexUpstreamHealth, clearThreadAccountMap, getCodexQuotaHealthSnapshot, recordCodexUpstreamOutcome } from "../../src/codex/routing";
import { clearCodexPoolRefreshFailure, noteCodexPoolRefreshFailure } from "../../src/codex/pool-refresh-backoff";
import { clearComboTargetCooldowns } from "../../src/combos/failover";
import { clearComboSelectionState } from "../../src/combos/resolve";
import { clearPoolRotationState } from "../../src/codex/pool-rotation";
import { recordCodexModelDenialEvidence, resetCodexModelEntitlementCacheForTests } from "../../src/codex/model-entitlements";
import { isNonReplayableResponse, markResponseNonReplayable } from "../../src/lib/upstream-retry";
import { setAccountHealth } from "../../src/codex/routing/health-store";
import { createRequestExecutionBudget, CODEX_TEXT_GUARDED_BUDGET_POLICY } from "../../src/lib/request-execution-budget";
import { createSpendReservationLedger, DEFAULT_SPEND_RESERVATION_POLICY, parseSpendJournalRecord } from "../../src/lib/spend-reservation-ledger";
import { createRequestSpendTracker } from "../../src/server/responses/request-spend";
import { codexQuotaRotationScope } from "../../src/codex/quota-rejection";
import { resolveCodexAuthContext } from "../../src/codex/auth-context";
import { handleResponses } from "../../src/server/responses";
import { clearResponseStateForTests } from "../../src/responses/state";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig } from "../../src/types";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { daybreakAlias, daybreakEntitlements } from "../helpers/codex-daybreak-roster";
import { installHarness, restorePool401Fetch } from "../helpers/pool-401-fetch";
import { drainAndRemoveFixtureRoots } from "../helpers/fixture-teardown";
import { BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS, removeTreeAfterBackgroundWork } from "../helpers/remove-tree";
import { MAIN_CODEX_ACCOUNT_ID } from "../../src/codex/main-account";
import {
  getMainAccountExternalUsageWarning, observeMainAccountUsage, resetMainAccountExternalUsageForTests,
} from "../../src/codex/main-account-external-usage";
import {
  forgetCodexFailureWindows, isCodexFailureWindowDegraded, noteCodexFailureWindowSample,
} from "../../src/codex/routing/failure-window";
import { requestPolicyView, resolveResponsesApiAuth } from "../../src/server/auth-cors";
import { LINK_INGRESS_HOSTNAME } from "../../src/server/index/link-listener";
import { tryAdmitTurn } from "../../src/server/lifecycle";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import { forwardLinkRequestHeaders } from "../../src/client/link-relay";
import { markAccountNeedsReauth, clearAccountNeedsReauth } from "../../src/codex/account-runtime-state";

const model = "gpt-6.3-astra";
let home: string;
let previousOcxHome: string | undefined;
let previousCodexHome: string | undefined;
let release: () => void;

beforeEach(() => {
  previousOcxHome = process.env.OPENCODEX_HOME;
  previousCodexHome = process.env.CODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-pool-traversal-"));
  process.env.OPENCODEX_HOME = process.env.CODEX_HOME = home;
  clearThreadAccountMap();
  clearCodexUpstreamHealth();
  clearAccountQuota();
  clearPoolRotationState();
  clearComboTargetCooldowns();
  clearComboSelectionState();
  forgetCodexFailureWindows();
  resetCodexModelEntitlementCacheForTests();
  setObservedDenialGenerationCheck(beginCodexAccountGenerationLiveCheck);
  for (const id of ["a", "b", "c"]) {
    saveCodexAccountCredential(id, { accessToken: `access-${id}`, refreshToken: `refresh-${id}`,
      expiresAt: Date.now() + 3_600_000, chatgptAccountId: `fixture-${id}` });
    updateAccountQuota(id, { a: 1, b: 5, c: 15 }[id]!);
  }
  bindStoredCodexPoolRoutingForTests();
  release = acquireOwnedSpendHome();
});

afterEach(async () => {
  release();
  clearResponseStateForTests();
  clearThreadAccountMap();
  clearCodexUpstreamHealth();
  clearAccountQuota();
  clearPoolRotationState();
  clearComboTargetCooldowns();
  clearComboSelectionState();
  forgetCodexFailureWindows();
  resetCodexModelEntitlementCacheForTests();
  // Two owners can still hold files in this home: routing-history.sqlite, opened by the first policy
  // fallback, and the directory ACL child. Windows cannot remove the home until both have let go.
  await drainAndRemoveFixtureRoots({ roots: [{ path: home, remove: removeTreeAfterBackgroundWork }], restoreEnvironment: () => {
    restorePool401Fetch();
    if (previousOcxHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousOcxHome;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
  } });
}, BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS);

function config(): OcxConfig {
  return { port: 0, defaultProvider: "openai", activeCodexAccountId: "a", autoSwitchThreshold: 80,
    upstreamFailoverThreshold: 3, providers: { openai: { adapter: "openai-responses",
      baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward",
      codexAccountMode: "pool", upstreamWebsocket: false } },
    codexAccounts: ["a", "b", "c"].map(id => ({ id, email: "", isMain: false })),
    codexAccountNamespaces: { fixture: "a" },
  };
}

async function call(cfg = config(), selector = model, options: Parameters<typeof handleResponses>[3] = {}) {
  const response = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: selector, input: "synthetic fixture", stream: false }),
  }), cfg, { model: "", provider: "" } as RequestLogContext, options);
  return { status: response.status, body: await response.text() };
}

function modelDenial() {
  return Response.json({ detail: `The '${model}' model is not supported when using Codex with a ChatGPT account.` }, { status: 400 });
}

function quotaDenial() {
  return Response.json({ error: { type: "usage_limit_reached", code: "usage_limit_reached",
    message: "usage limit reached" } }, { status: 429 });
}

function linkPoolFixture(...eligibleStored: Array<"a" | "b">) {
  const mainWorkspace = "fixture-main-workspace";
  const now = Date.now();
  const access = fakeChatGptJwt({ exp: Math.floor(now / 1000) + 3600,
    "https://api.openai.com/auth": { chatgpt_account_id: mainWorkspace } });
  writeFileSync(join(home, "auth.json"), JSON.stringify({
    tokens: { access_token: access, refresh_token: "fixture-main-refresh", account_id: mainWorkspace },
  }), { mode: 0o600 });
  const key = { id: "fixture-link", key: "fixture-link-admission", name: "fixture", createdAt: new Date(now).toISOString() };
  const base = config();
  const cfg: OcxConfig = { ...base, activeCodexAccountId: undefined,
    codexAccountPickerEnabled: false, codexAccountNamespaces: { main: "@main" },
    apiKeys: [key], codexAccounts: base.codexAccounts!.slice(0, 2).map((account, i) => ({
      ...account, plan: i === 0 ? "free" : "plus",
    })),
  };
  updateAccountQuota(MAIN_CODEX_ACCOUNT_ID, 45, Math.floor(now / 1000) + 86_400);
  for (const id of ["a", "b"] as const) {
    if (eligibleStored.includes(id)) continue;
    updateAccountQuota(id, 100, Math.floor(now / 1000) + 3600);
    recordCodexUpstreamOutcome(cfg, id, 429, { now, modelId: model, retryAfter: "3600" });
  }
  return { cfg, now, mainBearer: `Bearer ${access}`, key };
}

async function callLink(
  { cfg, key }: ReturnType<typeof linkPoolFixture>, selector = model, fixtureSession?: string,
  options: Parameters<typeof handleResponses>[3] = {}, body: Record<string, unknown> = {},
) {
  const headers = forwardLinkRequestHeaders(new Headers({ "content-type": "application/json",
    authorization: "Bearer fixture-client-native", "chatgpt-account-id": "fixture-client-workspace",
    ...(fixtureSession ? { "session-id": fixtureSession } : {}),
  }), key.key, "/v1/responses");
  expect(headers.get("chatgpt-account-id")).toBeNull();
  const req = new Request(`https://${LINK_INGRESS_HOSTNAME}/v1/responses`, {
    method: "POST", headers,
    body: JSON.stringify({ model: selector, input: "synthetic fixture", stream: false, ...body }),
  });
  const admission = resolveResponsesApiAuth(req, requestPolicyView(cfg, LINK_INGRESS_HOSTNAME, { allowedKeyIds: new Set([key.id]) }));
  expect(admission).toMatchObject({ kind: "configured", source: "bearer", keyId: key.id });
  if (!admission) throw new Error("fixture admission refused");
  const turn = tryAdmitTurn();
  if (!turn) throw new Error("fixture turn not admitted");
  try {
    const logCtx: RequestLogContext = { model: "", provider: "" };
    const response = await handleResponses(req, cfg, logCtx, { ...options, admission, turnAdmissionLease: turn });
    return { status: response.status, body: await response.text(), retryAfter: response.headers.get("retry-after"),
      nonReplayable: isNonReplayableResponse(response), logCtx };
  } finally { turn.release(); }
}

test.each([false, true])("bare Link selects the only eligible native credential with picker=%s", async picker => {
  const fixture = linkPoolFixture();
  fixture.cfg.codexAccountPickerEnabled = picker;
  const harness = installHarness();
  expect((await callLink(fixture)).status).toBe(200);
  expect(harness.sends).toEqual([fixture.mainBearer]);
});

test.each(["quota", "round-robin", "reset-first", "preserve-long-quota"] as const)(
  "bare Link falls through stale active selection to the only eligible lower-priority stored account (%s)", async strategy => {
    const fixture = linkPoolFixture("b");
    fixture.cfg.accountPoolStrategy = strategy;
    fixture.cfg.activeCodexAccountId = "fixture-deleted-active";
    fixture.cfg.pausedCodexAccountIds = [MAIN_CODEX_ACCOUNT_ID];
    fixture.cfg.codexAccountPriorities = { a: 2, b: 1 };
    const harness = installHarness();
    expect((await callLink(fixture, model, "fixture-new-thread")).status).toBe(200);
    expect(harness.sends).toEqual(["Bearer access-b"]);
  },
);

test.each(["missing", "malformed", "expired"] as const)(
  "bare Link uses the eligible stored credential when native Main is %s", async kind => {
    const fixture = linkPoolFixture("b");
    const path = join(home, "auth.json");
    if (kind === "missing") unlinkSync(path);
    else writeFileSync(path, kind === "malformed" ? "{" : JSON.stringify({
      tokens: { account_id: "fixture-main-workspace",
        access_token: fakeChatGptJwt({ exp: Math.floor(fixture.now / 1000) - 1 }) },
    }), { mode: 0o600 });
    const harness = installHarness();
    expect((await callLink(fixture)).status).toBe(200);
    expect(harness.sends).toEqual(["Bearer access-b"]);
    expect(harness.refreshes).toEqual([]);
  },
);

test.each(["pause", "pool-only", "plan", "reauth", "allowlist"] as const)(
  "Link placement preserves %s and cannot generate under an excluded credential", async policy => {
    const fixture = linkPoolFixture("b");
    fixture.cfg.pausedCodexAccountIds = [MAIN_CODEX_ACCOUNT_ID];
    if (policy === "pause") fixture.cfg.pausedCodexAccountIds.push("a", "b");
    if (policy === "pool-only") {
      fixture.cfg.pausedCodexAccountIds = ["b"];
      fixture.cfg.codexPool = { poolOnly: true };
    }
    if (policy === "plan") fixture.cfg.codexPool = { excludedPlans: ["plus"] };
    if (policy === "allowlist") fixture.cfg.apiKeys![0] = {
      ...fixture.cfg.apiKeys![0]!, allowedProviders: ["fixture-other-provider"],
    };
    if (policy === "reauth") markAccountNeedsReauth("b");
    try {
      const harness = installHarness();
      const response = await callLink(fixture);
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(harness.sends).toEqual([]);
      if (policy === "pause") {
        expect(response.status).toBe(403);
        expect(response.nonReplayable).toBe(true);
      }
      expect(response.body).not.toContain(fixture.key.key);
    } finally { clearAccountNeedsReauth("b"); }
  },
);

test("a recent sliding failure window withholds cold placement and emits only enum reasons", async () => {
  const fixture = linkPoolFixture();
  for (let i = 0; i < 20; i++) {
    noteCodexFailureWindowSample(fixture.cfg, MAIN_CODEX_ACCOUNT_ID, i < 6, fixture.now - 2_000 + i);
  }
  const info = spyOn(console, "info").mockImplementation(() => {});
  try {
    const harness = installHarness();
    const responses = await Promise.all([callLink(fixture, model, "fixture-cold-a"),
      callLink(fixture, model, "fixture-cold-b")]);
    for (const response of responses) {
      expect(response.status).toBe(503);
      expect(JSON.parse(response.body).error.code).toBe("server_is_overloaded");
      expect(response.retryAfter).toBe("30");
      expect(response.nonReplayable).toBe(true);
    }
    expect(harness.sends).toEqual([]);
    const diagnostic = info.mock.calls.find(args => args[0] === "[codex] pool_selection_empty");
    expect(diagnostic).toBeDefined();
    const evidence = JSON.parse(String(diagnostic?.[1]));
    expect(Object.keys(evidence).sort()).toEqual(["reasons", "stage"]);
    expect(evidence.stage).toBe("before_dispatch");
    expect(evidence.reasons).toEqual(["cooldown", "failure_window", "usage_limit"]);
  } finally { info.mockRestore(); }
});

test.each([
  ["quota-cooldown", 120_000], ["model-refusal", 120_000], ["paused", 120_000],
  ["model-refusal", 2_000],
] as const)(
  "Link preserves native Main's %s with failure samples aged %i ms", async (blocker, age) => {
    const fixture = linkPoolFixture();
    const main = MAIN_CODEX_ACCOUNT_ID;
    for (let i = 0; i < 20; i++) {
      noteCodexFailureWindowSample(fixture.cfg, main, i < 6, fixture.now - age + i);
    }
    if (blocker === "quota-cooldown") {
      recordCodexUpstreamOutcome(fixture.cfg, main, 429, {
        now: fixture.now, modelId: model, retryAfter: "3600",
      });
      expect(getCodexQuotaHealthSnapshot(main, undefined, fixture.now)).toMatchObject({
        cooldownSource: "retry-after", cooldownUntil: fixture.now + 3_600_000,
      });
    } else if (blocker === "model-refusal") {
      recordCodexModelDenialEvidence(main, model, undefined);
    } else {
      fixture.cfg.pausedCodexAccountIds = [main];
    }
    const harness = installHarness();
    const response = await callLink(fixture);
    expect(response.status).toBeGreaterThanOrEqual(400);
    if (blocker === "model-refusal") expect(JSON.parse(response.body).error.code).toBe("permission_denied");
    expect(harness.sends).toEqual([]);
  },
);

test.each([MAIN_CODEX_ACCOUNT_ID, "b"])(
  "a model refusal on %s does not mask another account's temporary hold", async denied => {
    const fixture = linkPoolFixture("b");
    const held = denied === "b" ? MAIN_CODEX_ACCOUNT_ID : "b";
    for (let i = 0; i < 20; i++) noteCodexFailureWindowSample(fixture.cfg, denied, i < 6, fixture.now - 2_000 + i);
    recordCodexModelDenialEvidence(denied, model, denied === "b" ? readCodexAccountRecord("b")!.generation : undefined);
    setAccountHealth(held, { consecutiveFailures: 1, softAvoidUntil: fixture.now + 60_000 });
    const harness = installHarness();
    const response = await callLink(fixture);
    expect(response.status).toBe(503);
    expect(response.nonReplayable).toBe(true);
    expect(response.retryAfter).toBe("30");
    expect(harness.sends).toEqual([]);
    setAccountHealth(held, { consecutiveFailures: 0 });
    expect((await callLink(fixture)).status).toBe(200);
    expect(harness.sends).toEqual([held === "b" ? "Bearer access-b" : fixture.mainBearer]);
  },
);

test.each([
  [503, 50_000, 503], ["timeout", 50_000, 503], ["connect_error", 50_000, 503],
  [403, 50_000, 400], [503, 320_000, 200],
] as const)(
  "a refusal on Main and a %s streak on another account aged %i ms return %i", async (outcome, age, expected) => {
    const fixture = linkPoolFixture("b");
    recordCodexModelDenialEvidence(MAIN_CODEX_ACCOUNT_ID, model, undefined);
    for (let i = 0; i < 3; i++) {
      recordCodexUpstreamOutcome(fixture.cfg, "b", outcome, {
        now: fixture.now - age + i, modelId: model, denial: outcome === 403 ? "workspace" : undefined,
      });
    }
    const harness = installHarness();
    const response = await callLink(fixture);
    expect(response.status).toBe(expected);
    if (expected === 503) expect(response.nonReplayable).toBe(true);
    if (expected === 400) expect(JSON.parse(response.body).error.code).toBe("permission_denied");
    expect(harness.sends).toEqual(expected === 200 ? ["Bearer access-b"] : []);
  },
);

test.each(["removed", "missing-native"] as const)(
  "a stale health hold on a %s active account cannot mask the remaining model refusal", async cause => {
    const fixture = linkPoolFixture("b");
    const active = cause === "removed" ? "b" : MAIN_CODEX_ACCOUNT_ID;
    fixture.cfg.activeCodexAccountId = active;
    if (cause === "removed") {
      fixture.cfg.codexAccounts = fixture.cfg.codexAccounts!.filter(account => account.id !== "b");
      recordCodexModelDenialEvidence(MAIN_CODEX_ACCOUNT_ID, model, undefined);
    } else {
      unlinkSync(join(home, "auth.json"));
      recordCodexModelDenialEvidence("b", model, readCodexAccountRecord("b")!.generation);
    }
    setAccountHealth(active, { consecutiveFailures: 1, softAvoidUntil: fixture.now + 60_000 });
    const info = spyOn(console, "info").mockImplementation(() => {});
    try {
      const harness = installHarness();
      const response = await callLink(fixture);
      expect(JSON.parse(response.body).error.code).toBe("permission_denied");
      expect(harness.sends).toEqual([]);
      const trace = info.mock.calls.find(args => args[0] === "[codex] pool_selection_empty");
      const reason = cause === "removed" ? "not_in_pool" : "main_credential_unavailable";
      expect(JSON.parse(String(trace?.[1])).reasons).toEqual(["cooldown", reason, "observed_model_refusal"]);
    } finally { info.mockRestore(); }
  },
);

test("a failed native credential lookup reports an empty initial pool without the cause text", async () => {
  const { cfg } = linkPoolFixture();
  unlinkSync(join(home, "auth.json"));
  const harness = installHarness();
  const diagnostics: string[][] = [];
  let lookups = 0;
  await expect(resolveCodexAuthContext(new Headers(), cfg, "pool", {
    modelId: model,
    beginCodexAccountSelection: () => ({ mainProfileDraining: false, claimMainProfile: () => true, release: () => {} }),
    getValidMainAccountToken: async () => { lookups++; throw new Error("synthetic-lookup-detail"); },
    primeCodexPoolQuotas: async () => {},
    onInitialPoolEmpty: reasons => diagnostics.push([...reasons]),
  })).rejects.toMatchObject({ name: "CodexAuthContextError" });
  expect(lookups).toBe(1);
  expect(harness.sends).toEqual([]);
  expect(diagnostics).toEqual([["cooldown", "main_credential_unavailable", "usage_limit"]]);
});

test.each(["quota", "paused-active", "missing"] as const)(
  "a cold Link refusal distinguishes %s from a prior send", async cause => {
    const fixture = linkPoolFixture();
    const main = MAIN_CODEX_ACCOUNT_ID;
    if (cause === "quota") {
      recordCodexUpstreamOutcome(fixture.cfg, main, 429, {
        now: fixture.now, modelId: model, retryAfter: "3600",
      });
    } else if (cause === "paused-active") {
      fixture.cfg.activeCodexAccountId = main;
      fixture.cfg.pausedCodexAccountIds = [main, "a", "b"];
    } else unlinkSync(join(home, "auth.json"));
    const info = spyOn(console, "info").mockImplementation(() => {});
    try {
      const harness = installHarness();
      const response = await callLink(fixture);
      expect(harness.sends).toEqual([]);
      const trace = info.mock.calls.filter(args => args[0] === "[codex] pool_selection_empty");
      expect(trace).toHaveLength(1);
      const reasons = JSON.parse(String(trace[0]![1])).reasons;
      expect(reasons).not.toContain("already_attempted");
      if (cause === "quota") {
        expect(reasons).toEqual(["cooldown", "usage_limit"]);
        expect(response.status).toBe(429);
        expect(response.nonReplayable).toBe(true);
      } else if (cause === "paused-active") {
        expect(reasons).toEqual(["paused"]);
        expect(response.status).toBe(403);
      } else {
        expect(reasons).toContain("main_credential_unavailable");
        expect(response.status).toBe(401);
      }
    } finally { info.mockRestore(); }
  },
);

test.each([
  "reauth", "active", "missing", "missing-main", "cooled-main", "mixed", "reversed",
  "replacement", "pending", "duplicate", "unrelated",
] as const)(
  "a usage hold preserves its first diagnostic and checks the credential (%s)", async cause => {
    const fixture = linkPoolFixture("b");
    const { cfg, now } = fixture;
    const reset = Math.floor(now / 1000) + 3600;
    updateAccountQuota("b", 100, reset);
    if (cause === "missing-main") updateAccountQuota(MAIN_CODEX_ACCOUNT_ID, 100, reset);
    else recordCodexUpstreamOutcome(cfg, MAIN_CODEX_ACCOUNT_ID, 429, { now, modelId: model, retryAfter: "3600" });
    if (cause === "cooled-main" || cause === "missing-main") {
      if (cause === "cooled-main") cfg.activeCodexAccountId = MAIN_CODEX_ACCOUNT_ID;
      unlinkSync(join(home, "auth.json"));
    }
    if (cause === "active") cfg.activeCodexAccountId = "b";
    if (cause === "mixed" || cause === "reversed") {
      cfg.codexAccounts![0]!.plan = "plus";
      if (cause === "reversed") cfg.codexAccounts!.reverse();
    }
    const original = readCodexAccountRecord("b")!;
    if (cause === "missing") {
      cfg.codexAccounts!.push({ id: "absent", plan: "plus", email: "", isMain: false });
      updateAccountQuota("absent", 100, reset);
    } else if (cause === "pending") {
      saveCodexAccountCredential("b", original.credential!, { validationPending: true });
    } else if (cause === "duplicate") {
      saveCodexAccountCredential("b", { ...original.credential!, chatgptAccountId: "fixture-main-workspace" });
    } else if (cause === "unrelated") markAccountNeedsReauth("c");
    else if (cause !== "missing-main" && cause !== "cooled-main") {
      markAccountNeedsReauth("b", undefined, original.generation);
    }
    const info = spyOn(console, "info").mockImplementation(() => {});
    try {
      const harness = installHarness();
      const result = await callLink(fixture);
      const trace = info.mock.calls.find(args => args[0] === "[codex] pool_selection_empty");
      expect(JSON.parse(String(trace?.[1]))).toEqual({ stage: "before_dispatch", reasons: ["cooldown", "usage_limit"] });
      expect(result.status).toBe(cause === "unrelated" ? 429 : 401);
      expect(result.nonReplayable).toBe(true);
      if (cause === "reauth" || cause === "replacement") {
        if (cause === "reauth") clearAccountNeedsReauth("b");
        else saveCodexAccountCredential("b", { ...original.credential!, accessToken: "fixture-replacement" });
        expect((await callLink(fixture)).status).toBe(429);
      }
      expect(harness.sends).toEqual([]);
      expect(harness.refreshes).toEqual([]);
    } finally {
      info.mockRestore();
      clearAccountNeedsReauth("b");
      clearAccountNeedsReauth("c");
    }
  },
);

test.each([false, true])("quota diagnosis reads stored credentials only on exhaustion, held=%s", async held => {
  const fixture = linkPoolFixture();
  fixture.cfg.codexAccounts![0]!.plan = "plus";
  if (held) recordCodexUpstreamOutcome(fixture.cfg, MAIN_CODEX_ACCOUNT_ID, 429, {
    now: fixture.now, modelId: model, retryAfter: "3600",
  });
  const snapshot = spyOn(accountStore, "peekCodexAccountRecordStore");
  try {
    const harness = installHarness();
    expect((await callLink(fixture)).status).toBe(held ? 429 : 200);
    expect(snapshot).toHaveBeenCalledTimes(held ? 1 : 0);
    expect(harness.sends).toEqual(held ? [] : [fixture.mainBearer]);
  } finally { snapshot.mockRestore(); }
});

function fallbackFixture(kind: "combo" | "policy", hold: "health" | "quota" | "paused" | "credential" = "health") {
  const fixture = linkPoolFixture();
  const { cfg, now } = fixture;
  if (hold === "health") {
    for (let i = 0; i < 20; i++) noteCodexFailureWindowSample(cfg, MAIN_CODEX_ACCOUNT_ID, i < 6, now - 2000 + i);
  } else if (hold === "quota") {
    recordCodexUpstreamOutcome(cfg, MAIN_CODEX_ACCOUNT_ID, 429, { now, modelId: model, retryAfter: "3600" });
  } else if (hold === "credential") {
    updateAccountQuota(MAIN_CODEX_ACCOUNT_ID, 100, Math.floor(now / 1000) + 3600);
  } else cfg.pausedCodexAccountIds = [MAIN_CODEX_ACCOUNT_ID, "a", "b"];
  cfg.providers.backup = { adapter: "openai-responses", baseUrl: "https://backup.example/v1",
    authMode: "key", apiKey: "fixture-backup", models: ["m"] };
  const targets = [{ provider: "openai", model }, { provider: "backup", model: "m" }];
  if (kind === "combo") cfg.combos = { chain: { strategy: "failover", targets, quotaOnlyFallback: false } };
  else cfg.routingProfiles = { chain: { candidates: targets } };
  return fixture;
}

for (const kind of ["combo", "policy"] as const) {
  test(`a mixed credential refusal keeps an existing conversation on its ${kind} target`, async () => {
    const fixture = fallbackFixture(kind, "credential");
    markAccountNeedsReauth("a");
    try {
      const harness = installHarness();
      const result = await callLink(fixture, `${kind}/chain`, undefined, {}, { conversation: "conv_fixture" });
      expect(result.status).toBe(401);
      expect(result.nonReplayable).toBe(true);
      expect(harness.sends).toEqual([]);
      expect((await callLink(fixture, `${kind}/chain`)).status).toBe(200);
      expect(harness.sends).toEqual(["Bearer fixture-backup"]);
    } finally { clearAccountNeedsReauth("a"); }
  });

  test.each(["health", "quota", "paused"] as const)(
    `Link ${kind} can skip an unsent Pool target on a local %s hold`, async hold => {
      const fixture = fallbackFixture(kind, hold);
      const harness = installHarness();
      const result = await callLink(fixture, `${kind}/chain`);
      expect(result.status).toBe(200);
      expect(harness.sends).toEqual(["Bearer fixture-backup"]);
      expect(harness.backupAuths).toEqual(harness.sends);
      expect(harness.refreshes).toEqual([]);
      if (hold === "health") {
        // A local refusal must not cool the whole provider after the account recovers.
        forgetCodexFailureWindows();
        expect((await callLink(fixture, `${kind}/chain`)).status).toBe(200);
        expect(harness.sends).toEqual(["Bearer fixture-backup", fixture.mainBearer]);
      }
    },
  );

  test.each(["fallback off", "caller scope"] as const)(
    `Link ${kind} cannot leave an unsent Pool target under %s`, async restraint => {
      const fixture = fallbackFixture(kind);
      const { cfg } = fixture;
      if (restraint === "fallback off") cfg.fallback = { routes: { [`${kind}/chain`]: { provider: false } } };
      else cfg.apiKeys![0] = { ...fixture.key, allowedProviders: ["openai"] };
      const harness = installHarness();
      const result = await callLink(fixture, `${kind}/chain`);
      expect(harness.sends).toEqual([]);
      expect(result.status).toBe(restraint === "caller scope" ? 403 : 503);
    },
  );

  test.each([
    ["conversation", { conversation: "conv_fixture" }],
    ["previous response", { previous_response_id: "resp_fixture" }],
    ["upload", { input: [{ role: "user", content: [{ type: "input_file", file_id: "file-fixture" }] }] }],
    ["encrypted", { input: [{ type: "reasoning", encrypted_content: "fixture" }] }],
    ["tool result", { input: [{ type: "function_call_output", call_id: "fixture", output: "done" }] }],
    ["stored item", { store: true, input: [{ type: "item_reference", id: "rs_fixture" }] }],
    ["approval", { input: [{ type: "mcp_approval_response", approval_request_id: "apr_fixture", approve: true }] }],
    ["stream", { stream_id: "fixture" }],
  ] as const)(`Link ${kind} keeps %s state on an unsent Pool target`, async (kindOfState, body) => {
    const fixture = fallbackFixture(kind);
    const harness = installHarness();
    const result = await callLink(fixture, `${kind}/chain`, undefined, {}, body);
    expect(harness.sends).toEqual([]);
    expect(result.status).toBe(kindOfState === "previous response" ? 400 : 503);
    if (result.status === 503) expect(result.nonReplayable).toBe(true);
  });
}

test.each([
  ["quota", 429, true, 401], ["quota", 429, true, 403], ["quota", 429, false, 401],
  ["health", 503, false, 401], ["paused", 403, false, 401],
  ["quota", 429, false, 429], ["quota", 429, false, 402], ["health", 503, false, 429],
] as const)("Combo %s skip (%i, first=%s) keeps the sent target's %i and attribution", async (hold, localStatus, first, status) => {
  const fixture = fallbackFixture("combo", hold);
  if (!first) fixture.cfg.combos!.chain!.targets.reverse();
  const message = status === 429 ? "backup quota refusal" : "invalid api key";
  const harness = installHarness({ responseForSend: () => Response.json({
    error: { type: status === 429 ? "insufficient_quota" : "authentication_error", message },
  }, { status }) });
  const result = await callLink(fixture, "combo/chain");
  expect(harness.sends).toEqual(["Bearer fixture-backup"]);
  const local = { provider: "openai", status: localStatus, sendCount: 0 };
  const sent = { provider: "backup", status, sendCount: 1 };
  expect(result.logCtx.attempts).toMatchObject(first ? [local, sent] : [sent, local]);
  expect(result.status).toBe(status);
  expect(result.body).toContain(message);
  expect(result.logCtx.comboFailureProvider).toBe("backup");
  expect(result.logCtx.comboFailureRoute).toBe("backup/m");
});

test.each([[true, 401], [false, 401], [false, 502]] as const)(
  "a local Pool hold (first=%s) preserves real quota precedence on a sent %i", async (first, status) => {
    const fixture = fallbackFixture("combo", "quota");
    const { cfg } = fixture;
    cfg.providers.spare = { ...cfg.providers.backup!, apiKey: "fixture-spare", baseUrl: "https://spare.example/v1" };
    const targets = cfg.combos!.chain!.targets;
    targets.splice(1, 0, { provider: "spare", model: "m" });
    if (!first) targets.push(targets.shift()!);
    const harness = installHarness({ responseForSend: auth => auth === "Bearer fixture-spare"
      ? Response.json({ error: { type: "insufficient_quota", message: "spare quota refusal" } }, { status: 429 })
      : Response.json({ error: { message: status === 401 ? "invalid api key" : "bad gateway" } }, { status }) });
    const result = await callLink(fixture, "combo/chain");
    // The transport may retry the 502 on the same target.
    expect(harness.sends[0]).toBe("Bearer fixture-spare");
    expect([...new Set(harness.sends.slice(1))]).toEqual(["Bearer fixture-backup"]);
    expect(result.logCtx.attempts).toHaveLength(3);
    expect(result.status).toBe(status === 401 ? 429 : 502);
    expect(result.body).toContain(status === 401 ? "spare quota refusal" : "bad gateway");
    expect(result.logCtx.comboFailureProvider).toBe(status === 401 ? "spare" : "backup");
  },
);

test("an intervening unsent target and a skipped Pool cannot displace a sent failure", async () => {
  const fixture = fallbackFixture("combo", "quota");
  const { cfg } = fixture;
  cfg.providers.spare = { ...cfg.providers.backup!, apiKey: undefined, baseUrl: "https://spare.example/v1" };
  const targets = cfg.combos!.chain!.targets;
  targets.reverse();
  targets.splice(1, 0, { provider: "spare", model: "m" });
  const harness = installHarness({ responseForSend: () => Response.json({
    error: { type: "insufficient_quota", message: "backup quota refusal" },
  }, { status: 429 }) });
  const result = await callLink(fixture, "combo/chain");
  expect(harness.sends).toEqual(["Bearer fixture-backup"]);
  expect(result.logCtx.attempts?.map(attempt => attempt.sendCount)).toEqual([1, 0, 0]);
  expect(result.status).toBe(429);
  expect(result.body).toContain("backup quota refusal");
  expect(result.logCtx.comboFailureProvider).toBe("backup");
});

test("an unsent Pool can still explain an exhausted Combo when nothing dispatched", async () => {
  const fixture = fallbackFixture("combo", "quota");
  fixture.cfg.combos!.chain!.targets.pop();
  const harness = installHarness();
  const result = await callLink(fixture, "combo/chain");
  expect(harness.sends).toEqual([]);
  expect(result.status).toBe(429);
  expect(result.body).toContain("quota or cooldown");
  expect(result.logCtx.comboFailureProvider).toBe("openai");
});

test.each(["quota", "health", "paused"] as const)(
  "a %s Pool skip followed by an unconfigured key retains only a local quota diagnosis", async hold => {
    const fixture = fallbackFixture("combo", hold);
    delete fixture.cfg.providers.backup!.apiKey;
    const harness = installHarness();
    const result = await callLink(fixture, "combo/chain");
    expect(harness.sends).toEqual([]);
    expect(result.logCtx.attempts?.map(attempt => attempt.sendCount)).toEqual([0, 0]);
    expect(result.status).toBe(hold === "quota" ? 429 : 502);
    expect(result.logCtx.comboFailureProvider).toBe(hold === "quota" ? "openai" : "backup");
    if (hold === "quota") expect(result.body).toContain("quota or cooldown");
  },
);

test.each([false, true])("a local input refusal outranks an unsent Pool quota hold, stream=%s", async stream => {
  const fixture = fallbackFixture("combo", "quota");
  fixture.cfg.providers.backup!.modelContextWindows = { m: 1_000 };
  const harness = installHarness();
  const result = await callLink(fixture, "combo/chain", undefined, {}, {
    input: "x".repeat(20_000), max_output_tokens: 500, stream,
  });
  expect(harness.sends).toEqual([]);
  expect(result.status).toBe(stream ? 200 : 413);
  expect(result.logCtx.comboFailureProvider).toBe("backup");
  expect(result.body).toContain("context_length_exceeded");
});

test.each(["fresh", "quota only", "conversation", "tool result"] as const)(
  "a reauth hold under a usage limit keeps Combo fallback constraints (%s)", async state => {
    const fixture = fallbackFixture("combo", "quota");
    if (state === "quota only") fixture.cfg.combos!.chain!.quotaOnlyFallback = true;
    const body = state === "conversation" ? { conversation: "conv_fixture" }
      : state === "tool result" ? { input: [{ type: "function_call_output", call_id: "fixture", output: "done" }] } : {};
    markAccountNeedsReauth("b");
    try {
      const harness = installHarness();
      const result = await callLink(fixture, "combo/chain", undefined, {}, body);
      expect(result.logCtx.attempts?.[0]).toMatchObject({ status: 401, sendCount: 0 });
      expect(result.status).toBe(state === "fresh" ? 200 : 401);
      expect(harness.sends).toEqual(state === "fresh" ? ["Bearer fixture-backup"] : []);
    } finally { clearAccountNeedsReauth("b"); }
  },
);

test.each([
  ["policy", false], ["policy", true], ["budget", false], ["budget", true], ["end", false], ["end", true],
] as const)("a sent 413 survives a skipped Pool and %s exhaustion, stream=%s", async (exit, stream) => {
  const fixture = fallbackFixture("combo", "quota");
  const { cfg } = fixture;
  const chain = cfg.combos!.chain!;
  chain.targets.reverse();
  if (exit !== "end") {
    cfg.providers.spare = { ...cfg.providers.backup!, apiKey: "fixture-spare", baseUrl: "https://spare.example/v1" };
    chain.targets.push({ provider: "spare", model: "m" });
  }
  // Least-used considers all three targets before the first send. Deny the spare at dispatch.
  if (exit === "policy") chain.strategy = "least-used";
  let refused = 0;
  const sendBudget = createRequestExecutionBudget(undefined, undefined, {
    charge(options) {
      if (options?.targetKey !== "spare/m" || exit !== "budget") return true;
      refused++;
      return false;
    },
    refund() {},
  });
  const harness = installHarness({ responseForSend: () => {
    if (exit === "policy") cfg.deniedModels = ["spare/m"];
    return Response.json({ error: { message: "Request Entity Too Large: fixture-echo", type: "invalid_request_error" } },
      { status: 413 });
  } });
  const result = await callLink(fixture, "combo/chain", undefined, { sendBudget }, { stream });
  expect(refused).toBe(exit === "budget" ? 1 : 0);
  expect(harness.sends).toEqual(["Bearer fixture-backup"]);
  expect(result.logCtx.attempts).toMatchObject([{ status: 413, sendCount: 1 }, { status: 429, sendCount: 0 }]);
  expect(result.logCtx.comboFailureProvider).toBe("backup");
  expect(result.body).not.toContain("fixture-echo");
  expect(result.status).toBe(stream ? 200 : 413);
  if (stream) expect(result.body).toContain("response.failed");
  expect(result.body).toContain("context_length_exceeded");
});

test.each(["quota only", "no consent", "consent"] as const)(
  "a local Pool health hold preserves metered Combo controls with %s", async policy => {
    const fixture = fallbackFixture("combo");
    const combo = fixture.cfg.combos!.chain!;
    combo.targets[1]!.metered = true;
    combo.allowMeteredTargets = true;
    combo.quotaOnlyFallback = policy === "quota only";
    fixture.cfg.apiKeys![0] = { ...fixture.key, allowMeteredComboTargets: policy !== "no consent" };
    const harness = installHarness();
    const result = await callLink(fixture, "combo/chain");
    expect(harness.sends).toEqual(policy === "consent" ? ["Bearer fixture-backup"] : []);
    expect(result.status).toBe(policy === "consent" ? 200 : 503);
  },
);

test.each(["soft_avoid", "refresh_cooldown"] as const)(
  "a cold placement waits for %s even after its sliding failure window expires", async reason => {
    const fixture = linkPoolFixture("b");
    const now = fixture.now;
    for (let i = 0; i < 20; i++) noteCodexFailureWindowSample(fixture.cfg, "b", i < 6, now - 120_000 + i);
    fixture.cfg.pausedCodexAccountIds = [MAIN_CODEX_ACCOUNT_ID];
    if (reason === "soft_avoid") setAccountHealth("b", { consecutiveFailures: 1, softAvoidUntil: now + 60_000 });
    else for (let i = 0; i < 3; i++) noteCodexPoolRefreshFailure("b", "fixture", now);
    try {
      const harness = installHarness();
      const result = await callLink(fixture);
      expect(result.status).toBe(503);
      expect(result.nonReplayable).toBe(true);
      expect(harness.sends).toEqual([]);
      clearCodexPoolRefreshFailure("b");
      setAccountHealth("b", { consecutiveFailures: 0 });
      expect((await callLink(fixture)).status).toBe(200);
      expect(harness.sends).toEqual(["Bearer access-b"]);
    } finally { clearCodexPoolRefreshFailure("b"); }
  },
);

test.each([true, false])("a live failure window respects model grant=%s", async granted => {
  const fixture = linkPoolFixture("b");
  for (let i = 0; i < 20; i++) noteCodexFailureWindowSample(fixture.cfg, "b", i < 6, fixture.now - 2_000 + i);
  const harness = installHarness();
  const refusal = await callLink(fixture, daybreakAlias, undefined, {
    resolveCodexModelEntitlements: async () => daybreakEntitlements(granted ? ["b"] : []),
  });
  expect(refusal.status).toBe(granted ? 503 : 400);
  if (granted) {
    expect(refusal.nonReplayable).toBe(true);
    expect(JSON.parse(refusal.body).error.code).toBe("server_is_overloaded");
  }
  expect(harness.sends).toEqual([]);
});

test.each(["refused", "admitted"] as const)(
  "Link records Main activity only on admission (request %s)", async outcome => {
    const fixture = linkPoolFixture("b");
    setAccountHealth("b", { consecutiveFailures: 1, softAvoidUntil: fixture.now + 60_000 });
    const refused = outcome === "refused";
    if (refused) recordCodexModelDenialEvidence(MAIN_CODEX_ACCOUNT_ID, model, undefined);
    resetMainAccountExternalUsageForTests();
    try {
      const harness = installHarness();
      expect((await callLink(fixture)).status).toBe(refused ? 503 : 200);
      expect(harness.sends).toEqual(refused ? [] : [fixture.mainBearer]);
      const now = Date.now();
      const resetAtMs = now + 3_600_000;
      observeMainAccountUsage("fixture", [{ kind: "short", percent: 10, resetAtMs }], now);
      observeMainAccountUsage("fixture", [{ kind: "short", percent: 12, resetAtMs }], now + 1_000);
      expect(Boolean(getMainAccountExternalUsageWarning("fixture", now + 1_000))).toBe(refused);
    } finally { resetMainAccountExternalUsageForTests(); }
  },
);

test.each([MAIN_CODEX_ACCOUNT_ID, "b"])(
  "bare Link recovers %s when only successful samples remain", async id => {
    const fixture = id === "b" ? linkPoolFixture("b") : linkPoolFixture();
    if (id === "b") fixture.cfg.pausedCodexAccountIds = [MAIN_CODEX_ACCOUNT_ID];
    // All 20 samples coexist at insertion. At placement only the 15 successes remain.
    for (let i = 0; i < 20; i++) {
      noteCodexFailureWindowSample(fixture.cfg, id, i < 5, fixture.now - (i < 5 ? 65_000 : 10_000) + i);
    }
    expect(isCodexFailureWindowDegraded(id, fixture.now - 9_000)).toBe(true);
    const harness = installHarness();
    expect((await callLink(fixture)).status).toBe(200);
    expect(harness.sends).toEqual([id === "b" ? "Bearer access-b" : fixture.mainBearer]);
    expect(harness.refreshes).toEqual([]);
  },
);

test("bare Link reaches healthy native Main after all sliding failure samples expire", async () => {
  const fixture = linkPoolFixture();
  for (let i = 0; i < 20; i++) {
    noteCodexFailureWindowSample(fixture.cfg, MAIN_CODEX_ACCOUNT_ID, i < 6, fixture.now - 120_000 + i);
  }
  const harness = installHarness();
  // The first read must recover without an explicit success inserting a new sample.
  expect((await callLink(fixture)).status).toBe(200);
  expect(harness.sends).toEqual([fixture.mainBearer]);
  expect((await callLink(fixture, `main/${model}`)).status).toBe(200);
  expect(harness.sends).toEqual([fixture.mainBearer, fixture.mainBearer]);
});

test.each([
  [MAIN_CODEX_ACCOUNT_ID, "a", "b", false],
  ["a", MAIN_CODEX_ACCOUNT_ID, "b", true],
  ["a", "b", MAIN_CODEX_ACCOUNT_ID, false],
  ["a", "b", MAIN_CODEX_ACCOUNT_ID, true],
] as const)("Link traversal keeps the order %s → %s → %s (quota first=%s)", async (first, second, third, quotaFirst) => {
  const fixture = linkPoolFixture("a", "b");
  fixture.cfg.codexAccountPriorities = { [first]: 3, [second]: 2, [third]: 1 };
  const headerFor = (id: string) => id === MAIN_CODEX_ACCOUNT_ID ? fixture.mainBearer : `Bearer access-${id}`;
  const harness = installHarness({ responseForSend(auth) {
    if (auth === headerFor(first)) return quotaFirst ? quotaDenial() : modelDenial();
    if (auth === headerFor(second)) return quotaFirst ? modelDenial() : quotaDenial();
  } });
  expect((await callLink(fixture)).status).toBe(200);
  expect(harness.sends).toEqual([first, second, third].map(headerFor));
});

test("one Responses request reaches eligible C after A model denial and B account quota denial", async () => {
  const harness = installHarness({ responseForSend(auth) {
    if (auth === "Bearer access-a") return modelDenial();
    if (auth === "Bearer access-b") return quotaDenial();
  } });
  const result = await call();
  expect(harness.sends).toEqual(["Bearer access-a", "Bearer access-b", "Bearer access-c"]);
  expect(result.status).toBe(200);
});

test("known model and quota exclusions skip directly to C", async () => {
  const cfg = config();
  recordCodexModelDenialEvidence("a", model, readCodexAccountRecord("a")!.generation);
  recordCodexUpstreamOutcome(cfg, "b", 429, { modelId: model, retryAfter: "60" });
  const harness = installHarness();
  expect((await call(cfg)).status).toBe(200);
  expect(harness.sends).toEqual(["Bearer access-c"]);
});

test("all model-denied accounts cause zero generation", async () => {
  for (const id of ["a", "b", "c"]) recordCodexModelDenialEvidence(id, model, readCodexAccountRecord(id)!.generation);
  const harness = installHarness();
  const result = await call();
  expect(JSON.parse(result.body).error).toMatchObject({ code: "permission_denied" });
  expect(result.body).not.toMatch(/fixture-[abc]|access-[abc]|refresh-[abc]/);
  expect(harness.sends).toEqual([]);
});

test("a previously denied account cannot return when remaining alternatives are failed", async () => {
  recordCodexModelDenialEvidence("a", model, readCodexAccountRecord("a")!.generation);
  for (const id of ["b", "c"]) setAccountHealth(id, { consecutiveFailures: 3, lastFailureAt: Date.now() - 1_000, softAvoidUntil: Date.now() - 1 });
  const harness = installHarness();
  expect((await call()).status).not.toBe(200);
  expect(harness.sends).toEqual([]);
});

test.each(["namespace", "pin"])("%s selection never traverses accounts", async kind => {
  const cfg = config();
  if (kind === "pin") cfg.activeCodexAccountPinned = "a";
  const harness = installHarness({ responseForSend: () => modelDenial() });
  expect((await call(cfg, kind === "namespace" ? `fixture/${model}` : model)).status).toBe(400);
  expect(harness.sends).toEqual(["Bearer access-a"]);
});

test.each(["permission", "ambiguous", "global", "output", "tool"])("%s on B cannot extend traversal", async kind => {
  const harness = installHarness({ responseForSend(auth) {
    if (auth === "Bearer access-a") return modelDenial();
    if (auth !== "Bearer access-b") return undefined;
    if (kind === "ambiguous") {
      const response = quotaDenial();
      markResponseNonReplayable(response);
      return response;
    }
    if (kind === "global") return Response.json({ error: { code: "organization_usage_limit_exceeded" } }, { status: 429 });
    if (kind === "permission") return Response.json({ error: { code: "permission_denied" } }, { status: 403 });
    return Response.json({ id: "fixture-output", object: "response", status: "completed",
      output: kind === "tool" ? [{ type: "function_call", id: "fixture-call", call_id: "fixture-call", name: "fixture", arguments: "{}" }]
        : [{ type: "message", id: "fixture-message", role: "assistant", content: [{ type: "output_text", text: "fixture" }] }] });
  } });
  await call();
  expect(harness.sends).toEqual(["Bearer access-a", "Bearer access-b"]);
});

test("the visited set and shared four-send limit bound an entirely refusing pool", async () => {
  const cfg = config();
  for (const id of ["d", "e"]) {
    saveCodexAccountCredential(id, { accessToken: `access-${id}`, refreshToken: `refresh-${id}`,
      expiresAt: Date.now() + 3_600_000, chatgptAccountId: `fixture-${id}` });
    cfg.codexAccounts!.push({ id, email: "", isMain: false });
    updateAccountQuota(id, id === "d" ? 20 : 25);
  }
  const harness = installHarness({ responseForSend: () => quotaDenial() });
  expect((await call(cfg)).status).toBe(429);
  expect(harness.sends).toEqual(["Bearer access-a", "Bearer access-b", "Bearer access-c", "Bearer access-d"]);
});

test.each(["other-model", "expired", "new-generation"])("%s denial cannot exclude a live eligible credential", async kind => {
  recordCodexModelDenialEvidence("a", kind === "other-model" ? "gpt-5.5" : model,
    readCodexAccountRecord("a")!.generation, kind === "expired" ? Date.now() - 24 * 60 * 60_000 : Date.now());
  if (kind === "new-generation") saveCodexAccountCredential("a", { accessToken: "replacement-a", refreshToken: "replacement-refresh",
    expiresAt: Date.now() + 3_600_000, chatgptAccountId: "fixture-a" });
  updateAccountQuota("a", 1);
  const harness = installHarness();
  expect((await call()).status).toBe(200);
  expect(harness.sends).toEqual([kind === "new-generation" ? "Bearer replacement-a" : "Bearer access-a"]);
});

test("duplicate workspace slots are skipped before ranking", async () => {
  saveCodexAccountCredential("b", { accessToken: "access-b", refreshToken: "refresh-b",
    expiresAt: Date.now() + 3_600_000, chatgptAccountId: "fixture-a" });
  const harness = installHarness({ responseForSend(auth) { if (auth === "Bearer access-a") return modelDenial(); } });
  expect((await call()).status).toBe(200);
  expect(harness.sends).toEqual(["Bearer access-a", "Bearer access-c"]);
});

test("distinct Team/Business workspace members sharing chatgptAccountId remain eligible during rotation", async () => {
  const cfg = config();
  cfg.codexAccounts = [
    { id: "a", email: "alice@example.com", plan: "team", isMain: false },
    { id: "b", email: "bob@example.com", plan: "team", isMain: false },
  ];
  saveCodexAccountCredential("a", { accessToken: "access-a", refreshToken: "refresh-a",
    expiresAt: Date.now() + 3_600_000, chatgptAccountId: "team-ws-1" });
  saveCodexAccountCredential("b", { accessToken: "access-b", refreshToken: "refresh-b",
    expiresAt: Date.now() + 3_600_000, chatgptAccountId: "team-ws-1" });
  const harness = installHarness({ responseForSend(auth) { if (auth === "Bearer access-a") return quotaDenial(); } });
  expect((await call(cfg)).status).toBe(200);
  expect(harness.sends).toEqual(["Bearer access-a", "Bearer access-b"]);
});

test.each([1, 2, 3])("an explicit shared send ceiling of %s is never exceeded", async limit => {
  const budget = createRequestExecutionBudget({ ...CODEX_TEXT_GUARDED_BUDGET_POLICY,
    maxTotalModelSends: limit, baseSendAllowance: limit, finalRecoveryAllowance: 0,
    maxAlternateTargetSends: limit - 1, maxTargetTransitions: limit - 1 });
  const harness = installHarness({ responseForSend(auth) {
    if (auth === "Bearer access-a") return modelDenial();
    if (auth === "Bearer access-b") return quotaDenial();
  } });
  await call(config(), model, { sendBudget: budget });
  expect(harness.sends).toHaveLength(limit);
  expect(budget.used).toBe(limit);
});

test("an organization quota denial on the first account sends once", async () => {
  const harness = installHarness({ responseForSend: () => Response.json({
    error: { code: "organization_usage_limit_exceeded" },
  }, { status: 429 }) });
  expect((await call()).status).toBe(429);
  expect(harness.sends).toEqual(["Bearer access-a"]);
});

test.each([400, 429])("an HTTP %s with output cannot replay on another account", async status => {
  const denial = status === 400 ? await modelDenial().json() : await quotaDenial().json();
  const harness = installHarness({ responseForSend: () => Response.json({
    ...denial, output: [{ type: "function_call", call_id: "fixture-call" }],
  }, { status }) });
  expect((await call()).status).toBe(status);
  expect(harness.sends).toEqual(["Bearer access-a"]);
});

test("a caller budget can prohibit all target transitions", async () => {
  const budget = createRequestExecutionBudget({ ...CODEX_TEXT_GUARDED_BUDGET_POLICY, maxTargetTransitions: 0 });
  const harness = installHarness({ responseForSend: () => modelDenial() });
  expect((await call(config(), model, { sendBudget: budget })).status).toBe(400);
  expect(harness.sends).toEqual(["Bearer access-a"]);
});

test("cancellation after B's refusal cannot send to C", async () => {
  const controller = new AbortController();
  const harness = installHarness({ responseForSend(auth) {
    if (auth === "Bearer access-a") return modelDenial();
    if (auth === "Bearer access-b") { controller.abort(); return quotaDenial(); }
  } });
  await call(config(), model, { abortSignal: controller.signal });
  expect(harness.sends).toEqual(["Bearer access-a", "Bearer access-b"]);
});

test("a failed Combo send after a pool rotation settles only the replacement", async () => {
  const lines: string[] = [];
  const ledger = createSpendReservationLedger({
    journal: { read: () => [...lines], append: line => { lines.push(line); }, rewrite: next => { lines.splice(0, lines.length, ...next); } },
    policy: { ...DEFAULT_SPEND_RESERVATION_POLICY, root: { maxTokens: 1_500 } },
  });
  const logCtx = { model, provider: "openai", spendInputEstimateTokens: 100, spendOutputCeilingTokens: 400 };
  const tracker = createRequestSpendTracker(logCtx, "fixture-root", ledger);
  const budget = createRequestExecutionBudget({ ...CODEX_TEXT_GUARDED_BUDGET_POLICY, accountRejectionTraversal: true }, undefined, tracker);
  const harness = installHarness({ responseForSend(auth) {
    if (auth === "Bearer access-a") return quotaDenial();
    const response = { id: "resp_b", object: "response", model, output: [], status: "failed",
      error: { code: "upstream_server_error", message: "failed" },
      usage: { input_tokens: 7, output_tokens: 0, total_tokens: 7 } };
    const type = "response.failed";
    return new Response(`event: ${type}\ndata: ${JSON.stringify({ type, response })}\n\n`,
      { headers: { "content-type": "text/event-stream" } });
  } });
  try {
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, input: "synthetic fixture", stream: true }),
    }), config(), logCtx as RequestLogContext, { sendBudget: budget, comboAttempt: true });
    expect(await response.text()).toContain("resp_b");
    expect(harness.sends).toEqual(["Bearer access-a", "Bearer access-b"]);
  } finally { tracker.settle(undefined); }
  const records = lines.map(parseSpendJournalRecord);
  const [first, second] = records.filter(record => record?.kind === "dispatch");
  expect(records.find(record => record?.kind === "settle")).toMatchObject({ send: second.send, tokens: 7 });
  expect(records.find(record => record?.kind === "lost")).toMatchObject({ send: first.send });
});

test("ingress accounts every physical send within its shared spend allowance", async () => {
  const lines: string[] = [];
  const ledger = createSpendReservationLedger({
    journal: { read: () => [...lines], append: line => { lines.push(line); }, rewrite: next => { lines.splice(0, lines.length, ...next); } },
    policy: { ...DEFAULT_SPEND_RESERVATION_POLICY, root: { maxTokens: 1_500 } },
  });
  const logCtx = { model, provider: "openai", spendInputEstimateTokens: 100, spendOutputCeilingTokens: 400 };
  const tracker = createRequestSpendTracker(logCtx, "fixture-root", ledger);
  const budget = createRequestExecutionBudget({ ...CODEX_TEXT_GUARDED_BUDGET_POLICY, accountRejectionTraversal: true }, undefined, tracker);
  const harness = installHarness({ responseForSend(auth) {
    if (auth === "Bearer access-a") return modelDenial();
    if (auth === "Bearer access-b") return quotaDenial();
  } });
  try {
    expect((await call(config(), model, { sendBudget: budget })).status).toBe(200);
    expect(harness.sends).toHaveLength(3);
    expect(budget.used).toBe(3);
    expect(budget.physicalStarted).toBe(3);
    expect(budget.physicalLimit).toBe(4);
  } finally { tracker.settle(undefined); }
});

test("spend-ledger ceiling stops account-rejection traversal before C when only two sends fit", async () => {
  const tightLines: string[] = [];
  const tightLedger = createSpendReservationLedger({
    journal: { read: () => [...tightLines], append: line => { tightLines.push(line); }, rewrite: next => { tightLines.splice(0, tightLines.length, ...next); } },
    policy: { ...DEFAULT_SPEND_RESERVATION_POLICY, root: { maxTokens: 1_000 } },
  });
  const tightTracker = createRequestSpendTracker(
    { provider: "openai", spendInputEstimateTokens: 100, spendOutputCeilingTokens: 400 },
    "fixture-root-tight",
    tightLedger,
  );
  const tightBudget = createRequestExecutionBudget(
    { ...CODEX_TEXT_GUARDED_BUDGET_POLICY, accountRejectionTraversal: true },
    undefined,
    tightTracker,
  );
  const tightHarness = installHarness({ responseForSend(auth) {
    if (auth === "Bearer access-a") return modelDenial();
    if (auth === "Bearer access-b") return quotaDenial();
  } });
  try {
    expect((await call(config(), model, { sendBudget: tightBudget })).status).toBe(429);
    expect(tightHarness.sends).toEqual(["Bearer access-a", "Bearer access-b"]);
  } finally { tightTracker.settle(undefined); }
});

test.each(["a", "b"])("the traversal deadline stops a later send", async slow => {
  const originalNow = Date.now;
  const clock = spyOn(Date, "now").mockImplementation(() => originalNow());
  const harness = installHarness({ responseForSend(auth) {
    if (auth === `Bearer access-${slow}`) {
      clock.mockImplementation(() => originalNow() + 31_000);
      return quotaDenial();
    }
    if (auth === "Bearer access-a") return modelDenial();
  } });
  try {
    expect((await call()).status).toBe(429);
    expect(harness.sends).toEqual(slow === "a" ? ["Bearer access-a"] : ["Bearer access-a", "Bearer access-b"]);
  } finally { clock.mockRestore(); }
});

test.each(["text", "tool"])("an SSE %s item followed by failure is never replayed", async kind => {
  const harness = installHarness({ responseForSend(auth) {
    if (auth === "Bearer access-a") return modelDenial();
    const item = kind === "tool"
      ? { type: "function_call", id: "call-fixture", call_id: "call-fixture", name: "fixture", arguments: "{}" }
      : { type: "message", id: "message-fixture", role: "assistant", content: [{ type: "output_text", text: "fixture" }] };
    const events = [
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.failed", response: { id: "response-fixture", status: "failed",
        output: [item], error: { code: "usage_limit_reached", message: "fixture exhausted" } } },
    ];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } });
  } });
  await call();
  expect(harness.sends).toEqual(["Bearer access-a", "Bearer access-b"]);
});

test.each([
  '{"error":{"code":"usage_limit_reached","code":"organization_usage_limit_exceeded"}}',
  '{"code":"organization_usage_limit_exceeded","error":{"code":"usage_limit_reached"}}',
  '{"error":{"code":"usage_limit_reached"},"output":[{"type":"function_call"}]}',
  '{"error":{"code":"usage_limit_reached","output":[{"type":"function_call"}]}}',
  '{"error":{"code":"insufficient_quota"}}',
  '{"error":{"message":"usage_limit_reached"}}',
])("ambiguous quota evidence cannot authorize traversal (%s)", async body => {
  expect(await codexQuotaRotationScope(new Response(body, { status: 429 }))).not.toBe("account");
});

test("output inside the error envelope on B vetoes further traversal", async () => {
  const harness = installHarness({ responseForSend(auth) {
    if (auth === "Bearer access-a") return modelDenial();
    if (auth === "Bearer access-b") {
      return Response.json({
        error: { code: "usage_limit_reached", output: [{ type: "function_call", call_id: "fixture-call" }] },
      }, { status: 429 });
    }
  } });
  expect((await call()).status).toBe(429);
  expect(harness.sends).toEqual(["Bearer access-a", "Bearer access-b"]);
});

test("5xx-wrapped organization quota denial vetoes rotation while still recording the normalized quota cooldown", async () => {
  const harness = installHarness({ responseForSend: () => Response.json({
    error: { code: "organization_usage_limit_exceeded", message: "usage limit reached" },
  }, { status: 502 }) });
  expect((await call()).status).toBe(502);
  expect([...new Set(harness.sends)]).toEqual(["Bearer access-a"]);
  expect(getCodexQuotaHealthSnapshot("a", undefined)?.cooldownUntil).toBeGreaterThan(Date.now());
});

test("5xx-wrapped quota payloads with scoped errors or output are classified as non_account without authorizing traversal", async () => {
  expect(await codexQuotaRotationScope(
    Response.json({ error: { code: "organization_usage_limit_exceeded" } }, { status: 502 }),
    undefined,
    429,
  )).toBe("non_account");
  expect(await codexQuotaRotationScope(
    Response.json({ error: { code: "usage_limit_reached" }, output: [{ type: "function_call" }] }, { status: 502 }),
    undefined,
    429,
  )).toBe("non_account");
  expect(await codexQuotaRotationScope(
    Response.json({ error: { code: "usage_limit_reached" } }, { status: 502 }),
    undefined,
    429,
  )).toBeUndefined();
});

test("an unclassified first rate limit cannot open multi-account traversal", async () => {
  const harness = installHarness({ responseForSend(auth) {
    if (auth === "Bearer access-a") return Response.json({ error: { message: "retry later" } }, { status: 429 });
    if (auth === "Bearer access-b") return quotaDenial();
  } });
  await call();
  expect(harness.sends).toEqual(["Bearer access-a", "Bearer access-b"]);
});

test("proven-refusal permits refund unused sends and cannot exceed the shared total", () => {
  const budget = createRequestExecutionBudget({ ...CODEX_TEXT_GUARDED_BUDGET_POLICY, accountRejectionTraversal: true });
  const first = budget.reserveDispatch({ sendClass: "initial", targetKey: "fixture/model" });
  if (!first.allowed) throw new Error("initial fixture permit refused");
  expect(first.permit.use()).toBe(true);
  const unused = budget.reserveDispatch({ sendClass: "account-rejection", targetKey: "fixture/model" });
  if (!unused.allowed) throw new Error("fixture permit refused");
  unused.permit.release();
  expect(budget.used).toBe(1);
  for (let i = 0; i < 3; i++) {
    const next = budget.reserveDispatch({ sendClass: "account-rejection", targetKey: "fixture/model" });
    if (!next.allowed) throw new Error("bounded fixture permit refused");
    expect(next.permit.use()).toBe(true);
    next.permit.release();
  }
  expect(budget.used).toBe(4);
  expect(budget.reserveSpent).toBe(true);
  expect(budget.reserveDispatch({ sendClass: "account-rejection", targetKey: "fixture/model" }))
    .toEqual({ allowed: false, reason: "total-exhausted" });
});
