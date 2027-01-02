import { expect, test } from "bun:test";
import { getCombo } from "../../src/combos";
import { checkToolLoopQuotaSwitchToAgy } from "../../src/task-delegation-combo/combo-agy-delegation";
import { buildStructuredAgyHandoffPrompt, classifyAgyLaneContinuation, evaluateComboAgySwitchBoundary } from "../../src/task-delegation-combo/combo-agy-handoff";
import { executeComboAgyDelegationLocal, makeFakePool, makeConfig, call, result, developer, activeSession, boundary, blocked, confirmed, restoreFixture } from "./combo-acp-fixture";

function hasUnsupportedAgyInputImage(body: unknown): boolean {
  const boundary = evaluateComboAgySwitchBoundary({ body, headers: new Headers() });
  return !boundary.allowed && boundary.reason === "unsupported_input_image";
}

function assertRetainedFollowUpsRequireTheActiveResponseAndPreserveThe() {
  try {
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
  } finally {
    restoreFixture();
  }
}

function assertRefusesInputImagesOnNewTasksAndForcedActiveSession() {
  try {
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
  } finally {
    restoreFixture();
  }
}

function assertKeepsTheTaskWhenCodexMetadataFollowsItAtHandoff() {
  try {
    const body = { input: [
      { role: "user", content: "Finish the requested edit" },
      { role: "assistant", phase: "commentary", content: "Working on it" },
      { type: "function_call", call_id: "c1", name: "apply_patch", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "completed" },
      { role: "user", content: "<user_instructions>metadata only</user_instructions>" },
    ] };
    expect(buildStructuredAgyHandoffPrompt(body, "new_task_entry").task).toBe("Finish the requested edit");
    expect(buildStructuredAgyHandoffPrompt(body, "post_tool_boundary").task).toBe("Finish the requested edit");
  } finally {
    restoreFixture();
  }
}

async function assertQuotaFailoverRequiresAConfirmedComputerActionBeforeSwitchingTo() {
  for (const redirect of [false, true] as const) {
    try {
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
      config.providers["antigravity-acp"]!.modelAdapters = { "gemini-3.8-flash": "openai-responses" };
      expect(check("ok")).toBeNull();
    } finally {
      restoreFixture();
    }
  }
}

function assertPairsStatuslessCodexResultsByCallIdAcrossParallelCalls() {
  try {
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
  } finally {
    restoreFixture();
  }
}

function assertRecognizesCodexShellAliasesJSONAndTextExitEnvelopesAnd() {
  try {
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
  } finally {
    restoreFixture();
  }
}

function assertChecksTheHelperResultInsideCodexCodeModeOutput() {
  try {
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
  } finally {
    restoreFixture();
  }
}

function assertUnknownClientToolsCannotHandOffAPartiallyFailedWrite() {
  try {
    expect(boundary({ input: [
      { ...call, name: "update_record" },
      { ...result, output: "Error: update failed after changing the record" },
    ] })).toMatchObject(blocked);
  } finally {
    restoreFixture();
  }
}

function assertRefusesToolResultsWhoseImageOrFileContentCannotBe() {
  try {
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
  } finally {
    restoreFixture();
  }
}

function assertKeepsSystemAndDeveloperConstraintsWithoutReplayingMetadataForEvery() {
  try {
    const input = [{ role: "system", content: "Do not edit" }, { role: "developer", content: [
      { type: "input_text", text: "<environment_context>hidden</environment_context>Only inspect" },
    ] }, { role: "user", content: "Fix this" }];
    for (const kind of ["new_task_entry", "active_agy_followup", "post_tool_boundary"] as const) {
      const body = { instructions: "Report first", input: kind === "post_tool_boundary" ? [...input, call, result] : input };
      const prompt = buildStructuredAgyHandoffPrompt(body, kind);
      expect(prompt.contextSummary).toContain("Report first\nsystem: Do not edit\ndeveloper: Only inspect");
      expect(prompt.contextSummary).not.toContain("hidden");
    }
  } finally {
    restoreFixture();
  }
}

function assertPreservesTheFullCurrentInstructionInNewAndRetainedTasks() {
  try {
    const input = [{ role: "user", content: "Old task" }, { role: "assistant", content: "Done" },
      { role: "user", content: "Fix the parser" }, { role: "user", content: "<user_instructions>metadata</user_instructions>" },
      { role: "user", content: "Use existing tests" }];
    for (const kind of ["new_task_entry", "active_agy_followup"] as const) {
      expect(buildStructuredAgyHandoffPrompt({ input }, kind).task).toBe("Fix the parser\nUse existing tests");
    }
  } finally {
    restoreFixture();
  }
}

function assertRequiresEveryShellOutcomeToBeSuccessfulAndPreservesEarlier() {
  try {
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
  } finally {
    restoreFixture();
  }
}

