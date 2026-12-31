import { expect } from "bun:test";
import { evaluateComboAgySwitchBoundary } from "../../src/task-delegation-combo/combo-agy-handoff";
import { lookupComboAgyLane } from "../../src/task-delegation-combo/combo-agy-session-registry";
import { isNonReplayableResponse } from "../../src/lib/upstream-retry";
import { executeComboAgyDelegationLocal, makeTempDir, completedResult, makeFakePool, makeConfig, call, result, activeSession, restoreFixture } from "./combo-acp-fixture";

function assertRejectsNonemptyToolSearchResultsFollowedByAnUnrelatedText() {
  try {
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
  } finally {
    restoreFixture();
  }
}

function assertBlocksANewInstructionAfterAPendingChatToolCall() {
  try {
    const messages = [
      { role: "user", content: "Edit" },
      { role: "assistant", tool_calls: [{ id: "call-1", type: "function", function: { name: "edit", arguments: "{}" } }] },
      { role: "user", content: "Continue" },
    ];
    expect(evaluateComboAgySwitchBoundary({ body: { messages }, headers: new Headers() })).toMatchObject({ allowed: false });
  } finally {
    restoreFixture();
  }
}

function assertBlocksAdditionalToolsBeforeAConfirmedHandoffBatch() {
  try {
    const input = [
      { type: "additional_tools", tools: [{ type: "function", name: "read_file" }] },
      { type: "function_call", call_id: "c2", name: "pwd", arguments: "{}" },
      { type: "function_call_output", call_id: "c2", output: "repo" },
    ];
    expect(evaluateComboAgySwitchBoundary({ body: { input }, headers: new Headers() }))
      .toMatchObject({ allowed: false, reason: "uncertain_tool_outcome" });
  } finally {
    restoreFixture();
  }
}

function assertAllowsHistoricalCompletedOrdinaryToolCallsBeforeANewUser() {
  try {
    const input = [
      { type: "function_call", call_id: "c1", name: "read_file", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "contents" },
      { role: "user", content: "Start a new unrelated task." },
    ];
    expect(evaluateComboAgySwitchBoundary({ body: { input }, headers: new Headers() }))
      .toEqual({ allowed: true, kind: "new_task_entry" });
  } finally {
    restoreFixture();
  }
}

async function assertRejectsAMandatoryClientToolChoiceAtDirectACPEntry() {
  try {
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
  } finally {
    restoreFixture();
  }
}

async function assertClosesACompletedACPSessionWhenNoResponsesLaneCan() {
  try {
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
  } finally {
    restoreFixture();
  }
}

async function assertHonorsAnExplicitNoRetryDecisionBeforeACPPromptAdmission() {
  try {
    const ws = makeTempDir("ocx-cagy-replay-");
    const { pool } = makeFakePool();
    const result = completedResult("");
    pool.runTurn = async () => ({
      ...result, status: "invalid_request", observed: { ...result.observed, toolCallsObserved: 0 },
      diagnostics: { ...result.diagnostics, code: "agy_model_temporarily_excluded", retryable: false },
    });
    const outcome = await executeComboAgyDelegationLocal({
      req: new Request("http://localhost/v1/responses", { method: "POST" }),
      body: { metadata: { cwd: ws }, input: "task" },
      comboId: "mix", config: makeConfig(ws), pool, ownerPrincipal: "owner", lane: undefined,
      target: { provider: "antigravity-acp", model: "gemini-3.8-flash" },
      targetRoute: { providerName: "antigravity-acp", modelId: "gemini-3.8-flash" },
      responseModel: "combo/mix",
    });
    expect(outcome).toMatchObject({ ok: false, retryable: false, errorCode: "agy_model_temporarily_excluded" });
    expect(isNonReplayableResponse(outcome.response)).toBe(true);
  } finally {
    restoreFixture();
  }
}

async function assertBlocksReplayAfterPromptDispatchWithCleanupUnconfirmed() {
  for (const cleanupUnconfirmed of [true, false] as const) {
    try {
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
    } finally {
      restoreFixture();
    }
  }
}

export async function assertAcpClientTools() {
  assertRejectsNonemptyToolSearchResultsFollowedByAnUnrelatedText();
  assertBlocksANewInstructionAfterAPendingChatToolCall();
  assertBlocksAdditionalToolsBeforeAConfirmedHandoffBatch();
  assertAllowsHistoricalCompletedOrdinaryToolCallsBeforeANewUser();
  await assertRejectsAMandatoryClientToolChoiceAtDirectACPEntry();
  await assertClosesACompletedACPSessionWhenNoResponsesLaneCan();
  await assertHonorsAnExplicitNoRetryDecisionBeforeACPPromptAdmission();
  await assertBlocksReplayAfterPromptDispatchWithCleanupUnconfirmed();
}
