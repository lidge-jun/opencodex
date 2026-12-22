import { afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CodexAccountCooldownError,
  CodexMainAccountHardLockError,
  CodexMainAccountCreditsOffError,
  cooldownErrorMessage,
  cooldownErrorResponse,
  headersForCodexAuthContext,
  materializeCodexUpstreamAuthAsync,
  resolveCodexAuthContext,
  shouldMarkAccountNeedsReauthForCodexAuthFailure,
} from "../../src/codex/auth-context";
import { isCodexAccountUsable } from "../../src/codex/account-usability";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountNeedsReauth, isAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import { reconcileMainCodexAccountRuntimeState, resetMainCodexAccountIdentityTrackingForTests } from "../../src/codex/account-lifecycle";
import * as mainAccount from "../../src/codex/main-account";
import * as authCollision from "../../src/codex/auth-collision";
import {
  captureMainQuotaWriter,
  matchesMainQuotaCredential,
  observeMainQuotaCredential,
  observeMainQuotaIdentity,
} from "../../src/codex/main-account-cache";
import { clearAccountQuota, getMainPolicyQuota, setAccountQuotaFromParsed } from "../../src/codex/quota";
import {
  getMainAccountExternalUsageWarning,
  observeMainAccountUsage,
  resetMainAccountExternalUsageForTests,
} from "../../src/codex/main-account-external-usage";
import { clearCodexUpstreamHealth, clearThreadAccountMap, getCodexUpstreamHealth, getCodexQuotaHealthSnapshot, recordCodexUpstreamOutcome } from "../../src/codex/routing";
import {
  listOpenAiForwardSidecarCandidates,
  resolveCallerOwnedOpenAiSidecar,
  resolveFirstUsableOpenAiSidecar,
} from "../../src/providers/openai-sidecar";
import { mapCodexAuthContextErrorToResponse } from "../../src/server/responses/codex-auth-error";
import { handleResponses } from "../../src/server/responses/core";
import { handleResponsesCompact } from "../../src/server/responses/compact";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import type { OcxConfig } from "../../src/types";
import { COLD_SPAWN_WARMUP_HOOK_BUDGET_MS, warmModuleGraph } from "../helpers/cold-spawn-warmup";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { helperPath, repoRoot } from "../helpers/repo-root";
import { INTERNAL_DEADLINE_MS, SPAWN_BUDGET_MS } from "../helpers/test-budget";

const MAIN = mainAccount.MAIN_CODEX_ACCOUNT_ID;
const accountId = "hard-lock-main-fixture";
let home: string;
let previousHome: string | undefined;
let previousCodexHome: string | undefined;
let tokenExpiry: number;

function bearer(expired = false): string {
  const payload = Buffer.from(JSON.stringify({
    exp: tokenExpiry - (expired ? 86_460 : 0),
    "https://api.openai.com/auth": { chatgpt_account_id: accountId },
  })).toString("base64url");
  return `header.${payload}.signature`;
}

function config(): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "openai",
    codexMainAccountHardLock: true,
    autoSwitchThreshold: 0,
    activeCodexAccountId: MAIN,
    providers: { openai: {
      adapter: "openai-responses",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward",
      codexAccountMode: "pool",
    } },
    codexAccounts: [],
  };
}

function accountZeroConfig(): OcxConfig {
  return { ...config(), autoSwitchThreshold: 95, codexAccountAutoSwitchThresholds: { [MAIN]: 0 } };
}

function writeMain(token = bearer()): void {
  writeFileSync(join(home, "auth.json"), JSON.stringify({
    tokens: { access_token: token, refresh_token: "fixture-refresh", account_id: accountId },
  }));
  reconcileMainCodexAccountRuntimeState();
}

function quota(percent: number): void {
  const writer = captureMainQuotaWriter(accountId);
  if (!writer) throw new Error("fixture identity must be observed first");
  setAccountQuotaFromParsed(MAIN, { shortPercent: percent }, undefined, writer);
}

function caller(token = bearer(), effectiveAccountId = accountId): Headers {
  return new Headers({ authorization: `Bearer ${token}`, "chatgpt-account-id": effectiveAccountId });
}

function forbidPhysicalReads(): void {
  const forbidden = () => { throw new Error("caller-owned path read physical main"); };
  spyOn(authCollision, "readCodexTokens").mockImplementation(forbidden);
  spyOn(authCollision, "getMainChatgptAccountId").mockImplementation(forbidden);
  spyOn(mainAccount, "getMainAccountToken").mockImplementation(forbidden);
  spyOn(mainAccount, "getValidMainAccountToken").mockImplementation(forbidden);
  spyOn(mainAccount, "isMainAccountCredentialUsable").mockImplementation(forbidden);
  spyOn(mainAccount, "getMainAccountCredentialStatus").mockImplementation(forbidden);
}

