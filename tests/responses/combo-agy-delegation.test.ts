import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig } from "../../src/config/proxy-env";
import { validateConfigCandidate } from "../../src/config/diagnostics";
import { jevDecisionModelOptions } from "../../gui/src/jev-decision-service";
import { getCombo, noteComboSuccess, pickComboTarget, clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { executeComboResponses } from "../../src/server/responses/core-combo";
import { clearComboRecallForTests } from "../../src/server/responses/combo-session-recall";
import { applyCompactionRoutingOverride } from "../../src/server/responses/compaction-routing";
import {
  AUTO_COMPACTION_GPT6_LUNA_MODEL,
  AUTO_COMPACTION_MANUAL_REQUIRED_CODE,
} from "../../src/server/responses/gpt-compaction-routing";
import { sessionLaneIdFromRequest } from "../../src/server/request-log-conversation";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import {
  authorizeComboAgyWorkspaceAndSession,
  executeComboAgyDelegation,
  resolveComboJevDecisionSafe,
} from "../../src/task-delegation-combo/combo-agy-delegation";
import {
  buildStructuredAgyHandoffPrompt,
  classifyAgyLaneContinuation,
  evaluateComboAgySwitchBoundary,
} from "../../src/task-delegation-combo/combo-agy-handoff";
import {
  isLaneSwitchedToAgy,
  lookupComboAgyLane,
  rememberComboAgyLane,
  resetComboAgySessionRegistryForTests,
  setComboAgySessionPoolForTests,
} from "../../src/task-delegation-combo/combo-agy-session-registry";
import type { AgyDelegationSessionPool, AgySessionTurnRequest } from "../../src/task-delegation-combo/agy-session-pool";
import type { AgyDelegationTaskResult } from "../../src/agy-delegation/types";
import type { OcxConfig } from "../../src/types";
import type { RequestLogContext } from "../../src/server/request-log";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetComboAgySessionRegistryForTests();
  clearComboRecallForTests();
  clearComboSelectionState();
  clearComboTargetCooldowns();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function completedResult(summary: string, sessionId = "sess-agy-1", model = "gemini-3.8-flash"): AgyDelegationTaskResult {
  return {
    status: "completed",
    summary,
    sessionId,
    changedFiles: [],
    observed: {
      gitRepo: false,
      changedFiles: [],
      changedFilesStatus: "unavailable",
      headChanged: false,
      snapshotTruncated: false,
      attribution: "workspace_delta_not_process_isolated",
      toolCallsObserved: 1,
      permissionRefusals: 0,
      verificationExecutedByOpenCodex: false,
    },
    completion: {
      protocolCompleted: true,
      stopReason: "end_turn",
      agentReportedOutcome: "claimed_complete",
      permissionRefused: false,
      partialExecution: false,
      independentlyVerified: false,
    },
    agentReported: {
      summary,
      changedFiles: [],
      verificationClaims: [],
    },
    diagnostics: {
      code: "ok",
      message: "ok",
      outputTruncated: false,
      model,
      executionMode: "default",
      cliVersion: "1.5.30",
    },
    durationMs: 12,
    usage: { inputTokens: 10, outputTokens: 5 },
  };
}

function makeFakePool(overrides: {
  onRunTurn?: (req: AgySessionTurnRequest, signal?: AbortSignal) => Promise<AgyDelegationTaskResult>;
  hasSession?: (id: string) => boolean;
  checkAdmission?: AgyDelegationSessionPool["checkAdmission"];
} = {}): { pool: AgyDelegationSessionPool; calls: AgySessionTurnRequest[] } {
  const calls: AgySessionTurnRequest[] = [];
  const activeSessions = new Set<string>();
  const pool: AgyDelegationSessionPool = {
    hasSession: id => (overrides.hasSession ? overrides.hasSession(id) : activeSessions.has(id)),
    size: () => activeSessions.size,
    checkAdmission: overrides.checkAdmission ?? (() => ({ allowed: true })),
    getExcludedModels: () => new Set(),
    isModelExcluded: () => false,
    guards: {} as AgyDelegationSessionPool["guards"],
    runTurn: async (req, opts) => {
      calls.push(req);
      const res = overrides.onRunTurn
        ? await overrides.onRunTurn(req, opts.signal)
        : completedResult(`agy:${req.task}`, req.sessionId ?? "sess-agy-1", req.model ?? "gemini-3.8-flash");
      if (res.sessionId && res.status === "completed") activeSessions.add(res.sessionId);
      return res;
    },
    reclaimIdle: async () => true,
    closeSession: async id => activeSessions.delete(id),
    closeAll: async () => { activeSessions.clear(); },
  };
  return { pool, calls };
}

function makeConfig(workspace: string, extra: Partial<OcxConfig> = {}): OcxConfig {
  const defaults = getDefaultConfig();
  return {
    ...defaults,
    defaultProvider: "openai",
    agyDelegation: {
      enabled: true,
      allowedWorkspaces: [workspace],
      executionMode: "accept-edits",
      defaultTimeoutMs: 60_000,
      maxConcurrentTasks: 1,
    },
    providers: {
      openai: {
        adapter: "openai-responses",
        authMode: "forward",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        models: ["gpt-6-luna", "gpt-6.1-sol"],
      },
      "antigravity-acp": {
        adapter: "agy-acp",
        baseUrl: "https://antigravity.google/docs/cli/acp",
        models: ["gemini-3.8-flash", "gemini-4-neon", "gemini-pro-orchestrator"],
      },
      "mistral-vibe-acp": {
        adapter: "vibe-acp",
        baseUrl: "https://docs.mistral.ai/vibe",
        models: ["devstral-small"],
      },
    },
    ...extra,
  };
}

describe("Phase 2: AGY inside standard Responses Combos", () => {
  test("allows antigravity-acp as Combo target across all 6 strategies while excluding it from GUI JEV decision models", () => {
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
  });

  test("preserves all 6 Combo strategies with AGY first and never calls raw proxy handleResponses", async () => {
    const root = makeTempDir("ocx-cagy-strat-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const { pool, calls } = makeFakePool();
    setComboAgySessionPoolForTests(pool);
    let rawProxyCalls = 0;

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
      if (strategy === "round-robin") {
        const p1 = pickComboTarget(cfg, "mix");
        noteComboSuccess("mix", getCombo(cfg, "mix")!, p1!.target, p1!.writerGeneration);
        const p2 = pickComboTarget(cfg, "mix");
        expect(p1?.target.model).not.toBe(p2?.target.model);
      } else {
        const req = new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json", "session-id": `lane-${strategy}` },
        });
        const body = {
          model: "combo/mix",
          stream: true,
          metadata: { cwd: ws },
          input: [{ role: "user", content: `Run task for ${strategy}` }],
        };
        const logCtx: RequestLogContext = { model: "combo/mix", provider: "combo" };
        const res = await executeComboResponses(req, body, "mix", cfg, logCtx, {
          translatorBudget: createTranslatorBudget(),
          replayPrincipal: { clientPrincipalId: "user-1" },
        }, {
          handleResponses: async () => {
            rawProxyCalls += 1;
            return new Response("should-not-hit-raw-proxy", { status: 500 });
          },
        } as never);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("text/event-stream");
        const sseText = await res.text();
        expect(sseText).toContain("event: response.output_text.delta");
        expect(sseText).toContain("event: response.completed");
      }
    }
    expect(rawProxyCalls).toBe(0);
    expect(calls.length).toBe(5);
  });

  test("JEV decision skips exhausted GPT decisionModel with zero extra GPT calls", async () => {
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
  });

  test("same-task follow-up reuses bound AGY session while new task re-runs Combo strategy", async () => {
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

    const laneHeaders = { "content-type": "application/json", "session-id": "lane-reuse" };
    const first = await executeComboResponses(
      new Request("http://localhost/v1/responses", { method: "POST", headers: laneHeaders }),
      { model: "combo/mix", metadata: { cwd: ws }, input: [{ role: "user", content: "Initial task" }] },
      "mix",
      cfg,
      { model: "combo/mix", provider: "combo" },
      { translatorBudget: createTranslatorBudget(), replayPrincipal: { clientPrincipalId: "owner-1" } },
      { handleResponses: async () => new Response("never", { status: 500 }) } as never,
    );
    expect(first.status).toBe(200);
    const firstJson = await first.json() as { id: string };
    expect(calls[0]?.sessionId).toBeUndefined();

    const followUp = await executeComboResponses(
      new Request("http://localhost/v1/responses", { method: "POST", headers: laneHeaders }),
      {
        model: "combo/mix",
        metadata: { cwd: ws },
        input: [
          { role: "user", content: "Initial task" },
          { role: "assistant", content: "Done initial part." },
          { role: "user", content: "Now add tests" },
        ],
      },
      "mix",
      cfg,
      { model: "combo/mix", provider: "combo" },
      { translatorBudget: createTranslatorBudget(), replayPrincipal: { clientPrincipalId: "owner-1" } },
      { handleResponses: async () => new Response("never", { status: 500 }) } as never,
    );
    expect(followUp.status).toBe(200);
    expect(calls[1]?.sessionId).toBe("sess-agy-1");
    // Only the single new instruction is sent; no full history replay.
    expect(calls[1]?.task).toBe("Now add tests");

    const laneId = sessionLaneIdFromRequest(new Headers(laneHeaders));
    const stored = lookupComboAgyLane(laneId, "mix");
    expect(stored?.lastResponseId).toBeDefined();
    expect(firstJson.id).toContain("resp_agy_");

    // Explicit new task must NOT stay pinned to the previous AGY session.
    const newTaskKind = classifyAgyLaneContinuation(
      { metadata: { task_boundary: "new" }, input: [{ role: "user", content: "Start unrelated task" }] },
      new Headers(),
      stored,
    );
    expect(newTaskKind).toBe("new_task");
    const third = await executeComboResponses(
      new Request("http://localhost/v1/responses", { method: "POST", headers: laneHeaders }),
      { model: "combo/mix", metadata: { cwd: ws, task_boundary: "new" }, input: [{ role: "user", content: "Brand new task" }] },
      "mix",
      cfg,
      { model: "combo/mix", provider: "combo" },
      { translatorBudget: createTranslatorBudget(), replayPrincipal: { clientPrincipalId: "owner-1" } },
      { handleResponses: async () => new Response("never", { status: 500 }) } as never,
    );
    expect(third.status).toBe(200);
    expect(calls[2]?.sessionId).toBeUndefined();
  });

  test("enforces multi-layer workspace and session authorization (missing, disabled, unapproved, symlink, mismatch)", async () => {
    const root = makeTempDir("ocx-cagy-auth-");
    const allowed = join(root, "allowed");
    const outside = join(root, "outside");
    const configDir = join(root, "ocx-home");
    mkdirSync(allowed, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const cfg = makeConfig(allowed);
    const headers = new Headers();

    // Missing cwd
    const missing = await authorizeComboAgyWorkspaceAndSession({
      config: cfg,
      body: { input: "hi" },
      headers,
      ownerPrincipal: "u1",
      configDir,
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe("agy_workspace_required");

    // Disabled agyDelegation
    const disabledCfg = makeConfig(allowed, { agyDelegation: { enabled: false, allowedWorkspaces: [allowed] } });
    const disabled = await authorizeComboAgyWorkspaceAndSession({
      config: disabledCfg,
      body: { metadata: { cwd: allowed } },
      headers,
      ownerPrincipal: "u1",
      configDir,
    });
    expect(disabled.ok).toBe(false);
    if (!disabled.ok) expect(disabled.code).toBe("agy_delegation_disabled");

    // Unapproved outside directory
    const unapproved = await authorizeComboAgyWorkspaceAndSession({
      config: cfg,
      body: { metadata: { cwd: outside } },
      headers,
      ownerPrincipal: "u1",
      configDir,
    });
    expect(unapproved.ok).toBe(false);
    if (!unapproved.ok) expect(unapproved.code).toBe("workspace_not_authorized");

    // Symlink escape inside allowed -> points to outside
    const escapeLink = join(allowed, "escape");
    let linkCreated = false;
    try {
      symlinkSync(outside, escapeLink, process.platform === "win32" ? "junction" : "dir");
      linkCreated = true;
    } catch { /* some restricted hosts disallow symlinks */ }
    if (linkCreated) {
      const escaped = await authorizeComboAgyWorkspaceAndSession({
        config: cfg,
        body: { metadata: { cwd: escapeLink } },
        headers,
        ownerPrincipal: "u1",
        configDir,
      });
      expect(escaped.ok).toBe(false);
      if (!escaped.ok) expect(escaped.code).toBe("workspace_not_authorized");
    }

    // Active session owner mismatch
    const ownerMismatch = await authorizeComboAgyWorkspaceAndSession({
      config: cfg,
      body: { metadata: { cwd: allowed } },
      headers,
      ownerPrincipal: "u2",
      configDir,
      activeSession: { delegationSessionId: "s1", workspacePath: allowed, ownerPrincipal: "u1" },
    });
    expect(ownerMismatch.ok).toBe(false);
    if (!ownerMismatch.ok) expect(ownerMismatch.code).toBe("agy_session_owner_mismatch");

    // Active session workspace mismatch
    const subAllowed = join(allowed, "sub");
    mkdirSync(subAllowed, { recursive: true });
    const wsMismatch = await authorizeComboAgyWorkspaceAndSession({
      config: cfg,
      body: { metadata: { cwd: subAllowed } },
      headers,
      ownerPrincipal: "u1",
      configDir,
      activeSession: { delegationSessionId: "s1", workspacePath: allowed, ownerPrincipal: "u1" },
    });
    expect(wsMismatch.ok).toBe(false);
    if (!wsMismatch.ok) expect(wsMismatch.code).toBe("agy_session_workspace_mismatch");

    // Execution mode exceeding ceiling
    const modeDenied = await authorizeComboAgyWorkspaceAndSession({
      config: cfg,
      body: { metadata: { cwd: allowed, executionMode: "auto" } },
      headers,
      ownerPrincipal: "u1",
      configDir,
    });
    expect(modeDenied.ok).toBe(false);
    if (!modeDenied.ok) expect(modeDenied.code).toBe("agy_execution_mode_denied");
  });

  test("covers all 8 exception boundaries (pre-start, mid-stream, post-tool 3-part handoff, uncertain tool, compact abort, follow-up, manual compact, cancel/429/401)", async () => {
    const root = makeTempDir("ocx-cagy-8-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const cfg = makeConfig(ws);

    // 1. Pre-start exhaustion -> allowed as new_task_entry
    const preStart = evaluateComboAgySwitchBoundary({
      body: { input: [{ role: "user", content: "Fix bug" }] },
      headers: new Headers(),
      streamBytesEmitted: 0,
    });
    expect(preStart).toEqual({ allowed: true, kind: "new_task_entry" });

    // 2. Mid-response exhaustion after output streamed -> abort
    const midStream = evaluateComboAgySwitchBoundary({
      body: { input: [{ role: "user", content: "Fix bug" }] },
      headers: new Headers(),
      streamBytesEmitted: 24,
    });
    expect(midStream.allowed).toBe(false);
    if (!midStream.allowed) expect(midStream.reason).toBe("mid_stream_output");

    // 3. Confirmed post-tool completion -> allowed + structured 3-part handoff (no raw full history dump)
    const postToolBody = {
      input: [
        { role: "user", content: "Very old unrelated message that must not be dumped verbatim" },
        { role: "assistant", content: "Checked config layout." },
        { type: "function_call", call_id: "c1", name: "read_file", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", status: "completed", output: "ok: line 1" },
      ],
    };
    const postTool = evaluateComboAgySwitchBoundary({ body: postToolBody, headers: new Headers() });
    expect(postTool).toEqual({ allowed: true, kind: "post_tool_boundary" });
    const handoff = buildStructuredAgyHandoffPrompt(postToolBody, "post_tool_boundary");
    expect(handoff.contextSummary).toContain("1. Last completed work:");
    expect(handoff.contextSummary).toContain("2. Current task state (confirmed tool results):");
    expect(handoff.contextSummary).toContain("3. Remaining goal:");
    expect(handoff.contextSummary).toContain("read_file");

    // 4. Uncertain tool outcome (dangling call or timed-out mutating write) -> abort
    const dangling = evaluateComboAgySwitchBoundary({
      body: { input: [{ type: "function_call", call_id: "c2", name: "write_file", arguments: "{}" }, { type: "function_call_output", call_id: "c999", output: "wrong id" }] },
      headers: new Headers(),
    });
    expect(dangling.allowed).toBe(false);
    if (!dangling.allowed) expect(dangling.reason).toBe("uncertain_tool_outcome");

    const timedOutWrite = evaluateComboAgySwitchBoundary({
      body: { input: [{ type: "function_call", call_id: "c3", name: "write_file", arguments: "{}" }, { type: "function_call_output", call_id: "c3", output: "command timed out after 30s" }] },
      headers: new Headers(),
    });
    expect(timedOutWrite.allowed).toBe(false);
    if (!timedOutWrite.allowed) expect(timedOutWrite.reason).toBe("uncertain_tool_outcome");

    // 5. Auto-compact exhaustion -> abort with manual /compact guidance
    const compactAbort = evaluateComboAgySwitchBoundary({
      body: { input: [{ type: "compaction_trigger" }] },
      headers: new Headers(),
      isCompactionTurn: true,
    });
    expect(compactAbort.allowed).toBe(false);
    if (!compactAbort.allowed) expect(compactAbort.reason).toBe("compaction_turn");

    const noOpenAiCfg = makeConfig(ws, {
      providers: {
        "antigravity-acp": { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp", models: ["gemini-3.8-flash"] },
      },
    });
    const autoCompactBody = { model: "antigravity-acp/gemini-3.8-flash", input: [{ type: "compaction_trigger" }] };
    const autoCompactRes = applyCompactionRoutingOverride(
      autoCompactBody,
      new Headers({ "x-codex-turn-metadata": JSON.stringify({ request_kind: "compaction", compaction: { trigger: "auto", implementation: "responses" } }) }),
      noOpenAiCfg,
      { endpoint: "responses" },
    );
    expect(autoCompactRes?.autoCompactionAbort?.code).toBe(AUTO_COMPACTION_MANUAL_REQUIRED_CODE);
    expect(autoCompactRes?.autoCompactionAbort?.message).toContain("/compact");

    // 6. Active AGY follow-up lane flag recorded for compaction locking
    rememberComboAgyLane({
      lane: "lane-8",
      comboId: "mix",
      provider: "antigravity-acp",
      model: "gemini-3.8-flash",
      delegationSessionId: "sess-8",
      workspacePath: ws,
      ownerPrincipal: "u1",
      executionMode: "default",
    });
    expect(isLaneSwitchedToAgy("lane-8")).toBe(true);

    // 7. Manual /compact remains allowed
    const manualBody = { model: "openai/gpt-6.1-sol", input: [{ type: "compaction_trigger" }] };
    const manualRes = applyCompactionRoutingOverride(
      manualBody,
      new Headers({ "x-codex-turn-metadata": JSON.stringify({ request_kind: "compaction", compaction: { trigger: "manual", implementation: "responses" } }) }),
      cfg,
      { endpoint: "responses" },
    );
    expect(manualRes?.autoCompactionAbort).toBeUndefined();
    expect(AUTO_COMPACTION_GPT6_LUNA_MODEL).toBe("openai/gpt-6-luna");

    // 8. Cancel (499), 429 cooldown, and 401/403 auth circuit breaker
    const { pool: cancelPool } = makeFakePool({
      onRunTurn: async () => ({
        ...completedResult(""),
        status: "cancelled",
        diagnostics: { code: "agy_acp_cancelled", message: "cancelled", outputTruncated: false },
      }),
    });
    const cancelled = await executeComboAgyDelegation({
      req: new Request("http://localhost/v1/responses", { method: "POST" }),
      body: { metadata: { cwd: ws }, input: "task" },
      comboId: "mix",
      config: cfg,
      target: { provider: "antigravity-acp", model: "gemini-3.8-flash" },
      targetRoute: { providerName: "antigravity-acp", modelId: "gemini-3.8-flash" },
      responseModel: "combo/mix",
      lane: "lane-c",
      ownerPrincipal: "u1",
      pool: cancelPool,
      configDir,
    });
    expect(cancelled.ok).toBe(false);
    if (!cancelled.ok) expect(cancelled.status).toBe(499);

    const { pool: cooldownPool } = makeFakePool({
      checkAdmission: () => ({
        allowed: false,
        kind: "rate_limit_cooldown",
        code: "agy_cooldown_active",
        status: "quota_exhausted",
        retryable: false,
        doNotRetry: true,
        retryAfterMs: 30_000,
        message: "rate limited",
      }),
    });
    const rateLimited = await executeComboAgyDelegation({
      req: new Request("http://localhost/v1/responses", { method: "POST" }),
      body: { metadata: { cwd: ws }, input: "task" },
      comboId: "mix",
      config: cfg,
      target: { provider: "antigravity-acp", model: "gemini-3.8-flash" },
      targetRoute: { providerName: "antigravity-acp", modelId: "gemini-3.8-flash" },
      responseModel: "combo/mix",
      lane: "lane-r",
      ownerPrincipal: "u1",
      pool: cooldownPool,
      configDir,
    });
    expect(rateLimited.ok).toBe(false);
    if (!rateLimited.ok) expect(rateLimited.status).toBe(429);

    const { pool: authPool } = makeFakePool({
      checkAdmission: () => ({
        allowed: false,
        kind: "auth_circuit",
        code: "agy_auth_circuit_open",
        status: "login_required",
        retryable: false,
        doNotRetry: true,
        retryAfterMs: 60_000,
        message: "401 circuit open",
      }),
    });
    const authBlocked = await executeComboAgyDelegation({
      req: new Request("http://localhost/v1/responses", { method: "POST" }),
      body: { metadata: { cwd: ws }, input: "task" },
      comboId: "mix",
      config: cfg,
      target: { provider: "antigravity-acp", model: "gemini-3.8-flash" },
      targetRoute: { providerName: "antigravity-acp", modelId: "gemini-3.8-flash" },
      responseModel: "combo/mix",
      lane: "lane-a",
      ownerPrincipal: "u1",
      pool: authPool,
      configDir,
    });
    expect(authBlocked.ok).toBe(false);
    if (!authBlocked.ok) expect(authBlocked.status).toBe(403);
  });

  test("management API, loadConfig reload, and catalog derivation preserve AGY combo targets while rejecting AGY decisionModel", async () => {
    const { handleComboRoutes } = await import("../../src/server/management/combo-routes");
    const { deriveComboCatalogModel } = await import("../../src/codex/catalog/aggregation");
    const { getCombo } = await import("../../src/combos");
    const { loadConfig } = await import("../../src/config");
    const { decisionModelRouteError } = await import("../../src/server/management/decision-model-validation");

    const root = makeTempDir("ocx-cagy-reload-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const prevHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = configDir;

    try {
      const cfg = makeConfig(ws);
      const savedDiskPath = join(configDir, "config.json");
      const noopCtx = (req: Request) => ({
        req,
        url: new URL(req.url),
        config: cfg,
        deps: {
          saveConfigPreservingClaudeCode: (next: OcxConfig) => {
            writeFileSync(savedDiskPath, JSON.stringify(next, null, 2));
          },
        },
        convergeCodexCatalog: async () => undefined,
        syncClaudeAgentDefsBestEffort: () => undefined,
      });

      // PUT /api/combos accepts an antigravity-acp target in a standard combo.
      const putOk = await handleComboRoutes(noopCtx(new Request("http://localhost/api/combos", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "agy-mix",
          combo: {
            strategy: "failover",
            targets: [
              { provider: "antigravity-acp", model: "gemini-3.8-flash" },
              { provider: "openai", model: "gpt-6.1-sol" },
            ],
          },
        }),
      })) as never);
      expect(putOk?.status).toBe(200);

      // GET /api/combos exposes the persisted AGY combo.
      const getRes = await handleComboRoutes(noopCtx(new Request("http://localhost/api/combos", { method: "GET" })) as never);
      expect(getRes?.status).toBe(200);
      const listed = await getRes!.json() as { combos: Array<{ id: string; targets: Array<{ provider: string; model: string }> }> };
      expect(listed.combos.find(c => c.id === "agy-mix")?.targets.map(t => ({ provider: t.provider, model: t.model }))).toEqual([
        { provider: "antigravity-acp", model: "gemini-3.8-flash" },
        { provider: "openai", model: "gpt-6.1-sol" },
      ]);

      // decisionModelRouteError refuses both agy-acp and vibe-acp as JEV decisionModel.
      expect(decisionModelRouteError(cfg, "agy-mix", "antigravity-acp/gemini-3.8-flash")).toContain("agy-acp");
      expect(decisionModelRouteError(cfg, "agy-mix", "mistral-vibe-acp/devstral-small")).toContain("vibe-acp");

      // PUT /api/combos rejects antigravity-acp as decisionModel with HTTP 400.
      const putBadDecision = await handleComboRoutes(noopCtx(new Request("http://localhost/api/combos", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "agy-judge",
          combo: {
            strategy: "jev",
            decisionModel: "antigravity-acp/gemini-3.8-flash",
            targets: [{ provider: "openai", model: "gpt-6.1-sol" }],
          },
        }),
      })) as never);
      expect(putBadDecision?.status).toBe(400);

      // Disk reload via loadConfig() (which runs sanitizeAgyAcpForLoad) preserves the AGY combo intact.
      const reloaded = loadConfig();
      expect(reloaded.combos?.["agy-mix"]?.targets.map(t => ({ provider: t.provider, model: t.model }))).toEqual([
        { provider: "antigravity-acp", model: "gemini-3.8-flash" },
        { provider: "openai", model: "gpt-6.1-sol" },
      ]);

      // Catalog derivation emits a selectable entry for the AGY combo.
      const normalized = getCombo(reloaded, "agy-mix")!;
      const catalogEntry = deriveComboCatalogModel("agy-mix", normalized, [
        {
          provider: "antigravity-acp",
          id: "gemini-3.8-flash",
          displayName: "Gemini 3.8 Flash",
          contextWindow: 1_048_576,
          inputModalities: ["text"],
          reasoningEfforts: ["low", "medium", "high"],
        },
        {
          provider: "openai",
          id: "gpt-6.1-sol",
          displayName: "GPT-6.1 Sol",
          contextWindow: 400_000,
          inputModalities: ["text"],
          reasoningEfforts: ["low", "medium", "high"],
        },
      ]);
      expect(catalogEntry).not.toBeNull();
      expect(catalogEntry?.provider).toBe("combo");
      expect(catalogEntry?.id).toBe("agy-mix");
    } finally {
      if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = prevHome;
    }
  });
});
