import { describe, expect, test } from "bun:test";
import { evaluateUsageRewrite } from "../../src/codex/desktop-compatibility/usage-policy";
import { UsageActivation } from "../../src/codex/desktop-compatibility/usage-activation";
import { UsageRelayController, type UsageIdentity } from "../../src/codex/desktop-compatibility/usage-controller";
import { createRoutedCapacityWatch, routedCapacityFromReports } from "../../src/codex/desktop-compatibility/routed-capacity";
import { CODEX_FORWARD_BASE_URL } from "../../src/providers/openai-forward-destination";
import type { ProviderQuotaReport } from "../../src/providers/quota/report-cache";
import type { OcxProviderConfig } from "../../src/types";

const account: UsageIdentity = { id: "fixture-account", userId: "fixture-user", plan: "pro", structure: "personal" };
// Shape of a real exhausted Pro snapshot as read by Codex Desktop 26.1120.
const usage = { account_id: account.id, user_id: account.userId, plan_type: "pro",
  rate_limit: { allowed: false, limit_reached: true, primary_window: { used_percent: 100, reset_at: 123456 } },
  rate_limit_reached_type: { type: "rate_limit_reached", details: "default" },
  spend_control: { reached: false }, credits: { has_credits: false, unlimited: false, overage_limit_reached: false } };
const exchange = { method: "GET", pathname: "/backend-api/wham/usage", status: 200 };
const routed = { scope: "routed-provider-capacity" as const, accountWideConsent: true };
const corrected = { ...usage, rate_limit: { ...usage.rate_limit, allowed: true, limit_reached: false }, rate_limit_reached_type: null };

describe("usage gate correction", () => {
  test("clears the plain quota reason that the current Desktop gate also reads", () => {
    const result = evaluateUsageRewrite(usage, { enabled: true, mode: "apply", status: 200, pathname: exchange.pathname, account });
    expect(result).toMatchObject({ changed: true, value: corrected });
    expect(usage.rate_limit_reached_type).toEqual({ type: "rate_limit_reached", details: "default" });
  });
  test("keeps an absent reason absent and leaves other reasons protected", () => {
    const { rate_limit_reached_type: _reason, ...withoutReason } = usage;
    const result = evaluateUsageRewrite(withoutReason, { enabled: true, mode: "apply", status: 200, pathname: exchange.pathname, account });
    expect(result.changed).toBe(true); expect("rate_limit_reached_type" in (result.value as object)).toBe(false);
    const workspace = { ...usage, rate_limit_reached_type: { type: "workspace_owner_credits_depleted" } };
    expect(evaluateUsageRewrite(workspace, { enabled: true, mode: "apply", status: 200, pathname: exchange.pathname, account }).changed).toBe(false);
  });
});

describe("routed provider capacity policy", () => {
  test("starts without an exhaustion observation, never expires and survives recovery", async () => {
    let now = 1000, refreshes = 0;
    const activation = new UsageActivation("account", async () => { refreshes++; return { requested: 1, closed: 1, failed: 0 }; },
      async () => "account", () => now);
    expect(await activation.activate({ ...routed, accountWideConsent: false })).toMatchObject({ accepted: false, reason: "account-wide-scope-not-accepted" });
    expect(await activation.activate(routed)).toMatchObject({ accepted: true, mode: "routed" }); expect(refreshes).toBe(1);
    expect((await activation.activate(routed)).reason).toBe("activation-already-pending");
    now += 3_600_000;
    expect(await activation.expireIfNeeded()).toBe(false);
    activation.observe("account", "available"); activation.observe("account", "protected");
    expect(activation.snapshot().mode).toBe("routed");
    expect(activation.recordOutput("account", activation.snapshot().generation)).toBe(true);
    await activation.refreshRouted(); expect(refreshes).toBe(2);
    await activation.observeOnly(); expect(activation.snapshot().mode).toBe("observe");
    expect(await activation.refreshRouted()).toBeNull(); expect(refreshes).toBe(3);
  });
  test("an identity change revokes the standing policy", async () => {
    const activation = new UsageActivation("account", async () => ({ requested: 0, closed: 0, failed: 0 }), async () => "account", () => 1000);
    await activation.activate(routed);
    const generation = activation.snapshot().generation;
    activation.invalidateIdentity();
    expect(activation.snapshot().mode).toBe("observe"); expect(activation.recordOutput("account", generation)).toBe(false);
  });
  test("corrects a usage record only while another provider has usage", async () => {
    let capacity: boolean | Error = true;
    const ctl = new UsageRelayController(account, async () => account, async () => account, () => 1000, 10_000_000, 180000, () => true,
      async () => { if (capacity instanceof Error) throw capacity; return capacity; });
    expect(await ctl.rewriteJson(JSON.stringify(usage), exchange)).toBeNull();
    expect((await ctl.activate(routed)).accepted).toBe(true);
    expect(JSON.parse((await ctl.rewriteJson(JSON.stringify(usage), exchange))!)).toEqual(corrected);
    capacity = false; expect(await ctl.rewriteJson(JSON.stringify(usage), exchange)).toBeNull();
    capacity = new Error("quota read failed"); expect(await ctl.rewriteJson(JSON.stringify(usage), exchange)).toBeNull();
    capacity = true;
    expect(await ctl.rewriteJson(JSON.stringify({ ...usage, spend_control: { reached: true } }), exchange)).toBeNull();
    expect(ctl.snapshot()).toMatchObject({ mode: "routed", outputs: 1 });
  });
});

