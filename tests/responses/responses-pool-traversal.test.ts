import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beginCodexAccountGenerationLiveCheck, readCodexAccountRecord, saveCodexAccountCredential } from "../../src/codex/account-store";
import { setObservedDenialGenerationCheck } from "../../src/codex/observed-model-denials";
import { clearAccountQuota, updateAccountQuota } from "../../src/codex/quota";
import { clearCodexUpstreamHealth, clearThreadAccountMap, getCodexQuotaHealthSnapshot, recordCodexUpstreamOutcome } from "../../src/codex/routing";
import { clearPoolRotationState } from "../../src/codex/pool-rotation";
import { recordCodexModelDenialEvidence, resetCodexModelEntitlementCacheForTests } from "../../src/codex/model-entitlements";
import { markResponseNonReplayable } from "../../src/lib/upstream-retry";
import { setAccountHealth } from "../../src/codex/routing/health-store";
import { createRequestExecutionBudget, CODEX_TEXT_GUARDED_BUDGET_POLICY } from "../../src/lib/request-execution-budget";
import { createSpendReservationLedger, DEFAULT_SPEND_RESERVATION_POLICY, parseSpendJournalRecord } from "../../src/lib/spend-reservation-ledger";
import { createRequestSpendTracker } from "../../src/server/responses/request-spend";
import { codexQuotaRotationScope } from "../../src/codex/quota-rejection";
import { handleResponses } from "../../src/server/responses";
import { clearResponseStateForTests } from "../../src/responses/state";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig } from "../../src/types";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { installHarness, restorePool401Fetch } from "../helpers/pool-401-fetch";
import { removeTreeWithRetry } from "../helpers/remove-tree";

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

afterEach(() => {
  release();
  restorePool401Fetch();
  clearResponseStateForTests();
  clearThreadAccountMap();
  clearCodexUpstreamHealth();
  clearAccountQuota();
  clearPoolRotationState();
  resetCodexModelEntitlementCacheForTests();
  if (previousOcxHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousOcxHome;
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  removeTreeWithRetry(home);
});

function config(): OcxConfig {
  return { defaultProvider: "openai", activeCodexAccountId: "a", autoSwitchThreshold: 80,
    upstreamFailoverThreshold: 3, providers: { openai: { adapter: "openai-responses",
      baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward",
      codexAccountMode: "pool", upstreamWebsocket: false } },
    codexAccounts: ["a", "b", "c"].map(id => ({ id, email: "", isMain: false })),
    codexAccountNamespaces: { fixture: "a" },
  } as OcxConfig;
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
  recordCodexUpstreamOutcome(cfg, "b", 429, { modelId: model, retryAfterMs: 60_000 });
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
    { model, provider: "openai", spendInputEstimateTokens: 100, spendOutputCeilingTokens: 400 },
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

test("the traversal deadline stops a later send", async () => {
  const originalNow = Date.now;
  const clock = spyOn(Date, "now").mockImplementation(() => originalNow());
  const harness = installHarness({ responseForSend(auth) {
    if (auth === "Bearer access-a") return modelDenial();
    if (auth === "Bearer access-b") {
      clock.mockImplementation(() => originalNow() + 31_000);
      return quotaDenial();
    }
  } });
  try {
    expect((await call()).status).toBe(429);
    expect(harness.sends).toEqual(["Bearer access-a", "Bearer access-b"]);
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
  expect(getCodexQuotaHealthSnapshot("a")?.cooldownUntil).toBeGreaterThan(Date.now());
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
