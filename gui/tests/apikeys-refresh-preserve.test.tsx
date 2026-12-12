import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import ApiKeys from "../src/pages/ApiKeys";

const originalFetch = globalThis.fetch;
let restoreGlobals: (() => void) | undefined;
let previousLanguageDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  clearClientResourceStoresForTests();
  previousLanguageDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, "language");
  Object.defineProperty(globalThis.navigator, "language", { configurable: true, value: "en-US" });
  const previous = {
    document: Object.getOwnPropertyDescriptor(globalThis, "document"),
    window: Object.getOwnPropertyDescriptor(globalThis, "window"),
    localStorage: Object.getOwnPropertyDescriptor(globalThis, "localStorage"),
    actEnv: Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT"),
  };
  restoreGlobals = () => {
    for (const [key, descriptor] of [
      ["document", previous.document],
      ["window", previous.window],
      ["localStorage", previous.localStorage],
      ["IS_REACT_ACT_ENVIRONMENT", previous.actEnv],
    ] as const) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
    if (previousLanguageDescriptor) {
      Object.defineProperty(globalThis.navigator, "language", previousLanguageDescriptor);
    } else {
      delete (globalThis.navigator as { language?: string }).language;
    }
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearClientResourceStoresForTests();
  restoreGlobals?.();
});

