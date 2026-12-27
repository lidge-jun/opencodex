import { describe, expect, test } from "bun:test";
import {
  applyActiveAccountReauth,
  binProviderStatus,
  buildProviderWorkspace,
  hideRedundantChatGptForwardProviders,
  isAccountProvider,
  isFreeProvider,
  providerSupportsLiveModelDiscovery,
  providerTier,
  sortWorkspaceItems,
  type WorkspaceItem,
  type WorkspaceProvider,
} from "../../gui/src/provider-workspace/catalog";
import {
  buildAttentionItems,
  buildMostUsedProviders,
  countAvailableModels,
  formatRelativeTime,
  formatRequestCount,
  formatTokenCount,
  parseAvailableModels,
  parseSelectedModels,
  relativeTimeLabelsFromT,
} from "../../gui/src/provider-workspace/usage";
import {
  formatNamespacedModelId,
  formatProviderDisplayName,
  isCatalogProviderId,
  providerIconSrc,
} from "../../gui/src/provider-icons";
import { en } from "../../gui/src/i18n/en";
import { interpolate, type TFn } from "../../gui/src/i18n/shared";
import {
  bucketPresets,
  filterPresets,
  presetTier,
  noteNeedsReveal,
  matchesCatalogQuery,
  sortCatalogMatches,
  filterAccountRows,
  dropPresetsCoveredByAccounts,
  type CatalogPreset,
} from "../../gui/src/components/provider-catalog/provider-presets";
import { isLocalProvider, providerKind } from "../../gui/src/provider-workspace/kind";

const englishT: TFn = (key, vars) => interpolate(en[key], vars);

/** Base defaults matching a minimal, unconfigured provider value. */
function prov(overrides: Partial<WorkspaceProvider> = {}): WorkspaceProvider {
  return {
    adapter: "openai-chat",
    baseUrl: "https://api.example.com/v1",
    hasApiKey: false,
    ...overrides,
  };
}

/** The canonical single-provider Codex passthrough shape. */
function forwardProv(overrides: Partial<WorkspaceProvider> = {}): WorkspaceProvider {
  return prov({
    adapter: "openai-responses",
    authMode: "forward",
    baseUrl: "https://chatgpt.com/backend-api/codex",
    ...overrides,
  });
}

describe("applyActiveAccountReauth", () => {
  test("Vertex discovery remains configurable independently of its saved setting", () => {
    const provider = { adapter: "google", baseUrl: "https://aiplatform.googleapis.com", googleMode: "vertex" } as const;
    expect(providerSupportsLiveModelDiscovery("renamed-vertex", provider)).toBe(true);
    expect(providerSupportsLiveModelDiscovery("renamed-vertex", { ...provider, liveModels: false })).toBe(true);
    expect(providerSupportsLiveModelDiscovery("renamed-vertex", { ...provider, liveModels: true })).toBe(true);
  });
  test("Vertex host and marker credentials have an unverified group", () => {
    const vertex = { adapter: "google", baseUrl: "https://aiplatform.googleapis.com", authMode: "key", googleMode: "vertex" } as const;
    const sections = buildProviderWorkspace({
      ambient: { ...vertex, hasApiKey: false, vertexCredentialKind: "ambient" },
      marker: { ...vertex, hasApiKey: true, vertexCredentialKind: "marker" },
      key: { ...vertex, hasApiKey: true, vertexCredentialKind: "api-key" },
    } as never);
    expect(sections.unverified.map(p => p.name)).toEqual(["ambient", "marker"]);
    expect(sections.needsSetup).toEqual([]);
    expect(sections.ready.map(p => p.name)).toEqual(["key"]);
  });
  test("canonical legacy Vertex with a pinned old URL is still unverified", () => {
    const sections = buildProviderWorkspace({ "google-vertex": {
      adapter: "google", baseUrl: "https://legacy.example/v1", authMode: "key", hasApiKey: false,
    } } as never);
    expect(sections.unverified.map(p => p.name)).toEqual(["google-vertex"]);
    const mismatchedAdapter = buildProviderWorkspace({ "google-vertex": {
      adapter: "openai-chat", baseUrl: "https://legacy.example/v1", authMode: "key", hasApiKey: true, vertexCredentialKind: "marker",
    } } as never);
    expect(mismatchedAdapter.unverified.map(p => p.name)).toEqual(["google-vertex"]);
  });
  test("tags ready provider when active account needs reauth without moving sections", () => {
    const sections = buildProviderWorkspace({
      anthropic: prov({ authMode: "oauth" }),
      keyed: prov({ authMode: "key", hasApiKey: true }),
    });
    expect(sections.ready.map(p => p.name)).toContain("anthropic");
    const next = applyActiveAccountReauth(sections, { anthropic: true });
    expect(next.ready.map(p => p.name)).toContain("anthropic");
    expect(next.needsSetup.map(p => p.name)).not.toContain("anthropic");
    expect(next.ready.find(p => p.name === "anthropic")?.activeNeedsReauth).toBe(true);
    expect(next.ready.map(p => p.name)).toContain("keyed");
  });

  test("leaves provider ready when only inactive accounts would need reauth (map false/absent)", () => {
    const sections = buildProviderWorkspace({
      anthropic: prov({ authMode: "oauth" }),
    });
    const next = applyActiveAccountReauth(sections, { anthropic: false });
    expect(next.ready.map(p => p.name)).toContain("anthropic");
    expect(next.needsSetup.map(p => p.name)).not.toContain("anthropic");
    expect(next.ready.find(p => p.name === "anthropic")?.activeNeedsReauth).toBeUndefined();
  });

  test("does not move disabled providers", () => {
    const sections = buildProviderWorkspace({
      anthropic: prov({ authMode: "oauth", disabled: true }),
    });
    const next = applyActiveAccountReauth(sections, { anthropic: true });
    expect(next.disabled.map(p => p.name)).toContain("anthropic");
    expect(next.needsSetup.map(p => p.name)).not.toContain("anthropic");
  });

  test("tagged ready items keep section membership; binProviderStatus is needs-setup", () => {
    const sections = buildProviderWorkspace({
      anthropic: prov({ authMode: "oauth" }),
    });
    const next = applyActiveAccountReauth(sections, { anthropic: true });
    const tagged = next.ready.find(p => p.name === "anthropic");
    expect(tagged?.activeNeedsReauth).toBe(true);
    expect(binProviderStatus(tagged!)).toBe("needs-setup");
    expect(binProviderStatus(prov({ authMode: "oauth" }))).toBe("ready");
  });
});

