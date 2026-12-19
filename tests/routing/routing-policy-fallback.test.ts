import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";

import { formatErrorResponse } from "../../src/bridge";
import { jsonContextOverflowResponse } from "../../src/server/responses/context-overflow";
import { isProxyError } from "../../src/lib/client-error-body";
import { finalizeAccountLease } from "../../src/server/responses/core-lifetime";
import { MandatoryToolChoiceUnavailableError, PolicyCandidateUnavailableError, policyCandidateRefusalResponse } from "../../src/server/responses/policy-request-scope";
import { RequestPacingQueueOverloadError } from "../../src/providers/request-pacing";
import { fetchWithTransientRetry, isNonReplayableResponse, markResponseNonReplayable } from "../../src/lib/upstream-retry";
import { shouldRetryCodexPoolAccountQuota } from "../../src/server/responses/core-codex-account";
import type { OcxConfig } from "../../src/types";
import { addFinalRequestLog, applyResponseLogMetadata, beginRequestAttempt, noteAttemptSend, type RequestLogContext } from "../../src/server/request-log";
import { readUsageEntries } from "../../src/usage/log";
import type { RouteDecisionTraceV1 } from "../../src/routing/trace";
import { clearFallbackEventsForTests, recentFallbackEvents } from "../../src/routing/fallback-policy";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import { parseSyntheticRowId } from "../../src/server/fast-row";
import { boundEntryIdForLane, clearProviderCacheAffinityForTests, recordProviderCacheAffinity } from "../../src/providers/cache-affinity";
import { finalizeProviderCacheAffinity } from "../../src/server/request-log-cache-affinity";
import { currentCacheAffinityIdentity } from "../../src/providers/cache-affinity-identity";
import { routedProviderConfig } from "../../src/providers/routed-config";
import { stampApiKeyAccountLabel } from "../../src/providers/label";
import { saveConfig } from "../../src/config";
import {
  handleResponsesWithPolicyFallback,
  rankPolicyFallbackCandidates,
  type PolicyFallbackDeps,
} from "../../src/server/responses/policy-fallback";
import { applyFinalRouteRequestNormalization } from "../../src/server/responses/core-normalize";
import { parseRequest } from "../../src/responses/parser";
import { routeModel } from "../../src/router";

function fixtureConfig(): OcxConfig {
  return {
    port: 0, defaultProvider: "provider-a",
    providers: Object.fromEntries(["a", "b", "c", "d"].map(id => [`provider-${id}`, {
      adapter: "openai-chat", baseUrl: `https://${id}.example/v1`, authMode: "key",
      apiKey: "fixture-key", models: [`model-${id}`],
    }])),
  } as OcxConfig;
}
function policyTrace(): RouteDecisionTraceV1 {
  return {
    version: 1,
    decisionId: "decision-1",
    createdAt: 1,
    requestedModel: "policy/daily",
    routeKind: "policy",
    profile: { id: "daily", revision: "rev-1" },
    requirements: [],
    candidates: [
      { provider: "provider-a", model: "model-a", eligible: true, exclusions: [], score: { total: 0.90, components: {} } },
      { provider: "provider-b", model: "model-b", eligible: true, exclusions: [], score: { total: 0.80, components: {} } },
      { provider: "provider-c", model: "model-c", eligible: true, exclusions: [], score: { total: 0.80, components: {} } },
      { provider: "provider-d", model: "model-d", eligible: false, exclusions: [{ code: "tools" }], score: { total: 1, components: {} } },
    ],
    selected: { candidateIndex: 0, provider: "provider-a", model: "model-a", reason: "highest-score" },
  };
}

function request(signal?: AbortSignal): Request {
  return new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "policy/daily", input: "hello", stream: false }),
    signal,
  });
}

function seedAttempt(logCtx: RequestLogContext, provider: string, model: string): void {
  if (logCtx.activeAttempt) return;
  const attempt = beginRequestAttempt((logCtx.attempts?.length ?? 0) + 1, provider, model, "test");
  (logCtx.attempts ??= []).push(attempt);
  logCtx.activeAttempt = attempt;
  logCtx.activeAttemptStartedAt = Date.now();
}

