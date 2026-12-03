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
import { handleManagementAPI } from "../../src/server/management-api";
import { dropProviderShadowFollowTargets, rewriteProviderReferences } from "../../src/providers/provider-id-rewrite";
import { prepareResponsesRequest } from "../../src/server/responses/request-prepare";
import {
  followedShadowCallTarget,
  refreshConversationProvider,
  rememberConversationProvider,
  resetShadowFollowConversationForTests,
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

/** Route one request of conversation `thread` and report where it would go. */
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
      options: { translatorBudget: createTestTranslatorBudget() },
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
    const recorded = new Headers({ "thread-id": "r", "session-id": "session-r" });
    rememberConversationProvider(config0, recorded, "alt");
    refreshConversationProvider(config0, recorded, "other");
    expect(followedShadowCallTarget(config0, recorded, resolve0)).toBe("other/other-helper");
    // A request that was never recorded as an ordinary turn does not write through a refresh.
    const helper = new Headers({ "thread-id": "h", "session-id": "session-h" });
    refreshConversationProvider(config0, helper, "other");
    expect(followedShadowCallTarget(config0, helper, resolve0)).toBeUndefined();
    resetShadowFollowConversationForTests();

    const config = followConfig({ alt: "alt/alt-helper" });
    const headers = (thread: string) => new Headers({ "thread-id": thread, "session-id": `session-${thread}` });
    const resolve = (model: string) => routeModel(config, model);
    rememberConversationProvider(config, headers("first"), "alt");
    rememberConversationProvider(config, headers("kept"), "alt");
    for (let index = 0; index < SHADOW_FOLLOW_CONVERSATION_MAX_ENTRIES - 1; index += 1) {
      rememberConversationProvider(config, headers(`fill-${index}`), "alt");
      if (index === 0) rememberConversationProvider(config, headers("kept"), "alt");
    }
    expect(followedShadowCallTarget(config, headers("first"), resolve)).toBeUndefined();
    expect(followedShadowCallTarget(config, headers("kept"), resolve)).toBe("alt/alt-helper");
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

      const turn = await post(config, "xai/grok-4.5", encryptedInput(), codexHeaders("acct-caller", conversation));
      expect(turn.status).toBe(200);
      // Decryption ran before the reroute, so this is the recovery site, not the first selection.
      expect(sends).toEqual(["recovery", "alt.example:alt-main"]);

      const helper = await post(config, "gpt-6-luna", [{ role: "user", content: "title" }], conversation);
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
      expect(after.trimStart().startsWith("refreshConversationProvider(config, req.headers, route.providerName, options.abortSignal?.aborted || req.signal.aborted);")).toBe(true);
    }
  });

  test("a late reroute refresh never replaces a newer turn's record or a cancelled turn's provider", () => {
    const config = followConfig({ alt: "alt/alt-helper", other: "other/other-helper", xai: "xai/xai-helper" });
    const resolve = (model: string) => routeModel(config, model);
    const conversation = { "thread-id": "race", "session-id": "session-race" };
    const first = new Headers(conversation);
    const second = new Headers(conversation);
    rememberConversationProvider(config, first, "alt");
    // A second ordinary turn of the same conversation records while the first awaits its reroute.
    rememberConversationProvider(config, second, "xai");
    refreshConversationProvider(config, first, "other");
    expect(followedShadowCallTarget(config, second, resolve)).toBe("xai/xai-helper");
    // A cancelled reroute never serves its fallback, so it leaves even its own record alone.
    refreshConversationProvider(config, second, "other", true);
    expect(followedShadowCallTarget(config, second, resolve)).toBe("xai/xai-helper");
    refreshConversationProvider(config, second, "other");
    expect(followedShadowCallTarget(config, second, resolve)).toBe("other/other-helper");
  });

  test("a sub-agent turn on another provider does not move the provider its parent's helpers follow", () => {
    const config = followConfig({ alt: "alt/alt-helper", other: "other/other-helper" });
    const resolve = (model: string) => routeModel(config, model);
    // The whole agent tree shares one session, so it shares one conversation key.
    const parent = () => new Headers({ "thread-id": "root", "session-id": "tree" });
    const child = () => new Headers({ "thread-id": "child", "session-id": "tree", "x-codex-parent-thread-id": "root" });
    rememberConversationProvider(config, parent(), "alt");
    rememberConversationProvider(config, child(), "other");
    expect(followedShadowCallTarget(config, parent(), resolve)).toBe("alt/alt-helper");
    expect(followedShadowCallTarget(config, child(), resolve)).toBe("other/other-helper");
    // A parent-only request belongs to its parent's thread.
    const parentOnly = new Headers({ "session-id": "tree", "x-codex-parent-thread-id": "root" });
    expect(followedShadowCallTarget(config, parentOnly, resolve)).toBe("alt/alt-helper");
    // A helper call from a thread with no ordinary turn on record follows the tree's latest turn.
    const unseen = new Headers({ "thread-id": "helper-only", "session-id": "tree" });
    expect(followedShadowCallTarget(config, unseen, resolve)).toBe("other/other-helper");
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