function assertNonShellStderrCanBlockAnOtherwiseSuccessfulResult() {
  try {
    const body = (output: object) => ({ input: [call, { ...result, output: [output] }] });
    expect(boundary(body({ stdout: "Updated a.ts", stderr: "connection reset" }))).toMatchObject(blocked);
    expect(boundary(body({ text: "Updated a.ts", stderr: "write failed" }))).toMatchObject(blocked);
    expect(boundary(body({ stdout: "Updated a.ts", stderr: "" }))).toEqual(confirmed);
    expect(boundary(body({ stdout: "Updated a.ts", stderr: "notice" }))).toEqual(confirmed);
  } finally {
    restoreFixture();
  }
}

function assertRefusesACompletedMutatingCallWithoutItsActionPayload() {
  try {
    expect(boundary({ input: [{ ...call, arguments: undefined }, result] })).toMatchObject(blocked);
  } finally {
    restoreFixture();
  }
}

function assertRefusesHandoffWhenActionArgumentsExceedTheCompletePayloadLimit() {
  try {
    const oversized = { ...call, arguments: { command: "x".repeat(1_300) } };
    expect(boundary({ input: [oversized, result] })).toMatchObject(blocked);
  } finally {
    restoreFixture();
  }
}

function assertBlocksEvenOnAnActiveLane() {
  for (const [_, input] of [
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
    ] as const) {
    try {
      const body = { input, previous_response_id: "resp_1" };
      expect(boundary(body)).toMatchObject(blocked);
      expect(classifyAgyLaneContinuation(body, new Headers(), activeSession)).toBe("new_task");
    } finally {
      restoreFixture();
    }
  }
}

function assertBlocksDespiteCompletedTransportStatus() {
  for (const [_, fields] of [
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
    ] as const) {
    try {
      expect(boundary({ input: [{ ...call, name: "exec_command" }, { ...result, status: "completed", ...fields }] }))
        .toMatchObject(blocked);
    } finally {
      restoreFixture();
    }
  }
}

function assertBlocksChatToolContinuationsAndPendingCallsButPreservesNew() {
  try {
    const assistant = { role: "assistant", tool_calls: [{ id: "c1", type: "function", function: { name: "write_file", arguments: "{}" } }] };
    const messages = [assistant, { role: "tool", tool_call_id: "c1", content: "done" }, developer];
    expect(boundary({ messages })).toMatchObject(blocked);
    expect(boundary({ messages, input: [] })).toMatchObject(blocked);
    expect(boundary({ messages: [assistant] })).toMatchObject(blocked);
    expect(boundary({ messages: [{ role: "function", name: "write_file", content: "done" }] })).toMatchObject(blocked);
    expect(boundary({ messages: [...messages, { role: "user", content: "new request" }] })).toEqual({ allowed: true, kind: "new_task_entry" });
  } finally {
    restoreFixture();
  }
}

async function assertRejectsAnUnconfirmedMutationBeforeDispatchAndNeverSummarizesIt() {
  try {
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
  } finally {
    restoreFixture();
  }
}

export async function assertAcpBatchReplay() {
  assertRetainedFollowUpsRequireTheActiveResponseAndPreserveThe();
  assertRefusesInputImagesOnNewTasksAndForcedActiveSession();
  assertKeepsTheTaskWhenCodexMetadataFollowsItAtHandoff();
  await assertQuotaFailoverRequiresAConfirmedComputerActionBeforeSwitchingTo();
  assertPairsStatuslessCodexResultsByCallIdAcrossParallelCalls();
  assertRecognizesCodexShellAliasesJSONAndTextExitEnvelopesAnd();
  assertChecksTheHelperResultInsideCodexCodeModeOutput();
  assertUnknownClientToolsCannotHandOffAPartiallyFailedWrite();
  assertRefusesToolResultsWhoseImageOrFileContentCannotBe();
  assertKeepsSystemAndDeveloperConstraintsWithoutReplayingMetadataForEvery();
  assertPreservesTheFullCurrentInstructionInNewAndRetainedTasks();
  assertRequiresEveryShellOutcomeToBeSuccessfulAndPreservesEarlier();
  assertNonShellStderrCanBlockAnOtherwiseSuccessfulResult();
  assertRefusesACompletedMutatingCallWithoutItsActionPayload();
  assertRefusesHandoffWhenActionArgumentsExceedTheCompletePayloadLimit();
  assertBlocksEvenOnAnActiveLane();
  assertBlocksDespiteCompletedTransportStatus();
  assertBlocksChatToolContinuationsAndPendingCallsButPreservesNew();
  await assertRejectsAnUnconfirmedMutationBeforeDispatchAndNeverSummarizesIt();
}
