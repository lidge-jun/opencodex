import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADAPTER_REGISTRY } from "../../src/adapters/registry";
import { getDefaultConfig } from "../../src/config/proxy-env";
import { validateConfigCandidate } from "../../src/config/diagnostics";
import { loadConfig } from "../../src/config";
import { clearComboRecallForTests } from "../../src/server/responses/combo-session-recall";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { handleResponses } from "../../src/server/responses";
import { applyCompactionRoutingOverride } from "../../src/server/responses/compaction-routing";
import {
  AUTO_COMPACTION_GPT6_LUNA_MODEL,
  AUTO_COMPACTION_MANUAL_REQUIRED_CODE,
} from "../../src/server/responses/gpt-compaction-routing";
import {
  noteSubagentModelFailure,
  resetSubagentModelFallbackStateForTests,
} from "../../src/codex/subagent-model-fallback";
import {
  isLaneSwitchedToAgy,
  resetComboAgySessionRegistryForTests,
  setComboAgySessionPoolForTests,
} from "../../src/task-delegation-combo/combo-agy-session-registry";
import { sessionLaneIdFromRequest } from "../../src/server/request-log-conversation";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import type { AgyDelegationSessionPool, AgySessionTurnRequest } from "../../src/task-delegation-combo/agy-session-pool";
import type { AgyDelegationTaskResult } from "../../src/agy-delegation/types";
import type { OcxConfig } from "../../src/types";
import { runWithRequestPeer } from "../../src/lib/request-peer-scope";

const handleResponsesLocal = (...args: Parameters<typeof handleResponses>) =>
  runWithRequestPeer({ local: true }, () => handleResponses(...args));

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
  resetSubagentModelFallbackStateForTests();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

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

