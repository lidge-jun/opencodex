import { expect } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getCombo } from "../../src/combos";
import { applyCompactionRoutingOverride } from "../../src/server/responses/compaction-routing";
import { AUTO_COMPACTION_GPT6_LUNA_MODEL, AUTO_COMPACTION_MANUAL_REQUIRED_CODE } from "../../src/server/responses/gpt-compaction-routing";
import { authorizeComboAgyWorkspaceAndSession } from "../../src/task-delegation-combo/combo-agy-session-auth";
import { buildStructuredAgyHandoffPrompt, evaluateComboAgySwitchBoundary } from "../../src/task-delegation-combo/combo-agy-handoff";
import { isLaneSwitchedToAgy, rememberComboAgyLane } from "../../src/task-delegation-combo/combo-agy-session-registry";
import type { AgyDelegationSessionPool } from "../../src/task-delegation-combo/agy-session-pool";
import type { OcxConfig } from "../../src/types";
import { isNonReplayableResponse } from "../../src/lib/upstream-retry";
import { executeComboAgyDelegationLocal, makeTempDir, completedResult, makeFakePool, makeConfig, call, result, activeSession, confirmed, restoreFixture } from "./combo-acp-fixture";

async function assertEnforcesMultiLayerWorkspaceAndSessionAuthorizationMissingDisabledUnapproved() {
  try {
    const root = makeTempDir("ocx-cagy-auth-");
    const allowed = join(root, "allowed");
    const outside = join(root, "outside");
    const configDir = join(root, "ocx-home");
    mkdirSync(allowed, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const cfg = makeConfig(allowed);
    const headers = new Headers();

    // Missing cwd
    const missing = await authorizeComboAgyWorkspaceAndSession({
      config: cfg,
      body: { input: "hi" },
      headers,
      ownerPrincipal: "u1",
      configDir,
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe("agy_workspace_required");

    // Disabled agyDelegation
    const disabledCfg = makeConfig(allowed, { agyDelegation: { enabled: false, allowedWorkspaces: [allowed] } });
    const disabled = await authorizeComboAgyWorkspaceAndSession({
      config: disabledCfg,
      body: { metadata: { cwd: allowed } },
      headers,
      ownerPrincipal: "u1",
      configDir,
    });
    expect(disabled.ok).toBe(false);
    if (!disabled.ok) expect(disabled.code).toBe("agy_delegation_disabled");

    // Unapproved outside directory
    const unapproved = await authorizeComboAgyWorkspaceAndSession({
      config: cfg,
      body: { metadata: { cwd: outside } },
      headers,
      ownerPrincipal: "u1",
      configDir,
    });
    expect(unapproved.ok).toBe(false);
    if (!unapproved.ok) expect(unapproved.code).toBe("workspace_not_authorized");

    // Active session owner mismatch
    const ownerMismatch = await authorizeComboAgyWorkspaceAndSession({
      config: cfg,
      body: { metadata: { cwd: allowed } },
      headers,
      ownerPrincipal: "u2",
      configDir,
      activeSession: { delegationSessionId: "s1", workspacePath: allowed, ownerPrincipal: "u1" },
    });
    expect(ownerMismatch.ok).toBe(false);
    if (!ownerMismatch.ok) expect(ownerMismatch.code).toBe("agy_session_owner_mismatch");

    // Active session workspace mismatch
    const subAllowed = join(allowed, "sub");
    mkdirSync(subAllowed, { recursive: true });
    const wsMismatch = await authorizeComboAgyWorkspaceAndSession({
      config: cfg,
      body: { metadata: { cwd: subAllowed } },
      headers,
      ownerPrincipal: "u1",
      configDir,
      activeSession: { delegationSessionId: "s1", workspacePath: allowed, ownerPrincipal: "u1" },
    });
    expect(wsMismatch.ok).toBe(false);
    if (!wsMismatch.ok) expect(wsMismatch.code).toBe("agy_session_workspace_mismatch");

    // Execution mode exceeding ceiling
    const modeDenied = await authorizeComboAgyWorkspaceAndSession({
      config: cfg,
      body: { metadata: { cwd: allowed, executionMode: "auto" } },
      headers,
      ownerPrincipal: "u1",
      configDir,
    });
    expect(modeDenied.ok).toBe(false);
    if (!modeDenied.ok) expect(modeDenied.code).toBe("agy_execution_mode_denied");
  } finally {
    restoreFixture();
  }
}

async function assertCoversAll8ExceptionBoundariesPreStartMidStreamPost() {
  try {
    const root = makeTempDir("ocx-cagy-8-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const cfg = makeConfig(ws);

    // 1. Pre-start exhaustion -> allowed as new_task_entry
    const preStart = evaluateComboAgySwitchBoundary({
      body: { input: [{ role: "user", content: "Fix bug" }] },
      headers: new Headers(),
      streamBytesEmitted: 0,
    });
    expect(preStart).toEqual({ allowed: true, kind: "new_task_entry" });

    // 2. Mid-response exhaustion after output streamed -> abort
    const midStream = evaluateComboAgySwitchBoundary({
      body: { input: [{ role: "user", content: "Fix bug" }] },
      headers: new Headers(),
      streamBytesEmitted: 24,
    });
    expect(midStream.allowed).toBe(false);
    if (!midStream.allowed) expect(midStream.reason).toBe("mid_stream_output");

    // 3. Confirmed post-tool completion -> allowed + structured 3-part handoff (no raw full history dump)
    const postToolBody = {
      input: [
        { role: "user", content: "Very old unrelated message that must not be dumped verbatim" },
        { role: "assistant", content: "Checked config layout." },
        { type: "function_call", call_id: "c1", name: "read_file", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", status: "completed", output: "ok: line 1" },
      ],
    };
    const postTool = evaluateComboAgySwitchBoundary({ body: postToolBody, headers: new Headers() });
    expect(postTool).toEqual({ allowed: true, kind: "post_tool_boundary" });
    const handoff = buildStructuredAgyHandoffPrompt(postToolBody, "post_tool_boundary");
    expect(handoff.contextSummary).toContain("1. Last completed work:");
    expect(handoff.contextSummary).toContain("2. Current task state (confirmed tool results):");
    expect(handoff.contextSummary).toContain("3. Remaining goal:");
    expect(handoff.contextSummary).toContain("read_file");

    // 4. Uncertain tool outcome (dangling call or timed-out mutating write) -> abort
    const dangling = evaluateComboAgySwitchBoundary({
      body: { input: [{ type: "function_call", call_id: "c2", name: "write_file", arguments: "{}" }, { type: "function_call_output", call_id: "c999", output: "wrong id" }] },
      headers: new Headers(),
    });
    expect(dangling.allowed).toBe(false);
    if (!dangling.allowed) expect(dangling.reason).toBe("uncertain_tool_outcome");

    const timedOutWrite = evaluateComboAgySwitchBoundary({
      body: { input: [{ type: "function_call", call_id: "c3", name: "write_file", arguments: "{}" }, { type: "function_call_output", call_id: "c3", output: "command timed out after 30s" }] },
      headers: new Headers(),
    });
    expect(timedOutWrite.allowed).toBe(false);
    if (!timedOutWrite.allowed) expect(timedOutWrite.reason).toBe("uncertain_tool_outcome");

    // 5. Auto-compact exhaustion -> abort with manual /compact guidance
    const compactAbort = evaluateComboAgySwitchBoundary({
      body: { input: [{ role: "user", content: "do not replay this task" }, { type: "compaction_trigger" }] },
      headers: new Headers(),
    });
    expect(compactAbort.allowed).toBe(false);
    if (!compactAbort.allowed) expect(compactAbort.reason).toBe("compaction_turn");

    const noOpenAiCfg = makeConfig(ws, {
      providers: {
        "antigravity-acp": { adapter: "agy-acp", baseUrl: "https://antigravity.google/docs/cli/acp", models: ["gemini-3.8-flash"] },
      },
    });
    const autoCompactBody = { model: "antigravity-acp/gemini-3.8-flash", input: [{ type: "compaction_trigger" }] };
    const autoCompactRes = applyCompactionRoutingOverride(
      autoCompactBody,
      new Headers({ "x-codex-turn-metadata": JSON.stringify({ request_kind: "compaction", compaction: { trigger: "auto", implementation: "responses" } }) }),
      noOpenAiCfg,
      { endpoint: "responses" },
    );
    expect(autoCompactRes?.autoCompactionAbort?.code).toBe(AUTO_COMPACTION_MANUAL_REQUIRED_CODE);
    expect(autoCompactRes?.autoCompactionAbort?.message).toContain("/compact");

    // 6. Active AGY follow-up lane flag recorded for compaction locking
    rememberComboAgyLane({
      lane: "lane-8",
      comboId: "mix",
      provider: "antigravity-acp",
      model: "gemini-3.8-flash",
      delegationSessionId: "sess-8",
      workspacePath: ws,
      ownerPrincipal: "u1",
      executionMode: "default",
    });
    expect(isLaneSwitchedToAgy("lane-8", "u1")).toBe(true);

    // 7. Manual /compact remains allowed
    const manualBody = { model: "openai/gpt-6.1-sol", input: [{ type: "compaction_trigger" }] };
    const manualRes = applyCompactionRoutingOverride(
      manualBody,
      new Headers({ "x-codex-turn-metadata": JSON.stringify({ request_kind: "compaction", compaction: { trigger: "manual", implementation: "responses" } }) }),
      cfg,
      { endpoint: "responses" },
    );
    expect(manualRes?.autoCompactionAbort).toBeUndefined();
    expect(AUTO_COMPACTION_GPT6_LUNA_MODEL).toBe("openai/gpt-6-luna");

    // 8. Cancel (499), 429 cooldown, and 401/403 auth circuit breaker
    const { pool: cancelPool } = makeFakePool({
      onRunTurn: async () => ({
        ...completedResult(""),
        status: "cancelled",
        diagnostics: { code: "agy_acp_cancelled", message: "cancelled", outputTruncated: false },
      }),
    });
    const dispatch = (pool: AgyDelegationSessionPool, lane: string) => executeComboAgyDelegationLocal({
      req: new Request("http://localhost/v1/responses", { method: "POST" }),
      body: { metadata: { cwd: ws }, input: "task" },
      comboId: "mix",
      config: cfg,
      target: { provider: "antigravity-acp", model: "gemini-3.8-flash" },
      targetRoute: { providerName: "antigravity-acp", modelId: "gemini-3.8-flash" },
      responseModel: "combo/mix",
      lane,
      ownerPrincipal: "u1",
      pool,
      configDir,
    });
    const cancelled = await dispatch(cancelPool, "lane-c");
    expect(cancelled.ok).toBe(false);
    if (!cancelled.ok) expect(cancelled.status).toBe(499);

    const partial = completedResult("Edited the first file");
    const interrupted = await dispatch(makeFakePool({ onRunTurn: async () => ({
      ...partial, status: "partial", sessionId: undefined, completion: { ...partial.completion, stopReason: "max_tokens" },
    }) }).pool, "lane-partial");
    const payload = await interrupted.response.json() as { output: unknown[] };
    expect(payload).toMatchObject({ metadata: { agy_continuation: "unavailable" } });
    const resume = buildStructuredAgyHandoffPrompt({ input: [
      { role: "user", content: "Old task" }, { role: "assistant", content: "Done" },
      { role: "user", content: "Edit both files" }, ...payload.output, { role: "user", content: "Continue" },
    ] }, "new_task_entry");
    expect(resume.task).toBe("Edit both files\nContinue");
    expect(resume.contextSummary).toContain("Edited the first file");

    const { pool: cooldownPool } = makeFakePool({
      checkAdmission: () => ({
        allowed: false,
        kind: "rate_limit_cooldown",
        code: "agy_cooldown_active",
        status: "quota_exhausted",
        retryable: true,
        retryAfterMs: 30_000,
        message: "rate limited",
      }),
    });
    const rateLimited = await dispatch(cooldownPool, "lane-r");
    expect(rateLimited.ok).toBe(false);
    expect(isNonReplayableResponse(rateLimited.response)).toBe(false);
    if (!rateLimited.ok) expect(rateLimited).toMatchObject({ status: 429, retryable: true });

    const { pool: forbiddenPool } = makeFakePool({
      onRunTurn: async () => {
        const result = completedResult("");
        return { ...result, status: "unavailable", diagnostics: {
          ...result.diagnostics, code: "agy_access_forbidden", doNotRetry: true,
        } };
      },
    });
    const forbidden = await dispatch(forbiddenPool, "lane-forbidden");
    expect(forbidden).toMatchObject({ ok: false, status: 403, retryable: false });
    expect(isNonReplayableResponse(forbidden.response)).toBe(true);
    expect(await forbidden.response.json()).toMatchObject({ error: { type: "permission_error", code: "agy_access_forbidden" } });

    const { pool: authPool } = makeFakePool({
      checkAdmission: () => ({
        allowed: false,
        kind: "auth_circuit",
        code: "agy_auth_circuit_open",
        status: "login_required",
        retryable: false,
        doNotRetry: true,
        retryAfterMs: 60_000,
        message: "401 circuit open",
      }),
    });
    const authBlocked = await dispatch(authPool, "lane-a");
    expect(authBlocked.ok).toBe(false);
    if (!authBlocked.ok) expect(authBlocked.status).toBe(403);
  } finally {
    restoreFixture();
  }
}

async function assertManagementAPILoadConfigReloadAndCatalogDerivationPreserveAGYCombo() {
  try {
    const { handleComboRoutes } = await import("../../src/server/management/combo-routes");
    const { deriveComboCatalogModel } = await import("../../src/codex/catalog/aggregation");
    const { getCombo } = await import("../../src/combos");
    const { loadConfig } = await import("../../src/config");
    const { decisionModelRouteError } = await import("../../src/server/management/decision-model-validation");

    const root = makeTempDir("ocx-cagy-reload-");
    const ws = join(root, "repo");
    const configDir = join(root, "ocx-home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const prevHome = process.env.OPENCODEX_HOME;
    process.env.OPENCODEX_HOME = configDir;

    try {
      const cfg = makeConfig(ws);
      const savedDiskPath = join(configDir, "config.json");
      const noopCtx = (req: Request) => ({
        req,
        url: new URL(req.url),
        config: cfg,
        deps: {
          saveConfigPreservingClaudeCode: (next: OcxConfig) => {
            writeFileSync(savedDiskPath, JSON.stringify(next, null, 2));
          },
        },
        convergeCodexCatalog: async () => undefined,
        syncClaudeAgentDefsBestEffort: () => undefined,
      });

      // PUT /api/combos accepts an antigravity-acp target in a standard combo.
      const putOk = await handleComboRoutes(noopCtx(new Request("http://localhost/api/combos", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "agy-mix",
          combo: {
            strategy: "failover",
            targets: [
              { provider: "antigravity-acp", model: "gemini-3.8-flash" },
              { provider: "openai", model: "gpt-6.1-sol" },
            ],
          },
        }),
      })) as never);
      expect(putOk?.status).toBe(200);

      // GET /api/combos exposes the persisted AGY combo.
      const getRes = await handleComboRoutes(noopCtx(new Request("http://localhost/api/combos", { method: "GET" })) as never);
      expect(getRes?.status).toBe(200);
      const listed = await getRes!.json() as { combos: Array<{ id: string; targets: Array<{ provider: string; model: string }> }> };
      expect(listed.combos.find(c => c.id === "agy-mix")?.targets.map(t => ({ provider: t.provider, model: t.model }))).toEqual([
        { provider: "antigravity-acp", model: "gemini-3.8-flash" },
        { provider: "openai", model: "gpt-6.1-sol" },
      ]);

      // decisionModelRouteError refuses both agy-acp and vibe-acp as JEV decisionModel.
      expect(decisionModelRouteError(cfg, "agy-mix", "antigravity-acp/gemini-3.8-flash")).toContain("agy-acp");
      expect(decisionModelRouteError(cfg, "agy-mix", "mistral-vibe-acp/devstral-small")).toContain("vibe-acp");

      // PUT /api/combos rejects antigravity-acp as decisionModel with HTTP 400.
      const putBadDecision = await handleComboRoutes(noopCtx(new Request("http://localhost/api/combos", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "agy-judge",
          combo: {
            strategy: "jev",
            decisionModel: "antigravity-acp/gemini-3.8-flash",
            targets: [{ provider: "openai", model: "gpt-6.1-sol" }],
          },
        }),
      })) as never);
      expect(putBadDecision?.status).toBe(400);

      // Disk reload via loadConfig() (which runs sanitizeAgyAcpForLoad) preserves the AGY combo intact.
      const reloaded = loadConfig();
      expect(reloaded.combos?.["agy-mix"]?.targets.map(t => ({ provider: t.provider, model: t.model }))).toEqual([
        { provider: "antigravity-acp", model: "gemini-3.8-flash" },
        { provider: "openai", model: "gpt-6.1-sol" },
      ]);

      // Catalog derivation emits a selectable entry for the AGY combo.
      const normalized = getCombo(reloaded, "agy-mix")!;
      const catalogEntry = deriveComboCatalogModel("agy-mix", normalized, [
        {
          provider: "antigravity-acp",
          id: "gemini-3.8-flash",
          displayName: "Gemini 3.8 Flash",
          contextWindow: 1_048_576,
          inputModalities: ["text"],
          reasoningEfforts: ["low", "medium", "high"],
        },
        {
          provider: "openai",
          id: "gpt-6.1-sol",
          displayName: "GPT-6.1 Sol",
          contextWindow: 400_000,
          inputModalities: ["text"],
          reasoningEfforts: ["low", "medium", "high"],
        },
      ]);
      expect(catalogEntry).not.toBeNull();
      expect(catalogEntry?.provider).toBe("combo");
      expect(catalogEntry?.id).toBe("agy-mix");
    } finally {
      if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = prevHome;
    }
  } finally {
    restoreFixture();
  }
}

export async function assertAcpComboPolicies() {
  await assertEnforcesMultiLayerWorkspaceAndSessionAuthorizationMissingDisabledUnapproved();
  await assertCoversAll8ExceptionBoundariesPreStartMidStreamPost();
  await assertManagementAPILoadConfigReloadAndCatalogDerivationPreserveAGYCombo();
}
