/**
 * Shadow call intercept source-model matching (issue #311): Codex 0.145.0 moved
 * its hard-coded helper model from gpt-5.4-mini to gpt-5.6-luna. The current
 * default follows modern clients (gpt-6-luna since Codex 0.154.0, with gpt-5.6-luna
 * kept for 0.145.0-0.153.x), while sourceModels keeps an escape hatch.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleResponses, isShadowSourceModel } from "../../src/server/responses";
import {
  shadowCallPreservesSelectedModel,
  shadowSourceModelOptions,
  shouldInterceptShadowCall,
} from "../../src/lib/shadow-call";
import { handleManagementAPI } from "../../src/server/management-api";
import { ConfigWritePublishedError } from "../../src/config/persist-unlocked";
import type { RequestLogContext } from "../../src/server/request-log";
import type { OcxConfig } from "../../src/types";
import { catalogConvergenceFactory } from "../helpers/catalog-convergence";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { repoPath } from "../helpers/repo-root";
import { createTestTranslatorBudget } from "../helpers/translator-budget";
import { prepareResponsesRequest } from "../../src/server/responses/request-prepare";

const originalFetch = globalThis.fetch;
let releaseSpendHome: (() => void) | undefined;
// Taken only by rows that reach upstream through the direct handler helper.
const takeSpendHome = (): void => { releaseSpendHome = acquireOwnedSpendHome(); };

afterEach(() => {
  // Released first so a failed dispatch cannot leak the writer lease into the next row.
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  globalThis.fetch = originalFetch;
});

describe("isShadowSourceModel", () => {
  test("matches default shadow source models by prefix", () => {
    expect(isShadowSourceModel("gpt-6-luna")).toBe(true);
    expect(isShadowSourceModel("gpt-6-luna-2026-09")).toBe(true);
    expect(isShadowSourceModel("gpt-5.6-luna")).toBe(true);
    expect(isShadowSourceModel("gpt-5.6-luna-2026-08")).toBe(true);
  });

  test("does not match the legacy helper by default but supports an explicit override", () => {
    expect(isShadowSourceModel("gpt-5.4-mini")).toBe(false);
    expect(isShadowSourceModel("gpt-5.4-mini", ["gpt-5.4-mini"])).toBe(true);
  });

  test("does not match non-helper models", () => {
    expect(isShadowSourceModel("gpt-6.1-terra")).toBe(false);
    expect(isShadowSourceModel("gpt-5.6-terra")).toBe(false);
    expect(isShadowSourceModel("gpt-5.5")).toBe(false);
    expect(isShadowSourceModel("gpt-5.6-sol")).toBe(false);
    expect(isShadowSourceModel("gpt-6-sol")).toBe(false);
    expect(isShadowSourceModel("gpt-6-astra")).toBe(false);
  });

  test("hard-excludes slash-prefixed routed ids, even for configured overrides", () => {
    expect(isShadowSourceModel("openai/gpt-5.6-luna")).toBe(false);
    expect(isShadowSourceModel("openai/gpt-5.6-luna", ["openai/gpt-5.6-luna"])).toBe(false);
  });

  test("configured sourceModels replace the defaults", () => {
    expect(isShadowSourceModel("custom-helper-v2", ["custom-helper"])).toBe(true);
    expect(isShadowSourceModel("gpt-5.6-luna", ["custom-helper"])).toBe(false);
  });

  test("tolerates malformed persisted config without throwing", () => {
    expect(isShadowSourceModel("x-model", [1, "", "x"])).toBe(true);
    expect(isShadowSourceModel("gpt-5.6-luna", [1, ""])).toBe(true); // no valid strings -> defaults
    expect(isShadowSourceModel("gpt-5.6-luna", "not-an-array")).toBe(true); // non-array -> defaults
  });

  test("empty array falls back to defaults", () => {
    expect(isShadowSourceModel("gpt-5.6-luna", [])).toBe(true);
  });
});

describe("shadowSourceModelOptions", () => {
  test("exposes both Terra generations and the legacy helper as opt-in sources", () => {
    const options = shadowSourceModelOptions(undefined);
    expect(options.map(option => [option.id, option.role, option.defaultIntercepted])).toEqual([
      ["gpt-6-luna", "helper", true],
      ["gpt-5.6-luna", "helper", true],
      ["gpt-6.1-terra", "memory", false],
      ["gpt-5.6-terra", "memory", false],
      ["gpt-5.4-mini", "legacy", false],
    ]);
  });

  test("keeps a custom prefix visible next to the known sources", () => {
    const options = shadowSourceModelOptions(["gpt-6-luna", "custom-helper"]);
    expect(options.at(-1)).toEqual({ id: "custom-helper", role: "custom", defaultIntercepted: false });
  });

  test("does not offer a provider-qualified prefix that can never match", () => {
    const options = shadowSourceModelOptions(["openai/gpt-5.6-luna"]);
    expect(options.some(option => option.id === "openai/gpt-5.6-luna")).toBe(false);
  });

  test("does not list a known source twice", () => {
    const options = shadowSourceModelOptions(["gpt-6.1-terra", "gpt-6.1-terra", "gpt-5.6-terra", "gpt-5.6-terra"]);
    expect(options.filter(option => option.id === "gpt-6.1-terra")).toHaveLength(1);
    expect(options.filter(option => option.id === "gpt-5.6-terra")).toHaveLength(1);
  });
});

describe("shouldInterceptShadowCall", () => {
  test("intercepts every shadow source model unconditionally (#1684)", () => {
    const source = { providerName: "openai", modelId: "gpt-5.6-luna" };
    const target = { providerName: "xai", modelId: "grok-4.5" };
    expect(shouldInterceptShadowCall("gpt-5.6-luna", undefined, source, target)).toBe(true);
    expect(shouldInterceptShadowCall("gpt-5.6-luna-2026-08", undefined, source, target)).toBe(true);
  });

  test("does not intercept non-source models", () => {
    const source = { providerName: "openai", modelId: "gpt-5.6-luna" };
    const target = { providerName: "xai", modelId: "grok-4.5" };
    expect(shouldInterceptShadowCall("gpt-6.1-terra", undefined, source, target)).toBe(false);
    expect(shouldInterceptShadowCall("gpt-5.6-terra", undefined, source, target)).toBe(false);
    expect(shouldInterceptShadowCall("gpt-5.5", undefined, source, target)).toBe(false);
  });

  test("respects configured sourceModels override", () => {
    const source = { providerName: "openai", modelId: "custom-helper" };
    const target = { providerName: "xai", modelId: "grok-4.5" };
    expect(shouldInterceptShadowCall("custom-helper-v2", ["custom-helper"], source, target)).toBe(true);
    expect(shouldInterceptShadowCall("gpt-5.6-luna", ["custom-helper"], source, target)).toBe(false);
  });

  test("matches source-target intersections by provider and model, not slug alone (#2706)", () => {
    const source = {
      providerName: "openai",
      modelId: "gpt-5.6-luna",
    };
    expect(shouldInterceptShadowCall("gpt-5.6-luna", undefined, source, {
      providerName: "openai",
      modelId: "gpt-5.6-luna",
    })).toBe(false);
    expect(shouldInterceptShadowCall("gpt-5.6-luna", undefined, source, {
      providerName: "xai",
      modelId: "gpt-5.6-luna",
    })).toBe(true);
  });
});

describe("shadow-call turn provenance (#6921)", () => {
  const user = JSON.stringify({ request_kind: "turn", thread_source: "user" });
  const helper = JSON.stringify({ request_kind: "turn", thread_source: "memory_consolidation" });
  const headers = (metadata?: string, subagent?: string) => new Headers({
    ...(metadata === undefined ? {} : { "x-codex-turn-metadata": metadata }),
    ...(subagent === undefined ? {} : { "x-openai-subagent": subagent }),
  });
  const frame = (metadata: unknown) => ({
    type: "response.create", model: "gpt-6-luna",
    client_metadata: { "x-codex-turn-metadata": metadata },
  });

  test("preserves only an explicit user turn, not request_kind alone (#1684)", () => {
    expect(shadowCallPreservesSelectedModel({}, headers(user))).toBe(true);
    for (const metadata of [helper, '{"request_kind":"turn"}', '{"thread_source":"user"}',
      '{"request_kind":"memory","thread_source":"user"}']) {
      expect(shadowCallPreservesSelectedModel({}, headers(metadata))).toBe(false);
    }
  });

  test("retains exact spawned-child markers and helper header provenance", () => {
    expect(shadowCallPreservesSelectedModel({}, headers(undefined, "collab_spawn"))).toBe(true);
    expect(shadowCallPreservesSelectedModel({}, headers('{"subagent_kind":"thread_spawn"}'))).toBe(true);
    for (const marker of ["compact", "review", "memory_consolidation", "collab_spawn_extra"]) {
      expect(shadowCallPreservesSelectedModel({}, headers(helper, marker))).toBe(false);
    }
  });

  test("missing and malformed HTTP metadata retains interception compatibility", () => {
    for (const metadata of [undefined, "", "{", "null", "[]", "42", '"user"',
      '{"request_kind":"turn","thread_source":true}']) {
      expect(shadowCallPreservesSelectedModel({}, headers(metadata))).toBe(false);
    }
  });

  test("WS helper frames override a stale user handshake", () => {
    expect(shadowCallPreservesSelectedModel(frame(helper), headers(user), "websocket")).toBe(false);
  });

  test("WS user frames override a stale helper handshake", () => {
    expect(shadowCallPreservesSelectedModel(frame(user), headers(helper, "review"), "websocket")).toBe(true);
  });

  test("WS missing and malformed frame metadata never falls back to handshake provenance", () => {
    for (const body of [{}, { client_metadata: {} }, { client_metadata: null },
      { client_metadata: [] }, ...[undefined, null, 42, {}, "{", "null", "[]"].map(frame)]) {
      expect(shadowCallPreservesSelectedModel(body, headers(user), "websocket")).toBe(false);
    }
  });

  test("WS spawned-child frames and child connections preserve their model", () => {
    const child = '{"request_kind":"turn","subagent_kind":"thread_spawn"}';
    expect(shadowCallPreservesSelectedModel(frame(child), headers(helper), "websocket")).toBe(true);
    // x-openai-subagent is a connection header, not a per-frame one: a child session's
    // own connection keeps its model even when a frame carries no or helper metadata.
    expect(shadowCallPreservesSelectedModel(frame(helper), headers(undefined, "collab_spawn"), "websocket")).toBe(true);
    expect(shadowCallPreservesSelectedModel({}, headers(undefined, "collab_spawn"), "websocket")).toBe(true);
    // A per-frame turn-metadata child marker left on the upgrade is stale and does not.
    expect(shadowCallPreservesSelectedModel(frame(helper), headers(child), "websocket")).toBe(false);
  });

  test("a metadata-eligible Luna helper still observes the provider-specific self-target guard", () => {
    const source = { providerName: "openai", modelId: "gpt-6-luna" };
    expect(shadowCallPreservesSelectedModel({}, headers(helper))).toBe(false);
    expect(shouldInterceptShadowCall("gpt-6-luna", undefined, source, source)).toBe(false);
    expect(shouldInterceptShadowCall("gpt-6-luna", undefined, source,
      { providerName: "xai", modelId: "gpt-6-luna" })).toBe(true);
  });
});

describe("both shadow intercept sites preserve user turns (#6921)", () => {
  const user = JSON.stringify({ request_kind: "turn", thread_source: "user" });
  const helper = JSON.stringify({ request_kind: "turn", thread_source: "memory_consolidation" });

  // Stop at routing: no native OpenAI provider is configured, a concrete helper
  // target is deliberately unavailable, and combo dispatch is injected. No send,
  // account selection, auth-store mutation or spend journal is needed.
  async function probe(target: "concrete" | "combo", metadata?: string, options: {
    websocket?: boolean; frameMetadata?: unknown; subagent?: string;
  } = {}) {
    return withTempHome(async () => {
      const config = target === "combo"
        ? comboInterceptConfig([{ provider: "xai", model: "grok-4.5" }]) : interceptConfig();
      if (target === "concrete") config.providers.xai.disabled = true;
      const input = {
        model: "gpt-6-luna", input: "hi", stream: false,
        ...(Object.hasOwn(options, "frameMetadata")
          ? { client_metadata: { "x-codex-turn-metadata": options.frameMetadata } } : {}),
      };
      const logCtx: RequestLogContext = { model: "", provider: "" };
      let parsedBody: unknown;
      let comboBody: unknown;
      const response = await prepareResponsesRequest({
        req: new Request("http://localhost/v1/responses", {
          method: "POST",
          headers: { "content-type": "application/json",
            ...(metadata === undefined ? {} : { "x-codex-turn-metadata": metadata }),
            ...(options.subagent ? { "x-openai-subagent": options.subagent } : {}),
          },
          body: JSON.stringify(input),
        }), config, logCtx, options: {
          translatorBudget: createTestTranslatorBudget(),
          ...(options.websocket ? { inboundTransport: "websocket" as const } : {}),
          onRequestBodyParsed: body => { parsedBody = body; },
        },
      }, { pendingHostAdmissionLease: null, authCtx: { kind: "main", accountId: null } }, {
        handleResponses: () => Promise.reject(new Error("unexpected recursion")),
        handleComboResponses: async (_req, body, comboId, _config, _log, comboOptions) => {
          expect(comboId).toBe("shadow");
          expect(comboOptions.shadowCallIntercepted).toBe(true);
          comboBody = body;
          return new Response(null, { status: 202 });
        },
      });
      expect(response).toBeInstanceOf(Response);
      if (!(response instanceof Response)) throw new Error("expected routing to stop before dispatch");
      return { response, logCtx, parsedBody, comboBody };
    });
  }

  for (const target of ["concrete", "combo"] as const) {
    async function assertPreserved(metadata: string | undefined, options?: Parameters<typeof probe>[2]) {
      const result = await probe(target, metadata, options);
      expect(result.response.status).toBe(404); // original bare Luna needs an OpenAI route
      expect(await result.response.text()).toContain("gpt-6-luna");
      expect(result.parsedBody).toMatchObject({ model: "gpt-6-luna" });
      expect(result.logCtx.shadowCallRewrittenFrom).toBeUndefined();
      expect(result.comboBody).toBeUndefined();
    }
    async function assertIntercepted(metadata: string | undefined, options?: Parameters<typeof probe>[2]) {
      const result = await probe(target, metadata, options);
      expect(result.logCtx.shadowCallRewrittenFrom).toBe("gpt-6-luna");
      if (target === "combo") {
        expect(result.response.status).toBe(202);
        expect(result.comboBody).toMatchObject({ model: "combo/shadow" });
      } else {
        expect(result.response.status).toBe(409);
        expect(result.logCtx.errorCode).toBe("intercept_target_unavailable");
      }
    }

    test(`${target} target preserves an explicit HTTP user turn`, () => assertPreserved(user));
    test(`${target} target still intercepts turn-kind helpers (#1684)`, () => assertIntercepted(helper));
    test(`${target} target still intercepts missing and malformed HTTP metadata`, async () => {
      for (const metadata of [undefined, "{", "null", '{"request_kind":"turn"}']) {
        await assertIntercepted(metadata);
      }
    });
    test(`${target} target preserves both HTTP spawned-child markers`, async () => {
      await assertPreserved(undefined, { subagent: "collab_spawn" });
      await assertPreserved('{"subagent_kind":"thread_spawn"}');
    });
    test(`${target} target uses WS frame provenance over the handshake in both directions`, async () => {
      await assertIntercepted(user, { websocket: true, frameMetadata: helper });
      await assertPreserved(helper, { websocket: true, frameMetadata: user });
    });
    test(`${target} target intercepts missing and malformed WS metadata despite a user handshake`, async () => {
      await assertIntercepted(user, { websocket: true });
      for (const frameMetadata of ["{", "null", 42, null]) {
        await assertIntercepted(user, { websocket: true, frameMetadata });
      }
    });
    test(`${target} target preserves a WS spawned-child frame`, () => assertPreserved(helper, {
      websocket: true, frameMetadata: '{"subagent_kind":"thread_spawn"}',
    }));
    test(`${target} target preserves every frame of a WS child connection`, () => assertPreserved(undefined, {
      websocket: true, subagent: "collab_spawn",
    }));
  }
});

function interceptConfig(): OcxConfig {
  return {
    port: 0,
    defaultProvider: "xai",
    providers: {
      xai: {
        adapter: "openai-chat",
        baseUrl: "https://api.x.ai/v1",
        authMode: "key",
        apiKey: "test-xai-key",
      },
    },
    shadowCallIntercept: { enabled: true, model: "xai/grok-4.5" },
  } as OcxConfig;
}

async function post(
  config: OcxConfig,
  model: string,
  requestKind?: string,
  logCtx: RequestLogContext = { model: "", provider: "" },
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json", ...extraHeaders };
  if (requestKind) {
    headers["x-codex-turn-metadata"] = JSON.stringify({ request_kind: requestKind });
  }
  return handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
      stream: false,
      reasoning: { effort: "high" },
    }),
  }), config, logCtx);
}

describe("shadow call intercept request path (issue #311)", () => {
  test("rewrites a gpt-5.6-luna helper call without overriding configured effort (#2706)", async () => {
    takeSpendHome();
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    await post(interceptConfig(), "gpt-5.6-luna", "memory");

    expect(bodies.length).toBe(1);
    // Routed through xai openai-chat: upstream model is the decoded routed id, not the helper id
    expect(String(bodies[0]?.model ?? "")).toContain("grok-4.5");
    const effort = (bodies[0]?.reasoning as { effort?: string } | undefined)?.effort
      ?? bodies[0]?.reasoning_effort;
    expect(effort).toBe("high");
  });

  test("a self-target is a no-op instead of an intercept loop (#2706)", async () => {
    takeSpendHome();
    const bodies: Array<Record<string, unknown>> = [];
    const logCtx: RequestLogContext = { model: "", provider: "" };
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return Response.json({
        choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    }) as typeof fetch;

    const config = interceptConfig();
    config.shadowCallIntercept = {
      enabled: true,
      model: "xai/custom-helper",
      sourceModels: ["custom-helper"],
    };

    const response = await post(config, "custom-helper", "turn", logCtx);

    expect(response.status).toBe(200);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.model).toBe("custom-helper");
    expect(logCtx.shadowCallRewrittenFrom).toBeUndefined();
  });

  test("rewrites a gpt-5.6-luna turn request too (#1684)", async () => {
    takeSpendHome();
    const bodies: Array<Record<string, unknown>> = [];
    const logCtx: RequestLogContext = { model: "", provider: "" };
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    await post(interceptConfig(), "gpt-5.6-luna", "turn", logCtx);

    expect(bodies.length).toBe(1);
    expect(String(bodies[0]?.model ?? "")).toContain("grok-4.5");
    expect(logCtx.shadowCallRewrittenFrom).toBe("gpt-5.6-luna");
  });

  test("rewrites a gpt-6-luna helper call from Codex 0.154.0+ and records that prefix", async () => {
    takeSpendHome();
    const bodies: Array<Record<string, unknown>> = [];
    const logCtx: RequestLogContext = { model: "", provider: "" };
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return chatOk("ok");
    }) as typeof fetch;

    await post(interceptConfig(), "gpt-6-luna", "turn", logCtx);

    expect(bodies.length).toBe(1);
    expect(String(bodies[0]?.model ?? "")).toContain("grok-4.5");
    expect(logCtx.shadowCallRewrittenFrom).toBe("gpt-6-luna");
  });

  // gpt-6-luna is both the helper slug and a default sub-agent model, so a spawned child that
  // chose it must keep it. Both markers Codex puts on spawned children are honoured; other
  // internal turns that reuse x-openai-subagent (compact, review) are still helpers.
  for (const [label, headers] of [
    ["x-openai-subagent: collab_spawn", { "x-openai-subagent": "collab_spawn" }],
    ["subagent_kind thread_spawn metadata", { "x-codex-turn-metadata": JSON.stringify({ subagent_kind: "thread_spawn" }) }],
  ] as const) {
    test(`a spawned sub-agent turn is never intercepted (${label})`, async () => {
      takeSpendHome();
      const bodies: Array<Record<string, unknown>> = [];
      const logCtx: RequestLogContext = { model: "", provider: "" };
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return chatOk("ok");
      }) as typeof fetch;

      await post(interceptConfig(), "gpt-6-luna", undefined, logCtx, headers);

      expect(logCtx.shadowCallRewrittenFrom).toBeUndefined();
      expect(bodies.some(body => String(body.model ?? "").includes("grok-4.5"))).toBe(false);
    });
  }

  test("a maintenance turn tagged x-openai-subagent: compact is still intercepted", async () => {
    takeSpendHome();
    const logCtx: RequestLogContext = { model: "", provider: "" };
    globalThis.fetch = (async () => chatOk("ok")) as typeof fetch;

    await post(interceptConfig(), "gpt-6-luna", undefined, logCtx, { "x-openai-subagent": "compact" });

    expect(logCtx.shadowCallRewrittenFrom).toBe("gpt-6-luna");
  });

  // The intercept matches by PREFIX, so a caller can append anything and still be intercepted.
  // The recorded marker is persisted to usage.jsonl and served from /api/logs, and the runtime
  // redactor is pattern-based: a credential family it does not recognize would survive verbatim.
  // Recording the operator-configured prefix instead of the caller's raw string removes the
  // class, rather than adding one more pattern to a deny-list.
  test("the recorded marker is the configured prefix, never the caller's raw model string", async () => {
    takeSpendHome();
    const logCtx: RequestLogContext = { model: "", provider: "" };
    globalThis.fetch = (async () => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;

    // A Google-shaped key: the runtime redactor has no rule for this family, and the newline
    // is stripped before redaction runs, so the old code persisted this string intact.
    const smuggled = "gpt-5.6-luna\nAIzaSyA1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6";
    await post(interceptConfig(), smuggled, "turn", logCtx);

    expect(logCtx.shadowCallRewrittenFrom).toBe("gpt-5.6-luna");
    expect(logCtx.shadowCallRewrittenFrom ?? "").not.toContain("AIza");
  });

  test("a configured non-default prefix is recorded as itself", async () => {
    takeSpendHome();
    const logCtx: RequestLogContext = { model: "", provider: "" };
    globalThis.fetch = (async () => new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;

    const config = interceptConfig();
    config.shadowCallIntercept = { enabled: true, model: "grok-4.5", sourceModels: ["gpt-5.4-mini"] };
    await post(config, "gpt-5.4-mini-2024-07-18", "turn", logCtx);

    expect(logCtx.shadowCallRewrittenFrom).toBe("gpt-5.4-mini");
  });

  test("leaves gpt-5.6-terra requests unrewritten", async () => {
    let sawFetch = false;
    globalThis.fetch = (async () => {
      sawFetch = true;
      return new Response(JSON.stringify({ error: { message: "unreachable" } }), { status: 500 });
    }) as typeof fetch;

    const response = await post(interceptConfig(), "gpt-5.6-terra");
    // gpt-5.6-terra is not routable in this minimal config: the request must fail
    // routing (404) BEFORE any upstream fetch — proving no shadow rewrite happened.
    expect(sawFetch).toBe(false);
    expect(response.status).toBe(404);
  });

  test.each(["gpt-5.6-terra", "gpt-6.1-terra"])(
    "intercepts Terra only after the operator opts %s in",
    async terra => {
      takeSpendHome();
      const bodies: Array<Record<string, unknown>> = [];
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return Response.json({
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        });
      }) as typeof fetch;
      const config = interceptConfig();
      config.shadowCallIntercept = {
        enabled: true,
        model: "xai/grok-4.5",
        sourceModels: ["gpt-6-luna", "gpt-5.6-luna", "gpt-6.1-terra", "gpt-5.6-terra"],
      };

      const response = await post(config, terra, "memory");

      expect(response.status).toBe(200);
      expect(bodies).toHaveLength(1);
      expect(String(bodies[0]?.model ?? "")).toContain("grok-4.5");
    },
  );

  test("an explicit user turn keeps Terra even when the source is opted in", async () => {
    let sawFetch = false;
    globalThis.fetch = (async () => {
      sawFetch = true;
      return Response.json({ ok: true });
    }) as typeof fetch;
    const config = interceptConfig();
    config.shadowCallIntercept = {
      enabled: true,
      model: "xai/grok-4.5",
      sourceModels: ["gpt-6-luna", "gpt-5.6-luna", "gpt-5.6-terra"],
    };

    const response = await post(config, "gpt-5.6-terra", undefined, { model: "", provider: "" }, {
      "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_source: "user" }),
    });

    expect(sawFetch).toBe(false);
    expect(response.status).toBe(404);
  });
});

/**
 * A shadow-call replacement naming a COMBO used to run exactly one attempt and never enter
 * the failover loop (#4129). Two cooperating causes: the combo gate reads the UN-rewritten
 * body, where the model is still the bare helper slug, and the late intercept resolved the
 * replacement through routeModel/tryPickComboModel, which collapses the combo table to a
 * single target while still tagging routeKind "combo" — so the reported "combo route, one
 * attempt" was a collapsed native pick, and 429/5xx hops (which only exist inside
 * handleComboResponses) were unreachable.
 */