const AUTH_MATRIX = [
  { endpoint: "/v1/responses", bearer: "rejected", dedicated: "required", xApiKey: "rejected" },
  { endpoint: "/v1/chat/completions", bearer: "rejected", dedicated: "required", xApiKey: "rejected" },
  { endpoint: "/v1/messages", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" },
  { endpoint: "/v1/models", bearer: "accepted", dedicated: "accepted", xApiKey: "accepted" },
];

const EXISTING_KEY = {
  id: "key-1",
  name: "existing-key",
  prefix: "ocx_data_12345678...",
  createdAt: "2026-01-15T12:00:00.000Z",
  usage: { requests7d: 3, totalRequests: 8, lastUsedAt: "2026-07-30T12:00:00.000Z" },
};

const KEYS_OK = {
  keys: [EXISTING_KEY],
  attributionSince: "2026-07-20T00:00:00.000Z",
  authMatrix: AUTH_MATRIX,
  baseUrl: "http://127.0.0.1:10100/v1",
  endpoint: "http://127.0.0.1:10100/v1/responses",
  responsesEndpoint: "http://127.0.0.1:10100/v1/responses",
  chatCompletionsEndpoint: "http://127.0.0.1:10100/v1/chat/completions",
  messagesEndpoint: "http://127.0.0.1:10100/v1/messages",
  modelsEndpoint: "http://127.0.0.1:10100/v1/models",
  claudeCodeEnabled: true,
};

test("successful key create keeps last-good keys visible when follow-up refresh fails", async () => {
  const testWindow = new Window({ url: "http://localhost/" });
  const container = testWindow.document.createElement("div");
  testWindow.document.body.appendChild(container);
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    localStorage: { configurable: true, value: testWindow.localStorage },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });

  let keysGets = 0;
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.endsWith("/v1/models")) {
      return Response.json({ data: [] });
    }
    if (url.endsWith("/api/keys") && method === "GET") {
      keysGets += 1;
      if (keysGets === 1) return Response.json(KEYS_OK);
      return new Response("upstream unavailable", { status: 503 });
    }
    if (url.endsWith("/api/keys") && method === "POST") {
      return Response.json({ key: "ocx_new_secret_value_only_shown_once" });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const { createRoot } = await import("react-dom/client");
  let root!: Root;
  try {
    await act(async () => {
      root = createRoot(container);
      root.render(
        <LanguageProvider>
          <ApiKeys apiBase="http://localhost" />
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await new Promise<void>((resolve) => testWindow.setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain("existing-key");
    expect(container.textContent).toContain("existing-key");
    expect(container.textContent).toContain("http://127.0.0.1:10100/v1");
    expect(container.textContent).not.toContain("Could not load API keys.");

    const generate = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.includes("Generate"));
    expect(generate).toBeTruthy();

    await act(async () => {
      generate!.click();
      await new Promise<void>((resolve) => testWindow.setTimeout(resolve, 0));
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise<void>((resolve) => testWindow.setTimeout(resolve, 0));
      await Promise.resolve();
    });

    expect(keysGets).toBeGreaterThanOrEqual(2);
    expect(container.textContent).toContain("existing-key");
    expect(container.textContent).toContain("existing-key");
    expect(container.textContent).toContain("http://127.0.0.1:10100/v1");
    expect(container.textContent).toContain("Could not load API keys.");
    expect(container.textContent).not.toContain("No API keys yet.");
  } finally {
    await act(async () => root.unmount());
    testWindow.close();
  }
});

test("successful key delete keeps last-good keys visible when follow-up refresh fails", async () => {
  const testWindow = new Window({ url: "http://localhost/" });
  const container = testWindow.document.createElement("div");
  testWindow.document.body.appendChild(container);
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    localStorage: { configurable: true, value: testWindow.localStorage },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });

  let keysGets = 0;
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.endsWith("/v1/models")) {
      return Response.json({ data: [] });
    }
    if (url.endsWith("/api/keys") && method === "GET") {
      keysGets += 1;
      if (keysGets === 1) return Response.json(KEYS_OK);
      return Response.json({ not: "keys" }, { status: 500 });
    }
    if (url.endsWith("/api/keys") && method === "DELETE") {
      return Response.json({ ok: true });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const { createRoot } = await import("react-dom/client");
  let root!: Root;
  try {
    await act(async () => {
      root = createRoot(container);
      root.render(
        <LanguageProvider>
          <ApiKeys apiBase="http://localhost" />
        </LanguageProvider>,
      );
    });
    await act(async () => {
      await new Promise<void>((resolve) => testWindow.setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain("existing-key");

    // Retargeted from the rail to the key table; the invariant under test —
    // last-good keys survive a failed post-delete refresh — is unchanged.
    const keyRow = [...container.querySelectorAll<HTMLButtonElement>(".awi-keylist-name")]
      .find((button) => button.textContent?.includes("existing-key"));
    expect(keyRow).toBeTruthy();
    await act(async () => {
      keyRow!.click();
      await new Promise<void>((resolve) => testWindow.setTimeout(resolve, 0));
    });

    const deleteBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Delete API key"]');
    expect(deleteBtn).toBeTruthy();
    await act(async () => {
      deleteBtn!.click();
    });
    await act(async () => {
      await new Promise<void>((resolve) => testWindow.setTimeout(resolve, 310));
    });

    const confirmBtn = [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.includes("Confirm"));
    expect(confirmBtn).toBeTruthy();
    expect(confirmBtn!.disabled).toBe(false);

    await act(async () => {
      confirmBtn!.click();
      await new Promise<void>((resolve) => testWindow.setTimeout(resolve, 0));
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise<void>((resolve) => testWindow.setTimeout(resolve, 0));
      await Promise.resolve();
    });

    expect(keysGets).toBeGreaterThanOrEqual(2);
    expect(container.textContent).toContain("existing-key");
    expect(container.textContent).toContain("existing-key");
    expect(container.textContent).toContain("Could not load API keys.");
  } finally {
    await act(async () => root.unmount());
    testWindow.close();
  }
});

test("a budget edit starts from the list the server confirmed, not from a refresh still in flight", async () => {
  const testWindow = new Window({ url: "http://localhost/" });
  const container = testWindow.document.createElement("div");
  testWindow.document.body.appendChild(container);
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    localStorage: { configurable: true, value: testWindow.localStorage },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });

  const budget = (id: string, limit: number) => ({
    id, metric: "usd", limit, period: "month", used: 0, unpricedRequests: 0,
    periodStart: "2026-12-01T00:00:00.000Z", resetsAt: "2027-01-01T00:00:00.000Z", exhausted: false,
  });
  const patches: Array<Record<string, unknown>> = [];
  let keysGets = 0;
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.endsWith("/v1/models")) return Response.json({ data: [] });
    if (url.includes("/api/usage")) return Response.json({ summary: { requests: 0 }, models: [] });
    if (url.endsWith("/api/keys") && method === "GET") {
      keysGets += 1;
      if (keysGets === 1) {
        return Response.json({ ...KEYS_OK, keys: [{ ...EXISTING_KEY, status: "active", budgets: [budget("b1", 10), budget("b2", 20)] }] });
      }
      // The follow-up refresh never lands: only the PATCH answer can tell the pane what was saved.
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }
    if (url.endsWith("/api/keys") && method === "PATCH") {
      const body = JSON.parse(String(init?.body)) as { id: string; budgets: Array<{ id: string; limit: number }> | null };
      patches.push(body);
      const kept = (body.budgets ?? []).map(entry => budget(entry.id, entry.limit));
      return Response.json({
        id: body.id, name: EXISTING_KEY.name, createdAt: EXISTING_KEY.createdAt, status: "active",
        ...(kept.length > 0 ? { budgets: kept } : {}),
      });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const { createRoot } = await import("react-dom/client");
  let root!: Root;
  const settle = () => act(async () => {
    await new Promise<void>((resolve) => testWindow.setTimeout(resolve, 0));
    await Promise.resolve();
  });
  try {
    await act(async () => {
      root = createRoot(container);
      root.render(
        <LanguageProvider>
          <ApiKeys apiBase="http://localhost" />
        </LanguageProvider>,
      );
    });
    await settle();
    const keyRow = [...container.querySelectorAll<HTMLButtonElement>(".awi-keylist-name")]
      .find((button) => button.textContent?.includes("existing-key"));
    await act(async () => { keyRow!.click(); });
    await settle();

    const removeButtons = () => [...container.querySelectorAll<HTMLButtonElement>(".akp-budget-remove")];
    expect(removeButtons()).toHaveLength(2);
    await act(async () => { removeButtons()[0]!.click(); });
    await settle();
    expect(patches.at(-1)?.budgets).toEqual([{ id: "b2", metric: "usd", limit: 20, period: "month" }]);
    expect(removeButtons()).toHaveLength(1);

    // Removing the last budget sends an empty list; building it from the pre-save entry
    // would resurrect the budget removed a moment ago.
    await act(async () => { removeButtons()[0]!.click(); });
    await settle();
    expect(patches.at(-1)?.budgets).toBeNull();
    expect(removeButtons()).toHaveLength(0);
    expect(container.textContent).toContain("No budget. This key can spend without limit.");
  } finally {
    await act(async () => root.unmount());
    testWindow.close();
  }
});


test("an older PATCH answer arriving last does not undo a field another section saved since", async () => {
  const testWindow = new Window({ url: "http://localhost/" });
  const container = testWindow.document.createElement("div");
  testWindow.document.body.appendChild(container);
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    localStorage: { configurable: true, value: testWindow.localStorage },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });

  const budget = (id: string, limit: number) => ({
    id, metric: "usd", limit, period: "month", used: 0, unpricedRequests: 0,
    periodStart: "2026-12-01T00:00:00.000Z", resetsAt: "2027-01-01T00:00:00.000Z", exhausted: false,
  });
  const patches: Array<Record<string, unknown>> = [];
  let answerDisable: (() => void) | undefined;
  let keysGets = 0;
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.endsWith("/v1/models")) return Response.json({ data: [] });
    if (url.includes("/api/usage")) return Response.json({ summary: { requests: 0 }, models: [] });
    if (url.endsWith("/api/keys") && method === "GET") {
      keysGets += 1;
      if (keysGets === 1) {
        return Response.json({ ...KEYS_OK, keys: [{ ...EXISTING_KEY, status: "active", budgets: [budget("b1", 10), budget("b2", 20)] }] });
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }
    if (url.endsWith("/api/keys") && method === "PATCH") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      patches.push(body);
      const head = { id: body.id, name: EXISTING_KEY.name, createdAt: EXISTING_KEY.createdAt };
      if (body.disabled === true) {
        // Committed before the budget edit, so its whole-policy answer still lists both budgets.
        return new Promise<Response>(resolve => {
          answerDisable = () => resolve(Response.json({
            ...head, status: "disabled", disabled: true, budgets: [budget("b1", 10), budget("b2", 20)],
          }));
        });
      }
      const kept = ((body.budgets ?? []) as Array<{ id: string; limit: number }>).map(entry => budget(entry.id, entry.limit));
      return Response.json({ ...head, status: "active", ...(kept.length > 0 ? { budgets: kept } : {}) });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const { createRoot } = await import("react-dom/client");
  let root!: Root;
  const settle = () => act(async () => {
    await new Promise<void>((resolve) => testWindow.setTimeout(resolve, 0));
    await Promise.resolve();
  });
  try {
    await act(async () => {
      root = createRoot(container);
      root.render(
        <LanguageProvider>
          <ApiKeys apiBase="http://localhost" />
        </LanguageProvider>,
      );
    });
    await settle();
    const keyRow = [...container.querySelectorAll<HTMLButtonElement>(".awi-keylist-name")]
      .find((button) => button.textContent?.includes("existing-key"));
    await act(async () => { keyRow!.click(); });
    await settle();

    const disable = [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Disable");
    await act(async () => { disable!.click(); });
    await settle();
    const removeButtons = () => [...container.querySelectorAll<HTMLButtonElement>(".akp-budget-remove")];
    await act(async () => { removeButtons()[0]!.click(); });
    await settle();
    expect(removeButtons()).toHaveLength(1);

    await act(async () => { answerDisable!(); });
    await settle();
    // The late lifecycle answer sets the status and leaves the budgets the later save confirmed.
    expect(container.querySelector(".akp-title-row .badge")?.textContent).toBe("Disabled");
    expect(removeButtons()).toHaveLength(1);
    await act(async () => { removeButtons()[0]!.click(); });
    await settle();
    expect(patches.at(-1)?.budgets).toBeNull();
  } finally {
    await act(async () => root.unmount());
    testWindow.close();
  }
});


