/**
 * Shadow calls that follow their conversation's provider (#9096).
 *
 * An intercepted helper call goes to the helper model mapped to the provider the
 * last ordinary turn of the same conversation was routed to. An unknown conversation, an unmapped provider, an
 * unavailable mapped model or an unset map keep the fixed `shadowCallIntercept.model` target.
 * Every row stops at routing; nothing is sent upstream.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWithRequestPeer } from "../../src/lib/request-peer-scope";
import { handleManagementAPI } from "../../src/server/management-api";
import { dropProviderShadowFollowTargets, rewriteProviderReferences } from "../../src/providers/provider-id-rewrite";
import { prepareResponsesRequest } from "../../src/server/responses/request-prepare";
import type { HandleResponsesOptions } from "../../src/server/responses/core-options";
import {
  bridgedConversationScope,
  captureShadowConversation,
  followedShadowCallTarget,
  localShadowFollowScope,
  refreshConversationProvider,
  rememberConversationProvider,
  resolveConversationRoutingContext,
  resetShadowFollowConversationForTests,
  shadowCallTargetModel,
  SHADOW_FOLLOW_CONVERSATION_MAX_ENTRIES,
  SHADOW_FOLLOW_CONVERSATION_ROUTE_REASON,
} from "../../src/server/responses/shadow-follow-conversation";
import { routeModel } from "../../src/router";
import { readFileSync } from "node:fs";
import { repoPath } from "../helpers/repo-root";
import {
  noteSubagentModelFailure,
  resetSubagentModelFallbackStateForTests,
} from "../../src/codex/subagent-model-fallback";
import { resetAgentTaskRecoveryState } from "../../src/server/responses/agent-task-recovery";
import {
  codexHeaders,
  encryptedInput,
  originalFetch,
  post,
  providerResponse,
  recoverySse,
  routedConfig,
} from "../helpers/agent-task-recovery";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig } from "../../src/types";
import { catalogConvergenceFactory } from "../helpers/catalog-convergence";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

afterEach(() => resetShadowFollowConversationForTests());

const principal = "fixture-shadow-caller";
const fixtureAdmission = { kind: "configured", keyId: "shadow-fixture", source: "dedicated", contextPrincipalId: principal } as const;

function requestRecord(config: OcxConfig, headers: HeadersInit, caller = principal) {
  return captureShadowConversation(config, new Headers(headers), caller);
}

function followConfig(followConversation?: Record<string, string>): OcxConfig {
  const provider = (name: string) => ({
    adapter: "openai-chat", baseUrl: `https://${name}.example/v1`, authMode: "key", apiKey: `test-${name}-key`,
  });
  return {
    port: 0,
    defaultProvider: "xai",
    providers: { xai: provider("xai"), alt: provider("alt"), other: provider("other") },
    shadowCallIntercept: {
      enabled: true,
      model: "xai/grok-4.5",
      ...(followConversation ? { followConversation } : {}),
    },
  } as unknown as OcxConfig;
}

async function withTempHome<T>(run: () => Promise<T>): Promise<T> {
  const previousHome = process.env.OPENCODEX_HOME;
  const dir = mkdtempSync(join(tmpdir(), "ocx-shadow-follow-"));
  process.env.OPENCODEX_HOME = dir;
  try {
    return await run();
  } finally {
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    removeTreeWithRetry(dir);
  }
}

type FixtureCaller = Pick<HandleResponsesOptions, "admission" | "replayPrincipal" | "inboundTransport" | "shadowFollowLocalScope">;

/** The peer and transport decisions are synchronous; exercise them before routing starts any other work. */
function peerTurn(config: OcxConfig, caller: FixtureCaller) {
  const req = new Request("http://localhost/v1/responses", { headers: { "session-id": "fixture-session", "thread-id": "fixture-thread" } });
  return resolveConversationRoutingContext(req, config, caller).shadowConversation;
}

function peerTarget(config: OcxConfig, caller: FixtureCaller) {
  return shadowCallTargetModel(config, peerTurn(config, caller), model => routeModel(config, model));
}

