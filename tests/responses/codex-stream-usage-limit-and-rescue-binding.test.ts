import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { recognizedUpstreamError } from "../../src/lib/recognized-upstream-error";
import { httpStatusFromTerminalError } from "../../src/lib/errors";
import { captureUpstreamTerminalDiagnostics, noteRelaySyntheticTail } from "../../src/server/request-log-terminal-status";
import { reduceBareUpstreamEvidence } from "../../src/server/bare-upstream-error";
import { bindCodexRescuingAccount, codexForwardTerminalOutcomeRecorder } from "../../src/server/responses/core-codex-account";
import { handleResponses } from "../../src/server/responses";
import { handleResponsesCompact } from "../../src/server/responses/compact";
import {
  clearCodexUpstreamHealth,
  clearThreadAccountMap,
  getCodexAccountCooldownUntil,
  getCodexQuotaHealthSnapshot,
} from "../../src/codex/routing";
import { clearPoolRotationState } from "../../src/codex/pool-rotation";
import { clearAccountQuota, updateAccountQuota } from "../../src/codex/quota";
import { captureConfigGeneration } from "../../src/lib/state-store-sweeper";
import {
  bindThreadAffinity,
  deleteThreadAffinity,
  getThreadAffinity,
} from "../../src/codex/routing/thread-affinity";
import { readCodexAccountRecord, saveCodexAccountCredential } from "../../src/codex/account-store";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { clearResponseStateForTests } from "../../src/responses/state";
import type { OcxConfig } from "../../src/types";
import type { RequestLogContext } from "../../src/server/request-log";
import { codexPoolAffinityKey, type CodexAuthContext } from "../../src/codex/auth-context";
import { REQUEST_OWNED_AFFINITY_KEY_PREFIX } from "../../src/codex/request-owned-affinity-key";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";

function makeJwt(accountId: string, email: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    email,
    exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_plan_type: "plus" },
  })).toString("base64url");
  return `${header}.${payload}.sig`;
}