test("a late lifecycle answer leaves the status the merged lifecycle fields give", async () => {
  const testWindow = new Window({ url: "http://localhost/" });
  const container = testWindow.document.createElement("div");
  testWindow.document.body.appendChild(container);
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    localStorage: { configurable: true, value: testWindow.localStorage },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });
  let answerExpiry: (() => void) | undefined;
  let keysGets = 0;
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.endsWith("/v1/models")) return Response.json({ data: [] });
    if (url.includes("/api/usage")) return Response.json({ summary: { requests: 0 }, models: [] });
    if (url.endsWith("/api/keys") && method === "GET") {
      keysGets += 1;
      if (keysGets === 1) return Response.json({ ...KEYS_OK, keys: [{ ...EXISTING_KEY, status: "active" }] });
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }
    if (url.endsWith("/api/keys") && method === "PATCH") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const head = { id: body.id, name: EXISTING_KEY.name, createdAt: EXISTING_KEY.createdAt };
      if (typeof body.expiresAt === "string") {
        // Committed before the disable, so its answer still reads the key as active.
        return new Promise<Response>(resolve => {
          answerExpiry = () => resolve(Response.json({ ...head, status: "active", expiresAt: body.expiresAt }));
        });
      }
      return Response.json({ ...head, status: "disabled", disabled: true });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const { createRoot } = await import("react-dom/client");
  let root!: Root;
  const settle = () => act(async () => {
    await new Promise<void>((resolve) => testWindow.setTimeout(resolve, 0));
    await Promise.resolve();
  });
  const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find(candidate => candidate.textContent === label)!;
  try {
    await act(async () => {
      root = createRoot(container);
      root.render(
        <LanguageProvider>
          <ApiKeys apiBase="http://localhost" />
        </LanguageProvider>,
      );
    });
    await settle();
    await act(async () => { container.querySelector<HTMLButtonElement>(".awi-keylist-name")!.click(); });
    await settle();
    await act(async () => { button("Set a date").click(); });
    const date = container.querySelector<HTMLInputElement>('input[type="date"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(testWindow.HTMLInputElement.prototype, "value")!.set!.call(date, "2099-03-15");
      date.dispatchEvent(new testWindow.Event("input", { bubbles: true }) as unknown as Event);
    });
    await act(async () => { button("Save date").click(); });
    await act(async () => { button("Disable").click(); });
    await settle();
    const badge = () => container.querySelector(".akp-title-row .badge")?.textContent;
    expect(badge()).toBe("Disabled");
    await act(async () => { answerExpiry!(); });
    await settle();
    expect(badge()).toBe("Disabled");
  } finally {
    await act(async () => root.unmount());
    testWindow.close();
  }
});

