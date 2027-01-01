import { setComboAgySessionPoolForTests } from "./combo-agy-registry-fixture";
import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expandPreviousResponseInput } from "../../src/responses/state";
import { responseReplayOwnerKey } from "../../src/responses/state/replay-owner";
import { validateConfigCandidate } from "../../src/config/diagnostics";
import { jevDecisionModelOptions } from "../../gui/src/jev-decision-service";
import { getCombo } from "../../src/combos";
import { routeConcreteModel } from "../../src/router";
import { sessionLaneIdFromRequest } from "../../src/server/request-log-conversation";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { createRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import { executeComboAgyDelegation, isDecisionModelQuotaExhausted, resolveComboJevDecisionSafe, tryComboAgyActiveFollowup } from "../../src/task-delegation-combo/combo-agy-delegation";
import { authorizeComboAgyWorkspaceAndSession } from "../../src/task-delegation-combo/combo-agy-session-auth";
import { classifyAgyLaneContinuation, extractRequestedWorkspaceCwd } from "../../src/task-delegation-combo/combo-agy-handoff";
import { forgetComboAgyLane, lookupComboAgyLane, rememberComboAgyLane } from "../../src/task-delegation-combo/combo-agy-session-registry";
import type { RequestLogContext } from "../../src/server/request-log";
import { runWithRequestPeer } from "../../src/lib/request-peer-scope";
import { createComboKeyScope } from "../../src/server/responses/combo-key-scope";
import { executeComboAgyDelegationLocal, executeComboResponsesLocal, makeTempDir, makeFakePool, makeConfig, result, developer, restoreFixture } from "./combo-acp-fixture";

async function assertRejectsRemoteDelegationWithoutAnAuthenticatedPrincipalBeforeACPDispatch() {
  try {
    const { pool, calls } = makeFakePool();
    const outcome = await runWithRequestPeer({ local: false }, () => executeComboAgyDelegation({
      req: new Request("https://example.invalid/v1/responses", { method: "POST" }),
      body: { input: [{ role: "user", content: "do task" }] },
      comboId: "mix", config: makeConfig("repo"), pool, ownerPrincipal: "anonymous", lane: undefined,
      target: { provider: "antigravity-acp", model: "gemini-3.8-flash" },
      targetRoute: { providerName: "antigravity-acp", modelId: "gemini-3.8-flash" },
      responseModel: "combo/mix",
    }));
    expect(outcome).toMatchObject({ ok: false, status: 403, errorCode: "agy_acp_local_only" });
    expect(calls).toHaveLength(0);
  } finally {
    restoreFixture();
  }
}

async function assertADelegatedPromptConsumesExactlyOneBudgetReservationAndA() {
  try {
    const root = makeTempDir("ocx-agy-budget-");
    const ws = join(root, "workspace"), configDir = join(root, "config");
    mkdirSync(ws); mkdirSync(configDir);
    const { pool, calls } = makeFakePool();
    const budget = createRequestExecutionBudget({ maxTotalModelSends: 1, baseSendAllowance: 1, finalRecoveryAllowance: 0, maxAlternateTargetSends: 0, maxTargetTransitions: 0 });
    let refused = true;
    const dispatch = (dispatchPermit?: Parameters<typeof executeComboAgyDelegation>[0]["dispatchPermit"]) => executeComboAgyDelegationLocal({
      req: new Request("http://localhost/v1/responses", { method: "POST" }), body: { metadata: { cwd: ws }, input: [{ role: "user", content: "do task" }] },
      comboId: "mix", config: makeConfig(ws), pool, configDir, ownerPrincipal: "owner", lane: undefined,
      target: { provider: "antigravity-acp", model: "gemini-3.8-flash" }, targetRoute: { providerName: "antigravity-acp", modelId: "gemini-3.8-flash" },
      responseModel: "combo/mix", sendBudget: budget, dispatchPermit, sendRefusal: () => refused ? new Response(null, { status: 403 }) : undefined,
    });
    expect(await dispatch()).toMatchObject({ ok: false, status: 403, retryable: false });
    expect(budget.used).toBe(0);
    expect(calls).toHaveLength(0);
    refused = false;
    const reserved = budget.reserveDispatch({ sendClass: "initial", targetKey: "antigravity-acp/gemini-3.8-flash" });
    if (!reserved.allowed) throw new Error("expected an initial reservation");
    expect(await dispatch(reserved.permit)).toMatchObject({ ok: true });
    expect(budget.used).toBe(1);
    expect(calls).toHaveLength(1);
    expect(await dispatch()).toMatchObject({ ok: false, status: 429, retryable: false });
    expect(calls).toHaveLength(1);
  } finally {
    restoreFixture();
  }
}

function assertRemovalBetweenAdmissionAndGateCreationBlocksTheSend() {
  try {
    const cfg = makeConfig(makeTempDir("ocx-admit-"), {
      apiKeys: [{ id: "fixture", name: "fixture", key: "ocx_data_" + "a".repeat(40), createdAt: "2026-01-01T00:00:00.000Z" }],
    });
    const gate = createComboKeyScope(cfg, { ...cfg, apiKeys: [] }, {
      admission: { kind: "configured", keyId: "fixture", source: "dedicated" },
    });
    expect(gate.keyRemoved()).toBe(true);
  } finally {
    restoreFixture();
  }
}

async function assertReportsFirstOutputOncePerNewAndRetainedAGYTurn() {
  try {
    const ws = makeTempDir("ocx-agy-first-output-");
    const cfg = makeConfig(ws, {
      combos: { mix: { strategy: "failover", targets: [{ provider: "antigravity-acp", model: "gemini-3.8-flash" }] } },
    });
    setComboAgySessionPoolForTests(makeFakePool().pool);
    let outputs = 0;
    let previous_response_id: string | undefined;
    for (const task of ["initial task", "continue"]) {
      const response = await executeComboResponsesLocal(
        new Request("http://localhost/v1/responses", { method: "POST", headers: { "session-id": "first-output" } }),
        { model: "combo/mix", metadata: { cwd: ws }, input: [{ role: "user", content: task }], previous_response_id },
        "mix", cfg, { model: "combo/mix", provider: "combo" },
        { translatorBudget: createTranslatorBudget(), replayPrincipal: { clientPrincipalId: "owner" }, onFirstOutput: () => { outputs++; } },
        { handleResponses: async () => new Response("unexpected", { status: 500 }) } as never,
      );
      expect(response.status).toBe(200);
      expect(outputs).toBe(previous_response_id ? 2 : 1);
      previous_response_id = (await response.json() as { id: string }).id;
    }
  } finally {
    restoreFixture();
  }
}

async function assertLiveKeyRemovalRefusesAGYBeforePromptingActiveFollowUp() {
  for (const reuse of [false, true] as const) {
    try {
      const ws = makeTempDir("ocx-agy-admission-");
      const cfg = makeConfig(ws, {
        combos: { mix: { strategy: "failover", targets: [{ provider: "antigravity-acp", model: "gemini-3.8-flash" }] } },
        apiKeys: [{ id: "fixture", name: "fixture", key: "ocx_data_" + "a".repeat(40), createdAt: "2026-01-01T00:00:00.000Z" }],
      });
      let removeKey = !reuse;
      const { pool, calls } = makeFakePool({ beforePrompt: () => { if (removeKey) cfg.apiKeys = []; } });
      setComboAgySessionPoolForTests(pool);
      const headers = { "session-id": "agy-live-scope-fixture" };
      const dispatch = (input: unknown[], previous_response_id?: string) => executeComboResponsesLocal(
        new Request("http://localhost/v1/responses", { method: "POST", headers }),
        { model: "combo/mix", metadata: { cwd: ws }, input, previous_response_id }, "mix", cfg, { model: "combo/mix", provider: "combo" },
        { translatorBudget: createTranslatorBudget(), admission: { kind: "configured", keyId: "fixture", source: "dedicated" }, replayPrincipal: { clientPrincipalId: "owner" } },
        { handleResponses: async () => new Response("unexpected", { status: 500 }) } as never,
      );
      const input = [{ role: "user", content: "initial task" }];
      let previousResponseId: string | undefined;
      if (reuse) {
        const first = await dispatch(input);
        expect(first.status).toBe(200);
        previousResponseId = (await first.json() as { id: string }).id;
        removeKey = true;
      }
      const denied = await dispatch(reuse ? [...input, { role: "assistant", content: "done" }, { role: "user", content: "continue" }] : input, previousResponseId);
      expect(denied.status).toBe(403);
      expect(calls).toHaveLength(reuse ? 1 : 0);
    } finally {
      restoreFixture();
    }
  }
}

function assertSelectsTheLatestEnvironmentCwdInAForkedOrResumed() {
  try {
    const oldCwd = "C:\\Users\\developer";
    const currentCwd = "C:\\Users\\developer\\Desktop\\코딩";
    const body = {
      instructions: `<environment_context><cwd>${oldCwd}</cwd></environment_context>`,
      input: [
        { role: "user", content: [{ type: "input_text", text: `<environment_context><cwd>${oldCwd}</cwd></environment_context>` }] },
        { role: "user", content: [{ type: "input_text", text: `<environment_context><cwd>${currentCwd}</cwd><workspace_roots><root>${currentCwd}</root></workspace_roots></environment_context>` }] },
        { role: "assistant", content: [{ type: "output_text", text: `<environment_context><cwd>${oldCwd}</cwd></environment_context>` }] },
        { type: "function_call_output", output: `<environment_context><cwd>${oldCwd}</cwd></environment_context>` },
        { role: "user", content: "Continue the task." },
      ],
    };
    expect(extractRequestedWorkspaceCwd(body, new Headers())).toEqual({ cwd: currentCwd });
    expect(extractRequestedWorkspaceCwd(body, new Headers({ "x-codex-cwd": oldCwd }))).toEqual({ cwd: oldCwd });
    expect(extractRequestedWorkspaceCwd({ ...body, metadata: { cwd: currentCwd, executionMode: "plan" } }, new Headers({ "x-codex-cwd": oldCwd }))).toEqual({ cwd: currentCwd, executionMode: "plan" });
  } finally {
    restoreFixture();
  }
}

function assertIgnoresEnvironmentTagsQuotedByTheUserOrReturnedBy() {
  try {
    const currentCwd = "C:\\Users\\developer\\Desktop\\코딩";
    const quotedCwd = "C:\\Users\\developer\\quoted";
    const toolCwd = "C:\\Users\\developer\\tool-output";
    const actualContext = `<environment_context><cwd>${currentCwd}</cwd><workspace_roots><root>${currentCwd}</root></workspace_roots></environment_context>`;
    const quotedContext = `<environment_context><cwd>${quotedCwd}</cwd><workspace_roots><root>${quotedCwd}</root></workspace_roots></environment_context>`;
    const body = {
      input: [
        { role: "user", content: [{ type: "input_text", text: actualContext }] },
        { role: "user", content: [{ type: "input_text", text: `Please inspect this quote: "${quotedContext}"` }] },
        { role: "user", content: "\x60\x60\x60xml\n" + quotedContext + "\n\x60\x60\x60" },
        { type: "function_call_output", output: `<environment_context><cwd>${toolCwd}</cwd><workspace_roots><root>${toolCwd}</root></workspace_roots></environment_context>` },
        { role: "user", content: "Continue." },
      ],
    };
    expect(extractRequestedWorkspaceCwd(body, new Headers())).toEqual({ cwd: currentCwd });
    expect(extractRequestedWorkspaceCwd({ input: [{ role: "user", content: `<environment_context><cwd>${currentCwd}</cwd></environment_context>` }] }, new Headers())).toEqual({ cwd: currentCwd });
  } finally {
    restoreFixture();
  }
}

async function assertAuthorizesOnlyTheCurrentEnvironmentCwdAndNeverRetriesA() {
  try {
    const root = makeTempDir("ocx-cagy-current-cwd-");
    const allowed = join(root, "work");
    const configDir = join(root, "ocx-home");
    const outside = makeTempDir("ocx-cagy-outside-");
    mkdirSync(allowed, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const env = (cwd: string) => ({ role: "user", content: `<environment_context><cwd>${cwd}</cwd><workspace_roots><root>${cwd}</root></workspace_roots></environment_context>` });
    const authorize = (previous: string, current: string) => authorizeComboAgyWorkspaceAndSession({
      config: makeConfig(allowed),
      body: { input: [env(previous), env(current)] },
      headers: new Headers(),
      ownerPrincipal: "u1",
      configDir,
    });
    expect((await authorize(root, allowed)).ok).toBe(true);
    const protectedPath = await authorize(allowed, root);
    expect(protectedPath.ok).toBe(false);
    const unauthorized = await authorize(allowed, outside);
    expect(unauthorized.ok).toBe(false);
    if (!unauthorized.ok) expect(unauthorized.code).toBe("workspace_not_authorized");
  } finally {
    restoreFixture();
  }
}

function assertAllowsAntigravityAcpAsComboTargetAcrossAll6Strategies() {
  try {
    const root = makeTempDir("ocx-cagy-cfg-");
    const ws = join(root, "repo");
    mkdirSync(ws, { recursive: true });
    for (const strategy of ["failover", "round-robin", "random", "least-used", "reset-window", "jev"] as const) {
      const cfg = makeConfig(ws, {
        combos: {
          mix: {
            strategy,
            targets: [
              { provider: "antigravity-acp", model: "gemini-3.8-flash" },
              { provider: "openai", model: "gpt-6.1-sol" },
            ],
          },
        },
      });
      expect(validateConfigCandidate(cfg).ok).toBe(true);
    }

    const decisionOptions = jevDecisionModelOptions(
      [
        { provider: "openai", id: "gpt-6.1-sol" },
        { provider: "antigravity-acp", id: "gemini-3.8-flash" },
        { provider: "mistral-vibe-acp", id: "devstral-small" },
      ],
      [
        { name: "openai", adapter: "openai-responses" },
        { name: "antigravity-acp", adapter: "agy-acp" },
        { name: "mistral-vibe-acp", adapter: "vibe-acp" },
      ],
      [],
    );
    expect(decisionOptions).toContain("openai/gpt-6.1-sol");
    expect(decisionOptions).not.toContain("antigravity-acp/gemini-3.8-flash");
    expect(decisionOptions).not.toContain("mistral-vibe-acp/devstral-small");
  } finally {
    restoreFixture();
  }
}

async function assertAnExplicitResponsesWireOverrideDoesNotLaunchAnACP() {
  try {
    const ws = makeTempDir("ocx-wire-");
    const { pool, calls } = makeFakePool();
    setComboAgySessionPoolForTests(pool);
    const cfg = makeConfig(ws, { combos: { mix: { strategy: "failover", targets: [
      { provider: "antigravity-acp", model: "gemini-3.8-flash" },
    ] } } });
    cfg.providers["antigravity-acp"]!.modelAdapters = { "gemini-3.8-flash": "openai-responses" };
    let ordinary = 0;
    const result = await executeComboResponsesLocal(
      new Request("http://localhost/v1/responses", { method: "POST" }),
      { model: "combo/mix", input: "inspect", metadata: { cwd: ws } },
      "mix", cfg, { model: "combo/mix", provider: "combo" },
      { translatorBudget: createTranslatorBudget(), replayPrincipal: { clientPrincipalId: "owner" } },
      { handleResponses: async () => { ordinary++; return Response.json({ id: "resp_wire" }); } } as never,
    );
    expect(result.status).toBe(200);
    expect(ordinary).toBe(1);
    expect(calls).toHaveLength(0);
  } finally {
    restoreFixture();
  }
}

async function assertPreservesAll6ComboStrategiesWithAGYFirstAndNever() {
  try {
    const root = makeTempDir("ocx-cagy-strat-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const { pool, calls } = makeFakePool();
    setComboAgySessionPoolForTests(pool);
    let rawProxyCalls = 0;
    const completedModels: string[] = [];

    for (const strategy of ["failover", "round-robin", "random", "least-used", "reset-window", "jev"] as const) {
      const cfg = makeConfig(ws, {
        combos: {
          mix: {
            strategy,
            targets: [
              { provider: "antigravity-acp", model: "gemini-3.8-flash" },
              ...(strategy === "round-robin" || strategy === "random" || strategy === "least-used" || strategy === "reset-window"
                ? [{ provider: "antigravity-acp", model: "gemini-4-neon" }]
                : [{ provider: "openai", model: "gpt-6.1-sol" }]),
            ],
          },
        },
      });
      const rounds = strategy === "round-robin" ? 2 : 1;
      const strategyModels: string[] = [];
      for (let round = 0; round < rounds; round += 1) {
        const req = new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json", "session-id": `lane-${strategy}-${round}` },
        });
        const body = {
          model: "combo/mix",
          stream: true,
          metadata: { cwd: ws },
          input: [{ role: "user", content: `Run task for ${strategy}` }],
        };
        const logCtx: RequestLogContext = { model: "combo/mix", provider: "combo" };
        const res = await executeComboResponsesLocal(req, body, "mix", cfg, logCtx, {
          translatorBudget: createTranslatorBudget(),
          replayPrincipal: { clientPrincipalId: "user-1" },
          onResponseComplete: model => completedModels.push(model),
        }, {
          handleResponses: async () => {
            rawProxyCalls += 1;
            return new Response("should-not-hit-raw-proxy", { status: 500 });
          },
        } as never);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("text/event-stream");
        expect(logCtx).toMatchObject({ provider: "combo", comboTarget: { provider: "antigravity-acp" } });
        expect(logCtx.resolvedModel).toBe(calls.at(-1)?.model);
        const sseText = await res.text();
        expect(sseText).toContain("event: response.output_text.delta");
        expect(sseText).toContain("event: response.completed");
        strategyModels.push(calls.at(-1)!.model!);
      }
      if (strategy === "round-robin") expect(strategyModels[0]).not.toBe(strategyModels[1]);
    }
    expect(rawProxyCalls).toBe(0);
    expect(calls.length).toBe(7);
    expect(completedModels).toHaveLength(7);
    expect(completedModels.every(model => model === "gemini-3.8-flash" || model === "gemini-4-neon")).toBe(true);
  } finally {
    restoreFixture();
  }
}

async function assertAGYReceivesTheComboNormalizedReasoningEffort() {
  try {
    const root = makeTempDir("ocx-cagy-effort-");
    const ws = join(root, "repo");
    mkdirSync(ws, { recursive: true });
    const { pool, calls } = makeFakePool();
    setComboAgySessionPoolForTests(pool);

    for (const [mode, expected] of [["fallback", "low"], ["force", "high"], [undefined, "high"], ["none", undefined]] as const) {
      const cfg = makeConfig(ws, {
        providers: {
          ...makeConfig(ws).providers,
          "antigravity-acp": {
            ...makeConfig(ws).providers["antigravity-acp"],
            reasoningEfforts: ["low", "high"],
          },
        },
        combos: {
          mix: {
            strategy: "failover",
            defaultEffort: mode === "fallback" || mode === "force" ? "high" : undefined,
            defaultEffortMode: mode === "fallback" || mode === "force" ? mode : undefined,
            targets: [{ provider: "antigravity-acp", model: "gemini-3.8-flash" }],
          },
        },
      });
      const res = await executeComboResponsesLocal(
        new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json", "session-id": `lane-effort-${mode}` },
        }),
        { model: "combo/mix", metadata: { cwd: ws }, reasoning: { effort: mode === "none" ? "none" : mode ? "low" : "high" },
          input: [{ role: "user", content: `Check ${mode} effort` }] },
        "mix",
        cfg,
        { model: "combo/mix", provider: "combo" },
        { translatorBudget: createTranslatorBudget(), replayPrincipal: { clientPrincipalId: "user-1" } },
        { handleResponses: async () => new Response("unexpected raw proxy", { status: 500 }) } as never,
      );
      expect(res.status).toBe(200);
      expect(calls.at(-1)?.reasoningEffort).toBe(expected);
    }
  } finally {
    restoreFixture();
  }
}