function comboInterceptConfig(
  targets: Array<{ provider: string; model: string }>,
  shadowCallIntercept: Record<string, unknown> = { enabled: true, model: "combo/shadow" },
): OcxConfig {
  return {
    port: 0,
    defaultProvider: "xai",
    providers: {
      xai: {
        adapter: "openai-chat",
        baseUrl: "https://api.x.ai/v1",
        authMode: "key",
        apiKey: "test-xai-key",
      },
      alt: {
        adapter: "openai-chat",
        baseUrl: "https://alt.example/v1",
        authMode: "key",
        apiKey: "test-alt-key",
      },
    },
    combos: {
      shadow: { strategy: "failover", targets },
    },
    shadowCallIntercept,
  } as unknown as OcxConfig;
}

function chatOk(text: string): Response {
  return Response.json({
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  });
}

describe("a combo shadow-call target enters the failover loop (#4129)", () => {
  test("a combo child of a shadow-intercepted call gets Cursor conversation isolation", async () => {
    const config = comboInterceptConfig([{ provider: "xai", model: "grok-4.5" }]);
    const logCtx: RequestLogContext = { model: "", provider: "" };
    const mkreq = () => new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "grok-4.5",
        input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
        stream: false,
      }),
    });
    const dispatchers = {
      handleResponses: () => Promise.reject(new Error("unexpected recursion")),
      handleComboResponses: () => Promise.reject(new Error("unexpected combo dispatch")),
    };
    const admission = () => ({ pendingHostAdmissionLease: null, authCtx: { kind: "main", accountId: null } }) as never;

    const intercepted = await prepareResponsesRequest(
      { req: mkreq(), config, logCtx, options: { comboAttempt: true, shadowCallIntercepted: true, translatorBudget: createTestTranslatorBudget() } },
      admission(),
      dispatchers,
    );
    expect(intercepted).not.toBeInstanceOf(Response);
    if (intercepted instanceof Response) throw new Error("expected a prepared request, got HTTP " + intercepted.status);
    expect(intercepted.parsed._cursorIsolateConversation).toBe(true);

    // A plain combo child (no interception marker) must not be isolated.
    const plain = await prepareResponsesRequest(
      { req: mkreq(), config, logCtx, options: { comboAttempt: true, translatorBudget: createTestTranslatorBudget() } },
      admission(),
      dispatchers,
    );
    expect(plain).not.toBeInstanceOf(Response);
    if (plain instanceof Response) throw new Error("expected a prepared request, got HTTP " + plain.status);
    expect(plain.parsed._cursorIsolateConversation).not.toBe(true);
  });

  test("carries helper conversation isolation into concrete combo children", () => {
    const prepare = readFileSync(repoPath("src/server/responses/request-prepare.ts"), "utf8");
    const comboDispatchStart = prepare.indexOf("return requestDispatchers.handleComboResponses(");
    const comboDispatchEnd = prepare.indexOf("let unreadableEncryptedAgentTask", comboDispatchStart);
    expect(comboDispatchStart).toBeGreaterThanOrEqual(0);
    expect(comboDispatchEnd).toBeGreaterThan(comboDispatchStart);
    const comboDispatch = prepare.slice(comboDispatchStart, comboDispatchEnd);
    const parsedHandoff = prepare.slice(
      prepare.indexOf("if (cursorClientThreadId) parsed._cursorClientThreadId"),
      prepare.indexOf("} catch (err)", prepare.indexOf("if (cursorClientThreadId) parsed._cursorClientThreadId")),
    );

    expect(comboDispatch).toContain("shadowCallIntercepted,");
    expect(parsedHandoff).toContain(
      "if (options.shadowCallIntercepted === true) parsed._cursorIsolateConversation = true;",
    );
  });

  test("a helper call rewritten to a combo hops past a 429 to the second target", async () => {
    takeSpendHome();
    const urls: string[] = [];
    const logCtx: RequestLogContext = { model: "", provider: "" };
    globalThis.fetch = (async (url: unknown) => {
      urls.push(String(url));
      return urls.length === 1
        ? Response.json({ error: { message: "rate limited" } }, { status: 429 })
        : chatOk("ok");
    }) as typeof fetch;

    const config = comboInterceptConfig([
      { provider: "xai", model: "grok-4.5" },
      { provider: "alt", model: "grok-4.5" },
    ]);
    const response = await post(config, "gpt-5.6-luna", "turn", logCtx);

    expect(response.ok).toBe(true);
    // The whole point: two upstream attempts, in configured order.
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("api.x.ai");
    expect(urls[1]).toContain("alt.example");
    expect(logCtx.provider).toBe("combo");
    expect(logCtx.comboId).toBe("shadow");
    expect(logCtx.routeDecision?.routeKind).toBe("combo");
    expect(logCtx.shadowCallRewrittenFrom).toBe("gpt-5.6-luna");
    const attempts = (logCtx.attempts ?? []) as Array<{ provider?: string; model?: string }>;
    expect(attempts).toHaveLength(2);
    expect(attempts.map(a => `${a.provider}/${a.model}`))
      .toEqual(["xai/grok-4.5", "alt/grok-4.5"]);
  });

  test("a spawned sub-agent turn never takes the early combo rewrite either", async () => {
    takeSpendHome();
    const logCtx: RequestLogContext = { model: "", provider: "" };
    globalThis.fetch = (async () => chatOk("ok")) as typeof fetch;

    const config = comboInterceptConfig([{ provider: "xai", model: "grok-4.5" }]);
    await post(config, "gpt-6-luna", undefined, logCtx, { "x-openai-subagent": "collab_spawn" });

    expect(logCtx.comboId).toBeUndefined();
    expect(logCtx.shadowCallRewrittenFrom).toBeUndefined();
  });

  test("a combo whose first target intersects the source still routes as a combo", async () => {
    takeSpendHome();
    const urls: string[] = [];
    const logCtx: RequestLogContext = { model: "", provider: "" };
    globalThis.fetch = (async (url: unknown) => {
      urls.push(String(url));
      return chatOk("ok");
    }) as typeof fetch;

    // The #2706 self-target shape: the source model routes to xai, and the combo's FIRST
    // target is that same provider+model. shadowCallTargetsIntersect is therefore true for
    // the collapsed one-candidate pick, which is what used to suppress the intercept
    // outright and leave the request on a plain native route.
    const config = comboInterceptConfig(
      [
        { provider: "xai", model: "custom-helper" },
        { provider: "alt", model: "grok-4.5" },
      ],
      { enabled: true, model: "combo/shadow", sourceModels: ["custom-helper"] },
    );
    const response = await post(config, "custom-helper", "turn", logCtx);

    expect(response.ok).toBe(true);
    // A healthy first target still costs exactly one upstream call.
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("api.x.ai");
    expect(logCtx.provider).toBe("combo");
    expect(logCtx.comboId).toBe("shadow");
    expect(logCtx.routeDecision?.routeKind).toBe("combo");
    // Red before the fix: shouldInterceptShadowCall saw the collapsed pick as a self-target,
    // skipped the rewrite, and the request left as a plain native route with no marker.
    expect(logCtx.shadowCallRewrittenFrom).toBe("custom-helper");
  });

  test("a non-combo replacement still takes the ordinary late intercept", async () => {
    takeSpendHome();
    const urls: string[] = [];
    const logCtx: RequestLogContext = { model: "", provider: "" };
    globalThis.fetch = (async (url: unknown) => {
      urls.push(String(url));
      return chatOk("ok");
    }) as typeof fetch;

    const config = comboInterceptConfig([{ provider: "xai", model: "grok-4.5" }]);
    config.shadowCallIntercept = { enabled: true, model: "xai/grok-4.5" };
    const response = await post(config, "gpt-5.6-luna", "turn", logCtx);

    expect(response.ok).toBe(true);
    expect(urls).toHaveLength(1);
    expect(logCtx.comboId).toBeUndefined();
    expect(logCtx.shadowCallRewrittenFrom).toBe("gpt-5.6-luna");
  });
});