describe("Commit 2A: Codex stream usage_limit_reached / usage_limit_exceeded", () => {
  test("recognizedUpstreamError maps exact usage_limit_reached and usage_limit_exceeded to 429", () => {
    expect(recognizedUpstreamError({ code: "usage_limit_reached" })).toEqual({
      type: "rate_limit_error",
      code: "usage_limit_reached",
      httpStatus: 429,
    });
    expect(recognizedUpstreamError({ code: "usage_limit_exceeded" })).toEqual({
      type: "rate_limit_error",
      code: "usage_limit_exceeded",
      httpStatus: 429,
    });
    expect(recognizedUpstreamError({ type: "usage_limit_reached" })).toEqual({
      type: "rate_limit_error",
      code: "usage_limit_reached",
      httpStatus: 429,
    });
    expect(recognizedUpstreamError({ type: "usage_limit_exceeded" })).toEqual({
      type: "rate_limit_error",
      code: "usage_limit_exceeded",
      httpStatus: 429,
    });
    expect(recognizedUpstreamError({ code: "custom_unknown", type: "usage_limit_reached" })).toBeUndefined();
  });

  test("httpStatusFromTerminalError maps exact usage_limit_reached and usage_limit_exceeded to 429", () => {
    expect(httpStatusFromTerminalError({ code: "usage_limit_reached", message: "The usage limit has been reached" })).toBe(429);
    expect(httpStatusFromTerminalError({ code: "usage_limit_exceeded", message: "Usage limit exceeded" })).toBe(429);
    expect(httpStatusFromTerminalError({ type: "usage_limit_reached", message: "Limit hit" })).toBe(429);
    expect(httpStatusFromTerminalError({ type: "usage_limit_exceeded", message: "Limit hit" })).toBe(429);
    expect(httpStatusFromTerminalError({ code: "other_unknown", type: "usage_limit_reached", message: "Opaque error" })).toBe(502);
  });

  test("captureUpstreamTerminalDiagnostics captures 429 and resets_at on response.failed, response.incomplete, and bare error", () => {
    const resetSec = Math.floor(Date.now() / 1000) + 600;

    const failedLog: RequestLogContext = { model: "gpt-5.3-codex", provider: "openai" };
    captureUpstreamTerminalDiagnostics(failedLog, {
      type: "response.failed",
      response: {
        error: {
          type: "usage_limit_reached",
          code: "usage_limit_reached",
          message: "You have hit your usage limit",
          resets_at: resetSec,
        },
      },
    });
    expect(failedLog.terminalHttpStatus).toBe(429);
    expect((failedLog as { terminalResetAt?: number }).terminalResetAt).toBe(resetSec);

    const incompleteLog: RequestLogContext = { model: "gpt-5.3-codex", provider: "openai" };
    captureUpstreamTerminalDiagnostics(incompleteLog, {
      type: "response.incomplete",
      response: {
        incomplete_details: {
          reason: "usage_limit_exceeded",
          resets_at: resetSec,
        },
      },
    });
    expect(incompleteLog.terminalHttpStatus).toBe(429);
    expect((incompleteLog as { terminalResetAt?: number }).terminalResetAt).toBe(resetSec);

    const bareLog: RequestLogContext = { model: "gpt-5.3-codex", provider: "openai" };
    captureUpstreamTerminalDiagnostics(bareLog, {
      type: "error",
      error: {
        code: "usage_limit_exceeded",
        message: "Usage limit exceeded",
        resets_at: resetSec,
      },
    }, true);
    expect(bareLog.terminalHttpStatus).toBe(429);
    expect((bareLog as { terminalResetAt?: number }).terminalResetAt).toBe(resetSec);

    // Relay synthetic response.failed tail after a bare error must preserve terminalResetAt.
    const barePayload = {
      type: "error",
      error: {
        code: "usage_limit_exceeded",
        message: "Usage limit exceeded",
        resets_at: resetSec,
      },
    };
    const tailLog: RequestLogContext = { model: "gpt-5.3-codex", provider: "openai" };
    captureUpstreamTerminalDiagnostics(tailLog, barePayload, true);
    const evidence = reduceBareUpstreamEvidence(undefined, barePayload);
    expect(evidence?.verdict).toBeDefined();
    const syntheticTail = {
      type: "response.failed",
      response: {
        status: "failed",
        error: {
          type: "rate_limit_error",
          code: "usage_limit_exceeded",
          message: "Usage limit exceeded",
        },
      },
    };
    noteRelaySyntheticTail(tailLog, JSON.stringify(syntheticTail), evidence?.verdict);
    captureUpstreamTerminalDiagnostics(tailLog, syntheticTail, true);
    expect(tailLog.terminalHttpStatus).toBe(429);
    expect(tailLog.terminalResetAt).toBe(resetSec);

    // response.incomplete with an explicit unknown code paired with a quota type must not falsely map to 429.
    const unknownCodeIncompleteLog: RequestLogContext = { model: "gpt-5.3-codex", provider: "openai" };
    captureUpstreamTerminalDiagnostics(unknownCodeIncompleteLog, {
      type: "response.incomplete",
      response: {
        error: {
          code: "custom_unknown",
          type: "usage_limit_reached",
          message: "Opaque error",
        },
      },
    });
    expect(unknownCodeIncompleteLog.terminalHttpStatus).toBeUndefined();
  });
});