async function assertJEVDecisionSkipsExhaustedGPTDecisionModelWithZeroExtraGPT() {
  try {
    const root = makeTempDir("ocx-cagy-jev-");
    const ws = join(root, "repo");
    mkdirSync(ws, { recursive: true });
    let invokeModelCalls = 0;
    let independentProviderUsed: string | undefined;

    const cfg = makeConfig(ws, {
      providers: {
        ...makeConfig(ws).providers,
        jev: {
          adapter: "jev-decision",
          baseUrl: "https://api.typesafe.ai/v1",
          apiKey: "ts-test-key",
        },
      },
    });

    const decision = await resolveComboJevDecisionSafe({
      combo: { decisionModel: "openai/gpt-6.1-sol" },
      config: cfg,
      body: { input: "Refactor module" },
      candidates: [
        { key: "antigravity-acp/gemini-3.8-flash", provider: "antigravity-acp", model: "gemini-3.8-flash", reasoningEfforts: ["low", "medium"] },
      ],
      fallback: { targetKey: "antigravity-acp/gemini-3.8-flash", effort: "medium" },
      isDecisionModelExhausted: () => true,
      invokeModel: async () => {
        invokeModelCalls += 1;
        return { text: "{}" };
      },
      resolveDecision: async opts => {
        independentProviderUsed = opts.decisionProvider;
        return {
          backend: "typesafe",
          targetKey: "antigravity-acp/gemini-3.8-flash",
          effort: "low",
          gate: "apply",
          latencyMs: 5,
        };
      },
    });

    expect(invokeModelCalls).toBe(0);
    expect(independentProviderUsed).toBe("jev");
    expect(decision.backend).toBe("typesafe");
    expect(decision.gate).toBe("apply");

    // When no independent JEV backend exists, fails open deterministically with zero GPT calls.
    const noJevCfg = makeConfig(ws);
    const fallbackDecision = await resolveComboJevDecisionSafe({
      combo: { decisionModel: "openai/gpt-6.1-sol" },
      config: noJevCfg,
      body: { input: "Refactor module" },
      candidates: [
        { key: "antigravity-acp/gemini-3.8-flash", provider: "antigravity-acp", model: "gemini-3.8-flash", reasoningEfforts: ["medium"] },
      ],
      fallback: { targetKey: "antigravity-acp/gemini-3.8-flash", effort: "medium" },
      isDecisionModelExhausted: () => true,
      invokeModel: async () => {
        invokeModelCalls += 1;
        return { text: "{}" };
      },
    });
    expect(invokeModelCalls).toBe(0);
    expect(fallbackDecision.targetKey).toBe("antigravity-acp/gemini-3.8-flash");
    expect(fallbackDecision.gate).toBe("http");
  } finally {
    restoreFixture();
  }
}