/**
 * The GUI badge/tooltip used to hard-code "5.4-mini", so it kept naming a model
 * Codex no longer sends. The management API is the single source of truth for
 * which models are intercepted; every client renders what it reports.
 */
async function withTempHome<T>(run: () => Promise<T>): Promise<T> {
  const previousHome = process.env.OPENCODEX_HOME;
  const dir = mkdtempSync(join(tmpdir(), "ocx-shadow-"));
  process.env.OPENCODEX_HOME = dir;
  try {
    return await run();
  } finally {
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    removeTreeWithRetry(dir);
  }
}

async function shadowApi(
  config: OcxConfig,
  method: string,
  body?: unknown,
  save?: (config: OcxConfig) => void,
  status = 200,
): Promise<Record<string, unknown>> {
  // Management API enforces a same-origin gate; a browserless caller must look local.
  const headers: Record<string, string> = { origin: "http://127.0.0.1:10100", host: "127.0.0.1:10100" };
  if (body !== undefined) headers["content-type"] = "application/json";
  const req = new Request("http://localhost/api/shadow-call-settings", {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await handleManagementAPI(req, new URL(req.url), config, {
    createManagementConvergeCodex: catalogConvergenceFactory(),
    ...(save ? { saveConfigPreservingClaudeCode: save } : {}),
  });
  expect(res).not.toBeNull();
  expect(res!.status).toBe(status);
  return await res!.json() as Record<string, unknown>;
}

async function shadowApiResponse(
  config: OcxConfig,
  body: unknown,
  save?: (config: OcxConfig) => void,
): Promise<Response> {
  const req = new Request("http://localhost/api/shadow-call-settings", {
    method: "PUT",
    headers: {
      origin: "http://127.0.0.1:10100",
      host: "127.0.0.1:10100",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const res = await handleManagementAPI(req, new URL(req.url), config, {
    createManagementConvergeCodex: catalogConvergenceFactory(),
    ...(save ? { saveConfigPreservingClaudeCode: save } : {}),
  });
  expect(res).not.toBeNull();
  return res!;
}

describe("shadow-call settings API reports the intercepted source models", () => {
  test("GET reports the helper-model defaults, GPT-6 Luna first", async () => {
    await withTempHome(async () => {
      const body = await shadowApi({ port: 0, defaultProvider: "xai", providers: {} } as OcxConfig, "GET");
      expect(body.sourceModels).toEqual(["gpt-6-luna", "gpt-5.6-luna"]);
    });
  });

  test("GET reports Terra as an opt-in source option", async () => {
    await withTempHome(async () => {
      const body = await shadowApi({ port: 0, defaultProvider: "xai", providers: {} } as OcxConfig, "GET");
      expect(body.sourceModelOptions).toContainEqual({
        id: "gpt-6.1-terra", role: "memory", defaultIntercepted: false,
      });
      expect(body.sourceModelOptions).toContainEqual({
        id: "gpt-5.6-terra", role: "memory", defaultIntercepted: false,
      });
    });
  });

  test("PUT persists an opted-in source and drops the list when it restates the defaults", async () => {
    await withTempHome(async () => {
      const config = {
        port: 0,
        defaultProvider: "xai",
        providers: {
          xai: {
            adapter: "openai-chat",
            baseUrl: "https://api.x.ai/v1",
            authMode: "key",
            apiKey: "test-xai-key",
          },
        },
        shadowCallIntercept: { enabled: true, model: "xai/grok-4.5" },
      } as OcxConfig;

      const optedIn = await shadowApi(config, "PUT", {
        sourceModels: ["gpt-6-luna", "gpt-5.6-luna", "gpt-5.6-terra"],
      });
      expect(optedIn.sourceModels).toEqual(["gpt-6-luna", "gpt-5.6-luna", "gpt-5.6-terra"]);
      expect(config.shadowCallIntercept?.sourceModels).toEqual(["gpt-6-luna", "gpt-5.6-luna", "gpt-5.6-terra"]);

      const restored = await shadowApi(config, "PUT", { sourceModels: ["gpt-5.6-luna", "gpt-6-luna"] });
      expect(restored.sourceModels).toEqual(["gpt-6-luna", "gpt-5.6-luna"]);
      expect(config.shadowCallIntercept?.sourceModels).toBeUndefined();
    });
  });

  test.each([
    [[], "at least one"],
    [["gpt-5.6-terra", "gpt-5.6-terra"], "duplicate"],
    [["xai/gpt-5.6-terra"], "bare model prefix"],
    [["gpt-5.6 terra"], "whitespace"],
    [[" gpt-6-luna"], "whitespace"],
    [["gpt-6-luna "], "whitespace"],
    [Array.from({ length: 33 }, (_, index) => `custom-${index}`), "at most 32"],
    [["x".repeat(129)], "at most 128"],
  ])("PUT rejects an invalid source list %#", async (sourceModels, message) => {
    await withTempHome(async () => {
      const config = { port: 0, defaultProvider: "xai", providers: {} } as OcxConfig;
      const response = await shadowApiResponse(config, { sourceModels });
      expect(response.status).toBe(400);
      const body = await response.json() as { error: string; code?: string };
      expect(body.error).toContain(message);
      // The dashboard cannot infer this from the shared 400 status; the stable code keeps the
      // operator-facing message on the source list instead of the replacement target.
      expect(body.code).toBe("shadow_call_source_invalid");
      expect(config.shadowCallIntercept).toBeUndefined();
    });
  });

  test("PUT validates the existing target against a newly selected source", async () => {
    await withTempHome(async () => {
      const config = {
        port: 0,
        defaultProvider: "xai",
        providers: {
          xai: {
            adapter: "openai-chat",
            baseUrl: "https://api.x.ai/v1",
            authMode: "key",
            apiKey: "test-xai-key",
          },
        },
        shadowCallIntercept: { enabled: false, model: "xai/grok-4.5" },
      } as OcxConfig;
      const response = await shadowApiResponse(config, { sourceModels: ["grok-4.5"] });
      expect(response.status).toBe(400);
      const body = await response.json() as { error: string; code?: string };
      expect(body.error).toContain("must not intersect");
      expect(body.code).toBe("shadow_call_target_invalid");
      expect(config.shadowCallIntercept?.sourceModels).toBeUndefined();
    });
  });

  test("GET and PUT report a configured override instead of the defaults", async () => {
    await withTempHome(async () => {
      const config = {
        port: 0,
        defaultProvider: "xai",
        providers: {
          xai: {
            adapter: "openai-chat",
            baseUrl: "https://api.x.ai/v1",
            authMode: "key",
            apiKey: "test-xai-key",
          },
        },
        shadowCallIntercept: { enabled: true, model: "xai/grok-4.5", sourceModels: ["gpt-5.6-luna"] },
      } as OcxConfig;
      expect((await shadowApi(config, "GET")).sourceModels).toEqual(["gpt-5.6-luna"]);
      const put = await shadowApi(config, "PUT", { enabled: true });
      expect(put.sourceModels).toEqual(["gpt-5.6-luna"]);
    });
  });

  test("PUT rejects an invalid self-target without persisting it (#2706)", async () => {
    await withTempHome(async () => {
      const config = {
        port: 0,
        defaultProvider: "xai",
        providers: {
          xai: {
            adapter: "openai-chat",
            baseUrl: "https://api.x.ai/v1",
            authMode: "key",
            apiKey: "test-xai-key",
          },
        },
        shadowCallIntercept: { sourceModels: ["custom-helper"] },
      } as OcxConfig;

      const response = await shadowApiResponse(config, { enabled: true, model: "xai/custom-helper" });

      expect(response.status).toBe(400);
      expect(config.shadowCallIntercept).toEqual({ sourceModels: ["custom-helper"] });
    });
  });

  test("PUT restores every live shadow-call field when persistence throws", async () => {
    await withTempHome(async () => {
      const config = {
        port: 0,
        defaultProvider: "xai",
        providers: {
          xai: {
            adapter: "openai-chat",
            baseUrl: "https://api.x.ai/v1",
            authMode: "key",
            apiKey: "test-xai-key",
          },
        },
        shadowCallIntercept: {
          enabled: true,
          model: "xai/grok-4.5",
          sourceModels: ["gpt-5.6-luna"],
        },
      } as OcxConfig;

      await expect(shadowApi(config, "PUT", {
        enabled: false,
        model: "xai/grok-4.6",
        sourceModels: ["gpt-6-luna"],
      }, () => { throw new Error("disk full"); })).rejects.toThrow("disk full");

      // The request path reads the same live block; a failed save must not leave the new
      // enabled/model/sourceModels tuple visible after the caller was told it did not persist.
      expect(config.shadowCallIntercept).toEqual({
        enabled: true,
        model: "xai/grok-4.5",
        sourceModels: ["gpt-5.6-luna"],
      });

      const fresh = { port: 0, defaultProvider: "xai", providers: {} } as OcxConfig;
      await expect(shadowApi(fresh, "PUT", { enabled: true }, () => {
        throw new Error("disk full");
      })).rejects.toThrow("disk full");
      expect(fresh.shadowCallIntercept).toBeUndefined();
    });
  });

  test("PUT keeps the new live settings when persistence reports publication", async () => {
    await withTempHome(async () => {
      const config = {
        port: 0,
        defaultProvider: "xai",
        providers: {
          xai: {
            adapter: "openai-chat",
            baseUrl: "https://api.x.ai/v1",
            authMode: "key",
            apiKey: "test-xai-key",
          },
        },
        shadowCallIntercept: {
          enabled: true,
          model: "xai/grok-4.5",
          sourceModels: ["gpt-5.6-luna"],
        },
      } as OcxConfig;
      const error = new ConfigWritePublishedError(new Error("bookkeeping"));

      expect(await shadowApi(config, "PUT", {
        enabled: false,
        model: "xai/grok-4.6",
        sourceModels: ["gpt-6-luna"],
      }, () => { throw error; }, 500)).toMatchObject({ published: true, bookkeepingError: { code: "config_bookkeeping_failed" } });

      expect(config.shadowCallIntercept).toEqual({
        enabled: false,
        model: "xai/grok-4.6",
        sourceModels: ["gpt-6-luna"],
      });
    });
  });
});