test("a save whose answer cannot be read resolves only once the committed list is read", async () => {
  const testWindow = new Window({ url: "http://localhost/" });
  const container = testWindow.document.createElement("div");
  testWindow.document.body.appendChild(container);
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    localStorage: { configurable: true, value: testWindow.localStorage },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });
  const budget = (id: string, limit: number) => ({
    id, metric: "usd", limit, period: "month", used: 0, unpricedRequests: 0,
    periodStart: "2026-12-01T00:00:00.000Z", resetsAt: "2027-01-01T00:00:00.000Z", exhausted: false,
  });
  let committed = [budget("b1", 10), budget("b2", 20)];
  let readsFail = false;
  let reads = 0;
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.endsWith("/v1/models")) return Response.json({ data: [] });
    if (url.includes("/api/usage")) return Response.json({ summary: { requests: 0 }, models: [] });
    if (url.endsWith("/api/keys") && method === "GET") {
      reads += 1;
      // The refresh that follows the save fails, so only the read standing in for the answer reports.
      if (readsFail || reads === 3) return new Response(null, { status: 500 });
      return Response.json({
        ...KEYS_OK,
        // The history import is still counting by the time the save is read back.
        ...(reads > 1 ? { budgetHistory: "importing" } : {}),
        keys: [{ ...EXISTING_KEY, status: "active", ...(committed.length > 0 ? { budgets: committed } : {}) }],
      });
    }
    if (url.endsWith("/api/keys") && method === "PATCH") {
      const body = JSON.parse(String(init?.body)) as { budgets: Array<{ id: string; limit: number }> | null };
      committed = (body.budgets ?? []).map(entry => budget(entry.id, entry.limit));
      // Saved, but the answer's body never arrives intact.
      return new Response("{truncated", { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const { createRoot } = await import("react-dom/client");
  let root!: Root;
  const settle = () => act(async () => {
    await new Promise<void>((resolve) => testWindow.setTimeout(resolve, 0));
    await Promise.resolve();
  });
  try {
    await act(async () => {
      root = createRoot(container);
      root.render(
        <LanguageProvider>
          <ApiKeys apiBase="http://localhost" />
        </LanguageProvider>,
      );
    });
    await settle();
    await act(async () => { container.querySelector<HTMLButtonElement>(".awi-keylist-name")!.click(); });
    await settle();
    const removeButtons = () => [...container.querySelectorAll<HTMLButtonElement>(".akp-budget-remove")];
    await act(async () => { removeButtons()[0]!.click(); });
    await settle();
    // The committed list was read in place of the answer.
    expect(removeButtons()).toHaveLength(1);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    // So was the history import's state, which the page shows and keeps polling.
    expect(container.textContent).toContain("Counting this key's earlier usage.");

    readsFail = true;
    await act(async () => { removeButtons()[0]!.click(); });
    await settle();
    // Neither the answer nor a read confirmed the list, so the save is not reported as done.
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Could not save the change. Try again.");
  } finally {
    await act(async () => root.unmount());
    testWindow.close();
  }
});


test("a read standing in for an unreadable answer does not undo a save another section made since", async () => {
  const testWindow = new Window({ url: "http://localhost/" });
  const container = testWindow.document.createElement("div");
  testWindow.document.body.appendChild(container);
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    localStorage: { configurable: true, value: testWindow.localStorage },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });
  const budget = (id: string, limit: number) => ({
    id, metric: "usd", limit, period: "month", used: 0, unpricedRequests: 0,
    periodStart: "2026-12-01T00:00:00.000Z", resetsAt: "2027-01-01T00:00:00.000Z", exhausted: false,
  });
  const patches: Array<Record<string, unknown>> = [];
  let keysGets = 0;
  let answerStaleRead: (() => void) | undefined;
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.endsWith("/v1/models")) return Response.json({ data: [] });
    if (url.includes("/api/usage")) return Response.json({ summary: { requests: 0 }, models: [] });
    if (url.endsWith("/api/keys") && method === "GET") {
      keysGets += 1;
      if (keysGets === 1) return Response.json({ ...KEYS_OK, keys: [{ ...EXISTING_KEY, status: "active", budgets: [budget("b1", 10), budget("b2", 20)] }] });
      if (keysGets === 2) {
        // The read that stands in for the expiry answer, taken before the budget removal committed.
        return new Promise<Response>(resolve => {
          answerStaleRead = () => resolve(Response.json({ ...KEYS_OK, keys: [{
            ...EXISTING_KEY, status: "active", expiresAt: "2099-03-16T00:00:00.000Z", budgets: [budget("b1", 10), budget("b2", 20)],
          }] }));
        });
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }
    if (url.endsWith("/api/keys") && method === "PATCH") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      patches.push(body);
      if (typeof body.expiresAt === "string") return new Response("{truncated", { status: 200 });
      const kept = ((body.budgets ?? []) as Array<{ id: string; limit: number }>).map(entry => budget(entry.id, entry.limit));
      return Response.json({ id: body.id, name: EXISTING_KEY.name, createdAt: EXISTING_KEY.createdAt, status: "active", ...(kept.length > 0 ? { budgets: kept } : {}) });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const { createRoot } = await import("react-dom/client");
  let root!: Root;
  const settle = () => act(async () => {
    await new Promise<void>((resolve) => testWindow.setTimeout(resolve, 0));
    await Promise.resolve();
  });
  const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find(candidate => candidate.textContent === label)!;
  try {
    await act(async () => {
      root = createRoot(container);
      root.render(
        <LanguageProvider>
          <ApiKeys apiBase="http://localhost" />
        </LanguageProvider>,
      );
    });
    await settle();
    await act(async () => { container.querySelector<HTMLButtonElement>(".awi-keylist-name")!.click(); });
    await settle();
    await act(async () => { button("Set a date").click(); });
    const date = container.querySelector<HTMLInputElement>('input[type="date"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(testWindow.HTMLInputElement.prototype, "value")!.set!.call(date, "2099-03-15");
      date.dispatchEvent(new testWindow.Event("input", { bubbles: true }) as unknown as Event);
    });
    await act(async () => { button("Save date").click(); });
    await settle();
    const removeButtons = () => [...container.querySelectorAll<HTMLButtonElement>(".akp-budget-remove")];
    await act(async () => { removeButtons()[0]!.click(); });
    await settle();
    expect(removeButtons()).toHaveLength(1);

    await act(async () => { answerStaleRead!(); });
    await settle();
    // The stale read confirmed the expiry and left the budgets the later save confirmed.
    expect(removeButtons()).toHaveLength(1);
    await act(async () => { removeButtons()[0]!.click(); });
    await settle();
    expect(patches.at(-1)?.budgets).toBeNull();
  } finally {
    await act(async () => root.unmount());
    testWindow.close();
  }
});


