import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildLiveMeter, catalogContextLimit, catalogLimitCandidates, handleLiveMeterData, liveMeterPreflight, resetLiveMeterCatalogCacheForTests } from "../../src/server/live-meter-handler";
import { isLiveRoutingRecentlyObserved, resetLiveRoutingObservedForTests } from "../../src/server/context-breakdown";
import { isAllowedRequestOrigin } from "../../src/server/auth-cors";
import { normalizeLogConversationId } from "../../src/server/request-log-conversation";
import { clearRequestLogsForTests, getRequestLogEntries, requestLogEntryFromPersistedUsage, type RequestLogEntry } from "../../src/server/request-log";
import { normalizeUsageEntryForTest } from "../../src/usage/log";
import { buildRouteDecisionTrace } from "../../src/routing/trace";
import { routeModel } from "../../src/router";
import { formatAnthropicProviderForLog } from "../../src/oauth/anthropic-routing";
import { applyFinalRouteRequestNormalization } from "../../src/server/responses/core-normalize";
import { parseRequest } from "../../src/responses/parser";
import { addFinalRequestLog } from "../../src/server/request-log";
import { getDefaultConfig, saveConfig } from "../../src/config";
import { startServer } from "../../src/server";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS, removeTreeAfterBackgroundWork } from "../helpers/remove-tree";

const CONVERSATION = "thread-raw-id-7f3a";
const DIGEST = normalizeLogConversationId(CONVERSATION)!;

const row = (o: Partial<RequestLogEntry> = {}): RequestLogEntry => ({
  requestId: "r", timestamp: 100, model: "gpt-6-astra", provider: "native", client: "codex_desktop", status: 200,
  durationMs: 10000, genStartMs: 2000, lastOutputMs: 8000, usageStatus: "reported",
  usage: { inputTokens: 1000, outputTokens: 600, cacheReadInputTokens: 750 }, ...o,
} as RequestLogEntry);

const entries = [
  row({ timestamp: 100, conversationId: DIGEST }),
  row({ timestamp: 200, client: "claude_code", model: "claude-x", conversationId: "someone-else" }),
  row({ timestamp: 300, client: "codex_cli", model: "codex-auto-review" }),
  row({ timestamp: 150, client: "codex_cli", conversationId: DIGEST, usage: { inputTokens: 10, outputTokens: 5 } }),
];
const deps = { entries: () => entries, contextLimit: (m: string) => (m === "gpt-6-astra" ? 872000 : null), now: () => 42 };

describe("live meter body", () => {
  test("latest overall and per family, auto-review rows never selected", () => {
    const r = buildLiveMeter(new URLSearchParams(), deps);
    expect(r.status).toBe(200);
    if (r.status !== 200) return;
    expect(r.body.generatedAt).toBe(42);
    expect(r.body.latest?.client).toBe("claude_code");
    expect(Object.keys(r.body.byClient).sort()).toEqual(["claude", "codex"]);
    expect(r.body.byClient.codex?.timestamp).toBe(150);
    expect(r.body.byClient.claude?.context).toMatchObject({ limitTokens: null, reason: "limit_unknown" });
  });

  test("client filter narrows latest and byClient", () => {
    const r = buildLiveMeter(new URLSearchParams("client=codex"), deps);
    expect(r.status === 200 && r.body.latest?.timestamp).toBe(150);
    expect(r.status === 200 && Object.keys(r.body.byClient)).toEqual(["codex"]);
    const none = buildLiveMeter(new URLSearchParams("client=other"), deps);
    expect(none.status === 200 && none.body).toEqual({ latest: null, byClient: {}, generatedAt: 42 });
  });

  test("conversation filter accepts raw id, digest and thread link, and echoes none of them", () => {
    for (const q of [CONVERSATION, DIGEST, `codex://threads/${CONVERSATION}`]) {
      const r = buildLiveMeter(new URLSearchParams({ conversation: q }), deps);
      expect(r.status === 200 && r.body.latest?.timestamp).toBe(150);
      const text = JSON.stringify(r);
      expect(text).not.toContain(CONVERSATION);
      expect(text).not.toContain(DIGEST);
    }
    const miss = buildLiveMeter(new URLSearchParams({ conversation: "unknown" }), deps);
    expect(miss.status === 200 && miss.body.latest).toBeNull();
  });

  test("bad queries are 400 with a code, not an empty meter", () => {
    for (const q of ["client=gemini", "conversation=", "client=codex&client=claude", "x=1"]) {
      expect(buildLiveMeter(new URLSearchParams(q), deps)).toMatchObject({ status: 400, code: "live_meter_query_invalid" });
    }
  });

  test("no request yet means a null latest, not a zeroed meter", () => {
    const r = buildLiveMeter(new URLSearchParams(), { ...deps, entries: () => [] });
    expect(r.status === 200 && r.body.latest).toBeNull();
  });
});

