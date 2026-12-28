import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODEX_THREAD_AFFINITY_REEVAL_INTERVAL_MS,
  clearCodexUpstreamHealth,
  clearThreadAccountMap,
  previewCodexAccountForRequest,
  resolveCodexAccountForThread,
  resolveCodexAccountForThreadDetailed,
  recordCodexUpstreamOutcome,
} from "../../src/codex/routing";
import { bindModelDetourAffinity, getModelDetourAffinity, getThreadAffinity } from "../../src/codex/routing/thread-affinity";
import { setAccountHealth } from "../../src/codex/routing/health-store";
import { getEligiblePoolAccounts } from "../../src/codex/routing/selection";
import { setObservedDenialGenerationCheck } from "../../src/codex/observed-model-denials";
import { clearPoolRotationState } from "../../src/codex/pool-rotation";
import { beginCodexAccountGenerationLiveCheck, readCodexAccountRecord, saveCodexAccountCredential } from "../../src/codex/account-store";
import { getEffectiveActiveCodexAccountId, rememberActiveCodexAccount } from "../../src/codex/routing/active-account";
import {
  cachedDeniedCodexAccountIdsForModel,
  clearCodexModelDenialEvidence,
  cachedAvailableAccountGatedNativeModels,
  recordCodexModelDenialEvidence,
  resetCodexModelEntitlementCacheForTests,
  seedCodexModelEntitlementsForTests,
} from "../../src/codex/model-entitlements";
import {
  clearAccountNeedsReauth,
  clearAccountQuota,
  updateAccountQuota,
} from "../../src/codex/auth-api";
import { MAIN_CODEX_ACCOUNT_ID } from "../../src/codex/main-account";
import { reconcileMainCodexAccountRuntimeState } from "../../src/codex/account-lifecycle";
import { fakeChatGptJwt } from "../helpers/agent-task-recovery";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { handleResponses } from "../../src/server/responses";
import type { RequestLogContext } from "../../src/server/request-log";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { installHarness, restorePool401Fetch } from "../helpers/pool-401-fetch";
import { clearResponseStateForTests } from "../../src/responses/state";

/**
 * Selection PREFERENCES, as distinct from selection ELIGIBILITY.
 *
 * `isCodexAccountSelectable` stays the sole authority for whether an account may serve at all --
 * pause, plan exclusion, quota cooldown and avoidance, soft avoidance, refresh cooling, usability
 * -- and `codexAccountBlockReason` reports which of those guards fired. Nothing in this file
 * touches that. What these cases pin is the layer above it: given a list those guards already
 * produced, which member does routing prefer, and what must a preference never be allowed to do.
 *
 * Two preferences are covered, and they share one obligation. Neither may empty a candidate set
 * that the old behaviour would have served from, and neither may overrule an explicit operator
 * control. Every positive case below is therefore paired with the negative that would make the
 * preference dangerous if it were missing.
 *
 * They live here rather than in `codex-routing.test.ts` because that file is at its file-size
 * ratchet cap.
 */

let TEST_DIR = "";
let previousOpencodexHome: string | undefined;
let previousCodexHome: string | undefined;

const ICACLS_OK = { success: true, exitCode: 0, timedOut: false, stdout: "" };

function installRoutingScratchHome(): void {
  previousOpencodexHome = process.env.OPENCODEX_HOME;
  previousCodexHome = process.env.CODEX_HOME;
  TEST_DIR = mkdtempSync(join(tmpdir(), "ocx-selection-pref-"));
  // These cases exercise account state, not the operating system ACL implementation.
  setIcaclsRunnerForTests(() => ICACLS_OK);
  setAsyncIcaclsRunnerForTests(async () => ICACLS_OK);
  process.env.OPENCODEX_HOME = TEST_DIR;
  process.env.CODEX_HOME = TEST_DIR;
}

async function removeRoutingScratchHome(): Promise<void> {
  const ownedDirectory = TEST_DIR;
  TEST_DIR = "";
  try {
    await flushConfigDirHardeningForTests();
  } finally {
    setIcaclsRunnerForTests(null);
    setAsyncIcaclsRunnerForTests(null);
    if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousOpencodexHome;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    if (ownedDirectory) removeTreeWithRetry(ownedDirectory);
  }
}

function saveTestCredential(id: string): void {
  saveCodexAccountCredential(id, {
    accessToken: `access-${id}`,
    refreshToken: `refresh-${id}`,
    expiresAt: Date.now() + 60 * 60_000,
    chatgptAccountId: `acct-${id}`,
  });
}

function makeConfig(overrides: Partial<OcxConfig> = {}): OcxConfig {
  return {
    providers: {},
    codexAccounts: [
      { id: "a", email: "a@test", isMain: false },
      { id: "b", email: "b@test", isMain: false },
    ],
    activeCodexAccountId: "a",
    autoSwitchThreshold: 80,
    upstreamFailoverThreshold: 3,
    ...overrides,
  } as OcxConfig;
}

function installScratchState(): void {
  installRoutingScratchHome();
  clearThreadAccountMap();
  clearCodexUpstreamHealth();
  clearAccountQuota();
  clearPoolRotationState();
  resetCodexModelEntitlementCacheForTests();
  clearAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
  clearAccountNeedsReauth("a");
  clearAccountNeedsReauth("b");
  saveTestCredential("a");
  saveTestCredential("b");
}

async function removeScratchState(): Promise<void> {
  try {
    clearAccountQuota();
    clearCodexUpstreamHealth();
    clearThreadAccountMap();
    clearPoolRotationState();
    resetCodexModelEntitlementCacheForTests();
    clearAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
    clearAccountNeedsReauth("a");
    clearAccountNeedsReauth("b");
  } finally {
    await removeRoutingScratchHome();
  }
}

