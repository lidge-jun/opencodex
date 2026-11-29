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
