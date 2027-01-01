import { afterEach, describe, expect, test } from "bun:test";
import { create, toBinary } from "@bufbuild/protobuf";
import { createCursorAdapter } from "../../../src/adapters/cursor";
import { clearCursorCheckpointsForTests } from "../../../src/adapters/cursor/checkpoint-store";
import { ConversationStateStructureSchema } from "../../../src/adapters/cursor/gen/agent_pb";
import { clearCursorThreadContinuityForTests } from "../../../src/adapters/cursor/thread-continuity";
import type { CursorRunRequest, CursorServerMessage } from "../../../src/adapters/cursor/types";
import type { AdapterEvent, OcxParsedRequest, OcxProviderConfig } from "../../../src/types";
import { createTestTranslatorBudget } from "../../helpers/translator-budget";

const provider: OcxProviderConfig = {
  adapter: "cursor",
  baseUrl: "https://api2.cursor.sh",
  apiKey: "cursor-affinity-test-token",
};

function makeCheckpointBytes(marker: string): Uint8Array {
  return toBinary(ConversationStateStructureSchema, create(ConversationStateStructureSchema, {
    pendingToolCalls: [marker],
  }));
}

async function runAdapterTurn(
  parsed: OcxParsedRequest,
  headers: Headers,
  capturedRequests: CursorRunRequest[],
  checkpointToEmit: Uint8Array,
  replyText: string | undefined,
): Promise<AdapterEvent[]> {
  const events: AdapterEvent[] = [];
  const adapter = createCursorAdapter(provider, {
    createTransport: () => ({
      async *run(request: CursorRunRequest): AsyncGenerator<CursorServerMessage> {
        capturedRequests.push(request);
        if (replyText === undefined) throw new Error("Cursor Connect error failed_precondition: refused");
        yield { type: "text", text: replyText };
        yield { type: "done" };
      },
      writeClient() {},
      capturedConversationCheckpoint() {
        return checkpointToEmit;
      },
    }),
  });
  await adapter.runTurn!(
    parsed,
    { headers, translatorBudget: createTestTranslatorBudget(), abortSignal: AbortSignal.timeout(3_000) },
    event => { events.push(event); },
  );
  return events;
}

