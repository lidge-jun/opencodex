import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { OCX_WASM_BRAIN_ENV, resetOcxCoreBrainForTests } from "../../src/lib/ocx-core-brain";
import { OCX_CORE_ABI_VERSION, createOcxCoreFallbackBridge } from "../../src/lib/ocx-wasm-bridge";
import type {
  PooledQuotaRequest, PooledQuotaResponse, VendorQuotaRequest, VendorQuotaResponse, VendorQuotaVendor,
} from "../../src/lib/ocx-wasm-quota-contract";
import { parseOllamaCloudBalance, parseOllamaCloudQuota } from "../../src/providers/quota/vendor-probes-ollama";
import { parseVolcengineAfpQuota } from "../../src/providers/quota/volcengine";
import { parseXaiCreditsResponse } from "../../src/providers/quota/vendor-probes-oauth";
import { parseAbliterationCredits, parseBf16AccountMe, parseZaiQuotaLimits } from "../../src/providers/quota/vendor-probes-key";
import { AUTHORITATIVE_EMPTY_QUOTA } from "../../src/providers/quota/report-cache";
import { pooledWindows, type PooledAccountInput } from "../../src/quota-pool/pooled";
import { repoPath } from "../helpers/repo-root";

const NOW_MS = 1_800_000_000_000;
const PAST_RESET_ISO = "2020-01-01T00:00:00.000Z";
const PAST_RESET_MS = 1_577_836_800_000;
const FUTURE_RESET_ISO = "2030-01-01T00:00:00.000Z";
const FUTURE_RESET_MS = 1_893_456_000_000;

const savedBrain = process.env[OCX_WASM_BRAIN_ENV];

function restoreBrain(): void {
  if (savedBrain === undefined) delete process.env[OCX_WASM_BRAIN_ENV];
  else process.env[OCX_WASM_BRAIN_ENV] = savedBrain;
  resetOcxCoreBrainForTests();
}