/** Route one named request of conversation `thread` and report where it would go. */
async function route(config: OcxConfig, model: string, thread: string) {
  return withTempHome(async () => {
    const logCtx: RequestLogContext = { model: "", provider: "" };
    const prepared = await prepareResponsesRequest({
      req: new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json", "thread-id": thread, "session-id": `session-${thread}` },
        body: JSON.stringify({ model, input: "hi", stream: false }),
      }),
      config,
      logCtx,
      options: { admission: fixtureAdmission, translatorBudget: createTestTranslatorBudget() },
    }, { pendingHostAdmissionLease: null, authCtx: { kind: "main", accountId: null } } as never, {
      handleResponses: () => Promise.reject(new Error("unexpected recursion")),
      handleComboResponses: () => Promise.reject(new Error("unexpected combo dispatch")),
    });
    if (prepared instanceof Response) throw new Error(`expected a prepared request, got HTTP ${prepared.status}`);
    return {
      provider: prepared.route.providerName,
      model: prepared.route.modelId,
      reason: prepared.route.routeReason,
      rewrittenFrom: logCtx.shadowCallRewrittenFrom,
    };
  });
}

describe("shadow calls follow the conversation's provider (#9096)", () => {
  test("a helper call goes to the model mapped to the last ordinary turn's provider", async () => {
    const config = followConfig({ alt: "alt/alt-helper" });
    expect(await route(config, "alt/alt-main", "t1")).toMatchObject({ provider: "alt", model: "alt-main" });
    expect(await route(config, "gpt-6-luna", "t1"))
      .toEqual({ provider: "alt", model: "alt-helper", reason: SHADOW_FOLLOW_CONVERSATION_ROUTE_REASON, rewrittenFrom: "gpt-6-luna" });
  });

  test("the latest ordinary turn wins and helper calls do not move the record", async () => {
    const config = followConfig({ alt: "alt/alt-helper", other: "other/other-helper" });
    await route(config, "alt/alt-main", "t1");
    await route(config, "other/other-main", "t1");
    expect(await route(config, "gpt-6-luna", "t1")).toMatchObject({ provider: "other", model: "other-helper" });
    expect(await route(config, "gpt-6-luna", "t1")).toMatchObject({ provider: "other", model: "other-helper" });
  });

  test("named remote callers retain their own followed provider for the same conversation label", () => runWithRequestPeer({ local: false }, () => {
    const config = followConfig({ alt: "alt/alt-helper", other: "other/other-helper" });
    const callerA = { admission: fixtureAdmission };
    const callerB = { admission: { ...fixtureAdmission, contextPrincipalId: "fixture-b" } };
    rememberConversationProvider(peerTurn(config, callerA), "alt");
    rememberConversationProvider(peerTurn(config, callerB), "other");
    const forwardedA = { replayPrincipal: { clientPrincipalId: principal } };
    expect(peerTarget(config, forwardedA)).toBe("alt/alt-helper");
    expect(peerTarget(config, callerB)).toBe("other/other-helper");
  }));

  test("trusted local turns follow their provider; missing or empty replay ownership uses the fixed model", () => runWithRequestPeer({ local: true }, () => {
    const config = followConfig({ alt: "alt/alt-helper" });
    const local = { admission: { kind: "loopback", source: "loopback" } } as const;
    rememberConversationProvider(peerTurn(config, local), "alt");
    expect(peerTarget(config, local)).toBe("alt/alt-helper");
    expect(peerTarget(config, {})).toBe("xai/grok-4.5");
    const keyless = { ...local, replayPrincipal: { clientPrincipalId: undefined } };
    expect(peerTarget(config, keyless)).toBe("xai/grok-4.5");
  }));

  test("a WebSocket helper uses only the local scope captured at handshake", () => runWithRequestPeer({ local: true }, () => {
    const config = followConfig({ alt: "alt/alt-helper" });
    const admission = { kind: "loopback", source: "loopback" } as const;
    rememberConversationProvider(peerTurn(config, { admission }), "alt");
    const socket = { admission, inboundTransport: "websocket" } as const;
    const localScope = localShadowFollowScope(new Headers());
    expect(localScope).toBeDefined();
    expect(localShadowFollowScope(new Headers({ "x-opencodex-api-key": "unrecognized-fixture" }))).toBeUndefined();
    expect(peerTarget(config, socket)).toBe("xai/grok-4.5");
    expect(peerTarget(config, { ...socket, shadowFollowLocalScope: localScope })).toBe("alt/alt-helper");
  }));

  test("a local combo passes its captured scope to an explicitly keyless child", async () => withTempHome(async () => {
    const config = followConfig({ alt: "alt/alt-helper" });
    config.combos = { pair: { strategy: "failover", targets: [{ provider: "alt", model: "alt-main" }] } };
    const admission = { kind: "loopback", source: "loopback" } as const;
    // Register the budget's onTestFinished cleanup in the test context, before entering the peer scope.
    const translatorBudget = createTestTranslatorBudget();
    const req = new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", "session-id": "fixture-session", "thread-id": "fixture-thread" },
      body: JSON.stringify({ model: "combo/pair", input: "hi", stream: false }),
    });
    const response = await runWithRequestPeer({ local: true }, () => prepareResponsesRequest({
      req, config, logCtx: { model: "", provider: "" }, options: { admission, translatorBudget },
    }, { pendingHostAdmissionLease: null, authCtx: { kind: "main", accountId: null } } as never, {
      handleResponses: () => Promise.reject(new Error("unexpected recursion")),
      async handleComboResponses(_req, _body, combo, _config, _log, childOptions) {
        const expectedScope = localShadowFollowScope(req.headers);
        const child = { ...childOptions, replayPrincipal: { clientPrincipalId: undefined } };
        rememberConversationProvider(peerTurn(config, child), "alt");
        return Response.json({
          combo, captured: expectedScope !== undefined && childOptions.shadowFollowLocalScope === expectedScope,
          helperModel: peerTarget(config, { admission }),
        });
      },
    }));
    if (!(response instanceof Response)) throw new Error("expected an early combo dispatch");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ combo: "pair", captured: true, helperModel: "alt/alt-helper" });
  }));

  test("translated callers carry the original local or named scope alongside replay ownership", () => runWithRequestPeer({ local: true }, () => {
    const req = new Request("http://localhost/");
    const config = followConfig({ alt: "alt/alt-helper" });
    const local = { kind: "loopback", source: "loopback" } as const;
    expect(bridgedConversationScope(req, config, local)).toEqual({
      replayPrincipal: { clientPrincipalId: undefined }, shadowFollowLocalScope: localShadowFollowScope(req.headers),
    });
    expect(bridgedConversationScope(req, config, fixtureAdmission)).toEqual({ replayPrincipal: { clientPrincipalId: principal } });
    expect(bridgedConversationScope(req, config)).toEqual({ replayPrincipal: { clientPrincipalId: undefined } });
  }));

  test("local routing requires a confirmed local peer even when a child carries its parent's scope", () => {
    const config = followConfig({ alt: "alt/alt-helper" });
    const admission = { kind: "loopback", source: "loopback" } as const;
    const headers = new Headers();
    const shadowFollowLocalScope = runWithRequestPeer({ local: true }, () => {
      rememberConversationProvider(peerTurn(config, { admission }), "alt");
      return localShadowFollowScope(headers);
    });
    expect(shadowFollowLocalScope).toBeDefined();
    for (const peer of [undefined, { local: false }]) {
      runWithRequestPeer(peer, () => {
        expect(localShadowFollowScope(headers)).toBeUndefined();
        expect(peerTarget(config, { admission })).toBe("xai/grok-4.5");
        const forwarded = { admission, replayPrincipal: { clientPrincipalId: undefined }, shadowFollowLocalScope };
        expect(peerTarget(config, forwarded)).toBe("xai/grok-4.5");
      });
    }
  });

  test("a conversation without a recorded turn keeps the fixed target", async () => {
    const config = followConfig({ alt: "alt/alt-helper" });
    await route(config, "alt/alt-main", "t1");
    const fixed = await route(config, "gpt-6-luna", "t2");
    expect(fixed).toMatchObject({ provider: "xai", model: "grok-4.5", rewrittenFrom: "gpt-6-luna" });
    expect(fixed.reason).not.toBe(SHADOW_FOLLOW_CONVERSATION_ROUTE_REASON);
  });

  test("an unmapped provider keeps the fixed target", async () => {
    const config = followConfig({ alt: "alt/alt-helper" });
    await route(config, "other/other-main", "t1");
    expect(await route(config, "gpt-6-luna", "t1")).toMatchObject({ provider: "xai", model: "grok-4.5" });
  });

  test("an unavailable mapped model keeps the fixed target", async () => {
    const config = followConfig({ alt: "missing/alt-helper" });
    await route(config, "alt/alt-main", "t1");
    expect(await route(config, "gpt-6-luna", "t1")).toMatchObject({ provider: "xai", model: "grok-4.5" });
    const disabled = followConfig({ alt: "alt/alt-helper" });
    await route(disabled, "alt/alt-main", "t2");
    (disabled.providers.alt as { disabled?: boolean }).disabled = true;
    expect(await route(disabled, "gpt-6-luna", "t2")).toMatchObject({ provider: "xai", model: "grok-4.5" });
  });

  test("without followConversation every helper call keeps the fixed target", async () => {
    const config = followConfig();
    await route(config, "alt/alt-main", "t1");
    expect(await route(config, "gpt-6-luna", "t1"))
      .toMatchObject({ provider: "xai", model: "grok-4.5", rewrittenFrom: "gpt-6-luna" });
  });

  test("the record evicts the least recently used conversation past its bound", () => {
    const config0 = followConfig({ alt: "alt/alt-helper", other: "other/other-helper" });
    const resolve0 = (model: string) => routeModel(config0, model);
    const record = () => requestRecord(config0, { "thread-id": "r", "session-id": "session-r" });
    const recorded = record();
    rememberConversationProvider(recorded, "alt");
    refreshConversationProvider(recorded, "other");
    expect(followedShadowCallTarget(config0, record(), resolve0)).toBe("other/other-helper");
    // A request that was never recorded as an ordinary turn does not write through a refresh.
    const helper = () => requestRecord(config0, { "thread-id": "h", "session-id": "session-h" });
    refreshConversationProvider(helper(), "other");
    expect(followedShadowCallTarget(config0, helper(), resolve0)).toBeUndefined();
    resetShadowFollowConversationForTests();

    const config = followConfig({ alt: "alt/alt-helper" });
    const handle = (thread: string) => requestRecord(config, { "thread-id": thread, "session-id": `session-${thread}` });
    const resolve = (model: string) => routeModel(config, model);
    rememberConversationProvider(handle("first"), "alt");
    rememberConversationProvider(handle("kept"), "alt");
    for (let index = 0; index < SHADOW_FOLLOW_CONVERSATION_MAX_ENTRIES - 1; index += 1) {
      rememberConversationProvider(handle(`fill-${index}`), "alt");
      if (index === 0) rememberConversationProvider(handle("kept"), "alt");
    }
    expect(followedShadowCallTarget(config, handle("first"), resolve)).toBeUndefined();
    expect(followedShadowCallTarget(config, handle("kept"), resolve)).toBe("alt/alt-helper");
  });
});

