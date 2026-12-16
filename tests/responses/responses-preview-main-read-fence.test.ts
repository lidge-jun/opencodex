import { clearAccountNeedsReauth, markAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { reconcileMainCodexAccountRuntimeState, resetMainCodexAccountIdentityTrackingForTests } from "../../src/codex/account-lifecycle";
import { recordObservedCodexModelDenial } from "../../src/codex/observed-model-denials";
import {
  resolveCodexAuthContext,
  type CodexAuthContext,
} from "../../src/codex/auth-context";
import { getMainAccountToken, MAIN_CODEX_ACCOUNT_ID } from "../../src/codex/main-account";
import { clearMainAccountInfoCache } from "../../src/codex/main-account-cache";
import {
  resetCodexModelEntitlementCacheForTests,
  seedCodexModelEntitlementsForTests,
} from "../../src/codex/model-entitlements";
import {
  blockNativeMainRecovery,
  completeNativeMainRecovery,
  nativeMainStartupGateSnapshot,
} from "../../src/codex/native-profile-startup";
import { clearAccountQuota } from "../../src/codex/quota";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import {
  noteSubagentModelFailure,
  resetSubagentModelFallbackStateForTests,
  setSubagentQuotaPrimeForTests,
} from "../../src/codex/subagent-model-fallback";
import { clearComboTargetCooldowns } from "../../src/combos/failover";
import { clearComboSelectionState } from "../../src/combos/resolve";
import {
  clearResponseStateForTests,
  clearResponseStateMemoryForTests,
} from "../../src/responses/state";
import { handleResponses } from "../../src/server/responses";
import { resetAgentTaskRecoveryState } from "../../src/server/responses/agent-task-recovery";
import type { ActiveTurnLease } from "../../src/server/lifecycle";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig } from "../../src/types";
import {
  codexHeaders,
  encryptedInput,
  fakeChatGptJwt,
  recoverySse,
} from "../helpers/agent-task-recovery";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

/**
 * Request preview predicts final authentication, so both decisions must fence the physical native
 * main credential on the same three facts: caller ownership, retained recovery, and a draining
 * selector. The historical ownership omission was especially dangerous: a `thread_spawn` with a
 * forwardable caller bearer let preview open `auth.json` while final authentication correctly
 * treated that file as belonging to a different credential domain.
 *
 * The denial cache is the behavioral oracle here. A cached native-main denial validates the
 * physical token before it can influence account scoring; excluding main skips that validation
 * before the file is opened. The fence cases therefore reach the real preview/final path and
 * observe `auth.json` reads rather than the spelling of the fence expression.
 */

const NOW = 1_800_000_000_000;
const PREFERRED_MODEL = "gpt-5.6-sol";
const FALLBACK_MODEL = "xai/grok-4.5";
const POOL_ACCESS_TOKEN = fakeChatGptJwt("pool-account", {
  exp: Math.floor((NOW + 24 * 60 * 60_000) / 1_000),
});
const originalFetch = globalThis.fetch;
const originalNow = Date.now;

let testDir = "";
let previousOpenCodexHome: string | undefined;
let previousCodexHome: string | undefined;
let authJsonReads = 0;
let authJsonReadStacks: string[] = [];
let readSpy: ReturnType<typeof spyOn> | undefined;
let blockedHomeId: string | null = null;

function providerConfig(overrides: Partial<OcxConfig> = {}): OcxConfig {
  return {
    port: 0,
    defaultProvider: "openai",
    activeCodexAccountId: "pool-a",
    autoSwitchThreshold: 0,
    subagentModelFallback: [FALLBACK_MODEL],
    providers: {
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        codexAccountMode: "pool",
      },
      xai: {
        adapter: "openai-chat",
        baseUrl: "https://api.x.ai/v1",
        authMode: "key",
        apiKey: "xai-test",
      },
    },
    codexAccounts: [
      { id: MAIN_CODEX_ACCOUNT_ID, email: "main@example.test", isMain: true },
      { id: "pool-a", email: "pool@example.test", isMain: false, chatgptAccountId: "pool-account" },
    ],
    ...overrides,
  } as OcxConfig;
}

