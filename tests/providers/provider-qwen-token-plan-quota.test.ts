import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { saveConfig } from "../../src/config";
import { QWEN_CLOUD_PAYG_BASE_URL, QWEN_CLOUD_TOKEN_PLAN_BASE_URL } from "../../src/providers/base-url-choices";
import { clearProviderQuotaCache, fetchProviderApiKeyQuotas, fetchProviderQuotaReports } from "../../src/providers/quota";
import {
  fetchQwenTokenPlanQuota,
  parseQwenTokenPlanStatus,
  qwenTokenPlanQuotaCli,
  shareQwenCliRuns,
} from "../../src/providers/quota/qwen-token-plan";
import { advanceQwenAccountEpoch, QWENCLOUD_BIN_ENV, resolveQwenCli, scopedQwenCliEnv, type QwenCli } from "../../src/providers/quota/qwen-cli";
import { AUTHORITATIVE_EMPTY_QUOTA, TERMINAL_QUOTA_FAILURE } from "../../src/providers/quota/report-cache";
import { isDisplayOnlyQuota } from "../../src/providers/quota-types";
import { startServer } from "../../src/server";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { managementFetch } from "../helpers/management-auth";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const WEEKLY_RESET = "2026-12-19T00:00:00.000Z";
const MONTHLY_RESET = "2027-01-01T00:00:00.000Z";

/** Shape of `qwencloud subscription tokenplan status --edition individual --format json`. */
function statusDocument(individual: Record<string, unknown>): Record<string, unknown> {
  return { product: "Token Plan", diagnostics: [], individual: { edition: "individual", ...individual } };
}
const activeStatus = statusDocument({
  status: "active",
  tiers: [
    { tier: "standard", windowType: "weekly", usedPct: 37.5, remainingPct: 62.5, resetAt: WEEKLY_RESET },
    { tier: "standard", windowType: "monthly", usedPct: 12, remainingPct: 88, resetAt: MONTHLY_RESET },
  ],
});

const cli: QwenCli = { argv: ["qwencloud"], source: "path" };

function provider(overrides: Partial<OcxProviderConfig> = {}): OcxProviderConfig {
  return {
    adapter: "openai-chat",
    authMode: "key",
    baseUrl: QWEN_CLOUD_TOKEN_PLAN_BASE_URL,
    apiKey: "synthetic-token-plan-key",
    ...overrides,
  };
}

const previousBin = process.env[QWENCLOUD_BIN_ENV];
const previousHome = process.env.OPENCODEX_HOME;
let home = "";
let codexHome: IsolatedCodexHome | null = null;

beforeEach(() => {
  codexHome = installIsolatedCodexHome("ocx-qwen-quota-codex-");
  home = mkdtempSync(join(tmpdir(), "ocx-qwen-quota-"));
  process.env.OPENCODEX_HOME = home;
  // Points at nothing, so a CLI installed on the developer's machine is never run.
  process.env[QWENCLOUD_BIN_ENV] = join(home, "absent-qwencloud");
  clearProviderQuotaCache();
});

afterEach(() => {
  clearProviderQuotaCache();
  if (previousBin === undefined) delete process.env[QWENCLOUD_BIN_ENV];
  else process.env[QWENCLOUD_BIN_ENV] = previousBin;
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  codexHome?.restore();
  codexHome = null;
  removeTreeWithRetry(home);
});

describe("Qwen Token Plan status parsing", () => {
  test("reads the weekly and monthly used percentage with reset times", () => {
    expect(parseQwenTokenPlanStatus(activeStatus)).toMatchObject({
      weeklyPercent: 37.5,
      weeklyResetAt: Date.parse(WEEKLY_RESET),
      monthlyPercent: 12,
      monthlyResetAt: Date.parse(MONTHLY_RESET),
    });
  });

  test("falls back to the per-window credit objects", () => {
    const quota = parseQwenTokenPlanStatus(statusDocument({
      status: "active",
      monthlyCredits: { usedPct: 40, resetTime: MONTHLY_RESET },
    }));
    expect(quota).toMatchObject({ monthlyPercent: 40, monthlyResetAt: Date.parse(MONTHLY_RESET) });
    expect(quota).not.toHaveProperty("weeklyPercent");
  });

  test("never turns a missing reading into a percentage", () => {
    expect(parseQwenTokenPlanStatus(statusDocument({ status: "active", tiers: [{ windowType: "weekly", usedPct: null }] }))).toBeNull();
    expect(parseQwenTokenPlanStatus(statusDocument({ status: "unknown" }))).toBeNull();
    expect(parseQwenTokenPlanStatus({ diagnostics: [] })).toBeNull();
    expect(parseQwenTokenPlanStatus(statusDocument({ status: "not_subscribed" }))).toBe("not_subscribed");
  });
});