describe("model entitlement ordering (#4768)", () => {
  beforeEach(installScratchState);
  afterEach(removeScratchState);

  test.each(["gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.2-astra"])("%s moves away from a refused account on the next request", modelId => {
    const config = makeConfig();
    const now = Date.now();
    updateAccountQuota("a", 10);
    updateAccountQuota("b", 20);
    expect(resolveCodexAccountForThread(null, config)).toBe("a");
    recordCodexModelDenialEvidence("a", modelId, readCodexAccountRecord("a")!.generation, now);
    const deniedModelAccountIds = cachedDeniedCodexAccountIdsForModel(modelId, now);
    expect(deniedModelAccountIds).toEqual(new Set(["a"]));
    expect(resolveCodexAccountForThreadDetailed(null, config, now, "shared", { deniedModelAccountIds }, modelId))
      .toMatchObject({ status: "selected", accountId: "b" });
    expect(config.activeCodexAccountId).toBe("a");
    // Evidence orders automatic routing; an explicit operator selection stays authoritative.
    config.activeCodexAccountPinned = "a";
    expect(resolveCodexAccountForThreadDetailed(null, config, now, "shared", { deniedModelAccountIds }, modelId))
      .toMatchObject({ status: "selected", accountId: "a" });
  });

  test.each([
    ["observed Astra denial selects available main", true, MAIN_CODEX_ACCOUNT_ID],
    ["unknown Astra access preserves the exhausted automatic cursor", false, "a"],
  ] as const)("fill-first with threshold zero: %s", (_name, observedDenial, expectedAccountId) => {
    const now = Date.now();
    const modelId = "gpt-6-astra";
    const config = makeConfig({
      accountPoolStrategy: "fill-first",
      autoSwitchThreshold: 0,
      activeCodexAccountId: MAIN_CODEX_ACCOUNT_ID,
      codexAccounts: [{ id: "a", email: "a@test", isMain: false, plan: "free" }],
    });
    updateAccountQuota("a", undefined, undefined, 100); // Free's governing monthly window.
    updateAccountQuota(MAIN_CODEX_ACCOUNT_ID, 6); // 94% remaining.
    // An automatic cursor is not a manual pin, including when persisted active is main.
    rememberActiveCodexAccount(config, "a");
    expect(config.activeCodexAccountPinned).toBeUndefined();
    expect(cachedDeniedCodexAccountIdsForModel(modelId, now)).toBeUndefined();
    if (observedDenial) {
      recordCodexModelDenialEvidence("a", modelId, readCodexAccountRecord("a")!.generation, now);
    }
    const deniedModelAccountIds = cachedDeniedCodexAccountIdsForModel(modelId, now);
    if (observedDenial) expect([...(deniedModelAccountIds ?? [])]).toEqual(["a"]);
    else expect(deniedModelAccountIds).toBeUndefined();
    const selectionOptions = { isMainAccountTokenLive: () => true, deniedModelAccountIds };

    // Preview must neither advance the automatic cursor nor manufacture a user selection.
    expect(previewCodexAccountForRequest("initial-astra", config, now, "shared", selectionOptions, modelId))
      .toBe(expectedAccountId);
    expect(getEffectiveActiveCodexAccountId(config)).toBe("a");
    expect(resolveCodexAccountForThreadDetailed(
      "initial-astra", config, now, "shared", selectionOptions, modelId,
    )).toMatchObject({ status: "selected", accountId: expectedAccountId });
    expect(getEffectiveActiveCodexAccountId(config)).toBe(expectedAccountId);
    expect(config.activeCodexAccountId).toBe(MAIN_CODEX_ACCOUNT_ID);
    expect(config.activeCodexAccountPinned).toBeUndefined();
  });

  /** `a` is ordered above `b`; the persisted operator selection is the lower tier. */
  function orderedConfig(overrides: Partial<OcxConfig> = {}): OcxConfig {
    return makeConfig({
      activeCodexAccountId: "b",
      codexAccountPriorities: { a: 1 },
      ...overrides,
    } as Partial<OcxConfig>);
  }

  /**
   * A pool holding a Plus account and a Free account handed Sol/Astra to whichever account
   * rotation reached first, and the Free account answered with the upstream unsupported-model
   * 400. The roster evidence to avoid that already existed; selection never consulted it.
   *
   * Ordering, not eligibility. `a` is the higher priority tier here and still loses the pick,
   * which is the point: an account that cannot serve the model at all should not be the reason
   * a tier is selected.
   */
  test("a confirmed roster denial removes an account from selection", () => {
    const config = orderedConfig();
    updateAccountQuota("a", 10);
    updateAccountQuota("b", 10);

    expect(resolveCodexAccountForThread(null, config)).toBe("a");
    expect(resolveCodexAccountForThreadDetailed(
      null,
      config,
      Date.now(),
      "shared",
      { deniedModelAccountIds: new Set(["a"]) },
    )).toMatchObject({ status: "selected", accountId: "b" });
  });

  /**
   * The negative case, and the one that decides whether this rule is safe to ship.
   *
   * Roster evidence can be wrong in the direction that matters -- a shard that has not caught up
   * reports a denial for a model the account genuinely owns -- so a rule that let evidence empty
   * the candidate set would turn a stale shard into a total outage for the model. Honouring the
   * denial is a preference; having somewhere to send the request is not.
   *
   * Unlike `modelEligibleAccountIds`, which is an eligibility boundary and legitimately resolves
   * to nothing, this may never reach `status: "none"`.
   */
  test("denials never empty the candidate set", () => {
    const config = orderedConfig();
    updateAccountQuota("a", 10);
    updateAccountQuota("b", 10);

    const resolution = resolveCodexAccountForThreadDetailed(
      null,
      config,
      Date.now(),
      "shared",
      { deniedModelAccountIds: new Set(["a", "b", MAIN_CODEX_ACCOUNT_ID]) },
    );

    expect(resolution.status).toBe("selected");
    expect(["a", "b", MAIN_CODEX_ACCOUNT_ID])
      .toContain((resolution as { accountId: string }).accountId);
  });

  /**
   * Evidence about an account this pool does not hold must not perturb the pick. Same
   * configuration and the same expectation as the tier case above, which selects `a`.
   */
  test("a denial naming an account outside the pool changes nothing", () => {
    const config = orderedConfig();
    updateAccountQuota("a", 10);
    updateAccountQuota("b", 10);

    expect(resolveCodexAccountForThreadDetailed(
      null,
      config,
      Date.now(),
      "shared",
      { deniedModelAccountIds: new Set(["not-in-this-pool"]) },
    )).toMatchObject({ status: "selected", accountId: "a" });
  });

  /**
   * Roster evidence orders the pool's own discretion; it does not overrule an operator. Dropping
   * a pinned account would do more than demote it -- `selectPriorityTier` reads the pin to lower
   * the tier ceiling, so a pin filtered out beforehand stops acting as a ceiling and silently
   * re-enables the tiers the operator excluded. An operator who pins an account upstream will
   * refuse still gets the alternate-account retry; the pool does not decide they were wrong.
   */
  test("a denial never drops the operator's pinned account", () => {
    const config = orderedConfig({ activeCodexAccountPinned: "b" });
    updateAccountQuota("a", 10);
    updateAccountQuota("b", 10);

    expect(resolveCodexAccountForThreadDetailed(
      null,
      config,
      Date.now(),
      "shared",
      { deniedModelAccountIds: new Set(["b"]) },
    )).toMatchObject({ status: "selected", accountId: "b" });
  });

  /**
   * The path that actually broke, and the reason it is pinned separately.
   *
   * `getEligiblePoolAccounts` is not the only door into selection: an already-ACTIVE account is
   * served straight from `isCodexAccountSelectable` and never passes through the eligible list.
   * So a rule that only orders that list left the reported case unfixed -- once the denied
   * account becomes the shared cursor, every request keeps going to it -- and
   * `pickPriorityPreemption` does not rescue it, because it refuses to move toward a tier that
   * does not strictly outrank the active one, which is exactly the shape here.
   *
   * The first resolution below promotes the cursor to `a` through preemption. The second asks
   * again with `a` denied, so it exercises the cursor path rather than the unbound one.
   */
  test("a denial moves a request off the shared cursor without persisting the move", () => {
    const config = orderedConfig();
    updateAccountQuota("a", 10);
    updateAccountQuota("b", 10);

    expect(resolveCodexAccountForThread(null, config)).toBe("a");
    expect(resolveCodexAccountForThreadDetailed(
      null,
      config,
      Date.now(),
      "shared",
      { deniedModelAccountIds: new Set(["a"]) },
    )).toMatchObject({ status: "selected", accountId: "b" });

    // One request's correction for one model. The operator's persisted selection is untouched,
    // and the very next request without that evidence is back on the cursor.
    expect(config.activeCodexAccountId).toBe("b");
    expect(resolveCodexAccountForThread(null, config)).toBe("a");
  });

  /**
   * The companion negative, and the gap that let the case above ship broken: every other case
   * here supplies evidence, so none of them pinned what happens with NONE. Unknown must change
   * nothing, and "nothing" has to include the shared-cursor path, not just the eligible list.
   */
  test("no denial evidence leaves the shared-cursor path exactly as it was", () => {
    const config = orderedConfig();
    updateAccountQuota("a", 10);
    updateAccountQuota("b", 10);

    expect(resolveCodexAccountForThread(null, config)).toBe("a");

    // Absent evidence, and evidence about an account the cursor does not name, are both inert.
    expect(resolveCodexAccountForThreadDetailed(null, config, Date.now(), "shared"))
      .toMatchObject({ status: "selected", accountId: "a" });
    expect(resolveCodexAccountForThreadDetailed(
      null,
      config,
      Date.now(),
      "shared",
      { deniedModelAccountIds: new Set(["b"]) },
    )).toMatchObject({ status: "selected", accountId: "a" });
  });
});