function installCredentials(): void {
  writeFileSync(join(testDir, "auth.json"), JSON.stringify({
    tokens: {
      access_token: "physical-main-token",
      refresh_token: "physical-main-refresh",
      account_id: "physical-main-account",
    },
  }));
  saveCodexAccountCredential("pool-a", {
    accessToken: POOL_ACCESS_TOKEN,
    refreshToken: "pool-refresh-token",
    expiresAt: NOW + 24 * 60 * 60_000,
    chatgptAccountId: "pool-account",
  });
}

function seedMainDenial(): void {
  seedCodexModelEntitlementsForTests(
    MAIN_CODEX_ACCOUNT_ID,
    [],
    NOW,
    "0.146.0",
    "main:physical-main-account",
  );
}

function calibrateMainReadCounter(): void {
  expect(getMainAccountToken()).toEqual({
    accessToken: "physical-main-token",
    chatgptAccountId: "physical-main-account",
  });
  expect(authJsonReads).toBeGreaterThan(0);
  resetMainReadObservations();
}

function resetMainReadObservations(): void {
  authJsonReads = 0;
  authJsonReadStacks = [];
}

/**
 * Selects the exact observable whose exclusion would regress if either request-prepare fence
 * dropped ownership: the denial-cache credential validator, not the pool-liveness probe.
 *
 * Pool selection used to ask whether native main is live on this path too -- once for the direct
 * preview and once when fallback re-entered it through the callback -- and those reads travelled
 * through `isMainAccountCredentialUsable` instead. #4850 closed them, so the unfiltered counter
 * is now assertable on its own and the test below this one does exactly that. This narrower
 * filter stays because it names one specific validator rather than a total, and a total cannot
 * say which fence failed. Every stack is kept for diagnostics either way.
 */
function denialCacheMainReadStacks(): string[] {
  return authJsonReadStacks.filter(stack =>
    stack.replaceAll("\\", "/").includes("/src/codex/model-entitlements.ts"));
}

function completedResponses(model = PREFERRED_MODEL): Response {
  return Response.json({
    id: "resp_main_read_fence",
    object: "response",
    status: "completed",
    model,
    output: [],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  });
}