describe("Commit 2: Codex stream usage limit cooling + rescuing account binding", () => {
  let homeDir: string;
  let prevHome: string | undefined;
  let prevCodexHome: string | undefined;
  let releaseSpend: (() => void) | undefined;
  let config: OcxConfig;
  let accA: NonNullable<ReturnType<typeof readCodexAccountRecord>>;
  let accB: NonNullable<ReturnType<typeof readCodexAccountRecord>>;
  let accC: NonNullable<ReturnType<typeof readCodexAccountRecord>>;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "ocx-wp4-c2-"));
    prevHome = process.env.OPENCODEX_HOME;
    prevCodexHome = process.env.CODEX_HOME;
    process.env.OPENCODEX_HOME = process.env.CODEX_HOME = homeDir;
    clearThreadAccountMap();
    clearCodexUpstreamHealth();
    clearAccountQuota();
    clearPoolRotationState();
    saveCodexAccountCredential("acc-a", {
      accessToken: makeJwt("ws-a", "a@example.test"),
      refreshToken: "rt-a",
      expiresAt: Date.now() + 3_600_000,
      chatgptAccountId: "ws-a",
      email: "a@example.test",
      planType: "plus",
    });
    saveCodexAccountCredential("acc-b", {
      accessToken: makeJwt("ws-b", "b@example.test"),
      refreshToken: "rt-b",
      expiresAt: Date.now() + 3_600_000,
      chatgptAccountId: "ws-b",
      email: "b@example.test",
      planType: "plus",
    });
    saveCodexAccountCredential("acc-c", {
      accessToken: makeJwt("ws-c", "c@example.test"),
      refreshToken: "rt-c",
      expiresAt: Date.now() + 3_600_000,
      chatgptAccountId: "ws-c",
      email: "c@example.test",
      planType: "plus",
    });
    updateAccountQuota("acc-a", 10);
    updateAccountQuota("acc-b", 10);
    updateAccountQuota("acc-c", 10);
    accA = readCodexAccountRecord("acc-a")!;
    accB = readCodexAccountRecord("acc-b")!;
    accC = readCodexAccountRecord("acc-c")!;
    bindStoredCodexPoolRoutingForTests();
    releaseSpend = acquireOwnedSpendHome();

    config = {
      port: 0,
      defaultProvider: "openai",
      activeCodexAccountId: "acc-a",
      autoSwitchThreshold: 80,
      upstreamFailoverThreshold: 3,
      codexPool: {
        strategy: "round-robin",
        poolOnly: true,
      },
      providers: {
        openai: {
          adapter: "openai-responses",
          authMode: "forward",
          codexAccountMode: "pool",
          upstreamWebsocket: false,
          baseUrl: "https://chatgpt.com/backend-api/codex",
          models: ["gpt-5.3-codex"],
        },
      },
      codexAccounts: [
        { id: "acc-a", email: "a@example.test", isMain: false },
        { id: "acc-b", email: "b@example.test", isMain: false },
        { id: "acc-c", email: "c@example.test", isMain: false },
      ],
    };
  });

  afterEach(() => {
    releaseSpend?.();
    releaseSpend = undefined;
    clearResponseStateForTests();
    clearThreadAccountMap();
    clearCodexUpstreamHealth();
    clearAccountQuota();
    clearPoolRotationState();
    if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = prevHome;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    rmSync(homeDir, { recursive: true, force: true });
  });

  test("codexForwardTerminalOutcomeRecorder cools account with resets_at on mid-stream usage_limit_reached", () => {
    const resetSec = Math.floor(Date.now() / 1000) + 300;
    const logCtx: RequestLogContext = { model: "gpt-5.3-codex", provider: "openai" };
    captureUpstreamTerminalDiagnostics(logCtx, {
      type: "response.failed",
      response: {
        error: { code: "usage_limit_reached", message: "You hit your limit", resets_at: resetSec },
      },
    });
    const authCtx: CodexAuthContext = {
      kind: "pool",
      accountId: "acc-a",
      writerGeneration: captureConfigGeneration(),
      generation: accA.generation,
      accessToken: accA.credential.accessToken,
      chatgptAccountId: "ws-a",
      affinityKey: "thread-stream-limit",
      quotaScope: "shared",
    };
    bindThreadAffinity("thread-stream-limit", "acc-a", Date.now(), "shared");
    const recorder = codexForwardTerminalOutcomeRecorder(config, authCtx, config.providers.openai!, "gpt-5.3-codex", logCtx);
    expect(recorder).toBeDefined();
    recorder!("failed");

    const snap = getCodexQuotaHealthSnapshot("acc-a", "shared");
    expect(snap?.cooldownUntil).toBeGreaterThan(Date.now());
    expect(snap?.cooldownSource).toBe("reset-derived");
    expect(getThreadAffinity("thread-stream-limit", "shared")).toBeUndefined();
  });

  test("mid-stream usage_limit_reached in handleResponses never resends after stream start and cools the account for next turn", async () => {
    const resetSec = Math.floor(Date.now() / 1000) + 300;
    const seenWorkspaces: string[] = [];
    let callNum = 0;
    config.providers.openai!.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      callNum++;
      const ws = new Headers(init?.headers).get("chatgpt-account-id") ?? "";
      seenWorkspaces.push(ws);
      if (callNum === 1) {
        const sse = [
          `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_1", status: "in_progress" } })}\n\n`,
          `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "partial" })}\n\n`,
          `event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { id: "resp_1", status: "failed", error: { code: "usage_limit_reached", message: "The usage limit has been reached", resets_at: resetSec } } })}\n\n`,
        ].join("");
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      const okSse = [
        `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_2", status: "in_progress" } })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_2", status: "completed", output: [] } })}\n\n`,
      ].join("");
      return new Response(okSse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    let resolveTerminal!: () => void;
    const terminalDone = new Promise<void>(resolve => { resolveTerminal = resolve; });
    const headers1 = new Headers({ "content-type": "application/json", "session-id": "sess-stream-limit", "thread-id": "thr-stream-limit" });
    const req1 = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: headers1,
      body: JSON.stringify({ model: "gpt-5.3-codex", input: "hi", stream: true }),
    });
    const res1 = await handleResponses(req1, config, { model: "", provider: "" }, {
      onNativePassthroughTerminal: () => resolveTerminal(),
    });
    expect(res1.status).toBe(200);
    const body1 = await res1.text();
    await terminalDone;
    expect(body1).toContain("usage_limit_reached");
    // Invariant: NEVER resend after output/stream started!
    expect(seenWorkspaces).toEqual(["ws-a"]);
    const snap = getCodexQuotaHealthSnapshot("acc-a", "shared");
    expect(snap?.cooldownUntil).toBeGreaterThan(Date.now());
    expect(snap?.cooldownSource).toBe("reset-derived");

    // Next turn automatically routes to a healthy sibling instead of failing 3x on accA!
    const req2 = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "session-id": "sess-stream-limit", "thread-id": "thr-stream-limit" },
      body: JSON.stringify({ model: "gpt-5.3-codex", input: "try again", stream: true }),
    });
    const res2 = await handleResponses(req2, config, { model: "", provider: "" });
    expect(res2.status).toBe(200);
    await res2.text();
    expect(seenWorkspaces).toHaveLength(2);
    expect(seenWorkspaces[1]).not.toBe("ws-a");
  });

  test("bindCodexRescuingAccount enforces stored-only, 429/402-only, scope-matching, and never-overwrite invariants", () => {
    const writerGeneration = captureConfigGeneration();
    const firstCtx: CodexAuthContext = {
      kind: "pool",
      accountId: "acc-a",
      writerGeneration,
      generation: accA.generation,
      accessToken: accA.credential.accessToken,
      chatgptAccountId: "ws-a",
      affinityKey: "thread-rescue",
      quotaScope: "shared",
    };
    const retryPoolCtx: CodexAuthContext = {
      kind: "pool",
      accountId: "acc-b",
      writerGeneration,
      generation: accB.generation,
      accessToken: accB.credential.accessToken,
      chatgptAccountId: "ws-b",
      affinityKey: "thread-rescue",
      quotaScope: "shared",
    };

    // 1. Non-429/402 (e.g. 503, 400) does NOT bind
    bindCodexRescuingAccount({ firstAuthCtx: firstCtx, retryAuthCtx: retryPoolCtx, outcomeStatus: 503, succeeded: true, modelId: "gpt-5.3-codex" });
    expect(getThreadAffinity("thread-rescue", "shared")).toBeUndefined();
    bindCodexRescuingAccount({ firstAuthCtx: firstCtx, retryAuthCtx: retryPoolCtx, outcomeStatus: 400, succeeded: true, modelId: "gpt-5.3-codex" });
    expect(getThreadAffinity("thread-rescue", "shared")).toBeUndefined();

    // 2. Failed move does NOT bind
    bindCodexRescuingAccount({ firstAuthCtx: firstCtx, retryAuthCtx: retryPoolCtx, outcomeStatus: 429, succeeded: false, modelId: "gpt-5.3-codex" });
    expect(getThreadAffinity("thread-rescue", "shared")).toBeUndefined();

    // 3. Caller-owned main (non-stored) does NOT bind
    const callerMainCtx: CodexAuthContext = { kind: "main", accountId: null, affinityKey: "thread-rescue" };
    bindCodexRescuingAccount({ firstAuthCtx: firstCtx, retryAuthCtx: callerMainCtx, outcomeStatus: 429, succeeded: true, modelId: "gpt-5.3-codex" });
    expect(getThreadAffinity("thread-rescue", "shared")).toBeUndefined();

    // 4. Request-owned affinity key does NOT bind
    const reqOwnedKey = `${REQUEST_OWNED_AFFINITY_KEY_PREFIX}thread-rescue`;
    bindCodexRescuingAccount({
      firstAuthCtx: { ...firstCtx, affinityKey: reqOwnedKey },
      retryAuthCtx: { ...retryPoolCtx, affinityKey: reqOwnedKey },
      outcomeStatus: 429,
      succeeded: true,
      modelId: "gpt-5.3-codex",
    });
    expect(getThreadAffinity(reqOwnedKey, "shared")).toBeUndefined();

    // 5. Mismatched quota scope (including defined firstScope vs undefined retryScope) does NOT bind
    bindCodexRescuingAccount({
      firstAuthCtx: { ...firstCtx, quotaScope: "shared" },
      retryAuthCtx: { ...retryPoolCtx, quotaScope: "spark" },
      outcomeStatus: 429,
      succeeded: true,
      modelId: "gpt-5.3-codex",
    });
    expect(getThreadAffinity("thread-rescue", "shared")).toBeUndefined();
    expect(getThreadAffinity("thread-rescue", "spark")).toBeUndefined();

    bindCodexRescuingAccount({
      firstAuthCtx: { ...firstCtx, quotaScope: "spark" },
      retryAuthCtx: { ...retryPoolCtx, quotaScope: undefined },
      outcomeStatus: 429,
      succeeded: true,
    });
    expect(getThreadAffinity("thread-rescue", undefined)).toBeUndefined();
    expect(getThreadAffinity("thread-rescue", "spark")).toBeUndefined();

    // 6. Successful 429 move binds rescuing stored account in matching scope
    bindCodexRescuingAccount({ firstAuthCtx: firstCtx, retryAuthCtx: retryPoolCtx, outcomeStatus: 429, succeeded: true, modelId: "gpt-5.3-codex" });
    expect(getThreadAffinity("thread-rescue", "shared")?.accountId).toBe("acc-b");

    // 7. NEVER overwrites an existing live binding
    const retryPoolC: CodexAuthContext = {
      kind: "pool",
      accountId: "acc-c",
      writerGeneration,
      generation: accC.generation,
      accessToken: accC.credential.accessToken,
      chatgptAccountId: "ws-c",
      affinityKey: "thread-rescue",
      quotaScope: "shared",
    };
    bindCodexRescuingAccount({ firstAuthCtx: firstCtx, retryAuthCtx: retryPoolC, outcomeStatus: 402, succeeded: true, modelId: "gpt-5.3-codex" });
    expect(getThreadAffinity("thread-rescue", "shared")?.accountId).toBe("acc-b");

    // 8. After clearing, 402 move binds
    deleteThreadAffinity("thread-rescue", "shared");
    bindCodexRescuingAccount({ firstAuthCtx: firstCtx, retryAuthCtx: retryPoolC, outcomeStatus: 402, succeeded: true, modelId: "gpt-5.3-codex" });
    expect(getThreadAffinity("thread-rescue", "shared")?.accountId).toBe("acc-c");
  });

  test("handleResponses keeps rescuing account bound across turns after 429 move", async () => {
    const seenWorkspaces: string[] = [];
    let callNum = 0;
    config.providers.openai!.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      callNum++;
      const ws = new Headers(init?.headers).get("chatgpt-account-id") ?? "";
      seenWorkspaces.push(ws);
      if (callNum === 1) {
        return Response.json(
          { error: { type: "usage_limit_reached", code: "usage_limit_reached", message: "Limit hit" } },
          { status: 429, headers: { "retry-after": "120" } },
        );
      }
      const okSse = [
        `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: `resp_${callNum}`, status: "in_progress" } })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: `resp_${callNum}`, status: "completed", output: [] } })}\n\n`,
      ].join("");
      return new Response(okSse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const convHeaders = new Headers({ "content-type": "application/json", "session-id": "sess-keep-rescuer", "thread-id": "thr-keep-rescuer" });
    const res1 = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: convHeaders,
      body: JSON.stringify({ model: "gpt-5.3-codex", input: "turn 1", stream: true }),
    }), config, { model: "", provider: "" });
    expect(res1.status).toBe(200);
    await res1.text();
    expect(seenWorkspaces).toHaveLength(2);
    expect(seenWorkspaces[0]).toBe("ws-a");
    const rescuerWs = seenWorkspaces[1]!;
    expect(rescuerWs).not.toBe("ws-a");
    const rescuerId = rescuerWs === "ws-b" ? "acc-b" : "acc-c";
    const convKey = codexPoolAffinityKey(convHeaders)!;
    expect(convKey).toBeDefined();
    expect(getThreadAffinity(convKey, "shared")?.accountId).toBe(rescuerId);

    // An unrelated conversation advances round-robin onto the other sibling.
    const otherRes = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", "session-id": "sess-other", "thread-id": "thr-other" },
      body: JSON.stringify({ model: "gpt-5.3-codex", input: "other", stream: true }),
    }), config, { model: "", provider: "" });
    expect(otherRes.status).toBe(200);
    await otherRes.text();

    // Turn 2 of the rescued conversation stays pinned to the rescuing account!
    const res2 = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: convHeaders,
      body: JSON.stringify({ model: "gpt-5.3-codex", input: "turn 2", stream: true }),
    }), config, { model: "", provider: "" });
    expect(res2.status).toBe(200);
    await res2.text();
    expect(seenWorkspaces).toHaveLength(4);
    expect(seenWorkspaces[3]).toBe(rescuerWs);
  });

  test("handleCompact binds rescuing stored account after 429 move without overwriting existing binding", async () => {
    const seenWorkspaces: string[] = [];
    let callNum = 0;
    config.providers.openai!.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      callNum++;
      const ws = new Headers(init?.headers).get("chatgpt-account-id") ?? "";
      seenWorkspaces.push(ws);
      if (callNum === 1) {
        return Response.json(
          { error: { type: "usage_limit_reached", code: "usage_limit_reached", message: "Limit hit" } },
          { status: 429, headers: { "retry-after": "120" } },
        );
      }
      return Response.json({ output: [{ type: "compaction", encrypted_content: "enc-ok" }] }, { status: 200 });
    }) as typeof fetch;

    const compactHeaders = new Headers({
      "content-type": "application/json",
      "session-id": "sess-compact-rescue",
      "thread-id": "thr-compact-rescue",
    });
    const res = await handleResponsesCompact(new Request("http://localhost/v1/responses/compact", {
      method: "POST",
      headers: compactHeaders,
      body: JSON.stringify({ model: "gpt-5.3-codex", input: [{ role: "user", content: "hi" }] }),
    }), config, { model: "", provider: "" });
    expect(res.status).toBe(200);
    await res.text();
    expect(seenWorkspaces).toHaveLength(2);
    expect(seenWorkspaces[0]).toBe("ws-a");
    const rescuerWs = seenWorkspaces[1]!;
    const expectedRescuerId = rescuerWs === "ws-b" ? "acc-b" : "acc-c";
    const expectedKey = codexPoolAffinityKey(compactHeaders)!;
    expect(getThreadAffinity(expectedKey, "shared")?.accountId).toBe(expectedRescuerId);
  });
});