test("a read standing in for an answer never ends the history import's polling on its own", async () => {
  const testWindow = new Window({ url: "http://localhost/" });
  const container = testWindow.document.createElement("div");
  testWindow.document.body.appendChild(container);
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    localStorage: { configurable: true, value: testWindow.localStorage },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });
  let patched = false;
  let readsAfterPatch = 0;
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.endsWith("/v1/models")) return Response.json({ data: [] });
    if (url.includes("/api/usage")) return Response.json({ summary: { requests: 0 }, models: [] });
    if (url.endsWith("/api/keys") && method === "GET") {
      if (!patched) return Response.json({ ...KEYS_OK, budgetHistory: "importing", keys: [{ ...EXISTING_KEY, status: "active" }] });
      readsAfterPatch += 1;
      // The read standing in for the answer sees the import done; the refresh after it fails.
      if (readsAfterPatch === 1) return Response.json({ ...KEYS_OK, budgetHistory: "complete", keys: [{ ...EXISTING_KEY, status: "active", expiresAt: "2099-03-16T00:00:00.000Z" }] });
      return new Response(null, { status: 500 });
    }
    if (url.endsWith("/api/keys") && method === "PATCH") {
      patched = true;
      return new Response("{truncated", { status: 200 });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const { createRoot } = await import("react-dom/client");
  let root!: Root;
  const settle = () => act(async () => {
    await new Promise<void>((resolve) => testWindow.setTimeout(resolve, 0));
    await Promise.resolve();
  });
  const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find(candidate => candidate.textContent === label)!;
  try {
    await act(async () => {
      root = createRoot(container);
      root.render(
        <LanguageProvider>
          <ApiKeys apiBase="http://localhost" />
        </LanguageProvider>,
      );
    });
    await settle();
    await act(async () => { container.querySelector<HTMLButtonElement>(".awi-keylist-name")!.click(); });
    await settle();
    expect(container.textContent).toContain("Counting this key's earlier usage.");
    await act(async () => { button("Set a date").click(); });
    const date = container.querySelector<HTMLInputElement>('input[type="date"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(testWindow.HTMLInputElement.prototype, "value")!.set!.call(date, "2099-03-15");
      date.dispatchEvent(new testWindow.Event("input", { bubbles: true }) as unknown as Event);
    });
    await act(async () => { button("Save date").click(); });
    await settle();
    // No full read has published the imported figures yet, so the import is still shown and polled.
    expect(container.textContent).toContain("Counting this key's earlier usage.");
  } finally {
    await act(async () => root.unmount());
    testWindow.close();
  }
});


