import { getPoolSettings, putPoolSettings, putCodexPoolStrategy, poolSettingsRequestBody } from "../src/pool-settings";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DEFAULT_ACCOUNT_POOL_STICKY_LIMIT,
  DEFAULT_ACCOUNT_POOL_STRATEGY,
  normalizeAccountPoolStickyLimit,
  normalizeAccountPoolStrategy,
  parseAccountPoolStickyLimitDraft,
} from "../src/account-pool-strategy";
import { computeCodexUsageScore } from "../src/codex-quota-utils";
import { CODEX_EXHAUSTED_USAGE_PERCENT, TERMINAL_SHORT_WINDOW_FRESHNESS_MS } from "../../src/codex/quota-types";
import AccountPoolStrategyControls from "../src/components/AccountPoolStrategyControls";
import CodexPoolStrategySetting from "../src/components/CodexPoolStrategySetting";
import { CodexAccountSwitchModal } from "../src/components/codex-account-switch-modal";
import { LanguageProvider } from "../src/i18n/provider";

let previousLanguage: unknown;

const domGlobals = ["document", "window", "navigator", "fetch", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previousDomGlobals: Record<(typeof domGlobals)[number], unknown>;
let testWindow: Window;
let mountedRoot: Root | null;

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await new Promise<void>((resolve) => testWindow.setTimeout(resolve, 0));
  await Promise.resolve();
}

beforeEach(() => {
  previousLanguage = (globalThis.navigator as { language?: unknown } | undefined)?.language;
  Object.defineProperty(globalThis.navigator, "language", {
    configurable: true,
    value: "en-US",
  });
});

afterEach(() => {
  Object.defineProperty(globalThis.navigator, "language", {
    configurable: true,
    value: previousLanguage,
  });
});

function setupDom(): void {
  previousDomGlobals = Object.fromEntries(
    domGlobals.map((key) => [key, Reflect.get(globalThis, key)]),
  ) as typeof previousDomGlobals;
  testWindow = new Window({ url: "http://localhost/" });
  Object.defineProperty(testWindow.navigator, "language", { configurable: true, value: "en-US" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
  });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  mountedRoot = null;
}

async function teardownDom(): Promise<void> {
  if (mountedRoot) {
    await act(async () => {
      mountedRoot?.unmount();
    });
    mountedRoot = null;
  }
  for (const key of domGlobals) {
    Object.defineProperty(globalThis, key, { configurable: true, value: previousDomGlobals[key] });
  }
  await testWindow.happyDOM?.close?.();
}

