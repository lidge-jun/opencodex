import { setComboAgySessionPoolForTests } from "./combo-agy-registry-fixture";
import { expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { AUTO_COMPACTION_MANUAL_REQUIRED_CODE } from "../../src/server/responses/gpt-compaction-routing";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { createRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import { claimComboAgyLane, forgetComboAgyLane, isLaneSwitchedToAgy, lookupComboAgyLane, rememberComboAgyLane, retireComboAgyLane } from "../../src/task-delegation-combo/combo-agy-session-registry";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import { acquireSpendLedgerOwner } from "../../src/lib/spend-ledger-owner";
import { locally, executeComboAgyDelegationLocal, executeComboResponsesLocal, makeTempDir, makeFakePool, makeConfig, result, activeSession, blocked, setup, restoreFixture } from "./combo-acp-fixture";
import { getCombo } from "../../src/combos/types";
import { routeComboTargetModel } from "../../src/router";
import { tryComboAgyActiveFollowup } from "../../src/task-delegation-combo/combo-agy-delegation";

async function assertRetainedFollowupEffortPolicy() {
  const home = process.env.OPENCODEX_HOME;
  try {
    process.env.OPENCODEX_HOME = makeTempDir("ocx-effort-home-");
    for (const [mode, ladder, caller, union, expected] of [
      ["force", ["low", "high"], "low", false, "high"],
      ["fallback", ["low", "high"], "low", false, "low"],
      ["fallback", ["low", "high"], undefined, false, "high"],
      ["force", undefined, "low", false, "low"],
      ["fallback", ["low", "medium"], "high", true, "medium"],
      ["force", undefined, "low", true, undefined],
    ] as const) {
      const { ws, old, pool, calls } = setup();
      const config = makeConfig(ws, { combos: { mix: { strategy: "failover", targets: [{ provider: old.provider, model: old.model }], defaultEffort: "high", defaultEffortMode: mode, ...(union ? { capabilityPolicy: "union", reasoningEffortMode: "adaptive" } : {}) } } });
      config.providers[old.provider]!.reasoningEfforts = ladder ? [...ladder] : undefined;
      const combo = getCombo(config, "mix")!;
      const response = await locally(() => tryComboAgyActiveFollowup({
        req: new Request("http://localhost/v1/responses", { method: "POST" }),
        body: { metadata: { cwd: ws }, previous_response_id: old.lastResponseId, ...(caller ? { reasoning: { effort: caller } } : {}), input: "Continue" },
        comboId: "mix", combo, config, responseModel: "combo/mix", lane: old.lane, ownerPrincipal: "owner", pool,
        resolveTarget: target => ({ ...routeComboTargetModel(config, target), provider: config.providers[old.provider]! }),
      }));
      expect(response?.status).toBe(200);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.sessionId).toBe("old");
      expect({ mode, ladder, caller, union, effort: calls[0]?.reasoningEffort }).toEqual({ mode, ladder, caller, union, effort: expected });
    }
  } finally {
    if (home === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = home;
    restoreFixture();
  }
}

async function assertExplicitFollowupEffort() {
  try {
    const { ws, old, current, pool, calls } = setup();
    const outcome = await executeComboAgyDelegationLocal({
      req: new Request("http://localhost/v1/responses", { method: "POST" }),
      body: { metadata: { cwd: ws }, previous_response_id: old.lastResponseId, reasoning: { effort: "low" }, input: "Continue" },
      comboId: "mix", config: makeConfig(ws), pool, ownerPrincipal: "owner", lane: old.lane, activeSession: current(),
      target: old, targetRoute: { providerName: old.provider, modelId: old.model }, responseModel: "combo/mix",
    });
    expect(outcome.ok).toBe(true);
    expect(calls[0]?.reasoningEffort).toBe("low");
  } finally { restoreFixture(); }
}

async function assertCompletionDespiteCleanupFailure() {
  try {
    const { ws, old, pool } = setup();
    pool.closeSession = async () => { throw new Error("cleanup failed"); };
    const outcome = await executeComboAgyDelegationLocal({
      req: new Request("http://localhost/v1/responses", { method: "POST" }),
      body: { metadata: { cwd: ws }, input: "Write once" },
      comboId: "mix", config: makeConfig(ws), pool, ownerPrincipal: "owner",
      target: old, targetRoute: { providerName: old.provider, modelId: old.model }, responseModel: "combo/mix",
    });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(await outcome.response.text()).toContain("Write once");
  } finally { restoreFixture(); }
}

function assertARefusedFollowUpCompletesDeferredNativeRetirementAfterMinutes() {
  for (const minutes of [0, 31] as const) {
    try {
      const { pool } = makeFakePool(), reclaimed: string[] = [];
      pool.reclaimIdle = async id => { reclaimed.push(id); return true; }; setComboAgySessionPoolForTests(pool);
      const prior = { lane: "lane-deferred-retirement", comboId: "mix", provider: "antigravity-acp", model: "gemini-3.8-flash",
        delegationSessionId: "old", workspacePath: "C:/repo", ownerPrincipal: "owner", executionMode: "default" as const };
      rememberComboAgyLane(prior); const bound = lookupComboAgyLane(prior.lane, prior.comboId, prior.ownerPrincipal)!;
      const nativePrior = { ...bound }, release = claimComboAgyLane(prior.lane, prior.comboId, prior.ownerPrincipal, bound)!;
      retireComboAgyLane(nativePrior); expect(lookupComboAgyLane(prior.lane, prior.comboId, prior.ownerPrincipal)).toBe(bound); expect(reclaimed).toEqual([]);
      bound.updatedAt -= minutes * 60_000; release(false); expect(lookupComboAgyLane(prior.lane, prior.comboId, prior.ownerPrincipal)).toBeUndefined(); expect(reclaimed).toEqual(["old"]);
    } finally {
      restoreFixture();
    }
  }
}

async function assertImageOnlyInputIsRefusedBeforeACPDispatchButPreserved() {
  try {
    const content = [{ type: "input_image", image_url: "data:image/png;base64,AA==" }];
    const { ws, send, calls, current, reclaimed } = setup(content);
    for (const followup of [false, true]) {
      const response = await send(ws, undefined, followup);
      expect(response.status).toBe(409);
      expect((await response.json()).error.code).toBe("agy_switch_unsupported_input_image");
    }
    expect(calls).toHaveLength(0);
    expect(current()?.delegationSessionId).toBe("old");
    expect(reclaimed).toEqual([]);
    let forwarded: unknown;
    const gpt = await send(ws, async request => {
      forwarded = (await request.json()).input[0].content;
      return Response.json({ id: "resp_gpt" });
    });
    expect(gpt.status).toBe(200);
    expect(forwarded).toEqual(content);
  } finally {
    restoreFixture();
  }
}

async function assertChatTranslationPreservesAutomaticCompactionRefusalBeforeACPSelection() {
  try {
    const { ws, calls, old } = setup();
    const config = makeConfig(ws, { combos: { mix: { strategy: "failover", targets: [{ provider: old.provider, model: old.model }] } } });
    const send = (auto: boolean, messages = false) => locally(() => (messages ? handleClaudeMessages : handleChatCompletions)(
      new Request(messages ? "http://localhost/v1/messages" : "http://localhost/v1/chat/completions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "combo/mix", max_tokens: 64, messages: [{ role: "user", content: `<environment_context><cwd>${ws}</cwd></environment_context>` }, { role: "user", content: "Fix this" }],
        ...(auto && { client_metadata: { "x-codex-turn-metadata": JSON.stringify({ request_kind: "compaction", compaction: { trigger: "auto" } }) } }) }),
    }), config, { model: "combo/mix", provider: "combo" }));
    const owner = acquireSpendLedgerOwner();
    try {
      expect(await (await send(true)).json()).toMatchObject({ error: { code: AUTO_COMPACTION_MANUAL_REQUIRED_CODE } });
      expect(calls).toHaveLength(0);
      expect(await (await send(false)).json()).toMatchObject({ object: "chat.completion" });
      expect(await (await send(false, true)).json()).toMatchObject({ type: "message", role: "assistant" });
      expect(calls).toHaveLength(2);
    } finally { owner.release(); }
  } finally {
    restoreFixture();
  }
}

