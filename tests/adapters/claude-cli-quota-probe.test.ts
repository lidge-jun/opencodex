import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  claudeConfigDirKeychainService,
  createClaudeCliProfile,
  readDefaultClaudeAccountUuid,
  readNamedProfileCredentialsAsync,
  resolveClaudeCliProfile,
  updateClaudeCliSettings,
} from "../../src/adapters/claude-cli/account-profiles";
import {
  computeCanonicalClaudeIdentityKey,
  parseClaudeRateLimitEvent,
  parseClaudeUsageStatusOutput,
  probeClaudeProfileQuota,
  recordClaudeProfileRateLimitObservation,
} from "../../src/adapters/claude-cli/quota-probe";
import { isClaudeProfileCooledDown, recordClaudeProfileFailure, resetClaudeAccountPoolStateForTests } from "../../src/adapters/claude-cli/account-pool";
import { checkClaudeUsageAdmission } from "../../src/adapters/claude-cli/usage-admission";
import {
  clearClaudeProfileUsageMemoryForTests,
  peekClaudeProfileUsageObservation,
  peekClaudeUsageObservation,
  saveClaudeProfileUsageSnapshot,
  saveClaudeUsageSnapshot,
} from "../../src/providers/claude-cli-usage-state";
import { readClaudeCliProfileQuotaMap } from "../../src/providers/quota/claude-cli";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let workDir: string;
let configDir: string;
let defaultClaudeHome: string;
let profileStatePath: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "ocx-claude-quota-probe-"));
  configDir = join(workDir, "ocx-home");
  defaultClaudeHome = join(workDir, "default-claude");
  profileStatePath = join(configDir, "claude-cli-profile-quotas.json");
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(defaultClaudeHome, { recursive: true, mode: 0o700 });
  clearClaudeProfileUsageMemoryForTests();
});

afterEach(() => {
  clearClaudeProfileUsageMemoryForTests();
  removeTreeWithRetry(workDir);
});