describe("Qwen Token Plan probe outcomes", () => {
  const reply = (exitCode: number, stdout: string) => () => Promise.resolve({ exitCode, stdout });

  test("publishes a display-only report, tolerating a notice before the JSON", async () => {
    const result = await fetchQwenTokenPlanQuota("qwen-cloud", cli, reply(0, `update available\n${JSON.stringify(activeStatus)}`));
    expect(result).toMatchObject({ provider: "qwen-cloud", source: "qwen-cloud:cli-token-plan" });
    if (!result || typeof result === "symbol") throw new Error("expected a report");
    expect(isDisplayOnlyQuota(result.quota)).toBe(true);
  });

  test("a signed-out CLI and an unsubscribed account retire the previous reading", async () => {
    expect(await fetchQwenTokenPlanQuota("qwen-cloud", cli, reply(2, ""))).toBe(TERMINAL_QUOTA_FAILURE);
    const none = JSON.stringify(statusDocument({ status: "not_subscribed" }));
    expect(await fetchQwenTokenPlanQuota("qwen-cloud", cli, reply(0, none))).toBe(AUTHORITATIVE_EMPTY_QUOTA);
  });

  test("a failed run or unreadable output says nothing", async () => {
    expect(await fetchQwenTokenPlanQuota("qwen-cloud", cli, reply(3, JSON.stringify(activeStatus)))).toBeNull();
    expect(await fetchQwenTokenPlanQuota("qwen-cloud", cli, reply(0, "not json"))).toBeNull();
    expect(await fetchQwenTokenPlanQuota("qwen-cloud", cli, () => Promise.resolve(null))).toBeNull();
  });
});

describe("Qwen Token Plan concurrent refreshes", () => {
  test("share one CLI run and start a new one after it finishes", async () => {
    let runs = 0;
    const run = shareQwenCliRuns(async () => { runs += 1; await Bun.sleep(5); return { exitCode: 0, stdout: "" }; });
    await Promise.all([run(cli), run(cli)]);
    expect(runs).toBe(1);
    await run(cli);
    expect(runs).toBe(2);
  });

  test("drops a run that finishes after the CLI account changes", async () => {
    const gate = Promise.withResolvers<void>();
    const run = shareQwenCliRuns(async () => {
      await gate.promise;
      return { exitCode: 0, stdout: "{\"ok\":true}" };
    });
    const first = run(cli);
    advanceQwenAccountEpoch();
    gate.resolve();
    expect(await first).toBeNull();
    let runs = 0;
    const next = shareQwenCliRuns(async () => { runs += 1; return { exitCode: 0, stdout: "" }; });
    expect(await next(cli)).toEqual({ exitCode: 0, stdout: "" });
    expect(runs).toBe(1);
  });
});