function addAlternative(cfg: OcxConfig): void {
  cfg.codexAccounts = [{ id: "hard-lock-pool", email: "pool@example.test", isMain: false }];
  saveCodexAccountCredential("hard-lock-pool", {
    accessToken: "fixture-pool-access",
    refreshToken: "fixture-pool-refresh",
    expiresAt: Date.now() + 86_400_000,
    chatgptAccountId: "fixture-pool-account",
  });
}

let releaseSpendHome: (() => void) | undefined;
// Taken by the two cases that dispatch in-process, never for the whole file. Two describes here
// spawn a child that runs startServer against this same home, and that child takes the real
// lease: a parent holding one turns the child's startup into SPEND_LEDGER_OWNER_BUSY, which is
// the contract working and the case failing for a reason it is not about.
const takeSpendHome = (): void => { releaseSpendHome ??= acquireOwnedSpendHome(); };
const dropSpendHome = (): void => { releaseSpendHome?.(); releaseSpendHome = undefined; };

beforeEach(() => {
  tokenExpiry = Math.floor(Date.now() / 1000) + 86_400;
  previousHome = process.env.OPENCODEX_HOME;
  previousCodexHome = process.env.CODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-main-hard-lock-auth-"));
  process.env.OPENCODEX_HOME = home;
  process.env.CODEX_HOME = home;
  setIcaclsRunnerForTests(() => ({ success: true, exitCode: 0, timedOut: false, stdout: "" }));
  setAsyncIcaclsRunnerForTests(async () => ({ success: true, exitCode: 0, timedOut: false, stdout: "" }));
  resetMainCodexAccountIdentityTrackingForTests();
  clearAccountQuota();
  clearThreadAccountMap();
  clearCodexUpstreamHealth();
  clearAccountNeedsReauth(MAIN);
  clearAccountNeedsReauth("hard-lock-pool");
  mainAccount.setMainAccountPlan(null);
  writeMain();
});

afterEach(() => {
  // Released before this case's home is removed: an open lease inside a directory being
  // deleted fails the removal on Windows and leaves an unlinked live database on POSIX.
  dropSpendHome();
  mock.restore();
  clearAccountQuota();
  clearThreadAccountMap();
  clearCodexUpstreamHealth();
  clearAccountNeedsReauth(MAIN);
  clearAccountNeedsReauth("hard-lock-pool");
  resetMainCodexAccountIdentityTrackingForTests();
  mainAccount.setMainAccountPlan(null);
  setIcaclsRunnerForTests(null);
  setAsyncIcaclsRunnerForTests(null);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  removeTreeWithRetry(home);
});

describe("startup policy binding read is bounded", () => {
  // This describe owns the file's first spawned child, so its bounded-auth-read entry pays the
  // cold module-graph load unless setup imports that graph before the measured timeout.
  beforeAll(async () => {
    await warmModuleGraph({
      graph: "bounded-auth-read-child",
      entry: helperPath("bounded-auth-read-child.ts"),
    });
  }, COLD_SPAWN_WARMUP_HOOK_BUDGET_MS);

  // FIFO and symlink cases need POSIX semantics; Windows keeps the portable cases.
  const boundedReadCases: string[] = ["valid", "oversize", "directory", "missing",
    ...(process.platform === "win32" ? [] : ["fifo-retained", "fifo-hang-proof", "symlink"])];
  test.each(boundedReadCases)("bounded startup read handles %s", scenario => {
    const child = Bun.spawnSync([process.execPath, helperPath("bounded-auth-read-child.ts")], {
      cwd: repoRoot(),
      env: { ...process.env, OCX_BOUNDED_READ_CASE: scenario,
        HOME: home, USERPROFILE: home, TMP: home, TEMP: home, TMPDIR: home,
        XDG_RUNTIME_DIR: home, LOCALAPPDATA: join(home, "LocalAppData"),
        OPENCODEX_HOME: home, CODEX_HOME: home },
      timeout: SPAWN_BUDGET_MS - INTERNAL_DEADLINE_MS, stdout: "pipe", stderr: "pipe",
    });
    // A regressed unbounded FIFO read never reaches here: the spawn timeout kills the child.
    expect({ exitCode: child.exitCode, stderr: child.stderr.toString() }).toMatchObject({ exitCode: 0 });
    const line = child.stdout.toString().split(/\r?\n/).find(value => value.startsWith("BOUNDED_READ_RESULT="));
    expect(line).toBeDefined();
    const result = JSON.parse(line!.slice("BOUNDED_READ_RESULT=".length));
    if (scenario === "valid") {
      expect(result).toMatchObject({ bound: true, matched: true });
    } else if (scenario === "fifo-retained") {
      expect(result).toMatchObject({ firstBound: true, bound: false, retained: true });
    } else {
      expect(result.bound).toBe(false);
    }
    if (scenario === "symlink") expect(result.matched).toBe(false);
  }, SPAWN_BUDGET_MS);
});

