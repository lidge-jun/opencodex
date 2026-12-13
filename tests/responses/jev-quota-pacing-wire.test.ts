/**
 * JEV quota pacing on the wire.
 *
 * Drives the real Responses handler through a JEV combo to the canonical ChatGPT backend and
 * reads the outbound `/responses` body. The serving account is the native main account, whose
 * quota evidence arrives through the same publication slot production uses.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { resolveCodexModelEntitlements, resetCodexModelEntitlementCacheForTests } from "../../src/codex/model-entitlements";
import { normalizeJevQuotaPacingReport } from "../../src/lib/jev-quota-pacing-report";
import { peekMainDecisionRow } from "../../src/codex/main-account-cache";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { deactivateJevQuotaActivation, reconcileJevQuotaActivation } from "../../src/combos/jev-quota-activation";
import { readJevPacingSeries, resetJevPacingHistoryForTests, settleJevPacingHistoryPersistenceForTests } from "../../src/combos/jev-quota-pacing-history";
import { notifyCodexStoreLoaded, publishDecisionAccountQuota } from "../../src/lib/decision-quota-sink";
import type { CodexAuthContext } from "../../src/codex/auth-context";
import { fastPolicyForModel } from "../../src/providers/service-tier";
import { applyJevQuotaPacing, planJevQuotaPacing } from "../../src/server/responses/jev-quota-pacing-apply";
import type { CodexAccountCredentialRecord, OcxParsedRequest } from "../../src/types";
import type { RequestLogContext } from "../../src/server/request-log";
import { handleResponses } from "../../src/server/responses/core";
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
    resetCodexModelEntitlementCacheForTests();
    await settleJevPacingHistoryPersistenceForTests();
    resetJevPacingHistoryForTests();
    releaseSpendHome?.();
    releaseSpendHome = undefined;
    clearComboSelectionState(); clearComboTargetCooldowns();
    globalThis.fetch = originalFetch;
    removeTreeWithRetry(home);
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

  /** Publish eight hours of weekly readings for the observed main account, as a quota producer would. */
  function publishWeekly(percentAt: (hoursAgo: number) => number): void {
    const row = peekMainDecisionRow();
    expect(row).toMatchObject({ usable: true });
    expect(typeof row!.lineage).toBe("string");
    const now = Date.now();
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
    expect(await sendTier(config, "auto")).toBeUndefined();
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
    ["a caller choosing Standard gets standard on a calm account", BOTH, calm, undefined, "default", "default"],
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
    expect(await sendTier(config, "auto", MODEL)).toBeUndefined();
    publishWeekly(calm);
    expect(await sendTier(config, "auto", MODEL)).toBe("priority");
    await resolveCodexModelEntitlements(config, {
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

  test("a request that moves to another account is paced again for that account", () => {
    const config = pacingConfig(["fast", "ultrafast"]);
    reconcileJevQuotaActivation(config);
    const record = (): CodexAccountCredentialRecord => ({ generation: 3, quotaHistoryIdentity: crypto.randomUUID(),
      credential: { accessToken: "fixture-access", refreshToken: "fixture-refresh", chatgptAccountId: "fixture-account" } }) as unknown as CodexAccountCredentialRecord;
    notifyCodexStoreLoaded({ calm: record(), busy: record(), unseen: record() });
    const now = Date.now();
    for (const [id, percentAt] of [["calm", calm], ["busy", busy]] as const) {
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