describe("followConversation across provider lifecycle (#9096)", () => {
  test("a helper call after encrypted-task recovery follows the cross-provider fallback", async () => {
    const releaseSpendHome = acquireOwnedSpendHome();
    resetAgentTaskRecoveryState();
    resetSubagentModelFallbackStateForTests();
    try {
      const config = routedConfig();
      config.providers.alt = { adapter: "openai-chat", baseUrl: "https://alt.example/v1", authMode: "key", apiKey: "test-alt-key" };
      config.subagentModelFallback = ["alt/alt-main"];
      config.shadowCallIntercept = {
        enabled: true,
        model: "xai/grok-4.5",
        followConversation: { xai: "xai/xai-helper", alt: "alt/alt-helper" },
      };
      // The spawned child selected xai, which is cooling, so recovery reroutes it to alt.
      noteSubagentModelFailure("xai/grok-4.5", "429", config);
      const sends: string[] = [];
      globalThis.fetch = (async (input, init) => {
        const url = String(input);
        if (url.includes("chatgpt.com")) {
          sends.push("recovery");
          return new Response(recoverySse("Dispatch this recovered task through the fallback."), {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { model?: string };
        sends.push(`${new URL(url).host}:${body.model ?? ""}`);
        return providerResponse();
      }) as typeof fetch;
      const conversation = { "thread-id": "recovered", "session-id": "session-recovered" };

      const caller = { admission: fixtureAdmission };
      const turn = await post(config, "xai/grok-4.5", encryptedInput(), codexHeaders("acct-caller", conversation), undefined, caller);
      expect(turn.status).toBe(200);
      // Decryption ran before the reroute, so this is the recovery site, not the first selection.
      expect(sends).toEqual(["recovery", "alt.example:alt-main"]);

      const helper = await post(config, "gpt-6-luna", [{ role: "user", content: "title" }], conversation, undefined, caller);
      expect(helper.status).toBe(200);
      expect(sends.at(-1)).toBe("alt.example:alt-helper");
    } finally {
      globalThis.fetch = originalFetch;
      resetAgentTaskRecoveryState();
      resetSubagentModelFallbackStateForTests();
      releaseSpendHome();
    }
  });

  test("every subagent fallback reroute, including after encrypted-task recovery, refreshes the record", () => {
    // Both reroute sites (the first selection and the one after encrypted-task recovery) assign
    // `route` from the fallback target; each must record the provider that now serves the turn.
    const prepare = readFileSync(repoPath("src/server/responses/request-prepare.ts"), "utf8");
    const reroutes = prepare.split("route = captureInboundRoutePolicy(routeSelector(fallback.to));").slice(1);
    expect(reroutes).toHaveLength(2);
    for (const after of reroutes) {
      expect(after.trimStart().startsWith("refreshConversationProvider(shadowConversation, route.providerName, options.abortSignal?.aborted || req.signal.aborted);")).toBe(true);
    }
  });

  test("a late reroute refresh never replaces a newer turn's record or a cancelled turn's provider", () => {
    const config = followConfig({ alt: "alt/alt-helper", other: "other/other-helper", xai: "xai/xai-helper" });
    const resolve = (model: string) => routeModel(config, model);
    const conversation = { "thread-id": "race", "session-id": "session-race" };
    const turn = () => requestRecord(config, conversation);
    const first = turn();
    const second = turn();
    rememberConversationProvider(first, "alt");
    // A second ordinary turn of the same conversation records while the first awaits its reroute.
    rememberConversationProvider(second, "xai");
    refreshConversationProvider(first, "other");
    expect(followedShadowCallTarget(config, turn(), resolve)).toBe("xai/xai-helper");
    // A cancelled reroute never serves its fallback, so it leaves even its own record alone.
    refreshConversationProvider(second, "other", true);
    expect(followedShadowCallTarget(config, turn(), resolve)).toBe("xai/xai-helper");
    refreshConversationProvider(second, "other");
    expect(followedShadowCallTarget(config, turn(), resolve)).toBe("other/other-helper");
  });

  test("a sub-agent turn on another provider does not move the provider its parent's helpers follow", () => {
    const config = followConfig({ alt: "alt/alt-helper", other: "other/other-helper" });
    const resolve = (model: string) => routeModel(config, model);
    // The whole agent tree shares one session, so it shares one conversation key.
    const parent = () => requestRecord(config, { "thread-id": "root", "session-id": "tree" });
    const child = () => requestRecord(config, { "thread-id": "child", "session-id": "tree", "x-codex-parent-thread-id": "root" });
    rememberConversationProvider(parent(), "alt");
    rememberConversationProvider(child(), "other");
    expect(followedShadowCallTarget(config, parent(), resolve)).toBe("alt/alt-helper");
    expect(followedShadowCallTarget(config, child(), resolve)).toBe("other/other-helper");
    // A parent-only request belongs to its parent's thread.
    const parentOnly = requestRecord(config, { "session-id": "tree", "x-codex-parent-thread-id": "root" });
    expect(followedShadowCallTarget(config, parentOnly, resolve)).toBe("alt/alt-helper");
    // A helper call from a thread with no ordinary turn on record follows the tree's latest turn.
    const unseen = requestRecord(config, { "thread-id": "helper-only", "session-id": "tree" });
    expect(followedShadowCallTarget(config, unseen, resolve)).toBe("other/other-helper");
  });

  test("a sessionless parent reference follows its own caller's ordinary parent turn", () => {
    const config = followConfig({ alt: "alt/alt-helper" });
    const resolve = (model: string) => routeModel(config, model);
    rememberConversationProvider(requestRecord(config, { "session-id": "work", "thread-id": "parent" }), "alt");
    const parent = { "x-codex-parent-thread-id": "parent" };
    expect(followedShadowCallTarget(config, requestRecord(config, parent), resolve)).toBe("alt/alt-helper");
    expect(followedShadowCallTarget(config, requestRecord(config, parent, "fixture-b"), resolve)).toBeUndefined();
  });

  test("a provider rename moves both the key and routed values", () => {
    const config = followConfig({ alt: "alt/alt-helper", other: "alt/other-helper" });
    const result = rewriteProviderReferences(config, "alt", "renamed");
    expect(result.collisions).toEqual([]);
    expect(config.shadowCallIntercept?.followConversation)
      .toEqual({ renamed: "renamed/alt-helper", other: "renamed/other-helper" });
  });

  test("a rename onto an existing key reports a collision", () => {
    const config = followConfig({ alt: "alt/alt-helper", renamed: "other/other-helper" });
    expect(rewriteProviderReferences(config, "alt", "renamed").collisions)
      .toContain("shadowCallIntercept.followConversation.renamed");
  });

  test("removing a provider drops entries that key on or route to it", () => {
    const config = followConfig({ alt: "other/x", other: "alt/alt-helper", xai: "xai/grok-4.5" });
    dropProviderShadowFollowTargets(config, "alt");
    expect(config.shadowCallIntercept?.followConversation).toEqual({ xai: "xai/grok-4.5" });
    dropProviderShadowFollowTargets(config, "xai");
    expect(config.shadowCallIntercept?.followConversation).toBeUndefined();
  });
});

describe("followConversation management settings (#9096)", () => {
  async function put(config: OcxConfig, body: unknown): Promise<Response> {
    const req = new Request("http://localhost/api/shadow-call-settings", {
      method: "PUT",
      headers: { origin: "http://127.0.0.1:10100", host: "127.0.0.1:10100", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const res = await handleManagementAPI(req, new URL(req.url), config, {
      createManagementConvergeCodex: catalogConvergenceFactory(),
      saveConfigPreservingClaudeCode: () => {},
    });
    return res!;
  }

  test("stores, reports and clears the provider map", async () => {
    const config = followConfig();
    const saved = await put(config, { followConversation: { alt: "alt/alt-helper" } });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ followConversation: { alt: "alt/alt-helper" } });
    expect(config.shadowCallIntercept?.followConversation).toEqual({ alt: "alt/alt-helper" });

    const cleared = await put(config, { followConversation: null });
    expect(cleared.status).toBe(200);
    expect(config.shadowCallIntercept?.followConversation).toBeUndefined();
  });

  test("rejects a mapped model that does not resolve", async () => {
    const config = followConfig();
    const res = await put(config, { followConversation: { alt: "missing/alt-helper" } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "shadow_call_follow_invalid" });
    expect(config.shadowCallIntercept?.followConversation).toBeUndefined();
  });

  test("rejects a key that names no configured provider", async () => {
    const config = followConfig();
    for (const key of ["missing", "__proto__"]) {
      const res = await put(config, JSON.parse(`{"followConversation":{"${key}":"alt/alt-helper"}}`));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "shadow_call_follow_invalid" });
    }
    expect(config.shadowCallIntercept?.followConversation).toBeUndefined();
    // The native OpenAI provider id is accepted as a key even when it has no config row.
    expect((await put(config, { followConversation: { openai: "xai/grok-4.5" } })).status).toBe(200);
  });
});