test("while budget history is importing the page reads the key list again until it completes", async () => {
  const testWindow = new Window({ url: "http://localhost/" });
  const container = testWindow.document.createElement("div");
  testWindow.document.body.appendChild(container);
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    localStorage: { configurable: true, value: testWindow.localStorage },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });

  const budget = {
    id: "b1", metric: "usd", limit: 10, period: "month", used: 0, unpricedRequests: 0,
    periodStart: "2026-12-01T00:00:00.000Z", resetsAt: "2027-01-01T00:00:00.000Z", exhausted: false,
  };
  let keysGets = 0;
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.endsWith("/v1/models")) return Response.json({ data: [] });
    if (url.includes("/api/usage")) return Response.json({ summary: { requests: 0 }, models: [] });
    if (url.endsWith("/api/keys") && method === "GET") {
      keysGets += 1;
      return Response.json({
        ...KEYS_OK,
        keys: [{ ...EXISTING_KEY, status: "active", budgets: [budget] }],
        budgetHistory: keysGets === 1 ? "importing" : "complete",
      });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const importing = "Counting this key's earlier usage.";
  const { createRoot } = await import("react-dom/client");
  let root!: Root;
  const wait = (ms: number) => act(async () => {
    await new Promise<void>((resolve) => testWindow.setTimeout(resolve, ms));
  });
  try {
    await act(async () => {
      root = createRoot(container);
      root.render(
        <LanguageProvider>
          <ApiKeys apiBase="http://localhost" />
        </LanguageProvider>,
      );
    });
    await wait(0);
    const keyRow = [...container.querySelectorAll<HTMLButtonElement>(".awi-keylist-name")]
      .find((button) => button.textContent?.includes("existing-key"));
    await act(async () => { keyRow!.click(); });
    await wait(0);
    expect(container.textContent).toContain(importing);

    // One poll interval later the re-read reports the import finished.
    await wait(2_500);
    expect(keysGets).toBe(2);
    expect(container.textContent).not.toContain(importing);

    // Once complete, the list is not read again on a timer.
    await wait(2_500);
    expect(keysGets).toBe(2);
  } finally {
    await act(async () => root.unmount());
    testWindow.close();
  }
}, 15_000);