describe("Responses learns a native model refusal across requests", () => {
  beforeEach(installScratchState);
  afterEach(removeScratchState);

  function responsesConfig(): OcxConfig {
    return makeConfig({ defaultProvider: "openai", providers: { openai: {
      adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward", codexAccountMode: "pool", upstreamWebsocket: false,
    } } });
  }

  function request(model: string, input: unknown = "fixture request"): Request {
    return new Request("http://localhost/v1/responses", { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, input, stream: false }),
    });
  }

  test.each(["gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.2-astra"])(
    "%s retries another account once, then avoids the refused account without a roster fetch", async model => {
      const release = acquireOwnedSpendHome();
      const harness = installHarness({ responseForSend(authorization) {
        if (authorization === "Bearer access-a") return Response.json({
          detail: `The '${model}' model is not supported when using Codex with a ChatGPT account.`,
        }, { status: 400 });
      } });
      try {
        updateAccountQuota("a", 10);
        updateAccountQuota("b", 20);
        const config = responsesConfig();
        const generation = readCodexAccountRecord("a")!.generation;
        let discoveryCalls = 0;
        for (let turn = 0; turn < 2; turn++) {
          const response = await handleResponses(request(model), config, { model: "", provider: "" } as RequestLogContext, {
            resolveCodexModelEntitlements: async () => { discoveryCalls++; throw new Error("unexpected roster fetch"); },
          });
          await response.text();
          expect(response.status).toBe(200);
        }
        expect(harness.sends).toEqual(["Bearer access-a", "Bearer access-b", "Bearer access-b"]);
        expect(harness.refreshes).toEqual([]);
        expect(discoveryCalls).toBe(0);
        expect(cachedDeniedCodexAccountIdsForModel(model)).toEqual(new Set(["a"]));
        expect(config.activeCodexAccountId).toBe("a");
        expect(readCodexAccountRecord("a")!.generation).toBe(generation);
      } finally {
        release();
        restorePool401Fetch();
        clearResponseStateForTests();
      }
    },
  );

  test.each(["first", "alternate"] as const)("a stale grant cannot mask a refusal from the %s account", async refused => {
    const release = acquireOwnedSpendHome();
    const model = "gpt-6.2-sol";
    const harness = installHarness({ responseForSend(authorization) {
      if (refused === "alternate" && authorization === "Bearer access-a") {
        return Response.json({ error: { message: "quota exhausted" } }, { status: 429 });
      }
      if (authorization === (refused === "first" ? "Bearer access-a" : "Bearer access-b")) {
        return Response.json({ detail: `The '${model}' model is not supported when using Codex with a ChatGPT account.` }, { status: 400 });
      }
    } });
    try {
      updateAccountQuota("a", 10);
      updateAccountQuota("b", 20);
      const id = refused === "first" ? "a" : "b";
      const record = readCodexAccountRecord(id)!;
      seedCodexModelEntitlementsForTests(id, [model], Date.now(), "0.146.0",
        `pool:${record.generation}:${record.credential!.chatgptAccountId}`);
      const otherId = id === "a" ? "b" : "a";
      const other = readCodexAccountRecord(otherId)!;
      seedCodexModelEntitlementsForTests(otherId, [model, "gpt-daybreak-blue-latest"], Date.now(), "0.146.0",
        `pool:${other.generation}:${other.credential!.chatgptAccountId}`);
      const config = responsesConfig();
      const response = await handleResponses(request(model), config, { model: "", provider: "" } as RequestLogContext);
      await response.text();
      expect(response.status).toBe(refused === "first" ? 200 : 400);
      expect(harness.sends).toEqual(["Bearer access-a", "Bearer access-b"]);
      expect(cachedDeniedCodexAccountIdsForModel(model)).toEqual(new Set([id]));
      expect(cachedAvailableAccountGatedNativeModels(Date.now(), new Set([otherId])).has("gpt-daybreak-blue-latest")).toBe(true);
      expect(harness.refreshes).toEqual([]);
    } finally {
      release();
      restorePool401Fetch();
      clearResponseStateForTests();
    }
  });

  test.each(["exact-selector", "uploaded-file", "all-refused", "unrelated-400"] as const)(
    "a new-model refusal preserves the %s boundary", async boundary => {
      const release = acquireOwnedSpendHome();
      const model = "gpt-6.2-sol";
      const harness = installHarness({ responseForSend(authorization) {
        if (authorization === "Bearer access-a" || boundary === "all-refused") return Response.json({
          detail: boundary === "unrelated-400" ? "Invalid tool schema"
            : `The '${model}' model is not supported when using Codex with a ChatGPT account.`,
        }, { status: 400 });
      } });
      try {
        updateAccountQuota("a", 10);
        updateAccountQuota("b", 20);
        const config = responsesConfig();
        config.codexAccountNamespaces = { work: "a" };
        const response = await handleResponses(request(
          boundary === "exact-selector" ? `work/${model}` : model,
          boundary === "uploaded-file" ? [{ role: "user", content: [{ type: "input_file", file_id: "file-fixture" }] }] : undefined,
        ), config, { model: "", provider: "" } as RequestLogContext);
        await response.text();
        expect(response.status).toBe(400);
        expect(harness.sends).toEqual(boundary === "all-refused"
          ? ["Bearer access-a", "Bearer access-b"] : ["Bearer access-a"]);
        expect(harness.refreshes).toEqual([]);
        expect(cachedDeniedCodexAccountIdsForModel(model)).toEqual(boundary === "unrelated-400"
          ? undefined : new Set(boundary === "all-refused" ? ["a", "b"] : ["a"]));
      } finally {
        release();
        restorePool401Fetch();
        clearResponseStateForTests();
      }
    },
  );
});

