import { describe, expect, test } from "bun:test";
import { patchYamlFragmentSource, yamlFragmentUnsupportedStyle } from "../../src/integrations/omp-yaml-source";

const DSH_PATH = ["llm-pi-ai", "providers", "opencodex"] as const;
const VALUE = { api: "openai-responses", baseURL: "http://127.0.0.1:10100/v1" };

function upsert(text: string, expected: unknown) {
  return patchYamlFragmentSource(text, DSH_PATH, { kind: "upsert", value: VALUE }, expected);
}

describe("generic source-preserving YAML fragment mutation", () => {
  test("inserts below the deepest existing container without changing siblings or comments", () => {
    const source = [
      "# header",
      "agent-default-model: deepseek-official/deepseek-chat",
      "llm-pi-ai:",
      "  providers:",
      "    native:",
      "      api: openai-completions # keep",
      "# tail",
      "",
    ].join("\n");
    const expected = Bun.YAML.parse(source) as Record<string, unknown>;
    ((expected["llm-pi-ai"] as { providers: Record<string, unknown> }).providers).opencodex = VALUE;

    const patched = upsert(source, expected);
    expect(patched).not.toBeNull();
    expect(patched).toContain("agent-default-model: deepseek-official/deepseek-chat\n");
    expect(patched).toContain("      api: openai-completions # keep\n");
    expect(patched).toStartWith("# header\n");
    expect(patched).toEndWith("# tail\n");
  });

  // #4260: the DSH toggle wrote nothing and blamed comments or formatting. Both
  // shapes below are what a DSH-managed file looks like before any provider
  // exists, and neither contains a comment.
  test("adopts an empty providers container, whether block or inline", () => {
    const expected = {
      "llm-pi-ai": { providers: { opencodex: VALUE } },
      "ui-theme": { preference: "system" },
    };
    const sources = {
      "valueless block key": "llm-pi-ai:\n  providers:\nui-theme:\n  preference: system\n",
      "empty inline map": "llm-pi-ai:\n  providers: {}\nui-theme:\n  preference: system\n",
      "empty inline map, inner space": "llm-pi-ai:\n  providers: {  }\nui-theme:\n  preference: system\n",
    };
    for (const [label, source] of Object.entries(sources)) {
      const patched = upsert(source, expected);
      expect(patched, label).not.toBeNull();
      expect(Bun.YAML.parse(patched!), label).toEqual(expected);
      // The untouched sibling keeps its own bytes.
      expect(patched, label).toContain("ui-theme:\n  preference: system\n");
      expect(yamlFragmentUnsupportedStyle(source, DSH_PATH), label).toBe(false);
    }
  });

  // Still refused — re-rendering a user's populated flow collection is exactly
  // what this module exists not to do — but the cause is now nameable, so the
  // caller stops pointing at a comment that is not there.
  test("names a populated flow container as its own refusal cause", () => {
    const multiline = [
      "llm-pi-ai:",
      "  providers:",
      "    {",
      "      native:",
      "        {",
      "          api: openai-completions",
      "        }",
      "    }",
      "ui-theme:",
      "  preference: system",
      "",
    ].join("\n");
    const inline = "llm-pi-ai:\n  providers: { native: { api: openai-completions } }\n";
    for (const source of [multiline, inline]) {
      const expected = Bun.YAML.parse(source) as Record<string, unknown>;
      ((expected["llm-pi-ai"] as { providers: Record<string, unknown> }).providers).opencodex = VALUE;
      expect(upsert(source, expected)).toBeNull();
      expect(yamlFragmentUnsupportedStyle(source, DSH_PATH)).toBe(true);
    }
  });

  test("creates every missing container and preserves CRLF plus missing final newline", () => {
    const source = "agent-default-model: native\r\nother: keep";
    const expected = {
      "agent-default-model": "native",
      other: "keep",
      "llm-pi-ai": { providers: { opencodex: VALUE } },
    };
    const patched = upsert(source, expected);
    expect(patched).not.toBeNull();
    expect(patched!.replaceAll("\r\n", "")).not.toContain("\n");
    expect(patched).not.toEndWith("\n");
    expect(Bun.YAML.parse(patched!)).toEqual(expected);
  });

  test("refuses duplicate keys, tabs, flow/quoted containers, and comments inside the owned leaf", () => {
    const unsafe = [
      "llm-pi-ai:\n  providers:\n    opencodex:\n      api: one\n    opencodex:\n      api: two\n",
      "llm-pi-ai:\n\tproviders: {}\n",
      "llm-pi-ai: { providers: {} }\n",
      "\"llm-pi-ai\":\n  providers: {}\n",
      "llm-pi-ai:\n  providers:\n    opencodex:\n      # owned comment\n      api: one\n",
    ];
    for (const source of unsafe) {
      expect(upsert(source, { "llm-pi-ai": { providers: { opencodex: VALUE } } })).toBeNull();
    }
  });

  test("remove prunes only recorded, source-empty ancestors", () => {
    const generated = [
      "llm-pi-ai:",
      "  providers:",
      "    opencodex:",
      "      api: openai-responses",
      "",
    ].join("\n");
    const removed = patchYamlFragmentSource(generated, DSH_PATH, {
      kind: "remove",
      createdContainers: ["llm-pi-ai", "llm-pi-ai\0providers"],
    }, {});
    expect(removed).toBe("");

    const userContainer = "llm-pi-ai:\n  providers: {}\n";
    expect(patchYamlFragmentSource(userContainer, DSH_PATH, {
      kind: "remove",
      createdContainers: [],
    }, Bun.YAML.parse(userContainer))).toBeNull();
  });

  test("remove keeps a created ancestor after a user adds a sibling", () => {
    const source = [
      "llm-pi-ai:",
      "  providers:",
      "    opencodex:",
      "      api: openai-responses",
      "    later-user-provider:",
      "      api: openai-completions # keep",
      "",
    ].join("\n");
    const expected = {
      "llm-pi-ai": { providers: { "later-user-provider": { api: "openai-completions" } } },
    };
    const patched = patchYamlFragmentSource(source, DSH_PATH, {
      kind: "remove",
      createdContainers: ["llm-pi-ai", "llm-pi-ai\0providers"],
    }, expected);
    expect(patched).toBe([
      "llm-pi-ai:",
      "  providers:",
      "    later-user-provider:",
      "      api: openai-completions # keep",
      "",
    ].join("\n"));
  });

  test("remove keeps a user-owned empty container when its last child is removed", () => {
    const source = [
      "llm-pi-ai:",
      "  config:",
      "    providers:",
      "      opencodex:",
      "        api: openai-responses",
      "ui-theme:",
      "  preference: system",
      "",
    ].join("\n");
    const expected = {
      "llm-pi-ai": { config: { providers: {} } },
      "ui-theme": { preference: "system" },
    };
    const removed = patchYamlFragmentSource(source, [...DSH_PATH.slice(0, 1), "config", ...DSH_PATH.slice(1)], {
      kind: "remove",
      createdContainers: [],
    }, expected);
    expect(removed).toBe([
      "llm-pi-ai:",
      "  config:",
      "    providers: {}",
      "ui-theme:",
      "  preference: system",
      "",
    ].join("\n"));
  });

  test("remove preserves a comment on a user-owned emptied parent header and stays re-enablable", () => {
    const configPath = [...DSH_PATH.slice(0, 1), "config", ...DSH_PATH.slice(1)];
    const source = [
      "llm-pi-ai:",
      "  config:",
      "    providers: # keep",
      "      opencodex:",
      "        api: openai-responses",
      "ui-theme:",
      "  preference: system",
      "",
    ].join("\n");
    const removedExpected = {
      "llm-pi-ai": { config: { providers: {} } },
      "ui-theme": { preference: "system" },
    };
    const removed = patchYamlFragmentSource(source, configPath, {
      kind: "remove",
      createdContainers: [],
    }, removedExpected);
    expect(removed).toBe([
      "llm-pi-ai:",
      "  config:",
      "    providers: {} # keep",
      "ui-theme:",
      "  preference: system",
      "",
    ].join("\n"));

    // Commented empty inline map must still be recognized as expandable (not unsupported-style)
    // and restore the header comment when expanded back to block form on the next enable.
    expect(yamlFragmentUnsupportedStyle(removed!, configPath)).toBe(false);
    const reenabledExpected = {
      "llm-pi-ai": { config: { providers: { opencodex: VALUE } } },
      "ui-theme": { preference: "system" },
    };
    const reenabled = patchYamlFragmentSource(removed!, configPath, {
      kind: "upsert",
      value: VALUE,
    }, reenabledExpected);
    expect(reenabled).toBe([
      "llm-pi-ai:",
      "  config:",
      "    providers: # keep",
      "      opencodex:",
      "        api: openai-responses",
      '        baseURL: "http://127.0.0.1:10100/v1"',
      "ui-theme:",
      "  preference: system",
      "",
    ].join("\n"));

    // Protection against deleting commented containers remains intact.
    const keepCommented = patchYamlFragmentSource(source, configPath, {
      kind: "remove",
      createdContainers: ["llm-pi-ai\0config\0providers"],
    }, removedExpected);
    expect(keepCommented).toBe(removed);
  });

  test("remove preserves an indented comment under an emptied parent and allows re-enable", () => {
    const configPath = [...DSH_PATH.slice(0, 1), "config", ...DSH_PATH.slice(1)];
    const source = [
      "llm-pi-ai:",
      "  config:",
      "    providers:",
      "      # my other provider, off for now",
      "      opencodex:",
      "        api: openai-responses",
      "ui-theme:",
      "  preference: system",
      "",
    ].join("\n");
    const removedExpected = {
      "llm-pi-ai": { config: { providers: {} } },
      "ui-theme": { preference: "system" },
    };
    const removed = patchYamlFragmentSource(source, configPath, {
      kind: "remove",
      createdContainers: ["llm-pi-ai\0config\0providers"],
    }, removedExpected);
    expect(removed).toBe([
      "llm-pi-ai:",
      "  config:",
      "    providers: {}",
      "      # my other provider, off for now",
      "ui-theme:",
      "  preference: system",
      "",
    ].join("\n"));

    const reenabledExpected = {
      "llm-pi-ai": { config: { providers: { opencodex: VALUE } } },
      "ui-theme": { preference: "system" },
    };
    const reenabled = patchYamlFragmentSource(removed!, configPath, {
      kind: "upsert",
      value: VALUE,
    }, reenabledExpected);
    expect(reenabled).toBe([
      "llm-pi-ai:",
      "  config:",
      "    providers:",
      "      opencodex:",
      "        api: openai-responses",
      '        baseURL: "http://127.0.0.1:10100/v1"',
      "      # my other provider, off for now",
      "ui-theme:",
      "  preference: system",
      "",
    ].join("\n"));
  });

  test("never accepts a candidate whose complete parsed document differs from expected", () => {
    const source = "other: keep\n";
    expect(upsert(source, { other: "different", "llm-pi-ai": { providers: { opencodex: VALUE } } })).toBeNull();
  });
});