describe("policy candidate fallback", () => {
  let home: string;
  let previousHome: string | undefined;
  beforeEach(() => { previousHome = process.env.OPENCODEX_HOME; home = mkdtempSync(join(tmpdir(), "ocx-policy-fallback-")); process.env.OPENCODEX_HOME = home; });
  afterEach(() => { if (previousHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previousHome; removeTreeWithRetry(home); });
  test.each([401, 402, 403, 429, 503])("an inconclusive HTTP %d body never opens a policy hop", async status => {
    const payload = { padding: "x".repeat(70_000), error: { code: "upstream_response_refused" } };
    const original = Response.json(payload, { status });
    let sends = 0;
    const response = await handleResponsesWithPolicyFallback(request(), fixtureConfig(), {}, {}, {
      runCore: async (req, _config, context, options) => {
        options.onRequestBodyParsed?.(await req.json());
        context.routeDecision = policyTrace();
        return ++sends === 1 ? original : Response.json({ status: "completed" });
      },
    });
    expect(sends).toBe(1);
    expect(response).toBe(original);
    expect(await response.json()).toEqual(payload);
  });

  test.each(["long request id", "envelope limit", "over limit", "conflicting tail", "hostile diagnostic"] as const)(
    "exact effort fallback checks the complete bounded envelope: %s", async kind => {
      const error = { type: "invalid_request_error", param: "reasoning_effort", message: "Invalid reasoning effort." };
      let body = JSON.stringify({ request_id: "x".repeat(1100), error,
        ...(kind === "conflicting tail" ? { details: { param: "temperature", message: "Invalid temperature." } } : {}),
        ...(kind === "hostile diagnostic" ? { details: { message: "parameter" + " ".repeat(1100) + "!" } } : {}),
      });
      if (kind === "envelope limit" || kind === "over limit") body = body.padEnd(16_384 + (kind === "over limit" ? 1 : 0), " ");
      const shouldHop = kind === "long request id" || kind === "envelope limit";
      const seenModels: string[] = [];
      const response = await handleResponsesWithPolicyFallback(request(), fixtureConfig(), {}, {}, {
        runCore: async (req, _config, context, options) => {
          const parsed = await req.json();
          options.onRequestBodyParsed?.(parsed);
          context.routeDecision = policyTrace();
          seenModels.push(parsed.model);
          return seenModels.length === 1
            ? new Response(body, { status: 400, headers: { "content-type": "application/json" } })
            : Response.json({ status: "completed" });
        },
      });
      expect(body.length).toBeGreaterThan(1024);
      expect(seenModels).toEqual(shouldHop ? ["policy/daily", "provider-b/model-b"] : ["policy/daily"]);
      expect(response.status).toBe(shouldHop ? 200 : 400);
      if (shouldHop) expect(await response.json()).toEqual({ status: "completed" });
      else expect(await response.text()).toBe(body);
    },
  );
  test.each([401, 402, 429, "local"] as const)("synthetic failure attribution across candidates (%s)", async outcome => {
    clearProviderCacheAffinityForTests();
    const lane = "policy-terminal-source";
    const providerName = outcome === "local" ? "provider-a" : "provider-b";
    const config = fixtureConfig();
    config.providers[providerName]!.apiKeyPool = [{ id: "a", key: "fixture-key" }, { id: "b", key: "other-key" }];
    saveConfig(config);
    recordProviderCacheAffinity({ lane, providerName, entryId: "a", identity: currentCacheAffinityIdentity(providerName, config.providers[providerName], "a"), model: outcome === "local" ? "model-a" : "model-b", cacheWrite: 4000 });
    const log: RequestLogContext = { model: "model-a", provider: "provider-a", affinityLane: lane };
    const trace = policyTrace();
    trace.candidates[2]!.eligible = false;
    let calls = 0;
    const response = await handleResponsesWithPolicyFallback(request(), config, log, {}, {
      runCore: async (req, _config, context, options) => {
        options.onRequestBodyParsed?.(await req.json());
        context.routeDecision = trace;
        if (++calls === 1) {
          context.terminalSource = "synthetic";
          context.affinityProviderName = "provider-a";
          context.affinityKeyEntryId = "a";
          context.cacheAffinityApplicable = true;
          if (outcome === "local") stampApiKeyAccountLabel(context, "provider-a", routedProviderConfig("provider-a", config.providers["provider-a"]!));
          return Response.json({ error: { message: "local failure" } }, { status: outcome === "local" ? 429 : 503 });
        }
        if (outcome === "local") return policyCandidateRefusalResponse(new PolicyCandidateUnavailableError())!;
        seedAttempt(context, "provider-b", "model-b");
        noteAttemptSend(context.activeAttempt, undefined);
        context.affinityProviderName = "provider-b";
        context.affinityKeyEntryId = "a";
        context.cacheAffinityApplicable = true;
        stampApiKeyAccountLabel(context, "provider-b", routedProviderConfig("provider-b", config.providers["provider-b"]!));
        return Response.json({ error: { message: "upstream refusal" } }, { status: outcome });
      },
    });
    expect(calls).toBe(2);
    expect(response.status).toBe(outcome === "local" ? 429 : outcome);
    expect(log.terminalSource).toBe(outcome === "local" ? "synthetic" : undefined);
    finalizeProviderCacheAffinity(log, response.status, undefined);
    expect(boundEntryIdForLane(lane)).toBe(outcome === "local" ? "a" : undefined);
    clearProviderCacheAffinityForTests();
  });
  test.each([false, true])("upstream failure body settles when the next policy hop is refused=%s", async denied => {
    const config = fixtureConfig();
    if (denied) config.fallback = { routes: { "policy/daily": { provider: false } } };
    let calls = 0, released = 0;
    const original = finalizeAccountLease(formatErrorResponse(503, "upstream_error", "synthetic failure"), () => { released++; });
    const success = Response.json({ status: "completed" });
    const response = await handleResponsesWithPolicyFallback(request(), config, {}, {}, {
      runCore: async (req, _config, context, options) => {
        calls++;
        options.onRequestBodyParsed?.(await req.json());
        context.routeDecision = policyTrace();
        return calls === 1 ? original : success;
      },
    });
    try {
      expect(calls).toBe(denied ? 1 : 2);
      expect(response.status).toBe(denied ? 503 : 200);
      expect(original.bodyUsed).toBe(true);
      expect(released).toBe(1);
      expect(response.bodyUsed).toBe(false);
      const body = await response.json();
      if (denied) expect(body.error.code).toBe("fallback_refused");
      else expect(body.status).toBe("completed");
      expect(released).toBe(1);
    } finally { await original.body?.cancel().catch(() => {}); await response.body?.cancel().catch(() => {}); await success.body?.cancel().catch(() => {}); }
  });
  test.each([
    [["tool", "tool", "tool"], 400],
    [["tool", "generic", "tool"], 409],
    [["generic", "tool", "tool"], 409],
    [["tool", "upstream", "tool"], 500],
    [["upstream", "tool", "tool"], 500],
  ] as const)("exhaustion preserves mixed failures and settles discarded local bodies (%s)", async (kinds, status) => {
    let calls = 0;
    const released = [0, 0, 0], bodies: Response[] = [];
    const response = await handleResponsesWithPolicyFallback(request(), fixtureConfig(), {}, {}, {
      runCore: async (req, _config, context, options) => {
        const index = calls++, kind = kinds[index];
        options.onRequestBodyParsed?.(await req.json());
        context.routeDecision = policyTrace();
        const source = kind === "upstream" ? formatErrorResponse(500, "upstream_error", "synthetic failure")
          : policyCandidateRefusalResponse(kind === "tool" ? new MandatoryToolChoiceUnavailableError() : new PolicyCandidateUnavailableError())!;
        const body = finalizeAccountLease(source, () => { released[index]++; });
        bodies.push(body);
        return body;
      },
    });
    expect(calls).toBe(3);
    expect(response.status).toBe(status);
    const text = await response.text();
    expect(text.includes("mandatory tool_choice")).toBe(status === 400);
    if (status === 400) expect(isProxyError(response)).toBe(true);
    expect(released).toEqual([1, 1, 1]);
    expect(bodies.every(body => body.bodyUsed)).toBe(true);
  });
  test("a refusal minted after a physical send is a taken hop, not a skip", async () => {
    // A re-negotiated destination can refuse only after its send — a Copilot credential or
    // account recovery settles the wire mid-dispatch. That refusal is not a local skip: the
    // hop it rode commits, and the sent destination becomes the next hop's source, which is
    // where a provider-scoped fallback refusal keys on.
    const trace = policyTrace();
    const config = {
      ...fixtureConfig(),
      fallback: { providers: { "provider-b": { provider: false } } },
    } as OcxConfig;
    const logCtx = { requestedModel: "policy/daily", routeDecision: trace, attempts: [] } as unknown as RequestLogContext;
    const seenModels: string[] = [];
    clearFallbackEventsForTests();
    const response = await handleResponsesWithPolicyFallback(request(), config, logCtx, {}, {
      runCore: async (req, _config, childLog, options) => {
        const body = await req.json() as { model: string };
        options.onRequestBodyParsed?.(body);
        seenModels.push(body.model);
        childLog.routeDecision = trace;
        if (seenModels.length === 1) {
          seedAttempt(childLog, "provider-a", "model-a");
          return Response.json({ error: { type: "rate_limit_error" } }, { status: 429 });
        }
        seedAttempt(childLog, "provider-b", "model-b");
        noteAttemptSend(childLog.activeAttempt, undefined);
        return policyCandidateRefusalResponse(new MandatoryToolChoiceUnavailableError())!;
      },
    });

    expect(response.status).toBe(409);
    expect(seenModels).toEqual(["policy/daily", "provider-b/model-b"]);
    const body = await response.json() as { error: { code: string; fallback?: Record<string, unknown> } };
    expect(body.error.code).toBe("fallback_refused");
    expect(body.error.fallback).toMatchObject({
      kind: "provider", scope: "provider", scopeKey: "provider-b",
      from: "provider-b/model-b", to: "provider-c/model-c",
    });
    expect(recentFallbackEvents().map(event => ({ from: event.from, to: event.to, outcome: event.outcome }))).toEqual([
      { from: "provider-a/model-a", to: "provider-b/model-b", outcome: "taken" },
      { from: "provider-b/model-b", to: "provider-c/model-c", outcome: "refused" },
    ]);
  });
  test("a refusal minted before any send still skips without committing its hop", async () => {
    // Behavior pin for the seam's other side: a candidate refused before its first physical
    // send remains a local skip. Its hop is never committed, the prior failure is retained,
    // and the next hop is still evaluated from the candidate that actually failed before it.
    const trace = policyTrace();
    const config = {
      ...fixtureConfig(),
      fallback: { providers: { "provider-b": { provider: false } } },
    } as OcxConfig;
    const logCtx = { requestedModel: "policy/daily", routeDecision: trace, attempts: [] } as unknown as RequestLogContext;
    const seenModels: string[] = [];
    clearFallbackEventsForTests();
    const response = await handleResponsesWithPolicyFallback(request(), config, logCtx, {}, {
      runCore: async (req, _config, childLog, options) => {
        const body = await req.json() as { model: string };
        options.onRequestBodyParsed?.(body);
        seenModels.push(body.model);
        childLog.routeDecision = trace;
        if (seenModels.length === 1) {
          seedAttempt(childLog, "provider-a", "model-a");
          return Response.json({ error: { type: "rate_limit_error" } }, { status: 429 });
        }
        if (seenModels.length === 2) {
          seedAttempt(childLog, "provider-b", "model-b");
          return policyCandidateRefusalResponse(new MandatoryToolChoiceUnavailableError())!;
        }
        return Response.json({ status: "completed" });
      },
    });

    expect(response.status).toBe(200);
    expect(seenModels).toEqual(["policy/daily", "provider-b/model-b", "provider-c/model-c"]);
    expect(recentFallbackEvents().map(event => ({ from: event.from, to: event.to, outcome: event.outcome }))).toEqual([
      { from: "provider-a/model-a", to: "provider-c/model-c", outcome: "taken" },
    ]);
  });
  test.each([400, 422])("HTTP %s reflected free-tier prose does not authorize a policy fallback", async status => {
    let calls = 0;
    const failure = formatErrorResponse(status, "invalid_request_error", "Invalid value: free tier allows a single request", {
      classified: true, upstreamCode: null,
    });
    const response = await handleResponsesWithPolicyFallback(request(), fixtureConfig(), {} as RequestLogContext, {}, {
      runCore: async (req, _config, context, options) => {
        calls++;
        options.onRequestBodyParsed?.(await req.json());
        context.routeDecision = policyTrace();
        return calls === 1 ? failure : Response.json({ status: "completed" });
      },
    });
    expect(calls).toBe(1);
    expect(response).toBe(failure);
  });

  test("reflected quota prose does not authorize a policy fallback", async () => {
    let calls = 0;
    const failure = formatErrorResponse(400, "invalid_request_error", "Invalid value: weekly quota exceeded", {
      classified: true, upstreamCode: null,
    });
    const response = await handleResponsesWithPolicyFallback(request(), fixtureConfig(), {} as RequestLogContext, {}, {
      runCore: async (req, _config, context, options) => {
        calls++;
        options.onRequestBodyParsed?.(await req.json());
        context.routeDecision = policyTrace();
        return calls === 1 ? failure : Response.json({ status: "completed" });
      },
    });
    expect(calls).toBe(1);
    expect(response).toBe(failure);
  });

  for (const nested of [false, true]) {
    test.each(["cyber_policy", "upstream_no_response", "upstream_reset_replay_refused"])(
      `policy preserves explicit model code over diagnostic %s (nested=${nested})`, async type => {
        let calls = 0;
        const response = await handleResponsesWithPolicyFallback(request(), fixtureConfig(), {} as RequestLogContext, {}, {
          runCore: async (req, _config, context, options) => {
            calls++;
            options.onRequestBodyParsed?.(await req.json());
            context.routeDecision = policyTrace();
            if (calls !== 1) return Response.json({ status: "completed" });
            const record = { error: { code: "unsupported_model", type,
              message: nested ? "The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT account."
                : "fixture failure" } };
            return Response.json(nested ? { response: record } : record, { status: 400 });
          },
        });
        expect(calls).toBe(2);
        expect(response.status).toBe(200);
      },
    );
  }

  test.each([undefined, "upstream_no_response", "origin_rejected", "cyber_policy"])(
    "nested plan refusal preserves policy hard-stop code %s", async code => {
      let calls = 0;
      const refusal = "The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT account.";
      const response = await handleResponsesWithPolicyFallback(request(), fixtureConfig(), {} as RequestLogContext, {}, {
        runCore: async (req, _config, context, options) => {
          calls++;
          options.onRequestBodyParsed?.(await req.json());
          context.routeDecision = policyTrace();
          return calls === 1 ? Response.json({ response: { error: { code, message: refusal } } }, { status: 400 })
            : Response.json({ status: "completed" });
        },
      });
      expect(calls).toBe(code ? 1 : 2);
      expect(response.status).toBe(code ? 400 : 200);
    },
  );

  for (const hardCode of [
    "upstream_no_response",
    "origin_rejected",
    "origin-rejected",
    " ORIGIN-REJECTED ",
    "cyber_policy",
  ]) {
    test.each(["root", "nested"])(`policy preserves ${hardCode} at %s beside a competing code`, async location => {
      let calls = 0;
      const refusal = "The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT account.";
      const response = await handleResponsesWithPolicyFallback(request(), fixtureConfig(), {} as RequestLogContext, {}, {
        runCore: async (req, _config, context, options) => {
          calls++;
          options.onRequestBodyParsed?.(await req.json());
          context.routeDecision = policyTrace();
          return calls === 1 ? Response.json({
            code: location === "root" ? hardCode : "invalid_request_error",
            response: { error: { code: location === "root" ? "unsupported_model" : hardCode, message: refusal } },
          }, { status: 400 }) : Response.json({ status: "completed" });
        },
      });
      expect(calls).toBe(1);
      expect(response.status).toBe(400);
    });
  }

  test.each([undefined, "upstream_no_response", "origin_rejected", "cyber_policy"])(
    "prefixed nested HTTP refusal retains policy code %s", async code => {
      let calls = 0;
      const message = "The 'gpt-6-astra' model is not supported when using Codex with a ChatGPT account.";
      const response = await handleResponsesWithPolicyFallback(request(), fixtureConfig(), {} as RequestLogContext, {}, {
        runCore: async (req, _config, context, options) => {
          calls++;
          options.onRequestBodyParsed?.(await req.json());
          context.routeDecision = policyTrace();
          return calls === 1 ? new Response(`Provider error 400: ${JSON.stringify({ response: { error: { code, message } } })}`,
            { status: 400 }) : Response.json({ status: "completed" });
        },
      });
      expect(calls).toBe(code ? 1 : 2);
      expect(response.status).toBe(code ? 400 : 200);
    },
  );

  test("a marked context overflow never tries another policy route", async () => {
    const failure = Response.json({ error: {
      type: "invalid_request_error", code: "context_length_exceeded", message: "Context window exceeded",
    } }, { status: 400 });
    markResponseNonReplayable(failure);
    let coreCalls = 0;
    const response = await handleResponsesWithPolicyFallback(request(), fixtureConfig(), {} as RequestLogContext, {}, {
      runCore: async (req, _config, context, options) => {
        coreCalls += 1;
        options.onRequestBodyParsed?.(await req.json());
        context.routeDecision = policyTrace();
        return coreCalls === 1 ? failure : Response.json({ status: "completed" });
      },
    });

    expect(coreCalls).toBe(1);
    expect(response).toBe(failure);
    expect(response.status).toBe(400);
    expect(isNonReplayableResponse(response)).toBe(true);
  });

  test.each([false, true])("reset refusal stays terminal across policy and account recovery (replacement=%s)", async replacement => {
    let sends = 0;
    let coreCalls = 0;
    const response = await handleResponsesWithPolicyFallback(request(), fixtureConfig(), {} as RequestLogContext, {}, {
      runCore: async (req, _config, context, options) => {
        coreCalls += 1;
        const body = await req.json();
        options.onRequestBodyParsed?.(body);
        body.input = "attempt-local recovered text";
        context.routeDecision = policyTrace();
        return fetchWithTransientRetry(async () => {
          sends += 1;
          if (sends === 1) throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
          return new Response("busy", { status: 502 });
        }, { attempts: 3, claimAmbiguousResend: () => replacement });
      },
    });

    expect(response.status).toBe(429);
    expect(isNonReplayableResponse(response)).toBe(true);
    await expect(shouldRetryCodexPoolAccountQuota(response)).resolves.toBe(false);
    expect((await response.json()).error.code).toBe("upstream_reset_replay_refused");
    expect(coreCalls).toBe(1);
    expect(sends).toBe(replacement ? 2 : 1);
  });

  test("policy hops retain only the original sidecar snapshot outside primary headers", async () => {
    const authorization = `Bearer ${fakeChatGptJwt({ chatgpt_account_id: "sidecar-account" })}`;
    const initial = request();
    const headers = new Headers(initial.headers);
    headers.set("authorization", authorization);
    headers.set("chatgpt-account-id", "sidecar-account");
    const log = { model: "", provider: "" } as RequestLogContext;
    const snapshots: unknown[] = [];
    const primaryAuth: Array<string | null> = [];
    const response = await handleResponsesWithPolicyFallback(new Request(initial, { headers }), {
      ...fixtureConfig(),
    }, log, {}, {
      runCore: async (req, _config, context, options) => {
        options.onRequestBodyParsed?.(await req.json());
        snapshots.push(options.openAiSidecarAuth);
        primaryAuth.push(req.headers.get("authorization"));
        context.routeDecision = policyTrace();
        return snapshots.length === 1
          ? Response.json({ error: { message: "retry next candidate" } }, { status: 503 })
          : Response.json({ status: "completed" });
      },
    });
    expect(response.status).toBe(200);
    expect(primaryAuth).toEqual([authorization, null]);
    expect(snapshots).toEqual([
      { authorization, chatgptAccountId: "sidecar-account" },
      { authorization, chatgptAccountId: "sidecar-account" },
    ]);
    expect(snapshots[1]).toBe(snapshots[0]);
  });
  test.each(["standard", "undeclared", "skipped"] as const)("Daybreak evidence follows the retained policy response (%s)", async fallback => {
    const trace = policyTrace();
    trace.candidates[2]!.eligible = false;
    const log: RequestLogContext = { model: "model-a", provider: "provider-a" };
    const original = Response.json({ error: { message: "retry next candidate" } }, { status: 503 });
    let calls = 0;
    const response = await handleResponsesWithPolicyFallback(request(), fixtureConfig(), log, {}, {
      runCore: async (req, _config, context, options) => {
        options.onRequestBodyParsed?.(await req.json());
        context.routeDecision = trace;
        if (++calls === 1) {
          context.daybreakProgramOutcome = "unconfirmed";
          return original;
        }
        if (fallback === "skipped") return policyCandidateRefusalResponse(new PolicyCandidateUnavailableError())!;
        context.provider = "provider-b";
        context.model = "model-b";
        const payload = { object: "response", status: "completed", ...(fallback === "standard" ? { access_programs: { cyber: "standard" } } : {}) };
        applyResponseLogMetadata(context, payload);
        return Response.json(payload);
      },
    });
    expect(calls).toBe(2);
    expect(response.status).toBe(fallback === "skipped" ? 503 : 200);
    const requestId = `daybreak-fallback-${fallback}`;
    addFinalRequestLog(requestId, Date.now(), log, response.status);
    const row = readUsageEntries().find(entry => entry.requestId === requestId);
    if (fallback === "skipped") {
      expect(response).toBe(original);
      expect(row).toMatchObject({ provider: "provider-a", daybreakProgramOutcome: "unconfirmed" });
    } else {
      expect(row).toMatchObject({ provider: "provider-b", model: "model-b" });
      expect(row).not.toHaveProperty("daybreakProgramOutcome");
    }
  });

  test("a policy hop does not persist the previous candidate's cache-affinity outcome", async () => {
    const log: RequestLogContext = { model: "", provider: "" };
    let calls = 0;
    const response = await handleResponsesWithPolicyFallback(
      request(),
      fixtureConfig(),
      log,
      {},
      {
        runCore: async (req, _config, context, options) => {
          options.onRequestBodyParsed?.(await req.json());
          context.routeDecision = policyTrace();
          if (++calls === 1) {
            context.cacheAffinity = "kept";
            context.cacheAffinityReason = "cache";
            context.affinityKeptEntryId = "old-key";
            context.cacheAffinityApplicable = true;
            context.affinityKeyEntryId = "old-key";
            return Response.json({ error: { message: "retry next candidate" } }, { status: 503 });
          }
          context.provider = "provider-b";
          context.cacheAffinityApplicable = false;
          return Response.json({ status: "completed" });
        },
      },
    );
    expect(response.status).toBe(200);
    expect(calls).toBe(2);
    expect(log.cacheAffinity).toBeUndefined();
    expect(log.cacheAffinityReason).toBeUndefined();
    expect(log.affinityKeptEntryId).toBeUndefined();
    expect(log.affinityKeyEntryId).toBeUndefined();
  });

  test("ranks only eligible untried candidates by score and stable original order", () => {
    const ranked = rankPolicyFallbackCandidates(policyTrace(), new Set(["provider-a\u0000model-a"]));
    expect(ranked.map(candidate => `${candidate.provider}/${candidate.model}`)).toEqual([
      "provider-b/model-b",
      "provider-c/model-c",
    ]);
  });

  test("does not let a redirected fallback escape the original policy", async () => {
    const trace = policyTrace();
    const config = {
      port: 10100,
      defaultProvider: "provider-a",
      blockedModelRedirects: { "provider-b/model-b": "remote/remote-model" },
      providers: {
        "provider-a": { adapter: "openai-chat", baseUrl: "http://localhost:11434/v1", authMode: "local", allowPrivateNetwork: true, models: ["model-a"] },
        "provider-b": { adapter: "openai-chat", baseUrl: "http://localhost:11435/v1", authMode: "local", allowPrivateNetwork: true, models: ["model-b"] },
        "provider-c": { adapter: "openai-chat", baseUrl: "http://localhost:11436/v1", authMode: "local", allowPrivateNetwork: true, models: ["model-c"] },
        remote: { adapter: "openai-chat", baseUrl: "https://remote.example/v1", apiKey: "remote-key", models: ["remote-model"] },
      },
    } as OcxConfig;
    const seenModels: string[] = [];
    const response = await handleResponsesWithPolicyFallback(request(), config, {} as RequestLogContext, {}, {
      runCore: async (req, _config, context, options) => {
        const body = await req.json() as { model: string };
        options.onRequestBodyParsed?.(body);
        seenModels.push(body.model);
        context.routeDecision = trace;
        return seenModels.length === 1
          ? Response.json({ error: { type: "rate_limit_error" } }, { status: 429 })
          : Response.json({ status: "completed" });
      },
    });

    expect(response.status).toBe(200);
    expect(seenModels).toEqual(["policy/daily", "provider-c/model-c"]);
  });

  test("a fallback candidate with an unresolvable redirect is skipped instead of ending the fallback", async () => {
    const trace = policyTrace();
    const config = {
      port: 10100,
      defaultProvider: "provider-a",
      blockedModelRedirects: {
        "provider-b/model-b": "remote/remote-model",
        "remote/remote-model": "provider-b/model-b",
      },
      providers: {
        "provider-a": { adapter: "openai-chat", baseUrl: "http://localhost:11434/v1", authMode: "local", allowPrivateNetwork: true, models: ["model-a"] },
        "provider-b": { adapter: "openai-chat", baseUrl: "http://localhost:11435/v1", authMode: "local", allowPrivateNetwork: true, models: ["model-b"] },
        "provider-c": { adapter: "openai-chat", baseUrl: "http://localhost:11436/v1", authMode: "local", allowPrivateNetwork: true, models: ["model-c"] },
        remote: { adapter: "openai-chat", baseUrl: "https://remote.example/v1", apiKey: "remote-key", models: ["remote-model"] },
      },
    } as OcxConfig;
    const seenModels: string[] = [];
    const response = await handleResponsesWithPolicyFallback(request(), config, {} as RequestLogContext, {}, {
      runCore: async (req, _config, context, options) => {
        const body = await req.json() as { model: string };
        options.onRequestBodyParsed?.(body);
        seenModels.push(body.model);
        context.routeDecision = trace;
        return seenModels.length === 1
          ? Response.json({ error: { type: "rate_limit_error" } }, { status: 429 })
          : Response.json({ status: "completed" });
      },
    });

    // The cyclic redirect on provider-b cannot resolve, so it is skipped and the
    // healthy eligible candidate still serves the request.
    expect(response.status).toBe(200);
    expect(seenModels).toEqual(["policy/daily", "provider-c/model-c"]);
  });

  test("a redirect into an eligible candidate truncated out of the trace still hops", async () => {
    const trace = policyTrace();
    const config = {
      port: 10100,
      defaultProvider: "provider-a",
      blockedModelRedirects: { "provider-b/model-b": "remote/remote-model" },
      providers: {
        "provider-a": { adapter: "openai-chat", baseUrl: "http://localhost:11434/v1", authMode: "local", allowPrivateNetwork: true, models: ["model-a"] },
        "provider-b": { adapter: "openai-chat", baseUrl: "http://localhost:11435/v1", authMode: "local", allowPrivateNetwork: true, models: ["model-b"] },
        "provider-c": { adapter: "openai-chat", baseUrl: "http://localhost:11436/v1", authMode: "local", allowPrivateNetwork: true, models: ["model-c"] },
        remote: { adapter: "openai-chat", baseUrl: "https://remote.example/v1", apiKey: "remote-key", models: ["remote-model"] },
      },
    } as OcxConfig;
    // Full evaluation membership, as stored on RequestLogContext for traces whose
    // bounded candidate list dropped eligible rows.
    const log: RequestLogContext = {
      policyEligibility: new Set([
        "provider-a\u0000model-a",
        "provider-b\u0000model-b",
        "provider-c\u0000model-c",
        "remote\u0000remote-model",
      ]),
    };
    const seenModels: string[] = [];
    const response = await handleResponsesWithPolicyFallback(request(), config, log, {}, {
      runCore: async (req, _config, context, options) => {
        const body = await req.json() as { model: string };
        options.onRequestBodyParsed?.(body);
        seenModels.push(body.model);
        context.routeDecision = trace;
        return seenModels.length === 1
          ? Response.json({ error: { type: "rate_limit_error" } }, { status: 429 })
          : Response.json({ status: "completed" });
      },
    });

    expect(response.status).toBe(200);
    expect(seenModels).toEqual(["policy/daily", "provider-b/model-b"]);
  });

  test("leaves request body parsing to the core handler", async () => {
    const req = request();
    let cloneCalls = 0;
    Object.defineProperty(req, "clone", {
      value: () => {
        cloneCalls += 1;
        throw new Error("fallback wrapper must not clone the request body");
      },
    });

    const response = await handleResponsesWithPolicyFallback(
      req,
      fixtureConfig(),
      {} as RequestLogContext,
      {},
      { runCore: async () => new Response(null, { status: 204 }) },
    );

    expect(response.status).toBe(204);
    expect(cloneCalls).toBe(0);
  });

  test("retries from an immutable snapshot of the initially parsed body", async () => {
    const trace = policyTrace();
    const logCtx = { routeDecision: trace } as RequestLogContext;
    const seenInputs: unknown[] = [];
    let calls = 0;
    const response = await handleResponsesWithPolicyFallback(request(), fixtureConfig(), logCtx, {}, {
      runCore: async (req, _config, context, options) => {
        calls += 1;
        const body = await req.json() as { input: unknown; model: string };
        options.onRequestBodyParsed?.(body);
        seenInputs.push(body.input);
        context.routeDecision = trace;
        if (calls === 1) {
          body.input = "recovered plaintext";
          return Response.json({ error: { type: "rate_limit_error" } }, { status: 429 });
        }
        return Response.json({ status: "completed" });
      },
    });

    expect(response.status).toBe(200);
    expect(seenInputs).toEqual(["hello", "hello"]);
  });

  test("non-policy requests do not deep-clone their parsed body", async () => {
    const body = {
      model: "provider-a/model-a",
      input: { get content(): string { throw new Error("unexpected deep clone"); } },
    };
    const response = await handleResponsesWithPolicyFallback(request(), fixtureConfig(), {} as RequestLogContext, {}, {
      runCore: async (_req, _config, _context, options) => {
        options.onRequestBodyParsed?.(body);
        return new Response(null, { status: 204 });
      },
    });
    expect(response.status).toBe(204);
  });

  test.each(["ocx/primary--fast", "ocx/primary--high"])("decorated policy selector %s keeps an immutable candidate-retry body", async selector => {
    const config = {
      port: 0, defaultProvider: "provider-a", cursorEffortRows: true,
      providers: {
        "provider-a": { adapter: "openai-chat", baseUrl: "https://a.example/v1", apiKey: "a", models: ["model-a"] },
        "provider-b": { adapter: "openai-chat", baseUrl: "https://b.example/v1", apiKey: "b", models: ["model-b"] },
      },
      routingProfiles: { daily: { alias: "ocx/primary", candidates: [{ provider: "provider-a", model: "model-a" }] } },
    } as OcxConfig;
    const parsed = parseSyntheticRowId(selector, config);
    expect(parsed.fastRow?.baseId ?? parsed.effortRow?.baseId).toBe("ocx/primary");
    const trace = policyTrace();
    const seen: Array<{ model: string; input: unknown }> = [];
    const req = new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: selector, input: [{ role: "user", content: "original" }] }),
    });
    const response = await handleResponsesWithPolicyFallback(req, config, { routeDecision: trace } as RequestLogContext, {}, {
      runCore: async (attempt, _config, context, options) => {
        const body = await attempt.json() as { model: string; input: Array<{ role: string; content: string }> };
        options.onRequestBodyParsed?.(body);
        seen.push({ model: body.model, input: structuredClone(body.input) });
        context.routeDecision = trace;
        if (seen.length === 1) {
          body.input[0]!.content = "mutated by recovery";
          return Response.json({ error: { type: "rate_limit_error" } }, { status: 429 });
        }
        return Response.json({ status: "completed" });
      },
    });
    expect(response.status).toBe(200);
    expect(seen).toEqual([
      { model: selector, input: [{ role: "user", content: "original" }] },
      { model: "provider-b/model-b", input: [{ role: "user", content: "original" }] },
    ]);
  });

  test("the retry snapshot survives mutation inside the input array", async () => {
    // The top-level field swap above also passes under a shallow `{...body}` copy. The
    // real leaks mutate deeper: the sanitizer splices input entries in place and the
    // assignment injector rewrites inside the same array. Pin a nested mutation so a
    // shallow-copy regression cannot stay green.
    const trace = policyTrace();
    const logCtx = { routeDecision: trace } as RequestLogContext;
    const seenInputs: unknown[] = [];
    let calls = 0;
    const req = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "policy/daily", input: [{ role: "user", content: "hello" }], stream: false }),
    });
    const response = await handleResponsesWithPolicyFallback(req, fixtureConfig(), logCtx, {}, {
      runCore: async (req, _config, context, options) => {
        calls += 1;
        const body = await req.json() as { input: { role: string; content: string }[]; model: string };
        options.onRequestBodyParsed?.(body);
        seenInputs.push(JSON.parse(JSON.stringify(body.input)));
        context.routeDecision = trace;
        if (calls === 1) {
          body.input.splice(0, 1, { role: "assistant", content: "recovered plaintext" });
          return Response.json({ error: { type: "rate_limit_error" } }, { status: 429 });
        }
        return Response.json({ status: "completed" });
      },
    });

    expect(response.status).toBe(200);
    expect(seenInputs).toEqual([
      [{ role: "user", content: "hello" }],
      [{ role: "user", content: "hello" }],
    ]);
  });

  test("a local input-admission refusal hops instead of ending the chain (#1524)", async () => {
    // #1524: a candidate whose context window cannot fit the request used to TERMINATE the
    // fallback chain. It is a local preflight verdict about ONE candidate, not about the
    // request, so the next candidate -- which may have a larger window -- must still be tried.
    const trace = policyTrace();
    const logCtx = { requestedModel: "policy/daily", routeDecision: trace, attempts: [] } as unknown as RequestLogContext;
    const seenModels: string[] = [];
    const runCore: NonNullable<PolicyFallbackDeps["runCore"]> = async (req, _config, ctx, options) => {
      const body = await req.clone().json() as { model?: string };
      options.onRequestBodyParsed?.(body);
      seenModels.push(String(body.model));
      ctx.routeDecision = trace;
      seedAttempt(ctx, "provider", String(body.model));
      if (seenModels.length === 1) {
        // Built by the PRODUCTION emitter, not by hand. A hand-written envelope hid the real
        // defect: formatErrorResponse runs classifyError, whose "context window" remap rewrote
        // our own code to context_length_exceeded, so the shape the proxy actually ships never
        // carried the marker the hop rule looks for.
        return formatErrorResponse(
          413,
          "input_admission_refused",
          "Estimated input (~500000 tokens) is far past the context window of test-model (100000 tokens)."
            + " Start a new session or choose a model with a larger context window.",
        );
      }
      return Response.json({ id: "resp", object: "response", status: "completed", output: [] });
    };

    const response = await handleResponsesWithPolicyFallback(request(), fixtureConfig(), logCtx, {}, { runCore });

    expect(response.status).toBe(200);
    expect(seenModels).toEqual(["policy/daily", "provider-b/model-b"]);
  });

  test("an upstream body that merely echoes the marker does not hop (#1524)", async () => {
    // The refusal is ours and always carries the structured code, so the decision keys on that
    // alone. Error text is provider-controlled and crosses a trust boundary: matching on it
    // would let any upstream override a terminal verdict by mentioning the token.
    const trace = policyTrace();
    const logCtx = { requestedModel: "policy/daily", routeDecision: trace, attempts: [] } as unknown as RequestLogContext;
    const seenModels: string[] = [];
    const runCore: NonNullable<PolicyFallbackDeps["runCore"]> = async (req, _config, ctx, options) => {
      const body = await req.clone().json() as { model?: string };
      options.onRequestBodyParsed?.(body);
      seenModels.push(String(body.model));
      ctx.routeDecision = trace;
      seedAttempt(ctx, "provider", String(body.model));
      return Response.json(
        { error: { message: "upstream says: input_admission_refused is not a thing here", type: "invalid_request_error", code: "invalid_request_error" } },
        { status: 400 },
      );
    };

    const response = await handleResponsesWithPolicyFallback(request(), fixtureConfig(), logCtx, {}, { runCore });

    expect(response.status).toBe(400);
    expect(seenModels).toEqual(["policy/daily"]);
  });
  test("an upstream context_length_exceeded advances to the next policy candidate", async () => {
    // A context verdict is about THIS model's window, not about the request in the abstract:
    // the next candidate may be able to hold the same turn. Traversal stays finite because
    // `tried` admits each candidate once, and nothing has been sent to the client yet.
    const trace = policyTrace();
    const logCtx = { requestedModel: "policy/daily", routeDecision: trace, attempts: [] } as unknown as RequestLogContext;
    const seenModels: string[] = [];
    const runCore: NonNullable<PolicyFallbackDeps["runCore"]> = async (req, _config, ctx, options) => {
      const body = await req.clone().json() as { model?: string };
      options.onRequestBodyParsed?.(body);
      seenModels.push(String(body.model));
      ctx.routeDecision = trace;
      seedAttempt(ctx, "provider", String(body.model));
      if (seenModels.length === 1) {
        return Response.json(
          { error: { message: "context length exceeded", type: "invalid_request_error", code: "context_length_exceeded" } },
          { status: 400 },
        );
      }
      return Response.json({ id: "resp", object: "response", status: "completed", output: [] });
    };

    const response = await handleResponsesWithPolicyFallback(request(), fixtureConfig(), logCtx, {}, { runCore });

    expect(response.status).toBe(200);
    expect(seenModels).toEqual(["policy/daily", "provider-b/model-b"]);
  });

  test.each([
    ["a readable provider 413", "provider"],
    ["a 413 past the bounded read", "oversized"],
    ["the proxy's rewritten context-overflow 413", "rewritten"],
  ] as const)("%s keeps dev's stop on a routing-profile route (#9017)", async (_name, kind) => {
    // Core delivery rewrites a provider 413 into the proxy's own envelope before this decision, so the
    // original body is gone; the provider-413 hop is a combo rule and does not open policy candidates.
    const trace = policyTrace();
    const logCtx = { requestedModel: "policy/daily", routeDecision: trace, attempts: [] } as unknown as RequestLogContext;
    const seenModels: string[] = [];
    const runCore: NonNullable<PolicyFallbackDeps["runCore"]> = async (req, _config, ctx, options) => {
      const body = await req.clone().json() as { model?: string };
      options.onRequestBodyParsed?.(body);
      seenModels.push(String(body.model));
      ctx.routeDecision = trace;
      seedAttempt(ctx, "provider", String(body.model));
      if (seenModels.length === 1) {
        if (kind === "rewritten") return jsonContextOverflowResponse();
        return Response.json({ error: { message: "Request Entity Too Large", type: "invalid_request_error" },
          ...(kind === "oversized" ? { padding: "x".repeat(70_000) } : {}) }, { status: 413 });
      }
      return Response.json({ id: "resp", object: "response", status: "completed", output: [] });
    };
    await handleResponsesWithPolicyFallback(request(), fixtureConfig(), logCtx, {}, { runCore });
    expect(seenModels).toEqual(["policy/daily"]);
  });


  test("retries the next policy candidate and keeps distinct physical attempts", async () => {
    const trace = policyTrace();
    const logCtx = { requestedModel: "policy/daily", routeDecision: trace, attempts: [] } as unknown as RequestLogContext;
    const seenModels: string[] = [];
    const seenAuthorization: Array<string | null> = [];
    const seenAccountIds: Array<string | null> = [];
    const seenTerminalCodes: Array<string | undefined> = [];
    let bodyAcceptedCount = 0;

    const initialRequest = request();
    const initialHeaders = new Headers(initialRequest.headers);
    initialHeaders.set("authorization", "Bearer fixture");
    initialHeaders.set("chatgpt-account-id", "caller-account");
    const credentialedRequest = new Request(initialRequest, { headers: initialHeaders });

    const response = await handleResponsesWithPolicyFallback(credentialedRequest, fixtureConfig(), logCtx, {
      onRequestBodyRead: () => {
        bodyAcceptedCount += 1;
      },
    }, {
      runCore: async (req, _config, childLog, options) => {
        options.onRequestBodyRead?.();
        seenAuthorization.push(req.headers.get("authorization"));
        seenAccountIds.push(req.headers.get("chatgpt-account-id"));
        const body = await req.json() as { model: string };
        options.onRequestBodyParsed?.(body);
        seenModels.push(body.model);
        seenTerminalCodes.push(childLog.terminalErrorCode);
        const first = seenModels.length === 1;
        seedAttempt(childLog, first ? "provider-a" : "provider-b", first ? "model-a" : "model-b");
        if (first) {
          childLog.requestedModel = "policy/daily";
          childLog.routeDecision = trace;
          childLog.terminalErrorCode = "cyber_policy";
          return new Response(JSON.stringify({ error: { message: "rate limited", type: "rate_limit_error" } }), {
            status: 429,
            headers: { "content-type": "application/json" },
          });
        }
        childLog.requestedModel = body.model;
        childLog.routeDecision = { ...trace, requestedModel: body.model, routeKind: "explicit-provider", profile: undefined };
        return new Response(JSON.stringify({ status: "completed" }), { status: 200 });
      },
    });

    expect(response.status).toBe(200);
    expect(bodyAcceptedCount).toBe(1);
    expect(seenModels).toEqual(["policy/daily", "provider-b/model-b"]);
    expect(seenAuthorization).toEqual(["Bearer fixture", null]);
    expect(seenAccountIds).toEqual(["caller-account", null]);
    expect(seenTerminalCodes).toEqual([undefined, undefined]);
    expect(logCtx.requestedModel).toBe("policy/daily");
    expect(logCtx.routeDecision).toBe(trace);
    expect(logCtx.attempts).toHaveLength(2);
    expect(logCtx.attempts?.[0]).toMatchObject({ provider: "provider-a", model: "model-a", status: 429 });
    expect(logCtx.attempts?.[1]).toMatchObject({ provider: "provider-b", model: "model-b" });
    expect(logCtx.activeAttempt).toBe(logCtx.attempts?.[1]);
  });

  test("a stored Pool 401 replay dispatch stops policy candidate fallback", async () => {
    const trace = policyTrace();
    const logCtx = { requestedModel: "policy/daily", routeDecision: trace, attempts: [] } as unknown as RequestLogContext;
    const seenModels: string[] = [];
    let replaySignals = 0;

    const response = await handleResponsesWithPolicyFallback(request(), fixtureConfig(), logCtx, {
      onStoredPool401ReplayDispatched: () => { replaySignals += 1; },
    }, {
      runCore: async (req, _config, childLog, options) => {
        const body = await req.json() as { model: string };
        options.onRequestBodyParsed?.(body);
        seenModels.push(body.model);
        childLog.routeDecision = trace;
        seedAttempt(childLog, "provider-a", "model-a");
        options.onStoredPool401ReplayDispatched?.();
        return Response.json(
          { error: { message: "stored replay exhausted", type: "rate_limit_error" } },
          { status: 429 },
        );
      },
    });

    expect(response.status).toBe(429);
    expect(seenModels).toEqual(["policy/daily"]);
    expect(replaySignals).toBe(1);
  });

  test("returns local pacing overload without switching policy candidates", async () => {
    const trace = policyTrace();
    const logCtx = { requestedModel: "policy/daily", routeDecision: trace, attempts: [] } as unknown as RequestLogContext;
    let calls = 0;
    const response = await handleResponsesWithPolicyFallback(request(), fixtureConfig(), logCtx, {}, {
      runCore: async (req, _config, _ctx, options) => {
        calls += 1;
        options.onRequestBodyParsed?.(await req.json());
        throw new RequestPacingQueueOverloadError("provider-a", "queue_full", 2);
      },
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("2");
    expect(calls).toBe(1);
  });

  test("does not switch candidates for terminal client/input failures", async () => {
    const trace = policyTrace();
    const logCtx = { requestedModel: "policy/daily", routeDecision: trace, attempts: [] } as unknown as RequestLogContext;
    let calls = 0;
    const response = await handleResponsesWithPolicyFallback(request(), fixtureConfig(), logCtx, {}, {
      runCore: async (req, _config, childLog, options) => {
        calls += 1;
        options.onRequestBodyParsed?.(await req.json());
        childLog.requestedModel = "policy/daily";
        childLog.routeDecision = trace;
        return new Response(JSON.stringify({ error: { message: "invalid request", type: "invalid_request_error" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      },
    });
    expect(response.status).toBe(400);
    expect(calls).toBe(1);
  });

  test("does not switch candidates after client cancellation", async () => {
    const trace = policyTrace();
    const controller = new AbortController();
    const logCtx = { requestedModel: "policy/daily", routeDecision: trace, attempts: [] } as unknown as RequestLogContext;
    let calls = 0;
    const response = await handleResponsesWithPolicyFallback(request(controller.signal), fixtureConfig(), logCtx, {}, {
      runCore: async (req, _config, childLog, options) => {
        calls += 1;
        options.onRequestBodyParsed?.(await req.json());
        childLog.routeDecision = trace;
        controller.abort();
        return new Response(JSON.stringify({ error: { type: "rate_limit_error" } }), { status: 429 });
      },
    });
    expect(response.status).toBe(429);
    expect(calls).toBe(1);
  });

  test("does not switch candidates after a streaming response has started", async () => {
    const trace = policyTrace();
    const logCtx = { requestedModel: "policy/daily", routeDecision: trace, attempts: [] } as unknown as RequestLogContext;
    let calls = 0;
    const body = "data: {\"type\":\"response.output_text.delta\",\"delta\":\"hello\"}\n\ndata: {\"type\":\"response.failed\"}\n\n";
    const response = await handleResponsesWithPolicyFallback(request(), fixtureConfig(), logCtx, {}, {
      runCore: async (req, _config, childLog, options) => {
        calls += 1;
        options.onRequestBodyParsed?.(await req.json());
        childLog.routeDecision = trace;
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("hello");
    expect(calls).toBe(1);
  });

  test("a shadow-intercepted policy route retries the next candidate with the original body", async () => {
    // The intercept rewrites the model AFTER the body-parsed hook, so the snapshot gate cannot
    // key on the destination. Without the snapshot this request's captured policy route loses
    // traversal entirely and the caller receives the internal 409 instead of the next candidate.
    const trace = policyTrace();
    const config = {
      ...fixtureConfig(),
      shadowCallIntercept: { enabled: true, model: "policy/daily", sourceModels: ["shadow-helper"] },
    } as OcxConfig;
    const logCtx = { requestedModel: "shadow-helper-x", routeDecision: trace, attempts: [] } as unknown as RequestLogContext;
    const seenModels: string[] = [];
    const seenIsolated: boolean[] = [];
    const seenCandidates: Array<string | undefined> = [];
    let retriedBody: Record<string, unknown> | undefined;
    const req = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "shadow-helper-x", input: "hello", stream: false,
        tool_choice: { type: "function", name: "get_value" },
        tools: [{ type: "function", name: "get_value" }],
      }),
    });
    const response = await handleResponsesWithPolicyFallback(req, config, logCtx, {}, {
      runCore: async (attempt, _config, ctx, options) => {
        const body = await attempt.json() as Record<string, unknown> & { model: string };
        options.onRequestBodyParsed?.(body);
        seenModels.push(body.model);
        seenIsolated.push(options.shadowCallIntercepted === true);
        seenCandidates.push(options.policyFallbackCandidate === undefined
          ? undefined : `${options.policyFallbackCandidate.provider}/${options.policyFallbackCandidate.model}`);
        ctx.routeDecision = trace;
        if (seenModels.length === 1) {
          // What preparation records when interception rewrites to a policy target: the shared
          // log carries the configured source prefix, the scope carries the captured decision.
          ctx.shadowCallRewrittenFrom = "shadow-helper";
          seedAttempt(ctx, "provider-a", "model-a");
          // Emulate preparation's in-place normalization on the parsed body: the retry must
          // replay the immutable snapshot, never these mutations.
          body.model = "policy/daily";
          body.input = "mutated by preparation";
          (body.tools as unknown[]).push({ type: "function", name: "injected_tool" });
          return policyCandidateRefusalResponse(new MandatoryToolChoiceUnavailableError())!;
        }
        retriedBody = body;
        seedAttempt(ctx, "provider-b", "model-b");
        return Response.json({ status: "completed" });
      },
    });
    expect(response.status).toBe(200);
    expect(seenModels).toEqual(["shadow-helper-x", "provider-b/model-b"]);
    expect(seenCandidates).toEqual([undefined, "provider-b/model-b"]);
    // The replay is the immutable caller body — original tools and tool_choice, not the
    // post-interception mutations the first attempt's preparation made in place.
    expect(retriedBody).toMatchObject({
      model: "provider-b/model-b",
      input: "hello",
      tool_choice: { type: "function", name: "get_value" },
    });
    expect(retriedBody!.tools).toEqual([{ type: "function", name: "get_value" }]);
    // The retried candidate keeps helper isolation and the suppressed selector label through
    // the existing option; the first-party attempt left it unset.
    expect(seenIsolated).toEqual([false, true]);
  });

  test("a shadow-intercepted policy route exhausts candidates to the client-facing 400", async () => {
    const trace = policyTrace();
    const config = {
      ...fixtureConfig(),
      shadowCallIntercept: { enabled: true, model: "policy/daily", sourceModels: ["shadow-helper"] },
    } as OcxConfig;
    const logCtx = { requestedModel: "shadow-helper-x", routeDecision: trace, attempts: [] } as unknown as RequestLogContext;
    const seenModels: string[] = [];
    const req = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "shadow-helper-x", input: "hello", stream: false }),
    });
    const response = await handleResponsesWithPolicyFallback(req, config, logCtx, {}, {
      runCore: async (attempt, _config, ctx, options) => {
        const body = await attempt.json() as { model: string };
        options.onRequestBodyParsed?.(body);
        seenModels.push(body.model);
        ctx.routeDecision = trace;
        ctx.shadowCallRewrittenFrom = "shadow-helper";
        seedAttempt(ctx, "provider", body.model);
        return policyCandidateRefusalResponse(new MandatoryToolChoiceUnavailableError())!;
      },
    });
    expect(seenModels).toEqual(["shadow-helper-x", "provider-b/model-b", "provider-c/model-c"]);
    expect(response.status).toBe(400);
    expect((await response.text()).includes("mandatory tool_choice")).toBe(true);
    expect(isProxyError(response)).toBe(true);
  });

  test("a shadow-intercepted policy route keeps declared failover for upstream failures", async () => {
    // The missing snapshot suppressed every retry on an intercepted policy route, not only the
    // tool-choice refusal: an operator-approved failover target must still take the next
    // eligible candidate after an ordinary retryable failure.
    const trace = policyTrace();
    const config = {
      ...fixtureConfig(),
      shadowCallIntercept: { enabled: true, model: "policy/daily", sourceModels: ["shadow-helper"] },
    } as OcxConfig;
    const logCtx = { requestedModel: "shadow-helper-x", routeDecision: trace, attempts: [] } as unknown as RequestLogContext;
    const seenModels: string[] = [];
    const req = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "shadow-helper-x", input: "hello", stream: false }),
    });
    const response = await handleResponsesWithPolicyFallback(req, config, logCtx, {}, {
      runCore: async (attempt, _config, ctx, options) => {
        const body = await attempt.json() as { model: string };
        options.onRequestBodyParsed?.(body);
        seenModels.push(body.model);
        ctx.routeDecision = trace;
        ctx.shadowCallRewrittenFrom = "shadow-helper";
        seedAttempt(ctx, "provider", body.model);
        return seenModels.length === 1
          ? Response.json({ error: { type: "rate_limit_error" } }, { status: 429 })
          : Response.json({ status: "completed" });
      },
    });
    expect(response.status).toBe(200);
    expect(seenModels).toEqual(["shadow-helper-x", "provider-b/model-b"]);
  });

  test("a shadow-source request without a policy decision takes no candidate retry", async () => {
    // The widened snapshot only arms traversal; a source request that was not intercepted into
    // a policy route still returns its first response untouched.
    const config = {
      ...fixtureConfig(),
      shadowCallIntercept: { enabled: true, model: "provider-a/model-a", sourceModels: ["shadow-helper"] },
    } as OcxConfig;
    const logCtx = { requestedModel: "shadow-helper-x", attempts: [] } as unknown as RequestLogContext;
    let calls = 0;
    const req = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "shadow-helper-x", input: "hello", stream: false }),
    });
    const failure = Response.json({ error: { type: "rate_limit_error" } }, { status: 429 });
    const response = await handleResponsesWithPolicyFallback(req, config, logCtx, {}, {
      runCore: async (attempt, _config, ctx, options) => {
        calls += 1;
        options.onRequestBodyParsed?.(await attempt.json());
        return failure;
      },
    });
    expect(response).toBe(failure);
    expect(calls).toBe(1);
  });

  test("policy fallback clears the failed candidate's configured contextWindow when the next candidate has none", async () => {
    const config = fixtureConfig();
    config.providers["provider-a"]!.modelContextWindows = { "model-a": 200_000 };
    const trace = policyTrace();
    const logCtx = { requestedModel: "policy/daily", routeDecision: trace, attempts: [] } as unknown as RequestLogContext;
    const req = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "policy/daily", input: "hello", stream: false }),
    });
    let step = 0;
    const windowsSeen: Array<number | undefined> = [];
    const response = await handleResponsesWithPolicyFallback(req, config, logCtx, {}, {
      runCore: async (attempt, cfg, ctx, options) => {
        step += 1;
        const body = await attempt.json() as { model: string };
        options.onRequestBodyParsed?.(body);
        const target = step === 1 ? "provider-a/model-a" : "provider-b/model-b";
        const route = routeModel(cfg, target);
        await applyFinalRouteRequestNormalization({
          parsed: parseRequest(body),
          route,
          config: cfg,
          req: attempt,
          logCtx: ctx,
          inboundWire: "responses",
        });
        windowsSeen.push(ctx.contextWindow);
        ctx.routeDecision = trace;
        seedAttempt(ctx, route.providerName, route.modelId);
        return step === 1
          ? Response.json({ error: { type: "rate_limit_error" } }, { status: 429 })
          : Response.json({ status: "completed" });
      },
    });
    expect(response.status).toBe(200);
    expect(windowsSeen).toEqual([200_000, undefined]);
    expect(logCtx.contextWindow).toBeUndefined();
  });
});