describe("automatic pool all-account refusal acceptance", () => {
  beforeEach(() => {
    installScratchState();
    setObservedDenialGenerationCheck(beginCodexAccountGenerationLiveCheck);
  });
  afterEach(removeScratchState);

  test("observed refusal outranks roster absence and Daybreak recency", () => {
    const config = makeConfig();
    config.codexAccounts!.push({ id: "c", email: "c@test", isMain: false });
    saveTestCredential("c");
    const options = {
      observedDeniedModelAccountIds: new Set(["a"]),
      deniedModelAccountIds: new Set(["b"]),
      daybreakAccountRanks: new Map([["a", 0], ["b", 1], ["c", 2]]),
    };
    expect(getEligiblePoolAccounts(config, undefined, Date.now(), undefined, options)).toEqual(["c"]);
  });

  test.each(["normal", "pinned", "uploads"])("bound refused account handles %s in preview and selection", mode => {
    const config = makeConfig();
    updateAccountQuota("a", 10);
    updateAccountQuota("b", 20);
    const thread = "fixture-bound-model-refusal";
    expect(resolveCodexAccountForThreadDetailed(thread, config).accountId).toBe("a");
    if (mode === "pinned") config.activeCodexAccountPinned = "a";
    const options = {
      deniedModelAccountIds: new Set(["a"]), observedDeniedModelAccountIds: new Set(["a"]),
      retainAccountForUploadedFiles: mode === "uploads",
    };
    const expected = mode === "normal" ? "b" : "a";
    expect(previewCodexAccountForRequest(thread, config, Date.now(), undefined, options, "gpt-6.2-sol")).toBe(expected);
    expect(resolveCodexAccountForThreadDetailed(thread, config, Date.now(), undefined, options, "gpt-6.2-sol").accountId).toBe(expected);
  });

  test.each([false, true])("refusal replacement respects candidate failure health (%s)", failing => {
    const config = makeConfig();
    config.codexAccounts!.push({ id: "c", email: "c@test", isMain: false });
    saveTestCredential("c");
    const now = Date.now();
    updateAccountQuota("a", 1);
    updateAccountQuota("b", 5);
    updateAccountQuota("c", 20);
    const thread = "fixture-refusal-health";
    expect(resolveCodexAccountForThreadDetailed(thread, config, now).accountId).toBe("a");
    setAccountHealth("b", { consecutiveFailures: failing ? 3 : 2,
      lastFailureAt: now - 1_000, softAvoidUntil: now - 1 });
    const options = {
      deniedModelAccountIds: new Set(["a"]), observedDeniedModelAccountIds: new Set(["a"]),
    };
    const expected = failing ? "c" : "b";
    expect(previewCodexAccountForRequest(thread, config, now, undefined, options, "gpt-6.2-sol")).toBe(expected);
    expect(resolveCodexAccountForThreadDetailed(thread, config, now, undefined, options, "gpt-6.2-sol").accountId).toBe(expected);
  });

  test.each(["normal", "pinned", "uploads"])("refused transient detour handles %s", mode => {
    const config = makeConfig();
    config.codexAccounts!.push({ id: "c", email: "c@test", isMain: false });
    saveTestCredential("c");
    const now = Date.now();
    updateAccountQuota("a", 10);
    updateAccountQuota("b", 20);
    updateAccountQuota("c", 30);
    const thread = "fixture-refused-transient-detour";
    expect(resolveCodexAccountForThreadDetailed(thread, config, now).accountId).toBe("a");
    recordCodexUpstreamOutcome(config, "a", 503, { now });
    recordCodexUpstreamOutcome(config, "a", 503, { now });
    recordCodexUpstreamOutcome(config, "a", 503, { now });
    expect(resolveCodexAccountForThreadDetailed(thread, config, now).accountId).toBe("b");
    if (mode === "pinned") config.activeCodexAccountPinned = "b";
    const options = {
      deniedModelAccountIds: new Set(["b"]), observedDeniedModelAccountIds: new Set(["b"]),
      retainAccountForUploadedFiles: mode === "uploads",
    };
    const expected = mode === "normal" ? "c" : "b";
    expect(previewCodexAccountForRequest(thread, config, now, undefined, options, "gpt-6.2-sol")).toBe(expected);
    expect(resolveCodexAccountForThreadDetailed(thread, config, now, undefined, options, "gpt-6.2-sol").accountId).toBe(expected);
  });

  test.each((["quota", "fill-first", "round-robin", "reset-first", "reset-near-weighted", "preserve-long-quota"] as const)
    .flatMap(strategy => [false, true].map(failing => ({ strategy, failing }))))(
    "refusal-driven transient detour filters failure health (%j)", ({ strategy, failing }) => {
      const config = makeConfig();
      config.codexAccounts!.push({ id: "c", email: "c@test", isMain: false }, { id: "d", email: "d@test", isMain: false });
      saveTestCredential("c"); saveTestCredential("d");
      const now = Date.now();
      updateAccountQuota("a", 1); updateAccountQuota("b", 5);
      updateAccountQuota("c", 10); updateAccountQuota("d", 20);
      const thread = "fixture-refused-detour-health";
      expect(resolveCodexAccountForThreadDetailed(thread, config, now).accountId).toBe("a");
      recordCodexUpstreamOutcome(config, "a", 503, { now });
      recordCodexUpstreamOutcome(config, "a", 503, { now });
      recordCodexUpstreamOutcome(config, "a", 503, { now });
      expect(resolveCodexAccountForThreadDetailed(thread, config, now).accountId).toBe("b");
      config.accountPoolStrategy = strategy;
      config.codexAccountPriorities = { c: 1 };
      setAccountHealth("c", { consecutiveFailures: failing ? 3 : 2,
        lastFailureAt: now - 1_000, softAvoidUntil: now - 1 });
      const options = {
        deniedModelAccountIds: new Set(["b"]), observedDeniedModelAccountIds: new Set(["b"]),
      };
      const expected = failing ? "d" : "c";
      expect(previewCodexAccountForRequest(thread, config, now, undefined, options, "gpt-6.2-sol")).toBe(expected);
      expect(resolveCodexAccountForThreadDetailed(thread, config, now, undefined, options, "gpt-6.2-sol").accountId).toBe(expected);
    },
  );

  test.each(["normal", "pinned", "uploads", "all-refused"])("model-detour refusal handles %s", mode => {
    const config = makeConfig();
    config.codexAccounts!.push({ id: "c", email: "c@test", isMain: false });
    saveTestCredential("c");
    const now = Date.now();
    updateAccountQuota("a", 1); updateAccountQuota("b", 5); updateAccountQuota("c", 20);
    const thread = "fixture-model-detour-refusal";
    const model = "gpt-6.2-sol";
    expect(resolveCodexAccountForThreadDetailed(thread, config, now).accountId).toBe("a");
    bindModelDetourAffinity(thread, "b", now, model);
    if (mode === "pinned") config.activeCodexAccountPinned = "b";
    const refused = new Set(mode === "all-refused" ? ["b", "c"] : ["b"]);
    const options = {
      modelEligibleAccountIds: new Set(["b", "c"]), deniedModelAccountIds: refused,
      observedDeniedModelAccountIds: refused, retainAccountForUploadedFiles: mode === "uploads",
    };
    const expected = mode === "normal" ? "c" : "b";
    expect(previewCodexAccountForRequest(thread, config, now, undefined, options, model)).toBe(expected);
    expect(resolveCodexAccountForThreadDetailed(thread, config, now, undefined, options, model).accountId).toBe(expected);
    expect(getThreadAffinity(thread)?.accountId).toBe("a");
    expect(getModelDetourAffinity(thread, model)?.accountId).toBe(expected);
  });

  test("a first model-scoped refusal replacement preserves ordinary affinity", () => {
    const config = makeConfig();
    const now = Date.now();
    const thread = "fixture-first-refusal-model-lane";
    const model = "gpt-6.2-sol";
    updateAccountQuota("a", 10); updateAccountQuota("b", 20);
    expect(resolveCodexAccountForThreadDetailed(thread, config, now).accountId).toBe("a");
    const options = { modelEligibleAccountIds: new Set(["a", "b"]),
      deniedModelAccountIds: new Set(["a"]), observedDeniedModelAccountIds: new Set(["a"]) };
    expect(previewCodexAccountForRequest(thread, config, now, undefined, options, model)).toBe("b");
    expect(resolveCodexAccountForThreadDetailed(thread, config, now, undefined, options, model).accountId).toBe("b");
    expect(getThreadAffinity(thread)?.accountId).toBe("a");
    expect(getModelDetourAffinity(thread, model)?.accountId).toBe("b");
    expect(resolveCodexAccountForThreadDetailed(thread, config, now).accountId).toBe("a");
  });

  test.each([false, true].flatMap(modelScoped =>
    ["normal", "pinned", "uploads", "all-refused"].map(mode => ({ modelScoped, mode }))))(
    "expired refused detour handles scope and controls (%j)", ({ modelScoped, mode }) => {
      const config = makeConfig();
      config.codexAccounts!.push({ id: "c", email: "c@test", isMain: false });
      saveTestCredential("c");
      const now = Date.now();
      const thread = "fixture-expired-refused-detour";
      const model = "gpt-6.2-sol";
      updateAccountQuota("a", 10); updateAccountQuota("b", 20); updateAccountQuota("c", 30);
      expect(resolveCodexAccountForThreadDetailed(thread, config, now).accountId).toBe("a");
      setAccountHealth("a", { consecutiveFailures: 3, lastFailureAt: now, softAvoidUntil: now + 1_000 });
      expect(resolveCodexAccountForThreadDetailed(thread, config, now).accountId).toBe("b");
      const late = now + 11 * 60_000;
      setAccountHealth("a", { consecutiveFailures: 3, lastFailureAt: late, softAvoidUntil: late + 1_000 });
      if (mode === "pinned") config.activeCodexAccountPinned = "b";
      const refused = new Set(mode === "all-refused" ? ["b", "c"] : ["b"]);
      const options = { modelEligibleAccountIds: modelScoped ? new Set(["a", "b", "c"]) : undefined,
        deniedModelAccountIds: refused, observedDeniedModelAccountIds: refused,
        retainAccountForUploadedFiles: mode === "uploads" };
      const expected = mode === "normal" ? "c" : "b";
      if (mode === "normal" || mode === "uploads") expect(previewCodexAccountForRequest(thread, config, late, undefined, options, model)).toBe(expected);
      expect(resolveCodexAccountForThreadDetailed(thread, config, late, undefined, options, model).accountId).toBe(expected);
      if (mode === "normal" && modelScoped) {
        expect(getThreadAffinity(thread)?.accountId).toBe("a");
        expect(getModelDetourAffinity(thread, model)?.accountId).toBe("c");
      }
    },
  );

  test.each((["quota", "fill-first", "round-robin", "reset-first", "reset-near-weighted", "preserve-long-quota"] as const)
    .flatMap(strategy => [false, true].map(failing => ({ strategy, failing }))))(
    "unbound refusal routing filters candidate health (%j)", ({ strategy, failing }) => {
      const config = makeConfig();
      config.codexAccounts!.push({ id: "c", email: "c@test", isMain: false });
      saveTestCredential("c");
      const now = Date.now();
      updateAccountQuota("a", 1); updateAccountQuota("b", 5); updateAccountQuota("c", 20);
      expect(resolveCodexAccountForThreadDetailed(null, config, now).accountId).toBe("a");
      config.accountPoolStrategy = strategy;
      config.codexAccountPriorities = { b: 1 };
      setAccountHealth("b", { consecutiveFailures: failing ? 3 : 2,
        lastFailureAt: now - 1_000, softAvoidUntil: now - 1 });
      const options = {
        deniedModelAccountIds: new Set(["a"]), observedDeniedModelAccountIds: new Set(["a"]),
      };
      const expected = failing ? "c" : "b";
      expect(previewCodexAccountForRequest(null, config, now, undefined, options, "gpt-6.2-sol")).toBe(expected);
      expect(resolveCodexAccountForThreadDetailed(null, config, now, undefined, options, "gpt-6.2-sol").accountId).toBe(expected);
    },
  );

  test("a continuing Responses conversation leaves a refused account for a usable sibling", async () => {
    const release = acquireOwnedSpendHome();
    const harness = installHarness();
    try {
      updateAccountQuota("a", 10); updateAccountQuota("b", 20);
      const model = "gpt-6.2-sol";
      const config = makeConfig({ defaultProvider: "openai", providers: { openai: {
        adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward", codexAccountMode: "pool", upstreamWebsocket: false,
      } } });
      const dispatch = async () => {
        const req = new Request("http://localhost/v1/responses", { method: "POST",
          headers: { "content-type": "application/json", session_id: "fixture-continuing-thread" },
          body: JSON.stringify({ model, input: "fixture", stream: false }),
        });
        const response = await handleResponses(req, config, {} as RequestLogContext);
        await response.text(); return response.status;
      };
      expect(await dispatch()).toBe(200);
      recordCodexModelDenialEvidence("a", model, readCodexAccountRecord("a")!.generation);
      expect(await dispatch()).toBe(200);
      expect(harness.sends).toEqual(["Bearer access-a", "Bearer access-b"]);
    } finally {
      release(); restorePool401Fetch(); clearResponseStateForTests();
    }
  });

  test.each([
    { replace: false, success: false }, { replace: true, success: false },
    { replace: false, success: true }, { replace: true, success: true },
  ])("main-pool evidence stays with its physical identity (%j)", async ({ replace, success }) => {
    const release = acquireOwnedSpendHome();
    const model = "gpt-6.2-sol";
    const writeMain = (account: string) => writeFileSync(join(TEST_DIR, "auth.json"), JSON.stringify({ tokens: {
      access_token: fakeChatGptJwt(account), account_id: account,
    } }));
    writeMain("fixture-main-before");
    const harness = installHarness({ responseForSend() {
      if (replace) {
        writeMain("fixture-main-after");
        reconcileMainCodexAccountRuntimeState();
      }
      if (success) {
        recordCodexModelDenialEvidence(MAIN_CODEX_ACCOUNT_ID, model, undefined);
        return undefined;
      }
      return Response.json({ detail: `The '${model}' model is not supported when using Codex with a ChatGPT account.` }, { status: 400 });
    } });
    try {
      const config = makeConfig({ codexAccounts: [], activeCodexAccountId: MAIN_CODEX_ACCOUNT_ID,
        codexMainAccountHardLock: false, defaultProvider: "openai", providers: { openai: {
          adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward", codexAccountMode: "pool", upstreamWebsocket: false,
        } } });
      const req = new Request("http://localhost/v1/responses", { method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, input: "fixture", stream: false }),
      });
      const response = await handleResponses(req, config, {} as RequestLogContext);
      await response.text();
      expect(response.status).toBe(success ? 200 : 400);
      expect(harness.sends).toHaveLength(1);
      expect(cachedDeniedCodexAccountIdsForModel(model)?.has(MAIN_CODEX_ACCOUNT_ID) === true)
        .toBe(success ? replace : !replace);
    } finally {
      release(); restorePool401Fetch(); clearResponseStateForTests();
    }
  });

  test.each(["gpt-5.6-sol", "gpt-6-astra"])("%s tries a roster-unknown alternative before stopping", async model => {
    const release = acquireOwnedSpendHome();
    const harness = installHarness({ responseForSend(authorization) {
      if (authorization === "Bearer access-a") return Response.json({
        detail: `The '${model}' model is not supported when using Codex with a ChatGPT account.`,
      }, { status: 400 });
    } });
    try {
      updateAccountQuota("a", 10);
      updateAccountQuota("b", 20);
      const config = makeConfig({ defaultProvider: "openai", providers: { openai: {
        adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward", codexAccountMode: "pool", upstreamWebsocket: false,
      } } });
      const a = readCodexAccountRecord("a")!;
      const b = readCodexAccountRecord("b")!;
      recordCodexModelDenialEvidence("a", model, a.generation);
      seedCodexModelEntitlementsForTests("b", ["gpt-5.5"], Date.now(), "0.146.0",
        `pool:${b.generation}:${b.credential!.chatgptAccountId}`);
      expect(cachedDeniedCodexAccountIdsForModel(model)).toEqual(new Set(["a", "b"]));
      const req = new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, input: "fixture", stream: false }),
      });
      const response = await handleResponses(req, config, {} as RequestLogContext);
      await response.text();
      expect(response.status).toBe(200);
      expect(harness.sends).toEqual(["Bearer access-b"]);
    } finally {
      release();
      restorePool401Fetch();
      clearResponseStateForTests();
    }
  });

  test.each(["gpt-6.2-sol", "gpt-6.2-astra"].flatMap(model =>
    ["cached", "explicit", "manual-pin", "grant", "credential", "success"].map(recovery => [model, recovery] as const),
  ))("%s handles %s after every account refused", async (model, recovery) => {
    const release = acquireOwnedSpendHome();
    let recovered = false;
    const harness = installHarness({ responseForSend() {
      if (recovered) return undefined;
      return Response.json({
        detail: `The '${model}' model is not supported when using Codex with a ChatGPT account.`,
      }, { status: 400 });
    } });
    try {
      updateAccountQuota("a", 10);
      updateAccountQuota("b", 20);
      const config = makeConfig({ defaultProvider: "openai", providers: { openai: {
        adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward", codexAccountMode: "pool", upstreamWebsocket: false,
      } } });
      const dispatch = async (selector = model) => {
        const request = new Request("http://localhost/v1/responses", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: selector, input: "fixture", stream: false }),
        });
        const response = await handleResponses(request, config, {} as RequestLogContext);
        const body = await response.text();
        return { status: response.status, body };
      };
      expect((await dispatch()).status).toBe(400);
      expect(harness.sends).toEqual(["Bearer access-a", "Bearer access-b"]);

      if (recovery === "explicit") config.codexAccountNamespaces = { work: "a" };
      if (recovery === "manual-pin") {
        config.activeCodexAccountId = "a";
        config.activeCodexAccountPinned = "a";
      }
      if (recovery === "grant") {
        const record = readCodexAccountRecord("a")!;
        seedCodexModelEntitlementsForTests("a", [model], Date.now(), "0.146.0",
          `pool:${record.generation}:${record.credential!.chatgptAccountId}`);
      }
      if (recovery === "credential") saveCodexAccountCredential("a", {
        accessToken: "access-a-replaced", refreshToken: "refresh-a-replaced",
        expiresAt: Date.now() + 60 * 60_000, chatgptAccountId: "acct-a-replaced",
      });
      if (recovery === "success") clearCodexModelDenialEvidence("a", model, readCodexAccountRecord("a")!.generation);
      recovered = ["grant", "credential", "success"].includes(recovery);
      const second = await dispatch(recovery === "explicit" ? `work/${model}` : model);
      expect(second.status).toBe(recovered ? 200 : 400);
      expect(harness.sends.length).toBe(recovery === "cached" ? 2 : 3);
      if (recovery === "cached") expect(second.body).toContain("previously refused");
      expect(harness.refreshes).toEqual([]);
    } finally {
      release();
      restorePool401Fetch();
      clearResponseStateForTests();
    }
  });
});

