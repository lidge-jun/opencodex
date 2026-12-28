import { useAppServerScripts } from "../helpers/codex-app-server-scripts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDisplayOnlyQuota } from "../../src/providers/quota-types";
import {
  classifyUsageProbeError,
  mergeRateLimitsUpdate,
  parseRateLimitsResponse,
  probeCodexAppServerUsage,
} from "../../src/adapters/codex-app-server/usage";
import { ensureCodexAppServerProfile } from "../../src/adapters/codex-app-server/profiles";

const appServerScript = useAppServerScripts();

describe("codex-app-server account/rateLimits parsing and merging", () => {
  test("parses official account/rateLimits/read payload into unified 5h and weekly shape", () => {
    const now = 1_760_000_000_000;
    const result = parseRateLimitsResponse(
      {
        ordinaryUsageAllowed: true,
        accountId: "acct_123",
        rateLimits: {
          limitId: "codex",
          limitName: "Codex",
          normalModelSlug: null,
          primary: {
            usedPercent: 42,
            windowDurationMins: 300,
            resetsAt: 1_760_010_000,
          },
          secondary: {
            usedPercent: 18,
            windowDurationMins: 10_080,
            resetsAt: 1_760_500_000,
          },
          credits: { hasCredits: true, unlimited: false, balance: "12.50" },
          individualLimit: null,
          spendControlReached: false,
          planType: "pro",
          rateLimitReachedType: null,
        },
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            limitName: "Codex",
            primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1_760_010_000 },
            secondary: { usedPercent: 18, windowDurationMins: 10_080, resetsAt: 1_760_500_000 },
          },
          "codex-spark": {
            limitId: "codex-spark",
            limitName: "Codex Spark",
            primary: { usedPercent: 75, windowDurationMins: 300, resetsAt: 1_760_020_000 },
            secondary: null,
          },
        },
      },
      now,
    );

    expect(result.status).toBe("ok");
    expect(result.accountId).toBe("acct_123");
    expect(result.planType).toBe("pro");
    expect(result.ordinaryUsageAllowed).toBe(true);
    expect(result.fiveHour).toEqual({
      usedPercent: 42,
      remainingPercent: 58,
      resetAt: 1_760_010_000_000,
      windowDurationMins: 300,
    });
    expect(result.weekly).toEqual({
      usedPercent: 18,
      remainingPercent: 82,
      resetAt: 1_760_500_000_000,
      windowDurationMins: 10_080,
    });
    expect(result.credits).toEqual({ hasCredits: true, unlimited: false, balance: 12.5 });
    expect(result.quota).not.toBeNull();
    expect(isDisplayOnlyQuota(result.quota!)).toBe(true);
    expect(result.quota?.fiveHourPercent).toBe(42);
    expect(result.quota?.fiveHourResetAt).toBe(1_760_010_000_000);
    expect(result.quota?.weeklyPercent).toBe(18);
    expect(result.quota?.weeklyResetAt).toBe(1_760_500_000_000);
    expect(result.quota?.customWindows).toEqual([
      { label: "Codex Spark (5h)", percent: 75, resetAt: 1_760_020_000_000 },
    ]);
  });

  test("preserves measured 0% usage and never zero-fills absent or invalid windows", () => {
    const now = 1_760_000_000_000;
    const result = parseRateLimitsResponse(
      {
        ordinaryUsageAllowed: true,
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1_760_005_000 },
          secondary: { usedPercent: 150, windowDurationMins: 10_080, resetsAt: null },
        },
      },
      now,
    );

    expect(result.status).toBe("ok");
    expect(result.fiveHour?.usedPercent).toBe(0);
    expect(result.fiveHour?.remainingPercent).toBe(100);
    expect(result.weekly).toBeUndefined();
    expect(result.quota?.fiveHourPercent).toBe(0);
    expect(result.quota?.weeklyPercent).toBeUndefined();
  });

  test("does not misfile a <24h secondary window as weekly", () => {
    const result = parseRateLimitsResponse({
      rateLimits: {
        primary: null,
        secondary: { usedPercent: 60, windowDurationMins: 300, resetsAt: 1_760_005_000 },
      },
    });
    expect(result.fiveHour?.usedPercent).toBe(60);
    expect(result.weekly).toBeUndefined();
  });

  test("merges sparse account/rateLimits/updated notification by limitId without overwriting primary limit", () => {
    const base = parseRateLimitsResponse(
      {
        ordinaryUsageAllowed: true,
        accountId: "acct_123",
        rateLimits: {
          limitId: "codex",
          limitName: "Codex",
          primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1_760_010_000 },
          secondary: { usedPercent: 40, windowDurationMins: 10_080, resetsAt: 1_760_500_000 },
          planType: "plus",
        },
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            limitName: "Codex",
            primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1_760_010_000 },
            secondary: { usedPercent: 40, windowDurationMins: 10_080, resetsAt: 1_760_500_000 },
          },
          "codex-spark": {
            limitId: "codex-spark",
            limitName: "Codex Spark",
            primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: 1_760_020_000 },
            secondary: null,
          },
        },
      },
      1_760_000_000_000,
    );

    // Update for secondary limit with null limitName must NOT overwrite primary codex OR create a duplicate entry
    const afterSpark = mergeRateLimitsUpdate(
      base,
      {
        rateLimits: {
          limitId: "codex-spark",
          limitName: null,
          primary: { usedPercent: 95, windowDurationMins: 300, resetsAt: 1_760_020_000 },
          secondary: null,
        },
      },
      1_760_000_030_000,
    );
    expect(afterSpark.fiveHour?.usedPercent).toBe(10);
    expect(afterSpark.weekly?.usedPercent).toBe(40);
    expect(afterSpark.quota?.fiveHourPercent).toBe(10);
    expect(afterSpark.customWindows).toEqual([
      { label: "Codex Spark (5h)", percent: 95, resetAt: 1_760_020_000_000 },
    ]);

    // Sparse update for matching primary limitId updates only primary 5h and preserves weekly/flags
    const merged = mergeRateLimitsUpdate(
      afterSpark,
      {
        rateLimits: {
          limitId: "codex",
          primary: { usedPercent: 55, windowDurationMins: 300, resetsAt: 1_760_010_000 },
          secondary: null,
          rateLimitReachedType: null,
        },
      },
      1_760_000_060_000,
    );

    expect(merged.fiveHour?.usedPercent).toBe(55);
    expect(merged.weekly?.usedPercent).toBe(40);
    expect(merged.ordinaryUsageAllowed).toBe(true);
    expect(merged.planType).toBe("plus");
    expect(merged.quota?.fiveHourPercent).toBe(55);
    expect(merged.quota?.weeklyPercent).toBe(40);
    expect(merged.updatedAt).toBe(1_760_000_060_000);
  });

  test("classifies 30-day window into monthly rather than weekly", () => {
    const result = parseRateLimitsResponse({
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1_760_010_000 },
        secondary: { usedPercent: 64, windowDurationMins: 43_200, resetsAt: 1_762_000_000 },
      },
    });
    expect(result.fiveHour?.usedPercent).toBe(20);
    expect(result.weekly).toBeUndefined();
    expect(result.monthly?.usedPercent).toBe(64);
    expect(result.quota?.monthlyPercent).toBe(64);
    expect(result.quota?.weeklyPercent).toBeUndefined();
  });

  test("classifies auth failures as needs_login and API-key rate-limit error as unavailable", () => {
    expect(classifyUsageProbeError({ code: -32000, message: "Authentication required" })).toBe("needs_login");
    expect(classifyUsageProbeError({ message: "Not logged in to ChatGPT" })).toBe("needs_login");
    expect(classifyUsageProbeError({ message: "Unauthorized (401)" })).toBe("needs_login");
    expect(
      classifyUsageProbeError(
        { code: -32600, message: "chatgpt authentication required to read rate limits" },
        "api_key",
      ),
    ).toBe("unavailable");
    expect(classifyUsageProbeError({ code: -32603, message: "Internal RPC error" })).toBe("unavailable");
    expect(classifyUsageProbeError(new Error("spawn ENOENT"))).toBe("unavailable");
  });
});

