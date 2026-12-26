import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { LanguageProvider } from "../src/i18n/provider";
import { clearClientResourceStoresForTests } from "../src/client-resource";
import Storage from "../src/pages/Storage";

const globals = ["document", "window", "navigator", "localStorage", "sessionStorage", "IS_REACT_ACT_ENVIRONMENT"] as const;
let previousGlobals: Record<(typeof globals)[number], unknown>;
let testWindow: Window;
const originalFetch = globalThis.fetch;

const BASE_REPORT = {
  codexHome: "/tmp/codex-home",
  generatedAt: 1_770_000_000_000,
  total: { bytes: 1024, fileCount: 1 },
  buckets: [{ key: "other", label: "Other", bytes: 1024, fileCount: 1 }],
};

const DEFAULT_POLICY = {
  enabled: false,
  trigger: { archivedBytesOver: 5 * 1024 ** 3 },
  target: { removeOldestPercent: 25 },
  schedule: "manual",
  mode: "quarantine",
};

beforeEach(() => {
  clearClientResourceStoresForTests();
  previousGlobals = Object.fromEntries(globals.map(key => [key, Reflect.get(globalThis, key)])) as typeof previousGlobals;
  testWindow = new Window({ url: "http://localhost/" });
  Object.defineProperties(globalThis, {
    document: { configurable: true, value: testWindow.document },
    window: { configurable: true, value: testWindow },
    navigator: { configurable: true, value: testWindow.navigator },
    localStorage: { configurable: true, value: testWindow.localStorage },
    sessionStorage: { configurable: true, value: testWindow.sessionStorage },
  });
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  testWindow.sessionStorage.clear();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearClientResourceStoresForTests();
  testWindow.close();
  for (const key of globals) {
    Object.defineProperty(globalThis, key, { configurable: true, value: previousGlobals[key] });
  }
});

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await act(async () => {
      await new Promise<void>(resolve => testWindow.setTimeout(resolve, 10));
    });
  }
}

function mockStorageFetch(ledgerPayload: unknown, ledgerStatus = 200): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/storage/ledger")) {
      return Response.json(ledgerPayload, { status: ledgerStatus });
    }
    if (url.endsWith("/api/storage/cleanup-policy")) return Response.json(DEFAULT_POLICY);
    if (url.endsWith("/api/storage/trash")) return Response.json({ entries: [] });
    if (url.endsWith("/api/storage")) return Response.json(BASE_REPORT);
    return new Response(null, { status: 404 });
  }) as typeof fetch;
}

test("Storage renders usage history compression savings and waiting files", async () => {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  mockStorageFetch({
    compression: true,
    historyBytes: 300_000_000,
    storedBytes: 15_000_000,
    compressedParts: 2,
    waitingFiles: 1,
    waitingRowBytes: 0,
  });

  let root!: Root;
  try {
    await act(async () => {
      root = createRoot(container);
      root.render(<LanguageProvider><Storage apiBase="http://localhost" /></LanguageProvider>);
    });
    await waitFor(() => container.querySelector('[data-testid="storage-usage-ledger-card"]') !== null);
    const card = container.querySelector('[data-testid="storage-usage-ledger-card"]')!;
    expect(card.textContent).toContain("On");
    expect(card.textContent).toContain("saved");
    expect(card.textContent).toContain("2");
    expect(card.textContent).toContain("1");
    expect(container.querySelector('[data-testid="storage-ledger-problem"]')).toBeNull();
    expect(container.querySelector('[data-testid="storage-ledger-waiting-rows"]')).toBeNull();
    expect(container.querySelector('[data-testid="storage-ledger-stranded-rows"]')).toBeNull();
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("Storage renders stuck compression reason, waiting late rows, and stranded rows", async () => {
  const { createRoot } = await import("react-dom/client");
  const container = document.createElement("div");
  document.body.append(container);
  mockStorageFetch({
    compression: true,
    historyBytes: 8_700_000_000,
    storedBytes: 8_700_000_000,
    compressedParts: 0,
    waitingFiles: 0,
    waitingRowBytes: 4096,
    problem: {
      since: "2026-12-22T14:10:00.000Z",
      reason: "another program keeps usage.jsonl open",
    },
  });

  let root!: Root;
  try {
    await act(async () => {
      root = createRoot(container);
      root.render(<LanguageProvider><Storage apiBase="http://localhost" /></LanguageProvider>);
    });
    await waitFor(() => container.querySelector('[data-testid="storage-ledger-problem"]') !== null);
    const card = container.querySelector('[data-testid="storage-usage-ledger-card"]')!;
    expect(card.textContent).toContain("no space is being saved");
    expect(card.textContent).toContain("another program keeps usage.jsonl open");
    const waiting = container.querySelector('[data-testid="storage-ledger-waiting-rows"]');
    expect(waiting).not.toBeNull();
    expect(waiting?.textContent).toContain("ocx storage ledger restore --yes");
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }

  // Verify strandedRows state renders manual recovery guidance.
  clearClientResourceStoresForTests();
  const container2 = document.createElement("div");
  document.body.append(container2);
  mockStorageFetch({
    compression: true,
    historyBytes: 2_000_000,
    storedBytes: 2_000_000,
    compressedParts: 0,
    waitingFiles: 0,
    waitingRowBytes: 2048,
    strandedRows: "usage.jsonl was replaced by another program while a restore ran. The rows it held before are in /tmp/replaced.0.retired",
  });
  let root2!: Root;
  try {
    await act(async () => {
      root2 = createRoot(container2);
      root2.render(<LanguageProvider><Storage apiBase="http://localhost" /></LanguageProvider>);
    });
    await waitFor(() => container2.querySelector('[data-testid="storage-ledger-stranded-rows"]') !== null);
    const stranded = container2.querySelector('[data-testid="storage-ledger-stranded-rows"]')!;
    expect(stranded.textContent).toContain("replaced.0.retired");
    expect(container2.querySelector('[data-testid="storage-ledger-waiting-rows"]')).toBeNull();
  } finally {
    await act(async () => { root2.unmount(); });
    container2.remove();
  }
});
