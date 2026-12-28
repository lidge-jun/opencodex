import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useEffect } from "react";
import type { Root } from "react-dom/client";
import {
  buildComboSuggestions,
  channelTier,
  extendedCombo,
  freeComboId,
  normalizeModelName,
  orderMembers,
  suggestionDraft,
  type ChannelTier,
  type SuggestionInput,
  type SuggestionProvider,
} from "../src/combo-suggestions";
import { isValidComboId, type ComboItem } from "../src/combo-workspace-data";
import { ComboSuggestions, type ComboSuggestionsProps } from "../src/components/route-board/ComboSuggestions";
import type { ComboWriteGuard } from "../src/combo-write-marker";
import { useSuggestionExclusions } from "../src/components/route-board/use-suggestion-exclusions";
import { WorkspaceSuggestions } from "../src/components/route-board/WorkspaceSuggestions";
import { LanguageProvider } from "../src/i18n/provider";

const sendAlways: ComboWriteGuard = async send => ({ value: await send() });
const sendToTest = (path: string, init: RequestInit) => fetch(`/test${path}`, init);
const combo = (id: string, targets: Array<[string, string]>, extra: Partial<ComboItem> = {}): ComboItem => ({
  id,
  model: `combo/${id}`,
  alias: null,
  nativeAlias: false,
  displayName: null,
  strategy: "failover",
  stickyLimit: 1,
  defaultEffort: null,
  imageInput: "auto",
  reasoningEffortMode: "strict",
  targets: targets.map(([provider, model]) => ({ provider, model })),
  ...extra,
});