describe("catalog: section membership", () => {
  test("disabled providers always land in disabled", () => {
    const sections = buildProviderWorkspace({
      a: prov({ authMode: "key", hasApiKey: true, disabled: true }),
      b: prov({ authMode: "oauth", disabled: true }),
    });
    expect(sections.disabled.map(p => p.name)).toEqual(["a", "b"]);
    expect(sections.ready).toEqual([]);
  });

  test("readiness rules: keyOptional/oauth/forward/local/loopback/hasApiKey are ready; bare key is needsSetup", () => {
    const sections = buildProviderWorkspace({
      keyless: prov({ keyOptional: true }),
      oauth: prov({ authMode: "oauth" }),
      forward: forwardProv(),
      // Defensive-only: dev wire never emits authMode "local"; pair with loopback.
      local: prov({ authMode: "local", baseUrl: "http://localhost:11434/v1" }),
      loopback: prov({ baseUrl: "http://127.0.0.1:8000/v1" }),
      keyed: prov({ authMode: "key", hasApiKey: true }),
      missing: prov({ authMode: "key", hasApiKey: false }),
    });
    expect(sections.ready.map(p => p.name)).toEqual(["keyless", "oauth", "forward", "local", "loopback", "keyed"]);
    expect(sections.needsSetup.map(p => p.name)).toEqual(["missing"]);
  });

  test("binProviderStatus matches buildProviderWorkspace binning", () => {
    expect(binProviderStatus(prov({ disabled: true }))).toBe("disabled");
    expect(binProviderStatus(prov({ authMode: "oauth" }))).toBe("ready");
    expect(binProviderStatus(prov({ authMode: "key" }))).toBe("needs-setup");
  });

  test("loopback readiness is unconfounded: localhost/IPv4/IPv6 hosts alone make ready; malformed URLs never throw", () => {
    expect(binProviderStatus(prov({ baseUrl: "http://localhost:11434/v1" }))).toBe("ready");
    expect(binProviderStatus(prov({ baseUrl: "http://127.0.0.1:8000/v1" }))).toBe("ready");
    expect(binProviderStatus(prov({ baseUrl: "http://[::1]:1234/v1" }))).toBe("ready");
    // Non-loopback hosts and malformed URLs stay needs-setup without throwing.
    expect(binProviderStatus(prov({ baseUrl: "http://192.168.1.10:8000/v1" }))).toBe("needs-setup");
    expect(binProviderStatus(prov({ baseUrl: "not a url at all" }))).toBe("needs-setup");
    expect(binProviderStatus(prov({ baseUrl: "" }))).toBe("needs-setup");
  });

  test("NVIDIA duality: freeTier alone is needs-setup (key still required); with a key it is ready and free", () => {
    const keyless = prov({ authMode: "key", freeTier: true });
    expect(binProviderStatus(keyless)).toBe("needs-setup");
    const keyed = prov({ authMode: "key", freeTier: true, hasApiKey: true });
    expect(binProviderStatus(keyed)).toBe("ready");
    expect(providerTier("nvidia", keyed)).toBe("free");
  });
});

