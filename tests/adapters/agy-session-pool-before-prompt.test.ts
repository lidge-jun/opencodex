import { expect, test } from "bun:test";
import { FakeAgyChild } from "../helpers/acp-pool-fixture";
import { drivePoolTurn } from "../../src/task-delegation-combo/agy-turn-driver";
import type { AgyAcpChild } from "../../src/adapters/agy-acp/process";
import { completePoolTurn } from "../../src/task-delegation-combo/agy-pool-completion";
import { assertAcpStreamCancellation } from "../helpers/acp-stream-cancellation";
import { assertAcpPromptGuards } from "../helpers/acp-prompt-guards";
import { assertAcpSessionReclaim } from "../helpers/acp-session-reclaim";
import { assertAcpModelChanges } from "../helpers/acp-model-changes";
import { assertAcpShutdown } from "../helpers/acp-shutdown";
import { assertAcpResumeAdmission } from "../helpers/acp-resume-admission";
import { assertAgyManagedServer } from "../helpers/agy-managed-server";
import { assertAcpManagedSettings } from "../helpers/acp-managed-settings";

test("failed ACP turns preserve buffered progress while suppressing error envelopes", async () => {
  for (const [text, expected, malformed] of [["⚠ Finished task A; task B pending", "⚠ Finished task A; task B pending", false], ["⚠ Finished task A; task B pending", "⚠ Finished task A; task B pending", true], ["⚠ quota exhausted", "", false], ["INVALID_ARGUMENT (code 400):\n* invalid", "", false]] as const) {
    const child = new FakeAgyChild();
    child.stdin.on("data", chunk => {
      const frame = JSON.parse(String(chunk));
      if (frame.method === "session/prompt") {
        child.emitFrame({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
        if (malformed) child.stdout.write("{bad json}\n");
        else child.stdout.end();
      }
    });
    const result = await drivePoolTurn({ child: child as unknown as AgyAcpChild, mode: "live_followup", acpSessionId: "s", initialState: [], initialNextId: 1, workspacePath: process.cwd(), workspaceName: "test", promptText: "task", effectiveMode: "default", cliVersion: "1", clientVersion: "1", remainingBudget: () => 5000, suppressFalseRestartNotice: false, onSpawnNoProcess: () => {} });
    expect(result.code).toBe("agy_acp_protocol");
    expect(result.outputText).toBe(expected);
  }
});

test("completion omits a session lost during post-turn git capture", async () => {
  for (const fail of [false, true]) {
    const child = new FakeAgyChild();
    const sessions = new Map();
    const live = { child, state: [], nextId: 1 };
    const pool = { sessions, now: () => 1, guards: { recordSuccess: () => {} }, evictIfFull: async () => true, releaseReservation: () => {}, reapIdleChild: async () => true };
    const ctx = { rawRequest: {}, delegationSessionId: "id", effectiveMode: "default", request: {}, ws: { workspacePath: process.cwd(), workspaceName: "test" }, activeDeps: { runGit: async () => { if (fail) child.stdin.emit("error", new Error("closed")); return null; } }, platform: process.platform, deps: {}, slot: {}, options: {}, pool, startedAt: 0 };
    const outcome = { kind: "acp_terminal", code: "acp_end_turn", message: "done", stopReason: "end_turn", outputText: "Completed work", outputTruncated: false, toolCallsObserved: 0, permissionRefusals: 0, acpSessionId: "s", canKeepLive: true, state: [], nextId: 1, stdoutHandoff: { buffer: "", detach: () => {} } };
    const result = await completePoolTurn(ctx as never, {} as never, { live, outcome, cliVersion: "1", clientVersion: "1", beforeGit: null } as never);
    expect(result.status).toBe("completed");
    expect(result.summary).toBe("Completed work");
    expect(result.sessionId).toBe(fail ? undefined : "id");
    live.child.removeAllListeners();
    live.child.stdin.removeAllListeners();
  }
});

test("ACP cancellation and shutdown flush updates and protect retained bindings", async () => {
  await assertAcpStreamCancellation();
  await assertAcpShutdown();
  await assertAcpResumeAdmission();
}, 15_000);

test("ACP pool revalidates guards and workspace admission before sending", async () => {
  await assertAcpPromptGuards();
  await assertAcpSessionReclaim();
  await assertAcpModelChanges();
}, 15_000);

test("managed AGY tools and subagent settings honor ownership and opt-in", async () => {
  await assertAgyManagedServer();
  await assertAcpManagedSettings();
}, 15_000);