describe("routed capacity evidence", () => {
  const now = 1_000_000;
  const providers: Record<string, OcxProviderConfig> = {
    openai: { adapter: "openai-responses", authMode: "forward", baseUrl: CODEX_FORWARD_BASE_URL },
    anthropic: { adapter: "anthropic", authMode: "oauth" },
    paused: { adapter: "anthropic", authMode: "oauth", disabled: true },
  } as Record<string, OcxProviderConfig>;
  const report = (provider: string, weeklyPercent: number): ProviderQuotaReport => ({ provider, label: provider, source: "fixture",
    quota: { weeklyPercent, weeklyResetAt: now + 60_000, updatedAt: now }, updatedAt: now });
  test("only an enabled provider other than the native ChatGPT account counts", () => {
    expect(routedCapacityFromReports({ providers }, [report("openai", 10)], now)).toBe(false);
    expect(routedCapacityFromReports({ providers }, [report("paused", 10)], now)).toBe(false);
    expect(routedCapacityFromReports({ providers }, [report("removed", 10)], now)).toBe(false);
    expect(routedCapacityFromReports({ providers }, [report("openai", 100), report("anthropic", 47)], now)).toBe(true);
  });
  test("an exhausted or unreported subscription does not count", () => {
    expect(routedCapacityFromReports({ providers }, [report("anthropic", 100)], now)).toBe(false);
    expect(routedCapacityFromReports({ providers }, [], now)).toBe(false);
  });
  test("a separate API key without a quota probe keeps the composer available when subscriptions are exhausted", () => {
    const api: OcxProviderConfig = { adapter: "openai-responses", authMode: "key", baseUrl: "https://api.openai.com/v1", apiKey: "fixture-api-key" };
    const subscriptions = [report("openai", 100), report("anthropic", 100)];
    const capacity = (overrides: Partial<OcxProviderConfig>) => routedCapacityFromReports({ providers: { ...providers, "openai-api": { ...api, ...overrides } } }, subscriptions, now);
    expect(capacity({})).toBe(true);
    expect(capacity({ disabled: true })).toBe(false);
    expect(capacity({ authMode: "forward" })).toBe(false);
    expect(capacity({ apiKey: undefined })).toBe(false);
    expect(capacity({ apiKey: "${OCX_DESKTOP_TEST_MISSING_API_KEY}" })).toBe(false);
    expect(capacity({ apiKeyPool: [{ id: "paused", key: "fixture-api-key", disabled: true }] })).toBe(false);
    expect(routedCapacityFromReports({ providers: { "openai-api": api } }, [report("openai-api", 100)], now)).toBe(false);
    const deepseek: OcxProviderConfig = { ...api, adapter: "openai-chat", baseUrl: "https://api.deepseek.com" };
    expect(routedCapacityFromReports({ providers: { deepseek } }, [], now)).toBe(false);
  });
});

describe("routed capacity watch", () => {
  test("refreshes only on a real change, ignores failed reads and rebaselines each routed period", async () => {
    const reads: (boolean | Error)[] = [true, new Error("quota read failed"), true, false, false, true];
    let refreshes = 0, period: number | null = 1;
    const watch = createRoutedCapacityWatch(async () => {
      const next = reads.shift()!;
      if (next instanceof Error) throw next;
      return next;
    }, async () => { refreshes++; }, () => period, 30);
    await watch(100); expect(refreshes).toBe(0);
    await watch(110); expect(reads).toHaveLength(5);
    await watch(130); expect(refreshes).toBe(0);
    await watch(160); expect(refreshes).toBe(0);
    await watch(190); expect(refreshes).toBe(1);
    period = null; await watch(200);
    period = 3; await watch(210); expect(refreshes).toBe(1);
    await watch(240); expect(refreshes).toBe(2);
  });
  test("a new activation between two ticks, or during a read, never reuses the old baseline", async () => {
    let refreshes = 0, period: number | null = 1, capacity = true;
    let duringRead: (() => void) | null = null;
    const watch = createRoutedCapacityWatch(async () => { duringRead?.(); return capacity; }, async () => { refreshes++; }, () => period, 30);
    await watch(100);
    capacity = false; period = 3;
    await watch(200); expect(refreshes).toBe(0);
    capacity = true; duringRead = () => { period = 5; };
    await watch(300); expect(refreshes).toBe(0);
    duringRead = null;
    await watch(400); capacity = false;
    await watch(500); expect(refreshes).toBe(1);
  });
});