describe("catalog: three-way tiers", () => {
  test("forward passthrough is NOT free — it is an account provider", () => {
    expect(isFreeProvider(forwardProv())).toBe(false);
    expect(isAccountProvider("openai", forwardProv())).toBe(true);
    expect(isAccountProvider("openai-multi", forwardProv())).toBe(false);
    expect(isAccountProvider("chatgpt", forwardProv())).toBe(false);
    expect(providerTier("openai", forwardProv())).toBe("accounts");
  });

  test("non-canonical names or shapes are not account providers", () => {
    expect(isAccountProvider("someproxy", forwardProv())).toBe(false);
    expect(isAccountProvider("openai", forwardProv({ baseUrl: "https://evil.example.com/backend-api/codex" }))).toBe(false);
    expect(isAccountProvider("openai", forwardProv({ adapter: "openai-chat" }))).toBe(false);
    expect(isAccountProvider("openai", forwardProv({ authMode: "key" }))).toBe(false);
    // Literal id matching: case variants are user-defined providers, not built-ins.
    expect(isAccountProvider("OpenAI", forwardProv())).toBe(false);
    expect(isAccountProvider("OPENAI-MULTI", forwardProv())).toBe(false);
    // Strict shape casing: uppercase adapter/authMode must NOT match (dev mirrors === compare).
    expect(isAccountProvider("openai", forwardProv({ adapter: "OPENAI-RESPONSES" }))).toBe(false);
    expect(isAccountProvider("openai", forwardProv({ authMode: "FORWARD" }))).toBe(false);
  });

  test("canonical base URL matching is strict: trailing slashes ok, userinfo/query/hash rejected", () => {
    expect(isAccountProvider("openai", forwardProv({ baseUrl: "https://chatgpt.com/backend-api/codex/" }))).toBe(true);
    expect(isAccountProvider("openai", forwardProv({ baseUrl: "https://chatgpt.com/backend-api/codex?x=1" }))).toBe(false);
    expect(isAccountProvider("openai", forwardProv({ baseUrl: "https://user:pw@chatgpt.com/backend-api/codex" }))).toBe(false);
    expect(isAccountProvider("openai", forwardProv({ baseUrl: "https://chatgpt.com/backend-api/codex#frag" }))).toBe(false);
    expect(isAccountProvider("openai", forwardProv({ baseUrl: "not a url" }))).toBe(false);
  });

  test("free classification: freeTier, keyOptional, loopback; accounts wins over free", () => {
    expect(isFreeProvider(prov({ freeTier: true }))).toBe(true);
    expect(isFreeProvider(prov({ keyOptional: true }))).toBe(true);
    expect(isFreeProvider(prov({ baseUrl: "http://[::1]:8080/v1" }))).toBe(true);
    expect(isFreeProvider(prov())).toBe(false);
    expect(providerTier("nvidia", prov({ freeTier: true }))).toBe("free");
    expect(providerTier("venice", prov({ authMode: "key", hasApiKey: true }))).toBe("paid");
    // Accounts precedence pinned: a canonical provider that ALSO carries freeTier is accounts.
    expect(providerTier("openai", forwardProv({ freeTier: true }))).toBe("accounts");
  });

  test("ready items carry their tier; needsSetup/disabled do not", () => {
    const sections = buildProviderWorkspace({
      openai: forwardProv(),
      nvidia: prov({ freeTier: true, authMode: "key", hasApiKey: true }),
      venice: prov({ authMode: "key", hasApiKey: true }),
      missing: prov({ authMode: "key" }),
      off: prov({ disabled: true }),
    });
    const tiers = Object.fromEntries(sections.ready.map(item => [item.name, item.tier]));
    expect(tiers).toEqual({ openai: "accounts", nvidia: "free", venice: "paid" });
    expect(sections.needsSetup[0]?.tier).toBeUndefined();
    expect(sections.disabled[0]?.tier).toBeUndefined();
  });
});

describe("catalog: sorting", () => {
  const items: WorkspaceItem[] = [
    { ...prov({ authMode: "key", hasApiKey: true }), name: "zeta", tier: "paid" },
    { ...prov({ freeTier: true }), name: "alpha", tier: "free" },
    { ...forwardProv(), name: "openai", tier: "accounts" },
  ];

  test("az / za are name sorts", () => {
    expect(sortWorkspaceItems(items, "az").map(i => i.name)).toEqual(["alpha", "openai", "zeta"]);
    expect(sortWorkspaceItems(items, "za").map(i => i.name)).toEqual(["zeta", "openai", "alpha"]);
  });

  test("free-paid puts free first; paid-free inverts; accounts sort with paid in free-paid mode", () => {
    expect(sortWorkspaceItems(items, "free-paid")[0]?.name).toBe("alpha");
    expect(sortWorkspaceItems(items, "paid-free").map(i => i.name).at(-1)).toBe("alpha");
  });

  test("accounts-first ranks accounts, then free, then paid", () => {
    expect(sortWorkspaceItems(items, "accounts-first").map(i => i.name)).toEqual(["openai", "alpha", "zeta"]);
  });

  test("does not mutate the input array", () => {
    const before = items.map(i => i.name);
    sortWorkspaceItems(items, "az");
    expect(items.map(i => i.name)).toEqual(before);
  });

  test("case-equal names sort stably and paid-free breaks ties alphabetically", () => {
    const caseItems: WorkspaceItem[] = [
      { ...prov(), name: "Alpha", tier: "paid" },
      { ...prov(), name: "alpha", tier: "paid" },
      { ...prov({ freeTier: true }), name: "beta", tier: "free" },
      { ...prov(), name: "aardvark", tier: "paid" },
    ];
    // sensitivity "base" treats Alpha/alpha as equal — original order preserved (stable sort).
    expect(sortWorkspaceItems(caseItems, "az").map(i => i.name)).toEqual(["aardvark", "Alpha", "alpha", "beta"]);
    expect(sortWorkspaceItems(caseItems, "za").map(i => i.name)).toEqual(["beta", "Alpha", "alpha", "aardvark"]);
    // paid-free: paid block first, alphabetical within the block, free last.
    expect(sortWorkspaceItems(caseItems, "paid-free").map(i => i.name)).toEqual(["aardvark", "Alpha", "alpha", "beta"]);
  });
});

