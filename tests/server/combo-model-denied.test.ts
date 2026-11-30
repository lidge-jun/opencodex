import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleResponses } from "../../src/server/responses";
import { captureCallerDirectAuth } from "../../src/providers/caller-authorization";
import { clearComboSelectionState, clearComboTargetCooldowns, coolComboTarget } from "../../src/combos";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { clearResponseStateForTests } from "../../src/responses/state";
import type { OcxConfig } from "../../src/types";
import type { RequestLogContext } from "../../src/server/request-log";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import { responsesSuccess } from "../helpers/combo-failover-upstream";
import { removeTreeWithRetry } from "../helpers/remove-tree";

/**
 * `deniedModels` inside a Combo ladder.
 *
 * A combo is the operator's own ordered destination list, so denying one member must behave
 * like disabling a provider — that member is skipped and an eligible sibling still runs. Only a
 * ladder with no permitted destination left earns the policy refusal (403 `model_denied`), never
 * `combo_unavailable`, which would read as a transient outage and invite a retry at the very
 * destination the operator refused.
 *
 * Discriminating by construction: the mixed case asserts a 200 and a single send to the permitted
 * member (a ladder that escaped with an unhandled throw returns no Response at all, and a
 * substitute-a-permitted-model implementation would send the denied id first), while the
 * all-denied case asserts the exact 403 wire body and that nothing was ever sent upstream.
 */
const originalFetch = globalThis.fetch;
const previousHome = process.env.OPENCODEX_HOME;
const previousCodex = process.env.CODEX_HOME;
let home = "";
let releaseSpendHome: () => void;

const permittedModel = "gpt-5.4";
const deniedModel = "gpt-5.5";
const secondDeniedModel = "gpt-5.6";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-combo-model-denied-"));
  process.env.OPENCODEX_HOME = home;
  process.env.CODEX_HOME = home;
  releaseSpendHome = acquireOwnedSpendHome();
  clearComboSelectionState();
  clearComboTargetCooldowns();
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  clearResponseStateForTests();
});

afterEach(() => {
  releaseSpendHome();
  globalThis.fetch = originalFetch;
  clearComboSelectionState();
  clearComboTargetCooldowns();
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  clearResponseStateForTests();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (previousCodex === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodex;
  removeTreeWithRetry(home);
});

async function run(
  deniedModels: string[],
  options: {
    permittedStatus?: number;
    /** Adds these entries to the live config during the permitted member's send. */
    denyAfterSend?: string[];
    targets?: Array<{ provider: string; model: string }>;
  } = {},
): Promise<{ status: number; body: string; sends: string[] }> {
  const config: OcxConfig = {
    port: 10100,
    defaultProvider: "openai",
    deniedModels,
    providers: { openai: {
      adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward", codexAccountMode: "direct",
    } },
    codexAccounts: [],
    combos: { plans: { strategy: "failover", targets: options.targets ?? [
      { provider: "openai", model: deniedModel },
      { provider: "openai", model: permittedModel },
    ] } },
  };
  const caller = fakeChatGptJwt({ exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/auth": { chatgpt_account_id: "fixture-caller", chatgpt_user_id: "fixture-user" } });
  const headers = new Headers({ "content-type": "application/json", authorization: `Bearer ${caller}` });
  const callerDirectAuth = captureCallerDirectAuth(headers, config);
  expect(callerDirectAuth).not.toBeNull();
  const sends: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "chatgpt.com" || !url.pathname.endsWith("/responses")) {
      throw new Error(`Unexpected mocked endpoint: ${url.origin}${url.pathname}`);
    }
    const payload = await new Response(init?.body).json() as { model: string };
    sends.push(payload.model);
    // The operator's config object is updated in place, which is what a live reload does.
    if (options.denyAfterSend) config.deniedModels = [...deniedModels, ...options.denyAfterSend];
    if (options.permittedStatus !== undefined) {
      return Response.json({ error: { message: "upstream overloaded", type: "server_error" } },
        { status: options.permittedStatus });
    }
    return Response.json(responsesSuccess("ok", payload.model));
  }) as typeof fetch;
  const response = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST", headers, body: JSON.stringify({ model: "combo/plans", input: "hello" }),
  }), config, { model: "", provider: "" } as RequestLogContext, { callerDirectAuth });
  return { status: response.status, body: await response.text(), sends };
}

test("a denied combo member is skipped and the permitted sibling serves the turn", async () => {
  const result = await run([`openai/${deniedModel}`]);
  expect(result.sends).toEqual([permittedModel]);
  expect(result.status).toBe(200);
});

test("a bare entry denies a native combo member too", async () => {
  const result = await run([deniedModel]);
  expect(result.sends).toEqual([permittedModel]);
  expect(result.status).toBe(200);
});