describe("codex-app-server 0-turn live stdio usage probe", () => {
  let rootTmp: string;
  let configDir: string;
  let fakeDefaultCodexHome: string;

  beforeEach(() => {
    rootTmp = mkdtempSync(join(tmpdir(), "ocx-cas-usage-"));
    configDir = join(rootTmp, "ocx-config");
    fakeDefaultCodexHome = join(rootTmp, "default-codex");
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    mkdirSync(fakeDefaultCodexHome, { recursive: true, mode: 0o700 });
  });

  afterEach(() => {
    rmSync(rootTmp, { recursive: true, force: true });
  });

  function writeFakeAppServer(name: string, scriptBody: string): string {
    const scriptPath = join(rootTmp, name);
    const full = `#!/usr/bin/env bun\n${scriptBody}\n`;
    writeFileSync(scriptPath, full, { mode: 0o755 });
    chmodSync(scriptPath, 0o755);
    return appServerScript(scriptPath);
  }

  test("executes 0-turn initialize -> account/read -> account/rateLimits/read and merges update notification", async () => {
    const profile = await ensureCodexAppServerProfile("probe-ok", {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
    });
    const fakeBin = writeFakeAppServer(
      "fake-codex-usage-ok.ts",
      `
      import { createInterface } from "node:readline";
      const rl = createInterface({ input: process.stdin });
      const seen: string[] = [];
      rl.on("line", line => {
        const msg = JSON.parse(line);
        seen.push(msg.method);
        if (msg.method === "initialize") {
          console.log(JSON.stringify({
            id: msg.id,
            result: { userAgent: "codex-cli/0.180.0", codexHome: process.env.CODEX_HOME, platformFamily: "unix", platformOs: "macos" },
          }));
        } else if (msg.method === "account/read") {
          console.log(JSON.stringify({
            id: msg.id,
            result: {
              account: { type: "chatgpt", email: "user@example.com", planType: "pro", workspaceName: "Team" },
              userId: "user_1",
              requiresOpenaiAuth: false,
            },
          }));
        } else if (msg.method === "account/rateLimits/read") {
          // Emit an updated notification right before the read response to test merging
          console.log(JSON.stringify({
            method: "account/rateLimits/updated",
            params: {
              rateLimits: {
                limitId: "codex",
                primary: { usedPercent: 33, windowDurationMins: 300, resetsAt: 1760010000 },
                secondary: null,
              },
            },
          }));
          console.log(JSON.stringify({
            id: msg.id,
            result: {
              ordinaryUsageAllowed: true,
              accountId: "acct_live",
              rateLimits: {
                limitId: "codex",
                limitName: "Codex",
                primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1760010000 },
                secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1760500000 },
                planType: "pro",
              },
              rateLimitsByLimitId: null,
              rateLimitResetCredits: null,
              rateLimitUpsell: null,
            },
          }));
        } else if (msg.method === "thread/start" || msg.method === "turn/start") {
          process.exit(99);
        }
      });
      `,
    );

    const result = await probeCodexAppServerUsage({
      profile,
      binary: fakeBin,
      configDir,
      timeoutMs: 5_000,
    });

    expect(result.status).toBe("ok");
    expect(result.profileName).toBe("probe-ok");
    expect(result.authKind).toBe("siwc");
    expect(result.email).toBe("user@example.com");
    expect(result.planType).toBe("pro");
    expect(result.fiveHour?.usedPercent).toBe(33);
    expect(result.weekly?.usedPercent).toBe(12);
    expect(result.quota?.fiveHourPercent).toBe(33);
    expect(result.quota?.weeklyPercent).toBe(12);
  });

  test("returns needs_login when account/read reports requiresOpenaiAuth with null account", async () => {
    const profile = await ensureCodexAppServerProfile("probe-login", {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
    });
    const fakeBin = writeFakeAppServer(
      "fake-codex-needs-login.ts",
      `
      import { createInterface } from "node:readline";
      const rl = createInterface({ input: process.stdin });
      rl.on("line", line => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          console.log(JSON.stringify({ id: msg.id, result: { userAgent: "codex-cli/0.180.0", codexHome: process.env.CODEX_HOME, platformFamily: "unix", platformOs: "macos" } }));
        } else if (msg.method === "account/read") {
          console.log(JSON.stringify({ id: msg.id, result: { account: null, userId: null, requiresOpenaiAuth: true } }));
        }
      });
      `,
    );

    const result = await probeCodexAppServerUsage({
      profile,
      binary: fakeBin,
      configDir,
      timeoutMs: 5_000,
    });
    expect(result.status).toBe("needs_login");
    expect(result.failureCode).toBe("needs_login");
    expect(result.quota).toBeNull();
  });

  test("returns unavailable when binary is missing or probe times out", async () => {
    const profile = await ensureCodexAppServerProfile("probe-missing", {
      configDir,
      defaultCodexHome: fakeDefaultCodexHome,
    });

    const missing = await probeCodexAppServerUsage({
      profile,
      binary: join(rootTmp, "does-not-exist"),
      configDir,
      timeoutMs: 2_000,
    });
    expect(missing.status).toBe("unavailable");
    expect(missing.failureCode).toBe("binary_missing");

    const hangingBin = writeFakeAppServer(
      "fake-codex-hang.ts",
      `
      setInterval(() => {}, 60_000);
      `,
    );
    const timedOut = await probeCodexAppServerUsage({
      profile,
      binary: hangingBin,
      configDir,
      timeoutMs: 250,
    });
    expect(timedOut.status).toBe("unavailable");
    expect(timedOut.failureCode).toBe("timeout");

    const rpcAuthErrBin = writeFakeAppServer(
      "fake-codex-rpc-auth.ts",
      `
      import { createInterface } from "node:readline";
      const rl = createInterface({ input: process.stdin });
      rl.on("line", line => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          console.log(JSON.stringify({ id: msg.id, result: { userAgent: "codex-cli/0.180.0", codexHome: process.env.CODEX_HOME, platformFamily: "unix", platformOs: "macos" } }));
        } else if (msg.method === "account/read") {
          console.log(JSON.stringify({ id: msg.id, error: { code: -32000, message: "Authentication required" } }));
        }
      });
      `,
    );
    const authErr = await probeCodexAppServerUsage({
      profile,
      binary: rpcAuthErrBin,
      configDir,
      timeoutMs: 3_000,
    });
    expect(authErr.status).toBe("needs_login");
    expect(authErr.failureCode).toBe("needs_login");

    // Signed-in API-key profile must report unavailable/unsupported_auth_mode, NEVER needs_login
    const apiKeyBin = writeFakeAppServer(
      "fake-codex-apikey.ts",
      `
      import { createInterface } from "node:readline";
      const rl = createInterface({ input: process.stdin });
      rl.on("line", line => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          console.log(JSON.stringify({ id: msg.id, result: { userAgent: "codex-cli/0.180.0", codexHome: process.env.CODEX_HOME, platformFamily: "unix", platformOs: "macos" } }));
        } else if (msg.method === "account/read") {
          console.log(JSON.stringify({ id: msg.id, result: { account: { type: "apiKey" }, userId: null, requiresOpenaiAuth: false } }));
        } else if (msg.method === "account/rateLimits/read") {
          console.log(JSON.stringify({ id: msg.id, error: { code: -32600, message: "chatgpt authentication required to read rate limits" } }));
        }
      });
      `,
    );
    const apiKeyRes = await probeCodexAppServerUsage({
      profile,
      binary: apiKeyBin,
      configDir,
      timeoutMs: 3_000,
    });
    expect(apiKeyRes.status).toBe("unavailable");
    expect(apiKeyRes.authKind).toBe("api_key");
    expect(apiKeyRes.failureCode).toBe("unsupported_auth_mode");
    expect(apiKeyRes.quota).toBeNull();
  });
});
