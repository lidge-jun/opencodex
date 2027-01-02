import { resetComboAgySessionRegistryForTests, setComboAgySessionPoolForTests } from "./combo-agy-registry-fixture";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig } from "../../src/config/proxy-env";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { executeComboResponses } from "../../src/server/responses/core-combo";
import { clearComboRecallForTests } from "../../src/server/responses/combo-session-recall";
import { sessionLaneIdFromRequest } from "../../src/server/request-log-conversation";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import type { TransientSendBudget } from "../../src/lib/upstream-retry";
import { executeComboAgyDelegation } from "../../src/task-delegation-combo/combo-agy-delegation";
import { evaluateComboAgySwitchBoundary } from "../../src/task-delegation-combo/combo-agy-handoff";
import { lookupComboAgyLane, rememberComboAgyLane } from "../../src/task-delegation-combo/combo-agy-session-registry";
import type { AgyDelegationSessionPool } from "../../src/task-delegation-combo/agy-session-pool";
import type { AgySessionTurnRequest } from "../../src/task-delegation-combo/agy-pool-state";
import type { AgyDelegationTaskResult } from "../../src/agy-delegation/types";
import type { OcxConfig } from "../../src/types";
import { runWithRequestPeer } from "../../src/lib/request-peer-scope";

export const locally = <T>(run: () => T): T => runWithRequestPeer({ local: true }, run);

export const executeComboAgyDelegationLocal = (...args: Parameters<typeof executeComboAgyDelegation>) => locally(() => executeComboAgyDelegation(...args));

export const executeComboResponsesLocal = (...args: Parameters<typeof executeComboResponses>) => locally(() => executeComboResponses(...args));

const tempDirs: string[] = [];

export function makeTempDir(prefix: string): string {
const dir = mkdtempSync(join(tmpdir(), prefix));
tempDirs.push(dir);
return dir;
}

export function completedResult(summary: string, sessionId = "sess-agy-1", model = "gemini-3.8-flash"): AgyDelegationTaskResult {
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

export function makeFakePool(overrides: {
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

export const call = { type: "function_call", call_id: "c1", name: "write_file", arguments: "{}" };

export const result = { type: "function_call_output", call_id: "c1", output: "done" };

export const developer = { role: "developer", content: "context" };

export const activeSession = { delegationSessionId: "s1", ownerPrincipal: "owner", workspacePath: "repo", lastResponseId: "resp_1" };

export const boundary = (body: unknown) => evaluateComboAgySwitchBoundary({ body, headers: new Headers(), activeSession });

export const blocked = { allowed: false, reason: "uncertain_tool_outcome" };

export const confirmed = { allowed: true, kind: "post_tool_boundary" };

export const linkType = process.platform === "win32" ? "junction" : "dir";

export const canCreateLink = (() => {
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

export function setup(content: unknown = "Check this") {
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
    sendBudget?: TransientSendBudget, previous = old.lastResponseId) => executeComboResponsesLocal(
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

export function restoreFixture() {
  resetComboAgySessionRegistryForTests();
  clearComboRecallForTests();
  clearComboSelectionState();
  clearComboTargetCooldowns();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
}
