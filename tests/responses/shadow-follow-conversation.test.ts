/**
 * Shadow calls that follow their conversation's provider (#9096).
 *
 * An intercepted helper call goes to the helper model mapped to the provider that served the
 * last ordinary turn of the same conversation. An unknown conversation, an unmapped provider, an
 * unavailable mapped model or an unset map keep the fixed `shadowCallIntercept.model` target.
 * Every row stops at routing; nothing is sent upstream.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleManagementAPI } from "../../src/server/management-api";
import { prepareResponsesRequest } from "../../src/server/responses/request-prepare";
import { resetShadowFollowConversationForTests } from "../../src/server/responses/shadow-follow-conversation";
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
    return { provider: prepared.route.providerName, model: prepared.route.modelId, rewrittenFrom: logCtx.shadowCallRewrittenFrom };
  });
}

describe("shadow calls follow the conversation's provider (#9096)", () => {
  test("a helper call goes to the model mapped to the last ordinary turn's provider", async () => {
    const config = followConfig({ alt: "alt/alt-helper" });
    expect(await route(config, "alt/alt-main", "t1")).toMatchObject({ provider: "alt", model: "alt-main" });
    expect(await route(config, "gpt-6-luna", "t1"))
      .toEqual({ provider: "alt", model: "alt-helper", rewrittenFrom: "gpt-6-luna" });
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
    expect(await route(config, "gpt-6-luna", "t2")).toMatchObject({ provider: "xai", model: "grok-4.5" });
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
      .toEqual({ provider: "xai", model: "grok-4.5", rewrittenFrom: "gpt-6-luna" });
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
});