describe("uploaded-file account retention (#4778)", () => {
  beforeEach(installScratchState);
  afterEach(removeScratchState);

  /**
   * Uploaded files are scoped to the account that issued them, so moving a conversation that
   * carries live references does not cost a cold prefix -- it orphans the reference, and because
   * the reference stays in conversation history every later turn is refused with
   * `409 account_change_file_scope` until the user re-uploads or restarts.
   *
   * `pool.cacheAffinity: false` is pinned here because that is the configuration where the
   * voluntary move still happens; the flag trades cache locality for capacity, and it was never
   * asking to trade correctness for capacity. Both halves are asserted against the same starting
   * state, on separate thread ids so neither resolution disturbs the other's binding.
   */
  test("a conversation carrying uploaded files keeps its issuing account", () => {
    const config = makeConfig({ pool: { cacheAffinity: false } });
    const now = 1_800_000_000_000;
    updateAccountQuota("a", 10);
    updateAccountQuota("b", 10);
    expect(resolveCodexAccountForThread("plain-thread", config, now)).toBe("a");
    expect(resolveCodexAccountForThread("file-thread", config, now)).toBe("a");

    updateAccountQuota("a", 95);
    updateAccountQuota("b", 5);
    const later = now + 1_000;

    // Control: without the evidence this is the ordinary over-threshold move (#584).
    expect(resolveCodexAccountForThreadDetailed("plain-thread", config, later))
      .toMatchObject({ status: "selected", accountId: "b" });
    expect(resolveCodexAccountForThreadDetailed(
      "file-thread",
      config,
      later,
      undefined,
      { retainAccountForUploadedFiles: true },
    )).toMatchObject({ status: "selected", accountId: "a" });
  });

  /**
   * The negative case. Retention covers the VOLUNTARY move only: it must never wedge a
   * conversation on an account that cannot serve it, because the issuing account can always
   * become exhausted and the #4710 refusal is the correct answer in that corner rather than a
   * pin that keeps sending at a dead account.
   */
  test("uploaded-file retention still yields to genuine exhaustion", () => {
    const config = makeConfig({ pool: { cacheAffinity: false } });
    const now = 1_800_000_000_000;
    updateAccountQuota("a", 10);
    updateAccountQuota("b", 10);
    expect(resolveCodexAccountForThread("file-thread", config, now)).toBe("a");

    updateAccountQuota("a", 100);
    updateAccountQuota("b", 5);
    expect(resolveCodexAccountForThreadDetailed(
      "file-thread",
      config,
      now + 1_000,
      undefined,
      { retainAccountForUploadedFiles: true },
    )).toMatchObject({ status: "selected", accountId: "b" });
  });

  /**
   * On the default configuration the retention is already implied by `pool.cacheAffinity`, so
   * the evidence must be inert rather than a second, differently-shaped rule. This is the
   * happy-path claim: an install that never attaches a file and an install that does resolve
   * identically.
   */
  test("uploaded-file retention changes nothing under the default cache affinity", () => {
    const config = makeConfig();
    const now = 1_800_000_000_000;
    updateAccountQuota("a", 10);
    updateAccountQuota("b", 10);
    expect(resolveCodexAccountForThread("plain-thread", config, now)).toBe("a");
    expect(resolveCodexAccountForThread("file-thread", config, now)).toBe("a");

    updateAccountQuota("a", 95);
    updateAccountQuota("b", 5);
    const later = now + CODEX_THREAD_AFFINITY_REEVAL_INTERVAL_MS + 1;

    expect(resolveCodexAccountForThreadDetailed("plain-thread", config, later))
      .toMatchObject({ status: "selected", accountId: "a" });
    expect(resolveCodexAccountForThreadDetailed(
      "file-thread",
      config,
      later,
      undefined,
      { retainAccountForUploadedFiles: true },
    )).toMatchObject({ status: "selected", accountId: "a" });
  });
});