async function assertJEVDecisionTreatsAnExhaustedTargetInANonJEV() {
  try {
    const root = makeTempDir("ocx-cagy-combo-decision-quota-");
    const ws = join(root, "repo");
    mkdirSync(ws, { recursive: true });
    const cfg = makeConfig(ws, {
      combos: {
        decider: {
          strategy: "failover",
          targets: [{ provider: "openai", model: "gpt-6.1-sol" }],
        },
      },
    });
    let invokeModelCalls = 0;
    const decision = await resolveComboJevDecisionSafe({
      combo: { decisionModel: "combo/decider" },
      config: cfg,
      body: { input: "Select a target" },
      candidates: [
        { key: "antigravity-acp/gemini-3.8-flash", provider: "antigravity-acp", model: "gemini-3.8-flash", reasoningEfforts: ["medium"] },
      ],
      fallback: { targetKey: "antigravity-acp/gemini-3.8-flash", effort: "medium" },
      isDecisionModelExhausted: (config, model, now) => isDecisionModelQuotaExhausted(config, model, now, {
        isDestinationQuotaExhausted: (_config, target) => target.provider === "openai" && target.model === "gpt-6.1-sol",
      }),
      invokeModel: async () => {
        invokeModelCalls += 1;
        return { text: "{}" };
      },
    });

    expect(invokeModelCalls).toBe(0);
    expect(decision.targetKey).toBe("antigravity-acp/gemini-3.8-flash");
    expect(decision.gate).toBe("http");
  } finally {
    restoreFixture();
  }
}