describe("catalog context limit", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    resetLiveMeterCatalogCacheForTests();
  });

  test("maps client-facing slug to context_window and re-reads only when the file changes", () => {
    dir = mkdtempSync(join(tmpdir(), "ocx-live-meter-"));
    const path = join(dir, "opencodex-catalog.json");
    const catalog = (window: number) => JSON.stringify({ models: [
      { slug: "gpt-6-astra", context_window: window, max_context_window: 872000 },
      { slug: "google-vertex/gemini-4-argon", context_window: 1000000 },
      { slug: "openrouter/anthropic-claude-opus-4", context_window: 200000 },
      { slug: "no-window" },
    ] });
    writeFileSync(path, catalog(872000));
    expect(catalogContextLimit("gpt-6-astra", path)).toBe(872000);
    expect(catalogContextLimit("google-vertex/gemini-4-argon", path)).toBe(1000000);
    expect(catalogContextLimit("no-window", path)).toBeNull();
    expect(catalogContextLimit("missing", path)).toBeNull();

    const limits = (m: string) => catalogContextLimit(m, path);
    const routed = buildLiveMeter(new URLSearchParams(), {
      entries: () => [row({ provider: "google-vertex", model: "gemini-4-argon", usage: { inputTokens: 100_000, outputTokens: 100 } })],
      contextLimit: limits,
    });
    expect(routed.status === 200 && routed.body.latest?.context).toEqual({
      usedTokens: 100_100, limitTokens: 1_000_000, percent: 10.01, reason: null,
    });
    const namespaced = buildLiveMeter(new URLSearchParams(), {
      entries: () => [row({ provider: "openrouter", model: "anthropic/claude-opus-4", usage: { inputTokens: 50_000, outputTokens: 0 } })],
      contextLimit: limits,
    });
    expect(namespaced.status === 200 && namespaced.body.latest?.context.limitTokens).toBe(200_000);
    // Routed bare id must not borrow an unrelated native model's window.
    const uncataloguedRouted = buildLiveMeter(new URLSearchParams(), {
      entries: () => [row({ provider: "relay", model: "gpt-6-astra" })],
      contextLimit: limits,
    });
    expect(uncataloguedRouted.status === 200 && uncataloguedRouted.body.latest?.context).toMatchObject({
      limitTokens: null, reason: "limit_unknown",
    });
    expect(catalogLimitCandidates({ provider: "openai", model: "gpt-6-astra" })).toEqual(["gpt-6-astra"]);
    expect(catalogLimitCandidates({ provider: "native", model: "gpt-6-astra" })).toEqual(["gpt-6-astra"]);
    expect(catalogLimitCandidates({
      provider: "combo",
      model: "combo/fast",
      attempts: [{ ordinal: 1, provider: "google-vertex", model: "gemini-4-argon", adapter: "google", status: 200, durationMs: 1, sendCount: 1, recoveryKinds: [], usageStatus: "reported" }],
    })).toEqual(["combo/fast", "google-vertex/gemini-4-argon"]);

    writeFileSync(path, catalog(400000));
    const later = new Date(Date.now() + 5000);
    utimesSync(path, later, later);
    expect(catalogContextLimit("gpt-6-astra", path)).toBe(400000);
    rmSync(path);
    expect(catalogContextLimit("gpt-6-astra", path)).toBeNull();
  });

  test("redirected requests, secondary Codex accounts, estimated limits, and combo targets resolve limits accurately", () => {
    const catalog: Record<string, number> = {
      "relay/large": 200_000,
      "backup/small": 64_000,
      "gpt-5.5": 1_050_000,
      "combo/fast": 128_000,
      "google-vertex/gemini-4-argon": 1_000_000,
    };
    const limits = (m: string) => catalog[m] ?? null;

    // Cross-provider redirect never borrows source limit; within-provider redirect never borrows source limit either.
    const crossRedirect = buildLiveMeter(new URLSearchParams(), {
      entries: () => [row({
        provider: "backup", model: "unlisted", requestedAlias: "relay/large",
        routeDecision: { routeKind: "explicit-provider", requestedModel: "relay/large",
          selected: { provider: "backup", model: "unlisted", reason: "blocked-model-redirect" }, candidates: [] },
      })],
      contextLimit: limits,
    });
    expect(crossRedirect.status === 200 && crossRedirect.body.latest?.context.reason).toBe("limit_unknown");

    const sameProviderRedirect = buildLiveMeter(new URLSearchParams(), {
      entries: () => [row({
        provider: "relay", model: "small", requestedAlias: "relay/large",
        routeDecision: { routeKind: "explicit-provider", requestedModel: "relay/large",
          selected: { provider: "relay", model: "small", reason: "blocked-model-redirect" }, candidates: [] },
      })],
      contextLimit: limits,
    });
    expect(sameProviderRedirect.status === 200 && sameProviderRedirect.body.latest?.context.reason).toBe("limit_unknown");

    const redirectKnownDest = buildLiveMeter(new URLSearchParams(), {
      entries: () => [row({
        provider: "backup", model: "small", requestedAlias: "relay/large",
        routeDecision: { routeKind: "explicit-provider", requestedModel: "relay/large",
          selected: { provider: "backup", model: "small", reason: "blocked-model-redirect" }, candidates: [] },
      })],
      contextLimit: limits,
    });
    expect(redirectKnownDest.status === 200 && redirectKnownDest.body.latest?.context.limitTokens).toBe(64_000);

    // Missing routeDecision or mismatched selected model fails closed on requestedAlias.
    expect(catalogLimitCandidates({ provider: "relay", model: "small", requestedAlias: "relay/large" })).toEqual(["relay/small"]);
    const missingDecision = buildLiveMeter(new URLSearchParams(), {
      entries: () => [row({ provider: "relay", model: "small", requestedAlias: "relay/large" })],
      contextLimit: limits,
    });
    expect(missingDecision.status === 200 && missingDecision.body.latest?.context.reason).toBe("limit_unknown");

    const mismatchedModelDecision = buildLiveMeter(new URLSearchParams(), {
      entries: () => [row({
        provider: "relay", model: "small", requestedAlias: "relay/large",
        routeDecision: { routeKind: "explicit-provider", requestedModel: "relay/large",
          selected: { provider: "relay", model: "other-model", reason: "explicit-provider-namespace" }, candidates: [] },
      })],
      contextLimit: limits,
    });
    expect(mismatchedModelDecision.status === 200 && mismatchedModelDecision.body.latest?.context.reason).toBe("limit_unknown");

    // Genuine model-alias matching the resolved destination still uses its catalog alias window.
    const legitimateAlias = buildLiveMeter(new URLSearchParams(), {
      entries: () => [row({
        provider: "relay", model: "claude-sonnet-4-6", requestedAlias: "relay/large",
        routeDecision: { routeKind: "explicit-provider", requestedModel: "relay/large",
          selected: { provider: "relay", model: "claude-sonnet-4-6", reason: "model-alias" }, candidates: [] },
      })],
      contextLimit: limits,
    });
    expect(legitimateAlias.status === 200 && legitimateAlias.body.latest?.context.limitTokens).toBe(200_000);

    // Secondary Codex account uses canonical provider "openai", while a custom routed provider named "openai-work" stays distinct.
    const secondaryAccount = buildLiveMeter(new URLSearchParams(), {
      entries: () => [row({ provider: "openai-work", canonicalProvider: "openai", model: "gpt-5.5" })],
      contextLimit: limits,
    });
    expect(secondaryAccount.status === 200 && secondaryAccount.body.latest?.context.limitTokens).toBe(1_050_000);

    const customSameName = buildLiveMeter(new URLSearchParams(), {
      entries: () => [row({ provider: "openai-work", model: "gpt-5.5" })],
      contextLimit: limits,
    });
    expect(customSameName.status === 200 && customSameName.body.latest?.context.reason).toBe("limit_unknown");

    // Estimated vendor contextWindow from contextBreakdown is rejected by the live meter; configured limits still work.
    const estimatedOnly = buildLiveMeter(new URLSearchParams(), {
      entries: () => [row({ provider: "custom-relay", model: "gpt-5.5", contextWindow: 1_050_000, contextWindowSource: "estimated" })],
      contextLimit: limits,
    });
    expect(estimatedOnly.status === 200 && estimatedOnly.body.latest?.context.reason).toBe("limit_unknown");

    // Combo uses serving target's logged/catalog window ahead of combo/fast's minimum admission bound.
    const comboLogged = buildLiveMeter(new URLSearchParams(), {
      entries: () => [row({
        provider: "combo", model: "combo/fast", contextWindow: 1_000_000, contextWindowSource: "configured",
        usage: { inputTokens: 100_000, outputTokens: 0 },
        attempts: [{ ordinal: 1, provider: "custom-big", model: "big-model", adapter: "openai-chat", status: 200, durationMs: 1, sendCount: 1, recoveryKinds: [], usageStatus: "reported" }],
      })],
      contextLimit: limits,
    });
    expect(comboLogged.status === 200 && comboLogged.body.latest?.context).toMatchObject({ limitTokens: 1_000_000, percent: 10 });
  });

  test("explicit openai/<model> namespace resolves qualified catalog limit only when trace confirms destination", () => {
    const qualifiedCatalog: Record<string, number> = {
      "openai/gpt-daybreak-blue-latest": 922_000,
    };
    const limits = (m: string) => qualifiedCatalog[m] ?? null;
    const confirmed = row({
      provider: "openai",
      model: "gpt-daybreak-blue-latest",
      requestedAlias: "openai/gpt-daybreak-blue-latest",
      routeDecision: {
        routeKind: "explicit-provider",
        requestedModel: "openai/gpt-daybreak-blue-latest",
        selected: {
          provider: "openai",
          model: "gpt-daybreak-blue-latest",
          reason: "explicit-provider-namespace",
        },
        candidates: [],
      },
    });
    expect(catalogLimitCandidates(confirmed)).toEqual([
      "gpt-daybreak-blue-latest",
      "openai/gpt-daybreak-blue-latest",
    ]);
    const ok = buildLiveMeter(new URLSearchParams(), { entries: () => [confirmed], contextLimit: limits });
    expect(ok.status === 200 && ok.body.latest?.context.limitTokens).toBe(922_000);

    const missingTrace = buildLiveMeter(new URLSearchParams(), {
      entries: () => [row({
        provider: "openai",
        model: "gpt-daybreak-blue-latest",
        requestedAlias: "openai/gpt-daybreak-blue-latest",
      })],
      contextLimit: limits,
    });
    expect(missingTrace.status === 200 && missingTrace.body.latest?.context.reason).toBe("limit_unknown");

    const mismatchedSlug = buildLiveMeter(new URLSearchParams(), {
      entries: () => [row({
        provider: "openai",
        model: "small",
        requestedAlias: "openai/gpt-daybreak-blue-latest",
        routeDecision: {
          routeKind: "explicit-provider",
          requestedModel: "openai/gpt-daybreak-blue-latest",
          selected: { provider: "openai", model: "small", reason: "explicit-provider-namespace" },
          candidates: [],
        },
      })],
      contextLimit: limits,
    });
    expect(mismatchedSlug.status === 200 && mismatchedSlug.body.latest?.context.reason).toBe("limit_unknown");

    const mismatchedProviderEntry = row({
      provider: "openai",
      model: "gpt-daybreak-blue-latest",
      requestedAlias: "openai/gpt-daybreak-blue-latest",
      routeDecision: {
        routeKind: "explicit-provider",
        requestedModel: "openai/gpt-daybreak-blue-latest",
        selected: { provider: "relay", model: "gpt-daybreak-blue-latest", reason: "explicit-provider-namespace" },
        candidates: [],
      },
    });
    expect(catalogLimitCandidates(mismatchedProviderEntry)).toEqual(["gpt-daybreak-blue-latest"]);
    const mismatchedProvider = buildLiveMeter(new URLSearchParams(), {
      entries: () => [mismatchedProviderEntry],
      contextLimit: limits,
    });
    expect(mismatchedProvider.status === 200 && mismatchedProvider.body.latest?.context.reason).toBe("limit_unknown");

    const reverseMismatchedEntry = row({
      provider: "relay",
      model: "gpt-daybreak-blue-latest",
      requestedAlias: "openai/gpt-daybreak-blue-latest",
      routeDecision: {
        routeKind: "explicit-provider",
        requestedModel: "openai/gpt-daybreak-blue-latest",
        selected: { provider: "openai", model: "gpt-daybreak-blue-latest", reason: "explicit-provider-namespace" },
        candidates: [],
      },
    });
    expect(catalogLimitCandidates(reverseMismatchedEntry)).toEqual(["relay/gpt-daybreak-blue-latest"]);
    const reverseMismatchedQualified = buildLiveMeter(new URLSearchParams(), {
      entries: () => [reverseMismatchedEntry],
      contextLimit: limits,
    });
    expect(reverseMismatchedQualified.status === 200 && reverseMismatchedQualified.body.latest?.context.reason).toBe("limit_unknown");
    const reverseMismatchedBare = buildLiveMeter(new URLSearchParams(), {
      entries: () => [reverseMismatchedEntry],
      contextLimit: (m: string) => ({ ...qualifiedCatalog, "gpt-daybreak-blue-latest": 922_000 }[m] ?? null),
    });
    expect(reverseMismatchedBare.status === 200 && reverseMismatchedBare.body.latest?.context.reason).toBe("limit_unknown");

    const secondaryAccountConfirmed = row({
      provider: "openai-work",
      canonicalProvider: "openai",
      model: "gpt-daybreak-blue-latest",
      requestedAlias: "openai/gpt-daybreak-blue-latest",
      routeDecision: {
        routeKind: "explicit-provider",
        requestedModel: "openai/gpt-daybreak-blue-latest",
        selected: { provider: "openai", model: "gpt-daybreak-blue-latest", reason: "explicit-provider-namespace" },
        candidates: [],
      },
    });
    expect(catalogLimitCandidates(secondaryAccountConfirmed)).toEqual([
      "gpt-daybreak-blue-latest",
      "openai/gpt-daybreak-blue-latest",
    ]);
    const secondaryOk = buildLiveMeter(new URLSearchParams(), {
      entries: () => [secondaryAccountConfirmed],
      contextLimit: limits,
    });
    expect(secondaryOk.status === 200 && secondaryOk.body.latest?.context.limitTokens).toBe(922_000);

    const redirected = buildLiveMeter(new URLSearchParams(), {
      entries: () => [row({
        provider: "openai",
        model: "gpt-daybreak-blue-latest",
        requestedAlias: "openai/gpt-daybreak-blue-latest",
        routeDecision: {
          routeKind: "explicit-provider",
          requestedModel: "openai/gpt-daybreak-blue-latest",
          selected: { provider: "openai", model: "gpt-daybreak-blue-latest", reason: "blocked-model-redirect" },
          candidates: [],
        },
      })],
      contextLimit: limits,
    });
    expect(redirected.status === 200 && redirected.body.latest?.context.reason).toBe("limit_unknown");
  });

  test("restart-hydrated secondary Codex rows keep the trace provider for plain lookups but never for alias evidence", () => {
    const model = "gpt-daybreak-blue-latest";
    const qualified = `openai/${model}`;
    // Hydrate through the real usage-ledger projection: canonicalProvider is not persisted, provider keeps the account label.
    const hydrate = (requestedAlias?: string): RequestLogEntry => requestLogEntryFromPersistedUsage(normalizeUsageEntryForTest({
      requestId: `restart-${requestedAlias ? "alias" : "plain"}`,
      timestamp: 1,
      provider: "openai-work",
      canonicalProvider: "openai",
      model,
      ...(requestedAlias ? { requestedAlias } : {}),
      status: 200,
      durationMs: 1,
      usageStatus: "reported",
      usage: { inputTokens: 100, outputTokens: 1 },
      routeDecision: buildRouteDecisionTrace(requestedAlias
        ? {
          requestedModel: requestedAlias,
          routeKind: "explicit-provider",
          selected: { provider: "openai", model, reason: "explicit-provider-namespace" },
        }
        : {
          requestedModel: model,
          routeKind: "default-provider",
          selected: { provider: "openai", model, reason: "default-provider" },
        }),
    } as never));

    // S4: plain restart row -> lookup provider falls back to the trace (openai), bare catalog window resolves.
    const plain = hydrate();
    expect(plain.provider).toBe("openai-work");
    expect(plain.canonicalProvider).toBeUndefined();
    expect(catalogLimitCandidates(plain)).toEqual([model]);
    const plainMeter = buildLiveMeter(new URLSearchParams(), {
      entries: () => [plain],
      contextLimit: (m: string) => (m === model ? 922_000 : null),
    });
    expect(plainMeter.status === 200 && plainMeter.body.latest?.context.limitTokens).toBe(922_000);

    // S6: restart row routed by an explicit openai/<model> selector. The ledger drops requestedAlias too, but the
    // trace still says a provider namespace chose the route, so the trace provider cannot stand in for openai-work.
    const aliased = hydrate(qualified);
    expect(aliased.provider).toBe("openai-work");
    expect(aliased.canonicalProvider).toBeUndefined();
    expect(aliased.requestedAlias).toBeUndefined();
    expect(aliased.routeDecision?.selected.reason).toBe("explicit-provider-namespace");
    // Same row before restart, logged without canonicalProvider but still carrying its alias.
    const aliasedLive: RequestLogEntry = { ...aliased, requestedAlias: qualified };
    for (const entry of [aliased, aliasedLive]) {
      expect(catalogLimitCandidates(entry)).toEqual([`openai-work/${model}`]);
      const qualifiedOnly = buildLiveMeter(new URLSearchParams(), {
        entries: () => [entry],
        contextLimit: (m: string) => (m === qualified ? 922_000 : null),
      });
      expect(qualifiedOnly.status === 200 && qualifiedOnly.body.latest?.context.reason).toBe("limit_unknown");
      // Known limitation until canonicalProvider is persisted: without it the row is indistinguishable from a relay
      // row whose trace claims openai, so even a bare catalog window stays unknown for alias-routed rows.
      const withBare = buildLiveMeter(new URLSearchParams(), {
        entries: () => [entry],
        contextLimit: (m: string) => (m === model || m === qualified ? 922_000 : null),
      });
      expect(withBare.status === 200 && withBare.body.latest?.context.reason).toBe("limit_unknown");
    }
  });

  test("catalog lookup follows the serving provider for every route kind, before and after restart hydration", () => {
    type Trace = Parameters<typeof buildRouteDecisionTrace>[0];
    const policyTrace = (provider: string, model: string): Trace => ({
      requestedModel: "policy/daily", routeKind: "policy", profile: { id: "daily", revision: "rev-1" },
      selected: { provider, model, reason: "policy-selected" },
    });
    const attempt = (provider: string, model: string, ordinal: number) => ({
      ordinal, provider, model, adapter: "openai-chat" as const, status: 200, durationMs: 1, sendCount: 1,
      recoveryKinds: [], usageStatus: "reported" as const,
    });
    // The live row and the same row after the usage-ledger round trip must resolve the same window.
    const both = (live: Partial<RequestLogEntry> & { routeDecision?: Trace }): RequestLogEntry[] => {
      const row = {
        requestId: "route-kind", timestamp: 1, status: 200, durationMs: 1, usageStatus: "reported",
        usage: { inputTokens: 100, outputTokens: 1 }, ...live,
        ...(live.routeDecision ? { routeDecision: buildRouteDecisionTrace(live.routeDecision) } : {}),
      } as RequestLogEntry;
      const hydrated = requestLogEntryFromPersistedUsage(normalizeUsageEntryForTest(row as never));
      expect(hydrated.canonicalProvider).toBeUndefined();
      expect(hydrated.requestedAlias).toBeUndefined();
      return [row, hydrated];
    };
    const expectWindow = (rows: RequestLogEntry[], catalog: Record<string, number>, slugs: string[], want: number | "limit_unknown") => {
      for (const entry of rows) {
        expect(catalogLimitCandidates(entry)).toEqual(slugs);
        const meter = buildLiveMeter(new URLSearchParams(), { entries: () => [entry], contextLimit: (m: string) => catalog[m] ?? null });
        const context = meter.status === 200 ? meter.body.latest?.context : undefined;
        expect(want === "limit_unknown" ? context?.reason : context?.limitTokens).toBe(want);
      }
    };

    // S8: policy fallback served by another provider; the trace keeps the initial pick relay-a/model-a.
    expectWindow(both({
      provider: "relay-b", model: "model-b", requestedModel: "policy/daily", requestedAlias: "relay-b/model-b",
      routeDecision: policyTrace("relay-a", "model-a"),
    }), { "relay-b/model-b": 128_000, "relay-a/model-a": 64_000 }, ["relay-b/model-b"], 128_000);

    // S9: policy fallback to the same model on another provider never reads the initial pick's window.
    expectWindow(both({
      provider: "relay-b", model: "model-x", requestedModel: "policy/daily",
      routeDecision: policyTrace("relay-a", "model-x"),
    }), { "relay-b/model-x": 128_000, "relay-a/model-x": 64_000 }, ["relay-b/model-x"], 128_000);

    // Policy pick served by a secondary Codex account: the account label proves the trace provider.
    expectWindow(both({
      provider: "openai-pa1b2c3", canonicalProvider: "openai", accountLogLabel: "pa1b2c3", model: "gpt-daybreak-blue-latest",
      requestedModel: "policy/daily", routeDecision: policyTrace("openai", "gpt-daybreak-blue-latest"),
    }), { "gpt-daybreak-blue-latest": 922_000 }, ["gpt-daybreak-blue-latest"], 922_000);

    // Policy fallback to a custom provider that merely shares the prefix is not the trace's account.
    const customFallback = both({
      provider: "openai-work", model: "gpt-daybreak-blue-latest", requestedModel: "policy/daily",
      routeDecision: policyTrace("openai", "gpt-daybreak-blue-latest"),
    });
    expectWindow(customFallback, { "gpt-daybreak-blue-latest": 922_000 }, ["openai-work/gpt-daybreak-blue-latest"], "limit_unknown");

    // S10: combo rows keep their attempts across restart and resolve the serving attempt.
    const comboTrace: Trace = { requestedModel: "combo/fast", routeKind: "combo", selected: { provider: "relay-a", model: "model-a", reason: "combo-pick" } };
    expectWindow(both({
      provider: "combo", model: "combo/fast", attempts: [attempt("relay-a", "model-a", 1), attempt("relay-b", "model-b", 2)], routeDecision: comboTrace,
    }), { "relay-a/model-a": 64_000, "relay-b/model-b": 128_000 }, ["combo/fast", "relay-b/model-b"], 128_000);
    expectWindow(both({
      provider: "combo", model: "combo/fast", attempts: [attempt("relay-a", "model-a", 1)], routeDecision: comboTrace,
    }), { "relay-a/model-a": 64_000 }, ["combo/fast", "relay-a/model-a"], 64_000);

    // S11: explicit-account traces are built from the final route and name the canonical provider.
    expectWindow(both({
      provider: "openai-pa1b2c3", canonicalProvider: "openai", accountLogLabel: "pa1b2c3", model: "gpt-daybreak-blue-latest",
      requestedModel: "openai-pa1b2c3/gpt-daybreak-blue-latest", requestedAlias: "openai-pa1b2c3/gpt-daybreak-blue-latest",
      routeDecision: {
        requestedModel: "openai-pa1b2c3/gpt-daybreak-blue-latest", routeKind: "explicit-account",
        selected: { provider: "openai", model: "gpt-daybreak-blue-latest", accountRef: "pa1b2c3", reason: "account-namespace" },
      },
    }), { "gpt-daybreak-blue-latest": 922_000 }, ["gpt-daybreak-blue-latest"], 922_000);

    // Redirect: the trace names the redirect destination, never the requested source.
    expectWindow(both({
      provider: "backup", model: "small", requestedModel: "relay/large", requestedAlias: "relay/large",
      routeDecision: { requestedModel: "relay/large", routeKind: "explicit-provider", selected: { provider: "backup", model: "small", reason: "blocked-model-redirect" } },
    }), { "backup/small": 64_000, "relay/large": 200_000 }, ["backup/small"], 64_000);
  });

  test("restart-hydrated Codex pool rows recover their canonical provider only from a Codex pool account label", () => {
    const model = "gpt-daybreak-blue-latest";
    const label = "pa1b2c3";
    const pool = `openai-${label}`;
    type Trace = Parameters<typeof buildRouteDecisionTrace>[0];
    const policyTrace: Trace = {
      requestedModel: "policy/daily", routeKind: "policy", profile: { id: "daily", revision: "rev-1" },
      selected: { provider: "relay-a", model: "model-a", reason: "policy-selected" },
    };
    const restart = (live: Partial<RequestLogEntry> & { routeDecision: Trace }): RequestLogEntry[] => {
      const row = {
        requestId: "codex-pool", timestamp: 1, status: 200, durationMs: 1, usageStatus: "reported",
        usage: { inputTokens: 100, outputTokens: 1 }, ...live, routeDecision: buildRouteDecisionTrace(live.routeDecision),
      } as RequestLogEntry;
      const hydrated = requestLogEntryFromPersistedUsage(normalizeUsageEntryForTest(row as never));
      expect(hydrated.canonicalProvider).toBeUndefined();
      expect(hydrated.requestedAlias).toBeUndefined();
      // A Codex pool label survives the round trip; labels outside the account-label contract do not.
      if (live.accountLogLabel === label) expect(hydrated.accountLogLabel).toBe(label);
      return [row, hydrated];
    };
    const windowOf = (entry: RequestLogEntry, catalog: Record<string, number>) => {
      const meter = buildLiveMeter(new URLSearchParams(), { entries: () => [entry], contextLimit: (m: string) => catalog[m] ?? null });
      const context = meter.status === 200 ? meter.body.latest?.context : undefined;
      return context?.limitTokens ?? context?.reason;
    };
    const bare = { [model]: 922_000 };

    // F1: policy initial pick relay-a fails, a secondary Codex account serves the fallback.
    for (const entry of restart({
      provider: pool, canonicalProvider: "openai", accountLogLabel: label, model,
      requestedModel: "policy/daily", requestedAlias: `openai/${model}`, routeDecision: policyTrace,
    })) {
      expect(catalogLimitCandidates(entry)).toEqual([model]);
      expect(windowOf(entry, bare)).toBe(922_000);
    }

    // F2: a configured model alias resolved to openai and served by a secondary Codex account.
    const [aliasLive, aliasRestart] = restart({
      provider: pool, canonicalProvider: "openai", accountLogLabel: label, model,
      requestedModel: "review-shortcut", requestedAlias: "review-shortcut",
      routeDecision: {
        requestedModel: "review-shortcut", routeKind: "explicit-provider",
        selected: { provider: "openai", model, reason: "model-alias" },
      },
    });
    expect(catalogLimitCandidates(aliasLive!)).toEqual([model, "review-shortcut"]);
    expect(catalogLimitCandidates(aliasRestart!)).toEqual([model]);
    for (const entry of [aliasLive!, aliasRestart!]) expect(windowOf(entry, bare)).toBe(922_000);

    // S6 with a Codex pool label: the bare window is recovered, and the persisted requestedModel
    // (`openai/<model>`, corroborated by the proven provider and the row's model) restores the qualified one.
    const [nsLive, nsRestart] = restart({
      provider: pool, canonicalProvider: "openai", accountLogLabel: label, model,
      requestedModel: `openai/${model}`, requestedAlias: `openai/${model}`,
      routeDecision: {
        requestedModel: `openai/${model}`, routeKind: "explicit-provider",
        selected: { provider: "openai", model, reason: "explicit-provider-namespace" },
      },
    });
    expect(windowOf(nsLive!, { [`openai/${model}`]: 922_000 })).toBe(922_000);
    expect(windowOf(nsRestart!, { [`openai/${model}`]: 922_000 })).toBe(922_000);
    expect(windowOf(nsRestart!, bare)).toBe(922_000);

    // Counter-examples: labels outside the Codex pool family, or a provider that does not end in the
    // label, are custom providers sharing a prefix and are never folded into openai.
    for (const [provider, accountLogLabel] of [
      ["openai-foo", "foo"],
      ["openai-oa1b2c3", "oa1b2c3"],
      ["openai-work", label],
    ] as const) {
      for (const entry of restart({ provider, accountLogLabel, model, requestedModel: "policy/daily", routeDecision: {
        ...policyTrace, selected: { provider: "openai", model, reason: "policy-selected" },
      } })) {
        expect(catalogLimitCandidates(entry)).toEqual([`${provider}/${model}`]);
        expect(windowOf(entry, bare)).toBe("limit_unknown");
      }
    }
  });

  test("account labels fold only exact openai-<label>, and a persisted namespace selector is re-verified like a live alias", () => {
    const model = "gpt-daybreak-blue-latest";
    const qualified = `openai/${model}`;
    const hydrate = (row: Partial<RequestLogEntry>): RequestLogEntry => requestLogEntryFromPersistedUsage(normalizeUsageEntryForTest({
      requestId: "account-boundary", timestamp: 1, status: 200, durationMs: 1, usageStatus: "reported",
      usage: { inputTokens: 100, outputTokens: 1 }, ...row,
    } as never));
    const windowOf = (entry: RequestLogEntry, catalog: Record<string, number>) => {
      const meter = buildLiveMeter(new URLSearchParams(), { entries: () => [entry], contextLimit: (m: string) => catalog[m] ?? null });
      const context = meter.status === 200 ? meter.body.latest?.context : undefined;
      return context?.limitTokens ?? context?.reason;
    };

    // F3: a custom provider that merely ends in a Codex pool label keeps its own name.
    const custom = "openai-work-pa1b2c3";
    const customRow = {
      provider: custom, accountLogLabel: "pa1b2c3", model, requestedModel: `${custom}/${model}`,
      routeDecision: buildRouteDecisionTrace({
        requestedModel: `${custom}/${model}`, routeKind: "explicit-provider",
        selected: { provider: custom, model, reason: "explicit-provider-namespace" },
      }),
    };
    const customCatalog = { [`${custom}/${model}`]: 128_000, [`openai-work/${model}`]: 64_000 };
    for (const entry of [customRow as RequestLogEntry, hydrate(customRow)]) {
      expect(entry.accountLogLabel).toBe("pa1b2c3");
      expect(catalogLimitCandidates(entry)).toEqual([`${custom}/${model}`]);
      expect(windowOf(entry, customCatalog)).toBe(128_000);
    }

    // F4: main account explicit openai/<model>, only the qualified slug has a window. The ledger drops
    // requestedAlias but keeps requestedModel, which names the row's own provider and model.
    const namespaceTrace = buildRouteDecisionTrace({
      requestedModel: qualified, routeKind: "explicit-provider",
      selected: { provider: "openai", model, reason: "explicit-provider-namespace" },
    });
    const mainRow = { provider: "openai", accountLogLabel: "main", model, requestedModel: qualified, requestedAlias: qualified, routeDecision: namespaceTrace };
    const mainRestart = hydrate(mainRow);
    expect(mainRestart.requestedAlias).toBeUndefined();
    expect(mainRestart.requestedModel).toBe(qualified);
    for (const entry of [mainRow as RequestLogEntry, mainRestart]) {
      expect(catalogLimitCandidates(entry)).toEqual([model, qualified]);
      expect(windowOf(entry, { [qualified]: 922_000 })).toBe(922_000);
    }

    // The restored selector gets no free pass: without a trace it still fails closed, and a selector
    // naming a provider other than the row's own is never offered.
    const { routeDecision: _trace, ...withoutTrace } = mainRow;
    expect(windowOf(hydrate(withoutTrace), { [qualified]: 922_000 })).toBe("limit_unknown");
    const relayRestart = hydrate({ ...mainRow, provider: "relay", accountLogLabel: undefined });
    expect(catalogLimitCandidates(relayRestart)).toEqual([`relay/${model}`]);
    expect(windowOf(relayRestart, { [qualified]: 922_000, [model]: 922_000 })).toBe("limit_unknown");
  });

  test("Anthropic pool account rows keep their anthropic window across restart on policy, namespace and alias routes", async () => {
    const model = "claude-review-model";
    const alias = "review-anthropic-shortcut";
    const qualified = `anthropic/${model}`;
    const config = {
      port: 0, defaultProvider: "anthropic",
      providers: { anthropic: { adapter: "anthropic", authMode: "oauth", baseUrl: "https://api.anthropic.com", models: [model], modelAliases: { [model]: alias } } },
      routingProfiles: { daily: { candidates: [{ provider: "anthropic", model }] } },
    } as never;
    const windowOf = (entry: RequestLogEntry, catalog: Record<string, number>) => {
      const meter = buildLiveMeter(new URLSearchParams(), { entries: () => [entry], contextLimit: (m: string) => catalog[m] ?? null });
      const context = meter.status === 200 ? meter.body.latest?.context : undefined;
      return context?.limitTokens ?? context?.reason;
    };
    // Real projection: route, final normalization, the pool account provider name written at the
    // request-transport seam, the final log row, then the usage-ledger round trip a restart replays.
    const project = async (selector: string) => {
      const route = routeModel(config, selector);
      const body = { model: selector, input: "hello", stream: false };
      const req = new Request("http://localhost/v1/responses", { method: "POST", body: JSON.stringify(body) });
      const context: Record<string, unknown> = { requestedModel: selector, usage: { inputTokens: 100, outputTokens: 1 } };
      await applyFinalRouteRequestNormalization({ parsed: parseRequest(body as never), route, config, req, logCtx: context as never, inboundWire: "responses" } as never);
      context.provider = formatAnthropicProviderForLog(route.providerName, "review-fixture-account", config);
      let live: RequestLogEntry | undefined;
      addFinalRequestLog(`anthropic-pool-${selector}`, 1, context as never, 200, undefined, (entry: unknown) => { live = entry as RequestLogEntry; });
      const hydrated = requestLogEntryFromPersistedUsage(normalizeUsageEntryForTest(live as never));
      expect(hydrated.canonicalProvider).toBeUndefined();
      expect(hydrated.accountTag).toMatch(/^p[0-9a-f]{6}$/);
      expect(hydrated.provider).toBe(`anthropic-${hydrated.accountTag}`);
      return [live!, hydrated] as const;
    };
    for (const selector of ["policy/daily", qualified, alias]) {
      for (const entry of await project(selector)) {
        expect(windowOf(entry, { [qualified]: 128_000 })).toBe(128_000);
      }
    }

    // Only whitelisted pool bases fold: the same tag on any other provider name keeps that name.
    const { routeDecision: _trace, ...plain } = (await project(qualified))[1];
    for (const provider of ["relay-p2fdd0e", "anthropic-work-p2fdd0e"]) {
      const other = { ...plain, provider, accountTag: "p2fdd0e" } as RequestLogEntry;
      expect(catalogLimitCandidates(other)).toEqual([`${provider}/${model}`]);
      expect(windowOf(other, { [qualified]: 128_000, [model]: 128_000 })).toBe("limit_unknown");
    }
  });

  test("a configured provider named like an Anthropic pool account reads its own window first", async () => {
    const model = "claude-review-model";
    const custom = "anthropic-pabcdef";
    const config = {
      port: 0, defaultProvider: custom,
      providers: { [custom]: { adapter: "anthropic", authMode: "api-key", apiKey: "test", baseUrl: "https://api.anthropic.com", models: [model] } },
    } as never;
    const route = routeModel(config, `${custom}/${model}`);
    expect(route.providerName).toBe(custom);
    const body = { model: `${custom}/${model}`, input: "hello", stream: false };
    const req = new Request("http://localhost/v1/responses", { method: "POST", body: JSON.stringify(body) });
    const context: Record<string, unknown> = { requestedModel: `${custom}/${model}`, usage: { inputTokens: 100, outputTokens: 1 } };
    await applyFinalRouteRequestNormalization({ parsed: parseRequest(body as never), route, config, req, logCtx: context as never, inboundWire: "responses" } as never);
    context.provider = route.providerName;
    let live: RequestLogEntry | undefined;
    addFinalRequestLog("custom-pool-shaped", 1, context as never, 200, undefined, (entry: unknown) => { live = entry as RequestLogEntry; });
    const hydrated = requestLogEntryFromPersistedUsage(normalizeUsageEntryForTest(live as never));
    expect(hydrated.provider).toBe(custom);
    expect(hydrated.accountTag).toBe("pabcdef");
    const windowOf = (entry: RequestLogEntry, catalog: Record<string, number>) => {
      const meter = buildLiveMeter(new URLSearchParams(), { entries: () => [entry], contextLimit: (m: string) => catalog[m] ?? null });
      const ctx = meter.status === 200 ? meter.body.latest?.context : undefined;
      return ctx?.limitTokens ?? ctx?.reason;
    };
    for (const entry of [live!, hydrated]) {
      expect(windowOf(entry, { [`${custom}/${model}`]: 64_000, [`anthropic/${model}`]: 128_000 })).toBe(64_000);
      // Accepted residual risk: the same name with no window of its own reads the Anthropic window.
      expect(windowOf(entry, { [`anthropic/${model}`]: 128_000 })).toBe(128_000);
    }
  });
});

