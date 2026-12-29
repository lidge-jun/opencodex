import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig } from "../../src/config/proxy-env";
import { validateConfigCandidate } from "../../src/config/diagnostics";
import { jevDecisionModelOptions } from "../../gui/src/jev-decision-service";
import { getCombo, clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { routeConcreteModel } from "../../src/router";
import { executeComboResponses } from "../../src/server/responses/core-combo";
import { clearComboRecallForTests } from "../../src/server/responses/combo-session-recall";
import { applyCompactionRoutingOverride } from "../../src/server/responses/compaction-routing";
import {
  AUTO_COMPACTION_GPT6_LUNA_MODEL,
  AUTO_COMPACTION_MANUAL_REQUIRED_CODE,
} from "../../src/server/responses/gpt-compaction-routing";
import { sessionLaneIdFromRequest } from "../../src/server/request-log-conversation";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { createRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import {
  authorizeComboAgyWorkspaceAndSession, checkToolLoopQuotaSwitchToAgy, executeComboAgyDelegation,
  isDecisionModelQuotaExhausted, resolveComboJevDecisionSafe, tryComboAgyActiveFollowup,
} from "../../src/task-delegation-combo/combo-agy-delegation";
import {
  buildStructuredAgyHandoffPrompt, classifyAgyLaneContinuation, evaluateComboAgySwitchBoundary,
  extractRequestedWorkspaceCwd, hasUnsupportedAgyInputImage,
} from "../../src/task-delegation-combo/combo-agy-handoff";
import {
  claimComboAgyLane, forgetComboAgyLane, isLaneSwitchedToAgy, lookupComboAgyLane, rememberComboAgyLane,
  resetComboAgySessionRegistryForTests, retireComboAgyLane, setComboAgySessionPoolForTests,
} from "../../src/task-delegation-combo/combo-agy-session-registry";
import type { AgyDelegationSessionPool, AgySessionTurnRequest } from "../../src/task-delegation-combo/agy-session-pool";
import type { AgyDelegationTaskResult } from "../../src/agy-delegation/types";
import type { OcxConfig } from "../../src/types";
import type { RequestLogContext } from "../../src/server/request-log";
import { runWithRequestPeer } from "../../src/lib/request-peer-scope";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { handleClaudeMessages } from "../../src/server/claude-messages";
import { acquireSpendLedgerOwner } from "../../src/lib/spend-ledger-owner";
import { createComboKeyScope } from "../../src/server/responses/jev-subscription-gate";
import { isNonReplayableResponse } from "../../src/lib/upstream-retry";

const locally = <T>(run: () => T): T => runWithRequestPeer({ local: true }, run);
const executeComboAgyDelegationLocal = (...args: Parameters<typeof executeComboAgyDelegation>) => locally(() => executeComboAgyDelegation(...args));
const executeComboResponsesLocal = (...args: Parameters<typeof executeComboResponses>) => locally(() => executeComboResponses(...args));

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
    status: "completed", summary, sessionId, changedFiles: [],
    observed: {
      gitRepo: false, changedFiles: [], changedFilesStatus: "unavailable",
      headChanged: false, snapshotTruncated: false,
      attribution: "workspace_delta_not_process_isolated",
      toolCallsObserved: 1, permissionRefusals: 0, verificationExecutedByOpenCodex: false,
    },
    completion: {
      protocolCompleted: true, stopReason: "end_turn", agentReportedOutcome: "claimed_complete",
      permissionRefused: false, partialExecution: false, independentlyVerified: false,
    },
    agentReported: { summary, changedFiles: [], verificationClaims: [] },
    diagnostics: {
      code: "ok", message: "ok", outputTruncated: false,
      model, executionMode: "default", cliVersion: "1.5.30",
    },
    durationMs: 12,
    usage: { inputTokens: 10, outputTokens: 5 },
  };
}