describe("catalog: chatgpt hiding", () => {
  test("hides legacy chatgpt only when canonical openai covers the same passthrough", () => {
    const both = { openai: forwardProv(), chatgpt: forwardProv() };
    expect(Object.keys(hideRedundantChatGptForwardProviders(both))).toEqual(["openai"]);

    const chatgptOnly = { chatgpt: forwardProv() };
    expect(Object.keys(hideRedundantChatGptForwardProviders(chatgptOnly))).toEqual(["chatgpt"]);

    const nonCanonical = { openai: prov({ authMode: "key" }), chatgpt: forwardProv() };
    expect(Object.keys(hideRedundantChatGptForwardProviders(nonCanonical)).sort()).toEqual(["chatgpt", "openai"]);
  });

  test("hiding keeps a repointed chatgpt and never mutates the input map", () => {
    // chatgpt repointed to a different base URL is NOT redundant — both rows stay.
    const repointed = { openai: forwardProv(), chatgpt: forwardProv({ baseUrl: "https://proxy.example.com/backend-api/codex" }) };
    expect(Object.keys(hideRedundantChatGptForwardProviders(repointed)).sort()).toEqual(["chatgpt", "openai"]);

    // The input map is never mutated even when hiding applies.
    const both = { openai: forwardProv(), chatgpt: forwardProv() };
    const out = hideRedundantChatGptForwardProviders(both);
    expect(Object.keys(both).sort()).toEqual(["chatgpt", "openai"]);
    expect(out).not.toBe(both);
  });

});

describe("usage: model parsing", () => {
  test("parseAvailableModels/parseSelectedModels filter non-strings and malformed shapes", () => {
    const data = { available: { a: ["m1", "m2", 3], b: "nope" }, selected: { a: ["m1"] } };
    expect(parseAvailableModels(data)).toEqual({ a: ["m1", "m2"] });
    expect(parseSelectedModels(data)).toEqual({ a: ["m1"] });
    expect(parseAvailableModels(null)).toEqual({});
    expect(parseSelectedModels([])).toEqual({});
    expect(countAvailableModels(data)).toEqual({ a: 2 });
  });
});

describe("usage: most-used and attention", () => {
  test("buildMostUsedProviders sorts by requests desc, name asc, and drops zero rows", () => {
    const out = buildMostUsedProviders({
      b: { requests: 5, totalTokens: 100 },
      a: { requests: 5 },
      z: { requests: 9 },
      idle: { requests: 0 },
      unknown: {},
    });
    expect(out.map(p => p.name)).toEqual(["z", "a", "b"]);
  });

  test("buildMostUsedProviders drops negative and non-number request values", () => {
    const out = buildMostUsedProviders({
      good: { requests: 3 },
      negative: { requests: -5 },
      weird: { requests: "many" as unknown as number },
    });
    expect(out.map(p => p.name)).toEqual(["good"]);
  });

  test("buildAttentionItems: needsSetup always listed, disabled only with an override reason", () => {
    const sections = buildProviderWorkspace({
      missing: prov({ authMode: "key" }),
      off: prov({ disabled: true }),
      silent: prov({ disabled: true }),
    });
    const items = buildAttentionItems(sections, { off: "Quota exhausted" });
    expect(items).toEqual([
      { name: "missing", reason: "Missing credentials" },
      { name: "off", reason: "Quota exhausted" },
    ]);
  });

  test("buildAttentionItems: override wins for needsSetup, ready never listed, needsSetup precedes disabled", () => {
    const sections = buildProviderWorkspace({
      healthy: prov({ authMode: "oauth" }),
      missing: prov({ authMode: "key" }),
      off: prov({ disabled: true }),
      silent: prov({ disabled: true }),
    });
    const items = buildAttentionItems(sections, { missing: "Key was revoked", off: "Quota exhausted", healthy: "should never appear" });
    expect(items).toEqual([
      { name: "missing", reason: "Key was revoked" },
      { name: "off", reason: "Quota exhausted" },
    ]);
    expect(items.some(i => i.name === "healthy")).toBe(false);
    expect(items.some(i => i.name === "silent")).toBe(false);
  });

  test("buildAttentionItems: activeNeedsReauth uses reauth reason", () => {
    const base = buildProviderWorkspace({
      anthropic: prov({ authMode: "oauth" }),
      missing: prov({ authMode: "key" }),
    });
    const sections = applyActiveAccountReauth(base, { anthropic: true });
    const items = buildAttentionItems(sections, {});
    expect(items).toEqual([
      { name: "anthropic", reason: "Active account needs re-authentication" },
      { name: "missing", reason: "Missing credentials" },
    ]);
  });
});