describe("data-plane admission and CORS", () => {
  afterEach(() => resetLiveRoutingObservedForTests());
  const key = { id: "k", name: "k", key: "ocx_data_livemeterkey", createdAt: "2026-01-01" };
  const loopback = { hostname: "127.0.0.1", corsAllowOrigins: [], apiKeys: [] };
  const remote = { hostname: "0.0.0.0", corsAllowOrigins: [], apiKeys: [key] };
  const get = (url: string, headers: Record<string, string> = {}) => new Request(url, { headers });

  test("loopback needs no key and answers the Codex desktop origin with that exact origin", async () => {
    const res = await handleLiveMeterData(get("http://127.0.0.1:1/v1/usage/live", { origin: "app://-", host: "127.0.0.1:1" }), loopback, deps);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("app://-");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect((await res.json()).latest.client).toBe("claude_code");
  });

  test("loopback still refuses a rebinding Host and any other foreign origin", async () => {
    const rebound = await handleLiveMeterData(get("http://evil.test/v1/usage/live", { origin: "app://-", host: "evil.test" }), loopback, deps);
    expect(rebound.status).toBe(403);
    const foreign = await handleLiveMeterData(get("http://127.0.0.1:1/v1/usage/live", { origin: "https://evil.test", host: "127.0.0.1:1" }), loopback, deps);
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get("access-control-allow-origin")).not.toBe("https://evil.test");
  });

  test("a non-loopback bind without a data key is rejected, with a key it is served", async () => {
    const anon = await handleLiveMeterData(get("http://10.0.0.2:1/v1/usage/live", { origin: "app://-" }), remote, deps);
    expect(anon.status).toBe(401);
    expect(anon.headers.get("access-control-allow-origin")).not.toBe("app://-");
    const wrong = await handleLiveMeterData(get("http://10.0.0.2:1/v1/usage/live", { "x-opencodex-api-key": "nope" }), remote, deps);
    expect(wrong.status).toBe(401);
    for (const headers of [{ "x-opencodex-api-key": key.key }, { authorization: `Bearer ${key.key}` }, { "x-api-key": key.key }]) {
      const ok = await handleLiveMeterData(get("http://10.0.0.2:1/v1/usage/live", { origin: "app://-", ...headers }), remote, deps);
      expect(ok.status).toBe(200);
      expect(ok.headers.get("access-control-allow-origin")).toBe("app://-");
    }
  });

  test("a configured key sees only its own rows; the operator sees every row", async () => {
    const other = { ...key, id: "k2", key: "ocx_data_livemeterother" };
    const config = { ...remote, apiKeys: [key, other] };
    const own = [row({ timestamp: 100, apiKeyId: "k" }), row({ timestamp: 200, apiKeyId: "k2", client: "claude_code" }), row({ timestamp: 300 })];
    const scoped = { ...deps, entries: () => own };
    const read = async (secret: string, query = "") => (await handleLiveMeterData(
      get(`http://10.0.0.2:1/v1/usage/live${query}`, { "x-opencodex-api-key": secret }), config, scoped)).json();
    const mine = await read(key.key);
    expect(mine.latest.timestamp).toBe(100);
    expect(Object.keys(mine.byClient)).toEqual(["codex"]);
    expect((await read(other.key)).latest.timestamp).toBe(200);
    expect((await read(key.key, "?client=claude")).latest).toBeNull();
    const operator = buildLiveMeter(new URLSearchParams(), scoped, { kind: "loopback", source: "loopback" });
    expect(operator.status === 200 && operator.body.latest?.timestamp).toBe(300);
  });

  test("the app origin is not admitted anywhere else: the data-plane origin policy is unchanged", () => {
    expect(isAllowedRequestOrigin(get("http://127.0.0.1:1/v1/models", { origin: "app://-", host: "127.0.0.1:1" }), loopback)).toBe(false);
  });

  test("preflight answers only the Codex desktop origin, with GET only and the exact origin", () => {
    const pre = (headers: Record<string, string>, config = loopback) => liveMeterPreflight(new Request("http://127.0.0.1:1/v1/usage/live", { method: "OPTIONS", headers }), config);
    const ok = pre({ origin: "app://-", host: "127.0.0.1:1", "access-control-request-headers": "x-opencodex-api-key" });
    expect(ok?.status).toBe(204);
    expect(ok?.headers.get("access-control-allow-origin")).toBe("app://-");
    expect(ok?.headers.get("access-control-allow-methods")).toBe("GET, OPTIONS");
    expect(ok?.headers.get("access-control-allow-headers")).toContain("X-OpenCodex-API-Key");
    expect(pre({ origin: "https://evil.test", host: "127.0.0.1:1" })).toBeNull();
    expect(pre({ host: "127.0.0.1:1" })).toBeNull();
    expect(pre({ origin: "app://-", host: "evil.test" })).toBeNull();
  });

  test("only an admitted 200 live-meter read marks live routing as observed", async () => {
    resetLiveRoutingObservedForTests();
    expect(isLiveRoutingRecentlyObserved()).toBe(false);
    expect((await handleLiveMeterData(get("http://10.0.0.2:1/v1/usage/live", { origin: "app://-" }), remote, deps)).status).toBe(401);
    expect(isLiveRoutingRecentlyObserved()).toBe(false);
    expect((await handleLiveMeterData(get("http://127.0.0.1:1/v1/usage/live", { origin: "https://evil.test", host: "127.0.0.1:1" }), loopback, deps)).status).toBe(403);
    expect(isLiveRoutingRecentlyObserved()).toBe(false);
    expect((await handleLiveMeterData(get("http://127.0.0.1:1/v1/usage/live?client=bogus", { origin: "app://-", host: "127.0.0.1:1" }), loopback, deps)).status).toBe(400);
    expect(isLiveRoutingRecentlyObserved()).toBe(false);
    expect((await handleLiveMeterData(get("http://127.0.0.1:1/v1/usage/live", { origin: "app://-", host: "127.0.0.1:1" }), loopback, deps)).status).toBe(200);
    expect(isLiveRoutingRecentlyObserved()).toBe(true);
  });
});

