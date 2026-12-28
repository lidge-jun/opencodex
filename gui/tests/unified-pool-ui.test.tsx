import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import AccountPoolBar from "../src/components/pool/AccountPoolBar";
import AccountRowActions from "../src/components/pool/AccountRowActions";
import CircuitBreakerPill from "../src/components/pool/CircuitBreakerPill";
import AnthropicAccountPoolSettings from "../src/components/provider-workspace/AnthropicAccountPoolSettings";
import ProviderAuthPanel from "../src/components/provider-workspace/ProviderAuthPanel";
import type { ProviderAuthHandlers } from "../src/components/provider-workspace/types";
import { LanguageProvider } from "../src/i18n/provider";
import { LOCALES } from "../src/i18n/shared";
import { UNIFIED_POOL_COPY_KEYS, unifiedPoolCopy } from "../src/i18n/unified-pool-copy";
import type { WorkspaceItem } from "../src/provider-workspace/catalog";

const DOM_GLOBALS = ["document", "window", "navigator", "localStorage", "sessionStorage", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
let prevGlobals: Record<(typeof DOM_GLOBALS)[number], PropertyDescriptor | undefined>;
let win: Window;
let roots: Root[] = [];

async function flush(): Promise<void> {
  await Promise.resolve();
  await new Promise<void>(resolve => win.setTimeout(resolve, 0));
  await Promise.resolve();
}

beforeEach(() => {
  prevGlobals = Object.fromEntries(DOM_GLOBALS.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)])) as typeof prevGlobals;
  win = new Window({ url: "http://localhost/" });
  Object.defineProperty(win.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: win.document },
    window: { configurable: true, value: win },
    navigator: { configurable: true, value: win.navigator },
    localStorage: { configurable: true, value: win.localStorage },
    sessionStorage: { configurable: true, value: win.sessionStorage },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });
  roots = [];
});

afterEach(async () => {
  for (const root of roots) await act(async () => { root.unmount(); });
  roots = [];
  for (const k of DOM_GLOBALS) {
    const desc = prevGlobals[k];
    if (desc) Object.defineProperty(globalThis, k, desc);
    else delete (globalThis as Record<string, unknown>)[k];
  }
  await win.happyDOM?.close?.();
});

async function mount(node: React.ReactNode): Promise<HTMLElement> {
  const host = win.document.createElement("div");
  win.document.body.appendChild(host);
  await act(async () => {
    const root = createRoot(host as unknown as HTMLElement);
    roots.push(root);
    root.render(<LanguageProvider>{node}</LanguageProvider>);
  });
  await act(async () => { await flush(); });
  return host as unknown as HTMLElement;
}

describe("unified-pool-copy 12-locale parity", () => {
  const PLACEHOLDERS = /\{([a-zA-Z0-9_]+)\}/g;
  const extractPlaceholders = (text: string) => [...text.matchAll(PLACEHOLDERS)].map(m => m[1]!).sort();

  test("all 12 locales are complete, non-empty, preserve placeholders, and translate prose", () => {
    for (const { code } of LOCALES) {
      for (const key of UNIFIED_POOL_COPY_KEYS) {
        const value = unifiedPoolCopy(code, key);
        const enValue = unifiedPoolCopy("en", key);
        expect(value.trim().length, `${code}:${key}`).toBeGreaterThan(0);
        expect(extractPlaceholders(value), `${code}:${key}`).toEqual(extractPlaceholders(enValue));
        if (code !== "en" && key !== "anthropicRoutesRuleSummary") {
          // Allow known German spelling "Round-Robin" vs English "Round-robin" (already case-distinct).
          expect(value, `${code}:${key} should be translated`).not.toBe(enValue);
        }
      }
    }
  });
});