describe("Cursor checkpoint reuse with session affinity and principal isolation", () => {
  afterEach(() => {
    clearCursorCheckpointsForTests();
    clearCursorThreadContinuityForTests();
  });

  test("reuses checkpoints via x-session-affinity, _reasoningReplayScope, and principal-scoped prefix while isolating principals", async () => {
    const affinityReqs: CursorRunRequest[] = [];
    const ckptA = makeCheckpointBytes("affinity-principal-a");
    const ckptB = makeCheckpointBytes("affinity-principal-b");
    const firstMsg = { role: "user" as const, content: "inspect affinity checkpoint", timestamp: 1 };
    const followMsgs = [
      firstMsg,
      { role: "assistant" as const, content: [{ type: "text" as const, text: "ok" }], timestamp: 2 },
      { role: "user" as const, content: "next step", timestamp: 3 },
    ];
    await runAdapterTurn(
      { modelId: "cursor/gpt-5.6-sol", stream: false, options: {}, _admissionPrincipalId: "principal-a", context: { messages: [firstMsg] } },
      new Headers({ "x-session-affinity": "shared-aff-key" }), affinityReqs, ckptA, "ok",
    );
    await runAdapterTurn(
      { modelId: "cursor/gpt-5.6-sol", stream: false, options: {}, _admissionPrincipalId: "principal-a", context: { messages: followMsgs } },
      new Headers({ "x-session-affinity": "shared-aff-key" }), affinityReqs, ckptA, "ok",
    );
    await runAdapterTurn(
      { modelId: "cursor/gpt-5.6-sol", stream: false, options: {}, _admissionPrincipalId: "principal-b", context: { messages: followMsgs } },
      new Headers({ "x-session-affinity": "shared-aff-key" }), affinityReqs, ckptB, "ok",
    );
    expect(affinityReqs).toHaveLength(3);
    expect(affinityReqs[1]!.continuationMode).toBe("checkpoint");
    expect(affinityReqs[1]!.checkpointBytes).toEqual(ckptA);
    expect(affinityReqs[1]!.conversationId).toBe(affinityReqs[0]!.conversationId);
    expect(affinityReqs[2]!.conversationId).not.toBe(affinityReqs[0]!.conversationId);
    expect(affinityReqs[2]!.continuationMode).toBe("full-replay");
    expect(affinityReqs[2]!.checkpointBytes).toBeUndefined();

    clearCursorCheckpointsForTests();
    clearCursorThreadContinuityForTests();
    const scopeReqs: CursorRunRequest[] = [];
    const scopeCkpt = makeCheckpointBytes("claude-session-scope");
    const scopeFirst = { role: "user" as const, content: "claude session start", timestamp: 1 };
    const scopeFollow = [
      scopeFirst,
      { role: "assistant" as const, content: [{ type: "text" as const, text: "ok" }], timestamp: 2 },
      { role: "user" as const, content: "claude follow up", timestamp: 3 },
    ];
    await runAdapterTurn(
      { modelId: "cursor/gpt-5.6-sol", stream: false, options: {}, _reasoningReplayScope: { clientPrincipalId: "principal-a", clientThreadId: "claude-sess-1" }, context: { messages: [scopeFirst] } },
      new Headers(), scopeReqs, scopeCkpt, "ok",
    );
    await runAdapterTurn(
      { modelId: "cursor/gpt-5.6-sol", stream: false, options: {}, _reasoningReplayScope: { clientPrincipalId: "principal-a", clientThreadId: "claude-sess-1" }, context: { messages: scopeFollow } },
      new Headers(), scopeReqs, scopeCkpt, "ok",
    );
    await runAdapterTurn(
      { modelId: "cursor/gpt-5.6-sol", stream: false, options: {}, _reasoningReplayScope: { clientPrincipalId: "principal-b", clientThreadId: "claude-sess-1" }, context: { messages: scopeFollow } },
      new Headers(), scopeReqs, scopeCkpt, "ok",
    );
    expect(scopeReqs[1]!.continuationMode).toBe("checkpoint");
    expect(scopeReqs[1]!.checkpointBytes).toEqual(scopeCkpt);
    expect(scopeReqs[2]!.continuationMode).toBe("full-replay");
    expect(scopeReqs[2]!.checkpointBytes).toBeUndefined();

    clearCursorCheckpointsForTests();
    clearCursorThreadContinuityForTests();
    const prefixReqs: CursorRunRequest[] = [];
    const prefixCkpt = makeCheckpointBytes("principal-prefix-only");
    const prefixFirst = { role: "user" as const, content: "headerless principal session", timestamp: 1 };
    const prefixFollow = [
      prefixFirst,
      { role: "assistant" as const, content: [{ type: "text" as const, text: "ok" }], timestamp: 2 },
      { role: "user" as const, content: "continue please", timestamp: 3 },
    ];
    await runAdapterTurn(
      { modelId: "cursor/gpt-5.6-sol", stream: false, options: {}, _admissionPrincipalId: "principal-a", context: { messages: [prefixFirst] } },
      new Headers(), prefixReqs, prefixCkpt, "ok",
    );
    await runAdapterTurn(
      { modelId: "cursor/gpt-5.6-sol", stream: false, options: {}, _admissionPrincipalId: "principal-a", context: { messages: prefixFollow } },
      new Headers(), prefixReqs, prefixCkpt, "ok",
    );
    await runAdapterTurn(
      { modelId: "cursor/gpt-5.6-sol", stream: false, options: {}, _admissionPrincipalId: "principal-b", context: { messages: prefixFollow } },
      new Headers(), prefixReqs, prefixCkpt, "ok",
    );
    await runAdapterTurn(
      { modelId: "cursor/gpt-5.6-sol", stream: false, options: {}, context: { messages: prefixFollow } },
      new Headers(), prefixReqs, prefixCkpt, "ok",
    );
    expect(prefixReqs[1]!.continuationMode).toBe("checkpoint");
    expect(prefixReqs[1]!.checkpointBytes).toEqual(prefixCkpt);
    expect(prefixReqs[1]!.conversationId).toBe(prefixReqs[0]!.conversationId);
    expect(prefixReqs[2]!.continuationMode).toBe("full-replay");
    expect(prefixReqs[2]!.checkpointBytes).toBeUndefined();
    expect(prefixReqs[3]!.continuationMode).toBe("full-replay");
    expect(prefixReqs[3]!.checkpointBytes).toBeUndefined();

    clearCursorCheckpointsForTests();
    clearCursorThreadContinuityForTests();
    const threadIsoReqs: CursorRunRequest[] = [];
    const threadCkpt = makeCheckpointBytes("thread-principal-a");
    await runAdapterTurn(
      { modelId: "cursor/gpt-5.6-sol", stream: false, options: {}, _admissionPrincipalId: "principal-a", _cursorClientThreadId: "shared-thread", context: { messages: [firstMsg] } },
      new Headers(), threadIsoReqs, threadCkpt, "ok",
    );
    await runAdapterTurn(
      { modelId: "cursor/gpt-5.6-sol", stream: false, options: {}, _admissionPrincipalId: "principal-b", _cursorClientThreadId: "shared-thread", context: { messages: followMsgs } },
      new Headers(), threadIsoReqs, threadCkpt, "ok",
    );
    expect(threadIsoReqs[1]!.conversationId).not.toBe(threadIsoReqs[0]!.conversationId);
    expect(threadIsoReqs[1]!.continuationMode).toBe("full-replay");
    expect(threadIsoReqs[1]!.checkpointBytes).toBeUndefined();

    clearCursorCheckpointsForTests();
    clearCursorThreadContinuityForTests();
    const acpOwnerReqs: CursorRunRequest[] = [];
    const acpCkpt = makeCheckpointBytes("acp-http-owner");
    const signal = new AbortController().signal;
    await runAdapterTurn(
      { modelId: "cursor/gpt-5.6-sol", stream: false, options: {}, _acpResumeOwner: { key: "loopback-sess-a", signal }, context: { messages: [firstMsg] } },
      new Headers(), acpOwnerReqs, acpCkpt, "ok",
    );
    await runAdapterTurn(
      { modelId: "cursor/gpt-5.6-sol", stream: false, options: {}, _acpResumeOwner: { key: "loopback-sess-a", signal }, context: { messages: followMsgs } },
      new Headers(), acpOwnerReqs, acpCkpt, "ok",
    );
    await runAdapterTurn(
      { modelId: "cursor/gpt-5.6-sol", stream: false, options: {}, _acpResumeOwner: { key: "loopback-sess-b", signal }, context: { messages: followMsgs } },
      new Headers(), acpOwnerReqs, acpCkpt, "ok",
    );
    expect(acpOwnerReqs[1]!.continuationMode).toBe("checkpoint");
    expect(acpOwnerReqs[1]!.checkpointBytes).toEqual(acpCkpt);
    expect(acpOwnerReqs[2]!.continuationMode).toBe("full-replay");
    expect(acpOwnerReqs[2]!.checkpointBytes).toBeUndefined();
  });

  test("keeps same-opening sessions isolated and evicts adopted checkpoints after a failed turn", async () => {
    const requests: CursorRunRequest[] = [];
    const opening = { role: "user" as const, content: "hi", timestamp: 1 };
    const turn = (messages: OcxParsedRequest["context"]["messages"]): OcxParsedRequest => ({
      modelId: "cursor/gpt-5.6-sol", stream: false, options: {}, _admissionPrincipalId: "principal-a", context: { messages },
    });
    const followUp = (reply: string) => turn([
      opening,
      { role: "assistant", content: [{ type: "text", text: reply }], timestamp: 2 },
      { role: "user", content: "go on", timestamp: 3 },
    ]);
    const first = makeCheckpointBytes("first-session");
    const second = makeCheckpointBytes("second-session");

    await runAdapterTurn(turn([opening]), new Headers(), requests, first, "first answer");
    await runAdapterTurn(turn([opening]), new Headers(), requests, second, "second answer");
    await runAdapterTurn(followUp("first answer"), new Headers(), requests, first, "ok");
    await runAdapterTurn(followUp("second answer"), new Headers(), requests, second, "ok");
    await runAdapterTurn(followUp("edited answer"), new Headers(), requests, second, "ok");

    expect(requests[1]!.conversationId).not.toBe(requests[0]!.conversationId);
    expect(requests[1]!.continuationMode).toBe("full-replay");
    expect(requests[2]!.conversationId).toBe(requests[0]!.conversationId);
    expect(requests[2]!.checkpointBytes).toEqual(first);
    expect(requests[3]!.conversationId).toBe(requests[1]!.conversationId);
    expect(requests[3]!.checkpointBytes).toEqual(second);
    expect(requests[4]!.continuationMode).toBe("full-replay");

    clearCursorCheckpointsForTests();
    clearCursorThreadContinuityForTests();
    const retryReqs: CursorRunRequest[] = [];
    const ckpt = makeCheckpointBytes("poisoned");
    const start = { role: "user" as const, content: "start", timestamp: 1 };
    const history: OcxParsedRequest["context"]["messages"] = [
      start,
      { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 2 },
      { role: "user", content: "continue", timestamp: 3 },
    ];
    await runAdapterTurn(turn([start]), new Headers(), retryReqs, ckpt, "ok");
    const failed = await runAdapterTurn(turn(history), new Headers(), retryReqs, ckpt, undefined);
    await runAdapterTurn(turn(history), new Headers(), retryReqs, ckpt, "ok");

    expect(failed.at(-1)).toMatchObject({ type: "error", status: 400 });
    expect(retryReqs[1]!.continuationMode).toBe("checkpoint");
    expect(retryReqs.at(-1)!.continuationMode).toBe("full-replay");
    expect(retryReqs.at(-1)!.conversationId).not.toBe(retryReqs[0]!.conversationId);
  });
});
