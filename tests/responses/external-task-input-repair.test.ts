/**
 * Issue #6764: Codex external task input (a `function_call_output` envelope with no pairing key
 * but a complete id/name/namespace) must reach the raw-body Responses paths as the same user turn
 * the parser produces, never as "[tool output for unknown call]". The summarizer of a routed
 * compaction read the mislabelled handover as an orphaned tool result and lost the active task.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { handleResponses } from "../../src/server/responses";
import { repairOrphanedInputItems, repairUnidentifiedToolOutputItems } from "../../src/adapters/openai-responses/tool-output-recovery";
import { externalTaskInputResponsesContent } from "../../src/responses/task-input";
import { parseRequest } from "../../src/responses/parser";
import { compactionRequest, completedPayload, drainCompactionResponseState, installCompactionRoutingAclFixture, jsonResponse, keyProviderConfig } from "../helpers/compaction-routing-fixtures";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";

const DELEGATION = "<codex_delegation>Human-authorized task B</codex_delegation>";
const seed = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: "function_call_output",
  id: "fco_synthetic",
  name: "send_message_to_thread",
  namespace: "codex_app",
  output: DELEGATION,
  ...extra,
});
const userTurn = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });

describe("external task input in raw-body repairs (#6764)", () => {
  test("unidentified-output repair emits the handover as a plain user turn", () => {
    expect(repairUnidentifiedToolOutputItems({ input: [seed()] })).toEqual({ input: [userTurn(DELEGATION)] });
    expect(repairUnidentifiedToolOutputItems({ input: [seed({ call_id: null })] })).toEqual({ input: [userTurn(DELEGATION)] });
  });

  test("Codex namespace-less external notification is user context on parsed and raw paths", () => {
    const item = {
      type: "function_call_output", id: "fco_01234567-89ab-7cde-8f01-23456789abcd",
      name: "ci_notification", output: "  synthetic notification\n",
    };
    const body = { input: [item] };
    const user = userTurn(item.output);
    expect(parseRequest({ model: "m", ...body }).context.messages).toMatchObject([
      { role: "user", content: item.output },
    ]);
    expect(repairUnidentifiedToolOutputItems(body)).toEqual({ input: [user] });
    for (const stateless of [true, false]) {
      expect(repairOrphanedInputItems(body, false, false, stateless)).toEqual({ input: [user] });
    }
    expect(body.input).toEqual([item]);
  });

  test("namespace-less notification recognition does not promote malformed or paired output", () => {
    const item = {
      type: "function_call_output", id: "fco_01234567-89ab-7cde-8f01-23456789abcd",
      name: "ci_notification", output: "synthetic",
    };
    for (const invalid of [
      { ...item, id: "fco_not_uuid" },
      { ...item, name: "" },
      { ...item, namespace: "" },
      { ...item, namespace: null },
      { ...item, call_id: 42 },
      { ...item, call_id: "call_real" },
      { ...item, type: "custom_tool_call_output" },
      { ...item, output: "   " },
      { ...item, output: [{ type: "encrypted_content", encrypted_content: "opaque" }] },
    ]) {
      expect(externalTaskInputResponsesContent(invalid)).toBeUndefined();
    }
  });

  test("any nonempty string call_id stays a tool result on both paths", () => {
    // The request schema accepts a whitespace call_id as a function_call_output and strips the
    // envelope fields, so the parser reads a tool result; the raw-body repair must not disagree.
    for (const callId of ["   ", "call_1"]) {
      const item = seed({ call_id: callId });
      expect(repairUnidentifiedToolOutputItems({ input: [item] })).toEqual({ input: [item] });
      for (const stateless of [true, false]) {
        const repaired = repairOrphanedInputItems({ input: [item] }, false, false, stateless) as { input: unknown[] };
        expect(repaired.input).not.toContainEqual(userTurn(DELEGATION));
      }
    }
    const parsed = parseRequest({ model: "m", input: [seed({ call_id: "   " })] });
    expect(parsed.context.messages.map(message => message.role)).toEqual(["toolResult"]);
  });

  test("forward orphan repair agrees with the unidentified-output repair", () => {
    const body = { input: [seed(), { type: "function_call_output", call_id: "call_gone", output: "stale" }] };
    expect(repairOrphanedInputItems(body, false, false, true)).toEqual({ input: [
      userTurn(DELEGATION),
      userTurn("[tool output for call_gone]\nstale"),
    ] });
    // A stateful destination keeps real orphans for previous_response_id, but a keyless envelope
    // can never pair with stored state, so it is still task input.
    expect(repairOrphanedInputItems({ input: [seed()] }, false, false, false)).toEqual({ input: [userTurn(DELEGATION)] });
  });

  test("structured output keeps its images and order", () => {
    const image = { type: "input_image", image_url: "data:image/png;base64,AAAA", detail: "original" };
    const output = [{ type: "output_text", text: "look" }, image, { type: "text", text: "then act" }];
    expect(externalTaskInputResponsesContent(seed({ output }))).toEqual([
      { type: "input_text", text: "look" }, { ...image, detail: "high" }, { type: "input_text", text: "then act" },
    ]);
  });

  test("ordinary orphaned output keeps the existing marker", () => {
    // Recognition is structural: delegation text without the envelope is not promoted.
    const plain = { type: "function_call_output", id: "fco_plain", output: DELEGATION };
    expect(externalTaskInputResponsesContent(plain)).toBeUndefined();
    expect(repairUnidentifiedToolOutputItems({ input: [plain] })).toEqual({ input: [
      userTurn(`[tool output for unknown call]\n${DELEGATION}`),
    ] });
    expect(externalTaskInputResponsesContent(seed({ call_id: "call_1" }))).toBeUndefined();
  });
});

describe("routed compaction summarizes the handover as task input (#6764)", () => {
  installCompactionRoutingAclFixture();
  const originalFetch = globalThis.fetch;
  let releaseSpendHome: (() => void) | undefined;
  beforeEach(() => { releaseSpendHome ??= acquireOwnedSpendHome(); });
  afterEach(async () => {
    try { await drainCompactionResponseState(); } finally {
      releaseSpendHome?.();
      releaseSpendHome = undefined;
      globalThis.fetch = originalFetch;
    }
  });

  test("completed task A, active external task B, then compaction", async () => {
    const bodies: string[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      return jsonResponse(completedPayload("summary"));
    }) as typeof fetch;

    const res = await handleResponses(compactionRequest({
      model: "gw/some-model",
      stream: false,
      input: [
        userTurn("Task A: inspect example.txt"),
        { type: "function_call", call_id: "call_a", name: "shell", arguments: "{}" },
        { type: "function_call_output", call_id: "call_a", output: "example.txt inspected" },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Task A is done." }] },
        seed(),
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Working on task B." }] },
        { type: "compaction_trigger" },
      ],
    }), keyProviderConfig(), { model: "", provider: "" });

    expect(res.status).toBe(200);
    await res.text();
    expect(bodies).toHaveLength(1);
    const sent = JSON.parse(bodies[0]!) as { input: unknown[] };
    expect(sent.input).toContainEqual(userTurn(DELEGATION));
    expect(bodies[0]).not.toContain("[tool output for unknown call]");
  });

  test("a whitespace call_id is not promoted on the raw path, matching the parser", async () => {
    const bodies: string[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      return jsonResponse(completedPayload("summary"));
    }) as typeof fetch;

    const res = await handleResponses(compactionRequest({
      model: "gw/some-model",
      stream: false,
      input: [userTurn("Task A"), seed({ call_id: "   " }), { type: "compaction_trigger" }],
    }), keyProviderConfig(), { model: "", provider: "" });

    await res.text();
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) {
      const sent = JSON.parse(body) as { input: unknown[] };
      expect(sent.input).not.toContainEqual(userTurn(DELEGATION));
    }
  });
});
