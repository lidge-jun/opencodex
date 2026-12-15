import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleChatCompletions } from "../../src/server/chat-completions";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";

// Codex Persistent arrives as "persistent" or as its Responses wire value "disabled". Native Chat
// ingress must never forward either spelling to a route that did not opt in, and an opted-in route
// keeps the caller's Persistent choice over an operator pin. Only the upstream fetch is replaced.
describe("native Chat ingress Persistent effort", () => {
  const originalFetch = globalThis.fetch;
  let savedHome: string | undefined;
  let home: string;
  let codexHome: IsolatedCodexHome;
  let captured: Array<Record<string, unknown>>;
  let releaseSpendHome: (() => void) | undefined;

  beforeEach(() => {
    savedHome = process.env.OPENCODEX_HOME;
    home = mkdtempSync(join(tmpdir(), "ocx-chat-persistent-"));
    process.env.OPENCODEX_HOME = home;
    releaseSpendHome = acquireOwnedSpendHome();
    codexHome = installIsolatedCodexHome("ocx-chat-persistent-codex-");
    captured = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof globalThis.Request ? input.url : String(input);
      if (!url.startsWith("http://127.0.0.1:65534/")) throw new Error("unexpected test destination");
      const sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
      captured.push(sent);
      return Response.json({
        id: "chatcmpl_persistent", object: "chat.completion", model: sent.model,
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
    }) as typeof fetch;
  });

  afterEach(() => {
    releaseSpendHome?.();
    releaseSpendHome = undefined;
    globalThis.fetch = originalFetch;
    if (savedHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = savedHome;
    codexHome.restore();
    removeTreeWithRetry(home);
  });

  function config(overrides: Partial<OcxProviderConfig> = {}): OcxConfig {
    const provider: OcxProviderConfig = {
      adapter: "openai-chat", authMode: "key", apiKey: "fixture-persistent-key",
      baseUrl: "http://127.0.0.1:65534/v1", allowPrivateNetwork: true,
      liveModels: false, models: ["astra"],
      reasoningEfforts: ["low", "medium", "high", "xhigh"],
      ...overrides,
    };
    return { port: 0, defaultProvider: "fixture", providers: { fixture: provider }, multiAgentGuidanceEnabled: false };
  }

  async function wireEffort(c: OcxConfig, effort: string): Promise<unknown> {
    const req = new Request("http://localhost/v1/chat/completions", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "fixture/astra", messages: [{ role: "user", content: "hello" }], stream: false, reasoning_effort: effort }),
    });
    const response = await handleChatCompletions(req, c, { model: "", provider: "" });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    return captured.at(-1)?.reasoning_effort;
  }

  for (const effort of ["disabled", "persistent"]) {
    test(`${effort}: a route without the opt-in gets its highest standard rung`, async () => {
      expect(await wireEffort(config(), effort)).toBe("xhigh");
    });

    test(`${effort}: an opted-in route gets the Codex wire value`, async () => {
      const c = config({ modelReasoningEfforts: { astra: ["low", "medium", "high", "xhigh", "persistent"] } });
      expect(await wireEffort(c, effort)).toBe("disabled");
    });

    test(`${effort}: an opted-in route keeps Persistent over an operator pin`, async () => {
      const c = config({
        modelReasoningEfforts: { astra: ["low", "medium", "high", "xhigh", "persistent"] },
        pinnedReasoningEffort: "low",
      });
      expect(await wireEffort(c, effort)).toBe("disabled");
    });

    test(`${effort}: an operator pin still applies on a route without the opt-in`, async () => {
      expect(await wireEffort(config({ pinnedReasoningEffort: "low" }), effort)).toBe("low");
    });
  }
});