/** Canonical ChatGPT always answers the adapter-forced upstream stream with SSE. */
function completedCanonicalSse(model = PREFERRED_MODEL): Response {
  const response = {
    id: "resp_main_read_fence",
    object: "response",
    status: "completed",
    model,
    output: [],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  };
  return new Response(`data: ${JSON.stringify({ type: "response.completed", response })}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

function readableInput(): unknown[] {
  return [{
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: "keep the main credential fenced" }],
  }];
}

async function postSpawn(
  config: OcxConfig,
  options: Parameters<typeof handleResponses>[3] = {},
  headers: HeadersInit = codexHeaders("caller-account"),
  input: unknown[] = readableInput(),
  model = PREFERRED_MODEL,
  logCtx: RequestLogContext = { model: "", provider: "" },
): Promise<Response> {
  const requestHeaders = new Headers(headers);
  requestHeaders.set("content-type", "application/json");
  requestHeaders.set("x-openai-subagent", "collab_spawn");
  // Acquire on this case's installed home so direct dispatch can open the shared spend journal.
  const releaseSpendHome = acquireOwnedSpendHome();
  try {
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: requestHeaders,
      body: JSON.stringify({ model, input, stream: false }),
    }), config, logCtx, options);
    // handleResponses owns its translator budget through the returned body lifecycle. Draining the
    // body also lets completed Responses schedule their state write before afterEach cancels it.
    await response.arrayBuffer();
    return response;
  } finally {
    // Release before afterEach removes this home to prevent Windows removal failures.
    releaseSpendHome();
  }
}

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), "ocx-preview-main-fence-"));
  previousOpenCodexHome = process.env.OPENCODEX_HOME;
  previousCodexHome = process.env.CODEX_HOME;
  process.env.OPENCODEX_HOME = testDir;
  process.env.CODEX_HOME = testDir;
  Date.now = () => NOW;
  clearAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
  clearThreadAccountMap();
  clearCodexUpstreamHealth();
  clearAccountQuota();
  clearMainAccountInfoCache();
  resetMainCodexAccountIdentityTrackingForTests();
  clearComboSelectionState();
  clearComboTargetCooldowns();
  clearResponseStateMemoryForTests();
  resetSubagentModelFallbackStateForTests();
  resetCodexModelEntitlementCacheForTests();
  resetAgentTaskRecoveryState();
  installCredentials();

  const originalReadFileSync = fs.readFileSync as (...args: unknown[]) => unknown;
  readSpy = spyOn(fs, "readFileSync");
  readSpy.mockImplementation(((...args: unknown[]) => {
    const target = args[0];
    if (typeof target === "string" && target.endsWith("auth.json")) {
      authJsonReads += 1;
      authJsonReadStacks.push(new Error("auth.json read").stack ?? "stack unavailable");
    }
    return originalReadFileSync(...args);
  }) as unknown as typeof fs.readFileSync);
  resetMainReadObservations();
  blockedHomeId = null;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  Date.now = originalNow;
  readSpy?.mockRestore();
  readSpy = undefined;
  if (blockedHomeId !== null) completeNativeMainRecovery(blockedHomeId);
  blockedHomeId = null;
  clearAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
  clearThreadAccountMap();
  clearCodexUpstreamHealth();
  clearAccountQuota();
  clearMainAccountInfoCache();
  resetMainCodexAccountIdentityTrackingForTests();
  clearComboSelectionState();
  clearComboTargetCooldowns();
  clearResponseStateForTests();
  resetSubagentModelFallbackStateForTests();
  resetCodexModelEntitlementCacheForTests();
  resetAgentTaskRecoveryState();
  if (previousOpenCodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousOpenCodexHome;
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  removeTreeWithRetry(testDir);
  testDir = "";
  resetMainReadObservations();
});

describe("preview and final authentication agree on the native-main read fence", () => {
  test("an external main identity switch retires refusal evidence before preview", async () => {
    const routing = await import("../../src/codex/routing");
    const config = providerConfig({ activeCodexAccountId: MAIN_CODEX_ACCOUNT_ID });
    setSubagentQuotaPrimeForTests(async () => {});
    reconcileMainCodexAccountRuntimeState();
    recordObservedCodexModelDenial(MAIN_CODEX_ACCOUNT_ID, PREFERRED_MODEL, undefined);
    writeFileSync(join(testDir, "auth.json"), JSON.stringify({ tokens: {
      access_token: "new-main-token", refresh_token: "new-main-refresh", account_id: "new-main-account",
    } }));
    const observed: Array<string | null> = [];
    const original = routing.previewCodexAccountForRequest;
    const preview = spyOn(routing, "previewCodexAccountForRequest").mockImplementation((...args) => {
      const selected = original(...args); observed.push(selected); return selected;
    });
    globalThis.fetch = (async () => completedCanonicalSse()) as typeof fetch;
    let finalAuth: CodexAuthContext | undefined;
    try {
      const response = await postSpawn(config, { onCodexAuthContextResolved: context => { finalAuth = context; } }, new Headers());
      expect(response.status).toBe(200);
      expect(observed[0]).toBe(MAIN_CODEX_ACCOUNT_ID);
      expect(finalAuth).toMatchObject({ kind: "main-pool", accountId: MAIN_CODEX_ACCOUNT_ID });
    } finally { preview.mockRestore(); }
  });

  test("final authentication validates request ownership against the bearer before fencing main", async () => {
    seedMainDenial();
    calibrateMainReadCounter();
    const config = providerConfig();

    const owned = await resolveCodexAuthContext(codexHeaders("caller-account"), config, "pool", {
      requestScopedMainCredential: true,
      modelId: PREFERRED_MODEL,
      // This unit observes auth fencing, not the detached quota-prime worker. Without the seam,
      // the unowned control below can keep reading into the next case after its assertion ends.
      primeCodexPoolQuotas: async () => {},
    });
    expect(owned).toMatchObject({ kind: "pool", accountId: "pool-a" });
    expect(authJsonReads).toBe(0);

    // The option is only a claim by the caller. Without the bearer final auth must reject that
    // claim, leave the ownership fence open, and perform the ordinary physical-main reads.
    await resolveCodexAuthContext(new Headers(), config, "pool", {
      requestScopedMainCredential: true,
      modelId: PREFERRED_MODEL,
      primeCodexPoolQuotas: async () => {},
    });
    expect(authJsonReads).toBeGreaterThan(0);
  });

  test("the initial preview excludes physical main from denial-cache credential validation", async () => {
    seedMainDenial();
    calibrateMainReadCounter();
    const upstreamAuth: Array<string | null> = [];
    globalThis.fetch = (async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/responses")) {
        upstreamAuth.push(new Headers(init?.headers).get("authorization"));
      }
      return completedCanonicalSse();
    }) as typeof fetch;

    const response = await postSpawn(providerConfig());

    expect(response.status).toBe(200);
    expect(upstreamAuth).toEqual([`Bearer ${POOL_ACCESS_TOKEN}`]);
    expect(denialCacheMainReadStacks()).toEqual([]);
  });

  /**
   * #4850. Pool eligibility was the last part of request preview outside the fence: with no
   * `isMainAccountTokenLive` in the preview options, `codexAccountUnusableReason` fell through to
   * `isMainAccountCredentialUsable()` and opened the physical file, twice per spawn because
   * subagent fallback re-enters the preview through its callback.
   *
   * Asserted on the unfiltered counter on purpose. "The right credential was eventually sent"
   * was already true while the defect existed -- final authentication never selected physical
   * main here -- so only a read count can distinguish a closed fence from a lucky outcome. The
   * stacks are asserted rather than the number so a failure names the caller that reopened it.
   */
  test.each([false, true])("caller-owned preview reads no physical main credential through pool eligibility (ordinary reauth=%s)", async ordinaryReauth => {
    seedMainDenial();
    if (ordinaryReauth) markAccountNeedsReauth(MAIN_CODEX_ACCOUNT_ID);
    calibrateMainReadCounter();
    const upstreamAuth: Array<string | null> = [];
    globalThis.fetch = (async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/responses")) {
        upstreamAuth.push(new Headers(init?.headers).get("authorization"));
      }
      return completedCanonicalSse();
    }) as typeof fetch;

    const response = await postSpawn(providerConfig());

    expect(response.status).toBe(200);
    expect(upstreamAuth).toEqual([`Bearer ${POOL_ACCESS_TOKEN}`]);
    expect(authJsonReadStacks).toEqual([]);
    expect(authJsonReads).toBe(0);
  });

  test("the initial preview also fences main for recovery blocking and selector drain", async () => {
    seedMainDenial();
    calibrateMainReadCounter();
    globalThis.fetch = (async () => completedCanonicalSse()) as typeof fetch;

    const snapshot = nativeMainStartupGateSnapshot();
    blockedHomeId = snapshot.homeId ?? testDir;
    expect(blockNativeMainRecovery(blockedHomeId)).toBe(true);
    const blockedResponse = await postSpawn(providerConfig(), {}, new Headers());
    expect(blockedResponse.status).toBe(200);
    expect(authJsonReads).toBe(0);
    expect(completeNativeMainRecovery(blockedHomeId)).toBe(true);
    blockedHomeId = null;

    let selectionStarts = 0;
    const turnAdmissionLease = {
      release() {},
      beginCodexAccountSelection() {
        selectionStarts += 1;
        return {
          mainProfileDraining: true,
          claimMainProfile: () => false,
          release() {},
        };
      },
    } satisfies Pick<ActiveTurnLease, "release" | "beginCodexAccountSelection">;
    resetMainReadObservations();
    await postSpawn(providerConfig(), { turnAdmissionLease }, new Headers());
    expect(selectionStarts).toBeGreaterThan(0);
    expect(authJsonReads).toBe(0);
  });

  /**
   * A bare preferred native model can reach the request-prepare recovery re-preview only after
   * routing has already chosen a noncanonical provider, but bare native ids are reserved to the
   * canonical OpenAI provider. Combo recovery is the reachable response-driven boundary: the
   * canonical target rejects, recovery decrypts once, and only then may the routed target run.
   */
  test("response-triggered encrypted recovery replays plaintext without post-recovery main reads", async () => {
    calibrateMainReadCounter();
    const config = providerConfig({
      defaultProvider: "openai",
      agentTaskRecovery: { enabled: true },
      providers: {
        openai: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
          codexAccountMode: "direct",
        },
        backup: {
          adapter: "openai-responses",
          baseUrl: "https://backup.example/v1",
          authMode: "key",
          apiKey: "backup-test-key",
        },
      },
      combos: {
        recovery: {
          strategy: "failover",
          targets: [
            { provider: "openai", model: PREFERRED_MODEL },
            { provider: "backup", model: "m2" },
          ],
        },
      },
    });
    let recoveryCalls = 0;
    const backupBodies: string[] = [];
    globalThis.fetch = (async (input, init) => {
      const body = typeof init?.body === "string" ? init.body : "";
      if (body.includes("capture_assignment")) {
        recoveryCalls += 1;
        // The canonical target has already failed. Reads after this response belong only to the
        // recovered routed replay, so the observation cannot be satisfied by pre-recovery work.
        resetMainReadObservations();
        return new Response(recoverySse("Use the recovered assignment."), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === "backup.example") {
        backupBodies.push(body);
        return completedResponses("m2");
      }
      // The canonical target is the only target allowed to receive unreadable ciphertext. Its
      // response forces the combo owner to recover the assignment before backup becomes eligible.
      return Response.json({ error: { message: "caller credential rejected" } }, { status: 401 });
    }) as typeof fetch;

    const response = await postSpawn(
      config,
      {},
      codexHeaders("caller-account"),
      encryptedInput(),
      "combo/recovery",
    );

    expect(response.status).toBe(200);
    expect(recoveryCalls).toBe(1);
    expect(backupBodies).toHaveLength(1);
    expect(backupBodies[0]).toContain("Use the recovered assignment.");
    expect(authJsonReads).toBe(0);
  });

  /**
   * #5019. Ownership used to leave main out of the comparison entirely: the synthetic liveness
   * answered with the manual-pin predicate, so an UNPINNED request scored main
   * `main_credential_unavailable`, `getEligiblePoolAccounts` never listed it, and main served only
   * as the fallback after every stored account had failed. With one stored sibling that degraded
   * the pool to "stored account until it cannot serve, then main".
   *
   * Main is now an ordinary candidate, and the physical file stays deleted for the whole request.
   * That is the fence assertion: any path that still needed `auth.json` would take an ENOENT here
   * rather than a quiet fallback, so a 200 served on the caller's own bearer is the proof.
   *
   * The recorded failure belongs to `pool-a`, which is the discriminator: a preview that scored
   * `pool-a` would see it and rewrite the model to the XAI fallback. Leaving the model alone is
   * only possible if preview scored main, which is what final authentication then does.
   *
   * This does not turn on `nativeMainSelectionOnly`. That flag is still derived from the drain
   * alone, and the request below never claims the physical profile.
   */
  test("ownership makes main an ordinary candidate, served from the caller's bearer (#5019)", async () => {
    seedMainDenial();
    calibrateMainReadCounter();
    unlinkSync(join(testDir, "auth.json"));
    const config = providerConfig({ activeCodexAccountId: MAIN_CODEX_ACCOUNT_ID });
    noteSubagentModelFailure(PREFERRED_MODEL, "429", config, "pool-a", NOW);
    const upstreamUrls: string[] = [];
    const upstreamBodies: string[] = [];
    const upstreamAuth: Array<string | null> = [];
    globalThis.fetch = (async (input, init) => {
      upstreamUrls.push(String(input));
      upstreamBodies.push(typeof init?.body === "string" ? init.body : "");
      upstreamAuth.push(new Headers(init?.headers).get("authorization"));
      return completedCanonicalSse();
    }) as typeof fetch;
    let finalAuth: CodexAuthContext | undefined;
    const logCtx: RequestLogContext = { model: "", provider: "" };

    const response = await postSpawn(
      config,
      { onCodexAuthContextResolved: context => { finalAuth = context; } },
      codexHeaders("caller-account"),
      readableInput(),
      PREFERRED_MODEL,
      logCtx,
    );

    expect(response.status).toBe(200);
    expect(finalAuth).toMatchObject({ kind: "main", accountId: null });
    expect(upstreamUrls).toHaveLength(1);
    expect(upstreamUrls[0]).toContain("chatgpt.com/backend-api/codex");
    expect(upstreamBodies[0]).toContain(`"model":"${PREFERRED_MODEL}"`);
    expect((logCtx as unknown as Record<string, unknown>).subagentModelFallbackTo).toBeUndefined();
    // The caller's own bearer is what main is served from. Neither stored credential may appear,
    // and the denial-cache validator -- the one read this file exists to fence -- never ran.
    expect(upstreamAuth[0]).not.toBe(`Bearer ${POOL_ACCESS_TOKEN}`);
    expect(upstreamAuth[0]).not.toBe("Bearer physical-main-token");
    expect(denialCacheMainReadStacks()).toEqual([]);
  });

  /**
   * The other direction of the same change, and the reason it is a behavior change rather than a
   * widening. Main now serves this request, so main's own recorded failure is the one subagent
   * fallback must react to. Before #5019 this failure was invisible to routing, because main was
   * never scored in the first place.
   */
  test("a recorded main failure reaches subagent fallback once main serves the request (#5019)", async () => {
    seedMainDenial();
    calibrateMainReadCounter();
    unlinkSync(join(testDir, "auth.json"));
    const config = providerConfig({ activeCodexAccountId: MAIN_CODEX_ACCOUNT_ID });
    noteSubagentModelFailure(PREFERRED_MODEL, "429", config, MAIN_CODEX_ACCOUNT_ID, NOW);
    globalThis.fetch = (async () => completedResponses(FALLBACK_MODEL)) as typeof fetch;
    const logCtx: RequestLogContext = { model: "", provider: "" };

    const response = await postSpawn(
      config,
      {},
      codexHeaders("caller-account"),
      readableInput(),
      PREFERRED_MODEL,
      logCtx,
    );

    expect(response.status).toBe(200);
    expect((logCtx as unknown as Record<string, unknown>).subagentModelFallbackTo).toBe(FALLBACK_MODEL);
  });

  /**
   * The other half of #4850, and the reason the seam is scoped to
   * `previewRequestScopedMainCredential` instead of being applied to every preview. A fix that
   * made main read-free for everyone would satisfy the zero-read assertion above and quietly
   * change ordinary routing: this request brought no credential of its own, so probing physical
   * main liveness is exactly what its preview is supposed to do.
   */
  test("a preview that owns no credential still probes physical main liveness", async () => {
    seedMainDenial();
    calibrateMainReadCounter();
    globalThis.fetch = (async () => completedCanonicalSse()) as typeof fetch;

    const response = await postSpawn(providerConfig(), {}, new Headers());

    expect(response.status).toBe(200);
    expect(authJsonReads).toBeGreaterThan(0);
  });

  /**
   * The synthetic liveness #4850 installs is final authentication's own value rather than a
   * constant, and this is the case that tells the two apart. Under an effective manual main pin
   * (#3166) the request really is served by its own main credential, so preview has to keep
   * scoring main eligible; a preview-only `false` would move it to the pool and diverge from the
   * resolution this preview exists to predict.
   *
   * The recorded failure is the discriminator. It belongs to `pool-a`, so a preview that scored
   * `pool-a` would see it and rewrite the model to the XAI fallback. Leaving the model alone is
   * only possible if preview scored main.
   *
   * No read assertion here. The pin path does reach the physical credential elsewhere in the
   * request, and pretending otherwise would assert something this change never claimed: the
   * guarantee under test is that preview and final authentication agree on the pin, which the
   * context and the untouched model together establish.
   */
  test("an effective main pin keeps a caller-owned request on main (#3166)", async () => {
    calibrateMainReadCounter();
    const config = providerConfig({
      activeCodexAccountId: MAIN_CODEX_ACCOUNT_ID,
      activeCodexAccountPinned: MAIN_CODEX_ACCOUNT_ID,
    });
    noteSubagentModelFailure(PREFERRED_MODEL, "429", config, "pool-a", NOW);
    const upstreamAuth: Array<string | null> = [];
    const upstreamBodies: string[] = [];
    globalThis.fetch = (async (_input, init) => {
      upstreamAuth.push(new Headers(init?.headers).get("authorization"));
      upstreamBodies.push(typeof init?.body === "string" ? init.body : "");
      return completedCanonicalSse();
    }) as typeof fetch;
    let finalAuth: CodexAuthContext | undefined;
    const logCtx: RequestLogContext = { model: "", provider: "" };

    const response = await postSpawn(
      config,
      { onCodexAuthContextResolved: context => { finalAuth = context; } },
      codexHeaders("caller-account"),
      readableInput(),
      PREFERRED_MODEL,
      logCtx,
    );

    expect(response.status).toBe(200);
    expect(finalAuth).toMatchObject({ kind: "main", accountId: null });
    expect(upstreamBodies[0]).toContain(`"model":"${PREFERRED_MODEL}"`);
    expect((logCtx as unknown as Record<string, unknown>).subagentModelFallbackTo).toBeUndefined();
    // The caller's own bearer is forwarded. Neither stored credential may appear.
    expect(upstreamAuth[0]).not.toBe(`Bearer ${POOL_ACCESS_TOKEN}`);
    expect(upstreamAuth[0]).not.toBe("Bearer physical-main-token");
  });
});

test("subagent preview evaluates affinity separately for Reserve candidates", async () => {
  const routing = await import("../../src/codex/routing");
  const auth = await import("../../src/codex/auth-context");
  const { bindThreadAffinity } = await import("../../src/codex/routing/thread-affinity");
  const config = providerConfig({ codexDesktopAuthless: true, codexPool: { requestOwnedAffinity: true }, subagentModelFallback: ["gpt-reserve", "gpt-5.5"] });
  const headers = codexHeaders("caller-account", { "session-id": "preview-session", "thread-id": "preview-thread" });
  config.pausedCodexAccountIds = [MAIN_CODEX_ACCOUNT_ID];
  const authOptions = { requestScopedMainCredential: true, modelId: PREFERRED_MODEL, primeCodexPoolQuotas: async () => {} };
  const first = await auth.resolveCodexAuthContext(headers, config, "pool", authOptions);
  const second = await auth.resolveCodexAuthContext(headers, config, "pool", authOptions);
  expect(first.affinityDecision?.move).toBe("new_bind");
  expect(second.affinityDecision?.move).toBe("reused");
  const key = first.affinityKey!;
  expect(key).toBe(auth.codexRequestAffinityKey(headers, config, config, { requestScopedMainCredential: true }));
  config.pausedCodexAccountIds = [];
  bindThreadAffinity(key, "pool-a", NOW, "reserve");
  noteSubagentModelFailure(PREFERRED_MODEL, "429", config, "pool-a", NOW);
  noteSubagentModelFailure("gpt-reserve", "429", config, MAIN_CODEX_ACCOUNT_ID, NOW);
  noteSubagentModelFailure("gpt-reserve", "429", config, "pool-a", NOW);
  const observed: Array<{ model: string | undefined; key: string | null; account: string | null }> = [];
  const original = routing.previewCodexAccountForRequest;
  const spy = spyOn(routing, "previewCodexAccountForRequest").mockImplementation((thread, cfg, now, scope, opts, model, lineage) => {
    const account = original(thread, cfg, now, scope, opts, model, lineage);
    observed.push({ model, key: thread, account });
    return account;
  });
  globalThis.fetch = (async () => completedCanonicalSse()) as typeof fetch;
  try {
    const logCtx: RequestLogContext = { model: "", provider: "" };
    const response = await postSpawn(config, { admission: { kind: "loopback", source: "loopback" } }, headers, readableInput(), PREFERRED_MODEL, logCtx);
    expect(response.status).toBe(200);
    expect(observed.some(row => row.model === "gpt-reserve" && row.key === null)).toBe(true);
    expect(observed.some(row => row.model === "gpt-5.5" && row.key === key && row.account === "pool-a")).toBe(true);
    expect((logCtx as unknown as Record<string, unknown>).subagentModelFallbackTo).toBe("gpt-5.5");
  } finally { spy.mockRestore(); }
});

test("recovery preview reads the recovered ownership key and lineage", async () => {
  const routing = await import("../../src/codex/routing");
  const auth = await import("../../src/codex/auth-context");
  const coreAuth = await import("../../src/server/responses/core-auth");
  const { recordCodexThreadLineage, clearCodexThreadLineageForTests } = await import("../../src/codex/lineage");
  const { bindThreadAffinity } = await import("../../src/codex/routing/thread-affinity");
  const config = providerConfig({ defaultProvider: "xai", agentTaskRecovery: { enabled: true }, codexPool: { requestOwnedAffinity: true }, subagentModelFallback: ["gpt-5.5"] });
  const headers = codexHeaders("caller-account", { "session-id": "recovery-session", "thread-id": "recovery-thread" });
  clearCodexThreadLineageForTests();
  config.pausedCodexAccountIds = [MAIN_CODEX_ACCOUNT_ID];
  const authOptions = { requestScopedMainCredential: true, modelId: "gpt-5.5", primeCodexPoolQuotas: async () => {} };
  const first = await auth.resolveCodexAuthContext(headers, config, "pool", authOptions);
  const second = await auth.resolveCodexAuthContext(headers, config, "pool", authOptions);
  expect(first.affinityDecision?.move).toBe("new_bind");
  expect(second.affinityDecision?.move).toBe("reused");
  const ownedKey = first.affinityKey!;
  config.pausedCodexAccountIds = [];
  const lineage = recordCodexThreadLineage(headers)!;
  const rawKey = auth.codexPoolAffinityKey(headers)!;
  bindThreadAffinity(rawKey, MAIN_CODEX_ACCOUNT_ID, NOW, "shared");
  noteSubagentModelFailure("gpt-5.5", "429", config, MAIN_CODEX_ACCOUNT_ID, NOW);
  noteSubagentModelFailure("gpt-5.5", "429", config, "pool-a", NOW);
  let recovered = false;
  const observed: Array<{ key: string | null; model: string | undefined; lineage: unknown; account: string | null; recovered: boolean }> = [];
  const originalPreview = routing.previewCodexAccountForRequest;
  const preview = spyOn(routing, "previewCodexAccountForRequest").mockImplementation((key, cfg, now, scope, opts, model, hint) => {
    const account = originalPreview(key, cfg, now, scope, opts, model, hint);
    observed.push({ key, model, lineage: hint, account, recovered });
    return account;
  });
  // The request-level harness cannot naturally reroute from a readable canonical candidate to a
  // recovery-required provider: ciphertext restricts the first fallback pass to trusted routes.
  // Switch the credential-domain result at the recovery boundary to exercise the real closure
  // with the headers and ownership that a reroute would provide.
  const originalDomainHeaders = coreAuth.codexRouteCredentialDomainHeaders;
  const domainHeaders = spyOn(coreAuth, "codexRouteCredentialDomainHeaders").mockImplementation((...args) => recovered ? new Headers(headers) : originalDomainHeaders(...args));
  const originalOwnership = coreAuth.codexRouteCredentialOwnership;
  const ownershipCalls: Array<{ recovered: boolean; hasAuth: boolean }> = [];
  const ownership = spyOn(coreAuth, "codexRouteCredentialOwnership").mockImplementation((...args) => { ownershipCalls.push({ recovered, hasAuth: args[0].has("authorization") }); return { ...originalOwnership(...args), requestScopedMainCredential: recovered }; });
  globalThis.fetch = (async (input, init) => {
    if (typeof init?.body === "string" && init.body.includes("capture_assignment")) {
      recovered = true;
      resetSubagentModelFallbackStateForTests();
      noteSubagentModelFailure("xai/grok-4.5", "429", config, null, NOW);
      return new Response(recoverySse("Recovered assignment"), { headers: { "content-type": "text/event-stream" } });
    }
    const url = new URL(input instanceof Request ? input.url : String(input));
    return url.hostname === "chatgpt.com" ? completedCanonicalSse() : completedResponses(FALLBACK_MODEL);
  }) as typeof fetch;
  try {
    const logCtx: RequestLogContext = { model: "", provider: "" };
    const response = await postSpawn(config, {}, headers, encryptedInput(), "xai/grok-4.5", logCtx);
    expect(response.status).toBe(200);
    expect(recovered).toBe(true);
    expect(observed.some(row => !row.recovered && row.key === rawKey && row.lineage !== undefined && row.account === MAIN_CODEX_ACCOUNT_ID)).toBe(true);
    expect(ownershipCalls).toContainEqual({ recovered: true, hasAuth: true });
    expect(observed.filter(row => row.recovered).map(row => ({ model: row.model, owned: row.key === ownedKey, raw: row.key === rawKey, hasLineage: row.lineage !== undefined, account: row.account }))).toContainEqual({ model: "gpt-5.5", owned: true, raw: false, hasLineage: false, account: "pool-a" });
    expect((logCtx as unknown as Record<string, unknown>).subagentModelFallbackTo).toBe("gpt-5.5");
    expect(lineage.conversationKey).toBe(rawKey);
  } finally { preview.mockRestore(); ownership.mockRestore(); domainHeaders.mockRestore(); clearCodexThreadLineageForTests(); }
});
