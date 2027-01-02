import { expect } from "bun:test";
import { buildStructuredAgyHandoffPrompt, classifyAgyLaneContinuation, evaluateComboAgySwitchBoundary, extractRequestedWorkspaceCwd } from "../../src/task-delegation-combo/combo-agy-handoff";

function extractInstructions(instructions: string): string | undefined {
return buildStructuredAgyHandoffPrompt({ instructions, input: [{ role: "user", content: "task" }] }, "active_agy_followup").contextSummary;
}

const activeSession = { delegationSessionId: "s1", ownerPrincipal: "owner", workspacePath: "repo", lastResponseId: "resp_1" };

function assertRetainedFollowUpsDoNotReviveAnOldInstructionWhen() {
  const body = { previous_response_id: "resp_1", input: [
    { role: "user", content: "Earlier instruction that must not be sent again" },
    { role: "assistant", content: "Completed the earlier instruction" },
    { role: "user", content: "<environment_context><cwd>repo</cwd></environment_context>" },
  ] };

  expect(classifyAgyLaneContinuation(body, new Headers(), activeSession)).toBe("same_task_followup");
  expect(buildStructuredAgyHandoffPrompt(body, "active_agy_followup").task).toBe("Continue the current task.");
}

function assertStaleResponseAndAGYAssistantIdsTakePrecedenceOverProse() {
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
}

function assertSkipsEmptyCurrentUserMetadataWithinATurnWithoutReviving() {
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
}

function assertKeepsBothUserInstructionsAcrossAnInProgressAssistantMessage() {
  const restarted = { previous_response_id: activeSession.lastResponseId, input: [
    { role: "user", content: "Fix the parser bug" },
    { role: "user", content: "/new Update the docs" },
  ] };
  expect(classifyAgyLaneContinuation(restarted, new Headers(), activeSession)).toBe("new_task");
  expect(buildStructuredAgyHandoffPrompt(restarted, "new_task_entry").task).toBe("/new Update the docs");
  const afterImage = { input: [
    { role: "user", content: [{ type: "input_image", image_url: "https://example.test/example.png" }] },
    { role: "user", content: "new task: Update the docs" },
  ] };
  expect(evaluateComboAgySwitchBoundary({ body: afterImage, headers: new Headers() }))
    .toEqual({ allowed: true, kind: "new_task_entry" });
  expect(evaluateComboAgySwitchBoundary({
    body: { input: [...afterImage.input, afterImage.input[0]] }, headers: new Headers(),
  })).toMatchObject({ allowed: false, reason: "unsupported_input_image" });
  const handoff = buildStructuredAgyHandoffPrompt({ input: [
    { role: "user", content: "Fix the parser bug" },
    { role: "assistant", status: "in_progress", content: "I have started inspecting the parser." },
    { role: "user", content: "Also add a regression test" },
  ] }, "new_task_entry");
  expect(handoff.task).toBe("Fix the parser bug\nAlso add a regression test");
  expect(handoff.contextSummary).toContain("Partial assistant output");
  expect(handoff.contextSummary).toContain("I have started inspecting the parser.");
}

function assertKeepsACompletedAnswerBoundaryAndDoesNotLabelIt() {
  const handoff = buildStructuredAgyHandoffPrompt({ input: [
    { role: "user", content: "Fix the parser bug" },
    { role: "assistant", status: "completed", content: "The parser bug is fixed." },
    { role: "user", content: "Add a regression test" },
  ] }, "new_task_entry");
  expect(handoff.task).toBe("Add a regression test");
  expect(handoff.contextSummary).toBeUndefined();
}

function assertKeepsTheApprovedRequestAndProposalForAReferentialConfirmation() {
  for (const approval of ["Go ahead.", "Sure.", "Make that change.", "Implement that.", "Apply it please."] as const) {
    const handoff = buildStructuredAgyHandoffPrompt({ input: [
      { role: "user", content: "Rename src/parser.ts to src/reader.ts and update imports." },
      { role: "assistant", status: "completed", content: "Shall I make that change?" },
      { role: "user", content: approval },
    ] }, "new_task_entry");
    expect(handoff.task).toBe(approval);
    expect(handoff.contextSummary).toContain("Rename src/parser.ts to src/reader.ts and update imports.");
    expect(handoff.contextSummary).toContain("Shall I make that change?");
  }
}

function assertDoesNotCarryPriorContextAcrossAnExplicitNewTask() {
  const handoff = buildStructuredAgyHandoffPrompt({ input: [
    { role: "user", content: "Prior task" },
    { role: "assistant", status: "completed", content: "Prior proposal" },
    { role: "user", content: "New task: inspect this file" },
  ] }, "new_task_entry");
  expect(handoff.contextSummary).toBeUndefined();
}

function assertDoesNotReportAnInProgressMessageAsCompletedWork() {
  const handoff = buildStructuredAgyHandoffPrompt({ input: [
    { role: "assistant", status: "completed", content: "Earlier completed work." },
    { role: "user", content: "Update the parser" },
    { role: "assistant", status: "in_progress", content: "Partial parser update." },
    { type: "function_call", call_id: "c1", name: "write_file", arguments: "{}" },
    { type: "function_call_output", call_id: "c1", status: "completed", output: "Updated parser." },
  ] }, "post_tool_boundary");
  expect(handoff.parts?.lastCompletedWork).toBe("Earlier completed work.");
  expect(handoff.contextSummary).toContain("Partial assistant output");
  expect(handoff.contextSummary).toContain("Partial parser update.");
}

