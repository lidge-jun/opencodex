/**
 * JEV quota pacing on the wire.
 *
 * Drives the real Responses handler through a JEV combo to the canonical ChatGPT backend and
 * reads the outbound `/responses` body. The serving account is the native main account, whose
 * quota evidence arrives through the same publication slot production uses.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { capturePoolQuotaWriter, isPoolQuotaWriterLive, saveCodexAccountCredential, saveCodexAccountCredentialIfGeneration } from "../../src/codex/account-store";
import { clearAccountQuota, setAccountQuotaFromParsed } from "../../src/codex/quota";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { clearPoolRotationState } from "../../src/codex/pool-rotation";
import { clearPoolRecoveryState } from "../../src/routing/probe-lease";
import { resetCodexAccountEgressConfigForTests } from "../../src/codex/account-egress-runtime";
import { removeTreeAfterBackgroundWork } from "../helpers/remove-tree";
import { resolveCodexModelEntitlements, resetCodexModelEntitlementCacheForTests } from "../../src/codex/model-entitlements";
import { normalizeJevQuotaPacingReport } from "../../src/lib/jev-quota-pacing-report";
import { captureMainQuotaDispatch, clearMainAccountCredentialPresence, isMainQuotaDispatchLive, observeMainQuotaCredential, observeMainQuotaIdentity, peekMainDecisionRow } from "../../src/codex/main-account-cache";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { deactivateJevQuotaActivation, reconcileJevQuotaActivation } from "../../src/combos/jev-quota-activation";
import { jevQuotaCandidates } from "../../src/combos/jev-quota-route";
import { chooseJevPacedTier } from "../../src/combos/jev-quota-pacing";
import { jevPacingHistoryActive, jevPacingModelKey, noteJevPacingSend, readJevPacingSeries, recordJevPacingWindows, resetJevPacingHistoryForTests, settleJevPacingHistoryPersistenceForTests } from "../../src/combos/jev-quota-pacing-history";
import { notifyCodexStoreLoaded, publishDecisionAccountQuota } from "../../src/lib/decision-quota-sink";
import type { CodexAuthContext } from "../../src/codex/auth-context";
import { CodexDaybreakSelectionError, DAYBREAK_BLUE_ALIAS } from "../../src/codex/daybreak-model-choice";
import { CodexAutoSpeedDispatchError } from "../../src/server/responses/codex-auth-error";
import { fastPolicyForModel } from "../../src/providers/service-tier";
import { captureServiceTier } from "../../src/providers/fastwire";
import { providerFetch } from "../../src/server/responses/fetch-helpers";
import { providerRequestPacingStatus, resetProviderRequestPacingForTest, waitForProviderRequestSlot } from "../../src/providers/request-pacing";
import { applyJevQuotaPacing, createPacedDispatchGuard, createPacingDispatchObserver, planJevQuotaPacing, recordJevPacingDispatch } from "../../src/server/responses/jev-quota-pacing-apply";
import type { CodexAccountCredentialRecord, OcxParsedRequest } from "../../src/types";
import type { RequestLogContext } from "../../src/server/request-log";
import { handleResponses } from "../../src/server/responses/core";
import { handleResponsesCompact } from "../../src/server/responses/compact";
import type { OcxComboSpeedTier, OcxConfig } from "../../src/types";

const HOUR = 3_600_000;
const MODEL = "gpt-6.1-sol";
type Wire = Record<string, unknown>;

describe("JEV quota pacing: the tier a Codex subscription request is sent at", () => {
  const originalFetch = globalThis.fetch;
  const previousHomes = { ocx: process.env.OPENCODEX_HOME, codex: process.env.CODEX_HOME };
  let home = "", token = "";
  let releaseSpendHome: (() => void) | undefined;
  let sent: Wire[] = [];
  let responseHeaders: Headers | undefined;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ocx-jev-pacing-wire-"));
    process.env.OPENCODEX_HOME = home;
    process.env.CODEX_HOME = home;
    releaseSpendHome = acquireOwnedSpendHome();
    clearComboSelectionState(); clearComboTargetCooldowns();
    // A Pool-only home can leave the previous login marked unusable. This home has a new login.
    observeMainQuotaIdentity("fixture-unobserved");
    resetJevPacingHistoryForTests();
    sent = [];
    responseHeaders = undefined;
    token = `header.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1_000) + 86_400 })).toString("base64url")}.signature`;
    writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: { access_token: token, account_id: "pacing-main" } }));
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const wire = JSON.parse(String(init?.body)) as Wire;
      sent.push(wire);
      return Response.json({ id: "resp_pacing", object: "response", status: "completed", model: wire.model, output: [], usage: { input_tokens: 10, output_tokens: 2 } }, { headers: responseHeaders });
    }) as typeof fetch;
  });
  afterEach(async () => {
    deactivateJevQuotaActivation();
    clearMainAccountCredentialPresence();
    resetCodexModelEntitlementCacheForTests();
    clearAccountQuota(); clearCodexUpstreamHealth(); clearThreadAccountMap();
    clearPoolRotationState(); clearPoolRecoveryState(); resetCodexAccountEgressConfigForTests();
    await settleJevPacingHistoryPersistenceForTests();
    resetJevPacingHistoryForTests();
    releaseSpendHome?.();
    releaseSpendHome = undefined;
    clearComboSelectionState(); clearComboTargetCooldowns();
    globalThis.fetch = originalFetch;
    await removeTreeAfterBackgroundWork(home);
    for (const [key, value] of [["OPENCODEX_HOME", previousHomes.ocx], ["CODEX_HOME", previousHomes.codex]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function pacingConfig(speedTiers: OcxComboSpeedTier[] | undefined, extra: Partial<OcxConfig> = {}): OcxConfig {
    return {
      port: 0, autoSpeed: { enabled: true }, defaultProvider: "openai", ultraFastTier: true,
      providers: {
        openai: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex", codexAccountMode: "direct" },
        jev: { adapter: "jev-decision", liveModels: false, apiKey: "fixture-service-key", baseUrl: "https://api.typesafe.ai/v1/systemone",
          fetch: (async () => Response.json({ answers: { route: { choice: `openai/${MODEL}:medium` } } })) as unknown as typeof fetch },
      },
      combos: { "jev-auto": { strategy: "jev", jevEffortMode: "client",
        targets: [{ provider: "openai", model: MODEL, ...(speedTiers ? { speedTiers } : {}) }] } },
      ...extra,
    } as OcxConfig;
  }

  /** Send one combo request and return the `service_tier` of the Codex request it produced. */
  async function sendTier(config: OcxConfig, callerTier?: string, model = "combo/jev-auto", inspect?: (log: RequestLogContext) => void): Promise<unknown> {
    const before = sent.length;
    const log: RequestLogContext = { model: "", provider: "" };
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer pacing-admission" },
      body: JSON.stringify({ model, input: "ping", stream: false, ...(callerTier === undefined ? {} : { service_tier: callerTier }) }),
    }), config, log, {
      admission: { kind: "environment", source: "bearer" },
      turnAdmissionLease: {
        release() {},
        beginCodexAccountSelection() {
          return { mainProfileDraining: false, claimMainProfile: () => true, release() {} };
        },
      },
    });
    const body = await response.text();
    expect(response.status, body).toBe(200);
    const wires = sent.slice(before);
    expect(wires).toHaveLength(1);
    expect(wires[0]!.model).toBe(MODEL);
    inspect?.(log);
    return wires[0]!.service_tier;
  }

  /** Establish the main account before its history starts, so no send is backdated across a newer one. */
  async function startMain(config: OcxConfig, model?: string) {
    const time = Date.now() - 11 * HOUR;
    const clock = spyOn(Date, "now").mockReturnValue(time);
    try { expect(await sendTier(config, "auto", model)).toBeUndefined(); }
    finally { clock.mockRestore(); }
  }

  function standardHistory(provider: "codex" | "codex-main", id: string, now: number) {
    for (const ago of [10, 7, 5, 3, 1]) noteJevPacingSend(provider, id, 0, now - ago * HOUR, undefined, MODEL);
  }

  /** Publish eight hours of weekly readings for the observed main account, as a quota producer would. */
  function publishWeekly(percentAt: (hoursAgo: number) => number): void {
    const row = peekMainDecisionRow();
    expect(row).toMatchObject({ usable: true });
    expect(typeof row!.lineage).toBe("string");
    const now = Date.now();
    standardHistory("codex-main", "__main__", now);
    for (const hoursAgo of [8, 6, 4, 2, 0]) {
      publishDecisionAccountQuota("codex-main", "__main__", row!.generation,
        [{ window: "weekly", percent: percentAt(hoursAgo), observedAt: now - hoursAgo * HOUR - 500, resetAt: now + 72 * HOUR }], false);
    }
    expect(readJevPacingSeries("codex-main", "__main__")?.weekly).toHaveLength(5);
  }
  const calm = () => 10;                                   // nothing consumed: every tier is sustainable
  const steady = (hoursAgo: number) => 20 - hoursAgo * 0.2; // 0.2%/h: Fast forecasts 63%, Ultrafast 135%
  const busy = (hoursAgo: number) => 60 - hoursAgo * 5;     // 5%/h: not even standard lasts three days

  async function paced(config: OcxConfig, history: (hoursAgo: number) => number, callerTier?: string): Promise<unknown> {
    reconcileJevQuotaActivation(config);
    // The first request observes the main credential. With no history yet Auto is sent at standard.
    await startMain(config);
    publishWeekly(history);
    return sendTier(config, callerTier);
  }

  test("file-backed native main in Pool publishes its quota for the next Auto request", async () => {
    const config = pacingConfig(["fast"]);
    config.providers.openai!.codexAccountMode = "pool";
    reconcileJevQuotaActivation(config);
    responseHeaders = new Headers({ "x-codex-primary-used-percent": "20",
      "x-codex-primary-window-minutes": "10080", "x-codex-primary-reset-at": String(Math.floor(Date.now() / 1000) + 86400) });
    const pacing = (log: RequestLogContext) => log.attempts?.at(-1)?.tierOutcome?.jevQuotaPacing;
    expect(await sendTier(config, "auto", "combo/jev-auto", log => {
      expect(log.attempts?.at(-1)?.accountLogLabel).toBe("main");
      expect(pacing(log)?.reason).toBe("no_current_window");
    })).toBeUndefined();
    expect(readJevPacingSeries("codex-main", "__main__")?.weekly?.at(-1)?.percent).toBe(20);
    expect(await sendTier(config, "auto", "combo/jev-auto", log => {
      expect(pacing(log)?.reason).toBe("insufficient_history");
    })).toBeUndefined();
  });

  const BOTH: OcxComboSpeedTier[] = ["fast", "ultrafast"];

  /** An established Pool account with a calm weekly window and no sends in its latest interval. */
  function storedPool() {
    const id = "work";
    const config = pacingConfig(BOTH, {
      activeCodexAccountId: id, autoSwitchThreshold: 0,
      codexAccounts: [{ id, email: "work@example.test", isMain: false }],
    });
    Object.assign(config.providers.openai!, { codexAccountMode: "pool", upstreamWebsocket: false });
    const credential = { accessToken: "fixture-access", refreshToken: "fixture-refresh", chatgptAccountId: "fixture-account",
      expiresAt: Date.now() + HOUR };
    const generation = saveCodexAccountCredential(id, credential);
    bindStoredCodexPoolRoutingForTests();
    reconcileJevQuotaActivation(config);
    const now = Date.now();
    const weekly = (at: number) => [{ window: "weekly", percent: 10, observedAt: at, resetAt: now + 72 * HOUR }];
    standardHistory("codex", id, now);
    recordJevPacingWindows("codex", id, generation, weekly(now - 9 * HOUR), now - 9 * HOUR);
    for (const ago of [5 * HOUR, HOUR]) publishDecisionAccountQuota("codex", id, generation, weekly(now - ago), false);
    publishDecisionAccountQuota("codex", id, generation, weekly(now - HOUR / 3), false);
    const finish = () => {
      publishDecisionAccountQuota("codex", id, generation, weekly(Date.now()), false);
      const points = readJevPacingSeries("codex", id)?.weekly;
      expect(points).toHaveLength(5);
      return points!.at(-1)!.tier;
    };
    return { config, id, credential, generation, finish, weekly };
  }

  test.each(["unrelated Pool write", "token refresh", "account change", "switch away and back"])(
    "an admitted Standard main send still belongs to the same identity after %s", change => {
      const config = pacingConfig(BOTH);
      const route = { provider: config.providers.openai!, modelId: MODEL };
      reconcileJevQuotaActivation(config);
      const capture = (account: string, bearer: string) => {
        observeMainQuotaIdentity(account);
        observeMainQuotaCredential(bearer, account);
        const dispatch = captureMainQuotaDispatch(bearer, account, 1)!;
        expect(isMainQuotaDispatchLive(dispatch)).toBe(true);
        return { kind: "main" as const, accountId: null, mainQuotaDispatch: dispatch };
      };
      const initial = capture("pacing-main", token);
      if (change === "unrelated Pool write") saveCodexAccountCredential("other", {
        accessToken: "fixture-access", refreshToken: "fixture-refresh", chatgptAccountId: "other", expiresAt: Date.now() + HOUR,
      });
      if (change === "switch away and back") observeMainQuotaIdentity("other");
      const current = capture(change === "account change" ? "other" : "pacing-main", change === "token refresh" ? "fresh" : token);
      expect(isMainQuotaDispatchLive(initial.mainQuotaDispatch)).toBe(false);
      const generation = peekMainDecisionRow()!.generation;
      const now = Date.now();
      const sample = (at: number) => recordJevPacingWindows("codex-main", "__main__", generation,
        [{ window: "weekly", percent: 10, observedAt: at, resetAt: now + 72 * HOUR }], at);
      sample(now - 2 * HOUR);
      sample(now - HOUR);
      recordJevPacingDispatch(config, route, initial, undefined);
      recordJevPacingDispatch(config, route, current, "priority");
      sample(Date.now());
      const replaced = change === "account change" || change === "switch away and back";
      expect(readJevPacingSeries("codex-main", "__main__")?.weekly?.at(-1)?.tier).toBe(replaced ? 1 : 0);
    },
  );

  test.each(["token refresh", "account change"])("a Pool send uses its captured account identity after %s", change => {
    const { config, id, credential, generation, weekly } = storedPool();
    const route = { provider: config.providers.openai!, modelId: MODEL };
    const capture = (cred: typeof credential, generation: number) => ({
      kind: "pool" as const, accountId: id, generation, writerGeneration: 1,
      accessToken: cred.accessToken, chatgptAccountId: cred.chatgptAccountId,
      poolQuotaWriter: capturePoolQuotaWriter(id, { ...cred, generation })!,
    });
    const initial = capture(credential, generation);
    expect(isPoolQuotaWriterLive(initial.poolQuotaWriter)).toBe(true);
    const replaced = change === "account change";
    const next = { ...credential, accessToken: "fresh", chatgptAccountId: replaced ? "other" : credential.chatgptAccountId };
    expect(saveCodexAccountCredentialIfGeneration(id, generation, next)).toBe(true);
    const current = capture(next, generation + 1);
    expect(isPoolQuotaWriterLive(initial.poolQuotaWriter)).toBe(false);
    expect(isPoolQuotaWriterLive(current.poolQuotaWriter)).toBe(true);
    expect(current.poolQuotaWriter.historyIdentity === initial.poolQuotaWriter.historyIdentity).toBe(!replaced);
    if (replaced) {
      for (const at of [Date.now() - 2 * HOUR, Date.now() - HOUR]) recordJevPacingWindows("codex", id, current.generation, weekly(at), at);
    }
    recordJevPacingDispatch(config, route, initial, undefined);
    recordJevPacingDispatch(config, route, current, "priority");
    recordJevPacingWindows("codex", id, current.generation, weekly(Date.now()));
    expect(readJevPacingSeries("codex", id)?.weekly?.at(-1)?.tier).toBe(replaced ? 1 : 0);
  });

  test("a Pool send without a captured writer cannot establish a Fast-only interval", async () => {
    const { config, id, credential, generation, finish } = storedPool();
    recordJevPacingDispatch(config, { provider: config.providers.openai!, modelId: MODEL }, {
      kind: "pool", accountId: id, generation, writerGeneration: 1,
      accessToken: credential.accessToken, chatgptAccountId: credential.chatgptAccountId,
    }, "priority");
    expect(await sendTier(config, "priority", MODEL)).toBe("priority");
    expect(finish()).toBeUndefined();
  });

  test("a queued Pool send without a writer still prevents a Fast-only forecast after refresh", async () => {
    const { config, id, credential, generation, weekly } = storedPool();
    const authCtx: CodexAuthContext = {
      kind: "pool", accountId: id, generation, writerGeneration: 1,
      accessToken: credential.accessToken, chatgptAccountId: credential.chatgptAccountId,
    };
    const observe = createPacingDispatchObserver(config, { provider: config.providers.openai!, modelId: MODEL },
      { authCtx }, { options: {} } as OcxParsedRequest, () => ({ outboundServiceTier: captureServiceTier("{}", {}) }));
    expect(saveCodexAccountCredentialIfGeneration(id, generation, { ...credential, accessToken: "renewed" })).toBe(true);
    observe!({ body: "{}" });
    expect(await sendTier(config, "priority", MODEL)).toBe("priority");
    const now = Date.now();
    const windows = [{ ...weekly(now)[0]!, percent: 15 }];
    recordJevPacingWindows("codex", id, generation + 1, windows, now);
    const series = readJevPacingSeries("codex", id);
    expect(series?.weekly).toHaveLength(5);
    const choice = chooseJevPacedTier({ windows, series, permitted: ["fast"], now });
    expect(choice.forecasts[0]!.projected.fast).toBeCloseTo(135, 1);
    expect(series!.weekly!.at(-1)!.tier).toBeUndefined();
    expect(choice.tier).toBe("standard");
  });

  test.each(["original", "rebuilt", "edited", "missing", "malformed"])("a %s wire body uses only its serializer evidence", async change => {
    const { config, id, credential, generation, finish } = storedPool();
    const authCtx: CodexAuthContext = {
      kind: "pool", accountId: id, generation, writerGeneration: 1,
      accessToken: credential.accessToken, chatgptAccountId: credential.chatgptAccountId,
      poolQuotaWriter: capturePoolQuotaWriter(id, { ...credential, generation })!,
    };
    const wire = { model: MODEL, input: "x".repeat(1024 * 1024), service_tier: change === "malformed" ? null : "priority" };
    let body = JSON.stringify(wire);
    let outboundServiceTier = change === "missing" ? undefined : captureServiceTier(body, wire);
    const replacement = { model: "gpt-6.3-astra" };
    const observe = createPacingDispatchObserver(config, { provider: config.providers.openai!, modelId: "route-alias" },
      { authCtx }, { options: {} } as OcxParsedRequest, () => ({ outboundServiceTier,
        outboundModelId: change === "rebuilt" ? replacement.model : wire.model }));
    if (change === "edited" || change === "rebuilt") body = JSON.stringify(replacement);
    if (change === "rebuilt") outboundServiceTier = captureServiceTier(body, replacement);
    const parse = spyOn(JSON, "parse");
    try {
      observe!({ body });
      expect(parse.mock.calls.some(([text]) => text === body)).toBe(false);
    } finally { parse.mockRestore(); }
    expect(await sendTier(config, "priority", MODEL)).toBe("priority");
    expect(finish()).toBe(change === "original" ? 1 : change === "rebuilt" ? 0 : undefined);
    // A rebuilt send and the following Fast send name different models.
    expect(readJevPacingSeries("codex", id)?.weekly?.at(-1)?.modelKey).toBe(change === "original" ? jevPacingModelKey(MODEL) : undefined);
  });

  test("a WebSocket create uses the frame model even if the HTTP build and route name other models", () => {
    const { config, id, credential, generation, finish } = storedPool();
    const authCtx: CodexAuthContext = {
      kind: "pool", accountId: id, generation, writerGeneration: 1,
      accessToken: credential.accessToken, chatgptAccountId: credential.chatgptAccountId,
      poolQuotaWriter: capturePoolQuotaWriter(id, { ...credential, generation })!,
    };
    const observe = createPacingDispatchObserver(config, { provider: config.providers.openai!, modelId: "route-alias" },
      { authCtx }, { options: {} } as OcxParsedRequest, () => ({ outboundModelId: MODEL }));
    observe!({ serviceTier: "priority", model: "gpt-6.3-astra" });
    expect(finish()).toBe(1);
    expect(readJevPacingSeries("codex", id)?.weekly?.at(-1)?.modelKey).toBe(jevPacingModelKey("gpt-6.3-astra"));
  });

  test("an Auto request on a new model cannot borrow a different model's calm account history", async () => {
    const { config } = storedPool();
    const target = "gpt-6.3-astra";
    config.combos = { alternate: { strategy: "failover", targets: [{ provider: "openai", model: target, speedTiers: ["fast"] }] } };
    expect(await sendTier(config, "auto", MODEL)).toBe("priority");
    for (const selector of [target, "combo/alternate"]) {
      const log: RequestLogContext = { model: "", provider: "" };
      const response = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: selector, input: "ping", stream: false, service_tier: "auto" }),
      }), config, log);
      expect(response.status, await response.text()).toBe(200);
      expect(sent.at(-1)?.model).toBe(target);
      expect(sent.at(-1)?.service_tier).toBeUndefined();
      expect(log.attempts?.at(-1)?.tierOutcome?.jevQuotaPacing).toMatchObject({ reason: "insufficient_history", sentTier: "standard" });
    }
  });

  test("Auto can collect a fresh reading before a Combo opts into JEV quota signals", () => {
    const { config } = storedPool();
    config.pausedCodexAccountIds = ["__main__"];
    const combo = config.combos!["jev-auto"]!;
    const quota = () => jevQuotaCandidates({
      config, decisionQuotaSignals: combo.decisionQuotaSignals, body: {},
      candidates: [{ key: MODEL, provider: "openai", model: MODEL, reasoningEfforts: [] }],
      fallback: { targetKey: MODEL, effort: null },
    })[0]!.quota;
    expect(quota()).toBeUndefined();
    combo.decisionQuotaSignals = true;
    reconcileJevQuotaActivation(config);
    expect(quota()).toMatchObject({ tier: "healthy", usedPercent: 10, window: "weekly" });
    combo.decisionQuotaSignals = false;
    reconcileJevQuotaActivation(config);
    expect(quota()).toBeUndefined();
    expect(readJevPacingSeries("codex", "work")?.weekly).toHaveLength(4);
  });

  test("a manual Fast send alone labels its Pool interval Fast", async () => {
    const { config, finish } = storedPool();
    expect(await sendTier(config, "priority", MODEL)).toBe("priority");
    expect(finish()).toBe(1);
    expect(readJevPacingSeries("codex", "work")?.weekly?.at(-1)?.modelKey).toBe(jevPacingModelKey(MODEL));
  });

  test("a 429 retry records each physical tier on the account that sent it", async () => {
    process.env.CODEX_HOME = join(home, "without-native-main");
    const { config, weekly, finish } = storedPool();
    config.accountPoolStrategy = "round-robin";
    config.codexAccounts!.push({ id: "other", email: "other@example.test", isMain: false });
    const other = saveCodexAccountCredential("other", { accessToken: "other-access", refreshToken: "other-grant",
      chatgptAccountId: "other-account", expiresAt: Date.now() + HOUR });
    const now = Date.now();
    // The fallback has no current quota reading, so an Auto replay must drop Fast.
    for (const at of [now - 2 * HOUR, now - HOUR]) recordJevPacingWindows("codex", "other", other, weekly(at), at);
    const attempts: unknown[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input instanceof Request ? input.url : input).endsWith("/responses")) {
        return Response.json({ rate_limit: { primary_window: { used_percent: 10 } } });
      }
      const account = new Headers(init?.headers).get("chatgpt-account-id");
      attempts.push([account, JSON.parse(String(init?.body)).service_tier]);
      return account === "fixture-account"
        ? Response.json({ error: { message: "You have hit your usage limit." } }, { status: 429, headers: { "retry-after": "600" } })
        : Response.json({ id: "resp_retry", object: "response", status: "completed", model: MODEL, output: [] });
    }) as typeof fetch;
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, input: "ping", stream: false, service_tier: "auto" }),
    }), config, { model: "", provider: "" });
    expect(response.status, await response.text()).toBe(200);
    expect(attempts).toEqual([["fixture-account", "priority"], ["other-account", undefined]]);
    expect(finish()).toBe(1);
    recordJevPacingWindows("codex", "other", other, weekly(Date.now()));
    expect(readJevPacingSeries("codex", "work")?.weekly?.at(-1)?.modelKey).toBe(jevPacingModelKey(MODEL));
    expect(readJevPacingSeries("codex", "other")?.weekly?.at(-1)).toMatchObject({ tier: 0, modelKey: jevPacingModelKey(MODEL) });
  });

  test.each(["priority", "auto"])("a locally refused %s request leaves no send in the account history", async service_tier => {
    const { config, finish } = storedPool();
    config.maxUpstreamBodyBytes = 1;
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, input: "ping", stream: false, service_tier }),
    }), config, { model: "", provider: "" });
    expect(response.status, await response.text()).toBe(413);
    expect(sent).toHaveLength(0);
    delete config.maxUpstreamBodyBytes;
    // An unknown marker would erase the known Fast label just as a Standard send would lower it.
    expect(await sendTier(config, "priority", MODEL)).toBe("priority");
    expect(finish()).toBe(1);
  });

  test.each(["priority", "auto"])("native compact at %s and a Fast send share the same Pool interval", async service_tier => {
    const { config, finish } = storedPool();
    expect(await sendTier(config, "auto", MODEL)).toBe("priority");
    const response = await handleResponsesCompact(new Request("http://localhost/v1/responses/compact", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, input: [], service_tier }),
    }), config, { model: "", provider: "" });
    expect(response.status, await response.text()).toBe(200);
    expect(sent.map(body => body.service_tier)).toEqual(["priority", service_tier === "auto" ? undefined : "priority"]);
    expect(finish()).toBe(service_tier === "auto" ? 0 : 1);
    expect(readJevPacingSeries("codex", "work")?.weekly?.at(-1)?.modelKey).toBe(jevPacingModelKey(MODEL));
  });

  test("a paced compact send records its tier when pacing history activates during the wait", async () => {
    const id = "work";
    const config = pacingConfig(BOTH, {
      autoSpeed: undefined, activeCodexAccountId: id, autoSwitchThreshold: 0,
      codexAccounts: [{ id, email: "work@example.test", isMain: false }],
    });
    Object.assign(config.providers.openai!, { codexAccountMode: "pool", upstreamWebsocket: false });
    config.combos = {
      "jev-auto": {
        strategy: "jev", jevEffortMode: "decide", jevQuotaPacing: true,
        targets: [{ provider: "openai", model: MODEL, speedTiers: BOTH }],
      },
    };
    const credential = { accessToken: "fixture-access", refreshToken: "fixture-refresh", chatgptAccountId: "fixture-account",
      expiresAt: Date.now() + HOUR };
    const generation = saveCodexAccountCredential(id, credential);
    bindStoredCodexPoolRoutingForTests();
    deactivateJevQuotaActivation();
    resetJevPacingHistoryForTests();
    const provider = config.providers.openai!;
    provider.requestPacing = { enabled: true, maxConcurrentRequests: 1 };
    const held = await waitForProviderRequestSlot("openai", provider, MODEL);
    const pending = handleResponsesCompact(new Request("http://localhost/v1/responses/compact", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, input: [], service_tier: "priority" }),
    }), config, { model: "", provider: "" });
    let clock = Date.now();
    const clockSpy = spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const until = clock + 3000;
      while (!providerRequestPacingStatus("openai", provider).queued && clock < until) {
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      expect(providerRequestPacingStatus("openai", provider).queued).toBe(1);
      expect(jevPacingHistoryActive()).toBe(false);
      const activatedAt = clock;
      reconcileJevQuotaActivation(config);
      expect(jevPacingHistoryActive()).toBe(true);
      noteJevPacingSend("codex", id, 0, activatedAt - 30 * 60_000, undefined, MODEL);
      // Anchor after activation's restart fence so the next interval can carry the send tier.
      clock = activatedAt + 16 * 60_000;
      const resetAt = clock + 72 * HOUR;
      const windowsAt = (observedAt: number) => [{ window: "weekly", percent: 10, observedAt, resetAt }];
      recordJevPacingWindows("codex", id, generation, windowsAt(clock), clock);
      held.release();
      const response = await pending;
      expect(response.status, await response.text()).toBe(200);
      clock += 60_000;
      recordJevPacingWindows("codex", id, generation, windowsAt(clock), clock);
      expect(readJevPacingSeries("codex", id)?.weekly).toHaveLength(2);
      expect(readJevPacingSeries("codex", id)?.weekly?.at(-1)?.tier).toBe(1);
    } finally {
      held.release();
      await pending.catch(() => {});
      clockSpy.mockRestore();
      resetProviderRequestPacingForTest();
    }
  });

  async function grantUltra(config: OcxConfig, id: string, generation: number, credential: ReturnType<typeof storedPool>["credential"]) {
    return resolveCodexModelEntitlements(config, {
      ultraFast: true,
      credentials: [{ ...credential, accountId: id, credentialIdentity: `pool:${generation}:${credential.chatgptAccountId}` }],
      fetcher: (async () => Response.json({ models: [{ slug: MODEL, visibility: "list", supported_in_api: true,
        service_tiers: [{ id: "ultrafast" }] }] })) as unknown as typeof fetch,
    });
  }

  test("Auto preserves pause and Daybreak refusals and does not require an Auto grant for manual sends", () => {
    const { config, id, credential, generation } = storedPool();
    const ctx: CodexAuthContext = { kind: "pool", accountId: id, generation, writerGeneration: 1, ultraFast: true,
      accessToken: credential.accessToken, chatgptAccountId: credential.chatgptAccountId };
    const headers = new Headers({ authorization: "Bearer " + credential.accessToken, "chatgpt-account-id": credential.chatgptAccountId });
    const parsed = { options: { jevQuotaPacing: { applied: "ultrafast" } } } as OcxParsedRequest;
    const request = { method: "POST", url: "https://fixture.invalid/responses", headers: {}, body: "{}" };
    const manual = createPacedDispatchGuard({ options: {} } as OcxParsedRequest, request, ctx, config, MODEL);
    expect(manual?.finalCredentials).toBeUndefined();
    expect(() => manual!(headers)).not.toThrow();
    const guarded = createPacedDispatchGuard(parsed, request, ctx, config, MODEL)!;
    config.pausedCodexAccountIds = [id];
    expect(() => guarded(headers)).toThrow("paused");
    config.pausedCodexAccountIds = [];
    expect(() => guarded(headers)).toThrow(CodexAutoSpeedDispatchError);
    const daybreak = createPacedDispatchGuard(parsed, request, ctx, config, DAYBREAK_BLUE_ALIAS)!;
    expect(() => daybreak(headers)).toThrow(CodexDaybreakSelectionError);
    expect(() => daybreak.finalCredentials!(headers)).toThrow(CodexDaybreakSelectionError);
  });

  test("a replan cannot drop a queued Ultrafast check or introduce an unchecked upgrade", () => {
    const { config, id, credential, generation } = storedPool();
    const ctx: CodexAuthContext = { kind: "pool", accountId: id, generation, writerGeneration: 1, ultraFast: true,
      accessToken: credential.accessToken, chatgptAccountId: credential.chatgptAccountId };
    const parsed = { options: { jevQuotaPacing: { applied: "ultrafast" } } } as OcxParsedRequest;
    const pending = createPacedDispatchGuard(parsed, undefined, ctx, config, MODEL)!;
    parsed.options.jevQuotaPacing!.applied = "fast";
    delete ctx.ultraFast;
    expect(() => pending.finalCredentials!(new Headers())).toThrow(CodexAutoSpeedDispatchError);
    const next = createPacedDispatchGuard(parsed, undefined, ctx, config, MODEL)!;
    expect(() => next(new Headers())).not.toThrow();
    parsed.options.jevQuotaPacing!.applied = "ultrafast";
    ctx.ultraFast = true;
    expect(() => next(new Headers())).toThrow(CodexAutoSpeedDispatchError);
  });

  test.each(["passthrough", "adapter"])("Auto revalidates the exact bearer after a final %s HTTP rewrite", async path => {
    const { config, id, credential, generation } = storedPool();
    await grantUltra(config, id, generation, credential);
    const authCtx: CodexAuthContext = {
      kind: "pool", accountId: id, generation, writerGeneration: 1, ultraFast: true,
      accessToken: credential.accessToken, chatgptAccountId: credential.chatgptAccountId,
    };
    const request = { url: "https://fixture.invalid/responses", method: "POST",
      headers: { authorization: "Bearer " + credential.accessToken, "chatgpt-account-id": credential.chatgptAccountId },
      body: JSON.stringify({ model: MODEL, service_tier: "ultrafast" }) };
    const parsed = { options: { jevQuotaPacing: { applied: "ultrafast" } } } as OcxParsedRequest;
    const guard = createPacedDispatchGuard(parsed, path === "adapter" ? undefined : request, authCtx, config, MODEL);
    let sends = 0, rewrites = 0;
    const physical = (async () => { sends++; return Response.json({}); }) as unknown as typeof fetch;
    const fetcher = providerFetch(Object.assign({}, config.providers.openai!, { fetch: physical }), "1.4.4", {
      beforeDispatch: guard, httpOnly: true,
      dispatchOverride: (input, init, execute) => {
        const headers = new Headers(init.headers);
        if (++rewrites === 2) headers.set("authorization", "Bearer different-bearer");
        return execute(input, { ...init, headers });
      },
    });
    expect((await fetcher(request.url, request)).status).toBe(200);
    await expect(fetcher(request.url, request)).rejects.toThrow();
    expect(rewrites).toBe(2);
    expect(sends).toBe(1);
  });

  test("Auto ignores caller-version grants and a trusted roster for another bearer", async () => {
    const { config, id, generation, credential } = storedPool();
    const snapshot = await resolveCodexModelEntitlements(config, {
      clientVersion: "0.999.0",
      credentials: [{ ...credential, accountId: id, credentialIdentity: `pool:${generation}:${credential.chatgptAccountId}` }],
      fetcher: (async () => Response.json({ models: [{ slug: MODEL, supported_in_api: true,
        service_tiers: [{ id: "ultrafast" }] }] })) as unknown as typeof fetch,
    });
    expect(snapshot.ultraFastModelsByAccount.get(id)?.has(MODEL)).toBe(true);
    expect(await sendTier(config, "auto", MODEL)).toBe("priority");
    const other = await grantUltra(config, id, generation, { ...credential, accessToken: "different-bearer" });
    expect(other.ultraFastModelsByAccount.get(id)?.has(MODEL)).toBe(true);
    expect(await sendTier(config, "auto", MODEL)).toBe("priority");
  });

  test.each(["allowed", "excluded", "revoked", "expired", "replaced", "revoked combo", "expired combo", "replaced combo"])("Auto checks Ultrafast admission: %s", async policy => {
    const { config, id, credential, generation, finish } = storedPool();
    const combo = policy.endsWith(" combo");
    const model = combo ? "combo/queued" : MODEL;
    if (combo) config.combos!.queued = { strategy: "failover", targets: [{ provider: "openai", model: MODEL, speedTiers: BOTH }] };
    await grantUltra(config, id, generation, credential);
    const codexAuthPolicy = { ...config, ultraFastAccountIds: policy === "excluded" ? [] : [id] };
    const provider = config.providers.openai!;
    const refuse = !["allowed", "excluded"].includes(policy);
    if (refuse) provider.requestPacing = { enabled: true, maxConcurrentRequests: 1 };
    const held = refuse ? await waitForProviderRequestSlot("openai", provider, MODEL) : undefined;
    const log: RequestLogContext = { model: "", provider: "" };
    let restoreClock: (() => void) | undefined;
    const pending = handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, input: "ping", stream: false, service_tier: "auto" }),
    }), config, log, { codexAuthPolicy });
    try {
      if (held) {
        const until = Date.now() + 3000;
        while (!providerRequestPacingStatus("openai", provider).queued && Date.now() < until) {
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        expect(providerRequestPacingStatus("openai", provider).queued).toBe(1);
        expect(sent).toHaveLength(0);
        if (policy.startsWith("expired")) {
          const future = Date.now() + 6 * 60_000;
          const clock = spyOn(Date, "now").mockReturnValue(future);
          restoreClock = () => clock.mockRestore();
        } else if (policy.startsWith("replaced")) {
          resetCodexModelEntitlementCacheForTests();
          await grantUltra(config, id, generation, { ...credential, accessToken: "different-bearer" });
        } else codexAuthPolicy.ultraFastAccountIds = [];
        held.release();
      }
      const response = await pending;
      restoreClock?.();
      restoreClock = undefined;
      expect(response.status, await response.text()).toBe(refuse ? 429 : 200);
      expect(sent.map(body => body.service_tier)).toEqual(refuse ? [] : [policy === "excluded" ? "priority" : "ultrafast"]);
      const report = (log.attempts?.at(-1)?.tierOutcome ?? log.tierOutcome)?.jevQuotaPacing;
      expect(report?.sentTier).toBe(refuse ? undefined : policy === "excluded" ? "fast" : "ultrafast");
      // A locally lost grant cannot cool this target for a later manual request.
      if (refuse) expect(await sendTier(config, "priority", model)).toBe("priority");
      expect(finish()).toBe(policy === "allowed" ? 2 : 1);
    } finally {
      restoreClock?.();
      held?.release();
      await pending.catch(() => {});
      resetProviderRequestPacingForTest();
    }
  });

  test.each([
    { status: 401, allowed: true, full: "none" }, { status: 401, allowed: false, full: "none" },
    { status: 429, allowed: true, full: "none" }, { status: 429, allowed: false, full: "none" },
    { status: 429, allowed: true, full: "both" }, { status: 429, allowed: true, full: "dispatch only" },
  ])("Auto checks the replay credential after a $status (Ultrafast allowed $allowed, full $full)", async ({ status, allowed, full }) => {
    process.env.CODEX_HOME = join(home, "without-native-main");
    const { config, id, credential, generation, weekly } = storedPool();
    const nextId = status === 401 ? id : "other";
    if (full !== "none") {
      config.autoSpeed = { enabled: true, quotaReservePercent: 0 };
      config.creditCodexAccountIds = [nextId];
    }
    const next = { ...credential, accessToken: "rotated", chatgptAccountId: status === 401 ? credential.chatgptAccountId : "other-account" };
    let nextGeneration = generation + 1;
    if (status === 429) {
      config.accountPoolStrategy = "round-robin";
      config.codexAccounts!.push({ id: nextId, email: "other@example.test", isMain: false });
      nextGeneration = saveCodexAccountCredential(nextId, next);
    }
    const attempts: unknown[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input instanceof Request ? input.url : input).endsWith("/responses")) return Response.json({});
      attempts.push([new Headers(init?.headers).get("chatgpt-account-id"), JSON.parse(String(init?.body)).service_tier]);
      if (attempts.length > 1) return Response.json({ id: "resp_retry", object: "response", status: "completed", model: MODEL, output: [] });
      // By the time the refusal arrives, the replay has a fresh grant and enough calm history.
      if (status === 401) expect(saveCodexAccountCredentialIfGeneration(id, generation, next)).toBe(true);
      await grantUltra(config, nextId, nextGeneration, next);
      const now = Date.now();
      if (status === 429) standardHistory("codex", nextId, now);
      if (full !== "none") setAccountQuotaFromParsed(nextId, {
        weeklyPercent: 100, weeklyResetAt: Math.floor(now / 1000) + 72 * 3600,
        credits: { hasCredits: true, balance: 5, allowed: true, observedAt: now },
      });
      for (const ago of [9, 5, 1, 0]) {
        const windows = weekly(now - ago * HOUR);
        if (full === "both") windows[0]!.percent = 100;
        publishDecisionAccountQuota("codex", nextId, nextGeneration, windows, false);
      }
      return Response.json({ error: { message: status === 401 ? "rejected bearer" : "You have hit your usage limit." } }, { status });
    }) as typeof fetch;
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, input: "ping", stream: false, service_tier: "auto" }),
    }), config, { model: "", provider: "" }, { codexAuthPolicy: { ...config, ultraFastAccountIds: allowed ? [nextId] : [] } });
    expect(response.status, await response.text()).toBe(200);
    expect(attempts).toEqual([[credential.chatgptAccountId, "priority"], [next.chatgptAccountId, full !== "none" ? undefined : allowed ? "ultrafast" : "priority"]]);
  });

  // Each case runs in its own home: [name, permission, history, global Fast toggle, caller tier, sent tier].
  const cases: [string, OcxComboSpeedTier[] | undefined, (hoursAgo: number) => number, boolean | undefined, string | undefined, string | undefined][] = [
    // Auto: the fastest permitted tier the serving account is forecast to sustain.
    ["Auto on an unsustainable account is sent at standard", BOTH, busy, undefined, "auto", undefined],
    ["Auto sends Fast when it is the fastest sustainable tier", BOTH, steady, undefined, "auto", "priority"],
    ["a Fast-only permission caps Auto on a calm account at Fast", ["fast"], calm, undefined, "auto", "priority"],
    ["Auto with an empty permission is standard", [], calm, undefined, "auto", undefined],
    ["the global Fast toggle off sends nothing accelerated", BOTH, calm, false, "auto", undefined],
    ["forced Fast folds a paced Ultrafast into Fast", BOTH, calm, true, "auto", "priority"],
    ["forced Fast does not override an unsustainable account", BOTH, busy, true, "auto", undefined],
    // A manual choice still follows the usual tier policy.
    ["a caller choosing Ultrafast gets it even when Auto would not", BOTH, busy, undefined, "ultrafast", "ultrafast"],
    ["explicit Standard drops the local default sentinel on a calm Codex account", BOTH, calm, undefined, "default", undefined],
    ["a request without a tier is Standard", BOTH, calm, undefined, undefined, undefined],
    ["Fast on a standard-only target falls back to standard", [], calm, undefined, "priority", undefined],
  ];
  for (const [name, permission, history, fastMode, callerTier, expected] of cases) {
    test(name, async () => {
      const config = pacingConfig(permission, fastMode === undefined ? {} : { fastMode });
      expect(await paced(config, history, callerTier)).toBe(expected as string);
      // The same choice holds for the next request on the same account.
      expect(await sendTier(config, callerTier)).toBe(expected as string);
    });
  }

  test("global Auto shares one subscription forecast across direct and ordinary Combo requests without JEV", async () => {
    const config = pacingConfig(undefined, { autoSpeed: { enabled: true, defaultSpeed: "auto" }, combos: {
      unrestricted: { strategy: "failover", targets: [{ provider: "openai", model: MODEL }] },
      limited: { strategy: "failover", targets: [{ provider: "openai", model: MODEL, speedTiers: ["fast"] }] },
      denied: { strategy: "failover", targets: [{ provider: "openai", model: MODEL, speedTiers: [] }] },
    } });
    reconcileJevQuotaActivation(config);
    await startMain(config, MODEL);
    publishWeekly(calm);
    expect(await sendTier(config, "auto", MODEL)).toBe("priority");
    await resolveCodexModelEntitlements(config, {
      ultraFast: true,
      credentials: [{ accountId: "__main__", accessToken: token, chatgptAccountId: "pacing-main", credentialIdentity: "main:pacing-main" }],
      fetcher: (async () => Response.json({ models: [{ slug: MODEL, visibility: "list", supported_in_api: true,
        service_tiers: [{ id: "ultrafast" }] }] })) as unknown as typeof fetch,
    });
    for (const selector of [MODEL, "combo/unrestricted"]) {
      expect(await sendTier(config, "auto", selector, log => {
        expect(log.attempts?.at(-1)?.tierOutcome?.jevQuotaPacing).toMatchObject({
          requestedTier: "auto", plannedTier: "ultrafast", sentTier: "ultrafast", reason: "sustainable",
          forecast: { ceiling: 95, windows: [{ window: "weekly", standard: expect.any(Number), fast: expect.any(Number), ultrafast: expect.any(Number) }] },
        });
      })).toBe("ultrafast");
      expect(await sendTier(config, "priority", selector)).toBe("priority");
      expect(await sendTier(config, undefined, selector)).toBeUndefined();
    }
    expect(await sendTier(config, "auto", "combo/limited", log => {
      const report = normalizeJevQuotaPacingReport(log.attempts?.at(-1)?.tierOutcome?.jevQuotaPacing);
      expect(report?.forecast?.windows[0]?.fast).toBeGreaterThan(0);
      expect(report?.forecast?.windows[0]).not.toHaveProperty("ultrafast");
      expect(normalizeJevQuotaPacingReport({ ...report, forecast: { ceiling: 95, windows: [{ window: "unexpected" }] } })).not.toHaveProperty("forecast");
    })).toBe("priority");
    expect(await sendTier(config, "auto", "combo/denied")).toBeUndefined();
    config.ultraFastAccountIds = [];
    expect(await sendTier(config, "auto", MODEL)).toBe("priority");
    config.autoSpeed!.quotaReservePercent = 95;
    expect(await sendTier(config, "auto", MODEL)).toBeUndefined();
  });

  test("global Auto keeps the API route and strips the local sentinel even under forced Fast", async () => {
    const config = pacingConfig(undefined, { autoSpeed: { enabled: true }, fastMode: true, combos: {} });
    config.providers.gateway = { adapter: "openai-responses", baseUrl: "https://provider.invalid/v1", apiKey: "fixture",
      supportsServiceTier: true, models: [MODEL], liveModels: false };
    reconcileJevQuotaActivation(config);
    expect(await sendTier(config, "auto", `gateway/${MODEL}`, log => {
      expect(log.attempts?.at(-1)?.tierOutcome?.jevQuotaPacing?.reason).toBe("no_subscription_quota");
    })).toBeUndefined();
  });

  test("ordinary Standard sends feed shared pacing history while JEV pacing is active without global Auto", async () => {
    const config = pacingConfig(["fast"], { autoSpeed: undefined });
    config.combos!["jev-auto"] = { strategy: "jev", jevEffortMode: "decide", jevQuotaPacing: true,
      targets: [{ provider: "openai", model: MODEL, speedTiers: ["fast"] }] };
    reconcileJevQuotaActivation(config);
    observeMainQuotaIdentity("pacing-main");
    observeMainQuotaCredential(token, "pacing-main");
    const row = peekMainDecisionRow();
    expect(row).toMatchObject({ usable: true });
    expect(typeof row!.lineage).toBe("string");
    const start = Date.now();
    const resetAt = start + 72 * HOUR;
    const windowsAt = (percent: number, observedAt: number) =>
      [{ window: "weekly", percent, observedAt, resetAt }];
    recordJevPacingWindows("codex-main", "__main__", row!.generation, windowsAt(10, start - 2 * HOUR), start - 2 * HOUR);
    recordJevPacingWindows("codex-main", "__main__", row!.generation, windowsAt(11, start - HOUR), start - HOUR);
    expect(await sendTier(config, undefined, MODEL)).toBeUndefined();
    const afterSend = Date.now();
    recordJevPacingWindows("codex-main", "__main__", row!.generation, windowsAt(12, afterSend), afterSend);
    expect(readJevPacingSeries("codex-main", "__main__")?.weekly?.at(-1)?.tier).toBe(0);
  });

  test("a JEV Combo paces without global Auto speed and keeps a metered API fallback at Standard", async () => {
    const config = pacingConfig(["fast"], { autoSpeed: undefined });
    config.combos!["jev-auto"] = { strategy: "jev", jevEffortMode: "decide", jevQuotaPacing: true,
      targets: [{ provider: "openai", model: MODEL, speedTiers: ["fast"] }] };
    expect(await paced(config, calm, undefined)).toBe("priority");
    expect(await sendTier(config, undefined, "combo/jev-auto", log => {
      expect(log.attempts?.at(-1)?.tierOutcome?.jevQuotaPacing).toMatchObject({ plannedTier: "fast", sentTier: "fast", reason: "sustainable" });
    })).toBe("priority");

    const meteredHome = pacingConfig(["fast", "ultrafast"], { autoSpeed: undefined });
    meteredHome.providers["openai-apikey"] = { adapter: "openai-responses", baseUrl: "https://api.openai.com/v1",
      authMode: "key", apiKey: "fixture", models: [MODEL], liveModels: false };
    meteredHome.providers.jev!.fetch = (async () => Response.json({
      answers: { route: { choice: `openai-apikey/${MODEL}:medium` } },
    })) as unknown as typeof fetch;
    meteredHome.combos!["jev-auto"] = { strategy: "jev", jevEffortMode: "decide", jevQuotaPacing: true, allowMeteredTargets: true,
      targets: [{ provider: "openai-apikey", model: MODEL, metered: true, speedTiers: ["fast", "ultrafast"] }] };
    reconcileJevQuotaActivation(meteredHome);
    const before = sent.length;
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "combo/jev-auto", input: "ping", stream: false }),
    }), meteredHome, { model: "", provider: "" }, { admission: { kind: "loopback", source: "loopback" } });
    expect(response.status, await response.text()).toBe(200);
    expect(sent.slice(before)).toHaveLength(1);
    expect(sent.at(-1)!.service_tier).toBeUndefined();
  });

  test("a request that moves to another account is paced again for that account", () => {
    const config = pacingConfig(["fast", "ultrafast"]);
    reconcileJevQuotaActivation(config);
    const record = (): CodexAccountCredentialRecord => ({ generation: 3, quotaHistoryIdentity: crypto.randomUUID(),
      credential: { accessToken: "fixture-access", refreshToken: "fixture-refresh", chatgptAccountId: "fixture-account" } }) as unknown as CodexAccountCredentialRecord;
    notifyCodexStoreLoaded({ calm: record(), busy: record(), unseen: record() });
    const now = Date.now();
    for (const [id, percentAt] of [["calm", calm], ["busy", busy]] as const) {
      standardHistory("codex", id, now);
      for (const hoursAgo of [8, 6, 4, 2, 0]) {
        publishDecisionAccountQuota("codex", id, 3, [{ window: "weekly", percent: percentAt(hoursAgo), observedAt: now - hoursAgo * HOUR - 500, resetAt: now + 72 * HOUR }], false);
      }
    }
    const provider = { ...config.providers.openai!, codexAccountMode: "pool" as const };
    const route = { provider, modelId: MODEL, codexAccountMode: "pool" };
    const parsed = { options: { serviceTier: "auto" }, _rawBody: { model: MODEL, service_tier: "auto" } } as unknown as OcxParsedRequest;
    planJevQuotaPacing(parsed, { route, config, policy: fastPolicyForModel(provider, MODEL, "openai", "responses", provider), permitted: ["fast", "ultrafast"], nativeUltraFast: true });
    const tier = () => [parsed.options.jevQuotaPacing!.applied, parsed.options.tierDecision, (parsed._rawBody as Wire).service_tier];
    // Before any account is selected an Auto request is standard.
    expect(tier()).toEqual(["standard", { kind: "drop" }, undefined]);
    const pool = (accountId: string) => ({ kind: "pool", accountId }) as unknown as CodexAuthContext;
    applyJevQuotaPacing(parsed, route, pool("calm"), now, config);
    // A calm account without a verified credential grant is capped at Fast.
    expect(tier()).toEqual(["fast", { kind: "set", value: "priority" }, undefined]);
    // The retry moved to an account that cannot sustain it, then to one with no history at all.
    applyJevQuotaPacing(parsed, route, pool("busy"), now, config);
    expect(tier()).toEqual(["standard", { kind: "drop" }, undefined]);
    applyJevQuotaPacing(parsed, route, pool("calm"), now, config);
    expect(parsed.options.jevQuotaPacing!.applied).toBe("fast");
    applyJevQuotaPacing(parsed, route, pool("unseen"), now, config);
    expect(tier()).toEqual(["standard", { kind: "drop" }, undefined]);
    expect(parsed.options.tierObservation?.jevQuotaPacing?.reason).toBe("no_current_window");
    // A main context without a captured dispatch may be a caller's own credential: never the main account's history.
    applyJevQuotaPacing(parsed, route, { kind: "main", accountId: null } as CodexAuthContext, now, config);
    expect(parsed.options.jevQuotaPacing!.applied).toBe("standard");
  });
});