async function assertSameTaskFollowUpReusesBoundAGYSessionWhileNew() {
  try {
    const root = makeTempDir("ocx-cagy-reuse-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const { pool, calls } = makeFakePool();
    setComboAgySessionPoolForTests(pool);
    const cfg = makeConfig(ws, {
      combos: {
        mix: {
          strategy: "failover",
          targets: [{ provider: "antigravity-acp", model: "gemini-3.8-flash" }],
        },
      },
    });

    const laneHeaders = { "content-type": "application/json", "session-id": "lane-reuse", "thread-id": "thread-reuse" };
    const first = await executeComboResponsesLocal(
      new Request("http://localhost/v1/responses", { method: "POST", headers: laneHeaders }),
      { model: "combo/mix", metadata: { cwd: ws, executionMode: "default" }, input: [{ role: "user", content: "Initial task" }] },
      "mix",
      cfg,
      { model: "combo/mix", provider: "combo" },
      { translatorBudget: createTranslatorBudget(), plaintextV2Decision: true, replayPrincipal: { clientPrincipalId: "owner-1" } },
      { handleResponses: async () => new Response("never", { status: 500 }) } as never,
    );
    expect(first.status).toBe(200);
    const firstJson = await first.json() as { id: string };
    expect(calls[0]?.sessionId).toBeUndefined();

    const followLog: RequestLogContext = { model: "combo/mix", provider: "combo" };
    const followUp = await executeComboResponsesLocal(
      new Request("http://localhost/v1/responses", { method: "POST", headers: laneHeaders }),
      {
        model: "combo/mix",
        metadata: { cwd: ws },
        previous_response_id: firstJson.id,
        input: [
          { role: "user", content: "Initial task" },
          { role: "assistant", content: "Done initial part." },
          { role: "user", content: "Now add tests" },
        ],
      },
      "mix",
      cfg,
      followLog,
      { translatorBudget: createTranslatorBudget(), plaintextV2Decision: true, replayPrincipal: { clientPrincipalId: "owner-1" } },
      { handleResponses: async () => new Response("never", { status: 500 }) } as never,
    );
    expect(followUp.status).toBe(200);
    expect(followLog.attempts).toHaveLength(1);
    expect(followLog.activeAttempt?.adapter).toBe("agy-acp");
    expect(followLog.usage).toMatchObject({ inputTokens: 10, outputTokens: 5 });
    expect(calls[1]?.sessionId).toBe("sess-agy-1");
    expect(calls[1]?.mode).toBe("default");
    expect(calls[1]?.reasoningEffort).toBeUndefined();
    // Only the single new instruction is sent; no full history replay.
    expect(calls[1]?.task).toBe("Now add tests");

    const followJson = await followUp.clone().json() as { id: string; output: unknown[] };
    const replay = (principal: string) => expandPreviousResponseInput(
      { previous_response_id: followJson.id, input: "Next" }, "thread-reuse", responseReplayOwnerKey(principal, "thread-reuse"),
    ) as { input: unknown };
    expect(replay("owner-1").input).toContainEqual(followJson.output[0]);
    expect(replay("other").input).toBe("Next");
    const laneId = sessionLaneIdFromRequest(new Headers(laneHeaders));
    const stale = await executeComboResponsesLocal(
      new Request("http://localhost/v1/responses", { method: "POST", headers: laneHeaders }),
      {
        model: "combo/mix",
        metadata: { cwd: ws },
        previous_response_id: firstJson.id,
        input: [{ role: "user", content: "New task: historical task" }, { role: "assistant", id: `msg_${firstJson.id}`, content: "Earlier result" }],
      },
      "mix",
      cfg,
      { model: "combo/mix", provider: "combo" },
      { translatorBudget: createTranslatorBudget(), plaintextV2Decision: true, replayPrincipal: { clientPrincipalId: "owner-1" } },
      { handleResponses: async () => new Response("never", { status: 500 }) } as never,
    );
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "stale_response_continuation" } });
    expect(lookupComboAgyLane(laneId, "mix", "owner-1")?.lastResponseId).toBe(followJson.id);
    expect(calls).toHaveLength(2);


    const stored = lookupComboAgyLane(laneId, "mix", "owner-1");
    expect(stored?.lastResponseId).toBeDefined();
    expect(firstJson.id).toContain("resp_agy_");

    // Explicit new task must NOT stay pinned to the previous AGY session.
    const newTaskKind = classifyAgyLaneContinuation(
      { metadata: { task_boundary: "new" }, input: [{ role: "user", content: "Start unrelated task" }] },
      new Headers(),
      stored,
    );
    expect(newTaskKind).toBe("new_task");
    const third = await executeComboResponsesLocal(
      new Request("http://localhost/v1/responses", { method: "POST", headers: laneHeaders }),
      { model: "combo/mix", metadata: { cwd: ws, task_boundary: "new" }, input: [{ role: "user", content: "Brand new task" }] },
      "mix",
      cfg,
      { model: "combo/mix", provider: "combo" },
      { translatorBudget: createTranslatorBudget(), plaintextV2Decision: true, replayPrincipal: { clientPrincipalId: "owner-1" } },
      { handleResponses: async () => new Response("never", { status: 500 }) } as never,
    );
    expect(third.status).toBe(200);
    expect(calls[2]?.sessionId).toBeUndefined();
  } finally {
    restoreFixture();
  }
}