function assertRefusesAManyItemHandoffBatchThatCannotFitCompletely() {
  const call = { type: "function_call", call_id: "c0", name: "write_file", arguments: {} };
  const result = { type: "function_call_output", call_id: "c0", status: "completed", output: "ok" };
  const pairs = Array.from({ length: 4 }, (_, index) => {
    const callId = `c${index}`;
    return [
      { ...call, call_id: callId, arguments: { note: "n".repeat(100) } },
      { ...result, call_id: callId, output: "o".repeat(250) },
    ];
  });
  const input = [...pairs.map(pair => pair[0]), ...pairs.map(pair => pair[1])];
  expect(buildStructuredAgyHandoffPrompt({ input }, "post_tool_boundary").parts).toBeUndefined();
}

function assertRemovesSupportedEnvelopesCaseInsensitivelyIncludingAttributes() {
  const tags = [
    "environment_context", "skills_instructions", "plugins_instructions", "apps_instructions",
    "permissions instructions", "memory_instructions", "system-reminder", "codex_internal_context",
    "recommended_plugins", "app-context", "collaboration_mode", "model_switch", "multi_agent_mode",
  ];
  for (const tag of tags) {
    expect(extractInstructions(`before <${tag.toUpperCase()} source="test">hidden</${tag.toUpperCase()}> after`))
      .toBe("Task constraints:\nbefore   after");
  }
}

function assertPreservesUnmatchedAndMalformedTagsWhileRemovingTheFirstMatching() {
  expect(extractInstructions("keep <environment_context>open <skills_instructions>secret</skills_instructions> tail"))
    .toBe("Task constraints:\nkeep <environment_context>open   tail");
  expect(extractInstructions("a <environment_context bad<environment_context>hidden</environment_context> z"))
    .toBe("Task constraints:\na <environment_context bad  z");
  expect(extractInstructions("x <environment_context>one <environment_context>two</environment_context> three</environment_context> y"))
    .toBe("Task constraints:\nx   three</environment_context> y");
}

function assertHandlesManyUnmatchedOpenTagsWithoutRepeatedSuffixScans() {
  const input = `${"<environment_context>".repeat(10_000)}tail`;
  expect(extractInstructions(input)).toBe(`Task constraints:\n${input}`);
  const metadata = `<environment_context><cwd>old</cwd></environment_context><environment_context id="2"><cwd>new</cwd></environment_context><system-reminder>${input}<cwd>ignored</cwd></system-reminder>`;
  expect(extractRequestedWorkspaceCwd({ input: metadata }, new Headers()).cwd).toBe("new");
}

export async function assertAgyHandoffEnvelope() {
  assertCompletedCommentary();
  assertArrayToolOutcomes();
  assertRetainedFollowUpsDoNotReviveAnOldInstructionWhen();
  assertStaleResponseAndAGYAssistantIdsTakePrecedenceOverProse();
  assertSkipsEmptyCurrentUserMetadataWithinATurnWithoutReviving();
  assertKeepsBothUserInstructionsAcrossAnInProgressAssistantMessage();
  assertKeepsACompletedAnswerBoundaryAndDoesNotLabelIt();
  assertKeepsTheApprovedRequestAndProposalForAReferentialConfirmation();
  assertDoesNotCarryPriorContextAcrossAnExplicitNewTask();
  assertDoesNotReportAnInProgressMessageAsCompletedWork();
  assertRefusesAManyItemHandoffBatchThatCannotFitCompletely();
  assertRemovesSupportedEnvelopesCaseInsensitivelyIncludingAttributes();
  assertPreservesUnmatchedAndMalformedTagsWhileRemovingTheFirstMatching();
  assertHandlesManyUnmatchedOpenTagsWithoutRepeatedSuffixScans();
}

function assertCompletedCommentary() {
  const commentary = { role: "assistant", phase: "commentary", status: "completed", content: "Inspecting parser" };
  expect(buildStructuredAgyHandoffPrompt({ input: [
    { role: "user", content: "Add a parser regression" }, commentary,
  ] }, "new_task_entry").task).toBe("Add a parser regression");
  const handoff = buildStructuredAgyHandoffPrompt({ input: [
    { role: "assistant", status: "completed", content: "Earlier work" },
    { role: "user", content: "Fix parser" }, commentary,
    { type: "function_call", call_id: "c", name: "write_file", arguments: "{}" },
    { type: "function_call_output", call_id: "c", output: "done" },
  ] }, "post_tool_boundary");
  expect(handoff.parts?.lastCompletedWork).toBe("Earlier work");
}

function assertArrayToolOutcomes() {
  const body = { input: [
    { role: "user", content: "Write file" },
    { type: "function_call", call_id: "c", name: "write_file", arguments: "{}" },
    { type: "function_call_output", call_id: "c", output: '[{"exit_code":1,"stdout":"stopped"}]' },
  ] };
  expect(evaluateComboAgySwitchBoundary({ body, headers: new Headers() })).toMatchObject({ allowed: false, reason: "uncertain_tool_outcome" });
}