describe("Unified Pool UI components", () => {
  test("CircuitBreakerPill renders semantic circuit states and suppresses closed when showClosed=false", async () => {
    const openHost = await mount(<CircuitBreakerPill state="open" until={Date.now() + 60_000} />);
    expect(openHost.querySelector('[data-circuit-state="open"]')?.textContent).toContain("Circuit open");

    const halfHost = await mount(<CircuitBreakerPill state="half-open" />);
    expect(halfHost.querySelector('[data-circuit-state="half-open"]')?.textContent).toContain("half-open");

    const hiddenClosed = await mount(<CircuitBreakerPill state="closed" showClosed={false} />);
    expect(hiddenClosed.querySelector("[data-circuit-state]")).toBeNull();
  });

  test("AccountPoolBar wires Generic OAuth settings and saves via PUT /api/pool/settings", async () => {
    const puts: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/pool/settings") && init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        puts.push(body);
        return Response.json({
          provider: "xai", kind: "generic", supported: ["enabled", "strategy", "stickyLimit", "autoSwitchThreshold"],
          enabled: body.enabled ?? true, enabledEffective: body.enabled ?? true,
          strategy: body.strategy ?? "round-robin", stickyLimit: 1, autoSwitchThreshold: 80,
          quotaWindow: null, maxConcurrentPerAccount: null, routes: null, nativeMessages: null,
          cacheAffinity: null, circuitState: "half-open", accountCircuitStates: { a: "open", b: "closed" }, inert: false,
        });
      }
      return Response.json({
        provider: "xai", kind: "generic", supported: ["enabled", "strategy", "stickyLimit", "autoSwitchThreshold"],
        enabled: false, enabledEffective: false, strategy: "round-robin", stickyLimit: 2, autoSwitchThreshold: 80,
        quotaWindow: null, maxConcurrentPerAccount: null, routes: null, nativeMessages: null,
        cacheAffinity: null, circuitState: "half-open", accountCircuitStates: { a: "open", b: "closed" }, inert: false,
      });
    }) as typeof fetch;

    const host = await mount(<AccountPoolBar apiBase="http://proxy" provider="xai" kind="generic" accountCount={2} />);
    expect(host.querySelector('[data-circuit-state="half-open"]')).not.toBeNull();

    const toggle = host.querySelector<HTMLButtonElement>("button.toggle")!;
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.getAttribute("title")).toBeTruthy();
    await act(async () => { toggle.click(); await flush(); });
    expect(puts[0]).toEqual({ provider: "xai", enabled: true });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
  });

  test("AccountPoolBar wires Multi-API-Key pool strategy honestly (default/null -> fill-first -> null) and cacheAffinity", async () => {
    const puts: Array<Record<string, unknown>> = [];
    let currentStrategy: string | null = null;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        puts.push(body);
        if (Object.hasOwn(body, "strategy")) currentStrategy = (body.strategy as string | null) ?? null;
      }
      return Response.json({
        provider: "deepseek", kind: "api-key", supported: ["strategy", "cacheAffinity"],
        enabled: null, enabledEffective: true, strategy: currentStrategy, stickyLimit: null, autoSwitchThreshold: null,
        quotaWindow: null, maxConcurrentPerAccount: null, routes: null, nativeMessages: null,
        cacheAffinity: "session", circuitState: "open", accountCircuitStates: { k1: "open", k2: "open" }, inert: false,
      });
    }) as typeof fetch;

    const host = await mount(<AccountPoolBar apiBase="http://proxy" provider="deepseek" kind="api-key" accountCount={2} />);
    expect(host.querySelector('[data-testid="unified-pool-bar-api-key"]')).not.toBeNull();
    expect(host.querySelector('[data-circuit-state="open"]')).not.toBeNull();
    // Open disclosure to confirm both strategy and cacheAffinity Select controls exist (no native <select>).
    const disclosure = host.querySelector<HTMLButtonElement>(".pool-disclosure__toggle")!;
    await act(async () => { disclosure.click(); await flush(); });
    expect(host.querySelectorAll("select")).toHaveLength(0);
    const strategyTrigger = host.querySelector<HTMLButtonElement>("#pool-strategy-api-key-deepseek")!;
    expect(strategyTrigger).not.toBeNull();
    expect(strategyTrigger.textContent).toContain("Default (active key, 429 failover)");
    expect(host.querySelector("#pool-affinity-deepseek")).not.toBeNull();

    // Selecting Fill-first from unset default triggers PUT with strategy: "fill-first".
    await act(async () => { strategyTrigger.click(); await flush(); });
    const fillFirstOption = [...win.document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find(el => el.textContent?.includes("Fill-first"))!;
    expect(fillFirstOption).toBeTruthy();
    await act(async () => { fillFirstOption.click(); await flush(); });
    expect(puts[0]).toEqual({ provider: "deepseek", strategy: "fill-first" });

    // Selecting Default clears apiKeyPoolStrategy with strategy: null.
    await act(async () => { strategyTrigger.click(); await flush(); });
    const defaultOption = [...win.document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find(el => el.textContent?.includes("Default (active key, 429 failover)"))!;
    expect(defaultOption).toBeTruthy();
    await act(async () => { defaultOption.click(); await flush(); });
    expect(puts[1]).toEqual({ provider: "deepseek", strategy: null });
  });

  test("AccountRowActions posts POST /api/oauth/accounts/clear-cooldown and refreshes on success", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    let clearedCallbackCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return Response.json({ ok: true, cleared: true });
    }) as typeof fetch;

    const host = await mount(
      <AccountRowActions
        apiBase="http://proxy"
        provider="xai"
        accountId="acct-1"
        accountLabel="acct-1@example.test"
        circuitState="open"
        canClearCooldown
        onCleared={() => { clearedCallbackCount += 1; }}
      />,
    );
    const btn = host.querySelector<HTMLButtonElement>("button")!;
    expect(btn.textContent).toContain("Clear cooldown");
    await act(async () => { btn.click(); await flush(); });
    expect(calls).toEqual([{ url: "http://proxy/api/oauth/accounts/clear-cooldown", body: { provider: "xai", accountId: "acct-1" } }]);
    expect(clearedCallbackCount).toBe(1);
  });

  test("AnthropicAccountPoolSettings surfaces configured model routes and clears them via PUT /api/pool/settings", async () => {
    const puts: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        puts.push(body);
        return Response.json({
          provider: "anthropic", kind: "anthropic", enabled: true, enabledEffective: true,
          strategy: "quota", stickyLimit: 1, autoSwitchThreshold: 80, quotaWindow: "five-hour",
          nativeMessages: true, routes: body.routes ?? null, circuitState: "closed", accountCircuitStates: {},
        });
      }
      return Response.json({
        provider: "anthropic", kind: "anthropic", enabled: true, enabledEffective: true,
        strategy: "quota", stickyLimit: 1, autoSwitchThreshold: 80, quotaWindow: "five-hour",
        nativeMessages: true,
        routes: [{ name: "Opus team", models: ["claude-opus-*"], accounts: ["acct-a"], fallback: true }],
        circuitState: "half-open", accountCircuitStates: { "acct-a": "open" },
      });
    }) as typeof fetch;

    const host = await mount(<AnthropicAccountPoolSettings apiBase="http://proxy" accountCount={2} />);
    expect(host.querySelector('[data-circuit-state="half-open"]')).not.toBeNull();
    const disclosure = host.querySelector<HTMLButtonElement>(".pool-disclosure__toggle")!;
    await act(async () => { disclosure.click(); await flush(); });

    const routesBox = host.querySelector('[data-testid="anthropic-pool-routes"]')!;
    expect(routesBox.textContent).toContain("Opus team");
    expect(routesBox.textContent).toContain("claude-opus-*");
    expect(routesBox.textContent).toContain("Fallback allowed");

    const clearBtn = routesBox.querySelector<HTMLButtonElement>("button")!;
    await act(async () => { clearBtn.click(); await flush(); });
    expect(puts[0]).toMatchObject({ provider: "anthropic", routes: null });
  });

  test("ProviderAuthPanel deduplicates Codex pool UI by omitting duplicate AccountQuotaTable", async () => {
    globalThis.fetch = (async () => Response.json({ accounts: [], activeAccountId: "__main__" })) as typeof fetch;
    const codexItem = {
      name: "openai",
      adapter: "openai-responses",
      authMode: "forward",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      hasApiKey: false,
    } as unknown as WorkspaceItem;
    const handlers: ProviderAuthHandlers = {
      onLogin: () => {}, onLogout: () => {}, onReauth: () => {}, onSwitchAccount: () => {},
      onPauseAccount: () => {}, onRemoveAccount: () => {}, onAddApiKey: async () => true,
      onSwitchApiKey: () => {}, onRemoveApiKey: () => {}, onEditAlias: () => {},
    };
    const fakeController = {
      accounts: [
        { id: "__main__", isMain: true, email: "main@example.test", active: true, health: { status: "healthy" } },
        {
          id: "extra-1",
          isMain: false,
          email: "extra@example.test",
          active: false,
          health: { status: "cooldown", reason: "rate_limit", until: new Date(Date.now() + 60_000).toISOString() },
        },
      ],
      activeId: "__main__",
      loadState: "ready",
      refreshFailed: false,
      switchingId: null,
      pauseUpdatingId: null,
      priorityUpdatingId: null,
      autoSwitchUpdatingId: null,
      creditsAfterLimitUpdatingId: null,
      pausingExhausted: false,
      activePinnedId: null,
      load: async () => true,
      subscribeLoadObserver: () => () => {},
      readLastActive: () => ({ accountPoolStrategy: "quota" }),
      readLastThreshold: () => 80,
      pauseRefresh: () => Symbol("pause"),
      resumeRefresh: () => {},
      syncAfterAccountAdded: async () => {},
      switchAccount: async () => ({ ok: true, activeId: "__main__" }),
      saveAlias: async () => ({ ok: true }),
      togglePause: async () => ({ ok: true }),
      pauseExhausted: async () => ({ ok: true, pausedCount: 0 }),
      savePriority: async () => ({ ok: true }),
      saveAutoSwitchThreshold: async () => ({ ok: true }),
      toggleCreditsAfterLimit: async () => ({ ok: true }),
      toggleAllCreditsAfterLimit: async () => ({ ok: true }),
      removeAccount: async () => ({ ok: true }),
      refreshQuotas: async () => ({ ok: true }),
    } as never;

    const host = await mount(
      <ProviderAuthPanel
        item={codexItem}
        apiBase="http://proxy"
        authHandlers={handlers}
        codexController={fakeController}
      />,
    );
    expect(host.querySelector('[data-testid="account-quota-table"]')).toBeNull();
    // Codex pool header renders aggregate half-open pill and cooled extra card renders open pill.
    expect(host.querySelector(".acc-accounts")).not.toBeNull();
    expect(host.querySelector('[data-circuit-state="half-open"]')).not.toBeNull();
    expect(host.querySelector('[data-circuit-state="open"]')).not.toBeNull();
  });

  test("ProviderAuthPanel keeps family-scoped cooldown rows selectable while displaying half-open pill", async () => {
    const switched: string[] = [];
    globalThis.fetch = (async () => Response.json({
      provider: "google-antigravity", kind: "generic", supported: ["enabled", "strategy"],
      enabled: true, enabledEffective: true, strategy: "round-robin", stickyLimit: 1, autoSwitchThreshold: 80,
      quotaWindow: null, maxConcurrentPerAccount: null, routes: null, nativeMessages: null,
      cacheAffinity: null, circuitState: "half-open", accountCircuitStates: { "ag-1": "closed", "ag-2": "half-open", "ag-3": "open" }, inert: false,
    })) as typeof fetch;

    const agItem = { name: "google-antigravity", adapter: "google", authMode: "oauth", hasApiKey: false } as unknown as WorkspaceItem;
    const handlers: ProviderAuthHandlers = {
      onLogin: () => {}, onLogout: () => {}, onReauth: () => {},
      onSwitchAccount: (_provider, account) => { switched.push(account.id); },
      onPauseAccount: () => {}, onRemoveAccount: () => {}, onAddApiKey: async () => true,
      onSwitchApiKey: () => {}, onRemoveApiKey: () => {}, onEditAlias: () => {},
    };
    const until = new Date(Date.now() + 120_000).toISOString();
    const host = await mount(
      <ProviderAuthPanel
        item={agItem}
        apiBase="http://proxy"
        authHandlers={handlers}
        oauthStatus={{ loggedIn: true, activeAccountId: "ag-1" }}
        accounts={[
          { id: "ag-1", accountLabel: "ag-alpha", active: true, health: { status: "healthy" }, circuitState: "closed" },
          { id: "ag-2", accountLabel: "ag-beta", active: false, health: { status: "cooldown", reason: "rate_limit", until, scope: "family" }, circuitState: "half-open" },
          { id: "ag-3", accountLabel: "ag-gamma", active: false, health: { status: "cooldown", reason: "rate_limit", until, scope: "account" }, circuitState: "open" },
        ]}
      />,
    );

    const rowButtons = [...host.querySelectorAll<HTMLButtonElement>("button.aqt-account-main")];
    const familyBtn = rowButtons.find(btn => btn.textContent?.includes("ag-beta"))!;
    const accountWideBtn = rowButtons.find(btn => btn.textContent?.includes("ag-gamma"))!;
    expect(familyBtn.disabled).toBe(false);
    expect(accountWideBtn.disabled).toBe(true);
    await act(async () => { familyBtn.click(); await flush(); });
    expect(switched).toEqual(["ag-2"]);
    expect(host.querySelector('[data-circuit-state="half-open"]')).not.toBeNull();
    expect(host.querySelector('[data-circuit-state="open"]')).not.toBeNull();
  });

  test("AccountPoolBar hides itself when server pool kind mismatches requested kind (defense-in-depth)", async () => {
    globalThis.fetch = (async () => Response.json({
      provider: "anthropic", kind: "anthropic", supported: ["enabled", "strategy"],
      enabled: false, enabledEffective: false, strategy: "quota", stickyLimit: 1, autoSwitchThreshold: 80,
      quotaWindow: "five-hour", maxConcurrentPerAccount: null, routes: null, nativeMessages: true,
      cacheAffinity: null, circuitState: "closed", accountCircuitStates: {}, inert: false,
    })) as typeof fetch;

    const host = await mount(<AccountPoolBar apiBase="http://proxy" provider="anthropic" kind="api-key" accountCount={2} />);
    expect(host.querySelector('[data-testid="unified-pool-bar-api-key"]')).toBeNull();
  });
});