describe("usage: relative time", () => {
  const now = Date.parse("2026-07-17T12:00:00Z");

  test("thresholds: just now, minutes, hours, days, not checked", () => {
    expect(formatRelativeTime(now - 30_000, now)).toBe("Just now");
    expect(formatRelativeTime(now - 5 * 60_000, now)).toBe("5m ago");
    expect(formatRelativeTime(now - 3 * 3_600_000, now)).toBe("3h ago");
    expect(formatRelativeTime(now - 49 * 3_600_000, now)).toBe("2d ago");
    expect(formatRelativeTime(undefined, now)).toBe("Not checked");
    expect(formatRelativeTime(Number.NaN, now)).toBe("Not checked");
    // Exact boundaries: 59m59s is minutes; 60m is hours; 23h59m is hours; 24h is days.
    expect(formatRelativeTime(now - (60 * 60_000 - 1_000), now)).toBe("59m ago");
    expect(formatRelativeTime(now - 60 * 60_000, now)).toBe("1h ago");
    expect(formatRelativeTime(now - (24 * 3_600_000 - 1_000), now)).toBe("23h ago");
    expect(formatRelativeTime(now - 24 * 3_600_000, now)).toBe("1d ago");
    // Future timestamps clamp to "Just now".
    expect(formatRelativeTime(now + 60_000, now)).toBe("Just now");
    // Exact millisecond edges at each unit boundary.
    expect(formatRelativeTime(now - 59_999, now)).toBe("Just now");
    expect(formatRelativeTime(now - 60_000, now)).toBe("1m ago");
    expect(formatRelativeTime(now - 3_599_999, now)).toBe("59m ago");
    expect(formatRelativeTime(now - 3_600_000, now)).toBe("1h ago");
    expect(formatRelativeTime(now - 86_399_999, now)).toBe("23h ago");
    expect(formatRelativeTime(now - 86_400_000, now)).toBe("1d ago");
  });

  test("all three overload shapes: now-only, labels+now, bare", () => {
    const labels = relativeTimeLabelsFromT((key, vars) => `${key}:${vars?.n ?? ""}`);
    expect(formatRelativeTime(now - 2 * 60_000, now)).toBe("2m ago");
    expect(formatRelativeTime(now - 2 * 60_000, labels, now)).toBe("time.minutesAgo:2");
    expect(formatRelativeTime(Date.now())).toBe("Just now");
  });

  test("relativeTimeLabelsFromT wires the translator keys", () => {
    const labels = relativeTimeLabelsFromT((key, vars) => `${key}:${vars?.n ?? ""}`);
    expect(labels.justNow).toBe("time.justNow:");
    expect(labels.minutesAgo(4)).toBe("time.minutesAgo:4");
    expect(formatRelativeTime(now - 5 * 60_000, labels, now)).toBe("time.minutesAgo:5");
  });
});

