/**
 * "Any model" (`subagentAnyModel`): a session that can spawn sub-agents receives the id of every
 * visible catalog model and the rules for matching a name the user gives. Codex itself shows its
 * agent at most sixteen models, so without this an enabled model reads as unavailable.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clearResponseStateForTests, flushResponseState } from "../../src/responses/state";
import { closeRequestHistoryIndex } from "../../src/routing/history/indexer";
import { handleResponses, injectDeveloperMessage } from "../../src/server/responses";
import { ANY_MODEL_IDS_CHAR_BUDGET, anyModelGuidance, anyModelGuidanceText } from "../../src/server/responses/any-model-guidance";
import type { OcxConfig, OcxParsedRequest } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { createTempHome } from "../helpers/temp-home";

const V1_TOOLS = [{ name: "spawn_agent", namespace: "agents" }, { name: "send_input", namespace: "agents" }];
const V2_TOOLS = [{ name: "spawn_agent" }, { name: "send_message" }];
const savedState = process.env.OPENCODEX_APP_SERVER_CATALOG_STATE_OVERRIDE;
let home: ReturnType<typeof createTempHome>;

type Row = { slug: string; priority: number; visibility?: string; multi_agent_version?: string; opencodex_spawn_priority?: number };
function writeCatalog(rows: Row[]): string {
  const path = join(home.codexHome, "opencodex-catalog.json");
  writeFileSync(path, JSON.stringify({ models: rows.map(row => ({ display_name: row.slug, visibility: "list", supported_reasoning_levels: [], ...row })) }));
  return path;
}

beforeEach(() => {
  home = createTempHome("ocx-any-model-");
  mkdirSync(home.codexHome, { recursive: true });
  writeFileSync(join(home.codexHome, "config.toml"), "");
});
afterEach(() => {
  if (savedState === undefined) delete process.env.OPENCODEX_APP_SERVER_CATALOG_STATE_OVERRIDE;
  else process.env.OPENCODEX_APP_SERVER_CATALOG_STATE_OVERRIDE = savedState;
  home.remove();
});

function parsed(tools: Array<{ name: string; namespace?: string }>, rawInput: unknown[] = []): OcxParsedRequest {
  return {
    modelId: "gpt-5.5", stream: true, options: {},
    context: { messages: [{ role: "user", content: "hi", timestamp: 1 }], tools },
    _rawBody: { model: "gpt-5.5", input: rawInput },
  } as unknown as OcxParsedRequest;
}
const idsOf = (text: string | null) => text!.match(/Model ids: (.*?)(?:<\/|\. \d+ more)/s)![1]!.split(", ");

describe("any-model guidance text", () => {
  test("lists a model beyond Codex's sixteen, in natural priority order", async () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ slug: `acme/m-${String(i).padStart(2, "0")}`, priority: 5 }));
    writeCatalog([...many, { slug: "gpt-6.3-astra", priority: 106 }, { slug: "acme/first", priority: 1_000, opencodex_spawn_priority: 0 }]);
    const text = await anyModelGuidance(parsed(V1_TOOLS), "acme/m-00");
    expect(idsOf(text)).toEqual(["acme/first", ...many.map(row => row.slug), "gpt-6.3-astra"]);
    expect(text).toContain('This session runs on "acme/m-00".');
  });

  test("leaves out hidden rows, and rows v2 cannot run only on v2", async () => {
    writeCatalog([
      { slug: "acme/shown", priority: 0 },
      { slug: "acme/hidden", priority: 1, visibility: "hide" },
      { slug: "acme/no-v2", priority: 2, multi_agent_version: "disabled" },
    ]);
    expect(idsOf(await anyModelGuidance(parsed(V1_TOOLS), "x"))).toEqual(["acme/shown", "acme/no-v2"]);
    expect(idsOf(await anyModelGuidance(parsed(V2_TOOLS), "x"))).toEqual(["acme/shown"]);
  });

  test("stays silent without spawn_agent, a catalog or a visible row", async () => {
    expect(await anyModelGuidance(parsed(V1_TOOLS), "x")).toBeNull();
    writeCatalog([{ slug: "acme/hidden", priority: 0, visibility: "hide" }]);
    expect(await anyModelGuidance(parsed(V1_TOOLS), "x")).toBeNull();
    writeCatalog([{ slug: "acme/shown", priority: 0 }]);
    expect(await anyModelGuidance(parsed([{ name: "shell" }]), "x")).toBeNull();
  });

  test.each(["stale", "unknown"])("still answers while the running Codex catalog is %s", async state => {
    process.env.OPENCODEX_APP_SERVER_CATALOG_STATE_OVERRIDE = state;
    writeCatalog([{ slug: "acme/shown", priority: 0 }]);
    const text = await anyModelGuidance(parsed(V2_TOOLS), "x");
    expect(text).toContain("restarting Codex loads the current one");
    expect(idsOf(text)).toEqual(["acme/shown"]);
  });

  test("a rewritten catalog replaces the remembered ids", async () => {
    writeCatalog([{ slug: "acme/one", priority: 0 }]);
    expect(idsOf(await anyModelGuidance(parsed(V1_TOOLS), "x"))).toEqual(["acme/one"]);
    // Same byte length, so only the modification time tells the two files apart.
    const path = writeCatalog([{ slug: "acme/two", priority: 0 }]);
    utimesSync(path, new Date(), new Date(Date.now() + 5_000));
    expect(idsOf(await anyModelGuidance(parsed(V1_TOOLS), "x"))).toEqual(["acme/two"]);
  });

  test("a huge catalog keeps the first ids, whole, and counts the rest", () => {
    const ids = Array.from({ length: 400 }, (_, i) => `provider-${i}/a-model-with-a-long-name-${i}`);
    const text = anyModelGuidanceText(ids, "x")!;
    const shown = idsOf(text);
    expect(shown.length).toBeGreaterThan(50);
    expect(shown).toEqual(ids.slice(0, shown.length));
    expect(shown.join(", ").length).toBeLessThanOrEqual(ANY_MODEL_IDS_CHAR_BUDGET);
    expect(text).toContain(`${ids.length - shown.length} more are not shown`);
  });

  test("a continuation keeps one copy beside the preferred-model guidance and adds a changed list", () => {
    const item = (text: string) => ({ type: "message", role: "developer", content: [{ type: "input_text", text }] });
    const preferred = "<opencodex_subagent_guidance>preferred</opencodex_subagent_guidance>";
    const before = anyModelGuidanceText(["acme/one"], "x")!;
    const replay = [item(before), item(preferred), { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }];
    const next = () => {
      const request = parsed(V1_TOOLS, structuredClone(replay));
      Object.assign(request, { previousResponseId: "resp_1", _replayPrefixLen: replay.length });
      return request;
    };
    const texts = (request: OcxParsedRequest) => JSON.stringify((request._rawBody as { input: unknown[] }).input);

    const same = next();
    injectDeveloperMessage(same, preferred);
    injectDeveloperMessage(same, before);
    expect((same._rawBody as { input: unknown[] }).input).toEqual(replay);

    const changed = next();
    injectDeveloperMessage(changed, anyModelGuidanceText(["acme/one", "acme/two"], "x")!);
    expect(texts(changed)).toContain("Model ids: acme/one, acme/two");
  });
});

describe("any-model guidance on the wire", () => {
  const originalFetch = globalThis.fetch;
  let releaseHome: () => void;
  beforeEach(() => {
    releaseHome = acquireOwnedSpendHome();
    clearResponseStateForTests();
    globalThis.fetch = (() => { throw new Error("unexpected network access"); }) as unknown as typeof fetch;
  });
  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await flushResponseState();
    clearResponseStateForTests();
    closeRequestHistoryIndex();
    releaseHome();
  });

  async function sentBody(overrides: Partial<OcxConfig>, tools: unknown[]): Promise<string> {
    let sent = "";
    const config = {
      port: 0, defaultProvider: "chat", multiAgentGuidanceEnabled: false,
      providers: { chat: { adapter: "openai-chat", baseUrl: "https://api.openai.com/v1", authMode: "key", apiKey: "fixture-key",
        models: ["model"], liveModels: false, fetch: (async (_input: unknown, init?: RequestInit) => {
          sent = String(init?.body);
          return Response.json({ id: "chat_fixture", object: "chat.completion", model: "model",
            choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
        }) as unknown as typeof fetch } },
      ...overrides,
    } as unknown as OcxConfig;
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "chat/model", input: "Use Astra 6.3 for a sub-agent.", stream: false, store: false, tools }),
    }), config, { model: "chat/model", requestedModel: "chat/model", provider: "chat" } as never);
    expect(response.status, await response.text()).toBe(200);
    return sent;
  }
  const fn = (name: string) => ({ type: "function", name, parameters: { type: "object", properties: {} } });
  const v1 = [{ type: "namespace", name: "multi_agent_v1", description: "", tools: [fn("spawn_agent"), fn("send_input")] }];

  test("reaches the provider once, even with the delegation note off", async () => {
    writeCatalog([{ slug: "gpt-6.3-astra", priority: 0 }]);
    const body = await sentBody({ subagentAnyModel: true }, v1);
    expect(body.split("<opencodex_any_model>")).toHaveLength(2);
    expect(body).toContain("Model ids: gpt-6.3-astra");
    expect(body).toContain('This session runs on \\"chat/model\\"');
  });

  test("adds nothing by default or to a session without spawn_agent", async () => {
    writeCatalog([{ slug: "gpt-6.3-astra", priority: 0 }]);
    expect(await sentBody({}, v1)).not.toContain("opencodex_any_model");
    expect(await sentBody({ subagentAnyModel: true }, [fn("shell")])).not.toContain("opencodex_any_model");
  });
});
