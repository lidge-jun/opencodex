/**
 * JEV subscription fallback on the wire: the decision service sees only eligible targets, the
 * paid API target stays out until every usable subscription account has current exhaustion
 * evidence, and the existing paid-call consent still guards the paid send.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { removeTreeAfterBackgroundWork } from "../helpers/remove-tree";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountQuota, setAccountQuotaFromParsed } from "../../src/codex/quota";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { clearPoolRotationState } from "../../src/codex/pool-rotation";
import { clearPoolRecoveryState } from "../../src/routing/probe-lease";
import { resetCodexAccountEgressConfigForTests } from "../../src/codex/account-egress-runtime";
import { clearCachedProviderQuotas } from "../../src/providers/quota-routing-cache";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { deactivateJevQuotaActivation, reconcileJevQuotaActivation } from "../../src/combos/jev-quota-activation";
import { resetJevPacingHistoryForTests, settleJevPacingHistoryPersistenceForTests } from "../../src/combos/jev-quota-pacing-history";
import { handleResponses } from "../../src/server/responses/core";
import type { OcxConfig } from "../../src/types";

const MODEL = "gpt-6.1-sol";
const SUBSCRIPTION = `openai/${MODEL}`;
const PAID = `openai-apikey/${MODEL}`;

describe("JEV subscription fallback wire contract", () => {
  const originalFetch = globalThis.fetch;
  const previousHome = process.env.OPENCODEX_HOME;
  let home = "";
  let releaseSpendHome: (() => void) | undefined;
  let sent: { kind: "subscription" | "paid"; body: Record<string, unknown> }[] = [];
  let offered: string[][] = [];
  let decisionBodies: string[] = [];
  let subscriptionResponse = (): Response => Response.json({
    id: "resp_sub", object: "response", status: "completed", model: MODEL, output: [],
    usage: { input_tokens: 10, output_tokens: 2 },
  });

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ocx-jev-fallback-wire-"));
    process.env.OPENCODEX_HOME = home;
    releaseSpendHome = acquireOwnedSpendHome();
    clearComboSelectionState(); clearComboTargetCooldowns(); clearCachedProviderQuotas();
    clearAccountQuota(); clearCodexUpstreamHealth(); clearThreadAccountMap();
    clearPoolRotationState(); clearPoolRecoveryState(); resetCodexAccountEgressConfigForTests();
    resetJevPacingHistoryForTests();
    sent = []; offered = []; decisionBodies = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const kind = url.includes("api.openai.com") ? "paid" : "subscription";
      sent.push({ kind, body });
      if (kind === "subscription") return subscriptionResponse();
      return Response.json({ id: "resp_paid", object: "response", status: "completed", model: body.model, output: [],
        usage: { input_tokens: 10, output_tokens: 2 } });
    }) as typeof fetch;
  });

  afterEach(async () => {
    deactivateJevQuotaActivation();
    clearAccountQuota(); clearCodexUpstreamHealth(); clearThreadAccountMap();
    clearPoolRotationState(); clearPoolRecoveryState(); resetCodexAccountEgressConfigForTests();
    clearCachedProviderQuotas(); clearComboSelectionState(); clearComboTargetCooldowns();
    await settleJevPacingHistoryPersistenceForTests();
    resetJevPacingHistoryForTests();
    releaseSpendHome?.();
    releaseSpendHome = undefined;
    globalThis.fetch = originalFetch;
    await removeTreeAfterBackgroundWork(home);
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
  });

  function config(extra: Partial<OcxConfig> = {}): OcxConfig {
    const id = "sub";
    saveCodexAccountCredential(id, {
      accessToken: "fixture-access", refreshToken: "fixture-refresh",
      expiresAt: Date.now() + 3_600_000, chatgptAccountId: "fixture-workspace",
    });
    bindStoredCodexPoolRoutingForTests();
    return {
      port: 0,
      defaultProvider: "openai",
      activeCodexAccountId: id,
      autoSwitchThreshold: 0,
      codexAccounts: [{ id, email: "sub@example.test", isMain: false, logLabel: "sub" }],
      providers: {
        openai: { adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex",
          codexAccountMode: "pool", upstreamWebsocket: false },
        "openai-apikey": { adapter: "openai-responses", authMode: "key", baseUrl: "https://api.openai.com/v1",
          apiKey: "fixture", models: [MODEL], liveModels: false },
        jev: { adapter: "jev-decision", liveModels: false, apiKey: "fixture-service-key",
          baseUrl: "https://api.typesafe.ai/v1/systemone",
          fetch: (async (_input: unknown, init?: RequestInit) => {
            decisionBodies.push(String(init?.body));
            const request = JSON.parse(String(init?.body)) as { questions?: { route?: { criteria?: Record<string, unknown> } } };
            const keys = Object.keys(request.questions?.route?.criteria ?? {});
            const targets = [...new Set(keys.map(key => key.split(":")[0]!))];
            offered.push(targets);
            const chosen = targets.find(target => target.startsWith("openai-apikey/")) ?? targets[0]!;
            return Response.json({ answers: { route: { choice: keys.find(key => key.startsWith(`${chosen}:`))! } } });
          }) as unknown as typeof fetch,
        },
      },
      combos: {
        "jev-auto": {
          strategy: "jev", jevSubscriptionFallback: true, allowMeteredTargets: true,
          targets: [
            { provider: "openai", model: MODEL },
            { provider: "openai-apikey", model: MODEL, metered: true },
          ],
        },
      },
      ...extra,
    };
  }

  async function post(cfg: OcxConfig): Promise<Response> {
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "combo/jev-auto", input: "ping", stream: false }),
    }), cfg, { model: "", provider: "" }, { admission: { kind: "loopback", source: "loopback" } });
    await response.text();
    return response;
  }

  test("subscription stays first until confirmed exhaustion, then paid gets Standard and reset returns to subscription", async () => {
    const cfg = config();
    reconcileJevQuotaActivation(cfg);
    expect((await post(cfg)).status).toBe(200);
    expect(offered).toEqual([[SUBSCRIPTION]]);
    expect(sent.map(row => row.kind)).toEqual(["subscription"]);

    // A partial reading or a forecast never unlocks paid inference.
    setAccountQuotaFromParsed("sub", { weeklyPercent: 90, weeklyResetAt: Math.floor((Date.now() + 600_000) / 1000) });
    expect((await post(cfg)).status).toBe(200);
    expect(offered.at(-1)).toEqual([SUBSCRIPTION]);
    expect(sent.map(row => row.kind)).toEqual(["subscription", "subscription"]);

    setAccountQuotaFromParsed("sub", { weeklyPercent: 100, weeklyResetAt: Math.floor((Date.now() + 600_000) / 1000) });
    expect((await post(cfg)).status).toBe(200);
    expect(offered.at(-1)).toEqual([PAID]);
    expect(sent.map(row => row.kind)).toEqual(["subscription", "subscription", "paid"]);
    expect(sent.at(-1)!.body.service_tier).toBeUndefined();
    const decisionBody = decisionBodies.join("\n");
    expect(decisionBody).not.toContain("fixture-workspace");
    expect(decisionBody).not.toContain("sub@example.test");
    expect(decisionBody).not.toContain("forecast");
    expect(decisionBody).not.toContain("quota");

    // The next reset makes the subscription eligible again.
    clearAccountQuota("sub");
    expect((await post(cfg)).status).toBe(200);
    expect(offered.at(-1)).toEqual([SUBSCRIPTION]);
    expect(sent.at(-1)!.kind).toBe("subscription");
  });

  test("missing paid consent refuses the exhausted fallback and sends nothing", async () => {
    const cfg = config();
    cfg.combos["jev-auto"]!.allowMeteredTargets = false;
    reconcileJevQuotaActivation(cfg);
    setAccountQuotaFromParsed("sub", { weeklyPercent: 100, weeklyResetAt: Math.floor((Date.now() + 600_000) / 1000) });
    const response = await post(cfg);
    expect(response.status).toBe(403);
    expect(sent).toEqual([]);
    expect(offered).toEqual([]);
  });

  test("a transient subscription failure never offers or sends the paid target", async () => {
    const cfg = config();
    reconcileJevQuotaActivation(cfg);
    subscriptionResponse = () => Response.json(
      { error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "Transient rate limit. Try again shortly." } },
      { status: 429, headers: { "Retry-After": "1" } },
    );
    const response = await post(cfg);
    expect([429, 503]).toContain(response.status);
    expect(offered).toEqual([[SUBSCRIPTION]]);
    expect(sent.map(row => row.kind)).toEqual(["subscription"]);
  });

  test("confirmed subscription exhaustion on this request permits the consented paid fallback", async () => {
    const cfg = config();
    reconcileJevQuotaActivation(cfg);
    subscriptionResponse = () => Response.json(
      { error: { type: "rate_limit_error", code: "insufficient_quota", message: "Quota exhausted" } },
      { status: 429, headers: { "Retry-After": "30" } },
    );
    const response = await post(cfg);
    expect(response.status).toBe(200);
    expect(offered).toEqual([[SUBSCRIPTION]]);
    expect(sent.map(row => row.kind)).toEqual(["subscription", "paid"]);
    expect(sent.at(-1)!.body.service_tier).toBeUndefined();
  });

  test("an exhaustion-only cooldown releases when subscription capacity recovers", async () => {
    const cfg = config();
    reconcileJevQuotaActivation(cfg);
    subscriptionResponse = () => Response.json(
      { error: { type: "rate_limit_error", code: "insufficient_quota", message: "Quota exhausted" } },
      { status: 429, headers: { "Retry-After": "30" } },
    );
    expect((await post(cfg)).status).toBe(200);
    expect(sent.map(row => row.kind)).toEqual(["subscription", "paid"]);
    // A reset restores subscription capacity before the 30s failure cooldown expires.
    clearCodexUpstreamHealth();
    clearPoolRotationState();
    setAccountQuotaFromParsed("sub", { weeklyPercent: 20, weeklyResetAt: Math.floor((Date.now() + 3_600_000) / 1000) });
    subscriptionResponse = () => Response.json({
      id: "resp_sub", object: "response", status: "completed", model: MODEL, output: [],
      usage: { input_tokens: 10, output_tokens: 2 },
    });
    expect((await post(cfg)).status).toBe(200);
    expect(offered.at(-1)).toEqual([SUBSCRIPTION]);
    expect(sent.map(row => row.kind)).toEqual(["subscription", "paid", "subscription"]);
  });

  test("a transient failure cooldown stays in force after the failure clears", async () => {
    const cfg = config();
    reconcileJevQuotaActivation(cfg);
    let attempts = 0;
    subscriptionResponse = () => ++attempts === 1
      ? Response.json(
        { error: { type: "rate_limit_error", code: "rate_limit_exceeded", message: "Transient rate limit. Try again shortly." } },
        { status: 429, headers: { "Retry-After": "30" } },
      )
      : Response.json({
        id: "resp_sub", object: "response", status: "completed", model: MODEL, output: [],
        usage: { input_tokens: 10, output_tokens: 2 },
      });
    const response = await post(cfg);
    expect([429, 503]).toContain(response.status);
    expect(sent.map(row => row.kind)).toEqual(["subscription"]);
    expect((await post(cfg)).status).not.toBe(200);
    expect(sent.map(row => row.kind)).toEqual(["subscription"]);
  });

  test("Codex account namespace targets stay eligible in JEV and unlock consented paid fallback on confirmed exhaustion", async () => {
    const cfg = config();
    cfg.codexAccountNamespaces = { "team-sub": "sub" };
    const nsTarget = `team-sub/${MODEL}`;
    cfg.combos["jev-auto"]!.targets = [
      { provider: "team-sub", model: MODEL },
      { provider: "openai-apikey", model: MODEL, metered: true },
    ];
    reconcileJevQuotaActivation(cfg);

    // Healthy namespace subscription target is offered and serves directly.
    expect((await post(cfg)).status).toBe(200);
    expect(offered.at(-1)).toEqual([nsTarget]);
    expect(sent.at(-1)!.kind).toBe("subscription");

    // In-flight confirmed exhaustion on the namespace target falls back to the consented paid target.
    subscriptionResponse = () => Response.json(
      { error: { type: "rate_limit_error", code: "insufficient_quota", message: "Quota exhausted" } },
      { status: 429, headers: { "Retry-After": "30" } },
    );
    expect((await post(cfg)).status).toBe(200);
    expect(offered.at(-1)).toEqual([nsTarget]);
    expect(sent.slice(-2).map(row => row.kind)).toEqual(["subscription", "paid"]);

    // Pre-request fresh confirmed exhaustion skips the namespace target and offers paid directly.
    clearComboTargetCooldowns();
    clearCodexUpstreamHealth();
    setAccountQuotaFromParsed("sub", { weeklyPercent: 100, weeklyResetAt: Math.floor((Date.now() + 600_000) / 1000) });
    expect((await post(cfg)).status).toBe(200);
    expect(offered.at(-1)).toEqual([PAID]);
    expect(sent.at(-1)!.kind).toBe("paid");
  });
});