async function assertRefusesSameTaskFollowUpAfterTheACPBindingBecomes() {
  for (const reason of ["ineligible", "unresolved"] as const) {
    try {
      const config = makeConfig("repo", { combos: { mix: { strategy: "failover", targets: [
        { provider: "antigravity-acp", model: "gemini-3.8-flash" },
        { provider: "antigravity-acp", model: "gemini-4-neon" },
      ] } } });
      const { pool, calls } = makeFakePool();
      const lane = "fallback-lane";
      rememberComboAgyLane({ lane, comboId: "mix", provider: "antigravity-acp", model: "gemini-3.8-flash",
        delegationSessionId: "old-session", workspacePath: "repo", ownerPrincipal: "owner", executionMode: "default", lastResponseId: "resp_agy_old" });
      const request = {
        req: new Request("http://localhost/v1/responses"), body: { previous_response_id: "resp_agy_old" },
        comboId: "mix", combo: getCombo(config, "mix")!, config, responseModel: "combo/mix", lane, ownerPrincipal: "owner", pool,
        targetEligible: target => reason === "unresolved" || target.model !== "gemini-3.8-flash",
        resolveTarget: target => target.model === "gemini-3.8-flash" && reason === "unresolved"
          ? null
          : routeConcreteModel(config, `${target.provider}/${target.model}`),
      };
      const unavailable = await tryComboAgyActiveFollowup(request);
      expect(unavailable?.status).toBe(409);
      if (reason === "ineligible") {
        expect(await unavailable?.json()).toMatchObject({ error: { code: "agy_followup_ineligible" } });
        expect(lookupComboAgyLane(lane, "mix", "owner")?.delegationSessionId).toBe("old-session");
      } else {
        expect(await unavailable?.json()).toMatchObject({ error: { code: "session_not_found" } });
        expect(lookupComboAgyLane(lane, "mix", "owner")).toBeUndefined();
        expect(await tryComboAgyActiveFollowup({ ...request, body: { previous_response_id: "resp_gpt_new" } })).toBeNull();
      }
      expect(calls).toHaveLength(0);
    } finally {
      restoreFixture();
    }
  }
}