test("a PATCH the server refuses shows its reason, and any other failure offers a retry", async () => {
  const testWindow = new Window({ url: "http://localhost/" });
  const container = testWindow.document.createElement("div");
  testWindow.document.body.appendChild(container);
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    localStorage: { configurable: true, value: testWindow.localStorage },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });

  const patchAnswers = [
    Response.json({ error: "budgets: Too big: expected number to be <=1000000000000" }, { status: 400 }),
    new Response("upstream unavailable", { status: 503 }),
  ];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.endsWith("/v1/models")) return Response.json({ data: [] });
    if (url.includes("/api/usage")) return Response.json({ summary: { requests: 0 }, models: [] });
    if (url.endsWith("/api/keys") && method === "GET") {
      return Response.json({ ...KEYS_OK, keys: [{ ...EXISTING_KEY, status: "active" }] });
    }
    if (url.endsWith("/api/keys") && method === "PATCH") return patchAnswers.shift()!;
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const { createRoot } = await import("react-dom/client");
  let root!: Root;
  const settle = () => act(async () => {
    await new Promise<void>((resolve) => testWindow.setTimeout(resolve, 0));
    await Promise.resolve();
  });
  const disable = () => [...container.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Disable")!;
  try {
    await act(async () => {
      root = createRoot(container);
      root.render(
        <LanguageProvider>
          <ApiKeys apiBase="http://localhost" />
        </LanguageProvider>,
      );
    });
    await settle();
    const keyRow = [...container.querySelectorAll<HTMLButtonElement>(".awi-keylist-name")]
      .find((button) => button.textContent?.includes("existing-key"));
    await act(async () => { keyRow!.click(); });
    await settle();

    await act(async () => { disable().click(); });
    await settle();
    const alert = () => container.querySelector('[role="alert"]');
    expect(alert()?.textContent).toBe("The server rejected this change. budgets: Too big: expected number to be <=1000000000000");

    await act(async () => { disable().click(); });
    await settle();
    expect(alert()?.textContent).toBe("Could not save the change. Try again.");
  } finally {
    await act(async () => root.unmount());
    testWindow.close();
  }
});

