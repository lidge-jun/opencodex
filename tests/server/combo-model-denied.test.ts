import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleResponses } from "../../src/server/responses";
import { captureCallerDirectAuth } from "../../src/providers/caller-authorization";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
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

async function run(deniedModels: string[]): Promise<{ status: number; body: string; sends: string[] }> {
  const config: OcxConfig = {
    port: 10100,
    defaultProvider: "openai",
    deniedModels,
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