const PROVIDERS: SuggestionProvider[] = [
  { name: "anthropic-apikey", authMode: "key", baseUrl: "https://api.anthropic.com" },
  { name: "xai", adapter: "openai-chat", authMode: "oauth", baseUrl: "https://api.x.ai/v1" },
  { name: "kimi", adapter: "openai-chat", authMode: "oauth", baseUrl: "https://api.kimi.com/coding/v1" },
  { name: "google-vertex", baseUrl: "https://aiplatform.googleapis.com" },
  { name: "kimi-responses", adapter: "openai-responses", authMode: "oauth", baseUrl: "https://api.kimi.com/coding/v1" },
  { name: "openai", adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex" },
  { name: "zayu-claude", authMode: "key", baseUrl: "https://relay.example" },
  { name: "qoder", authMode: "key", disabled: true },
  { name: "jev", authMode: "key", hiddenFromPicker: true },
];

const models = (rows: Array<[string, string]>) => rows.map(([provider, id]) => ({ provider, id }));
const suggest = (input: Partial<SuggestionInput> & Pick<SuggestionInput, "models">) =>
  buildComboSuggestions({ combos: [], providers: PROVIDERS, ...input });
const summary = (input: Partial<SuggestionInput> & Pick<SuggestionInput, "models">) =>
  suggest(input).map((s) => `${s.kind} ${s.comboId}: ${s.members.map((m) => m.provider).join(" > ")}`);

describe("normalizeModelName", () => {
  test("folds case, provider prefix, version dots, gaps and a trailing effort suffix", () => {
    expect(normalizeModelName("Claude-Opus-5.5")).toBe("claude-opus-5-5");
    expect(normalizeModelName("anthropic/claude-opus-5-5")).toBe("claude-opus-5-5");
    expect(normalizeModelName("deepseek-ai/DeepSeek-V4.1-Flash")).toBe("deepseek-v4-1-flash");
    expect(normalizeModelName("GPT 6.1 Sol")).toBe("gpt-6-1-sol");
    expect(normalizeModelName("gpt-6.1-sol-xhigh")).toBe("gpt-6-1-sol");
    expect(normalizeModelName("gemini_3.8__flash-low")).toBe("gemini-3-8-flash");
  });

  test("keeps snapshot dates and other variants apart", () => {
    expect(normalizeModelName("claude-opus-5-5-20260801")).not.toBe(normalizeModelName("claude-opus-5-5"));
    expect(normalizeModelName("gemini-3.8-flash-thinking")).toBe("gemini-3-8-flash-thinking");
  });

  test("max names a model, not an effort: codex-max stays apart from codex", () => {
    expect(normalizeModelName("gpt-5.1-codex-max")).toBe("gpt-5-1-codex-max");
    expect(normalizeModelName("gpt-5.1-codex-max-high")).toBe("gpt-5-1-codex-max");
    expect(suggest({ models: models([["openai", "gpt-5.1-codex"], ["xai", "gpt-5.1-codex-max"]]) })).toEqual([]);
  });
});

describe("buildComboSuggestions", () => {
  test("suggests a model two providers serve under different spellings, once per provider", () => {
    expect(summary({
      models: models([
        ["xai", "Gemini-3.8-Flash"],
        ["kimi-responses", "gemini-3.8-flash"],
        ["kimi-responses", "gemini-3.8-flash-high"],
        ["openai", "gpt-6-luna"],
      ]),
    })).toEqual(["create gemini-3.8-flash: xai > kimi-responses"]);
  });

  test("Devin remains visible when spend consent is required", () => {
    const model = "gpt-6-luna";
    const current = combo(model, [["openai", model]]);
    const input = {
      providers: [...PROVIDERS, { name: "devin", adapter: "devin", authMode: "oauth", baseUrl: "https://server.codeium.com" }],
      models: models([["openai", model], ["devin", model]]),
    };
    expect(summary({ ...input, combos: [current] })).toEqual(["extend gpt-6-luna: devin"]);
    expect(summary({ ...input, combos: [{ ...current, allowMeteredTargets: true }] })).toEqual(["extend gpt-6-luna: devin"]);
  });

  test("unknown OAuth providers default to metered", () => {
    expect(channelTier({ name: "unknown", adapter: "openai-chat", authMode: "oauth", baseUrl: "https://unknown.example" }, "gpt-6-luna")).toBe("metered");
  });

  test("custom forward gateways rank after subscription channels", () => {
    const model = "gpt-6-luna";
    const input = {
      providers: [...PROVIDERS, { name: "gateway", adapter: "openai-responses", authMode: "forward", baseUrl: "https://gateway.example/v1" }],
      models: models([["openai", model], ["xai", model], ["gateway", model]]),
    };
    expect(summary(input)).toEqual(["create gpt-6-luna: openai > xai > gateway"]);
    expect(summary({ ...input, combos: [combo(model, [["openai", model], ["xai", model]])] })).toEqual(["extend gpt-6-luna: gateway"]);
    expect(summary({ ...input, combos: [combo(model, [["openai", model], ["xai", model]], { allowMeteredTargets: true })] }))
      .toEqual(["extend gpt-6-luna: gateway"]);
  });

  test("a sanitized forward URL cannot override the server's destination classification", () => {
    const model = "gpt-6-luna";
    const gateway = { ...PROVIDERS.find((provider) => provider.name === "openai")!, name: "gateway", canonicalOpenAiForward: false };
    expect(summary({
      providers: [...PROVIDERS, gateway],
      models: models([["openai", model], ["xai", model], ["gateway", model]]),
    })).toEqual(["create gpt-6-luna: openai > xai > gateway"]);
  });

  test("a model only one provider serves is no suggestion", () => {
    expect(suggest({ models: models([["openai", "gpt-6-luna"], ["openai", "gpt-6-luna-high"]]) })).toEqual([]);
  });

  test("disabled and picker-hidden providers do not count", () => {
    expect(suggest({ models: models([["kimi", "kimi-x"], ["qoder", "kimi-x"], ["jev", "kimi-x"]]) })).toEqual([]);
  });

  test("models hidden from the catalog still count, but suggestions with a listed member come first", () => {
    const hiddenModels = new Set(["openai/gpt-5.5", "xai/gpt-5.5", "xai/gpt-5.6-luna"]);
    const result = suggest({
      models: models([["openai", "gpt-5.5"], ["xai", "gpt-5.5"], ["openai", "gpt-5.6-luna"], ["xai", "gpt-5.6-luna"]]),
      hiddenModels,
    });
    expect(result.map((s) => [s.comboId, s.kind === "create" && s.listed])).toEqual([["gpt-5.6-luna", true], ["gpt-5.5", false]]);
  });

  test("consented extensions order subscriptions before Vertex, keys and relays", () => {
    expect(summary({
      combos: [combo("opus", [["openai", "kimi-k3-1-pro"]], { allowMeteredTargets: true })],
      models: models([
        ["zayu-claude", "kimi-k3-1-pro"],
        ["anthropic-apikey", "kimi-k3-1-pro"],
        ["google-vertex", "kimi-k3-1-pro"],
        ["xai", "kimi-k3.1-pro"],
        ["kimi", "kimi-k3-1-pro"],
      ]),
    })).toEqual(["extend opus: kimi > xai > google-vertex > zayu-claude > anthropic-apikey"]);
  });

  test("within a tier, more quota left goes first and unknown quota last", () => {
    const remaining: Record<string, number> = { kimi: 10, "kimi-responses": 80 };
    const result = suggest({
      models: models([["xai", "kimi-k3-256k"], ["kimi", "kimi-k3-256k"], ["kimi-responses", "kimi-k3-256k"]]),
      remainingPercent: (provider) => remaining[provider],
    });
    // Both Kimi transports are the model maker; quota breaks that tie.
    expect(result[0]!.members.map((m) => [m.provider, m.remainingPercent])).toEqual([
      ["kimi-responses", 80], ["kimi", 10], ["xai", undefined],
    ]);
  });

  test("a combo already about the model is not suggested again; a missing provider becomes an extend hint", () => {
    const combos = [combo("kimi-k3-1-pro", [["kimi", "kimi-k3-1-pro"], ["zayu-claude", "kimi-k3-1-pro"]])];
    const rows = models([["kimi", "kimi-k3-1-pro"], ["zayu-claude", "kimi-k3-1-pro"], ["xai", "kimi-k3.1-pro"]]);
    expect(summary({ combos, models: rows })).toEqual(["extend kimi-k3-1-pro: xai"]);
    expect(summary({ combos, models: rows.slice(0, 2) })).toEqual([]);
  });

  test("hints for existing combos come before suggestions whose members are all hidden", () => {
    const combos = [combo("gemini", [["kimi-responses", "gemini-3.8-flash"]])];
    const result = suggest({
      combos,
      models: models([["kimi-responses", "gemini-3.8-flash"], ["xai", "gemini-3.8-flash"], ["openai", "gpt-5.5"], ["xai", "gpt-5.5"], ["openai", "gpt-6-luna"], ["xai", "gpt-6-luna"]]),
      hiddenModels: new Set(["openai/gpt-5.5", "xai/gpt-5.5"]),
    });
    expect(result.map((s) => `${s.kind} ${s.comboId}`)).toEqual(["create gpt-6-luna", "extend gemini", "create gpt-5.5"]);
  });

  test("a combo whose members all serve the model covers it whatever its id", () => {
    const combos = [combo("opus", [["kimi", "kimi-k3-1-pro"], ["xai", "kimi-k3.1-pro"]])];
    expect(suggest({ combos, models: models([["kimi", "kimi-k3-1-pro"], ["xai", "kimi-k3.1-pro"]]) })).toEqual([]);
  });

  test("a mixed combo that does not name the model does not cover it", () => {
    const combos = [combo("Reviewer", [["kimi", "kimi-k3-256k"], ["kimi-responses", "gemini-3.8-flash"]])];
    expect(summary({ combos, models: models([["kimi-responses", "gemini-3.8-flash"], ["xai", "gemini-3.8-flash"]]) }))
      .toEqual(["create gemini-3.8-flash: kimi-responses > xai"]);
  });

  test("a taken combo id or alias gets -2, -3", () => {
    const combos = [combo("gpt-5.5", [["openai", "gpt-6-luna"], ["kimi", "kimi-x"]]), combo("other", [["openai", "x"]], { alias: "gpt-5.5-2" })];
    expect(freeComboId("gpt-5.5", combos)).toBe("gpt-5.5-3");
    expect(freeComboId("GPT-5.5", [])).toBe("GPT-5.5");
    expect(suggest({ combos, models: models([["openai", "gpt-5.5"], ["xai", "gpt-5.5"]]) })[0]!.comboId).toBe("gpt-5.5-3");
  });

  test("dismissed suggestions stay out, other ones stay in", () => {
    const rows = models([["openai", "gpt-5.5"], ["xai", "gpt-5.5"], ["openai", "gpt-5.6-sol"], ["xai", "gpt-5.6-sol"]]);
    const all = suggest({ models: rows });
    expect(all.map((s) => s.key)).toEqual(["create:gpt-5-5", "create:gpt-5-6-sol"]);
    expect(suggest({ models: rows, dismissed: new Set(["create:gpt-5-5"]) }).map((s) => s.comboId)).toEqual(["gpt-5.6-sol"]);
  });

  test("an excluded provider joins no suggested combo, new or existing", () => {
    const rows = models([["openai", "gpt-5.5"], ["xai", "gpt-5.5"], ["kimi", "kimi-x"], ["xai", "kimi-x"], ["kimi-responses", "kimi-x"]]);
    const excludedProviders = new Set(["xai"]);
    expect(summary({ models: rows, excludedProviders })).toEqual(["create kimi-x: kimi > kimi-responses"]);
    const combos = [combo("kimi-x", [["kimi", "kimi-x"]])];
    expect(summary({ combos, models: rows, excludedProviders })).toEqual(["extend kimi-x: kimi-responses"]);
  });

  test("an existing combo whose own provider is excluded still offers the one eligible provider left", () => {
    const combos = [combo("kimi-x", [["kimi", "kimi-x"]])];
    const rows = models([["kimi", "kimi-x"], ["kimi-responses", "kimi-x"]]);
    expect(summary({ combos, models: rows, excludedProviders: new Set(["kimi"]) })).toEqual(["extend kimi-x: kimi-responses"]);
    expect(summary({ combos, models: rows.slice(0, 1) })).toEqual([]);
    expect(summary({ models: rows, excludedProviders: new Set(["kimi"]) })).toEqual([]);
  });
});

describe("drafts", () => {
  test("a create draft is a failover combo with the members in the order given", () => {
    const members = orderMembers([
      { provider: "xai", model: "gpt-5.5", tier: "subscription" },
      { provider: "openai", model: "gpt-5.5", tier: "own-subscription" },
    ]);
    const draft = suggestionDraft("gpt-5.5", members);
    expect([draft.id, draft.model, draft.strategy]).toEqual(["gpt-5.5", "combo/gpt-5.5", "failover"]);
    expect(draft.targets.map((t) => `${t.provider}/${t.model}`)).toEqual(["openai/gpt-5.5", "xai/gpt-5.5"]);
  });

  test("extending puts a member ahead of the first lower-tier one and keeps the combo's own order", () => {
    const tiers: Record<string, ChannelTier> = { kimi: "own-subscription", "anthropic-apikey": "metered", "zayu-claude": "metered" };
    const tierOf = (provider: string) => tiers[provider]!;
    const base = combo("opus", [["kimi", "kimi-k3-1-pro"], ["zayu-claude", "kimi-k3-1-pro"], ["anthropic-apikey", "kimi-k3-1-pro"]], { allowMeteredTargets: true });
    const next = extendedCombo(base, [
      { provider: "xai", model: "kimi-k3.1-pro", tier: "subscription" },
      { provider: "relay-2", model: "kimi-k3-1-pro", tier: "metered" },
    ], tierOf);
    expect(next.targets.map((t) => t.provider)).toEqual(["kimi", "xai", "zayu-claude", "anthropic-apikey", "relay-2"]);
    const relayFirst = combo("opus", [["zayu-claude", "kimi-k3-1-pro"], ["kimi", "kimi-k3-1-pro"]]);
    expect(extendedCombo(relayFirst, [{ provider: "xai", model: "kimi-k3.1-pro", tier: "subscription" }], tierOf).targets.map((t) => t.provider))
      .toEqual(["zayu-claude", "kimi"]);
  });

  test.each([
    ["xai", "openai-chat", "https://api.x.ai/v1", "grok-4.7"],
    ["xai", "openai-chat", "https://cli-chat-proxy.grok.com/v1", "grok-4.7"],
    ["kimi", "openai-chat", "https://api.kimi.com/coding/v1", "kimi-for-coding"],
    ["kimi-responses", "openai-responses", "https://api.kimi.com/coding/v1", "kimi-for-coding"],
  ])("%s requires OAuth on its registered subscription endpoint", (name, adapter, baseUrl, model) => {
    const provider = { name, adapter, baseUrl, authMode: "oauth" };
    expect(channelTier(provider, model)).toBe("own-subscription");
    expect(channelTier(provider, "other-model")).toBe("subscription");
    expect(channelTier({ ...provider, knownSubscriptionOAuth: false }, model)).toBe("metered");
    expect(channelTier({ ...provider, authMode: "key" }, model)).toBe("metered");
    expect(channelTier({ ...provider, baseUrl: "https://gateway.example/v1" }, model)).toBe("metered");
  });

  test("tiers read the provider, not its name", () => {
    expect(channelTier({ name: "my-vertex-2", baseUrl: "https://x.example" }, "gemini-4-argon")).toBe("vertex");
    expect(channelTier({ name: "anything", adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex" }, "gpt-6-luna")).toBe("own-subscription");
    expect(channelTier({ name: "xai", adapter: "openai-chat", authMode: "oauth", baseUrl: "https://api.x.ai/v1" }, "grok-4.7")).toBe("own-subscription");
    expect(channelTier({ name: "anthropic", adapter: "anthropic", authMode: "oauth", baseUrl: "https://api.anthropic.com" }, "claude-sonnet-5")).toBe("metered");
    expect(channelTier({ name: "zed", authMode: "oauth", baseUrl: "https://cloud.zed.dev" }, "grok-4.7")).toBe("metered");
    expect(channelTier({ name: "ollama", baseUrl: "http://localhost:11434" }, "llama")).toBe("metered");
  });
});

describe("ComboSuggestions card", () => {
  let testWindow: Window;
  let root: Root | null = null;
  let host: HTMLElement;
  const globals = ["document", "window", "navigator", "localStorage"] as const;
  let previous: Record<(typeof globals)[number], unknown>;

  beforeEach(() => {
    previous = Object.fromEntries(globals.map((key) => [key, Reflect.get(globalThis, key)])) as typeof previous;
    testWindow = new Window({ url: "http://localhost/#models/combos" });
    Object.defineProperty(testWindow.navigator, "language", { configurable: true, value: "en-US" });
    Object.defineProperties(globalThis, {
      document: { configurable: true, value: testWindow.document },
      window: { configurable: true, value: testWindow },
      navigator: { configurable: true, value: testWindow.navigator },
      localStorage: { configurable: true, value: testWindow.localStorage },
    });
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(async () => {
    if (root) await act(async () => { root?.unmount(); });
    root = null;
    testWindow.close();
    for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, value: previous[key] });
  });

  const saved: Array<{ kind: string; item: ComboItem }> = [];
  const exclusionWrites: Array<[string, boolean]> = [];
  async function render(combos: ComboItem[] = [], excluded?: string[]) {
    saved.length = 0;
    const { createRoot } = await import("react-dom/client");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <LanguageProvider>
          <ComboSuggestions
            combos={combos}
            models={models([["kimi-responses", "gemini-3.8-flash"], ["xai", "gemini-3.8-flash"], ["kimi", "kimi-k3-1-pro"], ["xai", "kimi-k3.1-pro"]])}
            hiddenModels={new Set()}
            providers={PROVIDERS}
            remainingPercent={() => undefined}
            validate={() => null}
            errorText={() => "bad"}
            onCreate={async (item) => { saved.push({ kind: "create", item }); return { ok: true }; }}
            onExtend={async (item) => { saved.push({ kind: "extend", item }); return { ok: true }; }}
            {...(excluded ? {
              excludedProviders: excluded,
              onExcludedChange: async (provider: string, excluded: boolean) => { exclusionWrites.push([provider, excluded]); return true; },
            } : {})}
          />
        </LanguageProvider>,
      );
    });
  }
  const button = (scope: ParentNode, name: string) => {
    const found = [...scope.querySelectorAll<HTMLButtonElement>("button")]
      .find((item) => item.textContent?.trim() === name || item.getAttribute("aria-label") === name);
    if (!found) throw new Error(`button not found: ${name}`);
    return found;
  };
  const card = (title: string) => {
    const found = [...host.querySelectorAll<HTMLElement>(".rb-suggest-card")].find((item) => item.querySelector("strong")?.textContent === title);
    if (!found) throw new Error(`card not found: ${title}`);
    return found;
  };

  test("generate opens a draft; reordering and saving sends that order", async () => {
    await render();
    expect(host.querySelector(".rb-suggest-head strong")?.textContent).toBe("Suggested combos");
    const gemini = card("gemini-3.8-flash");
    expect(gemini.querySelector(".rb-order")?.textContent).toContain("→");
    await act(async () => { button(gemini, "Generate").click(); });
    const draft = gemini.querySelector<HTMLElement>(".rb-suggest-draft")!;
    const consent = draft.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(consent.checked).toBe(false);
    expect(draft.textContent).toContain("paid credits or usage");
    expect(button(draft, "Save combo").disabled).toBe(true);
    await act(async () => { consent.click(); });
    await act(async () => { button(draft.querySelectorAll("li")[0]!, "Move Kimi gemini-3.8-flash down").click(); });
    await act(async () => { button(draft, "Save combo").click(); });
    expect(saved.map(({ kind, item }) => [kind, item.id, item.strategy, item.targets.map((t) => t.provider)])).toEqual([
      ["create", "gemini-3.8-flash", "failover", ["xai", "kimi-responses"]],
    ]);
  });

  test("dismiss hides the card and the choice survives a remount", async () => {
    await render();
    await act(async () => { button(card("kimi-k3-1-pro"), "Dismiss").click(); });
    expect(() => card("kimi-k3-1-pro")).toThrow();
    await act(async () => { root?.unmount(); });
    await render();
    expect(() => card("kimi-k3-1-pro")).toThrow();
    expect(card("gemini-3.8-flash")).toBeTruthy();
  });

  test("an existing combo missing a provider offers to add it", async () => {
    const existing = combo("gemini", [["kimi-responses", "gemini-3.8-flash"]]);
    await render([existing]);
    expect(card("gemini").textContent).toContain("ocx combo update gemini --allow-metered-targets on");
    expect(button(card("gemini"), "Add to combo").disabled).toBe(true);
    await act(async () => { button(card("gemini"), "Add to combo").click(); });
    expect(saved).toEqual([]);
    await render([{ ...existing, allowMeteredTargets: true }]);
    const extend = card("gemini");
    expect(extend.textContent).toContain("can also use");
    await act(async () => { button(extend, "Add to combo").click(); });
    expect(saved.map(({ kind, item }) => [kind, item.id, item.targets.map((t) => t.provider)])).toEqual([
      ["extend", "gemini", ["kimi-responses", "xai"]],
    ]);
  });

  test("excluding a provider is offered under the title and unticking restores it", async () => {
    exclusionWrites.length = 0;
    await render([], ["xai"]);
    // Every suggestion here needs xai, so only the exclusion control and the empty note show.
    expect(host.querySelectorAll(".rb-suggest-card")).toHaveLength(0);
    const toggle = button(host, "Excluded: xAI Grok");
    await act(async () => { toggle.click(); });
    const panel = host.querySelector<HTMLElement>(".rb-suggest-exclude-panel")!;
    const xai = panel.querySelector<HTMLInputElement>("input[type=checkbox]:checked")!;
    await act(async () => { xai.click(); });
    expect(exclusionWrites).toEqual([["xai", false]]);
  });

  test("excluding a provider while its draft is open drops it from the draft", async () => {
    const { createRoot } = await import("react-dom/client");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const view = (excluded: string[]) => (
      <LanguageProvider>
        <ComboSuggestions
          combos={[]}
          models={models([["kimi-responses", "gemini-3.8-flash"], ["xai", "gemini-3.8-flash"], ["kimi", "gemini-3.8-flash"]])}
          hiddenModels={new Set()}
          providers={PROVIDERS}
          remainingPercent={() => undefined}
          validate={() => null}
          errorText={() => "bad"}
          onCreate={async () => ({ ok: true })}
          onExtend={async () => ({ ok: true })}
          excludedProviders={excluded}
          onExcludedChange={async () => true}
        />
      </LanguageProvider>
    );
    await act(async () => { root!.render(view([])); });
    await act(async () => { button(card("gemini-3.8-flash"), "Generate").click(); });
    const draftProviders = () => [...card("gemini-3.8-flash").querySelectorAll(".rb-suggest-draft li")].map((row) => row.textContent ?? "");
    expect(draftProviders().some((row) => row.includes("xAI Grok"))).toBe(true);
    await act(async () => { root!.render(view(["xai"])); });
    expect(draftProviders().length).toBe(2);
    expect(draftProviders().some((row) => row.includes("xAI Grok"))).toBe(false);
  });

  async function mount(node: React.ReactNode) {
    const { createRoot } = await import("react-dom/client");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => { root!.render(node); });
  }
  const sonnet = (overrides: Partial<ComboSuggestionsProps>) => (
    <LanguageProvider>
      <ComboSuggestions
        combos={[]}
        models={models([["xai", "claude-sonnet-5-5"], ["kimi-responses", "claude-sonnet-5-5"]])}
        hiddenModels={new Set()}
        providers={PROVIDERS}
        remainingPercent={() => undefined}
        validate={() => null}
        errorText={() => "bad"}
        onCreate={async () => ({ ok: true })}
        onExtend={async () => ({ ok: true })}
        {...overrides}
      />
    </LanguageProvider>
  );

  test("quota reordering the same members keeps an open draft's edits", async () => {
    const leading = (first: string) => (provider: string) => (provider === first ? 90 : 10);
    await mount(sonnet({ remainingPercent: leading("xai") }));
    await act(async () => { button(card("claude-sonnet-5-5"), "Generate").click(); });
    const draft = () => card("claude-sonnet-5-5").querySelector<HTMLElement>(".rb-suggest-draft")!;
    const idInput = () => draft().querySelector<HTMLInputElement>("input.rb-suggest-id")!;
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(testWindow.HTMLInputElement.prototype, "value")!.set!;
      setValue.call(idInput(), "my-sonnet");
      idInput().dispatchEvent(new testWindow.Event("input", { bubbles: true }) as unknown as Event);
    });
    await act(async () => { button(draft().querySelectorAll("li")[0]!, "Move xAI Grok claude-sonnet-5-5 down").click(); });
    await act(async () => { root!.render(sonnet({ remainingPercent: leading("kimi-responses") })); });
    expect(idInput().value).toBe("my-sonnet");
    expect([...draft().querySelectorAll("li code")].length).toBe(2);
    expect(draft().querySelectorAll("li")[0]!.textContent).toContain("Kimi");
  });

  test("adding to a combo with unsaved workspace edits is held", async () => {
    const extended: string[] = [];
    const existing = [combo("gemini", [["kimi-responses", "gemini-3.8-flash"]], { allowMeteredTargets: true })];
    const view = (locked: string | null) => sonnet({
      combos: existing,
      models: models([["kimi-responses", "gemini-3.8-flash"], ["xai", "gemini-3.8-flash"]]),
      onExtend: async (item) => { extended.push(item.id); return { ok: true }; },
      lockedComboId: locked,
    });
    await mount(view("gemini"));
    const add = button(card("gemini"), "Add to combo");
    expect(add.disabled).toBe(true);
    await act(async () => { add.click(); });
    expect(extended).toEqual([]);
    await act(async () => { root!.render(view(null)); });
    await act(async () => { button(card("gemini"), "Add to combo").click(); });
    expect(extended).toEqual(["gemini"]);
  });

  test("changing proxy hides the old list and blocks writes until the new list loads", async () => {
    const realFetch = globalThis.fetch;
    const pending: Array<(body: unknown) => void> = [];
    const puts: unknown[] = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        puts.push(body);
        return new Response(null, { status: 204 });
      }
      return new Promise<Response>((resolve) => pending.push((body) => resolve(new Response(JSON.stringify(body)))));
    }) as typeof fetch;
    try {
      let state: ReturnType<typeof useSuggestionExclusions> | null = null;
      const Probe = ({ base }: { base: string }) => {
        const exclusions = useSuggestionExclusions(base, sendAlways, (path, init) => fetch(`${base}${path}`, init));
        useEffect(() => { state = exclusions; }, [exclusions]);
        return null;
      };
      await mount(<Probe base="" />);
      expect(state!.ready).toBe(false);
      await act(async () => { pending.shift()!({ excludedProviders: ["kimi"], meteredComboIds: [] }); });
      expect([state!.ready, state!.excluded]).toEqual([true, ["kimi"]]);

      await act(async () => { root!.render(<Probe base="/x" />); });
      expect([state!.ready, state!.excluded]).toEqual([false, []]);
      expect(await state!.save("xai", true)).toBe(false);
      expect(puts).toEqual([]);
      await act(async () => { pending.shift()!({ excludedProviders: ["relay"], meteredComboIds: [] }); });
      await act(async () => { await state!.save("xai", true); });
      expect(puts).toEqual([{ provider: "xai", excluded: true }]);
      expect(state!.ready).toBe(false);
      await act(async () => { pending.shift()!({ excludedProviders: ["relay", "xai"], meteredComboIds: [] }); });
      expect(state!.excluded).toEqual(["relay", "xai"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test.each(["delayed", "lost", "lost with read failure"])("%s exclusion acknowledgment requires a fresh policy before saving", async (ack) => {
    const originalFetch = globalThis.fetch;
    const name = "kimi-k3-1-pro";
    const existing = combo("opus", [["kimi", name]], { allowMeteredTargets: true });
    const draftModel = "gemini-3.8-flash";
    const catalog = models([["kimi", name], ["google-vertex", name], ["xai", name], ["kimi", draftModel], ["xai", draftModel]]);
    let acknowledge!: (response: Response) => void;
    let loseAcknowledgment!: (error: Error) => void;
    let finishRead!: (response: Response) => void;
    let suggestionsSaved = 0;
    let revoke = false;
    let persistedExclusions: string[] = [];
    let reads = 0;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.endsWith("/save")) suggestionsSaved += 1;
      if (init?.method === "PUT") return new Promise<Response>((resolve, reject) => {
        acknowledge = resolve;
        loseAcknowledgment = reject;
      });
      reads += 1;
      if (reads === 3) return new Promise<Response>((resolve) => { finishRead = resolve; });
      return Response.json({ excludedProviders: persistedExclusions, meteredComboIds: revoke ? [] : ["opus"] });
    }) as typeof fetch;
    try {
      const view = (combos: ComboItem[]) => <LanguageProvider><WorkspaceSuggestions sendWrite={sendToTest} guardWrite={sendAlways}
        active apiBase="/test" combos={combos} providers={PROVIDERS} models={catalog}
        quotaReports={null} quotaNow={0} lockedComboId={null} onRefresh={() => {}}
      /></LanguageProvider>;
      await mount(view([existing]));
      expect(button(card("opus"), "Add to combo").disabled).toBe(false);
      await act(async () => { button(card(draftModel), "Generate").click(); });
      const draft = card(draftModel).querySelector<HTMLElement>(".rb-suggest-draft")!;
      await act(async () => { draft.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
      const add = button(card("opus"), "Add to combo");
      const save = button(draft, "Save combo");
      // Happy DOM does not include inherited fieldset state in :disabled.
      const isDisabled = (control: HTMLButtonElement) => control.disabled || !!control.closest("fieldset[disabled]");
      expect(isDisabled(add)).toBe(false);
      expect(isDisabled(save)).toBe(false);
      await act(async () => { host.querySelector<HTMLButtonElement>(".rb-suggest-exclude-toggle")!.click(); });
      const vertex = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
        .find((input) => input.closest("label")?.textContent?.includes("Vertex"))!;
      await act(async () => { vertex.click(); });

      const expectActionsDisabled = async () => {
        expect(isDisabled(add)).toBe(true);
        expect(isDisabled(save)).toBe(true);
        await act(async () => { add.click(); save.click(); });
        expect(suggestionsSaved).toBe(0);
        expect(existing.targets.map(({ provider }) => provider)).toEqual(["kimi"]);
      };
      await expectActionsDisabled();
      expect(card("opus").textContent).toContain("Vertex");

      revoke = ack === "delayed";
      await act(async () => { root!.render(view([{ ...existing }])); });
      await expectActionsDisabled();
      persistedExclusions = revoke ? [] : ["google-vertex"];
      await act(async () => {
        if (ack === "delayed") {
          acknowledge(Response.json({ excludedProviders: ["google-vertex"], meteredComboIds: ["opus"] }));
        } else {
          loseAcknowledgment(new Error("lost acknowledgment"));
        }
      });

      expect(reads).toBe(3);
      await expectActionsDisabled();
      await act(async () => {
        finishRead(ack === "lost with read failure"
          ? new Response(null, { status: 500 })
          : Response.json({ excludedProviders: persistedExclusions, meteredComboIds: revoke ? [] : ["opus"] }));
      });

      if (ack === "lost with read failure") {
        expect(host.querySelector('[role="alert"]')?.textContent).toContain("Could not load");
        expect(host.textContent).not.toContain("Add to combo");
        await act(async () => { button(host, "Retry").click(); });
        expect(isDisabled(button(card("opus"), "Add to combo"))).toBe(false);
        expect(card("opus").textContent).not.toContain("Vertex");
      } else if (revoke) {
        expect(button(card("opus"), "Add to combo").disabled).toBe(true);
        expect(card("opus").textContent).toContain("ocx combo update opus --allow-metered-targets on");
        expect(card("opus").textContent).toContain("Vertex");
      } else {
        expect(isDisabled(button(card("opus"), "Add to combo"))).toBe(false);
        expect(isDisabled(save)).toBe(false);
        expect(card("opus").textContent).not.toContain("Vertex");
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("new cards and drafts include paid Vertex and API-key members", async () => {
    const name = "kimi-k3-1-pro";
    await mount(<LanguageProvider><ComboSuggestions
      combos={[]} models={models(["kimi", "xai", "google-vertex", "anthropic-apikey"].map((provider) => [provider, name]))}
      providers={PROVIDERS} hiddenModels={new Set()} remainingPercent={() => undefined}
      validate={() => null} errorText={() => "bad"}
      onCreate={async () => ({ ok: true })} onExtend={async () => ({ ok: true })}
    /></LanguageProvider>);
    const suggestion = card(name);
    expect(suggestion.querySelectorAll(".rb-order-item")).toHaveLength(4);
    await act(async () => { button(suggestion, "Generate").click(); });
    expect(suggestion.querySelectorAll(".rb-suggest-members li")).toHaveLength(4);
  });

  for (const excluded of [false, true]) {
    test(`applies persisted suggestion policy after a conflict (excluded: ${excluded})`, async () => {
      const originalFetch = globalThis.fetch;
      const name = "kimi-k3-1-pro";
      const existing = combo("opus", [["kimi", name]], { allowMeteredTargets: true });
      const catalog = models(excluded
        ? [["kimi", name], ["google-vertex", name], ["xai", name], ["anthropic-apikey", name]]
        : [["kimi", name], ["google-vertex", name]]);
      let refreshCount = 0;
      let persistedConsent = true;
      let persistedExclusions = excluded ? ["anthropic-apikey"] : [];
      globalThis.fetch = (async (url: string) => {
        if (url.endsWith("/api/combo-suggestions/save")) {
          persistedConsent = excluded;
          if (excluded) persistedExclusions = ["google-vertex"];
          return Response.json({ policy: {
            allowMeteredTargets: excluded,
            excludedProviders: excluded ? ["google-vertex"] : [],
          } }, { status: 409 });
        }
        return Response.json({ excludedProviders: persistedExclusions, meteredComboIds: persistedConsent ? ["opus"] : [] });
      }) as typeof fetch;
      try {
        const view = (allowMeteredTargets: boolean) => <LanguageProvider><WorkspaceSuggestions sendWrite={sendToTest} guardWrite={sendAlways}
          active apiBase="/test" combos={[{ ...existing, allowMeteredTargets }]} providers={PROVIDERS}
          models={catalog}
          quotaReports={null} quotaNow={0} lockedComboId={null}
          onRefresh={() => { refreshCount += 1; }}
        /></LanguageProvider>;
        await mount(view(true));
        const extension = card("opus");
        expect(extension.textContent).toContain("Vertex");
        await act(async () => { button(extension, "Add to combo").click(); });
        expect(host.querySelector('[role="alert"]')?.textContent).toContain("Suggestion settings changed");
        if (excluded) {
          expect(card("opus").textContent).not.toContain("Vertex");
          const filter = host.querySelector<HTMLButtonElement>(".rb-suggest-exclude-toggle")!;
          expect(filter.textContent).toContain("Vertex");
          expect(filter.textContent).not.toContain("Anthropic");
          await act(async () => { filter.click(); });
          const selectedProviders = [...host.querySelectorAll('input[type="checkbox"]:checked')]
            .map((input) => input.closest("label")?.textContent);
          expect(selectedProviders).toEqual([expect.stringContaining("Vertex")]);
          expect(button(card("opus"), "Add to combo").disabled).toBe(false);
          persistedConsent = false;
          await act(async () => { root!.render(view(false)); });
          expect(button(card("opus"), "Add to combo").disabled).toBe(true);
          expect(card("opus").textContent).toContain("ocx combo update opus --allow-metered-targets on");
        } else {
          expect(button(card("opus"), "Add to combo").disabled).toBe(true);
          expect(card("opus").textContent).toContain("ocx combo update opus --allow-metered-targets on");
        }
        persistedConsent = true;
        await act(async () => { root!.render(view(true)); });
        expect(button(card("opus"), "Add to combo").disabled).toBe(false);
        expect(refreshCount).toBe(1);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  }

  test("a suggestion or an exclusion that cannot be recorded is not sent", async () => {
    const originalFetch = globalThis.fetch;
    const name = "kimi-k3-1-pro";
    const writes: string[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (init?.method) writes.push(`${init.method} ${url}`);
      return Response.json({ excludedProviders: [], meteredComboIds: ["opus"] });
    }) as typeof fetch;
    try {
      let guarded = 0;
      await mount(<LanguageProvider><WorkspaceSuggestions sendWrite={sendToTest} guardWrite={async () => { guarded += 1; return null; }}
        active apiBase="/test" combos={[combo("opus", [["kimi", name]], { allowMeteredTargets: true })]} providers={PROVIDERS}
        models={models([["kimi", name], ["google-vertex", name]])}
        quotaReports={null} quotaNow={0} lockedComboId={null} onRefresh={() => {}}
      /></LanguageProvider>);
      await act(async () => { button(card("opus"), "Add to combo").click(); });
      await act(async () => { host.querySelector<HTMLButtonElement>(".rb-suggest-exclude-toggle")!.click(); });
      await act(async () => { host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
      expect([guarded, writes]).toEqual([2, []]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test.each([
    ["not json", 2, "Could not save combo."],
    ["null", 2, "Could not save combo."],
    ['{"error":"changed","code":"suggestion_combo_changed"}', 0, "Suggestion settings changed"],
    ['{"error":"unavailable","code":"config_unavailable"}', 0, "Suggestion settings changed"],
  ] as const)("a suggestion and an exclusion refused with 409 %s report %i unknown outcomes", async (body, unknown, alert) => {
    const originalFetch = globalThis.fetch;
    const name = "kimi-k3-1-pro";
    globalThis.fetch = (async (_url: string, init?: RequestInit) => init?.method
      ? new Response(body, { status: 409 })
      : Response.json({ excludedProviders: [], meteredComboIds: ["opus"] })) as typeof fetch;
    try {
      let reported = 0;
      await mount(<LanguageProvider><WorkspaceSuggestions sendWrite={sendToTest} guardWrite={sendAlways}
        active apiBase="/test" combos={[combo("opus", [["kimi", name]], { allowMeteredTargets: true })]} providers={PROVIDERS}
        models={models([["kimi", name], ["google-vertex", name]])}
        quotaReports={null} quotaNow={0} lockedComboId={null} onRefresh={() => {}} onUnknownOutcome={() => { reported += 1; }}
      /></LanguageProvider>);
      await act(async () => { button(card("opus"), "Add to combo").click(); });
      expect(host.querySelector(".rb-row-message")?.textContent).toContain(alert);
      await act(async () => { host.querySelector<HTMLButtonElement>(".rb-suggest-exclude-toggle")!.click(); });
      await act(async () => { host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
      expect(reported).toBe(unknown);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("failed exclusions hide actions until a successful retry", async () => {
    const originalFetch = globalThis.fetch;
    const pending: Array<(response: Response) => void> = [];
    globalThis.fetch = (() => new Promise<Response>((resolve) => pending.push(resolve))) as typeof fetch;
    try {
      await mount(<LanguageProvider><WorkspaceSuggestions sendWrite={sendToTest} guardWrite={sendAlways}
        active apiBase="/test" combos={[]} providers={PROVIDERS}
        models={models([["kimi", "kimi-x"], ["xai", "kimi-x"]])}
        quotaReports={null} quotaNow={0} lockedComboId={null} onRefresh={() => {}}
      /></LanguageProvider>);
      const visibleButtons = () => [...host.querySelectorAll("button")].map((item) => item.textContent?.trim());
      expect(visibleButtons()).not.toContain("Generate");
      await act(async () => { pending.shift()!(new Response(null, { status: 500 })); });
      expect(visibleButtons()).not.toContain("Generate");
      expect(host.querySelector('[role="alert"]')?.textContent).toContain("Could not load");
      await act(async () => { button(host, "Retry").click(); });
      await act(async () => { pending.shift()!(Response.json({ excludedProviders: [], meteredComboIds: [] })); });
      expect(visibleButtons()).toContain("Generate");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("after dismissing the last card the exclusion control still works", async () => {
    exclusionWrites.length = 0;
    await render([], []);
    await act(async () => { button(card("kimi-k3-1-pro"), "Dismiss").click(); });
    await act(async () => { button(card("gemini-3.8-flash"), "Dismiss").click(); });
    expect(host.querySelectorAll(".rb-suggest-card")).toHaveLength(0);
    await act(async () => { button(host, "Exclude providers…").click(); });
    await act(async () => { host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
    expect(exclusionWrites[0]?.[1]).toBe(true);
  });

  test("without an exclusion handler there is no exclude control", async () => {
    await render();
    expect(host.querySelector(".rb-suggest-exclude")).toBeNull();
  });
});

test("generated ids remain valid when a long model name collides", () => {
  const base = "a".repeat(64);
  const generated = freeComboId(base + "b", [combo(base, [])]);
  expect(isValidComboId(generated)).toBe(true);
  expect(generated).toBe("a".repeat(62) + "-2");
});

test("another model on the same provider does not hide a missing channel", () => {
  const name = "kimi-k3-1-pro";
  const [suggestion] = suggest({
    combos: [combo(name, [["kimi", name], ["xai", "gpt-6-luna"]])],
    models: models([["kimi", name], ["xai", name]]),
  });
  expect(suggestion?.kind).toBe("extend");
  expect(suggestion?.members.map(({ provider, model }) => [provider, model])).toEqual([["xai", name]]);
});

test("only consented extension previews mark added targets metered", () => {
  const member = { provider: "google-vertex", model: "kimi-k3-1-pro", tier: "vertex" } as const;
  expect(suggestionDraft("opus", [member])).toMatchObject({ allowMeteredTargets: true, targets: [{ metered: true }] });
  const current = combo("opus", [["kimi", member.model]]);
  expect(extendedCombo(current, [member], () => "own-subscription").targets).toEqual(current.targets);
  const extension = extendedCombo({ ...current, allowMeteredTargets: true }, [member], () => "own-subscription");
  expect(extension.targets.map(({ metered }) => metered)).toEqual([undefined, true]);
});