describe("Claude Code (SDK) 0-turn quota probe & rate_limit_event observation", () => {
  test("parseClaudeRateLimitEvent normalizes 5h/7d windows, model windows, extra usage, and rejected status", () => {
    const now = 1_750_000_000_000;
    const obs = parseClaudeRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "rejected",
        rateLimitType: "five_hour",
        utilization: 0.98,
        resetsAt: Math.floor((now + 3_600_000) / 1000),
        seven_day: { utilization: 62, resets_at: now + 86_400_000 },
        seven_day_opus: { utilization: 0.45, resets_at: now + 86_400_000 },
        overageStatus: "exhausted",
      },
    }, now);

    expect(obs).not.toBeNull();
    expect(obs!.rejected).toBe(true);
    expect(obs!.status).toBe("quota_exhausted");
    expect(obs!.quota.fiveHourPercent).toBe(98);
    expect(obs!.quota.fiveHourResetAt).toBe(Math.floor((now + 3_600_000) / 1000) * 1000);
    expect(obs!.quota.weeklyPercent).toBe(62);
    expect(obs!.quota.customWindows).toEqual([
      { label: "Opus", scope: "model", percent: 45, resetAt: now + 86_400_000 },
    ]);
    expect(obs!.quota.claudeExtraUsage).toBe("exhausted");
    expect(obs!.resetAt).toBe(Math.floor((now + 3_600_000) / 1000) * 1000);
  });

  test("parseClaudeUsageStatusOutput classifies ok, needs_login, not_eligible, and quota_exhausted", () => {
    const now = 1_750_000_000_000;

    const ok = parseClaudeUsageStatusOutput(JSON.stringify({
      loggedIn: true,
      email: "dev@example.com",
      orgName: "Core Eng",
      subscriptionType: "max_5x",
      usage: {
        five_hour: { utilization: 24, resets_at: now + 7_200_000 },
        seven_day: { utilization: 55, resets_at: now + 86_400_000 },
        extra_usage: { is_enabled: true, monthly_limit: 100, used_credits: 12 },
      },
    }), now);
    expect(ok.status).toBe("ok");
    expect(ok.identity?.email).toBe("dev@example.com");
    expect(ok.identity?.organizationName).toBe("Core Eng");
    expect(ok.quota?.fiveHourPercent).toBe(24);
    expect(ok.quota?.weeklyPercent).toBe(55);
    expect(ok.quota?.claudeExtraUsage).toBe("enabled");

    const needsLogin = parseClaudeUsageStatusOutput(JSON.stringify({
      loggedIn: false,
      message: "Not logged in · Please run /login",
    }), now);
    expect(needsLogin.status).toBe("needs_login");

    const notEligible = parseClaudeUsageStatusOutput(JSON.stringify({
      loggedIn: true,
      error: "Organization does not have access to Claude Code subscription quota.",
    }), now);
    expect(notEligible.status).toBe("not_eligible");

    const exhausted = parseClaudeUsageStatusOutput(JSON.stringify({
      loggedIn: true,
      usage: {
        five_hour: { utilization: 100, resets_at: now + 3_600_000 },
        extra_usage: { is_enabled: false },
      },
    }), now);
    expect(exhausted.status).toBe("quota_exhausted");
    expect(exhausted.resetAt).toBe(now + 3_600_000);

    // Text fallback parsing
    const textOut = parseClaudeUsageStatusOutput(
      "Logged in as bob@example.com\nOrganization: Acme Corp\nPlan: Pro\n5-hour: 33%\n7-day: 71%\n",
      now,
    );
    expect(textOut.status).toBe("ok");
    expect(textOut.identity?.email).toBe("bob@example.com");
    expect(textOut.quota?.fiveHourPercent).toBe(33);
    expect(textOut.quota?.weeklyPercent).toBe(71);
  });

  test("probeClaudeProfileQuota runs 0-turn probe, isolates named profile credentials, and extracts real displayLabel", async () => {
    const opts = { configDir, defaultClaudeHome };
    const profile = await createClaudeCliProfile({}, opts);
    const now = 1_750_000_000_000;

    // Unsigned named profile NEVER falls back to default OS token.
    let defaultTokenCalled = false;
    const unsignedResult = await probeClaudeProfileQuota(profile, {
      now: () => now,
      configDir,
      profileStatePath,
      binary: null,
      detectDefaultToken: async () => {
        defaultTokenCalled = true;
        return { access: "default-os-token", refresh: "default-os-refresh" };
      },
    });
    expect(defaultTokenCalled).toBe(false);
    expect(unsignedResult.status).toBe("needs_login");

    // Sign in named profile with isolated .credentials.json.
    writeFileSync(join(profile.configDir!, ".credentials.json"), JSON.stringify({
      claudeAiOauth: {
        accessToken: "named-profile-token",
        refreshToken: "named-profile-refresh",
        expiresAt: now + 3_600_000,
      },
    }), { mode: 0o600 });

    const statusCalls: Array<{ args: string[]; env: Record<string, string> }> = [];
    const probed = await probeClaudeProfileQuota(resolveClaudeCliProfile(profile.name, opts)!, {
      now: () => now,
      configDir,
      profileStatePath,
      binary: "/usr/local/bin/claude",
      execStatus: async (_bin, args, env) => {
        statusCalls.push({ args, env });
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            loggedIn: true,
            email: "pro@example.com",
            orgName: "Team Dev",
            subscriptionType: "max_20x",
          }),
        };
      },
      probeUsageEndpoint: async token => {
        expect(token).toBe("named-profile-token");
        return {
          fiveHourPercent: 18,
          fiveHourResetAt: now + 7_200_000,
          weeklyPercent: 42,
          weeklyResetAt: now + 86_400_000,
          updatedAt: now,
        };
      },
    });

    expect(statusCalls).toHaveLength(1);
    expect(statusCalls[0]!.args).toEqual(["auth", "status"]);
    expect(statusCalls[0]!.env.CLAUDE_CONFIG_DIR).toBe(profile.configDir);
    expect(probed.status).toBe("ok");
    expect(probed.quota?.fiveHourPercent).toBe(18);
    expect(probed.quota?.weeklyPercent).toBe(42);

    // Extracted real identity is immediately surfaced as primary displayLabel!
    const refreshedProfile = resolveClaudeCliProfile(profile.name, opts)!;
    expect(refreshedProfile.displayLabel).toBe("pro@example.com (Team Dev · Max 20x)");
    expect(readClaudeCliProfileQuotaMap({ statePath: profileStatePath })[profile.name]?.quota?.fiveHourPercent).toBe(18);
  });

  test("multi-profile quota isolation: saving profile B never overwrites profile A cooldown", () => {
    const now = 1_750_000_000_000;
    recordClaudeProfileRateLimitObservation("account-2", "id-2", {
      quota: { fiveHourPercent: 100, fiveHourResetAt: now + 1_800_000, updatedAt: now },
      rejected: true,
      resetAt: now + 1_800_000,
      status: "quota_exhausted",
    }, { profileStatePath, now });

    saveClaudeProfileUsageSnapshot(profileStatePath, "account-3", {
      identity: "id-3",
      checkedAt: now + 1_000,
      status: "ok",
      quota: { fiveHourPercent: 15, updatedAt: now + 1_000 },
    });

    const a2 = peekClaudeProfileUsageObservation("account-2", { statePath: profileStatePath });
    const a3 = peekClaudeProfileUsageObservation("account-3", { statePath: profileStatePath });
    expect(a2?.refusalUntil).toBe(now + 1_800_000);
    expect(a2?.status).toBe("quota_exhausted");
    expect(a3?.quota?.fiveHourPercent).toBe(15);
    expect(a3?.refusalUntil).toBeUndefined();
  });

  test("autoQuotaProbe defaults ON and honors explicit opt-out toggle in usage-admission", async () => {
    const now = 1_750_000_000_000;
    let probeCalls = 0;

    // Default ON probes upstream once.
    const first = await checkClaudeUsageAdmission("claude-sonnet-5", {
      now: () => now,
      configDir,
      statePath: join(configDir, "claude-usage-admission.json"),
      profileStatePath,
      identity: () => ({ key: "k".repeat(64), access: "tok" }),
      probe: async () => {
        probeCalls++;
        return { fiveHourPercent: 12, updatedAt: now };
      },
    });
    expect(first.state).toBe("available");
    expect(probeCalls).toBe(1);

    // Explicit opt-out skips upstream probe even past cache window.
    updateClaudeCliSettings({ autoQuotaProbe: false }, configDir);
    const second = await checkClaudeUsageAdmission("claude-sonnet-5", {
      now: () => now + 120_000,
      configDir,
      statePath: join(configDir, "claude-usage-admission.json"),
      profileStatePath,
      identity: () => ({ key: "k".repeat(64), access: "tok" }),
      probe: async () => {
        probeCalls++;
        return { fiveHourPercent: 50, updatedAt: now + 120_000 };
      },
    });
    expect(probeCalls).toBe(1);
    expect(second.state).toBe("available");
  });

  test("P0-1: healthy rate_limit_event with status=allowed and overageStatus=rejected does NOT reject or cool down", () => {
    const now = 1_750_000_000_000;
    const obs = parseClaudeRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "allowed",
        rateLimitType: "five_hour",
        utilization: 0.25,
        resetsAt: Math.floor((now + 7_200_000) / 1000),
        overageStatus: "rejected",
      },
    }, now);
    expect(obs).not.toBeNull();
    expect(obs!.rejected).toBe(false);
    expect(obs!.status).toBe("ok");
    expect(obs!.quota.fiveHourPercent).toBe(25);
    expect(obs!.quota.claudeExtraUsage).toBe("exhausted");

    recordClaudeProfileRateLimitObservation("account-2", undefined, obs!, { profileStatePath, now });
    const stored = peekClaudeProfileUsageObservation("account-2", { statePath: profileStatePath });
    expect(stored?.status).toBe("ok");
    expect(stored?.refusalUntil).toBeUndefined();
  });

  test("P1-6: usage/status outputs treat 1 and 1% as 1%, never scaling to 100%", () => {
    const now = 1_750_000_000_000;
    const jsonParsed = parseClaudeUsageStatusOutput(JSON.stringify({
      loggedIn: true,
      usage: {
        five_hour: { utilization: 1, resets_at: now + 3_600_000 },
        seven_day: { utilization: 0.5, resets_at: now + 86_400_000 },
      },
    }), now);
    expect(jsonParsed.status).toBe("ok");
    expect(jsonParsed.quota?.fiveHourPercent).toBe(1);
    expect(jsonParsed.quota?.weeklyPercent).toBe(0.5);

    const textParsed = parseClaudeUsageStatusOutput("Logged in\n5-hour: 1%\nWeekly: 1%\n", now);
    expect(textParsed.status).toBe("ok");
    expect(textParsed.quota?.fiveHourPercent).toBe(1);
    expect(textParsed.quota?.weeklyPercent).toBe(1);
  });

  test("P1-3: rate_limit_event without canonical key never clobbers default claude-usage-admission.json", () => {
    const now = 1_750_000_000_000;
    const defaultStatePath = join(configDir, "claude-usage-admission.json");
    const realIdentity = "a".repeat(64);
    saveClaudeUsageSnapshot(defaultStatePath, {
      identity: realIdentity,
      checkedAt: now - 10_000,
      quota: { fiveHourPercent: 10, weeklyPercent: 20, updatedAt: now - 10_000 },
      refusalUntil: now + 600_000,
    });

    recordClaudeProfileRateLimitObservation("default", undefined, {
      quota: { fiveHourPercent: 30, updatedAt: now },
      rejected: false,
      status: "ok",
    }, { statePath: defaultStatePath, profileStatePath, now });

    // Real hashed identity snapshot & live refusal remain intact!
    const retained = peekClaudeUsageObservation({ statePath: defaultStatePath, identity: realIdentity });
    expect(retained?.identity).toBe(realIdentity);
    expect(retained?.refusalUntil).toBe(now + 600_000);
  });

  test("P1-7: named profile macOS Keychain lookup queries ONLY exact suffixed service name", async () => {
    const opts = { configDir, defaultClaudeHome };
    const profile = await createClaudeCliProfile({}, opts);
    const queriedServices: string[] = [];
    const expectedService = claudeConfigDirKeychainService(profile.configDir!);
    expect(expectedService).toMatch(/^Claude Code-credentials-[0-9a-f]{8}$/);
    expect(expectedService).not.toBe("Claude Code-credentials");

    const read = await readNamedProfileCredentialsAsync(profile.configDir!, {
      platform: "darwin",
      readKeychainService: async service => {
        queriedServices.push(service);
        return JSON.stringify({
          claudeAiOauth: {
            accessToken: "kc-access",
            refreshToken: "kc-refresh",
            expiresAt: Date.now() + 3_600_000,
            rateLimitTier: "default_claude_max_5x",
          },
        });
      },
    });
    expect(queriedServices).toEqual([expectedService]);
    expect(read?.credentials.access).toBe("kc-access");
    expect(read?.subscriptionTier).toBe("Max 5x");
  });

  test("R2-1: rejected seven_day_opus rate_limit_event sets model-scoped Opus window, NOT account weekly=100%", () => {
    const now = 1_750_000_000_000;
    const resetAt = now + 100 * 3_600_000;
    const obs = parseClaudeRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "rejected",
        rateLimitType: "seven_day_opus",
        resetsAt: Math.floor(resetAt / 1000),
      },
    }, now);

    expect(obs).not.toBeNull();
    expect(obs!.rejected).toBe(true);
    expect(obs!.scope).toBe("model");
    expect(obs!.modelFamily).toBe("opus");
    expect(obs!.quota.weeklyPercent).toBeUndefined();
    expect(obs!.quota.customWindows).toEqual([
      { label: "Opus", scope: "model", percent: 100, resetAt },
    ]);

    recordClaudeProfileRateLimitObservation("account-2", "a".repeat(64), obs!, { profileStatePath, now });
    const stored = peekClaudeProfileUsageObservation("account-2", { statePath: profileStatePath });
    expect(stored?.refusalUntil).toBeUndefined();
    expect(stored?.status).toBe("ok");
    expect(isClaudeProfileCooledDown("account-2", now, profileStatePath, "claude-opus-5-6")).toBe(true);
    expect(isClaudeProfileCooledDown("account-2", now, profileStatePath, "claude-sonnet-5")).toBe(false);
  });

  test("R2-2: probing default account without CLAUDE_CONFIG_DIR resolves ~/.claude.json accountUuid and preserves live refusal", async () => {
    const now = 1_750_000_000_000;
    const fakeHome = join(workDir, "fake-home");
    mkdirSync(fakeHome, { recursive: true, mode: 0o700 });
    writeFileSync(join(fakeHome, ".claude.json"), JSON.stringify({
      oauthAccount: { accountUuid: "default-acct-uuid-99", emailAddress: "default@example.com" },
    }), { mode: 0o600 });

    const expectedKey = computeCanonicalClaudeIdentityKey("default-acct-uuid-99", "refresh-tok")!;
    expect(readDefaultClaudeAccountUuid({ homeDir: fakeHome })).toBe("default-acct-uuid-99");

    const defaultStatePath = join(configDir, "claude-usage-admission.json");
    const liveRefusal = now + 50 * 3_600_000;
    saveClaudeUsageSnapshot(defaultStatePath, {
      identity: expectedKey,
      checkedAt: now - 5_000,
      refusalUntil: liveRefusal,
    });

    const defaultProfile = resolveClaudeCliProfile("default", { configDir, defaultClaudeHome })!;
    const probed = await probeClaudeProfileQuota(defaultProfile, {
      now: () => now,
      configDir,
      statePath: defaultStatePath,
      profileStatePath,
      defaultHomeDir: fakeHome,
      binary: null,
      detectDefaultToken: async () => ({ access: "def-access", refresh: "refresh-tok" }),
      probeUsageEndpoint: async () => ({ fiveHourPercent: 12, weeklyPercent: 25, updatedAt: now }),
    });

    expect(probed.identityKey).toBe(expectedKey);
    const saved = peekClaudeUsageObservation({ statePath: defaultStatePath, identity: expectedKey });
    expect(saved?.identity).toBe(expectedKey);
    expect(saved?.refusalUntil).toBe(liveRefusal);
    expect(saved?.quota?.fiveHourPercent).toBe(12);
  });

  test("R2-4: signing a profile in as a different account clears the previous account's refusal and cooldown", async () => {
    resetClaudeAccountPoolStateForTests();
    const opts = { configDir, defaultClaudeHome };
    const profile = await createClaudeCliProfile({}, opts);
    const now = 1_750_000_000_000;
    const oldIdentity = computeCanonicalClaudeIdentityKey("old-acct-uuid")!;

    // Seed a 90-hour refusal on old account (both disk and in-memory)
    saveClaudeProfileUsageSnapshot(profileStatePath, profile.name, {
      identity: oldIdentity,
      checkedAt: now - 10_000,
      status: "quota_exhausted",
      refusalUntil: now + 90 * 3_600_000,
    });
    recordClaudeProfileFailure(profile.name, "quota", {
      now,
      resetAt: now + 90 * 3_600_000,
      identityKey: oldIdentity,
      profileStatePath,
    });
    expect(isClaudeProfileCooledDown(profile.name, now, profileStatePath)).toBe(true);

    // Switch same profile to a brand new account login
    writeFileSync(join(profile.configDir!, ".claude.json"), JSON.stringify({
      oauthAccount: { accountUuid: "new-acct-uuid", emailAddress: "new@example.com" },
    }), { mode: 0o600 });
    writeFileSync(join(profile.configDir!, ".credentials.json"), JSON.stringify({
      claudeAiOauth: { accessToken: "new-tok", refreshToken: "new-ref", expiresAt: now + 3_600_000 },
    }), { mode: 0o600 });

    const probed = await probeClaudeProfileQuota(resolveClaudeCliProfile(profile.name, opts)!, {
      now: () => now + 1_000,
      configDir,
      profileStatePath,
      binary: null,
      probeUsageEndpoint: async () => ({ fiveHourPercent: 3, weeklyPercent: 5, updatedAt: now + 1_000 }),
    });

    expect(probed.status).toBe("ok");
    const freshObs = peekClaudeProfileUsageObservation(profile.name, { statePath: profileStatePath });
    expect(freshObs?.refusalUntil).toBeUndefined();
    expect(isClaudeProfileCooledDown(profile.name, now + 1_000, profileStatePath)).toBe(false);
    resetClaudeAccountPoolStateForTests();
  });

  test("R3-1: seven_day_overage_included (Fable) allowed and rejected events stay Fable model-scoped without mutating account weekly or cooling Opus/Sonnet", () => {
    resetClaudeAccountPoolStateForTests();
    const now = 1_750_000_000_000;
    const acctKey = "c".repeat(64);
    const resetAt = now + 100 * 3_600_000;

    // Seed healthy account weekly usage at 20%
    saveClaudeProfileUsageSnapshot(profileStatePath, "account-2", {
      identity: acctKey,
      checkedAt: now - 5_000,
      status: "ok",
      quota: { fiveHourPercent: 10, weeklyPercent: 20, updatedAt: now - 5_000 },
    });

    // 1) Allowed seven_day_overage_included at 90% must NOT overwrite weeklyPercent (stays 20%)
    const allowedObs = parseClaudeRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "allowed",
        rateLimitType: "seven_day_overage_included",
        utilization: 0.9,
        resetsAt: Math.floor(resetAt / 1000),
      },
    }, now);
    expect(allowedObs).not.toBeNull();
    expect(allowedObs!.scope).toBe("model");
    expect(allowedObs!.modelFamily).toBe("fable");
    expect(allowedObs!.quota.weeklyPercent).toBeUndefined();
    expect(allowedObs!.quota.customWindows).toEqual([
      { label: "Fable", scope: "model", percent: 90, resetAt },
    ]);

    recordClaudeProfileRateLimitObservation("account-2", acctKey, allowedObs!, { profileStatePath, now });
    const afterAllowed = peekClaudeProfileUsageObservation("account-2", { statePath: profileStatePath });
    expect(afterAllowed?.quota?.weeklyPercent).toBe(20);
    expect(afterAllowed?.quota?.customWindows).toEqual([
      { label: "Fable", scope: "model", percent: 90, resetAt },
    ]);

    // 2) Rejected seven_day_overage_included cools ONLY Fable, leaving Sonnet & Opus available
    const rejectedObs = parseClaudeRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: {
        status: "rejected",
        rateLimitType: "seven_day_overage_included",
        resetsAt: Math.floor(resetAt / 1000),
      },
    }, now + 1_000);
    expect(rejectedObs).not.toBeNull();
    expect(rejectedObs!.rejected).toBe(true);
    expect(rejectedObs!.scope).toBe("model");
    expect(rejectedObs!.modelFamily).toBe("fable");
    expect(rejectedObs!.quota.weeklyPercent).toBeUndefined();

    recordClaudeProfileRateLimitObservation("account-2", acctKey, rejectedObs!, { profileStatePath, now: now + 1_000 });
    const afterRejected = peekClaudeProfileUsageObservation("account-2", { statePath: profileStatePath });
    expect(afterRejected?.quota?.weeklyPercent).toBe(20);
    expect(afterRejected?.refusalUntil).toBeUndefined();
    expect(isClaudeProfileCooledDown("account-2", now + 1_000, profileStatePath, "claude-fable-5-2")).toBe(true);
    expect(isClaudeProfileCooledDown("account-2", now + 1_000, profileStatePath, "claude-sonnet-5")).toBe(false);
    expect(isClaudeProfileCooledDown("account-2", now + 1_000, profileStatePath, "claude-opus-5-6")).toBe(false);
    resetClaudeAccountPoolStateForTests();
  });
});
