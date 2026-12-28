import { describe, expect, test } from "bun:test";
import { withActiveMessagesTools } from "../../src/claude/active-tools";
import { anthropicSettingsTranslation, anthropicToResponsesTranslation } from "../../src/claude/inbound";
import { declaredAnthropicServerTools } from "../../src/claude/inbound-content-options";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { messagesConversationToIr } from "../../src/protocols/codecs/messages-ir";

// #10090: the translated Messages route offers the tools that are active after the additions,
// replacements and removals made in system messages, like the native route does.
const tool = (name: string, description = name) => ({ name, description, input_schema: { type: "object", properties: {} } });
const change = (type: string, value: Record<string, unknown>, clear_at?: string) => ({ role: "system", content: [{ type, tool: value }], ...(clear_at ? { clear_at } : {}) });
const define = (definition: Record<string, unknown>, clear_at?: string) => change("tool_addition", { type: "tool_definition", definition }, clear_at);
const offer = (name: string) => change("tool_addition", { type: "tool_reference", name });
const remove = (name: string, clear_at?: string) => change("tool_removal", { type: "tool_reference", name }, clear_at);
const search = { type: "web_search_20250305", name: "web_search" };

const request = (tools: unknown, changes: unknown[], extra: Record<string, unknown> = {}) => ({
  model: "claude-opus-5-6", max_tokens: 64, ...(tools === undefined ? {} : { tools }),
  messages: [{ role: "user", content: "hi" }, ...changes], ...extra,
});
const translated = (body: Record<string, unknown>) => anthropicToResponsesTranslation(body).body as { tools?: { type: string; name?: string; description?: string }[]; tool_choice?: unknown };
const names = (body: Record<string, unknown>) => (translated(body).tools ?? []).map(entry => entry.name ?? entry.type);

describe("tool changes in system messages on the translated route", () => {
  test.each([
    ["an addition", [tool("a")], [define(tool("b"))], ["a", "b"]],
    ["an addition without a catalog", undefined, [define(tool("b"))], ["b"]],
    ["an addition to an empty catalog", [], [define(tool("b"))], ["b"]],
    ["a removal", [tool("a"), tool("b")], [remove("a")], ["b"]],
    ["a removal and a new offer", [tool("a"), tool("b")], [remove("a"), offer("a")], ["a", "b"]],
    ["an added hosted search", [tool("a")], [define(search)], ["a", "web_search"]],
    ["a removed hosted search", [tool("a"), search], [remove("web_search")], ["a"]],
    ["a removal for one turn", [tool("a"), tool("b")], [remove("a", "next_user_message")], ["a", "b"]],
    ["a client tool beside the hosted one of the same name", [search, tool("web_search")], [define(tool("b"))], ["web_search", "web_search", "b"]],
  ] as const)("%s", (_label, tools, changes, expected) => {
    expect(names(request(tools, [...changes]))).toEqual([...expected]);
  });

  test("a new definition replaces the old one in place", () => {
    const body = translated(request([tool("a", "old"), tool("b")], [define(tool("a", "new"))]));
    expect(body.tools!.map(entry => [entry.name, entry.description])).toEqual([["a", "new"], ["b", "b"]]);
  });
  test("a definition for one turn never sends a name twice", () => {
    expect(names(request([tool("a")], [define(tool("a", "new"), "next_user_message")]))).toEqual(["a"]);
  });
  test("a restriction on any search declaration survives an unrelated tool change", () => {
    const restricted = { ...search, allowed_domains: ["example.com"] };
    // The translated search cannot carry the restriction, so no search is offered at all.
    for (const tools of [[search, restricted], [restricted, search]]) expect(names(request(tools, [define(tool("lookup"))]))).toEqual(["lookup"]);
    expect(names(request([search], [define(restricted), define(tool("lookup"))]))).toEqual(["lookup"]);
    expect(names(request([search], [define(restricted, "next_user_message"), define(tool("lookup"))]))).toEqual(["lookup"]);
    // The Anthropic lane receives every declaration, and each Advisor passes the model scope check.
    const advisors = [{ type: "advisor_20260301", name: "advisor", model: "claude-opus-5-6" }, { type: "advisor_20260301", name: "advisor", model: "claude-opus-5-5" }];
    expect(declaredAnthropicServerTools(withActiveMessagesTools(request([search, restricted, ...advisors], [define(tool("lookup"))])))).toEqual([search, restricted, ...advisors]);
  });
  test("the caller's own duplicate declarations stay as they are", () => {
    const limited = { ...tool("a", "limited"), allowed_callers: ["direct"] };
    expect(translated(request([tool("a"), limited], [define(tool("b"))])).tools!.map(entry => entry.description)).toEqual(["a", "limited", "b"]);
  });
  test("when every tool is withdrawn the catalog stays and no tool can be called", () => {
    const body = translated(request([tool("a")], [remove("a")], { tool_choice: { type: "auto" } }));
    expect(body.tools!.map(entry => entry.name)).toEqual(["a"]);
    expect(body.tool_choice).toBe("none");
  });
  test("a forced choice is never softened to none", () => {
    expect(translated(request([tool("a")], [remove("a")], { tool_choice: { type: "any" } }))).toMatchObject({ tool_choice: "required" });
    expect(translated(request([tool("a")], [remove("a")], { tool_choice: { type: "tool", name: "a" } })).tool_choice).toEqual({ type: "function", name: "a" });
  });

  test("auto is left out when no remaining tool can be translated", () => {
    const bash = { type: "bash_20250124", name: "bash" };
    const body = request([tool("a"), bash], [remove("a")], { tool_choice: { type: "auto" } });
    expect(translated(body)).not.toHaveProperty("tools");
    expect(translated(body)).not.toHaveProperty("tool_choice");
    expect(anthropicSettingsTranslation(body).body).not.toHaveProperty("tool_choice");
    // Without a tool change the request keeps the form it had.
    expect(translated(request([bash], [], { tool_choice: { type: "auto" } })).tool_choice).toBe("auto");
  });

  test("a request without tool changes is the same object", () => {
    for (const body of [request([tool("a"), tool("a")], []), request(undefined, [{ role: "system", content: "text" }]), request([tool("a")], [offer("a")]),
      request([tool("a")], [remove("a", "next_user_message")])]) expect(withActiveMessagesTools(body)).toBe(body as never);
  });
  test("applying it twice changes nothing, and the caller's body is not touched", () => {
    for (const changes of [[define(tool("b"))], [remove("a")], [remove("a"), offer("a")], [define(tool("a", "new"), "next_user_message")], [define(search), remove("web_search")]]) {
      const body = request([tool("a"), tool("c")], changes);
      const before = structuredClone(body);
      const once = withActiveMessagesTools(body);
      expect(withActiveMessagesTools(once)).toEqual(once);
      expect(body).toEqual(before);
    }
  });

  test("the settings-only and direct decoders see the same tools", () => {
    for (const changes of [[define(tool("b"))], [remove("a")], [define(tool("a", "new"))]]) {
      const body = request([tool("a"), tool("c")], changes);
      const bridge = translated(body);
      const direct = messagesConversationToIr(body, undefined, createTranslatorBudget(), "claude-opus-5-6");
      expect((direct.context.tools ?? []).map(entry => [entry.name, entry.description])).toEqual(bridge.tools!.map(entry => [entry.name!, entry.description!]));
      expect((anthropicSettingsTranslation(body).body as { tool_choice?: unknown }).tool_choice).toEqual(bridge.tool_choice);
    }
  });
});