describe("account pool strategy helpers", () => {
  test("uses the server short-observation clock for reset-less terminal usage", () => {
    const now = 1_800_000_000_000;

    expect(computeCodexUsageScore({
      shortPercent: 100,
      shortObservedAt: now - 5 * 60_000,
      updatedAt: now - 6 * 60 * 60_000,
    }, undefined, now)).toBe(100);
    expect(computeCodexUsageScore({
      shortPercent: 100,
      shortObservedAt: now - 5 * 60_000 - 1,
      updatedAt: now,
    }, undefined, now)).toBeNull();
    expect(computeCodexUsageScore({
      shortPercent: 100,
      shortObservedAt: now + 1,
      updatedAt: now,
    }, undefined, now)).toBeNull();
    expect(computeCodexUsageScore({
      shortPercent: 100,
      updatedAt: now,
    }, undefined, now)).toBeNull();
  });

  // Both halves of the boundary are now one value each, shared by import from the types leaf.
  // These assert the dashboard actually uses them rather than a literal that happens to match.
  test("the dashboard's terminal-burst boundary is the server's boundary", () => {
    const now = 1_800_000_000_000;
    const atBoundary = { shortPercent: CODEX_EXHAUSTED_USAGE_PERCENT, shortObservedAt: now, updatedAt: now };
    const belowBoundary = { shortPercent: CODEX_EXHAUSTED_USAGE_PERCENT - 1, shortObservedAt: now, updatedAt: now };
    expect(computeCodexUsageScore(atBoundary, undefined, now)).toBe(CODEX_EXHAUSTED_USAGE_PERCENT);
    expect(computeCodexUsageScore(belowBoundary, undefined, now)).toBeNull();
    expect(computeCodexUsageScore({
      shortPercent: CODEX_EXHAUSTED_USAGE_PERCENT,
      shortObservedAt: now - TERMINAL_SHORT_WINDOW_FRESHNESS_MS,
      updatedAt: now,
    }, undefined, now)).toBe(CODEX_EXHAUSTED_USAGE_PERCENT);
    expect(computeCodexUsageScore({
      shortPercent: CODEX_EXHAUSTED_USAGE_PERCENT,
      shortObservedAt: now - TERMINAL_SHORT_WINDOW_FRESHNESS_MS - 1,
      updatedAt: now,
    }, undefined, now)).toBeNull();
  });

  test("normalizes known strategies and defaults unknowns to quota", () => {
    expect(normalizeAccountPoolStrategy("quota")).toBe("quota");
    expect(normalizeAccountPoolStrategy("round-robin")).toBe("round-robin");
    expect(normalizeAccountPoolStrategy("fill-first")).toBe("fill-first");
    expect(normalizeAccountPoolStrategy("reset-first")).toBe("reset-first");
    expect(normalizeAccountPoolStrategy("reset-near-weighted")).toBe("reset-near-weighted");
    expect(normalizeAccountPoolStrategy("weighted")).toBe(DEFAULT_ACCOUNT_POOL_STRATEGY);
    expect(normalizeAccountPoolStrategy(undefined)).toBe("quota");
  });

  test("native Messages preference defaults on for Anthropic and preserves a false 204 write", async () => {
    const read = await getPoolSettings("", "anthropic", async () => Response.json({ kind: "anthropic" }));
    expect(read?.nativeMessages).toBe(true);
    let request: Record<string, unknown> | undefined;
    const written = await putPoolSettings("", "anthropic", { nativeMessages: false }, async (_url, init) => {
      request = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(null, { status: 204 });
    });
    expect(request).toEqual({ provider: "anthropic", nativeMessages: false });
    expect(written?.nativeMessages).toBe(false);
    const codex = poolSettingsRequestBody("openai", { nativeMessages: false });
    expect(codex).toEqual({ provider: "openai" });
  });

  test("native preference uses provider scope before kind, then present server field before submitted fallback", async () => {
    for (const provider of ["openai", "anthropic-apikey", "custom"]) {
      const read = await getPoolSettings("", provider, async () => Response.json({ kind: "anthropic", nativeMessages: true }));
      expect(read?.nativeMessages).toBeNull();
      const saved = await putPoolSettings("", provider, { nativeMessages: true }, async () => new Response(null, { status: 204 }));
      expect(saved?.nativeMessages).toBeNull();
      expect(poolSettingsRequestBody(provider, { nativeMessages: true })).toEqual({ provider });
    }
    for (const value of [false, null, "true", 1, {}, []]) {
      const saved = await putPoolSettings("", "anthropic", { nativeMessages: true }, async () => Response.json({ nativeMessages: value }));
      expect(saved?.nativeMessages).toBe(false);
      const read = await getPoolSettings("", "anthropic", async () => Response.json({ nativeMessages: value }));
      expect(read?.nativeMessages).toBe(false);
    }
    expect((await putPoolSettings("", "anthropic", { nativeMessages: false }, async () => Response.json({ nativeMessages: true })))?.nativeMessages).toBe(true);
    expect((await putPoolSettings("", "anthropic", { nativeMessages: false }, async () => Response.json({})))?.nativeMessages).toBe(false);
    expect((await getPoolSettings("", "anthropic", async () => Response.json({ kind: "generic" })))?.nativeMessages).toBe(true);
  });

  test("confirmed writes carry only the recognized bookkeeping warning", async () => {
    const saved = await putPoolSettings("", "anthropic", { nativeMessages: false }, async () => Response.json({ nativeMessages: false, warning: "config_bookkeeping_failed" }));
    expect(saved?.nativeMessages).toBe(false);
    expect(saved?.warning).toBe("config_bookkeeping_failed");
    expect((await putPoolSettings("", "anthropic", {}, async () => Response.json({ warning: "untrusted server text" })))?.warning).toBeUndefined();
  });

  test("unknown save state is distinguished from ordinary failure only for the Anthropic 409 code", async () => {
    await expect(putPoolSettings("", "anthropic", { nativeMessages: false }, async () => Response.json({ code: "config_save_state_unknown" }, { status: 409 }))).rejects.toMatchObject({ code: "config_save_state_unknown" });
    for (const [provider, status, code] of [["openai", 409, "config_save_state_unknown"], ["anthropic", 500, "config_save_state_unknown"], ["anthropic", 409, "different_error"]] as const) {
      expect(await putPoolSettings("", provider, {}, async () => Response.json({ code }, { status }))).toBeNull();
    }
  });

  test("normalizes sticky limits to 1–100 integers", () => {
    expect(normalizeAccountPoolStickyLimit(3)).toBe(3);
    expect(normalizeAccountPoolStickyLimit(1)).toBe(1);
    expect(normalizeAccountPoolStickyLimit(100)).toBe(100);
    expect(normalizeAccountPoolStickyLimit(0)).toBe(DEFAULT_ACCOUNT_POOL_STICKY_LIMIT);
    expect(normalizeAccountPoolStickyLimit(101)).toBe(DEFAULT_ACCOUNT_POOL_STICKY_LIMIT);
    expect(normalizeAccountPoolStickyLimit(1.5)).toBe(DEFAULT_ACCOUNT_POOL_STICKY_LIMIT);
  });

  test("parses sticky-limit drafts strictly", () => {
    expect(parseAccountPoolStickyLimitDraft("1")).toBe(1);
    expect(parseAccountPoolStickyLimitDraft("42")).toBe(42);
    expect(parseAccountPoolStickyLimitDraft("100")).toBe(100);
    for (const invalid of ["", "0", "101", "1.5", "-1", "abc", " 2 "]) {
      // Leading/trailing spaces are trimmed; " 2 " is valid.
      if (invalid === " 2 ") {
        expect(parseAccountPoolStickyLimitDraft(invalid)).toBe(2);
        continue;
      }
      expect(parseAccountPoolStickyLimitDraft(invalid)).toBeNull();
    }
  });

  test("putCodexPoolStrategy sends strategy/stickyLimit body fields", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const result = await putCodexPoolStrategy(
      "http://proxy",
      { strategy: "round-robin", stickyLimit: 3 },
      async (url, init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({
          ok: true,
          accountPoolStrategy: "round-robin",
          accountPoolStickyLimit: 3,
        }), { status: 200 });
      },
    );
    expect(result).toEqual({ ok: true, strategy: "round-robin", stickyLimit: 3 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://proxy/api/pool/settings");
    expect(calls[0]!.init.method).toBe("PUT");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      // The Codex pool is addressed by provider id like every other kind now.
      provider: "openai",
      strategy: "round-robin",
      stickyLimit: 3,
    });
  });
});

