import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { clearAccountNeedsReauth, clearAccountQuota, isAccountNeedsReauth, updateAccountQuota } from "../../src/codex/auth-api";
import { codexPoolAffinityKey } from "../../src/codex/auth-context";
import * as authContextModule from "../../src/codex/auth-context";
import * as coreAuthModule from "../../src/server/responses/core-auth";
import { prepareResponsesRequest } from "../../src/server/responses/request-prepare";
import { handleComboResponses } from "../../src/server/responses/core";
import type { ResponsesAdmissionState } from "../../src/server/responses/core-options";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { CODEX_TEXT_GUARDED_BUDGET_POLICY, createBoundedSameTargetRecovery, createRequestExecutionBudget, deriveRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import { createSpendReservationLedger, DEFAULT_SPEND_RESERVATION_POLICY, type SpendJournal } from "../../src/lib/spend-reservation-ledger";
import { createRequestSpendTracker } from "../../src/server/responses/request-spend";
import { clearReasoningReplayCacheForTests } from "../../src/responses/reasoning-replay-cache";
import { admitWorkflowTurn, DEFAULT_WORKFLOW_BUDGET_POLICY, resetWorkflowBudgetsForTest, workflowBudgetSnapshot } from "../../src/lib/workflow-budget";
import { bindWorkflowBudgetConfig } from "../../src/lib/workflow-budget-config";
import {
  canAcquireTransientProbe,
  clearPoolRecoveryState,
  transientProbeDiagnostics,
  TRANSIENT_PROBE_INTERVAL_MS,
} from "../../src/routing/probe-lease";
import { setAccountQuotaFromParsed } from "../../src/codex/quota";
import {
  clearCodexUpstreamHealth,
  clearThreadAccountMap,
  CODEX_QUOTA_PROBE_INTERVAL_MS,
  peekConversationStateIssuer,
  recordCodexUpstreamOutcome,
  releaseCodexQuotaScopeProbeLease,
  resolveCodexAccountForThreadDetailed,
  tryAcquireCodexQuotaScopeProbeLease,
} from "../../src/codex/routing";
import { scopedHealthFor } from "../../src/codex/routing/health-store";
import { handleResponses, handleResponsesCompact } from "../../src/server/responses";
import { clearCompactHandoffRoutesForTests } from "../../src/server/responses/compact";
import {
  REQUEST_PACING_MAX_QUEUE_DEPTH,
  resetProviderRequestPacingForTest,
  setProviderRequestPacingLimitsForTest,
  providerRequestPacingStatus,
  waitForProviderRequestSlot,
} from "../../src/providers/request-pacing";
import {
  clearResponseStateForTests,
  clearResponseStateMemoryForTests,
  expandPreviousResponseInput,
  responseContinuationRetainedStoreSnapshot,
  runPendingResponseStatePersistForTests,
} from "../../src/responses/state";
import { resetAgentTaskRecoveryState } from "../../src/server/responses/agent-task-recovery";
import { agentTaskRecoveryCacheSnapshotForTests } from "../../src/server/responses/agent-task-recovery-cache";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig } from "../../src/types";
import {
  FERNET_TASK,
  codexHeaders,
  encryptedInput,
} from "../helpers/agent-task-recovery";
import { installHarness, restorePool401Fetch } from "../helpers/pool-401-fetch";
import { daybreakAlias, daybreakBlueRow, daybreakEntitlements } from "../helpers/codex-daybreak-roster";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

/**
 * #2887: an ordinary stored pool account holding a TIME-VALID access token that upstream
 * rejects with a pre-stream 401. Before the fix the refresh-and-replay branch admitted only
 * `main-pool`, so this account was never refreshed: one send, zero token-endpoint calls, a
 * 401 handed to the client, `needsReauth` set, and its affinity swept.
 *
 * These assertions are written against that failure signature, not against a value
 * comparison, so restoring the `main-pool`-only predicate turns them red.
 */

const ACCOUNT_ID = "work";
const OTHER_ACCOUNT_ID = "other";

function installDaybreakHarness(options: Parameters<typeof installHarness>[0]) {
  return installHarness({
    ...options,
    rosterForCredential: (account, bearer) => {
      const known = (account === "acc-work" && ["Bearer rejected-access", "Bearer refreshed-access"].includes(bearer))
        || (account === "acc-other" && bearer === "Bearer other-access");
      return Response.json({ models: known ? [{ slug: daybreakAlias }, daybreakBlueRow]
        .map(row => ({ ...row, supported_in_api: true, visibility: "list" })) : [] });
    },
  });
}
let home = "";
let previousOcxHome: string | undefined;
let previousCodexHome: string | undefined;
let releaseSpendHome: (() => void) | undefined;

function config(options: { secondAccount?: boolean } = {}): OcxConfig {
  return {
    defaultProvider: "openai",
    activeCodexAccountId: ACCOUNT_ID,
    autoSwitchThreshold: 0,
    // Round-robin over two accounts makes a lost binding observable. Under a single-account
    // pool, selection re-picks and re-binds the same account, so a dropped affinity looks
    // identical to a preserved one and the assertion would prove nothing.
    ...(options.secondAccount ? { accountPoolStrategy: "round-robin" } : {}),
    providers: {
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        codexAccountMode: "pool",
        // This fixture intercepts HTTP fetch; no test may dial a live WebSocket.
        upstreamWebsocket: false,
      },
    },
    codexAccounts: options.secondAccount
      ? [{ id: ACCOUNT_ID, label: "work" }, { id: OTHER_ACCOUNT_ID, label: "other" }]
      : [{ id: ACCOUNT_ID, label: "work" }],
  } as unknown as OcxConfig;
}

const THREAD_ID = "thread-2887";

function request(
  path: "/v1/responses" | "/v1/responses/compact",
  options: {
    affined?: boolean;
    model?: string;
    headers?: HeadersInit;
    stream?: boolean;
    input?: unknown;
    reasoning?: { effort: string };
  } = {},
): Request {
  const headers = new Headers(options.headers);
  headers.set("content-type", "application/json");
  if (options.affined) headers.set("x-codex-parent-thread-id", THREAD_ID);
  const compact = path.endsWith("compact");
  const input = options.input ?? (compact ? [] : "hello");
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(compact
      ? { model: options.model ?? "gpt-5.5", input }
      : { model: options.model ?? "gpt-5.5", input, stream: options.stream ?? false, reasoning: options.reasoning }),
  });
}

function storedRecord(options: {
  accessToken: string;
  refreshToken: string;
  generation: number;
  chatgptAccountId: string;
}) {
  return {
    credential: {
      accessToken: options.accessToken,
      refreshToken: options.refreshToken,
      expiresAt: Date.now() + 3_600_000,
      chatgptAccountId: options.chatgptAccountId,
    },
    generation: options.generation,
    refreshGrantFingerprint: createHash("sha256")
      .update(`codex-refresh-grant:${options.refreshToken}`)
      .digest("hex"),
  };
}

/** A stored credential whose expiry is far beyond the refresh skew, as in the report. */
function writeStoredAccount(extra: Record<string, unknown> = {}): void {
  writeFileSync(join(home, "codex-accounts.json"), JSON.stringify({
    [ACCOUNT_ID]: storedRecord({
      accessToken: "rejected-access",
      refreshToken: "refresh-grant",
      generation: 3,
      chatgptAccountId: "acc-work",
    }),
    ...extra,
  }, null, 2));
}

function readStoredGeneration(): number {
  const raw = JSON.parse(readFileSync(join(home, "codex-accounts.json"), "utf8")) as
    Record<string, { generation: number }>;
  return raw[ACCOUNT_ID]!.generation;
}

function recoveryComboConfig(): OcxConfig {
  const cfg = config();
  cfg.providers.backup = {
    adapter: "openai-responses",
    baseUrl: "https://backup.example/v1",
    authMode: "key",
    apiKey: "backup-test-key",
  };
  cfg.combos = {
    recovery: {
      strategy: "failover",
      targets: [
        { provider: "openai", model: "gpt-5.5" },
        { provider: "backup", model: "m2" },
      ],
    },
  };
  return cfg;
}

function writeWorkAndOtherAccounts(): void {
  writeStoredAccount({
    [OTHER_ACCOUNT_ID]: storedRecord({
      accessToken: "other-access",
      refreshToken: "other-grant",
      generation: 1,
      chatgptAccountId: "acc-other",
    }),
  });
}

function encryptedRecoveryComboConfig(options: {
  extraCanonical?: boolean;
  extraSpare?: boolean;
  includeBackup?: boolean;
} = {}): OcxConfig {
  const cfg = recoveryComboConfig();
  cfg.agentTaskRecovery = { enabled: true };
  cfg.accountPoolStrategy = "fill-first";
  cfg.codexAccounts = [
    { id: ACCOUNT_ID, label: "work" },
    { id: OTHER_ACCOUNT_ID, label: "other" },
  ];
  if (options.extraCanonical) {
    cfg.providers.chatgpt = {
      adapter: "openai-responses",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward",
      upstreamWebsocket: false,
    };
  }
  if (options.extraSpare) {
    cfg.providers.spare = {
      adapter: "openai-responses",
      baseUrl: "https://spare.example/v1",
      authMode: "key",
      apiKey: "spare-test-key",
    };
  }
  const targets: Array<{ provider: string; model: string }> = [
    { provider: "openai", model: "gpt-5.5" },
  ];
  if (options.extraCanonical) targets.push({ provider: "chatgpt", model: "gpt-5.5" });
  if (options.includeBackup !== false) targets.push({ provider: "backup", model: "m2" });
  if (options.extraSpare) targets.push({ provider: "spare", model: "m3" });
  cfg.combos = {
    recovery: {
      strategy: "failover",
      targets,
    },
  };
  return cfg;
}

function storedReplay401(authorization: string, url: URL): Response | undefined {
  if (url.hostname === "spare.example") {
    return Response.json({ id: "must-not-run-spare", object: "response", status: "completed", output: [] });
  }
  if (authorization === "Bearer rejected-access") {
    return Response.json({ error: { message: "rejected bearer" } }, { status: 401 });
  }
  if (authorization === "Bearer refreshed-access") {
    return Response.json({ error: { message: "replay rejected" } }, { status: 401 });
  }
  if (authorization === "Bearer other-access") {
    return Response.json({ id: "must-not-run-other", object: "response", status: "completed", output: [] });
  }
  return undefined;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-responses-pool-401-"));
  previousOcxHome = process.env.OPENCODEX_HOME;
  previousCodexHome = process.env.CODEX_HOME;
  process.env.OPENCODEX_HOME = home;
  process.env.CODEX_HOME = home;
  bindStoredCodexPoolRoutingForTests();
  // Direct handler dispatches need the writer lease that startServer normally holds.
  releaseSpendHome = acquireOwnedSpendHome();
  clearAccountNeedsReauth(ACCOUNT_ID);
  clearAccountNeedsReauth(OTHER_ACCOUNT_ID);
  clearAccountQuota();
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  clearResponseStateMemoryForTests();
  resetAgentTaskRecoveryState();
  writeStoredAccount();
});