describe("usage: count formatting", () => {
  test("en formatting tiers", () => {
    expect(formatRequestCount(undefined)).toBe("\u2014");
    expect(formatRequestCount(999)).toBe("999");
    expect(formatRequestCount(1_500)).toBe("1.5k");
    expect(formatRequestCount(2_500_000)).toBe("2.5M");
    expect(formatRequestCount(3_000_000_000)).toBe("3B");
    expect(formatTokenCount(1_500)).toBe("1.5k");
  });

  test("characterization: threshold edges and trailing-zero behavior", () => {
    // k/M tiers keep one decimal even when .0 (en); B tier trims trailing zeros.
    expect(formatRequestCount(1_000)).toBe("1.0k");
    expect(formatRequestCount(999_999)).toBe("1000.0k");
    expect(formatRequestCount(1_000_000)).toBe("1.0M");
    expect(formatRequestCount(1_200_000_000)).toBe("1.2B");
    expect(formatRequestCount(1_000_000_000)).toBe("1B");
  });

  test("de characterization: comma decimals, unit labels, locale prefix normalization", () => {
    // de trims a trailing ,0 (trimDe) — unlike en, which keeps 1.0k.
    expect(formatRequestCount(1_000, "de")).toBe("1 Tsd.");
    // Mrd. uses toFixed(2) and trimDe only strips a FULL ,00 — 1,20 stays.
    expect(formatRequestCount(1_200_000_000, "de")).toBe("1,20 Mrd.");
    expect(formatRequestCount(1_500, "DE")).toBe("1,5 Tsd.");
    expect(formatRequestCount(1_500, "de-AT")).toBe("1,5 Tsd.");
    // Non-de locales fall back to en rules.
    expect(formatRequestCount(1_500, "fr")).toBe("1.5k");
  });

  test("de formatting uses comma decimals and German unit labels", () => {
    expect(formatRequestCount(1_500, "de")).toBe("1,5 Tsd.");
    expect(formatRequestCount(2_500_000, "de-DE")).toBe("2,5 Mio.");
    expect(formatRequestCount(3_000_000_000, "de")).toBe("3 Mrd.");
  });

  test("characterization: de keeps the untrimmed 1,20 Mrd. while en trims to 1.2B", () => {
    // Deliberate asymmetry: de trimDe only strips ".0+" endings so "1.20" keeps its
    // trailing zero after comma-swap; en's /\.?0+$/ trims it. Pin so neither side is
    // silently "fixed" during a port.
    expect(formatRequestCount(1_200_000_000)).toBe("1.2B");
    expect(formatRequestCount(1_200_000_000, "de")).toBe("1,20 Mrd.");
    expect(formatRequestCount(1_230_000_000)).toBe("1.23B");
    expect(formatRequestCount(1_230_000_000, "de")).toBe("1,23 Mrd.");
  });
});

describe("provider-icons", () => {
  test("single OpenAI provider display names match the registry", () => {
    expect(formatProviderDisplayName("openai", englishT)).toBe("OpenAI (Codex login)");
    expect(formatProviderDisplayName("openai-apikey", englishT)).toBe("OpenAI API");
    expect(formatProviderDisplayName("chatgpt", englishT)).toBe("ChatGPT");
  });

  test("Command Code account and API-key presets use distinct display names", () => {
    expect(formatProviderDisplayName("command-code", englishT)).toBe("Command Code - Auth");
    expect(formatProviderDisplayName("commandcode", englishT)).toBe("Command Code - API");
    expect(isCatalogProviderId("command-code")).toBe(true);
    expect(isCatalogProviderId("commandcode")).toBe(true);
    expect(providerIconSrc("command-code")).toBe("/provider-icons/commandcode-color.svg");
    expect(providerIconSrc("commandcode")).toBe("/provider-icons/commandcode-color.svg");
  });

  test("namespaced model ids rewrite the Command Code provider prefix to a distinguishable slug", () => {
    expect(formatNamespacedModelId("command-code/deepseek-v4-flash", englishT)).toBe("commandcode-auth/deepseek-v4-flash");
    expect(formatNamespacedModelId("commandcode/deepseek-v4-flash", englishT)).toBe("commandcode-api/deepseek-v4-flash");
    // Redundant vendor prefix in the encoded model id is dropped for display.
    expect(formatNamespacedModelId("command-code/deepseek-deepseek-v4-flash", englishT)).toBe("commandcode-auth/deepseek-v4-flash");
    expect(formatNamespacedModelId("commandcode/deepseek-deepseek-v4-pro", englishT)).toBe("commandcode-api/deepseek-v4-pro");
    expect(formatNamespacedModelId("command-code/claude-fable-5", englishT)).toBe("commandcode-auth/claude-fable-5");
    // Other providers keep the raw route untouched.
    expect(formatNamespacedModelId("openai/gpt-5.5", englishT)).toBe("openai/gpt-5.5");
    expect(formatNamespacedModelId("my-custom/thing", englishT)).toBe("my-custom/thing");
    expect(formatNamespacedModelId("no-slash", englishT)).toBe("no-slash");
  });

  test("unknown simple ids are title-cased; mixedCase custom names pass through", () => {
    expect(formatProviderDisplayName("my-proxy", englishT)).toBe("My Proxy");
    expect(formatProviderDisplayName("MyProxy", englishT)).toBe("MyProxy");
  });

  test("catalog membership excludes legacy Multi and custom ids", () => {
    expect(isCatalogProviderId("openai-multi")).toBe(false);
    expect(isCatalogProviderId("my-proxy")).toBe(false);
  });

  test("commandcode maps to its own brand mark and display name", () => {
    expect(providerIconSrc("commandcode")).toBe("/provider-icons/commandcode-color.svg");
    expect(formatProviderDisplayName("commandcode", englishT)).toBe("Command Code - API");
  });
});