function makeFakePool(beforePrompt?: () => void): { pool: AgyDelegationSessionPool; calls: AgySessionTurnRequest[] } {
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

function spawnHeaders(sessionId: string): Headers {
  return new Headers({
    "content-type": "application/json",
    "x-openai-subagent": "collab_spawn",
    "session-id": sessionId,
  });
}

describe("Phase 3-A: Direct subagent execution via official AGY ACP task delegation", () => {
  test("subagent settings APIs and loadConfig reload preserve antigravity-acp/* and AGY combos while keeping unattended blockers", async () => {
    const { handleSubagentModelRoutes } = await import("../../src/server/management/subagent-model-routes");
    const { handleAgentSettingsRoutes } = await import("../../src/server/management/agent-settings-routes");

    const root = makeTempDir("ocx-sub-cfg-");
    const ws = join(root, "repo");
    const ocxHome = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(ocxHome, { recursive: true });

    const prevHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = ocxHome;
    try {
      const cfg = makeConfig(ws, {
        combos: {
          "sub-agy": {
            strategy: "failover",
            targets: [
              { provider: "antigravity-acp", model: "gemini-3.8-flash" },
              { provider: "openai", model: "gpt-6.1-sol" },
            ],
          },
        },
      });
      const configPath = join(ocxHome, "config.json");
      const saveConfig = (next: OcxConfig) => writeFileSync(configPath, JSON.stringify(next, null, 2));
      const makeCtx = (req: Request) => ({
        req,
        url: new URL(req.url),
        config: cfg,
        deps: {
          saveConfigPreservingClaudeCode: saveConfig,
          fetchAllModels: async () => [],
        },
        convergeCodexCatalog: async () => undefined,
        syncClaudeAgentDefsBestEffort: () => undefined,
      });

      // PUT /api/subagent-models preserves both antigravity-acp/* and combo/sub-agy
      const putRoster = await handleSubagentModelRoutes(
        makeCtx(new Request("http://localhost/api/subagent-models", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ models: ["antigravity-acp/gemini-3.8-flash", "combo/sub-agy"] }),
        })) as never,
        async () => undefined,
      );
      expect(putRoster?.status).toBe(200);

      // PUT /api/subagent-model-fallback preserves both antigravity-acp/* and combo/sub-agy
      const putFallback = await handleAgentSettingsRoutes(
        makeCtx(new Request("http://localhost/api/subagent-model-fallback", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ models: ["antigravity-acp/gemini-3.8-flash", "combo/sub-agy"], pollMs: 30_000 }),
        })) as never,
      );
      expect(putFallback?.status).toBe(200);

      // PUT /api/injection-model with syncCodexSubagentDefaults: true accepts antigravity-acp/*
      const putInjAgy = await handleAgentSettingsRoutes(
        makeCtx(new Request("http://localhost/api/injection-model", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "antigravity-acp/gemini-3.8-flash", syncCodexSubagentDefaults: true }),
        })) as never,
      );
      expect(putInjAgy?.status).toBe(200);

      // The upstream Vibe opt-out remains independent of managed Antigravity delegation.
      const putInjVibe = await handleAgentSettingsRoutes(
        { ...makeCtx(new Request("http://localhost/api/injection-model", {
          method: "PUT", headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "mistral-vibe-acp/vibe", syncCodexSubagentDefaults: true }),
        })), config: { ...cfg, providers: { ...cfg.providers, "mistral-vibe-acp": {
          ...cfg.providers["mistral-vibe-acp"]!, restrictToLocalInteractive: true,
        } } } } as never,
      );
      expect(putInjVibe?.status).toBe(400);

      // loadConfig() disk reload keeps AGY subagent settings intact
      const reloaded = loadConfig();
      expect(reloaded.subagentModels).toEqual(["antigravity-acp/gemini-3.8-flash", "combo/sub-agy"]);
      expect(reloaded.subagentModelFallback).toEqual(["antigravity-acp/gemini-3.8-flash", "combo/sub-agy"]);
      expect(reloaded.injectionModel).toBe("antigravity-acp/gemini-3.8-flash");
      expect(reloaded.syncCodexSubagentDefaults).toBe(true);

      // Unattended memoryModels, shadowCallIntercept, and auto compaction remain rejected
      expect(validateConfigCandidate(makeConfig(ws, { memoryModels: { extract: { model: "openai/gpt-6-luna" } } })).ok).toBe(true);
      expect(validateConfigCandidate(makeConfig(ws, { shadowCallIntercept: { enabled: true, model: "openai/gpt-6-luna" } })).ok).toBe(true);
      expect(validateConfigCandidate(makeConfig(ws, { memoryModels: { extract: { model: "antigravity-acp/gemini-3.8-flash" } } })).ok).toBe(false);
      expect(validateConfigCandidate(makeConfig(ws, { shadowCallIntercept: { enabled: true, model: "antigravity-acp/gemini-3.8-flash" } })).ok).toBe(false);
      expect(validateConfigCandidate(makeConfig(ws, { compactionRouting: { model: "antigravity-acp/gemini-3.8-flash", triggers: ["auto"] } })).ok).toBe(false);
    } finally {
      if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = prevHome;
    }
  });

  test("direct ACP subagent rechecks the live destination scope at prompt time", async () => {
    const root = makeTempDir("ocx-sub-live-scope-");
    const ws = join(root, "workspace"), home = join(root, "ocx-home");
    mkdirSync(ws); mkdirSync(home);
    const previousHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = home;
    const releaseSpend = acquireOwnedSpendHome();
    const cfg = makeConfig(ws, {
      apiKeys: [{ id: "scope-fixture", name: "fixture", key: "ocx_data_" + "a".repeat(40), createdAt: "2026-01-01T00:00:00.000Z",
        allowedModels: ["antigravity-acp/gemini-3.8-flash"] }],
    });
    let narrow = false;
    const { pool, calls } = makeFakePool(() => {
      if (narrow) cfg.apiKeys![0] = { ...cfg.apiKeys![0]!, allowedModels: ["openai/gpt-6-luna"] };
    });
    setComboAgySessionPoolForTests(pool);
    const dispatch = (lane: string) => handleResponsesLocal(
      new Request("http://localhost/v1/responses", { method: "POST", headers: spawnHeaders(lane),
        body: JSON.stringify({ model: "antigravity-acp/gemini-3.8-flash", metadata: { cwd: ws },
          input: [{ role: "user", content: "Inspect parser" }] }) }),
      cfg, { model: "", provider: "" },
      { admission: { kind: "configured", keyId: "scope-fixture", source: "dedicated" },
        replayPrincipal: { clientPrincipalId: "scope-owner" } },
    );
    try {
      const allowed = await dispatch("allowed-scope");
      await allowed.text();
      expect(allowed.status).toBe(200);
      expect(calls).toHaveLength(1);
      narrow = true;
      const denied = await dispatch("narrowed-scope");
      await denied.text();
      expect(denied.status).toBe(403);
      expect(calls).toHaveLength(1);
      expect(cfg.apiKeys![0]!.id).toBe("scope-fixture");
    } finally {
      releaseSpend();
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
    }
  });

  test.extend({})("direct ACP rejects a workspace symlink escaping the allowed root", async ({ skip }) => {
    const root = makeTempDir("ocx-sub-escape-");
    const allowed = join(root, "allowed");
    const outside = join(root, "outside");
    mkdirSync(allowed);
    mkdirSync(outside);
    const escapeLink = join(allowed, "escape-sub");
    try {
      symlinkSync(outside, escapeLink, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES" || code === "ENOSYS") skip(`Symlink unavailable: ${code}`);
      throw error;
    }
    const ocxHome = join(root, "ocx-home");
    mkdirSync(ocxHome);
    const previousHome = process.env.OPENCODEX_HOME;
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.OPENCODEX_HOME = ocxHome;
    process.env.CODEX_HOME = ocxHome;
    const releaseSpend = acquireOwnedSpendHome();
    const { pool, calls } = makeFakePool();
    setComboAgySessionPoolForTests(pool);
    try {
      const cfg = makeConfig(allowed);
      const dispatch = (cwd: string, lane: string) => handleResponsesLocal(
        new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: spawnHeaders(lane),
          body: JSON.stringify({
            model: "antigravity-acp/gemini-3.8-flash",
            stream: false,
            metadata: { cwd },
            input: [{ role: "user", content: "Inspect" }],
          }),
        }),
        cfg,
        { model: "", provider: "" },
        { replayPrincipal: { clientPrincipalId: "u1" } },
      );
      const escapeRes = await dispatch(escapeLink, "sub-lane-sym");
      expect(escapeRes.status).toBe(403);
      const escapeBody = await escapeRes.json() as { error?: { code?: string } };
      expect(escapeBody.error?.code).toBe("workspace_not_authorized");
      expect(calls).toHaveLength(0);

      const allowedRes = await dispatch(allowed, "sub-lane-allowed-control");
      await allowedRes.text();
      expect(allowedRes.status).toBe(200);
      expect(calls).toHaveLength(1);
    } finally {
      releaseSpend();
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
    }
  });

  test("direct subagent wire override to Responses bypasses ACP delegation", async () => {
    const root = makeTempDir("ocx-sub-wire-");
    const allowed = join(root, "allowed");
    const ocxHome = join(root, "ocx-home");
    mkdirSync(allowed);
    mkdirSync(ocxHome);
    const previousHome = process.env.OPENCODEX_HOME;
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.OPENCODEX_HOME = ocxHome;
    process.env.CODEX_HOME = ocxHome;
    const releaseSpend = acquireOwnedSpendHome();
    const { pool, calls } = makeFakePool();
    setComboAgySessionPoolForTests(pool);
    const cfg = makeConfig(allowed);
    cfg.providers["antigravity-acp"]!.modelAdapters = { "gemini-3.8-flash": "openai-responses" };
    const create = ADAPTER_REGISTRY["openai-responses"].create;
    const adapterSpy = spyOn(ADAPTER_REGISTRY["openai-responses"], "create").mockImplementation((...args) => ({
      ...create(...args),
      passthrough: undefined,
      async runTurn(_parsed, _incoming, emit) {
        emit({ type: "text_delta", text: "ordinary Responses route" });
        emit({ type: "done" });
      },
    }));
    try {
      const response = await handleResponsesLocal(
        new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: spawnHeaders("sub-lane-wire-override"),
          body: JSON.stringify({
            model: "antigravity-acp/gemini-3.8-flash",
            stream: true,
            metadata: { cwd: allowed },
            input: [{ role: "user", content: "Inspect" }],
          }),
        }),
        cfg,
        { model: "", provider: "" },
        { replayPrincipal: { clientPrincipalId: "u1" } },
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("ordinary Responses route");
      expect(calls).toHaveLength(0);
      expect(adapterSpy).toHaveBeenCalled();

      cfg.providers["wire-test"] = {
        adapter: "openai-responses",
        baseUrl: "https://example.invalid/v1",
        models: ["gemini-3.8-flash"],
        modelAdapters: { "gemini-3.8-flash": "agy-acp" },
      };
      const unsupported = await handleResponsesLocal(
        new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: spawnHeaders("sub-lane-unsupported-wire"),
          body: JSON.stringify({ model: "wire-test/gemini-3.8-flash", stream: true, metadata: { cwd: allowed },
            input: [{ role: "user", content: "Inspect" }] }),
        }),
        cfg,
        { model: "", provider: "" },
        { replayPrincipal: { clientPrincipalId: "u1" } },
      );
      expect(unsupported.status).toBe(200);
      expect(await unsupported.text()).toContain("ordinary Responses route");
      expect(calls).toHaveLength(0);
    } finally {
      adapterSpy.mockRestore();
      releaseSpend();
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
    }
  });

  test("isThreadSpawnRequest + direct antigravity-acp/<model> runs via ACP session pool, enforces workspace auth, and never invokes raw proxy", async () => {
    const root = makeTempDir("ocx-sub-direct-");
    const allowed = join(root, "allowed");
    const outside = join(root, "outside");
    const ocxHome = join(root, "ocx-home");
    mkdirSync(allowed, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(ocxHome, { recursive: true });

    const prevHome = process.env.OPENCODEX_HOME;
    const prevCodex = process.env.CODEX_HOME;
    process.env.OPENCODEX_HOME = ocxHome;
    process.env.CODEX_HOME = ocxHome;
    const releaseSpend = acquireOwnedSpendHome();

    const { pool, calls } = makeFakePool();
    setComboAgySessionPoolForTests(pool);
    const adapterSpy = spyOn(ADAPTER_REGISTRY["agy-acp"], "create").mockImplementation(() => {
      throw new Error("raw proxy adapter must never be called for direct subagent delegation");
    });

    try {
      const cfg = makeConfig(allowed);
      let firstOutputCalls = 0;
      const completedModels: string[] = [];

      // SSE success path
      const sseRes = await handleResponsesLocal(
        new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: spawnHeaders("sub-lane-1"),
          body: JSON.stringify({
            model: "antigravity-acp/gemini-3.8-flash",
            stream: true,
            metadata: { cwd: allowed },
            input: [{ role: "user", content: "Inspect parser" }],
          }),
        }),
        cfg,
        { model: "", provider: "" },
        {
          replayPrincipal: { clientPrincipalId: "u1" },
          onFirstOutput: () => { firstOutputCalls++; },
          onResponseComplete: model => { completedModels.push(model); },
        },
      );
      expect(sseRes.status).toBe(200);
      const sse = await sseRes.text();
      expect(sse).toContain("event: response.output_text.delta");
      expect(sse).toContain("event: response.completed");
      expect(adapterSpy).not.toHaveBeenCalled();
      expect(calls).toHaveLength(1);
      expect(firstOutputCalls).toBe(1);
      expect(completedModels).toEqual(["gemini-3.8-flash"]);
      expect(calls[0]?.task).toBe("Inspect parser");
      expect(isLaneSwitchedToAgy(sessionLaneIdFromRequest(spawnHeaders("sub-lane-1")), "u1")).toBe(true);

      // Same-task follow-up reuses bound session without history replay
      const followRes = await handleResponsesLocal(
        new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: spawnHeaders("sub-lane-1"),
          body: JSON.stringify({
            model: "antigravity-acp/gemini-3.8-flash",
            stream: false,
            metadata: { cwd: allowed },
            input: [
              { role: "user", content: "Inspect parser" },
              { type: "message", role: "assistant", id: sse.match(/"id":"(msg_resp_agy_[^"]+)"/)?.[1], content: "Checked." },
              { role: "user", content: "Add regression test" },
            ],
          }),
        }),
        cfg,
        { model: "", provider: "" },
        { replayPrincipal: { clientPrincipalId: "u1" } },
      );
      await followRes.text();
      expect(followRes.status).toBe(200);
      expect(calls[1]?.sessionId).toBe("sess-sub-1");
      expect(calls[1]?.task).toBe("Add regression test");

      // Missing cwd -> 403
      const missingCwd = await handleResponsesLocal(
        new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: spawnHeaders("sub-lane-nocwd"),
          body: JSON.stringify({
            model: "antigravity-acp/gemini-3.8-flash",
            stream: false,
            input: [{ role: "user", content: "Inspect" }],
          }),
        }),
        cfg,
        { model: "", provider: "" },
        { replayPrincipal: { clientPrincipalId: "u1" } },
      );
      await missingCwd.text();
      expect(missingCwd.status).toBe(403);

      // Outside allowedWorkspaces -> 403
      const outsideRes = await handleResponsesLocal(
        new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: spawnHeaders("sub-lane-outside"),
          body: JSON.stringify({
            model: "antigravity-acp/gemini-3.8-flash",
            stream: false,
            metadata: { cwd: outside },
            input: [{ role: "user", content: "Inspect" }],
          }),
        }),
        cfg,
        { model: "", provider: "" },
        { replayPrincipal: { clientPrincipalId: "u1" } },
      );
      await outsideRes.text();
      expect(outsideRes.status).toBe(403);

      // Opt-out must stop before transport, even with the legacy adapter opt-in.
      const disabledCfg = makeConfig(allowed, { agyDelegation: { enabled: false, allowedWorkspaces: [allowed] } });
      disabledCfg.providers["antigravity-acp"]!.restrictToLocalInteractive = false;
      const optOutRes = await handleResponsesLocal(
        new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: spawnHeaders("sub-lane-disabled"),
          body: JSON.stringify({
            model: "antigravity-acp/gemini-3.8-flash",
            stream: false,
            metadata: { cwd: allowed },
            input: [{ role: "user", content: "Inspect" }],
          }),
        }),
        disabledCfg,
        { model: "", provider: "" },
        { replayPrincipal: { clientPrincipalId: "u1" } },
      );
      expect(optOutRes.status).toBe(403);
      expect((await optOutRes.json() as { error?: { code?: string } }).error?.code).toBe("agy_acp_interactive_only");
      expect(adapterSpy).not.toHaveBeenCalled();
      expect(calls).toHaveLength(2);
    } finally {
      adapterSpy.mockRestore();
      releaseSpend();
      if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = prevHome;
      if (prevCodex === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodex;
    }
  });

  test.each(["antigravity-acp", "open-agy", "custom-alias"])("subagent fallback through %s and AGY combo use the session pool without raw proxy calls", async selector => {
    const root = makeTempDir("ocx-sub-fb-");
    const ws = join(root, "repo");
    const ocxHome = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(ocxHome, { recursive: true });

    const prevHome = process.env.OPENCODEX_HOME;
    const prevCodex = process.env.CODEX_HOME;
    process.env.OPENCODEX_HOME = ocxHome;
    process.env.CODEX_HOME = ocxHome;
    const releaseSpend = acquireOwnedSpendHome();

    const { pool, calls } = makeFakePool();
    setComboAgySessionPoolForTests(pool);
    const adapterSpy = spyOn(ADAPTER_REGISTRY["agy-acp"], "create").mockImplementation(() => {
      throw new Error("raw proxy adapter must never be called");
    });

    try {
      const cfg = makeConfig(ws, {
        subagentModelFallback: [selector === "custom-alias" ? selector : `${selector}/gemini-3.8-flash`],
        combos: {
          "sub-mix": {
            strategy: "failover",
            targets: [
              { provider: "antigravity-acp", model: "gemini-3.8-flash" },
              { provider: "openai", model: "gpt-6.1-sol" },
            ],
          },
        },
      });
      cfg.providers["open-agy"] = { ...cfg.providers["antigravity-acp"]!, modelAliases: { "gemini-3.8-flash": "custom-alias" } };
      noteSubagentModelFailure("gpt-6.1-sol", "429", cfg);
      noteSubagentModelFailure("openai/gpt-6.1-sol", "429", cfg);

      const fbRes = await handleResponsesLocal(
        new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: spawnHeaders("sub-fb-lane"),
          body: JSON.stringify({
            model: "openai/gpt-6.1-sol",
            stream: false,
            metadata: { cwd: ws },
            input: [{ role: "user", content: "Fallback delegated task" }],
          }),
        }),
        cfg,
        { model: "", provider: "" },
        { replayPrincipal: { clientPrincipalId: "u1" } },
      );
      await fbRes.text();
      expect(fbRes.status).toBe(200);
      expect(calls[0]?.task).toBe("Fallback delegated task");
      expect(calls[0]?.model).toBe("gemini-3.8-flash");

      const comboRes = await handleResponsesLocal(
        new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: spawnHeaders("sub-combo-lane"),
          body: JSON.stringify({
            model: "combo/sub-mix",
            stream: false,
            metadata: { cwd: ws },
            input: [{ role: "user", content: "Combo delegated task" }],
          }),
        }),
        cfg,
        { model: "", provider: "" },
        { replayPrincipal: { clientPrincipalId: "u1" } },
      );
      await comboRes.text();
      expect(comboRes.status).toBe(200);
      expect(calls[1]?.task).toBe("Combo delegated task");
      const disabled = { ...cfg, agyDelegation: { ...cfg.agyDelegation, enabled: false } };
      const blocked = await handleResponsesLocal(
        new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: spawnHeaders("sub-combo-disabled"),
          body: JSON.stringify({
            model: "combo/sub-mix",
            stream: false,
            metadata: { cwd: ws },
            input: [{ role: "user", content: "Do not execute" }],
          }),
        }),
        disabled,
        { model: "", provider: "" },
        { replayPrincipal: { clientPrincipalId: "u1" } },
      );
      expect(blocked.status).toBe(403);
      expect(await blocked.json()).toMatchObject({ error: { code: "agy_delegation_disabled" } });
      expect(calls).toHaveLength(2);
      expect(adapterSpy).not.toHaveBeenCalled();
    } finally {
      adapterSpy.mockRestore();
      releaseSpend();
      if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = prevHome;
      if (prevCodex === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodex;
    }
  });

  test("subagent AGY compact locks auto compaction to openai/gpt-6-luna (aborts when unavailable) and allows manual /compact", () => {
    const root = makeTempDir("ocx-sub-compact-");
    const ws = join(root, "repo");
    mkdirSync(ws, { recursive: true });
    const cfg = makeConfig(ws, {
      compactionRouting: { model: "openai/gpt-6.1-sol", triggers: ["auto"] },
    });

    const autoHeaders = new Headers({
      "x-openai-subagent": "collab_spawn",
      "x-codex-turn-metadata": JSON.stringify({
        request_kind: "compaction",
        compaction: { trigger: "auto", implementation: "responses" },
      }),
    });
    const autoBody = { model: "antigravity-acp/gemini-3.8-flash", input: [{ type: "compaction_trigger" }] };
    const autoOverride = applyCompactionRoutingOverride(autoBody, autoHeaders, cfg, { endpoint: "responses" });
    expect(autoOverride).toMatchObject({ excludeAgyTargets: true, autoGptFallback: true });
    expect(autoBody.model).toBe(AUTO_COMPACTION_GPT6_LUNA_MODEL);

    const noOpenAi = makeConfig(ws, {
      providers: {
        "antigravity-acp": { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp", models: ["gemini-3.8-flash"] },
      },
    });
    const abortBody = { model: "antigravity-acp/gemini-3.8-flash", input: [{ type: "compaction_trigger" }] };
    const abortOverride = applyCompactionRoutingOverride(abortBody, autoHeaders, noOpenAi, { endpoint: "responses" });
    expect(abortOverride?.autoCompactionAbort?.code).toBe(AUTO_COMPACTION_MANUAL_REQUIRED_CODE);
    expect(abortOverride?.autoCompactionAbort?.message).toContain("/compact");

    const manualHeaders = new Headers({
      "x-openai-subagent": "collab_spawn",
      "x-codex-turn-metadata": JSON.stringify({
        request_kind: "compaction",
        compaction: { trigger: "manual", implementation: "responses" },
      }),
    });
    const manualBody = { model: "antigravity-acp/gemini-3.8-flash", input: [{ type: "compaction_trigger" }] };
    const manualOverride = applyCompactionRoutingOverride(manualBody, manualHeaders, noOpenAi, { endpoint: "responses" });
    expect(manualOverride?.autoCompactionAbort).toBeUndefined();
    expect(manualOverride?.autoGptFallback).toBeUndefined();
  });
});
