import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { clearComboSelectionState, clearComboTargetCooldowns } from "../../src/combos";
import { clearResponseStateForTests } from "../../src/responses/state";
import type { OcxConfig } from "../../src/types";
import type { RequestLogContext } from "../../src/server/request-log";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { chatStream, chatSuccess } from "../helpers/combo-failover-upstream";

/**
 * A denial must echo the selector the caller wrote.
 *
 * `handleChatCompletions` reads `requestedModel` and then rewrites `chatBody.model` to the base id
 * of a `--fast` or effort row, so a refusal that reads the rewritten body reports a name the caller
 * never sent — the one thing a 403 is supposed to tell them. The assertion names the synthetic row
 * exactly, which is what makes it discriminating: a refusal built from the rewritten body reports
 * `gpt-5.5` here and fails.
 */
const originalFetch = globalThis.fetch;
const previousHome = process.env.OPENCODEX_HOME;
let home = "";
let releaseSpendHome: () => void;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-chat-denied-"));
  process.env.OPENCODEX_HOME = home;
  releaseSpendHome = acquireOwnedSpendHome();
  clearComboSelectionState();
  clearComboTargetCooldowns();
  clearResponseStateForTests();
});

afterEach(() => {
  releaseSpendHome();
  globalThis.fetch = originalFetch;
  clearComboSelectionState();
  clearComboTargetCooldowns();
  clearResponseStateForTests();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

function config(deniedModels: string[]): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "gateway",
    deniedModels,
    providers: { gateway: {
      adapter: "openai-chat", baseUrl: "https://api.gateway.test/v1", authMode: "key", apiKey: "fixture-key",
      models: ["alpha-1"],
    } },
    codexAccounts: [],
  } as OcxConfig;
}

test("a fast-row denial echoes the client's synthetic selector, not the base id", async () => {
  const sends: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    sends.push(String(input instanceof Request ? input.url : input));
    return Response.json({ id: "x", choices: [{ message: { role: "assistant", content: "ok" } }] });
  }) as unknown as typeof fetch;

  const response = await handleChatCompletions(
    new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "alpha-1--fast", messages: [{ role: "user", content: "hi" }] }),
    }),
    config(["gateway/alpha-1"]),
    { model: "", provider: "" } as RequestLogContext,
  );

  expect(sends).toEqual([]);
  expect(response.status).toBe(403);
  const body = await response.json() as { error: { type: string; model: string } };
  expect(body.error.type).toBe("model_denied");
  expect(body.error.model).toBe("alpha-1--fast");
});

function comboConfig(deniedModels: string[]): OcxConfig {
  const settings = config(deniedModels);
  settings.providers.gateway!.models = ["alpha-1", "beta-1"];
  settings.combos = { pair: { strategy: "failover", targets: [
    { provider: "gateway", model: "alpha-1" },
    { provider: "gateway", model: "beta-1" },
  ] } };
  return settings;
}

async function chatCombo(settings: OcxConfig): Promise<{ status: number; body: string; sends: string[] }> {
  // A real local upstream, as the combo failover suites use: the Chat bridge reads the reply
  // over the network, which a stubbed `fetch` does not reproduce faithfully.
  const sends: string[] = [];
  // A combo child always sends streamed, so the upstream answers in SSE whatever the client asked.
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
    const body = await request.json() as { model: string; stream?: boolean };
    sends.push(body.model);
    return body.stream ? chatStream("ok") : chatSuccess("ok", body.model);
  } });
  settings.providers.gateway!.baseUrl = `${upstream.url.toString().replace(/\/$/, "")}/v1`;
  settings.providers.gateway!.allowPrivateNetwork = true;
  globalThis.fetch = originalFetch;
  try {
  const response = await handleChatCompletions(
    new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "combo/pair", messages: [{ role: "user", content: "hi" }] }),
    }),
    settings,
    { model: "", provider: "" } as RequestLogContext,
  );
  return { status: response.status, body: await response.text(), sends };
  } finally {
    upstream.stop(true);
  }
}

test("a combo whose first member is denied fails over on Chat, as it does on Responses", async () => {
  // Ingress resolves the combo to its first pick to read the route. That pick is denied, but
  // the denial means "never bill that member", not "refuse the combo": the ladder must still
  // skip it and serve the permitted sibling. A 403 here would refuse a request the operator's
  // policy permits, and only on this wire.
  const result = await chatCombo(comboConfig(["gateway/alpha-1"]));
  expect(result.sends).toEqual(["beta-1"]);
  expect(result.status).toBe(200);
  expect(result.body).not.toContain("model_denied");
});

test("a combo whose every member is denied still answers 403 on Chat", async () => {
  const result = await chatCombo(comboConfig(["gateway/alpha-1", "gateway/beta-1"]));
  expect(result.sends).toEqual([]);
  expect(result.status).toBe(403);
  const body = JSON.parse(result.body) as { error: { type: string; code: string; model: string } };
  expect(body.error).toMatchObject({ type: "model_denied", code: "model_denied", model: "combo/pair" });
});