describe("Qwen Token Plan eligibility", () => {
  test("takes an absolute override, else PATH, else the dashboard install", () => {
    const absent = join(home, "absent-entry.js");
    const present = join(home, "entry.js");
    writeFileSync(present, "");
    const overridden = { [QWENCLOUD_BIN_ENV]: "/opt/qwencloud" };
    expect(resolveQwenCli(overridden, () => null, () => true, absent)).toEqual({ argv: ["/opt/qwencloud"], source: "override" });
    expect(resolveQwenCli(overridden, () => "/usr/bin/qwencloud", () => false, present)).toBeUndefined();
    expect(resolveQwenCli({ [QWENCLOUD_BIN_ENV]: "relative/qwencloud" }, () => "/usr/bin/qwencloud")).toBeUndefined();
    expect(resolveQwenCli({}, () => "/usr/bin/qwencloud", undefined, present)).toEqual({ argv: ["/usr/bin/qwencloud"], source: "path" });
    expect(resolveQwenCli({}, () => null, undefined, present)).toEqual({ argv: [process.execPath, present], source: "managed" });
    expect(resolveQwenCli({}, () => null, undefined, absent)).toBeUndefined();
  });

  test("applies only to the Token Plan destination of a key provider", () => {
    process.env[QWENCLOUD_BIN_ENV] = process.execPath;
    expect(qwenTokenPlanQuotaCli(provider())).toBeDefined();
    expect(qwenTokenPlanQuotaCli(provider({ baseUrl: `${QWEN_CLOUD_TOKEN_PLAN_BASE_URL}/` }))).toBeDefined();
    expect(qwenTokenPlanQuotaCli(provider({ baseUrl: QWEN_CLOUD_PAYG_BASE_URL }))).toBeUndefined();
    expect(qwenTokenPlanQuotaCli(provider({ baseUrl: "https://token-plan.maas.qwencloudapi.com.evil.test/compatible-mode/v1" }))).toBeUndefined();
    expect(qwenTokenPlanQuotaCli(provider({ authMode: "oauth" }))).toBeUndefined();
    expect(qwenTokenPlanQuotaCli(provider({ disabled: true }))).toBeUndefined();
  });

  test("hands the CLI no provider key or admin token", () => {
    const env = scopedQwenCliEnv({
      PATH: "/usr/bin",
      HOME: "/home/a",
      DASHSCOPE_API_KEY: "secret",
      OCX_API_AUTH_TOKEN: "secret",
      OPENCODEX_HOME: "/home/a/.opencodex",
    });
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/a" });
    const onPath: QwenCli = { argv: ["/opt/node/bin/qwencloud"], source: "path" };
    expect(scopedQwenCliEnv({ PATH: "/usr/bin" }, onPath).PATH?.split(delimiter)).toEqual(["/opt/node/bin", "/usr/bin"]);
    expect(scopedQwenCliEnv({ PATH: "/usr/bin", QWENCLOUD_CONFIG_DIR: "qwen-auth" }, onPath, "/srv/ocx").QWENCLOUD_CONFIG_DIR)
      .toBe(resolve("/srv/ocx", "qwen-auth"));
    const managed = scopedQwenCliEnv({ PATH: "/usr/bin" }, { argv: [process.execPath, "entry.js"], source: "managed" });
    expect(managed).toMatchObject({ PATH: "/usr/bin", BUN_BE_BUN: "1", QWENCLOUD_CONFIG_DIR: join(home, "tools", "qwencloud", "auth") });
  });
});

// The stand-in CLI is a shell script, which Windows cannot execute.
describe.skipIf(process.platform === "win32")("Qwen Token Plan through the management surfaces", () => {
  function installStubCli(): string {
    const log = join(home, "cli-args.log");
    const bin = join(home, "qwencloud");
    writeFileSync(bin, `#!/bin/sh\necho "$@" >> '${log}'\ncat <<'JSON'\n${JSON.stringify(activeStatus)}\nJSON\n`);
    chmodSync(bin, 0o755);
    process.env[QWENCLOUD_BIN_ENV] = bin;
    return log;
  }
  const config = (): OcxConfig => ({
    port: 0,
    hostname: "127.0.0.1",
    defaultProvider: "qwen-cloud",
    providers: { "qwen-cloud": provider() },
  }) as OcxConfig;

  test("reports the provider quota from one read-only command, with no per-key reading", async () => {
    const log = installStubCli();
    const { reports } = await fetchProviderQuotaReports(config(), true);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ provider: "qwen-cloud", quota: { weeklyPercent: 37.5, monthlyPercent: 12 } });
    expect(readFileSync(log, "utf8").trim()).toBe("subscription tokenplan status --edition individual --format json");
    expect(await fetchProviderApiKeyQuotas(config(), "qwen-cloud", true)).toEqual([]);
  });

  test.each([true, false])("key rows claim no quota state (CLI installed: %p)", async installed => {
    if (installed) installStubCli();
    saveConfig(config());
    const server = startServer(0);
    try {
      const res = await managementFetch(new URL("/api/providers/keys?name=qwen-cloud&quota=1", server.url));
      expect(res.status).toBe(200);
      const body = await res.json() as { keys: Array<Record<string, unknown>> };
      expect(body.keys).toHaveLength(1);
      expect(body.keys[0]).not.toHaveProperty("quotaMode");
      expect(body.keys[0]).not.toHaveProperty("quotaUnknownReason");
    } finally {
      await server.stop(true);
    }
  });
});
