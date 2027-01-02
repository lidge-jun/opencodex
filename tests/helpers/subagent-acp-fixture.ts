import { resetComboAgySessionRegistryForTests } from "./combo-agy-registry-fixture";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig } from "../../src/config/proxy-env";
import { clearComboRecallForTests } from "../../src/server/responses/combo-session-recall";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { handleResponses } from "../../src/server/responses";
import { resetSubagentModelFallbackStateForTests } from "../../src/codex/subagent-model-fallback";

import type { AgyDelegationSessionPool } from "../../src/task-delegation-combo/agy-session-pool";
import type { AgySessionTurnRequest } from "../../src/task-delegation-combo/agy-pool-state";
import type { AgyDelegationTaskResult } from "../../src/agy-delegation/types";
import type { OcxConfig } from "../../src/types";
import { runWithRequestPeer } from "../../src/lib/request-peer-scope";

export const handleResponsesLocal = (...args: Parameters<typeof handleResponses>) =>
runWithRequestPeer({ local: true }, () => handleResponses(...args));

const tempDirs: string[] = [];

export function makeTempDir(prefix: string): string {
const dir = mkdtempSync(join(tmpdir(), prefix));
tempDirs.push(dir);
return dir;
}

function completedResult(summary: string, sessionId = "sess-sub-1", model = "gemini-3.8-flash"): AgyDelegationTaskResult {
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
  agentReported: { summary, changedFiles: [], verificationClaims: [] },
  diagnostics: {
    code: "ok",
    message: "ok",
    outputTruncated: false,
    model,
    executionMode: "default",
    cliVersion: "1.5.30",
  },
  durationMs: 10,
  usage: { inputTokens: 8, outputTokens: 4 },
};
}

export function makeFakePool(beforePrompt?: () => void): { pool: AgyDelegationSessionPool; calls: AgySessionTurnRequest[] } {
const calls: AgySessionTurnRequest[] = [];
const activeSessions = new Set<string>();
const pool: AgyDelegationSessionPool = {
  hasSession: id => activeSessions.has(id),
  size: () => activeSessions.size,
  checkAdmission: () => ({ allowed: true }),
  getExcludedModels: () => new Set(),
  isModelExcluded: () => false,
  guards: {} as AgyDelegationSessionPool["guards"],
  runTurn: async (req, opts) => {
    beforePrompt?.();
    try { opts.beforePrompt?.(req.model); } catch {
      const result = completedResult("");
      return { ...result, status: "failed", diagnostics: { ...result.diagnostics, code: "agy_send_admission_refused", message: "fixture refused", retryable: false } };
    }
    calls.push(req);
    const res = completedResult(`sub-agy:${req.task}`, req.sessionId ?? "sess-sub-1", req.model ?? "gemini-3.8-flash");
    opts.onEvent?.({ type: "text_delta", text: res.summary });
    if (res.sessionId) activeSessions.add(res.sessionId);
    return res;
  },
  reclaimIdle: async () => true,
  reclaimIdleOverlapping: async () => true,
  closeSession: async id => activeSessions.delete(id),
  closeAll: async () => { activeSessions.clear(); },
};
return { pool, calls };
}

export function makeConfig(workspace: string, extra: Partial<OcxConfig> = {}): OcxConfig {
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
      models: ["gemini-3.8-flash", "gemini-4-neon"],
    },
    "mistral-vibe-acp": {
      adapter: "vibe-acp",
      baseUrl: "https://docs.mistral.ai/vibe/code/use-vibe-in-other-ides",
      models: ["vibe"],
    },
  },
  ...extra,
};
}

export function spawnHeaders(sessionId: string): Headers {
return new Headers({
  "content-type": "application/json",
  "x-openai-subagent": "collab_spawn",
  "session-id": sessionId,
});
}

export function restoreFixture() {
  resetComboAgySessionRegistryForTests();
  clearComboRecallForTests();
  clearComboSelectionState();
  clearComboTargetCooldowns();
  resetSubagentModelFallbackStateForTests();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
}