afterEach(() => {
  // Release before home teardown to prevent Windows removal failures and a live unlinked database.
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  restorePool401Fetch();
  clearCompactHandoffRoutesForTests();
  clearAccountNeedsReauth(ACCOUNT_ID);
  clearAccountNeedsReauth(OTHER_ACCOUNT_ID);
  clearAccountQuota();
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  resetAgentTaskRecoveryState();
  clearResponseStateForTests();
  if (previousOcxHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousOcxHome;
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  removeTreeWithRetry(home);
});

describe("stored-account credit refusal before Responses dispatch (#6606)", () => {
  let now: number;
  let clock: ReturnType<typeof spyOn>;

  beforeEach(() => {
    now = Date.now();
    clock = spyOn(Date, "now").mockReturnValue(now);
    clearPoolRecoveryState();
  });
  afterEach(() => {
    clock.mockRestore();
    clearPoolRecoveryState();
  });

  function probeFixture(kind: "quota" | "transient") {
    const cfg = config();
    cfg.creditCodexAccountIds = [];
    cfg.upstreamHostCircuitThreshold = 0;
    cfg.upstreamFailoverThreshold = 3;
    updateAccountQuota(ACCOUNT_ID, 99, now + 3_600_000);
    const req = request("/v1/responses", { affined: true });
    if (kind === "quota") {
      recordCodexUpstreamOutcome(cfg, ACCOUNT_ID, 429, {
        now: now - CODEX_QUOTA_PROBE_INTERVAL_MS - 1_000,
        resetAt: Math.floor((now + 4 * 24 * 60 * 60_000) / 1_000),
        modelId: "gpt-5.5",
        fixedAccount: true,
      });
    } else {
      const key = codexPoolAffinityKey(req.headers)!;
      expect(resolveCodexAccountForThreadDetailed(key, cfg, now, "shared"))
        .toMatchObject({ status: "selected", accountId: ACCOUNT_ID });
      for (let attempt = 0; attempt < 3; attempt++) {
        recordCodexUpstreamOutcome(cfg, ACCOUNT_ID, 503, { now, modelId: "gpt-5.5" });
      }
    }
    return { cfg, req };
  }

  function expectProbeHeld(ctx: authContextModule.CodexAuthContext, kind: "quota" | "transient") {
    expect(ctx.kind).toBe("pool");
    if (ctx.kind !== "pool") throw new Error("expected a stored pool probe");
    if (kind === "quota") {
      expect(ctx.probeLeaseId).toBeDefined();
      expect(ctx.probeQuotaScope).toBe("shared");
      expect(scopedHealthFor(ACCOUNT_ID, "shared")?.probeLeaseId).toBe(ctx.probeLeaseId);
    } else {
      expect(ctx.transientProbe).toBeDefined();
      expect(transientProbeDiagnostics(ACCOUNT_ID, now)).toMatchObject({
        held: true, leaseId: ctx.transientProbe!.lease.leaseId,
      });
      expect(canAcquireTransientProbe(ACCOUNT_ID, now + TRANSIENT_PROBE_INTERVAL_MS)).toBe(false);
    }
  }

  function expectProbeReleased(kind: "quota" | "transient") {
    if (kind === "quota") {
      expect(scopedHealthFor(ACCOUNT_ID, "shared")?.probeLeaseId).toBeUndefined();
      const lease = tryAcquireCodexQuotaScopeProbeLease(ACCOUNT_ID, "shared", now + CODEX_QUOTA_PROBE_INTERVAL_MS);
      expect(lease).toBeTruthy();
      if (lease) releaseCodexQuotaScopeProbeLease(ACCOUNT_ID, "shared", lease, now);
    } else {
      expect(transientProbeDiagnostics(ACCOUNT_ID, now).held).toBe(false);
      expect(canAcquireTransientProbe(ACCOUNT_ID, now + TRANSIENT_PROBE_INTERVAL_MS)).toBe(true);
    }
  }

  async function prepareProbe(req: Request, cfg: OcxConfig, state: ResponsesAdmissionState, abortSignal?: AbortSignal) {
    const translatorBudget = createTranslatorBudget();
    try {
      return await prepareResponsesRequest({
        req, config: cfg, logCtx: { model: "", provider: "" } as RequestLogContext,
        options: { translatorBudget, abortSignal },
      }, state, { handleResponses, handleComboResponses });
    } finally {
      translatorBudget.dispose();
    }
  }

  // D1: change policy only after real materialization has acquired and used the quota probe.
  for (const cancelled of [false, true]) {
    test(`late materialization credit hold releases its quota probe (${cancelled ? "499" : "429"})`, async () => {
      const { cfg, req } = probeFixture("quota");
      const harness = installHarness();
      const abort = new AbortController();
      const materialize = authContextModule.materializeCodexUpstreamAuthAsync;
      const materializeSpy = spyOn(authContextModule, "materializeCodexUpstreamAuthAsync")
        .mockImplementation(async (...args) => {
          const headers = await materialize(...args);
          expectProbeHeld(args[1], "quota");
          updateAccountQuota(ACCOUNT_ID, 100, now + 3_600_000);
          if (cancelled) abort.abort();
          return headers;
        });
      try {
        const response = await handleResponses(req, cfg, { model: "", provider: "" } as RequestLogContext,
          { abortSignal: abort.signal });
        expect(materializeSpy).toHaveBeenCalledTimes(1);
        expect(response.status).toBe(cancelled ? 499 : 429);
        if (cancelled) expect(await response.json()).toMatchObject({ error: { code: "client_cancelled" } });
        else {
          expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
          expect(await response.text()).toContain("spending credits");
        }
        expect(harness.sends).toEqual([]);
        expect(harness.refreshes).toEqual([]);
        expect(isAccountNeedsReauth(ACCOUNT_ID)).toBe(false);
        expect(readStoredGeneration()).toBe(3);
        expectProbeReleased("quota");
      } finally { materializeSpy.mockRestore(); }
    });
  }

  // D2: auth resolution admits either kind of probe; a quota probe and transient trial never coexist.
  for (const cancelled of [false, true]) {
    test.each(["quota", "transient"] as const)(
      `provider credit hold returns ${cancelled ? "499" : "429"} and releases the %s probe with host circuit disabled`,
      async kind => {
        const { cfg, req } = probeFixture(kind);
        const harness = installHarness();
        const abort = new AbortController();
        const state: ResponsesAdmissionState = { pendingHostAdmissionLease: null, authCtx: { kind: "main", accountId: null } };
        const resolveAuth = coreAuthModule.resolveResponsesCodexAuth;
        const authSpy = spyOn(coreAuthModule, "resolveResponsesCodexAuth").mockImplementation(async (...args) => {
          const result = await resolveAuth(...args);
          expect(result.ok).toBe(true);
          if (result.ok) {
            expectProbeHeld(result.authCtx, kind);
            updateAccountQuota(ACCOUNT_ID, 100, now + 3_600_000);
            if (cancelled) abort.abort();
          }
          return result;
        });
        try {
          const result = await prepareProbe(req, cfg, state, abort.signal);
          expect(authSpy).toHaveBeenCalledTimes(1);
          expect(result).toBeInstanceOf(Response);
          if (!(result instanceof Response)) throw new Error("expected a pre-dispatch refusal");
          expect(result.status).toBe(cancelled ? 499 : 429);
          if (cancelled) expect(await result.json()).toMatchObject({ error: { code: "client_cancelled" } });
          else {
            expect(Number(result.headers.get("Retry-After"))).toBeGreaterThan(0);
            expect(await result.text()).toContain("spending credits");
          }
          expect(state.pendingHostAdmissionLease).toBeNull();
          expect(harness.sends).toEqual([]);
          expect(harness.refreshes).toEqual([]);
          expect(isAccountNeedsReauth(ACCOUNT_ID)).toBe(false);
          expectProbeReleased(kind);
        } finally {
          authSpy.mockRestore();
          authContextModule.releaseCodexAuthContextProbeLease(state.authCtx);
        }
      },
    );
  }

  test.each(["quota", "transient"] as const)("unknown provider materialization error propagates after releasing the %s probe", async kind => {
    const { cfg, req } = probeFixture(kind);
    const harness = installHarness();
    const state: ResponsesAdmissionState = { pendingHostAdmissionLease: null, authCtx: { kind: "main", accountId: null } };
    const error = new Error("fixture provider materialization failure");
    const applySpy = spyOn(authContextModule, "applyCodexAuthContextToProvider").mockImplementation((_provider, ctx) => {
      expectProbeHeld(ctx, kind);
      throw error;
    });
    try {
      await expect(prepareProbe(req, cfg, state)).rejects.toBe(error);
      expect(applySpy).toHaveBeenCalledTimes(1);
      expect(state.pendingHostAdmissionLease).toBeNull();
      expect(harness.sends).toEqual([]);
      expect(harness.refreshes).toEqual([]);
      expect(isAccountNeedsReauth(ACCOUNT_ID)).toBe(false);
      expectProbeReleased(kind);
    } finally {
      applySpy.mockRestore();
      authContextModule.releaseCodexAuthContextProbeLease(state.authCtx);
    }
  });

  test.each(["quota", "transient"] as const)("successful preparation retains the %s probe for downstream dispatch", async kind => {
    const { cfg, req } = probeFixture(kind);
    const harness = installHarness();
    const state: ResponsesAdmissionState = { pendingHostAdmissionLease: null, authCtx: { kind: "main", accountId: null } };
    try {
      const result = await prepareProbe(req, cfg, state);
      expect(result).not.toBeInstanceOf(Response);
      if (result instanceof Response) throw new Error("expected successful preparation");
      expect(result.selectedForwardHeaders.get("authorization")).toBe("Bearer rejected-access");
      expectProbeHeld(state.authCtx, kind);
      expect(state.pendingHostAdmissionLease).toBeNull();
      expect(harness.sends).toEqual([]);
      expect(harness.refreshes).toEqual([]);
    } finally { authContextModule.releaseCodexAuthContextProbeLease(state.authCtx); }
  });
});

describe("ordinary pool 401 refresh and replay (#2887)", () => {
  test.each([false, true])("failed terminal cannot echo the selected pool credential or retain it for replay (stream:%s)", async stream => {
    const harness = installHarness({
      responseForSend(authorization) {
        return new Response(
          `event: response.failed\ndata: ${JSON.stringify({
            type: "response.failed",
            response: {
              id: "resp_failed_pool_echo", status: "failed",
              error: { type: "server_error", code: "upstream_error", message: `rejected ${authorization}` },
              last_error: { detail: "raw token rejected-access" },
              metadata: { diagnostic: "raw token rejected-access" },
              output: [{
                type: "message", id: "msg_pool_echo", status: "completed", role: "assistant",
                content: [{ type: "output_text", text: "rejected-access", annotations: [] }],
              }],
            },
            detail: "raw token rejected-access",
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const response = await handleResponses(
      request("/v1/responses", { stream }), config(), { model: "", provider: "" } as RequestLogContext,
    );
    const body = await response.text();
    expect(harness.sends).toEqual(["Bearer rejected-access"]);
    expect(response.status).toBe(200);
    if (stream) expect(body).toContain("event: response.failed");
    else expect(JSON.parse(body)).toMatchObject({ id: "resp_failed_pool_echo", status: "failed" });
    expect(body).not.toContain("rejected-access");
    expect(body).toContain("[REDACTED]");
    const next = { model: "gpt-5.5", previous_response_id: "resp_failed_pool_echo", input: "retry" };
    expect(expandPreviousResponseInput(next)).toEqual(next);
  });

  test.each(["error", "response.completed"] as const)("%s masks the selected pool credential in buffered JSON", async type => {
    const harness = installHarness({
      responseForSend(authorization) {
        const message = `rejected ${authorization.slice(7)}`;
        const event = type === "error" ? { type, error: { type: "server_error", code: "upstream_error", message } }
          : { type, response: { id: "resp_buffered_verdict", status: "completed", output: [],
            error: { type: "rate_limit_error", code: "rate_limit_exceeded", message } } };
        return new Response(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`, { headers: { "content-type": "text/event-stream" } });
      },
    });
    const logCtx = { model: "", provider: "" } as RequestLogContext;
    const response = await handleResponses(request("/v1/responses"), config(), logCtx);
    const body = await response.text();
    expect(harness.sends).toEqual(["Bearer rejected-access"]);
    expect(response.status).toBe(type === "error" ? 502 : 429);
    if (type === "response.completed") expect(JSON.parse(body)).toMatchObject({ error: { code: "rate_limit_exceeded" } });
    expect(body).not.toContain("rejected-access");
    expect(body).toContain("[REDACTED]");
    if (type === "error") expect(JSON.stringify(logCtx)).not.toContain("rejected-access");
  });

  test("disconnect during buffered replay does not record a pool conversation-state issuer", async () => {
    const abort = new AbortController();
    const headers = { "thread-id": "fixture-pool-disconnect", "x-codex-parent-thread-id": "fixture-pool-parent" };
    const affinityKey = codexPoolAffinityKey(new Headers(headers));
    expect(affinityKey).toBeDefined();
    installHarness({
      responseForSend() {
        const delta = `event: response.output_text.delta\ndata: ${JSON.stringify({
          type: "response.output_text.delta", output_index: 0, item_id: "msg_pool_disconnect", delta: "x",
        })}\n\n`;
        const item = {
          type: "message", id: "msg_pool_disconnect", status: "completed", role: "assistant",
          content: [{ type: "output_text", text: "done", annotations: [] }],
        };
        return new Response([
          ...Array.from({ length: 14_000 }, () => delta),
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: {
            id: "resp_pool_disconnect", status: "completed", model: "gpt-5.5", output: [item],
          } })}\n\n`,
        ].join(""), { headers: { "content-type": "text/event-stream" } });
      },
    });
    const response = await handleResponses(
      request("/v1/responses", { headers }), config(), { model: "", provider: "" } as RequestLogContext,
      { abortSignal: abort.signal, onFirstOutput: () => setTimeout(() => abort.abort(), 0) },
    );
    expect(response.status).toBe(499);
    expect(peekConversationStateIssuer(affinityKey!)).toBeUndefined();
  });

  test("Responses refreshes a time-valid stored credential once and replays the same account", async () => {
    const harness = installHarness();
    const response = await handleResponses(
      request("/v1/responses"),
      config(),
      { model: "", provider: "" } as RequestLogContext,
    );

    // The defect surfaced as a 401 reaching the client with no refresh attempted.
    expect(response.status).toBe(200);
    expect(harness.refreshes).toEqual(["refresh-grant"]);
    expect(harness.sends).toEqual(["Bearer rejected-access", "Bearer refreshed-access"]);
    // Quarantine is the other half of the report: the account must stay usable.
    expect(isAccountNeedsReauth(ACCOUNT_ID)).toBe(false);
    expect(readStoredGeneration()).toBe(4);
  });

  test("compact refreshes a time-valid stored credential once and replays the same account", async () => {
    const harness = installHarness();
    const response = await handleResponsesCompact(
      request("/v1/responses/compact"),
      config(),
      { model: "", provider: "" } as RequestLogContext,
    );

    expect(response.status).toBe(200);
    expect(harness.refreshes).toEqual(["refresh-grant"]);
    expect(harness.sends).toEqual(["Bearer rejected-access", "Bearer refreshed-access"]);
    expect(isAccountNeedsReauth(ACCOUNT_ID)).toBe(false);
  });

  for (const path of ["/v1/responses", "/v1/responses/compact"] as const) {
    test.each(["rotated", "temporary", "revoked"] as const)(
      `one inference send still checks the Pool credential on ${path} (%s)`, async refresh => {
        const cfg = config({ secondAccount: true });
        cfg.accountPoolStrategy = "fill-first";
        cfg.providers.openai!.transientRetryOn5xx = { attempts: 1 };
        writeWorkAndOtherAccounts();
        const req = request(path, { affined: true });
        const key = codexPoolAffinityKey(req.headers)!;
        expect(resolveCodexAccountForThreadDetailed(key, cfg, Date.now(), "shared"))
          .toMatchObject({ status: "selected", accountId: ACCOUNT_ID });
        const harness = installHarness({
          refresh: refresh === "rotated" ? undefined : () => refresh === "temporary"
            ? Response.json({ error: "server_error" }, { status: 503 })
            : Response.json({ error: "invalid_grant", error_description: "refresh token revoked" }, { status: 400 }),
        });
        const handler = path === "/v1/responses" ? handleResponses : handleResponsesCompact;
        const response = await handler(req, cfg, { model: "", provider: "" });
        expect(response.status).toBe(401);
        expect(await response.text()).toContain("expired bearer");
        expect(harness.refreshes).toEqual(["refresh-grant"]);
        expect(harness.sends).toEqual(["Bearer rejected-access"]);
        expect(isAccountNeedsReauth(ACCOUNT_ID)).toBe(refresh === "revoked");
        expect(readStoredGeneration()).toBe(refresh === "rotated" ? 4 : 3);
        expect(resolveCodexAccountForThreadDetailed(key, cfg, Date.now(), "shared"))
          .toMatchObject(refresh === "revoked"
            ? { status: "selected", accountId: OTHER_ACCOUNT_ID }
            : { status: "selected", accountId: ACCOUNT_ID, affinity: { move: "reused" } });
      },
    );
  }

  test.each(["/v1/responses", "/v1/responses/compact"] as const)(
    "a credit hold landing during the forced refresh answers the credit policy, not a refresh failure (%s)",
    async path => {
      const harness = installHarness({
        refresh() {
          // The account crosses the limit while the token endpoint is in flight: the
          // replay's materialization must read the live hold, not the admission-time one.
          updateAccountQuota(ACCOUNT_ID, 100, Date.now() + 3_600_000);
          return Response.json({
            access_token: "refreshed-access",
            refresh_token: "rotated-refresh",
            expires_in: 3600,
          });
        },
      });
      const response = path === "/v1/responses/compact"
        ? await handleResponsesCompact(request(path), config(), { model: "", provider: "" } as RequestLogContext)
        : await handleResponses(request(path), config(), { model: "", provider: "" } as RequestLogContext);
      const body = await response.text();

      // A policy refusal is not an incomplete refresh: the client gets the actionable 429,
      // the rotated grant stays stored, and nothing replays on the refreshed bearer.
      expect(response.status).toBe(429);
      expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(body).toContain("spending credits");
      expect(body).not.toContain("credential refresh did not complete");
      expect(harness.sends).toEqual(["Bearer rejected-access"]);
      expect(harness.refreshes).toEqual(["refresh-grant"]);
      expect(isAccountNeedsReauth(ACCOUNT_ID)).toBe(false);
      expect(readStoredGeneration()).toBe(4);
    },
  );

  for (const [path, signalSource] of [
    ["/v1/responses", "request"],
    ["/v1/responses", "effective"],
    ["/v1/responses/compact", "request"],
  ] as const) {
    test(`post-refresh credit refusal yields to cancellation (${path}, ${signalSource})`, async () => {
      const client = new AbortController();
      const cfg = config();
      cfg.creditCodexAccountIds = [];
      const harness = installHarness();
      const materialize = authContextModule.materializeCodexUpstreamAuthAsync;
      const materializeSpy = spyOn(authContextModule, "materializeCodexUpstreamAuthAsync")
        .mockImplementation(async (...args) => {
          if (args[1].kind !== "pool" || args[1].accessToken !== "refreshed-access") {
            return materialize(...args);
          }
          // Refresh has settled; abort when the real materializer rejects the new hold.
          expect(readStoredGeneration()).toBe(4);
          updateAccountQuota(ACCOUNT_ID, 100, Date.now() + 3_600_000);
          try {
            return await materialize(...args);
          } catch (error) {
            client.abort();
            throw error;
          }
        });
      try {
        const req = signalSource === "request"
          ? new Request(request(path), { signal: client.signal })
          : request(path);
        const response = path === "/v1/responses/compact"
          ? await handleResponsesCompact(req, cfg, { model: "", provider: "" } as RequestLogContext)
          : await handleResponses(req, cfg, { model: "", provider: "" } as RequestLogContext,
            signalSource === "effective" ? { abortSignal: client.signal } : {});
        expect(response.status).toBe(499);
        expect(await response.json()).toMatchObject({ error: { code: "client_cancelled" } });
        expect(harness.sends).toEqual(["Bearer rejected-access"]);
        expect(harness.refreshes).toEqual(["refresh-grant"]);
        expect(isAccountNeedsReauth(ACCOUNT_ID)).toBe(false);
        expect(readStoredGeneration()).toBe(4);
      } finally {
        materializeSpy.mockRestore();
      }
    });
  }

  test.each(["/v1/responses", "/v1/responses/compact"] as const)(
    "a credit hold while the initial request waits for pacing refuses without sending (%s)", async path => {
      const cfg = config();
      cfg.providers.openai!.requestPacing = { enabled: true, maxConcurrentRequests: 1 };
      const blocker = await waitForProviderRequestSlot("openai", cfg.providers.openai!, "gpt-5.5");
      const harness = installHarness();
      const pending = path === "/v1/responses/compact"
        ? handleResponsesCompact(request(path, { model: "work/gpt-5.5" }), cfg, { model: "", provider: "" } as RequestLogContext)
        : handleResponses(request(path, { model: "work/gpt-5.5" }), cfg, { model: "", provider: "" } as RequestLogContext);
      try {
        for (let attempt = 0; attempt < 500 && providerRequestPacingStatus("openai", cfg.providers.openai!).queued === 0; attempt++) await Bun.sleep(1);
        expect(providerRequestPacingStatus("openai", cfg.providers.openai!).queued).toBe(1);
        updateAccountQuota(ACCOUNT_ID, 100, Date.now() + 3_600_000);
        blocker?.release();
        const response = await pending;
        expect(response.status).toBe(429);
        expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(1);
        expect(await response.text()).toContain("spending credits");
        expect(harness.sends).toEqual([]);
        expect(harness.refreshes).toEqual([]);
        expect(isAccountNeedsReauth(ACCOUNT_ID)).toBe(false);
      } finally { blocker?.release(); resetProviderRequestPacingForTest(); }
    },
  );

  test.each([false, true])("portable compaction rechecks queued stored-account credits (opt-in=%s)", async optedIn => {
    const cfg = config(); cfg.codexMainAccountHardLock = false;
    cfg.providers.openai!.requestPacing = { enabled: true, maxConcurrentRequests: 1 };
    cfg.providers.backup = { adapter: "openai-chat", authMode: "key", apiKey: "backup-test-key", baseUrl: "https://backup.example.test" };
    cfg.creditCodexAccountIds = optedIn ? [ACCOUNT_ID] : [];
    updateAccountQuota(ACCOUNT_ID, 99, Date.now() + 3_600_000);
    const blocker = await waitForProviderRequestSlot("openai", cfg.providers.openai!, "gpt-5.5");
    const harness = installHarness({ responseForSend: () => Response.json({ id: "resp_summary", object: "response", status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "summary" }] }] }) });
    const pending = handleResponses(request("/v1/responses", { model: "work/gpt-5.5", input: [
      { type: "message", role: "user", content: "history" }, { type: "compaction_trigger" },
    ] }), cfg, { model: "", provider: "" } as RequestLogContext,
    { compactionRoutingOverride: { sourceModel: "backup/model" } });
    try {
      for (let attempt = 0; attempt < 500 && providerRequestPacingStatus("openai", cfg.providers.openai!).queued === 0; attempt++) await Bun.sleep(1);
      expect(providerRequestPacingStatus("openai", cfg.providers.openai!).queued).toBe(1);
      updateAccountQuota(ACCOUNT_ID, 100, Date.now() + 3_600_000);
      setAccountQuotaFromParsed(ACCOUNT_ID, { credits: { hasCredits: true, balance: 42.5, observedAt: Date.now() } });
      blocker?.release();
      const response = await pending;
      expect(response.status).toBe(optedIn ? 200 : 429);
      const body = await response.text();
      expect(body).toContain(optedIn ? "compaction" : "spending credits");
      expect(harness.sends).toEqual(optedIn ? ["Bearer rejected-access"] : []);
      expect(harness.refreshes).toEqual([]);
      expect(isAccountNeedsReauth(ACCOUNT_ID)).toBe(false);
    } finally { blocker?.release(); resetProviderRequestPacingForTest(); }
  });

  test("a post-refresh credit hold in the pacing queue does not announce a replay send", async () => {
    const cfg = config();
    // The replay must still be inside the pacing interval after the forced refresh. On hosted
    // Windows runners refresh plus replay preparation takes several hundred ms, so 200 ms elapsed
    // before the replay reached the queue and it was never observed as queued.
    cfg.providers.openai!.requestPacing = { enabled: true, minIntervalMs: 2_000 };
    const harness = installHarness();
    let dispatchSignals = 0;
    const pending = handleResponses(request("/v1/responses"), cfg, { model: "", provider: "" } as RequestLogContext,
      { onStoredPool401ReplayDispatched: () => { dispatchSignals++; } });
    try {
      for (let attempt = 0; attempt < 500 && !(harness.refreshes.length && providerRequestPacingStatus("openai", cfg.providers.openai!).queued); attempt++) await Bun.sleep(1);
      expect(harness.refreshes).toEqual(["refresh-grant"]);
      expect(providerRequestPacingStatus("openai", cfg.providers.openai!).queued).toBe(1);
      updateAccountQuota(ACCOUNT_ID, 100, Date.now() + 3_600_000);
      const response = await pending;
      expect(response.status).toBe(429);
      expect(dispatchSignals).toBe(0);
      expect(harness.sends).toEqual(["Bearer rejected-access"]);
      expect(isAccountNeedsReauth(ACCOUNT_ID)).toBe(false);
    } finally { resetProviderRequestPacingForTest(); }
  });

  test("a credit hold during same-account model recovery returns a policy response without replay", async () => {
    const gatedModel = "gpt-daybreak-blue-latest";
    const harness = installDaybreakHarness({ responseForSend: () => Response.json({
      detail: `The '${gatedModel}' model is not supported when using Codex with a ChatGPT account.`,
    }, { status: 400 }) });
    const response = await handleResponses(request("/v1/responses", { model: gatedModel }), config(),
      { model: "", provider: "" } as RequestLogContext, {
        resolveCodexModelEntitlements: async () => {
          if (harness.sends.length) updateAccountQuota(ACCOUNT_ID, 100, Date.now() + 3_600_000);
          return daybreakEntitlements([ACCOUNT_ID]);
        },
      });
    expect(response.status).toBe(429);
    expect(await response.text()).toContain("spending credits");
    expect(harness.sends).toEqual(["Bearer rejected-access"]);
    expect(harness.refreshes).toEqual([]);
    expect(isAccountNeedsReauth(ACCOUNT_ID)).toBe(false);
  });

  test("configured gated-model recovery respects a tighter caller-owned send budget", async () => {
    const model = "gpt-daybreak-blue-latest";
    const refusal = { detail: `The '${model}' model is not supported when using Codex with a ChatGPT account.` };
    const harness = installDaybreakHarness({ responseForSend: () => Response.json(refusal, { status: 400 }) });
    const cfg = config();
    cfg.providers.openai!.transientRetryOn5xx = { attempts: 5 };
    const sendBudget = createRequestExecutionBudget({
      ...CODEX_TEXT_GUARDED_BUDGET_POLICY, maxTotalModelSends: 2, baseSendAllowance: 2, finalRecoveryAllowance: 0,
    });
    const response = await handleResponses(request("/v1/responses", { model }), cfg, { model: "", provider: "" }, {
      sendBudget,
      resolveCodexModelEntitlements: async () => daybreakEntitlements([ACCOUNT_ID]),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual(refusal);
    expect(harness.sends).toEqual(Array(2).fill("Bearer rejected-access"));
  });

  test("Responses does not compose a stored-account replay 429 with another Pool account", async () => {
    writeStoredAccount({
      [OTHER_ACCOUNT_ID]: storedRecord({
        accessToken: "other-access",
        refreshToken: "other-grant",
        generation: 1,
        chatgptAccountId: "acc-other",
      }),
    });
    const harness = installHarness({
      responseForSend: authorization => {
        if (authorization === "Bearer rejected-access") {
          return Response.json({ error: { message: "rejected bearer" } }, { status: 401 });
        }
        if (authorization === "Bearer refreshed-access") {
          return Response.json({ error: { message: "pool exhausted" } }, { status: 429 });
        }
        if (authorization === "Bearer other-access") {
          return Response.json({ id: "must-not-run", object: "response", status: "completed", output: [] });
        }
        return undefined;
      },
    });

    const cfg = config({ secondAccount: true });
    // This test needs one eligible alternate but must not advance the process-wide
    // round-robin cursor used by the existing next-request affinity regression.
    cfg.accountPoolStrategy = "fill-first";
    const response = await handleResponses(
      request("/v1/responses"),
      cfg,
      { model: "", provider: "" } as RequestLogContext,
    );

    expect(response.status).toBe(429);
    expect(harness.sends).toEqual(["Bearer rejected-access", "Bearer refreshed-access"]);
    expect(harness.refreshes).toEqual(["refresh-grant"]);
  });

  test("a combo stops after a stored-account replay consumes the recovery budget", async () => {
    const cfg = recoveryComboConfig();
    const harness = installHarness({
      responseForSend: (authorization, _sendNumber, url) => {
        if (url.hostname === "backup.example") {
          return Response.json({ id: "must-not-run", object: "response", status: "completed", output: [] });
        }
        if (authorization === "Bearer rejected-access") {
          return Response.json({ error: { message: "rejected bearer" } }, { status: 401 });
        }
        if (authorization === "Bearer refreshed-access") {
          return Response.json({ error: { message: "pool exhausted" } }, { status: 429 });
        }
        return undefined;
      },
    });

    const response = await handleResponses(
      request("/v1/responses", { model: "combo/recovery" }),
      cfg,
      { model: "", provider: "" } as RequestLogContext,
    );

    expect(response.status).toBe(429);
    expect(harness.sends).toEqual(["Bearer rejected-access", "Bearer refreshed-access"]);
    expect(harness.refreshes).toEqual(["refresh-grant"]);
  });

  test("a combo stops when the stored-account replay hits a transport error", async () => {
    const cfg = recoveryComboConfig();
    const harness = installHarness({
      responseForSend: (authorization, _sendNumber, url) => {
        if (url.hostname === "backup.example") {
          return Response.json({ id: "must-not-run", object: "response", status: "completed", output: [] });
        }
        if (authorization === "Bearer rejected-access") {
          return Response.json({ error: { message: "rejected bearer" } }, { status: 401 });
        }
        if (authorization === "Bearer refreshed-access") {
          throw new TypeError("stored replay transport failure");
        }
        return undefined;
      },
    });

    const response = await handleResponses(
      request("/v1/responses", { model: "combo/recovery" }),
      cfg,
      { model: "", provider: "" } as RequestLogContext,
    );

    expect(response.status).toBe(502);
    expect(harness.sends).toEqual(["Bearer rejected-access", "Bearer refreshed-access"]);
    expect(harness.refreshes).toEqual(["refresh-grant"]);
  });

  test("a combo stops on a zero-output failure from the stored-account replay stream", async () => {
    const cfg = recoveryComboConfig();
    const harness = installHarness({
      responseForSend: (authorization, _sendNumber, url) => {
        if (url.hostname === "backup.example") {
          return Response.json({ id: "must-not-run", object: "response", status: "completed", output: [] });
        }
        if (authorization === "Bearer rejected-access") {
          return Response.json({ error: { message: "rejected bearer" } }, { status: 401 });
        }
        if (authorization === "Bearer refreshed-access") {
          const events = [
            { type: "response.created", response: { id: "replay", status: "in_progress" } },
            {
              type: "response.failed",
              response: {
                id: "replay",
                status: "failed",
                error: { type: "server_error", code: "upstream_server_error", message: "busy" },
              },
            },
          ];
          return new Response(
            events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return undefined;
      },
    });

    const response = await handleResponses(
      request("/v1/responses", { model: "combo/recovery", stream: true }),
      cfg,
      { model: "", provider: "" } as RequestLogContext,
    );

    expect(response.status).toBe(502);
    const failure = await response.clone().json() as {
      error?: { code?: string; message?: string };
    };
    expect(failure.error?.code).toBe("upstream_server_error");
    expect(failure.error?.message).toContain("busy");
    expect(harness.sends).toEqual(["Bearer rejected-access", "Bearer refreshed-access"]);
    expect(harness.refreshes).toEqual(["refresh-grant"]);
  });

  for (const replayStatus of [429, 402] as const) {
    test(`compact does not compose a stored-account replay ${replayStatus} with another account or remembered model`, async () => {
      const headers = { "x-codex-parent-thread-id": `compact-refresh-budget-${replayStatus}` };
      writeStoredAccount({
        [OTHER_ACCOUNT_ID]: storedRecord({
          accessToken: "other-access",
          refreshToken: "other-grant",
          generation: 1,
          chatgptAccountId: "acc-other",
        }),
      });
      const cfg = config({ secondAccount: true });
      cfg.accountPoolStrategy = "fill-first";
      cfg.providers.seed = {
        adapter: "openai-responses",
        baseUrl: "https://seed.example/v1",
        authMode: "key",
        apiKey: "seed-test-key",
      };
      let seedModelSends = 0;
      let alternateAccountSends = 0;
      const harness = installHarness({
        responseForSend: (authorization, _sendNumber, url) => {
          if (url.hostname === "seed.example") {
            seedModelSends += 1;
            return Response.json({
              id: "seed",
              object: "response",
              status: "completed",
              output: [{
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "seed summary", annotations: [] }],
              }],
            });
          }
          if (authorization === "Bearer rejected-access") {
            return Response.json({ error: { message: "rejected bearer" } }, { status: 401 });
          }
          if (authorization === "Bearer refreshed-access") {
            return Response.json({ error: { message: "pool exhausted" } }, { status: replayStatus });
          }
          if (authorization === "Bearer other-access") {
            alternateAccountSends += 1;
            return Response.json({ id: "must-not-run", object: "response", status: "completed", output: [] });
          }
          return undefined;
        },
      });

      const seed = await handleResponsesCompact(
        request("/v1/responses/compact", { model: "seed/seed-model", headers }),
        cfg,
        { model: "", provider: "" } as RequestLogContext,
      );
      expect(seed.status).toBe(200);

      const response = await handleResponsesCompact(
        request("/v1/responses/compact", { headers }),
        cfg,
        { model: "", provider: "" } as RequestLogContext,
      );

      expect(response.status).toBe(replayStatus);
      expect(harness.sends).toEqual([
        "Bearer seed-test-key",
        "Bearer rejected-access",
        "Bearer refreshed-access",
      ]);
      expect(alternateAccountSends).toBe(0);
      expect(seedModelSends).toBe(1);
      expect(harness.refreshes).toEqual(["refresh-grant"]);
    });
  }

  test("the replayed account is still selectable on the NEXT request, not just this one", async () => {
    // The affinity entry is bound under generation G; the forced refresh CAS-writes G+1 and
    // isThreadAffinityGenerationLive demands exact equality. Without the same-lineage handoff
    // the entry is dead the moment the replay succeeds, so the account this request just
    // recovered is dropped on the following one. Asserting at replay time cannot see that.
    installHarness();
    writeStoredAccount({
      [OTHER_ACCOUNT_ID]: storedRecord({
        accessToken: "other-access",
        refreshToken: "other-grant",
        generation: 1,
        chatgptAccountId: "acc-other",
      }),
    });
    const cfg = config({ secondAccount: true });
    const response = await handleResponses(
      request("/v1/responses", { affined: true }),
      cfg,
      { model: "", provider: "" } as RequestLogContext,
    );
    expect(response.status).toBe(200);

    // The thread must still resolve through its EXISTING binding. A dead entry is deleted and
    // reported as expired, which is the behavior the missing handoff produces.
    // The binding lives under the model's quota scope, so resolution must be asked in that
    // same scope; a scopeless read looks in the legacy bucket and finds nothing.
    // Since #4546 a thread keys as ITSELF through an opaque HMAC, and the parent header is a
    // first-placement hint rather than the key. A parent-only turn therefore binds under the
    // derived key, not under the raw parent id this suite used to read back.
    const affinedKey = codexPoolAffinityKey(
      new Headers({ "x-codex-parent-thread-id": THREAD_ID }),
    )!;
    expect(resolveCodexAccountForThreadDetailed(affinedKey, cfg, Date.now(), "shared")).toMatchObject({
      status: "selected",
      accountId: ACCOUNT_ID,
    });
    expect(isAccountNeedsReauth(ACCOUNT_ID)).toBe(false);
  });

  test("a sibling alias holding the rejected token does not satisfy the forced refresh", async () => {
    // findFreshCredentialForGrant scans by refresh grant, so a second account sharing the grant
    // can hand back a still-unexpired copy of the very token upstream just rejected. Reusing it
    // bumps the generation and replays the identical bearer: a second 401 dressed as recovery.
    writeStoredAccount({
      alias: storedRecord({
        accessToken: "rejected-access",
        refreshToken: "refresh-grant",
        generation: 1,
        chatgptAccountId: "acc-work",
      }),
    });
    const harness = installHarness();
    const response = await handleResponses(
      request("/v1/responses"),
      config(),
      { model: "", provider: "" } as RequestLogContext,
    );

    expect(response.status).toBe(200);
    // The rejected bearer must never be sent twice.
    expect(harness.sends).toEqual(["Bearer rejected-access", "Bearer refreshed-access"]);
    expect(harness.refreshes).toEqual(["refresh-grant"]);
  });

  test("a transient refresh failure does not quarantine the account", async () => {
    // A token-endpoint 5xx becomes TokenRefreshError("unknown"). Treating that as terminal
    // would rebuild this very bug: an upstream blip would retire a healthy account.
    const harness = installHarness({
      refresh: () => Response.json({ error: "server_error" }, { status: 503 }),
    });
    const response = await handleResponses(
      request("/v1/responses"),
      config(),
      { model: "", provider: "" } as RequestLogContext,
    );

    expect(harness.refreshes.length).toBe(1);
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("1");
    expect(isAccountNeedsReauth(ACCOUNT_ID)).toBe(false);
  });

  test("a revoked grant is terminal and retires the account", async () => {
    // The mirror case: core historically returned the 401 without recording an outcome, so a
    // genuinely dead grant stayed selectable and every request repeated the doomed refresh.
    installHarness({
      refresh: () => Response.json(
        { error: "invalid_grant", error_description: "refresh token revoked" },
        { status: 400 },
      ),
    });
    const response = await handleResponses(
      request("/v1/responses"),
      config(),
      { model: "", provider: "" } as RequestLogContext,
    );

    expect(response.status).toBe(401);
    expect(isAccountNeedsReauth(ACCOUNT_ID)).toBe(true);
  });

  test("a 401 carrying a superseded credential generation cannot quarantine the replacement", async () => {
    // Two requests can be in flight while an operator re-authenticates. The slower one comes
    // back 401 against a credential that no longer exists; without the generation fence it
    // takes the fresh credential out of rotation and sweeps affinities that belong to it.
    const { recordCodexUpstreamOutcome } = await import("../../src/codex/routing");

    // generation 3 is what the stored fixture was written at; 4 is the replacement.
    writeStoredAccount({
      [ACCOUNT_ID]: storedRecord({
        accessToken: "replacement-access",
        refreshToken: "replacement-grant",
        generation: 4,
        chatgptAccountId: "acc-work",
      }),
    });

    recordCodexUpstreamOutcome(config(), ACCOUNT_ID, 401, { credentialGeneration: 3 });
    expect(isAccountNeedsReauth(ACCOUNT_ID)).toBe(false);

    // The same evidence against the live generation still retires it, so the fence is a
    // lineage check and not a blanket suppression of credential failures.
    recordCodexUpstreamOutcome(config(), ACCOUNT_ID, 401, { credentialGeneration: 4 });
    expect(isAccountNeedsReauth(ACCOUNT_ID)).toBe(true);
  });

  test("a credential replaced before the request never reaches the 401 path at all", async () => {
    // Establishes the boundary for the lineage rule: once the replacement is stored, it is
    // picked up at selection time, so no rejected bearer is ever sent and no rotation is
    // spent. The interesting case — a replacement landing WHILE the forced refresh runs — is
    // covered at the store level, where the handoff's `selfRefreshed` gate is observable
    // without racing the endpoint.
    const { saveCodexAccountCredential } = await import("../../src/codex/account-store");
    const harness = installHarness({
      refresh: () => {
        throw new Error("the token endpoint must not be reached in this scenario");
      },
    });
    saveCodexAccountCredential(ACCOUNT_ID, {
      accessToken: "externally-replaced",
      refreshToken: "external-grant",
      expiresAt: Date.now() + 3_600_000,
      chatgptAccountId: "acc-work",
    });

    const response = await handleResponses(
      request("/v1/responses", { affined: true }),
      config(),
      { model: "", provider: "" } as RequestLogContext,
    );

    expect(response.status).toBe(200);
    expect(harness.refreshes).toEqual([]);
    // One send, with the replacement bearer: the rejected token is never used.
    expect(harness.sends).toEqual(["Bearer externally-replaced"]);
    expect(isAccountNeedsReauth(ACCOUNT_ID)).toBe(false);
  });

  // The recovery budget bounds which ACCOUNT may be charged, not whether the request may be
  // rescued at all. Two ladders send to the account that was already paying, so a stored replay
  // must not cut them: the one-shot opaque-blob rebuild, and the allow-listed gated-model 400
  // retry against a still-entitled account. A blanket "no sends after the replay" rule passes
  // every test above and silently converts both into a user-visible 400.
  test("a stored-account replay may still rebuild a rejected opaque blob on the same account", async () => {
    const harness = installHarness({
      responseForSend: (authorization, sendNumber) => {
        if (authorization === "Bearer rejected-access") {
          return Response.json({ error: { message: "rejected bearer" } }, { status: 401 });
        }
        if (authorization !== "Bearer refreshed-access") return undefined;
        // First refreshed send still carries the stale blob; upstream names the exact code.
        if (sendNumber === 2) {
          return Response.json({
            error: { type: "invalid_request_error", code: "invalid_encrypted_content" },
          }, { status: 400 });
        }
        // The rebuild stripped it, so the same refreshed account now succeeds.
        return Response.json({ id: "resp_rebuilt", object: "response", status: "completed", output: [] });
      },
    });

    const req = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-5.5",
        input: [{ type: "reasoning", encrypted_content: "stale-blob", summary: [] }],
      }),
    });
    const response = await handleResponses(
      req,
      config(),
      { model: "", provider: "" } as RequestLogContext,
    );

    expect(response.status).toBe(200);
    // Three sends, all on the SAME account: rejected bearer, refreshed replay, rebuilt resend.
    expect(harness.sends).toEqual([
      "Bearer rejected-access",
      "Bearer refreshed-access",
      "Bearer refreshed-access",
    ]);
    expect(harness.refreshes).toEqual(["refresh-grant"]);
  });

  test("a stored-account replay 402 cannot reach another account even when one is eligible", async () => {
    // The mirror of the case above: a quota failure has no same-account move left, so it is
    // terminal. Asserted with a healthy alternate present, so passing means the budget stopped
    // it rather than there being nowhere to go.
    writeStoredAccount({
      [OTHER_ACCOUNT_ID]: storedRecord({
        accessToken: "other-access",
        refreshToken: "other-grant",
        generation: 1,
        chatgptAccountId: "acc-other",
      }),
    });
    const harness = installHarness({
      responseForSend: authorization => {
        if (authorization === "Bearer rejected-access") {
          return Response.json({ error: { message: "rejected bearer" } }, { status: 401 });
        }
        if (authorization === "Bearer refreshed-access") {
          return Response.json({ error: { message: "quota exhausted" } }, { status: 402 });
        }
        if (authorization === "Bearer other-access") {
          return Response.json({ id: "must-not-run", object: "response", status: "completed", output: [] });
        }
        return undefined;
      },
    });

    const cfg = config({ secondAccount: true });
    cfg.accountPoolStrategy = "fill-first";
    const response = await handleResponses(
      request("/v1/responses"),
      cfg,
      { model: "", provider: "" } as RequestLogContext,
    );

    expect(response.status).toBe(402);
    expect(harness.sends).toEqual(["Bearer rejected-access", "Bearer refreshed-access"]);
    expect(harness.refreshes).toEqual(["refresh-grant"]);
  });

  test("a Daybreak 401 replay cannot reuse Blue from the previous credential", async () => {
    const rosters: string[] = [];
    const harness = installHarness({
      rosterForCredential: (account, bearer) => {
        rosters.push(bearer);
        const models = account === "acc-work" ? [{ slug: daybreakAlias }, {
          slug: daybreakBlueRow.slug,
          available_access_programs: { cyber: bearer === "Bearer rejected-access" ? ["daybreak_blue"] : ["standard"] },
        }] : [];
        return Response.json({ models: models.map(row => ({ ...row, supported_in_api: true, visibility: "list" })) });
      },
    });
    const response = await handleResponses(request("/v1/responses", { model: daybreakAlias }), config(),
      { model: "", provider: "" } as RequestLogContext, {
        resolveCodexModelEntitlements: async () => daybreakEntitlements([ACCOUNT_ID]),
      });
    expect(response.ok).toBe(false);
    expect(rosters).toContain("Bearer rejected-access");
    expect(rosters).toContain("Bearer refreshed-access");
    expect(harness.refreshes).toEqual(["refresh-grant"]);
    expect(harness.sends).toEqual(["Bearer rejected-access"]);
  });

  test("a gated-model 400 after a stored replay refuses an alternate account", async () => {
    // The narrow seam the budget leaves open, tested on the branch where it could leak. When the
    // refreshed roster no longer grants the model, retryCodexPoolOnAlternateAccount would
    // ordinarily resolve a DIFFERENT account; after a stored replay it must decline instead, or
    // the 400 ladder becomes a way to spend the account budget twice.
    //
    // This covers the REFUSAL only. The same-account rescue that the ladder still allows is a
    // different branch (retryAuthCtx = firstAuthCtx, taken when the refreshed roster still grants
    // the model) and is covered by the opaque-blob case above, which is the ladder this fix was
    // actually reported to have broken.
    writeStoredAccount({
      [OTHER_ACCOUNT_ID]: storedRecord({
        accessToken: "other-access",
        refreshToken: "other-grant",
        generation: 1,
        chatgptAccountId: "acc-other",
      }),
    });
    const gatedModel = "gpt-daybreak-blue-latest";
    const harness = installDaybreakHarness({
      responseForSend: authorization => {
        if (authorization === "Bearer rejected-access") {
          return Response.json({ error: { message: "rejected bearer" } }, { status: 401 });
        }
        if (authorization === "Bearer refreshed-access") {
          // Exactly the allow-listed unsupported-model detail the 400 ladder recognises.
          return Response.json({
            detail: `The '${gatedModel}' model is not supported when using Codex with a ChatGPT account.`,
          }, { status: 400 });
        }
        if (authorization === "Bearer other-access") {
          return Response.json({ id: "must-not-run", object: "response", status: "completed", output: [] });
        }
        return undefined;
      },
    });

    const cfg = config({ secondAccount: true });
    cfg.accountPoolStrategy = "fill-first";
    const response = await handleResponses(
      request("/v1/responses", { model: gatedModel }),
      cfg,
      { model: "", provider: "" } as RequestLogContext,
      {
        // Both accounts are entitled on the FIRST resolution, so ordinary selection still picks
        // the affined work account and the stored 401 happens. From the retry resolution onward
        // only the other account is entitled, which declines the same-account retry and leaves
        // the alternate-account branch as the one under test.
        resolveCodexModelEntitlements: (() => {
          let call = 0;
          return async () => {
            call += 1;
            const accounts = call === 1 ? [ACCOUNT_ID, OTHER_ACCOUNT_ID] : [OTHER_ACCOUNT_ID];
            return daybreakEntitlements(accounts);
          };
        })(),
      },
    );

    // The 400 is surfaced rather than paid for out of the other account.
    expect(response.status).toBe(400);
    expect(harness.sends).toEqual(["Bearer rejected-access", "Bearer refreshed-access"]);
  });

  test("a combo stops after a stored replay 4xx that is neither quota nor a gated-model 400", async () => {
    // The contributor's original bound was a single `status >= 400` break in the passthrough loop,
    // which stopped combo fallback for EVERY stored replay 4xx. Removing it to keep same-account
    // rescue alive means the outer layers now rely on the dispatch signal instead. This pins that
    // substitution on the case the break used to cover and the pool-retry site does not: a plain
    // 403 is not a quota status, so it never reaches the quota bound at all.
    const cfg = recoveryComboConfig();
    const harness = installHarness({
      responseForSend: (authorization, _sendNumber, url) => {
        if (url.hostname === "backup.example") {
          return Response.json({ id: "must-not-run", object: "response", status: "completed", output: [] });
        }
        if (authorization === "Bearer rejected-access") {
          return Response.json({ error: { message: "rejected bearer" } }, { status: 401 });
        }
        if (authorization === "Bearer refreshed-access") {
          return Response.json({ error: { message: "forbidden" } }, { status: 403 });
        }
        return undefined;
      },
    });

    const response = await handleResponses(
      request("/v1/responses", { model: "combo/recovery" }),
      cfg,
      { model: "", provider: "" } as RequestLogContext,
    );

    expect(response.status).toBe(403);
    // The backup target is never sent to, and the account is charged exactly twice.
    expect(harness.sends).toEqual(["Bearer rejected-access", "Bearer refreshed-access"]);
    expect(harness.refreshes).toEqual(["refresh-grant"]);
  });

  test("a replay that never leaves the pacing queue does not spend the recovery budget", async () => {
    // The dispatch signal is what bounds combo and policy fallback, so it has to describe a send
    // that actually happened. fetchWithHeaderTimeout awaits pacing admission BEFORE calling the
    // executor, so signalling at the call site would spend the budget for a replay that never
    // reached the network — the request would lose its fallback for nothing. This drives the real
    // path: pacing is enabled with a zero-depth queue, so the replay's admission is rejected.
    //
    // A plain request, deliberately NOT a combo: handleComboResponses installs its own
    // onStoredPool401ReplayDispatched for the child, which replaces the caller's and would make
    // the signal unobservable from here.
    const cfg = config();
    // Pacing must be enabled BEFORE routing: `route.provider` is a snapshot taken at routing
    // time, so enabling it mid-flight cannot affect the replay. The queue DEPTH limit, by
    // contrast, is a module-level value read on every admission, which is what lets the first
    // send through and rejects only the replay.
    cfg.providers.openai!.requestPacing = { enabled: true, minIntervalMs: 60_000 };
    const harness = installHarness({
      responseForSend: (authorization, _sendNumber, url) => {
        if (authorization === "Bearer rejected-access") {
          // Close the admission queue only once the original send is through, so the rejection
          // lands on the replay rather than on the request that produces the 401.
          setProviderRequestPacingLimitsForTest({ maxQueueDepth: 0 });
          return Response.json({ error: { message: "rejected bearer" } }, { status: 401 });
        }
        return undefined;
      },
    });

    let dispatchSignals = 0;
    let response: Response;
    try {
      response = await handleResponses(
        request("/v1/responses"),
        cfg,
        { model: "", provider: "" } as RequestLogContext,
        { onStoredPool401ReplayDispatched: () => { dispatchSignals += 1; } },
      );
    } finally {
      setProviderRequestPacingLimitsForTest({ maxQueueDepth: REQUEST_PACING_MAX_QUEUE_DEPTH });
      resetProviderRequestPacingForTest();
    }

    // The replay never reached the network, so the budget must not be reported as spent. Asserted
    // on the signal itself rather than on a fallback outcome: a pacing overload is deliberately
    // terminal (it propagates as an error and becomes a 429 above the combo layer), so the
    // downstream fallback is unreachable here for a reason that has nothing to do with this fix.
    expect(dispatchSignals).toBe(0);
    expect(harness.sends.filter(send => send === "Bearer refreshed-access")).toEqual([]);
    // The refresh did happen — this is the post-refresh replay being rejected, not an earlier stop.
    expect(harness.refreshes).toEqual(["refresh-grant"]);
    expect(response.status).toBe(429);
  });

  test("a gated-model 400 after a stored replay still retries the SAME account when entitled", async () => {
    // The branch the budget deliberately leaves open, asserted directly rather than by implication
    // from the opaque-blob case. When the refreshed roster still grants the model,
    // retryCodexPoolOnAlternateAccount sets retryAuthCtx = firstAuthCtx and sends again to the
    // account already paying — no other account is charged, so it is outside the budget.
    const gatedModel = "gpt-daybreak-blue-latest";
    const harness = installDaybreakHarness({
      responseForSend: (authorization, sendNumber) => {
        if (authorization === "Bearer rejected-access") {
          return Response.json({ error: { message: "rejected bearer" } }, { status: 401 });
        }
        if (authorization !== "Bearer refreshed-access") return undefined;
        if (sendNumber === 2) {
          return Response.json({
            detail: `The '${gatedModel}' model is not supported when using Codex with a ChatGPT account.`,
          }, { status: 400 });
        }
        // Upstream shards can briefly disagree during a gated-model rollout, so the same account
        // succeeds on the retry.
        return Response.json({ id: "resp_same_account", object: "response", status: "completed", output: [] });
      },
    });

    const response = await handleResponses(
      request("/v1/responses", { model: gatedModel }),
      config(),
      { model: "", provider: "" } as RequestLogContext,
      {
        // The single configured account stays entitled across both resolutions.
        resolveCodexModelEntitlements: async () => daybreakEntitlements([ACCOUNT_ID]),
      },
    );

    expect(response.status).toBe(200);
    // Three sends, every one of them on the same account.
    expect(harness.sends).toEqual([
      "Bearer rejected-access",
      "Bearer refreshed-access",
      "Bearer refreshed-access",
    ]);
    expect(harness.refreshes).toEqual(["refresh-grant"]);
  });
});

describe("Codex account retries share the workflow send ceiling", () => {
  const rootId = "codex-account-retry-root";
  const gatedModel = "gpt-daybreak-blue-latest";

  afterEach(() => {
    bindWorkflowBudgetConfig(null);
    resetWorkflowBudgetsForTest();
  });

  function admitRoot(limit: number): () => number {
    bindWorkflowBudgetConfig({ workflowBudget: { maxPhysicalSends: limit } });
    const policy = { ...DEFAULT_WORKFLOW_BUDGET_POLICY, maxPhysicalSends: limit };
    const admission = admitWorkflowTurn(rootId, "interactive", policy);
    if (!admission?.admitted) throw new Error("fixture root admission refused");
    admission.lease.release();
    return () => workflowBudgetSnapshot(rootId, policy)!.sends;
  }

  for (const legacyBudget of [false, true]) {
    for (const limit of [1, 2, 4, 8]) {
      test(`gated-model retries retain the last 400 at root limit ${limit} (legacy=${legacyBudget})`, async () => {
        const rootSends = admitRoot(limit);
        const budget = legacyBudget ? createRequestExecutionBudget() : undefined;
        const responseBody = (sendNumber: number) => ({
          detail: `The '${gatedModel}' model is not supported when using Codex with a ChatGPT account.`,
          send_number: sendNumber,
        });
        const harness = installDaybreakHarness({
          responseForSend: (_authorization, sendNumber) => Response.json(responseBody(sendNumber), { status: 400 }),
        });
        const response = await handleResponses(
          request("/v1/responses", { model: gatedModel, headers: { "x-codex-parent-thread-id": rootId } }),
          config(),
          { model: "", provider: "" } as RequestLogContext,
          {
            ...(budget ? { sendBudget: budget } : {}),
            resolveCodexModelEntitlements: async () => daybreakEntitlements([ACCOUNT_ID]),
          },
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual(responseBody(limit));
        expect(harness.sends).toEqual(Array(limit).fill("Bearer rejected-access"));
        expect(harness.refreshes).toEqual([]);
        expect(rootSends()).toBe(limit);
        if (budget) expect(budget.used).toBe(limit);
      });
    }

    for (const limit of [1, 2]) {
      test(`account failover claims one workflow send and retains a refused original (limit=${limit}, legacy=${legacyBudget})`, async () => {
        const rootSends = admitRoot(limit);
        const budget = legacyBudget ? createRequestExecutionBudget() : undefined;
        writeWorkAndOtherAccounts();
        const cfg = config({ secondAccount: true });
        cfg.accountPoolStrategy = "fill-first";
        const originalBody = { error: { code: "usage_limit_reached", message: "fixture account quota" } };
        const harness = installHarness({
          responseForSend: authorization => authorization === "Bearer rejected-access"
            ? Response.json(originalBody, { status: 429 })
            : Response.json({ id: "resp_alternate", object: "response", status: "completed", output: [] }),
        });
        const response = await handleResponses(
          request("/v1/responses", { headers: { "x-codex-parent-thread-id": rootId } }),
          cfg,
          { model: "", provider: "" } as RequestLogContext,
          budget ? { sendBudget: budget } : {},
        );

        expect(response.status).toBe(limit === 1 ? 429 : 200);
        const body = await response.json();
        if (limit === 1) expect(body).toEqual(originalBody);
        else expect(body).toMatchObject({ id: "resp_alternate" });
        expect(harness.sends).toEqual(limit === 1
          ? ["Bearer rejected-access"] : ["Bearer rejected-access", "Bearer other-access"]);
        expect(harness.refreshes).toEqual([]);
        expect(rootSends()).toBe(limit);
        if (budget) expect(budget.used).toBe(limit);
      });
    }
  }

  for (const [maxTokens, rootLimit, attempts] of [[500, 16], [1000, 16], [1500, 16], [4000, 16], [4000, 2], [1000, 16, 4]] as const) {
    test(`gated-model recovery reserves durable spend before each send (ceiling=${maxTokens}, root=${rootLimit}, attempts=${attempts})`, async () => {
      const rootSends = admitRoot(rootLimit);
      const lines: string[] = [];
      const journal: SpendJournal = {
        read: () => [...lines], append: line => { lines.push(line); },
        rewrite: next => { lines.splice(0, lines.length, ...next); },
      };
      const ledger = createSpendReservationLedger({ journal,
        policy: { ...DEFAULT_SPEND_RESERVATION_POLICY, root: { maxTokens } },
      });
      const logCtx = { model: "", provider: "openai", spendPoolId: "openai",
        spendInputEstimateTokens: 100, spendOutputCeilingTokens: 400 } as RequestLogContext;
      const tracker = createRequestSpendTracker(logCtx, rootId, ledger);
      const budget = createRequestExecutionBudget(undefined, undefined, tracker);
      const expectedSends = Math.min(maxTokens / 500, rootLimit);
      const cfg = config();
      if (attempts !== undefined) cfg.providers.openai!.transientRetryOn5xx = { attempts };
      const responseBody = (sendNumber: number) => ({
        detail: `The '${gatedModel}' model is not supported when using Codex with a ChatGPT account.`,
        send_number: sendNumber,
      });
      const harness = installDaybreakHarness({
        responseForSend: (_authorization, sendNumber) => {
          if (attempts !== undefined && sendNumber <= expectedSends) {
            expect(ledger.snapshot("root", rootId)?.reserved).toBe(sendNumber * 500);
          }
          return Response.json(responseBody(sendNumber), { status: 400 });
        },
      });
      try {
        const response = await handleResponses(
          request("/v1/responses", { model: gatedModel, headers: { "x-codex-parent-thread-id": rootId } }),
          cfg, logCtx, {
            sendBudget: budget,
            resolveCodexModelEntitlements: async () => daybreakEntitlements([ACCOUNT_ID]),
          },
        );
        expect({ sends: harness.sends.length, reserved: ledger.snapshot("root", rootId)?.reserved })
          .toEqual({ sends: expectedSends, reserved: expectedSends * 500 });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual(responseBody(expectedSends));
        expect(harness.sends).toEqual(Array(expectedSends).fill("Bearer rejected-access"));
        expect(harness.refreshes).toEqual([]);
        expect(rootSends()).toBe(expectedSends);
        expect(budget.used).toBe(expectedSends);
        expect(budget.physicalStarted).toBe(expectedSends);
        expect(budget.physicalLimit).toBe(4);
        expect(tracker.refusals).toBe(expectedSends < 8 ? 1 : 0);
        expect(ledger.snapshot("root", rootId)?.reserved).toBe(expectedSends * 500);
        const records = lines.map(line => JSON.parse(line));
        expect(records.filter(record => record.kind === "dispatch")).toHaveLength(expectedSends);

        if (expectedSends === 8) {
          // The exception is consumed once across derived views. It cannot replenish itself
          // or lend its expanded physical allowance to an ordinary alternate-account ladder.
          const sameTargetKey = `openai|${gatedModel}`;
          const derived = deriveRequestExecutionBudget(budget, budget.policy);
          const recovery = createBoundedSameTargetRecovery(budget, sameTargetKey, 7);
          expect(createBoundedSameTargetRecovery(derived, sameTargetKey, 7)).toBe(recovery);
          expect(recovery.reserve()).toEqual({ allowed: false, reason: "total-exhausted" });
          expect(createBoundedSameTargetRecovery(derived, "other|model", 7).reserve())
            .toEqual({ allowed: false, reason: "target-transition-exhausted" });
          expect(budget.reserveDispatch({ sendClass: "account-failover", targetKey: "other|model" }).allowed).toBe(false);
          expect(budget.claimPhysicalSend?.()).toBeUndefined();
          expect(budget.used).toBe(8);
          expect(rootSends()).toBe(8);
        }
      } finally {
        tracker.settle(undefined);
      }
      expect(ledger.snapshot("root", rootId)?.reserved).toBe(0);
      expect(ledger.snapshot("root", rootId)?.unresolved).toBe(expectedSends * 500);
    });
  }

  test.each([
    ["/v1/responses", 401, "refresh"], ["/v1/responses", 429, "quota"], ["/v1/responses", 503, "overload"],
    ["/v1/responses/compact", 401, "refresh"], ["/v1/responses/compact", 429, "quota"], ["/v1/responses/compact", 503, "overload"],
    ["/v1/responses/compact", 404, "routed handoff"],
    ["/v1/responses", 400, "opaque"], ["/v1/responses", 400, "effort"],
  ] as const)("configured recovery at %s retains the upstream %i when spend cannot fund it (%s)", async (path, status, repair) => {
    if (repair === "opaque") clearReasoningReplayCacheForTests();
    const rootSends = admitRoot(16);
    const ledger = createSpendReservationLedger({
      policy: { ...DEFAULT_SPEND_RESERVATION_POLICY, root: { maxTokens: 500 } },
    });
    const logCtx: RequestLogContext = { model: "", provider: "", spendPoolId: "openai",
      spendInputEstimateTokens: 100, spendOutputCeilingTokens: 400 };
    const tracker = createRequestSpendTracker(logCtx, rootId, ledger);
    logCtx.spendTracker = tracker;
    const sendBudget = createRequestExecutionBudget(undefined, undefined, tracker);
    const cfg = config({ secondAccount: status === 429 || status === 503 });
    cfg.accountPoolStrategy = "fill-first";
    cfg.providers.openai!.transientRetryOn5xx = { attempts: 4 };
    if (repair === "effort") cfg.providers.openai!.reasoningEfforts = ["medium", "high"];
    if (cfg.codexAccounts?.length === 2) writeStoredAccount({
      [OTHER_ACCOUNT_ID]: storedRecord({ accessToken: "other-access", refreshToken: "other-grant",
        generation: 1, chatgptAccountId: "acc-other" }),
    });
    const body = repair === "opaque" ? { error: { code: "invalid_encrypted_content", type: "invalid_request_error" } }
      : repair === "effort" ? { error: { type: "invalid_request_error", param: "reasoning_effort",
        message: "reasoning_effort high is not supported for this model" } }
      : { error: { message: "Original upstream refusal" } };
    const harness = installHarness({ responseForSend: (_authorization, n) => n === 1
      ? Response.json(body, { status, headers: { "retry-after": "600" } })
      : Response.json({ unexpected: n }) });
    const turn = request(path, { reasoning: repair === "effort" ? { effort: "high" } : undefined, input: repair === "opaque"
      ? [{ type: "reasoning", encrypted_content: "stale-blob", summary: [] }]
      : [{ role: "user", content: "compact this" }], headers: { "x-codex-parent-thread-id": rootId } });
    try {
      const response = path === "/v1/responses"
        ? await handleResponses(turn, cfg, logCtx, { sendBudget })
        : await handleResponsesCompact(turn, cfg, logCtx, undefined, undefined, { sendBudget });
      expect(harness.sends).toEqual(["Bearer rejected-access"]);
      expect(harness.refreshes).toEqual(status === 401 ? ["refresh-grant"] : []);
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual(body);
      expect(rootSends()).toBe(1);
      expect(sendBudget.used).toBe(1);
      expect(tracker.refusals).toBe(1);
    } finally {
      tracker.settle(undefined);
    }
    expect(ledger.snapshot("root", rootId)).toMatchObject({ reserved: 0, unresolved: 500 });
  });

  test("a configured Pool Combo target uses its prepaid first send and needs fresh spend for a retry", async () => {
    const rootSends = admitRoot(16);
    const ledger = createSpendReservationLedger({
      policy: { ...DEFAULT_SPEND_RESERVATION_POLICY, root: { maxTokens: 500 } },
    });
    const logCtx: RequestLogContext = { model: "", provider: "", spendInputEstimateTokens: 100, spendOutputCeilingTokens: 400 };
    const tracker = createRequestSpendTracker(logCtx, rootId, ledger);
    logCtx.spendTracker = tracker;
    const sendBudget = createRequestExecutionBudget(undefined, undefined, tracker);
    const cfg = recoveryComboConfig();
    cfg.providers.openai!.transientRetryOn5xx = { attempts: 4 };
    const body = { error: { type: "server_error", code: "server_is_overloaded", message: "First target overloaded" } };
    const harness = installHarness({ responseForSend: () => Response.json(body, { status: 503, headers: { "retry-after": "0" } }) });
    try {
      const response = await handleResponses(request("/v1/responses", { model: "combo/recovery",
        headers: { "x-codex-parent-thread-id": rootId } }), cfg, logCtx, { sendBudget });
      expect(harness.sends).toEqual(["Bearer rejected-access"]);
      expect(response.status).toBe(503);
      expect(await response.text()).toContain(body.error.message);
      expect(rootSends()).toBe(1);
      expect(sendBudget.used).toBe(1);
    } finally {
      tracker.settle(undefined);
    }
    expect(ledger.snapshot("root", rootId)).toMatchObject({ reserved: 0, unresolved: 500 });
  });

  test("a failed legacy account permit releases its request reservation without claiming a root send", async () => {
    const rootSends = admitRoot(2);
    writeWorkAndOtherAccounts();
    const cfg = config({ secondAccount: true });
    cfg.accountPoolStrategy = "fill-first";
    const originalBody = { error: { code: "usage_limit_reached", message: "fixture account quota" } };
    const harness = installHarness({ responseForSend: () => Response.json(originalBody, { status: 429 }) });
    const budget = createRequestExecutionBudget();
    const reserve = budget.reserveDispatch.bind(budget);
    budget.reserveDispatch = intent => {
      const decision = reserve(intent);
      return decision.allowed && intent.sendClass === "account-failover"
        ? { ...decision, permit: { ...decision.permit, use: () => false } }
        : decision;
    };
    const response = await handleResponses(
      request("/v1/responses", { headers: { "x-codex-parent-thread-id": rootId } }),
      cfg,
      { model: "", provider: "" } as RequestLogContext,
      { sendBudget: budget },
    );

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual(originalBody);
    expect(harness.sends).toEqual(["Bearer rejected-access"]);
    expect(budget.used).toBe(1);
    expect(rootSends()).toBe(1);
  });
});

describe("stored pool 401 replay then encrypted combo recovery", () => {
  const assignment = "RECOVERED-POOL-PLAINTEXT-SENTINEL";

  async function postEncryptedCombo(
    cfg: OcxConfig,
    headers: Headers,
    abortSignal?: AbortSignal,
    logCtx: RequestLogContext = { model: "", provider: "" } as RequestLogContext,
  ): Promise<Response> {
    return handleResponses(
      request("/v1/responses", {
        model: "combo/recovery",
        headers,
        input: encryptedInput(),
      }),
      cfg,
      logCtx,
      abortSignal ? { abortSignal } : {},
    );
  }

  test("refreshes once, recovers once with the caller bearer, and backups plaintext without storing it", async () => {
    writeWorkAndOtherAccounts();
    const headers = codexHeaders();
    const cfg = encryptedRecoveryComboConfig({ extraCanonical: true });
    const harness = installHarness({
      responseForSend: (authorization, _sendNumber, url) => {
        if (url.hostname === "backup.example") {
          return Response.json({ id: "resp_backup", object: "response", status: "completed", output: [] });
        }
        return storedReplay401(authorization, url);
      },
    });

    const response = await postEncryptedCombo(cfg, headers);
    await runPendingResponseStatePersistForTests();
    const payload = await response.clone().json() as { id?: string };

    expect(response.status).toBe(200);
    expect(typeof payload.id).toBe("string");
    expect(harness.refreshes).toEqual(["refresh-grant"]);
    expect(harness.sends.filter(send => send === "Bearer rejected-access" || send === "Bearer refreshed-access"))
      .toEqual(["Bearer rejected-access", "Bearer refreshed-access"]);
    expect(harness.sends).not.toContain("Bearer other-access");
    expect(harness.recoveryAuths).toEqual([headers.get("authorization")]);
    expect(harness.backupAuths).toEqual(["Bearer backup-test-key"]);
    expect(harness.backupBodies).toHaveLength(1);
    expect(harness.backupBodies[0]).toContain(assignment);
    expect(harness.backupBodies[0]).not.toContain(FERNET_TASK);
    expect(harness.canonicalAliasSends).toBe(0);
    expect(responseContinuationRetainedStoreSnapshot().count).toBe(0);
    const snapshotPath = join(home, "responses-state.json");
    const snapshot = existsSync(snapshotPath) ? readFileSync(snapshotPath, "utf8") : "";
    expect(snapshot).not.toContain(assignment);
    expect(snapshot).not.toContain(payload.id!);
  });

  test("skips another canonical alias before the independently routed backup", async () => {
    writeWorkAndOtherAccounts();
    const headers = codexHeaders();
    const cfg = encryptedRecoveryComboConfig({ extraCanonical: true });
    const harness = installHarness({
      responseForSend: (authorization, _sendNumber, url) => {
        if (url.hostname === "backup.example") {
          return Response.json({ id: "resp_backup", object: "response", status: "completed", output: [] });
        }
        return storedReplay401(authorization, url);
      },
    });

    const response = await postEncryptedCombo(cfg, headers);
    expect(response.status).toBe(200);
    expect(harness.canonicalAliasSends).toBe(0);
    expect(harness.sends).not.toContain("Bearer other-access");
    expect(harness.backupBodies).toHaveLength(1);
    expect(harness.backupBodies[0]).toContain(assignment);
  });

  test("abort during recovery returns 499 without backup, other-account spend, or cache", async () => {
    writeWorkAndOtherAccounts();
    const headers = codexHeaders();
    const cfg = encryptedRecoveryComboConfig({ extraCanonical: true });
    const controller = new AbortController();
    let markRecoveryStarted: (() => void) | undefined;
    const recoveryStarted = new Promise<void>((resolve) => {
      markRecoveryStarted = resolve;
    });
    const harness = installHarness({
      responseForSend: (authorization, _sendNumber, url) => storedReplay401(authorization, url),
      recovery: (_authorization, init) => {
        markRecoveryStarted?.();
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          const rejectAbort = () => reject(signal?.reason ?? new DOMException("aborted", "AbortError"));
          if (signal?.aborted) rejectAbort();
          else signal?.addEventListener("abort", rejectAbort, { once: true });
        });
      },
    });

    const pending = postEncryptedCombo(cfg, headers, controller.signal);
    await recoveryStarted;
    controller.abort(new DOMException("client disconnected", "AbortError"));
    const response = await pending;
    await runPendingResponseStatePersistForTests();
    const payload = await response.json() as { error?: { code?: string } };

    expect(response.status).toBe(499);
    expect(payload).toMatchObject({ error: { code: "client_cancelled" } });
    expect(harness.backupAuths).toEqual([]);
    expect(harness.sends).not.toContain("Bearer other-access");
    expect(harness.canonicalAliasSends).toBe(0);
    expect(agentTaskRecoveryCacheSnapshotForTests()).toEqual({ entries: 0, bytes: 0 });
    expect(responseContinuationRetainedStoreSnapshot().count).toBe(0);
  });

  test("recovery failure keeps the replay 401 and does not send backup", async () => {
    writeWorkAndOtherAccounts();
    const headers = codexHeaders();
    const cfg = encryptedRecoveryComboConfig({ extraCanonical: true });
    const harness = installHarness({
      responseForSend: (authorization, _sendNumber, url) => storedReplay401(authorization, url),
      recovery: () => new Response("not-sse", { status: 500 }),
    });

    const response = await postEncryptedCombo(cfg, headers);
    expect(response.status).toBe(401);
    expect(harness.recoveryAuths).toHaveLength(1);
    expect(harness.backupAuths).toEqual([]);
    expect(harness.sends).toEqual(["Bearer rejected-access", "Bearer refreshed-access"]);
    expect(harness.canonicalAliasSends).toBe(0);
  });

  test("no independently routed target retains the replay 401 without recovery", async () => {
    writeWorkAndOtherAccounts();
    const headers = codexHeaders();
    const cfg = encryptedRecoveryComboConfig({ extraCanonical: true, includeBackup: false });
    const harness = installHarness({
      responseForSend: (authorization, _sendNumber, url) => storedReplay401(authorization, url),
    });

    const response = await postEncryptedCombo(cfg, headers);
    expect(response.status).toBe(401);
    expect(harness.recoveryAuths).toEqual([]);
    expect(harness.backupAuths).toEqual([]);
    expect(harness.sends).toEqual(["Bearer rejected-access", "Bearer refreshed-access"]);
    expect(harness.canonicalAliasSends).toBe(0);
  });

  test("a hop-class backup failure cannot reopen later combo or native hops", async () => {
    writeWorkAndOtherAccounts();
    const headers = codexHeaders();
    const cfg = encryptedRecoveryComboConfig({ extraCanonical: true, extraSpare: true });
    const logCtx = { model: "", provider: "" } as RequestLogContext;
    const harness = installHarness({
      responseForSend: (authorization, _sendNumber, url) => {
        if (url.hostname === "backup.example") {
          return Response.json({ error: { message: "backup overloaded" } }, { status: 503 });
        }
        return storedReplay401(authorization, url);
      },
    });

    const response = await postEncryptedCombo(cfg, headers, undefined, logCtx);
    expect(response.status).toBe(503);
    expect(harness.recoveryAuths).toHaveLength(1);
    expect(harness.sends.filter(send => send === "Bearer rejected-access" || send === "Bearer refreshed-access"))
      .toEqual(["Bearer rejected-access", "Bearer refreshed-access"]);
    expect(harness.sends).not.toContain("Bearer other-access");
    expect(harness.canonicalAliasSends).toBe(0);
    expect(harness.backupAuths).toContain("Bearer backup-test-key");
    expect(harness.backupAuths).not.toContain("Bearer spare-test-key");
    expect((logCtx.attempts ?? []).filter(attempt => attempt.provider === "backup")).toHaveLength(1);
    expect((logCtx.attempts ?? []).some(attempt => attempt.provider === "spare")).toBe(false);
    expect((logCtx.attempts ?? []).filter(attempt => attempt.provider === "chatgpt")).toHaveLength(0);
  });

  test.each(["cyber_policy", "invalid_request_error"])("encrypted replay %s remains a terminal 400 without recovery or backup", async (code) => {
    writeWorkAndOtherAccounts();
    const headers = codexHeaders();
    const cfg = encryptedRecoveryComboConfig({ extraCanonical: true });
    const harness = installHarness({
      responseForSend: (authorization, _sendNumber, url) => {
        if (url.hostname === "backup.example") {
          return Response.json({ id: "must-not-run", object: "response", status: "completed", output: [] });
        }
        if (authorization === "Bearer rejected-access") {
          return Response.json({ error: { message: "rejected bearer" } }, { status: 401 });
        }
        if (authorization === "Bearer refreshed-access") {
          return Response.json({
            error: { type: code, code, message: "blocked" },
          }, { status: 400 });
        }
        return storedReplay401(authorization, url);
      },
    });

    const response = await postEncryptedCombo(cfg, headers);
    expect(response.status).toBe(400);
    expect(harness.recoveryAuths).toEqual([]);
    expect(harness.backupAuths).toEqual([]);
    expect(harness.sends).toEqual(["Bearer rejected-access", "Bearer refreshed-access"]);
    expect(harness.canonicalAliasSends).toBe(0);
  });
});
