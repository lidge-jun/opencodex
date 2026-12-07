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
  let home = "";
  let releaseSpendHome: (() => void) | undefined;
  let sent: Wire[] = [];
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ocx-jev-pacing-wire-"));
    process.env.OPENCODEX_HOME = home;
    process.env.CODEX_HOME = home;
    releaseSpendHome = acquireOwnedSpendHome();
    clearComboSelectionState(); clearComboTargetCooldowns();
    resetJevPacingHistoryForTests();
    sent = [];
    const token = `header.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1_000) + 86_400 })).toString("base64url")}.signature`;
    writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: { access_token: token, account_id: "pacing-main" } }));
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const wire = JSON.parse(String(init?.body)) as Wire;
      sent.push(wire);
      return Response.json({ id: "resp_pacing", object: "response", status: "completed", model: wire.model, output: [], usage: { input_tokens: 10, output_tokens: 2 } });
    }) as typeof fetch;
  });
  afterEach(async () => {
    deactivateJevQuotaActivation();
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

  function pacingConfig(speedTiers: OcxComboSpeedTier[] | undefined, extra: Partial<OcxConfig> = {}, combo: Record<string, unknown> = {}): OcxConfig {
    return {
      port: 0, defaultProvider: "openai", ultraFastTier: true,
      providers: {
        openai: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex", codexAccountMode: "direct" },
        jev: { adapter: "jev-decision", liveModels: false, apiKey: "fixture-service-key", baseUrl: "https://api.typesafe.ai/v1/systemone",
          fetch: (async () => Response.json({ answers: { route: { choice: `openai/${MODEL}:medium` } } })) as unknown as typeof fetch },
      },
      combos: { auto: { strategy: "jev", jevQuotaPacing: true, jevSubscriptionFallback: true, ...combo,
        targets: [{ provider: "openai", model: MODEL, ...(speedTiers ? { speedTiers } : {}) }] } },
      ...extra,
    } as OcxConfig;
  }

  /** Send one combo request and return the `service_tier` of the Codex request it produced. */
  async function sendTier(config: OcxConfig, callerTier?: string, model = "combo/auto", inspect?: (log: RequestLogContext) => void): Promise<unknown> {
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
    // The first request observes the main credential. With no history yet it is sent at standard.
    expect(await sendTier(config, "priority")).toBeUndefined();
    publishWeekly(history);
    return sendTier(config, callerTier);
  }

  const BOTH: OcxComboSpeedTier[] = ["fast", "ultrafast"];
  // Each case runs in its own home: [name, permission, history, global Fast toggle, caller tier, sent tier].
  const cases: [string, OcxComboSpeedTier[] | undefined, (hoursAgo: number) => number, boolean | undefined, string | undefined, string | undefined][] = [
    ["an unsustainable account is sent at standard", BOTH, busy, undefined, undefined, undefined],
    ["Fast is sent when it is the fastest sustainable tier", BOTH, steady, undefined, undefined, "priority"],
    ["Ultrafast is sent when the account sustains it", BOTH, calm, undefined, undefined, "ultrafast"],
    ["a caller asking for Ultrafast does not raise the paced tier", BOTH, steady, undefined, "ultrafast", "priority"],
    ["a caller asking for standard does not lower the paced tier", BOTH, calm, undefined, "default", "ultrafast"],
    ["a Fast-only permission caps a calm account at Fast", ["fast"], calm, undefined, "ultrafast", "priority"],
    ["an empty permission is standard", [], calm, undefined, "priority", undefined],
    ["a target with no configured speed permission is standard", undefined, calm, undefined, "priority", undefined],
    ["the global Fast toggle off sends nothing accelerated", BOTH, calm, false, undefined, undefined],
    ["forced Fast folds Ultrafast into Fast", BOTH, calm, true, undefined, "priority"],
    ["forced Fast does not override an unsustainable account", BOTH, busy, true, undefined, undefined],
  ];
  for (const [name, permission, history, fastMode, callerTier, expected] of cases) {
    test(name, async () => {
      const config = pacingConfig(permission, fastMode === undefined ? {} : { fastMode });
      expect(await paced(config, history, callerTier)).toBe(expected as string);
      // The choice holds for later requests on the same account, whatever they ask for.
      expect(await sendTier(config)).toBe(expected as string);
    });
  }

  test("with pacing off the combo keeps its existing behaviour", async () => {
    const config = pacingConfig(["fast", "ultrafast"], {}, { jevQuotaPacing: undefined, jevSubscriptionFallback: undefined, jevEffortMode: "client" });
    reconcileJevQuotaActivation(config);
    expect(await sendTier(config, "ultrafast")).toBe("ultrafast");
    expect(await sendTier(config)).toBeUndefined();
  });

  test("a live auto combo does not pace the same model requested directly or through another combo", async () => {
    const config = pacingConfig(["fast", "ultrafast"]);
    config.combos!.manual = { strategy: "failover", targets: [{ provider: "openai", model: MODEL, speedTiers: ["fast"] }] };
    reconcileJevQuotaActivation(config);
    for (const selector of ["combo/manual", MODEL]) {
      expect(await sendTier(config, "priority", selector, log => {
        expect(log.attempts?.at(-1)?.tierOutcome?.jevQuotaPacing ?? log.tierOutcome?.jevQuotaPacing).toBeUndefined();
      })).toBe("priority");
    }
    expect(await sendTier(config, "priority", "combo/auto", log => {
      expect(log.attempts?.at(-1)?.tierOutcome?.jevQuotaPacing).toMatchObject({ requestedTier: "priority", sentTier: "standard", reason: "unknown_account" });
    })).toBeUndefined();
  });

  test("catalog speed and wire speed are independent of the JEV effort owner", async () => {
    const manualSpeed = pacingConfig(["fast", "ultrafast"], {}, { jevQuotaPacing: false });
    expect(await sendTier(manualSpeed, "priority")).toBe("priority");
    const autoSpeed = pacingConfig(["fast", "ultrafast"], {}, { jevEffortMode: "client" });
    reconcileJevQuotaActivation(autoSpeed);
    await sendTier(autoSpeed);
    publishWeekly(calm);
    expect(await sendTier(autoSpeed, "default", "combo/auto", log => {
      expect(log.attempts?.at(-1)?.tierOutcome?.jevQuotaPacing).toEqual({ requestedTier: "default", sentTier: "ultrafast", reason: "sustainable" });
    })).toBe("ultrafast");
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
    const parsed = { options: { serviceTier: "ultrafast" }, _rawBody: { model: MODEL, service_tier: "ultrafast" } } as unknown as OcxParsedRequest;
    planJevQuotaPacing(parsed, { route, config, policy: fastPolicyForModel(provider, MODEL, "openai", "responses", provider), permitted: ["fast", "ultrafast"], nativeUltraFast: true });
    const tier = () => [parsed.options.jevQuotaPacing!.applied, parsed.options.tierDecision, (parsed._rawBody as Wire).service_tier];
    // Before any account is selected the request is standard, whatever the caller sent.
    expect(tier()).toEqual(["standard", { kind: "drop" }, undefined]);
    const pool = (accountId: string) => ({ kind: "pool", accountId }) as unknown as CodexAuthContext;
    applyJevQuotaPacing(parsed, route, pool("calm"));
    expect(tier()).toEqual(["ultrafast", { kind: "forward-caller" }, "ultrafast"]);
    // The retry moved to an account that cannot sustain it, then to one with no history at all.
    applyJevQuotaPacing(parsed, route, pool("busy"));
    expect(tier()).toEqual(["standard", { kind: "drop" }, undefined]);
    applyJevQuotaPacing(parsed, route, pool("calm"));
    expect(parsed.options.jevQuotaPacing!.applied).toBe("ultrafast");
    applyJevQuotaPacing(parsed, route, pool("unseen"));
    expect(tier()).toEqual(["standard", { kind: "drop" }, undefined]);
    expect(parsed.options.tierObservation?.jevQuotaPacing?.reason).toBe("unknown_account");
    // A main context without a captured dispatch may be a caller's own credential: never the main account's history.
    applyJevQuotaPacing(parsed, route, { kind: "main", accountId: null } as CodexAuthContext);
    expect(parsed.options.jevQuotaPacing!.applied).toBe("standard");
    // A route that is not the Codex subscription backend plans no accelerated tier at all.
    const keyed = { provider: { adapter: "openai-responses" as const, baseUrl: "https://api.openai.com/v1", authMode: "key" as const, apiKey: "fixture-key", supportsServiceTier: true }, modelId: MODEL };
    const api = { options: {}, _rawBody: { service_tier: "priority" } } as unknown as OcxParsedRequest;
    planJevQuotaPacing(api, { route: keyed, config, policy: fastPolicyForModel(keyed.provider, MODEL, "openai-apikey", "responses", keyed.provider), permitted: ["fast", "ultrafast"], nativeUltraFast: true });
    applyJevQuotaPacing(api, keyed, pool("calm"));
    expect(api.options.jevQuotaPacing).toMatchObject({ candidates: [], applied: "standard" });
    expect(api.options.tierDecision).toEqual({ kind: "drop" });
    expect((api._rawBody as Wire).service_tier).toBeUndefined();
  });
});