async function assertUnionImageDegradationCannotSilentlyDropTheImageForA() {
  try {
    const { ws, calls, old } = setup();
    const config = makeConfig(ws, { combos: { mix: {
      strategy: "failover", capabilityPolicy: "union", onUnservable: "degrade",
      targets: [{ provider: old.provider, model: old.model }],
    } } });
    config.providers[old.provider]!.inputModalities = ["text"];
    config.visionSidecar = { ...config.visionSidecar, enabled: false };
    const response = await executeComboResponsesLocal(
      new Request("http://localhost/v1/responses", { method: "POST" }),
      { model: "combo/mix", metadata: { cwd: ws }, input: [{ role: "user", content: [
        { type: "input_text", text: "Apply the pictured change" },
        { type: "input_image", image_url: "data:image/png;base64,AA==" },
      ] }] },
      "mix", config, { model: "combo/mix", provider: "combo" },
      { translatorBudget: createTranslatorBudget(), replayPrincipal: { clientPrincipalId: "owner" } },
      { handleResponses: () => { throw new Error("unexpected provider"); } } as never,
    );
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe("agy_switch_unsupported_input_image");
    expect(calls).toHaveLength(0);
  } finally {
    restoreFixture();
  }
}

async function assertUnwritableCompactionHistoryRefusesDispatchAndReleasesTheLaneClaim() {
  try {
    const { ws, current, calls, send } = setup();
    const home = process.env.OPENCODEX_HOME;
    const blocked = join(makeTempDir("ocx-blocked-home-"), "file");
    writeFileSync(blocked, "");
    try {
      process.env.OPENCODEX_HOME = blocked;
      let starts = 0;
      const budget = createRequestExecutionBudget(undefined, undefined, {
        charge: () => true, refund: () => {}, beforePhysicalSend: () => { starts++; return true; },
      });
      const denied = await send(ws, undefined, false, budget);
      expect(denied.status).toBe(503);
      expect(starts).toBe(0);
      expect(budget.used).toBe(0);
      expect((await denied.json()).error.code).toBe("agy_compaction_history_unavailable");
      expect(calls).toHaveLength(0);
      expect(current()?.delegationSessionId).toBe("old");
    } finally {
      if (home === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = home;
    }
    expect((await send(ws)).status).toBe(200);
  } finally {
    restoreFixture();
  }
}

async function assertBudgetRefusalPreservesExactlyThePriorAGYHistoryExisting() {
  for (const existing of [false, true] as const) {
    try {
      const { ws, send, old, calls } = setup();
      const home = process.env.OPENCODEX_HOME;
      try {
        if (!existing) process.env.OPENCODEX_HOME = makeTempDir("ocx-empty-history-");
        expect(isLaneSwitchedToAgy(old.lane, "owner")).toBe(existing);
        const budget = createRequestExecutionBudget(undefined, undefined, {
          charge: () => true, refund: () => {}, beforePhysicalSend: () => false,
        });
        expect((await send(ws, undefined, false, budget)).status).toBe(429);
        expect(budget.used).toBe(0);
        expect(calls).toHaveLength(0);
        expect(isLaneSwitchedToAgy(old.lane, "owner")).toBe(existing);
      } finally {
        if (home === undefined) delete process.env.OPENCODEX_HOME;
        else process.env.OPENCODEX_HOME = home;
      }
    } finally {
      restoreFixture();
    }
  }
}

async function assertLegacyBudgetLimitsAgyPrompts() {
  for (const followup of [true, false]) {
    try {
      const { ws, send, current, old, calls } = setup();
      const budget = { used: 3 };
      const denied = await send(ws, undefined, followup, budget);
      expect(denied.status).toBe(429);
      expect((await denied.json()).error.code).toBe("request_send_budget_exhausted");
      expect(budget.used).toBe(3);
      expect(calls).toHaveLength(0);
      expect(current()?.lastResponseId).toBe(old.lastResponseId);
      budget.used = 2;
      expect((await send(ws, undefined, followup, budget)).status).toBe(200);
      expect(budget.used).toBe(3);
      expect(calls).toHaveLength(1);
    } finally {
      restoreFixture();
    }
  }
}

async function assertTwoFreshPromptsCannotBothClaimAnUnboundLane() {
  try {
    const { ws, old, send, pool, calls, current } = setup();
    forgetComboAgyLane(old.lane, "mix", "owner");
    const run = pool.runTurn;
    pool.runTurn = async (req, options) => {
      const result = await run(req, options);
      if (calls.length === 1 && result.status === "completed") {
        expect((await send(ws)).status).toBe(409);
      }
      return result;
    };
    const response = await send(ws);
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(current()?.lastResponseId).toBe((await response.json()).id);
  } finally {
    restoreFixture();
  }
}

async function assertARefusedWorkspaceKeepsTheOldSessionAvailableToIts() {
  try {
    const { ws, send, current, calls, reclaimed } = setup();
    expect((await send(makeTempDir("ocx-denied-"))).status).toBe(403);
    expect(current()?.delegationSessionId).toBe("old");
    expect(reclaimed).toEqual([]);
    expect((await send(ws, undefined, true)).status).toBe(200);
    expect(calls[0]?.sessionId).toBe("old");
  } finally {
    restoreFixture();
  }
}

async function assertOrdinaryRoutingRefusalPreservesTheOldSession() {
  try {
    const { ws, send, current, reclaimed } = setup();
    expect((await send(ws, async () => new Response("denied", { status: 403 }))).status).toBe(403);
    expect(current()?.delegationSessionId).toBe("old");
    expect(reclaimed).toEqual([]);
  } finally {
    restoreFixture();
  }
}

async function assertOrdinaryRoutingRetiresTheOldSessionAfterASuccessfulReplacement() {
  try {
    const { ws, send, current, reclaimed } = setup();
    expect((await send(ws, async () => Response.json({ id: "resp_new" }))).status).toBe(200);
    expect(current()).toBeUndefined();
    expect(reclaimed).toEqual(["old"]);
  } finally {
    restoreFixture();
  }
}

async function assertFinalPromptRefusalLeavesTheReclaimedSessionBoundForCold() {
  try {
    const { ws, old, current, calls, reclaimed, pool, send } = setup();
    const outcome = await executeComboAgyDelegationLocal({
      req: new Request("http://localhost/v1/responses", { method: "POST" }),
      body: { metadata: { cwd: ws, task_boundary: "new" }, input: "New task: check" },
      comboId: "mix", config: makeConfig(ws), pool, ownerPrincipal: "owner", lane: old.lane, replacing: current(),
      target: old, targetRoute: { providerName: old.provider, modelId: old.model },
      responseModel: "combo/mix", sendRefusal: () => new Response(null, { status: 403 }),
    });
    expect(outcome).toMatchObject({ ok: false, status: 403 });
    expect(reclaimed).toEqual(["old"]);
    expect(current()?.delegationSessionId).toBe("old");
    expect(calls).toHaveLength(0);
    expect((await send(ws, undefined, true)).status).toBe(200);
    expect(calls[0]?.sessionId).toBe("old");
  } finally {
    restoreFixture();
  }
}

async function assertLateNativeSuccessPreservesANewerSameSessionContinuation() {
  try {
    const { ws, current, send, reclaimed } = setup();
    let latest = "";
    const response = await send(ws, async () => {
      const followup = await send(ws, undefined, true);
      expect(followup.status).toBe(200);
      latest = (await followup.json()).id;
      return Response.json({ id: "resp_new" });
    });
    expect(response.status).toBe(200);
    expect(current()?.lastResponseId).toBe(latest);
    expect(reclaimed).toEqual([]);
    expect((await send(ws, undefined, true, undefined, latest)).status).toBe(200);
  } finally {
    restoreFixture();
  }
}

async function assertAnOlderNativeCompletionCannotReclaimAFollowUpDuring() {
  try {
    const { ws, send, current, pool, reclaimed } = setup();
    const finish = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    const native = send(ws, async () => { started.resolve(); return finish.promise; });
    await started.promise;
    const run = pool.runTurn;
    pool.runTurn = async (request, options) => {
      finish.resolve(Response.json({ id: "resp_native" }));
      expect((await native).status).toBe(200);
      return run(request, options);
    };
    const response = await send(ws, undefined, true);
    expect(response.status).toBe(200);
    expect(current()?.lastResponseId).toBe((await response.json()).id);
    expect(reclaimed).toEqual([]);
  } finally {
    restoreFixture();
  }
}

async function assertANewerNativeReplacementRetiresARefreshFromAnEarlier() {
  try {
    const { ws, send, current, pool, reclaimed } = setup();
    const run = pool.runTurn;
    let native!: Promise<Response>;
    const finish = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    pool.runTurn = async (request, options) => {
      const result = await run(request, options);
      native = send(ws, async () => { started.resolve(); return finish.promise; });
      await started.promise;
      return result;
    };
    expect((await send(ws, undefined, true)).status).toBe(200);
    expect(current()?.delegationSessionId).toBe("old");
    finish.resolve(Response.json({ id: "resp_new" }));
    expect((await native).status).toBe(200);
    expect(current()).toBeUndefined();
    expect(reclaimed).toEqual(["old"]);
  } finally {
    restoreFixture();
  }
}

async function assertAStaleReplacementCannotReclaimASameSessionLaneFrom() {
  try {
    const { ws, old, current, pool, reclaimed, calls } = setup();
    const prior = current()!;
    rememberComboAgyLane({ ...prior, turn: undefined, lastResponseId: "resp_agy_updated" });
    const outcome = await executeComboAgyDelegationLocal({
      req: new Request("http://localhost/v1/responses", { method: "POST" }),
      body: { metadata: { cwd: ws, task_boundary: "new" }, input: "New task: check" },
      comboId: "mix", config: makeConfig(ws), pool, ownerPrincipal: "owner", lane: old.lane, replacing: prior,
      target: old, targetRoute: { providerName: old.provider, modelId: old.model }, responseModel: "combo/mix",
    });
    expect(outcome).toMatchObject({ ok: false, status: 409 });
    expect(current()?.delegationSessionId).toBe("old");
    expect(current()?.lastResponseId).toBe("resp_agy_updated");
    expect(reclaimed).toEqual([]);
    expect(calls).toHaveLength(0);
  } finally {
    restoreFixture();
  }
}

async function assertAStaleReplacementCannotClaimASameSessionRefreshDuring() {
  try {
    const { ws, old, current, send, pool, reclaimed, calls } = setup();
    const run = pool.runTurn;
    pool.runTurn = (req, options) => {
      rememberComboAgyLane({ ...old, lastResponseId: "resp_agy_updated" });
      return run(req, options);
    };
    const response = await send(ws);
    expect(response.status).toBe(409);
    expect(current()?.delegationSessionId).toBe("old");
    expect(current()?.lastResponseId).toBe("resp_agy_updated");
    expect(reclaimed).toEqual(["old"]);
    expect(calls).toHaveLength(0);
  } finally {
    restoreFixture();
  }
}

async function assertARefusedFollowUpRestoresItsTurnSoAPending() {
  try {
    const { ws, old, current, send, calls } = setup();
    const finish = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    const native = send(ws, async () => { started.resolve(); return finish.promise; });
    await started.promise;

    const home = process.env.OPENCODEX_HOME;
    const blocked = join(makeTempDir("ocx-blocked-home-"), "file");
    writeFileSync(blocked, "");
    try {
      process.env.OPENCODEX_HOME = blocked;
      const refused = await send(ws, undefined, true);
      expect(refused.status).toBe(503);
      expect(current()?.delegationSessionId).toBe("old");
      expect(calls).toHaveLength(0);
    } finally {
      if (home === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = home;
    }

    finish.resolve(Response.json({ id: "resp_native" }));
    expect((await native).status).toBe(200);
    expect(current()).toBeUndefined();
  } finally {
    restoreFixture();
  }
}

async function assertADifferentReplacementBeforePromptAdmissionBlocksAStaleNew() {
  try {
    const { ws, old, current, send, pool, calls } = setup();
    const run = pool.runTurn;
    pool.runTurn = (req, options) => {
      rememberComboAgyLane({ ...old, delegationSessionId: "other", lastResponseId: "resp_agy_other" });
      return run(req, options);
    };
    expect((await send(ws)).status).toBe(409);
    expect(current()?.delegationSessionId).toBe("other");
    expect(calls).toHaveLength(0);
  } finally {
    restoreFixture();
  }
}

async function assertAFinalRefusalAtTheIdleTTLPreservesTheSame() {
  try {
    const { ws, old, current, send, pool, calls } = setup();
    const activeSession = current()!;
    const outcome = await executeComboAgyDelegationLocal({
      req: new Request("http://localhost/v1/responses", { method: "POST" }),
      body: { metadata: { cwd: ws }, previous_response_id: old.lastResponseId, input: "Continue" },
      comboId: "mix", config: makeConfig(ws), pool, ownerPrincipal: "owner", lane: old.lane, activeSession,
      target: old, targetRoute: { providerName: old.provider, modelId: old.model }, responseModel: "combo/mix",
      sendRefusal: () => {
        activeSession.updatedAt -= 31 * 60_000;
        return new Response(null, { status: 403 });
      },
    });
    expect(outcome).toMatchObject({ ok: false, status: 403 });
    expect(current()?.lastResponseId).toBe(old.lastResponseId);
    expect(calls).toHaveLength(0);
    expect((await send(ws, undefined, true)).status).toBe(200);
    expect(calls[0]?.sessionId).toBe("old");
  } finally {
    restoreFixture();
  }
}

async function assertAnAdmittedFollowUpOutlivesTheOriginalIdleTTLAnd() {
  try {
    const { ws, old, current, send, pool } = setup();
    const run = pool.runTurn;
    pool.runTurn = async (req, options) => {
      const result = await run(req, options);
      lookupComboAgyLane(old.lane, old.comboId, old.ownerPrincipal, Date.now() + 31 * 60_000);
      return result;
    };
    const response = await send(ws, undefined, true);
    expect(response.status).toBe(200);
    expect(current()?.lastResponseId).toBe((await response.json()).id);
  } finally {
    restoreFixture();
  }
}

async function assertASlowACPFollowUpCannotOverwriteItsAdmittedReplacement() {
  try {
    const { ws, send, current, pool } = setup();
    const runTurn = pool.runTurn;
    pool.runTurn = async (request, options) => {
      const result = await runTurn(request, options);
      if (request.sessionId === "old") {
        expect((await send(ws)).status).toBe(200);
        expect(current()?.delegationSessionId).toBe("sess-agy-1");
      }
      return result;
    };
    const late = await send(ws, undefined, true);
    expect(late.status).toBe(200);
    expect((await late.json()).metadata?.agy_continuation).toBe("unavailable");
    expect(current()?.delegationSessionId).toBe("sess-agy-1");
  } finally {
    restoreFixture();
  }
}

async function assertLateCompletionNeverRetiresANewerBinding() {
  try {
    const { ws, old, send, current } = setup();
    const response = await send(ws, async () => {
      rememberComboAgyLane({ ...old, delegationSessionId: "newer", lastResponseId: "resp_agy_newer" });
      return Response.json({ id: "resp_new" });
    });
    expect(response.status).toBe(200);
    expect(current()?.delegationSessionId).toBe("newer");
  } finally {
    restoreFixture();
  }
}

export async function assertAcpBindingRaces() {
  await assertRetainedFollowupEffortPolicy();
  await assertExplicitFollowupEffort();
  await assertCompletionDespiteCleanupFailure();
  assertARefusedFollowUpCompletesDeferredNativeRetirementAfterMinutes();
  await assertImageOnlyInputIsRefusedBeforeACPDispatchButPreserved();
  await assertChatTranslationPreservesAutomaticCompactionRefusalBeforeACPSelection();
  await assertUnionImageDegradationCannotSilentlyDropTheImageForA();
  await assertUnwritableCompactionHistoryRefusesDispatchAndReleasesTheLaneClaim();
  await assertBudgetRefusalPreservesExactlyThePriorAGYHistoryExisting();
  await assertLegacyBudgetLimitsAgyPrompts();
  await assertTwoFreshPromptsCannotBothClaimAnUnboundLane();
  await assertARefusedWorkspaceKeepsTheOldSessionAvailableToIts();
  await assertOrdinaryRoutingRefusalPreservesTheOldSession();
  await assertOrdinaryRoutingRetiresTheOldSessionAfterASuccessfulReplacement();
  await assertFinalPromptRefusalLeavesTheReclaimedSessionBoundForCold();
  await assertLateNativeSuccessPreservesANewerSameSessionContinuation();
  await assertAnOlderNativeCompletionCannotReclaimAFollowUpDuring();
  await assertANewerNativeReplacementRetiresARefreshFromAnEarlier();
  await assertAStaleReplacementCannotReclaimASameSessionLaneFrom();
  await assertAStaleReplacementCannotClaimASameSessionRefreshDuring();
  await assertARefusedFollowUpRestoresItsTurnSoAPending();
  await assertADifferentReplacementBeforePromptAdmissionBlocksAStaleNew();
  await assertAFinalRefusalAtTheIdleTTLPreservesTheSame();
  await assertAnAdmittedFollowUpOutlivesTheOriginalIdleTTLAnd();
  await assertASlowACPFollowUpCannotOverwriteItsAdmittedReplacement();
  await assertLateCompletionNeverRetiresANewerBinding();
}