test("after an access save the section shows the saved access with nothing left to save", async () => {
  const testWindow = new Window({ url: "http://localhost/" });
  const container = testWindow.document.createElement("div");
  testWindow.document.body.appendChild(container);
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    localStorage: { configurable: true, value: testWindow.localStorage },
    IS_REACT_ACT_ENVIRONMENT: { configurable: true, value: true },
  });

  const patches: Array<Record<string, unknown>> = [];
  let keysGets = 0;
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.endsWith("/v1/models")) return Response.json({ data: [{ id: "test/gpt-test", owned_by: "test" }] });
    if (url.includes("/api/usage")) return Response.json({ summary: { requests: 0 }, models: [] });
    if (url.endsWith("/api/keys") && method === "GET") {
      keysGets += 1;
      if (keysGets === 1) return Response.json({ ...KEYS_OK, keys: [{ ...EXISTING_KEY, status: "active" }] });
      // The follow-up refresh never lands: the PATCH answer alone has to reset the draft.
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }
    if (url.endsWith("/api/keys") && method === "PATCH") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      patches.push(body);
      return Response.json({
        id: body.id, name: EXISTING_KEY.name, createdAt: EXISTING_KEY.createdAt, status: "active",
        ...(Array.isArray(body.allowedProviders) ? { allowedProviders: body.allowedProviders } : {}),
        ...(body.allowMeteredComboTargets === true ? { allowMeteredComboTargets: true } : {}),
      });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const { createRoot } = await import("react-dom/client");
  let root!: Root;
  const settle = () => act(async () => {
    await new Promise<void>((resolve) => testWindow.setTimeout(resolve, 0));
    await Promise.resolve();
  });
  const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find(candidate => candidate.textContent === label);
  try {
    await act(async () => {
      root = createRoot(container);
      root.render(
        <LanguageProvider>
          <ApiKeys apiBase="http://localhost" />
        </LanguageProvider>,
      );
    });
    await settle();
    const keyRow = [...container.querySelectorAll<HTMLButtonElement>(".awi-keylist-name")]
      .find((candidate) => candidate.textContent?.includes("existing-key"));
    await act(async () => { keyRow!.click(); });
    await settle();

    await act(async () => { button("Selected providers")!.click(); });
    const chip = container.querySelector<HTMLInputElement>(".akp-chip input")!;
    await act(async () => { chip.click(); });
    await act(async () => { container.querySelector<HTMLButtonElement>('[role="switch"]')!.click(); });
    await act(async () => { button("Save access")!.click(); });
    await settle();

    expect(patches.at(-1)).toMatchObject({ allowedProviders: ["test"], allowMeteredComboTargets: true });
    expect(button("Save access")).toBeUndefined();
    expect(button("Discard changes")).toBeUndefined();
    expect(button("Selected providers")!.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector<HTMLInputElement>(".akp-chip input")!.checked).toBe(true);
    expect(container.querySelector('[role="switch"]')!.getAttribute("aria-checked")).toBe("true");
  } finally {
    await act(async () => root.unmount());
    testWindow.close();
  }
});