function runRustAbi(op: string, payload: unknown): Record<string, unknown> | null {
  const exeName = process.platform === "win32" ? "ocx-core-wasm-wasi.exe" : "ocx-core-wasm-wasi";
  const rustBin = repoPath("native", "target", "debug", exeName);
  if (!existsSync(rustBin)) return null;
  const proc = Bun.spawnSync([rustBin], {
    stdin: new TextEncoder().encode(JSON.stringify({ op, payload })),
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(proc.exitCode).toBe(0);
  return JSON.parse(new TextDecoder().decode(proc.stdout)) as Record<string, unknown>;
}

function assertNormalizedRatios(resp: VendorQuotaResponse, label: string): void {
  const q = resp.quota;
  if (!q) return;
  const ratios = [
    q.fiveHourUtilizationRatio,
    q.weeklyUtilizationRatio,
    q.monthlyUtilizationRatio,
    q.creditsUsd?.utilizationRatio,
    ...(q.customWindows?.map(w => w.utilizationRatio) ?? []),
    ...(q.windows?.map(w => w.utilizationRatio) ?? []),
  ].filter((v): v is number => v !== undefined);
  for (const r of ratios) {
    expect(Number.isFinite(r), `${label}: finite ratio`).toBe(true);
    expect(r, `${label}: ratio >= 0`).toBeGreaterThanOrEqual(0);
    expect(r, `${label}: ratio <= 1`).toBeLessThanOrEqual(1);
    expect(Object.is(r, -0), `${label}: no -0.0`).toBe(false);
  }
}

describe("unified quota response parsers WASM bridge and Rust parity", () => {
  afterEach(restoreBrain);

  test("Cursor period, summary, and auth parsers match across TS fallback and Rust ABI (0%/50%/100%, clamping, past resets)", () => {
    const bridge = createOcxCoreFallbackBridge();
    const cases: Array<{ name: string; req: VendorQuotaRequest; check: (r: VendorQuotaResponse) => void }> = [
      {
        name: "cursor period usage 0% / 50% / 100% + clamping + weekly plan metadata",
        req: {
          vendor: "cursor_period_usage",
          nowMs: NOW_MS,
          payload: {
            billingCycleEnd: "1893456000000",
            planUsage: { totalPercentUsed: 50, autoPercentUsed: -25, apiPercentUsed: 150 },
          },
          secondaryPayload: {
            planInfo: {
              planName: "Pro\u{202e} Plus",
              includedUsagePeriod: "INCLUDED_USAGE_PERIOD_WEEKLY",
              includedUsageResetsAt: FUTURE_RESET_ISO,
              keptLegacyPlanName: "Legacy Pro",
            },
            isMerged: true,
          },
          tertiaryPayload: { plan: "SuperGrok", legacyTeamSeat: true },
        },
        check: r => {
          expect(r.outcome).toBe("ok");
          expect(r.quota?.weeklyUtilizationRatio).toBe(0.5);
          expect(r.quota?.weeklyResetAtMs).toBe(FUTURE_RESET_MS);
          expect(r.quota?.customWindows?.[0]?.utilizationRatio).toBe(0);
          expect(r.quota?.customWindows?.[1]?.utilizationRatio).toBe(1);
          expect(r.quota?.planLabel).toBe("Pro Plus (Legacy Pro, SuperGrok)");
        },
      },
      {
        name: "cursor summary 0% with past reset timestamp preserved in epoch ms",
        req: {
          vendor: "cursor_usage_summary",
          nowMs: NOW_MS,
          payload: {
            billingCycleEnd: PAST_RESET_ISO,
            individualUsage: { plan: { used: 0, limit: 500 } },
          },
        },
        check: r => {
          expect(r.quota?.monthlyUtilizationRatio).toBe(0);
          expect(r.quota?.monthlyResetAtMs).toBe(PAST_RESET_MS);
        },
      },
      {
        name: "cursor auth usage 100% and Jan 31 +1 month UTC rollover",
        req: {
          vendor: "cursor_auth_usage",
          nowMs: NOW_MS,
          payload: {
            startOfMonth: "2025-01-31T22:10:00.000Z",
            "gpt-4": { numRequests: 500, maxRequestUsage: 500 },
          },
        },
        check: r => {
          expect(r.quota?.monthlyUtilizationRatio).toBe(1);
          expect(r.quota?.monthlyResetAtMs).toBe(Date.UTC(2025, 2, 3));
        },
      },
    ];

    for (const tc of cases) {
      const tsRes = bridge.parseVendorQuota(tc.req);
      expect(tsRes.ok, tc.name).toBe(true);
      expect(tsRes.abiVersion).toBe(OCX_CORE_ABI_VERSION);
      assertNormalizedRatios(tsRes.data!, tc.name);
      tc.check(tsRes.data!);

      const rustRes = runRustAbi("parse_vendor_quota", tc.req);
      if (rustRes) {
        expect(rustRes.ok, `rust ${tc.name}`).toBe(true);
        expect(rustRes.abiVersion).toBe(OCX_CORE_ABI_VERSION);
        expect(rustRes.data, `rust parity ${tc.name}`).toEqual(tsRes.data);
      }
    }
  });

  test("all OAuth, subscription, and balance vendor parsers match TS fallback and compiled Rust ABI", () => {
    const bridge = createOcxCoreFallbackBridge();
    const cases: Array<{ name: string; req: VendorQuotaRequest }> = [
      {
        name: "anthropic limits + weekly_scoped_shares + extra_usage",
        req: {
          vendor: "anthropic_oauth_usage",
          nowMs: NOW_MS,
          includeClaudeExtraUsage: true,
          payload: {
            limits: [
              { kind: "session", percent: 0, is_active: true, resets_at: FUTURE_RESET_ISO },
              { kind: "weekly_all", percent: 50, resets_at: FUTURE_RESET_ISO },
              { kind: "weekly_scoped", percent: 100, scope: { model: { display_name: "Claude Fable" } }, resets_at: PAST_RESET_ISO },
            ],
            weekly_scoped_shares: [{ limit_index: 2, allowance_percent_of_weekly: 50 }],
            extra_usage: { is_enabled: true, used_credits: 50, monthly_limit: 100 },
          },
        },
      },
      {
        name: "antigravity summary with Gem, Cla, and Argon isolation",
        req: {
          vendor: "antigravity_quota_summary",
          nowMs: NOW_MS,
          payload: {
            groups: [
              {
                displayName: "Gemini",
                buckets: [
                  { bucketId: "gem-5h", window: "5h", remainingFraction: 1.0, resetTime: FUTURE_RESET_ISO },
                  { bucketId: "argon-5h", window: "5h", remainingFraction: 0.5, resetTime: PAST_RESET_ISO },
                ],
              },
              {
                displayName: "Claude 3P",
                buckets: [{ bucketId: "cla-weekly", window: "weekly", remainingFraction: 0.0, resetTime: FUTURE_RESET_ISO }],
              },
            ],
          },
        },
      },
      {
        name: "antigravity available models",
        req: {
          vendor: "antigravity_available_models",
          nowMs: NOW_MS,
          payload: {
            models: {
              "gemini-3-pro": { displayName: "Gemini 3 Pro", quotaInfo: { remainingFraction: 0.5, resetTime: FUTURE_RESET_ISO } },
              "claude-sonnet": { displayName: "Claude Sonnet", quotaInfo: { remainingFraction: 0.0, resetTime: PAST_RESET_ISO } },
            },
          },
        },
      },
      {
        name: "xai weekly credits 50% + past reset",
        req: {
          vendor: "xai_weekly_credits",
          nowMs: NOW_MS,
          payload: { config: { creditUsagePercent: 50, currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: PAST_RESET_ISO } } },
        },
      },
      {
        name: "xai legacy billing 100%",
        req: {
          vendor: "xai_legacy_billing",
          nowMs: NOW_MS,
          payload: { config: { monthlyLimit: { val: 2000 }, used: { val: 2000 }, billingPeriodEnd: FUTURE_RESET_ISO } },
        },
      },
      {
        name: "volcengine afp 5h + daily + weekly",
        req: {
          vendor: "volcengine_afp",
          nowMs: NOW_MS,
          payload: {
            Result: {
              AFPFiveHour: { Quota: 100, Used: 50, ResetTimestamp: 1_893_456_000 },
              AFPDaily: { Quota: 400, Used: 100 },
              AFPWeekly: { Quota: 1000, Used: 1000 },
            },
          },
        },
      },
      {
        name: "volcengine coding plan",
        req: {
          vendor: "volcengine_coding_plan",
          nowMs: NOW_MS,
          payload: {
            Result: {
              QuotaUsage: [
                { Level: "5h", Percent: 0, ResetTime: FUTURE_RESET_ISO },
                { Level: "weekly", Percent: 50 },
                { Level: "monthly", Percent: 100 },
              ],
            },
          },
        },
      },
      {
        name: "ollama cloud balance with purchased credits",
        req: {
          vendor: "ollama_cloud_balance",
          nowMs: NOW_MS,
          payload: {
            included: {
              session: { remaining_percent: 50, resets_at: FUTURE_RESET_ISO },
              weekly: { usage: 1.0 },
              allowance_usd: 20,
              balance_usd: 10,
              period: { until: FUTURE_RESET_ISO },
            },
            purchased: { balance_usd: 5 },
          },
        },
      },
      {
        name: "ollama cloud usage",
        req: {
          vendor: "ollama_cloud_usage",
          nowMs: NOW_MS,
          payload: { limits: { session: { usage: 0 }, weekly: { usage: 0.5 }, monthly: { usage: 1.2 } } },
        },
      },
      {
        name: "zai limits + authoritative empty",
        req: {
          vendor: "zai_quota_limits",
          nowMs: NOW_MS,
          payload: {
            data: {
              limits: [
                { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 50, nextResetTime: FUTURE_RESET_MS },
                { type: "CREDIT_LIMIT", unit: 6, number: 1, currentValue: 100, usage: 100, nextResetTime: PAST_RESET_MS },
              ],
            },
          },
        },
      },
      {
        name: "zai limits authoritative empty on MCP-only row",
        req: {
          vendor: "zai_quota_limits",
          nowMs: NOW_MS,
          payload: { data: { limits: [{ type: "TIME_LIMIT", percentage: 25 }] } },
        },
      },
      {
        name: "zai legacy",
        req: {
          vendor: "zai_quota_legacy",
          nowMs: NOW_MS,
          payload: { data: { fiveHourPercent: 0, weeklyPercent: 50, monthlyPercent: 100 } },
        },
      },
      {
        name: "kimi usage counters + used_ratio + monthly",
        req: {
          vendor: "kimi_usage",
          nowMs: NOW_MS,
          payload: {
            limits: [
              { window: { duration: 5, timeUnit: "TIME_UNIT_HOUR" }, detail: { limit: 1000, used: 500, resetTime: FUTURE_RESET_ISO } },
              { name: "7d weekly", detail: { used_ratio: 1.0 } },
            ],
            usages: { limit_month_total: { percent: 0 } },
          },
        },
      },
      {
        name: "command code credits + subscription spend",
        req: {
          vendor: "command_code_credits",
          nowMs: NOW_MS,
          payload: {
            credits: { monthlyCredits: 50, purchasedCredits: 0, freeCredits: 0 },
            windowLimits: {
              fiveHour: { cap: 100, used: 50, resetAt: FUTURE_RESET_ISO },
              weekly: { cap: 100, used: 100, resetAt: PAST_RESET_ISO },
            },
          },
          secondaryPayload: { currentPeriodStart: "2026-12-01T00:00:00Z", currentPeriodEnd: FUTURE_RESET_ISO },
          tertiaryPayload: { totalCost: 50 },
        },
      },
      {
        name: "opencode go usage",
        req: {
          vendor: "opencode_go_usage",
          nowMs: NOW_MS,
          payload: { usage: { rolling: { percent: 0, resetsAt: FUTURE_RESET_ISO }, weekly: { percent: 50 }, monthly: { percent: 100 } } },
        },
      },
      {
        name: "cline usage limits",
        req: {
          vendor: "cline_usage_limits",
          nowMs: NOW_MS,
          payload: {
            data: {
              limits: [
                { type: "five_hour", percentUsed: 0, resetsAt: FUTURE_RESET_ISO },
                { type: "weekly", percentUsed: 50, resetsAt: PAST_RESET_ISO },
                { type: "monthly", percentUsed: 100 },
              ],
            },
          },
        },
      },
      {
        name: "minimax remains",
        req: {
          vendor: "minimax_remains",
          nowMs: NOW_MS,
          payload: {
            base_resp: { status_code: 0 },
            model_remains: [{
              model_name: "general",
              current_interval_remaining_percent: 50,
              end_time: FUTURE_RESET_MS,
              current_weekly_status: 1,
              current_weekly_remaining_percent: 0,
              weekly_end_time: PAST_RESET_MS,
            }],
          },
        },
      },
      {
        name: "synthetic quotas",
        req: {
          vendor: "synthetic_quotas",
          nowMs: NOW_MS,
          payload: {
            rollingFiveHourLimit: 50,
            planWeeklyLimit: { percentRemaining: 0 },
            subscription: { limit: 100, requests: 25, renewsAt: FUTURE_RESET_ISO },
            search: { hourly: 75 },
          },
        },
      },
      {
        name: "openrouter key info + terminal no-cap",
        req: {
          vendor: "openrouter_key_info",
          nowMs: NOW_MS,
          payload: { data: { limit: 20, limit_remaining: 10 } },
        },
      },
      {
        name: "openrouter terminal no-cap",
        req: {
          vendor: "openrouter_key_info",
          nowMs: NOW_MS,
          payload: { data: { limit: null, usage: 10 } },
        },
      },
      {
        name: "deepseek balance currency ranking",
        req: {
          vendor: "deepseek_balance",
          nowMs: NOW_MS,
          payload: { balance_infos: [{ currency: "CNY", total_balance: "10.50" }, { currency: "USD", total_balance: "2.25", granted_balance: "1.00" }] },
        },
      },
      {
        name: "moonshot CN balance",
        req: {
          vendor: "moonshot_balance",
          nowMs: NOW_MS,
          isChinaHost: true,
          payload: { data: { available_balance: 50, voucher_balance: 10, cash_balance: 40 } },
        },
      },
      {
        name: "venice balance DIEM + USD",
        req: {
          vendor: "venice_balance",
          nowMs: NOW_MS,
          payload: { balances: { DIEM: 12.5, USD: 5 }, diem_epoch_used: 50, diem_epoch_allocated: 100 },
        },
      },
      {
        name: "deepinfra checklist spend limit",
        req: {
          vendor: "deepinfra_checklist",
          nowMs: NOW_MS,
          payload: { stripe_balance: -25, spending_limit: 100, total_amount_due: 50 },
        },
      },
      {
        name: "neuralwatt quota",
        req: {
          vendor: "neuralwatt_quota",
          nowMs: NOW_MS,
          payload: {
            subscription: { kwh_used: 5, kwh_included: 10, current_period_end: FUTURE_RESET_ISO },
            balance: { total_credits_usd: 100, credits_remaining_usd: 0 },
          },
        },
      },
      {
        name: "abliteration credits 50% + authoritative empty",
        req: {
          vendor: "abliteration_credits",
          nowMs: NOW_MS,
          payload: { data: { total_credits: 100, total_usage: 50 } },
        },
      },
      {
        name: "abliteration authoritative empty",
        req: {
          vendor: "abliteration_credits",
          nowMs: NOW_MS,
          payload: { data: { total_credits: 0, total_usage: 0 } },
        },
      },
      {
        name: "bf16 account me",
        req: {
          vendor: "bf16_account_me",
          nowMs: NOW_MS,
          payload: { balance: { available_usd: 15.5 }, concurrency: { in_use: 2, limit: 4 } },
        },
      },
      {
        name: "vercel ai gateway token pass + balance",
        req: {
          vendor: "vercel_ai_gateway_credits",
          nowMs: NOW_MS,
          payload: {
            balance: "12.50",
            token_pass: {
              granted: "100",
              remaining: "50",
              resets_at: FUTURE_RESET_ISO,
              window: { limit: "20", used: "10", started_at: "2030-01-01T00:00:00Z", resets_at: "2030-01-01T05:00:00Z" },
            },
          },
        },
      },
      {
        name: "mistral dual-body with half-away-from-zero rounding",
        req: {
          vendor: "mistral_budget",
          nowMs: NOW_MS,
          payload: { api_budget: { initial_budget: 1, usage_percentage: 12.5, currency: "usd", reset_at: FUTURE_RESET_ISO } },
          secondaryPayload: { plan_name: "TEAM" },
        },
      },
      {
        name: "a6api billing normal + reconciliation failure",
        req: {
          vendor: "a6api_billing",
          nowMs: NOW_MS,
          payload: { hard_limit_usd: 50 },
          secondaryPayload: { total_granted: 1000, total_used: 500, total_available: 500, expires_at: FUTURE_RESET_ISO },
        },
      },
    ];

    for (const tc of cases) {
      const tsRes = bridge.parseVendorQuota(tc.req);
      expect(tsRes.ok, tc.name).toBe(true);
      expect(tsRes.abiVersion).toBe(OCX_CORE_ABI_VERSION);
      assertNormalizedRatios(tsRes.data!, tc.name);

      const rustRes = runRustAbi("parse_vendor_quota", tc.req);
      if (rustRes) {
        expect(rustRes.ok, `rust ${tc.name}`).toBe(true);
        expect(rustRes.abiVersion).toBe(OCX_CORE_ABI_VERSION);
        expect(rustRes.data, `rust parity ${tc.name}`).toEqual(tsRes.data);
      }
    }
  });

  test("pooled quota normalization matches TS fallback, live pooledWindows, and compiled Rust ABI", () => {
    const bridge = createOcxCoreFallbackBridge();
    const obsFresh = "2027-01-15T07:50:00.000Z";
    const obsStale = "2027-01-15T07:00:00.000Z";
    const futureA = "2027-01-15T09:00:00.000Z";
    const futureB = "2027-01-15T10:00:00.000Z";
    const pastReset = "2027-01-15T07:59:59.000Z";

    const scenarios: Array<{ name: string; req: PooledQuotaRequest }> = [
      {
        name: "weighted 0% and 100% accounts with past reset and stale reading dropped",
        req: {
          nowMs: NOW_MS,
          accounts: [
            {
              eligible: true,
              weight: 1,
              windows: [
                { id: "5h", kind: "burst_5h", label: "5-hour", usedPercent: 0, unit: "requests", resetsAt: futureA, windowSeconds: 18_000, source: "measured", observedAt: obsFresh, exhausted: false },
                { id: "expired", kind: "daily", label: "Expired", usedPercent: 100, resetsAt: pastReset, source: "measured", observedAt: obsFresh, exhausted: true },
              ],
            },
            {
              eligible: true,
              weight: 1,
              windows: [
                { id: "5h", kind: "burst_5h", label: "5-hour", usedPercent: 100, unit: "requests", resetsAt: futureB, windowSeconds: 18_000, source: "measured", observedAt: obsFresh, exhausted: true },
                { id: "stale", kind: "weekly", label: "Stale", usedPercent: 80, resetsAt: futureB, source: "measured", observedAt: obsStale, exhausted: false },
              ],
            },
          ],
        },
      },
      {
        name: "cross-window exhaustion emits availability with earliest recovery",
        req: {
          nowMs: NOW_MS,
          accounts: [
            {
              eligible: true,
              weight: 1,
              windows: [{ id: "5h", kind: "burst_5h", label: "5-hour", usedPercent: 100, resetsAt: futureA, source: "measured", observedAt: obsFresh, exhausted: true }],
            },
            {
              eligible: true,
              weight: 1,
              windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 100, resetsAt: futureB, source: "measured", observedAt: obsFresh, exhausted: true }],
            },
          ],
        },
      },
    ];

    for (const sc of scenarios) {
      const tsRes = bridge.normalizePooledQuota(sc.req);
      expect(tsRes.ok, sc.name).toBe(true);
      const data = tsRes.data as PooledQuotaResponse;
      for (const w of data.windows) {
        if (w.utilizationRatio !== undefined) {
          expect(w.utilizationRatio).toBeGreaterThanOrEqual(0);
          expect(w.utilizationRatio).toBeLessThanOrEqual(1);
        }
      }

      const rustRes = runRustAbi("normalize_pooled_quota", sc.req);
      if (rustRes) {
        expect(rustRes.ok, `rust ${sc.name}`).toBe(true);
        expect(rustRes.data, `rust parity ${sc.name}`).toEqual(tsRes.data);
      }

      // Live pooledWindows parity with OCX_WASM_BRAIN off vs on.
      delete process.env[OCX_WASM_BRAIN_ENV];
      resetOcxCoreBrainForTests();
      const liveDefault = pooledWindows(sc.req.accounts as unknown as PooledAccountInput[], sc.req.nowMs);
      process.env[OCX_WASM_BRAIN_ENV] = "1";
      resetOcxCoreBrainForTests();
      const liveBrain = pooledWindows(sc.req.accounts as unknown as PooledAccountInput[], sc.req.nowMs);
      expect(liveBrain, `live pooledWindows ${sc.name}`).toEqual(liveDefault);
    }
  });

  test("malformed and unrecognized upstream payloads return explicit errors and never fabricate 0%", () => {
    const bridge = createOcxCoreFallbackBridge();
    const vendors: VendorQuotaVendor[] = [
      "cursor_period_usage", "cursor_usage_summary", "cursor_auth_usage", "anthropic_oauth_usage",
      "antigravity_quota_summary", "antigravity_available_models", "xai_weekly_credits", "xai_legacy_billing",
      "volcengine_afp", "volcengine_coding_plan", "ollama_cloud_balance", "ollama_cloud_usage",
      "zai_quota_limits", "zai_quota_legacy", "kimi_usage", "command_code_credits",
      "opencode_go_usage", "cline_usage_limits", "minimax_remains", "synthetic_quotas",
      "deepseek_balance", "moonshot_balance", "venice_balance", "deepinfra_checklist",
      "neuralwatt_quota", "abliteration_credits", "bf16_account_me", "vercel_ai_gateway_credits",
      "mistral_budget",
    ];

    for (const vendor of vendors) {
      for (const badPayload of [null, [], "garbage", 123, {}]) {
        const req: VendorQuotaRequest = { vendor, payload: badPayload, nowMs: NOW_MS };
        const tsRes = bridge.parseVendorQuota(req);
        expect(tsRes.ok, `${vendor} bad=${JSON.stringify(badPayload)}`).toBe(false);
        expect(tsRes.data).toBeUndefined();
        expect(tsRes.error?.code).toBeTruthy();

        const rustRes = runRustAbi("parse_vendor_quota", req) as { ok: boolean; error?: { code: string } } | null;
        if (rustRes) {
          expect(rustRes.ok, `rust ${vendor} bad=${JSON.stringify(badPayload)}`).toBe(false);
          expect(rustRes.error?.code, `rust code ${vendor}`).toBe(tsRes.error?.code);
        }
      }
    }

    // Unknown vendor rejected cleanly by both TS and Rust.
    const unknownTs = JSON.parse(bridge.dispatchRawJson(JSON.stringify({
      op: "parse_vendor_quota",
      payload: { vendor: "unknown_vendor_xyz", payload: {}, nowMs: NOW_MS },
    }))) as { ok: boolean; error?: { code: string } };
    expect(unknownTs.ok).toBe(false);
    expect(unknownTs.error?.code).toBe("invalid_json");
    const unknownRust = runRustAbi("parse_vendor_quota", { vendor: "unknown_vendor_xyz", payload: {}, nowMs: NOW_MS }) as {
      ok: boolean; error?: { code: string };
    } | null;
    if (unknownRust) {
      expect(unknownRust.ok).toBe(false);
      expect(unknownRust.error?.code).toBe("invalid_json");
    }
  });

  test("live TS parsers match identically with OCX_WASM_BRAIN off vs on", () => {
    const volcPayload = { Result: { AFPFiveHour: { Quota: 100, Used: 50, ResetTimestamp: 1_893_456_000 } } };
    const ollamaBalPayload = { included: { session: { remaining_percent: 50, resets_at: FUTURE_RESET_ISO }, allowance_usd: 20, balance_usd: 5 } };
    const ollamaUsePayload = { limits: { session: { usage: 0.25 }, weekly: { usage: 0.75 } } };

    delete process.env[OCX_WASM_BRAIN_ENV];
    resetOcxCoreBrainForTests();
    const offVolc = parseVolcengineAfpQuota(volcPayload, NOW_MS);
    const offOllamaBal = parseOllamaCloudBalance(ollamaBalPayload);
    const offOllamaUse = parseOllamaCloudQuota(ollamaUsePayload);

    process.env[OCX_WASM_BRAIN_ENV] = "1";
    resetOcxCoreBrainForTests();
    const onVolc = parseVolcengineAfpQuota(volcPayload, NOW_MS);
    const onOllamaBal = parseOllamaCloudBalance(ollamaBalPayload);
    const onOllamaUse = parseOllamaCloudQuota(ollamaUsePayload);

    expect(onVolc).toEqual(offVolc);
    expect(onOllamaBal && { ...onOllamaBal, updatedAt: 0 }).toEqual(offOllamaBal && { ...offOllamaBal, updatedAt: 0 });
    expect(onOllamaUse && { ...onOllamaUse, updatedAt: 0 }).toEqual(offOllamaUse && { ...offOllamaUse, updatedAt: 0 });

    // Confirm existing pure TS vendor parsers remain unaffected by default TS engine.
    expect(parseXaiCreditsResponse({ config: { creditUsagePercent: 50, currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: FUTURE_RESET_ISO } } })).toEqual({ percent: 50, resetAt: FUTURE_RESET_MS });
    expect(parseZaiQuotaLimits({ limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 50 }] })?.fiveHourPercent).toBe(50);
    expect(parseAbliterationCredits({ data: { total_credits: 0, total_usage: 0 } })).toBe(AUTHORITATIVE_EMPTY_QUOTA);
    expect(parseBf16AccountMe({ balance: { available_usd: 10 }, concurrency: { in_use: 1, limit: 2 } })).toEqual([
      { label: "USD balance ($10.00)", percent: 0 },
      { label: "Concurrency (1/2)", percent: 50 },
    ]);
  });

  test("overflow, rounding, timestamp, epoch-0 pooled, and kimi boundary regressions match across TS and Rust", () => {
    const bridge = createOcxCoreFallbackBridge();
    const vendorCases: Array<{ name: string; req: VendorQuotaRequest; expectOk: boolean }> = [
      {
        name: "vercel 1e308 granted overflow omits monthly without null/NaN",
        req: { vendor: "vercel_ai_gateway_credits", nowMs: NOW_MS, payload: { token_pass: { remaining: 10, window: { limit: 1e308, used: 0, started_at: null, resets_at: null } } } },
        expectOk: true,
      },
      {
        name: "a6api usdPerUnit overflow -> terminal_failure",
        req: { vendor: "a6api_billing", nowMs: NOW_MS, payload: { hard_limit_usd: 1e308 }, secondaryPayload: { total_granted: 1e-308, total_used: 0, total_available: 1e-308 } },
        expectOk: true,
      },
      {
        name: "command code remaining overflow omits creditsUsd",
        req: { vendor: "command_code_credits", nowMs: NOW_MS, payload: { credits: { monthlyCredits: 1e308, purchasedCredits: 1e308, freeCredits: 0 } }, secondaryPayload: { currentPeriodStart: "2026-12-01T00:00:00Z" }, tertiaryPayload: { totalCost: 10 } },
        expectOk: false,
      },
      {
        name: "ollama balance overflow skips creditsUsd",
        req: { vendor: "ollama_cloud_balance", nowMs: NOW_MS, payload: { included: { allowance_usd: 1e308, balance_usd: -1e308 } } },
        expectOk: false,
      },
      {
        name: "deepseek toFixed(2) parity on 1.005 and 1e40",
        req: { vendor: "deepseek_balance", nowMs: NOW_MS, payload: { balance_infos: [{ currency: "USD", total_balance: 1.005 }, { currency: "EUR", total_balance: 1e40 }] } },
        expectOk: true,
      },
      {
        name: "venice negative sub-cent -0.001 formats as $-0.00",
        req: { vendor: "venice_balance", nowMs: NOW_MS, payload: { balances: { USD: -0.001 } } },
        expectOk: true,
      },
      {
        name: "volcengine afp 1e307 formats as 1e+307",
        req: { vendor: "volcengine_afp", nowMs: NOW_MS, payload: { Result: { AFPDaily: { Quota: 1e307, Used: 0 } } } },
        expectOk: true,
      },
      {
        name: "cursor auth max-date rollover omits resetAtMs cleanly",
        req: { vendor: "cursor_auth_usage", nowMs: NOW_MS, payload: { startOfMonth: 8_640_000_000_000_000, "gpt-4": { numRequests: 1, maxRequestUsage: 10 } } },
        expectOk: true,
      },
      {
        name: "cursor auth ratio overflow rejected cleanly",
        req: { vendor: "cursor_auth_usage", nowMs: NOW_MS, payload: { "gpt-4": { numRequests: 1e308, maxRequestUsage: 1 } } },
        expectOk: false,
      },
      {
        name: "xai legacy billing ratio overflow rejected cleanly",
        req: { vendor: "xai_legacy_billing", nowMs: NOW_MS, payload: { config: { monthlyLimit: { val: 1 }, used: { val: 1e307 } } } },
        expectOk: false,
      },
      {
        name: "kimi null window fallback + 17day weekly match",
        req: { vendor: "kimi_usage", nowMs: NOW_MS, payload: { limits: [{ duration: 5, timeUnit: "HOUR", window: { duration: null, timeUnit: null }, detail: { percent: 50 } }, { name: "17day window", detail: { percent: 40 } }] } },
        expectOk: true,
      },
      {
        name: "kimi underscore limit_5h rejected",
        req: { vendor: "kimi_usage", nowMs: NOW_MS, payload: { limits: [{ name: "limit_5h", detail: { percent: 40 } }] } },
        expectOk: false,
      },
      {
        name: "antigravity summary empty displayName stays empty string",
        req: { vendor: "antigravity_quota_summary", nowMs: NOW_MS, payload: { groups: [{ displayName: "", buckets: [{ window: "5h", remainingFraction: 0.5 }] }] } },
        expectOk: true,
      },
      {
        name: "leap second :60 and TZ-less ISO rejected as reset timestamps",
        req: { vendor: "opencode_go_usage", nowMs: NOW_MS, payload: { usage: { rolling: { percent: 25, resetsAt: "2030-01-01T00:00:60Z" }, weekly: { percent: 50, resetsAt: "2030-01-01T00:00:00" } } } },
        expectOk: true,
      },
    ];

    for (const tc of vendorCases) {
      const tsRes = bridge.parseVendorQuota(tc.req);
      expect(tsRes.ok, tc.name).toBe(tc.expectOk);
      if (tsRes.ok && tsRes.data) assertNormalizedRatios(tsRes.data, tc.name);
      const rustRes = runRustAbi("parse_vendor_quota", tc.req);
      if (rustRes) {
        expect(rustRes.ok, `rust ${tc.name}`).toBe(tc.expectOk);
        if (tc.expectOk) expect(rustRes.data, `rust parity ${tc.name}`).toEqual(tsRes.data);
        else expect((rustRes.error as { code?: string })?.code, `rust err ${tc.name}`).toBe(tsRes.error?.code);
      }
    }

    // Pooled epoch-0/pre-1970 resets dropped, numeric observedAt dropped, huge weights stay finite 50%.
    const pooledReq: PooledQuotaRequest = {
      nowMs: NOW_MS,
      accounts: [
        {
          eligible: true,
          weight: 1e308,
          windows: [
            { id: "5h", kind: "burst_5h", label: "5h", usedPercent: 50, resetsAt: FUTURE_RESET_ISO, source: "measured", observedAt: "2027-01-15T07:50:00.000Z", exhausted: false },
            { id: "e0", kind: "daily", label: "E0", usedPercent: 80, resetsAt: "1970-01-01T00:00:00.000Z", source: "measured", observedAt: "2027-01-15T07:50:00.000Z", exhausted: false },
            { id: "num", kind: "daily", label: "Num", usedPercent: 80, source: "measured", observedAt: "1800000000", exhausted: false },
          ],
        },
        {
          eligible: true,
          weight: 1e308,
          windows: [
            { id: "5h", kind: "burst_5h", label: "5h", usedPercent: 50, resetsAt: FUTURE_RESET_ISO, source: "measured", observedAt: "2027-01-15T07:50:00.000Z", exhausted: false },
          ],
        },
      ],
    };
    const tsPooled = bridge.normalizePooledQuota(pooledReq);
    expect(tsPooled.ok).toBe(true);
    expect(tsPooled.data?.windows).toHaveLength(1);
    expect(tsPooled.data?.windows[0]?.usedPercent).toBe(50);
    expect(tsPooled.data?.windows[0]?.utilizationRatio).toBe(0.5);
    const rustPooled = runRustAbi("normalize_pooled_quota", pooledReq);
    if (rustPooled) {
      expect(rustPooled.ok).toBe(true);
      expect(rustPooled.data).toEqual(tsPooled.data);
    }
  });
});