function assertAGYLaneRegistryIsolatesPrincipalsAndForgettingOneBindingPreserves() {
  try {
    const binding = {
      lane: "shared-lane",
      comboId: "mix",
      provider: "antigravity-acp",
      model: "gemini-3.8-flash",
      delegationSessionId: "session-owner-1",
      workspacePath: "workspace",
      executionMode: "default" as const,
    };
    rememberComboAgyLane({ ...binding, ownerPrincipal: "owner-1", lastResponseId: "resp-owner-1" });
    rememberComboAgyLane({ ...binding, ownerPrincipal: "owner-2", delegationSessionId: "session-owner-2", lastResponseId: "resp-owner-2" });

    expect(lookupComboAgyLane("shared-lane", "mix", "owner-1")?.delegationSessionId).toBe("session-owner-1");
    expect(lookupComboAgyLane("shared-lane", "mix", "owner-2")?.delegationSessionId).toBe("session-owner-2");
    expect(lookupComboAgyLane("shared-lane", "mix", "owner-3")).toBeUndefined();
    forgetComboAgyLane("shared-lane", "mix", "owner-1");
    expect(lookupComboAgyLane("shared-lane", "mix", "owner-1")).toBeUndefined();
    expect(lookupComboAgyLane("shared-lane", "mix", "owner-2")?.delegationSessionId).toBe("session-owner-2");
  } finally {
    restoreFixture();
  }
}