describe("main quota policy at native admission", () => {
  // This is the first child of its own graph even though another graph spawned above. Its large
  // server and responses graph must be warm before the measured timeout starts.
  beforeAll(async () => {
    await warmModuleGraph({
      graph: "main-account-policy-startup-child",
      entry: helperPath("main-account-policy-startup-child.ts"),
    });
  }, COLD_SPAWN_WARMUP_HOOK_BUDGET_MS);

  test.each([...(["owned-97", "owned-98", "owned-99", "foreign", "unknown", "recovery", "second-listener",
    "invalid-access-token", "invalid-account-id", "invalid-id-token", "mismatched-identity", "renewed-listener",
    "stage-retry", "manual-recovery", "stale-sweep", "retained-unknown-binding",
    "conflicting-token-identities", "conflicting-claims", "owned-opaque-99"] as const)
    .map(scenario => [scenario, "global-zero"] as const),
    ["owned-99", "account-zero"] as const,
    ["owned-97", "account-zero"] as const,
    ["recovery", "account-zero"] as const])(
    "fresh startup restores durable main policy only after owned recovery (%s, %s)", (scenario, thresholdMode) => {
      const restoredId = scenario === "recovery" ? "hard-lock-recovered-main" : accountId;
      const restoredBearer = scenario === "owned-opaque-99" ? "opaque-owned-startup-bearer" : `header.${Buffer.from(JSON.stringify({ exp: tokenExpiry,
        ...(["renewed-listener", "manual-recovery", "stale-sweep"].includes(scenario) ? { startupTokenRevision: 1 } : {}),
        ...(scenario === "conflicting-claims" ? { chatgpt_account_id: restoredId } : {}),
        "https://api.openai.com/auth": { chatgpt_account_id: scenario === "conflicting-token-identities"
          ? "hard-lock-conflicting-access-account"
          : scenario === "conflicting-claims" ? "hard-lock-conflicting-claim-account" : restoredId } })).toString("base64url")}.signature`;
      // 97 is the admitted side of the 98% default lock; 98 and 99 pin the boundary itself.
      const belowHardLock = scenario === "owned-97";
      const quota = { weeklyPercent: scenario === "owned-97" ? 97 : scenario === "owned-98" ? 98 : 99,
        updatedAt: Date.now() - 7 * 60 * 60_000 };
      // The first refusal on the hours-old restored tuple reads usage once (#8113); the fixture
      // answers with a reading that still blocks, which then replaces the restored tuple.
      const freshBlock = expect.objectContaining({ shortPercent: 99, weeklyPercent: 99 });
      const identityKey = createHash("sha256").update("opencodex-main-quota-v1\0").update(restoredId).digest("hex");
      if (scenario.startsWith("invalid-") || scenario === "mismatched-identity") {
        writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: {
          access_token: scenario === "invalid-access-token" ? 17 : bearer(),
          account_id: scenario === "invalid-account-id" ? { invalid: true }
            : scenario === "mismatched-identity" ? "conflicting-physical-account" : accountId,
          ...(scenario === "invalid-id-token" ? { id_token: 17 } : {}),
        } }));
      }
      if (scenario === "conflicting-token-identities" || scenario === "conflicting-claims" || scenario === "owned-opaque-99") {
        writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: {
          access_token: restoredBearer, account_id: accountId,
          ...(scenario === "conflicting-token-identities" ? { id_token: bearer() } : {}),
        } }));
      }
      writeFileSync(join(home, "config.json"), JSON.stringify({
        ...(thresholdMode === "account-zero" ? accountZeroConfig() : config()),
        port: 0, hostname: "127.0.0.1", codexMainAccountHardLock: scenario !== "second-listener",
        providers: { openai: { ...config().providers.openai, codexAccountMode: "direct" } },
      }));
      writeFileSync(join(home, "config.toml"), 'model = "gpt-5.6-sol"\n');
      writeFileSync(join(home, "codex-quota-cache.json"), JSON.stringify({
        version: 1, quotas: { [MAIN]: quota }, mainPolicyQuota: { identityKey, quota },
      }));
      const fixturePath = join(home, "startup-fixture.json");
      writeFileSync(fixturePath, JSON.stringify({ scenario, accountId: restoredId, bearer: restoredBearer,
        originalAccountId: accountId, originalBearer: bearer() }));
      const child = Bun.spawnSync([process.execPath, helperPath("main-account-policy-startup-child.ts")], {
        cwd: repoRoot(), env: { ...process.env, OCX_POLICY_STARTUP_FIXTURE: fixturePath,
          HOME: home, USERPROFILE: home, TMP: home, TEMP: home, TMPDIR: home,
          XDG_RUNTIME_DIR: home, LOCALAPPDATA: join(home, "LocalAppData") },
        timeout: SPAWN_BUDGET_MS - INTERNAL_DEADLINE_MS, stdout: "pipe", stderr: "pipe",
      });
      expect({ exitCode: child.exitCode, signal: child.signalCode, stderr: child.stderr.toString() }).toMatchObject({ exitCode: 0 });
      const line = child.stdout.toString().split(/\r?\n/).find(value => value.startsWith("POLICY_STARTUP_RESULT="));
      expect(line).toBeDefined();
      const result = JSON.parse(line!.slice("POLICY_STARTUP_RESULT=".length));
      expect(result.thresholds).toEqual(thresholdMode === "account-zero"
        ? { global: 95, mainOverride: 0 } : { global: 0, mainOverride: null });
      expect(result.before).toMatchObject({ matched: false, policy: null, tokenReads: 0 });
      expect(result.listeners[0].tokenReads).toBe(0);
      expect(result.unexpectedNetwork).toEqual([]);
      // Only a hard-lock refusal reads usage, once, because the restored reading is hours old.
      expect(result.usageReads).toBe(result.response.hardLockError ? 1 : 0);
      expect(result.policyReadsPinned).toBe(true);
      expect(result.beforePrimaryUpstreamCalls).toBe(scenario === "retained-unknown-binding" ? 3 : 0);
      const unowned = scenario === "foreign" || scenario === "unknown";
      const unverified = scenario.startsWith("invalid-") || scenario === "mismatched-identity"
        || scenario === "conflicting-token-identities" || scenario === "conflicting-claims";
      if (unowned) {
        expect(result.firstAdmission.admitted).toBe(true);
        expect(result.after.tokenReads).toBe(0);
      } else {
        expect(result.firstAdmission).toEqual({ admitted: false, error: "CodexMainProfileDrainingError" });
        expect(result.settled.status).toBe("ready");
        // Every owned startup reads the pinned file before it can accept or reject a binding, so
        // policyReadsPinned above cannot pass on an empty read list.
        expect(result.after.tokenReads).toBeGreaterThan(0);
      }
      if (unowned || unverified) {
        expect(result.after).toMatchObject({ matched: false, policy: null });
        expect(result.response.status).toBe(200);
        expect(result.primaryUpstreamCalls).toBe(1);
      } else {
        // Only retained-unknown-binding refuses before `after` is observed.
        expect(result.after).toMatchObject({ matched: true,
          policy: scenario === "retained-unknown-binding" ? freshBlock : quota });
        expect(result.response.status).toBe(belowHardLock ? 200 : 429);
        expect(result.primaryUpstreamCalls).toBe(belowHardLock ? 1 : 0);
        if (!belowHardLock) expect(result.response.hardLockError).toBe(true);
      }
      if (scenario === "recovery") {
        expect(result.heldRecovery.observation).toMatchObject({ matched: false, policy: null, tokenReads: 0 });
        expect(result.heldRecovery.poolFallback).toEqual({ admitted: false, error: "CodexMainProfileDrainingError" });
        expect(result.heldRecovery.mainPin).toEqual({ admitted: false, error: "CodexMainProfileDrainingError" });
        expect(result.heldRecovery.storedAlternative).toMatchObject({ admitted: true, kind: "pool", accountId: "startup-pool" });
        expect(result.heldRecovery.automaticAlternative).toMatchObject({ admitted: true, kind: "pool", accountId: "startup-pool" });
        expect(result.originalResponse.status).toBe(200);
      }
      if (scenario === "second-listener") {
        expect(result.firstServerSettled).toMatchObject({ matched: false, policy: null, tokenReads: 0 });
      }
      if (scenario === "second-listener" || scenario === "renewed-listener") {
        expect(result.listeners).toHaveLength(2);
        expect(result.listeners[1].tokenReads).toBe(result.firstServerSettled.tokenReads);
      }
      if (scenario === "renewed-listener") {
        expect(result.firstServerSettled).toMatchObject({ matched: false, policy: quota });
        expect(result.originalResponse.status).toBe(200);
      }
      if (scenario === "stage-retry" || scenario === "manual-recovery") {
        expect(result.laterRecovery.blocked).toMatchObject({ matched: false, policy: null, tokenReads: 0,
          gate: { status: "blocked", reason: scenario === "stage-retry" ? "stage-cleanup-required" : "manual-recovery" } });
      }
      if (scenario === "stage-retry") expect(result.laterRecovery.sweepCalls).toBeGreaterThanOrEqual(2);
      if (scenario === "manual-recovery") {
        expect(result.laterRecovery).toMatchObject({ apiStatus: 200, duplicateCompleted: true, joined: true, recoveryCalls: 1 });
        expect(result.laterRecovery.pending).toMatchObject({ matched: false, tokenReads: 0,
          gate: { status: "blocked", reason: "recovery-pending" } });
        expect(result.originalResponse.status).toBe(200);
      }
      if (scenario === "stale-sweep") {
        expect(result.laterRecovery.pending.gate).toMatchObject({ status: "blocked", reason: "recovery-pending" });
        expect(result.laterRecovery.admission).toEqual({ admitted: false, error: "CodexMainProfileDrainingError" });
        expect(result.originalResponse.status).toBe(200);
      }
      if (scenario === "retained-unknown-binding") {
        expect(result.retainedUnknown.map((entry: { kind: string }) => entry.kind))
          .toEqual(["malformed", "conflicting", "conflicting-tokens"]);
        for (const [index, entry] of result.retainedUnknown.entries()) {
          expect(entry.observed).toMatchObject({ matched: true, policy: index === 0 ? quota : freshBlock });
          expect(entry.main).toMatchObject({ status: 429, hardLockError: true });
          expect(entry.other.status).toBe(200);
        }
        expect(result.validReplacement).toMatchObject({ oldMatched: false, newMatched: true, policy: null,
          old: { status: 200, hardLockError: false } });
      }
    }, SPAWN_BUDGET_MS,
  );

  test("per-account zero cannot bypass exact-main or main-only Pool hard-lock", async () => {
    const cfg = accountZeroConfig();
    quota(99);
    const refresh = spyOn(mainAccount, "getValidMainAccountToken");
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool", { accountId: MAIN }))
      .rejects.toBeInstanceOf(CodexMainAccountHardLockError);
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool"))
      .rejects.toBeInstanceOf(CodexMainAccountHardLockError);
    expect(isCodexAccountUsable(cfg, MAIN, { nativeMainSelectionOnly: true })).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
    expect(getCodexUpstreamHealth(MAIN)).toBeNull();
    expect(isAccountNeedsReauth(MAIN)).toBe(false);
  });

  test("per-account zero keeps main below hard-lock but detours to healthy Pool at 99", async () => {
    const cfg = accountZeroConfig();
    addAlternative(cfg);
    setAccountQuotaFromParsed("hard-lock-pool", { weeklyPercent: 1, shortPercent: 1 });
    setAccountQuotaFromParsed(MAIN, { weeklyPercent: 97.99, shortPercent: 89.99 }, undefined,
      captureMainQuotaWriter(accountId));
    // Above global 95: ignoring the explicit zero would proactively leave main here.
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool"))
      .resolves.toMatchObject({ kind: "main-pool", accountId: MAIN });
    quota(99);
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool"))
      .resolves.toMatchObject({ kind: "pool", accountId: "hard-lock-pool" });
    expect(isAccountNeedsReauth(MAIN)).toBe(false);
  });

  test("per-account zero cannot bypass caller-owned Direct or exact-main hard-lock", async () => {
    const cfg = accountZeroConfig();
    observeMainQuotaCredential(bearer(), accountId);
    quota(99);
    forbidPhysicalReads();
    await expect(resolveCodexAuthContext(caller(), cfg, "direct"))
      .rejects.toBeInstanceOf(CodexMainAccountHardLockError);
    await expect(resolveCodexAuthContext(caller(), cfg, "pool", {
      requestScopedMainCredential: true, accountId: MAIN,
    })).rejects.toBeInstanceOf(CodexMainAccountHardLockError);
    await expect(resolveCodexAuthContext(caller(), cfg, "pool", { requestScopedMainCredential: true }))
      .rejects.toBeInstanceOf(CodexMainAccountHardLockError);
  });

  test("per-account zero main pin detours to healthy Pool without physical main reads", async () => {
    const cfg = accountZeroConfig();
    addAlternative(cfg);
    cfg.activeCodexAccountPinned = MAIN;
    observeMainQuotaCredential(bearer(), accountId);
    quota(99);
    forbidPhysicalReads();
    await expect(resolveCodexAuthContext(caller(), cfg, "pool", { requestScopedMainCredential: true }))
      .resolves.toMatchObject({ kind: "pool", accountId: "hard-lock-pool" });
  });

  test("per-account zero cannot bypass hard-lock when selected main headers materialize", async () => {
    const cfg = accountZeroConfig();
    quota(89.99);
    const context = await resolveCodexAuthContext(new Headers(), cfg, "pool", { accountId: MAIN });
    expect(context.kind).toBe("main-pool");
    quota(99);
    expect(() => headersForCodexAuthContext(new Headers(), context, cfg)).toThrow(CodexMainAccountHardLockError);
    cfg.codexMainAccountHardLock = false;
    expect(headersForCodexAuthContext(new Headers(), context, cfg).get("authorization")).toBe(`Bearer ${bearer()}`);
  });

  test("use-remaining admits at 100 with credits-off guard independent", async () => {
    const cfg = accountZeroConfig();
    cfg.codexUseRemainingQuotaAccountIds = [MAIN];
    quota(95);
    const context = await resolveCodexAuthContext(new Headers(), cfg, "pool", { accountId: MAIN });
    expect(context.kind).toBe("main-pool");
    expect(headersForCodexAuthContext(new Headers(), context, cfg).get("authorization")).toBe(`Bearer ${bearer()}`);
    quota(100);
    expect(() => headersForCodexAuthContext(new Headers(), context, cfg)).toThrow(CodexMainAccountCreditsOffError);
    cfg.codexMainAccountHardLock = false;
    expect(() => headersForCodexAuthContext(new Headers(), context, cfg)).toThrow(CodexMainAccountCreditsOffError);
    expect(cfg.creditCodexAccountIds).toBeUndefined();
  });

  test("use-remaining admits caller-owned Direct main until preference is revoked", async () => {
    const cfg = accountZeroConfig();
    cfg.codexUseRemainingQuotaAccountIds = [MAIN];
    observeMainQuotaCredential(bearer(), accountId); quota(99);
    forbidPhysicalReads();
    await expect(resolveCodexAuthContext(caller(), cfg, "direct")).resolves.toMatchObject({ kind: "main" });
    cfg.codexUseRemainingQuotaAccountIds = [];
    await expect(resolveCodexAuthContext(caller(), cfg, "direct")).rejects.toBeInstanceOf(CodexMainAccountHardLockError);
  });

  test("short-only 99 blocks exact main and main-only Pool without probe or reauth", async () => {
    quota(99);
    const cfg = config();
    const refresh = spyOn(mainAccount, "getValidMainAccountToken");
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool", { accountId: MAIN }))
      .rejects.toBeInstanceOf(CodexMainAccountHardLockError);
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool"))
      .rejects.toBeInstanceOf(CodexMainAccountHardLockError);
    expect(refresh).not.toHaveBeenCalled();
    expect(getCodexUpstreamHealth(MAIN)).toBeNull();
    expect(isAccountNeedsReauth(MAIN)).toBe(false);
    expect(isCodexAccountUsable(cfg, MAIN, { nativeMainSelectionOnly: true })).toBe(false);
  });

  test("a refused main request is not counted as opencodex activity for the outside-usage warning", async () => {
    resetMainAccountExternalUsageForTests();
    quota(99);
    await expect(resolveCodexAuthContext(new Headers(), config(), "pool", { accountId: MAIN }))
      .rejects.toBeInstanceOf(CodexMainAccountHardLockError);
    const now = Date.now();
    const resetAtMs = now + 60 * 60_000;
    observeMainAccountUsage("outside-usage-fixture", [{ kind: "short", percent: 10, resetAtMs }], now);
    observeMainAccountUsage("outside-usage-fixture", [{ kind: "short", percent: 12, resetAtMs }], now + 1_000);
    expect(getMainAccountExternalUsageWarning("outside-usage-fixture", now + 1_000))
      .toEqual({ window: "short", fromPercent: 10, toPercent: 12, observedAt: now + 1_000 });
    resetMainAccountExternalUsageForTests();
  });

  test("eligible added account continues when main is blocked", async () => {
    const cfg = config();
    addAlternative(cfg);
    quota(99);
    await expect(resolveCodexAuthContext(new Headers(), cfg, "pool"))
      .resolves.toMatchObject({ kind: "pool", accountId: "hard-lock-pool" });
  });

  test("request-owned main pin detours to a stored alternative with no physical reads", async () => {
    const cfg = config();
    addAlternative(cfg);
    cfg.activeCodexAccountPinned = MAIN;
    observeMainQuotaCredential(bearer(), accountId);
    quota(99);
    forbidPhysicalReads();
    await expect(resolveCodexAuthContext(caller(), cfg, "pool", { requestScopedMainCredential: true }))
      .resolves.toMatchObject({ kind: "pool", accountId: "hard-lock-pool" });
  });

  test("Direct and exact caller-owned matching main fail without physical reads", async () => {
    observeMainQuotaCredential(bearer(), accountId);
    quota(99);
    forbidPhysicalReads();
    await expect(resolveCodexAuthContext(caller(), config(), "direct"))
      .rejects.toBeInstanceOf(CodexMainAccountHardLockError);
    await expect(resolveCodexAuthContext(caller(), config(), "pool", {
      requestScopedMainCredential: true, accountId: MAIN,
    })).rejects.toBeInstanceOf(CodexMainAccountHardLockError);
    await expect(resolveCodexAuthContext(caller(), config(), "pool", {
      requestScopedMainCredential: true,
    })).rejects.toBeInstanceOf(CodexMainAccountHardLockError);
  });

  for (const percent of [89.99, 99]) {
    test(`Pool cooldown caller fallback keeps the main ${percent}% policy boundary`, async () => {
      const cfg = config();
      addAlternative(cfg);
      cfg.activeCodexAccountId = "hard-lock-pool";
      observeMainQuotaCredential(bearer(), accountId);
      quota(percent);
      const now = Date.now();
      recordCodexUpstreamOutcome(cfg, "hard-lock-pool", 429, {
        now, modelId: "gpt-5.6-terra", resetAt: now + 600_000, fixedAccount: true,
      });
      const cooldown = getCodexQuotaHealthSnapshot("hard-lock-pool", "shared");
      expect(cooldown).not.toBeNull();
      spyOn(Date, "now").mockReturnValue(now + 1_000);
      forbidPhysicalReads();
      const context = resolveCodexAuthContext(caller(), cfg, "pool", {
        requestScopedMainCredential: true, modelId: "gpt-5.6-terra",
      });
      if (percent < 90) {
        await expect(context).resolves.toMatchObject({ kind: "main", accountId: null });
      } else {
        await expect(context).rejects.toBeInstanceOf(CodexMainAccountHardLockError);
      }
      expect(cfg.activeCodexAccountId).toBe("hard-lock-pool");
      expect(getCodexQuotaHealthSnapshot("hard-lock-pool", "shared")).toEqual(cooldown);
    });
  }

  test("unmatched, spoofed-claim, and conflicting-workspace callers do not inherit main policy", async () => {
    observeMainQuotaCredential(bearer(), accountId);
    quota(99);
    forbidPhysicalReads();
    for (const headers of [caller("opaque-other"), caller(`${bearer()}-different`), caller(bearer(), "other-workspace")]) {
      const ctx = await resolveCodexAuthContext(headers, config(), "direct");
      expect(headersForCodexAuthContext(headers, ctx, config()).get("authorization"))
        .toBe(headers.get("authorization"));
    }
    expect(getMainPolicyQuota()?.shortPercent).toBe(99);
  });

  test("selection writer survives to headers; live quota and toggle are checked at materialization", async () => {
    const cfg = config();
    quota(89.99);
    const ctx = await resolveCodexAuthContext(new Headers(), cfg, "pool", { accountId: MAIN });
    expect(ctx.kind).toBe("main-pool");
    if (ctx.kind !== "main-pool") throw new Error("expected stored main context");
    expect(ctx.mainQuotaWriter).toEqual(captureMainQuotaWriter(accountId));
    expect(matchesMainQuotaCredential(ctx.accessToken, ctx.chatgptAccountId)).toBe(true);
    cfg.codexMainAccountHardLock = false;
    quota(99);
    expect(headersForCodexAuthContext(new Headers(), ctx, cfg).get("authorization")).toBe(`Bearer ${bearer()}`);
    cfg.codexMainAccountHardLock = true;
    expect(() => headersForCodexAuthContext(new Headers(), ctx, cfg)).toThrow(CodexMainAccountHardLockError);
    quota(89.99);
    expect(() => headersForCodexAuthContext(new Headers(), ctx, cfg)).not.toThrow();
  });

  test("quota changing while selected main refresh awaits rejects without quarantining it", async () => {
    quota(89.99);
    await expect(resolveCodexAuthContext(new Headers(), config(), "pool", {
      accountId: MAIN,
      getValidMainAccountToken: async () => {
        await Promise.resolve();
        quota(99);
        return { accessToken: bearer(), chatgptAccountId: accountId };
      },
    })).rejects.toBeInstanceOf(CodexMainAccountHardLockError);
    expect(isAccountNeedsReauth(MAIN)).toBe(false);
    expect(getCodexUpstreamHealth(MAIN)).toBeNull();
  });

  test("actual Direct substitution rechecks after awaited native refresh", async () => {
    writeMain(bearer(true));
    quota(89.99);
    const cfg = config();
    cfg.codexMainAccountHardLock = false;
    await expect(materializeCodexUpstreamAuthAsync(caller("proxy-admission"), { kind: "main", accountId: null }, {
      config: cfg,
      substituteMainCredential: true,
      nativeMainRefreshDependencies: { refreshToken: async () => {
        await Promise.resolve();
        quota(99);
        cfg.codexMainAccountHardLock = true;
        return { access: bearer(), refresh: "rotated-fixture", expires: Date.now() + 86_400_000, accountId };
      } },
    })).rejects.toBeInstanceOf(CodexMainAccountHardLockError);
    expect(isAccountNeedsReauth(MAIN)).toBe(false);
  });

  test("Direct substitution resolver refuses blocked main with an actionable policy error", async () => {
    quota(99);
    await expect(resolveCodexAuthContext(caller("proxy-admission"), config(), "direct", {
      substituteMainCredentialForDirect: true,
      beginCodexAccountSelection: () => ({ mainProfileDraining: false, claimMainProfile: () => true, release() {} }),
    })).rejects.toBeInstanceOf(CodexMainAccountHardLockError);
  });

  test("Direct sidecar uses the same matched-main policy", async () => {
    const cfg = config();
    cfg.providers.openai!.codexAccountMode = "direct";
    observeMainQuotaCredential(bearer(), accountId);
    quota(99);
    forbidPhysicalReads();
    await expect(resolveFirstUsableOpenAiSidecar(listOpenAiForwardSidecarCandidates(cfg), caller(), cfg))
      .rejects.toBeInstanceOf(CodexMainAccountHardLockError);
  });

  test("a caller-owned voice join uses the same matched-main policy and never detours to Pool", () => {
    // An existingCall join forwards the caller's own credential even in Pool mode. When that
    // caller is the hard-locked main, the refusal must surface rather than a Pool account.
    const cfg = config();
    addAlternative(cfg);
    observeMainQuotaCredential(bearer(), accountId);
    quota(99);
    forbidPhysicalReads();
    expect(() => resolveCallerOwnedOpenAiSidecar(listOpenAiForwardSidecarCandidates(cfg), caller(), cfg))
      .toThrow(CodexMainAccountHardLockError);
  });

  test("Responses applies matched-main policy only to the selected Codex-forward transport", async () => {
    const cfg = config();
    cfg.providers.openai!.codexAccountMode = "direct";
    cfg.providers["fixture-native"] = {
      adapter: "openai-responses", authMode: "forward",
      baseUrl: "https://chatgpt.com/backend-api/codex",
    };
    cfg.providers.independent = {
      adapter: "openai-responses", authMode: "key",
      baseUrl: "https://independent.example.test/v1", apiKey: "independent-fixture-key",
    };
    observeMainQuotaCredential(bearer(), accountId);
    quota(99);
    const sends: Array<{ url: string; authorization: string | null }> = [];
    spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (
      input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1],
    ) => {
      const request = input instanceof Request ? input : new Request(input, init);
      sends.push({ url: request.url, authorization: request.headers.get("authorization") });
      return Response.json({
        id: "resp_policy_transport", object: "response", status: "completed", created_at: 1,
        model: "fixture-model", output: [], usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
      });
    }, { preconnect() {} }));
    takeSpendHome();
    const post = (model: string) => handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { ...Object.fromEntries(caller()), "content-type": "application/json" },
      body: JSON.stringify({ model, input: "ping", stream: false }),
    }), cfg, { model: "", provider: "" });

    for (const model of ["gpt-5.6-sol", "fixture-native/gpt-5.6-sol"]) {
      const blocked = await post(model);
      expect(blocked.status).toBe(429);
      expect(await blocked.text()).toContain("main-account protection in Settings");
    }
    expect(sends).toEqual([]);
    const keyed = await post("independent/fixture-model");
    expect(keyed.status).toBe(200);
    expect(await keyed.json()).toMatchObject({ id: "resp_policy_transport", status: "completed" });
    expect(sends).toEqual([{
      url: "https://independent.example.test/v1/responses",
      authorization: "Bearer independent-fixture-key",
    }]);
    expect(getMainPolicyQuota()?.shortPercent).toBe(99);
  });

  test("Compact keeps independently keyed OpenAI traffic outside matched-main policy", async () => {
    const cfg = config();
    cfg.providers.openai!.codexAccountMode = "direct";
    cfg.providers["openai-apikey"] = {
      adapter: "openai-responses", authMode: "key",
      baseUrl: "https://api.openai.com/v1", apiKey: "compact-fixture-key",
    };
    observeMainQuotaCredential(bearer(), accountId);
    quota(99);
    const sends: Array<{ url: string; authorization: string | null }> = [];
    spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (
      input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1],
    ) => {
      const request = input instanceof Request ? input : new Request(input, init);
      sends.push({ url: request.url, authorization: request.headers.get("authorization") });
      return Response.json({ id: "cmp_policy_transport", object: "response.compaction", output: [] });
    }, { preconnect() {} }));
    takeSpendHome();
    const post = (model: string) => handleResponsesCompact(new Request("http://localhost/v1/responses/compact", {
      method: "POST",
      headers: { ...Object.fromEntries(caller()), "content-type": "application/json" },
      body: JSON.stringify({ model, input: [{ role: "user", content: "ping" }] }),
    }), cfg, { model: "", provider: "" });

    const blocked = await post("gpt-5.6-sol");
    expect(blocked.status).toBe(429);
    expect(await blocked.text()).toContain("main-account protection in Settings");
    expect(sends).toEqual([]);
    const keyed = await post("openai-apikey/gpt-5.6-sol");
    expect(keyed.status).toBe(200);
    expect(await keyed.json()).toMatchObject({ id: "cmp_policy_transport" });
    expect(sends).toEqual([{
      url: "https://api.openai.com/v1/responses/compact",
      authorization: "Bearer compact-fixture-key",
    }]);
    expect(getMainPolicyQuota()?.shortPercent).toBe(99);
  });

  test("stale writer is retained for rejection rather than converted into an untrusted write", async () => {
    quota(89.99);
    const ctx = await resolveCodexAuthContext(new Headers(), config(), "pool", { accountId: MAIN });
    if (ctx.kind !== "main-pool") throw new Error("expected stored main context");
    const writer = ctx.mainQuotaWriter;
    observeMainQuotaIdentity("replacement-account");
    headersForCodexAuthContext(new Headers(), ctx, config());
    expect(ctx.mainQuotaWriter).toEqual(writer);
  });

  test("canonical cooldown mapping preserves policy instructions without a fake reset deadline", async () => {
    const error = new CodexMainAccountHardLockError();
    expect(error).toBeInstanceOf(CodexAccountCooldownError);
    expect(shouldMarkAccountNeedsReauthForCodexAuthFailure(error)).toBe(false);
    expect(cooldownErrorMessage(error)).toContain("main-account protection in Settings");
    expect(cooldownErrorMessage(error)).not.toContain("clear-cooldown");
    const response = mapCodexAuthContextErrorToResponse(error, { now: Date.now() });
    expect(response?.status).toBe(429);
    expect(response?.headers.get("retry-after")).toBe("60");
    expect(await response?.text()).not.toContain(accountId);
    const now = Date.now();
    expect(cooldownErrorResponse(new CodexMainAccountHardLockError(now + 60_000), now).headers.get("retry-after"))
      .toBe("60");
  });
});