describe("add-provider catalog presets (WP050a)", () => {
  const preset = (overrides: Partial<CatalogPreset> & { id: string }): CatalogPreset => ({
    label: overrides.id,
    adapter: "openai-chat",
    baseUrl: "https://api.example.com/v1",
    auth: "key",
    ...overrides,
  });

  test("NVIDIA classifies Free while its auth remains key-required", () => {
    const nvidia = preset({ id: "nvidia", label: "NVIDIA NIM", baseUrl: "https://integrate.api.nvidia.com/v1", freeTier: true });
    expect(presetTier(nvidia)).toBe("free");
    // The WP010 distinction: free pricing does NOT imply keyless.
    expect(nvidia.auth).toBe("key");
    expect(nvidia.keyOptional).toBeUndefined();
  });

  test("the canonical openai forward preset classifies Accounts; custom rows default Paid; local classifies Free", () => {
    const openai = preset({
      id: "openai",
      adapter: "openai-responses",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      auth: "forward",
      codexAccountMode: "pool",
    });
    expect(presetTier(openai)).toBe("accounts");

    expect(presetTier(preset({ id: "my-custom" }))).toBe("paid");
    expect(presetTier(preset({ id: "ollama", auth: "local", baseUrl: "http://localhost:11434/v1" }))).toBe("free");
    expect(presetTier(preset({ id: "litellm", keyOptional: true }))).toBe("free");
    expect(presetTier(preset({ id: "xai", auth: "oauth" }))).toBe("paid");
  });

  test("bucketPresets partitions all five catalog tabs preserving input order and keeps OAuth out of Paid API", () => {
    const rows = [
      preset({ id: "venice" }),
      preset({ id: "claude-cli", adapter: "claude-cli", keyOptional: true }),
      preset({ id: "cursor-acp", adapter: "cursor-acp", keyOptional: true }),
      preset({ id: "openai", adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", auth: "forward" }),
      preset({ id: "xai", auth: "oauth", oauthProvider: "xai" }),
      preset({ id: "kimi-responses", adapter: "openai-responses", auth: "oauth", oauthProvider: "kimi" }),
      preset({ id: "nvidia", freeTier: true }),
      preset({ id: "groq" }),
      preset({ id: "ollama", auth: "local", baseUrl: "http://localhost:11434/v1" }),
      preset({ id: "vllm", baseUrl: "http://127.0.0.1:8000/v1" }),
    ];
    const buckets = bucketPresets(rows);
    expect(buckets.acp.map(p => p.id)).toEqual(["claude-cli", "cursor-acp"]);
    expect(buckets.accounts.map(p => p.id)).toEqual(["openai", "xai", "kimi-responses"]);
    expect(buckets.free.map(p => p.id)).toEqual(["nvidia"]);
    expect(buckets.paid.map(p => p.id)).toEqual(["venice", "groq"]);
    // The Local tab is a catalog-only split: a loopback base URL alone is enough, and a
    // local row must not also appear under Free even though `presetTier` still calls it free.
    expect(buckets.local.map(p => p.id)).toEqual(["ollama", "vllm"]);
    expect(presetTier(rows[8]!)).toBe("free");
  });

  // A forward guard, not a live case: `isAccountProvider` requires the exact ChatGPT base
  // URL, so no row is both accounts-tier and loopback today. This pins the ordering so a
  // future widening of that classifier cannot quietly move an account row into Local.
  test("the accounts classifier outranks the local peel", () => {
    const buckets = bucketPresets([
      preset({
        id: "openai",
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        auth: "forward",
      }),
      preset({ id: "lm-studio", auth: "local", baseUrl: "http://localhost:1234/v1" }),
    ]);
    expect(buckets.accounts.map(p => p.id)).toEqual(["openai"]);
    expect(buckets.local.map(p => p.id)).toEqual(["lm-studio"]);
  });

  test("search matches label and id only, never adapter or baseUrl", () => {
    const rows = [
      preset({ id: "nvidia", label: "NVIDIA NIM" }),
      preset({ id: "groq", label: "Groq", adapter: "nvidia-like-adapter", baseUrl: "https://nvidia.example.com" }),
    ];
    expect(filterPresets(rows, "nvidia").map(p => p.id)).toEqual(["nvidia"]);
    expect(filterPresets(rows, "NIM").map(p => p.id)).toEqual(["nvidia"]);
    expect(filterPresets(rows, "").map(p => p.id)).toEqual(["nvidia", "groq"]);
  });

  test("every nonempty note remains readable regardless of rendered width", () => {
    expect(noteNeedsReveal("Local — key usually blank")).toBe(true);
    expect(noteNeedsReveal("Short")).toBe(true);
    expect(noteNeedsReveal("x".repeat(1126))).toBe(true);
    expect(noteNeedsReveal(undefined)).toBe(false);
    expect(noteNeedsReveal("   ")).toBe(false);
  });

  test("unified search widens by adapter EQUALITY, never by adapter prefix or base URL", () => {
    const ollama = preset({ id: "ollama", label: "Ollama (local)", auth: "local", baseUrl: "http://localhost:11434/v1" });
    const cursor = preset({ id: "cursor", label: "Cursor", adapter: "cursor", baseUrl: "https://api.cursor.com/v1" });

    // The whole reason the haystack is not the adapter: openai-chat is the adapter of
    // Ollama, vLLM, LM Studio, Groq, Cerebras and PackyCode, so a prefix match on
    // "openai" would return half the catalog.
    expect(matchesCatalogQuery(ollama, "openai")).toBe(false);
    expect(matchesCatalogQuery(ollama, "openai-chat")).toBe(true);
    expect(matchesCatalogQuery(cursor, "cursor")).toBe(true);

    // Base URLs stay out of the haystack: otherwise "api" returns most of the Paid tab.
    expect(matchesCatalogQuery(cursor, "api.cursor.com")).toBe(false);

    // Aliases reach the Local group through the classifier, not through a substring.
    expect(matchesCatalogQuery(ollama, "localhost")).toBe(true);
    expect(matchesCatalogQuery(ollama, "self-hosted")).toBe(true);
    expect(matchesCatalogQuery(cursor, "localhost")).toBe(false);

    // Label and id remain the ordinary path, case-insensitively.
    expect(matchesCatalogQuery(cursor, "CURS")).toBe(true);
    expect(matchesCatalogQuery(cursor, "")).toBe(true);
  });

  test("search ranking is exact, then prefix, then the order the caller already chose", () => {
    // Incoming order carries the sponsor pin, then usage rank, then label — this must
    // only reorder for exact and prefix hits, never re-rank the tail.
    const rows = [
      preset({ id: "groq-cloud", label: "Groq Cloud" }),
      preset({ id: "xyz", label: "Not a groq thing" }),
      preset({ id: "groq", label: "Groq" }),
    ];
    expect(sortCatalogMatches(rows, "groq").map(p => p.id)).toEqual(["groq", "groq-cloud", "xyz"]);
    // An empty query is browse mode: the caller's order is returned untouched.
    expect(sortCatalogMatches(rows, "").map(p => p.id)).toEqual(["groq-cloud", "xyz", "groq"]);
  });

  test("a login in flight survives a query that does not match it", () => {
    const rows = [
      { id: "cursor", label: "Cursor" },
      { id: "anthropic", label: "Anthropic (Claude)" },
    ];
    expect(filterAccountRows(rows, "claude").map(r => r.id)).toEqual(["anthropic"]);
    // The busy row owns the authorization URL and the paste field; unmounting it
    // mid-login throws away what the user is in the middle of doing.
    expect(filterAccountRows(rows, "claude", "cursor").map(r => r.id)).toEqual(["cursor", "anthropic"]);
    expect(filterAccountRows(rows, "").map(r => r.id)).toEqual(["cursor", "anthropic"]);
  });

  test("a provider that already has a login row is not also listed as a preset", () => {
    const presets = [preset({ id: "openai", label: "OpenAI" }), preset({ id: "groq", label: "Groq" })];
    expect(dropPresetsCoveredByAccounts(presets, [{ id: "openai" }]).map(p => p.id)).toEqual(["groq"]);
    expect(dropPresetsCoveredByAccounts(presets, []).map(p => p.id)).toEqual(["openai", "groq"]);
  });

});

describe("provider kind classification (WP080a)", () => {
  test("login kind covers oauth AND forward — deliberately wider than the accounts tier", () => {
    expect(providerKind({ ...prov({ authMode: "oauth" }), name: "xai" })).toBe("login");
    expect(providerKind({ ...forwardProv(), name: "openai" })).toBe("login");
    // A non-canonical forward provider is login-kind yet paid-tier: two taxonomies.
    const customForward = { ...forwardProv(), baseUrl: "https://example.com/v1" };
    expect(providerKind({ ...customForward, name: "myproxy" })).toBe("login");
    expect(providerTier("myproxy", customForward)).toBe("paid");
  });

  test("local: explicit authMode local or loopback base URL", () => {
    expect(isLocalProvider(prov({ authMode: "local" }))).toBe(true);
    expect(isLocalProvider(prov({ baseUrl: "http://localhost:11434/v1" }))).toBe(true);
    expect(isLocalProvider(prov({ baseUrl: "http://[::1]:8000/v1" }))).toBe(true);
    expect(isLocalProvider(prov())).toBe(false);
    expect(providerKind({ ...prov({ baseUrl: "http://127.0.0.1:1234/v1" }), name: "lm" })).toBe("local");
  });

  test("self-hosted hints match name/adapter/baseUrl; everything else is cloud", () => {
    expect(providerKind({ ...prov(), name: "litellm" })).toBe("selfHosted");
    expect(providerKind({ ...prov({ baseUrl: "https://vllm.mycorp.dev/v1" }), name: "corp" })).toBe("selfHosted");
    expect(providerKind({ ...prov(), name: "venice" })).toBe("cloud");
    // Local wins over self-hosted hints (an ollama on loopback is local, not selfHosted).
    expect(providerKind({ ...prov({ baseUrl: "http://localhost:11434/v1" }), name: "ollama" })).toBe("local");
  });
});