export async function assertAcpComboRouting() {
  await assertRejectsRemoteDelegationWithoutAnAuthenticatedPrincipalBeforeACPDispatch();
  await assertADelegatedPromptConsumesExactlyOneBudgetReservationAndA();
  assertRemovalBetweenAdmissionAndGateCreationBlocksTheSend();
  await assertReportsFirstOutputOncePerNewAndRetainedAGYTurn();
  await assertLiveKeyRemovalRefusesAGYBeforePromptingActiveFollowUp();
  assertSelectsTheLatestEnvironmentCwdInAForkedOrResumed();
  assertIgnoresEnvironmentTagsQuotedByTheUserOrReturnedBy();
  await assertAuthorizesOnlyTheCurrentEnvironmentCwdAndNeverRetriesA();
  assertAllowsAntigravityAcpAsComboTargetAcrossAll6Strategies();
  await assertAnExplicitResponsesWireOverrideDoesNotLaunchAnACP();
  await assertPreservesAll6ComboStrategiesWithAGYFirstAndNever();
  await assertAGYReceivesTheComboNormalizedReasoningEffort();
  await assertJEVDecisionSkipsExhaustedGPTDecisionModelWithZeroExtraGPT();
  await assertJEVDecisionTreatsAnExhaustedTargetInANonJEV();
  await assertSameTaskFollowUpReusesBoundAGYSessionWhileNew();
  await assertRefusesSameTaskFollowUpAfterTheACPBindingBecomes();
  assertAGYLaneRegistryIsolatesPrincipalsAndForgettingOneBindingPreserves();
}