function makeFakePool(overrides: {
  onRunTurn?: (req: AgySessionTurnRequest, signal?: AbortSignal) => Promise<AgyDelegationTaskResult>;
  beforePrompt?: () => void;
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
      overrides.beforePrompt?.();
      try { opts.beforePrompt?.(); } catch {
        const result = completedResult("");
        return { ...result, status: "failed", diagnostics: { ...result.diagnostics, code: "agy_send_admission_refused", message: "fixture refused", retryable: false } };
      }
      calls.push(req);
      for (const text of ["", "first", "second"]) opts.onEvent?.({ type: "text_delta", text });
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

describe("ACP client-tool and trailing-batch boundaries", () => {
  test("rejects nonempty tool search results followed by an unrelated text-only batch", () => {
    const input = [
      { type: "tool_search_call", call_id: "q1", arguments: { query: "files" } },
      { type: "tool_search_output", call_id: "q1", status: "completed", tools: [{ name: "read_file" }] },
      { role: "assistant", content: "Now checking the workspace." },
      { type: "function_call", call_id: "c2", name: "pwd", arguments: "{}" },
      { type: "function_call_output", call_id: "c2", output: "repo" },
    ];
    expect(evaluateComboAgySwitchBoundary({ body: { input: input.slice(-2) }, headers: new Headers() }))
      .toMatchObject({ allowed: true });
    expect(evaluateComboAgySwitchBoundary({ body: { input }, headers: new Headers() }))
      .toMatchObject({ allowed: false, reason: "uncertain_tool_outcome" });
  });

  test("blocks a new instruction after a pending Chat tool call", () => {
    const messages = [
      { role: "user", content: "Edit" },
      { role: "assistant", tool_calls: [{ id: "call-1", type: "function", function: { name: "edit", arguments: "{}" } }] },
      { role: "user", content: "Continue" },
    ];
    expect(evaluateComboAgySwitchBoundary({ body: { messages }, headers: new Headers() })).toMatchObject({ allowed: false });
  });

  test("blocks additional tools before a confirmed handoff batch", () => {
    const input = [
      { type: "additional_tools", tools: [{ type: "function", name: "read_file" }] },
      { type: "function_call", call_id: "c2", name: "pwd", arguments: "{}" },
      { type: "function_call_output", call_id: "c2", output: "repo" },
    ];
    expect(evaluateComboAgySwitchBoundary({ body: { input }, headers: new Headers() }))
      .toMatchObject({ allowed: false, reason: "uncertain_tool_outcome" });
  });

  test("allows historical completed ordinary tool calls before a new user task", () => {
    const input = [
      { type: "function_call", call_id: "c1", name: "read_file", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "contents" },
      { role: "user", content: "Start a new unrelated task." },
    ];
    expect(evaluateComboAgySwitchBoundary({ body: { input }, headers: new Headers() }))
      .toEqual({ allowed: true, kind: "new_task_entry" });
  });

  test("rejects a mandatory client tool choice at direct ACP entry", async () => {
    const toolRequest = { input: [{ role: "user", content: "Call the required function" }], tool_choice: "required" };
    expect(evaluateComboAgySwitchBoundary({
      body: toolRequest,
      headers: new Headers(),
      activeSession: { delegationSessionId: "s1", workspacePath: "repo", ownerPrincipal: "owner", lastResponseId: "resp_1" },
    })).toMatchObject({ allowed: false, reason: "unsupported_client_tool_choice" });
    const { pool, calls } = makeFakePool();
    const outcome = await executeComboAgyDelegationLocal({
      req: new Request("http://localhost/v1/responses", { method: "POST" }),
      body: toolRequest,
      comboId: "mix",
      config: makeConfig("repo"),
      pool,
      ownerPrincipal: "owner",
      lane: undefined,
      target: { provider: "antigravity-acp", model: "gemini-3.8-flash" },
      targetRoute: { providerName: "antigravity-acp", modelId: "gemini-3.8-flash" },
      responseModel: "combo/mix",
    });
    expect(outcome).toMatchObject({ ok: false, status: 409, errorCode: "agy_switch_unsupported_client_tool_choice" });
    expect(calls).toHaveLength(0);
  });

  test("closes a completed ACP session when no Responses lane can retain it", async () => {
    const ws = makeTempDir("ocx-cagy-unlaned-");
    const { pool } = makeFakePool();
    const closed: string[] = [];
    pool.closeSession = async id => { closed.push(id); return true; };
    const outcome = await executeComboAgyDelegationLocal({
      req: new Request("http://localhost/v1/responses", { method: "POST" }),
      body: { metadata: { cwd: ws }, input: "task" },
      comboId: "mix",
      config: makeConfig(ws),
      pool,
      ownerPrincipal: "owner",
      lane: undefined,
      target: { provider: "antigravity-acp", model: "gemini-3.8-flash" },
      targetRoute: { providerName: "antigravity-acp", modelId: "gemini-3.8-flash" },
      responseModel: "combo/mix",
    });
    expect(outcome).toMatchObject({ ok: true });
    if (outcome.ok) expect(outcome.sessionId).toBeUndefined();
    expect(closed).toEqual(["sess-agy-1"]);
    expect(lookupComboAgyLane(undefined, "mix", "owner")).toBeUndefined();
  });

  test.each([true, false])("blocks replay after prompt dispatch with cleanupUnconfirmed=%s", async cleanupUnconfirmed => {
    const ws = makeTempDir("ocx-cagy-cleanup-");
    const code = cleanupUnconfirmed ? "agy_cleanup_unconfirmed" : "agy_acp_protocol";
    const { pool } = makeFakePool({
      onRunTurn: async () => ({
        ...completedResult(""),
        status: "failed",
        observed: { ...completedResult("").observed, toolCallsObserved: 0 },
        diagnostics: { ...completedResult("").diagnostics, code, cleanupUnconfirmed },
      }),
    });
    const outcome = await executeComboAgyDelegationLocal({
      req: new Request("http://localhost/v1/responses", { method: "POST" }),
      body: { metadata: { cwd: ws }, input: "task" },
      comboId: "mix",
      config: makeConfig(ws),
      pool,
      ownerPrincipal: "owner",
      lane: undefined,
      target: { provider: "antigravity-acp", model: "gemini-3.8-flash" },
      targetRoute: { providerName: "antigravity-acp", modelId: "gemini-3.8-flash" },
      responseModel: "combo/mix",
    });
    expect(outcome).toMatchObject({ ok: false, retryable: false, errorCode: code });
    expect(isNonReplayableResponse(outcome.response)).toBe(true);
  });
});

describe("AGY tool handoff confirmation", () => {
  const call = { type: "function_call", call_id: "c1", name: "write_file", arguments: "{}" };
  const result = { type: "function_call_output", call_id: "c1", output: "done" };
  const developer = { role: "developer", content: "context" };
  const activeSession = { delegationSessionId: "s1", ownerPrincipal: "owner", workspacePath: "repo", lastResponseId: "resp_1" };
  const boundary = (body: unknown) => evaluateComboAgySwitchBoundary({ body, headers: new Headers(), activeSession });
  const blocked = { allowed: false, reason: "uncertain_tool_outcome" };
  const confirmed = { allowed: true, kind: "post_tool_boundary" };

  test("retained follow-ups require the active response and preserve the full instruction", () => {
    const instruction = "x".repeat(2_000) + " preserve this requirement";
    const input = [{ role: "assistant", content: "Earlier work" }, { role: "user", content: instruction }];
    expect(boundary({ input, previous_response_id: "resp_stale" })).toMatchObject({ kind: "new_task_entry" });
    expect(classifyAgyLaneContinuation({ input, previous_response_id: "resp_stale" }, new Headers(), activeSession))
      .toBe("stale_continuation");
    expect(classifyAgyLaneContinuation({ input: [{ role: "assistant", id: "msg_resp_agy_old" }] }, new Headers(), activeSession))
      .toBe("stale_continuation");
    expect(boundary({ input })).toMatchObject({ kind: "new_task_entry" });
    expect(boundary({ input, previous_response_id: "resp_1" })).toMatchObject({ kind: "active_agy_followup" });
    expect(buildStructuredAgyHandoffPrompt({ input }, "active_agy_followup").task).toBe(instruction);
  });

  test("refuses input images on new tasks and forced active-session follow-ups", () => {
    const imageInput = { input: [{ role: "user", content: [
      { type: "input_text", text: "Describe this" },
      { type: "input_image", image_url: "data:image/png;base64,AA==" },
    ] }] };
    expect(hasUnsupportedAgyInputImage(imageInput)).toBe(true);
    expect(evaluateComboAgySwitchBoundary({ body: imageInput, headers: new Headers() }))
      .toMatchObject({ allowed: false, reason: "unsupported_input_image" });
    const fileOnly = { input: [
      { role: "user", content: "Earlier task that must not be repeated" },
      { role: "assistant", content: "Completed the earlier task" },
      { role: "user", content: [{ type: "input_file", file_id: "file-1" }] },
    ] };
    expect(hasUnsupportedAgyInputImage(fileOnly)).toBe(true);
    expect(evaluateComboAgySwitchBoundary({ body: fileOnly, headers: new Headers() }))
      .toMatchObject({ allowed: false, reason: "unsupported_input_image", message: expect.stringContaining("files") });
    expect(buildStructuredAgyHandoffPrompt(fileOnly, "new_task_entry").task).toBe("Complete the requested task.");
    expect(evaluateComboAgySwitchBoundary({
      body: { ...imageInput, previous_response_id: "resp_1" }, headers: new Headers(), activeSession,
    })).toMatchObject({ allowed: false, reason: "unsupported_input_image" });
    expect(hasUnsupportedAgyInputImage({ input: [{ role: "assistant", content: [
      { type: "input_image", image_url: "data:image/png;base64,AA==" },
    ] }] })).toBe(false);
    expect(hasUnsupportedAgyInputImage({ input: [
      { role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,AA==" }] },
      { role: "assistant", content: "Handled the earlier image" },
      { role: "user", content: "Continue with the text-only update" },
    ] })).toBe(false);
    const postToolImageInput = { input: [
      { role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,AA==" }] },
      { role: "assistant", phase: "commentary", content: "Checking the image details" },
      { type: "function_call", call_id: "c1", name: "read_file", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "file contents" },
    ] };
    expect(hasUnsupportedAgyInputImage(postToolImageInput)).toBe(true);
    expect(evaluateComboAgySwitchBoundary({ body: postToolImageInput, headers: new Headers() }))
      .toMatchObject({ allowed: false, reason: "unsupported_input_image" });
    const progress = { role: "assistant", content: "I will inspect the project." };
    expect(boundary({ input: [...imageInput.input, progress, call, result] }))
      .toMatchObject({ allowed: false, reason: "unsupported_input_image" });
    expect(boundary({ input: [...imageInput.input, { role: "assistant", content: "Done" },
      { role: "user", content: "Check the text" }, progress, call, result] })).toEqual(confirmed);
  });

  test("retained follow-ups do not revive an old instruction when the current user item is metadata", () => {
    const body = { previous_response_id: "resp_1", input: [
      { role: "user", content: "Earlier instruction that must not be sent again" },
      { role: "assistant", content: "Completed the earlier instruction" },
      { role: "user", content: "<environment_context><cwd>repo</cwd></environment_context>" },
    ] };

    expect(classifyAgyLaneContinuation(body, new Headers(), activeSession)).toBe("same_task_followup");
    expect(buildStructuredAgyHandoffPrompt(body, "active_agy_followup").task).toBe("Continue the current task.");
  });

  test("stale response and AGY assistant ids take precedence over prose task markers", () => {
    expect(classifyAgyLaneContinuation({
      previous_response_id: "resp_old",
      input: [{ role: "user", content: "new task: please do this" }],
    }, new Headers(), activeSession)).toBe("stale_continuation");
    expect(classifyAgyLaneContinuation({
      input: [
        { role: "assistant", id: "msg_resp_agy_old" },
        { role: "user", content: "new task: please do this" },
      ],
    }, new Headers(), activeSession)).toBe("stale_continuation");
    expect(classifyAgyLaneContinuation({
      previous_response_id: "resp_old",
      metadata: { task_boundary: "new" },
      input: [{ role: "user", content: "new task: please do this" }],
    }, new Headers(), activeSession)).toBe("new_task");
  });

  test("skips empty current-user metadata within a turn without reviving prior-turn tasks", () => {
    const sameTurn = {
      previous_response_id: "resp_1",
      input: [
        { role: "user", content: "new task: do this" },
        { role: "assistant", phase: "commentary", content: "Checking now" },
        { role: "user", content: "<user_instructions>metadata only</user_instructions>" },
        { role: "user", content: "  \n  " },
      ],
    };
    expect(classifyAgyLaneContinuation(sameTurn, new Headers(), activeSession)).toBe("new_task");

    const priorTurnOnly = {
      previous_response_id: "resp_1",
      input: [
        { role: "user", content: "new task: prior work" },
        { role: "assistant", content: "Finished that task" },
        { role: "user", content: "<environment_context><cwd>repo</cwd></environment_context>" },
      ],
    };
    expect(classifyAgyLaneContinuation(priorTurnOnly, new Headers(), activeSession)).toBe("same_task_followup");
  });
  test("keeps the task when Codex metadata follows it at handoff", () => {
    const body = { input: [
      { role: "user", content: "Finish the requested edit" },
      { role: "assistant", phase: "commentary", content: "Working on it" },
      { type: "function_call", call_id: "c1", name: "apply_patch", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "completed" },
      { role: "user", content: "<user_instructions>metadata only</user_instructions>" },
    ] };
    expect(buildStructuredAgyHandoffPrompt(body, "new_task_entry").task).toBe("Finish the requested edit");
    expect(buildStructuredAgyHandoffPrompt(body, "post_tool_boundary").task).toBe("Finish the requested edit");
  });

  test.each([false, true])("quota failover requires a confirmed computer action before switching to AGY (redirect=%s)", async redirect => {
    const config = makeConfig("repo", {
      blockedModelRedirects: { "gpt-6-luna": "antigravity-acp/gemini-3.8-flash" },
      combos: { mix: { strategy: "failover", targets: [
        { provider: "openai", model: "gpt-6.1-sol" },
        redirect ? { provider: "openai", model: "gpt-6-luna" } : { provider: "antigravity-acp", model: "gemini-3.8-flash" },
      ] } },
    });
    const combo = getCombo(config, "mix")!;
    const computer = { type: "computer_call", call_id: "click", action: { type: "click", button: "left", x: 10, y: 20 } };
    const screenshot = { type: "computer_screenshot", file_id: "file-1" };
    const check = (output: unknown, call_id = "click") => checkToolLoopQuotaSwitchToAgy({
      config, combo, headers: new Headers(),
      body: { input: [computer, { type: "computer_call_output", call_id, output }] },
    });
    for (const refusal of [check("failed"), check("permission denied"), check("ok", "other"), check(screenshot),
      check([{ type: "input_text", text: "click failed" }, screenshot])]) {
      expect(refusal).toBeInstanceOf(Response);
      if (refusal instanceof Response) {
        expect(refusal.status).toBe(409);
        expect(await refusal.json()).toMatchObject({ error: { code: "agy_switch_uncertain_tool_outcome" } });
      }
    }
    expect(check("ok")).toBe("allow");
  });

  test("pairs statusless Codex results by call_id across parallel calls and commentary", () => {
    const body = { input: [
      { role: "user", content: "Finish the edit" },
      { ...call, id: "fc_1", name: "read_file" },
      { type: "reasoning", summary: [] },
      { type: "custom_tool_call", call_id: "c2", name: "apply_patch", input: "patch" },
      { type: "message", role: "assistant", phase: "commentary", content: "Checking changes" },
      { type: "custom_tool_call_output", call_id: "c2", output: [{ type: "input_text", text: "Success. Updated files" }] },
      developer, { ...result, output: "file contents" }, developer,
    ] };
    expect(boundary(body)).toEqual(confirmed);
    const prompt = buildStructuredAgyHandoffPrompt(body, "post_tool_boundary");
    expect(prompt.parts?.confirmedToolResults).toBe("- apply_patch: (patch) Success. Updated files\n- read_file: ({}) file contents");
    expect(prompt.task).toBe("Finish the edit");
  });

  test("recognizes Codex shell aliases, JSON and text exit envelopes, and tool search", () => {
    const shell = { type: "local_shell_call", id: "c1", action: { type: "exec", command: ["pwd"] } };
    expect(boundary({ input: [shell, { ...result, output: ' {"exit_code":0,"output":"ok"}' }] })).toEqual(confirmed);
    expect(boundary({ input: [shell, { ...result, type: "local_shell_call_output" }] })).toEqual(confirmed);
    expect(boundary({ input: [{ ...call, name: "exec_command" },
      { ...result, output: "Chunk ID: abc\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\ntimeout handling test passed" },
    ] })).toEqual(confirmed);
    expect(boundary({ input: [
      { type: "tool_search_call", call_id: "q", arguments: { query: "files" } },
      { type: "tool_search_output", call_id: "q", status: "completed", execution: "client", tools: [] },
    ] })).toEqual(confirmed);
    expect(boundary({ input: [
      { type: "tool_search_call", call_id: "q", arguments: { query: "files" } },
      { type: "tool_search_output", call_id: "q", status: "completed", execution: "client", tools: [{ name: "read_file" }] },
    ] })).toMatchObject(blocked);
  });

  test("checks the helper result inside Codex Code Mode output", () => {
    const exec = { type: "custom_tool_call", name: "exec", call_id: "c1", input: "text(await tools.exec_command({cmd:'pwd'}))" };
    const run = (payload: string) => boundary({ input: [exec, {
      type: "custom_tool_call_output", call_id: "c1",
      output: [{ type: "input_text", text: "Script completed\nWall time 0.2 seconds\nOutput:\n" + payload }],
    }] });
    expect(run('{"output":"timeout handling test passed","exit_code":0}')).toEqual(confirmed);
    expect(run('{"output":"Process running with session ID 123","exit_code":0}')).toMatchObject(blocked);
    expect(run('{"output":"partial","exit_code":1}')).toMatchObject(blocked);
    expect(run('{"output":"starting","session_id":123}')).toMatchObject(blocked);
    expect(run("")).toMatchObject(blocked);
    expect(run("apply_patch verification failed: missing context")).toMatchObject(blocked);
  });

  test("unknown client tools cannot hand off a partially failed write", () => {
    expect(boundary({ input: [
      { ...call, name: "update_record" },
      { ...result, output: "Error: update failed after changing the record" },
    ] })).toMatchObject(blocked);
  });

  test("refuses tool results whose image or file content cannot be represented in the prompt", () => {
    const body = { input: [{ ...call, name: "view_image" }, { ...result, output: [
      { type: "input_text", text: "Screenshot" },
      { type: "input_image", image_url: "data:image/png;base64,AA==" },
    ] }] };
    expect(boundary(body)).toMatchObject(blocked);
    expect(buildStructuredAgyHandoffPrompt(body, "post_tool_boundary").parts).toBeUndefined();

    const fileBody = { input: [{ ...call, name: "read_file" }, { ...result, output: [
      { type: "input_text", text: "File attached" },
      { type: "input_file", file_id: "file-1" },
    ] }] };
    expect(boundary(fileBody)).toMatchObject(blocked);
    expect(buildStructuredAgyHandoffPrompt(fileBody, "post_tool_boundary").parts).toBeUndefined();
  });

  test("keeps system and developer constraints without replaying metadata for every handoff", () => {
    const input = [{ role: "system", content: "Do not edit" }, { role: "developer", content: [
      { type: "input_text", text: "<environment_context>hidden</environment_context>Only inspect" },
    ] }, { role: "user", content: "Fix this" }];
    for (const kind of ["new_task_entry", "active_agy_followup", "post_tool_boundary"] as const) {
      const body = { instructions: "Report first", input: kind === "post_tool_boundary" ? [...input, call, result] : input };
      const prompt = buildStructuredAgyHandoffPrompt(body, kind);
      expect(prompt.contextSummary).toContain("Report first\nsystem: Do not edit\ndeveloper: Only inspect");
      expect(prompt.contextSummary).not.toContain("hidden");
    }
  });

  test("preserves the full current instruction in new and retained tasks", () => {
    const input = [{ role: "user", content: "Old task" }, { role: "assistant", content: "Done" },
      { role: "user", content: "Fix the parser" }, { role: "user", content: "<user_instructions>metadata</user_instructions>" },
      { role: "user", content: "Use existing tests" }];
    for (const kind of ["new_task_entry", "active_agy_followup"] as const) {
      expect(buildStructuredAgyHandoffPrompt({ input }, kind).task).toBe("Fix the parser\nUse existing tests");
    }
  });
  test("requires every shell outcome to be successful and preserves earlier confirmed actions", () => {
    const shell = { type: "shell_call", call_id: "sh", action: { commands: ["pwd"] } };
    const ok = { stdout: "workspace", stderr: "", outcome: { type: "exit", exit_code: 0 } };
    const body = (output: unknown[]) => ({ input: [
      call, { ...result, output: "old output" }, shell, { type: "shell_call_output", call_id: "sh", output },
    ] });
    expect(boundary(body([ok]))).toEqual(confirmed);
    for (const field of ["text", "output", "content", "message"]) {
      expect(boundary(body([{ stdout: "release_id=R42", [field]: "execution status unknown" }]))).toMatchObject(blocked);
    }
    const summary = (part: object) => buildStructuredAgyHandoffPrompt(body([{ ...ok, ...part }]), "post_tool_boundary").parts?.confirmedToolResults;
    const stdout = "a".repeat(400), stderr = "b".repeat(400), mirrored = "a".repeat(650);
    expect(summary({ stdout: mirrored, output: mirrored })).toContain(mirrored);
    expect(summary({ stdout, stderr, text: stdout + "\n" + stderr })).toContain(stdout + "\n" + stderr);
    expect(summary({ stdout: "processed", stderr: "processed" })).toContain("processed\nprocessed");
    expect(summary({ stdout: "", stderr: "release_id=R42" })).toContain("release_id=R42");
    expect(boundary(body([{ ...ok, stdout: '{"success":false,"timed_out":true}' }]))).toMatchObject(blocked);
    expect(buildStructuredAgyHandoffPrompt(body([ok]), "post_tool_boundary").parts?.confirmedToolResults).toContain("write_file: ({}) old output");
    const tail = body([ok]).input.slice(2);
    const multi = [{ role: "user", content: "Append" }, call, result, { role: "user", content: "Also check" }, ...tail];
    expect(buildStructuredAgyHandoffPrompt({ input: multi }, "post_tool_boundary").parts?.confirmedToolResults).toContain("write_file:");
    const progress = { role: "assistant", content: "Checking results" };
    expect(boundary({ input: [call, progress, ...tail] })).toMatchObject(blocked);
    expect(boundary({ input: [call, { ...result, output: "x".repeat(1170) }, progress, ...tail] })).toMatchObject(blocked);
    expect(boundary({ input: [call, progress, { role: "user", content: "New task" }, ...tail] })).toEqual(confirmed);
    expect(buildStructuredAgyHandoffPrompt(body([ok]), "post_tool_boundary").parts?.confirmedToolResults).toContain("- shell: ({\"commands\":[\"pwd\"]}) workspace");
    expect(boundary(body([ok, { ...ok, outcome: { type: "timeout" } }]))).toMatchObject(blocked);
    expect(boundary(body([ok, { ...ok, outcome: { type: "exit", exit_code: 2 } }]))).toMatchObject(blocked);
  });
  test("refuses a completed mutating call without its action payload", () => {
    expect(boundary({ input: [{ ...call, arguments: undefined }, result] })).toMatchObject(blocked);
  });
  test("refuses handoff when action arguments exceed the complete-payload limit", () => {
    const oversized = { ...call, arguments: { command: "x".repeat(1_300) } };
    expect(boundary({ input: [oversized, result] })).toMatchObject(blocked);
  });

  test("refuses handoff when a many-item batch cannot fit completely", () => {
    const pairs = Array.from({ length: 4 }, (_, index) => {
      const callId = `c${index}`;
      return [
        { ...call, call_id: callId, arguments: { note: "n".repeat(100) } },
        { ...result, call_id: callId, output: "o".repeat(250) },
      ];
    });
    const input = [...pairs.map(pair => pair[0]), ...pairs.map(pair => pair[1])];
    expect(boundary({ input })).toMatchObject(blocked);
  });

  test.each([
    ["orphan", [result]],
    ["missing call ID", [{ ...call, call_id: undefined, id: "c1" }, result]],
    ["blank result ID", [call, { ...result, call_id: " " }]],
    ["duplicate call", [call, developer, call, result]],
    ["duplicate result", [call, result, developer, result]],
    ["duplicate masking a missing result", [call, { ...call, call_id: "c2" }, result, result]],
    ["extra result", [call, result, { ...result, call_id: "other" }]],
    ["wrong result type", [call, { ...result, type: "custom_tool_call_output" }]],
    ["unknown result type", [call, { ...result, type: "other_output" }]],
    ["dangling call", [call, developer]],
    ["system after uncertain result", [call, { ...result, output: "execution status unknown" }, { role: "system", content: "context" }]],
    ["pre-tool progress", [{ role: "user", content: "Edit" }, { role: "assistant", content: "Checking" }, call, { ...result, output: "Process running with session ID 123" }, { role: "user", content: "Continue" }]],
    ["follow-up after uncertain result", [{ role: "user", content: "Append once" }, call, { ...result, output: "execution status unknown" }, { role: "user", content: "Continue" }]],
    ["missing parallel result", [call, { ...call, call_id: "c2" }, result]],
    ["missing output", [call, { type: result.type, call_id: "c1", status: "completed" }]],
    ["null output", [call, { ...result, output: null, status: "completed" }]],
    ["empty object", [call, { ...result, output: {} }]],
    ["empty parts", [call, { ...result, output: [] }]],
    ["blank output", [call, { ...result, output: " " }]],
    ["unfinished call", [{ ...call, status: "in_progress" }, result]],
    ["unknown status", [call, { ...result, status: "unverified" }]],
    ["unsuccessful tool search", [{ type: "tool_search_call", call_id: "q" }, { type: "tool_search_output", call_id: "q", tools: [], status: "failed" }]],
  ] as const)("blocks %s even on an active lane", (_, input) => {
    const body = { input, previous_response_id: "resp_1" };
    expect(boundary(body)).toMatchObject(blocked);
    expect(classifyAgyLaneContinuation(body, new Headers(), activeSession)).toBe("new_task");
  });

  test.each([
    ["top-level error", { error: { message: "write failed" } }],
    ["nested error", { output: { isError: true, text: "partial" } }],
    ["nested unsuccessful", { output: { success: false, output: "partial" } }],
    ["JSON exit", { output: '{"output":"partial","metadata":{"exit_code":2}}' }],
    ["nonzero exit", { output: { exitCode: 1, output: "partial" } }],
    ["array error", { output: [{ type: "input_text", text: "ok" }, { type: "input_text", text: "Exit code: 1" }] }],
    ["process failure", { output: "Process exited with code 1\nOutput:\npartial" }],
    ["negative exit code", { output: "Process exit code: -1\nOutput:\npartial" }],
    ["running process", { output: "Process running with session ID 42" }],
    ["running cell", { output: "Script running with cell ID 42" }],
    ["failed patch", { output: "apply_patch verification failed: missing context" }],
    ["interrupted write", { output: "Error: permission denied" }],
    ["synthetic placeholder", { output: "[ocx] no tool result was recorded for this tool call" }],
  ] as const)("blocks %s despite completed transport status", (_, fields) => {
    expect(boundary({ input: [{ ...call, name: "exec_command" }, { ...result, status: "completed", ...fields }] }))
      .toMatchObject(blocked);
  });

  test("blocks Chat tool continuations and pending calls but preserves new user turns", () => {
    const assistant = { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "write_file", arguments: "{}" } }] };
    const messages = [assistant, { role: "tool", tool_call_id: "c1", content: "done" }, developer];
    expect(boundary({ messages })).toMatchObject(blocked);
    expect(boundary({ messages, input: [] })).toMatchObject(blocked);
    expect(boundary({ messages: [assistant] })).toMatchObject(blocked);
    expect(boundary({ messages: [{ role: "function", name: "write_file", content: "done" }] })).toMatchObject(blocked);
    expect(boundary({ messages: [...messages, { role: "user", content: "new request" }] })).toEqual({ allowed: true, kind: "new_task_entry" });
  });

  test("rejects an unconfirmed mutation before dispatch and never summarizes it as completed", async () => {
    const body = { input: [call, { ...result, output: "write failed" }] };
    const { pool, calls } = makeFakePool();
    const outcome = await executeComboAgyDelegationLocal({
      req: new Request("http://localhost/v1/responses", { method: "POST" }),
      body, comboId: "mix", config: makeConfig("repo"), pool,
      target: { provider: "antigravity-acp", model: "gemini-3.8-flash" },
      targetRoute: { providerName: "antigravity-acp", modelId: "gemini-3.8-flash" },
      responseModel: "combo/mix", lane: "handoff", ownerPrincipal: "owner",
    });
    expect(outcome).toMatchObject({ ok: false, status: 409, errorCode: "agy_switch_uncertain_tool_outcome", retryable: false });
    expect(calls).toHaveLength(0);
    expect(buildStructuredAgyHandoffPrompt(body, "post_tool_boundary").parts).toBeUndefined();
  });
});

describe("Phase 2: AGY inside standard Responses Combos", () => {
  test("rejects remote delegation without an authenticated principal before ACP dispatch", async () => {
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
  });

  test("a delegated prompt consumes exactly one budget reservation and a denied prompt refunds it", async () => {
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
  });

  test("removal between admission and gate creation blocks the send", () => {
    const cfg = makeConfig(makeTempDir("ocx-admit-"), {
      apiKeys: [{ id: "fixture", name: "fixture", key: "ocx_data_" + "a".repeat(40), createdAt: "2026-01-01T00:00:00.000Z" }],
    });
    const gate = createComboKeyScope(cfg, { ...cfg, apiKeys: [] }, {
      admission: { kind: "configured", keyId: "fixture", source: "dedicated" },
    });
    expect(gate.keyRemoved()).toBe(true);
  });

  test("reports first output once per new and retained AGY turn", async () => {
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
  });

  test.each([false, true])("live key removal refuses AGY before prompting (active follow-up: %s)", async reuse => {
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
  });

  test("selects the latest environment cwd in a forked or resumed Windows conversation", () => {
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
  });

  test("ignores environment tags quoted by the user or returned by tools", () => {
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
  });

  test("authorizes only the current environment cwd and never retries a stale allowed cwd", async () => {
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
  });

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

  test("an explicit Responses wire override does not launch an ACP task", async () => {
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
  });

  test("AGY receives the combo-normalized reasoning effort", async () => {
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

  test("JEV decision treats an exhausted target in a non-JEV decision combo as exhausted", async () => {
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
    const first = await executeComboResponsesLocal(
      new Request("http://localhost/v1/responses", { method: "POST", headers: laneHeaders }),
      { model: "combo/mix", metadata: { cwd: ws, executionMode: "default" }, input: [{ role: "user", content: "Initial task" }] },
      "mix",
      cfg,
      { model: "combo/mix", provider: "combo" },
      { translatorBudget: createTranslatorBudget(), replayPrincipal: { clientPrincipalId: "owner-1" } },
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
      { translatorBudget: createTranslatorBudget(), replayPrincipal: { clientPrincipalId: "owner-1" } },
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

    const followJson = await followUp.clone().json() as { id: string };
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
      { translatorBudget: createTranslatorBudget(), replayPrincipal: { clientPrincipalId: "owner-1" } },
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
      { translatorBudget: createTranslatorBudget(), replayPrincipal: { clientPrincipalId: "owner-1" } },
      { handleResponses: async () => new Response("never", { status: 500 }) } as never,
    );
    expect(third.status).toBe(200);
    expect(calls[2]?.sessionId).toBeUndefined();
  });

  test.each(["ineligible", "unresolved"])("refuses same-task follow-up after the ACP binding becomes unavailable (%s)", async reason => {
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
    expect(await unavailable?.json()).toMatchObject({ error: { code: "session_not_found" } });
    expect(lookupComboAgyLane(lane, "mix", "owner")).toBeUndefined();
    expect(await tryComboAgyActiveFollowup({ ...request, body: { previous_response_id: "resp_gpt_new" } })).toBeNull();
    expect(calls).toHaveLength(0);
  });

  test("AGY lane registry isolates principals and forgetting one binding preserves the other", () => {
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
  });

  const linkType = process.platform === "win32" ? "junction" : "dir";
  const canCreateLink = (() => {
    const root = mkdtempSync(join(tmpdir(), "ocx-link-probe-"));
    try {
      mkdirSync(join(root, "target"));
      symlinkSync(join(root, "target"), join(root, "link"), linkType);
      return true;
    } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
      throw error;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  })();

  test.skipIf(!canCreateLink)("rejects a workspace link escaping the authorized root", async () => {
    const root = makeTempDir("ocx-cagy-link-");
    const allowed = join(root, "allowed"), outside = join(root, "outside"), configDir = join(root, "config");
    mkdirSync(allowed); mkdirSync(outside); mkdirSync(configDir);
    const escapeLink = join(allowed, "escape");
    symlinkSync(outside, escapeLink, linkType);
    const escaped = await authorizeComboAgyWorkspaceAndSession({
      config: makeConfig(allowed), body: { metadata: { cwd: escapeLink } },
      headers: new Headers(), ownerPrincipal: "u1", configDir,
    });
    expect(escaped).toMatchObject({ ok: false, code: "workspace_not_authorized" });
  });

  test("enforces multi-layer workspace and session authorization (missing, disabled, unapproved, mismatch)", async () => {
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
      body: { input: [{ role: "user", content: "do not replay this task" }, { type: "compaction_trigger" }] },
      headers: new Headers(),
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
    expect(isLaneSwitchedToAgy("lane-8", "u1")).toBe(true);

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
    const dispatch = (pool: AgyDelegationSessionPool, lane: string) => executeComboAgyDelegationLocal({
      req: new Request("http://localhost/v1/responses", { method: "POST" }),
      body: { metadata: { cwd: ws }, input: "task" },
      comboId: "mix",
      config: cfg,
      target: { provider: "antigravity-acp", model: "gemini-3.8-flash" },
      targetRoute: { providerName: "antigravity-acp", modelId: "gemini-3.8-flash" },
      responseModel: "combo/mix",
      lane,
      ownerPrincipal: "u1",
      pool,
      configDir,
    });
    const cancelled = await dispatch(cancelPool, "lane-c");
    expect(cancelled.ok).toBe(false);
    if (!cancelled.ok) expect(cancelled.status).toBe(499);

    const partial = completedResult("Edited the first file");
    const interrupted = await dispatch(makeFakePool({ onRunTurn: async () => ({
      ...partial, status: "partial", sessionId: undefined, completion: { ...partial.completion, stopReason: "max_tokens" },
    }) }).pool, "lane-partial");
    const payload = await interrupted.response.json() as { output: unknown[] };
    const resume = buildStructuredAgyHandoffPrompt({ input: [
      { role: "user", content: "Old task" }, { role: "assistant", content: "Done" },
      { role: "user", content: "Edit both files" }, ...payload.output, { role: "user", content: "Continue" },
    ] }, "new_task_entry");
    expect(resume.task).toBe("Edit both files\nContinue");
    expect(resume.contextSummary).toContain("Edited the first file");

    const { pool: cooldownPool } = makeFakePool({
      checkAdmission: () => ({
        allowed: false,
        kind: "rate_limit_cooldown",
        code: "agy_cooldown_active",
        status: "quota_exhausted",
        retryable: true,
        retryAfterMs: 30_000,
        message: "rate limited",
      }),
    });
    const rateLimited = await dispatch(cooldownPool, "lane-r");
    expect(rateLimited.ok).toBe(false);
    expect(isNonReplayableResponse(rateLimited.response)).toBe(false);
    if (!rateLimited.ok) expect(rateLimited).toMatchObject({ status: 429, retryable: true });

    const { pool: forbiddenPool } = makeFakePool({
      onRunTurn: async () => {
        const result = completedResult("");
        return { ...result, status: "unavailable", diagnostics: {
          ...result.diagnostics, code: "agy_access_forbidden", doNotRetry: true,
        } };
      },
    });
    const forbidden = await dispatch(forbiddenPool, "lane-forbidden");
    expect(forbidden).toMatchObject({ ok: false, status: 403, retryable: false });
    expect(isNonReplayableResponse(forbidden.response)).toBe(true);
    expect(await forbidden.response.json()).toMatchObject({ error: { type: "permission_error", code: "agy_access_forbidden" } });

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
    const authBlocked = await dispatch(authPool, "lane-a");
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

describe("new task admission with a retained ACP binding", () => {
  function setup(content: unknown = "Check this") {
    const ws = makeTempDir("ocx-cagy-replace-");
    const { pool, calls } = makeFakePool({ hasSession: () => true });
    const reclaimed: string[] = [];
    pool.reclaimIdle = async id => { reclaimed.push(id); return true; };
    setComboAgySessionPoolForTests(pool);
    const headers = { "content-type": "application/json", "session-id": "lane-replace" };
    const lane = sessionLaneIdFromRequest(new Headers(headers))!;
    const current = () => lookupComboAgyLane(lane, "mix", "owner");
    const old = { lane, comboId: "mix", provider: "antigravity-acp", model: "gemini-3.8-flash",
      delegationSessionId: "old", workspacePath: ws, ownerPrincipal: "owner", executionMode: "default" as const,
      lastResponseId: "resp_agy_old" };
    rememberComboAgyLane(old);
    const send = (cwd: string, child?: (request: Request) => Promise<Response>, followup = false,
      sendBudget?: ReturnType<typeof createRequestExecutionBudget>, previous = old.lastResponseId) => executeComboResponsesLocal(
      new Request("http://localhost/v1/responses", { method: "POST", headers }),
      { model: "combo/mix", metadata: { cwd, ...(!followup && { task_boundary: "new" }) },
        ...(followup && { previous_response_id: previous }), input: [{ role: "user", content }] },
      "mix",
      makeConfig(ws, { combos: { mix: { strategy: "failover", targets: [
        child ? { provider: "openai", model: "gpt-6-luna" } : { provider: old.provider, model: old.model },
      ] } } }),
      { model: "combo/mix", provider: "combo" },
      { translatorBudget: createTranslatorBudget(), replayPrincipal: { clientPrincipalId: "owner" }, sendBudget },
      { handleResponses: child ?? (() => { throw new Error("unexpected provider"); }) } as never,
    );
    return { ws, old, send, current, calls, reclaimed, pool };
  }

  test.each([0, 31])("a refused follow-up completes deferred native retirement after %d minutes", minutes => {
    const { pool } = makeFakePool(), reclaimed: string[] = [];
    pool.reclaimIdle = async id => { reclaimed.push(id); return true; }; setComboAgySessionPoolForTests(pool);
    const prior = { lane: "lane-deferred-retirement", comboId: "mix", provider: "antigravity-acp", model: "gemini-3.8-flash",
      delegationSessionId: "old", workspacePath: "C:/repo", ownerPrincipal: "owner", executionMode: "default" as const };
    rememberComboAgyLane(prior); const bound = lookupComboAgyLane(prior.lane, prior.comboId, prior.ownerPrincipal)!;
    const nativePrior = { ...bound }, release = claimComboAgyLane(prior.lane, prior.comboId, prior.ownerPrincipal, bound)!;
    retireComboAgyLane(nativePrior); expect(lookupComboAgyLane(prior.lane, prior.comboId, prior.ownerPrincipal)).toBe(bound); expect(reclaimed).toEqual([]);
    bound.updatedAt -= minutes * 60_000; release(false); expect(lookupComboAgyLane(prior.lane, prior.comboId, prior.ownerPrincipal)).toBeUndefined(); expect(reclaimed).toEqual(["old"]);
  });

  test("image-only input is refused before ACP dispatch but preserved on GPT", async () => {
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
  });

  test("Chat translation preserves automatic compaction refusal before ACP selection", async () => {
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
  });

  test("union image degradation cannot silently drop the image for a text-only ACP task", async () => {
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
  });

  test("unwritable compaction history refuses dispatch and releases the lane claim", async () => {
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
  });

  test.each([false, true])("budget refusal preserves exactly the prior AGY history (existing: %s)", async existing => {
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
  });

  test("two fresh prompts cannot both claim an unbound lane", async () => {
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
  });

  test("a refused workspace keeps the old session available to its next follow-up", async () => {
    const { ws, send, current, calls, reclaimed } = setup();
    expect((await send(makeTempDir("ocx-denied-"))).status).toBe(403);
    expect(current()?.delegationSessionId).toBe("old");
    expect(reclaimed).toEqual([]);
    expect((await send(ws, undefined, true)).status).toBe(200);
    expect(calls[0]?.sessionId).toBe("old");
  });

  test("ordinary routing refusal preserves the old session", async () => {
    const { ws, send, current, reclaimed } = setup();
    expect((await send(ws, async () => new Response("denied", { status: 403 }))).status).toBe(403);
    expect(current()?.delegationSessionId).toBe("old");
    expect(reclaimed).toEqual([]);
  });

  test("ordinary routing retires the old session after a successful replacement", async () => {
    const { ws, send, current, reclaimed } = setup();
    expect((await send(ws, async () => Response.json({ id: "resp_new" }))).status).toBe(200);
    expect(current()).toBeUndefined();
    expect(reclaimed).toEqual(["old"]);
  });

  test("final prompt refusal leaves the reclaimed session bound for cold resume", async () => {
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
  });

  test("late native success preserves a newer same-session continuation", async () => {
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
  });

  test("an older native completion cannot reclaim a follow-up during ACP setup", async () => {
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
  });

  test("a newer native replacement retires a refresh from an earlier ACP prompt", async () => {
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
  });

  test("a stale replacement cannot reclaim a same-session lane from a newer turn", async () => {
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
  });

  test("a stale replacement cannot claim a same-session refresh during ACP setup", async () => {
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
  });

  test("a refused follow-up restores its turn so a pending native replacement can retire it", async () => {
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
  });

  test("a different replacement before prompt admission blocks a stale new task", async () => {
    const { ws, old, current, send, pool, calls } = setup();
    const run = pool.runTurn;
    pool.runTurn = (req, options) => {
      rememberComboAgyLane({ ...old, delegationSessionId: "other", lastResponseId: "resp_agy_other" });
      return run(req, options);
    };
    expect((await send(ws)).status).toBe(409);
    expect(current()?.delegationSessionId).toBe("other");
    expect(calls).toHaveLength(0);
  });

  test("a final refusal at the idle TTL preserves the same response for retry", async () => {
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
  });

  test("an admitted follow-up outlives the original idle TTL and publishes a fresh response", async () => {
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
  });

  test("a slow ACP follow-up cannot overwrite its admitted replacement", async () => {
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
  });

  test("late completion never retires a newer binding", async () => {
    const { ws, old, send, current } = setup();
    const response = await send(ws, async () => {
      rememberComboAgyLane({ ...old, delegationSessionId: "newer", lastResponseId: "resp_agy_newer" });
      return Response.json({ id: "resp_new" });
    });
    expect(response.status).toBe(200);
    expect(current()?.delegationSessionId).toBe("newer");
  });
});
