import { setComboAgySessionPoolForTests } from "./combo-agy-registry-fixture";
import { expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ADAPTER_REGISTRY } from "../../src/adapters/registry";
import { validateConfigCandidate } from "../../src/config/diagnostics";
import { loadConfig } from "../../src/config";
import { applyCompactionRoutingOverride } from "../../src/server/responses/compaction-routing";
import { AUTO_COMPACTION_GPT6_LUNA_MODEL, AUTO_COMPACTION_MANUAL_REQUIRED_CODE } from "../../src/server/responses/gpt-compaction-routing";
import { noteSubagentModelFailure } from "../../src/codex/subagent-model-fallback";
import { isLaneSwitchedToAgy } from "../../src/task-delegation-combo/combo-agy-session-registry";
import { sessionLaneIdFromRequest } from "../../src/server/request-log-conversation";
import { beginRequestAttempt, type RequestLogContext } from "../../src/server/request-log";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import type { OcxConfig } from "../../src/types";
import { handleResponsesLocal, makeTempDir, makeFakePool, makeConfig, spawnHeaders, restoreFixture } from "./subagent-acp-fixture";

async function assertSubagentSettingsAPIsAndLoadConfigReloadPreserveAntigravityAcpAnd() {
  try {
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
  } finally {
    restoreFixture();
  }
}

async function assertDirectACPSubagentRechecksTheLiveDestinationScopeAtPrompt() {
  try {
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
    const dispatch = (lane: string, log: RequestLogContext = { model: "", provider: "" }) => handleResponsesLocal(
      new Request("http://localhost/v1/responses", { method: "POST", headers: spawnHeaders(lane),
        body: JSON.stringify({ model: "antigravity-acp/gemini-3.8-flash", metadata: { cwd: ws },
          input: [{ role: "user", content: "Inspect parser" }] }) }),
      cfg, log,
      { admission: { kind: "configured", keyId: "scope-fixture", source: "dedicated" },
        replayPrincipal: { clientPrincipalId: "scope-owner" } },
    );
    try {
      const allowed = await dispatch("allowed-scope");
      await allowed.text();
      expect(allowed.status).toBe(200);
      expect(calls).toHaveLength(1);
      narrow = true;
      const deniedLog: RequestLogContext = { model: "", provider: "" };
      const denied = await dispatch("narrowed-scope", deniedLog);
      await denied.text();
      expect(denied.status).toBe(403);
      expect(calls).toHaveLength(1);
      expect(deniedLog.attempts?.some(attempt => attempt.adapter === "agy-acp" && attempt.sendCount > 0) ?? false).toBe(false);
      expect(cfg.apiKeys![0]!.id).toBe("scope-fixture");
    } finally {
      releaseSpend();
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
    }
  } finally {
    restoreFixture();
  }
}

async function assertDirectSubagentWireOverrideToResponsesBypassesACPDelegation() {
  try {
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
      expect(adapterSpy.mock.calls.length).toBeGreaterThan(0);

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
  } finally {
    restoreFixture();
  }
}

async function assertIsThreadSpawnRequestDirectAntigravityAcpModelRunsViaACPSessionPool() {
  try {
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
      const previousAttempt = beginRequestAttempt(1, "openai", "prior-model", "openai-responses");
      const directLog: RequestLogContext = { model: "", provider: "", attempts: [previousAttempt], activeAttempt: previousAttempt };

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
        directLog,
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

      const strictHeaders = spawnHeaders("sub-lane-strict");
      strictHeaders.set("thread-id", "sub-thread-strict");
      const strictOptions = { replayPrincipal: { clientPrincipalId: "u1" }, plaintextV2Decision: true };
      const strictFirst = await handleResponsesLocal(new Request("http://localhost/v1/responses", {
        method: "POST", headers: strictHeaders,
        body: JSON.stringify({ model: "antigravity-acp/gemini-3.8-flash", metadata: { cwd: allowed }, input: [{ role: "user", content: "Inspect strict" }] }),
      }), cfg, { model: "", provider: "" }, strictOptions);
      const strictFirstBody = await strictFirst.json() as { id: string };
      expect(strictFirst.status).toBe(200);
      const callsBeforeMismatch = calls.length;
      const mismatchHeaders = new Headers(strictHeaders);
      mismatchHeaders.set("thread-id", "different-thread");
      for (const [headers, options] of [[strictHeaders, { ...strictOptions, replayPrincipal: { clientPrincipalId: "different-owner" } }], [mismatchHeaders, strictOptions]] as const) {
        const mismatch = await handleResponsesLocal(new Request("http://localhost/v1/responses", {
          method: "POST", headers,
          body: JSON.stringify({ model: "antigravity-acp/gemini-3.8-flash", metadata: { cwd: allowed }, previous_response_id: strictFirstBody.id, input: [{ role: "user", content: "Continue strict" }] }),
        }), cfg, { model: "", provider: "" }, options);
        expect(mismatch.status).toBe(400);
        expect((await mismatch.json() as { error: { code: string } }).error.code).toBe("previous_response_not_found");
        expect(calls).toHaveLength(callsBeforeMismatch);
      }
      const strictFollow = await handleResponsesLocal(new Request("http://localhost/v1/responses", {
        method: "POST", headers: strictHeaders,
        body: JSON.stringify({ model: "antigravity-acp/gemini-3.8-flash", metadata: { cwd: allowed }, previous_response_id: strictFirstBody.id, input: [{ role: "user", content: "Continue strict" }] }),
      }), cfg, { model: "", provider: "" }, strictOptions);
      const strictFollowBody = await strictFollow.json();
      expect({ status: strictFollow.status, body: strictFollowBody }).toMatchObject({ status: 200 });
      expect(calls.at(-1)).toMatchObject({ sessionId: "sess-sub-1", task: "Continue strict" });
      expect(directLog.attempts).toMatchObject([
        { ordinal: 1, provider: "openai", sendCount: 0 },
        { ordinal: 2, provider: "antigravity-acp", model: "gemini-3.8-flash", adapter: "agy-acp", sendCount: 1 },
      ]);
      expect(directLog.activeAttempt).toBe(directLog.attempts?.[1]);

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
      expect(calls).toHaveLength(4);
    } finally {
      adapterSpy.mockRestore();
      releaseSpend();
      if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = prevHome;
      if (prevCodex === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodex;
    }
  } finally {
    restoreFixture();
  }
}

async function assertSubagentFallbackThroughAndAGYComboUseTheSessionPool() {
  for (const selector of ["antigravity-acp", "open-agy", "custom-alias"] as const) {
    try {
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
    } finally {
      restoreFixture();
    }
  }
}

function assertSubagentAGYCompactLocksAutoCompactionToOpenaiGpt6() {
  try {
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
  } finally {
    restoreFixture();
  }
}

export async function assertSubagentAcpRouting() {
  await assertSubagentSettingsAPIsAndLoadConfigReloadPreserveAntigravityAcpAnd();
  await assertDirectACPSubagentRechecksTheLiveDestinationScopeAtPrompt();
  await assertDirectSubagentWireOverrideToResponsesBypassesACPDelegation();
  await assertIsThreadSpawnRequestDirectAntigravityAcpModelRunsViaACPSessionPool();
  await assertSubagentFallbackThroughAndAGYComboUseTheSessionPool();
  assertSubagentAGYCompactLocksAutoCompactionToOpenaiGpt6();
}