test("a ladder whose every member is denied answers 403 model_denied without sending", async () => {
  const result = await run([`openai/${deniedModel}`, `openai/${permittedModel}`]);
  expect(result.sends).toEqual([]);
  expect(result.status).toBe(403);
  expect(JSON.parse(result.body)).toEqual({
    error: {
      type: "model_denied",
      code: "model_denied",
      message: `model combo/plans is denied by this proxy's deniedModels policy`,
      model: "combo/plans",
    },
  });
});

test("a permitted member's own failure outranks the policy refusal of a sibling denied mid-flight", async () => {
  // An operator reload during the first send is the only way both facts are true at once: a
  // permitted member was attempted and failed, and a sibling became denied after selection had
  // already cleared it. The client must see the permitted member's failure — the 403 belongs to
  // a ladder with no permitted destination left, and answering it here hides the upstream status.
  const result = await run([], {
    permittedStatus: 503,
    // The reload denies the second target while the first one's send is in flight.
    denyAfterSend: [`openai/${deniedModel}`],
    targets: [
      { provider: "openai", model: permittedModel },
      { provider: "openai", model: deniedModel },
    ],
  });
  expect(new Set(result.sends)).toEqual(new Set([permittedModel]));
  expect(result.status).toBe(503);
  expect(result.body).not.toContain("model_denied");
});

test("a denied member beside a cooling permitted member reports the outage, not the policy", async () => {
  // The denial only means "never bill that member". Here the ladder still has a permitted
  // destination; it is just cooling down. Answering 403 would tell the client the operator
  // refused the combo, and a retry after the cooldown would have been served.
  coolComboTarget("plans", { provider: "openai", model: permittedModel }, { retryAfter: "600", status: 429 });
  const result = await run([`openai/${deniedModel}`]);
  expect(result.sends).toEqual([]);
  expect(result.status).not.toBe(403);
  expect(result.body).not.toContain("model_denied");
});

test("an all-denied ladder echoes the caller's label, not the rewritten combo selector", async () => {
  // A compaction override rewrites the body to `combo/plans` while the client's own selector
  // survives only in `clientModelLabel`. The refusal must name what the caller sent.
  const config: OcxConfig = {
    port: 10100,
    defaultProvider: "openai",
    deniedModels: [`openai/${deniedModel}`, `openai/${permittedModel}`],
    providers: { openai: {
      adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward", codexAccountMode: "direct",
    } },
    codexAccounts: [],
    combos: { plans: { strategy: "failover", targets: [
      { provider: "openai", model: deniedModel },
      { provider: "openai", model: permittedModel },
    ] } },
  };
  const caller = fakeChatGptJwt({ exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/auth": { chatgpt_account_id: "fixture-caller", chatgpt_user_id: "fixture-user" } });
  const headers = new Headers({ "content-type": "application/json",
    authorization: `Bearer ${caller}` });
  const callerDirectAuth = captureCallerDirectAuth(headers, config);
  expect(callerDirectAuth).not.toBeNull();
  globalThis.fetch = (async () => {
    throw new Error("a denied ladder must never reach the network");
  }) as typeof fetch;
  const response = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST", headers, body: JSON.stringify({ model: "combo/plans", input: "hello" }),
  }), config, { model: "", provider: "" } as RequestLogContext, {
    callerDirectAuth, compactionRoutingOverride: { sourceModel: "gw/caller-label" },
  });
  expect(response.status).toBe(403);
  const body = await response.json() as { error: { type: string; model: string } };
  expect(body.error.type).toBe("model_denied");
  expect(body.error.model).toBe("gw/caller-label");
});

test("a dispatch-time denial is recorded even when selection already ran", async () => {
  // Selection and dispatch read the live config at different moments, and an operator reload
  // between them can deny a member the selection had just approved. The ladder must still be
  // able to answer 403 for it, so `observe` records a denial found at dispatch.
  const { comboDenialPolicy } = await import("../../src/server/responses/combo-model-denial");
  const { ModelDeniedError } = await import("../../src/lib/denied-models");
  const config = { deniedModels: [], providers: {} } as unknown as OcxConfig;
  const logCtx = { model: "", provider: "" } as unknown as RequestLogContext;

  const silent = comboDenialPolicy(config, "combo/plans", logCtx);
  expect(silent.response()).toBeUndefined();

  const observed = comboDenialPolicy(config, "combo/plans", logCtx);
  observed.observe(new ModelDeniedError("openai/gpt-5.5",
    { providerName: "openai", modelId: "gpt-5.5" }, "openai/gpt-5.5"));
  const response = observed.response();
  expect(response?.status).toBe(403);
  expect(await response!.json()).toMatchObject({ error: { type: "model_denied", model: "combo/plans" } });
});