describe("AccountPoolStrategyControls", () => {
  test("renders strategy options and hides sticky unless round-robin", () => {
    const quota = renderToStaticMarkup(
      <LanguageProvider>
        <AccountPoolStrategyControls
          strategy="quota"
          stickyDraft="1"
          onStrategyChange={() => {}}
          onStickyDraftChange={() => {}}
          onStickyCommit={() => {}}
        />
      </LanguageProvider>,
    );
    // Custom Select only paints the active label until opened (sidecar DNA).
    expect(quota).toContain("Quota");
    expect(quota).toContain("select-trigger");
    expect(quota).toContain("rebinds an existing task at the usage threshold only when");
    expect(quota).not.toContain("New/unbound assignments before rotate");

    const rr = renderToStaticMarkup(
      <LanguageProvider>
        <AccountPoolStrategyControls
          strategy="round-robin"
          stickyDraft="2"
          onStrategyChange={() => {}}
          onStickyDraftChange={() => {}}
          onStickyCommit={() => {}}
        />
      </LanguageProvider>,
    );
    expect(rr).toContain("Round-robin");
    expect(rr).toContain("New/unbound assignments before rotate");
    expect(rr).toContain('value="2"');
  });

  test("reset-first renders the dual-window threshold explanation", () => {
    const markup = renderToStaticMarkup(
      <LanguageProvider>
        <AccountPoolStrategyControls codex strategy="reset-first" stickyDraft="1"
          onStrategyChange={() => {}} onStickyDraftChange={() => {}} onStickyCommit={() => {}} />
      </LanguageProvider>,
    );
    expect(markup).toContain("Soonest reset first");
    expect(markup).toContain("nearest future 5-hour or weekly reset");
    expect(markup).toContain("Bound tasks follow the configured affinity policy");
    expect(markup).not.toContain("New/unbound assignments before rotate");
  });

  test("renders a canonical setting row: visible name, control beside it, no sr-only label", () => {
    const markup = renderToStaticMarkup(
      <LanguageProvider>
        <AccountPoolStrategyControls
          strategy="quota"
          stickyDraft="1"
          onStrategyChange={() => {}}
          onStickyDraftChange={() => {}}
          onStickyCommit={() => {}}
        />
      </LanguageProvider>,
    );
    expect(markup).toContain('class="setting-row"');
    expect(markup).toContain('class="setting-label"');
    expect(markup).toContain('class="setting-controls"');
    // The name is visible copy now, not a hidden label above an unnamed picker.
    expect(markup).not.toContain('class="sr-only"');
    expect(markup).toContain("Rotation strategy");
    // And the select keeps its accessible name.
    expect(markup).toContain('aria-label="Rotation strategy"');
  });

  // The regression this guards: the two strings answer different questions — what the setting
  // does, and what happens to threads that are already running. Collapsing them to one line
  // silently drops the account-affinity answer, which is what the plan originally proposed.
  test("keeps both the strategy description and the session-affinity notice", () => {
    const markup = renderToStaticMarkup(
      <LanguageProvider>
        <AccountPoolStrategyControls
          strategy="quota"
          stickyDraft="1"
          onStrategyChange={() => {}}
          onStickyDraftChange={() => {}}
          onStickyCommit={() => {}}
        />
      </LanguageProvider>,
    );
    expect(markup).toContain("How OpenCodex assigns an account to a new/unbound task.");
    expect(markup).toContain("New/unbound task means a request with no current account binding");
    expect((markup.match(/class="desc"/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  /*
   * Both callers share this component, so a content loss in one of them is a content loss in
   * the other. The Anthropic pool card had no test mounting it at all, which is how the two
   * screens drifted apart in the first place.
   */
  test("both descriptions survive for the Anthropic caller's id set too", () => {
    const markup = renderToStaticMarkup(
      <LanguageProvider>
        <AccountPoolStrategyControls
          strategy="round-robin"
          stickyDraft="3"
          strategySelectId="anthropic-pool-strategy"
          stickyInputId="anthropic-pool-sticky-limit"
          onStrategyChange={() => {}}
          onStickyDraftChange={() => {}}
          onStickyCommit={() => {}}
        />
      </LanguageProvider>,
    );
    expect(markup).toContain("How OpenCodex assigns an account to a new/unbound task.");
    expect(markup).toContain("Round-robin rotates only tasks without a live binding");
    expect(markup).toContain('id="anthropic-pool-strategy"');
    // Round-robin adds its own row, and the sticky help text is a desc rather than a card-sub.
    expect(markup).toContain("New/unbound assignments before rotate");
    expect((markup.match(/class="setting-row"/g) ?? []).length).toBe(2);
  });

  test("AccountPoolStrategyControls renders threshold badge reflecting effective strategy", () => {
    const renderControls = (strategy: "quota" | "fill-first" | "round-robin" | "reset-first", threshold?: number) => renderToStaticMarkup(
      <LanguageProvider>
        <AccountPoolStrategyControls
          strategy={strategy}
          threshold={threshold}
          stickyDraft="1"
          onStrategyChange={() => {}}
          onStickyDraftChange={() => {}}
          onStickyCommit={() => {}}
        />
      </LanguageProvider>,
    );

    // Quota with 80% threshold
    expect(renderControls("quota", 80)).toContain("switch at 80%");
    // Reset-first shows reset-first specific threshold badge
    expect(renderControls("reset-first", 80)).toContain("nearest reset below 80%");
    // Fill-first with 80% threshold
    expect(renderControls("fill-first", 80)).toContain("drain at 80%");
    // Round-robin with threshold configured
    expect(renderControls("round-robin", 80)).toContain("threshold not used");
    // Quota with threshold = 0 (proactive switching off)
    expect(renderControls("quota", 0)).toContain("proactive switching off");
    // Undefined threshold renders no badge
    expect(renderControls("quota", undefined)).not.toContain("account-pool-threshold-badge");
  });

  test("CodexAccountSwitchModal warns when target account meets or exceeds auto-switch threshold", () => {
    const accountExceeding = {
      id: "a2",
      email: "user2@example.com",
      isMain: false,
      paused: false,
      priority: 0,
      hasCredential: true,
      quota: { fiveHourPercent: 85, weeklyPercent: 40, monthlyPercent: null },
      quotaAutoRefresh: { fiveHourAvailable: true, weeklyAvailable: false, fiveHourEnabled: false, weeklyEnabled: false },
    };
    const markupExceeding = renderToStaticMarkup(
      <LanguageProvider>
        <CodexAccountSwitchModal
          confirm={accountExceeding}
          accountModeState="pool"
          switchingId={null}
          threshold={80}
          onCancel={() => {}}
          onConfirm={() => {}}
        />
      </LanguageProvider>,
    );
    expect(markupExceeding).toContain("switch threshold (80%)");
    expect(markupExceeding).toContain("The pinned selection will be released");

    const accountOk = {
      ...accountExceeding,
      quota: { fiveHourPercent: 50, weeklyPercent: 40, monthlyPercent: null },
    };
    const markupOk = renderToStaticMarkup(
      <LanguageProvider>
        <CodexAccountSwitchModal
          confirm={accountOk}
          accountModeState="pool"
          switchingId={null}
          threshold={80}
          onCancel={() => {}}
          onConfirm={() => {}}
        />
      </LanguageProvider>,
    );
    expect(markupOk).not.toContain("switch threshold (80%)");

    // Account with 30-day only plan (free/go) ignores weekly window
    const accountFreePlan = {
      ...accountExceeding,
      plan: "free",
      quota: { fiveHourPercent: 50, weeklyPercent: 95, monthlyPercent: 40 },
    };
    const markupFreePlan = renderToStaticMarkup(
      <LanguageProvider>
        <CodexAccountSwitchModal
          confirm={accountFreePlan}
          accountModeState="pool"
          switchingId={null}
          threshold={80}
          onCancel={() => {}}
          onConfirm={() => {}}
        />
      </LanguageProvider>,
    );
    expect(markupFreePlan).not.toContain("switch threshold (80%)");

    // Regression: when round-robin strategy or unresolved strategy is active (threshold is undefined), no warning appears even for accounts exceeding quota
    const markupUndefined = renderToStaticMarkup(
      <LanguageProvider>
        <CodexAccountSwitchModal
          confirm={accountExceeding}
          accountModeState="pool"
          switchingId={null}
          threshold={undefined}
          onCancel={() => {}}
          onConfirm={() => {}}
        />
      </LanguageProvider>,
    );
    expect(markupUndefined).not.toContain("switch threshold");
  });
});

describe("CodexPoolStrategySetting optimistic strategy select", () => {
  beforeEach(() => setupDom());
  afterEach(async () => {
    await teardownDom();
  });

  function strategyTrigger(host: ParentNode): HTMLButtonElement {
    const el = host.querySelector<HTMLButtonElement>("#codex-pool-strategy");
    if (!el) throw new Error("strategy select missing");
    return el;
  }

  async function pickStrategy(host: ParentNode, label: string): Promise<void> {
    await act(async () => {
      strategyTrigger(host).click();
      await flush();
    });
    const option = Array.from(testWindow.document.querySelectorAll<HTMLButtonElement>('[role="option"]'))
      .find((el) => (el.textContent ?? "").includes(label));
    if (!option) throw new Error(`strategy option missing: ${label}`);
    await act(async () => {
      option.click();
      await flush();
    });
  }

  test("keeps strategy controls disabled until /active hydrates", async () => {
    const active = deferred<Response>();
    const puts: unknown[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/codex-auth/active") && (!init || init.method === undefined)) {
        return active.promise;
      }
      if (url.endsWith("/api/pool/settings") && init?.method === "PUT") {
        puts.push(init.body ? JSON.parse(String(init.body)) : null);
        return new Response(JSON.stringify({
          ok: true,
          strategy: "round-robin",
          stickyLimit: 1,
        }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url} ${init?.method ?? "GET"}`);
    }) as typeof fetch;

    const host = testWindow.document.createElement("div");
    testWindow.document.body.appendChild(host as never);
    const { createRoot } = await import("react-dom/client");
    await act(async () => {
      mountedRoot = createRoot(host);
      mountedRoot.render(
        <LanguageProvider>
          <CodexPoolStrategySetting apiBase="http://proxy" />
        </LanguageProvider>,
      );
    });
    await act(async () => { await flush(); });

    expect(strategyTrigger(host).disabled).toBe(true);
    expect(puts).toEqual([]);

    await act(async () => {
      active.resolve(new Response(JSON.stringify({
        accountPoolStrategy: "fill-first",
        accountPoolStickyLimit: 3,
      }), { status: 200 }));
      await flush();
    });

    expect(strategyTrigger(host).disabled).toBe(false);
    expect(strategyTrigger(host).textContent).toContain("Fill-first");
    expect(puts).toEqual([]);
  });

  test("updates visible strategy before save completes", async () => {
    const put = deferred<Response>();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/codex-auth/active") && (!init || init.method === undefined)) {
        return new Response(JSON.stringify({
          accountPoolStrategy: "quota",
          accountPoolStickyLimit: 1,
        }), { status: 200 });
      }
      if (url.endsWith("/api/pool/settings") && init?.method === "PUT") {
        return put.promise;
      }
      throw new Error(`unexpected fetch: ${url} ${init?.method ?? "GET"}`);
    }) as typeof fetch;

    const host = testWindow.document.createElement("div");
    testWindow.document.body.appendChild(host as never);
    const { createRoot } = await import("react-dom/client");
    await act(async () => {
      mountedRoot = createRoot(host);
      mountedRoot.render(
        <LanguageProvider>
          <CodexPoolStrategySetting apiBase="http://proxy" />
        </LanguageProvider>,
      );
    });
    await act(async () => { await flush(); });

    expect(strategyTrigger(host).textContent).toContain("Quota");

    await pickStrategy(host, "Round-robin");

    expect(strategyTrigger(host).textContent).toContain("Round-robin");
    expect(strategyTrigger(host).disabled).toBe(true);

    await act(async () => {
      put.resolve(new Response(JSON.stringify({
        ok: true,
        accountPoolStrategy: "round-robin",
        accountPoolStickyLimit: 1,
      }), { status: 200 }));
      await flush();
    });

    expect(strategyTrigger(host).textContent).toContain("Round-robin");
    expect(strategyTrigger(host).disabled).toBe(false);
    expect(host.textContent).toContain("New/unbound assignments before rotate");
  });

  test("a Codex sticky-limit edit preserves the loaded reset-near-weighted strategy", async () => {
    const puts: unknown[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") {
        puts.push(JSON.parse(String(init.body)));
        return new Response(null, { status: 204 });
      }
      return Response.json({ accountPoolStrategy: "reset-near-weighted", accountPoolStickyLimit: 1 });
    }) as typeof fetch;
    const host = testWindow.document.createElement("div");
    testWindow.document.body.appendChild(host as never);
    const { createRoot } = await import("react-dom/client");
    await act(async () => {
      mountedRoot = createRoot(host);
      mountedRoot.render(<LanguageProvider><CodexPoolStrategySetting apiBase="http://proxy" /></LanguageProvider>);
      await flush();
    });
    expect(strategyTrigger(host).textContent).toContain("Weighted by nearest reset");
    const increment = host.querySelector<HTMLButtonElement>('button[aria-label="Increase sticky limit"]')!;
    await act(async () => { increment.click(); await flush(); });
    expect(puts).toEqual([{ provider: "openai", stickyLimit: 2 }]);
    expect(strategyTrigger(host).textContent).toContain("Weighted by nearest reset");
  });

  test("rolls back strategy when save fails", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/codex-auth/active") && (!init || init.method === undefined)) {
        return new Response(JSON.stringify({
          accountPoolStrategy: "quota",
          accountPoolStickyLimit: 1,
        }), { status: 200 });
      }
      if (url.endsWith("/api/pool/settings") && init?.method === "PUT") {
        return new Response("fail", { status: 500 });
      }
      throw new Error(`unexpected fetch: ${url} ${init?.method ?? "GET"}`);
    }) as typeof fetch;

    const host = testWindow.document.createElement("div");
    testWindow.document.body.appendChild(host as never);
    const { createRoot } = await import("react-dom/client");
    await act(async () => {
      mountedRoot = createRoot(host);
      mountedRoot.render(
        <LanguageProvider>
          <CodexPoolStrategySetting apiBase="http://proxy" />
        </LanguageProvider>,
      );
    });
    await act(async () => { await flush(); });

    await pickStrategy(host, "Fill-first");

    expect(strategyTrigger(host).textContent).toContain("Quota");
    expect(host.textContent).toContain("Rotation strategy could not be saved");
  });

  test("ignores stale shared /active reads that started before a successful save", async () => {
    type Observer = {
      beginActiveRead(): number;
      acceptActiveRead(value: unknown, startedRevision: number): void;
      rejectActiveRead(): void;
    };
    let observer: Observer | null = null;
    const put = deferred<Response>();

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/pool/settings") && init?.method === "PUT") {
        return put.promise;
      }
      throw new Error(`unexpected fetch: ${url} ${init?.method ?? "GET"}`);
    }) as typeof fetch;

    const host = testWindow.document.createElement("div");
    testWindow.document.body.appendChild(host as never);
    const { createRoot } = await import("react-dom/client");
    await act(async () => {
      mountedRoot = createRoot(host);
      mountedRoot.render(
        <LanguageProvider>
          <CodexPoolStrategySetting
            apiBase="http://proxy"
            subscribeLoadObserver={(next) => {
              observer = next;
              return () => { observer = null; };
            }}
          />
        </LanguageProvider>,
      );
    });
    await act(async () => { await flush(); });

    expect(observer).not.toBeNull();
    const startedBeforeSave = observer!.beginActiveRead();
    await act(async () => {
      observer!.acceptActiveRead({
        accountPoolStrategy: "quota",
        accountPoolStickyLimit: 1,
      }, startedBeforeSave);
      await flush();
    });
    expect(strategyTrigger(host).textContent).toContain("Quota");

    await pickStrategy(host, "Round-robin");
    expect(strategyTrigger(host).textContent).toContain("Round-robin");

    await act(async () => {
      // Stale poll that began before the PUT must not clobber the optimistic value.
      observer!.acceptActiveRead({
        accountPoolStrategy: "quota",
        accountPoolStickyLimit: 1,
      }, startedBeforeSave);
      await flush();
    });
    expect(strategyTrigger(host).textContent).toContain("Round-robin");

    await act(async () => {
      put.resolve(new Response(JSON.stringify({
        ok: true,
        accountPoolStrategy: "round-robin",
        accountPoolStickyLimit: 1,
      }), { status: 200 }));
      await flush();
    });
    expect(strategyTrigger(host).textContent).toContain("Round-robin");
  });

  test("renders the card title once, without a duplicate field label", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/codex-auth/active") && (!init || init.method === undefined)) {
        return new Response(JSON.stringify({
          accountPoolStrategy: "quota",
          accountPoolStickyLimit: 1,
        }), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url} ${init?.method ?? "GET"}`);
    }) as typeof fetch;

    const host = testWindow.document.createElement("div");
    testWindow.document.body.appendChild(host as never);
    const { createRoot } = await import("react-dom/client");
    await act(async () => {
      mountedRoot = createRoot(host);
      mountedRoot.render(
        <LanguageProvider>
          <CodexPoolStrategySetting apiBase="http://proxy" />
        </LanguageProvider>,
      );
    });
    await act(async () => { await flush(); });

    // The card title is the only VISIBLE occurrence; the select's label is sr-only.
    const visible = [...host.querySelectorAll("*")]
      .filter((el) => !el.classList.contains("sr-only"))
      .filter((el) => el.children.length === 0)
      .map((el) => el.textContent?.trim() ?? "")
      .filter((text) => text === "Rotation strategy");
    expect(visible).toHaveLength(1);
    expect(host.querySelector(".field-label")).toBeNull();

    // Accessibility is preserved: the select still has an accessible name.
    const select = host.querySelector<HTMLSelectElement>("#codex-pool-strategy");
    expect(select?.getAttribute("aria-label")).toBe("Rotation strategy");
  });
});


test("preserve-long-quota survives read/write without normalization to quota", async () => {
  expect(normalizeAccountPoolStrategy("preserve-long-quota")).toBe("preserve-long-quota");
  const read = await getPoolSettings("", "openai", async () => Response.json({ provider: "openai", kind: "codex", strategy: "preserve-long-quota", stickyLimit: 1 }));
  expect(read?.strategy).toBe("preserve-long-quota");
  const written = await putPoolSettings("", "openai", { strategy: "preserve-long-quota" }, async (_url, init) => {
    expect(JSON.parse(String(init?.body))).toMatchObject({ provider: "openai", strategy: "preserve-long-quota" });
    return Response.json({});
  });
  expect(written?.strategy).toBe("preserve-long-quota");
});

test("preserve-long-quota renders its explanation only for Codex", () => {
  const controls = (codex: boolean) => renderToStaticMarkup(
    <LanguageProvider><AccountPoolStrategyControls codex={codex} strategy={codex ? "preserve-long-quota" : "quota"}
      stickyDraft="1" threshold={80} onStrategyChange={() => {}} onStickyDraftChange={() => {}} onStickyCommit={() => {}} /></LanguageProvider>,
  );
  expect(controls(true)).toContain("Preserve long-term quota");
  expect(controls(true)).toContain("short-only");
  expect(controls(true)).toContain("prefer usage below 80% or not yet read, otherwise lowest usage");
  expect(controls(false)).not.toContain("Preserve long-term quota");
});

test("canonical reset-first settings survive a read and an empty successful write", async () => {
  const read = await getPoolSettings("", "openai", async () => Response.json({ provider: "openai", kind: "codex", strategy: "reset-first", stickyLimit: 1 }));
  expect(read?.strategy).toBe("reset-first");
  const written = await putPoolSettings("", "openai", { strategy: "reset-first" }, async (_url, init) => {
    expect(JSON.parse(String(init?.body))).toMatchObject({ provider: "openai", strategy: "reset-first" });
    return new Response(null, { status: 204 });
  });
  expect(written?.strategy).toBe("reset-first");
});
