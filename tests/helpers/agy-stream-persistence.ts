import { expect } from "bun:test";
import { getDefaultConfig } from "../../src/config/proxy-env";
import { executeComboAgyDelegation } from "../../src/task-delegation-combo/combo-agy-delegation";
import { runWithRequestPeer } from "../../src/lib/request-peer-scope";
import type { AgyDelegationTaskResult } from "../../src/agy-delegation/types";
import type { AgyDelegationSessionPool } from "../../src/task-delegation-combo/agy-session-pool";
import type { OcxConfig } from "../../src/types";
import { clearResponseStateMemoryForTests, configureResponseStatePersistence, expandPreviousResponseInput } from "../../src/responses/state";

const workspace = process.cwd();

function result(status: AgyDelegationTaskResult["status"] = "completed", reported = true): AgyDelegationTaskResult {
return {
  status, summary: "Done", changedFiles: [],
  observed: {
    gitRepo: false, changedFiles: [], changedFilesStatus: "unavailable", headChanged: false,
    snapshotTruncated: false, attribution: "workspace_delta_not_process_isolated",
    toolCallsObserved: 1, permissionRefusals: 0, verificationExecutedByOpenCodex: false,
  },
  completion: {
    protocolCompleted: true, stopReason: status === "partial" ? "max_tokens" : "end_turn",
    agentReportedOutcome: "claimed_complete", permissionRefused: false,
    partialExecution: status === "partial", independentlyVerified: false,
  },
  agentReported: { summary: "Done", changedFiles: [], verificationClaims: [] },
  diagnostics: { code: "ok", message: "ok", outputTruncated: false }, durationMs: 1,
  usage: reported ? { inputTokens: 1000, outputTokens: 100, contextTotalTokens: 50000 } : undefined,
};
}

async function responseFor(status: AgyDelegationTaskResult["status"], stream: boolean, reported = true): Promise<string> {
const config: OcxConfig = {
  ...getDefaultConfig(),
  agyDelegation: {
    enabled: true, allowedWorkspaces: [workspace], executionMode: "accept-edits", defaultTimeoutMs: 60_000,
    maxConcurrentTasks: 1,
  },
};
const pool = {
  checkAdmission: () => ({ allowed: true }),
  hasSession: () => true,
  runTurn: async (_request: unknown, options: { beforePrompt?: () => void }) => {
    options.beforePrompt?.();
    return result(status, reported);
  },
  reclaimIdle: async () => true,
  closeSession: async () => true,
} as unknown as AgyDelegationSessionPool;
const outcome = await runWithRequestPeer({ local: true }, () => executeComboAgyDelegation({
  req: new Request("http://localhost/v1/responses", { method: "POST" }),
  body: { metadata: { cwd: workspace }, input: "task", stream },
  comboId: "mix", config, pool, ownerPrincipal: "owner", lane: undefined,
  target: { provider: "antigravity-acp", model: "gemini-3.8-flash" },
  targetRoute: { providerName: "antigravity-acp", modelId: "gemini-3.8-flash" }, responseModel: "combo/mix",
  replayOwnerKey: "a".repeat(64),
  retainResponseState: true,
}));
if (!outcome.ok) throw new Error(outcome.errorCode);
return outcome.response.text();
}

function prepareFixture() { configureResponseStatePersistence("memory-only"); clearResponseStateMemoryForTests(); }

function restoreFixture() { clearResponseStateMemoryForTests(); configureResponseStatePersistence("disk"); }

async function assertNumbersEveryEventInOrder() {
  for (const [status, terminalType] of [
      ["completed", "response.completed"],
      ["partial", "response.incomplete"],
    ] as const) {
    prepareFixture();
    try {
      const text = await responseFor(status, true);
      const events = text.trim().split("\n\n").map(frame => {
        const data = frame.split("\n").find(line => line.startsWith("data: "))!.slice(6);
        return JSON.parse(data) as { type: string; sequence_number: number };
      });
      expect(events.map(event => event.sequence_number)).toEqual(events.map((_, index) => index));
      expect(events.map(event => event.type)).toEqual([
        "response.created", "response.output_item.added", "response.content_part.added",
        "response.output_text.delta", "response.output_text.done", "response.content_part.done",
        "response.output_item.done", terminalType,
      ]);
    } finally {
      restoreFixture();
    }
  }
}

async function assertStoresDelegatedOutputForPreviousResponseIdReplayWithStream() {
  for (const stream of [false, true] as const) {
    prepareFixture();
    try {
      const text = await responseFor("completed", stream, false);
      const response = stream
        ? JSON.parse(text.split("event: response.completed\ndata: ")[1]!.split("\n")[0]!).response
        : JSON.parse(text);
      const expanded = expandPreviousResponseInput({ previous_response_id: response.id, input: "Continue." }, undefined, "a".repeat(64)) as { input: unknown[] };
      expect(expanded.input).toContainEqual(response.output[0]);
      expect(expanded.input.at(-1)).toEqual({ role: "user", content: "Continue." });
    } finally {
      restoreFixture();
    }
  }
}

async function assertSerializesACPUsageDetailsForStreamStreamWithUsage() {
  for (const stream of [false, true]) {
    for (const reported of [false, true] as const) {
      prepareFixture();
      try {
        const text = await responseFor("completed", stream, reported);
        const payload = stream
          ? JSON.parse(text.split("event: response.completed\ndata: ")[1]!.split("\n")[0]!).response
          : JSON.parse(text);
        expect(payload.usage).toMatchObject({
          total_tokens: reported ? 50000 : 0, input_tokens: reported ? 49900 : 0, output_tokens: reported ? 100 : 0,
          input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 },
        });
      } finally {
        restoreFixture();
      }
    }
  }
}

export async function assertAgyStreamPersistence() {
  await assertNumbersEveryEventInOrder();
  await assertStoresDelegatedOutputForPreviousResponseIdReplayWithStream();
  await assertSerializesACPUsageDetailsForStreamStreamWithUsage();
}