describe("running server", () => {
  const envKeys = ["OPENCODEX_HOME", "OPENCODEX_API_AUTH_TOKEN", "OPENCODEX_ADMIN_AUTH_TOKEN"] as const;
  let saved: Record<string, string | undefined>;
  let home: string;
  let codex: IsolatedCodexHome;
  let server: ReturnType<typeof startServer> | undefined;

  beforeEach(() => {
    saved = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
    home = mkdtempSync(join(tmpdir(), "ocx-live-meter-server-"));
    codex = installIsolatedCodexHome();
    process.env.OPENCODEX_HOME = home;
    delete process.env.OPENCODEX_API_AUTH_TOKEN;
    saveConfig({ ...getDefaultConfig(), port: 0, hostname: "127.0.0.1", providers: {} });
    clearRequestLogsForTests();
    resetLiveRoutingObservedForTests();
  });
  afterEach(async () => {
    await server?.stop(true);
    server = undefined;
    clearRequestLogsForTests();
    resetLiveRoutingObservedForTests();
    for (const k of envKeys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    codex.restore();
    await removeTreeAfterBackgroundWork(home);
  }, BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS);

  test("the route, its preflight and the rest of the data plane behave as specified for app://-", async () => {
    server = startServer(0);
    getRequestLogEntries().push(row({ timestamp: Date.now(), model: "unlisted-model" }));
    const base = server.url;
    const app = { origin: "app://-" };
    const res = await fetch(new URL("/v1/usage/live", base), { headers: app });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("app://-");
    const body = await res.json();
    expect(body.latest).toMatchObject({ model: "unlisted-model", speed: { value: 100, reason: null }, context: { reason: "limit_unknown" } });
    expect(body.byClient.codex.model).toBe("unlisted-model");

    const pre = await fetch(new URL("/v1/usage/live", base), { method: "OPTIONS", headers: { ...app, "access-control-request-method": "GET" } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("app://-");

    const models = await fetch(new URL("/v1/models", base), { headers: app });
    expect(models.status).toBe(403);
    const otherPre = await fetch(new URL("/v1/models", base), { method: "OPTIONS", headers: { ...app, "access-control-request-method": "GET" } });
    expect(otherPre.status).toBe(403);
    const postRes = await fetch(new URL("/v1/usage/live", base), { method: "POST", headers: app });
    expect(postRes.status).not.toBe(200);
  }, 60000);

  test("context breakdown scanning stays idle until /v1/usage/live or Live routing /api/logs?live=1 is read", async () => {
    process.env.OPENCODEX_ADMIN_AUTH_TOKEN = "admin-secret";
    const admin = { "x-opencodex-api-key": "admin-secret" };
    server = startServer(0);
    const base = server.url;
    const json = { "content-type": "application/json" };
    const sendAllThreeWires = async () => {
      await fetch(new URL("/v1/responses", base), {
        method: "POST",
        headers: json,
        body: JSON.stringify({ model: "missing-model", input: "hello world from responses" }),
      });
      await fetch(new URL("/v1/chat/completions", base), {
        method: "POST",
        headers: json,
        body: JSON.stringify({ model: "missing-model", messages: [{ role: "user", content: "hello world from chat" }] }),
      });
      await fetch(new URL("/v1/messages", base), {
        method: "POST",
        headers: json,
        body: JSON.stringify({ model: "missing-model", max_tokens: 16, messages: [{ role: "user", content: "hello world from messages" }] }),
      });
    };

    // Idle at startup: none of the three inbound wires scan prompt bodies.
    await sendAllThreeWires();
    const idleRows = getRequestLogEntries();
    expect(idleRows.length).toBeGreaterThanOrEqual(3);
    for (const entry of idleRows) expect(entry.contextBreakdown).toBeUndefined();

    // Plain /api/logs reads (Home, Logs, CLI) do not activate scanning.
    expect((await fetch(new URL("/api/logs?limit=5", base), { headers: admin })).status).toBe(200);
    expect(isLiveRoutingRecentlyObserved()).toBe(false);

    // Reading GET /v1/usage/live activates context-breakdown scanning for subsequent turns.
    expect((await fetch(new URL("/v1/usage/live", base), { headers: { origin: "app://-" } })).status).toBe(200);
    expect(isLiveRoutingRecentlyObserved()).toBe(true);
    clearRequestLogsForTests();
    await sendAllThreeWires();
    const liveMeterRows = getRequestLogEntries();
    expect(liveMeterRows.length).toBeGreaterThanOrEqual(3);
    expect(liveMeterRows.filter(entry => entry.contextBreakdown !== undefined).length).toBe(3);

    // Polling GET /api/logs?live=1 from the Live routing tab also activates scanning.
    resetLiveRoutingObservedForTests();
    clearRequestLogsForTests();
    expect(isLiveRoutingRecentlyObserved()).toBe(false);
    expect((await fetch(new URL("/api/logs?limit=5&live=1", base), { headers: admin })).status).toBe(200);
    expect(isLiveRoutingRecentlyObserved()).toBe(true);
    await sendAllThreeWires();
    const liveTabRows = getRequestLogEntries();
    expect(liveTabRows.filter(entry => entry.contextBreakdown !== undefined).length).toBe(3);
  }, 60000);
});
